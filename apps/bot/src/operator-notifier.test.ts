import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GuildSettingsView } from './admin/types';
import type { SyncResult } from '@brawlhub/sync';
import { EMBED_COLORS } from './discord/embed-style';

const GUILD_ID = '123456789012345678';
const ANNOUNCEMENT_ID = '111111111111111111';
const VERIFICATION_ID = '222222222222222222';
const TOKEN = 'discord-token-should-never-be-logged';
const REDACTED_LABEL = '[REDACTED]';
const BOT_ID = '999999999999999999';

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
  get: vi.fn(),
  delete: vi.fn(),
  getBotConfig: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('discord.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('discord.js')>();
  return {
    ...actual,
    REST: class {
      setToken(): this {
        return this;
      }
      post(...args: unknown[]): Promise<unknown> {
        return mocks.post(...args);
      }
      get(...args: unknown[]): Promise<unknown> {
        return mocks.get(...args);
      }
      delete(...args: unknown[]): Promise<unknown> {
        return mocks.delete(...args);
      }
    },
    Routes: {
      channelMessages: (channelId: string) => `channels/${channelId}/messages`,
      channelMessage: (channelId: string, messageId: string) =>
        `channels/${channelId}/messages/${messageId}`,
      user: () => 'users/@me',
    },
  };
});
vi.mock('./config.js', () => ({ getBotConfig: mocks.getBotConfig }));
vi.mock('@brawlhub/logging', () => ({ createLogger: () => mocks.logger }));

import {
  buildSyncOperatorEmbed,
  buildVerificationFailureOperatorEmbed,
  buildVerificationOperatorEmbed,
  notifySyncResult,
  notifyVerificationCompleted,
  notifyVerificationFailed,
} from './operator-notifier';

function settings(overrides: Partial<GuildSettingsView> = {}): GuildSettingsView {
  return {
    guildId: GUILD_ID,
    announcementChannelId: ANNOUNCEMENT_ID,
    verifiedRoleId: null,
    unverifiedRoleId: null,
    overviewChannelId: null,
    overviewMessageId: null,
    overviewFields: [],
    reportDailyChannelId: null,
    reportWeeklyChannelId: null,
    reportMonthlyChannelId: null,
    rankedRoleIds: {},
    verificationChannelId: VERIFICATION_ID,
    verificationMessageId: null,
    verificationLogChannelId: null,
    updatedAt: null,
    ...overrides,
  };
}

function result(overrides: Partial<SyncResult> = {}): SyncResult {
  return {
    syncRunId: 'run-1',
    status: 'completed',
    clubsProcessed: 3,
    playersUpserted: 601,
    playersChanged: 12,
    snapshotsWritten: 604,
    snapshotsSkipped: 0,
    membershipEvents: 2,
    notificationsSent: 0,
    battlesCollected: 0,
    error: undefined,
    affectedClubIds: [],
    guildId: GUILD_ID,
    membersExpected: 603,
    membersSucceeded: 601,
    memberFailures: [{ tag: 'BAD1', name: 'Broken', reason: 'API unavailable' }],
    ...overrides,
  };
}

beforeEach(() => {
  mocks.post.mockReset();
  mocks.post.mockResolvedValue({ id: 'message-1' });
  mocks.get.mockReset();
  mocks.get.mockResolvedValue([]);
  mocks.delete.mockReset();
  mocks.delete.mockResolvedValue({});
  mocks.getBotConfig.mockReset();
  mocks.getBotConfig.mockReturnValue({ token: TOKEN, clientId: BOT_ID });
  mocks.logger.info.mockReset();
  mocks.logger.warn.mockReset();
  mocks.logger.error.mockReset();
});

describe('operator embeds', () => {
  it('reports partial member synchronization with BrawlTools-style detail lines', () => {
    const json = buildSyncOperatorEmbed(result()).toJSON();

    expect(json.title).toBe('❌ Partial profile refresh.');
    expect(json.color).toBe(EMBED_COLORS.warning);
    expect(json.description).toContain('🏷️ Broken (`#BAD1`)');
    expect(json.description).toContain('👥 @Broken');
    expect(json.description).toContain('📝 API unavailable.');
    expect(json.description).toContain('ℹ️ Verification will be deleted after 30 minutes.');
    expect(json.description).toContain('✅ Sync completed.');
    expect(json.description).toContain('Profiles refreshed: 601/603.');
    expect(json.fields?.map((field) => field.name)).not.toContain('Failed members');
  });

  it('maps not-found reasons to the standard wording', () => {
    const json = buildSyncOperatorEmbed(
      result({ memberFailures: [{ tag: 'BAD1', name: 'Broken', reason: '404 Not Found' }] }),
    ).toJSON();

    expect(json.description).toContain('📝 Member not found.');
  });

  it('reports a clean sync without failure details', () => {
    const json = buildSyncOperatorEmbed(
      result({ memberFailures: [], membersSucceeded: 603 }),
    ).toJSON();

    expect(json.title).toBe('✅ Sync completed.');
    expect(json.color).toBe(EMBED_COLORS.success);
    expect(json.description).toContain('Profiles refreshed: 603/603.');
    expect(json.description).not.toContain('Verification will be deleted');
  });

  it('states when profiles were not refreshed instead of claiming profile freshness', () => {
    const json = buildSyncOperatorEmbed(
      result({
        memberFailures: [],
        membersSucceeded: 603,
        profileRefreshEnabled: false,
        lastSuccessfulProfileRefreshAt: null,
      }),
    ).toJSON();

    expect(json.title).toBe('✅ Sync completed.');
    expect(json.description).toContain(
      'ℹ️ Roster only; profiles were not refreshed (603/603 roster entries).',
    );
    expect(json.description).not.toContain('Profiles refreshed:');
  });

  it('redacts and truncates sync errors', () => {
    const json = buildSyncOperatorEmbed(
      result({ status: 'failed', error: `<@everyone> ${TOKEN} broke\nnext line` }),
    ).toJSON();

    expect(json.title).toBe('❌ Synchronization failed.');
    expect(json.color).toBe(EMBED_COLORS.danger);
    expect(json.description).not.toContain('<@');
    expect(json.description).not.toContain(TOKEN);
    expect(json.description).toContain(REDACTED_LABEL);
    expect(json.description).not.toContain('\n');
  });

  it('sanitizes mentions in verification notices', () => {
    const json = buildVerificationOperatorEmbed({
      guildId: GUILD_ID,
      playerName: '<@everyone> Kuromi',
      playerTag: '2ABC',
      discordUserId: '333333333333333333',
      discordUsername: '@kuromi',
      method: 'icon-verified',
    }).toJSON();

    expect(json.title).toBe('✅ Verification completed.');
    expect(json.color).toBe(EMBED_COLORS.success);
    expect(json.description).not.toContain('<@');
    expect(json.description).toContain('Kuromi');
    expect(json.description).toContain('👥 @kuromi');
    expect(json.description).toContain('📝 Icon-verified');
    expect(json.fields?.map((field) => field.value)).toContain('Icon-verified');
  });

  it('formats verification failures with the 30-minute deletion notice', () => {
    const json = buildVerificationFailureOperatorEmbed({
      guildId: GUILD_ID,
      playerName: 'J_TitanRealm',
      playerTag: 'ABC123',
      discordUsername: '<@everyone> J_TitanRealm',
      reason: '404 Not Found',
    }).toJSON();

    expect(json.title).toBe('❌ Verification failed.');
    expect(json.color).toBe(EMBED_COLORS.danger);
    expect(json.description).toContain('🏷️ J_TitanRealm (`#ABC123`)');
    expect(json.description).toContain('👥 @J_TitanRealm');
    expect(json.description).toContain('📝 Member not found.');
    expect(json.description).toContain('ℹ️ Verification will be deleted after 30 minutes.');
    expect(json.description).not.toContain('<@');
  });
});

describe('operator posting', () => {
  it('posts sync notices to the guild announcement channel with mentions disabled', async () => {
    const loadSettings = vi.fn(async () => settings());
    const messageId = await notifySyncResult(result(), { loadSettings });

    expect(messageId).toBe('message-1');
    expect(loadSettings).toHaveBeenCalledWith(GUILD_ID);
    const [route, request] = mocks.post.mock.calls[0] as [string, Record<string, unknown>];
    expect(route).toBe(`channels/${ANNOUNCEMENT_ID}/messages`);
    const body = request['body'] as Record<string, unknown>;
    expect(body['allowed_mentions']).toEqual({ parse: [] });
    expect(body['components']).toBeUndefined();
  });

  it('falls back to the verification channel and posts verification notices there', async () => {
    const loadSettings = vi.fn(async () => settings({ announcementChannelId: null }));

    await notifyVerificationCompleted(
      {
        guildId: GUILD_ID,
        playerName: 'Alpha',
        playerTag: '2ABC',
        discordUserId: '333333333333333333',
        method: 'staff-linked',
      },
      { loadSettings },
    );

    expect(mocks.post.mock.calls[0]?.[0]).toBe(`channels/${VERIFICATION_ID}/messages`);
  });

  it('prefers the verification log channel for verification notices', async () => {
    const loadSettings = vi.fn(async () =>
      settings({ verificationLogChannelId: '444444444444444444' }),
    );

    await notifyVerificationCompleted(
      {
        guildId: GUILD_ID,
        playerName: 'Alpha',
        playerTag: '2ABC',
        discordUserId: '333333333333333333',
        method: 'staff-linked',
      },
      { loadSettings },
    );

    expect(mocks.post.mock.calls[0]?.[0]).toBe('channels/444444444444444444/messages');
  });

  it('posts verification failures to the verification channel with mentions disabled', async () => {
    const loadSettings = vi.fn(async () => settings({ announcementChannelId: null }));
    const messageId = await notifyVerificationFailed(
      {
        guildId: GUILD_ID,
        playerName: 'J_TitanRealm',
        playerTag: 'ABC123',
        discordUsername: 'J_TitanRealm',
        reason: 'Member not found.',
      },
      { loadSettings },
    );

    expect(messageId).toBe('message-1');
    expect(mocks.post.mock.calls[0]?.[0]).toBe(`channels/${VERIFICATION_ID}/messages`);
    const body = mocks.post.mock.calls[0]?.[1] as { body?: Record<string, unknown> };
    expect(body['body']?.['allowed_mentions']).toEqual({ parse: [] });
  });

  it('ignores skipped, guild-less and invalid-guild results', async () => {
    const loadSettings = vi.fn(async () => settings());

    const { guildId: _guildId, ...guildless } = result();
    await notifySyncResult(result({ status: 'skipped' }), { loadSettings });
    await notifySyncResult(guildless, { loadSettings });
    await notifySyncResult(result({ guildId: 'not-a-snowflake' }), { loadSettings });

    expect(mocks.post).not.toHaveBeenCalled();
    expect(loadSettings).not.toHaveBeenCalled();
  });

  it('posts routine completed syncs with no changes or failures', async () => {
    const loadSettings = vi.fn(async () => settings());

    expect(
      await notifySyncResult(
        result({
          memberFailures: [],
          membersExpected: 603,
          membersSucceeded: 603,
          membershipEvents: 0,
          notificationsSent: 0,
        }),
        { loadSettings },
      ),
    ).toBe('message-1');
    expect(mocks.post).toHaveBeenCalledOnce();
  });

  it('deletes previous sync notices before posting the latest one', async () => {
    const loadSettings = vi.fn(async () => settings());
    const syncFooter = {
      footer: { text: 'Guild-scoped operator notice • official Brawl Stars sync data' },
    };
    mocks.get.mockResolvedValueOnce([
      { id: 'old-sync', author: { id: BOT_ID }, embeds: [syncFooter] },
      { id: 'verification', author: { id: BOT_ID }, embeds: [{ footer: { text: 'other' } }] },
      { id: 'other-bot', author: { id: '888888888888888888' }, embeds: [syncFooter] },
    ]);

    await notifySyncResult(result(), { loadSettings });

    expect(mocks.delete).toHaveBeenCalledOnce();
    expect(mocks.delete).toHaveBeenCalledWith(`channels/${ANNOUNCEMENT_ID}/messages/old-sync`);
    expect(mocks.post).toHaveBeenCalledOnce();
  });

  it('does not post when the guild has no configured channel', async () => {
    const loadSettings = vi.fn(async () =>
      settings({
        announcementChannelId: null,
        verificationChannelId: null,
        verificationLogChannelId: null,
      }),
    );

    await notifySyncResult(result(), { loadSettings });

    expect(mocks.post).not.toHaveBeenCalled();
  });

  it('redacts the token when posting fails', async () => {
    mocks.post.mockRejectedValue(new Error(`failed with ${TOKEN}`));

    await notifySyncResult(result(), { loadSettings: async () => settings() });

    expect(mocks.logger.warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(mocks.logger.warn.mock.calls[0]?.[1])).not.toContain(TOKEN);
  });
});
