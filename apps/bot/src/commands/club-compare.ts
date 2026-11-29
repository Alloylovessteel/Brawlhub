import {
  AttachmentBuilder,
  SlashCommandBuilder,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
} from 'discord.js';
import {
  fetchBrawlToolsClubChart,
  fetchBrawlToolsClubImage,
  loadClubHistoryContext,
} from '../clubs/brawltools-enrichment.js';
import { getBotConfig } from '../config';
import { buildCompareEmbed } from '../clubs/embed';
import { loadCompareView } from '../clubs/service';
import { cleanTag, escapeMarkdown } from '../discord/format';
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
  const config = getBotConfig();
  const result = await loadCompareView({
    firstTag,
    secondTag,
    guildId: interaction.guildId,
    seasonStartIso: config.seasonStartIso,
  });

  if (result.kind !== 'ok') {
    await replyClubLookupFailure(interaction, result);
    return;
  }

  const embed = buildCompareEmbed(result.value, config);
  const tags = [result.value.first.club.tag, result.value.second.club.tag];

  if (mode === 'history') {
    const contexts = await Promise.all(
      tags.map(async (tag) => ({
        tag,
        context: await loadClubHistoryContext(tag, '30d', {
          seasonStartIso: config.seasonStartIso,
        }),
      })),
    );
    const lines = contexts.flatMap(({ tag, context }) =>
      context === null ? [] : [`**#${escapeMarkdown(cleanTag(tag))}**`, context],
    );
    await interaction.editReply({
      ...(lines.length === 0 ? {} : { content: lines.join('\n').slice(0, 1900) }),
      embeds: [embed],
      allowedMentions: { parse: [] },
    });
    return;
  }

  if (mode === 'chart' || mode === 'image') {
    const option = mode === 'chart' ? 3 : 1;
    const images = await Promise.all(
      tags.map(async (tag) =>
        mode === 'chart'
          ? fetchBrawlToolsClubChart(tag, option)
          : fetchBrawlToolsClubImage(tag, option),
      ),
    );
    const files = images.flatMap((png, index) =>
      png === null
        ? []
        : [
            new AttachmentBuilder(png, {
              name: `brawlhub-club-${cleanTag(tags[index] ?? 'club')}-${mode}.png`,
            }),
          ],
    );
    if (files.length > 0) {
      await interaction.editReply({
        content: `Image${files.length === 2 ? 's' : ''} by BrawlTools · stored official comparison below`,
        embeds: [embed],
        files,
        allowedMentions: { parse: [] },
      });
      return;
    }
  }

  await interaction.editReply({
    embeds: [embed],
    allowedMentions: { parse: [] },
  });
}

export async function handleClubCompareAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
  await respondWithClubChoices(interaction);
}
