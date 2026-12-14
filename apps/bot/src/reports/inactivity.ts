import { randomUUID } from 'node:crypto';
import { mdBold, mdCode, mdList, mdParagraphs, mdSection } from '../discord/embed-format';
import { EMBED_COLORS } from '../discord/embed-style';
import { isDefinitiveDiscordRejection } from '../discord/errors';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createTrustedClient } from '@brawlhub/database';
import { createLogger } from '@brawlhub/logging';
import { EmbedBuilder, REST, Routes } from 'discord.js';
import type { AdminActor } from '../admin/types';
import { recordAdminAudit } from '../admin/service';
import { fitEmbedToDiscordLimits } from '../clubs/embed';

const logger = createLogger('bot/inactivity');
const DAY_MS = 86_400_000;
const REDACTED = '[REDACTED]';
const MAX_INACTIVE_PER_CLUB = 8;
// PostgREST caps a single response at max_rows, so member reads must page in
// case a large guild tracks more than a thousand current memberships.
const MEMBERSHIP_READ_PAGE_SIZE = 1000;
const MEMBERSHIP_READ_MAX_PAGES = 100;
// Global report discovery has the same max_rows cap as membership reads.
const INACTIVITY_GUILD_PAGE_SIZE = 1000;
const MAX_INACTIVITY_GUILD_PAGES = 1000;

export const MIN_INACTIVITY_DAYS = 1;
export const MAX_INACTIVITY_DAYS = 365;

function safeError(error: unknown, token?: string): string {
  const message = error instanceof Error ? error.message : String(error);
  if (token !== undefined && token !== '' && message.includes(token)) {
    return message.split(token).join(REDACTED);
  }
  return message;
}

function clean(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return 'unknown';
  const sanitized = value.replace(/[\r\n\t]+/g, ' ').replace(/[<@>`]/g, '').trim();
  return sanitized === '' ? 'unknown' : sanitized.slice(0, maxLength);
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function chunk<T>(values: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    result.push([...values.slice(index, index + size)]);
  }
  return result;
}

/** Validate and normalize a stored/configured inactivity threshold. */
export function normalizeInactivityDays(value: unknown): number | null {
  const days = asNumber(value);
  if (days === null || days < MIN_INACTIVITY_DAYS || days > MAX_INACTIVITY_DAYS) return null;
  return Math.floor(days);
}

interface InactivityClubRecord {
  readonly id: string;
  readonly tag: string;
  readonly name: string;
}

interface InactivityMembershipRecord {
  readonly clubId: string;
  readonly playerId: string;
  readonly role: string | null;
}

export interface InactivityMember {
  readonly clubTag: string;
  readonly clubName: string;
  readonly playerTag: string;
  readonly playerName: string;
  readonly role: string | null;
  readonly daysInactive: number | null;
}

export interface InactivityClubSummary {
  readonly tag: string;
  readonly name: string;
  readonly members: number;
  readonly inactive: number;
}

export interface InactivityData {
  readonly guildId: string;
  readonly thresholdDays: number;
  readonly generatedAt: string;
  readonly clubs: readonly InactivityClubSummary[];
  readonly inactive: readonly InactivityMember[];
  readonly totalMembers: number;
}

/** Load inactivity data from stored official sync data for one guild only. */
export async function loadInactivityData(
  guildId: string,
  thresholdDays: number,
  now: Date,
  db: SupabaseClient = createTrustedClient(),
): Promise<InactivityData> {
  const clubResult = await db
    .from('clubs')
    .select('id, tag, name')
    .eq('guild_id', guildId)
    .is('archived_at', null);
  if (clubResult.error) throw new Error(`Read clubs failed: ${clubResult.error.message}`);

  const clubs = (clubResult.data ?? [])
    .map((row: unknown) => {
      const item = record(row);
      const id = asString(item?.['id']);
      const tag = asString(item?.['tag']);
      if (id === null || tag === null) return null;
      return { id, tag, name: clean(item?.['name'], 60) };
    })
    .filter((club): club is InactivityClubRecord => club !== null);
  if (clubs.length === 0) {
    return { guildId, thresholdDays, generatedAt: now.toISOString(), clubs: [], inactive: [], totalMembers: 0 };
  }

  const memberships: InactivityMembershipRecord[] = [];
  const seenMembershipIds = new Set<string>();
  for (let page = 0; page < MEMBERSHIP_READ_MAX_PAGES; page += 1) {
    const from = page * MEMBERSHIP_READ_PAGE_SIZE;
    const membershipResult = await db
      .from('club_memberships')
      .select('id, club_id, player_id, role')
      .in('club_id', clubs.map((club) => club.id))
      .is('valid_to', null)
      .order('id', { ascending: true })
      .range(from, from + MEMBERSHIP_READ_PAGE_SIZE - 1);
    if (membershipResult.error) {
      throw new Error(`Read memberships failed: ${membershipResult.error.message}`);
    }
    const batch = membershipResult.data ?? [];
    for (const row of batch) {
      const item = record(row);
      const clubId = asString(item?.['club_id']);
      const playerId = asString(item?.['player_id']);
      if (clubId === null || playerId === null) continue;
      const id = asString(item?.['id']);
      if (id !== null) {
        if (seenMembershipIds.has(id)) continue;
        seenMembershipIds.add(id);
      }
      memberships.push({ clubId, playerId, role: asString(item?.['role']) });
    }
    if (batch.length < MEMBERSHIP_READ_PAGE_SIZE) break;
  }

  const playerIds = [...new Set(memberships.map((member) => member.playerId))];
  const players = new Map<string, { tag: string; name: string; lastBattleAt: string | null }>();
  for (const ids of chunk(playerIds, 100)) {
    const result = await db
      .from('players')
      .select('id, tag, name, last_battle_at')
      .in('id', ids);
    if (result.error) throw new Error(`Read players failed: ${result.error.message}`);
    for (const row of result.data ?? []) {
      const item = record(row);
      const id = asString(item?.['id']);
      const tag = asString(item?.['tag']);
      if (id === null || tag === null) continue;
      players.set(id, {
        tag,
        name: clean(item?.['name'], 60),
        lastBattleAt: asString(item?.['last_battle_at']),
      });
    }
  }

  const inactive: InactivityMember[] = [];
  const summaries: InactivityClubSummary[] = [];
  for (const club of clubs) {
    const clubMemberships = memberships.filter((member) => member.clubId === club.id);
    let inactiveCount = 0;
    for (const membership of clubMemberships) {
      const player = players.get(membership.playerId);
      if (player === undefined) continue;
      const last = player.lastBattleAt === null ? Number.NaN : Date.parse(player.lastBattleAt);
      // Unknown, invalid, or future timestamps cannot prove inactivity. Only
      // report members with a known battle older than the configured threshold.
      const days =
        Number.isNaN(last) || now.getTime() < last ? null : Math.floor((now.getTime() - last) / DAY_MS);
      if (days === null || days < thresholdDays) continue;
      inactiveCount += 1;
      inactive.push({
        clubTag: club.tag,
        clubName: club.name,
        playerTag: player.tag,
        playerName: player.name,
        role: membership.role,
        daysInactive: days,
      });
    }
    summaries.push({ tag: club.tag, name: club.name, members: clubMemberships.length, inactive: inactiveCount });
  }

  inactive.sort((left, right) => {
    if (left.daysInactive === null && right.daysInactive === null) return 0;
    if (left.daysInactive === null) return 1;
    if (right.daysInactive === null) return -1;
    return right.daysInactive - left.daysInactive;
  });
  return {
    guildId,
    thresholdDays,
    generatedAt: now.toISOString(),
    clubs: summaries,
    inactive,
    totalMembers: memberships.length,
  };
}

export function buildInactivityEmbed(data: InactivityData): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.report)
    .setTitle('Club inactivity report')
    .setDescription(
      mdSection(
        'Inactivity',
        `Members with no stored battle for ${mdBold(`${data.thresholdDays}+ day(s)`)} across ${data.clubs.length} registered club(s).`,
      ),
    )
    .addFields({
      name: 'Summary',
      value: `${mdBold(String(data.inactive.length))} inactive of ${mdBold(String(data.totalMembers))} synced members`,
    });

  for (const club of data.clubs) {
    const inactiveMembers = data.inactive.filter((member) => member.clubTag === club.tag);
    const rows = inactiveMembers
      .slice(0, MAX_INACTIVE_PER_CLUB)
      .map((member) => {
        const days = member.daysInactive === null ? 'never recorded' : `${member.daysInactive}d`;
        return `${clean(member.playerName, 40)} (${mdCode(`#${member.playerTag}`)}) — ${days}`;
      });
    const hidden = inactiveMembers.length - MAX_INACTIVE_PER_CLUB;
    if (hidden > 0) rows.push(`…and ${hidden} more`);
    embed.addFields({
      name: `${club.name} (#${club.tag})`,
      value: mdParagraphs(mdBold(`${club.inactive}/${club.members} inactive`), mdList(rows)),
    });
  }

  const generatedAt = Date.parse(data.generatedAt);
  embed.setFooter({
    text: `Stored battle activity, not Discord presence${
      Number.isNaN(generatedAt) ? '' : ` • <t:${Math.floor(generatedAt / 1000)}:f>`
    }`,
  });
  return fitEmbedToDiscordLimits(embed);
}

/** Embed used by the staff-only inactivity configuration command. */
export function buildInactivitySettingsEmbed(
  guildId: string,
  settings: InactivitySettings,
  notice?: string | undefined,
): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.report)
    .setTitle('Inactivity report settings')
    .setDescription(notice ?? `Configuration for this Discord server. Server ID: \`${guildId}\`.`)
    .addFields(
      {
        name: 'Status',
        value: mdBold(settings.days === null ? 'Disabled' : 'Enabled'),
        inline: true,
      },
      {
        name: 'Alert threshold',
        value:
          settings.days === null
            ? 'No members are flagged until a threshold is set.'
            : `Members with no stored battle for ${mdBold(`${settings.days}+ day(s)`)} are flagged.`,
        inline: true,
      },
      {
        name: 'Destination',
        value:
          settings.channelId === null
            ? 'Overview channel fallback (not configured)'
            : `<#${settings.channelId}>`,
        inline: true,
      },
      {
        name: 'Schedule',
        value: mdList([
          'Auto-posts once daily at 00:00 UTC.',
          'No immediate or on-demand report posts.',
        ]),
      },
      {
        name: 'Data source',
        value: mdList([
          'Stored official Brawl Stars battle activity.',
          'No extra API calls are made.',
        ]),
      },
    );
  return fitEmbedToDiscordLimits(embed);
}

export interface InactivitySettings {
  readonly days: number | null;
  readonly channelId: string | null;
}

export async function readInactivitySettings(
  guildId: string,
  db: SupabaseClient = createTrustedClient(),
): Promise<InactivitySettings> {
  const { data, error } = await db
    .from('guild_settings')
    .select('report_inactivity_days, report_inactivity_channel_id, overview_channel_id')
    .eq('guild_id', guildId)
    .maybeSingle();
  if (error) throw new Error(`Read inactivity settings failed: ${error.message}`);
  const row = record(data);
  return {
    days: normalizeInactivityDays(row?.['report_inactivity_days']),
    channelId:
      asString(row?.['report_inactivity_channel_id']) ?? asString(row?.['overview_channel_id']),
  };
}

export async function updateInactivitySettings(
  input: {
    readonly guildId: string;
    readonly days: number | null;
    readonly channelId: string | null;
    readonly actor: AdminActor;
  },
  db: SupabaseClient = createTrustedClient(),
): Promise<InactivitySettings> {
  const days = normalizeInactivityDays(input.days);
  if (input.days !== null && days === null) {
    throw new Error(`Inactivity threshold must be between ${MIN_INACTIVITY_DAYS} and ${MAX_INACTIVITY_DAYS} days.`);
  }
  const channelId = input.channelId === null ? null : input.channelId.trim();
  if (channelId !== null && !/^\d{17,20}$/.test(channelId)) {
    throw new Error('Inactivity report channel must be a Discord channel ID.');
  }

  const saved = await db.from('guild_settings').upsert(
    {
      guild_id: input.guildId,
      report_inactivity_days: days,
      report_inactivity_channel_id: channelId,
    },
    { onConflict: 'guild_id' },
  );
  if (saved.error) throw new Error(`Save inactivity settings failed: ${saved.error.message}`);
  await recordAdminAudit(
    {
      actor: input.actor,
      action: 'guild.inactivity_report.updated',
      targetType: 'guild',
      targetId: input.guildId,
      guildId: input.guildId,
      details: { days, channelId },
    },
    { db },
  );
  return readInactivitySettings(input.guildId, db);
}

const INACTIVITY_CLAIM_PREFIX = 'claim:';
const INACTIVITY_DELIVERED_PREFIX = 'claim-delivered:';
const LEDGER_WRITE_ATTEMPTS = 2;
type InactivityClaimStage = 'reserved' | 'loading' | 'sending';

interface InactivityPostRow {
  readonly messageId: string;
  readonly channelId: string;
}

interface ParsedInactivityClaim {
  readonly claimId: string;
  readonly stage: InactivityClaimStage | 'legacy';
}

function inactivityClaimMessageId(claimId: string, stage: InactivityClaimStage): string {
  return `${INACTIVITY_CLAIM_PREFIX}${claimId}:${stage}`;
}

function inactivityDeliveredMessageId(claimId: string, messageId: string): string {
  return `${INACTIVITY_DELIVERED_PREFIX}${claimId}:${messageId}`;
}

function parseInactivityClaim(messageId: string | null): ParsedInactivityClaim | null {
  if (messageId === null || !messageId.startsWith(INACTIVITY_CLAIM_PREFIX)) return null;
  const parts = messageId.slice(INACTIVITY_CLAIM_PREFIX.length).split(':');
  const claimId = parts[0];
  if (claimId === undefined || claimId === '') return null;
  const stage = parts[1];
  if (stage === 'reserved' || stage === 'loading' || stage === 'sending') {
    return { claimId, stage };
  }
  // Unstaged claims from earlier runs may have reached Discord, so they cannot
  // be safely reclaimed.
  return parts.length === 1 ? { claimId, stage: 'legacy' } : null;
}

function parseInactivityDeliveredClaim(messageId: string): string | null {
  if (!messageId.startsWith(INACTIVITY_DELIVERED_PREFIX)) return null;
  const separator = messageId.indexOf(':', INACTIVITY_DELIVERED_PREFIX.length);
  const recovered = separator === -1 ? null : messageId.slice(separator + 1);
  return recovered === null || recovered === '' ? null : recovered;
}

function isUnknownMessage(error: unknown): boolean {
  const candidate = record(error);
  if (candidate === null) return false;
  return (
    candidate['code'] === 10008 ||
    candidate['code'] === '10008' ||
    candidate['status'] === 404 ||
    candidate['status'] === '404' ||
    candidate['message'] === 'Unknown Message' ||
    String(error).includes('Unknown Message')
  );
}

async function readInactivityPost(
  guildId: string,
  periodKey: string,
  db: SupabaseClient,
): Promise<InactivityPostRow | null> {
  const { data, error } = await db
    .from('guild_inactivity_report_posts')
    .select('message_id, channel_id')
    .eq('guild_id', guildId)
    .eq('period_key', periodKey)
    .maybeSingle();
  if (error) throw new Error(`Read inactivity report post failed: ${error.message}`);
  const row = record(data);
  const messageId = asString(row?.['message_id']);
  const channelId = asString(row?.['channel_id']);
  return messageId === null || channelId === null ? null : { messageId, channelId };
}

export interface InactivityReportRunResult {
  readonly posted: number;
  readonly failed: number;
}

/** Exact undelivered guild/channel/day pair discovered by the SQL RPC. */
export interface InactivityDeliveryTarget {
  readonly guildId: string;
  readonly channelId: string;
  readonly periodKey?: string;
}

export interface InactivityWorkItem {
  readonly guildId: string;
  readonly channelId: string;
  readonly periodKey: string;
  readonly days: number;
}

async function readInactivityDaysByGuild(
  db: SupabaseClient,
  guildIds: readonly string[],
  token: string | undefined,
): Promise<Map<string, number> | null> {
  const daysByGuild = new Map<string, number>();
  for (const ids of chunk([...new Set(guildIds)], 1000)) {
    const settings = await db
      .from('guild_settings')
      .select('guild_id, report_inactivity_days')
      .in('guild_id', ids);
    if (settings.error) {
      logger.warn('Could not read inactivity report guilds', {
        error: safeError(settings.error, token),
      });
      return null;
    }
    for (const row of settings.data ?? []) {
      const item = record(row);
      const guildId = asString(item?.['guild_id']);
      const days = normalizeInactivityDays(item?.['report_inactivity_days']);
      if (guildId !== null && days !== null) daysByGuild.set(guildId, days);
    }
  }
  return daysByGuild;
}

/** Every configured inactivity digest target, paged past the REST row cap. */
export async function listInactivityReportGuilds(
  db: SupabaseClient,
  periodKey: string,
  token: string | undefined,
): Promise<InactivityWorkItem[] | null> {
  const work: InactivityWorkItem[] = [];
  for (let page = 0; page < MAX_INACTIVITY_GUILD_PAGES; page += 1) {
    const from = page * INACTIVITY_GUILD_PAGE_SIZE;
    const settings = await db
      .from('guild_settings')
      .select('guild_id, report_inactivity_days, report_inactivity_channel_id, overview_channel_id')
      .not('report_inactivity_days', 'is', null)
      .order('guild_id', { ascending: true })
      .range(from, from + INACTIVITY_GUILD_PAGE_SIZE - 1);
    if (settings.error) {
      logger.warn('Could not read inactivity report guilds', { error: safeError(settings.error, token) });
      return null;
    }
    const batch = settings.data ?? [];
    for (const row of batch) {
      const item = record(row);
      const guildId = asString(item?.['guild_id']);
      const days = normalizeInactivityDays(item?.['report_inactivity_days']);
      if (guildId === null || days === null) continue;
      const channelId =
        asString(item?.['report_inactivity_channel_id']) ?? asString(item?.['overview_channel_id']);
      if (channelId === null) continue;
      work.push({ guildId, channelId, periodKey, days });
    }
    if (batch.length < INACTIVITY_GUILD_PAGE_SIZE) break;
  }
  return work;
}

/** Post the inactivity digest once per guild and UTC day, editing replays in place. */
export async function postInactivityReports(
  now: Date,
  rest: REST,
  token: string | undefined,
  db: SupabaseClient = createTrustedClient(),
  targets?: readonly InactivityDeliveryTarget[],
  guildFilter?: (guildId: string) => boolean | Promise<boolean>,
): Promise<InactivityReportRunResult> {
  const defaultPeriodKey = now.toISOString().slice(0, 10);
  let work: InactivityWorkItem[] = [];

  if (targets !== undefined) {
    if (targets.length === 0) return { posted: 0, failed: 0 };
    const daysByGuild = await readInactivityDaysByGuild(
      db,
      targets.map((target) => target.guildId),
      token,
    );
    if (daysByGuild === null) return { posted: 0, failed: 1 };
    work = targets.flatMap((target) => {
      const guildId = asString(target.guildId);
      const channelId = asString(target.channelId);
      const days = guildId === null ? null : daysByGuild.get(guildId);
      if (guildId === null || channelId === null || days === undefined || days === null) return [];
      return [{
        guildId,
        channelId,
        periodKey: asString(target.periodKey) ?? defaultPeriodKey,
        days,
      }];
    });
  } else {
    const configured = await listInactivityReportGuilds(db, defaultPeriodKey, token);
    if (configured === null) return { posted: 0, failed: 1 };
    work = configured;
  }

  if (guildFilter !== undefined) {
    const allowed: InactivityWorkItem[] = [];
    for (const item of work) {
      let enabled = false;
      try {
        enabled = await guildFilter(item.guildId);
      } catch {
        enabled = false;
      }
      if (enabled) allowed.push(item);
    }
    work = allowed;
  }

  let posted = 0;
  let failed = 0;
  for (const { guildId, channelId, periodKey, days } of work) {

    const claimId = randomUUID();
    let claimMessageId = inactivityClaimMessageId(claimId, 'reserved');
    const ledgerOptions = { onConflict: 'guild_id,period_key' } as const;
    let ownsClaim = false;
    let existingMessageId: string | null = null;
    let expectedPriorValue: string | null = null;

    const releaseClaim = async (): Promise<void> => {
      if (!ownsClaim) return;
      try {
        await db
          .from('guild_inactivity_report_posts')
          .delete()
          .eq('guild_id', guildId)
          .eq('period_key', periodKey)
          .eq('message_id', claimMessageId);
      } catch {
        // Keep the original failure as the result; the next tick can retry.
      }
    };

    const transitionClaim = async (stage: InactivityClaimStage): Promise<boolean> => {
      if (!ownsClaim) return false;
      const nextId = inactivityClaimMessageId(claimId, stage);
      const updated = await db
        .from('guild_inactivity_report_posts')
        .update({ message_id: nextId })
        .eq('guild_id', guildId)
        .eq('period_key', periodKey)
        .eq('message_id', claimMessageId);
      if (updated.error) throw new Error(`Advance inactivity claim failed: ${updated.error.message}`);
      const won = (updated.data ?? []).some(
        (item) => asString(record(item)?.['message_id']) === nextId,
      );
      if (won) claimMessageId = nextId;
      return won;
    };

    const warnUncertain = (): void => {
      logger.warn('Inactivity digest outcome is uncertain; manual reconciliation may be needed', {
        guildId,
        periodKey,
      });
    };

    try {
      const reserved = await db
        .from('guild_inactivity_report_posts')
        .upsert(
          {
            guild_id: guildId,
            period_key: periodKey,
            channel_id: channelId,
            message_id: claimMessageId,
          },
          { ...ledgerOptions, ignoreDuplicates: true },
        )
        .select('message_id');
      if (reserved.error) throw new Error(`Reserve inactivity post failed: ${reserved.error.message}`);
      ownsClaim = (reserved.data ?? []).some(
        (item) => asString(record(item)?.['message_id']) === claimMessageId,
      );

      if (!ownsClaim) {
        const existing = await readInactivityPost(guildId, periodKey, db);
        if (existing === null) throw new Error('Inactivity claim was lost before delivery');
        const deliveredId = parseInactivityDeliveredClaim(existing.messageId);
        if (deliveredId !== null) {
          existingMessageId = deliveredId;
          expectedPriorValue = existing.messageId;
        } else {
          const claim = parseInactivityClaim(existing.messageId);
          if (claim !== null && (claim.stage === 'reserved' || claim.stage === 'loading')) {
            const takeoverId = inactivityClaimMessageId(claimId, 'reserved');
            const taken = await db
              .from('guild_inactivity_report_posts')
              .update({ message_id: takeoverId })
              .eq('guild_id', guildId)
              .eq('period_key', periodKey)
              .eq('message_id', existing.messageId)
              .select('message_id');
            if (taken.error) throw new Error(`Recover inactivity claim failed: ${taken.error.message}`);
            ownsClaim = (taken.data ?? []).some(
              (item) => asString(record(item)?.['message_id']) === takeoverId,
            );
            if (ownsClaim) {
              claimMessageId = takeoverId;
              expectedPriorValue = existing.messageId;
            } else {
              warnUncertain();
              throw new Error('Inactivity claim was taken by another worker');
            }
          } else if (claim === null) {
            existingMessageId = existing.messageId;
            expectedPriorValue = existing.messageId;
          } else {
            warnUncertain();
            throw new Error('Inactivity report has an uncertain claim');
          }
        }
      }
    } catch (error: unknown) {
      failed += 1;
      logger.warn('Inactivity report claim failed for guild', {
        guildId,
        error: safeError(error, token),
      });
      continue;
    }

    try {
      if (ownsClaim && !(await transitionClaim('loading'))) {
        failed += 1;
        continue;
      }
    } catch (error: unknown) {
      await releaseClaim();
      failed += 1;
      logger.warn('Inactivity report claim could not advance for guild', {
        guildId,
        error: safeError(error, token),
      });
      continue;
    }

    let embed;
    try {
      const data = await loadInactivityData(guildId, Math.floor(days), now, db);
      embed = buildInactivityEmbed(data);
    } catch (error: unknown) {
      await releaseClaim();
      failed += 1;
      logger.warn('Inactivity report failed for guild', {
        guildId,
        error: safeError(error, token),
      });
      continue;
    }

    try {
      if (ownsClaim && !(await transitionClaim('sending'))) {
        failed += 1;
        continue;
      }
    } catch (error: unknown) {
      // The claim is still `loading`, which is safely recoverable next tick.
      failed += 1;
      logger.warn('Inactivity report claim could not reach sending for guild', {
        guildId,
        error: safeError(error, token),
      });
      continue;
    }

    const body = { embeds: [embed.toJSON()], allowed_mentions: { parse: [] }, flags: 0 };
    let messageId: string | null = null;
    let attemptedFreshPost = false;
    try {
      if (existingMessageId !== null) {
        try {
          const message = (await rest.patch(Routes.channelMessage(channelId, existingMessageId), {
            body,
          })) as { id?: string } | undefined;
          messageId = asString(message?.id) ?? existingMessageId;
        } catch (editError: unknown) {
          if (!isUnknownMessage(editError)) throw editError;
        }
      }
      if (messageId === null) {
        attemptedFreshPost = true;
        const message = (await rest.post(Routes.channelMessages(channelId), {
          body,
        })) as { id?: string } | undefined;
        messageId = asString(message?.id);
        if (messageId === null) throw new Error('Discord inactivity post returned no message ID');
      }
    } catch (error: unknown) {
      if (attemptedFreshPost && isDefinitiveDiscordRejection(error)) {
        // Discord proved this POST did not create a message, so the claim can
        // be released for the next poll instead of being reconciled forever.
        await releaseClaim();
      } else {
        // A failed send may still have reached Discord; the `sending` claim is
        // intentionally kept so a retry cannot post a second message.
        warnUncertain();
      }
      failed += 1;
      logger.warn('Inactivity report failed for guild', {
        guildId,
        error: safeError(error, token),
      });
      continue;
    }

    const payload = {
      guild_id: guildId,
      period_key: periodKey,
      channel_id: channelId,
      message_id: messageId,
    };
    let recordError: string | null = null;
    for (let attempt = 0; attempt < LEDGER_WRITE_ATTEMPTS; attempt += 1) {
      try {
        const saved = await db.from('guild_inactivity_report_posts').upsert(payload, ledgerOptions);
        if (!saved.error) {
          recordError = null;
          break;
        }
        recordError = saved.error.message;
      } catch (error: unknown) {
        recordError = safeError(error, token);
      }
    }
    if (recordError !== null) {
      // Discord already has the message. Preserve its ID where the next claim
      // can find it so a retry edits that message instead of posting another.
      if (expectedPriorValue !== null) {
        try {
          const current = await readInactivityPost(guildId, periodKey, db);
          if (current?.messageId === expectedPriorValue) {
            await db.from('guild_inactivity_report_posts').upsert(
              { ...payload, message_id: inactivityDeliveredMessageId(claimId, messageId) },
              ledgerOptions,
            );
            posted += 1;
            continue;
          }
        } catch {
          // An unrecorded claim remains uncertain; retries will skip it.
        }
      }
      failed += 1;
      logger.warn('Inactivity report was not fully recorded for guild', {
        guildId,
        error: recordError,
      });
      continue;
    }
    posted += 1;
  }
  return { posted, failed };
}
