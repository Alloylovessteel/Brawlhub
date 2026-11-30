import { createTrustedClient } from '@brawlhub/database';
import { hasPermission, type Permission, type Role } from '@brawlhub/shared';
import type { User } from '@supabase/supabase-js';
import { redirect } from 'next/navigation';
import { createServerSupabaseClient } from '@/lib/supabase';
import {
  getAdminRoleIds,
  getDiscordRoleMap,
  getGuildId,
  getOwnerRoleIds,
} from './config';
import { fetchDiscordGuilds, findVerifiedGuild } from './discord';
import { refreshDiscordGrants } from './provision';
import { deriveRoleGrants, type ClubRef, type RoleGrant } from './roles';

interface ProfileRow {
  id: string;
  discord_user_id: string;
  username: string | null;
  avatar_url: string | null;
}

interface RoleRow {
  scope: 'global' | 'club';
  club_id: string | null;
  role: Role;
  source: string;
}

export interface AppSession {
  user: User;
  profile: ProfileRow | null;
  grants: RoleGrant[];
  globalRole: Role | null;
  clubRoles: Map<string, Role>;
}

const ROLE_RANK: Record<Role, number> = { owner: 3, admin: 2, staff: 1, member: 0 };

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

/**
 * Re-derive Discord-sourced grants from current guild membership. Manual grants
 * are never touched here; a Discord outage or missing token leaves the stored
 * grants in place rather than locking a user out.
 */
async function recheckDiscordGrants(input: {
  readonly db: ReturnType<typeof createTrustedClient>;
  readonly userId: string;
  readonly discordUserId: string;
  readonly providerToken: string | null | undefined;
  readonly rows: readonly RoleRow[];
}): Promise<RoleRow[]> {
  const guildId = getGuildId();
  if (
    guildId === undefined ||
    typeof input.providerToken !== 'string' ||
    input.providerToken.length === 0
  ) {
    return [...input.rows];
  }

  try {
    const [guilds, clubsResult] = await Promise.all([
      fetchDiscordGuilds(input.providerToken),
      input.db.from('clubs').select('id, tag').is('archived_at', null),
    ]);
    if (clubsResult.error !== null && clubsResult.error !== undefined) return [...input.rows];

    const guild = findVerifiedGuild(guilds, guildId);
    const clubs = (clubsResult.data ?? []) as ClubRef[];
    const derived = guild === undefined
      ? []
      : deriveRoleGrants({
          discordUserId: input.discordUserId,
          guild,
          roleMap: getDiscordRoleMap(),
          ownerRoleIds: getOwnerRoleIds(),
          adminRoleIds: getAdminRoleIds(),
          clubs,
        });

    const current = input.rows
      .filter((row) => row.source === 'discord')
      .map((row) => ({ scope: row.scope, clubId: row.club_id, role: row.role }));
    if (sameGrantSet(current, derived)) return [...input.rows];

    const refreshed = await refreshDiscordGrants({ userId: input.userId, grants: derived });
    if (!refreshed.applied) return [...input.rows];

    return [
      ...input.rows.filter((row) => row.source !== 'discord'),
      ...derived.map((grant) => ({
        scope: grant.scope,
        club_id: grant.clubId,
        role: grant.role,
        source: 'discord',
      })),
    ];
  } catch {
    return [...input.rows];
  }
}

/** Loads the authenticated user and their database-backed BrawlHub grants. */
export async function getAppSession(): Promise<AppSession | null> {
  const supabase = await createServerSupabaseClient();
  const [{ data: authResult }, { data: sessionResult }] = await Promise.all([
    supabase.auth.getUser(),
    supabase.auth.getSession(),
  ]);
  const user = authResult.user;

  if (user === null) return null;

  const db = createTrustedClient();
  const [profileResult, rolesResult] = await Promise.all([
    db
      .from('profiles')
      .select('id, discord_user_id, username, avatar_url')
      .eq('id', user.id)
      .maybeSingle(),
    db.from('user_roles').select('scope, club_id, role, source').eq('user_id', user.id),
  ]);

  const profile = (profileResult.data ?? null) as ProfileRow | null;
  const storedRows = (rolesResult.data ?? []) as RoleRow[];
  const rows = profile === null
    ? storedRows
    : await recheckDiscordGrants({
        db,
        userId: user.id,
        discordUserId: profile.discord_user_id,
        providerToken: sessionResult.session?.provider_token,
        rows: storedRows,
      });

  let globalRole: Role | null = null;
  const clubRoles = new Map<string, Role>();
  for (const row of rows) {
    if (row.scope === 'global') {
      if (globalRole === null || ROLE_RANK[row.role] > ROLE_RANK[globalRole]) {
        globalRole = row.role;
      }
    } else if (row.club_id !== null) {
      const existing = clubRoles.get(row.club_id);
      if (existing === undefined || ROLE_RANK[row.role] > ROLE_RANK[existing]) {
        clubRoles.set(row.club_id, row.role);
      }
    }
  }

  return {
    user,
    profile,
    grants: rows.map((row) => ({
      scope: row.scope,
      clubId: row.club_id,
      role: row.role,
    })),
    globalRole,
    clubRoles,
  };
}

export function hasGlobalPermission(session: AppSession, permission: Permission): boolean {
  return session.globalRole !== null && hasPermission(session.globalRole, permission);
}

export function hasClubPermission(
  session: AppSession,
  clubId: string,
  permission: Permission,
): boolean {
  if (hasGlobalPermission(session, permission)) return true;
  const role = session.clubRoles.get(clubId);
  return role !== undefined && hasPermission(role, permission);
}

export function canManageClub(session: AppSession, clubId: string): boolean {
  return hasClubPermission(session, clubId, 'clubs:write');
}

export function isGlobalAdmin(session: AppSession): boolean {
  return session.globalRole === 'owner' || session.globalRole === 'admin';
}

export async function requirePageSession(): Promise<AppSession> {
  const session = await getAppSession();
  if (session === null || session.profile === null) {
    redirect('/login');
  }
  return session;
}

export async function requirePageGlobalPermission(permission: Permission): Promise<AppSession> {
  const session = await requirePageSession();
  if (!hasGlobalPermission(session, permission)) {
    redirect('/access-denied');
  }
  return session;
}

export async function requirePageClubPermission(
  clubId: string,
  permission: Permission,
): Promise<AppSession> {
  const session = await requirePageSession();
  if (!hasClubPermission(session, clubId, permission)) {
    redirect('/access-denied');
  }
  return session;
}

/**
 * Returns club IDs the session may read for dashboard data.
 * `null` means unrestricted (global read access). An empty array means none.
 */
export function getAccessibleReadClubIds(session: AppSession): string[] | null {
  if (hasGlobalPermission(session, 'clubs:read') || hasGlobalPermission(session, 'players:read')) {
    return null;
  }
  return [...session.clubRoles.keys()];
}

export function isClubInReadScope(clubId: string, scope: string[] | null): boolean {
  return scope === null || scope.includes(clubId);
}
