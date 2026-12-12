import { randomUUID } from 'node:crypto';
import { createTrustedClient } from '@brawlhub/database';
import { createLogger } from '@brawlhub/logging';
import type { BrawlStarsClient } from '@brawlhub/brawl-stars';
import { collectBattleLogs, type CollectedBattleLog } from '@brawlhub/sync';
import {
  EmbedBuilder,
  type Client,
  type TextBasedChannel,
} from 'discord.js';
import { isDefinitiveDiscordRejection } from '../discord/errors.js';
import { loadPlayerHistory } from '../players/service.js';
import {
  getSharedBrawlStarsClient,
  readOfficialCachePolicy,
} from '../api/gateway.js';

/**
 * Opt-in live battle tracking. One official battle-log call is shared by every
 * guild subscribing to the same player; all writes and Discord posts are
 * scoped to the guild/channel stored on the subscription row.
 */

const logger = createLogger('bot');
const MAX_SESSION_MS = 3 * 60 * 60_000;
const IDLE_SESSION_MS = 60 * 60_000;
const DEFAULT_POLL_INTERVAL_MS = 120_000;
const MIN_POLL_INTERVAL_MS = 15_000;
const MAX_POLL_INTERVAL_MS = 10 * 60_000;
const PLAYER_CHUNK_SIZE = 100;
/** Active subscriptions are paged by id so a REST row cap cannot hide guilds. */
const SUBSCRIPTION_PAGE_SIZE = 500;
const MAX_SUBSCRIPTION_PAGES = 1000;
const MAX_ERROR_LENGTH = 1000;
const MAX_ID_LENGTH = 64;
const LEDGER_WRITE_ATTEMPTS = 2;
const UNCONFIRMED_LEDGER_TTL_MS = MAX_SESSION_MS;
const LIVE_CLAIM_PREFIX = 'claim:';
const LIVE_DELIVERED_SENTINEL_PREFIX = 'claim-delivered:';
const LIVE_CLAIM_STALE_MS = 2 * 60_000;
const LIVE_CLAIM_PATTERN = /^claim:[0-9a-f-]+:(reserved|sending)$/i;
const LIVE_DELIVERED_CLAIM_PATTERN = /^claim-delivered:([0-9a-f-]+):(\d{17,20})$/i;

type LiveClaimStage = 'reserved' | 'sending' | 'delivered';

interface ParsedLiveClaim {
  readonly claimId: string;
  readonly stage: LiveClaimStage;
  readonly messageId?: string;
}

function parseLiveClaim(value: unknown): ParsedLiveClaim | null {
  if (typeof value !== 'string') return null;
  const delivered = LIVE_DELIVERED_CLAIM_PATTERN.exec(value);
  if (delivered !== null) {
    return { claimId: delivered[1]!, stage: 'delivered', messageId: delivered[2]! };
  }
  const match = LIVE_CLAIM_PATTERN.exec(value);
  if (match === null) return null;
  const stage = match[1];
  if (stage !== 'reserved' && stage !== 'sending') return null;
  return { claimId: value.slice('claim:'.length, -stage.length - 1), stage };
}

type Db = ReturnType<typeof createTrustedClient>;

interface SubscriptionRow {
  readonly id: string;
  readonly guild_id: string;
  readonly channel_id: string;
  readonly discord_user_id: string;
  readonly profile_id: string | null;
  readonly player_id: string;
  readonly started_at: string;
  readonly last_battle_seen_at: string | null;
  readonly expires_at: string;
}

interface PlayerRow {
  readonly id: string;
  readonly tag: string;
  readonly last_battle_at: string | null;
}

interface ParsedBattle {
  readonly key: string;
  readonly battleTime: string;
  readonly mode: string | null;
  readonly map: string | null;
  readonly battleType: string | null;
  readonly result: string | null;
  readonly trophyChange: number | null;
  readonly raw: Record<string, unknown>;
}

export interface LivePollOptions {
  /** Injected for isolated tests. Defaults to the trusted Supabase client. */
  readonly db?: Db;
  /** Injected for isolated tests. Defaults to the shared official client. */
  readonly api?: BrawlStarsClient;
  readonly now?: Date;
}

export interface LivePollOutcome {
  readonly activeSubscriptions: number;
  readonly expiredSubscriptions: number;
  readonly playersPolled: number;
  /** Valid official battle candidates emitted by the collector. */
  readonly collectedCandidates: number;
  /** Rows the shared collector actually inserted into player_battles. */
  readonly storedBattles: number;
  /** Discord messages posted and recorded for subscriptions. */
  readonly deliveredMessages: number;
  /** Legacy alias of storedBattles, retained for existing callers. */
  readonly newBattles: number;
  readonly delivered: number;
  readonly failedPlayers: number;
}

type PollStatus = 'completed' | 'failed' | 'skipped';

type MutableLivePollOutcome = {
  -readonly [Key in keyof LivePollOutcome]: LivePollOutcome[Key];
};

let pollTimer: ReturnType<typeof setInterval> | undefined;
let pollRunning = false;

/** Sends whose delivery-ledger claim has not been confirmed with a real message id yet. */
const unconfirmedDeliveries = new Map<
  string,
  {
    readonly battleKey: string;
    readonly claimMessageId: string;
    readonly messageId: string;
    readonly at: number;
  }
>();

function safeError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const cleaned = text.replace(/\s+/g, ' ').trim();
  return cleaned.length <= MAX_ERROR_LENGTH ? cleaned : `${cleaned.slice(0, MAX_ERROR_LENGTH - 3)}...`;
}

/** Discord ids are opaque here, but blanks, whitespace and oversized values are never valid. */
function isUsableId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_ID_LENGTH && !/[\u0000-\u001f\s]/.test(trimmed);
}

function readPollIntervalMs(): number {
  const raw = process.env.LIVE_BATTLE_POLL_INTERVAL_MS?.trim();
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_POLL_INTERVAL_MS;
  return Math.min(MAX_POLL_INTERVAL_MS, Math.max(MIN_POLL_INTERVAL_MS, Math.trunc(parsed)));
}

function readTimeoutMs(): number {
  try {
    const policy = readOfficialCachePolicy();
    return policy.timeoutMs > 0 ? policy.timeoutMs : 15_000;
  } catch {
    return 15_000;
  }
}

export interface LiveTrackingStartInput {
  readonly guildId: string | null;
  readonly channelId: string;
  readonly discordUserId: string;
  readonly tag: string;
  readonly now?: Date | undefined;
  readonly db?: Db | undefined;
}

export type LiveTrackingStartResult =
  | {
      readonly kind: 'ok';
      readonly playerId: string;
      readonly playerTag: string;
      readonly expiresAt: string;
      readonly sessionMs: number;
    }
  | { readonly kind: 'guild-required' }
  | { readonly kind: 'channel-required' }
  | { readonly kind: 'invalid-tag' }
  | { readonly kind: 'not-found'; readonly tag: string }
  | { readonly kind: 'lookup-error' };

/** Opt a guild/channel/user into live delivery for one stored, guild-visible player. */
export async function startLiveTracking(
  input: LiveTrackingStartInput,
): Promise<LiveTrackingStartResult> {
  if (!isUsableId(input.guildId)) return { kind: 'guild-required' };
  if (!isUsableId(input.channelId) || !isUsableId(input.discordUserId)) {
    return { kind: 'channel-required' };
  }
  const db = input.db ?? createTrustedClient();
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + MAX_SESSION_MS).toISOString();

  const player = await loadPlayerHistory(
    { tag: input.tag, period: '7d', guildId: input.guildId, now },
    { db },
  );
  if (player.kind === 'invalid-tag') return { kind: 'invalid-tag' };
  if (player.kind === 'not-found') return { kind: 'not-found', tag: player.tag };
  if (player.kind !== 'ok') return { kind: 'lookup-error' };
  const playerId = player.value.player.id;
  if (playerId === null) return { kind: 'lookup-error' };

  let profileId: string | null = null;
  try {
    const { data: profileRows } = await db
      .from('profiles')
      .select('id')
      .eq('discord_user_id', input.discordUserId)
      .limit(1);
    const profile = Array.isArray(profileRows) ? profileRows[0] : null;
    const id = (profile as { id?: unknown } | null)?.id;
    if (typeof id === 'string') profileId = id;
  } catch {
    profileId = null;
  }

  const key = {
    guild_id: input.guildId,
    channel_id: input.channelId,
    discord_user_id: input.discordUserId,
    player_id: playerId,
  };
  const { data: existingRows, error: existingError } = await db
    .from('guild_live_subscriptions')
    .select('id')
    .eq('guild_id', key.guild_id)
    .eq('channel_id', key.channel_id)
    .eq('discord_user_id', key.discord_user_id)
    .eq('player_id', key.player_id)
    .limit(1);
  if (existingError) {
    logger.warn('Could not read an existing live subscription', {
      guildId: key.guild_id,
      reason: existingError.message,
    });
    return { kind: 'lookup-error' };
  }

  const existing = (Array.isArray(existingRows) ? existingRows[0] : null) as {
    id?: unknown;
  } | null;
  if (typeof existing?.id === 'string') {
    const { error } = await db
      .from('guild_live_subscriptions')
      .update({
        active: true,
        expires_at: expiresAt,
        started_at: nowIso,
        last_battle_seen_at: null,
        profile_id: profileId,
      })
      .eq('guild_id', key.guild_id)
      .eq('channel_id', key.channel_id)
      .eq('discord_user_id', key.discord_user_id)
      .eq('player_id', key.player_id);
    if (error) {
      logger.warn('Could not renew a live subscription', {
        guildId: key.guild_id,
        reason: error.message,
      });
      return { kind: 'lookup-error' };
    }
  } else {
    const { error } = await db.from('guild_live_subscriptions').insert({
      ...key,
      id: randomUUID(),
      profile_id: profileId,
      active: true,
      started_at: nowIso,
      last_battle_seen_at: null,
      expires_at: expiresAt,
    });
    if (error) {
      logger.warn('Could not create a live subscription', {
        guildId: key.guild_id,
        reason: error.message,
      });
      return { kind: 'lookup-error' };
    }
  }

  return {
    kind: 'ok',
    playerId,
    playerTag: player.value.player.tag,
    expiresAt,
    sessionMs: MAX_SESSION_MS,
  };
}

export interface LiveTrackingStopInput {
  readonly guildId: string | null;
  readonly channelId: string;
  readonly discordUserId: string;
  readonly tag?: string | undefined;
  readonly db?: Db | undefined;
}

export type LiveTrackingStopResult =
  | { readonly kind: 'ok'; readonly stopped: number }
  | { readonly kind: 'guild-required' }
  | { readonly kind: 'channel-required' }
  | { readonly kind: 'not-found'; readonly tag: string }
  | { readonly kind: 'lookup-error' };

/** Stop live delivery in this guild/channel, optionally limited to one player tag. */
export async function stopLiveTracking(
  input: LiveTrackingStopInput,
): Promise<LiveTrackingStopResult> {
  if (!isUsableId(input.guildId)) return { kind: 'guild-required' };
  if (!isUsableId(input.channelId) || !isUsableId(input.discordUserId)) {
    return { kind: 'channel-required' };
  }
  const db = input.db ?? createTrustedClient();

  let query = db
    .from('guild_live_subscriptions')
    .delete()
    .eq('guild_id', input.guildId)
    .eq('channel_id', input.channelId)
    .eq('discord_user_id', input.discordUserId);
  if (input.tag !== undefined && input.tag.trim() !== '') {
    const player = await loadPlayerHistory(
      { tag: input.tag, period: '7d', guildId: input.guildId },
      { db },
    );
    if (player.kind === 'not-found') return { kind: 'not-found', tag: player.tag };
    if (player.kind !== 'ok' || player.value.player.id === null) {
      return { kind: 'lookup-error' };
    }
    query = query.eq('player_id', player.value.player.id);
  }

  const { data, error } = await query.select('player_id');
  if (error) {
    logger.warn('Could not stop live subscriptions', {
      guildId: input.guildId,
      reason: error.message,
    });
    return { kind: 'lookup-error' };
  }
  return { kind: 'ok', stopped: Array.isArray(data) ? data.length : 0 };
}

/** Stop the live battle scheduler. Safe to call even when it was never started. */
export function stopLiveBattleSchedule(): void {
  if (pollTimer !== undefined) {
    clearInterval(pollTimer);
    pollTimer = undefined;
  }
}

/** Start the scheduler and return a stop function; never starts two timers. */
export function startLiveBattleSchedule(client: Client): () => void {
  stopLiveBattleSchedule();
  const intervalMs = readPollIntervalMs();
  pollTimer = setInterval(() => {
    void runScheduledPoll(client);
  }, intervalMs);
  logger.info('Live battle schedule enabled', { intervalMs });
  return () => stopLiveBattleSchedule();
}

async function runScheduledPoll(client: Client): Promise<void> {
  if (pollRunning) return;
  pollRunning = true;
  try {
    await runLiveBattlePoll(client);
  } catch (error) {
    logger.warn('Live battle poll failed', { error: safeError(error) });
  } finally {
    pollRunning = false;
  }
}

function isExpired(row: SubscriptionRow, nowMs: number): boolean {
  if (Date.parse(row.expires_at) <= nowMs) return true;
  if (Date.parse(row.started_at) <= nowMs - MAX_SESSION_MS) return true;
  // Before the first delivery the session start is the idle baseline; without
  // this, a session with no battles would never hit the advertised 60m cutoff.
  const idleBaseline = Date.parse(row.last_battle_seen_at ?? row.started_at);
  return !Number.isNaN(idleBaseline) && idleBaseline <= nowMs - IDLE_SESSION_MS;
}

async function deactivateSubscription(db: Db, row: SubscriptionRow): Promise<void> {
  const { error } = await db
    .from('guild_live_subscriptions')
    .update({ active: false })
    .eq('guild_id', row.guild_id)
    .eq('channel_id', row.channel_id)
    .eq('discord_user_id', row.discord_user_id)
    .eq('player_id', row.player_id);
  if (error) {
    logger.warn('Could not expire a live subscription', {
      guildId: row.guild_id,
      reason: error.message,
    });
  }
}

async function readPlayerRows(db: Db, ids: readonly string[]): Promise<PlayerRow[]> {
  const rows: PlayerRow[] = [];
  for (let index = 0; index < ids.length; index += PLAYER_CHUNK_SIZE) {
    const chunk = [...ids.slice(index, index + PLAYER_CHUNK_SIZE)];
    if (chunk.length === 0) continue;
    const { data, error } = await db
      .from('players')
      .select('id, tag, last_battle_at')
      .in('id', chunk);
    if (error) {
      logger.warn('Could not read live subscription players', { reason: error.message });
      continue;
    }
    for (const value of data ?? []) {
      const row = value as PlayerRow | null;
      if (row !== null && typeof row.id === 'string' && typeof row.tag === 'string') rows.push(row);
    }
  }
  return rows;
}

async function insertPoll(
  db: Db,
  row: {
    readonly guild_id: string;
    readonly player_id: string;
    readonly status: PollStatus;
    readonly last_battle_at_before: string | null;
    /** Legacy alias of stored_battles. */
    readonly new_battles?: number;
    readonly collected_candidates?: number;
    readonly stored_battles?: number;
    readonly delivered_messages?: number;
    readonly last_error?: string | null;
  },
): Promise<void> {
  const { error } = await db.from('live_battle_polls').insert(row);
  if (error) {
    logger.warn('Could not record a live battle poll', {
      guildId: row.guild_id,
      reason: error.message,
    });
  }
}

interface LiveDeliveryLedgerView {
  /** Battles that must not be posted again, including uncertain claims. */
  readonly delivered: Set<string>;
  /** Stale pre-send claims this process may take over after a restart. */
  readonly recoverable: Map<string, string>;
}

async function readDeliveredKeys(
  db: Db,
  row: SubscriptionRow,
  playerId: string,
  keys: readonly string[],
  nowMs: number,
): Promise<LiveDeliveryLedgerView> {
  const delivered = new Set<string>();
  const recoverable = new Map<string, string>();
  for (let index = 0; index < keys.length; index += PLAYER_CHUNK_SIZE) {
    const chunk = [...keys.slice(index, index + PLAYER_CHUNK_SIZE)];
    const { data, error } = await db
      .from('live_battle_deliveries')
      .select('battle_key, discord_message_id, delivered_at')
      .eq('guild_id', row.guild_id)
      .eq('subscription_id', row.id)
      .eq('player_id', playerId)
      .in('battle_key', chunk);
    if (error) {
      logger.warn('Could not read live battle delivery ledger', {
        guildId: row.guild_id,
        reason: error.message,
      });
      // Fail closed: without a trustworthy ledger we must not post duplicates.
      throw new Error(`Delivery ledger read failed: ${error.message}`);
    }
    for (const value of data ?? []) {
      const item = value as {
        battle_key?: unknown;
        discord_message_id?: unknown;
        delivered_at?: unknown;
      } | null;
      const key = item?.battle_key;
      const messageId = item?.discord_message_id;
      if (typeof key !== 'string' || typeof messageId !== 'string') continue;
      const claim = parseLiveClaim(messageId);
      if (claim === null || claim.stage === 'delivered') {
        // A delivered sentinel proves Discord accepted the message even if the
        // final real-message-id write could not complete.
        delivered.add(key);
        continue;
      }
      const claimedAt = Date.parse(typeof item?.delivered_at === 'string' ? item.delivered_at : '');
      const isStaleReserved =
        claim.stage === 'reserved' &&
        Number.isFinite(claimedAt) &&
        nowMs - claimedAt > LIVE_CLAIM_STALE_MS;
      if (isStaleReserved) recoverable.set(key, messageId);
      // `sending`, legacy and fresh reserved claims stay suppressed. A stale
      // reserved claim is not delivered, but claiming it again must use the
      // exact stored id so two workers cannot both send.
      else delivered.add(key);
    }
  }
  return { delivered, recoverable };
}

function buildBattleEmbed(battle: ParsedBattle, tag: string): EmbedBuilder {
  const mode = battle.mode ?? 'Unknown mode';
  const description = [
    `Player: \`#${tag}\``,
    ...(battle.map === null ? [] : [`Map: ${battle.map}`]),
    ...(battle.result === null ? [] : [`Result: ${battle.result}`]),
  ].join('\n');
  const embed = new EmbedBuilder()
    .setColor(0x8f82ff)
    .setTitle(`New battle · ${mode}`)
    .setDescription(description)
    .setTimestamp(new Date(battle.battleTime))
    .setFooter({ text: 'Official Brawl Stars battle log' });
  if (battle.trophyChange !== null) {
    const sign = battle.trophyChange > 0 ? '+' : '';
    embed.addFields({ name: 'Trophies', value: `${sign}${battle.trophyChange}`, inline: true });
  }
  if (battle.battleType !== null) {
    embed.addFields({ name: 'Type', value: battle.battleType, inline: true });
  }
  return embed;
}

/** Resolve a channel only when it is still the exact guild channel stored on the subscription. */
async function resolveSubscriptionChannel(
  client: Client,
  row: SubscriptionRow,
): Promise<TextBasedChannel | null> {
  try {
    const channel = await client.channels.fetch(row.channel_id);
    if (channel === null || !channel.isTextBased()) return null;
    if (channel.id !== row.channel_id) return null;
    const guildId =
      'guildId' in channel
        ? channel.guildId
        : 'guild' in channel
          ? (channel.guild as { id?: string } | null)?.id
          : undefined;
    if (guildId !== row.guild_id) return null;
    return typeof (channel as { send?: unknown }).send === 'function'
      ? (channel as TextBasedChannel)
      : null;
  } catch {
    return null;
  }
}

interface DeliveryResult {
  readonly delivered: number;
  readonly error: string | null;
}

function deliveryKey(row: SubscriptionRow, playerId: string, battleKey: string): string {
  return `${row.guild_id}|${row.id}|${playerId}|${battleKey}`;
}

/**
 * A subscription only receives battles from its current session window.
 * Renewing a subscription moves started_at forward, so older official history
 * must not be delivered again even though the collector emits all battles.
 */
function battlesInSession(
  battles: readonly CollectedBattleLog[],
  startedAt: string,
): CollectedBattleLog[] {
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return [];
  return battles.filter((battle) => {
    const battleMs = Date.parse(battle.battleTime);
    return Number.isFinite(battleMs) && battleMs >= startMs;
  });
}

function liveClaimId(stage: LiveClaimStage = 'reserved'): string {
  return `${LIVE_CLAIM_PREFIX}${randomUUID()}:${stage}`;
}

interface DeliveryClaimResult {
  /** False when another worker already owns a durable row for this battle. */
  readonly owned: boolean;
  readonly error: string | null;
}

/**
 * Insert a durable pre-send claim before contacting Discord. A crash or restart
 * leaves a `reserved` row that a later poll can take over; once advanced to
 * `sending`, the outcome is uncertain and is never auto-reposted.
 */
async function claimDelivery(
  db: Db,
  row: SubscriptionRow,
  playerId: string,
  battle: ParsedBattle,
  claimMessageId: string,
  nowIso: string,
): Promise<DeliveryClaimResult> {
  const payload = {
    guild_id: row.guild_id,
    subscription_id: row.id,
    player_id: playerId,
    battle_key: battle.key,
    discord_message_id: claimMessageId,
    delivered_at: nowIso,
  };
  const options = {
    onConflict: 'guild_id,subscription_id,player_id,battle_key',
    ignoreDuplicates: true,
  } as const;
  let lastError: string | null = null;
  for (let attempt = 0; attempt < LEDGER_WRITE_ATTEMPTS; attempt += 1) {
    const { data, error } = await db
      .from('live_battle_deliveries')
      .upsert(payload, options)
      .select('discord_message_id');
    if (error) {
      lastError = error.message;
      continue;
    }
    // Supabase returns an empty array when `ignoreDuplicates` hit an existing
    // row. The battle was not ours to send, even if it is not in our snapshot.
    if (Array.isArray(data) && data.length === 0) return { owned: false, error: null };
    return { owned: true, error: null };
  }
  return { owned: false, error: lastError ?? 'Unknown delivery ledger error' };
}

/** Take over a stale pre-send claim left by a process that stopped before Discord. */
async function takeOverLiveDeliveryClaim(
  db: Db,
  row: SubscriptionRow,
  playerId: string,
  battle: ParsedBattle,
  oldClaimId: string,
  newClaimId: string,
  nowIso: string,
): Promise<boolean> {
  const { data, error } = await db
    .from('live_battle_deliveries')
    .update({ discord_message_id: newClaimId, delivered_at: nowIso })
    .eq('guild_id', row.guild_id)
    .eq('subscription_id', row.id)
    .eq('player_id', playerId)
    .eq('battle_key', battle.key)
    .eq('discord_message_id', oldClaimId)
    .select('battle_key');
  if (error !== null) return false;
  return Array.isArray(data) && data.length > 0;
}

/** CAS a reserved claim to the uncertain sending stage immediately before Discord. */
async function advanceLiveDeliveryClaim(
  db: Db,
  row: SubscriptionRow,
  playerId: string,
  battle: ParsedBattle,
  reservedClaimId: string,
  sendingClaimId: string,
  nowIso: string,
): Promise<boolean> {
  const { data, error } = await db
    .from('live_battle_deliveries')
    .update({ discord_message_id: sendingClaimId, delivered_at: nowIso })
    .eq('guild_id', row.guild_id)
    .eq('subscription_id', row.id)
    .eq('player_id', playerId)
    .eq('battle_key', battle.key)
    .eq('discord_message_id', reservedClaimId)
    .select('battle_key');
  if (error !== null) return false;
  return Array.isArray(data) && data.length > 0;
}

/** Replace a claim with the real message id only while our claim is intact. */
async function confirmDelivery(
  db: Db,
  row: SubscriptionRow,
  playerId: string,
  battle: ParsedBattle,
  claimMessageId: string,
  messageId: string,
  nowIso: string,
): Promise<string | null> {
  let lastError: string | null = null;
  for (let attempt = 0; attempt < LEDGER_WRITE_ATTEMPTS; attempt += 1) {
    const { data, error } = await db
      .from('live_battle_deliveries')
      .update({ discord_message_id: messageId, delivered_at: nowIso })
      .eq('guild_id', row.guild_id)
      .eq('subscription_id', row.id)
      .eq('player_id', playerId)
      .eq('battle_key', battle.key)
      .eq('discord_message_id', claimMessageId)
      .select('battle_key');
    if (error) {
      lastError = error.message;
      continue;
    }
    if (Array.isArray(data) && data.length === 0) {
      return 'Live delivery claim was lost before confirmation';
    }
    return null;
  }
  return lastError ?? 'Unknown delivery ledger error';
}

function deliveredSentinel(claimMessageId: string, messageId: string): string {
  return `${LIVE_DELIVERED_SENTINEL_PREFIX}${claimMessageId}:${messageId}`;
}

/**
 * Persist proof of a Discord acceptance when the real message-id write failed.
 * The bot treats this sentinel as delivered; an operator can resolve it to the
 * real id with `resolve_live_delivery_claim` after review.
 */
async function persistDeliveredSentinel(
  db: Db,
  row: SubscriptionRow,
  playerId: string,
  battle: ParsedBattle,
  claimMessageId: string,
  messageId: string,
  nowIso: string,
): Promise<string | null> {
  const sentinel = deliveredSentinel(claimMessageId, messageId);
  let lastError: string | null = null;
  for (let attempt = 0; attempt < LEDGER_WRITE_ATTEMPTS; attempt += 1) {
    const { data, error } = await db
      .from('live_battle_deliveries')
      .update({ discord_message_id: sentinel, delivered_at: nowIso })
      .eq('guild_id', row.guild_id)
      .eq('subscription_id', row.id)
      .eq('player_id', playerId)
      .eq('battle_key', battle.key)
      .eq('discord_message_id', claimMessageId)
      .select('battle_key');
    if (error) {
      lastError = error.message;
      continue;
    }
    if (Array.isArray(data) && data.length === 0) {
      return 'Live delivery claim was lost before recording delivered sentinel';
    }
    return null;
  }
  return lastError ?? 'Unknown delivered sentinel ledger error';
}

/** Release a claim only when Discord proved that no message was created. */
async function releaseDelivery(
  db: Db,
  row: SubscriptionRow,
  playerId: string,
  battle: ParsedBattle,
  claimMessageId: string,
): Promise<string | null> {
  const { error } = await db
    .from('live_battle_deliveries')
    .delete()
    .eq('guild_id', row.guild_id)
    .eq('subscription_id', row.id)
    .eq('player_id', playerId)
    .eq('battle_key', battle.key)
    .eq('discord_message_id', claimMessageId);
  return error?.message ?? null;
}

async function deliverBattles(
  client: Client,
  db: Db,
  row: SubscriptionRow,
  playerId: string,
  tag: string,
  battles: readonly ParsedBattle[],
  nowIso: string,
): Promise<DeliveryResult> {
  if (battles.length === 0) return { delivered: 0, error: null };

  const nowMs = Date.now();
  let ledger: LiveDeliveryLedgerView;
  try {
    ledger = await readDeliveredKeys(
      db,
      row,
      playerId,
      battles.map((battle) => battle.key),
      nowMs,
    );
  } catch (error) {
    return { delivered: 0, error: safeError(error) };
  }
  const deliveredKeys = ledger.delivered;

  const battlesByKey = new Map(battles.map((battle) => [battle.key, battle]));
  const errors: string[] = [];
  const addError = (message: string): void => {
    if (errors.length === 0) errors.push(message);
  };

  // Reconcile a send whose ledger write failed on an earlier poll before
  // deciding that the battle still needs a fresh Discord message.
  for (const [key, unconfirmed] of unconfirmedDeliveries) {
    if (nowMs - unconfirmed.at > UNCONFIRMED_LEDGER_TTL_MS) {
      unconfirmedDeliveries.delete(key);
      continue;
    }
    // The key is the full send identity: guild, subscription, player and
    // battle. Another subscription seeing the same battle must never inherit
    // this message id, nor consume the pending reconciliation entry.
    if (key !== deliveryKey(row, playerId, unconfirmed.battleKey)) continue;
    const battle = battlesByKey.get(unconfirmed.battleKey);
    if (battle === undefined) continue;
    const error = await confirmDelivery(
      db,
      row,
      playerId,
      battle,
      unconfirmed.claimMessageId,
      unconfirmed.messageId,
      nowIso,
    );
    if (error === null) {
      unconfirmedDeliveries.delete(key);
      deliveredKeys.add(unconfirmed.battleKey);
    } else {
      addError(`Could not confirm a live battle delivery: ${error}`);
    }
  }

  const pending = battles.filter(
    (battle) =>
      !deliveredKeys.has(battle.key) &&
      !unconfirmedDeliveries.has(deliveryKey(row, playerId, battle.key)),
  );
  if (pending.length === 0) return { delivered: 0, error: errors[0] ?? null };

  const channel = await resolveSubscriptionChannel(client, row);
  if (channel === null) {
    addError('Subscription channel is unavailable');
    return { delivered: 0, error: errors[0] ?? null };
  }
  const sendable = channel as unknown as { send: (payload: unknown) => Promise<{ id: string }> };

  let delivered = 0;
  for (const battle of pending) {
    const reservedClaimId = liveClaimId();
    const staleClaimId = ledger.recoverable.get(battle.key);
    let owned = false;
    if (staleClaimId !== undefined) {
      owned = await takeOverLiveDeliveryClaim(
        db,
        row,
        playerId,
        battle,
        staleClaimId,
        reservedClaimId,
        nowIso,
      );
      if (!owned) addError('Could not take over a stale live delivery claim');
    } else {
      const claim = await claimDelivery(db, row, playerId, battle, reservedClaimId, nowIso);
      if (claim.error !== null) {
        addError(`Could not claim a live battle delivery: ${claim.error}`);
        continue;
      }
      owned = claim.owned;
    }
    if (!owned) continue;

    const claimMessageId = liveClaimId('sending');
    if (!(await advanceLiveDeliveryClaim(
      db,
      row,
      playerId,
      battle,
      reservedClaimId,
      claimMessageId,
      nowIso,
    ))) {
      addError('Live delivery claim was lost before sending');
      continue;
    }

    let messageId: string | null;
    let sendError: unknown;
    try {
      const message = await sendable.send({
        embeds: [buildBattleEmbed(battle, tag)],
        allowedMentions: { parse: [] },
      });
      const candidateId = (message as { id?: unknown } | null)?.id;
      messageId = isUsableId(candidateId) ? candidateId : null;
    } catch (error) {
      sendError = error;
      messageId = null;
    }

    if (messageId === null) {
      if (sendError !== undefined && isDefinitiveDiscordRejection(sendError)) {
        // Discord proved no message exists, so the claim can be released.
        const releaseError = await releaseDelivery(db, row, playerId, battle, claimMessageId);
        if (releaseError !== null) addError(`Could not release a live delivery claim: ${releaseError}`);
      }
      // Timeouts, rate limits and missing ids leave the durable `sending`
      // claim in place: the send may have reached Discord even though we
      // cannot tell, so it must never be auto-reposted.
      if (sendError !== undefined) {
        logger.warn('Could not post a live battle embed', {
          guildId: row.guild_id,
          channelId: row.channel_id,
          error: safeError(sendError),
        });
        addError(`Could not post a live battle embed: ${safeError(sendError)}`);
      } else {
        addError('Discord did not return a usable live battle message id');
      }
      continue;
    }

    const error = await confirmDelivery(
      db,
      row,
      playerId,
      battle,
      claimMessageId,
      messageId,
      nowIso,
    );
    if (error === null) {
      delivered += 1;
      deliveredKeys.add(battle.key);
      continue;
    }
    // Prefer a durable delivered sentinel so a restart does not lose proof of
    // this Discord acceptance. If that write also fails, keep the in-process
    // reconciliation entry and leave the exact claim suppressed.
    const sentinelError = await persistDeliveredSentinel(
      db,
      row,
      playerId,
      battle,
      claimMessageId,
      messageId,
      nowIso,
    );
    if (sentinelError === null) {
      delivered += 1;
      deliveredKeys.add(battle.key);
      unconfirmedDeliveries.delete(deliveryKey(row, playerId, battle.key));
      continue;
    }
    unconfirmedDeliveries.set(deliveryKey(row, playerId, battle.key), {
      battleKey: battle.key,
      claimMessageId,
      messageId,
      at: Date.now(),
    });
    addError(`Could not record a live battle delivery: ${error}`);
  }

  // A failed send or ledger write must not keep a broken subscription alive.
  if (delivered > 0) {
    const { error: seenError } = await db
      .from('guild_live_subscriptions')
      .update({ last_battle_seen_at: nowIso })
      .eq('guild_id', row.guild_id)
      .eq('channel_id', row.channel_id)
      .eq('discord_user_id', row.discord_user_id)
      .eq('player_id', playerId);
    if (seenError) {
      addError(`Could not refresh live subscription idle timestamp: ${seenError.message}`);
      logger.warn('Could not refresh live subscription idle timestamp', {
        guildId: row.guild_id,
        reason: seenError.message,
      });
    }
  }
  return { delivered, error: errors[0] ?? null };
}

/** Poll all active subscriptions, sharing one official battle-log call per player. */
export async function runLiveBattlePoll(
  client: Client,
  options: LivePollOptions = {},
): Promise<LivePollOutcome> {
  const db = options.db ?? createTrustedClient();
  const api = options.api ?? getSharedBrawlStarsClient();
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const timeoutMs = readTimeoutMs();
  const outcome: MutableLivePollOutcome = {
    activeSubscriptions: 0,
    expiredSubscriptions: 0,
    playersPolled: 0,
    collectedCandidates: 0,
    storedBattles: 0,
    deliveredMessages: 0,
    newBattles: 0,
    delivered: 0,
    failedPlayers: 0,
  };

  const rawSubscriptions: SubscriptionRow[] = [];
  const seenSubscriptions = new Set<string>();
  let afterSubscriptionId: string | null = null;
  for (let page = 0; page < MAX_SUBSCRIPTION_PAGES; page += 1) {
    let query = db
      .from('guild_live_subscriptions')
      .select(
        'id, guild_id, channel_id, discord_user_id, profile_id, player_id, started_at, last_battle_seen_at, expires_at',
      )
      .eq('active', true)
      .gt('expires_at', nowIso)
      .order('id', { ascending: true })
      .limit(SUBSCRIPTION_PAGE_SIZE);
    if (afterSubscriptionId !== null) query = query.gt('id', afterSubscriptionId);
    const { data, error } = await query;
    if (error) {
      logger.warn('Could not read active live subscriptions', { reason: error.message });
      return outcome;
    }
    const batch = (data ?? []) as SubscriptionRow[];
    for (const row of batch) {
      if (typeof row?.id !== 'string' || seenSubscriptions.has(row.id)) continue;
      seenSubscriptions.add(row.id);
      rawSubscriptions.push(row);
    }
    if (batch.length < SUBSCRIPTION_PAGE_SIZE) break;
    const lastId = rawSubscriptions[rawSubscriptions.length - 1]?.id ?? null;
    if (lastId === null || lastId === afterSubscriptionId) break;
    afterSubscriptionId = lastId;
  }

  const groups = new Map<string, SubscriptionRow[]>();
  for (const value of rawSubscriptions ?? []) {
    const row = value as SubscriptionRow | null;
    if (row === null || typeof row.id !== 'string' || typeof row.player_id !== 'string') continue;
    if (isExpired(row, now.getTime())) {
      await deactivateSubscription(db, row);
      outcome.expiredSubscriptions += 1;
      continue;
    }
    const group = groups.get(row.player_id) ?? [];
    group.push(row);
    groups.set(row.player_id, group);
    outcome.activeSubscriptions += 1;
  }

  if (groups.size === 0) return outcome;
  const players = await readPlayerRows(db, [...groups.keys()]);
  const playersById = new Map(players.map((player) => [player.id, player]));

  for (const [playerId, subscriptions] of groups) {
    const player = playersById.get(playerId);
    if (player === undefined) {
      for (const row of subscriptions) {
        await insertPoll(db, {
          guild_id: row.guild_id,
          player_id: playerId,
          status: 'failed',
          last_battle_at_before: null,
          collected_candidates: 0,
          stored_battles: 0,
          delivered_messages: 0,
          new_battles: 0,
          last_error: 'Subscribed player is no longer stored',
        });
      }
      outcome.failedPlayers += 1;
      continue;
    }

    const before = player.last_battle_at;
    const fresh: CollectedBattleLog[] = [];
    let storedBattles = 0;
    let firstError: unknown;
    let collectionFailed = false;

    try {
      storedBattles = await collectBattleLogs(
        db,
        api,
        [{ playerId, tag: player.tag }],
        null,
        timeoutMs,
        {
          // The scheduled sync can advance players.last_battle_at first. Live
          // delivery is deduped by its own ledger, so emit every official row.
          emitAllBattles: true,
          onCollected: (battle) => fresh.push(battle),
          onError: (input) => {
            collectionFailed = true;
            firstError ??= input.error;
          },
        },
      );
    } catch (error) {
      collectionFailed = true;
      firstError ??= error;
    }

    if (collectionFailed) {
      for (const row of subscriptions) {
        await insertPoll(db, {
          guild_id: row.guild_id,
          player_id: playerId,
          status: 'failed',
          last_battle_at_before: before,
          collected_candidates: fresh.length,
          stored_battles: storedBattles,
          delivered_messages: 0,
          new_battles: storedBattles,
          last_error: safeError(firstError ?? new Error('Live battle collection failed')),
        });
      }
      outcome.failedPlayers += 1;
      outcome.collectedCandidates += fresh.length;
      outcome.storedBattles += storedBattles;
      // Legacy alias must remain the running total, not just the last player.
      outcome.newBattles += storedBattles;
      continue;
    }

    const collectedCandidates = fresh.length;
    for (const row of subscriptions) {
      // The collector intentionally emits the whole official history; each
      // subscription only receives battles at or after its current start.
      const sessionBattles = battlesInSession(fresh, row.started_at);
      const delivery = await deliverBattles(
        client,
        db,
        row,
        playerId,
        player.tag,
        sessionBattles,
        nowIso,
      );
      await insertPoll(db, {
        guild_id: row.guild_id,
        player_id: playerId,
        status: delivery.error === null ? 'completed' : 'failed',
        last_battle_at_before: before,
        collected_candidates: collectedCandidates,
        stored_battles: storedBattles,
        delivered_messages: delivery.delivered,
        new_battles: storedBattles,
        ...(delivery.error === null ? {} : { last_error: delivery.error }),
      });
      outcome.delivered += delivery.delivered;
      outcome.deliveredMessages += delivery.delivered;
    }
    outcome.playersPolled += 1;
    outcome.collectedCandidates += collectedCandidates;
    outcome.storedBattles += storedBattles;
    outcome.newBattles += storedBattles;
  }

  return outcome;
}
