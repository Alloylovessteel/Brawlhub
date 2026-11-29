import { createLogger } from '@brawlhub/logging';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type StringSelectMenuInteraction,
} from 'discord.js';
import type { CommandComponentInteraction } from '../discord/interactions.js';
import { getBotConfig } from '../config';
import { buildClubsPageEmbed, paginateClubs } from '../clubs/embed';
import type { ClubSummary } from '../clubs/types';
import { loadClubSummaries } from '../clubs/service';
import { OVERVIEW_MAX_SELECTIONS, parseClubOverviewCustomId } from '../clubs/overview/embed';
import { cleanTag } from '../discord/format';
import {
  buildClubDetailsReply,
  buildClubMenuReply,
  parseClubChartCustomId,
  type ClubDetailsReply,
} from './club';
import {
  clubVisualSelectRow,
  parseClubCompareSelectCustomId,
  parseClubVisualSelectCustomId,
  selectedClubCompareMode,
  selectedClubVisualMode,
  type ClubCompareSelectAction,
  type ClubVisualSelectAction,
} from './club-image-select.js';
import { mapClubLookupFailureMessage } from './club-utils';
import { buildClubCompareReply, buildClubOverviewVisualReply } from './club-visual-service.js';
import { replyWithSafeError } from '../discord/errors';
import { chartFailureMessage, loadOrRenderChart } from '../images/chart-service.js';
import {
  buildPaginationRow,
  isPaginationButton,
  parsePaginationCustomId,
} from '../discord/pagination';

const logger = createLogger('bot');
const CLUBS_PAGE_SIZE = 5;
const COMMAND_NAME = 'clubs';
const CLUB_OPEN_PREFIX = 'clubs:open:';

/** New in-message action; original `clubs:page:` IDs stay byte-for-byte unchanged. */
function parseClubOpenCustomId(customId: string): string | null {
  if (!customId.startsWith(CLUB_OPEN_PREFIX)) return null;
  const tag = cleanTag(customId.slice(CLUB_OPEN_PREFIX.length));
  return tag === '' ? null : tag;
}

function buildClubOpenRow(page: { readonly items: readonly ClubSummary[] }): ActionRowBuilder<ButtonBuilder> | null {
  if (page.items.length === 0) return null;
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    page.items.map((summary) =>
      new ButtonBuilder()
        .setCustomId(`${CLUB_OPEN_PREFIX}${cleanTag(summary.club.tag)}`)
        .setLabel(`Details · #${cleanTag(summary.club.tag)}`)
        .setStyle(ButtonStyle.Secondary),
    ),
  );
}

const OVERVIEW_STYLES = ['classic', 'image', 'chart'] as const;
type OverviewStyle = (typeof OVERVIEW_STYLES)[number];

export const clubsCommandData = new SlashCommandBuilder()
  .setName(COMMAND_NAME)
  .setDescription('List all clubs registered with BrawlHub')
  .addStringOption((option) =>
    option
      .setName('tag')
      .setDescription('Registered club tag for image or chart style')
      .setAutocomplete(true)
      .setRequired(false)
      .setMaxLength(11),
  )
  .addStringOption((option) => {
    option.setName('style').setDescription('Overview style').setRequired(false);
    for (const value of OVERVIEW_STYLES) {
      option.addChoices({ name: value, value });
    }
    return option;
  });

function overviewStyle(value: string | null): OverviewStyle {
  return value !== null && (OVERVIEW_STYLES as readonly string[]).includes(value)
    ? (value as OverviewStyle)
    : 'classic';
}

async function buildPage(guildId: string | null, pageNumber: number) {
  const summaries = await loadClubSummaries(guildId);
  const page = paginateClubs(summaries, pageNumber, CLUBS_PAGE_SIZE);
  const embed = buildClubsPageEmbed(summaries, page, getBotConfig());
  const paginationRow = buildPaginationRow(COMMAND_NAME, page.page, page.pageCount);
  const openRow = buildClubOpenRow(page);
  return {
    embeds: [embed],
    components: [
      ...(paginationRow === null ? [] : [paginationRow]),
      ...(openRow === null ? [] : [openRow]),
    ],
  };
}

/** Handle `/clubs` with a paginated list of registered clubs. */
export async function handleClubs(interaction: ChatInputCommandInteraction): Promise<void> {
  try {
    await interaction.deferReply();
    const style = overviewStyle(interaction.options.getString('style', false));
    if (style !== 'classic') {
      const guildId = interaction.guildId;
      if (guildId === null) {
        await interaction.editReply({
          content: 'Club images and charts are only available in a server.',
          allowedMentions: { parse: [] },
        });
        return;
      }

      let tag = cleanTag(interaction.options.getString('tag', false) ?? '');
      if (tag === '') {
        const summaries = await loadClubSummaries(guildId);
        tag = cleanTag(summaries[0]?.club.tag ?? '');
      }
      if (tag === '') {
        await interaction.editReply({
          content: 'No registered clubs are available for an overview image.',
          allowedMentions: { parse: [] },
        });
        return;
      }

      const built = await buildClubOverviewVisualReply({
        guildId,
        userId: interaction.user.id,
        tag,
        mode: style === 'chart' ? 'trophies' : 'image',
      });
      if (built.kind === 'failure') {
        await interaction.editReply({
          content: built.content,
          allowedMentions: { parse: [] },
        });
        return;
      }
      if (built.kind === 'lookup-failure') {
        await interaction.editReply({
          content: mapClubLookupFailureMessage(built.failure),
          allowedMentions: { parse: [] },
        });
        return;
      }
      await interaction.editReply({
        ...built.payload,
        attachments: [],
        allowedMentions: { parse: [] },
      });
      return;
    }

    const page = await buildPage(interaction.guildId, 1);
    await interaction.editReply({ ...page, allowedMentions: { parse: [] } });
  } catch (error) {
    logger.error('Clubs command failed', {
      error: error instanceof Error ? error.message : 'unknown error',
    });
    await replyWithSafeError(interaction);
  }
}

/** Handle the multi-club select on the auto-posted overview message. */
async function handleOverviewSelect(
  interaction: StringSelectMenuInteraction,
  guildId: string,
): Promise<void> {
  // The custom ID carries the owning guild; never let a cross-guild message read another guild's data.
  if (interaction.guildId !== guildId) return;
  const tags = [...new Set(interaction.values)].slice(0, OVERVIEW_MAX_SELECTIONS);
  if (tags.length === 0) return;

  try {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const config = getBotConfig();
    const now = new Date();
    const replies: ClubDetailsReply[] = [];
    for (const tag of tags) {
      replies.push(await buildClubDetailsReply(tag, guildId, config, now));
    }
    const contents = [
      ...new Set(
        replies
          .map((reply) => reply.content)
          .filter((content): content is string => content !== undefined && content.length > 0),
      ),
    ];
    await interaction.editReply({
      ...(contents.length === 0 ? {} : { content: contents.join('\n') }),
      embeds: replies.flatMap((reply) => reply.embeds).slice(0, OVERVIEW_MAX_SELECTIONS),
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    logger.error('Club overview selection failed', {
      error: error instanceof Error ? error.message : 'unknown error',
    });
    await replyWithSafeError(interaction);
  }
}

/** Post a public, stored-data club chart from the second-row Chart button. */
export async function handleClubChart(
  interaction: CommandComponentInteraction,
  tag: string,
): Promise<void> {
  try {
    await interaction.deferReply();
    if (interaction.guildId === null) {
      await interaction.editReply({
        content: 'Club charts are only available in a server.',
        allowedMentions: { parse: [] },
      });
      return;
    }
    const result = await loadOrRenderChart({
      guildId: interaction.guildId,
      kind: 'club',
      tag,
      option: 'trophies',
      period: '90d',
    });
    if (result.kind === 'failure') {
      await interaction.editReply({
        content: chartFailureMessage(result.failure),
        allowedMentions: { parse: [] },
      });
      return;
    }
    const selector = clubVisualSelectRow(interaction.guildId, interaction.user.id, tag, 'trophies');
    await interaction.editReply({
      content:
        result.image.source === 'brawltools'
          ? `Image by BrawlTools · club \`#${tag}\``
          : `Stored trophy history for club \`#${tag}\``,
      files: [new AttachmentBuilder(result.image.png, { name: result.image.fileName })],
      components: selector === null ? [] : [selector],
      attachments: [],
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    logger.error('Club chart button failed', {
      error: error instanceof Error ? error.message : 'unknown error',
    });
    await replyWithSafeError(interaction);
  }
}

async function respondInvalidControl(interaction: CommandComponentInteraction): Promise<void> {
  if (!interaction.deferred && !interaction.replied) await interaction.deferUpdate();
  await interaction.editReply({
    content: 'That control is no longer valid.',
    embeds: [],
    components: [],
    allowedMentions: { parse: [] },
  });
}

/** Rebuild a posted club overview visual from its attached dropdown. */
async function handleClubVisualSelection(
  interaction: CommandComponentInteraction,
  action: ClubVisualSelectAction,
): Promise<void> {
  if (interaction.guildId !== action.guildId || interaction.user.id !== action.userId) {
    await respondInvalidControl(interaction);
    return;
  }
  if (typeof interaction.isStringSelectMenu !== 'function' || !interaction.isStringSelectMenu()) {
    await respondInvalidControl(interaction);
    return;
  }
  const mode = selectedClubVisualMode(interaction.values);
  if (mode === null) {
    await respondInvalidControl(interaction);
    return;
  }

  try {
    await interaction.deferUpdate();
    const built = await buildClubOverviewVisualReply({
      guildId: action.guildId,
      userId: action.userId,
      tag: action.tag,
      mode,
    });
    if (built.kind === 'failure') {
      await interaction.editReply({
        content: built.content,
        embeds: [],
        components: [],
        allowedMentions: { parse: [] },
      });
      return;
    }
    if (built.kind === 'lookup-failure') {
      await interaction.editReply({
        content: mapClubLookupFailureMessage(built.failure),
        embeds: [],
        components: [],
        allowedMentions: { parse: [] },
      });
      return;
    }
    await interaction.editReply({
      ...built.payload,
      attachments: [],
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    logger.error('Interactive club visual switch failed', {
      error: error instanceof Error ? error.message : 'unknown error',
    });
    await replyWithSafeError(interaction);
  }
}

/** Rebuild a posted club comparison from its attached dropdown. */
async function handleClubCompareSelection(
  interaction: CommandComponentInteraction,
  action: ClubCompareSelectAction,
): Promise<void> {
  if (interaction.guildId !== action.guildId || interaction.user.id !== action.userId) {
    await respondInvalidControl(interaction);
    return;
  }
  if (typeof interaction.isStringSelectMenu !== 'function' || !interaction.isStringSelectMenu()) {
    await respondInvalidControl(interaction);
    return;
  }
  const mode = selectedClubCompareMode(interaction.values);
  if (mode === null) {
    await respondInvalidControl(interaction);
    return;
  }

  try {
    await interaction.deferUpdate();
    const built = await buildClubCompareReply({
      guildId: action.guildId,
      userId: action.userId,
      firstTag: action.firstTag,
      secondTag: action.secondTag,
      mode,
    });
    if (built.kind === 'lookup-failure') {
      await interaction.editReply({
        content: mapClubLookupFailureMessage(built.failure),
        embeds: [],
        components: [],
        allowedMentions: { parse: [] },
      });
      return;
    }
    if (built.kind === 'failure') {
      await interaction.editReply({
        content: built.content,
        embeds: [],
        components: [],
        allowedMentions: { parse: [] },
      });
      return;
    }
    await interaction.editReply({
      ...built.payload,
      attachments: [],
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    logger.error('Interactive club comparison switch failed', {
      error: error instanceof Error ? error.message : 'unknown error',
    });
    await replyWithSafeError(interaction);
  }
}

/** Handle Previous/Next buttons, Chart, overview and visual select menus. */
export async function handleClubsComponent(interaction: CommandComponentInteraction): Promise<void> {
  const compareAction = parseClubCompareSelectCustomId(interaction.customId);
  if (compareAction !== null) {
    await handleClubCompareSelection(interaction, compareAction);
    return;
  }

  const visualAction = parseClubVisualSelectCustomId(interaction.customId);
  if (visualAction !== null) {
    await handleClubVisualSelection(interaction, visualAction);
    return;
  }

  const chartTag = parseClubChartCustomId(interaction.customId);
  if (chartTag !== null) {
    await handleClubChart(interaction, chartTag);
    return;
  }

  const overviewGuildId = parseClubOverviewCustomId(interaction.customId);
  if (overviewGuildId !== null) {
    // Guard the type check so lightweight button mocks in tests do not need the full interaction API.
    const isSelect =
      typeof interaction.isStringSelectMenu === 'function' && interaction.isStringSelectMenu();
    if (isSelect) {
      await handleOverviewSelect(interaction as StringSelectMenuInteraction, overviewGuildId);
    }
    return;
  }

  const openTag = parseClubOpenCustomId(interaction.customId);
  if (openTag !== null) {
    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const reply = await buildClubMenuReply(
        openTag,
        interaction.guildId,
        getBotConfig(),
        new Date(),
      );
      if (reply.failure !== undefined) {
        await interaction.editReply({
          content: mapClubLookupFailureMessage(reply.failure),
          embeds: [],
          components: [],
          allowedMentions: { parse: [] },
        });
        return;
      }
      await interaction.editReply({
        ...(reply.content === undefined ? {} : { content: reply.content }),
        embeds: reply.embeds,
        components: reply.components,
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      logger.error('Club list detail button failed', {
        error: error instanceof Error ? error.message : 'unknown error',
      });
      await replyWithSafeError(interaction);
    }
    return;
  }

  if (!isPaginationButton(interaction, COMMAND_NAME)) return;
  const requestedPage = parsePaginationCustomId(interaction.customId, COMMAND_NAME);
  if (requestedPage === null) return;

  try {
    await interaction.deferUpdate();
    const page = await buildPage(interaction.guildId, requestedPage);
    await interaction.editReply({ ...page, content: null, allowedMentions: { parse: [] } });
  } catch (error) {
    logger.error('Clubs pagination failed', {
      error: error instanceof Error ? error.message : 'unknown error',
    });
    await replyWithSafeError(interaction);
  }
}
