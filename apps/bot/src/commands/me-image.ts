import { createLogger } from '@brawlhub/logging';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  type ChatInputCommandInteraction,
  StringSelectMenuBuilder,
} from 'discord.js';
import {
  brawlToolsImageOptionForMode,
  createBrawlToolsClient,
} from '../brawltools/client.js';
import { getBotConfig } from '../config.js';
import { replyWithSafeError } from '../discord/errors';
import { cleanTag, escapeMarkdown } from '../discord/format';
import { resolveSeasonWindow } from '../images/brawltools-style.js';
import { resolveBrawlerPortraitUrl, resolvePlayerIconUrl } from '../metadata/assets.js';
import {
  buildPlayerCardImage,
  type ModeWinStat,
  type PlayerCardAssets,
  type PlayerCardOptions,
  type PlayerHistorySummary,
  type PlayerSeasonWindow,
  type PlayerSnapshotPoint,
} from '../players/card.js';
import {
  loadPlayerBattles,
  loadPlayerBrawlers,
  loadPlayerHistory,
  loadPlayerProfile,
} from '../players/service';
import type {
  PlayerBattleRecord,
  PlayerBrawler,
  PlayerBrawlerDetail,
  PlayerLookupFailure,
} from '../players/types';
import { listLinkedAccounts, type LinkedAccountView } from '../verification/index.js';
import { DEFAULT_ME_IMAGE_MODE, isMeImageMode, type MeImageMode } from './me-image-modes.js';
import { meImageSelectRow } from './me-image-select.js';
import { meTagErrorMessage, resolveMeTag } from './me-utils.js';
import { replyPlayerLookupFailure } from './player-utils';

const logger = createLogger('bot');

/** Badges come only from this Discord user's active verification links. */
function badgesFor(accounts: readonly LinkedAccountView[] | null, tag: string): string[] {
  if (accounts === null) return [];
  const linked = accounts.find((account) => cleanTag(account.tag) === cleanTag(tag));
  if (linked === undefined) return [];
  return linked.isMain ? ['VERIFIED', 'MAIN'] : ['VERIFIED', 'ALT'];
}

interface LoadedHistory {
  readonly summary: PlayerHistorySummary | null;
  readonly snapshots: readonly PlayerSnapshotPoint[];
}

/** Convert an official battle mode id such as `brawlBall` into `Brawl Ball`. */
function modeLabel(mode: string | null): string {
  if (mode === null || mode.trim() === '') return 'Unknown';
  return mode
    .trim()
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 0)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}

/** Build the truthful history summary and trophy points used by the presets. */
async function loadHistoryData(
  tag: string,
  guildId: string | null,
  period: '7d' | '30d' | '90d' | 'all' = '30d',
  now: Date = new Date(),
): Promise<LoadedHistory> {
  if (guildId === null) return { summary: null, snapshots: [] };
  try {
    const result = await loadPlayerHistory({ tag, guildId, period, now });
    if (result.kind !== 'ok') return { summary: null, snapshots: [] };
    const view = result.value;
    const first = view.points[0] ?? null;
    const latest = view.points.at(-1) ?? null;
    const events = view.events.map((event) => {
      const from = event.fromClub?.name ?? 'a club';
      const to = event.toClub?.name ?? 'a club';
      const label =
        event.eventType === 'join'
          ? `Joined ${to}`
          : event.eventType === 'leave'
            ? `Left ${from}`
            : `${from} → ${to}`;
      return { type: event.eventType, label, date: event.detectedAt };
    });
    const megaPig = view.player.megaPig ?? null;
    return {
      summary: {
        points: view.points.length,
        firstAt: first?.capturedAt ?? null,
        latestAt: latest?.capturedAt ?? null,
        firstTrophies: first?.trophies ?? null,
        latestTrophies: latest?.trophies ?? null,
        clubChanges: view.events.length,
        nameChanges: null,
        events,
        megaPig:
          megaPig === null
            ? null
            : {
                date: megaPig.date ?? null,
                wins: megaPig.wins ?? null,
                draws: megaPig.draws ?? null,
                losses: megaPig.losses ?? null,
                ticketsUsed: megaPig.ticketsUsed ?? null,
              },
      },
      snapshots: view.points.map((point) => ({
        date: point.capturedAt,
        trophies: point.trophies,
      })),
    };
  } catch {
    return { summary: null, snapshots: [] };
  }
}

interface LoadedBattles {
  readonly battles: readonly PlayerBattleRecord[];
  readonly modeStats: readonly ModeWinStat[];
}

/**
 * Load every stored official battle for the season preset. The raw records are
 * passed through unchanged for the date/match bars, while mode rates are
 * aggregated only from battles inside the same window as the season graph.
 */
async function loadBattleData(
  tag: string,
  guildId: string | null,
  now: Date,
  seasonWindow: PlayerSeasonWindow,
  snapshots: readonly PlayerSnapshotPoint[],
): Promise<LoadedBattles> {
  const empty: LoadedBattles = { battles: [], modeStats: [] };
  if (guildId === null) return empty;
  try {
    const result = await loadPlayerBattles({ tag, guildId, period: 'all', now });
    if (result.kind !== 'ok') return empty;
    const battles = result.value.battles;
    const dataTimes = [
      ...battles.map((battle) => Date.parse(battle.battleTime)),
      ...snapshots.map((snapshot) => Date.parse(snapshot.date)),
    ].filter((time) => Number.isFinite(time));
    const { startMs, endMs } = resolveSeasonWindow(seasonWindow, now, dataTimes);
    const seasonBattles = battles.filter((battle) => {
      const time = Date.parse(battle.battleTime);
      return Number.isFinite(time) && time >= startMs && time <= endMs;
    });
    const counts = new Map<string, { wins: number; matches: number }>();
    for (const battle of seasonBattles) {
      const label = modeLabel(battle.mode);
      const entry = counts.get(label) ?? { wins: 0, matches: 0 };
      entry.matches += 1;
      if (battle.result?.toLowerCase() === 'victory') entry.wins += 1;
      counts.set(label, entry);
    }
    return {
      battles,
      modeStats: [...counts.entries()]
        .map(([label, entry]) => ({
          label,
          wins: entry.wins,
          matches: entry.matches,
          winRate: entry.matches === 0 ? null : (entry.wins / entry.matches) * 100,
        }))
        .sort((left, right) => right.matches - left.matches),
    };
  } catch {
    return empty;
  }
}

/** Resolve static portraits for the brawlers shown by a grid/focus preset. */
async function resolveModePortraits(
  profileBrawlers: ReadonlyArray<{ readonly name: string; readonly trophies: number }>,
  brawlerIds: ReadonlyMap<string, number | null> = new Map(),
): Promise<Record<string, string | null>> {
  const sorted = [...profileBrawlers].sort((left, right) => right.trophies - left.trophies);
  const names = sorted.slice(0, 24).map((brawler) => brawler.name);
  const urls = await Promise.all(
    names.map((name) => resolveBrawlerPortraitUrl(name, { brawlerId: brawlerIds.get(name) ?? null })),
  );
  return Object.fromEntries(names.map((name, index) => [name, urls[index] ?? null]));
}

/** Convert the full official brawler detail list into card-grid brawlers. */
function toCardBrawler(detail: PlayerBrawlerDetail): PlayerBrawler | null {
  if (detail.trophies === null) return null;
  return {
    name: detail.name,
    trophies: detail.trophies,
    highestTrophies: detail.highestTrophies ?? null,
    power: detail.power ?? null,
    rank: detail.rank ?? null,
    prestigeLevel: detail.prestigeLevel ?? null,
    currentWinStreak: detail.currentWinStreak ?? null,
    maxWinStreak: detail.maxWinStreak ?? null,
    gadgets: detail.gadgets.length,
    starPowers: detail.starPowers.length,
    gears: detail.gears.length,
    hyperCharges: detail.hyperCharges.length,
  };
}

export interface MeImageInput {
  readonly guildId: string | null;
  readonly userId: string;
  readonly tag: string;
  readonly mode: MeImageMode;
  readonly now?: Date;
}

export interface MeImageReply {
  readonly content: string;
  readonly files: readonly AttachmentBuilder[];
  readonly components: readonly ActionRowBuilder<StringSelectMenuBuilder>[];
}

export type MeImageBuildResult =
  | { readonly kind: 'ok'; readonly payload: MeImageReply }
  | { readonly kind: 'lookup-failure'; readonly failure: PlayerLookupFailure };

/**
 * Build one public player image card. Both the slash command and the attached
 * dropdown use this path, so official data and verification rules stay shared.
 */
export async function buildMeImageReply(input: MeImageInput): Promise<MeImageBuildResult> {
  const now = input.now ?? new Date();
  const [profileResult, linkedAccounts, brawlerResult] = await Promise.all([
    loadPlayerProfile({ tag: input.tag, guildId: input.guildId, now }),
    listLinkedAccounts(input.userId).catch(() => null),
    loadPlayerBrawlers({ tag: input.tag, guildId: input.guildId, now }).catch(() => null),
  ]);
  if (profileResult.kind !== 'ok') {
    return { kind: 'lookup-failure', failure: profileResult };
  }

  const profile = profileResult.value;
  const details = brawlerResult?.kind === 'ok' ? brawlerResult.value.brawlers : [];
  const brawlerIds = new Map(details.map((brawler) => [brawler.name, brawler.id] as const));
  const fullBrawlers = details
    .map(toCardBrawler)
    .filter((brawler): brawler is PlayerBrawler => brawler !== null);
  // The profile view only carries eight brawlers. Every preset uses the full
  // official brawler list when available so counts and grids are accurate.
  const cardBrawlers = fullBrawlers.length > 0 ? fullBrawlers : profile.brawlers;
  const topBrawlers = [...cardBrawlers]
    .sort((left, right) => right.trophies - left.trophies)
    .slice(0, 3);
  const [playerIconUrl, ...brawlerPortraitUrls] = await Promise.all([
    resolvePlayerIconUrl(profile.player.iconId),
    ...topBrawlers.map((brawler) =>
      resolveBrawlerPortraitUrl(brawler.name, { brawlerId: brawlerIds.get(brawler.name) ?? null }),
    ),
  ]);

  let assets: PlayerCardAssets = {
    playerIconUrl,
    brawlerPortraitUrls,
    badges: badgesFor(linkedAccounts, profile.player.tag),
  };
  let options: PlayerCardOptions = { mode: input.mode, brawlers: cardBrawlers, now };

  if (
    input.mode === 'season' ||
    input.mode === 'win_rate' ||
    input.mode === 'match_card' ||
    input.mode === 'last_matches'
  ) {
    const config = getBotConfig();
    const seasonWindow = {
      start: config.seasonStartIso ?? null,
      end: config.seasonEndIso ?? null,
    };
    let snapshots: readonly PlayerSnapshotPoint[] = [];
    let battles: readonly PlayerBattleRecord[] = [];
    let modeStats: readonly ModeWinStat[] = [];
    let historySummary: PlayerHistorySummary | null = null;

    // Stored history is guild-scoped. Without a guild we can only show the
    // official current trophy point, never cross-guild graph data.
    if (input.guildId !== null) {
      const history = await loadHistoryData(input.tag, input.guildId, 'all', now);
      const battleData = await loadBattleData(
        input.tag,
        input.guildId,
        now,
        seasonWindow,
        history.snapshots,
      );
      snapshots = history.snapshots;
      battles = battleData.battles;
      modeStats = battleData.modeStats;
      historySummary = history.summary;
    }

    options = {
      mode: input.mode,
      brawlers: cardBrawlers,
      now,
      seasonWindow,
      snapshots,
      battles,
      modeStats,
      history: historySummary,
    };
  } else if (input.mode === 'history') {
    const history = await loadHistoryData(input.tag, input.guildId, '30d', now);
    options = {
      mode: input.mode,
      brawlers: cardBrawlers,
      now,
      history: history.summary,
      snapshots: history.snapshots,
    };
  } else if (
    input.mode === 'brawler' ||
    input.mode === 'rank' ||
    input.mode === 'trophies' ||
    input.mode === 'highest'
  ) {
    const topName = topBrawlers[0]?.name;
    const detail = topName === undefined ? null : details.find((brawler) => brawler.name === topName) ?? null;
    options = {
      ...options,
      ...(input.mode === 'brawler' ? { brawlerDetail: detail } : {}),
    };
    assets = {
      ...assets,
      allBrawlerPortraitUrls: await resolveModePortraits(cardBrawlers, brawlerIds),
    };
  }

  // Official data is always loaded first above. BrawlTools is only a best-effort
  // image enhancement; any failure (including quota limits) keeps the old local
  // card as the final fallback.
  const brawlToolsOption = brawlToolsImageOptionForMode(input.mode);
  const brawlToolsImage =
    brawlToolsOption === null
      ? null
      : await createBrawlToolsClient().fetchPlayerImage(input.tag, brawlToolsOption);

  let image: Buffer;
  let imageCredit = '';
  if (brawlToolsImage !== null) {
    image = brawlToolsImage;
    imageCredit = ' • Image by BrawlTools';
  } else {
    image = await buildPlayerCardImage(profile, assets, options);
  }

  const clean = cleanTag(profile.player.tag);
  const fileName =
    input.mode === 'profile' ? `brawlhub-${clean}.png` : `brawlhub-${clean}-${input.mode}.png`;
  const label =
    input.mode === 'profile'
      ? 'Player card'
      : input.mode === 'season'
        ? 'Season progress'
        : `${input.mode.replaceAll('_', ' ')} card`;
  const selector = input.guildId === null ? null : meImageSelectRow(input.tag, input.userId, input.mode);

  return {
    kind: 'ok',
    payload: {
      content: `${label} for ${escapeMarkdown(profile.player.name)} (\`#${profile.player.tag}\`)${imageCredit}`,
      files: [new AttachmentBuilder(image, { name: fileName })],
      components: selector === null ? [] : [selector],
    },
  };
}

/** Post a public BrawlTools-style player image card for the resolved player. */
export async function handleMeImage(interaction: ChatInputCommandInteraction): Promise<void> {
  await interaction.deferReply();

  const rawMode = interaction.options.getString('mode', false);
  const mode = isMeImageMode(rawMode) ? rawMode : DEFAULT_ME_IMAGE_MODE;

  const resolved = await resolveMeTag(interaction, 'image');
  if (resolved.kind !== 'ok') {
    await interaction.editReply({
      content: meTagErrorMessage(resolved, 'image'),
      allowedMentions: { parse: [] },
    });
    return;
  }

  try {
    const built = await buildMeImageReply({
      guildId: interaction.guildId,
      userId: interaction.user.id,
      tag: resolved.tag,
      mode,
    });
    if (built.kind === 'lookup-failure') {
      await replyPlayerLookupFailure(interaction, built.failure);
      return;
    }
    // Remove the previous attachment before adding the freshly rendered PNG;
    // otherwise repeated dropdown clicks would stack images on one message.
    await interaction.editReply({
      ...built.payload,
      attachments: [],
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    logger.error('Failed to build /me image card', {
      error: error instanceof Error ? error.message : String(error),
    });
    await replyWithSafeError(interaction);
  }
}
