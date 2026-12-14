import {
  ActionRowBuilder,
  ButtonBuilder,
  EmbedBuilder,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import type { CommandComponentInteraction } from '../discord/interactions.js';
import {
  buildPaginationRow,
  paginate,
  parsePaginationCustomId,
  type Page,
} from '../discord/pagination';
import { replyWithSafeError } from '../discord/errors';
import { HELP_CATEGORIES, type HelpCategory } from '../info/catalog';
import { guildIdFromInteraction, loadGuildFeatureFlags } from '../features/index.js';
import { buildHelpPageEmbed } from '../info/embed';

const COMMAND_NAME = 'help';
const CATEGORIES_PER_PAGE = 2;

interface PagePayload {
  readonly embeds: EmbedBuilder[];
  readonly components: ActionRowBuilder<ButtonBuilder>[];
}

export const helpCommandData = new SlashCommandBuilder()
  .setName(COMMAND_NAME)
  .setDescription('Show the available BrawlHub commands');

async function visibleCategories(guildId: string | null): Promise<readonly HelpCategory[]> {
  if (guildId === null) {
    // DMs have no per-guild switches; show management info plus everything.
    return HELP_CATEGORIES;
  }
  try {
    const flags = await loadGuildFeatureFlags(guildId);
    return HELP_CATEGORIES.filter((category) => {
      if (!category.feature) return true;
      // Roles/nicknames are exposed under the same /fn surface.
      if (category.feature === 'roles' || category.feature === 'nicknames') {
        return flags.roles || flags.nicknames;
      }
      return flags[category.feature];
    });
  } catch {
    // Fail open for help so a settings outage does not hide the directory.
    return HELP_CATEGORIES;
  }
}

async function buildPage(pageNumber: number, guildId: string | null): Promise<PagePayload> {
  const categories = await visibleCategories(guildId);
  const page: Page<HelpCategory> = paginate(categories, pageNumber, CATEGORIES_PER_PAGE);
  const row = buildPaginationRow(COMMAND_NAME, page.page, page.pageCount);
  return {
    embeds: [buildHelpPageEmbed(page)],
    components: row === null ? [] : [row],
  };
}

export async function handleHelp(interaction: ChatInputCommandInteraction): Promise<void> {
  try {
    await interaction.reply({
      ...(await buildPage(1, guildIdFromInteraction(interaction))),
      allowedMentions: { parse: [] },
    });
  } catch {
    await replyWithSafeError(interaction);
  }
}

export async function handleHelpComponent(interaction: CommandComponentInteraction): Promise<void> {
  const pageNumber = parsePaginationCustomId(interaction.customId, COMMAND_NAME);
  if (pageNumber === null) return;

  try {
    await interaction.deferUpdate();
    await interaction.editReply({
      ...(await buildPage(pageNumber, guildIdFromInteraction(interaction))),
      content: null,
      allowedMentions: { parse: [] },
    });
  } catch {
    await replyWithSafeError(interaction);
  }
}
