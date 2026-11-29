import {
  SlashCommandBuilder,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { buildClubCompareReply } from './club-visual-service.js';
import { replyClubLookupFailure, respondWithClubChoices } from './club-utils';

const COMPARE_VIEWS = ['summary', 'history', 'chart', 'image'] as const;
type CompareViewMode = (typeof COMPARE_VIEWS)[number];

export const clubCompareCommandData = new SlashCommandBuilder()
  .setName('club-compare')
  .setDescription('Compare two registered clubs using stored data')
  .addStringOption((option) =>
    option
      .setName('first')
      .setDescription('First registered club tag')
      .setAutocomplete(true)
      .setRequired(true)
      .setMaxLength(11),
  )
  .addStringOption((option) =>
    option
      .setName('second')
      .setDescription('Second registered club tag')
      .setAutocomplete(true)
      .setRequired(true)
      .setMaxLength(11),
  )
  .addStringOption((option) => {
    option.setName('view').setDescription('Optional BrawlTools comparison view').setRequired(false);
    for (const value of COMPARE_VIEWS) {
      option.addChoices({ name: value, value });
    }
    return option;
  });

function compareViewMode(value: string | null): CompareViewMode {
  return value !== null && (COMPARE_VIEWS as readonly string[]).includes(value)
    ? (value as CompareViewMode)
    : 'summary';
}

export async function handleClubCompare(interaction: ChatInputCommandInteraction): Promise<void> {
  await interaction.deferReply();
  const firstTag = interaction.options.getString('first', true);
  const secondTag = interaction.options.getString('second', true);
  const mode = compareViewMode(interaction.options.getString('view', false));

  const built = await buildClubCompareReply({
    guildId: interaction.guildId,
    userId: interaction.user.id,
    firstTag,
    secondTag,
    mode,
  });
  if (built.kind === 'lookup-failure') {
    await replyClubLookupFailure(interaction, built.failure);
    return;
  }
  if (built.kind === 'failure') {
    await interaction.editReply({
      content: built.content,
      allowedMentions: { parse: [] },
    });
    return;
  }
  await interaction.editReply({
    ...built.payload,
    attachments: [],
    allowedMentions: { parse: [] },
  });
}

export async function handleClubCompareAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
  await respondWithClubChoices(interaction);
}
