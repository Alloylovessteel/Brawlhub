import { describe, expect, it } from 'vitest';
import {
  canInspectIdentityLinks,
  loadTrackedMembers,
  normalizeMemberSearchQuery,
  resolveMembershipActor,
  searchTrackedMembersByDiscord,
  searchTrackedMembersByPlayer,
} from './service';

type Row = Record<string, unknown>;
type Tables = Record<string, Row[]>;

interface RpcCall {
  readonly name: string;
  readonly args: Row;
}

function asText(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function splitTopLevel(expression: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let escaped = false;
  let current = '';
  for (const character of expression) {
    if (escaped) {
      current += character;
      escaped = false;
    } else if (character === '\\') {
      current += character;
      escaped = true;
    } else if (character === '"') {
      quoted = !quoted;
      current += character;
    } else if (!quoted && character === '(') {
      depth += 1;
      current += character;
    } else if (!quoted && character === ')') {
      depth -= 1;
      current += character;
    } else if (!quoted && depth === 0 && character === ',') {
      parts.push(current);
      current = '';
    } else {
      current += character;
    }
  }
  parts.push(current);
  return parts;
}

function filterValue(raw: string): string {
  const value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  return value.replace(/\\(.)/g, '$1');
}

function matchesLeaf(row: Row, leaf: string): boolean {
  const match = /^(\w+)\.(eq|gt|gte|lt|lte|ilike)\.(.*)$/.exec(leaf.trim());
  if (match === null) return false;
  const field = match[1] ?? '';
  const operator = match[2];
  const value = filterValue(match[3] ?? '');
  const actual = String(row[field] ?? '');
  if (operator === 'ilike') {
    return actual.toLowerCase().includes(value.replace(/^%|%$/g, '').toLowerCase());
  }
  if (operator === 'eq') return actual === value;
  if (operator === 'gt') return actual > value;
  if (operator === 'gte') return actual >= value;
  if (operator === 'lt') return actual < value;
  return actual <= value;
}

function matchesFilter(row: Row, expression: string): boolean {
  const trimmed = expression.trim();
  const andMatch = /^and\((.*)\)$/.exec(trimmed);
  if (andMatch !== null) {
    return splitTopLevel(andMatch[1] ?? '').every((part) => matchesFilter(row, part));
  }
  const orMatch = /^or\((.*)\)$/.exec(trimmed);
  if (orMatch !== null) {
    return splitTopLevel(orMatch[1] ?? '').some((part) => matchesFilter(row, part));
  }
  const parts = splitTopLevel(trimmed);
  if (parts.length > 1) return parts.some((part) => matchesFilter(row, part));
  return matchesLeaf(row, parts[0] ?? trimmed);
}

const NOW = new Date('2026-11-18T12:00:00.000Z');
const CLUB_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CLUB_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PLAYER_A = '11111111-1111-4111-8111-111111111111';
const PLAYER_B = '22222222-2222-4222-8222-222222222222';
const STAFF_PROFILE = '33333333-3333-4333-8333-333333333333';
const MEMBER_PROFILE = '44444444-4444-4444-8444-444444444444';
const TARGET_PROFILE = '55555555-5555-4555-8555-555555555555';
const STAFF_DISCORD = '111111111111111111';
const MEMBER_DISCORD = '222222222222222222';
const TARGET_DISCORD = '333333333333333333';
const TAG_ALPHABET = '0289CGJLPQRUVY';

function tagFor(index: number): string {
  let value = index;
  let suffix = '';
  do {
    suffix = TAG_ALPHABET[value % TAG_ALPHABET.length] + suffix;
    value = Math.floor(value / TAG_ALPHABET.length);
  } while (value > 0);
  return `C${suffix.padStart(2, '0')}`;
}

function clubIdFor(index: number): string {
  return `cccccccc-cccc-4ccc-8ccc-${String(index).padStart(12, '0')}`;
}

function createFakeDb(initialTables: Tables) {
  const queriedTables: string[] = [];
  const rpcCalls: RpcCall[] = [];
  const queries: Array<{ table: string; orExpression: string | null; limit: number | null }> = [];
  const tables: Tables = { ...initialTables };

  function from(table: string) {
    queriedTables.push(table);
    const state = {
      filters: {} as Row,
      inFilters: [] as Array<{ field: string; values: unknown[] }>,
      gtFilters: [] as Array<{ field: string; value: unknown }>,
      orExpression: null as string | null,
      orders: [] as Array<{ field: string; ascending: boolean }>,
      maybeSingle: false,
      limit: null as number | null,
      range: null as { from: number; to: number } | null,
    };

    async function execute(): Promise<{ data: unknown; error: { message: string } | null }> {
      queries.push({ table, orExpression: state.orExpression, limit: state.limit });
      let rows = [...(tables[table] ?? [])];
      for (const [field, value] of Object.entries(state.filters)) {
        rows = rows.filter((row) => (row[field] ?? null) === value);
      }
      for (const filter of state.inFilters) {
        rows = rows.filter((row) => filter.values.includes(row[filter.field]));
      }
      for (const filter of state.gtFilters) {
        rows = rows.filter((row) => String(row[filter.field] ?? '') > String(filter.value));
      }
      if (state.orExpression !== null) {
        rows = rows.filter((row) => matchesFilter(row, state.orExpression ?? ''));
      }
      for (const order of [...state.orders].reverse()) {
        rows = rows.sort((first, second) => {
          const left = String(first[order.field] ?? '');
          const right = String(second[order.field] ?? '');
          return order.ascending ? left.localeCompare(right) : right.localeCompare(left);
        });
      }
      if (state.range !== null) {
        rows = rows.slice(state.range.from, state.range.to + 1);
      } else if (state.limit !== null) rows = rows.slice(0, state.limit);
      return { data: state.maybeSingle ? (rows[0] ?? null) : rows, error: null };
    }

    const builder = {
      select: () => builder,
      eq: (field: string, value: unknown) => {
        state.filters[field] = value;
        return builder;
      },
      is: (field: string, value: unknown) => {
        state.filters[field] = value;
        return builder;
      },
      in: (field: string, values: unknown[]) => {
        state.inFilters.push({ field, values });
        return builder;
      },
      gt: (field: string, value: unknown) => {
        state.gtFilters.push({ field, value });
        return builder;
      },
      or: (expression: string) => {
        state.orExpression = expression;
        return builder;
      },
      order: (field: string, options: { ascending?: boolean } = {}) => {
        state.orders.push({ field, ascending: options.ascending !== false });
        return builder;
      },
      limit: (value: number) => {
        state.limit = value;
        return builder;
      },
      range: (from: number, to: number) => {
        state.range = { from, to };
        return builder;
      },
      maybeSingle: () => {
        state.maybeSingle = true;
        return execute();
      },
      then: (
        resolve: (value: { data: unknown; error: { message: string } | null }) => unknown,
        reject?: (reason: unknown) => unknown,
      ) => execute().then(resolve, reject),
    };
    return builder;
  }

  async function rpc(name: string, args: Row = {}) {
    rpcCalls.push({ name, args: { ...args } });
    if (name !== 'player_search_scoped') return { data: [], error: null };

    const clubIds = (Array.isArray(args['p_club_ids']) ? args['p_club_ids'] : []).map(String);
    const allowed = new Set<string>();
    for (const row of tables['club_memberships'] ?? []) {
      if (!clubIds.includes(String(row['club_id']))) continue;
      const playerId = asText(row['player_id']);
      if (playerId !== null) allowed.add(playerId);
    }
    const search = asText(args['p_search'])?.trim().replace(/^#+/, '').toLowerCase() ?? '';
    let rows = (tables['players'] ?? []).filter((row) => {
      const id = asText(row['id']);
      if (id === null || !allowed.has(id)) return false;
      if (search === '') return true;
      return `${asText(row['tag']) ?? ''} ${asText(row['name']) ?? ''}`.toLowerCase().includes(search);
    });
    rows = rows.sort((first, second) =>
      String(first['name']).localeCompare(String(second['name'])) ||
      String(first['id']).localeCompare(String(second['id'])),
    );
    const afterName = asText(args['p_after_name']);
    const afterId = asText(args['p_after_id']);
    if (afterName !== null) {
      rows = rows.filter((row) =>
        String(row['name']) > afterName ||
        (String(row['name']) === afterName && afterId !== null && String(row['id']) > afterId),
      );
    }
    const limit = Math.min(Math.max(Number(args['p_limit'] ?? 25), 1), 25);
    return { data: rows.slice(0, limit).map((player) => ({ player })), error: null };
  }

  return { from, rpc, queriedTables, rpcCalls, queries, tables };
}

function playerRow(overrides: Row = {}): Row {
  return {
    id: PLAYER_A,
    tag: '2C0Y',
    name: 'Alpha',
    trophies: 5000,
    highest_trophies: 5200,
    exp_level: 35,
    last_synced_at: '2026-11-18T11:55:00.000Z',
    ...overrides,
  };
}

function clubRef(clubId: string, overrides: Row = {}): Row {
  return {
    id: clubId,
    tag: clubId === CLUB_A ? '8QCL' : '9QVR',
    name: clubId === CLUB_A ? 'Alpha Club' : 'Beta Club',
    ...overrides,
  };
}

function membershipRow(
  player: Row,
  clubId: string,
  overrides: Row = {},
) {
  return {
    id: `membership-${clubId}-${player['tag']}`,
    club_id: clubId,
    player_id: player['id'],
    role: 'member',
    valid_from: '2026-11-01T00:00:00.000Z',
    valid_to: null,
    player,
    club: clubRef(clubId),
    ...overrides,
  };
}

function baseTables(): Tables {
  return {
    clubs: [clubRef(CLUB_A), clubRef(CLUB_B)],
    players: [playerRow()],
    club_memberships: [membershipRow(playerRow(), CLUB_A)],
    profiles: [],
    user_roles: [],
    player_verifications: [],
  };
}

function options(db: ReturnType<typeof createFakeDb>) {
  return { db: db as never, now: NOW };
}

describe('membership service — tracked members', () => {
  it('lists current, historical and incomplete memberships with a club filter', async () => {
    const alpha = playerRow();
    const bravo = playerRow({
      id: PLAYER_B,
      tag: 'Q8VR',
      name: 'Bravo',
      last_synced_at: '2026-10-01T00:00:00.000Z',
    });
    const db = createFakeDb(baseTables());
    db.tables['players'] = [alpha, bravo];
    db.tables['club_memberships'] = [
      membershipRow(alpha, CLUB_A),
      membershipRow(bravo, CLUB_A, {
        valid_from: '2026-09-01T00:00:00.000Z',
        valid_to: '2026-10-01T00:00:00.000Z',
      }),
      membershipRow(alpha, CLUB_B, {
        valid_from: '2026-08-01T00:00:00.000Z',
        valid_to: '2026-09-01T00:00:00.000Z',
      }),
      membershipRow(bravo, CLUB_B, { valid_from: null }),
    ];

    const all = await loadTrackedMembers({}, options(db));
    expect(all.kind).toBe('ok');
    if (all.kind !== 'ok') return;
    expect(all.value.records).toHaveLength(4);
    expect(all.value.currentCount).toBe(1);
    expect(all.value.historicalCount).toBe(3);
    expect(all.value.records[0]?.status).toBe('current');
    expect(all.value.records.some((record) => record.status === 'past')).toBe(true);
    expect(all.value.records.some((record) => record.status === 'incomplete')).toBe(true);

    const filtered = await loadTrackedMembers({ tag: '#9QVR' }, options(db));
    expect(filtered.kind).toBe('ok');
    if (filtered.kind !== 'ok') return;
    expect(filtered.value.club?.id).toBe(CLUB_B);
    expect(filtered.value.records).toHaveLength(2);
    expect(filtered.value.records.every((record) => record.club.tag === '9QVR')).toBe(true);
  });

  it('rejects invalid and unregistered club tags', async () => {
    const db = createFakeDb(baseTables());
    const invalid = await loadTrackedMembers({ tag: 'not-a-tag' }, options(db));
    expect(invalid.kind).toBe('invalid-tag');

    const unregistered = await loadTrackedMembers({ tag: 'QQQQ' }, options(db));
    expect(unregistered.kind).toBe('unregistered');
  });

  it('returns an empty view when no clubs are registered', async () => {
    const db = createFakeDb({ ...baseTables(), clubs: [] });
    const result = await loadTrackedMembers({}, options(db));
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') return;
    expect(result.value.records).toEqual([]);
    expect(result.value.currentCount).toBe(0);
  });
});

describe('membership service — player search', () => {
  it('validates queries and reports empty results without API calls', async () => {
    const db = createFakeDb(baseTables());
    expect(normalizeMemberSearchQuery(' ab ')).toBe('ab');
    expect(normalizeMemberSearchQuery('a')).toBeNull();
    expect(normalizeMemberSearchQuery('a\n b')).toBeNull();
    expect(normalizeMemberSearchQuery('x'.repeat(33))).toBeNull();

    const invalid = await searchTrackedMembersByPlayer('a', options(db));
    expect(invalid.kind).toBe('invalid-input');

    db.tables['players'] = [];
    const empty = await searchTrackedMembersByPlayer('nobody', options(db));
    expect(empty.kind).toBe('ok');
    if (empty.kind !== 'ok') return;
    expect(empty.value.entries).toEqual([]);
    expect(db.queriedTables).not.toContain('club_memberships');
  });

  it('finds players by name and tag and removes duplicate rows', async () => {
    const alpha = playerRow();
    const duplicate = playerRow();
    const db = createFakeDb(baseTables());
    db.tables['players'] = [alpha, duplicate];
    db.tables['club_memberships'] = [membershipRow(alpha, CLUB_A)];

    const byName = await searchTrackedMembersByPlayer('alpha', options(db));
    expect(byName.kind).toBe('ok');
    if (byName.kind !== 'ok') return;
    expect(byName.value.entries).toHaveLength(1);
    expect(byName.value.entries[0]?.playerTag).toBe('2C0Y');
    expect(byName.value.entries[0]?.currentClub?.tag).toBe('8QCL');

    const byTag = await searchTrackedMembersByPlayer('#2c0y', options(db));
    expect(byTag.kind).toBe('ok');
    if (byTag.kind !== 'ok') return;
    expect(byTag.value.query).toBe('#2c0y');
    expect(byTag.value.entries).toHaveLength(1);
  });

  it('applies guild scope before the tracked-player row cap', async () => {
    const alpha = playerRow({ name: 'Alpha In Guild' });
    const foreign = Array.from({ length: 30 }, (_, index) =>
      playerRow({
        id: `foreign-${index}`,
        tag: `F${index}`,
        name: `Alpha Foreign ${String(index).padStart(2, '0')}`,
      }),
    );
    const db = createFakeDb(baseTables());
    db.tables.clubs = [
      clubRef(CLUB_A, { guild_id: 'guild-1' }),
      clubRef(CLUB_B, { guild_id: 'guild-other' }),
    ];
    db.tables.players = [...foreign, alpha];
    db.tables.club_memberships = [
      membershipRow(alpha, CLUB_A),
      ...foreign.map((player) => membershipRow(player, CLUB_B)),
    ];

    const result = await searchTrackedMembersByPlayer('alpha', {
      ...options(db),
      guildId: 'guild-1',
    });

    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') return;
    expect(result.value.entries.map((entry) => entry.playerTag)).toEqual(['2C0Y']);
  });

  it('reaches later guild matches through bounded keyset RPC pages', async () => {
    const total = 320;
    const players = Array.from({ length: total }, (_, index) =>
      playerRow({
        id: `player-${String(index).padStart(3, '0')}`,
        tag: tagFor(index),
        name: `Alpha ${String(index).padStart(3, '0')}`,
      }),
    );
    const db = createFakeDb(baseTables());
    db.tables.clubs = [clubRef(CLUB_A, { guild_id: 'guild-1' })];
    db.tables.players = players;
    db.tables.club_memberships = players.map((player) => membershipRow(player, CLUB_A));

    const result = await searchTrackedMembersByPlayer('alpha', {
      ...options(db),
      guildId: 'guild-1',
    });

    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') return;
    expect(result.value.entries).toHaveLength(total);
    expect(result.value.entries[0]?.playerName).toBe('Alpha 000');
    expect(result.value.entries[total - 1]?.playerName).toBe('Alpha 319');

    const calls = db.rpcCalls.filter((call) => call.name === 'player_search_scoped');
    expect(calls.length).toBeGreaterThan(8);
    expect(calls.length).toBeLessThanOrEqual(200);
    expect(calls[0]?.args['p_after_name']).toBeNull();
    expect(calls[0]?.args['p_after_id']).toBeNull();
    expect(calls[0]?.args['p_limit']).toBe(25);
    for (let index = 1; index < calls.length; index += 1) {
      const lastIndex = index * 25 - 1;
      expect(calls[index]?.args['p_after_name']).toBe(
        `Alpha ${String(lastIndex).padStart(3, '0')}`,
      );
      expect(calls[index]?.args['p_after_id']).toBe(
        `player-${String(lastIndex).padStart(3, '0')}`,
      );
    }
    expect(db.queriedTables).not.toContain('players');
  });

  it('reaches later unscoped matches through REST keyset pages', async () => {
    const total = 320;
    const players = Array.from({ length: total }, (_, index) =>
      playerRow({
        id: `player-${String(index).padStart(3, '0')}`,
        tag: tagFor(index),
        name: `Alpha ${String(index).padStart(3, '0')}`,
      }),
    );
    const db = createFakeDb(baseTables());
    db.tables.players = players;
    db.tables.club_memberships = players.map((player) => membershipRow(player, CLUB_A));

    const result = await searchTrackedMembersByPlayer('alpha', options(db));

    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') return;
    expect(result.value.entries).toHaveLength(total);
    expect(result.value.entries[total - 1]?.playerName).toBe('Alpha 319');

    const searchQueries = db.queries.filter((query) => query.table === 'players');
    expect(searchQueries.length).toBeGreaterThan(8);
    expect(searchQueries.length).toBeLessThanOrEqual(200);
    expect(searchQueries[0]?.orExpression).toContain('tag.ilike.%alpha%');
    expect(searchQueries[1]?.orExpression).toContain('name.gt."Alpha 024"');
    expect(searchQueries[1]?.orExpression).toContain('id.gt."player-024"');
  });

  it('pages membership enrichment past the 1000-row REST cap', async () => {
    const total = 110;
    const clubIds = Array.from({ length: 10 }, (_, index) => clubIdFor(index));
    const players = Array.from({ length: total }, (_, index) =>
      playerRow({
        id: `player-${String(index).padStart(3, '0')}`,
        tag: tagFor(index),
        name: `Alpha ${String(index).padStart(3, '0')}`,
      }),
    );
    const db = createFakeDb({
      ...baseTables(),
      clubs: clubIds.map((id, index) =>
        clubRef(id, {
          tag: tagFor(400 + index),
          name: `Club ${index}`,
          guild_id: 'guild-1',
        }),
      ),
    });
    db.tables.players = players;
    db.tables.club_memberships = players.flatMap((player) =>
      clubIds.map((clubId, index) =>
        membershipRow(player, clubId, {
          valid_from: index === 0 ? '2026-11-17T00:00:00.000Z' : '2026-10-01T00:00:00.000Z',
          valid_to: index === 0 ? null : '2026-10-15T00:00:00.000Z',
        }),
      ),
    );

    const result = await searchTrackedMembersByPlayer('alpha', {
      ...options(db),
      guildId: 'guild-1',
    });

    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') return;
    expect(result.value.entries).toHaveLength(total);
    expect(result.value.entries[total - 1]?.currentClub?.tag).toBe(clubRef(clubIds[0] ?? '').tag);

    const enrichmentQueries = db.queries.filter(
      (query) => query.table === 'club_memberships' && query.orExpression === null,
    );
    expect(enrichmentQueries.some((query) => query.limit === 1000)).toBe(true);
    expect(enrichmentQueries.length).toBeGreaterThanOrEqual(3);
  });

  it('prefers the current club when a player has multiple memberships', async () => {
    const alpha = playerRow();
    const db = createFakeDb(baseTables());
    db.tables['players'] = [alpha];
    db.tables['club_memberships'] = [
      membershipRow(alpha, CLUB_A),
      membershipRow(alpha, CLUB_B, {
        valid_to: '2026-10-01T00:00:00.000Z',
        valid_from: '2026-09-01T00:00:00.000Z',
      }),
    ];

    const result = await searchTrackedMembersByPlayer('alpha', options(db));
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') return;
    expect(result.value.entries[0]?.currentClub?.tag).toBe('8QCL');
  });

  it('does not present an incomplete membership as a current club', async () => {
    const alpha = playerRow();
    const db = createFakeDb(baseTables());
    db.tables['players'] = [alpha];
    db.tables['club_memberships'] = [membershipRow(alpha, CLUB_A, { valid_from: null })];

    const result = await searchTrackedMembersByPlayer('alpha', options(db));
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') return;
    expect(result.value.entries[0]?.currentClub).toBeNull();
  });
});

describe('membership service — Discord identity search', () => {
  function identityTables(): Tables {
    return {
      ...baseTables(),
      profiles: [
        { id: STAFF_PROFILE, discord_user_id: STAFF_DISCORD },
        { id: MEMBER_PROFILE, discord_user_id: MEMBER_DISCORD },
        { id: TARGET_PROFILE, discord_user_id: TARGET_DISCORD },
      ],
      user_roles: [
        { user_id: STAFF_PROFILE, scope: 'global', club_id: null, role: 'staff' },
        { user_id: MEMBER_PROFILE, scope: 'global', club_id: null, role: 'member' },
      ],
      player_verifications: [
        {
          id: 'verification-1',
          profile_id: TARGET_PROFILE,
          player_id: PLAYER_A,
          status: 'active',
          verified_at: '2026-11-17T00:00:00.000Z',
          player: playerRow(),
        },
      ],
    };
  }

  it('allows global staff to inspect active identity links only', async () => {
    const db = createFakeDb(identityTables());
    db.tables['club_memberships'] = [membershipRow(playerRow(), CLUB_A)];

    const result = await searchTrackedMembersByDiscord(TARGET_DISCORD, STAFF_DISCORD, options(db));
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') return;
    expect(result.value.mode).toBe('discord');
    expect(result.value.identityContext).toBe(true);
    expect(result.value.entries).toHaveLength(1);
    expect(result.value.entries[0]?.playerTag).toBe('2C0Y');
  });

  it('allows a user to inspect only their own identity links', async () => {
    const db = createFakeDb(identityTables());
    db.tables['profiles'] = [
      { id: TARGET_PROFILE, discord_user_id: TARGET_DISCORD },
    ];
    db.tables['player_verifications'] = [
      {
        id: 'verification-self',
        profile_id: TARGET_PROFILE,
        player_id: PLAYER_A,
        status: 'active',
        verified_at: '2026-11-17T00:00:00.000Z',
        player: playerRow(),
      },
    ];

    const result = await searchTrackedMembersByDiscord(TARGET_DISCORD, TARGET_DISCORD, options(db));
    expect(result.kind).toBe('ok');
  });

  it('forbids ordinary members from looking up another Discord user', async () => {
    const db = createFakeDb(identityTables());
    const actor = await resolveMembershipActor(MEMBER_DISCORD, options(db));
    expect(canInspectIdentityLinks(actor)).toBe(false);

    const result = await searchTrackedMembersByDiscord(TARGET_DISCORD, MEMBER_DISCORD, options(db));
    expect(result.kind).toBe('forbidden');
    expect(db.queriedTables).not.toContain('player_verifications');
  });

  it('reports missing links, revoked links and invalid Discord IDs safely', async () => {
    const noProfileDb = createFakeDb(identityTables());
    noProfileDb.tables['profiles'] = [
      { id: STAFF_PROFILE, discord_user_id: STAFF_DISCORD },
    ];
    const noProfile = await searchTrackedMembersByDiscord(TARGET_DISCORD, STAFF_DISCORD, options(noProfileDb));
    expect(noProfile.kind).toBe('no-identity-link');

    const revokedDb = createFakeDb(identityTables());
    revokedDb.tables['player_verifications'] = [];
    const revoked = await searchTrackedMembersByDiscord(TARGET_DISCORD, STAFF_DISCORD, options(revokedDb));
    expect(revoked.kind).toBe('no-identity-link');

    const invalid = await searchTrackedMembersByDiscord('not-a-snowflake', STAFF_DISCORD, options(revokedDb));
    expect(invalid.kind).toBe('invalid-input');
  });
});
