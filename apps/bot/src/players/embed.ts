import { EMBED_COLORS } from '../discord/embed-style';
import {
  mdBold,
  mdCode,
  mdKeyValue,
  mdKeyValueList,
  mdLabelLines,
  mdList,
  mdParagraphs,
  mdSection,
} from '../discord/embed-format';
import { EmbedBuilder } from 'discord.js';
import type { BotConfig, BotEmojiConfig } from '../config';
import { formatAbsoluteTime, formatSyncTime, fitEmbedToDiscordLimits } from '../clubs/embed';
import type { HistoryPeriod, TrophyProgression } from '../clubs/types';
import {
  cleanTag,
  escapeMarkdown,
  formatClubLink,
  formatEmoji,
  formatInteger,
  formatPlayerLink,
} from '../discord/format';
import type { Page } from '../discord/pagination';
import { ONLINE_STATUS_NOTE, paginationFooter } from '../discord/ux.js';
import type {
  BrawlerFilter,
  BrawlerSort,
  ClubMembershipStatus,
  PlayerBattleHistoryView,
  PlayerBattleRecord,
  PlayerBrawlerDetail,
  PlayerBrawlersView,
  PlayerClubRef,
  PlayerClubsView,
  PlayerComparisonView,
  PlayerHistoryView,
  PlayerHighlightsView,
  PlayerMembershipEvent,
  PlayerMembershipRecord,
  PlayerProfileView,
} from './types';
import type {
  BrawlToolsRankedHistory,
  BrawlToolsRankedSeason,
  BrawlToolsTrophySeason,
} from '../brawltools/client.js';
import type { MeBrawlToolsView, MeClassicToolsView } from './brawltools-enrichment.js';

const EMBED_COLOR = EMBED_COLORS.player;

/** Static asset URLs are optional presentation only; never fabricate one. */
function applyThumbnail(embed: EmbedBuilder, url: string | null | undefined): void {
  if (url !== null && url !== undefined && url !== '') embed.setThumbnail(url);
}

type PlayerEmbedConfig = Pick<
  BotConfig,
  | 'emojis'
  | 'playerProfileUrlTemplate'
  | 'clubProfileUrlTemplate'
  | 'seasonStartIso'
  | 'seasonEndIso'
>;

const PERIOD_LABELS: Readonly<Record<HistoryPeriod, string>> = {
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  '60d': 'Last 60 days',
  '90d': 'Last 90 days',
  all: 'All available history',
};

export const BRAWLER_SORT_LABELS: Readonly<Record<BrawlerSort, string>> = {
  trophies: 'Current trophies',
  highest: 'Highest trophies',
  power: 'Power level',
  rank: 'Rank',
  name: 'Name',
};

export const BRAWLER_FILTER_LABELS: Readonly<Record<BrawlerFilter, string>> = {
  all: 'All profile brawlers',
  maxed: 'Power level 11+',
  ranked: 'Has a rank',
  unowned: 'Not in profile',
};

function truncate(value: string, maximum: number): string {
  return value.length <= maximum ? value : `${value.slice(0, maximum - 1)}…`;
}

function displayTag(tag: string): string {
  return `#${cleanTag(tag)}`;
}

/** Short names scan better in code, but a literal backtick must stay escaped. */
function codeLabel(value: string): string {
  return value.includes('`') ? escapeMarkdown(value) : mdCode(value);
}

function codeTag(tag: string): string {
  return mdCode(displayTag(tag));
}

/**
 * Custom emoji only render when the bot can use them in the current guild.
 * Passing an availability set prevents raw `<:name:id>` markup from leaking
 * into embeds when the IDs came from another server.
 */
function configuredEmoji(
  id: string | undefined,
  name: string,
  fallback: string,
  availableIds?: ReadonlySet<string>,
): string {
  if (id === undefined || id === '') return fallback;
  if (availableIds !== undefined && !availableIds.has(id)) return fallback;
  return formatEmoji(id, name) || fallback;
}

/** Shared BrawlTools-style emoji fallbacks for player embeds. */
function profileEmojis(
  config: { readonly emojis: Partial<BotEmojiConfig> },
  availableIds?: ReadonlySet<string>,
) {
  const emoji = (
    id: string | undefined,
    name: string,
    fallback: string,
  ): string => configuredEmoji(id, name, fallback, availableIds);
  return {
    trophies: emoji(config.emojis.trophies, 'trophies', '🏆'),
    crown: emoji(config.emojis.president, 'president', '👑'),
    ranked: emoji(config.emojis.ranked, 'ranked', '🎖️'),
    rank: emoji(config.emojis.rank, 'rank', '🔹'),
    club: emoji(config.emojis.members, 'members', '👥'),
    online: emoji(config.emojis.online, 'online', '🟢'),
    wins: emoji(config.emojis.wins, 'wins', '✅'),
    sync: '🕒',
    matches: emoji(config.emojis.matches, 'matches', '🕒'),
    progression: emoji(config.emojis.progression, 'progression', '📈'),
    megaPig: emoji(config.emojis.megaPig, 'mega_pig', '🐷'),
    description: emoji(config.emojis.description, 'description', '📝'),
  };
}

function formatDelta(value: number): string {
  const formatted = formatInteger(value) ?? '0';
  return value > 0 ? `+${formatted}` : formatted;
}

function playerName(view: { player: { name: string; tag: string } }, config: PlayerEmbedConfig): string {
  return formatPlayerLink(view.player.name, view.player.tag, config.playerProfileUrlTemplate);
}

function clubName(club: PlayerClubRef, config: PlayerEmbedConfig): string {
  return formatClubLink(club.name, club.tag, config.clubProfileUrlTemplate);
}

/** Shared, user-facing label for a stored membership status. */
export function statusLabel(status: ClubMembershipStatus): string {
  switch (status) {
    case 'current':
      return 'Current (verified by latest sync)';
    case 'last-recorded':
      return 'Last recorded; not verified as current';
    case 'past':
      return 'Confirmed previous membership';
    case 'incomplete':
      return 'Incomplete record';
  }
}

function formatDuration(ms: number | null): string | null {
  if (ms === null || ms < 0) return null;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'Less than a minute';
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const remainingMinutes = minutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (remainingMinutes > 0) parts.push(`${remainingMinutes}m`);
  return parts.join(' ');
}

function membershipLines(record: PlayerMembershipRecord): string[] {
  const lines = [`Status: ${statusLabel(record.status)}`];
  if (record.role !== null) lines.push(`Role: ${record.role}`);
  if (record.validFrom !== null) {
    lines.push(`Joined: ${formatAbsoluteTime(record.validFrom) ?? record.validFrom}`);
  }
  if (record.validTo !== null) {
    lines.push(`Left: ${formatAbsoluteTime(record.validTo) ?? record.validTo}`);
  }
  const duration = formatDuration(record.durationMs);
  if (duration !== null) lines.push(`Duration: ${duration}`);
  if (record.id === null) lines.push('Club identity is incomplete.');
  return lines;
}

function eventLines(event: PlayerMembershipEvent, config: PlayerEmbedConfig): string {
  const clubTag = (club: PlayerClubRef | null): string =>
    club === null ? 'unknown club' : `${clubName(club, config)} (${codeTag(club.tag)})`;
  const action = event.eventType === 'join'
    ? `joined ${clubTag(event.toClub)}`
    : event.eventType === 'leave'
      ? `left ${clubTag(event.fromClub)}`
      : `transferred from ${clubTag(event.fromClub)} to ${clubTag(event.toClub)}`;
  return `${action} — ${formatAbsoluteTime(event.detectedAt) ?? event.detectedAt}`;
}

function formatBestTime(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return null;
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function formatRankedLine(name: string | null | undefined, elo: number | null): string | null {
  if ((name === null || name === undefined) && elo === null) return null;
  const parts = [
    name === null || name === undefined ? null : codeLabel(name),
    elo === null ? null : `${formatInteger(elo)} Elo`,
  ].filter(
    (part): part is string => typeof part === 'string' && part.length > 0,
  );
  return parts.length === 0 ? null : parts.join(' • ');
}

/** Build the detailed `/me` embed. Static icon images are optional and best-effort. */
export function buildPlayerProfileEmbed(
  view: PlayerProfileView,
  config: PlayerEmbedConfig,
  iconUrl: string | null = null,
): EmbedBuilder {
  const emoji = profileEmojis(config);
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(truncate(`${playerName(view, config)} • ${displayTag(view.player.tag)}`, 256))
    .setDescription(
      truncate(
        mdParagraphs(
          mdKeyValue('Source', view.source === 'live' ? 'live official API' : 'stored sync data'),
          view.apiIssue === null ? '' : mdKeyValue('API notice', view.apiIssue),
        ),
        2048,
      ),
    );
  if (iconUrl !== null) embed.setThumbnail(iconUrl);

  const trophies = formatInteger(view.player.trophies);
  if (trophies !== null) {
    embed.addFields({
      name: `${emoji.trophies} Current Trophies`,
      value: trophies,
      inline: true,
    });
  }
  const highest = formatInteger(view.player.highestTrophies);
  if (highest !== null) {
    embed.addFields({
      name: `${emoji.crown} Highest Trophies`,
      value: highest,
      inline: true,
    });
  }
  const expLevel = formatInteger(view.player.expLevel);
  if (expLevel !== null) {
    const expPoints = formatInteger(view.player.expPoints);
    embed.addFields({
      name: 'Experience',
      value: expPoints === null ? `Level ${expLevel}` : `Level ${expLevel} • ${expPoints} XP`,
      inline: true,
    });
  }

  const fameParts: string[] = [];
  if (view.player.fameTierName !== null) fameParts.push(codeLabel(view.player.fameTierName));
  if (view.player.fame !== null) fameParts.push(`${formatInteger(view.player.fame)} fame`);
  if (view.player.totalPrestigeLevel !== null) {
    fameParts.push(`Prestige ${formatInteger(view.player.totalPrestigeLevel)}`);
  }
  if (fameParts.length > 0) {
    embed.addFields({ name: 'Fame & Prestige', value: truncate(mdList(fameParts), 1024) });
  }

  const rankedCurrent = formatRankedLine(view.player.rankedRankName, view.player.rankedElo);
  const rankedSeasonHigh = formatRankedLine(
    view.player.highestSeasonRankedRankName,
    view.player.highestSeasonRankedElo,
  );
  const rankedAllTimeHigh = formatRankedLine(
    view.player.highestAllTimeRankedRankName,
    view.player.highestAllTimeRankedElo,
  );
  const rankedLines = [
    rankedCurrent === null ? null : `Current: ${rankedCurrent}`,
    rankedSeasonHigh === null ? null : `Season high: ${rankedSeasonHigh}`,
    rankedAllTimeHigh === null ? null : `All-time high: ${rankedAllTimeHigh}`,
    view.player.isQualifiedFromChampionshipChallenge === true ? 'Championship Challenge: Qualified' : null,
  ].filter((line): line is string => line !== null);
  if (rankedLines.length > 0) {
    embed.addFields({
      name: `${emoji.ranked} Ranked`,
      value: truncate(mdLabelLines(rankedLines), 1024),
    });
  }

  const lastBattle = formatSyncTime(view.player.lastBattleAt);
  if (lastBattle !== null) {
    embed.addFields({
      name: `${emoji.online} Player Activity`,
      value: truncate(
        mdParagraphs(mdKeyValue('Last battle', lastBattle), ONLINE_STATUS_NOTE),
        1024,
      ),
    });
  }

  const victoryLines = [
    view.player.threeVsThreeVictories === null
      ? null
      : `3v3: ${formatInteger(view.player.threeVsThreeVictories)}`,
    view.player.soloVictories === null ? null : `Solo: ${formatInteger(view.player.soloVictories)}`,
    view.player.duoVictories === null ? null : `Duo: ${formatInteger(view.player.duoVictories)}`,
  ].filter((line): line is string => line !== null);
  const recordLines = [
    formatBestTime(view.player.bestRoboRumbleTime) === null
      ? null
      : `Best Robo Rumble: ${formatBestTime(view.player.bestRoboRumbleTime)}`,
    formatBestTime(view.player.bestTimeAsBigBrawler) === null
      ? null
      : `Best Big Brawler: ${formatBestTime(view.player.bestTimeAsBigBrawler)}`,
  ].filter((line): line is string => line !== null);
  if (victoryLines.length > 0 || recordLines.length > 0) {
    embed.addFields({
      name: `${emoji.wins} Victories & Records`,
      value: truncate(mdLabelLines([...victoryLines, ...recordLines]), 1024),
    });
  }

  if (view.currentClub !== null) {
    const club = view.currentClub;
    const lines = [`${emoji.club} Club: ${clubName(club, config)} (${codeTag(club.tag)})`];
    if (club.role !== null) lines.push(`Role: ${club.role}`);
    if (club.validFrom !== null) {
      lines.push(`Recorded from: ${formatAbsoluteTime(club.validFrom) ?? club.validFrom}`);
    }
    if (club.validTo !== null) {
      lines.push(`Recorded until: ${formatAbsoluteTime(club.validTo) ?? club.validTo}`);
    }
    embed.addFields({
      name: club.id === null ? 'Current Club (API)' : 'Current Club',
      value: truncate(mdLabelLines(lines), 1024),
    });
  }

  const latestSync = formatSyncTime(view.player.lastSyncedAt);
  const latestSnapshot = formatAbsoluteTime(view.latestSnapshotAt);
  if (latestSync !== null || latestSnapshot !== null) {
    embed.addFields({
      name: `${emoji.sync} Latest Synchronisation`,
      value: truncate(
        mdLabelLines(
          [
            latestSync === null ? null : `Player sync: ${latestSync}`,
            latestSnapshot === null ? null : `Snapshot: ${latestSnapshot}`,
          ].filter((line): line is string => line !== null),
        ),
        1024,
      ),
    });
  }

  if (view.brawlers.length > 0) {
    const summaryEntries: Array<readonly [string, string]> = [];
    if (view.stats !== null) {
      summaryEntries.push(['Brawlers', formatInteger(view.stats.brawlerCount) ?? String(view.brawlers.length)]);
      if (view.stats.maxedBrawlers !== null) {
        summaryEntries.push(['Maxed', formatInteger(view.stats.maxedBrawlers) ?? String(view.stats.maxedBrawlers)]);
      }
    }
    embed.addFields({
      name: view.source === 'live' ? 'Top Brawlers (Live API)' : 'Top Brawlers',
      value: truncate(
        mdParagraphs(
          mdKeyValueList(summaryEntries),
          mdList(
            view.brawlers.map((brawler) => {
              const parts = [
                `${emoji.trophies}${formatInteger(brawler.trophies) ?? 0}`,
                brawler.power === null ? null : `P${brawler.power}`,
                brawler.rank === null ? null : `R${brawler.rank}`,
                brawler.prestigeLevel !== null && brawler.prestigeLevel > 0
                  ? `Prestige ${brawler.prestigeLevel}`
                  : null,
                brawler.maxWinStreak !== null && brawler.maxWinStreak > 0
                  ? `Streak ${formatInteger(brawler.maxWinStreak)}`
                  : null,
              ].filter((part): part is string => part !== null);
              return `${codeLabel(brawler.name)} — ${parts.join(' • ')}`;
            }),
          ),
        ),
        1024,
      ),
    });
  }

  embed.setFooter({
    text: truncate(
      view.profileFetchedAt === null
        ? 'Stored data only • No live API refresh was needed'
        : 'Current profile refreshed from the official Brawl Stars API',
      2048,
    ),
  });
  return fitEmbedToDiscordLimits(embed);
}

function hasBrawlerStats(brawler: PlayerBrawlerDetail): boolean {
  return (
    brawler.trophies !== null ||
    brawler.highestTrophies !== null ||
    brawler.power !== null ||
    brawler.rank !== null ||
    brawler.prestigeLevel !== null ||
    brawler.currentWinStreak !== null ||
    brawler.maxWinStreak !== null ||
    brawler.gadgets.length > 0 ||
    brawler.starPowers.length > 0 ||
    brawler.gears.length > 0 ||
    brawler.hyperCharges.length > 0
  );
}

function brawlerSummaryLine(brawler: PlayerBrawlerDetail): string {
  if (!hasBrawlerStats(brawler)) {
    return 'No stats in this player’s official profile payload.';
  }
  const parts = [
    brawler.trophies === null ? null : `🏆${formatInteger(brawler.trophies)}`,
    brawler.highestTrophies === null
      ? null
      : `Best ${formatInteger(brawler.highestTrophies)}`,
    brawler.power === null ? null : `P${brawler.power}`,
    brawler.rank === null ? null : `R${brawler.rank}`,
    brawler.prestigeLevel !== null && brawler.prestigeLevel > 0
      ? `Prestige ${brawler.prestigeLevel}`
      : null,
    brawler.maxWinStreak !== null && brawler.maxWinStreak > 0
      ? `Streak ${brawler.maxWinStreak}`
      : null,
  ].filter((part): part is string => part !== null && part !== '');
  return mdList(parts) || 'No numeric stats in this player’s official profile payload.';
}

function accessoryLine(
  name: string,
  items: readonly {
    readonly name: string | null;
    readonly id: number | null;
    readonly imageUrl?: string | null;
  }[],
): string | null {
  if (items.length === 0) return null;
  const labels = items.slice(0, 8).map((item) => {
    const label = item.name ?? (item.id === null ? 'Unnamed' : `Unnamed (ID ${item.id})`);
    return item.imageUrl === null || item.imageUrl === undefined
      ? codeLabel(label)
      : `${codeLabel(label)} [image](${item.imageUrl})`;
  });
  const extra = items.length > labels.length ? ` +${items.length - labels.length}` : '';
  return `• ${mdKeyValue(name, `${labels.join(', ')}${extra}`)}`;
}

/** Build the paginated `/brawlers list` roster embed from full official brawler data. */
export function buildPlayerBrawlersPageEmbed(
  view: PlayerBrawlersView,
  page: Page<PlayerBrawlerDetail>,
  sort: BrawlerSort,
  filter: BrawlerFilter,
  config: PlayerEmbedConfig,
  portraitUrl: string | null = null,
): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(truncate(`${playerName(view, config)} — Brawlers`, 256))
    .setDescription(
      truncate(
        mdParagraphs(
          mdLabelLines(
            [
              `Source: ${view.source === 'live' ? 'live official player data' : 'stored official profile data'}`,
              view.apiIssue === null ? null : `API notice: ${view.apiIssue}`,
            ].filter((line): line is string => line !== null),
          ),
          mdLabelLines(
            [
              `Showing ${page.total} of ${view.brawlers.length} profile brawler${view.brawlers.length === 1 ? '' : 's'}`,
              view.catalog.length > 0 ? `Official catalog: ${view.catalog.length}` : null,
            ].filter((line): line is string => line !== null),
          ),
        ),
        2048,
      ),
    )
    .setFooter({
      text: truncate(
        `Sort: ${BRAWLER_SORT_LABELS[sort]} • Filter: ${BRAWLER_FILTER_LABELS[filter]} • Page ${page.page} / ${page.pageCount} • Showing ${page.start}–${page.end} of ${page.total}`,
        2048,
      ),
    });

  if (page.items.length === 0) {
    embed.addFields({
      name: 'Brawlers',
      value: filter === 'unowned' && view.catalog.length === 0
        ? 'The official brawler catalog is unavailable right now, so this filter cannot be applied.'
        : 'No brawlers match this filter.',
    });
  } else {
    page.items.forEach((brawler, index) => {
      embed.addFields({
        name: truncate(`${page.start + index}. ${escapeMarkdown(brawler.name)}`, 256),
        value: truncate(brawlerSummaryLine(brawler), 1024),
      });
    });
  }

  applyThumbnail(embed, portraitUrl);
  return fitEmbedToDiscordLimits(embed);
}

/** Build the detailed `/brawlers detail` embed. Official API supplies no class/rarity text. */
export function buildBrawlerDetailEmbed(
  view: PlayerBrawlersView,
  brawler: PlayerBrawlerDetail,
  config: PlayerEmbedConfig,
  portraitUrl: string | null = null,
): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(
      truncate(
        `${escapeMarkdown(brawler.name)}${brawler.id === null ? '' : ` (ID ${brawler.id})`}`,
        256,
      ),
    )
    .setDescription(
      truncate(
        mdParagraphs(
          `${playerName(view, config)} (${codeTag(view.player.tag)}) • ` +
            mdKeyValue('Source', view.source === 'live' ? 'live official player data' : 'stored official profile data'),
          hasBrawlerStats(brawler) ? '' : 'This brawler has no stats in the player’s official profile payload.',
        ),
        2048,
      ),
    )
    .setFooter({
      text: 'Official Brawl Stars API exposes no brawler class, rarity or description.',
    });
  if (portraitUrl !== null) embed.setThumbnail(portraitUrl);

  const numericLines = [
    brawler.trophies === null ? null : `Trophies: ${formatInteger(brawler.trophies)}`,
    brawler.highestTrophies === null
      ? null
      : `Highest trophies: ${formatInteger(brawler.highestTrophies)}`,
    brawler.power === null ? null : `Power level: ${brawler.power}`,
    brawler.rank === null ? null : `Rank: ${brawler.rank}`,
    brawler.prestigeLevel === null ? null : `Prestige: ${brawler.prestigeLevel}`,
    brawler.currentWinStreak === null ? null : `Current win streak: ${brawler.currentWinStreak}`,
    brawler.maxWinStreak === null ? null : `Best win streak: ${brawler.maxWinStreak}`,
  ].filter((line): line is string => line !== null);
  embed.addFields({
    name: 'Official Profile Stats',
    value: truncate(mdLabelLines(numericLines) || 'No numeric stats in the official profile payload.', 1024),
  });

  const accessoryLines = [
    accessoryLine('Gadgets', brawler.gadgets),
    accessoryLine('Star Powers', brawler.starPowers),
    accessoryLine('Gears', brawler.gears),
    accessoryLine('Hypercharges', brawler.hyperCharges),
  ].filter((line): line is string => line !== null);
  embed.addFields({
    name: 'Unlocks',
    value: truncate(accessoryLines.join('\n') || 'No accessory details in the official profile payload.', 1024),
  });

  return fitEmbedToDiscordLimits(embed);
}

/** Build a paginated `/player history` embed. */
export function buildPlayerHistoryPageEmbed(
  view: PlayerHistoryView,
  page: Page<PlayerHistoryView['points'][number]>,
  config: PlayerEmbedConfig,
  iconUrl: string | null = null,
): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(truncate(`${playerName(view, config)} — Trophy History`, 256))
    .setFooter({
      text: truncate(
        `${PERIOD_LABELS[view.period]} • Page ${page.page} / ${page.pageCount} • Showing ${page.start}–${page.end} of ${page.total}`,
        2048,
      ),
    });

  const current = formatInteger(view.currentTrophies);
  embed.setDescription(
    truncate(
      mdParagraphs(
        mdBold(PERIOD_LABELS[view.period]),
        current === null ? '' : mdKeyValue('Current trophies', current),
      ),
      2048,
    ),
  );

  const highest = formatInteger(view.highestRecordedTrophies);
  if (highest !== null) {
    embed.addFields({ name: 'Highest Recorded Trophies', value: highest });
  }
  embed.addFields({
    name: 'Stored Range',
    value: truncate(
      view.firstSnapshotAt === null || view.latestSnapshotAt === null
        ? 'No stored snapshots in this period.'
        : `${formatAbsoluteTime(view.firstSnapshotAt) ?? view.firstSnapshotAt} → ${formatAbsoluteTime(view.latestSnapshotAt) ?? view.latestSnapshotAt}\n${view.points.length} stored snapshot${view.points.length === 1 ? '' : 's'}`,
      1024,
    ),
  });

  if (view.change === null) {
    embed.addFields({
      name: 'Trophy Change',
      value: view.points.length === 0
        ? 'No stored snapshots in this period.'
        : 'At least two stored snapshots with trophy values are required.',
    });
  } else if (view.change.trophies !== null) {
    embed.addFields({
      name: 'Trophy Change',
      value: formatDelta(view.change.trophies),
    });
  }

  const progression = view.progression;
  if (progression !== null) {
    const lines: string[] = [];
    if (progression.today !== null) lines.push(`Today: ${formatDelta(progression.today)}`);
    if (progression.week !== null) lines.push(`Week: ${formatDelta(progression.week)}`);
    if (progression.season !== null) lines.push(`Season: ${formatDelta(progression.season)}`);
    if (lines.length > 0) {
      embed.addFields({ name: 'Trophy Progression', value: truncate(mdLabelLines(lines), 1024) });
    }
  }

  if (page.items.length === 0) {
    embed.addFields({
      name: 'Snapshots',
      value: 'No stored snapshots exist for this player in the selected period.',
    });
  } else {
    page.items.forEach((point) => {
      embed.addFields({
        name: truncate(formatAbsoluteTime(point.capturedAt) ?? point.capturedAt, 256),
        value: truncate(
          point.trophies === null
            ? 'Snapshot contains no stored trophy value.'
            : mdLabelLines([`Trophies: ${formatInteger(point.trophies)}`]),
          1024,
        ),
      });
    });
  }

  if (page.page === 1 && (view.memberships.length > 0 || view.events.length > 0)) {
    const lines: string[] = [
      ...view.memberships
        .slice(0, 3)
        .map(
          (record) =>
            `${clubName(record, config)} — ${statusLabel(record.status)}` +
            (record.validFrom === null ? '' : ` from ${formatAbsoluteTime(record.validFrom) ?? record.validFrom}`),
        ),
      ...view.events.slice(0, 3).map((event) => eventLines(event, config)),
    ];
    embed.addFields({
      name: 'Club Membership Context',
      value: truncate(mdList(lines), 1024),
    });
  }

  applyThumbnail(embed, iconUrl);
  return fitEmbedToDiscordLimits(embed);
}

function battleResultLabel(result: string | null): string {
  switch (result?.toLowerCase()) {
    case 'victory':
      return 'Victory';
    case 'defeat':
      return 'Defeat';
    case 'draw':
    case 'tie':
      return 'Draw';
    default:
      return result === null ? 'Result not stored' : result;
  }
}

/** Build a paginated `/player battles` embed from stored battle-log rows. */
export function buildPlayerBattlesPageEmbed(
  view: PlayerBattleHistoryView,
  page: Page<PlayerBattleRecord>,
  config: PlayerEmbedConfig,
  iconUrl: string | null = null,
  battlePortraitUrl: string | null = null,
): EmbedBuilder {
  const emojis = profileEmojis(config);
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(truncate(`${playerName(view, config)} — Battle History`, 256))
    .setDescription(
      truncate(
        mdParagraphs(
          `${mdBold(PERIOD_LABELS[view.period])} • ${page.total} stored battle${page.total === 1 ? '' : 's'}`,
          view.latestBattleAt === null
            ? ''
            : mdKeyValue('Latest', formatAbsoluteTime(view.latestBattleAt) ?? view.latestBattleAt),
        ),
        2048,
      ),
    )
    .setFooter({
      text: truncate(
        `${PERIOD_LABELS[view.period]} • Page ${page.page} / ${page.pageCount} • Showing ${page.start}–${page.end} of ${page.total} • Official battle-log data only`,
        2048,
      ),
    });

  embed.addFields({
    name: 'Stored Results',
    value: `${emojis.wins} ${view.wins} wins • ${view.losses} losses • ${view.draws} draws`,
  });
  if (view.trophyChange !== null) {
    embed.addFields({ name: 'Trophy Change', value: formatDelta(view.trophyChange) });
  }
  if (view.topModes.length > 0) {
    embed.addFields({
      name: 'Most Recorded Modes',
      value: mdList(view.topModes.map((entry) => `${codeLabel(entry.mode)} — ${entry.count}`)),
    });
  }

  if (page.items.length === 0) {
    embed.addFields({
      name: 'Battles',
      value: 'No stored battle-log entries exist for this player in the selected period.',
    });
  } else {
    page.items.forEach((battle) => {
      embed.addFields({
        name: truncate(formatAbsoluteTime(battle.battleTime) ?? battle.battleTime, 256),
        value: truncate(
          mdLabelLines(
            [
              battle.mode === null ? null : `Mode: ${codeLabel(battle.mode)}`,
              battle.map === null ? null : `Map: ${codeLabel(battle.map)}`,
              battle.brawlerName ? `Brawler: ${codeLabel(battle.brawlerName)}` : null,
              battle.starPlayerName ? `Star player: ${codeLabel(battle.starPlayerName)}` : null,
              `Result: ${battleResultLabel(battle.result)}`,
              battle.trophyChange === null
                ? null
                : `Trophy change: ${formatDelta(battle.trophyChange)}`,
            ].filter((line): line is string => line !== null),
          ),
          1024,
        ),
      });
    });
  }

  applyThumbnail(embed, battlePortraitUrl ?? iconUrl);
  return fitEmbedToDiscordLimits(embed);
}

/** Build a paginated `/player clubs` embed. */
export function buildPlayerClubsPageEmbed(
  view: PlayerClubsView,
  page: Page<PlayerMembershipRecord>,
  config: PlayerEmbedConfig,
  iconUrl: string | null = null,
): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(truncate(`${playerName(view, config)} — Club History`, 256))
    .setFooter({
      text: truncate(
        `Memberships • Page ${page.page} / ${page.pageCount} • Showing ${page.start}–${page.end} of ${page.total}`,
        2048,
      ),
    });

  const current = view.currentClub;
  embed.setDescription(
    truncate(
      current === null
        ? 'No currently verified club membership is stored for this player.'
        : mdKeyValue(
            'Current club',
            `${clubName(current, config)} (${codeTag(current.tag)})` +
              (current.role === null ? '' : ` • ${current.role}`),
          ),
      2048,
    ),
  );

  if (page.page === 1) {
    const lastBattle = formatSyncTime(view.lastBattleAt ?? view.player.lastBattleAt ?? null);
    const megaPig = view.player.megaPig ?? null;
    const megaPigLines: string[] = [];
    if (megaPig != null) {
      if (megaPig.date != null) megaPigLines.push(`Event: ${codeLabel(megaPig.date)}`);
      if (megaPig.wins != null) megaPigLines.push(`Wins: ${formatInteger(megaPig.wins) ?? megaPig.wins}`);
      if (megaPig.ticketsUsed != null) megaPigLines.push(`Tickets used: ${formatInteger(megaPig.ticketsUsed) ?? megaPig.ticketsUsed}`);
      if (megaPig.draws != null) megaPigLines.push(`Draws: ${formatInteger(megaPig.draws) ?? megaPig.draws}`);
      if (megaPig.losses != null) megaPigLines.push(`Losses: ${formatInteger(megaPig.losses) ?? megaPig.losses}`);
    }
    embed.addFields({
      name: 'Activity & Mega Pig',
      value: truncate(
        mdParagraphs(
          mdSection(
            'Activity',
            mdLabelLines([
              'Last online: not available from the official API',
              lastBattle == null
                ? 'Last observed battle: not recorded'
                : `Last observed battle: ${lastBattle}`,
            ]),
          ),
          mdSection(
            'Mega Pig',
            megaPigLines.length > 0
              ? mdKeyValue('Mega Pig (stored profile)', mdLabelLines(megaPigLines))
              : mdLabelLines(['Past Mega Pig wins: not available in stored BrawlHub/profile data (official API does not expose full historical event wins/tickets).']),
          ),
        ),
        1024,
      ),
    });
  }

  if (page.items.length === 0) {
    embed.addFields({
      name: 'Club Memberships',
      value: 'No stored club membership records exist for this player.',
    });
  } else {
    page.items.forEach((record, index) => {
      embed.addFields({
        name: truncate(`${page.start + index}. ${clubName(record, config)} (#${cleanTag(record.tag)})`, 256),
        value: truncate(mdLabelLines(membershipLines(record)), 1024),
      });
    });
  }

  if (page.page === 1 && view.events.length > 0) {
    embed.addFields({
      name: 'Recorded Transitions',
      value: truncate(mdList(view.events.slice(0, 5).map((event) => eventLines(event, config))), 1024),
    });
  }

  applyThumbnail(embed, iconUrl);
  return fitEmbedToDiscordLimits(embed);
}

function addComparisonMetric(
  embed: EmbedBuilder,
  view: PlayerComparisonView,
  config: PlayerEmbedConfig,
  name: string,
  firstValue: number | null,
  secondValue: number | null,
  formatter: (value: number) => string = (value) => formatInteger(value) ?? '0',
): void {
  if (firstValue === null || secondValue === null) return;
  const firstLabel = playerName(view.first, config);
  const secondLabel = playerName(view.second, config);
  const lines = [
    mdKeyValue(firstLabel, formatter(firstValue)),
    mdKeyValue(secondLabel, formatter(secondValue)),
  ];
  if (firstValue > secondValue) {
    lines.push(mdKeyValue('Leader', firstLabel));
  } else if (secondValue > firstValue) {
    lines.push(mdKeyValue('Leader', secondLabel));
  } else {
    lines.push(mdKeyValue('Leader', 'Tied'));
  }
  embed.addFields({ name, value: truncate(lines.join('\n'), 1024) });
}

/** Build the `/player compare` embed. */
export function buildPlayerCompareEmbed(
  view: PlayerComparisonView,
  config: PlayerEmbedConfig,
): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle('Player Comparison')
    .setDescription(
      truncate(
        view.warning === null
          ? `${mdBold(PERIOD_LABELS[view.period])} • Compared from stored snapshots.`
          : mdBold(view.warning),
        2048,
      ),
    );

  addComparisonMetric(embed, view, config, 'Current Trophies', view.first.currentTrophies, view.second.currentTrophies);
  addComparisonMetric(embed, view, config, 'Highest Trophies', view.first.highestTrophies, view.second.highestTrophies);
  addComparisonMetric(embed, view, config, 'Experience Level', view.first.expLevel, view.second.expLevel);
  addComparisonMetric(
    embed,
    view,
    config,
    'Highest Recorded Trophies',
    view.first.highestRecordedTrophies,
    view.second.highestRecordedTrophies,
  );

  const progressionWindows: ReadonlyArray<{
    readonly key: 'today' | 'week' | 'season';
    readonly name: string;
  }> = [
    { key: 'today', name: 'Trophy Progression · Today' },
    { key: 'week', name: 'Trophy Progression · Week' },
    { key: 'season', name: 'Trophy Progression · Season' },
  ];
  for (const window of progressionWindows) {
    addComparisonMetric(
      embed,
      view,
      config,
      window.name,
      view.first.progression?.[window.key] ?? null,
      view.second.progression?.[window.key] ?? null,
      formatDelta,
    );
  }

  const firstClub = view.first.currentClub;
  const secondClub = view.second.currentClub;
  if (firstClub !== null && secondClub !== null) {
    embed.addFields({
      name: 'Current Club',
      value: truncate(
        mdParagraphs(
          mdKeyValue(
            playerName(view.first, config),
            `${clubName(firstClub, config)} (${codeTag(firstClub.tag)})`,
          ),
          mdKeyValue(
            playerName(view.second, config),
            `${clubName(secondClub, config)} (${codeTag(secondClub.tag)})`,
          ),
        ),
        1024,
      ),
    });
  }

  embed.addFields({
    name: 'Latest Snapshot Timestamps',
    value: truncate(
      mdParagraphs(
        mdKeyValue(
          playerName(view.first, config),
          formatAbsoluteTime(view.first.latestSnapshotAt) ?? 'none stored',
        ),
        mdKeyValue(
          playerName(view.second, config),
          formatAbsoluteTime(view.second.latestSnapshotAt) ?? 'none stored',
        ),
      ),
      1024,
    ),
  });

  embed.setFooter({
    text: truncate(
      view.aligned ? 'Stored snapshots are aligned.' : 'Stored snapshots are not aligned.',
      2048,
    ),
  });
  return fitEmbedToDiscordLimits(embed);
}

/** Format total play time; an exact matches-played count is not exposed. */
function formatPlayTime(hours: number): string | null {
  if (!Number.isFinite(hours) || hours < 0) return null;
  const totalHours = Math.round(hours);
  const days = Math.floor(totalHours / 24);
  const formattedHours = formatInteger(totalHours) ?? String(totalHours);
  const formattedDays = formatInteger(days) ?? String(days);
  return `${formattedDays} Days (${formattedHours} Hours)`;
}

function formatRankedValue(name: string | null | undefined, elo: number | null): string | null {
  if ((name === null || name === undefined) && elo === null) return null;
  const parts: string[] = [];
  if (name !== null && name !== undefined) parts.push(codeLabel(name));
  if (elo !== null) parts.push(`${formatInteger(elo) ?? elo} Elo`);
  return parts.join(' | ');
}

export interface MeClassicProfileInput {
  readonly profile: PlayerProfileView;
  readonly progression: TrophyProgression | null;
  readonly tools: MeClassicToolsView;
}

/**
 * Text-only Classic Player card for `/me profile` Start. Official/stored values
 * always take precedence; BrawlTools values are used only for fields the
 * official payload cannot prove and are credited only when actually displayed.
 */
export function buildMeClassicProfileEmbed(
  input: MeClassicProfileInput,
  config: PlayerEmbedConfig,
  iconUrl: string | null = null,
  availableEmojiIds?: ReadonlySet<string>,
): EmbedBuilder {
  const { profile, progression, tools } = input;
  const summary = tools.summary;
  const emoji = profileEmojis(config, availableEmojiIds);
  let usedBrawlTools = false;
  /** Read a BrawlTools-only value and record that it was really displayed. */
  const toolsValue = <T>(value: T | null | undefined): T | null => {
    if (value === null || value === undefined) return null;
    usedBrawlTools = true;
    return value;
  };

  const lastBattleAt = profile.player.lastBattleAt ?? null;
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(truncate(`${playerName(profile, config)} (${displayTag(profile.player.tag)})`, 256))
    .setDescription(
      truncate(
        mdParagraphs(
          lastBattleAt === null
            ? ''
            : `${emoji.online} Last battle ${formatAbsoluteTime(lastBattleAt) ?? lastBattleAt}`,
          `${emoji.description} ${mdKeyValue(
            'Source',
            profile.source === 'live' ? 'live official API' : 'stored sync data',
          )}`,
          profile.apiIssue === null ? '' : mdKeyValue('API notice', profile.apiIssue),
        ),
        2048,
      ),
    );
  applyThumbnail(embed, iconUrl);

  const addField = (name: string, lines: readonly (string | null)[]): void => {
    const value = lines.filter((line): line is string => line !== null && line.length > 0);
    if (value.length === 0) return;
    embed.addFields({ name, value: truncate(mdLabelLines(value), 1024) });
  };

  const officialClub = profile.currentClub ?? null;
  const clubText =
    officialClub === null
      ? toolsValue(summary?.club?.name ?? null)
      : clubName(officialClub, config);
  addField('Club', [clubText === null ? null : `${emoji.club} ${clubText}`]);

  const playedHours = toolsValue(summary?.playedHours ?? null);
  const sinceYear = toolsValue(summary?.creationYear ?? null);
  addField('Matches played', [
    playedHours === null ? null : `${emoji.matches} ${formatPlayTime(playedHours)}`,
    sinceYear === null ? null : `Since ${sinceYear}`,
  ]);

  const brawlerTrophies = profile.brawlers.reduce(
    (total, brawler) => total + (brawler.trophies ?? 0),
    0,
  );
  const averageTrophies =
    typeof profile.stats?.averageTrophies === 'number'
      ? profile.stats.averageTrophies
      : profile.brawlers.length > 0
        ? Math.floor(brawlerTrophies / profile.brawlers.length)
        : null;
  const currentTrophies = formatInteger(profile.player.trophies);
  const highestTrophies = formatInteger(profile.player.highestTrophies);
  const seasonHigh = toolsValue(summary?.seasonHighestTrophies ?? null);
  addField('Trophies', [
    currentTrophies !== null && highestTrophies !== null
      ? `${emoji.trophies} ${currentTrophies}/${highestTrophies}`
      : (currentTrophies ?? highestTrophies) === null
        ? null
        : `${emoji.trophies} ${currentTrophies ?? highestTrophies}`,
    averageTrophies === null ? null : `Average ${formatInteger(averageTrophies) ?? averageTrophies}`,
    seasonHigh === null ? null : `Season high ${formatInteger(seasonHigh) ?? seasonHigh}`,
  ]);

  if (progression !== null) {
    const lines = [
      progression.today === null ? null : `Today ${formatDelta(progression.today)}`,
      progression.week === null ? null : `Week ${formatDelta(progression.week)}`,
      progression.season === null ? null : `Season ${formatDelta(progression.season)}`,
    ].filter((line): line is string => line !== null);
    if (lines.length > 0) lines[0] = `${emoji.progression} ${lines[0]}`;
    addField('Trophy Progression', lines);
  }

  const prestige =
    profile.player.totalPrestigeLevel ?? toolsValue(summary?.totalPrestigeLevel ?? null);
  addField('Total Prestige', [
    prestige === null ? null : `${emoji.rank} ${formatInteger(prestige) ?? prestige}`,
  ]);

  const recordRank = toolsValue(summary?.recordRank ?? null);
  const recordPoints = toolsValue(summary?.recordPoints ?? null);
  addField('Records', [
    recordRank === null ? null : `${emoji.rank} Rank ${formatInteger(recordRank) ?? recordRank}`,
    recordPoints === null ? null : `Points ${formatInteger(recordPoints) ?? recordPoints}`,
  ]);

  const officialStreak = profile.brawlers.reduce(
    (best, brawler) => Math.max(best, brawler.maxWinStreak ?? 0),
    0,
  );
  const bestStreak = officialStreak > 0 ? officialStreak : toolsValue(summary?.highestWinStreak ?? null);
  const soloWins = profile.player.soloVictories ?? toolsValue(summary?.soloVictories ?? null);
  const duoWins = profile.player.duoVictories ?? toolsValue(summary?.duoVictories ?? null);
  const threeVsThreeWins =
    profile.player.threeVsThreeVictories ?? toolsValue(summary?.threeVsThreeVictories ?? null);
  addField('Wins', [
    soloWins === null ? null : `${emoji.wins} Solo ${formatInteger(soloWins) ?? soloWins}`,
    duoWins === null ? null : `Duo ${formatInteger(duoWins) ?? duoWins}`,
    threeVsThreeWins === null
      ? null
      : `3v3 ${formatInteger(threeVsThreeWins) ?? threeVsThreeWins}`,
    bestStreak === null ? null : `Best streak ${formatInteger(bestStreak) ?? bestStreak}`,
  ]);

  const rankedCurrent =
    formatRankedValue(profile.player.rankedRankName, profile.player.rankedElo) ??
    (() => {
      const elo = toolsValue(summary?.rankedPoints ?? null);
      return elo === null ? null : `${formatInteger(elo) ?? elo} Elo`;
    })();
  const rankedSeasonHigh =
    formatRankedValue(
      profile.player.highestSeasonRankedRankName,
      profile.player.highestSeasonRankedElo,
    ) ??
    (() => {
      const elo = toolsValue(summary?.highestSeasonRankedPoints ?? null);
      return elo === null ? null : `${formatInteger(elo) ?? elo} Elo`;
    })();
  addField('Ranked', [
    rankedCurrent === null ? null : `${emoji.ranked} Current: ${rankedCurrent}`,
    rankedSeasonHigh === null ? null : `Season high: ${rankedSeasonHigh}`,
  ]);

  const officialRoster = profile.brawlers;
  const toolsBrawlers = summary?.brawlers ?? [];
  const rosterIsTools = officialRoster.length === 0 && toolsBrawlers.length > 0;
  if (rosterIsTools) usedBrawlTools = true;
  const roster = rosterIsTools
    ? toolsBrawlers.map((brawler) => ({
        trophies: null as number | null,
        power: brawler.power ?? null,
        gadgets: brawler.gadgets,
        starPowers: brawler.starPowers,
        gears: brawler.gears,
        hyperCharges: brawler.hyperCharges,
      }))
    : officialRoster.map((brawler) => ({
        trophies: brawler.trophies as number | null,
        power: brawler.power ?? null,
        gadgets: brawler.gadgets,
        starPowers: brawler.starPowers,
        gears: brawler.gears,
        hyperCharges: brawler.hyperCharges,
      }));
  const stats = profile.stats ?? null;
  const statNumber = (value: number | null | undefined): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;
  const rosterCount = (key: 'gadgets' | 'starPowers' | 'gears' | 'hyperCharges'): number =>
    roster.reduce((total, brawler) => total + (brawler[key] ?? 0), 0);
  const accessoryCount = (key: 'starPowers' | 'gadgets' | 'gears' | 'hyperCharges'): number | null => {
    const official = statNumber(stats?.[key]);
    if (official !== null) return official;
    const total = rosterCount(key);
    // A zero from an empty official preview is not proof; BrawlTools rows are.
    return rosterIsTools || total > 0 ? total : null;
  };
  const powerCount = (power: 10 | 11): number | null => {
    const official = statNumber(power === 10 ? stats?.power10 : stats?.power11);
    if (official !== null) return official;
    if (!roster.some((brawler) => brawler.power !== null)) return null;
    return roster.filter((brawler) => brawler.power === power).length;
  };
  const formatCount = (value: number | null): string | null =>
    value === null ? null : (formatInteger(value) ?? String(value));
  const pairLine = (parts: readonly (string | null)[]): string | null => {
    const present = parts.filter((part): part is string => part !== null);
    return present.length === 0 ? null : present.join(' • ');
  };
  const power10 = powerCount(10);
  const power11 = powerCount(11);
  const starPowers = accessoryCount('starPowers');
  const gadgets = accessoryCount('gadgets');
  const gears = accessoryCount('gears');
  const hyperCharges = accessoryCount('hyperCharges');
  const unlocked =
    statNumber(stats?.brawlerCount) ??
    (roster.length > 0 ? roster.length : toolsValue(toolsBrawlers.length));
  addField('Brawlers', [
    unlocked === null ? null : `${emoji.trophies} Unlocked ${formatInteger(unlocked) ?? unlocked}`,
    pairLine([
      power10 === null ? null : `Power 10 ${formatCount(power10)}`,
      power11 === null ? null : `Power 11 ${formatCount(power11)}`,
    ]),
    pairLine([
      starPowers === null ? null : `Star Powers ${formatCount(starPowers)}`,
      gadgets === null ? null : `Gadgets ${formatCount(gadgets)}`,
    ]),
    pairLine([
      gears === null ? null : `Gears ${formatCount(gears)}`,
      hyperCharges === null ? null : `HyperCharges ${formatCount(hyperCharges)}`,
    ]),
  ]);

  const megaPig = profile.player.megaPig;
  const megaPigWins = megaPig?.wins ?? null;
  const megaPigDraws = megaPig?.draws ?? null;
  const megaPigLosses = megaPig?.losses ?? null;
  const megaPigTickets = megaPig?.ticketsUsed ?? null;
  const megaPigLines = [
    megaPig?.date ?? null,
    megaPigWins === null ? null : `Wins ${formatInteger(megaPigWins) ?? megaPigWins}`,
    megaPigDraws === null ? null : `Draws ${formatInteger(megaPigDraws) ?? megaPigDraws}`,
    megaPigLosses === null ? null : `Losses ${formatInteger(megaPigLosses) ?? megaPigLosses}`,
    megaPigTickets === null ? null : `Tickets ${formatInteger(megaPigTickets) ?? megaPigTickets}`,
  ].filter((line): line is string => line !== null);
  if (megaPigLines.length > 0) megaPigLines[0] = `${emoji.megaPig} ${megaPigLines[0]}`;
  addField('Mega Pig', megaPigLines);

  const qualified = profile.player.isQualifiedFromChampionshipChallenge ?? null;
  const creationYear = toolsValue(summary?.creationYear ?? null);
  const expLevel = profile.player.expLevel ?? toolsValue(summary?.expLevel ?? null);
  const masteryPoints = toolsValue(summary?.masteryPoints ?? null);
  const fameTier = profile.player.fameTierName ?? null;
  const otherStatLines = [
    creationYear === null ? null : `Created ${creationYear}`,
    expLevel === null ? null : `Level ${formatInteger(expLevel) ?? expLevel}`,
    masteryPoints === null ? null : `Mastery ${formatInteger(masteryPoints) ?? masteryPoints}`,
    fameTier === null ? null : `Fame ${codeLabel(fameTier)}`,
    qualified === null
      ? null
      : `Championship Challenge ${qualified ? 'qualified' : 'not qualified'}`,
  ].filter((line): line is string => line !== null);
  if (otherStatLines.length > 0) otherStatLines[0] = `${emoji.description} ${otherStatLines[0]}`;
  addField('Other Stats', otherStatLines);

  embed.setFooter({
    text: truncate(
      mdParagraphs(
        usedBrawlTools
          ? 'Official data authoritative • BrawlTools credited for fields it supplied'
          : 'Official stored data only',
        unlocked === null ? '' : `${formatInteger(unlocked) ?? unlocked} brawler(s) in profile`,
      ),
      2048,
    ),
  });
  return fitEmbedToDiscordLimits(embed);
}

/** Compact Summary section for interactive `/me`. */
export function buildMeSummaryEmbed(
  view: PlayerProfileView,
  config: PlayerEmbedConfig,
  iconUrl: string | null = null,
): EmbedBuilder {
  const emoji = profileEmojis(config);
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(truncate(`${playerName(view, config)} • ${displayTag(view.player.tag)}`, 256))
    .setDescription(
      truncate(
        mdParagraphs(
          mdKeyValue('Source', view.source === 'live' ? 'live official API' : 'stored sync data'),
          view.apiIssue === null ? '' : mdKeyValue('API notice', view.apiIssue),
        ),
        2048,
      ),
    );
  if (iconUrl !== null) embed.setThumbnail(iconUrl);

  const trophies = formatInteger(view.player.trophies);
  if (trophies !== null) {
    embed.addFields({ name: `${emoji.trophies} Trophies`, value: trophies, inline: true });
  }
  const highest = formatInteger(view.player.highestTrophies);
  if (highest !== null) {
    embed.addFields({ name: `${emoji.crown} Highest`, value: highest, inline: true });
  }
  if (view.player.expLevel !== null) {
    const expPoints = formatInteger(view.player.expPoints);
    embed.addFields({
      name: 'Experience',
      value: expPoints === null ? `Level ${view.player.expLevel}` : `Level ${view.player.expLevel} • ${expPoints} XP`,
      inline: true,
    });
  }

  const rankedCurrent = formatRankedLine(view.player.rankedRankName, view.player.rankedElo);
  if (rankedCurrent !== null) {
    embed.addFields({ name: `${emoji.ranked} Ranked`, value: truncate(rankedCurrent, 1024) });
  }
  if (view.currentClub !== null) {
    embed.addFields({
      name: `${emoji.club} Club`,
      value: truncate(
        `${clubName(view.currentClub, config)} (${codeTag(view.currentClub.tag)})` +
          (view.currentClub.role === null ? '' : ` • ${view.currentClub.role}`),
        1024,
      ),
    });
  }

  const lastBattle = formatSyncTime(view.player.lastBattleAt);
  if (lastBattle !== null) {
    embed.addFields({
      name: `${emoji.online} Last Battle`,
      value: truncate(mdParagraphs(lastBattle, ONLINE_STATUS_NOTE), 1024),
    });
  }

  const topBrawlers = view.brawlers.slice(0, 5);
  if (topBrawlers.length > 0) {
    embed.addFields({
      name: 'Top Brawlers',
      value: truncate(
        mdList(
          topBrawlers.map(
            (brawler) => `${codeLabel(brawler.name)} — 🏆${formatInteger(brawler.trophies) ?? 0}`,
          ),
        ),
        1024,
      ),
    });
  }

  const profileBrawlerCount = view.stats?.brawlerCount ?? view.brawlers.length;
  embed.setFooter({
    text: truncate(
      `Use the buttons to switch sections • ${profileBrawlerCount} brawler${profileBrawlerCount === 1 ? '' : 's'} in profile`,
      2048,
    ),
  });
  return fitEmbedToDiscordLimits(embed);
}

/** Brawlers section for interactive `/me`; reuses the full roster presentation. */
export function buildMeBrawlersEmbed(
  view: PlayerBrawlersView,
  page: Page<PlayerBrawlerDetail>,
  config: PlayerEmbedConfig,
  portraitUrl: string | null = null,
): EmbedBuilder {
  const embed = buildPlayerBrawlersPageEmbed(view, page, 'trophies', 'all', config, portraitUrl);
  embed
    .setTitle(truncate(`${playerName(view, config)} — Brawler Overview`, 256))
    .setFooter({
      text: truncate(
        `${paginationFooter(page, 'Brawlers')} • Use /brawlers detail name:BRAWLER for full details`,
        2048,
      ),
    });
  return fitEmbedToDiscordLimits(embed);
}

/** More section for interactive `/me`, built only from stored official data. */
export function buildMeMoreEmbed(
  view: PlayerHighlightsView,
  config: PlayerEmbedConfig,
  iconUrl: string | null = null,
): EmbedBuilder {
  const history = view.history;
  const battles = view.battles;
  const clubs = view.clubs;
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(truncate(`${playerName(history, config)} — More`, 256))
    .setDescription(
      truncate(
        mdParagraphs(
          mdBold("Stored history from this server's registered clubs"),
          mdKeyValue('Period', PERIOD_LABELS[battles.period]),
        ),
        2048,
      ),
    );

  const change = history.change?.trophies;
  embed.addFields({
    name: 'Trophy Change',
    value: change === null || change === undefined
      ? 'At least two stored snapshots are required.'
      : formatDelta(change),
    inline: true,
  });
  embed.addFields({
    name: 'Stored Results',
    value: `${battles.wins} wins • ${battles.losses} losses • ${battles.draws} draws`,
    inline: true,
  });
  const battleCount = battles.battles.length;
  embed.addFields({
    name: 'Stored Battles',
    value: `${battleCount} in the selected period`,
    inline: true,
  });

  if (battles.topModes.length > 0) {
    embed.addFields({
      name: 'Most Recorded Modes',
      value: truncate(
        mdList(battles.topModes.map((entry) => `${codeLabel(entry.mode)} — ${entry.count}`)),
        1024,
      ),
    });
  }
  if (battles.battles.length > 0) {
    embed.addFields({
      name: 'Recent Battles',
      value: truncate(
        mdList(
          battles.battles.slice(0, 3).map((battle) => {
            const parts = [
              battle.mode === null ? null : codeLabel(battle.mode),
              battle.brawlerName === null ? null : codeLabel(battle.brawlerName),
              battleResultLabel(battle.result),
              formatAbsoluteTime(battle.battleTime) ?? battle.battleTime,
            ].filter((part): part is string => part !== null);
            return parts.join(' • ');
          }),
        ),
        1024,
      ),
    });
  }

  const current = clubs.currentClub;
  embed.addFields({
    name: 'Club Record',
    value: truncate(
      mdParagraphs(
        current === null
          ? 'No currently verified club membership is stored.'
          : `${clubName(current, config)} (${codeTag(current.tag)})` +
            (current.role === null ? '' : ` • ${current.role}`),
        `${clubs.memberships.length} stored membership record${clubs.memberships.length === 1 ? '' : 's'} • ${clubs.events.length} recorded transition${clubs.events.length === 1 ? '' : 's'}`,
      ),
      1024,
    ),
  });

  embed.setFooter({
    text: truncate(
      clubs.lastBattleAt === null
        ? 'No last battle timestamp is stored for this player.'
        : `Last observed battle: ${formatAbsoluteTime(clubs.lastBattleAt) ?? clubs.lastBattleAt}`,
      2048,
    ),
  });
  applyThumbnail(embed, iconUrl);
  return fitEmbedToDiscordLimits(embed);
}

function seasonWindowLabel(config: PlayerEmbedConfig): string {
  const start =
    config.seasonStartIso === undefined ? null : formatAbsoluteTime(config.seasonStartIso);
  const end = config.seasonEndIso === undefined ? null : formatAbsoluteTime(config.seasonEndIso);
  if (start !== null && end !== null) return `${start} → ${end}`;
  return start ?? end ?? 'not configured';
}

function battleWinRateLines(battles: readonly PlayerBattleRecord[]): readonly string[] {
  const byMode = new Map<string, { wins: number; losses: number; draws: number }>();
  for (const battle of battles) {
    if (battle.mode === null) continue;
    const counts = byMode.get(battle.mode) ?? { wins: 0, losses: 0, draws: 0 };
    const result = battle.result?.toLowerCase() ?? null;
    if (result === 'victory') counts.wins += 1;
    else if (result === 'defeat') counts.losses += 1;
    else if (result === 'draw' || result === 'tie') counts.draws += 1;
    byMode.set(battle.mode, counts);
  }
  return [...byMode.entries()]
    .sort((left, right) => {
      const leftDecided = left[1].wins + left[1].losses;
      const rightDecided = right[1].wins + right[1].losses;
      return rightDecided - leftDecided || left[0].localeCompare(right[0]);
    })
    .slice(0, 5)
    .map(([mode, counts]) => {
      const decided = counts.wins + counts.losses;
      const rate = decided === 0 ? null : Math.round((counts.wins / decided) * 100);
      return `${codeLabel(mode)} — ${rate === null ? 'no decisive results' : `${rate}% (${counts.wins}/${decided})`}`;
    });
}

function rankedStateLabel(
  state: { readonly rank: number | null; readonly points: number | null } | null | undefined,
): string {
  if (state === null || state === undefined) return '—';
  const rank = formatInteger(state.rank);
  const points = formatInteger(state.points);
  const parts = [rank === null ? null : `#${rank}`, points === null ? null : `${points} pts`].filter(
    (part): part is string => part !== null,
  );
  return parts.length === 0 ? '—' : parts.join(' • ');
}

function rankedHistoryLines(history: BrawlToolsRankedHistory | null): readonly string[] {
  return (history?.seasons ?? []).slice(0, 3).map((season: BrawlToolsRankedSeason) =>
    `S${season.season}: ${rankedStateLabel(season.start)} → ${rankedStateLabel(season.end)} • best ${rankedStateLabel(season.highest)}`,
  );
}

function trophySeasonLines(seasons: readonly BrawlToolsTrophySeason[] | null): readonly string[] {
  return (seasons ?? []).slice(0, 3).map((season) => {
    const start = formatInteger(season.trophyStart) ?? '—';
    const end = formatInteger(season.trophyEnd) ?? '—';
    const push = season.push === null ? 'push —' : formatDelta(season.push);
    return `S${season.trophySeason}: ${start} → ${end} • ${push}`;
  });
}

/** Player Activity page, modelled on BrawlTools' `/me` activity tab. */
export function buildMeActivityEmbed(
  history: PlayerHistoryView,
  battles: PlayerBattleHistoryView,
  config: PlayerEmbedConfig,
  iconUrl: string | null = null,
): EmbedBuilder {
  const emoji = profileEmojis(config);
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(truncate(`${playerName(history, config)} — Player Activity`, 256))
    .setDescription(
      truncate(
        mdParagraphs(
          mdBold('Stored official battle and snapshot activity'),
          mdKeyValue('Period', PERIOD_LABELS[battles.period]),
        ),
        2048,
      ),
    );

  const change = history.change?.trophies;
  embed.addFields({
    name: `${emoji.trophies} Trophy Change`,
    value:
      change === null || change === undefined
        ? 'At least two stored snapshots are required.'
        : formatDelta(change),
    inline: true,
  });
  embed.addFields({
    name: `${emoji.wins} Results`,
    value: `${battles.wins} wins • ${battles.losses} losses • ${battles.draws} draws`,
    inline: true,
  });
  embed.addFields({
    name: 'Stored Trophy Results',
    value: battles.trophyChange === null ? 'Not stored for this window.' : formatDelta(battles.trophyChange),
    inline: true,
  });

  const winRates = battleWinRateLines(battles.battles);
  if (winRates.length > 0) {
    embed.addFields({
      name: 'Win Rate by Mode',
      value: truncate(mdList(winRates), 1024),
    });
  }
  if (battles.topModes.length > 0) {
    embed.addFields({
      name: 'Most Recorded Modes',
      value: truncate(
        mdList(battles.topModes.map((entry) => `${codeLabel(entry.mode)} — ${entry.count}`)),
        1024,
      ),
    });
  }
  if (battles.battles.length > 0) {
    embed.addFields({
      name: 'Recent Battles',
      value: truncate(
        mdList(
          battles.battles.slice(0, 3).map((battle) => {
            const parts = [
              battle.mode === null ? null : codeLabel(battle.mode),
              battle.brawlerName === null ? null : codeLabel(battle.brawlerName),
              battleResultLabel(battle.result),
              formatAbsoluteTime(battle.battleTime) ?? battle.battleTime,
            ].filter((part): part is string => part !== null);
            return parts.join(' • ');
          }),
        ),
        1024,
      ),
    });
  }

  embed.setFooter({
    text: truncate(
      `Stored official sync data • ${battles.battles.length} battle${battles.battles.length === 1 ? '' : 's'} in this window`,
      2048,
    ),
  });
  applyThumbnail(embed, iconUrl);
  return fitEmbedToDiscordLimits(embed);
}

const BT_HISTORY_NOTE =
  'Icon, name, brawler unlock, power, Star Power, Gadget and Gear history are not stored by local sync.';

/** Player History page, modelled on BrawlTools' `/me` history filters. */
export function buildMeHistoryEmbed(
  history: PlayerHistoryView,
  clubs: PlayerClubsView,
  enrichment: MeBrawlToolsView,
  config: PlayerEmbedConfig,
  iconUrl: string | null = null,
): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(truncate(`${playerName(history, config)} — Player History`, 256))
    .setDescription(
      truncate(
        mdParagraphs(
          mdBold('Stored official history'),
          mdKeyValue('Season window', seasonWindowLabel(config)),
        ),
        2048,
      ),
    );

  embed.addFields({
    name: 'Trophy Snapshots',
    value: truncate(
      mdParagraphs(
        `${history.points.length} stored point${history.points.length === 1 ? '' : 's'} in ${PERIOD_LABELS[history.period].toLowerCase()}`,
        mdKeyValue(
          'Range',
          `${formatAbsoluteTime(history.firstSnapshotAt) ?? 'none'} → ${formatAbsoluteTime(history.latestSnapshotAt) ?? 'none'}`,
        ),
      ),
      1024,
    ),
    inline: true,
  });
  embed.addFields({
    name: 'Club History',
    value: truncate(
      `${clubs.currentClub === null ? 'No current club stored' : `${clubs.currentClub.name} (${codeTag(clubs.currentClub.tag)})`}\n${clubs.memberships.length} memberships • ${clubs.events.length} transitions`,
      1024,
    ),
    inline: true,
  });

  const seasonPush = history.progression?.season;
  embed.addFields({
    name: 'Previous Season Push',
    value:
      seasonPush === null || seasonPush === undefined
        ? 'No stored snapshot at the season boundary.'
        : formatDelta(seasonPush),
    inline: true,
  });

  const ranked = rankedHistoryLines(enrichment.ranked);
  embed.addFields({
    name: 'Ranked League History',
    value: truncate(
      ranked.length > 0 ? mdList(ranked) : 'No BrawlTools ranked history available.',
      1024,
    ),
  });
  const seasons = trophySeasonLines(enrichment.seasons);
  embed.addFields({
    name: 'Trophy Seasons',
    value: truncate(
      seasons.length > 0 ? mdList(seasons) : 'No BrawlTools trophy season history available.',
      1024,
    ),
  });
  embed.addFields({ name: 'Not Stored Locally', value: BT_HISTORY_NOTE });

  embed.setFooter({
    text: enrichment.credited
      ? 'Stored official history + BrawlTools ranked/season history • BrawlTools credited'
      : 'Stored official history only • BrawlTools history requires a configured key',
  });
  applyThumbnail(embed, iconUrl);
  return fitEmbedToDiscordLimits(embed);
}

/** Season End page, modelled on BrawlTools' `/me` season tab. */
export function buildMeSeasonEmbed(
  history: PlayerHistoryView,
  enrichment: MeBrawlToolsView,
  config: PlayerEmbedConfig,
  iconUrl: string | null = null,
): EmbedBuilder {
  const emoji = profileEmojis(config);
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(truncate(`${playerName(history, config)} — Season End`, 256))
    .setDescription(
      truncate(mdParagraphs(mdBold('Trophy season progress'), `Window: ${seasonWindowLabel(config)}`), 2048),
    );

  const trophies = formatInteger(history.currentTrophies);
  embed.addFields({
    name: `${emoji.trophies} Current Trophies`,
    value: trophies ?? 'Not stored',
    inline: true,
  });
  const seasonPush = history.progression?.season;
  embed.addFields({
    name: 'Stored Season Push',
    value:
      seasonPush === null || seasonPush === undefined
        ? 'No stored snapshot at the season boundary.'
        : formatDelta(seasonPush),
    inline: true,
  });
  embed.addFields({
    name: 'Highest Recorded',
    value: formatInteger(history.highestRecordedTrophies) ?? 'Not stored',
    inline: true,
  });

  const rankedCurrent = formatRankedLine(history.player.rankedRankName, history.player.rankedElo);
  if (rankedCurrent !== null) {
    embed.addFields({ name: `${emoji.ranked} Ranked`, value: truncate(rankedCurrent, 1024) });
  }
  const rankedBest = formatRankedLine(
    history.player.highestSeasonRankedRankName,
    history.player.highestSeasonRankedElo,
  );
  if (rankedBest !== null) {
    embed.addFields({ name: 'Best This Season', value: truncate(rankedBest, 1024), inline: true });
  }

  const seasons = trophySeasonLines(enrichment.seasons);
  embed.addFields({
    name: 'BrawlTools Trophy Seasons',
    value: truncate(
      seasons.length > 0 ? mdList(seasons) : 'No BrawlTools trophy season history available.',
      1024,
    ),
  });
  const ranked = rankedHistoryLines(enrichment.ranked);
  embed.addFields({
    name: 'BrawlTools Ranked Seasons',
    value: truncate(
      ranked.length > 0 ? mdList(ranked) : 'No BrawlTools ranked history available.',
      1024,
    ),
  });

  embed.setFooter({
    text: enrichment.credited
      ? 'Stored official snapshots + BrawlTools season history • BrawlTools credited'
      : 'Stored official snapshots only • BrawlTools history requires a configured key',
  });
  applyThumbnail(embed, iconUrl);
  return fitEmbedToDiscordLimits(embed);
}

interface MeAccountLike {
  readonly tag: string;
  readonly name: string | null;
  readonly isMain: boolean;
  readonly method: string | null | undefined;
  readonly verifiedAt: string | null;
}

/** Accounts page for BrawlTools-style account switching instructions. */
export function buildMeAccountsEmbed(
  accounts: readonly MeAccountLike[],
  activeTag: string,
  config: PlayerEmbedConfig,
): EmbedBuilder {
  const lines = accounts.map((account, index) => {
    const label = account.tag === activeTag ? mdBold('ACTIVE') : account.isMain ? mdBold('MAIN') : 'Alt';
    const name = account.name ?? 'Unknown player';
    const when = account.verifiedAt === null ? '' : ` • linked ${formatAbsoluteTime(account.verifiedAt) ?? account.verifiedAt}`;
    const method = account.method === 'manual_staff' ? ' • staff-linked' : '';
    return `${index + 1}. ${label} — ${name} (${codeTag(account.tag)})${when}${method}`;
  });
  return new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle('Choose Account')
    .setDescription(
      truncate(
        mdParagraphs(
          lines.length > 0
            ? mdList(lines)
            : 'You have no linked accounts. Use `/verify tag tag:YOURTAG` to link one.',
          `Switch the active account with ${mdCode('/account set-main tag:PLAYERTAG')}.`,
        ),
        4096,
      ),
    )
    .setFooter({
      text: truncate(
        `${accounts.length} linked account${accounts.length === 1 ? '' : 's'} • use ${mdCode('/account set-main')} to switch`,
        2048,
      ),
    });
}
