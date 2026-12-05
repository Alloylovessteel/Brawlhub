import { EMBED_COLORS } from '../discord/embed-style';
import {
  mdBold,
  mdCode,
  mdKeyValue,
  mdLabelLines,
  mdList,
  mdParagraphs,
  mdSection,
} from '../discord/embed-format';
import { EmbedBuilder } from 'discord.js';
import type { BotConfig, BotEmojiConfig } from '../config';
import {
  cleanTag,
  escapeMarkdown,
  formatClubLink,
  formatEmoji,
  formatInteger,
  formatPlayerLink,
} from '../discord/format';
import { paginate, type Page } from '../discord/pagination';
import { paginationFooter, periodSummary, sourceFooter } from '../discord/ux.js';
import { calculateAverage, calculateTrophyProgression, calculateTrophyRange, countRole } from './calculate';
import type {
  ClubLogPeriod,
  ClubLogView,
  ClubMemberDetailView,
  ClubPreviousMembersView,
  ClubSummary,
  ClubView,
  ClubMemberFilter,
  ClubMemberSort,
  ComparisonSide,
  ComparisonView,
  DetailedMember,
  HistoryPeriod,
  HistoryPoint,
  HistoryView,
  LeaderboardView,
  MemberDetail,
  MemberView,
  RosterMember,
  SyncedClubView,
  TrophyProgression,
} from './types';

export const CLUB_MEMBER_CAPACITY = 30;
const EMBED_COLOR = EMBED_COLORS.neutral;

const ROLE_LABELS: Readonly<Record<string, string>> = {
  notMember: 'Not a member',
  rookie: 'Rookie',
  member: 'Member',
  senior: 'Senior',
  vicePresident: 'Vice-President',
  president: 'President',
};

const HISTORY_LABELS: Readonly<Record<HistoryPeriod, string>> = {
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  '60d': 'Last 60 days',
  '90d': 'Last 90 days',
  all: 'All available history',
};

const CLUB_LOG_PERIOD_LABELS: Readonly<Record<ClubLogPeriod, string>> = {
  today: 'Today',
  week: 'This Week',
  season: 'This Season',
};

const CLUB_MEMBER_SORT_LABELS: Readonly<Record<ClubMemberSort, string>> = {
  trophies: 'Current trophies',
  highest: 'Highest trophies',
  'last-match': 'Last match',
  joined: 'Joined club',
  name: 'Name',
};

const CLUB_MEMBER_FILTER_LABELS: Readonly<Record<ClubMemberFilter, string>> = {
  ranked: 'Ranked',
  'ranked-all-time': 'Ranked all-time',
  'daily-push': 'Daily push',
  'weekly-push': 'Weekly push',
  'season-push': 'Season push',
  'joined-club': 'Joined club',
  'solo-wins': 'Solo wins',
  'duo-wins': 'Duo wins',
  'three-vs-three': '3vs3',
};

type EmbedConfig = Pick<
  BotConfig,
  'emojis' | 'playerProfileUrlTemplate' | 'clubProfileUrlTemplate' | 'seasonStartIso'
>;

function truncate(value: string, maximum: number): string {
  return value.length <= maximum ? value : `${value.slice(0, maximum - 1)}…`;
}

/** Keep every new embed inside Discord's 6,000-character total limit. */
export function fitEmbedToDiscordLimits(embed: EmbedBuilder): EmbedBuilder {
  const data = embed.toJSON();
  const fields = data.fields ?? [];
  if (fields.length === 0) return embed;

  const baseLength =
    (data.title?.length ?? 0) +
    (data.description?.length ?? 0) +
    (data.footer?.text.length ?? 0) +
    (data.author?.name?.length ?? 0);
  const measure = (nameLimit: number, valueLimit: number) =>
    baseLength +
    fields.reduce(
      (total, field) =>
        total + Math.min(field.name.length, nameLimit) + Math.min(field.value.length, valueLimit),
      0,
    );

  let nameLimit = 256;
  let valueLimit = 1024;
  while (measure(nameLimit, valueLimit) > 6000 && valueLimit > 32) {
    valueLimit = Math.max(32, valueLimit - 64);
  }
  while (measure(nameLimit, valueLimit) > 6000 && nameLimit > 64) {
    nameLimit = Math.max(64, nameLimit - 32);
  }

  embed.setFields(
    fields.map((field) => ({
      ...field,
      name: truncate(field.name, nameLimit),
      value: truncate(field.value, valueLimit),
    })),
  );
  return embed;
}

export function displayTag(tag: string): string {
  return `#${cleanTag(tag)}`;
}

function compactDecimal(value: number): string {
  return value.toFixed(1).replace(/\.0$/, '');
}

/** BrawlTools-style compact trophy amounts, e.g. 110.5k. */
export function formatCompact(value: number | null): string | null {
  if (value === null || !Number.isFinite(value)) return null;
  const absolute = Math.abs(value);
  if (absolute >= 1_000_000) return `${compactDecimal(value / 1_000_000)}m`;
  if (absolute >= 10_000) return `${compactDecimal(value / 1_000)}k`;
  return formatInteger(value);
}

export function clubEmojis(config: { readonly emojis: Partial<BotEmojiConfig> }) {
  const genericRank = formatEmoji(config.emojis.rank, 'rank') || '🔹';
  const tierEmojis: Readonly<Record<string, string>> = {
    MYTHIC: formatEmoji(config.emojis.rankMythic, 'mythic'),
    LEGENDARY: formatEmoji(config.emojis.rankLegendary, 'legendary'),
    MASTERS: formatEmoji(config.emojis.rankMasters, 'masters'),
    PRO: formatEmoji(config.emojis.rankPro, 'pro'),
  };

  return {
    crown: formatEmoji(config.emojis.president, 'president') || '👑',
    trophies: formatEmoji(config.emojis.trophies, 'trophies') || '🏆',
    trophyRange: formatEmoji(config.emojis.trophyRange, 'trophy_range') || '📈',
    ranked: formatEmoji(config.emojis.ranked, 'ranked') || '🎖️',
    rank: genericRank,
    /** Return the tier emoji for a rank label such as "Mythic II", else the generic rank emoji. */
    rankFor(label: string): string {
      const tier = label.trim().toUpperCase().split(/\s+/)[0] ?? '';
      return tierEmojis[tier] || genericRank;
    },
    megaPig: formatEmoji(config.emojis.megaPig, 'mega_pig') || '🐷',
    wins: formatEmoji(config.emojis.wins, 'wins') || '✅',
    required: formatEmoji(config.emojis.requiredTrophies, 'required_trophies') || '🔒',
    members: formatEmoji(config.emojis.members, 'members') || '👥',
    online: formatEmoji(config.emojis.online, 'online') || '🟢',
    sync: '🕒',
  };
}

function label(emoji: string, text: string): string {
  return `${emoji}${text}`;
}

function formatDelta(value: number): string {
  const formatted = formatInteger(value) ?? '0';
  return value > 0 ? `+${formatted}` : formatted;
}

/** Discord relative timestamp for a stored ISO value. */
export function formatSyncTime(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const milliseconds = Date.parse(value);
  if (Number.isNaN(milliseconds)) return null;
  return `<t:${Math.floor(milliseconds / 1000)}:R>`;
}

function president(roster: readonly RosterMember[]): RosterMember | null {
  return roster.find((member) => member.role === 'president' && member.name !== '') ?? null;
}

/** BrawlTools-style staff breakdown from the synced club roster. */
function staffLines(roster: readonly RosterMember[], config: EmbedConfig): string[] {
  const groups = [
    { role: 'president', label: 'President' },
    { role: 'vicePresident', label: 'Vice-Presidents' },
    { role: 'senior', label: 'Seniors' },
  ] as const;

  return groups.flatMap(({ role, label }) => {
    const members = roster.filter((member) => member.role === role && member.name !== '');
    if (members.length === 0) return [];
    const names = members.map((member) => {
      const link = formatPlayerLink(member.name, member.tag, config.playerProfileUrlTemplate);
      return `${link} (${formatInteger(member.trophies) ?? '—'})`;
    });
    return [mdKeyValue(label, names.join(', '))];
  });
}

function formatClubType(value: string | null): string | null {
  if (value === null) return null;
  const normalized = value.trim();
  if (normalized === '') return null;
  switch (normalized) {
    case 'open':
      return 'Open';
    case 'closed':
      return 'Closed';
    case 'inviteOnly':
      return 'Invite Only';
    default:
      return normalized
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .replace(/^./, (char) => char.toUpperCase());
  }
}

function progressionSummary(view: ClubView, config: EmbedConfig, now: Date): string | null {
  const progression = calculateTrophyProgression({
    snapshots: view.snapshots,
    currentTrophies: view.currentTrophies,
    currentAt: view.currentAt,
    now,
    seasonStartIso: config.seasonStartIso,
  });

  return periodSummary({
    today: progression.today === null ? null : formatDelta(progression.today),
    week: progression.week === null ? null : formatDelta(progression.week),
    season: progression.season === null ? null : formatDelta(progression.season),
  });
}

/** Build the detailed `/clubs details` embed. Static badge images are optional and best-effort. */
export function buildClubEmbed(
  view: ClubView,
  config: EmbedConfig,
  now: Date = new Date(),
  badgeUrl?: string | null,
): EmbedBuilder {
  const emoji = clubEmojis(config);

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(
      truncate(
        `${formatClubLink(view.club.name, view.club.tag, config.clubProfileUrlTemplate)} • ${displayTag(view.club.tag)}`,
        256,
      ),
    )
    .setTimestamp(now);

  if (view.badgeId !== null) {
    const thumbnail =
      badgeUrl === undefined
        ? `https://cdn.brawlify.com/club-badges/regular/${view.badgeId}.png`
        : badgeUrl;
    if (thumbnail !== null) embed.setThumbnail(thumbnail);
  }

  const total = formatInteger(view.currentTrophies);
  const range = view.rosterAvailable ? calculateTrophyRange(view.roster) : null;
  const average = view.rosterAvailable
    ? formatInteger(calculateAverage(view.roster.map((member) => member.trophies)))
    : null;
  const trophyParts: string[] = [];
  if (total !== null) trophyParts.push(`${emoji.trophies}${total}`);
  if (range !== null) {
    trophyParts.push(`${emoji.crown} Highest ${formatInteger(range.high) ?? '—'}`);
  }
  if (average !== null) trophyParts.push(`Avg ${emoji.trophies}${average}`);
  if (trophyParts.length > 0) {
    embed.addFields({
      name: 'Trophies',
      value: truncate(mdList(trophyParts), 1024),
      inline: true,
    });
  }

  if (range !== null) {
    embed.addFields({
      name: 'Trophy Range',
      value: truncate(
        `${emoji.trophyRange}${formatInteger(range.low) ?? '—'} - ${formatInteger(range.high) ?? '—'}`,
        1024,
      ),
      inline: true,
    });
  }

  const leader = view.rosterAvailable ? president(view.roster) : null;
  if (leader !== null) {
    embed.addFields({
      name: 'President',
      value: truncate(
        `${emoji.crown} ${formatPlayerLink(leader.name, leader.tag, config.playerProfileUrlTemplate)} (${mdCode(displayTag(leader.tag))})`,
        1024,
      ),
      inline: true,
    });
  }

  const required = formatInteger(view.requiredTrophies);
  if (required !== null) {
    embed.addFields({
      name: 'Required Trophies',
      value: truncate(`${emoji.required} ${required}`, 1024),
      inline: true,
    });
  }

  const type = formatClubType(view.type);
  if (type !== null) {
    embed.addFields({
      name: 'Type',
      value: truncate(mdCode(type), 1024),
      inline: true,
    });
  }

  if (view.rosterAvailable) {
    const lines = [`${emoji.members}${view.roster.length}/${CLUB_MEMBER_CAPACITY}`];
    const vicePresidents = countRole(view.roster, 'vicePresident');
    const seniors = countRole(view.roster, 'senior');
    if (vicePresidents !== null) lines.push(`${emoji.members}${mdBold('Vice-Presidents')} ${vicePresidents}`);
    if (seniors !== null) lines.push(`${emoji.members}${mdBold('Seniors')} ${seniors}`);
    embed.addFields({ name: 'Members', value: truncate(mdList(lines), 1024), inline: true });

    const staff = staffLines(view.roster, config);
    if (staff.length > 0) {
      embed.addFields({ name: 'Club Staff', value: truncate(staff.join('\n'), 1024) });
    }
  }

  const activity = view.matchActivity;
  if (activity !== null && (activity.today !== null || activity.week !== null || activity.season !== null)) {
    const summary = periodSummary({
      today: activity.today === null ? null : formatInteger(activity.today),
      week: activity.week === null ? null : formatInteger(activity.week),
      season: activity.season === null ? null : formatInteger(activity.season),
    });
    if (summary !== null) {
      const matchesEmoji = formatEmoji(config.emojis.matches, 'matches');
      const lastBattle = formatSyncTime(activity.lastBattleAt);
      const lines = [`${matchesEmoji} ${summary}`.trim()];
      if (lastBattle !== null) lines.push(mdKeyValue('Last battle', lastBattle));
      embed.addFields({
        name: 'Average Matches Played',
        value: truncate(lines.join('\n'), 1024),
      });
    }
  } else if (activity?.lastBattleAt) {
    const lastBattle = formatSyncTime(activity.lastBattleAt);
    if (lastBattle !== null) {
      embed.addFields({
        name: 'Last Activity',
        value: truncate(mdKeyValue('Last battle', lastBattle), 1024),
      });
    }
  }

  const progression = progressionSummary(view, config, now);
  if (progression !== null) {
    embed.addFields({
      name: 'Trophy Progression',
      value: truncate(progression, 1024),
    });
  }

  const megaPig = view.megaPigEstimate;
  if (megaPig !== null && megaPig.sampleSize > 0) {
    const lines = [
      `${emoji.megaPig} ${mdKeyValue('Matches', formatInteger(megaPig.matches) ?? '—')}`,
      `${emoji.wins} ${mdKeyValue('Wins', formatInteger(megaPig.wins) ?? '—')}`,
      mdKeyValue('Trophy Δ', formatDelta(megaPig.trophyChange)),
    ];
    embed.addFields({
      name: 'Mega Pig (estimated)',
      value: truncate(mdList(lines), 1024),
    });
  }

  const description = view.description?.trim();
  if (description !== undefined && description !== '') {
    embed.addFields({
      name: 'Description',
      value: truncate(escapeMarkdown(description), 1024),
    });
  }

  embed.setFooter({
    text: truncate(
      sourceFooter(view.liveStatus === 'live' ? 'live' : 'stored', formatSyncTime(view.latestSyncAt)),
      2048,
    ),
  });

  return fitEmbedToDiscordLimits(embed);
}

/** Build a BrawlTools-style, paginated `/clubs` embed from stored official data. */
export function buildClubsPageEmbed(
  summaries: readonly ClubSummary[],
  page: Page<ClubSummary>,
  config?: EmbedConfig,
): EmbedBuilder {
  const emoji = clubEmojis(config ?? { emojis: {} });
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle('Club Overview')
    .setFooter({
      text: [
        `Page ${page.page} / ${page.pageCount} • Showing ${page.start}–${page.end} of ${page.total}`,
        'Global rank, region and live online status are not exposed by the Brawl Stars API.',
      ].join(' • '),
    });

  if (page.items.length === 0) {
    embed.setDescription('No clubs are registered with BrawlHub yet.');
    return embed;
  }

  page.items.forEach((summary) => {
    const leader = summary.leader ?? null;
    const trophyRange = summary.trophyRange ?? null;
    const rankedRange = summary.rankedRange ?? null;
    const mega = summary.megaPigEstimate ?? null;
    const active = summary.activeMembers24h ?? null;
    const leaderText =
      leader === null
        ? `${emoji.crown} —`
        : `${emoji.crown} ${formatPlayerLink(leader.name, leader.tag, config?.playerProfileUrlTemplate)}`;

    const lines = [
      leaderText,
      `${emoji.trophies}${formatInteger(summary.totalTrophies) ?? '—'}`,
    ];

    if (trophyRange !== null) {
      const low = formatCompact(trophyRange.low);
      const high = formatCompact(trophyRange.high);
      if (low !== null && high !== null) lines.push(`${emoji.trophyRange}${low}-${high}`);
    }

    if (rankedRange !== null) {
      const low = mdCode(rankedRange.low);
      const high = mdCode(rankedRange.high);
      const ranks =
        rankedRange.low === rankedRange.high
          ? `${emoji.rankFor(rankedRange.low)}${low}`
          : `${emoji.rankFor(rankedRange.low)}${low} - ${emoji.rankFor(rankedRange.high)}${high}`;
      lines.push(`${emoji.ranked} ${ranks}`);
    }

    if (mega !== null && mega.sampleSize > 0) {
      lines.push(`${emoji.megaPig} ${emoji.wins}${mega.wins}/${mega.matches} (est.)`);
    } else if (mega !== null) {
      lines.push(`${emoji.megaPig} No stored Mega Pig data`);
    }

    const required = formatInteger(summary.club.requiredTrophies);
    if (required !== null) lines.push(`${emoji.required} ${mdKeyValue('Req', required)}`);

    const members = formatInteger(summary.memberCount);
    const memberLine = `${emoji.members}${members ?? '—'}/${CLUB_MEMBER_CAPACITY}`;
    lines.push(active === null ? memberLine : `${memberLine} • ${emoji.online}${active} active 24h`);

    const syncedAt = formatSyncTime(summary.latestSyncAt);
    if (syncedAt !== null) lines.push(`${emoji.sync} ${mdBold('Synced')} ${syncedAt}`);

    embed.addFields({
      name: truncate(
        `${formatClubLink(summary.club.name, summary.club.tag, config?.clubProfileUrlTemplate)} • ${displayTag(summary.club.tag)}`,
        256,
      ),
      value: truncate(mdList(lines), 1024),
    });
  });

  return fitEmbedToDiscordLimits(embed);
}

export function paginateClubs(
  summaries: readonly ClubSummary[],
  page: number,
  pageSize = 5,
): Page<ClubSummary> {
  return paginate(summaries, page, pageSize);
}

/** Discord absolute timestamp for a stored ISO value. */
export function formatAbsoluteTime(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const milliseconds = Date.parse(value);
  if (Number.isNaN(milliseconds)) return null;
  return `<t:${Math.floor(milliseconds / 1000)}:f>`;
}

function formatProgressionLines(
  progression: TrophyProgression | null,
  prefix: string,
): string[] {
  if (progression === null) return [];
  const lines: string[] = [];
  if (progression.today !== null) lines.push(`${prefix}Today: ${formatDelta(progression.today)}`);
  if (progression.week !== null) lines.push(`${prefix}Week: ${formatDelta(progression.week)}`);
  if (progression.season !== null) lines.push(`${prefix}Season: ${formatDelta(progression.season)}`);
  return lines.map((line) => mdLabelLines([line]));
}

function memberName(member: RosterMember, config: EmbedConfig): string {
  const name = member.name === '' ? `#${cleanTag(member.tag)}` : member.name;
  return formatPlayerLink(name, member.tag, config.playerProfileUrlTemplate);
}

/** Build a page of the latest synchronised club roster. */
export function buildClubMembersPageEmbed(
  view: MemberView,
  page: Page<MemberDetail>,
  config: EmbedConfig,
): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(truncate(`${escapeMarkdown(view.club.name)} • ${displayTag(view.club.tag)} — Members`, 256))
    .setFooter({ text: truncate(paginationFooter(page, 'Roster'), 2048) });

  const sync = formatSyncTime(view.latestSnapshot?.capturedAt ?? view.latestSyncAt);
  embed.setDescription(
    truncate(
      [
        mdKeyValue('Current roster', `${view.members.length} / ${CLUB_MEMBER_CAPACITY}`),
        sync === null ? null : `${mdBold('Latest snapshot')} ${sync}`,
      ]
        .filter((part): part is string => part !== null)
        .join(' • '),
      2048,
    ),
  );

  if (page.items.length === 0) {
    embed.addFields({
      name: 'Roster',
      value: view.members.length === 0
        ? 'No members are stored for this club.'
        : 'No members on this page.',
    });
    return fitEmbedToDiscordLimits(embed);
  }

  page.items.forEach((member, index) => {
    const lines = [mdKeyValue('Tag', mdCode(displayTag(member.tag)))];
    const current = formatInteger(member.trophies);
    const highest = formatInteger(member.highestTrophies);
    const role = member.role === null ? null : ROLE_LABELS[member.role];
    if (current !== null) lines.push(mdKeyValue('Current trophies', current));
    if (highest !== null) lines.push(mdKeyValue('Highest trophies', highest));
    if (role !== undefined) lines.push(mdKeyValue('Role', String(role)));

    embed.addFields({
      name: truncate(`${page.start + index}. ${memberName(member, config)}`, 256),
      value: truncate(lines.join('\n'), 1024),
    });
  });

  return fitEmbedToDiscordLimits(embed);
}

/** BrawlTools-style staff breakdown from the latest stored roster. */
export function buildClubStaffEmbed(view: SyncedClubView, config: EmbedConfig): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(
      truncate(`${escapeMarkdown(view.club.name)} • ${displayTag(view.club.tag)} — Staff`, 256),
    )
    .setDescription('Club leadership from the latest stored official roster.');

  const lines = staffLines(view.roster, config);
  embed.addFields({
    name: 'Staff',
    value: truncate(
      lines.length === 0 ? 'No staff roles are stored for this club.' : mdList(lines),
      1024,
    ),
  });

  const sync = formatSyncTime(view.latestSnapshot?.capturedAt ?? view.latestSyncAt);
  embed.setFooter({
    text: truncate(
      `Stored official roster data${sync === null ? '' : ` • Snapshot ${sync}`}`,
      2048,
    ),
  });

  return fitEmbedToDiscordLimits(embed);
}

/** Build a sorted, filterable member-details page from stored data only. */
export function buildClubMemberDetailsPageEmbed(
  view: ClubMemberDetailView,
  page: Page<DetailedMember>,
  config: EmbedConfig,
): EmbedBuilder {
  const emoji = clubEmojis(config);
  const footer = [
    paginationFooter(page, 'Member details'),
    `Sorted by ${CLUB_MEMBER_SORT_LABELS[view.sort]}`,
    view.filter === null ? null : `Filter: ${CLUB_MEMBER_FILTER_LABELS[view.filter]}`,
  ].filter((line): line is string => line !== null);
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(
      truncate(
        `${escapeMarkdown(view.club.name)} • ${displayTag(view.club.tag)} — Member Details`,
        256,
      ),
    )
    .setFooter({ text: truncate(footer.join(' • '), 2048) });

  const sync = formatSyncTime(view.latestSnapshot?.capturedAt ?? view.latestSyncAt);
  embed.setDescription(
    truncate(
      [
        `${view.members.length} matching member${view.members.length === 1 ? '' : 's'}`,
        view.search === null ? null : mdKeyValue('Search', view.search),
        sync === null ? null : `${mdBold('Snapshot')} ${sync}`,
      ]
        .filter((line): line is string => line !== null)
        .join(' • '),
      2048,
    ),
  );

  if (page.items.length === 0) {
    embed.addFields({
      name: 'Member details',
      value:
        view.members.length === 0
          ? 'No stored members match this filter.'
          : 'No members on this page.',
    });
    return fitEmbedToDiscordLimits(embed);
  }

  page.items.forEach((member, index) => {
    const lines = [
      mdKeyValue('Tag', mdCode(displayTag(member.tag))),
      `${mdKeyValue('Trophies', formatInteger(member.trophies) ?? '—')} • ${mdKeyValue('Highest', formatInteger(member.highestTrophies) ?? '—')}`,
    ];
    const role = member.role === null ? undefined : ROLE_LABELS[member.role];
    if (role !== undefined) lines.push(mdKeyValue('Role', role));
    if (member.rankedRankName !== null) {
      lines.push(
        mdKeyValue('Ranked', `${emoji.rankFor(member.rankedRankName)} ${mdCode(member.rankedRankName)}`),
      );
    }
    if (member.highestAllTimeRankedRankName !== null) {
      lines.push(
        mdKeyValue(
          'All-time',
          `${emoji.rankFor(member.highestAllTimeRankedRankName)} ${mdCode(member.highestAllTimeRankedRankName)}`,
        ),
      );
    }
    if (member.soloVictories !== null) lines.push(mdKeyValue('Solo wins', formatInteger(member.soloVictories) ?? '—'));
    if (member.duoVictories !== null) lines.push(mdKeyValue('Duo wins', formatInteger(member.duoVictories) ?? '—'));
    if (member.threeVsThreeVictories !== null) {
      lines.push(mdKeyValue('3vs3 wins', formatInteger(member.threeVsThreeVictories) ?? '—'));
    }
    if (member.joinedAt !== null) {
      lines.push(mdKeyValue('Joined', formatSyncTime(member.joinedAt) ?? 'null'));
    }
    if (member.lastBattleAt !== null) {
      lines.push(mdKeyValue('Last match', formatSyncTime(member.lastBattleAt) ?? 'null'));
    }
    if (member.verified) lines.push('Verified account');
    lines.push(...formatProgressionLines(member.progression, 'Push '));

    embed.addFields({
      name: truncate(`${page.start + index}. ${memberName(member, config)}`, 256),
      value: truncate(lines.join('\n'), 1024),
    });
  });

  return fitEmbedToDiscordLimits(embed);
}

/** Build the previous-member view from closed, guild-scoped memberships. */
export function buildClubPreviousMembersEmbed(
  view: ClubPreviousMembersView,
  config: EmbedConfig,
): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(
      truncate(
        `${escapeMarkdown(view.club.name)} • ${displayTag(view.club.tag)} — Previous Members`,
        256,
      ),
    )
    .setDescription(
      truncate(
        `Up to ${view.previous.length} most recently recorded departures from stored membership history.`,
        2048,
      ),
    )
    .setFooter({
      text: truncate(
        'Trophies are current stored values, not trophies at the time of leaving.',
        2048,
      ),
    });

  if (view.previous.length === 0) {
    embed.addFields({
      name: 'Previous members',
      value: 'No closed memberships are stored for this club.',
    });
    return fitEmbedToDiscordLimits(embed);
  }

  view.previous.forEach((member, index) => {
    const lines = [mdKeyValue('Tag', mdCode(displayTag(member.tag)))];
    if (member.trophies !== null) lines.push(mdKeyValue('Trophies', formatInteger(member.trophies) ?? '—'));
    if (member.role !== null) lines.push(mdKeyValue('Role', ROLE_LABELS[member.role] ?? member.role));
    if (member.leftAt !== null) {
      lines.push(mdKeyValue('Left', formatSyncTime(member.leftAt) ?? 'null'));
    }
    const name = member.name === '' ? `#${cleanTag(member.tag)}` : member.name;
    embed.addFields({
      name: truncate(
        `${index + 1}. ${formatPlayerLink(name, member.tag, config.playerProfileUrlTemplate)}`,
        256,
      ),
      value: truncate(lines.join('\n'), 1024),
    });
  });

  return fitEmbedToDiscordLimits(embed);
}

/** Build a page of the club trophy leaderboard. */
export function buildLeaderboardPageEmbed(
  view: LeaderboardView,
  page: Page<LeaderboardView['entries'][number]>,
  config: EmbedConfig,
): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(
      truncate(`${escapeMarkdown(view.club.name)} • ${displayTag(view.club.tag)} — Trophy Leaderboard`, 256),
    )
    .setFooter({ text: truncate(paginationFooter(page, 'Leaderboard'), 2048) });

  const snapshotAt = formatAbsoluteTime(view.latestSnapshot?.capturedAt);
  embed.setDescription(
    truncate(
      [
        `${view.entries.length} ranked member${view.entries.length === 1 ? '' : 's'}`,
        snapshotAt === null ? null : `${mdBold('Snapshot')} ${snapshotAt}`,
      ]
        .filter((part): part is string => part !== null)
        .join(' • '),
      2048,
    ),
  );

  if (page.items.length === 0) {
    embed.addFields({
      name: 'Leaderboard',
      value: 'No members have valid stored trophy data for this club.',
    });
    return fitEmbedToDiscordLimits(embed);
  }

  page.items.forEach((entry) => {
    const lines = [mdKeyValue('Current trophies', formatInteger(entry.trophies) ?? '—')];
    lines.push(...formatProgressionLines(entry.progression, 'Historical '));
    embed.addFields({
      name: truncate(
        `#${entry.rank} ${memberName(entry, config)} • ${displayTag(entry.tag)}`,
        256,
      ),
      value: truncate(lines.join('\n'), 1024),
    });
  });

  return fitEmbedToDiscordLimits(embed);
}

function historyPointValue(point: HistoryPoint): string {
  const parts: string[] = [];
  const trophies = formatInteger(point.trophies);
  const average = formatInteger(point.averageTrophies);
  const members = formatInteger(point.memberCount);
  if (trophies !== null) parts.push(`${mdBold('Trophies')} ${trophies}`);
  if (average !== null) parts.push(`${mdBold('Average')} ${average}`);
  if (members !== null) parts.push(`${mdBold('Members')} ${members}`);
  return parts.length === 0 ? 'Snapshot contains no stored values.' : parts.join(' • ');
}

function addHistoryChangeField(
  embed: EmbedBuilder,
  name: string,
  value: number | null,
  suffix: string,
): void {
  const formatted = formatInteger(value);
  if (formatted !== null) {
    embed.addFields({ name, value: mdKeyValue(suffix, formatDelta(value ?? 0)) });
  }
}

/** Build a paginated club history embed with stored snapshots and changes. */
export function buildHistoryPageEmbed(
  view: HistoryView,
  page: Page<HistoryPoint>,
  config: EmbedConfig,
): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(
      truncate(`${escapeMarkdown(view.club.name)} • ${displayTag(view.club.tag)} — History`, 256),
    )
    .setFooter({ text: truncate(paginationFooter(page, HISTORY_LABELS[view.period]), 2048) });

  const latest = formatAbsoluteTime(view.latestSnapshotAt);
  embed.setDescription(truncate(mdKeyValue('Latest stored snapshot', latest ?? 'none yet'), 2048));

  const rangeStart = formatAbsoluteTime(view.rangeStart);
  const rangeEnd = formatAbsoluteTime(view.rangeEnd);
  embed.addFields({
    name: 'Stored Snapshots',
    value:
      rangeStart === null || rangeEnd === null
        ? 'No stored snapshots in this period yet.'
        : mdParagraphs(
            `${view.points.length} stored snapshot${view.points.length === 1 ? '' : 's'}`,
            mdKeyValue('Coverage', `${rangeStart} → ${rangeEnd}`),
          ),
  });

  const change = view.change;
  if (change === null) {
    embed.addFields({
      name: 'Changes',
      value:
        view.points.length === 0
          ? 'No stored snapshots to compare.'
          : 'At least two stored snapshots are required to calculate changes.',
    });
  } else {
    addHistoryChangeField(embed, 'Club Trophies', change.trophies, 'Change from first snapshot');
    addHistoryChangeField(embed, 'Average Member Trophies', change.averageTrophies, 'Change from first snapshot');
    addHistoryChangeField(embed, 'Member Count', change.memberCount, 'Change from first snapshot');
  }

  const progression = formatProgressionLines(view.progression, '');
  if (progression.length > 0) {
    embed.addFields({
      name: 'Trophy Progression',
      value: truncate(progression.join('\n'), 1024),
    });
  }

  if (page.items.length === 0) {
    embed.addFields({ name: 'Snapshots', value: 'No stored snapshots in this period.' });
  } else {
    page.items.forEach((point) => {
      embed.addFields({
        name: truncate(formatAbsoluteTime(point.capturedAt) ?? point.capturedAt, 256),
        value: truncate(historyPointValue(point), 1024),
      });
    });
  }

  if (view.membershipChanges.length > 0 && page.page === 1) {
    const lines = view.membershipChanges.slice(0, 5).map((change) => {
      const name =
        change.playerName === null
          ? (change.playerTag === null ? 'A player' : mdCode(displayTag(change.playerTag)))
          : formatPlayerLink(change.playerName, change.playerTag ?? '', config.playerProfileUrlTemplate);
      const action =
        change.eventType === 'join' ? 'joined' : change.eventType === 'leave' ? 'left' : 'transferred';
      const detectedAt = formatSyncTime(change.detectedAt);
      return `${name} ${action}${detectedAt === null ? '' : ` (detected ${detectedAt})`}`;
    });
    embed.addFields({
      name: 'Membership Changes',
      value: truncate(mdList(lines), 1024),
    });
  }

  return fitEmbedToDiscordLimits(embed);
}

function comparisonSideName(side: ComparisonSide): string {
  return `${escapeMarkdown(side.club.name)} (${mdCode(`#${cleanTag(side.club.tag)}`)})`;
}

function addComparisonMetric(
  embed: EmbedBuilder,
  view: ComparisonView,
  name: string,
  firstValue: number | null,
  secondValue: number | null,
  formatter: (value: number) => string,
): void {
  const firstText = formatter(firstValue ?? 0);
  const secondText = formatter(secondValue ?? 0);
  if (firstValue === null || secondValue === null) return;

  const lines = [
    mdKeyValue(comparisonSideName(view.first), firstText),
    mdKeyValue(comparisonSideName(view.second), secondText),
  ];
  if (firstValue > secondValue) {
    lines.push(mdKeyValue('Leader', comparisonSideName(view.first)));
  } else if (secondValue > firstValue) {
    lines.push(mdKeyValue('Leader', comparisonSideName(view.second)));
  } else {
    lines.push(mdKeyValue('Leader', 'Tied'));
  }

  embed.addFields({ name, value: truncate(lines.join('\n'), 1024) });
}

/** Build the two-club comparison embed from aligned or clearly marked data. */
export function buildCompareEmbed(view: ComparisonView, config: EmbedConfig): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle('Club Comparison')
    .setDescription(
      view.aligned
        ? `Both clubs are compared from the same completed sync: ${formatAbsoluteTime(view.first.snapshotAt) ?? 'unknown time'}`
        : 'These clubs are compared from different completed sync times; compare with care.',
    );

  addComparisonMetric(embed, view, 'Total Trophies', view.first.trophies, view.second.trophies, (value) => formatInteger(value) ?? '0');
  addComparisonMetric(embed, view, 'Average Member Trophies', view.first.averageTrophies, view.second.averageTrophies, (value) => formatInteger(value) ?? '0');
  addComparisonMetric(embed, view, 'Member Count', view.first.memberCount, view.second.memberCount, (value) => `${value} / ${CLUB_MEMBER_CAPACITY}`);
  addComparisonMetric(embed, view, 'Highest Member Trophies', view.first.highestTrophies, view.second.highestTrophies, (value) => formatInteger(value) ?? '0');
  addComparisonMetric(embed, view, 'Lowest Member Trophies', view.first.lowestTrophies, view.second.lowestTrophies, (value) => formatInteger(value) ?? '0');

  const windows: ReadonlyArray<{ readonly key: keyof TrophyProgression; readonly name: string }> = [
    { key: 'today', name: 'Trophy Progression · Today' },
    { key: 'week', name: 'Trophy Progression · Week' },
    { key: 'season', name: 'Trophy Progression · Season' },
  ];
  for (const window of windows) {
    addComparisonMetric(
      embed,
      view,
      window.name,
      view.first.progression?.[window.key] ?? null,
      view.second.progression?.[window.key] ?? null,
      (value) => formatDelta(value),
    );
  }

  const syncLines = [
    mdKeyValue(comparisonSideName(view.first), formatSyncTime(view.first.latestSyncAt) ?? 'not yet synced'),
    mdKeyValue(comparisonSideName(view.second), formatSyncTime(view.second.latestSyncAt) ?? 'not yet synced'),
  ];
  embed.addFields({
    name: 'Latest Successful Sync',
    value: truncate(syncLines.join('\n'), 1024),
  });

  const firstSnapshot = formatAbsoluteTime(view.first.snapshotAt);
  const secondSnapshot = formatAbsoluteTime(view.second.snapshotAt);
  embed.addFields({
    name: 'Snapshot Times',
    value: truncate(
      [
        mdKeyValue(comparisonSideName(view.first), firstSnapshot ?? 'club row only'),
        mdKeyValue(comparisonSideName(view.second), secondSnapshot ?? 'club row only'),
        view.aligned ? 'Aligned to the same completed sync.' : 'Different snapshot times.',
      ].join('\n'),
      1024,
    ),
  });

  embed.setFooter({
    text: truncate(
      view.aligned
        ? 'Source: matching completed sync'
        : 'Source: latest available completed sync per club',
      2048,
    ),
  });

  return fitEmbedToDiscordLimits(embed);
}

/** Build a paginated club trophy-change log for a daily/weekly period. */
export function buildClubLogPageEmbed(
  view: ClubLogView,
  page: Page<ClubLogView['rows'][number]>,
  config: EmbedConfig,
): EmbedBuilder {
  const trophy = formatEmoji(config.emojis.trophies, 'trophies');
  const periodLabel = CLUB_LOG_PERIOD_LABELS[view.period];
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(
      truncate(
        `${escapeMarkdown(view.club.name)} • ${displayTag(view.club.tag)} — Club Log`,
        256,
      ),
    )
    .setFooter({ text: truncate(paginationFooter(page, periodLabel), 2048) });

  const snapshotAt = formatAbsoluteTime(view.latestSnapshotAt);
  const syncAt = formatSyncTime(view.latestSyncAt);
  const meta: string[] = [`Trophy Progression • ${periodLabel}`];
  if (snapshotAt !== null) meta.push(`${mdBold('Snapshot')} ${snapshotAt}`);
  if (syncAt !== null) meta.push(`${mdBold('Synced')} ${syncAt}`);
  if (view.unavailable > 0) {
    meta.push(
      `${view.unavailable} member${view.unavailable === 1 ? '' : 's'} shown as 0 (no stored baseline)`,
    );
  }
  embed.setDescription(truncate(meta.join(' • '), 2048));

  if (page.items.length === 0) {
    embed.addFields({
      name: 'Trophy Progression',
      value:
        view.rows.length === 0
          ? mdSection(
              'No stored progression',
              mdParagraphs(
                'No stored trophy progression is available for this period yet.',
                'At least one completed sync snapshot at or before the period boundary is required.',
              ),
            )
          : 'No members on this page.',
    });
    return fitEmbedToDiscordLimits(embed);
  }

  const lines = page.items.map((row) => {
    const name = memberName(row.member, config);
    return `${row.rank}. ${name} ${trophy}${formatDelta(row.change)}`;
  });

  embed.addFields({
    name: `${periodLabel} Trophy Change`,
    value: truncate(lines.join('\n'), 1024),
  });

  return fitEmbedToDiscordLimits(embed);
}
