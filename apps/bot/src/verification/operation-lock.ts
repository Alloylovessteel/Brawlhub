import { randomUUID } from 'node:crypto';
import { createTrustedClient } from '@brawlhub/database';
import type { SupabaseClient } from '@supabase/supabase-js';

const LEASE_KIND = 'verification-operation';
const DEFAULT_TTL_MS = 2 * 60 * 1000;

/**
 * Process-local queue in front of the distributed lease. The database lease is
 * the cross-process authority; this queue keeps duplicate clicks in one process
 * from burning lease RPCs and preserves the existing start/check behavior.
 */
const localLocks = new Map<string, Promise<void>>();

export type VerificationOperationResult<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'busy' };

export interface VerificationOperationOptions {
  readonly db?: SupabaseClient | undefined;
  readonly ttlMs?: number | undefined;
}

/**
 * User scope is guild-independent so a staff manual link cannot race a member
 * starting or checking a challenge in any guild.
 */
export function verificationUserScope(discordUserId: string): string {
  return `verification:user:${discordUserId}`;
}

export function verificationTagScope(tag: string): string {
  return `verification:tag:${tag.toLowerCase()}`;
}

function requireOk(error: unknown, context: string): void {
  if (error === null || error === undefined) return;
  const message =
    typeof error === 'object' && error !== null && 'message' in error
      ? String((error as { message: unknown }).message)
      : String(error);
  throw new Error(`${context}: ${message}`);
}

/**
 * Run a verification mutation under owner-tagged database leases for every
 * scope. A busy result means another process owns one of the scopes and the
 * caller must not mutate verification state.
 */
export async function withVerificationOperationLock<T>(
  scopes: readonly string[],
  task: () => Promise<T>,
  options: VerificationOperationOptions = {},
): Promise<VerificationOperationResult<T>> {
  const uniqueScopes = [...new Set(scopes.filter((scope) => scope.length > 0))].sort();
  // Serialize locally per user even when the tag differs: that preserves the
  // original same-process behavior of returning `active-challenge` instead of
  // racing a second icon lookup. The database lease still covers other
  // processes, where a busy result is the safe outcome.
  const userScopes = uniqueScopes.filter((scope) => scope.startsWith('verification:user:'));
  const localKey = JSON.stringify(userScopes.length > 0 ? userScopes : uniqueScopes);
  const previous = localLocks.get(localKey) ?? Promise.resolve();
  let releaseLocal!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseLocal = resolve;
  });
  const next = previous.then(() => gate);
  localLocks.set(localKey, next);
  await previous;

  const db = options.db ?? createTrustedClient();
  const ownerId = randomUUID();
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const acquired: string[] = [];

  try {
    for (const scope of uniqueScopes) {
      const result = await db.rpc('acquire_bot_operation_lease', {
        p_lease_kind: LEASE_KIND,
        p_scope: scope,
        p_owner_id: ownerId,
        p_ttl_ms: ttlMs,
      });
      requireOk(result.error, 'Acquire verification operation lease');
      if (result.data !== true) return { kind: 'busy' };
      acquired.push(scope);
    }
    return { kind: 'ok', value: await task() };
  } finally {
    for (const scope of acquired.reverse()) {
      try {
        const result = await db.rpc('release_bot_operation_lease', {
          p_lease_kind: LEASE_KIND,
          p_scope: scope,
          p_owner_id: ownerId,
        });
        requireOk(result.error, 'Release verification operation lease');
      } catch {
        // A failed release is safe: the lease expires. The next acquisition
        // rewrites it once the TTL elapses.
      }
    }
    releaseLocal();
    if (localLocks.get(localKey) === next) localLocks.delete(localKey);
  }
}

/** Tests only: clear queued local operations without touching the database. */
export function clearVerificationOperationLocksForTests(): void {
  localLocks.clear();
}
