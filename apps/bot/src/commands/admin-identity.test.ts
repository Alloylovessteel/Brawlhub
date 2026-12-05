import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatInputCommandInteraction } from 'discord.js';

const mocks = vi.hoisted(() => ({
  requireGlobalPermission: vi.fn(),
  recordAdminAudit: vi.fn(),
  linkPlayerManually: vi.fn(),
  notifyVerificationCompleted: vi.fn(),
  refreshGuildNicknameAfterLinkChange: vi.fn(),
  reconcileGuildRolesAfterUnverify: vi.fn(),
  reconcileGuildRolesForPlayer: vi.fn(),
  listGuildVerifiedLinks: vi.fn(),
  revokeAllLinksForDiscordUser: vi.fn(),
  revokeVerification: vi.fn(),
  replyAdminError: vi.fn(),
}));

vi.mock('../admin/service', () => ({
  AdminServiceError: class extends Error {},
  requireGlobalPermission: mocks.requireGlobalPermission,
  recordAdminAudit: mocks.recordAdminAudit,
}));

vi.mock('../admin/errors', () => ({ replyAdminError: mocks.replyAdminError }));

vi.mock('../operator-notifier.js', () => ({
  notifyVerificationCompleted: mocks.notifyVerificationCompleted,
}));

vi.mock('../nickname-sync/service.js', () => ({
  refreshGuildNicknameAfterLinkChange: mocks.refreshGuildNicknameAfterLinkChange,
}));

vi.mock('../role-automation/index.js', () => ({
  reconcileGuildRolesAfterUnverify: mocks.reconcileGuildRolesAfterUnverify,
  reconcileGuildRolesForPlayer: mocks.reconcileGuildRolesForPlayer,
}));

vi.mock('../verification/index.js', () => ({
  linkPlayerManually: mocks.linkPlayerManually,
  listGuildVerifiedLinks: mocks.listGuildVerifiedLinks,
  revokeAllLinksForDiscordUser: mocks.revokeAllLinksForDiscordUser,
  revokeVerification: mocks.revokeVerification,
}));

import {
  handleTag,
  handleUnverifyAll,
  handleUnverifyAllComponent,
  handleUnverifyOne,
  handleUnverifyOneComponent,
} from './admin-identity.js';

const GUILD_ID = '1488531664962326571';
const ACTOR_ID = '983248496884875286';
const TARGET_ID = '983248496884875299';
const STAFF_ID = 'profile-1';

function interaction(): ChatInputCommandInteraction & {
  readonly calls: Record<string, ReturnType<typeof vi.fn>>;
} {
  const calls = {
    deferReply: vi.fn(async () => undefined),
    editReply: vi.fn(async () => undefined),
    reply: vi.fn(async () => undefined),
  };
  return {
    guild: { id: GUILD_ID, ownerId: ACTOR_ID },
    guildId: GUILD_ID,
    user: { id: ACTOR_ID, username: 'staff' },
    member: null,
    memberPermissions: null,
    client: {},
    options: {
      getSubcommand: () => 'tag',
      getUser: () => ({ id: TARGET_ID }),
      getString: (name: string) => (name === 'tag' ? '#ABC' : null),
    },
    calls,
    ...calls,
  } as unknown as ChatInputCommandInteraction & {
    readonly calls: Record<string, ReturnType<typeof vi.fn>>;
  };
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.requireGlobalPermission.mockResolvedValue({
    profileId: STAFF_ID,
    discordUserId: ACTOR_ID,
    globalRole: 'admin',
  });
  mocks.linkPlayerManually.mockResolvedValue({
    kind: 'ok',
    account: { tag: 'ABC', name: 'Player', isMain: true },
  });
  mocks.reconcileGuildRolesForPlayer.mockResolvedValue({
    kind: 'ok',
    rolesAdded: 2,
    rolesRemoved: 1,
  });
  mocks.reconcileGuildRolesAfterUnverify.mockResolvedValue({
    kind: 'ok',
    rolesAdded: 1,
    rolesRemoved: 2,
  });
  mocks.listGuildVerifiedLinks.mockResolvedValue([
    {
      verificationId: 'verification-1',
      discordUserId: TARGET_ID,
      tag: 'ABC',
      name: 'Player',
      isMain: true,
    },
  ]);
  mocks.revokeVerification.mockResolvedValue({ kind: 'ok', promoted: false });
  mocks.revokeAllLinksForDiscordUser.mockResolvedValue({ kind: 'ok', revoked: 1 });
});

function componentInteraction(customId: string): any {
  const calls = {
    deferUpdate: vi.fn(async () => undefined),
    editReply: vi.fn(async () => undefined),
  };
  return {
    guild: { id: GUILD_ID, ownerId: ACTOR_ID },
    guildId: GUILD_ID,
    user: { id: ACTOR_ID, username: 'staff' },
    member: null,
    memberPermissions: null,
    client: {},
    customId,
    calls,
    ...calls,
  };
}

function confirmationCustomId(
  value: ReturnType<typeof interaction>,
  commandName: string,
): string {
  const reply = value.calls.editReply!.mock.calls[0]?.[0] as {
    readonly components?: readonly { toJSON(): { components: readonly { custom_id?: string }[] } }[];
  };
  const customId = reply.components?.[0]?.toJSON().components[0]?.custom_id;
  if (customId === undefined) throw new Error('Confirmation component was not rendered');
  return customId;
}

describe('verification permission context', () => {
  it('authorizes a staff link through guild roles', async () => {
    await handleTag(interaction());

    expect(mocks.requireGlobalPermission).toHaveBeenCalledWith(ACTOR_ID, 'members:verify', {
      guildId: GUILD_ID,
      memberPermissions: null,
      memberRoleIds: null,
      isGuildOwner: true,
      discordUsername: 'staff',
    });
  });

  it('authorizes unverify-all through guild roles', async () => {
    await handleUnverifyAll(interaction());

    expect(mocks.requireGlobalPermission).toHaveBeenCalledWith(
      ACTOR_ID,
      'members:verify',
      expect.objectContaining({ guildId: GUILD_ID, isGuildOwner: true }),
    );
  });

  it('re-checks guild roles when confirming unverify-all', async () => {
    const first = interaction();
    await handleUnverifyAll(first);
    const component = componentInteraction(confirmationCustomId(first, 'unverify-all'));

    await handleUnverifyAllComponent(component);

    expect(mocks.requireGlobalPermission).toHaveBeenLastCalledWith(
      ACTOR_ID,
      'members:verify',
      expect.objectContaining({ guildId: GUILD_ID, isGuildOwner: true }),
    );
  });

  it('keeps the global-only check for staff links in DMs', async () => {
    const dm = interaction() as unknown as Record<string, unknown>;
    dm.guild = null;
    dm.guildId = null;

    await handleTag(dm as unknown as ChatInputCommandInteraction);

    expect(mocks.requireGlobalPermission).toHaveBeenCalledWith(ACTOR_ID, 'members:verify', {
      discordUsername: 'staff',
    });
  });

  it('keeps the global-only check for unverify-all in DMs', async () => {
    const dm = interaction() as unknown as Record<string, unknown>;
    dm.guild = null;
    dm.guildId = null;
    await handleUnverifyAll(dm as unknown as ChatInputCommandInteraction);
    expect(mocks.requireGlobalPermission).toHaveBeenLastCalledWith(ACTOR_ID, 'members:verify', {
      discordUsername: 'staff',
    });

    const component = componentInteraction(confirmationCustomId(dm as never, 'unverify-all'));
    component.guild = null;
    component.guildId = null;
    await handleUnverifyAllComponent(component);

    expect(mocks.requireGlobalPermission).toHaveBeenLastCalledWith(ACTOR_ID, 'members:verify', {
      discordUsername: 'staff',
    });
  });
});

describe('staff link role reconciliation', () => {
  it('reconciles auto roles after a successful staff link', async () => {
    const value = interaction();
    await handleTag(value);

    expect(mocks.reconcileGuildRolesForPlayer).toHaveBeenCalledWith(GUILD_ID, TARGET_ID, {
      client: value.client,
    });
    expect(mocks.replyAdminError).not.toHaveBeenCalled();
  });

  it('does not reconcile when the link itself failed', async () => {
    mocks.linkPlayerManually.mockResolvedValue({ kind: 'player-not-found' });
    await handleTag(interaction());

    expect(mocks.reconcileGuildRolesForPlayer).not.toHaveBeenCalled();
  });

  it('does not fail a successful staff link when reconciliation throws', async () => {
    mocks.reconcileGuildRolesForPlayer.mockRejectedValue(new Error('role service down'));
    const value = interaction();
    await handleTag(value);

    expect(mocks.replyAdminError).not.toHaveBeenCalled();
    expect(value.calls.editReply).toHaveBeenCalledOnce();
  });
});

describe('unverify role reconciliation', () => {
  it('restores auto roles after a confirmed single-account unverify', async () => {
    const first = interaction();
    await handleUnverifyOne(first);
    const component = componentInteraction(confirmationCustomId(first, 'unverify-one'));

    await handleUnverifyOneComponent(component);

    expect(mocks.revokeVerification).toHaveBeenCalledWith('verification-1', STAFF_ID);
    expect(mocks.reconcileGuildRolesAfterUnverify).toHaveBeenCalledWith(GUILD_ID, TARGET_ID, {
      client: component.client,
    });
    expect(mocks.replyAdminError).not.toHaveBeenCalled();
  });

  it('restores auto roles after a confirmed all-account unverify', async () => {
    const first = interaction();
    await handleUnverifyAll(first);
    const component = componentInteraction(confirmationCustomId(first, 'unverify-all'));

    await handleUnverifyAllComponent(component);

    expect(mocks.revokeAllLinksForDiscordUser).toHaveBeenCalledWith(TARGET_ID, STAFF_ID);
    expect(mocks.reconcileGuildRolesAfterUnverify).toHaveBeenCalledWith(GUILD_ID, TARGET_ID, {
      client: component.client,
    });
  });

  it('does not reconcile roles when the unverify itself failed', async () => {
    const first = interaction();
    await handleUnverifyOne(first);
    mocks.revokeVerification.mockResolvedValue({ kind: 'not-active' });
    const component = componentInteraction(confirmationCustomId(first, 'unverify-one'));

    await handleUnverifyOneComponent(component);

    expect(mocks.reconcileGuildRolesAfterUnverify).not.toHaveBeenCalled();
  });

  it('does not fail a successful unverify when role reconciliation throws', async () => {
    const first = interaction();
    await handleUnverifyOne(first);
    mocks.reconcileGuildRolesAfterUnverify.mockRejectedValue(new Error('role service down'));
    const component = componentInteraction(confirmationCustomId(first, 'unverify-one'));

    await handleUnverifyOneComponent(component);

    expect(mocks.replyAdminError).not.toHaveBeenCalled();
    expect(component.calls.editReply).toHaveBeenCalledOnce();
  });
});
