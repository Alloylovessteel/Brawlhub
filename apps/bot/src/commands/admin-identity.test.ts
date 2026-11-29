import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatInputCommandInteraction } from 'discord.js';

const mocks = vi.hoisted(() => ({
  requireGlobalPermission: vi.fn(),
  recordAdminAudit: vi.fn(),
  linkPlayerManually: vi.fn(),
  notifyVerificationCompleted: vi.fn(),
  refreshGuildNicknameAfterLinkChange: vi.fn(),
  reconcileGuildRolesForPlayer: vi.fn(),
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
  reconcileGuildRolesForPlayer: mocks.reconcileGuildRolesForPlayer,
}));

vi.mock('../verification/index.js', () => ({
  linkPlayerManually: mocks.linkPlayerManually,
  listGuildVerifiedLinks: vi.fn(),
  revokeAllLinksForDiscordUser: vi.fn(),
  revokeVerification: vi.fn(),
}));

import { handleTag } from './admin-identity.js';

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
