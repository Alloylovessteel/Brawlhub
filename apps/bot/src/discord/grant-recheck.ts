import { createTrustedClient } from '@brawlhub/database';
import { createLogger } from '@brawlhub/logging';
import { brawlTagSchema } from '@brawlhub/shared';
import type { Client, GuildMember, PartialGuildMember, Role } from 'discord.js';
import { resolveProfileId } from '../verification/service.js';

type HubRole = 'owner' | 'admin' | 'staff' | 'member';

interface RoleGrant {
  readonly scope: 'global' | 'club';
  readonly clubId: string | null;
  readonly role: HubRole;
}

interface RoleRow {
  readonly scope: 'global' | 'club';
  readonly club_id: string | null;
  readonly role: HubRole;
  readonly source: string;
}

interface ClubRef {
  readonly id: string;
  readonly tag: string;
}

interface ClubRoleConfig {
  readonly presidentRoleIds: ReadonlySet<string>;
  readonly staffRoleIds: ReadonlySet<string>;
}

interface GrantConfig {
  readonly ownerRoleIds: ReadonlySet<string>;
  readonly adminRoleIds: ReadonlySet<string>;
  readonly clubs: ReadonlyMap<string, ClubRoleConfig>;
  readonly allRoleIds: ReadonlySet<string>;
}

const logger = createLogger('bot/discord-grants');
const SNOWFLAKE = /^\d{17,20}$/;
const MAX_ROLE_MEMBERS_PER_EVENT = 50;
// Club discovery is a whole-table read; large deployments exceed max_rows.
const CLUB_REF_PAGE_SIZE = 1000;
const CLUB_REF_MAX_PAGES = 1000;
const inFlight = new Set<string>();
let cachedConfig: GrantConfig | null = null;

function snowflakeSet(value: unknown): Set<string> {
  if (!Array.isArray(value)) return new Set();
  return new Set(value.filter((item): item is string => typeof item === 'string' && SNOWFLAKE.test(item)));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function buildConfig(): GrantConfig {
  let parsed: Record<string, unknown> = {};
  try {
    const raw = process.env.DISCORD_ROLE_MAP;
    if (raw !== undefined && raw.trim().length > 0) {
      parsed = asRecord(JSON.parse(raw)) ?? {};
    }
  } catch {
    parsed = {};
  }

  const clubs = new Map<string, ClubRoleConfig>();
  const allRoleIds = new Set<string>();
  const clubsRaw = asRecord(parsed['clubs']) ?? {};
  for (const [rawTag, rawConfig] of Object.entries(clubsRaw)) {
    const tag = brawlTagSchema.safeParse(rawTag);
    if (!tag.success) continue;
    const config = asRecord(rawConfig) ?? {};
    const presidentRoleIds = snowflakeSet(config['presidentRoleIds']);
    const staffRoleIds = snowflakeSet(config['staffRoleIds']);
    clubs.set(tag.data, { presidentRoleIds, staffRoleIds });
    for (const roleId of presidentRoleIds) allRoleIds.add(roleId);
    for (const roleId of staffRoleIds) allRoleIds.add(roleId);
  }

  const ownerRoleIds = snowflakeSet((process.env.DISCORD_OWNER_ROLE_IDS ?? '').split(','));
  const adminRoleIds = snowflakeSet((process.env.DISCORD_ADMIN_ROLE_IDS ?? '').split(','));
  for (const roleId of ownerRoleIds) allRoleIds.add(roleId);
  for (const roleId of adminRoleIds) allRoleIds.add(roleId);

  return { ownerRoleIds, adminRoleIds, clubs, allRoleIds };
}

function roleConfig(): GrantConfig {
  cachedConfig ??= buildConfig();
  return cachedConfig;
}

/** Tests only: rebuild the environment-derived role configuration. */
export function clearDiscordGrantRecheckCacheForTests(): void {
  cachedConfig = null;
  inFlight.clear();
}

function grantKey(grant: { scope: string; clubId: string | null; role: string }): string {
  return `${grant.scope}:${grant.clubId ?? ''}:${grant.role}`;
}

function sameGrantSet(
  left: readonly { scope: string; clubId: string | null; role: string }[],
  right: readonly { scope: string; clubId: string | null; role: string }[],
): boolean {
  if (left.length !== right.length) return false;
  const leftKeys = left.map(grantKey).sort();
  const rightKeys = right.map(grantKey).sort();
  return leftKeys.every((key, index) => key === rightKeys[index]);
}

function deriveGrants(
  member: GuildMember,
  clubs: readonly ClubRef[],
  config: GrantConfig,
): RoleGrant[] {
  const grants = new Map<string, RoleGrant>();
  const heldRoles = new Set([...member.roles.cache.keys()]);
  const hasAny = (roleIds: ReadonlySet<string>): boolean =>
    [...roleIds].some((roleId) => heldRoles.has(roleId));

  const add = (grant: RoleGrant): void => {
    const key = grantKey(grant);
    const rank: Record<HubRole, number> = { owner: 3, admin: 2, staff: 1, member: 0 };
    const existing = grants.get(key);
    if (existing === undefined || rank[grant.role] > rank[existing.role]) grants.set(key, grant);
  };

  const guildOwnerId = member.guild.ownerId;
  if (guildOwnerId === member.id || hasAny(config.ownerRoleIds)) {
    add({ scope: 'global', clubId: null, role: 'owner' });
  }
  if (hasAny(config.adminRoleIds)) {
    add({ scope: 'global', clubId: null, role: 'admin' });
  }

  for (const club of clubs) {
    const mapping = config.clubs.get(club.tag);
    if (mapping !== undefined && hasAny(mapping.presidentRoleIds)) {
      add({ scope: 'club', clubId: club.id, role: 'owner' });
    } else if (mapping !== undefined && hasAny(mapping.staffRoleIds)) {
      add({ scope: 'club', clubId: club.id, role: 'staff' });
    } else {
      add({ scope: 'club', clubId: club.id, role: 'member' });
    }
  }

  return [...grants.values()];
}

/** Every active registered club, paged past the REST row cap. */
async function readActiveClubRefs(
  db: ReturnType<typeof createTrustedClient>,
): Promise<{ data: ClubRef[] | null; error: unknown }> {
  const refs: ClubRef[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < CLUB_REF_MAX_PAGES; page += 1) {
    const from = page * CLUB_REF_PAGE_SIZE;
    const result = await db
      .from('clubs')
      .select('id, tag')
      .is('archived_at', null)
      .order('id', { ascending: true })
      .range(from, from + CLUB_REF_PAGE_SIZE - 1);
    if (result.error !== null && result.error !== undefined) {
      return { data: null, error: result.error };
    }
    const batch = (result.data ?? []) as ClubRef[];
    for (const row of batch) {
      if (typeof row.id !== 'string' || seen.has(row.id)) continue;
      seen.add(row.id);
      refs.push(row);
    }
    if (batch.length < CLUB_REF_PAGE_SIZE) break;
  }
  return { data: refs, error: null };
}

/** Re-read the member and refresh Discord-sourced grants only when they changed. */
export async function recheckDiscordGrantsForMember(member: GuildMember): Promise<void> {
  if (inFlight.has(member.id)) return;
  inFlight.add(member.id);
  try {
    const db = createTrustedClient();
    const profileId = await resolveProfileId(member.id, db);
    if (profileId === null) return;

    const [clubsResult, rolesResult] = await Promise.all([
      readActiveClubRefs(db),
      db
        .from('user_roles')
        .select('scope, club_id, role, source')
        .eq('user_id', profileId),
    ]);
    if (clubsResult.error !== null && clubsResult.error !== undefined) return;
    if (rolesResult.error !== null && rolesResult.error !== undefined) return;

    const clubs = clubsResult.data ?? [];
    const derived = deriveGrants(member, clubs, roleConfig());
    const current = ((rolesResult.data ?? []) as RoleRow[])
      .filter((row) => row.source === 'discord')
      .map((row) => ({ scope: row.scope, clubId: row.club_id, role: row.role }));
    if (sameGrantSet(current, derived)) return;

    const result = await db.rpc('refresh_discord_role_grants', {
      p_profile_id: profileId,
      p_grants: derived,
    });
    if (result.error !== null && result.error !== undefined) {
      logger.warn('Could not recheck Discord grants after a gateway event', {
        discordUserId: member.id,
        error: result.error.message,
      });
    }
  } catch (error) {
    logger.warn('Could not recheck Discord grants after a gateway event', {
      discordUserId: member.id,
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    inFlight.delete(member.id);
  }
}

async function recheckMembersWithRole(role: Role): Promise<void> {
  let checked = 0;
  for (const member of role.members.values()) {
    if (checked >= MAX_ROLE_MEMBERS_PER_EVENT) break;
    checked += 1;
    await recheckDiscordGrantsForMember(member);
  }
}

/**
 * Reconcile BrawlHub grants after Discord authorization changes. This is
 * best-effort and never blocks the Gateway dispatcher.
 */
export function registerDiscordGrantRecheck(
  client: Client,
  configuredGuildId: string | undefined,
): void {
  const inScope = (guildId: string): boolean =>
    configuredGuildId === undefined || configuredGuildId === guildId;

  client.on('guildMemberUpdate', (_oldMember: GuildMember | PartialGuildMember, member: GuildMember) => {
    if (!inScope(member.guild.id)) return;
    const heldRoles = new Set([...member.roles.cache.keys()]);
    if (
      member.guild.ownerId !== member.id &&
      ![...heldRoles].some((roleId) => roleConfig().allRoleIds.has(roleId))
    ) {
      return;
    }
    void recheckDiscordGrantsForMember(member);
  });

  client.on('guildRoleUpdate', (oldRole: Role, newRole: Role) => {
    if (!inScope(newRole.guild.id)) return;
    if (oldRole.id !== newRole.id || !roleConfig().allRoleIds.has(newRole.id)) return;
    void recheckMembersWithRole(newRole);
  });

  client.on('guildRoleDelete', (role: Role) => {
    if (!inScope(role.guild.id)) return;
    if (!roleConfig().allRoleIds.has(role.id)) return;
    void recheckMembersWithRole(role);
  });
}
