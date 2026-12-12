import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client, GuildMember } from 'discord.js';

const CLUB_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OWNER_ROLE = '111111111111111111';

const mocks = vi.hoisted(() => ({
  resolveProfileId: vi.fn(),
  responses: {} as Record<string, { data: unknown; error: unknown }>,
  rpcs: [] as Array<{ name: string; args: Record<string, unknown> }>,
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
    createTrustedClient: () => ({
      from: (table: string) => new Query(table),
      rpc: async (name: string, args: Record<string, unknown>) => {
        mocks.rpcs.push({ name, args });
        return { data: { ok: true }, error: null };
      },
    }),
  };
});

vi.mock('@brawlhub/logging', () => ({
  createLogger: () => ({ info: () => undefined, warn: () => undefined }),
}));

vi.mock('../verification/service.js', () => ({
  resolveProfileId: (...args: unknown[]) => mocks.resolveProfileId(...args),
}));

import {
  clearDiscordGrantRecheckCacheForTests,
  registerDiscordGrantRecheck,
  recheckDiscordGrantsForMember,
} from './grant-recheck';

function member(roleIds: readonly string[], owner = false): GuildMember {
  return {
    id: '222222222222222222',
    guild: { id: 'guild-1', ownerId: owner ? '222222222222222222' : '999999999999999999' },
    roles: { cache: new Map(roleIds.map((id) => [id, {}])) },
  } as unknown as GuildMember;
}

beforeEach(() => {
  process.env.DISCORD_GUILD_ID = 'guild-1';
  process.env.DISCORD_OWNER_ROLE_IDS = OWNER_ROLE;
  process.env.DISCORD_ADMIN_ROLE_IDS = '';
  process.env.DISCORD_ROLE_MAP = '{}';
  clearDiscordGrantRecheckCacheForTests();

  mocks.rpcs = [];
  mocks.resolveProfileId.mockResolvedValue('profile-1');
  mocks.responses = {
    clubs: { data: [{ id: CLUB_ID, tag: 'YQPQ0Q2CL' }], error: null },
    user_roles: {
      data: [
        { scope: 'global', club_id: null, role: 'admin', source: 'discord' },
        { scope: 'club', club_id: CLUB_ID, role: 'member', source: 'discord' },
        { scope: 'club', club_id: 'manual-club', role: 'staff', source: 'manual' },
      ],
      error: null,
    },
  };
});

describe('Discord grant recheck', () => {
  it('writes only changed Discord-sourced grants', async () => {
    await recheckDiscordGrantsForMember(member([OWNER_ROLE]));

    expect(mocks.rpcs).toHaveLength(1);
    expect(mocks.rpcs[0]?.name).toBe('refresh_discord_role_grants');
    expect(mocks.rpcs[0]?.args['p_grants']).toEqual([
      { scope: 'global', clubId: null, role: 'owner' },
      { scope: 'club', clubId: CLUB_ID, role: 'member' },
    ]);
  });

  it('skips the database write when grants already match', async () => {
    mocks.responses['user_roles'] = {
      data: [
        { scope: 'global', club_id: null, role: 'owner', source: 'discord' },
        { scope: 'club', club_id: CLUB_ID, role: 'member', source: 'discord' },
      ],
      error: null,
    };

    await recheckDiscordGrantsForMember(member([OWNER_ROLE]));

    expect(mocks.rpcs).toEqual([]);
  });

  it('rechecks from a guildMemberUpdate carrying a configured role', async () => {
    const client = new EventEmitter() as Client;
    registerDiscordGrantRecheck(client, 'guild-1');

    client.emit('guildMemberUpdate', member([]), member([OWNER_ROLE]));
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(mocks.rpcs).toHaveLength(1);
  });

  it('ignores member updates with no configured authorization role', async () => {
    const client = new EventEmitter() as Client;
    registerDiscordGrantRecheck(client, 'guild-1');

    client.emit('guildMemberUpdate', member([]), member(['555555555555555555']));
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(mocks.rpcs).toEqual([]);
  });
});
