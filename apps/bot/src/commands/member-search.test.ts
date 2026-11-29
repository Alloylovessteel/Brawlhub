import { describe, expect, it, vi } from 'vitest';
import type { ButtonInteraction } from 'discord.js';

const mocks = vi.hoisted(() => ({
  config: {
    playerProfileUrlTemplate: 'https://example.test/players/{tag}',
    clubProfileUrlTemplate: 'https://example.test/clubs/{tag}',
  },
  searchTrackedMembersByPlayer: vi.fn(),
  logger: { error: vi.fn() },
}));

vi.mock('../config', () => ({ getBotConfig: () => mocks.config }));
vi.mock('@brawlhub/logging', () => ({
  createLogger: () => ({ error: mocks.logger.error }),
}));
vi.mock('../membership/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../membership/service')>();
  return { ...actual, searchTrackedMembersByPlayer: mocks.searchTrackedMembersByPlayer };
});
vi.mock('../admin/service', () => ({
  AdminServiceError: class AdminServiceError extends Error {},
  requireGlobalPermission: vi.fn(),
}));
vi.mock('../discord/permissions.js', () => ({ getInteractionMemberRoleIds: () => [] }));

import { encodeMemberSearchState, handleMemberSearchComponent } from './member-search';

function buttonInteraction(customId: string) {
  return {
    customId,
    guildId: 'guild-1',
    guild: { ownerId: '999999999999999999' },
    user: { id: '111111111111111111', username: null },
    member: { roles: { cache: new Map() } },
    memberPermissions: null,
    deferred: false,
    replied: false,
    deferUpdate: vi.fn(async () => undefined),
    editReply: vi.fn(async () => undefined),
    reply: vi.fn(async () => undefined),
    followUp: vi.fn(async () => undefined),
  } as unknown as ButtonInteraction;
}

function editPayload(interaction: ButtonInteraction): any {
  return (interaction.editReply as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as any;
}

describe('/members find pagination', () => {
  it('reaches a later page when a broad search has 320 matches', async () => {
    const total = 320;
    mocks.searchTrackedMembersByPlayer.mockResolvedValue({
      kind: 'ok',
      value: {
        mode: 'player',
        query: 'alpha',
        entries: Array.from({ length: total }, (_, index) => ({
          playerId: `p${index}`,
          playerTag: '2C0Y',
          playerName: `Alpha ${index}`,
          trophies: 4000 + index,
          currentClub: null,
        })),
        identityContext: false,
      },
    });

    const state = encodeMemberSearchState({ mode: 'player', query: 'alpha' });
    const interaction = buttonInteraction(`member-search:page:32:${state}`);
    await handleMemberSearchComponent(interaction);

    expect(mocks.searchTrackedMembersByPlayer).toHaveBeenCalledWith('alpha', {
      guildId: 'guild-1',
    });
    const embed = editPayload(interaction).embeds[0].toJSON();
    expect(JSON.stringify(embed)).toContain('Alpha 319');
    expect(JSON.stringify(embed)).toContain('Page 32 / 32');
  });
});
