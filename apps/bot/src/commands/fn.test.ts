import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ButtonInteraction, ChatInputCommandInteraction } from 'discord.js';

const mocks = vi.hoisted(() => ({
  requireGlobalPermission: vi.fn(),
  listAutoRoleRules: vi.fn(),
  getAutoRoleRule: vi.fn(),
  saveAutoRoleRule: vi.fn(),
  clearAutoRoleRule: vi.fn(),
  setAutoRoleRuleEnabled: vi.fn(),
  reconcileGuildRoles: vi.fn(),
  reconcileGuildRolesForPlayer: vi.fn(),
  refreshMemberRankedRole: vi.fn(),
  loadGuildRankedRoleState: vi.fn(),
  saveGuildRankedRoleMapping: vi.fn(),
  loadGuildNicknameSettings: vi.fn(),
  saveGuildNicknameSettings: vi.fn(),
  syncMemberNickname: vi.fn(),
  releaseManagedNicknamesAfterDisable: vi.fn(),
  listGuildClubNicknamePrefixes: vi.fn(),
  saveClubNicknamePrefix: vi.fn(),
  refreshNicknamesForClub: vi.fn(),
  getRegisteredClubs: vi.fn(),
  filterRegisteredClubs: vi.fn(),
  respondToAutocomplete: vi.fn(),
  respondWithLookupUnavailableChoice: vi.fn(),
  replyAdminError: vi.fn(),
  replyExpiredComponent: vi.fn(),
}));

vi.mock('../admin/service', () => ({
  AdminServiceError: class extends Error {},
  requireGlobalPermission: mocks.requireGlobalPermission,
}));

vi.mock('../admin/errors', () => ({ replyAdminError: mocks.replyAdminError }));
vi.mock('../discord/errors', () => ({
  replyExpiredComponent: mocks.replyExpiredComponent,
  respondToAutocomplete: mocks.respondToAutocomplete,
  respondWithLookupUnavailableChoice: mocks.respondWithLookupUnavailableChoice,
}));

vi.mock('../clubs/service', () => ({
  getRegisteredClubs: mocks.getRegisteredClubs,
  filterRegisteredClubs: mocks.filterRegisteredClubs,
}));

vi.mock('../role-automation/index.js', () => ({
  clearAutoRoleRule: mocks.clearAutoRoleRule,
  DEFAULT_TIER_KEYS: {
    verify: ['verified'],
    unverified: ['unverified'],
    trophy: ['5000', '10000', '20000', '30000', '50000'],
    solo_win: ['100', '500', '1000', '5000'],
    duo_win: ['100', '500', '1000', '5000'],
    vs_win: ['100', '500', '1000', '5000'],
    brawler: ['10', '20', '30', '40', '50'],
    level: ['25', '35', '50', '70', '100'],
    ranked: ['BRONZE', 'SILVER', 'GOLD', 'DIAMOND', 'MYTHIC', 'LEGENDARY', 'MASTERS', 'PRO'],
    club: ['senior', 'vicePresident', 'president'],
    fame: ['1000', '5000', '10000', '20000', '35000'],
  },
  getAutoRoleRule: mocks.getAutoRoleRule,
  isRoleKind: (value: unknown) =>
    typeof value === 'string' &&
    [
      'verify',
      'unverified',
      'trophy',
      'solo_win',
      'duo_win',
      'vs_win',
      'brawler',
      'level',
      'ranked',
      'club',
      'fame',
    ].includes(value),
  listAutoRoleRules: mocks.listAutoRoleRules,
  reconcileGuildRoles: mocks.reconcileGuildRoles,
  reconcileGuildRolesForPlayer: mocks.reconcileGuildRolesForPlayer,
  ROLE_KINDS: [
    { kind: 'verify', label: 'Verify' },
    { kind: 'unverified', label: 'Unverified' },
    { kind: 'trophy', label: 'Trophy' },
    { kind: 'solo_win', label: 'Solo Win' },
    { kind: 'duo_win', label: 'Duo Win' },
    { kind: 'vs_win', label: '3vs3 Win' },
    { kind: 'brawler', label: 'Brawler' },
    { kind: 'level', label: 'Level' },
    { kind: 'ranked', label: 'Ranked League' },
    { kind: 'club', label: 'Club' },
    { kind: 'fame', label: 'Fame' },
  ],
  ROLE_KIND_LABELS: {
    verify: 'Verify',
    unverified: 'Unverified',
    trophy: 'Trophy',
    solo_win: 'Solo Win',
    duo_win: 'Duo Win',
    vs_win: '3vs3 Win',
    brawler: 'Brawler',
    level: 'Level',
    ranked: 'Ranked League',
    club: 'Club',
    fame: 'Fame',
  },
  saveAutoRoleRule: mocks.saveAutoRoleRule,
  setAutoRoleRuleEnabled: mocks.setAutoRoleRuleEnabled,
}));

vi.mock('../ranked-roles/service', () => ({
  RANKED_TIERS: ['BRONZE', 'SILVER', 'GOLD', 'DIAMOND', 'MYTHIC', 'LEGENDARY', 'MASTERS', 'PRO'],
  loadGuildRankedRoleState: mocks.loadGuildRankedRoleState,
  saveGuildRankedRoleMapping: mocks.saveGuildRankedRoleMapping,
  refreshMemberRankedRole: mocks.refreshMemberRankedRole,
}));

vi.mock('../nickname-sync/service', () => ({
  loadGuildNicknameSettings: mocks.loadGuildNicknameSettings,
  saveGuildNicknameSettings: mocks.saveGuildNicknameSettings,
  syncMemberNickname: mocks.syncMemberNickname,
  releaseManagedNicknamesAfterDisable: mocks.releaseManagedNicknamesAfterDisable,
  listGuildClubNicknamePrefixes: mocks.listGuildClubNicknamePrefixes,
  saveClubNicknamePrefix: mocks.saveClubNicknamePrefix,
  refreshNicknamesForClub: mocks.refreshNicknamesForClub,
}));

import { fnCommandData, handleFn, handleFnAutocomplete, handleFnComponent } from './fn.js';

const GUILD_ID = '1488531664962326571';
const OTHER_GUILD_ID = '1488531664962326572';
const ACTOR_ID = '983248496884875286';
const ROLE_ID = '1488531664962327999';

interface JsonOption {
  readonly name: string;
  readonly type?: number;
  readonly required?: boolean;
  readonly description?: string;
  readonly options?: readonly JsonOption[];
  readonly choices?: readonly { readonly name: string; readonly value: string }[];
}

interface InteractionCalls {
  readonly deferReply: ReturnType<typeof vi.fn>;
  readonly editReply: ReturnType<typeof vi.fn>;
  readonly reply: ReturnType<typeof vi.fn>;
  readonly followUp: ReturnType<typeof vi.fn>;
}

interface ChatInputOptions {
  readonly group?: string | null;
  readonly subcommand?: string;
  readonly strings?: Record<string, string>;
  readonly roleId?: string;
}

function chatInput(options: ChatInputOptions = {}): ChatInputCommandInteraction & {
  readonly calls: InteractionCalls;
} {
  const calls = {
    deferReply: vi.fn(async () => undefined),
    editReply: vi.fn(async () => undefined),
    reply: vi.fn(async () => undefined),
    followUp: vi.fn(async () => undefined),
  };
  return {
    guild: { id: GUILD_ID, ownerId: ACTOR_ID },
    guildId: GUILD_ID,
    user: { id: ACTOR_ID, username: 'staff' },
    member: null,
    memberPermissions: null,
    client: {},
    options: {
      getSubcommandGroup: () => options.group ?? null,
      getSubcommand: () => options.subcommand ?? 'list',
      getString: (name: string) => options.strings?.[name] ?? null,
      getRole: () => ({ id: options.roleId ?? ROLE_ID }),
    },
    calls,
    ...calls,
  } as unknown as ChatInputCommandInteraction & { readonly calls: InteractionCalls };
}

function button(customId: string, guildId: string | null): ButtonInteraction & {
  readonly calls: InteractionCalls;
} {
  const calls = {
    deferReply: vi.fn(async () => undefined),
    editReply: vi.fn(async () => undefined),
    reply: vi.fn(async () => undefined),
    followUp: vi.fn(async () => undefined),
  };
  return {
    customId,
    guildId,
    guild: guildId === null ? null : { id: guildId },
    user: { id: ACTOR_ID, username: 'staff' },
    member: null,
    memberPermissions: null,
    client: {},
    calls,
    ...calls,
  } as unknown as ButtonInteraction & { readonly calls: InteractionCalls };
}

function payload(interaction: { readonly calls: InteractionCalls }, method: keyof InteractionCalls) {
  return interaction.calls[method].mock.calls[0]?.[0] as {
    readonly content?: string;
    readonly flags?: unknown;
    readonly embeds?: readonly { data: Record<string, unknown> }[];
    readonly components?: readonly {
      readonly components: readonly { readonly data: { readonly custom_id: string } }[];
    }[];
  };
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.requireGlobalPermission.mockResolvedValue({
    profileId: 'profile-1',
    discordUserId: ACTOR_ID,
    globalRole: 'admin',
  });
  mocks.listAutoRoleRules.mockResolvedValue([]);
  mocks.getAutoRoleRule.mockResolvedValue(null);
  mocks.saveAutoRoleRule.mockResolvedValue({
    guildId: GUILD_ID,
    kind: 'unverified',
    tierKey: 'unverified',
    roleId: ROLE_ID,
    enabled: true,
    priority: 10,
  });
  mocks.setAutoRoleRuleEnabled.mockResolvedValue({
    guildId: GUILD_ID,
    kind: 'unverified',
    tierKey: 'unverified',
    roleId: ROLE_ID,
    enabled: true,
    priority: 10,
  });
  mocks.reconcileGuildRoles.mockResolvedValue({
    guildId: GUILD_ID,
    runId: 'run-1',
    configuredRoles: 12,
    managedRoles: 12,
    usersProcessed: 3,
    rolesAdded: 2,
    rolesRemoved: 1,
    rolesUnchanged: 9,
    errorCount: 0,
    membersNotFound: 0,
  });
  mocks.reconcileGuildRolesForPlayer.mockResolvedValue({
    kind: 'ok',
    rolesAdded: 1,
    rolesRemoved: 0,
  });
  mocks.loadGuildRankedRoleState.mockResolvedValue({ mapping: {} });
  mocks.loadGuildNicknameSettings.mockResolvedValue({ enabled: false, prefix: null });
  mocks.listGuildClubNicknamePrefixes.mockResolvedValue([]);
  mocks.saveClubNicknamePrefix.mockResolvedValue({
    guildId: GUILD_ID,
    clubId: 'club-1',
    prefix: '[ALPHA]',
    updatedAt: null,
  });
  mocks.saveGuildNicknameSettings.mockResolvedValue({ enabled: true, prefix: '[TAG]' });
  mocks.refreshNicknamesForClub.mockResolvedValue({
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
  mocks.getRegisteredClubs.mockResolvedValue([
    { id: 'club-1', tag: '2UG9', name: 'Alpha' },
    { id: 'club-2', tag: '8P2L', name: 'Beta' },
  ]);
  mocks.filterRegisteredClubs.mockImplementation((clubs: unknown) => clubs as never);
});

describe('/fn command schema', () => {
  it('keeps nickname settings inside the existing /fn anchor', () => {
    const options = (fnCommandData.toJSON().options ?? []) as readonly JsonOption[];
    const topLevelNames = options.map((option) => option.name);

    expect(fnCommandData.name).toBe('fn');
    expect(topLevelNames).toContain('list');
    expect(topLevelNames).toContain('set');
    expect(topLevelNames).toContain('me');

    const group = options.find((option) => option.name === 'nickname');
    expect(group?.type).toBe(2);
  });

  it('requires the prefix option and offers a club override for /fn nickname set', () => {
    const options = (fnCommandData.toJSON().options ?? []) as readonly JsonOption[];
    const group = options.find((option) => option.name === 'nickname');
    const subcommands = group?.options ?? [];
    expect(subcommands.map((option) => option.name)).toEqual([
      'view',
      'set',
      'clear',
      'enable',
      'disable',
      'me',
    ]);

    expect(subcommands.find((option) => option.name === 'set')?.options).toEqual([
      {
        name: 'prefix',
        description: 'Prefix such as [TAG]; brackets are kept as typed',
        type: 3,
        required: true,
        max_length: 16,
      },
      {
        name: 'club',
        description: 'Registered club to override; omit to set the server default',
        type: 3,
        required: false,
        max_length: 100,
        autocomplete: true,
      },
    ]);
  });

  it('offers a club option for /fn nickname clear', () => {
    const options = (fnCommandData.toJSON().options ?? []) as readonly JsonOption[];
    const group = options.find((option) => option.name === 'nickname');
    const clear = group?.options?.find((option) => option.name === 'clear');
    expect(clear?.options).toEqual([
      {
        name: 'club',
        description: 'Registered club override to remove; omit to clear the server default',
        type: 3,
        required: false,
        max_length: 100,
        autocomplete: true,
      },
    ]);
  });

  it('adds every rules subcommand under the same /fn anchor', () => {
    const options = (fnCommandData.toJSON().options ?? []) as readonly JsonOption[];
    expect(options).toHaveLength(5);
    const group = options.find((option) => option.name === 'rules');
    expect(group?.type).toBe(2);
    expect(group?.options?.map((option) => option.name)).toEqual([
      'view',
      'set',
      'clear',
      'enable',
      'disable',
      'refresh',
      'me',
    ]);

    const set = group?.options?.find((option) => option.name === 'set');
    expect(set?.options?.map((option) => option.name)).toEqual(['kind', 'tier', 'role']);
    const kind = set?.options?.find((option) => option.name === 'kind');
    expect(kind?.required).toBe(true);
    expect(kind?.choices?.map((choice) => choice.value)).toContain('verify');
    expect(kind?.choices?.map((choice) => choice.value)).toContain('unverified');
    expect(kind?.choices?.map((choice) => choice.value)).not.toContain('megapig');
  });
});

describe('/fn rules', () => {
  it('shows all rules publicly and marks MegaPig unsupported', async () => {
    const interaction = chatInput({ group: 'rules', subcommand: 'view' });
    await handleFn(interaction);

    expect(payload(interaction, 'deferReply').flags).toBeUndefined();
    expect(mocks.listAutoRoleRules).toHaveBeenCalledWith(GUILD_ID);
    const embed = payload(interaction, 'editReply').embeds?.[0]?.data;
    expect(JSON.stringify(embed)).toContain('Unverified / unverified');
    expect(JSON.stringify(embed)).toContain('MegaPig');
    expect(JSON.stringify(embed)).toContain('unsupported');
    const components = payload(interaction, 'editReply').components?.[0]?.components ?? [];
    expect(components.map((component) => component.data.custom_id)).toEqual([
      `fn:rules-me:${GUILD_ID}`,
      `fn:rules-refresh:${GUILD_ID}`,
    ]);
  });

  it('sets only the requested kind and tier after checking clubs:write', async () => {
    const interaction = chatInput({
      group: 'rules',
      subcommand: 'set',
      strings: { kind: 'unverified', tier: 'unverified' },
    });
    await handleFn(interaction);

    expect(mocks.requireGlobalPermission).toHaveBeenCalledWith(
      ACTOR_ID,
      'clubs:write',
      expect.any(Object),
    );
    expect(mocks.saveAutoRoleRule).toHaveBeenCalledWith({
      guildId: GUILD_ID,
      kind: 'unverified',
      tierKey: 'unverified',
      roleId: ROLE_ID,
      actor: expect.any(Object),
    });
    expect(payload(interaction, 'deferReply').flags).toBeDefined();
  });

  it('rejects a tier that is not in DEFAULT_TIER_KEYS', async () => {
    const interaction = chatInput({
      group: 'rules',
      subcommand: 'set',
      strings: { kind: 'unverified', tier: 'megapig' },
    });
    await handleFn(interaction);

    expect(mocks.saveAutoRoleRule).not.toHaveBeenCalled();
    expect(payload(interaction, 'editReply').content).toContain('supported kind and a tier');
  });

  it('clears one rule only when the named role matches', async () => {
    mocks.getAutoRoleRule.mockResolvedValue({
      guildId: GUILD_ID,
      kind: 'unverified',
      tierKey: 'unverified',
      roleId: ROLE_ID,
      enabled: true,
      priority: 10,
    });
    const interaction = chatInput({
      group: 'rules',
      subcommand: 'clear',
      strings: { kind: 'unverified', tier: 'unverified' },
      roleId: ROLE_ID,
    });
    await handleFn(interaction);

    expect(mocks.clearAutoRoleRule).toHaveBeenCalledWith({
      guildId: GUILD_ID,
      kind: 'unverified',
      tierKey: 'unverified',
      actor: expect.any(Object),
    });
    expect(payload(interaction, 'editReply').content).toContain('Other rules were left unchanged');
  });

  it('reconciles every rule from refresh', async () => {
    const interaction = chatInput({ group: 'rules', subcommand: 'refresh' });
    await handleFn(interaction);

    expect(mocks.reconcileGuildRoles).toHaveBeenCalledOnce();
    expect(payload(interaction, 'editReply').embeds?.[0]?.data).toMatchObject({
      title: 'Auto roles reconciled',
    });
  });

  it('reconciles only the caller from rules me', async () => {
    const interaction = chatInput({ group: 'rules', subcommand: 'me' });
    await handleFn(interaction);

    expect(mocks.reconcileGuildRolesForPlayer).toHaveBeenCalledWith(
      GUILD_ID,
      ACTOR_ID,
      expect.any(Object),
    );
    expect(payload(interaction, 'editReply').content).toContain('Auto roles refreshed');
  });
});

describe('/fn components', () => {
  it('keeps the original ranked-role refresh button', async () => {
    const interaction = button(`fn:me:${GUILD_ID}`, GUILD_ID);
    await handleFnComponent(interaction);

    expect(mocks.refreshMemberRankedRole).toHaveBeenCalledOnce();
  });

  it('reconciles the guild from the rules refresh button after checking permission', async () => {
    const interaction = button(`fn:rules-refresh:${GUILD_ID}`, GUILD_ID);
    await handleFnComponent(interaction);

    expect(mocks.requireGlobalPermission).toHaveBeenCalledWith(
      ACTOR_ID,
      'clubs:write',
      expect.any(Object),
    );
    expect(mocks.reconcileGuildRoles).toHaveBeenCalledOnce();
    expect(payload(interaction, 'editReply').content).toContain('Auto roles refreshed');
  });

  it('reconciles only the caller from the rules me button', async () => {
    const interaction = button(`fn:rules-me:${GUILD_ID}`, GUILD_ID);
    await handleFnComponent(interaction);

    expect(mocks.reconcileGuildRolesForPlayer).toHaveBeenCalledWith(
      GUILD_ID,
      ACTOR_ID,
      expect.any(Object),
    );
  });

  it('rejects rules buttons from another guild', async () => {
    const interaction = button(`fn:rules-me:${GUILD_ID}`, OTHER_GUILD_ID);
    await handleFnComponent(interaction);

    expect(mocks.replyExpiredComponent).toHaveBeenCalledOnce();
    expect(mocks.reconcileGuildRolesForPlayer).not.toHaveBeenCalled();
  });
});

describe('/fn nickname', () => {
  it('shows the default prefix and every registered club prefix', async () => {
    mocks.loadGuildNicknameSettings.mockResolvedValue({ enabled: true, prefix: '[TAG]' });
    mocks.listGuildClubNicknamePrefixes.mockResolvedValue([
      { guildId: GUILD_ID, clubId: 'club-1', prefix: '[ALPHA]', updatedAt: null },
    ]);

    const interaction = chatInput({ group: 'nickname', subcommand: 'view' });
    await handleFn(interaction);

    const reply = payload(interaction, 'editReply');
    expect(reply.embeds?.[0]?.data.title).toBe('Verified player nicknames');
    expect(reply.embeds?.[0]?.data.description).toContain('[TAG]');
    const clubField = (reply.embeds?.[0]?.data.fields as any[]).find(
      (field) => field.name === 'Club prefixes',
    );
    expect(clubField.value).toContain('Alpha');
    expect(clubField.value).toContain('[ALPHA]');
    expect(clubField.value).toContain('Beta');
    expect(clubField.value).toContain('server default');
  });

  it('sets one registered club prefix and re-syncs that club', async () => {
    const interaction = chatInput({
      group: 'nickname',
      subcommand: 'set',
      strings: { prefix: '[ALPHA]', club: 'club-1' },
    });
    await handleFn(interaction);

    expect(mocks.saveClubNicknamePrefix).toHaveBeenCalledWith({
      guildId: GUILD_ID,
      clubId: 'club-1',
      prefix: '[ALPHA]',
      actor: expect.objectContaining({ discordUserId: ACTOR_ID }),
    });
    expect(mocks.refreshNicknamesForClub).toHaveBeenCalledWith(
      expect.anything(),
      GUILD_ID,
      'club-1',
    );
    expect(mocks.saveGuildNicknameSettings).not.toHaveBeenCalled();
    expect(payload(interaction, 'editReply').embeds?.[0]?.data.title).toBe(
      'Club nickname prefix updated',
    );
  });

  it('sets the server default when no club is supplied', async () => {
    const interaction = chatInput({
      group: 'nickname',
      subcommand: 'set',
      strings: { prefix: '[TAG]' },
    });
    await handleFn(interaction);

    expect(mocks.saveGuildNicknameSettings).toHaveBeenCalledWith({
      guildId: GUILD_ID,
      actor: expect.objectContaining({ discordUserId: ACTOR_ID }),
      prefix: '[TAG]',
      enabled: true,
    });
    expect(mocks.saveClubNicknamePrefix).not.toHaveBeenCalled();
  });

  it('clears one club prefix and re-syncs that club', async () => {
    const interaction = chatInput({
      group: 'nickname',
      subcommand: 'clear',
      strings: { club: 'club-2' },
    });
    await handleFn(interaction);

    expect(mocks.saveClubNicknamePrefix).toHaveBeenCalledWith({
      guildId: GUILD_ID,
      clubId: 'club-2',
      prefix: null,
      actor: expect.objectContaining({ discordUserId: ACTOR_ID }),
    });
    expect(mocks.refreshNicknamesForClub).toHaveBeenCalledWith(
      expect.anything(),
      GUILD_ID,
      'club-2',
    );
    expect(payload(interaction, 'editReply').content).toContain('Beta');
  });

  it('rejects a club that is not registered to the server', async () => {
    const interaction = chatInput({
      group: 'nickname',
      subcommand: 'set',
      strings: { prefix: '[X]', club: 'missing-club' },
    });
    await handleFn(interaction);

    expect(mocks.saveClubNicknamePrefix).not.toHaveBeenCalled();
    expect(payload(interaction, 'editReply').content).toContain('not registered');
  });

  it('offers registered clubs for the club autocomplete option', async () => {
    const interaction = {
      guildId: GUILD_ID,
      user: { id: ACTOR_ID },
      options: {
        getSubcommandGroup: () => 'nickname',
        getFocused: () => ({ name: 'club', value: 'alp' }),
      },
      respond: vi.fn(async () => undefined),
    } as unknown as Parameters<typeof handleFnAutocomplete>[0];

    await handleFnAutocomplete(interaction);

    expect(mocks.getRegisteredClubs).toHaveBeenCalledWith(GUILD_ID);
    expect(mocks.filterRegisteredClubs).toHaveBeenCalledWith(
      expect.any(Array),
      'alp',
    );
    expect(mocks.respondToAutocomplete).toHaveBeenCalledWith(interaction, [
      { name: 'Alpha (#2UG9)', value: 'club-1' },
      { name: 'Beta (#8P2L)', value: 'club-2' },
    ]);
  });

  it('returns no autocomplete choices outside the nickname club option', async () => {
    const interaction = {
      guildId: GUILD_ID,
      user: { id: ACTOR_ID },
      options: {
        getSubcommandGroup: () => 'rules',
        getFocused: () => ({ name: 'club', value: '' }),
      },
      respond: vi.fn(async () => undefined),
    } as unknown as Parameters<typeof handleFnAutocomplete>[0];

    await handleFnAutocomplete(interaction);

    expect(mocks.respondToAutocomplete).toHaveBeenCalledWith(interaction, []);
    expect(mocks.getRegisteredClubs).not.toHaveBeenCalled();
  });
});
