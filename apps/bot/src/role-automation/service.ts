/**
 * Declarative auto-role setup and reconciliation.
 *
 * All reads and writes are guild-scoped. Role mutations are restricted to the
 * `guild_managed_roles` ledger, and tier decisions use only official-derived
 * player state already stored by the trusted sync/verification paths.
 */

import { createTrustedClient } from '@brawlhub/database';
import { createLogger } from '@brawlhub/logging';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Collection, Client, Guild, GuildMember } from 'discord.js';
import { AdminServiceError, recordAdminAudit } from '../admin/service.js';
import type { AdminActor } from '../admin/types.js';
import { asNumber, asString, record, requireOk } from '../clubs/service.js';
import { readGuildMembershipRoles } from '../club-roles/service.js';
import { selectGuildMainLinks } from '../ranked-roles/service.js';
import {
  listActiveVerifiedLinksForDiscordUsers,
  listGuildVerifiedLinks,
} from '../verification/service.js';
import {
  planLedgerRoleChanges,
  selectStaleAssignmentRoleIds,
  type LedgerRoleChanges,
} from './changes.js';
import {
  candidateRoleNames,
  computeDesiredTierKeys,
  DEFAULT_TIER_KEYS,
  defaultRoleName,
  hasKnownTierSource,
  isRoleKind,
  priorityFor,
  ROLE_KINDS,
  ROLE_KIND_LABELS,
  roleColor,
  type RoleKind,
  type TierSource,
} from './tiers.js';

const logger = createLogger('bot/role-automation');
const SNOWFLAKE_PATTERN = /^\d{17,20}$/;
const ROLE_REASON = 'BrawlHub auto roles';
// One guild has several config rows (role kind × tier), so a single capped
// response could cover only a handful of guilds. Page the distinct guild scope.
const CONFIGURED_GUILD_PAGE_SIZE = 1000;
const MAX_CONFIGURED_GUILD_PAGES = 1000;

const PLAYER_COLUMNS = [
  'id',
  'trophies',
  'exp_level',
  'fame',
  'three_vs_three_victories',
  'solo_victories',
  'duo_victories',
  'ranked_rank_name',
  'brawler_count',
].join(', ');

const ROLE_PAGE_SIZE = 500;
const MAX_ROLE_PAGES = 40;

interface PagedRoleQuery<T> extends PromiseLike<{ data: T[] | null; error: unknown }> {
  order(column: string, options?: { readonly ascending?: boolean }): PagedRoleQuery<T>;
  or(filter: string): PagedRoleQuery<T>;
  limit(count: number): PagedRoleQuery<T>;
}

function roleRowKey(value: unknown, columns: readonly string[]): string {
  const row = record(value) ?? {};
  return JSON.stringify(columns.map((column) => row[column] ?? null));
}

function quotePostgrestValue(value: string): string {
  return `"${value.replace(/[\\"]/g, '\\$&')}"`;
}

/** Lexicographic `strictly after` filter for a row ordered ascending by `columns`. */
function keysetFilter(columns: readonly string[], lastRow: unknown): string {
  const row = record(lastRow) ?? {};
  const values = columns.map((column) => {
    const raw = row[column];
    return quotePostgrestValue(raw === null || raw === undefined ? '' : String(raw));
  });
  const branches = columns.map((column, index) => {
    const clause = `${column}.gt.${values[index]}`;
    if (index === 0) return clause;
    const prefix = columns
      .slice(0, index)
      .map((prefixColumn, position) => `${prefixColumn}.eq.${values[position]}`);
    return `and(${[...prefix, clause].join(',')})`;
  });
  return `or(${branches.join(',')})`;
}

function chunkRoleValues<T>(values: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push([...values.slice(index, index + size)]);
  }
  return chunks;
}

/** Keyset paging so concurrent assignment writes cannot shift a page boundary. */
async function readPagedRoleRows<T>(
  context: string,
  build: () => PagedRoleQuery<T>,
  orderColumns: readonly string[],
): Promise<T[]> {
  const rows: T[] = [];
  const seen = new Set<string>();
  let cursor: unknown = null;
  for (let page = 0; page < MAX_ROLE_PAGES; page += 1) {
    let query = build();
    for (const column of orderColumns) query = query.order(column, { ascending: true });
    if (cursor !== null) query = query.or(keysetFilter(orderColumns, cursor));
    const { data, error } = await query.limit(ROLE_PAGE_SIZE);
    requireOk(error as { message?: string } | null | undefined, context);
    const batch = Array.isArray(data) ? data : [];
    for (const row of batch) {
      const key = roleRowKey(row, orderColumns);
      if (seen.has(key)) throw new Error(`${context}: repeated row across pages`);
      seen.add(key);
      rows.push(row);
    }
    if (batch.length < ROLE_PAGE_SIZE) return rows;
    cursor = batch[batch.length - 1];
  }
  throw new Error(`${context}: page limit exceeded`);
}

/** Set by `reconcileAllConfiguredRoles` for the post-verification hook. */
let cachedClient: Client | null = null;

export function setRoleAutomationClient(client: Client): void {
  cachedClient = client;
}

export type RoleAutomationGuildFilter = (guildId: string) => boolean | Promise<boolean>;

export interface RoleAutomationOptions {
  readonly db?: SupabaseClient;
  readonly client?: Client;
  /** Optional per-guild switch used by scheduled fan-out passes. */
  readonly guildFilter?: RoleAutomationGuildFilter;
}

export interface AutoRoleConfig {
  readonly guildId: string;
  readonly kind: RoleKind;
  readonly tierKey: string;
  readonly roleId: string;
  readonly enabled: boolean;
  readonly priority: number;
}

export interface AutoRoleSetupSummary {
  readonly guildId: string;
  readonly configuredRoles: number;
  readonly createdRoles: number;
  readonly reusedRoles: number;
  readonly managedRoles: number;
  readonly kinds: readonly string[];
  readonly tiers: Readonly<Record<RoleKind, readonly string[]>>;
  readonly channelId: string | null;
}

export interface ReconcileCounts {
  readonly rolesAdded: number;
  readonly rolesRemoved: number;
  readonly rolesUnchanged: number;
  readonly errorCount: number;
  readonly membersNotFound: number;
}

export interface GuildRoleReconcileResult extends ReconcileCounts {
  readonly guildId: string;
  readonly runId: string | null;
  readonly configuredRoles: number;
  readonly managedRoles: number;
  readonly usersProcessed: number;
}

export interface ReconcileAllRolesResult extends ReconcileCounts {
  readonly guilds: number;
  readonly configuredGuilds: number;
}

export type MemberHookKind =
  | 'ok'
  | 'invalid-user'
  | 'guild-unavailable'
  | 'not-configured'
  | 'not-verified'
  | 'not-member';

export interface MemberHookResult extends ReconcileCounts {
  readonly kind: MemberHookKind;
}

interface MutableCounts {
  rolesAdded: number;
  rolesRemoved: number;
  rolesUnchanged: number;
  errorCount: number;
  membersNotFound: number;
}

interface MainLink {
  readonly discordUserId: string;
  readonly playerId: string;
  readonly isMain: boolean;
}

interface PlayerData {
  readonly id: string;
  readonly source: TierSource;
}

interface ActiveAssignment {
  readonly discordUserId: string;
  readonly discordRoleId: string;
  readonly profileId: string | null;
  readonly playerId: string | null;
  readonly sourceKind: RoleKind;
  readonly sourceId: string | null;
}

interface DesiredRole {
  readonly kind: RoleKind;
  readonly tierKey: string;
  readonly roleId: string;
}

interface DesiredAssignment {
  readonly discordUserId: string;
  readonly profileId: string | null;
  readonly playerId: string | null;
  readonly roles: ReadonlyMap<string, DesiredRole>;
  /**
   * Configured kinds whose official source value is missing. Existing managed
   * roles for these kinds are preserved because removal would be a guess.
   */
  readonly unknownKinds: ReadonlySet<RoleKind>;
}

interface ReconcileContext {
  readonly configs: readonly AutoRoleConfig[];
  readonly ledger: ReadonlyMap<string, RoleKind>;
  readonly links: readonly MainLink[];
  readonly profiles: ReadonlyMap<string, string>;
  readonly players: ReadonlyMap<string, PlayerData>;
  readonly membershipRoles: ReadonlyMap<string, string>;
  readonly assignments: ReadonlyMap<string, ReadonlyMap<string, ActiveAssignment>>;
}

function dbFor(options: RoleAutomationOptions): SupabaseClient {
  return options.db ?? createTrustedClient();
}

function requireGuildId(guildId: string): string {
  const trimmed = guildId.trim();
  if (!SNOWFLAKE_PATTERN.test(trimmed)) {
    throw new AdminServiceError('invalid_guild', 'A valid Discord guild is required.');
  }
  return trimmed;
}

function requireRoleId(roleId: string, context: string): string {
  const trimmed = roleId.trim();
  if (!SNOWFLAKE_PATTERN.test(trimmed)) {
    throw new AdminServiceError('invalid_role', `${context} is not a valid Discord role.`);
  }
  return trimmed;
}

function freshCounts(): MutableCounts {
  return { rolesAdded: 0, rolesRemoved: 0, rolesUnchanged: 0, errorCount: 0, membersNotFound: 0 };
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.trim() !== ''))];
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 2000);
}

function parseStringMap(value: unknown): Record<string, string> {
  const source = record(value);
  if (source === null) return {};
  const map: Record<string, string> = {};
  for (const [key, item] of Object.entries(source)) {
    const roleId = asString(item);
    if (roleId !== null && SNOWFLAKE_PATTERN.test(roleId)) map[key] = roleId;
  }
  return map;
}

function parseConfigRow(value: unknown): AutoRoleConfig | null {
  const row = record(value);
  if (row === null) return null;
  const guildId = asString(row['guild_id']);
  const kind = row['role_kind'];
  const tierKey = asString(row['tier_key']);
  const roleId = asString(row['discord_role_id']);
  if (
    guildId === null ||
    !isRoleKind(kind) ||
    tierKey === null ||
    tierKey.trim() === '' ||
    roleId === null ||
    !SNOWFLAKE_PATTERN.test(roleId)
  ) {
    return null;
  }
  return {
    guildId,
    kind,
    tierKey,
    roleId,
    enabled: row['enabled'] !== false,
    priority: asNumber(row['priority']) ?? 0,
  };
}

function parseAssignmentRow(value: unknown): ActiveAssignment | null {
  const row = record(value);
  if (row === null) return null;
  const discordUserId = asString(row['discord_user_id']);
  const discordRoleId = asString(row['discord_role_id']);
  const kind = row['source_kind'];
  if (
    discordUserId === null ||
    discordRoleId === null ||
    !isRoleKind(kind)
  ) {
    return null;
  }
  return {
    discordUserId,
    discordRoleId,
    profileId: asString(row['profile_id']),
    playerId: asString(row['player_id']),
    sourceKind: kind,
    sourceId: asString(row['source_id']),
  };
}

function parsePlayerRow(value: unknown): PlayerData | null {
  const row = record(value);
  if (row === null) return null;
  const id = asString(row['id']);
  if (id === null) return null;
  return {
    id,
    source: {
      trophies: asNumber(row['trophies']),
      level: asNumber(row['exp_level']),
      fame: asNumber(row['fame']),
      vsVictories: asNumber(row['three_vs_three_victories']),
      soloVictories: asNumber(row['solo_victories']),
      duoVictories: asNumber(row['duo_victories']),
      rankedRankName: asString(row['ranked_rank_name']),
      brawlerCount: asNumber(row['brawler_count']),
    },
  };
}

async function loadConfigs(
  guildId: string,
  db: SupabaseClient,
  enabledOnly: boolean,
): Promise<AutoRoleConfig[]> {
  const query = db
    .from('guild_auto_role_configs')
    .select('guild_id, role_kind, tier_key, discord_role_id, enabled, priority')
    .eq('guild_id', guildId);
  const result = enabledOnly ? await query.eq('enabled', true) : await query;
  requireOk(result.error, 'Read auto role configuration');
  return (result.data ?? [])
    .map(parseConfigRow)
    .filter((config): config is AutoRoleConfig => config !== null)
    .sort((a, b) => a.priority - b.priority || a.kind.localeCompare(b.kind));
}

async function loadLedger(guildId: string, db: SupabaseClient): Promise<Map<string, RoleKind>> {
  const result = await db
    .from('guild_managed_roles')
    .select('guild_id, discord_role_id, role_kind')
    .eq('guild_id', guildId);
  requireOk(result.error, 'Read managed role ledger');
  const ledger = new Map<string, RoleKind>();
  for (const value of result.data ?? []) {
    const row = record(value);
    const roleId = asString(row?.['discord_role_id']);
    const kind = row?.['role_kind'];
    if (roleId !== null && SNOWFLAKE_PATTERN.test(roleId) && isRoleKind(kind)) {
      ledger.set(roleId, kind);
    }
  }
  return ledger;
}

async function loadAssignments(
  guildId: string,
  db: SupabaseClient,
): Promise<Map<string, Map<string, ActiveAssignment>>> {
  const data = await readPagedRoleRows<unknown>(
    'Read active role assignments',
    () => db
      .from('guild_role_assignments')
      .select(
        'guild_id, discord_user_id, discord_role_id, profile_id, player_id, source_kind, source_id, assigned_at',
      )
      .eq('guild_id', guildId)
      .is('revoked_at', null) as unknown as PagedRoleQuery<unknown>,
    ['guild_id', 'discord_user_id', 'discord_role_id', 'assigned_at'],
  );
  const assignments = new Map<string, Map<string, ActiveAssignment>>();
  for (const value of data) {
    const assignment = parseAssignmentRow(value);
    if (assignment === null) continue;
    const byRole = assignments.get(assignment.discordUserId) ?? new Map<string, ActiveAssignment>();
    byRole.set(assignment.discordRoleId, assignment);
    assignments.set(assignment.discordUserId, byRole);
  }
  return assignments;
}

async function loadMainLinks(
  guildId: string,
  db: SupabaseClient,
  discordUserIds: readonly string[] = [],
): Promise<MainLink[]> {
  // Registered clubs remain the club-rank source. Stat/verified roles also
  // follow verified guild members who are not in any tracked club.
  const [clubLinks, memberLinks] = await Promise.all([
    listGuildVerifiedLinks(guildId, { db }),
    listActiveVerifiedLinksForDiscordUsers(discordUserIds, { db }),
  ]);
  const merged = new Map<string, (typeof clubLinks)[number]>();
  for (const link of [...clubLinks, ...memberLinks]) {
    const key = `${link.discordUserId}:${link.playerId}`;
    const existing = merged.get(key);
    if (existing === undefined || (!existing.isMain && link.isMain)) merged.set(key, link);
  }
  const links = [...merged.values()];
  const mains = selectGuildMainLinks(
    links.map((link) => ({
      discordUserId: link.discordUserId,
      playerId: link.playerId,
      isMain: link.isMain,
    })),
  );
  const byUser = new Map<string, MainLink>(
    mains.map((link) => [
      link.discordUserId,
      {
        discordUserId: link.discordUserId,
        playerId: link.playerId,
        isMain: link.isMain,
      },
    ]),
  );

  // A freshly verified first account can still be unmarked. Use the newest
  // active link instead of dropping that member from role automation.
  for (const link of links) {
    if (byUser.has(link.discordUserId)) continue;
    const candidates = links.filter((candidate) => candidate.discordUserId === link.discordUserId);
    const fallback = [...candidates].sort((a, b) => {
      const byTime = (b.verifiedAt ?? '').localeCompare(a.verifiedAt ?? '');
      return byTime !== 0 ? byTime : a.playerId.localeCompare(b.playerId);
    })[0];
    if (fallback === undefined) continue;
    byUser.set(fallback.discordUserId, {
      discordUserId: fallback.discordUserId,
      playerId: fallback.playerId,
      isMain: false,
    });
  }
  return [...byUser.values()];
}

async function loadProfiles(
  db: SupabaseClient,
  discordUserIds: readonly string[],
): Promise<Map<string, string>> {
  const ids = unique(discordUserIds);
  const profiles = new Map<string, string>();
  if (ids.length === 0) return profiles;
  for (const chunk of chunkRoleValues(ids, ROLE_PAGE_SIZE)) {
    const data = await readPagedRoleRows<unknown>(
      'Read profiles for role assignments',
      () => db
        .from('profiles')
        .select('id, discord_user_id')
        .in('discord_user_id', chunk) as unknown as PagedRoleQuery<unknown>,
      ['id', 'discord_user_id'],
    );
    for (const value of data) {
      const row = record(value);
      const profileId = asString(row?.['id']);
      const discordUserId = asString(row?.['discord_user_id']);
      if (profileId !== null && discordUserId !== null) profiles.set(discordUserId, profileId);
    }
  }
  return profiles;
}

async function loadPlayers(
  db: SupabaseClient,
  playerIds: readonly string[],
): Promise<Map<string, PlayerData>> {
  const ids = unique(playerIds);
  const players = new Map<string, PlayerData>();
  if (ids.length === 0) return players;
  for (const chunk of chunkRoleValues(ids, ROLE_PAGE_SIZE)) {
    const data = await readPagedRoleRows<unknown>(
      'Read official player fields for auto roles',
      () => db
        .from('players')
        .select(PLAYER_COLUMNS)
        .in('id', chunk) as unknown as PagedRoleQuery<unknown>,
      ['id'],
    );
    for (const value of data) {
      const player = parsePlayerRow(value);
      if (player !== null) players.set(player.id, player);
    }
  }
  return players;
}

async function loadReconcileContext(
  guildId: string,
  db: SupabaseClient,
  discordUserIds: readonly string[] = [],
): Promise<ReconcileContext> {
  const [configs, ledger, links] = await Promise.all([
    loadConfigs(guildId, db, true),
    loadLedger(guildId, db),
    loadMainLinks(guildId, db, discordUserIds),
  ]);
  const [profiles, players, membershipRoles, assignments] = await Promise.all([
    loadProfiles(db, links.map((link) => link.discordUserId)),
    loadPlayers(db, links.map((link) => link.playerId)),
    readGuildMembershipRoles(guildId, links.map((link) => link.playerId), { db }),
    loadAssignments(guildId, db),
  ]);
  const clubRanks = new Map<string, string>();
  for (const [playerId, rank] of membershipRoles) clubRanks.set(playerId, rank);
  return { configs, ledger, links, profiles, players, membershipRoles: clubRanks, assignments };
}

function buildDesiredAssignments(context: ReconcileContext): Map<string, DesiredAssignment> {
  const configsByKind = new Map<RoleKind, AutoRoleConfig[]>();
  for (const config of context.configs) {
    if (context.ledger.get(config.roleId) !== config.kind) continue;
    const list = configsByKind.get(config.kind) ?? [];
    list.push(config);
    configsByKind.set(config.kind, list);
  }

  const desired = new Map<string, DesiredAssignment>();
  for (const link of context.links) {
    const player = context.players.get(link.playerId);
    const clubRank = context.membershipRoles.get(link.playerId);
    const source: TierSource = {
      ...(player?.source ?? {}),
      verified: true,
      clubRoles: clubRank === undefined ? [] : [clubRank],
    };
    const roles = new Map<string, DesiredRole>();
    const unknownKinds = new Set<RoleKind>();
    for (const [kind, configs] of configsByKind) {
      if (!hasKnownTierSource(kind, source)) unknownKinds.add(kind);
      const keys = computeDesiredTierKeys(
        kind,
        source,
        configs.map((config) => config.tierKey),
      );
      for (const tierKey of keys) {
        const config = configs.find((candidate) => candidate.tierKey === tierKey);
        if (config === undefined) continue;
        roles.set(config.roleId, { kind, tierKey, roleId: config.roleId });
      }
    }

    desired.set(link.discordUserId, {
      discordUserId: link.discordUserId,
      profileId: context.profiles.get(link.discordUserId) ?? null,
      playerId: link.playerId,
      roles,
      unknownKinds,
    });
  }
  return desired;
}

type MemberLookup =
  | { readonly status: 'found'; readonly member: GuildMember }
  | { readonly status: 'missing'; readonly error: string | null }
  | { readonly status: 'unresolved'; readonly error: string };

/** Discord reports Unknown Member as 10007 / 404; other failures are not proof of absence. */
function isConfirmedMemberMissing(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; status?: unknown; message?: unknown };
  return (
    candidate.code === 10007 ||
    candidate.status === 404 ||
    (typeof candidate.message === 'string' && /unknown member/i.test(candidate.message))
  );
}

async function lookupMember(guild: Guild, discordUserId: string): Promise<MemberLookup> {
  try {
    const member = await guild.members.fetch(discordUserId);
    return member == null
      ? { status: 'missing', error: null }
      : { status: 'found', member };
  } catch (error) {
    if (isConfirmedMemberMissing(error)) {
      return { status: 'missing', error: errorMessage(error) };
    }
    return { status: 'unresolved', error: errorMessage(error) };
  }
}

/** Found-only lookup for the single-user hook, which never closes ledger rows. */
async function fetchMember(guild: Guild, discordUserId: string): Promise<GuildMember | null> {
  const lookup = await lookupMember(guild, discordUserId);
  return lookup.status === 'found' ? lookup.member : null;
}

const MANAGE_ROLES_BIT = 1n << 5n;

/**
 * Re-read the bot's own permissions and hierarchy immediately before a role
 * mutation. If Discord does not expose the bot member (for example in a test
 * double), fall back to the existing behavior and let Discord reject the write.
 */
function assertRoleMutationAllowed(member: GuildMember, changes: LedgerRoleChanges): void {
  const targetRoleIds = [...new Set([...changes.removeRoleIds, ...changes.addRoleIds])];
  if (targetRoleIds.length === 0) return;

  const bot = member.guild?.members?.me;
  if (bot === undefined || bot === null) return;
  if (!bot.permissions.has(MANAGE_ROLES_BIT)) {
    throw new Error('Bot lacks Manage Roles permission');
  }

  const highestPosition = bot.roles.highest.position;
  for (const roleId of targetRoleIds) {
    const role = member.guild?.roles?.cache?.get(roleId);
    if (role !== undefined && role.position >= highestPosition) {
      throw new Error(`Managed role ${roleId} is not below the bot's highest role`);
    }
  }
}

async function mutateRolePlan(
  member: GuildMember,
  changes: LedgerRoleChanges,
  counts: MutableCounts,
): Promise<{ readonly added: string[]; readonly removed: string[] }> {
  assertRoleMutationAllowed(member, changes);

  const added: string[] = [];
  const removed: string[] = [];

  for (const roleId of changes.removeRoleIds) {
    if (!member.roles.cache.has(roleId)) continue;
    try {
      await member.roles.remove(roleId, ROLE_REASON);
      removed.push(roleId);
      counts.rolesRemoved += 1;
    } catch (error) {
      counts.errorCount += 1;
      logger.warn('Could not remove a managed role', { roleId, error: errorMessage(error) });
    }
  }

  for (const roleId of changes.addRoleIds) {
    if (member.roles.cache.has(roleId)) continue;
    try {
      await member.roles.add(roleId, ROLE_REASON);
      added.push(roleId);
      counts.rolesAdded += 1;
    } catch (error) {
      counts.errorCount += 1;
      logger.warn('Could not add a managed role', { roleId, error: errorMessage(error) });
    }
  }

  counts.rolesUnchanged += changes.unchangedRoleIds.length;
  return { added, removed };
}

async function revokeAssignments(
  db: SupabaseClient,
  guildId: string,
  discordUserId: string,
  roleIds: readonly string[],
): Promise<void> {
  const revokedAt = new Date().toISOString();
  for (const roleId of unique(roleIds)) {
    const result = await db
      .from('guild_role_assignments')
      .update({ revoked_at: revokedAt })
      .eq('guild_id', guildId)
      .eq('discord_user_id', discordUserId)
      .eq('discord_role_id', roleId)
      .is('revoked_at', null);
    requireOk(result.error, 'Revoke role assignment');
  }
}

async function writeAssignmentChanges(
  input: {
    readonly db: SupabaseClient;
    readonly guildId: string;
    readonly discordUserId: string;
    readonly desired: DesiredAssignment | undefined;
    readonly active: ReadonlyMap<string, ActiveAssignment> | undefined;
    readonly added: readonly string[];
    readonly removed: readonly string[];
    readonly heldRoleIds: readonly string[];
  },
): Promise<void> {
  const staleRoleIds = selectStaleAssignmentRoleIds({
    activeRoleIds: [...(input.active?.keys() ?? [])],
    desiredRoleIds: input.desired === undefined ? [] : [...input.desired.roles.keys()],
    heldRoleIds: input.heldRoleIds,
  });
  await revokeAssignments(input.db, input.guildId, input.discordUserId, [
    ...input.removed,
    ...staleRoleIds,
  ]);

  const assignedAt = new Date().toISOString();
  for (const roleId of unique(input.added)) {
    if (input.active?.has(roleId) === true) continue;
    const meta = input.desired?.roles.get(roleId);
    if (meta === undefined) continue;
    const result = await input.db.from('guild_role_assignments').insert({
      guild_id: input.guildId,
      discord_user_id: input.discordUserId,
      profile_id: input.desired?.profileId ?? null,
      player_id: input.desired?.playerId ?? null,
      discord_role_id: roleId,
      source_kind: meta.kind,
      source_id: meta.tierKey,
      assigned_at: assignedAt,
    });
    requireOk(result.error, 'Record role assignment');
  }
}

/**
 * An unverified role follows the inverse of a verified main link: keep it for
 * members who are still unlinked, and let the ledger plan remove it from a
 * member who just became verified. This never adds the role to arbitrary
 * members during a full reconcile; the join handler owns initial assignment.
 */
function preservedUnverifiedRoles(input: {
  readonly member: GuildMember;
  readonly context: ReconcileContext;
  readonly addUnverifiedRoles?: boolean;
}): DesiredRole[] {
  if (input.context.links.some((link) => link.discordUserId === input.member.id)) return [];
  return input.context.configs
    .filter(
      (config) =>
        config.kind === 'unverified' &&
        input.context.ledger.get(config.roleId) === 'unverified' &&
        (input.addUnverifiedRoles === true || input.member.roles.cache.has(config.roleId)),
    )
    .map((config) => ({
      kind: 'unverified' as const,
      tierKey: 'unverified',
      roleId: config.roleId,
    }));
}

/**
 * Keep managed roles whose official source is currently missing. Without this,
 * a sync that skips optional profile fields (or a migration that nulled them)
 * would look identical to "below every threshold" and silently strip roles.
 * Roles are only preserved while the member still holds them; unknown sources
 * never grant a new role.
 */
function preservedUnknownSourceRoles(input: {
  readonly member: GuildMember;
  readonly context: ReconcileContext;
  readonly desired: DesiredAssignment | undefined;
}): DesiredRole[] {
  if (input.desired === undefined || input.desired.unknownKinds.size === 0) return [];
  const roles: DesiredRole[] = [];
  for (const config of input.context.configs) {
    if (!input.desired.unknownKinds.has(config.kind)) continue;
    if (input.context.ledger.get(config.roleId) !== config.kind) continue;
    if (!input.member.roles.cache.has(config.roleId)) continue;
    roles.push({ kind: config.kind, tierKey: config.tierKey, roleId: config.roleId });
  }
  return roles;
}

async function applyForMember(input: {
  readonly guildId: string;
  readonly member: GuildMember;
  readonly desired: DesiredAssignment | undefined;
  readonly context: ReconcileContext;
  readonly db: SupabaseClient;
  readonly counts: MutableCounts;
  readonly addUnverifiedRoles?: boolean;
}): Promise<void> {
  const roles = new Map(input.desired?.roles ?? []);
  let effectiveDesired: DesiredAssignment | undefined = input.desired;
  for (const role of [
    ...preservedUnverifiedRoles(input),
    ...preservedUnknownSourceRoles({
      member: input.member,
      context: input.context,
      desired: input.desired,
    }),
  ]) {
    if (roles.has(role.roleId)) continue;
    roles.set(role.roleId, role);
    effectiveDesired = {
      discordUserId: input.member.id,
      profileId: input.desired?.profileId ?? null,
      playerId: input.desired?.playerId ?? null,
      roles,
      unknownKinds: input.desired?.unknownKinds ?? new Set<RoleKind>(),
    };
  }
  const changes = planLedgerRoleChanges({
    desiredRoleIds: effectiveDesired === undefined ? [] : [...effectiveDesired.roles.keys()],
    heldRoleIds: [...input.member.roles.cache.keys()],
    managedRoleIds: [...input.context.ledger.keys()],
  });
  const applied = await mutateRolePlan(input.member, changes, input.counts);
  await writeAssignmentChanges({
    db: input.db,
    guildId: input.guildId,
    discordUserId: input.member.id,
    desired: effectiveDesired,
    active: input.context.assignments.get(input.member.id),
    added: applied.added,
    removed: applied.removed,
    heldRoleIds: [...input.member.roles.cache.keys()],
  });
}

type ApplyForMemberInput = Parameters<typeof applyForMember>[0];

/** One bad member must not stop the remaining reconciliation work. */
async function applyForMemberSafely(
  input: ApplyForMemberInput,
  partialErrors: string[],
): Promise<void> {
  try {
    await applyForMember(input);
  } catch (error) {
    input.counts.errorCount += 1;
    const message = errorMessage(error);
    partialErrors.push(`${input.member.id}: ${message}`);
    logger.warn('Could not reconcile roles for a member', {
      guildId: input.guildId,
      discordUserId: input.member.id,
      error: message,
    });
  }
}

async function startSyncRun(guildId: string, db: SupabaseClient): Promise<string> {
  const result = await db
    .from('guild_role_sync_runs')
    .insert({ guild_id: guildId, status: 'running', started_at: new Date().toISOString() })
    .select('id')
    .single();
  requireOk(result.error, 'Start role sync run');
  const runId = asString(record(result.data)?.['id']);
  if (runId === null) throw new Error('Role sync run was not created');
  return runId;
}

async function finishSyncRun(input: {
  readonly db: SupabaseClient;
  readonly runId: string;
  readonly guildId: string;
  readonly status: 'completed' | 'partial' | 'failed';
  readonly counts: MutableCounts;
  readonly lastError?: string;
}): Promise<void> {
  const patch: Record<string, unknown> = {
    status: input.status,
    finished_at: new Date().toISOString(),
    roles_added: input.counts.rolesAdded,
    roles_removed: input.counts.rolesRemoved,
    roles_unchanged: input.counts.rolesUnchanged,
    error_count: input.counts.errorCount,
  };
  if (input.lastError !== undefined) patch['last_error'] = input.lastError;
  const result = await input.db
    .from('guild_role_sync_runs')
    .update(patch)
    .eq('id', input.runId)
    .eq('guild_id', input.guildId);
  requireOk(result.error, 'Finish role sync run');
}

/**
 * Create/reuse and record every default role for a guild. The verification
 * message itself is still owned by `setupGuildAutomation`; this function only
 * writes the declarative configuration and its managed-role ledger.
 */
export async function setupGuildAutoRoles(
  guild: Guild,
  actor: AdminActor,
  channelId?: string,
  options: RoleAutomationOptions = {},
): Promise<AutoRoleSetupSummary> {
  const guildId = requireGuildId(guild.id);
  if (channelId !== undefined) requireRoleId(channelId, 'The verification channel');
  const db = dbFor(options);
  await guild.roles.fetch();

  const settings = await db
    .from('guild_settings')
    .select('verified_role_id, unverified_role_id, ranked_role_ids, club_role_ids')
    .eq('guild_id', guildId)
    .maybeSingle();
  requireOk(settings.error, 'Read role settings for auto setup');
  const legacy = record(settings.data);
  const verifiedRoleId = asString(legacy?.['verified_role_id']);
  const unverifiedRoleId = asString(legacy?.['unverified_role_id']);
  const rankedRoleIds = parseStringMap(legacy?.['ranked_role_ids']);
  const clubRoleIds = parseStringMap(legacy?.['club_role_ids']);

  const configRows: Record<string, unknown>[] = [];
  const ledgerRows: Record<string, unknown>[] = [];
  const managed = new Set<string>();
  let createdRoles = 0;
  let reusedRoles = 0;

  for (const { kind } of ROLE_KINDS) {
    const tierKeys = DEFAULT_TIER_KEYS[kind];
    for (const [tierIndex, tierKey] of tierKeys.entries()) {
      let legacyRoleId: string | null = null;
      if (kind === 'verify') legacyRoleId = verifiedRoleId;
      else if (kind === 'unverified') legacyRoleId = unverifiedRoleId;
      else if (kind === 'ranked') legacyRoleId = rankedRoleIds[tierKey.toUpperCase()] ?? null;
      else if (kind === 'club') legacyRoleId = clubRoleIds[tierKey] ?? null;

      const resolved = await resolveOrCreateRole(guild, kind, tierKey, legacyRoleId);
      if (resolved.created) createdRoles += 1;
      else reusedRoles += 1;

      configRows.push({
        guild_id: guildId,
        role_kind: kind,
        tier_key: tierKey,
        discord_role_id: resolved.roleId,
        enabled: true,
        priority: priorityFor(kind, tierIndex),
        updated_at: new Date().toISOString(),
      });
      if (!managed.has(resolved.roleId)) {
        managed.add(resolved.roleId);
        ledgerRows.push({
          guild_id: guildId,
          discord_role_id: resolved.roleId,
          role_kind: kind,
          created_by_profile_id: actor.profileId,
        });
      }
    }
  }

  const savedConfigs = await db.from('guild_auto_role_configs').upsert(configRows, {
    onConflict: 'guild_id,role_kind,tier_key',
  });
  requireOk(savedConfigs.error, 'Save auto role configuration');
  const savedLedger = await db.from('guild_managed_roles').upsert(ledgerRows, {
    onConflict: 'guild_id,discord_role_id',
  });
  requireOk(savedLedger.error, 'Save managed role ledger');

  await recordAdminAudit(
    {
      actor,
      action: 'guild.auto_roles.setup',
      targetType: 'guild',
      targetId: guildId,
      guildId,
      details: {
        configuredRoles: configRows.length,
        managedRoles: managed.size,
        createdRoles,
        reusedRoles,
        channelId: channelId ?? null,
        kinds: ROLE_KINDS.map((entry) => entry.kind),
      },
    },
    { db, guildId },
  );

  logger.info('Declarative auto roles set up', {
    guildId,
    configuredRoles: configRows.length,
    managedRoles: managed.size,
  });

  return {
    guildId,
    configuredRoles: configRows.length,
    createdRoles,
    reusedRoles,
    managedRoles: managed.size,
    kinds: ROLE_KINDS.map((entry) => ROLE_KIND_LABELS[entry.kind]),
    tiers: DEFAULT_TIER_KEYS,
    channelId: channelId ?? null,
  };
}

async function resolveOrCreateRole(
  guild: Guild,
  kind: RoleKind,
  tierKey: string,
  legacyRoleId: string | null,
): Promise<{ readonly roleId: string; readonly created: boolean }> {
  const names = candidateRoleNames(kind, tierKey);
  let existing =
    legacyRoleId === null ? null : guild.roles.cache.get(legacyRoleId) ?? null;
  if (existing !== null && existing.managed) existing = null;
  if (existing === null) {
    for (const name of names) {
      const candidate = guild.roles.cache.find((role) => role.name === name && !role.managed);
      if (candidate !== undefined) {
        existing = candidate;
        break;
      }
    }
  }
  if (existing !== null) return { roleId: existing.id, created: false };

  const created = await guild.roles.create({
    name: names[0] ?? defaultRoleName(kind, tierKey),
    color: roleColor(kind, tierKey),
    hoist: false,
    mentionable: true,
    reason: 'BrawlHub /auto setup managed role',
  });
  return { roleId: requireRoleId(created.id, 'The created role'), created: true };
}

/** Reuse or create the unverified role without touching any other configuration. */
export async function ensureUnverifiedRole(
  guild: Guild,
  configuredRoleId: string | null,
): Promise<string> {
  await guild.roles.fetch();
  return (await resolveOrCreateRole(guild, 'unverified', 'unverified', configuredRoleId)).roleId;
}

function requireRuleTier(kind: RoleKind, tierKey: string): string {
  const parsed = tierKey.trim();
  if (!DEFAULT_TIER_KEYS[kind].includes(parsed)) {
    throw new AdminServiceError(
      'invalid_tier',
      `${ROLE_KIND_LABELS[kind]} does not support the tier ${tierKey || '(empty)'}.`,
    );
  }
  return parsed;
}

/** All rules for a guild, including disabled rows, ordered by priority. */
export async function listAutoRoleRules(
  guildId: string,
  options: RoleAutomationOptions = {},
): Promise<AutoRoleConfig[]> {
  return loadConfigs(requireGuildId(guildId), dbFor(options), false);
}

/** One rule by its declarative key; no defaults are rewritten. */
export async function getAutoRoleRule(
  guildId: string,
  kind: RoleKind,
  tierKey: string,
  options: RoleAutomationOptions = {},
): Promise<AutoRoleConfig | null> {
  const parsedGuildId = requireGuildId(guildId);
  const parsedTier = requireRuleTier(kind, tierKey);
  const rules = await listAutoRoleRules(parsedGuildId, options);
  return rules.find((rule) => rule.kind === kind && rule.tierKey === parsedTier) ?? null;
}

/** Upsert one rule and its ledger entry; unrelated kinds/tiers are untouched. */
export async function saveAutoRoleRule(
  input: {
    readonly guildId: string;
    readonly kind: RoleKind;
    readonly tierKey: string;
    readonly roleId: string;
    readonly actor: AdminActor;
  },
  options: RoleAutomationOptions = {},
): Promise<AutoRoleConfig> {
  const guildId = requireGuildId(input.guildId);
  if (!isRoleKind(input.kind)) {
    throw new AdminServiceError('invalid_role_kind', 'Choose a supported auto-role kind.');
  }
  const tierKey = requireRuleTier(input.kind, input.tierKey);
  const roleId = requireRoleId(input.roleId, 'The auto-role');
  const db = dbFor(options);
  const tierIndex = DEFAULT_TIER_KEYS[input.kind].indexOf(tierKey);
  const priority = priorityFor(input.kind, Math.max(0, tierIndex));
  const config = {
    guild_id: guildId,
    role_kind: input.kind,
    tier_key: tierKey,
    discord_role_id: roleId,
    enabled: true,
    priority,
    updated_at: new Date().toISOString(),
  };
  const savedConfig = await db.from('guild_auto_role_configs').upsert(config, {
    onConflict: 'guild_id,role_kind,tier_key',
  });
  requireOk(savedConfig.error, 'Save auto role rule');
  const savedLedger = await db.from('guild_managed_roles').upsert(
    {
      guild_id: guildId,
      discord_role_id: roleId,
      role_kind: input.kind,
      created_by_profile_id: input.actor.profileId,
    },
    { onConflict: 'guild_id,discord_role_id' },
  );
  requireOk(savedLedger.error, 'Save managed role ledger');
  await recordAdminAudit(
    {
      actor: input.actor,
      action: 'guild.auto_roles.rule_set',
      targetType: 'guild',
      targetId: guildId,
      guildId,
      details: { kind: input.kind, tierKey, discordRoleId: roleId },
    },
    { db, guildId },
  );
  return {
    guildId,
    kind: input.kind,
    tierKey,
    roleId,
    enabled: true,
    priority,
  };
}

/** Remove one rule without changing any other configured default. */
export async function clearAutoRoleRule(
  input: {
    readonly guildId: string;
    readonly kind: RoleKind;
    readonly tierKey: string;
    readonly actor: AdminActor;
  },
  options: RoleAutomationOptions = {},
): Promise<boolean> {
  const guildId = requireGuildId(input.guildId);
  const tierKey = requireRuleTier(input.kind, input.tierKey);
  const db = dbFor(options);
  const removed = await db
    .from('guild_auto_role_configs')
    .delete()
    .eq('guild_id', guildId)
    .eq('role_kind', input.kind)
    .eq('tier_key', tierKey);
  requireOk(removed.error, 'Clear auto role rule');
  await recordAdminAudit(
    {
      actor: input.actor,
      action: 'guild.auto_roles.rule_cleared',
      targetType: 'guild',
      targetId: guildId,
      guildId,
      details: { kind: input.kind, tierKey },
    },
    { db, guildId },
  );
  return true;
}

/** Flip the enabled flag on one rule; the role mapping itself is preserved. */
export async function setAutoRoleRuleEnabled(
  input: {
    readonly guildId: string;
    readonly kind: RoleKind;
    readonly tierKey: string;
    readonly enabled: boolean;
    readonly actor: AdminActor;
  },
  options: RoleAutomationOptions = {},
): Promise<AutoRoleConfig | null> {
  const guildId = requireGuildId(input.guildId);
  const tierKey = requireRuleTier(input.kind, input.tierKey);
  const db = dbFor(options);
  const updated = await db
    .from('guild_auto_role_configs')
    .update({ enabled: input.enabled, updated_at: new Date().toISOString() })
    .eq('guild_id', guildId)
    .eq('role_kind', input.kind)
    .eq('tier_key', tierKey);
  requireOk(updated.error, 'Update auto role rule');
  await recordAdminAudit(
    {
      actor: input.actor,
      action: input.enabled ? 'guild.auto_roles.rule_enabled' : 'guild.auto_roles.rule_disabled',
      targetType: 'guild',
      targetId: guildId,
      guildId,
      details: { kind: input.kind, tierKey, enabled: input.enabled },
    },
    { db, guildId },
  );
  return getAutoRoleRule(guildId, input.kind, tierKey, options);
}

export type JoinUnverifiedRoleResult =
  | 'assigned'
  | 'already-held'
  | 'not-configured'
  | 'verified'
  | 'failed';

/**
 * Best-effort `guildMemberAdd` handler. It assigns only an explicitly enabled
 * unverified auto role, and only when the member has no verified main link in
 * this guild. It never throws into the gateway dispatcher.
 */
export async function assignUnverifiedRoleOnJoin(
  member: GuildMember,
  options: RoleAutomationOptions = {},
): Promise<JoinUnverifiedRoleResult> {
  try {
    const guildId = requireGuildId(member.guild.id);
    const db = dbFor(options);
    const [configs, ledger, links] = await Promise.all([
      loadConfigs(guildId, db, true),
      loadLedger(guildId, db),
      loadMainLinks(guildId, db, [member.id]),
    ]);
    const roles = configs
      .filter(
        (config) =>
          config.kind === 'unverified' && ledger.get(config.roleId) === 'unverified',
      )
      .map((config) => config.roleId);
    if (roles.length === 0) return 'not-configured';

    const verified = selectGuildMainLinks(
      links.map((link) => ({
        discordUserId: link.discordUserId,
        playerId: link.playerId,
        isMain: link.isMain,
      })),
    ).some((link) => link.discordUserId === member.id);
    if (verified) return 'verified';

    let assigned = false;
    for (const roleId of unique(roles)) {
      if (member.roles.cache.has(roleId)) continue;
      await member.roles.add(roleId, ROLE_REASON);
      assigned = true;
      try {
        await db.from('guild_role_assignments').insert({
          guild_id: guildId,
          discord_user_id: member.id,
          profile_id: null,
          player_id: null,
          discord_role_id: roleId,
          source_kind: 'unverified',
          source_id: 'unverified',
          assigned_at: new Date().toISOString(),
        });
      } catch (error) {
        // The Discord grant succeeded; a ledger write failure must not undo it.
        logger.warn('Could not record an unverified join assignment', {
          guildId,
          roleId,
          error: errorMessage(error),
        });
      }
    }
    return assigned ? 'assigned' : 'already-held';
  } catch (error) {
    logger.warn('Unverified join role assignment failed', {
      guildId: member.guild?.id ?? 'unknown',
      error: errorMessage(error),
    });
    return 'failed';
  }
}

/**
 * Register the join handler without awaiting it inside the Gateway emitter.
 * The optional handler keeps the registration independently testable.
 */
export function registerGuildMemberAddUnverifiedRole(
  client: Client,
  handler: (member: GuildMember) => Promise<JoinUnverifiedRoleResult> = assignUnverifiedRoleOnJoin,
): void {
  client.on('guildMemberAdd', (member: GuildMember) => {
    void handler(member)
      .then((result) => {
        if (result === 'assigned' || result === 'failed') {
          logger.info('Unverified join role handled', { guildId: member.guild.id, result });
        }
      })
      .catch((error: unknown) => {
        logger.warn('Unverified join role handler threw', { error: errorMessage(error) });
      });
  });
}

/** Full guild reconciliation, with one durable sync-run row per attempt. */
export async function reconcileGuildRoles(
  guild: Guild,
  guildId: string,
  options: RoleAutomationOptions = {},
): Promise<GuildRoleReconcileResult> {
  const parsedGuildId = requireGuildId(guildId);
  if (guild.id !== parsedGuildId) {
    throw new AdminServiceError('guild_mismatch', 'The guild does not match this configuration.');
  }
  const db = dbFor(options);
  const counts = freshCounts();
  let runId: string | null = null;

  try {
    runId = await startSyncRun(parsedGuildId, db);
    let members: Collection<string, GuildMember> | null = null;
    let memberListError: string | null = null;
    try {
      members = await guild.members.fetch();
    } catch (error) {
      memberListError = errorMessage(error);
    }
    const context = await loadReconcileContext(
      parsedGuildId,
      db,
      members === null ? [] : [...members.keys()],
    );
    const desiredByUser = buildDesiredAssignments(context);
    const partialErrors: string[] = [];
    if (memberListError !== null) {
      partialErrors.push(`Member list unavailable: ${memberListError}`);
    }
    const processed = new Set<string>();

    for (const [discordUserId, desired] of desiredByUser) {
      processed.add(discordUserId);
      const cached = members?.get(discordUserId);
      const lookup: MemberLookup =
        cached === undefined
          ? await lookupMember(guild, discordUserId)
          : { status: 'found', member: cached };
      if (lookup.status === 'missing') {
        // A desired user who is confirmed absent still has any open ledger row
        // revoked; otherwise the later cleanup skips them as already processed.
        const byRole = context.assignments.get(discordUserId);
        if (byRole !== undefined && byRole.size > 0) {
          await revokeAssignments(db, parsedGuildId, discordUserId, [...byRole.keys()]);
        }
        counts.membersNotFound += 1;
        continue;
      }
      if (lookup.status === 'unresolved') {
        counts.membersNotFound += 1;
        counts.errorCount += 1;
        partialErrors.push(`${discordUserId}: ${lookup.error}`);
        continue;
      }
      await applyForMemberSafely(
        {
          guildId: parsedGuildId,
          member: lookup.member,
          desired,
          context,
          db,
          counts,
        },
        partialErrors,
      );
    }

    if (members !== null) {
      // Join events cover new members; a full reconcile is the bounded backfill
      // for members who joined before the unverified role was enabled. Verified
      // users are skipped so the unverified role stays the inverse of a main link.
      const linkedUserIds = new Set(context.links.map((link) => link.discordUserId));
      for (const [discordUserId, member] of members) {
        if (processed.has(discordUserId) || linkedUserIds.has(discordUserId)) continue;
        processed.add(discordUserId);
        await applyForMemberSafely(
          {
            guildId: parsedGuildId,
            member,
            desired: undefined,
            context,
            db,
            counts,
            addUnverifiedRoles: true,
          },
          partialErrors,
        );
      }
    }

    if (members === null) {
      // The full roster is unavailable. Every active assignment user still gets
      // an individual member lookup, including users with no desired role. Only
      // a confirmed missing member closes a ledger row; an unreadable member
      // leaves it open and is counted as an error in a partial run.
      for (const [discordUserId, byRole] of context.assignments) {
        if (processed.has(discordUserId)) continue;
        processed.add(discordUserId);
        const lookup = await lookupMember(guild, discordUserId);
        if (lookup.status === 'found') {
          await applyForMemberSafely(
            {
              guildId: parsedGuildId,
              member: lookup.member,
              desired: undefined,
              context,
              db,
              counts,
            },
            partialErrors,
          );
          continue;
        }
        if (lookup.status === 'missing') {
          await revokeAssignments(db, parsedGuildId, discordUserId, [...byRole.keys()]);
          counts.membersNotFound += 1;
          continue;
        }
        counts.membersNotFound += 1;
        counts.errorCount += 1;
        partialErrors.push(`${discordUserId}: ${lookup.error}`);
      }
    } else {
      for (const member of members.values()) {
        if (processed.has(member.id)) continue;
        const holdsManagedRole = [...member.roles.cache.keys()].some((roleId) =>
          context.ledger.has(roleId),
        );
        if (!holdsManagedRole && !context.assignments.has(member.id)) continue;
        await applyForMemberSafely(
          {
            guildId: parsedGuildId,
            member,
            desired: undefined,
            context,
            db,
            counts,
          },
          partialErrors,
        );
      }

      // Users who left the guild (or lost their link) have no member object to
      // mutate; close their ledger rows without guessing at Discord state.
      for (const [discordUserId, byRole] of context.assignments) {
        if (processed.has(discordUserId) || members.has(discordUserId)) continue;
        await revokeAssignments(db, parsedGuildId, discordUserId, [...byRole.keys()]);
      }
    }

    const status = memberListError === null && partialErrors.length === 0 ? 'completed' : 'partial';
    await finishSyncRun({
      db,
      runId,
      guildId: parsedGuildId,
      status,
      counts,
      ...(status === 'partial'
        ? {
            lastError:
              partialErrors.join('; ').slice(0, 2000) || memberListError || 'Member list unavailable',
          }
        : {}),
    });
    return {
      guildId: parsedGuildId,
      runId,
      ...counts,
      configuredRoles: context.configs.length,
      managedRoles: context.ledger.size,
      usersProcessed: processed.size,
    };
  } catch (error) {
    if (runId !== null) {
      try {
        await finishSyncRun({
          db,
          runId,
          guildId: parsedGuildId,
          status: 'failed',
          counts,
          lastError: errorMessage(error),
        });
      } catch (finishError) {
        logger.warn('Could not close a failed role sync run', {
          guildId: parsedGuildId,
          error: errorMessage(finishError),
        });
      }
    }
    throw error;
  }
}

/** Every guild with at least one enabled auto-role rule, paged past the REST cap. */
export async function listConfiguredAutoRoleGuildIds(db: SupabaseClient): Promise<string[]> {
  const configuredGuilds: string[] = [];
  const seenGuilds = new Set<string>();
  for (let page = 0; page < MAX_CONFIGURED_GUILD_PAGES; page += 1) {
    const from = page * CONFIGURED_GUILD_PAGE_SIZE;
    const result = await db
      .from('guild_auto_role_configs')
      .select('guild_id')
      .eq('enabled', true)
      .order('guild_id', { ascending: true })
      .range(from, from + CONFIGURED_GUILD_PAGE_SIZE - 1);
    requireOk(result.error, 'Read guilds with auto role configuration');
    const batch = result.data ?? [];
    for (const value of batch) {
      const guildId = asString(record(value)?.['guild_id']);
      if (guildId === null || !SNOWFLAKE_PATTERN.test(guildId) || seenGuilds.has(guildId)) continue;
      seenGuilds.add(guildId);
      configuredGuilds.push(guildId);
    }
    if (batch.length < CONFIGURED_GUILD_PAGE_SIZE) break;
  }
  return unique(configuredGuilds);
}

/** Reconcile every configured guild. Returns aggregate counts for the caller. */
export async function reconcileAllConfiguredRoles(
  client: Client,
  options: RoleAutomationOptions = {},
): Promise<ReconcileAllRolesResult> {
  setRoleAutomationClient(client);
  const db = dbFor(options);
  const guildIds = await listConfiguredAutoRoleGuildIds(db);

  const totals: MutableCounts & { guilds: number; configuredGuilds: number } = {
    ...freshCounts(),
    guilds: 0,
    configuredGuilds: guildIds.length,
  };
  for (const guildId of guildIds) {
    if (options.guildFilter !== undefined) {
      let enabled = false;
      try {
        enabled = await options.guildFilter(guildId);
      } catch {
        enabled = false;
      }
      if (!enabled) continue;
    }
    try {
      const guild = await client.guilds.fetch(guildId);
      const reconciled = await reconcileGuildRoles(guild, guildId, { db });
      totals.guilds += 1;
      totals.rolesAdded += reconciled.rolesAdded;
      totals.rolesRemoved += reconciled.rolesRemoved;
      totals.rolesUnchanged += reconciled.rolesUnchanged;
      totals.errorCount += reconciled.errorCount;
      totals.membersNotFound += reconciled.membersNotFound;
    } catch (error) {
      totals.errorCount += 1;
      logger.warn('Auto role reconciliation failed for one guild', {
        guildId,
        error: errorMessage(error),
      });
    }
  }
  return totals;
}

async function reconcileRolesForMember(
  guildId: string,
  discordUserId: string,
  options: RoleAutomationOptions,
  addUnverifiedRoles: boolean,
): Promise<MemberHookResult> {
  const parsedGuildId = requireGuildId(guildId);
  const userId = discordUserId.trim();
  if (!SNOWFLAKE_PATTERN.test(userId)) {
    return { kind: 'invalid-user', ...freshCounts() };
  }

  const db = dbFor(options);
  const client = options.client ?? cachedClient;
  if (client === null) return { kind: 'guild-unavailable', ...freshCounts() };
  let guild: Guild;
  try {
    guild = await client.guilds.fetch(parsedGuildId);
  } catch {
    return { kind: 'guild-unavailable', ...freshCounts() };
  }
  if (guild.id !== parsedGuildId) return { kind: 'guild-unavailable', ...freshCounts() };

  const context = await loadReconcileContext(parsedGuildId, db, [userId]);
  if (context.configs.length === 0 || context.ledger.size === 0) {
    return { kind: 'not-configured', ...freshCounts() };
  }
  if (
    !addUnverifiedRoles &&
    !context.links.some((link) => link.discordUserId === userId)
  ) {
    return { kind: 'not-verified', ...freshCounts() };
  }
  const member = await fetchMember(guild, userId);
  if (member === null) return { kind: 'not-member', ...freshCounts() };

  const counts = freshCounts();
  await applyForMember({
    guildId: parsedGuildId,
    member,
    desired: addUnverifiedRoles ? undefined : buildDesiredAssignments(context).get(userId),
    context,
    db,
    counts,
    addUnverifiedRoles,
  });
  return { kind: 'ok', ...counts };
}

/**
 * Lightweight post-verification hook for one Discord user. Pass a Discord
 * client explicitly, or rely on the client cached by `reconcileAllConfiguredRoles`.
 */
export async function reconcileGuildRolesForPlayer(
  guildId: string,
  discordUserId: string,
  options: RoleAutomationOptions = {},
): Promise<MemberHookResult> {
  return reconcileRolesForMember(guildId, discordUserId, options, false);
}

/**
 * Remove managed verified/stat/club roles and restore the unverified role
 * immediately after staff unverify or self-delete. Unlike the verification
 * hook, this path must work after the last link is already gone.
 */
export async function reconcileGuildRolesAfterUnverify(
  guildId: string,
  discordUserId: string,
  options: RoleAutomationOptions = {},
): Promise<MemberHookResult> {
  return reconcileRolesForMember(guildId, discordUserId, options, true);
}

/** Human-readable list used by `/auto setup` help text. */
export function describeAutoRoleKinds(): string {
  return ROLE_KINDS.map((entry) => entry.label).join(', ');
}
