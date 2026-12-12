import type { SupabaseClient } from '@supabase/supabase-js';
import type { REST } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import type { AdminActor } from '../admin/types.js';
import {
  buildInactivityEmbed,
  buildInactivitySettingsEmbed,
  listInactivityReportGuilds,
  loadInactivityData,
  normalizeInactivityDays,
  postInactivityReports,
  readInactivitySettings,
  updateInactivitySettings,
} from './inactivity.js';

const GUILD_ID = '123456789012345678';
const OTHER_GUILD_ID = '223456789012345678';
const CHANNEL_ID = '999999999999999999';
const ACTOR: AdminActor = {
  profileId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  discordUserId: '111111111111111111',
  globalRole: 'admin',
};
const NOW = new Date('2026-11-21T00:00:00.000Z');

type Filter = readonly [operator: string, column: string, value: unknown];
type Handler = (
  payload?: Record<string, unknown>,
  options?: Record<string, unknown>,
  filters?: readonly Filter[],
) => { data: unknown; error: unknown };

interface QueryCall {
  readonly table: string;
  readonly operation: string;
  readonly payload: Record<string, unknown> | undefined;
  readonly options: Record<string, unknown> | undefined;
  readonly filters: Filter[];
}

function fakeDb(handlers: Record<string, Handler>): { db: SupabaseClient; calls: QueryCall[] } {
  const calls: QueryCall[] = [];

  class Query {
    private operation = 'select';
    private payload: Record<string, unknown> | undefined;
    private options: Record<string, unknown> | undefined;
    private readonly filters: Filter[] = [];
    private rangeValue: readonly [number, number] | undefined;

    constructor(private readonly table: string) {}

    private recordCall(): QueryCall {
      const call: QueryCall = {
        table: this.table,
        operation: this.operation,
        filters: [...this.filters],
        payload: this.payload,
        options: this.options,
      };
      calls.push(call);
      return call;
    }

    select(): this {
      // Keep the preceding operation: `upsert(...).select(...)` and
      // `update(...).select(...)` must remain writes in the fake.
      return this;
    }

    upsert(payload: Record<string, unknown>, options?: Record<string, unknown>): this {
      this.operation = 'upsert';
      this.payload = payload;
      this.options = options;
      return this;
    }

    update(payload: Record<string, unknown>): this {
      this.operation = 'update';
      this.payload = payload;
      return this;
    }

    delete(): this {
      this.operation = 'delete';
      return this;
    }

    insert(payload: Record<string, unknown>): this {
      this.operation = 'insert';
      this.payload = payload;
      return this;
    }

    eq(column: string, value: unknown): this {
      this.filters.push(['eq', column, value]);
      return this;
    }

    is(column: string, value: unknown): this {
      this.filters.push(['is', column, value]);
      return this;
    }

    in(column: string, value: unknown): this {
      this.filters.push(['in', column, value]);
      return this;
    }

    not(column: string, operator: string, value: unknown): this {
      this.filters.push(['not', `${column}.${operator}`, value]);
      return this;
    }

    order(): this {
      return this;
    }

    range(start: number, end: number): this {
      this.rangeValue = [start, end];
      return this;
    }

    maybeSingle(): this {
      return this;
    }

    then<TResult1 = unknown, TResult2 = never>(
      onfulfilled?: ((value: { data: unknown; error: unknown }) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
      const call = this.recordCall();
      const handler = handlers[`${this.table}:${this.operation}`] ?? (() => ({ data: null, error: null }));
      const result = handler(call.payload, call.options, call.filters);
      if (this.rangeValue !== undefined && Array.isArray(result.data)) {
        result.data = result.data.slice(this.rangeValue[0], this.rangeValue[1] + 1);
      }
      return Promise.resolve(result).then(onfulfilled, onrejected);
    }
  }

  return {
    db: {
      from(table: string) {
        return new Query(table);
      },
    } as unknown as SupabaseClient,
    calls,
  };
}

function daysAgo(days: number): string {
  return new Date(NOW.getTime() - days * 86_400_000).toISOString();
}

describe('normalizeInactivityDays', () => {
  it('accepts only whole days between 1 and 365', () => {
    expect(normalizeInactivityDays(4)).toBe(4);
    expect(normalizeInactivityDays('7')).toBeNull();
    expect(normalizeInactivityDays(0)).toBeNull();
    expect(normalizeInactivityDays(366)).toBeNull();
    expect(normalizeInactivityDays(null)).toBeNull();
  });
});

describe('loadInactivityData', () => {
  it('uses only this guild’s stored clubs and flags members past the threshold', async () => {
    const { db, calls } = fakeDb({
      'clubs:select': () => ({
        data: [{ id: 'club-1', tag: 'ABC', name: 'Alpha' }],
        error: null,
      }),
      'club_memberships:select': () => ({
        data: [
          { club_id: 'club-1', player_id: 'player-1', role: 'senior' },
          { club_id: 'club-1', player_id: 'player-2', role: 'member' },
          { club_id: 'club-1', player_id: 'player-3', role: 'vicePresident' },
          { club_id: 'club-1', player_id: 'player-4', role: 'member' },
          { club_id: 'club-1', player_id: 'player-5', role: 'member' },
        ],
        error: null,
      }),
      'players:select': () => ({
        data: [
          { id: 'player-1', tag: 'P1', name: 'Recent', last_battle_at: daysAgo(2) },
          { id: 'player-2', tag: 'P2', name: 'Idle', last_battle_at: daysAgo(10) },
          { id: 'player-3', tag: 'P3', name: 'Unknown', last_battle_at: null },
          { id: 'player-4', tag: 'P4', name: 'Invalid', last_battle_at: 'not-a-date' },
          { id: 'player-5', tag: 'P5', name: 'Future', last_battle_at: daysAgo(-2) },
        ],
        error: null,
      }),
    });

    const result = await loadInactivityData(GUILD_ID, 7, NOW, db);

    expect(calls).toContainEqual({
      table: 'clubs',
      operation: 'select',
      filters: [
        ['eq', 'guild_id', GUILD_ID],
        ['is', 'archived_at', null],
      ],
      payload: undefined,
      options: undefined,
    });
    expect(calls).toContainEqual(
      expect.objectContaining({
        table: 'club_memberships',
        operation: 'select',
        filters: [
          ['in', 'club_id', ['club-1']],
          ['is', 'valid_to', null],
        ],
      }),
    );
    expect(result.totalMembers).toBe(5);
    expect(result.inactive.map((member) => member.playerTag)).toEqual(['P2']);
    expect(result.inactive[0]?.daysInactive).toBe(10);
    expect(result.clubs[0]).toMatchObject({ tag: 'ABC', members: 5, inactive: 1 });
  });

  it('pages current memberships past the REST row cap', async () => {
    const memberships = Array.from({ length: 1500 }, (_, index) => ({
      id: `membership-${index}`,
      club_id: 'club-1',
      player_id: `player-${index}`,
      role: 'member',
    }));
    const players = Array.from({ length: 1500 }, (_, index) => ({
      id: `player-${index}`,
      tag: `P${index}`,
      name: `Player ${index}`,
      last_battle_at: daysAgo(1),
    }));
    const { db } = fakeDb({
      'clubs:select': () => ({
        data: [{ id: 'club-1', tag: 'ABC', name: 'Alpha' }],
        error: null,
      }),
      'club_memberships:select': () => ({ data: memberships, error: null }),
      'players:select': () => ({ data: players, error: null }),
    });

    const result = await loadInactivityData(GUILD_ID, 7, NOW, db);

    expect(result.totalMembers).toBe(1500);
    expect(result.clubs[0]?.members).toBe(1500);
  });

  it('returns an empty report for a guild with no registered clubs', async () => {
    const { db } = fakeDb({ 'clubs:select': () => ({ data: [], error: null }) });

    await expect(loadInactivityData(GUILD_ID, 4, NOW, db)).resolves.toMatchObject({
      guildId: GUILD_ID,
      clubs: [],
      inactive: [],
      totalMembers: 0,
    });
  });
});

describe('inactivity embeds', () => {
  it('renders the custom threshold without mentioning Discord presence as a data source', () => {
    const embed = buildInactivityEmbed({
      guildId: GUILD_ID,
      thresholdDays: 4,
      generatedAt: NOW.toISOString(),
      clubs: [{ tag: 'ABC', name: 'Alpha', members: 2, inactive: 1 }],
      inactive: [
        {
          clubTag: 'ABC',
          clubName: 'Alpha',
          playerTag: 'P2',
          playerName: 'Idle',
          role: 'member',
          daysInactive: 9,
        },
      ],
      totalMembers: 2,
    }).toJSON();

    expect(JSON.stringify(embed)).toContain('4+ day(s)');
    expect(JSON.stringify(embed)).toContain('#P2');
    expect(JSON.stringify(embed)).toContain('Stored battle activity, not Discord presence');
    expect(JSON.stringify(embed).length).toBeLessThan(6000);
  });

  it('shows disabled settings and the overview fallback', () => {
    const embed = buildInactivitySettingsEmbed(GUILD_ID, { days: null, channelId: null }).toJSON();
    const json = JSON.stringify(embed);
    expect(json).toContain('Disabled');
    expect(json).toContain('Overview channel fallback');
    expect(json).toContain('No immediate or on-demand report posts');
  });
});

describe('inactivity settings', () => {
  it('reads the guild override or falls back to the overview channel', async () => {
    const { db } = fakeDb({
      'guild_settings:select': () => ({
        data: {
          report_inactivity_days: 4,
          report_inactivity_channel_id: null,
          overview_channel_id: CHANNEL_ID,
        },
        error: null,
      }),
    });

    await expect(readInactivitySettings(GUILD_ID, db)).resolves.toEqual({
      days: 4,
      channelId: CHANNEL_ID,
    });
  });

  it('upserts only this guild’s settings and writes a guild-scoped audit', async () => {
    const { db, calls } = fakeDb({
      'guild_settings:upsert': () => ({ data: null, error: null }),
      'guild_settings:select': () => ({
        data: {
          report_inactivity_days: 4,
          report_inactivity_channel_id: CHANNEL_ID,
          overview_channel_id: null,
        },
        error: null,
      }),
      'audit_logs:insert': () => ({ data: null, error: null }),
    });

    const settings = await updateInactivitySettings(
      { guildId: GUILD_ID, days: 4, channelId: CHANNEL_ID, actor: ACTOR },
      db,
    );

    expect(settings).toEqual({ days: 4, channelId: CHANNEL_ID });
    expect(calls).toContainEqual(
      expect.objectContaining({
        table: 'guild_settings',
        operation: 'upsert',
        payload: {
          guild_id: GUILD_ID,
          report_inactivity_days: 4,
          report_inactivity_channel_id: CHANNEL_ID,
        },
        options: { onConflict: 'guild_id' },
      }),
    );
    expect(calls).toContainEqual(
      expect.objectContaining({
        table: 'audit_logs',
        operation: 'insert',
        payload: expect.objectContaining({
          guild_id: GUILD_ID,
          action: 'guild.inactivity_report.updated',
          details: expect.objectContaining({ days: 4, channelId: CHANNEL_ID }),
        }),
      }),
    );
  });

  it('rejects invalid thresholds and channel IDs before writing', async () => {
    const { db, calls } = fakeDb({});

    await expect(
      updateInactivitySettings(
        { guildId: GUILD_ID, days: 0, channelId: null, actor: ACTOR },
        db,
      ),
    ).rejects.toThrow('between 1 and 365');
    await expect(
      updateInactivitySettings(
        { guildId: GUILD_ID, days: 4, channelId: 'not-a-snowflake', actor: ACTOR },
        db,
      ),
    ).rejects.toThrow('Discord channel ID');
    expect(calls).toHaveLength(0);
  });
});

interface LedgerRecord {
  guild_id: string;
  period_key: string;
  channel_id: string;
  message_id: string;
}

function fakeLedger(initial: readonly LedgerRecord[] = []) {
  let rows = initial.map((row) => ({ ...row }));
  let remainingFailures = 0;
  let failureMessage = 'ledger down';

  const key = (row: Pick<LedgerRecord, 'guild_id' | 'period_key'>) =>
    `${row.guild_id}:${row.period_key}`;
  const matches = (row: LedgerRecord, filters: readonly Filter[] | undefined) =>
    (filters ?? []).every(([operator, column, value]) => operator === 'eq' && row[column as keyof LedgerRecord] === value);

  const handlers: Record<string, Handler> = {
    'guild_inactivity_report_posts:select': (_payload, _options, filters) => ({
      data: rows.find((row) => matches(row, filters)) ?? null,
      error: null,
    }),
    'guild_inactivity_report_posts:upsert': (payload, options, filters) => {
      const row = payload as unknown as LedgerRecord;
      const index = rows.findIndex((item) => key(item) === key(row));
      if (options?.['ignoreDuplicates'] === true) {
        if (index !== -1) return { data: [], error: null };
        rows.push({ ...row });
        return { data: [{ ...row }], error: null };
      }
      if (remainingFailures > 0) {
        remainingFailures -= 1;
        return { data: null, error: { message: failureMessage } };
      }
      if (index === -1) rows.push({ ...row });
      else rows[index] = { ...row };
      return { data: [{ ...row }], error: null };
    },
    'guild_inactivity_report_posts:update': (payload, _options, filters) => {
      const updated: LedgerRecord[] = [];
      rows = rows.map((row) => {
        if (!matches(row, filters)) return row;
        const next = { ...row, ...(payload as Partial<LedgerRecord>) };
        updated.push(next);
        return next;
      });
      return { data: updated, error: null };
    },
    'guild_inactivity_report_posts:delete': (_payload, _options, filters) => {
      rows = rows.filter((row) => !matches(row, filters));
      return { data: [], error: null };
    },
  };

  return {
    handlers,
    rows: () => rows,
    failNextUpserts: (count: number, message = 'ledger down') => {
      remainingFailures = count;
      failureMessage = message;
    },
  };
}

describe('postInactivityReports', () => {
  it('posts once per guild/day and skips disabled guilds', async () => {
    const ledger = fakeLedger();
    const { db, calls } = fakeDb({
      ...ledger.handlers,
      'guild_settings:select': () => ({
        data: [
          {
            guild_id: GUILD_ID,
            report_inactivity_days: 4,
            report_inactivity_channel_id: CHANNEL_ID,
            overview_channel_id: null,
          },
          {
            guild_id: OTHER_GUILD_ID,
            report_inactivity_days: null,
            report_inactivity_channel_id: null,
            overview_channel_id: CHANNEL_ID,
          },
        ],
        error: null,
      }),
      'clubs:select': () => ({
        data: [{ id: 'club-1', tag: 'ABC', name: 'Alpha' }],
        error: null,
      }),
      'club_memberships:select': () => ({
        data: [{ club_id: 'club-1', player_id: 'player-1', role: 'member' }],
        error: null,
      }),
      'players:select': () => ({
        data: [{ id: 'player-1', tag: 'P1', name: 'Idle', last_battle_at: daysAgo(9) }],
        error: null,
      }),
    });
    const post = vi.fn(async (_route: string, _options?: unknown) => ({ id: 'message-1' }));
    const rest = { post, patch: vi.fn() } as unknown as REST;

    await expect(postInactivityReports(NOW, rest, undefined, db)).resolves.toEqual({
      posted: 1,
      failed: 0,
    });

    expect(post).toHaveBeenCalledOnce();
    expect(String(post.mock.calls[0]?.[0])).toContain(CHANNEL_ID);
    expect(calls).toContainEqual(
      expect.objectContaining({
        table: 'guild_inactivity_report_posts',
        operation: 'upsert',
        payload: {
          guild_id: GUILD_ID,
          period_key: '2026-11-21',
          channel_id: CHANNEL_ID,
          message_id: 'message-1',
        },
      }),
    );
    expect(calls.filter((call) => call.table === 'clubs')).toHaveLength(1);
    expect(calls.find((call) => call.table === 'clubs')?.filters).toContainEqual([
      'eq',
      'guild_id',
      GUILD_ID,
    ]);
  });

  it('posts only the exact guild/channel/day targets returned by the RPC', async () => {
    const ledger = fakeLedger();
    const handlers = digestHandlers(ledger);
    const { db, calls } = fakeDb({
      ...handlers,
      'guild_settings:select': () => ({
        data: [
          { guild_id: GUILD_ID, report_inactivity_days: 4 },
          { guild_id: OTHER_GUILD_ID, report_inactivity_days: 7 },
        ],
        error: null,
      }),
    });
    const post = vi.fn(async (_route: string, _options?: unknown) => ({ id: 'message-target' }));
    const rest = { post, patch: vi.fn() } as unknown as REST;

    await expect(postInactivityReports(NOW, rest, undefined, db, [
      {
        guildId: OTHER_GUILD_ID,
        channelId: 'target-channel',
        periodKey: '2026-11-20',
      },
    ])).resolves.toEqual({ posted: 1, failed: 0 });

    expect(post).toHaveBeenCalledOnce();
    expect(String(post.mock.calls[0]?.[0])).toContain('target-channel');
    expect(calls).toContainEqual(
      expect.objectContaining({
        table: 'guild_settings',
        operation: 'select',
        filters: [['in', 'guild_id', [OTHER_GUILD_ID]]],
      }),
    );
    expect(calls).toContainEqual(
      expect.objectContaining({
        table: 'guild_inactivity_report_posts',
        operation: 'upsert',
        payload: {
          guild_id: OTHER_GUILD_ID,
          period_key: '2026-11-20',
          channel_id: 'target-channel',
          message_id: 'message-target',
        },
      }),
    );
    expect(calls.filter((call) => call.table === 'clubs')).toHaveLength(1);
    expect(calls.find((call) => call.table === 'clubs')?.filters).toContainEqual([
      'eq',
      'guild_id',
      OTHER_GUILD_ID,
    ]);
  });

  const digestHandlers = (ledger: ReturnType<typeof fakeLedger>): Record<string, Handler> => ({
    ...ledger.handlers,
    'guild_settings:select': () => ({
      data: [
        {
          guild_id: GUILD_ID,
          report_inactivity_days: 4,
          report_inactivity_channel_id: CHANNEL_ID,
          overview_channel_id: null,
        },
      ],
      error: null,
    }),
    'clubs:select': () => ({
      data: [{ id: 'club-1', tag: 'ABC', name: 'Alpha' }],
      error: null,
    }),
    'club_memberships:select': () => ({
      data: [{ club_id: 'club-1', player_id: 'player-1', role: 'member' }],
      error: null,
    }),
    'players:select': () => ({
      data: [{ id: 'player-1', tag: 'P1', name: 'Idle', last_battle_at: daysAgo(9) }],
      error: null,
    }),
  });

  function stagedUpdates(calls: readonly QueryCall[]): QueryCall[] {
    return calls.filter((call) => call.table === 'guild_inactivity_report_posts' && call.operation === 'update');
  }

  it('stages a fresh claim through reserved, loading and sending before posting', async () => {
    const ledger = fakeLedger();
    const { db, calls } = fakeDb(digestHandlers(ledger));
    const post = vi.fn(async (_route: string, _options?: unknown) => ({ id: 'message-1' }));
    const rest = { post, patch: vi.fn() } as unknown as REST;

    await expect(postInactivityReports(NOW, rest, undefined, db)).resolves.toEqual({
      posted: 1,
      failed: 0,
    });

    const stages = stagedUpdates(calls).map((call) =>
      String(call.payload?.['message_id']).replace(/^claim:[^:]+:/, ''),
    );
    expect(stages).toEqual(['loading', 'sending']);
    expect(ledger.rows()).toHaveLength(1);
    expect(ledger.rows()[0]?.message_id).toBe('message-1');
    expect(post.mock.calls[0]?.[1]).toMatchObject({
      body: expect.objectContaining({ allowed_mentions: { parse: [] } }),
    });
  });

  it('recovers a known pre-send claim instead of posting twice', async () => {
    const ledger = fakeLedger([
      {
        guild_id: GUILD_ID,
        period_key: '2026-11-21',
        channel_id: CHANNEL_ID,
        message_id: 'claim:old-worker:reserved',
      },
    ]);
    const { db, calls } = fakeDb(digestHandlers(ledger));
    const post = vi.fn(async () => ({ id: 'recovered-message' }));
    const rest = { post, patch: vi.fn() } as unknown as REST;

    await expect(postInactivityReports(NOW, rest, undefined, db)).resolves.toEqual({
      posted: 1,
      failed: 0,
    });

    expect(post).toHaveBeenCalledOnce();
    expect(String(stagedUpdates(calls)[0]?.payload?.['message_id'])).toMatch(
      /^claim:[^:]+:reserved$/,
    );
    expect(ledger.rows()[0]?.message_id).toBe('recovered-message');
  });

  it('does not repost an uncertain sending or legacy claim', async () => {
    for (const messageId of ['claim:old-worker:sending', 'claim:old-worker']) {
      const ledger = fakeLedger([
        {
          guild_id: GUILD_ID,
          period_key: '2026-11-21',
          channel_id: CHANNEL_ID,
          message_id: messageId,
        },
      ]);
      const { db } = fakeDb(digestHandlers(ledger));
      const post = vi.fn(async () => ({ id: 'duplicate-message' }));
      const rest = { post, patch: vi.fn() } as unknown as REST;

      await expect(postInactivityReports(NOW, rest, undefined, db)).resolves.toEqual({
        posted: 0,
        failed: 1,
      });

      expect(post).not.toHaveBeenCalled();
      expect(ledger.rows()[0]?.message_id).toBe(messageId);
    }
  });

  it('releases a fresh claim when Discord definitively rejects a new post', async () => {
    const ledger = fakeLedger();
    const { db } = fakeDb(digestHandlers(ledger));
    const post = vi.fn(async () => {
      throw { status: 404, message: 'Unknown Channel', code: 10003 };
    });
    const rest = { post, patch: vi.fn() } as unknown as REST;

    await expect(postInactivityReports(NOW, rest, undefined, db)).resolves.toEqual({
      posted: 0,
      failed: 1,
    });

    expect(ledger.rows()).toEqual([]);
  });

  it('keeps a fresh claim when a new post outcome is ambiguous', async () => {
    const ledger = fakeLedger();
    const { db } = fakeDb(digestHandlers(ledger));
    const post = vi.fn(async () => {
      throw new Error('request timed out');
    });
    const rest = { post, patch: vi.fn() } as unknown as REST;

    await expect(postInactivityReports(NOW, rest, undefined, db)).resolves.toEqual({
      posted: 0,
      failed: 1,
    });

    expect(ledger.rows()[0]?.message_id).toMatch(/^claim:[^:]+:sending$/);
  });

  it('edits a message recovered from a delivered sentinel', async () => {
    const ledger = fakeLedger([
      {
        guild_id: GUILD_ID,
        period_key: '2026-11-21',
        channel_id: CHANNEL_ID,
        message_id: 'claim-delivered:old-worker:existing-message',
      },
    ]);
    const { db } = fakeDb(digestHandlers(ledger));
    const patch = vi.fn(async (_route: string, _options?: unknown) => ({ id: 'existing-message' }));
    const post = vi.fn(async (_route: string, _options?: unknown) => ({ id: 'unused' }));
    const rest = { post, patch } as unknown as REST;

    await expect(postInactivityReports(NOW, rest, undefined, db)).resolves.toEqual({
      posted: 1,
      failed: 0,
    });

    expect(String(patch.mock.calls[0]?.[0])).toContain('existing-message');
    expect(post).not.toHaveBeenCalled();
    expect(ledger.rows()[0]?.message_id).toBe('existing-message');
  });

  it('keeps a sending claim when the ledger cannot record a new post', async () => {
    const ledger = fakeLedger();
    ledger.failNextUpserts(2, 'ledger down');
    const { db } = fakeDb(digestHandlers(ledger));
    const post = vi.fn(async () => ({ id: 'message-1' }));
    const rest = { post, patch: vi.fn() } as unknown as REST;

    await expect(postInactivityReports(NOW, rest, undefined, db)).resolves.toEqual({
      posted: 0,
      failed: 1,
    });

    expect(ledger.rows()[0]?.message_id).toMatch(/^claim:[^:]+:sending$/);
  });

  it('preserves an edited message ID in a delivered sentinel when recording fails', async () => {
    const ledger = fakeLedger([
      {
        guild_id: GUILD_ID,
        period_key: '2026-11-21',
        channel_id: CHANNEL_ID,
        message_id: 'claim-delivered:old-worker:existing-message',
      },
    ]);
    ledger.failNextUpserts(2, 'ledger down');
    const { db } = fakeDb(digestHandlers(ledger));
    const patch = vi.fn(async (_route: string, _options?: unknown) => ({ id: 'edited-message' }));
    const rest = { post: vi.fn(), patch } as unknown as REST;

    await expect(postInactivityReports(NOW, rest, undefined, db)).resolves.toEqual({
      posted: 1,
      failed: 0,
    });

    expect(ledger.rows()[0]?.message_id).toMatch(/^claim-delivered:.*:edited-message$/);
  });

  it('reports a failed guild so the scheduler can retry the digest', async () => {
    const ledger = fakeLedger();
    ledger.failNextUpserts(3, 'ledger down');
    const { db } = fakeDb(digestHandlers(ledger));
    const rest = { post: vi.fn(async () => ({ id: 'message-1' })), patch: vi.fn() } as unknown as REST;

    await expect(postInactivityReports(NOW, rest, undefined, db)).resolves.toEqual({
      posted: 0,
      failed: 1,
    });

    expect(ledger.rows()[0]?.message_id).toMatch(/^claim:[^:]+:sending$/);
  });
});

describe('listInactivityReportGuilds', () => {
  it('pages configured digests past the REST row cap', async () => {
    const rows = Array.from({ length: 1205 }, (_, index) => ({
      guild_id: String(800_000_000_000_000_000n + BigInt(index)),
      report_inactivity_days: 7,
      report_inactivity_channel_id: CHANNEL_ID,
      overview_channel_id: null,
    }));
    const { db, calls } = fakeDb({
      'guild_settings:select': () => ({ data: rows, error: null }),
    });

    const work = await listInactivityReportGuilds(db, '2026-12-12', undefined);

    expect(work).toHaveLength(1205);
    expect(work?.[0]?.guildId).toBe('800000000000000000');
    expect(work?.[1204]?.guildId).toBe('800000000000001204');
    expect(calls.filter((call) => call.table === 'guild_settings')).toHaveLength(2);
  });
});
