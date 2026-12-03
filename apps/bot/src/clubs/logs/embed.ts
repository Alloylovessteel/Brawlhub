import { EMBED_COLORS } from '../../discord/embed-style';
import { mdCode, mdParagraphs } from '../../discord/embed-format';
import { EmbedBuilder, type APIEmbed } from 'discord.js';
import { CLUB_CAPACITY } from '../../reports/types';
import { getBotConfig } from '../../config';
import { clubEmojis, fitEmbedToDiscordLimits } from '../embed';
import { cleanTag } from '../../discord/format';
import { CLUB_LOG_PERIOD_LABELS } from './page-view';
import type { ClubLogConfig, ClubLogCapacityState, ClubLogEvent } from './types';
import type { ClubLogView } from '../types';
import type { ClubLogDigestBoundary } from './digest';

const EMBED_COLOR = EMBED_COLORS.neutral;
const MAX_FIELDS = 25;
const STORED_HISTORY_NOTE = 'From stored BrawlHub sync history • not live';

const KIND_LABELS: Readonly<Record<ClubLogEvent['kind'], string>> = {
  membership: 'Membership',
  role: 'Role updated',
  capacity: 'Capacity',
};

function truncate(value: string, maximum: number): string {
  return value.length <= maximum ? value : `${value.slice(0, maximum - 1)}…`;
}

function discordTimestamp(value: string): string {
  const milliseconds = Date.parse(value);
  if (Number.isNaN(milliseconds)) return 'unknown time';
  return `<t:${Math.floor(milliseconds / 1000)}:f>`;
}

/** Summary of this guild's configured club log subscriptions. */
export function buildClubLogsConfigEmbed(input: {
  readonly guildId: string;
  readonly logs: readonly ClubLogConfig[];
  readonly notice?: string | null;
}): EmbedBuilder {
  const emojis = clubEmojis(getBotConfig());
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(`${emojis.members} Club change logs`)
    .setDescription(
      input.logs.length === 0
        ? `No club logs are configured for this server (${mdCode(input.guildId)}).`
        : `Club logs configured for this server (${mdCode(input.guildId)}):`,
    );

  if (input.notice !== undefined && input.notice !== null && input.notice.trim() !== '') {
    embed.addFields({ name: 'Update', value: truncate(input.notice, 1024) });
  }

  const shown = input.logs.length > MAX_FIELDS ? MAX_FIELDS - 1 : MAX_FIELDS;
  for (const log of input.logs.slice(0, shown)) {
    const periodLabels = (log.periods.length > 0 ? log.periods : (['today'] as const))
      .map((period) => mdCode(CLUB_LOG_PERIOD_LABELS[period]))
      .join(', ');
    embed.addFields({
      name: truncate(`${log.clubName} (#${cleanTag(log.clubTag)})`, 256),
      value: truncate(`<#${log.channelId}> • ${periodLabels}`, 1024),
    });
  }
  if (input.logs.length > MAX_FIELDS) {
    embed.addFields({
      name: 'Additional logs',
      value: `${input.logs.length - shown} more log(s) are configured in this server.`,
    });
  }

  embed.setFooter({ text: STORED_HISTORY_NOTE });
  return fitEmbedToDiscordLimits(embed);
}

/** Factual change log embed built only from stored sync-history events. */
export function buildClubLogEventEmbed(input: {
  readonly log: ClubLogConfig;
  readonly events: readonly ClubLogEvent[];
  readonly now: Date;
}): EmbedBuilder {
  const emojis = clubEmojis(getBotConfig());
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(`#${cleanTag(input.log.clubTag)} club log`)
    .setDescription(
      `${emojis.sync} ${input.log.clubName} — ${input.events.length} stored change(s) since this log was configured.`,
    )
    .setTimestamp(input.now)
    .setFooter({ text: STORED_HISTORY_NOTE });

  if (input.events.length === 0) {
    embed.addFields({ name: 'Changes', value: 'No new stored changes.' });
    return fitEmbedToDiscordLimits(embed);
  }

  for (const event of input.events.slice(0, MAX_FIELDS)) {
    const timestamp = discordTimestamp(event.detectedAt);
    embed.addFields({
      name: truncate(`${KIND_LABELS[event.kind]} • ${timestamp}`, 256),
      value: truncate(mdParagraphs(event.description, timestamp), 1024),
    });
  }
  return fitEmbedToDiscordLimits(embed);
}

/**
 * Scheduled-post embeds. Stored official data stays the source of truth;
 * optional BrawlTools history only fills rows the local history cannot prove.
 * No image is generated or credited for these messages.
 *
 * Discord caps embeds at 25 fields, 1024 characters per field and 6000
 * characters total, so long rosters and event lists are split into fields.
 */
const SCHEDULED_EVENT_LIMIT = 20;
const SCHEDULED_ROW_LIMIT = 30;
const SCHEDULED_FIELD_LIMIT = 1000;
/** Leave headroom for title, description, footer and the fixed summary fields. */
const SCHEDULED_TOTAL_LIMIT = 5600;

function scheduledText(value: string, maximum: number, fallback = '—'): string {
  const sanitized = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/<[@#&](?:!?\d+|everyone|here)>/gi, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (sanitized === '') return fallback;
  const characters = Array.from(sanitized);
  return characters.length <= maximum ? sanitized : `${characters.slice(0, maximum - 1).join('')}…`;
}

function scheduledInteger(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(value)
    ? '—'
    : Math.trunc(value).toLocaleString('en-US');
}

function scheduledDelta(value: number): string {
  const formatted = Math.abs(value).toLocaleString('en-US');
  if (value > 0) return `+${formatted}`;
  if (value < 0) return `−${formatted}`;
  return formatted;
}

function scheduledTime(value: string): string {
  const milliseconds = Date.parse(value);
  if (Number.isNaN(milliseconds)) return 'Time unknown';
  return new Intl.DateTimeFormat('en-GB', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
  }).format(milliseconds);
}

function scheduledCapacity(capacity: ClubLogCapacityState | null): string {
  if (capacity === null) return '—';
  const count = Math.max(0, Math.trunc(capacity.memberCount));
  return capacity.isFull || count >= CLUB_CAPACITY
    ? `${CLUB_CAPACITY}/${CLUB_CAPACITY} full`
    : `${count}/${CLUB_CAPACITY} open`;
}

/** Split long lines into fields that stay inside Discord's embed limits. */
function scheduledLineFields(lines: readonly string[], baseName: string): NonNullable<APIEmbed['fields']> {
  const fields: NonNullable<APIEmbed['fields']> = [];
  let name = baseName;
  let value = '';
  let totalPushed = 0;
  for (const line of lines) {
    const candidate = value === '' ? line : `${value}\n${line}`;
    if (
      candidate.length > SCHEDULED_FIELD_LIMIT ||
      totalPushed + candidate.length > SCHEDULED_TOTAL_LIMIT ||
      fields.length >= MAX_FIELDS
    ) {
      if (value !== '') {
        fields.push({ name, value });
        totalPushed += value.length;
      }
      if (fields.length >= MAX_FIELDS) break;
      name = `${baseName} (cont.)`;
      value = line.slice(0, SCHEDULED_FIELD_LIMIT);
    } else {
      value = candidate;
    }
  }
  if (value !== '' && fields.length < MAX_FIELDS) fields.push({ name, value });
  return fields;
}

/** Scheduled Members & Roles post: one embed, no PNG attachment. */
export function buildScheduledClubLogEventEmbed(
  club: { readonly name: string; readonly tag: string },
  events: readonly ClubLogEvent[],
  storedCapacity?: ClubLogCapacityState | null,
): APIEmbed {
  const changes = events.slice(0, SCHEDULED_EVENT_LIMIT);
  const membershipCount = changes.filter((event) => event.kind === 'membership').length;
  const roleCount = changes.filter((event) => event.kind === 'role').length;
  const capacity =
    storedCapacity === undefined
      ? changes.find((event) => event.capacity !== undefined)?.capacity ?? null
      : storedCapacity;
  const lines = changes.map((event) =>
    `${KIND_LABELS[event.kind]} — ${scheduledText(event.description, 90)} — ${scheduledTime(event.detectedAt)} UTC`,
  );
  return {
    title: `${scheduledText(club.name, 60)} • Club Logs`,
    description: 'Members & Roles / stored changes',
    color: EMBED_COLORS.neutral,
    fields: [
      ...scheduledLineFields(
        lines.length === 0 ? ['No stored changes since the last event log.'] : lines,
        'Recent changes',
      ),
      { name: 'Capacity', value: scheduledCapacity(capacity), inline: true },
      { name: 'Membership', value: String(membershipCount), inline: true },
      { name: 'Role updates', value: String(roleCount), inline: true },
    ].slice(0, MAX_FIELDS),
    footer: { text: STORED_HISTORY_NOTE },
  };
}

/** Scheduled trophy digest post/edit: one embed, no PNG and no image credit. */
export function buildScheduledClubLogDigestEmbed(
  view: ClubLogView,
  boundary: ClubLogDigestBoundary,
  live = false,
): APIEmbed {
  const rows = view.rows.slice(0, SCHEDULED_ROW_LIMIT);
  const lines = rows.map((row) => {
    const change = row.unavailable === true ? '—' : scheduledDelta(row.change);
    return `${row.rank}. ${scheduledText(row.member.name, 28)} — #${cleanTag(row.member.tag)} — ${scheduledInteger(row.member.trophies)} — ${change}`;
  });
  const periodLabel =
    boundary.period === 'today' ? 'Daily' : boundary.period === 'week' ? 'Weekly' : 'Season';
  const label = live ? 'current UTC day' : boundary.label;
  return {
    title: `${scheduledText(view.club.name, 60)} • Club Log / Trophy Progression`,
    description: `${periodLabel} • ${label} (UTC) • ${rows.length} members • ${view.unavailable} unavailable`,
    color: EMBED_COLORS.neutral,
    fields: scheduledLineFields(
      lines.length === 0 ? ['No stored trophy progression is available for this window yet.'] : lines,
      'Trophy progression',
    ),
    footer: {
      text: `${live ? 'Current UTC day' : 'Completed window'} • ${STORED_HISTORY_NOTE}`,
    },
  };
}
