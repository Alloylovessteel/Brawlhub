import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatInputCommandInteraction } from 'discord.js';

vi.mock('@brawlhub/logging', () => ({
  createLogger: () => ({ info: () => undefined, warn: () => undefined }),
}));

const mocks = vi.hoisted(() => ({
  deleteUserDataForDiscordUser: vi.fn(),
  reconcileGuildRolesAfterUnverify: vi.fn(),
}));

vi.mock('../verification/index.js', () => ({
  deleteUserDataForDiscordUser: mocks.deleteUserDataForDiscordUser,
}));

vi.mock('../role-automation/index.js', () => ({
  reconcileGuildRolesAfterUnverify: mocks.reconcileGuildRolesAfterUnverify,
}));

import { handleDeleteMe, handleDeleteMeComponent } from './delete-me.js';

const GUILD_ID = '1488531664962326571';
const USER_ID = '983248496884875286';

function commandInteraction(): ChatInputCommandInteraction & {
  readonly calls: Record<string, ReturnType<typeof vi.fn>>;
} {
  const calls = {
    deferReply: vi.fn(async () => undefined),
    editReply: vi.fn(async () => undefined),
  };
  return {
    guildId: GUILD_ID,
    user: { id: USER_ID },
    client: {},
    calls,
    ...calls,
  } as unknown as ChatInputCommandInteraction & {
    readonly calls: Record<string, ReturnType<typeof vi.fn>>;
  };
}

function componentInteraction(customId: string): any {
  const calls = {
    deferUpdate: vi.fn(async () => undefined),
    editReply: vi.fn(async () => undefined),
  };
  return {
    guildId: GUILD_ID,
    user: { id: USER_ID },
    client: {},
    customId,
    calls,
    ...calls,
  };
}

function confirmationCustomId(
  value: ReturnType<typeof commandInteraction>,
): string {
  const reply = value.calls.editReply!.mock.calls[0]?.[0] as {
    readonly components?: readonly { toJSON(): { components: readonly { custom_id?: string }[] } }[];
  };
  const customId = reply.components?.[0]?.toJSON().components[0]?.custom_id;
  if (customId === undefined) throw new Error('Confirmation component was not rendered');
  return customId;
}

beforeEach(() => {
  mocks.deleteUserDataForDiscordUser.mockResolvedValue({ kind: 'ok' });
  mocks.reconcileGuildRolesAfterUnverify.mockResolvedValue({
    kind: 'ok',
    rolesAdded: 0,
    rolesRemoved: 2,
  });
});

describe('delete-me role cleanup', () => {
  it('restores auto roles after a successful identity deletion', async () => {
    const first = commandInteraction();
    await handleDeleteMe(first);
    const component = componentInteraction(confirmationCustomId(first));

    await handleDeleteMeComponent(component);

    expect(mocks.deleteUserDataForDiscordUser).toHaveBeenCalledWith(USER_ID);
    expect(mocks.reconcileGuildRolesAfterUnverify).toHaveBeenCalledWith(GUILD_ID, USER_ID, {
      client: component.client,
    });
    expect(component.calls.editReply).toHaveBeenCalledWith({
      content: 'Your BrawlHub identity data has been deleted.',
      components: [],
      embeds: [],
    });
  });

  it('does not reconcile roles when the deletion did not happen', async () => {
    mocks.deleteUserDataForDiscordUser.mockResolvedValue({ kind: 'not-found' });
    const first = commandInteraction();
    await handleDeleteMe(first);

    await handleDeleteMeComponent(componentInteraction(confirmationCustomId(first)));

    expect(mocks.reconcileGuildRolesAfterUnverify).not.toHaveBeenCalled();
  });

  it('still reports success when role reconciliation throws', async () => {
    mocks.reconcileGuildRolesAfterUnverify.mockRejectedValue(new Error('role service down'));
    const first = commandInteraction();
    await handleDeleteMe(first);
    const component = componentInteraction(confirmationCustomId(first));

    await handleDeleteMeComponent(component);

    expect(component.calls.editReply).toHaveBeenCalledWith({
      content: 'Your BrawlHub identity data has been deleted.',
      components: [],
      embeds: [],
    });
  });
});
