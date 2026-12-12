import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient, User } from '@supabase/supabase-js';

const CLUB_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CLUB_B = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const OWNER_ROLE = '111111111111111111';

const mocks = vi.hoisted(() => ({
  user: vi.fn(),
  session: vi.fn(),
  responses: {} as Record<string, { data: unknown; error: unknown }>,
  fetchGuilds: vi.fn(),
  refreshGrants: vi.fn(),
}));

vi.mock('@/lib/supabase', () => ({
  createServerSupabaseClient: () => ({
    auth: {
      getUser: () => Promise.resolve({ data: { user: mocks.user() }, error: null }),
      getSession: () => Promise.resolve({ data: { session: mocks.session() }, error: null }),
    },
  }),
}));

vi.mock('@brawlhub/database', () => {
  class Query {
    constructor(private readonly table: string) {}

    select(): this {
      return this;
    }

    eq(): this {
      return this;
    }

    is(): this {
      return this;
    }

    order(): this {
      return this;
    }

    range(): this {
      return this;
    }

    maybeSingle(): this {
      return this;
    }

    then<TResult1 = unknown, TResult2 = never>(
      onfulfilled?: ((value: { data: unknown; error: unknown }) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2) | null,
    ): Promise<TResult1 | TResult2> {
      const response = mocks.responses[this.table] ?? { data: null, error: null };
      return Promise.resolve(response).then(onfulfilled, onrejected);
    }
  }

  return {
    createTrustedClient: () => ({ from: (table: string) => new Query(table) }) as unknown as SupabaseClient,
  };
});

vi.mock('./discord', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./discord')>();
  return { ...actual, fetchDiscordGuilds: mocks.fetchGuilds };
});

vi.mock('./provision', () => ({
  refreshDiscordGrants: (input: unknown) => {
    mocks.refreshGrants(input);
    return Promise.resolve({ applied: true });
  },
}));

import { getAppSession } from './session';

function authUser(): User {
  return { id: 'user-1' } as User;
}

function storedRow(scope: 'global' | 'club', clubId: string | null, role: string, source: string) {
  return { scope, club_id: clubId, role, source };
}

beforeEach(() => {
  process.env.DISCORD_GUILD_ID = 'guild-1';
  process.env.DISCORD_OWNER_ROLE_IDS = OWNER_ROLE;
  process.env.DISCORD_ADMIN_ROLE_IDS = '';
  process.env.DISCORD_ROLE_MAP = '{}';

  mocks.responses = {
    profiles: {
      data: { id: 'user-1', discord_user_id: '222222222222222222', username: null, avatar_url: null },
      error: null,
    },
    user_roles: { data: [], error: null },
    clubs: { data: [{ id: CLUB_A, tag: 'YQPQ0Q2CL' }], error: null },
  };
  mocks.user.mockReturnValue(authUser());
  mocks.session.mockReturnValue({ provider_token: 'discord-token' });
  mocks.fetchGuilds.mockResolvedValue([
    { id: 'guild-1', owner: false, roles: [OWNER_ROLE] },
  ]);
  mocks.refreshGrants.mockReset();
});

describe('getAppSession Discord grant recheck', () => {
  it('refreshes stale Discord grants while preserving manual grants', async () => {
    mocks.responses['user_roles'] = {
      data: [
        storedRow('global', null, 'admin', 'discord'),
        storedRow('club', CLUB_A, 'member', 'discord'),
        storedRow('club', CLUB_B, 'staff', 'manual'),
      ],
      error: null,
    };

    const session = await getAppSession();

    expect(mocks.fetchGuilds).toHaveBeenCalledWith('discord-token');
    expect(mocks.refreshGrants).toHaveBeenCalledTimes(1);
    expect(mocks.refreshGrants.mock.calls[0]?.[0]).toMatchObject({
      userId: 'user-1',
      grants: [
        { scope: 'global', clubId: null, role: 'owner' },
        { scope: 'club', clubId: CLUB_A, role: 'member' },
      ],
    });
    expect(session?.globalRole).toBe('owner');
    expect(session?.clubRoles.get(CLUB_B)).toBe('staff');
    expect(session?.grants).toContainEqual({
      scope: 'club',
      clubId: CLUB_B,
      role: 'staff',
    });
  });

  it('does not refresh when the stored Discord grants already match', async () => {
    mocks.responses['user_roles'] = {
      data: [
        storedRow('global', null, 'owner', 'discord'),
        storedRow('club', CLUB_A, 'member', 'discord'),
      ],
      error: null,
    };

    const session = await getAppSession();

    expect(mocks.refreshGrants).not.toHaveBeenCalled();
    expect(session?.globalRole).toBe('owner');
    expect(session?.clubRoles.get(CLUB_A)).toBe('member');
  });

  it('keeps stored grants when no Discord provider token is available', async () => {
    mocks.session.mockReturnValue(null);
    mocks.responses['user_roles'] = {
      data: [storedRow('global', null, 'admin', 'discord')],
      error: null,
    };

    const session = await getAppSession();

    expect(mocks.fetchGuilds).not.toHaveBeenCalled();
    expect(mocks.refreshGrants).not.toHaveBeenCalled();
    expect(session?.globalRole).toBe('admin');
  });
});
