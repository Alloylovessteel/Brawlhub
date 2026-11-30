import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  deleteUserDataForDiscordUser,
  findVerifiedPlayerForDiscordUser,
  linkPlayerManually,
  listActiveVerifiedLinksForDiscordUsers,
  listGuildVerifiedLinks,
  listLinkedAccounts,
  revokeVerification,
  setMainVerification,
} from './service';
import { clearVerificationOperationLocksForTests } from './operation-lock';

type Response = { readonly data: unknown; readonly error: unknown };
interface TableResponse {
  readonly select?: Response;
  readonly selectQueue?: readonly Response[];
  readonly update?: Response;
}

interface FakeDb {
  readonly client: SupabaseClient;
  readonly updates: Array<{ readonly table: string; readonly payload: Record<string, unknown> }>;
  readonly rpcs: Array<{ readonly name: string; readonly args: Record<string, unknown> }>;
  readonly orExpressions: string[];
  rpcResult: Response;
  readonly authDeletes: string[];
  setRpcQueue(results: readonly Response[]): void;
  setAuthDeleteResult(result: unknown): void;
  setAuthDeleteError(error: unknown): void;
}

function fakeDb(tables: Record<string, TableResponse>): FakeDb {
  const updates: FakeDb['updates'] = [];
  const rpcs: FakeDb['rpcs'] = [];
  const orExpressions: string[] = [];
  const authDeletes: string[] = [];
  let authDeleteResult: unknown = { data: { user: {} }, error: null };
  let authDeleteError: unknown = undefined;
  const fakeDbState: { rpcResult: Response } = { rpcResult: { data: true, error: null } };
  let rpcQueue: Response[] = [];
  const selectCursors: Record<string, number> = {};

  function nextSelect(table: string): Response {
    const config = tables[table];
    if (config?.selectQueue !== undefined) {
      const index = selectCursors[table] ?? 0;
      selectCursors[table] = index + 1;
      return config.selectQueue[index] ?? { data: null, error: null };
    }
    return config?.select ?? { data: null, error: null };
  }

  class Query {
    private mode: 'select' | 'update' | 'delete' = 'select';

    constructor(private readonly table: string) {}

    select(): this {
      this.mode = 'select';
      return this;
    }

    update(payload: Record<string, unknown>): this {
      this.mode = 'update';
      updates.push({ table: this.table, payload });
      return this;
    }

    delete(): this {
      this.mode = 'delete';
      updates.push({ table: this.table, payload: { delete: true } });
      return this;
    }

    eq(): this {
      return this;
    }

    in(): this {
      return this;
    }

    or(expression: string): this {
      orExpressions.push(expression);
      return this;
    }

    is(): this {
      return this;
    }

    order(): this {
      return this;
    }

    limit(): this {
      return this;
    }

    range(): this {
      return this;
    }

    maybeSingle(): this {
      return this;
    }

    single(): this {
      return this;
    }

    then<TResult1 = unknown, TResult2 = never>(
      onfulfilled?: ((value: Response) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
      const response =
        this.mode === 'update'
          ? (tables[this.table]?.update ?? { data: null, error: null })
          : this.mode === 'delete'
            ? { data: null, error: null }
            : nextSelect(this.table);
      return Promise.resolve(response).then(onfulfilled, onrejected);
    }
  }

  return {
    client: {
      from(table: string) {
        return new Query(table);
      },
      async rpc(name: string, args: Record<string, unknown>) {
        rpcs.push({ name, args });
        return rpcQueue.shift() ?? fakeDbState.rpcResult;
      },
      auth: {
        admin: {
          async deleteUser(id: string) {
            authDeletes.push(id);
            if (authDeleteError !== undefined) throw authDeleteError;
            return authDeleteResult;
          },
        },
      },
    } as unknown as SupabaseClient,
    updates,
    rpcs,
    orExpressions,
    get rpcResult() {
      return fakeDbState.rpcResult;
    },
    set rpcResult(result: Response) {
      fakeDbState.rpcResult = result;
    },
    setRpcQueue(results: readonly Response[]) {
      rpcQueue = [...results];
    },
    authDeletes,
    setAuthDeleteResult(result: unknown) {
      authDeleteResult = result;
    },
    setAuthDeleteError(error: unknown) {
      authDeleteError = error;
    },
  };
}

function link(id: string, tag: string, name: string, isMain: boolean, verifiedAt: string) {
  return {
    id,
    player_id: `player-${id}`,
    is_main: isMain,
    method: 'api_snapshot',
    verified_at: verifiedAt,
    player: { tag, name },
  };
}

const profile = { profiles: { select: { data: { id: 'profile-1' }, error: null } } };
const activeResponses: Record<string, TableResponse> = {
  ...profile,
  player_verifications: {
    select: {
      data: [link('v1', '#yqpq0q2cl', 'Alloylovessteel', true, '2026-11-19T04:37:42.257Z')],
      error: null,
    },
  },
};

describe('findVerifiedPlayerForDiscordUser', () => {
  it('returns the normalized tag of the active verified player', async () => {
    const db = fakeDb(activeResponses);
    const result = await findVerifiedPlayerForDiscordUser('983248496884875286', {
      db: db.client,
    });

    expect(result).toEqual({ tag: 'YQPQ0Q2CL', name: 'Alloylovessteel' });
  });

  it('prefers the main account when several are linked', async () => {
    const db = fakeDb({
      ...profile,
      player_verifications: {
        select: {
          data: [
            link('v2', '#2UG9UGQJY', 'Alt Player', false, '2026-11-20T00:00:00.000Z'),
            link('v1', '#YQPQ0Q2CL', 'Main Player', true, '2026-11-01T00:00:00.000Z'),
          ],
          error: null,
        },
      },
    });

    const result = await findVerifiedPlayerForDiscordUser('983248496884875286', {
      db: db.client,
    });

    expect(result).toEqual({ tag: 'YQPQ0Q2CL', name: 'Main Player' });
  });

  it('returns null when there is no active verification', async () => {
    const db = fakeDb({
      ...profile,
      player_verifications: { select: { data: [], error: null } },
    });

    const result = await findVerifiedPlayerForDiscordUser('983248496884875286', {
      db: db.client,
    });

    expect(result).toBeNull();
  });

  it('returns null for an invalid Discord ID without querying', async () => {
    const db = fakeDb(activeResponses);
    const result = await findVerifiedPlayerForDiscordUser('not-a-snowflake', {
      db: db.client,
    });

    expect(result).toBeNull();
  });
});

describe('listLinkedAccounts', () => {
  it('lists main first and labels alts', async () => {
    const db = fakeDb({
      ...profile,
      player_verifications: {
        select: {
          data: [
            link('v2', '#2UG9UGQJY', 'Alt Player', false, '2026-11-20T00:00:00.000Z'),
            link('v1', '#YQPQ0Q2CL', 'Main Player', true, '2026-11-01T00:00:00.000Z'),
          ],
          error: null,
        },
      },
    });

    const result = await listLinkedAccounts('983248496884875286', { db: db.client });

    expect(result?.map((account) => ({ tag: account.tag, isMain: account.isMain }))).toEqual([
      { tag: 'YQPQ0Q2CL', isMain: true },
      { tag: '2UG9UGQJY', isMain: false },
    ]);
  });
});

describe('setMainVerification', () => {
  it('switches the main account through one atomic database RPC', async () => {
    const db = fakeDb({
      ...profile,
      player_verifications: {
        select: {
          data: [
            link('v1', '#YQPQ0Q2CL', 'Main Player', true, '2026-11-01T00:00:00.000Z'),
            link('v2', '#2UG9UGQJY', 'Alt Player', false, '2026-11-20T00:00:00.000Z'),
          ],
          error: null,
        },
        update: { data: null, error: null },
      },
    });

    const result = await setMainVerification('983248496884875286', '#2UG9UGQJY', {
      db: db.client,
    });

    expect(result).toEqual({ kind: 'ok', tag: '2UG9UGQJY' });
    expect(db.updates).toEqual([]);
    expect(db.rpcs).toEqual([
      {
        name: 'set_player_verification_main',
        args: { p_profile_id: 'profile-1', p_player_id: 'player-v2' },
      },
    ]);
  });

  it('reports a database error without leaving a partial main-account change', async () => {
    const db = fakeDb({
      ...profile,
      player_verifications: {
        select: {
          data: [
            link('v1', '#YQPQ0Q2CL', 'Main Player', true, '2026-11-01T00:00:00.000Z'),
            link('v2', '#2UG9UGQJY', 'Alt Player', false, '2026-11-20T00:00:00.000Z'),
          ],
          error: null,
        },
      },
    });
    db.rpcResult = { data: null, error: { message: 'switch failed' } };

    const result = await setMainVerification('983248496884875286', '#2UG9UGQJY', {
      db: db.client,
    });

    expect(result).toEqual({ kind: 'db-error', message: 'Set main account: switch failed' });
    expect(db.updates).toEqual([]);
  });

  it('rejects a tag that is not linked to the caller', async () => {
    const db = fakeDb(activeResponses);

    const result = await setMainVerification('983248496884875286', '#2UU08YPPJ', {
      db: db.client,
    });

    expect(result).toEqual({ kind: 'not-found' });
    expect(db.updates).toEqual([]);
  });
});

describe('linkPlayerManually operation lock', () => {
  it('reports a busy lease without touching verification state', async () => {
    clearVerificationOperationLocksForTests();
    const db = fakeDb({});
    db.rpcResult = { data: false, error: null };

    const result = await linkPlayerManually(
      {
        actorProfileId: 'staff-profile',
        actorDiscordUserId: '222222222222222222',
        discordUserId: '983248496884875286',
        tagInput: '#YQPQ0Q2CL',
        reason: 'concurrent attempt',
      },
      { db: db.client },
    );

    expect(result).toEqual({
      kind: 'db-error',
      message: expect.stringContaining('Another verification is already running'),
    });
    expect(db.updates).toEqual([]);
    expect(db.rpcs.map((call) => call.name)).toEqual(['acquire_bot_operation_lease']);
    clearVerificationOperationLocksForTests();
  });
});

function staffLink(
  id: string,
  tag: string,
  discordUserId: string,
  isMain: boolean,
  verifiedAt = '2026-11-19T00:00:00.000Z',
): Record<string, unknown> {
  return {
    verification_id: id,
    player_id: `player-${id}`,
    is_main: isMain,
    method: 'manual_staff',
    verified_at: verifiedAt,
    tag,
    name: `Player ${id}`,
    discord_user_id: discordUserId,
    username: `user-${id}`,
  };
}

describe('listGuildVerifiedLinks', () => {
  it('reads guild eligibility from one bounded RPC instead of capped table scans', async () => {
    const db = fakeDb({});
    db.rpcResult = {
      data: [staffLink('v1', 'YQPQ0Q2CL', '983248496884875286', true)],
      error: null,
    };

    const result = await listGuildVerifiedLinks('guild-1', { db: db.client });

    expect(result).toEqual([
      expect.objectContaining({
        tag: 'YQPQ0Q2CL',
        discordUserId: '983248496884875286',
        isMain: true,
        method: 'manual_staff',
      }),
    ]);
    expect(db.rpcs).toEqual([
      {
        name: 'list_guild_verified_links',
        args: {
          p_guild_id: 'guild-1',
          p_limit: 500,
          p_after_verified_at: null,
          p_after_id: null,
        },
      },
    ]);
  });

  it('returns an empty list when the guild scope resolves to no links', async () => {
    const db = fakeDb({});
    db.rpcResult = { data: [], error: null };

    await expect(listGuildVerifiedLinks('guild-1', { db: db.client })).resolves.toEqual([]);
    await expect(listGuildVerifiedLinks('   ', { db: db.client })).resolves.toEqual([]);
    expect(db.rpcs).toHaveLength(1);
  });

  it('paginates keysets instead of truncating at the row cap', async () => {
    const db = fakeDb({});
    const firstPage = Array.from({ length: 500 }, (_, index) =>
      staffLink(
        `v-${500 - index}`,
        'YQPQ0Q2CL',
        '983248496884875286',
        false,
        new Date(Date.parse('2026-11-30T00:00:00.000Z') - index * 60_000).toISOString(),
      ),
    );
    const lastPage = [
      staffLink('v-0', 'YQPQ0Q2CL', '983248496884875286', false, '2026-11-01T00:00:00.000Z'),
    ];
    db.setRpcQueue([
      { data: firstPage, error: null },
      { data: lastPage, error: null },
    ]);

    const result = await listGuildVerifiedLinks('guild-1', { db: db.client });

    expect(result).toHaveLength(501);
    expect(db.rpcs).toHaveLength(2);
    expect(db.rpcs[1]?.args['p_limit']).toBe(500);
    expect(db.rpcs[1]?.args['p_after_id']).toBe('v-1');
  });

  it('compares exact timestamp text when a page advances inside one millisecond', async () => {
    const db = fakeDb({});
    const microsecondTime = (microseconds: number) =>
      `2026-11-30T00:00:00.${String(microseconds).padStart(6, '0')}Z`;
    const firstPage = Array.from({ length: 500 }, (_, index) =>
      staffLink(
        `v-${500 - index}`,
        'YQPQ0Q2CL',
        '983248496884875286',
        false,
        microsecondTime(999_999 - index),
      ),
    );
    const lastPage = [
      staffLink('v-9', 'YQPQ0Q2CL', '983248496884875286', false, microsecondTime(999_498)),
    ];
    db.setRpcQueue([
      { data: firstPage, error: null },
      { data: lastPage, error: null },
    ]);

    const result = await listGuildVerifiedLinks('guild-1', { db: db.client });

    expect(result).toHaveLength(501);
    expect(db.rpcs).toHaveLength(2);
    expect(db.rpcs[1]?.args['p_after_verified_at']).toBe(microsecondTime(999_500));
    expect(db.rpcs[1]?.args['p_after_id']).toBe('v-1');
  });
});

describe('listActiveVerifiedLinksForDiscordUsers', () => {
  const DISCORD_USER_ID = '983248496884875286';
  const verificationRow = {
    id: 'v-1',
    profile_id: 'profile-1',
    player_id: 'player-1',
    is_main: true,
    method: 'api_snapshot',
    verified_at: '2026-11-29T00:00:00.000Z',
    player: { tag: '#PYQLQCLU0', name: 'Doom!' },
  };

  it('reads active links for an explicit member without requiring a club', async () => {
    const db = fakeDb({
      profiles: {
        select: {
          data: [{ id: 'profile-1', discord_user_id: DISCORD_USER_ID, username: 'doom' }],
          error: null,
        },
      },
      player_verifications: { select: { data: [verificationRow], error: null } },
    });

    const result = await listActiveVerifiedLinksForDiscordUsers([DISCORD_USER_ID], {
      db: db.client,
    });

    expect(result).toEqual([
      expect.objectContaining({
        verificationId: 'v-1',
        discordUserId: DISCORD_USER_ID,
        playerId: 'player-1',
        tag: 'PYQLQCLU0',
        name: 'Doom!',
        isMain: true,
      }),
    ]);
  });

  it('falls back to the Discord directory for legacy profile mappings', async () => {
    const db = fakeDb({
      profiles: { select: { data: [], error: null } },
      discord_users: {
        select: {
          data: [
            {
              discord_user_id: DISCORD_USER_ID,
              profile_id: 'profile-1',
              username: 'doom',
            },
          ],
          error: null,
        },
      },
      player_verifications: { select: { data: [verificationRow], error: null } },
    });

    const result = await listActiveVerifiedLinksForDiscordUsers([DISCORD_USER_ID], {
      db: db.client,
    });

    expect(result).toHaveLength(1);
    expect(result[0]?.discordUserId).toBe(DISCORD_USER_ID);
  });

  it('uses a verified-at/id keyset instead of offset paging under concurrent writes', async () => {
    const firstPage = Array.from({ length: 500 }, (_, index) => ({
      ...verificationRow,
      id: `v-${String(index).padStart(4, '0')}`,
      player_id: `player-${String(index).padStart(4, '0')}`,
      verified_at: new Date(Date.parse(verificationRow.verified_at) - index * 1000).toISOString(),
    }));
    const lastPage = [
      {
        ...verificationRow,
        id: 'v-0500',
        player_id: 'player-0500',
        verified_at: new Date(Date.parse(verificationRow.verified_at) - 500_000).toISOString(),
      },
    ];
    const db = fakeDb({
      profiles: {
        select: {
          data: [{ id: 'profile-1', discord_user_id: DISCORD_USER_ID, username: 'doom' }],
          error: null,
        },
      },
      player_verifications: {
        selectQueue: [
          { data: firstPage, error: null },
          { data: lastPage, error: null },
        ],
      },
    });

    const result = await listActiveVerifiedLinksForDiscordUsers([DISCORD_USER_ID], {
      db: db.client,
    });

    expect(result).toHaveLength(501);
    expect(db.orExpressions).toHaveLength(1);
    expect(db.orExpressions[0]).toContain('verified_at.lt."2026-11-28T23:51:41.000Z"');
    expect(db.orExpressions[0]).toContain('id.lt."v-0499"');
  });

  it('returns no links for invalid Discord IDs', async () => {
    const db = fakeDb({});

    await expect(
      listActiveVerifiedLinksForDiscordUsers(['not-a-snowflake'], { db: db.client }),
    ).resolves.toEqual([]);
  });
});

describe('deleteUserDataForDiscordUser', () => {
  it('deletes the Discord identity and profile rows', async () => {
    const db = fakeDb(profile);

    const result = await deleteUserDataForDiscordUser('983248496884875286', {
      db: db.client,
    });

    expect(result).toEqual({ kind: 'ok' });
    expect(db.authDeletes).toHaveLength(1);
    expect(db.updates).toEqual([
      { table: 'discord_users', payload: { delete: true } },
      { table: 'profiles', payload: { delete: true } },
    ]);
  });

  it('keeps identity rows and reports failure when Auth deletion returns an error', async () => {
    const db = fakeDb(profile);
    db.setAuthDeleteResult({ data: null, error: { message: 'auth unavailable' } });

    const result = await deleteUserDataForDiscordUser('983248496884875286', {
      db: db.client,
    });

    expect(result).toEqual({ kind: 'auth-delete-failed' });
    expect(db.updates).toEqual([]);
  });

  it('reports failure when Auth deletion throws and allows a later retry', async () => {
    const db = fakeDb(profile);
    db.setAuthDeleteError(new Error('auth unavailable'));

    await expect(
      deleteUserDataForDiscordUser('983248496884875286', { db: db.client }),
    ).resolves.toEqual({ kind: 'auth-delete-failed' });
    expect(db.updates).toEqual([]);

    db.setAuthDeleteError(undefined);
    await expect(
      deleteUserDataForDiscordUser('983248496884875286', { db: db.client }),
    ).resolves.toEqual({ kind: 'ok' });
    expect(db.updates).toHaveLength(2);
  });

  it('reports when there is no stored identity', async () => {
    const db = fakeDb({
      profiles: { select: { data: null, error: null } },
      discord_users: { select: { data: null, error: null } },
    });

    const result = await deleteUserDataForDiscordUser('983248496884875286', {
      db: db.client,
    });

    expect(result).toEqual({ kind: 'not-found' });
  });
});

describe('revokeVerification', () => {
  it('promotes another active account when the main link is revoked', async () => {
    const db = fakeDb({
      player_verifications: {
        selectQueue: [
          { data: { id: 'v1', profile_id: 'profile-1', is_main: true }, error: null },
          {
            data: [link('v2', '#2UG9UGQJY', 'Alt Player', false, '2026-11-20T00:00:00.000Z')],
            error: null,
          },
        ],
        update: { data: null, error: null },
      },
    });

    const result = await revokeVerification('v1', 'actor-profile', { db: db.client });

    expect(result).toEqual({ kind: 'ok', promoted: true });
    expect(db.updates[0]?.payload).toMatchObject({
      status: 'revoked',
      revoked_by_profile_id: 'actor-profile',
    });
    expect(db.updates[1]?.payload).toEqual({ is_main: true });
  });
});
