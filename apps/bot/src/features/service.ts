import { createTrustedClient } from '@brawlhub/database';
import { createLogger } from '@brawlhub/logging';
import { recordAdminAudit } from '../admin/service';
import type { AdminActor } from '../admin/types';
import { asString, record, requireOk } from '../clubs/service';
import {
  allFeatureFlags,
  parseFeatureFlags,
  type FeatureFlagId,
  type FeatureFlagMap,
} from './registry';

type DatabaseClient = ReturnType<typeof createTrustedClient>;

const logger = createLogger('bot');

/** Short cache so one scheduler tick does not query the same guild repeatedly. */
const CACHE_TTL_MS = 15_000;

interface CacheEntry {
  readonly flags: FeatureFlagMap;
  readonly expiresAt: number;
}

const cache = new Map<string, CacheEntry>();

export interface FeatureFlagServiceOptions {
  readonly db?: DatabaseClient;
  readonly now?: () => number;
}

/** Reset cached flags (tests and explicit admin changes). */
export function clearFeatureFlagCache(guildId?: string): void {
  if (guildId === undefined) cache.clear();
  else cache.delete(guildId);
}

function dbFor(options: FeatureFlagServiceOptions): DatabaseClient {
  return options.db ?? createTrustedClient();
}

/** Read one guild's complete default-off flag map, using a short TTL cache. */
export async function loadGuildFeatureFlags(
  guildId: string,
  options: FeatureFlagServiceOptions = {},
): Promise<FeatureFlagMap> {
  const now = (options.now ?? Date.now)();
  const cached = cache.get(guildId);
  if (cached !== undefined && cached.expiresAt > now) return cached.flags;

  const db = dbFor(options);
  const result = await db
    .from('guild_settings')
    .select('feature_flags')
    .eq('guild_id', guildId)
    .maybeSingle();
  requireOk(result.error, 'Read guild feature flags');
  const flags = parseFeatureFlags(record(result.data)?.['feature_flags']);
  cache.set(guildId, { flags, expiresAt: now + CACHE_TTL_MS });
  return flags;
}

export async function isGuildFeatureEnabled(
  guildId: string,
  feature: FeatureFlagId,
  options: FeatureFlagServiceOptions = {},
): Promise<boolean> {
  const flags = await loadGuildFeatureFlags(guildId, options);
  return flags[feature];
}

/**
 * Scheduler-safe read: a failed flag lookup is logged and treated as disabled,
 * so scheduled output never runs for a module whose state is unknown.
 */
export async function isGuildFeatureEnabledSafe(
  guildId: string,
  feature: FeatureFlagId,
  options: FeatureFlagServiceOptions = {},
): Promise<boolean> {
  try {
    return await isGuildFeatureEnabled(guildId, feature, options);
  } catch (error) {
    logger.warn('Could not read a guild feature flag; treating the module as disabled', {
      guildId,
      feature,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

export interface SetFeatureFlagInput {
  readonly guildId: string;
  readonly feature: FeatureFlagId;
  readonly enabled: boolean;
  readonly actor: AdminActor;
}

async function readStoredFlags(
  guildId: string,
  db: DatabaseClient,
): Promise<FeatureFlagMap> {
  const result = await db
    .from('guild_settings')
    .select('guild_id, feature_flags')
    .eq('guild_id', guildId)
    .maybeSingle();
  requireOk(result.error, 'Read guild feature flags');
  return parseFeatureFlags(record(result.data)?.['feature_flags']);
}

async function saveFlags(
  guildId: string,
  flags: FeatureFlagMap,
  db: DatabaseClient,
): Promise<void> {
  const saved = await db.from('guild_settings').upsert(
    { guild_id: guildId, feature_flags: flags },
    { onConflict: 'guild_id' },
  );
  requireOk(saved.error, 'Save guild feature flags');
  clearFeatureFlagCache(guildId);
}

async function auditFlagChange(
  input: SetFeatureFlagInput,
  changedFeatureCount: number,
  db: DatabaseClient,
): Promise<void> {
  await recordAdminAudit(
    {
      actor: input.actor,
      action: 'guild.feature_flags.updated',
      targetType: 'guild',
      targetId: input.guildId,
      guildId: input.guildId,
      details: {
        feature: input.feature,
        enabled: input.enabled,
        changedFeatures: changedFeatureCount,
      },
    },
    { db },
  );
}

/** Toggle one feature flag, audit the change and invalidate the cache. */
export async function setGuildFeatureFlag(
  input: SetFeatureFlagInput,
  options: FeatureFlagServiceOptions = {},
): Promise<FeatureFlagMap> {
  const db = dbFor(options);
  const current = await readStoredFlags(input.guildId, db);
  if (current[input.feature] === input.enabled) return current;

  current[input.feature] = input.enabled;
  await saveFlags(input.guildId, current, db);
  await auditFlagChange(input, 1, db);
  return current;
}

export interface SetAllFeatureFlagsInput {
  readonly guildId: string;
  readonly enabled: boolean;
  readonly actor: AdminActor;
}

/** Enable or disable every module at once, auditing the aggregate change. */
export async function setAllGuildFeatureFlags(
  input: SetAllFeatureFlagsInput,
  options: FeatureFlagServiceOptions = {},
): Promise<FeatureFlagMap> {
  const db = dbFor(options);
  const current = await readStoredFlags(input.guildId, db);
  const next = allFeatureFlags(input.enabled);
  const changed = (Object.keys(next) as FeatureFlagId[]).filter(
    (id) => current[id] !== next[id],
  ).length;
  if (changed === 0) return current;

  await saveFlags(input.guildId, next, db);
  await recordAdminAudit(
    {
      actor: input.actor,
      action: 'guild.feature_flags.updated',
      targetType: 'guild',
      targetId: input.guildId,
      guildId: input.guildId,
      details: {
        feature: input.enabled ? 'all:enabled' : 'all:disabled',
        enabled: input.enabled,
        changedFeatures: changed,
      },
    },
    { db },
  );
  return next;
}

/** Guild IDs that currently have a feature enabled, for scheduler fan-out. */
export async function listGuildIdsWithFeature(
  feature: FeatureFlagId,
  guildIds: readonly string[],
  options: FeatureFlagServiceOptions = {},
): Promise<string[]> {
  const enabled: string[] = [];
  for (const guildId of guildIds) {
    if (await isGuildFeatureEnabled(guildId, feature, options)) enabled.push(guildId);
  }
  return enabled;
}

/** Resolve a guild id from an interaction-like object without trusting input. */
export function guildIdFromInteraction(interaction: {
  readonly guildId?: string | null;
}): string | null {
  const guildId = asString(interaction.guildId);
  return guildId !== null && /^\d{17,20}$/.test(guildId) ? guildId : null;
}
