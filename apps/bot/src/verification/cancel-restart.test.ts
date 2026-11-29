import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listChallenges: vi.fn(async () => []),
  readChallenge: vi.fn(),
  cancelChallenge: vi.fn(),
  consumeChallenge: vi.fn(),
  expireChallenge: vi.fn(),
  createChallenge: vi.fn(),
  clearStateCaches: vi.fn(),
}));

vi.mock('../state/index.js', () => ({
  listVerificationChallenges: mocks.listChallenges,
  readVerificationChallenge: mocks.readChallenge,
  cancelVerificationChallenge: mocks.cancelChallenge,
  consumeVerificationChallenge: mocks.consumeChallenge,
  expireVerificationChallenge: mocks.expireChallenge,
  createVerificationChallenge: mocks.createChallenge,
  clearStateCachesForTests: mocks.clearStateCaches,
  persistVoid: (promise: Promise<unknown>) => {
    void promise.catch(() => undefined);
  },
}));

vi.mock('@brawlhub/database', () => ({
  createTrustedClient: () => {
    throw new Error('cancel must use the persisted challenge lookup');
  },
}));

vi.mock('./icons.js', () => ({
  pickRandomVerificationIconAsync: vi.fn(),
}));

import { cancelVerification } from './service';

const DISCORD_USER_ID = '111111111111111111';
const GUILD_ID = 'guild-1';

function persistedRecord() {
  const now = Date.now();
  return {
    guildId: GUILD_ID,
    discordUserId: DISCORD_USER_ID,
    targetPlayerId: '00000000-0000-4000-8000-000000000001',
    targetTag: 'YQPQ0Q2CL',
    challengeIconId: 28000003,
    status: 'active' as const,
    expiresAt: now + 30 * 60 * 1000,
    createdAt: now,
    updatedAt: now,
    details: {
      profileId: 'profile-1',
      playerName: 'Alpha',
      startingIconId: 28000003,
      targetIconId: 28000016,
      targetIconName: 'Spike',
      targetIconUrl: 'https://example.test/spike.png',
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listChallenges.mockResolvedValue([]);
  mocks.readChallenge.mockResolvedValue(persistedRecord());
  mocks.cancelChallenge.mockResolvedValue(true);
  mocks.consumeChallenge.mockResolvedValue(true);
  mocks.expireChallenge.mockResolvedValue(true);
});

describe('cancelVerification after a restart', () => {
  it('uses the database-authoritative challenge instead of the cold memory mirror', async () => {
    const result = await cancelVerification({ discordUserId: DISCORD_USER_ID, guildId: GUILD_ID });

    expect(result).toEqual({ ok: true, hadChallenge: true });
    expect(mocks.readChallenge).toHaveBeenCalledWith({
      guildId: GUILD_ID,
      discordUserId: DISCORD_USER_ID,
    });
    expect(mocks.cancelChallenge).toHaveBeenCalledWith({
      guildId: GUILD_ID,
      discordUserId: DISCORD_USER_ID,
      targetTag: 'YQPQ0Q2CL',
    });
  });
});
