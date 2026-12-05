import type { AutocompleteInteraction } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../players/service', () => ({
  searchPlayers: vi.fn(async () => {
    throw new Error('service down');
  }),
}));

import {
  LOOKUP_UNAVAILABLE_CHOICE,
  PLAYER_PERIOD_CHOICES,
  respondWithPlayerChoices,
} from './player-utils';

function autocomplete() {
  return {
    guildId: 'guild-1',
    responded: false,
    respond: vi.fn(async () => undefined),
    options: { getFocused: vi.fn(() => ({ name: 'tag', value: '' })) },
  } as unknown as AutocompleteInteraction & { respond: ReturnType<typeof vi.fn> };
}

describe('player history period choices', () => {
  it('offers 60 days instead of the removed 90-day option', () => {
    const values = PLAYER_PERIOD_CHOICES.map((choice) => choice.value);

    expect(values).toEqual(['7d', '30d', '60d', 'all']);
  });
});

describe('respondWithPlayerChoices failure feedback', () => {
  it('returns one explicit lookup-unavailable choice', async () => {
    const interaction = autocomplete();

    await respondWithPlayerChoices(interaction, 'tag');

    expect(interaction.respond).toHaveBeenCalledTimes(1);
    expect(interaction.respond).toHaveBeenCalledWith([LOOKUP_UNAVAILABLE_CHOICE]);
  });
});
