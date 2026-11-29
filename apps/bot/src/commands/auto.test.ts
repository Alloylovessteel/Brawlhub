import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ButtonStyle,
  ChannelType,
  PermissionFlagsBits,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Guild,
} from 'discord.js';

const mocks = vi.hoisted(() => ({
  requireGlobalPermission: vi.fn(),
  loadGuildSettings: vi.fn(),
  updateGuildSettings: vi.fn(),
  ensureVerifiedRole: vi.fn(),
  ensureUnverifiedRole: vi.fn(),
  setupGuildAutomation: vi.fn(),
  setupGuildAutoRoles: vi.fn(),
  buildVerificationMessage: vi.fn(),
  replyAdminError: vi.fn(),
}));

vi.mock('../admin/service', () => ({
  AdminServiceError: class extends Error {},
  requireGlobalPermission: mocks.requireGlobalPermission,
  loadGuildSettings: mocks.loadGuildSettings,
  updateGuildSettings: mocks.updateGuildSettings,
}));

vi.mock('../admin/errors', () => ({ replyAdminError: mocks.replyAdminError }));

vi.mock('../ranked-roles/service', () => ({
  buildVerificationMessage: mocks.buildVerificationMessage,
  ensureVerifiedRole: mocks.ensureVerifiedRole,
  setupGuildAutomation: mocks.setupGuildAutomation,
}));

vi.mock('../role-automation/service', () => ({
  ensureUnverifiedRole: mocks.ensureUnverifiedRole,
  setupGuildAutoRoles: mocks.setupGuildAutoRoles,
}));

import { autoCommandData, handleAuto, handleAutoComponent } from './auto.js';

const GUILD_ID = '1488531664962326571';
const OTHER_GUILD_ID = '1488531664962326572';
const ACTOR_ID = '983248496884875286';
const CHANNEL_ID = '1488531664962326999';
const LOG_CHANNEL_ID = '1488531664962327000';
const VERIFIED_ROLE_ID = '1488531664962327111';
const UNVERIFIED_ROLE_ID = '1488531664962327112';

interface InteractionCalls {
  readonly deferReply: ReturnType<typeof vi.fn>;
  readonly editReply: ReturnType<typeof vi.fn>;
  readonly reply: ReturnType<typeof vi.fn>;
}

function collection<T extends { readonly id: string }>(
  values: readonly T[],
): Map<string, T> & { find(predicate: (value: T) => boolean): T | undefined } {
  const map = new Map(values.map((value) => [value.id, value]));
  return Object.assign(map, {
    find: (predicate: (value: T) => boolean) => [...map.values()].find(predicate),
  });
}

function fakeChannel(id: string, name: string) {
  return {
    id,
    name,
    type: ChannelType.GuildText,
    guild: { id: GUILD_ID },
  };
}

function fakeGuild(options: {
  readonly allowManageRoles?: boolean;
  readonly allowManageChannels?: boolean;
  readonly channels?: readonly { readonly id: string; readonly name: string }[];
  readonly roles?: readonly { readonly id: string }[];
} = {}): Guild {
  const allowed = new Set<bigint>();
  if (options.allowManageRoles !== false) allowed.add(PermissionFlagsBits.ManageRoles);
  if (options.allowManageChannels !== false) allowed.add(PermissionFlagsBits.ManageChannels);
  const channels = collection((options.channels ?? []).map((channel) => fakeChannel(channel.id, channel.name)));
  const roles = collection((options.roles ?? []).map((role) => ({ id: role.id, managed: false })));
  return {
    id: GUILD_ID,
    ownerId: ACTOR_ID,
    members: { me: { permissions: { has: (flag: bigint) => allowed.has(flag) } } },
    roles: { cache: roles, fetch: vi.fn(async () => roles) },
    channels: {
      cache: channels,
      fetch: vi.fn(async (id: string) => channels.get(id) ?? null),
      create: vi.fn(async (input: { name: string }) => {
        const created = fakeChannel(`created-${input.name}-${channels.size + 1}`, input.name);
        channels.set(created.id, created);
        return created;
      }),
    },
  } as unknown as Guild;
}

function settings(overrides: Record<string, unknown> = {}) {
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
    verificationChannelId: null,
    verificationMessageId: null,
    verificationLogChannelId: null,
    updatedAt: null,
    ...overrides,
  };
}

function chatInput(guild: Guild = fakeGuild()): ChatInputCommandInteraction & {
  readonly calls: InteractionCalls;
} {
  const calls = {
    deferReply: vi.fn(async () => undefined),
    editReply: vi.fn(async () => undefined),
    reply: vi.fn(async () => undefined),
  };
  return {
    guild,
    guildId: GUILD_ID,
    channelId: CHANNEL_ID,
    user: { id: ACTOR_ID, username: 'staff' },
    member: null,
    memberPermissions: null,
    options: { getChannel: () => null },
    client: { user: { id: 'bot-1' } },
    calls,
    ...calls,
  } as unknown as ChatInputCommandInteraction & { readonly calls: InteractionCalls };
}

function button(
  customId: string,
  guildId: string | null,
  guild: Guild | null = guildId === null ? null : fakeGuild(),
  userId = ACTOR_ID,
): ButtonInteraction & { readonly calls: InteractionCalls } {
  const calls = {
    deferReply: vi.fn(async () => undefined),
    editReply: vi.fn(async () => undefined),
    reply: vi.fn(async () => undefined),
  };
  return {
    customId,
    guildId,
    guild,
    user: { id: userId, username: 'staff' },
    member: null,
    memberPermissions: null,
    calls,
    ...calls,
  } as unknown as ButtonInteraction & { readonly calls: InteractionCalls };
}

function payload(interaction: { readonly calls: InteractionCalls }, method: 'editReply' | 'reply') {
  return interaction.calls[method].mock.calls[0]?.[0] as {
    readonly content?: string;
    readonly embeds?: readonly {
      readonly data: { readonly title?: string; readonly description?: string; readonly fields?: readonly { readonly name: string }[] };
    }[];
    readonly components?: readonly {
      readonly components: readonly { readonly data: { readonly custom_id: string; readonly style: number } }[];
    }[];
  };
}

function confirmId(interaction: { readonly calls: InteractionCalls }): string {
  const id = payload(interaction, 'editReply').components?.[0]?.components?.[0]?.data.custom_id;
  if (id === undefined) throw new Error('No confirmation button was rendered');
  return id;
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.requireGlobalPermission.mockResolvedValue({
    profileId: 'profile-1',
    discordUserId: ACTOR_ID,
    globalRole: 'admin',
  });
  mocks.loadGuildSettings.mockResolvedValue(settings());
  mocks.updateGuildSettings.mockResolvedValue(settings());
  mocks.ensureVerifiedRole.mockResolvedValue(VERIFIED_ROLE_ID);
  mocks.ensureUnverifiedRole.mockResolvedValue(UNVERIFIED_ROLE_ID);
  mocks.setupGuildAutomation.mockResolvedValue({
    guildId: GUILD_ID,
    mapping: {},
    verificationChannelId: CHANNEL_ID,
    verificationMessageId: 'message-1',
  });
  mocks.setupGuildAutoRoles.mockResolvedValue({
    guildId: GUILD_ID,
    configuredRoles: 45,
    createdRoles: 45,
    reusedRoles: 0,
    managedRoles: 45,
    kinds: ['Verify', 'Unverified', 'Trophy', 'Ranked League'],
    tiers: {},
    channelId: CHANNEL_ID,
  });
  mocks.buildVerificationMessage.mockReturnValue({
    embeds: [],
    components: [],
    allowedMentions: { parse: [] },
  });
});

describe('/auto setup command data', () => {
  it('keeps the single setup subcommand and exposes reusable channel options', () => {
    const json = autoCommandData.toJSON() as {
      name: string;
      options?: readonly {
        name: string;
        description: string;
        options?: readonly { name: string }[];
      }[];
    };
    expect(json.name).toBe('auto');
    expect(json.options).toHaveLength(1);
    expect(json.options?.[0]?.name).toBe('setup');
    expect(json.options?.[0]?.options?.map((option) => option.name)).toEqual([
      'channel',
      'log-channel',
    ]);
  });
});

describe('/auto setup confirmation flow', () => {
  it('previews role and channel creation without running setup yet', async () => {
    const interaction = chatInput();
    await handleAuto(interaction);

    const reply = payload(interaction, 'editReply');
    expect(reply.embeds?.[0]?.data.description).toContain('BrawlHub Unverified');
    expect(reply.embeds?.[0]?.data.description).toContain('bs-verify');
    expect(reply.embeds?.[0]?.data.description).toContain('verifylog');
    const buttons = reply.components?.[0]?.components ?? [];
    expect(buttons[0]?.data.custom_id).toMatch(/^auto:confirm:/);
    expect(buttons[0]?.data.style).toBe(ButtonStyle.Success);
    expect(buttons[1]?.data.custom_id).toMatch(/^auto:cancel:/);
    expect(mocks.setupGuildAutomation).not.toHaveBeenCalled();
    expect(mocks.setupGuildAutoRoles).not.toHaveBeenCalled();
  });

  it('creates or reuses both channels and both roles only after confirmation', async () => {
    const interaction = chatInput();
    await handleAuto(interaction);
    const confirm = button(confirmId(interaction), GUILD_ID);

    await handleAutoComponent(confirm);

    expect(mocks.ensureVerifiedRole).toHaveBeenCalledOnce();
    expect(mocks.ensureUnverifiedRole).toHaveBeenCalledOnce();
    expect((confirm.guild as any).channels.create).toHaveBeenCalledTimes(2);
    expect(mocks.updateGuildSettings).toHaveBeenCalledWith(
      expect.objectContaining({ field: 'verifiedRoleId', value: VERIFIED_ROLE_ID }),
    );
    expect(mocks.updateGuildSettings).toHaveBeenCalledWith(
      expect.objectContaining({ field: 'unverifiedRoleId', value: UNVERIFIED_ROLE_ID }),
    );
    expect(mocks.updateGuildSettings).toHaveBeenCalledWith(
      expect.objectContaining({ field: 'verificationLogChannelId', value: expect.any(String) }),
    );
    expect(mocks.setupGuildAutomation).toHaveBeenCalledWith(
      confirm.guild,
      expect.any(Object),
      expect.any(String),
    );
    expect(mocks.setupGuildAutoRoles).toHaveBeenCalledWith(
      confirm.guild,
      expect.any(Object),
      expect.any(String),
    );
    const summary = payload(confirm, 'editReply').embeds?.[0]?.data;
    expect(summary?.description).toContain('Unverified role');
    expect(summary?.fields?.map((field) => field.name)).toContain('Supported role kinds');
    expect(mocks.replyAdminError).not.toHaveBeenCalled();
  });

  it('also accepts guild-scoped setup confirmation ids', async () => {
    const interaction = chatInput();
    await handleAuto(interaction);
    const nonce = confirmId(interaction).split(':')[2];
    const confirm = button(`auto:setup-confirm:${GUILD_ID}:${nonce}`, GUILD_ID);

    await handleAutoComponent(confirm);

    expect(mocks.setupGuildAutomation).toHaveBeenCalledOnce();
    expect(payload(confirm, 'editReply').embeds?.[0]?.data.title).toBe('Automation setup complete');
  });

  it('reuses configured channels and roles instead of creating new ones', async () => {
    mocks.loadGuildSettings.mockResolvedValue(
      settings({
        verifiedRoleId: VERIFIED_ROLE_ID,
        unverifiedRoleId: UNVERIFIED_ROLE_ID,
        verificationChannelId: CHANNEL_ID,
        verificationLogChannelId: LOG_CHANNEL_ID,
      }),
    );
    const guild = fakeGuild({
      roles: [{ id: VERIFIED_ROLE_ID }, { id: UNVERIFIED_ROLE_ID }],
      channels: [
        { id: CHANNEL_ID, name: 'bs-verify' },
        { id: LOG_CHANNEL_ID, name: 'verifylog' },
      ],
    });
    const interaction = chatInput(guild);
    await handleAuto(interaction);
    const confirm = button(confirmId(interaction), GUILD_ID, guild);

    await handleAutoComponent(confirm);

    expect((guild as any).channels.create).not.toHaveBeenCalled();
    expect(mocks.setupGuildAutomation).toHaveBeenCalledWith(guild, expect.any(Object), CHANNEL_ID);
    expect(payload(confirm, 'editReply').embeds?.[0]?.data.description).toContain('reused');
  });

  it('reports missing Discord permissions before making any change', async () => {
    const guild = fakeGuild({ allowManageRoles: false });
    const interaction = chatInput(guild);
    await handleAuto(interaction);

    expect(payload(interaction, 'editReply').content).toContain('Manage Roles');
    expect(mocks.ensureVerifiedRole).not.toHaveBeenCalled();
    expect(mocks.setupGuildAutomation).not.toHaveBeenCalled();
  });

  it('rejects a setup confirmation from another guild', async () => {
    const interaction = chatInput();
    await handleAuto(interaction);
    const nonce = confirmId(interaction).split(':')[2];
    const confirm = button(`auto:setup-confirm:${GUILD_ID}:${nonce}`, OTHER_GUILD_ID);

    await handleAutoComponent(confirm);

    expect(payload(confirm, 'reply').content).toContain('different server');
    expect(confirm.calls.deferReply).not.toHaveBeenCalled();
    expect(mocks.setupGuildAutomation).not.toHaveBeenCalled();
  });

  it('does nothing when the wrong actor confirms', async () => {
    const interaction = chatInput();
    await handleAuto(interaction);
    const confirm = button(confirmId(interaction), GUILD_ID, fakeGuild(), 'someone-else');

    await handleAutoComponent(confirm);

    expect(payload(confirm, 'editReply').content).toContain('another user');
    expect(mocks.setupGuildAutomation).not.toHaveBeenCalled();
  });

  it('cancels without applying setup', async () => {
    const interaction = chatInput();
    await handleAuto(interaction);
    const cancelId = payload(interaction, 'editReply').components?.[0]?.components?.[1]?.data.custom_id;
    expect(cancelId).toBeDefined();
    const cancel = button(cancelId!, GUILD_ID);

    await handleAutoComponent(cancel);

    expect(payload(cancel, 'editReply').content).toContain('cancelled');
    expect(mocks.setupGuildAutomation).not.toHaveBeenCalled();
    expect(mocks.setupGuildAutoRoles).not.toHaveBeenCalled();
  });
});

describe('auto guide component guild isolation', () => {
  it('replies ephemerally when the guide belongs to another guild', async () => {
    const interaction = button(`auto:guide:${GUILD_ID}`, OTHER_GUILD_ID);
    await handleAutoComponent(interaction);

    expect(interaction.calls.deferReply).not.toHaveBeenCalled();
    const reply = payload(interaction, 'reply');
    expect(reply.content).toContain('different server');
    expect(mocks.buildVerificationMessage).not.toHaveBeenCalled();
  });

  it('shows the guide in the matching guild', async () => {
    const interaction = button(`auto:guide:${GUILD_ID}`, GUILD_ID);
    await handleAutoComponent(interaction);

    expect(interaction.calls.deferReply).toHaveBeenCalledOnce();
    expect(mocks.buildVerificationMessage).toHaveBeenCalledOnce();
    expect(interaction.calls.editReply).toHaveBeenCalledOnce();
  });
});
