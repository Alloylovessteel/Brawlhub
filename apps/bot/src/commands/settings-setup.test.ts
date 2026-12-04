import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ButtonInteraction,
  ChatInputCommandInteraction,
  ChannelSelectMenuInteraction,
  ModalSubmitInteraction,
  StringSelectMenuInteraction,
} from 'discord.js';

const ACTOR_ID = '111111111111111111';
const GUILD_ID = '123456789012345678';
const PROFILE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CLUB_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CHANNEL_ID = '222222222222222222';

const mocks = vi.hoisted(() => ({
  service: {
    requireGlobalPermission: vi.fn(),
    loadGuildSettings: vi.fn(),
    updateGuildSettings: vi.fn(),
    listGuildRoleMappings: vi.fn(),
    setGuildRoleMapping: vi.fn(),
    clearGuildRoleMapping: vi.fn(),
    updateGuildOverviewFields: vi.fn(),
  },
  nickname: {
    listGuildClubNicknamePrefixes: vi.fn(),
    loadClubNicknamePrefix: vi.fn(),
    loadGuildNicknameSettings: vi.fn(),
    normalizePrefix: vi.fn(),
    refreshNicknamesForClub: vi.fn(),
    saveClubNicknamePrefix: vi.fn(),
    saveGuildNicknameSettings: vi.fn(),
  },
  inactivity: {
    readInactivitySettings: vi.fn(),
    updateInactivitySettings: vi.fn(),
  },
  clubRoles: {
    loadGuildClubRoleState: vi.fn(),
  },
  rankedRoles: {
    loadGuildRankedRoleState: vi.fn(),
  },
  roleAutomation: {
    listAutoRoleRules: vi.fn(),
  },
  clubs: {
    getRegisteredClubs: vi.fn(),
  },
  overview: {
    refreshOverviewNow: vi.fn(),
  },
}));

vi.mock('../admin/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../admin/service')>()),
  ...mocks.service,
}));
vi.mock('../nickname-sync/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../nickname-sync/service')>()),
  ...mocks.nickname,
}));
vi.mock('../reports/inactivity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../reports/inactivity')>()),
  ...mocks.inactivity,
}));
vi.mock('../club-roles/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../club-roles/service')>()),
  ...mocks.clubRoles,
}));
vi.mock('../ranked-roles/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ranked-roles/service')>()),
  ...mocks.rankedRoles,
}));
vi.mock('../role-automation/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../role-automation/service')>()),
  ...mocks.roleAutomation,
}));
vi.mock('../clubs/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../clubs/service')>()),
  ...mocks.clubs,
}));
vi.mock('../clubs/overview/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../clubs/overview/service')>()),
  ...mocks.overview,
}));

import {
  clearPendingSettingsChanges,
  handleSettings,
  handleSettingsComponent,
  handleSettingsModal,
} from './settings';

function settings() {
  return {
    guildId: GUILD_ID,
    announcementChannelId: null,
    verifiedRoleId: null,
    unverifiedRoleId: null,
    overviewChannelId: null,
    overviewMessageId: null,
    overviewFields: [],
    reportDailyChannelId: null,
    reportWeeklyChannelId: null,
    reportMonthlyChannelId: null,
    rankedRoleIds: {},
    clubRoleIds: {},
    nicknamePrefix: null,
    nicknameSyncEnabled: true,
    inactivityDays: null,
    inactivityChannelId: null,
    verificationChannelId: null,
    verificationMessageId: null,
    verificationLogChannelId: null,
    updatedAt: '2026-11-18T00:00:00.000Z',
  };
}

function actor() {
  return { profileId: PROFILE_ID, discordUserId: ACTOR_ID, globalRole: 'admin' as const };
}

function chat(subcommand: string): ChatInputCommandInteraction {
  const interaction = {
    user: { id: ACTOR_ID },
    guildId: GUILD_ID,
    guild: { ownerId: '999999999999999999', name: 'Test Guild', iconURL: () => null },
    member: null,
    memberPermissions: null,
    options: {
      getSubcommand: vi.fn(() => subcommand),
      getString: vi.fn(() => null),
      getChannel: vi.fn(() => null),
      getRole: vi.fn(() => null),
      getFocused: vi.fn(),
    },
    replied: false,
    deferred: false,
    deferReply: vi.fn(async () => {
      interaction.deferred = true;
    }),
    editReply: vi.fn(async () => undefined),
    reply: vi.fn(async () => undefined),
    followUp: vi.fn(async () => undefined),
  };
  return interaction as unknown as ChatInputCommandInteraction;
}

type ComponentKind = 'button' | 'string' | 'channel' | 'role';

function component(
  customId: string,
  kind: ComponentKind,
  values: readonly string[] = [],
): ButtonInteraction {
  const interaction = {
    customId,
    user: { id: ACTOR_ID },
    guildId: GUILD_ID,
    guild: { ownerId: '999999999999999999', name: 'Test Guild', iconURL: () => null },
    member: null,
    memberPermissions: null,
    client: { guilds: { fetch: vi.fn(async () => ({ id: GUILD_ID })) } },
    values,
    replied: false,
    deferred: false,
    deferUpdate: vi.fn(async () => {
      interaction.deferred = true;
    }),
    editReply: vi.fn(async () => undefined),
    reply: vi.fn(async () => undefined),
    followUp: vi.fn(async () => undefined),
    showModal: vi.fn(async () => undefined),
    isButton: () => kind === 'button',
    isStringSelectMenu: () => kind === 'string',
    isChannelSelectMenu: () => kind === 'channel',
    isRoleSelectMenu: () => kind === 'role',
  };
  return interaction as unknown as ButtonInteraction;
}

function payload(interaction: unknown): any {
  return (interaction as { editReply: ReturnType<typeof vi.fn> }).editReply.mock.calls[0]?.[0] as any;
}

function customIds(reply: any): string[] {
  return (reply.components ?? []).flatMap((row: any) =>
    row.components.map((item: any) => item.data.custom_id as string),
  );
}

async function startSetup(): Promise<string> {
  const start = chat('setup');
  await handleSettings(start);
  const reply = payload(start);
  const menuId = customIds(reply)[0]!;
  const parts = menuId.split(':');
  return parts[2]!;
}

async function openGroup(nonce: string, group: string): Promise<any> {
  const menu = component(`settings:setup:${nonce}:menu`, 'string', [`group_${group}`]);
  await handleSettingsComponent(menu);
  return payload(menu);
}

async function openChoice(nonce: string, group: string, choice: string): Promise<any> {
  const menu = component(`settings:setup:${nonce}:group_menu:${group}`, 'string', [choice]);
  await handleSettingsComponent(menu);
  return payload(menu);
}

beforeEach(() => {
  clearPendingSettingsChanges();
  vi.clearAllMocks();
  mocks.service.requireGlobalPermission.mockResolvedValue(actor());
  mocks.service.loadGuildSettings.mockResolvedValue(settings());
  mocks.service.updateGuildSettings.mockResolvedValue(settings());
  mocks.service.listGuildRoleMappings.mockResolvedValue([]);
  mocks.nickname.listGuildClubNicknamePrefixes.mockResolvedValue([]);
  mocks.nickname.loadClubNicknamePrefix.mockResolvedValue(null);
  mocks.nickname.loadGuildNicknameSettings.mockResolvedValue({ enabled: true, prefix: null });
  mocks.nickname.refreshNicknamesForClub.mockResolvedValue({
    guilds: 1,
    members: 1,
    updated: 1,
    unchanged: 0,
    notMembers: 0,
    unresolved: 0,
    restored: 0,
    released: 0,
    failures: 0,
    cleanupIncomplete: false,
  });
  mocks.nickname.saveClubNicknamePrefix.mockResolvedValue(null);
  mocks.nickname.saveGuildNicknameSettings.mockResolvedValue({ enabled: true, prefix: null });
  mocks.inactivity.readInactivitySettings.mockResolvedValue({ days: null, channelId: null });
  mocks.inactivity.updateInactivitySettings.mockResolvedValue({ days: null, channelId: null });
  mocks.clubRoles.loadGuildClubRoleState.mockResolvedValue({ guildId: GUILD_ID, mapping: {} });
  mocks.rankedRoles.loadGuildRankedRoleState.mockResolvedValue({ guildId: GUILD_ID, mapping: {} });
  mocks.roleAutomation.listAutoRoleRules.mockResolvedValue([]);
  mocks.clubs.getRegisteredClubs.mockResolvedValue([
    { id: CLUB_ID, tag: '2UG9', name: 'Alpha' },
  ]);
});

describe('/settings setup groups', () => {
  it('lists every settings group and the current values in the root view', async () => {
    const start = chat('setup');
    await handleSettings(start);

    const reply = payload(start);
    expect(customIds(reply)).toEqual([expect.stringMatching(/^settings:setup:.+:menu$/)]);
    expect(reply.embeds[0].data.fields?.map((field: any) => field.name)).toEqual(
      expect.arrayContaining([
        'Announcement channel',
        'Overview channel',
        'Verified role',
        'Verification channel',
        'Verification log channel',
        'Inactivity digest',
        'Nickname sync',
        'Default nickname prefix',
        'Club nickname prefixes',
        'Ranked tier roles',
        'Club-rank roles',
        'Overview sections',
        'Daily report channel',
        'Weekly report channel',
        'Monthly report channel',
      ]),
    );
  });

  it('opens the channels group with every channel choice', async () => {
    const nonce = await startSetup();
    const reply = await openGroup(nonce, 'channels');
    expect(reply.embeds[0].data.title).toBe('Channel settings');
    expect(customIds(reply)).toContain(`settings:setup:${nonce}:group_menu:channels`);
    expect(customIds(reply)).toContain(`settings:setup:${nonce}:back`);
  });

  it('opens overview, report, inactivity and verification channel pickers', async () => {
    const nonce = await startSetup();

    const overview = await openChoice(nonce, 'channels', 'overview_channel');
    expect(customIds(overview)).toContain(`settings:setup:${nonce}:overview_select`);
    expect(customIds(overview)).toContain(`settings:setup:${nonce}:overview_clear`);

    const daily = await openChoice(nonce, 'channels', 'daily_report');
    expect(customIds(daily)).toContain(`settings:setup:${nonce}:report_select:daily`);

    const weekly = await openChoice(nonce, 'channels', 'weekly_report');
    expect(customIds(weekly)).toContain(`settings:setup:${nonce}:report_select:weekly`);

    const monthly = await openChoice(nonce, 'channels', 'monthly_report');
    expect(customIds(monthly)).toContain(`settings:setup:${nonce}:report_select:monthly`);

    const inactivity = await openChoice(nonce, 'channels', 'inactivity_channel');
    expect(customIds(inactivity)).toContain(
      `settings:setup:${nonce}:inactivity_channel_select`,
    );

    const verification = await openChoice(nonce, 'verification', 'verification_channel');
    expect(customIds(verification)).toContain(
      `settings:setup:${nonce}:verification_channel_select`,
    );
  });

  it('saves overview and report channels directly from the setup picker', async () => {
    const nonce = await startSetup();

    const overview = component(`settings:setup:${nonce}:overview_select`, 'channel', [CHANNEL_ID]);
    await handleSettingsComponent(overview);
    expect(mocks.service.updateGuildSettings).toHaveBeenCalledWith(
      expect.objectContaining({ field: 'overviewChannelId', value: CHANNEL_ID }),
    );

    const monthly = component(`settings:setup:${nonce}:report_select:monthly`, 'channel', [
      CHANNEL_ID,
    ]);
    await handleSettingsComponent(monthly);
    expect(mocks.service.updateGuildSettings).toHaveBeenCalledWith(
      expect.objectContaining({ field: 'reportMonthlyChannelId', value: CHANNEL_ID }),
    );
  });

  it('saves and clears the inactivity channel without changing the threshold', async () => {
    const nonce = await startSetup();
    mocks.inactivity.readInactivitySettings.mockResolvedValue({ days: 14, channelId: null });

    const select = component(
      `settings:setup:${nonce}:inactivity_channel_select`,
      'channel',
      [CHANNEL_ID],
    );
    await handleSettingsComponent(select);
    expect(mocks.inactivity.updateInactivitySettings).toHaveBeenCalledWith(
      expect.objectContaining({ days: 14, channelId: CHANNEL_ID }),
    );

    const clear = component(`settings:setup:${nonce}:inactivity_channel_clear`, 'button');
    await handleSettingsComponent(clear);
    expect(mocks.inactivity.updateInactivitySettings).toHaveBeenCalledWith(
      expect.objectContaining({ days: 14, channelId: null }),
    );
  });

  it('toggles nickname sync from the automation group', async () => {
    const nonce = await startSetup();
    const disable = component(`settings:setup:${nonce}:nickname_sync_disable`, 'button');
    await handleSettingsComponent(disable);
    expect(mocks.nickname.saveGuildNicknameSettings).toHaveBeenCalledWith(
      expect.objectContaining({ guildId: GUILD_ID, enabled: false }),
    );

    const enable = component(`settings:setup:${nonce}:nickname_sync_enable`, 'button');
    await handleSettingsComponent(enable);
    expect(mocks.nickname.saveGuildNicknameSettings).toHaveBeenCalledWith(
      expect.objectContaining({ guildId: GUILD_ID, enabled: true }),
    );
  });

  it('shows command-owned settings with their current value', async () => {
    const nonce = await startSetup();

    const prefix = await openChoice(nonce, 'automation', 'nickname_prefix');
    expect(prefix.embeds[0].data.description).toContain('/fn nickname set');

    const ranked = await openChoice(nonce, 'roles', 'ranked_roles');
    expect(ranked.embeds[0].data.description).toContain('/fn set');

    const clubRoles = await openChoice(nonce, 'roles', 'club_roles');
    expect(clubRoles.embeds[0].data.description).toContain('/fn club-roles');

    const autoRoles = await openChoice(nonce, 'automation', 'auto_roles');
    expect(autoRoles.embeds[0].data.description).toContain('/fn rules');

    const overviewFields = await openChoice(nonce, 'reports', 'overview_fields');
    expect(overviewFields.embeds[0].data.description).toContain('/clubs fields');

    const inactivityDays = await openChoice(nonce, 'reports', 'inactivity_days');
    expect(inactivityDays.embeds[0].data.description).toContain('/settings inactivity');
  });

  it('lists registered clubs with their prefix and opens the modal to set one', async () => {
    const nonce = await startSetup();
    mocks.nickname.listGuildClubNicknamePrefixes.mockResolvedValue([
      { guildId: GUILD_ID, clubId: CLUB_ID, prefix: '[ALPHA]', updatedAt: null },
    ]);

    const pick = await openChoice(nonce, 'automation', 'club_prefixes');
    expect(customIds(pick)).toContain(`settings:setup:${nonce}:club_prefix_select`);
    const prefixField = (pick.embeds[0].data.fields as { name: string; value: string }[]).find(
      (field) => field.name === 'Current prefixes',
    );
    expect(prefixField?.value).toContain('[ALPHA]');

    const edit = component(`settings:setup:${nonce}:club_prefix_select`, 'string', [CLUB_ID]);
    await handleSettingsComponent(edit);
    expect(mocks.nickname.loadClubNicknamePrefix).toHaveBeenCalledWith(GUILD_ID, CLUB_ID);
    expect(customIds(payload(edit))).toEqual(
      expect.arrayContaining([
        `settings:setup:${nonce}:club_prefix_set:${CLUB_ID}`,
        `settings:setup:${nonce}:club_prefix_clear:${CLUB_ID}`,
      ]),
    );

    const set = component(
      `settings:setup:${nonce}:club_prefix_set:${CLUB_ID}`,
      'button',
    );
    await handleSettingsComponent(set);
    const modal = (set as unknown as { showModal: ReturnType<typeof vi.fn> }).showModal.mock
      .calls[0]?.[0] as any;
    expect(modal.data.custom_id).toBe(`settings:modal:${nonce}:club_prefix:${CLUB_ID}`);
  });

  it('clears a club prefix and re-syncs only that club', async () => {
    const nonce = await startSetup();
    const clear = component(
      `settings:setup:${nonce}:club_prefix_clear:${CLUB_ID}`,
      'button',
    );
    await handleSettingsComponent(clear);

    expect(mocks.nickname.saveClubNicknamePrefix).toHaveBeenCalledWith(
      expect.objectContaining({ guildId: GUILD_ID, clubId: CLUB_ID, prefix: null }),
    );
    expect(mocks.nickname.refreshNicknamesForClub).toHaveBeenCalledWith(
      expect.anything(),
      GUILD_ID,
      CLUB_ID,
    );
  });
});

describe('/settings setup modal', () => {
  it('saves the club prefix from the modal and refreshes the club', async () => {
    const nonce = await startSetup();
    const modal = {
      customId: `settings:modal:${nonce}:club_prefix:${CLUB_ID}`,
      user: { id: ACTOR_ID },
      guildId: GUILD_ID,
      guild: { ownerId: '999999999999999999' },
      member: null,
      memberPermissions: null,
      client: { guilds: { fetch: vi.fn(async () => ({ id: GUILD_ID })) } },
      fields: { getTextInputValue: vi.fn(() => '[ALPHA]') },
      replied: false,
      deferred: false,
      deferReply: vi.fn(async () => undefined),
      editReply: vi.fn(async () => undefined),
      reply: vi.fn(async () => undefined),
      followUp: vi.fn(async () => undefined),
    } as unknown as ModalSubmitInteraction;

    const handled = await handleSettingsModal(modal);

    expect(handled).toBe(true);
    expect(mocks.nickname.saveClubNicknamePrefix).toHaveBeenCalledWith(
      expect.objectContaining({ guildId: GUILD_ID, clubId: CLUB_ID, prefix: '[ALPHA]' }),
    );
    expect(mocks.nickname.refreshNicknamesForClub).toHaveBeenCalledWith(
      expect.anything(),
      GUILD_ID,
      CLUB_ID,
    );
  });

  it('ignores modal ids that are not club prefix forms', async () => {
    const modal = { customId: 'other:modal' } as unknown as ModalSubmitInteraction;
    expect(await handleSettingsModal(modal)).toBe(false);
  });
});
