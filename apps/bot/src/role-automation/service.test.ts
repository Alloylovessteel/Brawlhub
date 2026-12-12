import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client, Guild, GuildMember } from 'discord.js';

vi.mock('../clubs/service.js', () => ({
  asString: (value: unknown) => (typeof value === 'string' ? value : null),
  asNumber: (value: unknown) => (typeof value === 'number' ? value : null),
  record: (value: unknown) =>
    typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null,
  requireOk: (error: { message?: string } | null | undefined, context: string) => {
    if (error !== null && error !== undefined) throw new Error(`${context} failed`);
  },
}));

vi.mock('../admin/service.js', () => ({
  AdminServiceError: class AdminServiceError extends Error {},
  recordAdminAudit: vi.fn(async () => undefined),
}));

vi.mock('../club-roles/service.js', () => ({
  readGuildMembershipRoles: vi.fn(async () => new Map()),
}));

vi.mock('../verification/service.js', () => ({
  listGuildVerifiedLinks: vi.fn(async () => []),
  listActiveVerifiedLinksForDiscordUsers: vi.fn(async () => []),
}));

vi.mock('../ranked-roles/service.js', () => ({
  selectGuildMainLinks: (links: readonly unknown[]) => links,
}));

vi.mock('@brawlhub/database', () => ({
  createTrustedClient: () => {
    throw new Error('reconciliation must use the supplied db');
  },
}));

vi.mock('@brawlhub/logging', () => ({
  createLogger: () => ({ info: () => undefined, warn: () => undefined }),
}));

import {
  listActiveVerifiedLinksForDiscordUsers,
  listGuildVerifiedLinks,
} from '../verification/service.js';
import {
  assignUnverifiedRoleOnJoin,
  clearAutoRoleRule,
  getAutoRoleRule,
  listConfiguredAutoRoleGuildIds,
  reconcileGuildRoles,
  reconcileGuildRolesAfterUnverify,
  reconcileGuildRolesForPlayer,
  registerGuildMemberAddUnverifiedRole,
  saveAutoRoleRule,
  setAutoRoleRuleEnabled,
} from './service';

type Row = Record<string, unknown>;

interface QueryCall {
  readonly table: string;
  readonly operation: 'select' | 'insert' | 'update' | 'delete';
  readonly filters: Row;
  readonly range?: readonly [number, number];
  readonly or?: string;
  readonly limit?: number;
  readonly patch?: Row;
  readonly row?: Row;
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
    const char = value[index];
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

/** Minimal evaluator for the lexicographic keyset filters used by the service. */
function matchesKeysetFilter(row: Row, filter: string): boolean {
  if (!filter.startsWith('or(') || !filter.endsWith(')')) return true;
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
      const column = match[1];
      const operator = match[2];
      const rawValue = match[3];
      const actual = row[column];
      if (actual === null || actual === undefined) return false;
      const value = String(actual);
      const expected = unquotePostgrestValue(rawValue);
      if (operator === 'eq') return value === expected;
      return operator === 'gt' ? value > expected : value < expected;
    });
  });
}

const GUILD_ID = '111111111111111111';
const MANAGED_ROLE = '222222222222222222';
const PRESENT_USER = '333333333333333333';
const MISSING_USER = '444444444444444444';
const UNRESOLVED_USER = '555555555555555555';

function createFakeDb() {
  const tables: Record<string, Row[]> = {
    guild_auto_role_configs: [
      {
        guild_id: GUILD_ID,
        role_kind: 'verify',
        tier_key: 'member',
        discord_role_id: MANAGED_ROLE,
        enabled: true,
        priority: 1,
      },
    ],
    guild_managed_roles: [
      { guild_id: GUILD_ID, discord_role_id: MANAGED_ROLE, role_kind: 'verify' },
    ],
    guild_role_assignments: [PRESENT_USER, MISSING_USER, UNRESOLVED_USER].map((userId) => ({
      guild_id: GUILD_ID,
      discord_user_id: userId,
      discord_role_id: MANAGED_ROLE,
      profile_id: null,
      player_id: null,
      source_kind: 'verify',
      source_id: 'member',
      assigned_at: '2026-11-01T00:00:00.000Z',
      revoked_at: null,
    })),
    profiles: [],
    players: [],
    guild_role_sync_runs: [],
  };
  const calls: QueryCall[] = [];

  function from(table: string) {
    const state: {
      operation: QueryCall['operation'];
      filters: Row;
      patch: Row | null;
      row: Row | null;
      range: readonly [number, number] | null;
      or: string | null;
      limit: number | null;
    } = {
      operation: 'select',
      filters: {},
      patch: null,
      row: null,
      range: null,
      or: null,
      limit: null,
    };
    const builder: any = {};

    function rowsForTable(): Row[] {
      let rows = [...(tables[table] ?? [])];
      for (const [field, value] of Object.entries(state.filters)) {
        rows = Array.isArray(value)
          ? rows.filter((row) => value.includes(row[field] ?? null))
          : rows.filter((row) => (row[field] ?? null) === value);
      }
      return rows;
    }

    function recordCall(): QueryCall {
      const call: QueryCall = {
        table,
        operation: state.operation,
        filters: { ...state.filters },
        ...(state.range === null ? {} : { range: state.range }),
        ...(state.or === null ? {} : { or: state.or }),
        ...(state.limit === null ? {} : { limit: state.limit }),
        ...(state.operation === 'update' && state.patch !== null ? { patch: state.patch } : {}),
        ...(state.operation === 'insert' && state.row !== null ? { row: state.row } : {}),
      };
      calls.push(call);
      return call;
    }

    async function execute(): Promise<{ data: unknown; error: null }> {
      if (state.operation === 'select') {
        recordCall();
        let rows = rowsForTable();
        if (state.or !== null) rows = rows.filter((row) => matchesKeysetFilter(row, state.or!));
        if (state.range !== null) rows = rows.slice(state.range[0], state.range[1] + 1);
        if (state.limit !== null) rows = rows.slice(0, state.limit);
        return { data: rows, error: null };
      }
      recordCall();
      if (state.operation === 'insert') {
        const row = { id: `run-${calls.length}`, ...state.row };
        tables[table] = [...(tables[table] ?? []), row];
        return { data: [row], error: null };
      }
      if (state.operation === 'delete') {
        const removed = new Set(rowsForTable());
        tables[table] = (tables[table] ?? []).filter((row) => !removed.has(row));
        return { data: null, error: null };
      }
      if (state.operation === 'update' && state.patch !== null) {
        const matching = new Set(rowsForTable());
        tables[table] = (tables[table] ?? []).map((row) =>
          matching.has(row) ? { ...row, ...state.patch } : row,
        );
      }
      return { data: null, error: null };
    }

    builder.select = () => builder;
    builder.order = () => builder;
    builder.range = (start: number, end: number) => {
      state.range = [start, end];
      return builder;
    };
    builder.or = (filter: string) => {
      state.or = filter;
      return builder;
    };
    builder.limit = (count: number) => {
      state.limit = count;
      return builder;
    };
    builder.eq = (field: string, value: unknown) => {
      state.filters[field] = value;
      return builder;
    };
    builder.is = (field: string, value: unknown) => {
      state.filters[field] = value;
      return builder;
    };
    builder.in = (field: string, values: unknown[]) => {
      state.filters[field] = values;
      return builder;
    };
    builder.insert = (row: Row) => {
      state.operation = 'insert';
      state.row = row;
      return builder;
    };
    builder.upsert = (row: Row) => {
      state.operation = 'insert';
      state.row = row;
      return builder;
    };
    builder.delete = () => {
      state.operation = 'delete';
      return builder;
    };
    builder.update = (patch: Row) => {
      state.operation = 'update';
      state.patch = patch;
      return builder;
    };
    builder.maybeSingle = async () => {
      recordCall();
      return { data: rowsForTable()[0] ?? null, error: null };
    };
    builder.single = async () => {
      await execute();
      return { data: rowsForTable()[0] ?? null, error: null };
    };
    builder.then = (
      resolve: (value: Awaited<ReturnType<typeof execute>>) => unknown,
      reject?: (reason: unknown) => unknown,
    ) => execute().then(resolve, reject);
    return builder;
  }

  return { db: { from }, calls, tables };
}

function memberFor(userId: string): GuildMember {
  return {
    id: userId,
    roles: {
      cache: new Map([[MANAGED_ROLE, {}]]),
      add: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
    },
  } as unknown as GuildMember;
}

function createGuild(): Guild {
  const members = {
    fetch: vi.fn(async (userId?: string) => {
      if (userId === undefined) throw new Error('member list blocked');
      if (userId === MISSING_USER) throw { code: 10007, message: 'Unknown Member' };
      if (userId === UNRESOLVED_USER) throw new Error('gateway timeout');
      return memberFor(userId);
    }),
  };
  return {
    id: GUILD_ID,
    members,
    roles: { cache: new Map(), fetch: vi.fn(async () => undefined) },
  } as unknown as Guild;
}

describe('reconcileGuildRoles with an unavailable member list', () => {
  let fake: ReturnType<typeof createFakeDb>;
  let guild: Guild;

  beforeEach(() => {
    fake = createFakeDb();
    guild = createGuild();
  });

  it('leaves unconfirmed ledger rows open, revokes only confirmed-missing rows and records a partial run', async () => {
    const result = await reconcileGuildRoles(guild, GUILD_ID, { db: fake.db as any });

    const listFetch = (guild.members.fetch as ReturnType<typeof vi.fn>).mock.calls.find(
      (call) => call.length === 0,
    );
    expect(listFetch).toBeDefined();
    for (const userId of [PRESENT_USER, MISSING_USER, UNRESOLVED_USER]) {
      expect(guild.members.fetch).toHaveBeenCalledWith(userId);
    }

    const revokes = fake.calls.filter(
      (call) => call.table === 'guild_role_assignments' && call.operation === 'update',
    );
    // The present user was read individually and no longer holds a desired
    // role, and the missing user is confirmed absent. The unreadable user stays.
    expect(revokes.map((call) => call.filters['discord_user_id']).sort()).toEqual(
      [PRESENT_USER, MISSING_USER].sort(),
    );
    expect(revokes.every((call) => call.filters['guild_id'] === GUILD_ID)).toBe(true);

    const runUpdate = fake.calls.find(
      (call) => call.table === 'guild_role_sync_runs' && call.operation === 'update',
    );
    expect(runUpdate?.filters['guild_id']).toBe(GUILD_ID);
    expect(runUpdate?.patch).toMatchObject({ status: 'partial' });
    expect(String(runUpdate?.patch?.['last_error'])).toContain('Member list unavailable');
    expect(String(runUpdate?.patch?.['last_error'])).toContain(UNRESOLVED_USER);

    expect(result.membersNotFound).toBe(2);
    expect(result.errorCount).toBe(1);
    expect(fake.calls.filter((call) => call.operation === 'insert').every(
      (call) => call.row?.['guild_id'] === GUILD_ID,
    )).toBe(true);
  });
});

const UNVERIFIED_ROLE = '666666666666666666';

function unverifiedMember(userId: string, roleIds: readonly string[] = []): GuildMember {
  return {
    id: userId,
    guild: { id: GUILD_ID },
    roles: {
      cache: new Map(roleIds.map((roleId) => [roleId, {}])),
      add: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
    },
  } as unknown as GuildMember;
}

function createUnverifiedFakeDb(): ReturnType<typeof createFakeDb> {
  const fake = createFakeDb();
  fake.tables.guild_auto_role_configs = [
    {
      guild_id: GUILD_ID,
      role_kind: 'unverified',
      tier_key: 'unverified',
      discord_role_id: UNVERIFIED_ROLE,
      enabled: true,
      priority: 10,
    },
  ];
  fake.tables.guild_managed_roles = [
    { guild_id: GUILD_ID, discord_role_id: UNVERIFIED_ROLE, role_kind: 'unverified' },
  ];
  fake.tables.guild_role_assignments = [];
  return fake;
}

describe('unknown official role sources', () => {
  beforeEach(() => {
    (listGuildVerifiedLinks as any).mockResolvedValue([
      { discordUserId: PRESENT_USER, playerId: 'player-1', isMain: true },
    ]);
    (listActiveVerifiedLinksForDiscordUsers as any).mockResolvedValue([]);
  });

  function trophyDb(trophies: number | null): ReturnType<typeof createFakeDb> {
    const fake = createFakeDb();
    fake.tables.guild_auto_role_configs = [
      {
        guild_id: GUILD_ID,
        role_kind: 'trophy',
        tier_key: '10000',
        discord_role_id: MANAGED_ROLE,
        enabled: true,
        priority: 1,
      },
    ];
    fake.tables.guild_managed_roles = [
      { guild_id: GUILD_ID, discord_role_id: MANAGED_ROLE, role_kind: 'trophy' },
    ];
    fake.tables.guild_role_assignments = [
      {
        guild_id: GUILD_ID,
        discord_user_id: PRESENT_USER,
        discord_role_id: MANAGED_ROLE,
        profile_id: null,
        player_id: 'player-1',
        source_kind: 'trophy',
        source_id: '10000',
        assigned_at: '2026-11-01T00:00:00.000Z',
        revoked_at: null,
      },
    ];
    fake.tables.players = [{ id: 'player-1', trophies }];
    return fake;
  }

  function guildFor(member: GuildMember): Guild {
    return {
      id: GUILD_ID,
      members: {
        fetch: vi.fn(async (userId?: string) =>
          userId === undefined ? new Map([[PRESENT_USER, member]]) : member,
        ),
      },
      roles: { cache: new Map(), fetch: vi.fn(async () => undefined) },
    } as unknown as Guild;
  }

  it('preserves a held managed role when the official value is missing', async () => {
    const fake = trophyDb(null);
    const member = unverifiedMember(PRESENT_USER, [MANAGED_ROLE]);

    const result = await reconcileGuildRoles(guildFor(member), GUILD_ID, { db: fake.db as any });

    expect(member.roles.remove).not.toHaveBeenCalled();
    expect(result.rolesRemoved).toBe(0);
  });

  it('still removes the role when a known value is below every threshold', async () => {
    const fake = trophyDb(100);
    const member = unverifiedMember(PRESENT_USER, [MANAGED_ROLE]);

    const result = await reconcileGuildRoles(guildFor(member), GUILD_ID, { db: fake.db as any });

    expect(member.roles.remove).toHaveBeenCalledWith(MANAGED_ROLE, 'BrawlHub auto roles');
    expect(result.rolesRemoved).toBe(1);
  });
});

describe('unverified auto role removal after verification', () => {
  beforeEach(() => {
    (listGuildVerifiedLinks as any).mockResolvedValue([
      { discordUserId: PRESENT_USER, playerId: 'player-1', isMain: true },
    ]);
    (listActiveVerifiedLinksForDiscordUsers as any).mockResolvedValue([]);
  });

  it('removes the managed unverified role through the existing ledger plan', async () => {
    const fake = createUnverifiedFakeDb();
    fake.tables.guild_role_assignments = [
      {
        guild_id: GUILD_ID,
        discord_user_id: PRESENT_USER,
        discord_role_id: UNVERIFIED_ROLE,
        profile_id: null,
        player_id: 'player-1',
        source_kind: 'unverified',
        source_id: 'unverified',
        assigned_at: '2026-11-01T00:00:00.000Z',
        revoked_at: null,
      },
    ];
    const member = unverifiedMember(PRESENT_USER, [UNVERIFIED_ROLE]);
    const members = new Map([[PRESENT_USER, member]]);
    const guild = {
      id: GUILD_ID,
      members: { fetch: vi.fn(async (userId?: string) => (userId === undefined ? members : member)) },
      roles: { cache: new Map(), fetch: vi.fn(async () => undefined) },
    } as unknown as Guild;

    const result = await reconcileGuildRoles(guild, GUILD_ID, { db: fake.db as any });

    expect(member.roles.remove).toHaveBeenCalledWith(UNVERIFIED_ROLE, 'BrawlHub auto roles');
    expect(result.rolesRemoved).toBe(1);
    expect(
      fake.calls.some(
        (call) =>
          call.table === 'guild_role_assignments' &&
          call.operation === 'update' &&
          call.filters['discord_role_id'] === UNVERIFIED_ROLE,
      ),
    ).toBe(true);
  });

  it('also removes the unverified role through the single-user verification hook', async () => {
    const fake = createUnverifiedFakeDb();
    fake.tables.guild_role_assignments = [
      {
        guild_id: GUILD_ID,
        discord_user_id: PRESENT_USER,
        discord_role_id: UNVERIFIED_ROLE,
        profile_id: null,
        player_id: 'player-1',
        source_kind: 'unverified',
        source_id: 'unverified',
        assigned_at: '2026-11-01T00:00:00.000Z',
        revoked_at: null,
      },
    ];
    const member = unverifiedMember(PRESENT_USER, [UNVERIFIED_ROLE]);
    const guild = {
      id: GUILD_ID,
      members: { fetch: vi.fn(async () => member) },
    } as unknown as Guild;
    const client = {
      guilds: { fetch: vi.fn(async () => guild) },
    } as unknown as Client;

    const result = await reconcileGuildRolesForPlayer(GUILD_ID, PRESENT_USER, {
      db: fake.db as any,
      client,
    });

    expect(result.kind).toBe('ok');
    expect(result.rolesRemoved).toBe(1);
    expect(member.roles.remove).toHaveBeenCalledWith(UNVERIFIED_ROLE, 'BrawlHub auto roles');
  });
});

describe('unverify role restoration', () => {
  beforeEach(() => {
    (listGuildVerifiedLinks as any).mockResolvedValue([]);
    (listActiveVerifiedLinksForDiscordUsers as any).mockResolvedValue([]);
  });

  it('removes verified roles and restores the unverified role after the last link is gone', async () => {
    const fake = createUnverifiedFakeDb();
    fake.tables.guild_auto_role_configs = [
      ...(fake.tables.guild_auto_role_configs ?? []),
      {
        guild_id: GUILD_ID,
        role_kind: 'verify',
        tier_key: 'verified',
        discord_role_id: MANAGED_ROLE,
        enabled: true,
        priority: 1,
      },
    ];
    fake.tables.guild_managed_roles = [
      ...(fake.tables.guild_managed_roles ?? []),
      { guild_id: GUILD_ID, discord_role_id: MANAGED_ROLE, role_kind: 'verify' },
    ];
    fake.tables.guild_role_assignments = [
      {
        guild_id: GUILD_ID,
        discord_user_id: PRESENT_USER,
        discord_role_id: MANAGED_ROLE,
        profile_id: null,
        player_id: null,
        source_kind: 'verify',
        source_id: 'verified',
        assigned_at: '2026-11-01T00:00:00.000Z',
        revoked_at: null,
      },
    ];
    const member = unverifiedMember(PRESENT_USER, [MANAGED_ROLE]);
    const guild = {
      id: GUILD_ID,
      members: { fetch: vi.fn(async () => member) },
    } as unknown as Guild;
    const client = { guilds: { fetch: vi.fn(async () => guild) } } as unknown as Client;

    const result = await reconcileGuildRolesAfterUnverify(GUILD_ID, PRESENT_USER, {
      db: fake.db as any,
      client,
    });

    expect(result).toMatchObject({ kind: 'ok', rolesAdded: 1, rolesRemoved: 1 });
    expect(member.roles.add).toHaveBeenCalledWith(UNVERIFIED_ROLE, 'BrawlHub auto roles');
    expect(member.roles.remove).toHaveBeenCalledWith(MANAGED_ROLE, 'BrawlHub auto roles');
  });

  it('still removes managed verified roles when no unverified role is configured', async () => {
    const fake = createFakeDb();
    fake.tables.guild_role_assignments = [
      {
        guild_id: GUILD_ID,
        discord_user_id: PRESENT_USER,
        discord_role_id: MANAGED_ROLE,
        profile_id: null,
        player_id: null,
        source_kind: 'verify',
        source_id: 'member',
        assigned_at: '2026-11-01T00:00:00.000Z',
        revoked_at: null,
      },
    ];
    const member = unverifiedMember(PRESENT_USER, [MANAGED_ROLE]);
    const guild = {
      id: GUILD_ID,
      members: { fetch: vi.fn(async () => member) },
    } as unknown as Guild;
    const client = { guilds: { fetch: vi.fn(async () => guild) } } as unknown as Client;

    const result = await reconcileGuildRolesAfterUnverify(GUILD_ID, PRESENT_USER, {
      db: fake.db as any,
      client,
    });

    expect(result).toMatchObject({ kind: 'ok', rolesRemoved: 1 });
    expect(member.roles.remove).toHaveBeenCalledWith(MANAGED_ROLE, 'BrawlHub auto roles');
  });
});

describe('unverified role backfill', () => {
  beforeEach(() => {
    (listGuildVerifiedLinks as any).mockResolvedValue([]);
    (listActiveVerifiedLinksForDiscordUsers as any).mockResolvedValue([]);
  });

  it('assigns the unverified role to 300 unlinked members during a full reconcile', async () => {
    const fake = createUnverifiedFakeDb();
    const members = new Map(
      Array.from({ length: 300 }, (_, index) => {
        const id = `member-${String(index).padStart(3, '0')}`;
        return [id, unverifiedMember(id)] as const;
      }),
    );
    const guild = {
      id: GUILD_ID,
      members: { fetch: vi.fn(async () => members) },
      roles: { cache: new Map(), fetch: vi.fn(async () => undefined) },
    } as unknown as Guild;

    const result = await reconcileGuildRoles(guild, GUILD_ID, { db: fake.db as any });

    expect(result.rolesAdded).toBe(300);
    for (const member of members.values()) {
      expect(member.roles.add).toHaveBeenCalledWith(UNVERIFIED_ROLE, 'BrawlHub auto roles');
    }
    expect(
      fake.calls.filter(
        (call) =>
          call.table === 'guild_role_assignments' &&
          call.operation === 'insert' &&
          call.row?.['source_kind'] === 'unverified',
      ),
    ).toHaveLength(300);
  });
});

describe('unverified join handler', () => {
  beforeEach(() => {
    (listGuildVerifiedLinks as any).mockResolvedValue([]);
    (listActiveVerifiedLinksForDiscordUsers as any).mockResolvedValue([]);
  });

  it('assigns the enabled unverified role to an unlinked member and records it', async () => {
    const fake = createUnverifiedFakeDb();
    const member = unverifiedMember(PRESENT_USER);

    await expect(assignUnverifiedRoleOnJoin(member, { db: fake.db as any })).resolves.toBe('assigned');

    expect(member.roles.add).toHaveBeenCalledWith(UNVERIFIED_ROLE, 'BrawlHub auto roles');
    const insert = fake.calls.find(
      (call) => call.table === 'guild_role_assignments' && call.operation === 'insert',
    );
    expect(insert?.row).toMatchObject({
      guild_id: GUILD_ID,
      discord_user_id: PRESENT_USER,
      source_kind: 'unverified',
      source_id: 'unverified',
    });
  });

  it('does not assign to a member with a verified main link', async () => {
    (listGuildVerifiedLinks as any).mockResolvedValue([
      { discordUserId: PRESENT_USER, playerId: 'player-1', isMain: true },
    ]);
    (listActiveVerifiedLinksForDiscordUsers as any).mockResolvedValue([]);
    const fake = createUnverifiedFakeDb();
    const member = unverifiedMember(PRESENT_USER);

    await expect(assignUnverifiedRoleOnJoin(member, { db: fake.db as any })).resolves.toBe('verified');
    expect(member.roles.add).not.toHaveBeenCalled();
  });

  it('never throws into the Gateway emitter', async () => {
    const emitter = new EventEmitter() as unknown as Client;
    const handler = vi.fn(async () => 'failed' as const);
    registerGuildMemberAddUnverifiedRole(emitter, handler);
    const member = unverifiedMember(PRESENT_USER);

    emitter.emit('guildMemberAdd', member);
    await vi.waitFor(() => expect(handler).toHaveBeenCalledWith(member));
  });
});

describe('verified members outside tracked clubs', () => {
  beforeEach(() => {
    (listGuildVerifiedLinks as any).mockResolvedValue([]);
    (listActiveVerifiedLinksForDiscordUsers as any).mockResolvedValue([]);
  });

  it('assigns verified stat roles from an active link with no club membership', async () => {
    const fake = createFakeDb();
    fake.tables.guild_auto_role_configs = [
      {
        guild_id: GUILD_ID,
        role_kind: 'verify',
        tier_key: 'verified',
        discord_role_id: MANAGED_ROLE,
        enabled: true,
        priority: 1,
      },
    ];
    fake.tables.guild_role_assignments = [];
    fake.tables.profiles = [{ id: 'profile-1', discord_user_id: PRESENT_USER }];
    fake.tables.players = [{ id: 'player-1', trophies: 10000 }];
    (listActiveVerifiedLinksForDiscordUsers as any).mockResolvedValue([
      {
        verificationId: 'v-1',
        playerId: 'player-1',
        discordUserId: PRESENT_USER,
        discordUsername: 'Doom',
        tag: 'PYQLQCLU0',
        name: 'Doom!',
        isMain: true,
        method: 'api_snapshot',
        verifiedAt: '2026-11-29T00:00:00.000Z',
      },
    ]);

    const member = unverifiedMember(PRESENT_USER);
    const guild = {
      id: GUILD_ID,
      members: {
        fetch: vi.fn(async (userId?: string) =>
          userId === undefined ? new Map([[PRESENT_USER, member]]) : member,
        ),
      },
      roles: { cache: new Map(), fetch: vi.fn(async () => undefined) },
    } as unknown as Guild;

    const result = await reconcileGuildRoles(guild, GUILD_ID, { db: fake.db as any });

    expect(member.roles.add).toHaveBeenCalledWith(MANAGED_ROLE, 'BrawlHub auto roles');
    expect(result.rolesAdded).toBe(1);
  });

  it('rechecks bot permissions before assigning a managed role', async () => {
    const fake = createFakeDb();
    fake.tables.guild_auto_role_configs = [
      {
        guild_id: GUILD_ID,
        role_kind: 'verify',
        tier_key: 'verified',
        discord_role_id: MANAGED_ROLE,
        enabled: true,
        priority: 1,
      },
    ];
    fake.tables.guild_role_assignments = [];
    fake.tables.profiles = [{ id: 'profile-1', discord_user_id: PRESENT_USER }];
    fake.tables.players = [{ id: 'player-1', trophies: 10000 }];
    (listActiveVerifiedLinksForDiscordUsers as any).mockResolvedValue([
      {
        verificationId: 'v-1',
        playerId: 'player-1',
        discordUserId: PRESENT_USER,
        discordUsername: 'Doom',
        tag: 'PYQLQCLU0',
        name: 'Doom!',
        isMain: true,
        method: 'api_snapshot',
        verifiedAt: '2026-11-29T00:00:00.000Z',
      },
    ]);

    const member = unverifiedMember(PRESENT_USER);
    const guild = {
      id: GUILD_ID,
      members: {
        me: { permissions: { has: vi.fn(() => false) }, roles: { highest: { position: 10 } } },
        fetch: vi.fn(async (userId?: string) =>
          userId === undefined ? new Map([[PRESENT_USER, member]]) : member,
        ),
      },
      roles: {
        cache: new Map([[MANAGED_ROLE, { position: 5 }]]),
        fetch: vi.fn(async () => undefined),
      },
    } as unknown as Guild;
    (member as { guild?: Guild }).guild = guild;

    const result = await reconcileGuildRoles(guild, GUILD_ID, { db: fake.db as any });

    expect(member.roles.add).not.toHaveBeenCalled();
    expect(result.rolesAdded).toBe(0);
    expect(result.errorCount).toBe(1);
  });

  it('keyset-pages the active assignment ledger past the REST row cap', async () => {
    const fake = createFakeDb();
    fake.tables.guild_role_assignments = Array.from({ length: 1200 }, (_, index) => ({
      guild_id: GUILD_ID,
      discord_user_id: PRESENT_USER,
      discord_role_id: MANAGED_ROLE,
      profile_id: null,
      player_id: null,
      source_kind: 'verify',
      source_id: 'member',
      assigned_at: new Date(Date.parse('2026-11-01T00:00:00.000Z') + index).toISOString(),
      revoked_at: null,
    }));
    (listGuildVerifiedLinks as any).mockResolvedValue([
      {
        verificationId: 'v-1',
        playerId: 'player-1',
        discordUserId: PRESENT_USER,
        discordUsername: 'Alpha',
        tag: 'YQPQ0Q2CL',
        name: 'Alpha',
        isMain: true,
        method: 'api_snapshot',
        verifiedAt: '2026-11-29T00:00:00.000Z',
      },
    ]);
    (listActiveVerifiedLinksForDiscordUsers as any).mockResolvedValue([]);

    const member = memberFor(PRESENT_USER);
    const guild = {
      id: GUILD_ID,
      members: { fetch: vi.fn(async () => member) },
      roles: { cache: new Map(), fetch: vi.fn(async () => undefined) },
    } as unknown as Guild;
    const client = { guilds: { fetch: vi.fn(async () => guild) } } as unknown as Client;

    const result = await reconcileGuildRolesForPlayer(GUILD_ID, PRESENT_USER, {
      db: fake.db as any,
      client,
    });

    expect(result.kind).toBe('ok');
    const reads = fake.calls.filter(
      (call) => call.table === 'guild_role_assignments' && call.operation === 'select',
    );
    expect(reads).toHaveLength(3);
    expect(reads[0]?.or).toBeUndefined();
    expect(reads.slice(1).every((call) => call.or?.includes('assigned_at.gt.'))).toBe(true);
    expect(reads.every((call) => call.limit === 500)).toBe(true);
  });
});

describe('individual auto-role rules', () => {
  beforeEach(() => {
    (listGuildVerifiedLinks as any).mockResolvedValue([]);
    (listActiveVerifiedLinksForDiscordUsers as any).mockResolvedValue([]);
  });

  const actor = {
    profileId: 'profile-1',
    discordUserId: '983248496884875286',
    globalRole: 'admin',
    clubRole: 'owner',
  } as any;

  it('saves, toggles and clears one rule without rewriting other defaults', async () => {
    const fake = createFakeDb();
    fake.tables.guild_auto_role_configs = [
      {
        guild_id: GUILD_ID,
        role_kind: 'trophy',
        tier_key: '20000',
        discord_role_id: MANAGED_ROLE,
        enabled: true,
        priority: 220,
      },
    ];
    fake.tables.guild_managed_roles = [
      { guild_id: GUILD_ID, discord_role_id: MANAGED_ROLE, role_kind: 'trophy' },
    ];

    const saved = await saveAutoRoleRule(
      { guildId: GUILD_ID, kind: 'unverified', tierKey: 'unverified', roleId: UNVERIFIED_ROLE, actor },
      { db: fake.db as any },
    );
    expect(saved).toMatchObject({
      kind: 'unverified',
      tierKey: 'unverified',
      roleId: UNVERIFIED_ROLE,
      enabled: true,
    });
    expect(fake.tables.guild_auto_role_configs).toHaveLength(2);
    expect(fake.tables.guild_managed_roles).toHaveLength(2);

    const disabled = await setAutoRoleRuleEnabled(
      { guildId: GUILD_ID, kind: 'unverified', tierKey: 'unverified', enabled: false, actor },
      { db: fake.db as any },
    );
    expect(disabled?.enabled).toBe(false);
    expect(
      fake.tables.guild_auto_role_configs.find((row) => row['role_kind'] === 'trophy')?.['enabled'],
    ).toBe(true);

    await clearAutoRoleRule(
      { guildId: GUILD_ID, kind: 'unverified', tierKey: 'unverified', actor },
      { db: fake.db as any },
    );
    expect(
      await getAutoRoleRule(GUILD_ID, 'unverified', 'unverified', { db: fake.db as any }),
    ).toBeNull();
    expect(fake.tables.guild_auto_role_configs).toHaveLength(1);
    expect(fake.tables.guild_auto_role_configs[0]?.['role_kind']).toBe('trophy');
  });
});

describe('configured auto-role guild scope', () => {
  it('returns every guild past the config row cap', async () => {
    const fake = createFakeDb();
    fake.tables.guild_auto_role_configs = Array.from({ length: 1505 }, (_, index) => ({
      guild_id: String(100_000_000_000_000_000n + BigInt(index)),
      role_kind: 'verify',
      tier_key: 'member',
      discord_role_id: MANAGED_ROLE,
      enabled: true,
      priority: 1,
    }));

    const guildIds = await listConfiguredAutoRoleGuildIds(fake.db as any);

    expect(guildIds).toHaveLength(1505);
    expect(guildIds[0]).toBe('100000000000000000');
    expect(guildIds[1504]).toBe('100000000000001504');
  });
});
