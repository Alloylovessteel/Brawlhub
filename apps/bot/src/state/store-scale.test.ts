import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, any>;

interface Filter {
  readonly kind: 'eq' | 'gt' | 'in';
  readonly field: string;
  readonly value: unknown;
}

interface Call {
  readonly table: string;
  readonly operation: 'select' | 'update' | 'delete';
  readonly filters: Filter[];
  readonly range: readonly [number, number] | null;
  readonly or?: string;
  readonly limit?: number;
  readonly order: readonly (readonly [string, boolean])[];
  readonly patch?: Row;
}

function unquotePostgrestValue(value: string): string {
  if (value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
  return value;
}

function splitConditions(value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]!;
    if (char === '"' && value[index - 1] !== '\\') quoted = !quoted;
    if (quoted) continue;
    if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    else if (char === ',' && depth === 0) {
      parts.push(value.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

/** Minimal evaluator for the lexicographic keyset filters used by the store. */
function matchesKeysetFilter(row: Row, filter: string | null): boolean {
  if (filter === null || !filter.startsWith('or(') || !filter.endsWith(')')) return true;
  return splitConditions(filter.slice(3, -1)).some((branch) => {
    const conditions =
      branch.startsWith('and(') && branch.endsWith(')')
        ? splitConditions(branch.slice(4, -1))
        : [branch];
    return conditions.every((condition) => {
      const match = /^([a-z_]+)\.(eq|gt|lt)\.(.+)$/.exec(condition);
      if (match === null || match[1] === undefined || match[2] === undefined || match[3] === undefined) {
        return false;
      }
      const actual = row[match[1]];
      if (actual === null || actual === undefined) return false;
      const value = String(actual);
      const expected = unquotePostgrestValue(match[3]);
      if (match[2] === 'eq') return value === expected;
      return match[2] === 'gt' ? value > expected : value < expected;
    });
  });
}

interface FakeClient {
  from(table: string): any;
  calls: Call[];
  tables: Record<string, Row[]>;
}

const state = vi.hoisted(() => ({
  client: null as FakeClient | null,
}));

vi.mock('@brawlhub/database', () => ({
  createTrustedClient: () => state.client,
}));

vi.mock('@brawlhub/logging', () => ({
  createLogger: () => ({ info: () => undefined, warn: () => undefined, error: () => undefined }),
}));

import {
  clearStateCachesForTests,
  listPersistentReplays,
  listPersistentSessions,
  listVerificationChallenges,
  readVerificationChallenge,
} from './index.js';

const GUILD_ID = 'guild-1';
const CHALLENGE_DETAILS_COMMAND = 'verification:challenge-details';

function createClient(): FakeClient {
  const calls: Call[] = [];
  const tables: Record<string, Row[]> = {
    verification_challenges: [],
    guild_interaction_sessions: [],
    guild_interaction_replays: [],
  };

  function from(table: string) {
    const call: {
      table: string;
      operation: 'select' | 'update' | 'delete';
      filters: Filter[];
      range: readonly [number, number] | null;
      or: string | null;
      limit: number | null;
      order: [string, boolean][];
      patch?: Row;
    } = {
      table,
      operation: 'select',
      filters: [],
      range: null,
      or: null,
      limit: null,
      order: [],
    };
    const builder: any = {};

    async function execute(): Promise<{ data: Row[] | null; count: number; error: null }> {
      calls.push({
        table: call.table,
        operation: call.operation,
        filters: [...call.filters],
        range: call.range,
        ...(call.or === null ? {} : { or: call.or }),
        ...(call.limit === null ? {} : { limit: call.limit }),
        order: [...call.order],
        ...(call.patch === undefined ? {} : { patch: { ...call.patch } }),
      });
      let rows: Row[] = [...(tables[table] ?? [])];
      for (const filter of call.filters) {
        if (filter.kind === 'eq') {
          rows = rows.filter((row) => row[filter.field] === filter.value);
        } else if (filter.kind === 'gt') {
          rows = rows.filter((row) => String(row[filter.field]) > String(filter.value));
        } else if (filter.kind === 'in') {
          const values = new Set((Array.isArray(filter.value) ? filter.value : []) as unknown[]);
          rows = rows.filter((row) => values.has(row[filter.field]));
        }
      }
      if (call.operation === 'update' && call.patch !== undefined) {
        for (const row of rows) Object.assign(row, call.patch);
        return {
          data: rows.map((row) => ({ target_tag: row['target_tag'] })),
          count: rows.length,
          error: null,
        };
      }
      if (call.operation === 'delete') {
        return { data: null as Row[] | null, count: rows.length, error: null };
      }
      if (call.order.length > 0) {
        rows = [...rows].sort((left, right) => {
          for (const [field, ascending] of call.order) {
            const a = String(left[field] ?? '');
            const b = String(right[field] ?? '');
            if (a === b) continue;
            return (a < b ? -1 : 1) * (ascending ? 1 : -1);
          }
          return 0;
        });
      }
      rows = rows.filter((row) => matchesKeysetFilter(row, call.or));
      const count = rows.length;
      if (call.range !== null) rows = rows.slice(call.range[0], call.range[1] + 1);
      if (call.limit !== null) rows = rows.slice(0, call.limit);
      return { data: rows, count, error: null };
    }

    builder.select = () => builder;
    builder.delete = () => {
      call.operation = 'delete';
      return builder;
    };
    builder.update = (patch: Row) => {
      call.operation = 'update';
      call.patch = patch;
      return builder;
    };
    builder.limit = (count: number) => {
      call.limit = count;
      return builder;
    };
    builder.or = (filter: string) => {
      call.or = filter;
      return builder;
    };
    builder.eq = (field: string, value: unknown) => {
      call.filters.push({ kind: 'eq', field, value });
      return builder;
    };
    builder.gt = (field: string, value: unknown) => {
      call.filters.push({ kind: 'gt', field, value });
      return builder;
    };
    builder.in = (field: string, value: unknown) => {
      call.filters.push({ kind: 'in', field, value });
      return builder;
    };
    builder.order = (field: string, options?: { ascending?: boolean }) => {
      call.order.push([field, options?.ascending !== false]);
      return builder;
    };
    builder.range = (start: number, end: number) => {
      call.range = [start, end];
      return builder;
    };
    builder.maybeSingle = async () => {
      const result = await execute();
      return { data: result.data?.[0] ?? null, error: null };
    };
    builder.then = (
      resolve: (value: Awaited<ReturnType<typeof execute>>) => unknown,
      reject?: (reason: unknown) => unknown,
    ) => execute().then(resolve, reject);
    return builder;
  }

  return { from, calls, tables };
}

function challengeRows(count: number, expiresAt: string): { challenges: Row[]; details: Row[] } {
  const challenges: Row[] = [];
  const details: Row[] = [];
  for (let index = 0; index < count; index += 1) {
    const targetTag = String(index + 1).padStart(8, '0');
    const discordUserId = String(index + 1).padStart(18, '0');
    challenges.push({
      guild_id: GUILD_ID,
      discord_user_id: discordUserId,
      target_player_id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      target_tag: targetTag,
      challenge_icon_id: 28000003,
      status: 'active',
      expires_at: expiresAt,
      created_at: expiresAt,
      updated_at: expiresAt,
    });
    details.push({
      guild_id: GUILD_ID,
      command: CHALLENGE_DETAILS_COMMAND,
      kind: 'verification-challenge-details',
      actor_discord_user_id: discordUserId,
      nonce: targetTag,
      payload: {
        details: {
          profileId: `profile-${index}`,
          playerName: `Player ${index}`,
          startingIconId: 28000003,
          targetIconId: 28000016 + index,
          targetIconName: `Icon ${index}`,
          targetIconUrl: `https://example.test/icon-${index}.png`,
        },
      },
      expires_at: expiresAt,
      consumed_at: null,
      created_at: expiresAt,
    });
  }
  return { challenges, details };
}

const previousServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

beforeEach(() => {
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
  state.client = createClient();
  clearStateCachesForTests();
});

afterEach(() => {
  clearStateCachesForTests();
  if (previousServiceRoleKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  else process.env.SUPABASE_SERVICE_ROLE_KEY = previousServiceRoleKey;
});

describe('paged persistent state reads', () => {
  it('hydrates 1200 verification challenges without per-row detail queries', async () => {
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    const rows = challengeRows(1200, expiresAt);
    state.client!.tables.verification_challenges = rows.challenges;
    state.client!.tables.guild_interaction_sessions = rows.details;

    const challenges = await listVerificationChallenges();

    expect(challenges).toHaveLength(1200);
    expect(challenges[0]?.details.targetIconId).toBe(28000016);
    expect(challenges[1199]?.details.targetIconId).toBe(28000016 + 1199);
    const challengeCalls = state.client!.calls.filter(
      (call) => call.table === 'verification_challenges',
    );
    expect(challengeCalls).toHaveLength(3);
    expect(challengeCalls[0]?.or).toBeUndefined();
    expect(challengeCalls.slice(1).every((call) => call.or?.includes('target_tag.gt.'))).toBe(true);
    expect(challengeCalls.every((call) => call.limit === 500)).toBe(true);
    const detailCalls = state.client!.calls.filter(
      (call) => call.table === 'guild_interaction_sessions',
    );
    // Three nonce chunks, plus one confirmation page after each exact 500-row chunk.
    expect(detailCalls).toHaveLength(5);
    expect(
      detailCalls.every((call) =>
        call.filters.some(
          (filter) =>
            filter.kind === 'in' && filter.field === 'nonce' && (filter.value as string[]).length <= 500,
        ),
      ),
    ).toBe(true);
  });

  it('pages persistent sessions and replays past one REST page', async () => {
    const expiresAt = new Date(Date.now() + 60 * 1000).toISOString();
    state.client!.tables.guild_interaction_sessions = Array.from({ length: 1200 }, (_, index) => ({
      guild_id: GUILD_ID,
      command: `command-${index % 2}`,
      kind: 'test',
      actor_discord_user_id: String(index + 1).padStart(18, '0'),
      nonce: String(index).padStart(8, '0'),
      payload: {},
      expires_at: expiresAt,
      consumed_at: null,
      created_at: expiresAt,
    }));
    state.client!.tables.guild_interaction_replays = Array.from({ length: 1200 }, (_, index) => ({
      guild_id: GUILD_ID,
      actor_discord_user_id: String(index + 1).padStart(18, '0'),
      nonce: String(index).padStart(8, '0'),
      action_key: 'button:test',
      expires_at: expiresAt,
      created_at: expiresAt,
    }));

    const sessions = await listPersistentSessions({ guildId: GUILD_ID });
    const replays = await listPersistentReplays();

    expect(sessions).toHaveLength(1200);
    expect(replays).toHaveLength(1200);
    const sessionCalls = state.client!.calls.filter(
      (call) => call.table === 'guild_interaction_sessions',
    );
    expect(sessionCalls).toHaveLength(3);
    expect(sessionCalls.slice(1).every((call) => call.or?.includes('nonce.gt.'))).toBe(true);
    const replayCalls = state.client!.calls.filter(
      (call) => call.table === 'guild_interaction_replays',
    );
    expect(replayCalls).toHaveLength(3);
    expect(replayCalls.slice(1).every((call) => call.or?.includes('action_key.gt.'))).toBe(true);
  });

  it('expires an active challenge whose detail session is missing', async () => {
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    const rows = challengeRows(1, expiresAt);
    state.client!.tables.verification_challenges = rows.challenges;
    state.client!.tables.guild_interaction_sessions = [];

    const challenge = await readVerificationChallenge({
      guildId: GUILD_ID,
      discordUserId: rows.challenges[0]!['discord_user_id'] as string,
    });
    const update = state.client!.calls.find(
      (call) => call.table === 'verification_challenges' && call.operation === 'update',
    );

    expect(challenge).toBeNull();
    expect(update?.patch).toMatchObject({ status: 'expired' });
  });
});
