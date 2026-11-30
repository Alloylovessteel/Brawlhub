import { createLogger } from '@brawlhub/logging';
import { EmbedBuilder, SlashCommandBuilder, type AutocompleteInteraction, type ChatInputCommandInteraction } from 'discord.js';
import { createBrawlToolsClient, type BrawlToolsRankedHistory, type BrawlToolsTrophySeason, type BrawlToolsPushEntry } from '../brawltools/client.js';
import { EMBED_COLORS } from '../discord/embed-style';
import { mdList, mdSection } from '../discord/embed-format';
import { escapeMarkdown } from '../discord/format';
import { loadPlayerBrawlers, loadPlayerHistory, loadPlayerProfile } from '../players/service';
import type { PlayerBrawler, PlayerBrawlerDetail, PlayerProfileView } from '../players/types';
import { replyPlayerLookupFailure, respondWithPlayerChoices } from './player-utils';

/**
 * Optional BrawlTools history/push readouts. The official API and stored guild
 * data remain authoritative; these subcommands only add extra views and always
 * fall back to stored official snapshots/battles when BrawlTools is unavailable.
 */

const PLAYER_NAME_LIMIT = 60;
const EMBED_FIELD_LIMIT = 1024;
const BRAWLTOOLS_FOOTER = 'BrawlTools data · official Brawl Stars API remains authoritative';
const STORED_FOOTER = 'Stored BrawlHub data · official Brawl Stars snapshots';
const logger = createLogger('bot');

function tagOption(command: SlashCommandBuilder): SlashCommandBuilder {
  command.addStringOption((option) =>
    option
      .setName('tag')
      .setDescription('Player tag, for example #PLAYERTAG')
      .setAutocomplete(true)
      .setRequired(true)
      .setMaxLength(11),
  );
  return command;
}

export const playerRankedHistoryCommandData = tagOption(
  new SlashCommandBuilder()
    .setName('player-ranked-history')
    .setDescription('Show ranked season history for a Brawl Stars player'),
);

export const playerTrophySeasonsCommandData = tagOption(
  new SlashCommandBuilder()
    .setName('player-trophy-seasons')
    .setDescription('Show trophy-season push history for a Brawl Stars player'),
);

export const playerPushStatsCommandData = tagOption(
  new SlashCommandBuilder()
    .setName('player-push-stats')
    .setDescription('Show per-brawler trophy push statistics'),
);

export const playerBestPerformanceCommandData = tagOption(
  new SlashCommandBuilder()
    .setName('player-best-performance')
    .setDescription('Summarise a player’s best recorded performances'),
);

function number(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : new Intl.NumberFormat('en-US').format(value);
}

function date(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

function rank(value: number | null): string {
  return value === null ? 'Unranked' : `Rank ${value}`;
}

const graphemeSegmenter =
  typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

/** Truncate before escaping so a trailing `\` or half an emoji is never exposed. */
function truncateBeforeEscape(value: string, limit: number): string {
  if (limit <= 0) return '';
  if (graphemeSegmenter === null) return Array.from(value).slice(0, limit).join('');
  let result = '';
  let codePoints = 0;
  for (const { segment } of graphemeSegmenter.segment(value)) {
    const width = Array.from(segment).length;
    if (codePoints + width > limit) break;
    result += segment;
    codePoints += width;
  }
  return result;
}

/** Fit a markdown list into a Discord field by dropping whole lines. */
function fitField(title: string, lines: readonly string[], empty: string): string {
  const kept = [...lines];
  while (kept.length > 0) {
    const value = mdSection(title, mdList(kept));
    if (value.length <= EMBED_FIELD_LIMIT) return value;
    kept.pop();
  }
  return mdSection(title, empty).slice(0, EMBED_FIELD_LIMIT);
}

async function attempt<T>(load: () => Promise<T | null>): Promise<T | null> {
  try {
    return await load();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn('Player insight data failed; using stored data', {
      error: message.slice(0, 300),
    });
    return null;
  }
}

async function loadDetails(
  tag: string,
  guildId: string | null,
  now: Date,
): Promise<readonly PlayerBrawlerDetail[]> {
  const result = await attempt(() => loadPlayerBrawlers({ tag, guildId, now }));
  return result?.kind === 'ok' ? result.value.brawlers : [];
}

function nameForId(
  details: readonly PlayerBrawlerDetail[],
  id: number,
): string {
  const found = details.find((brawler) => brawler.id === id);
  return found?.name ?? `Brawler ${id}`;
}

function baseEmbed(title: string, player: PlayerProfileView, source: string): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(EMBED_COLORS.player)
    .setTitle(title)
    .setDescription(`Player \`#${escapeMarkdown(player.player.tag)}\` · ${escapeMarkdown(truncateBeforeEscape(player.player.name, PLAYER_NAME_LIMIT))}`)
    .setFooter({ text: source });
}

async function resolveProfile(
  interaction: ChatInputCommandInteraction,
): Promise<PlayerProfileView | null> {
  const tag = interaction.options.getString('tag', true);
  const result = await loadPlayerProfile({ tag, guildId: interaction.guildId, now: new Date() });
  if (result.kind !== 'ok') {
    await replyPlayerLookupFailure(interaction, result);
    return null;
  }
  return result.value;
}

function rankedSections(history: BrawlToolsRankedHistory): {
  readonly seasons: readonly string[];
  readonly recent: readonly string[];
} {
  const seasons = [...history.seasons]
    .sort((left, right) => right.season - left.season)
    .slice(0, 6)
    .map((season) =>
      `Season ${season.season}: ${rank(season.end.rank)} ${number(season.end.points)} pts · peak ${rank(season.highest.rank)} ${number(season.highest.points)} (${season.entries} samples)`,
    );
  const recent = history.items
    .slice(0, 5)
    .map(
      (item) =>
        `${date(item.timestamp)} · S${item.season} · ${rank(item.rank)} ${number(item.points)} pts${item.trophies === null ? '' : ` · ${number(item.trophies)} trophies`}`,
    );
  return { seasons, recent };
}

export async function handlePlayerRankedHistory(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  await interaction.deferReply();
  const player = await resolveProfile(interaction);
  if (player === null) return;

  const tag = interaction.options.getString('tag', true);
  const ranked = await attempt(() =>
    createBrawlToolsClient().fetchRankedHistory(tag, { limit: 20 }),
  );
  const fields: { readonly name: string; readonly value: string }[] = [];
  let source = BRAWLTOOLS_FOOTER;
  if (ranked !== null && ranked.seasons.length + ranked.items.length > 0) {
    const sections = rankedSections(ranked);
    if (sections.seasons.length > 0) {
      fields.push({
        name: 'Season summaries',
        value: fitField('History', sections.seasons, 'No ranked seasons are available yet.'),
      });
    }
    if (sections.recent.length > 0) {
      fields.push({
        name: 'Recent ranked snapshots',
        value: fitField('History', sections.recent, 'No ranked snapshots are available yet.'),
      });
    }
    if (fields.length === 0) {
      fields.push({
        name: 'Recent ranked snapshots',
        value: fitField('History', [], 'No ranked snapshots are available yet.'),
      });
    }
  } else {
    const history = await loadPlayerHistory({
      tag,
      period: 'all',
      guildId: interaction.guildId,
      now: new Date(),
    });
    const lines =
      history.kind === 'ok'
        ? history.value.points
            .slice(-10)
            .reverse()
            .map((point) => `${point.capturedAt.slice(0, 10)} · ${number(point.trophies)} trophies`)
        : ['Ranked season data is not stored by BrawlHub.'];
    fields.push({
      name: 'Recent ranked snapshots',
      value: fitField('History', lines, 'No ranked snapshots are available yet.'),
    });
    source = STORED_FOOTER;
  }

  await interaction.editReply({
    embeds: [baseEmbed('Ranked Season History', player, source).addFields(...fields)],
    components: [],
    allowedMentions: { parse: [] },
  });
}

function signed(value: number | null): string {
  return value === null ? '—' : value > 0 ? `+${number(value)}` : number(value);
}

function trophySeasonLines(seasons: readonly BrawlToolsTrophySeason[]): readonly string[] {
  return [...seasons]
    .sort((left, right) => right.trophySeason - left.trophySeason)
    .slice(0, 10)
    .map((season) => {
      const delta =
        season.trophyStart === null || season.trophyEnd === null
          ? signed(season.push)
          : `${number(season.trophyStart)} → ${number(season.trophyEnd)} (${signed(season.trophyEnd - season.trophyStart)})`;
      return `Trophy season ${season.trophySeason} · ${date(season.timestamp)} · ${delta}`;
    });
}

export async function handlePlayerTrophySeasons(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  await interaction.deferReply();
  const player = await resolveProfile(interaction);
  if (player === null) return;

  const tag = interaction.options.getString('tag', true);
  const seasons = await attempt(() =>
    createBrawlToolsClient().fetchTrophySeasonHistory(tag, { limit: 12 }),
  );
  let lines: readonly string[];
  let source = BRAWLTOOLS_FOOTER;
  if (seasons !== null && seasons.length > 0) {
    lines = trophySeasonLines(seasons);
  } else {
    const history = await loadPlayerHistory({
      tag,
      period: 'all',
      guildId: interaction.guildId,
      now: new Date(),
    });
    lines =
      history.kind === 'ok'
        ? history.value.points
            .slice(-10)
            .map((point) => `${point.capturedAt.slice(0, 10)} · ${number(point.trophies)} trophies`)
        : ['No stored trophy snapshots are available yet.'];
    source = STORED_FOOTER;
  }

  await interaction.editReply({
    embeds: [
      baseEmbed('Trophy Season History', player, source).addFields({
        name: 'Season pushes',
        value: fitField('Snapshots', lines, 'No trophy seasons are available yet.'),
      }),
    ],
    components: [],
    allowedMentions: { parse: [] },
  });
}

function pushLines(
  entries: readonly BrawlToolsPushEntry[],
  details: readonly PlayerBrawlerDetail[],
): readonly string[] {
  return [...entries]
    .sort((left, right) => (right.highestTrophies ?? 0) - (left.highestTrophies ?? 0))
    .slice(0, 10)
    .map((entry) => {
      const peak = number(entry.highestTrophies);
      const current = number(entry.trophies);
      return `${nameForId(details, entry.id)} · ${peak} peak · ${current} current`;
    });
}

function storedBrawlerLines(brawlers: readonly PlayerBrawler[]): readonly string[] {
  return [...brawlers]
    .sort((left, right) => right.trophies - left.trophies)
    .slice(0, 10)
    .map((brawler) => `${escapeMarkdown(brawler.name)} · ${number(brawler.trophies)} trophies`);
}

export async function handlePlayerPushStats(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  await interaction.deferReply();
  const player = await resolveProfile(interaction);
  if (player === null) return;

  const tag = interaction.options.getString('tag', true);
  const now = new Date();
  const guildId = interaction.guildId;
  const details = await loadDetails(tag, guildId, now);
  const push = await attempt(() => createBrawlToolsClient().fetchPushStats(tag));
  const useBrawlTools = push !== null && push.length > 0;
  const lines = useBrawlTools
    ? pushLines(push, details)
    : storedBrawlerLines(player.brawlers.length > 0 ? player.brawlers : []);

  await interaction.editReply({
    embeds: [
      baseEmbed('Trophy Push Stats', player, useBrawlTools ? BRAWLTOOLS_FOOTER : STORED_FOOTER).addFields({
        name: useBrawlTools ? 'Top BrawlTools pushes' : 'Top stored brawlers',
        value: fitField('Leaders', lines, 'No brawler trophy records are available yet.'),
      }),
    ],
    components: [],
    allowedMentions: { parse: [] },
  });
}

export async function handlePlayerBestPerformance(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  await interaction.deferReply();
  const player = await resolveProfile(interaction);
  if (player === null) return;

  const tag = interaction.options.getString('tag', true);
  const now = new Date();
  const guildId = interaction.guildId;
  const details = await loadDetails(tag, guildId, now);
  const push = await attempt(() => createBrawlToolsClient().fetchPushStats(tag));
  const useBrawlTools = push !== null && push.length > 0;

  const highlights = useBrawlTools
    ? pushLines(push, details).slice(0, 5)
    : storedBrawlerLines(player.brawlers).slice(0, 5);
  const stats = [
    `Current trophies: ${number(player.player.trophies)}`,
    `Highest trophies: ${number(player.player.highestTrophies)}`,
    `Fame: ${number(player.player.fame)}`,
    `Ranked Elo: ${number(player.player.rankedElo)}`,
  ];

  await interaction.editReply({
    embeds: [
      baseEmbed('Best Performance', player, useBrawlTools ? BRAWLTOOLS_FOOTER : STORED_FOOTER)
        .addFields(
          {
            name: 'Best brawler records',
            value: fitField('Leaders', highlights, 'No brawler records are available yet.'),
          },
          { name: 'Profile peaks', value: mdList(stats).slice(0, EMBED_FIELD_LIMIT) },
        ),
    ],
    components: [],
    allowedMentions: { parse: [] },
  });
}

export async function handlePlayerRankedHistoryAutocomplete(
  interaction: AutocompleteInteraction,
): Promise<void> {
  await respondWithPlayerChoices(interaction, 'tag');
}

export async function handlePlayerTrophySeasonsAutocomplete(
  interaction: AutocompleteInteraction,
): Promise<void> {
  await respondWithPlayerChoices(interaction, 'tag');
}

export async function handlePlayerPushStatsAutocomplete(
  interaction: AutocompleteInteraction,
): Promise<void> {
  await respondWithPlayerChoices(interaction, 'tag');
}

export async function handlePlayerBestPerformanceAutocomplete(
  interaction: AutocompleteInteraction,
): Promise<void> {
  await respondWithPlayerChoices(interaction, 'tag');
}
