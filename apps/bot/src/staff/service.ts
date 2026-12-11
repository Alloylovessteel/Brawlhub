import { createTrustedClient } from '@brawlhub/database';
import {
  discordIdSchema,
  hasPermission,
  ROLE_PERMISSIONS,
  type Permission,
  type Role,
} from '@brawlhub/shared';
import { asString, record, requireOk } from '../clubs/service';
import type { StaffActor, StaffListView, StaffMember, StaffRoleEntry } from './types';

type DatabaseClient = ReturnType<typeof createTrustedClient>;

const ROLES: readonly Role[] = ['owner', 'admin', 'staff', 'member'];
const STAFF_ROLES: readonly Role[] = ['owner', 'admin', 'staff'];
const ROLE_RANK: Readonly<Record<Role, number>> = { owner: 3, admin: 2, staff: 1, member: 0 };

// PostgREST caps a response at max_rows (Supabase default 1000). Staff grants
// are unbounded, and profile/Discord rows are looked up by the referenced ids.
const STAFF_READ_PAGE_SIZE = 1000;
const STAFF_READ_MAX_PAGES = 1000;
const STAFF_READ_CHUNK_SIZE = 100;

function chunkValues<T>(values: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push([...values.slice(index, index + size)]);
  }
  return chunks;
}

/** Canonical permission order: the widest role first, then any additions. */
const PERMISSION_ORDER: readonly Permission[] = [
  ...new Set<Permission>([
    ...ROLE_PERMISSIONS.owner,
    ...ROLE_PERMISSIONS.admin,
    ...ROLE_PERMISSIONS.staff,
    ...ROLE_PERMISSIONS.member,
  ]),
];

export function getProfileNotLinkedMessage(): string {
  const appUrl = process.env.NEXT_PUBLIC_APP_URL?.trim() || process.env.BRAWLHUB_WEB_URL?.trim();
  const link = appUrl && /^https?:\/\//i.test(appUrl) ? ` ${appUrl.replace(/\/$/, '')}` : '';
  return `Your Discord account is not linked to BrawlHub. Sign in to the website first.${link}`;
}

const PROFILE_NOT_LINKED_MESSAGE = getProfileNotLinkedMessage();

/** Expected, user-facing staff failures; raw database errors remain hidden. */
export class StaffServiceError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'StaffServiceError';
    this.code = code;
  }
}

export interface StaffServiceOptions {
  readonly db?: DatabaseClient;
  /** When set, restrict club-scoped role assignments to clubs in this guild. */
  readonly guildId?: string | null;
}

function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

function isStaffRole(value: unknown): value is Role {
  return typeof value === 'string' && (STAFF_ROLES as readonly string[]).includes(value);
}

function higherRole(current: Role | null, candidate: Role): Role {
  return current === null || ROLE_RANK[candidate] > ROLE_RANK[current] ? candidate : current;
}

/**
 * Resolve a Discord snowflake to the linked profile and its highest global
 * role. Club-scoped roles are deliberately not part of the staff actor.
 */
export async function resolveStaffActor(
  discordUserId: string,
  options: StaffServiceOptions = {},
): Promise<StaffActor> {
  const parsedId = discordIdSchema.safeParse(discordUserId);
  if (!parsedId.success) {
    throw new StaffServiceError('profile_not_linked', PROFILE_NOT_LINKED_MESSAGE);
  }
  const discordId = parsedId.data;
  const db = options.db ?? createTrustedClient();

  const { data: profile, error: profileError } = await db
    .from('profiles')
    .select('id, discord_user_id')
    .eq('discord_user_id', discordId)
    .maybeSingle();
  requireOk(profileError, 'Read profile');

  const profileRow = record(profile);
  const profileId = asString(profileRow?.['id']);
  if (profileRow === null || profileId === null) {
    throw new StaffServiceError('profile_not_linked', PROFILE_NOT_LINKED_MESSAGE);
  }

  const { data: roleRows, error: roleError } = await db
    .from('user_roles')
    .select('scope, club_id, role')
    .eq('user_id', profileId);
  requireOk(roleError, 'Read user roles');

  let globalRole: Role | null = null;
  for (const value of roleRows ?? []) {
    const row = record(value);
    if (row === null || row['scope'] !== 'global' || !isRole(row['role'])) continue;
    globalRole = higherRole(globalRole, row['role']);
  }

  return { profileId, discordUserId: discordId, globalRole };
}

/** Staff management is a global-only permission; club roles never grant it. */
export function canManageStaff(actor: StaffActor): boolean {
  return actor.globalRole !== null && hasPermission(actor.globalRole, 'staff:manage');
}

interface ClubRef {
  readonly tag: string | null;
  readonly name: string | null;
}

function compareRoleEntries(first: StaffRoleEntry, second: StaffRoleEntry): number {
  if (first.scope !== second.scope) return first.scope === 'global' ? -1 : 1;
  if (first.scope === 'global') return ROLE_RANK[second.role] - ROLE_RANK[first.role];

  const names = (first.clubName ?? first.clubTag ?? '').localeCompare(
    second.clubName ?? second.clubTag ?? '',
  );
  if (names !== 0) return names;
  const tags = (first.clubTag ?? '').localeCompare(second.clubTag ?? '');
  if (tags !== 0) return tags;
  return ROLE_RANK[second.role] - ROLE_RANK[first.role];
}

function unionPermissions(roles: readonly StaffRoleEntry[]): Permission[] {
  return PERMISSION_ORDER.filter((permission) =>
    roles.some((entry) => ROLE_PERMISSIONS[entry.role].includes(permission)),
  );
}

function compareMembers(first: StaffMember, second: StaffMember): number {
  const firstLabel = first.discordUsername ?? `Discord ID ${first.discordUserId}`;
  const secondLabel = second.discordUsername ?? `Discord ID ${second.discordUserId}`;
  const labels = firstLabel.localeCompare(secondLabel);
  if (labels !== 0) return labels;
  return first.profileId.localeCompare(second.profileId);
}

/** Load global and club staff assignments for the paginated `/staff list` view. */
export async function listStaff(options: StaffServiceOptions = {}): Promise<StaffListView> {
  const db = options.db ?? createTrustedClient();
  const guildId = options.guildId?.trim() || null;

  // Staff grants grow with every promoted member. Reading the table, profiles
  // and Discord users without bounds silently drops rows past PostgREST's
  // max_rows cap, hiding staff members from the list.
  const roleRows: Record<string, unknown>[] = [];
  const seenRoles = new Set<string>();
  for (let page = 0; page < STAFF_READ_MAX_PAGES; page += 1) {
    const from = page * STAFF_READ_PAGE_SIZE;
    const { data, error } = await db
      .from('user_roles')
      .select('id, user_id, scope, club_id, role, created_at')
      .order('id', { ascending: true })
      .range(from, from + STAFF_READ_PAGE_SIZE - 1);
    requireOk(error, 'Read user roles');
    const batch = data ?? [];
    for (const value of batch) {
      const row = record(value);
      if (row === null) continue;
      const id = asString(row['id']);
      if (id !== null) {
        if (seenRoles.has(id)) continue;
        seenRoles.add(id);
      }
      roleRows.push(row);
    }
    if (batch.length < STAFF_READ_PAGE_SIZE) break;
  }

  const staffRoles = roleRows.filter((row) => {
    if (!isStaffRole(row['role'])) return false;
    const scope = row['scope'];
    return scope === 'global' || scope === 'club';
  });
  const profileIds = [
    ...new Set(
      staffRoles
        .map((row) => asString(row['user_id']))
        .filter((id): id is string => id !== null),
    ),
  ];
  const clubIds = [
    ...new Set(
      staffRoles
        .filter((row) => row['scope'] === 'club')
        .map((row) => asString(row['club_id']))
        .filter((id): id is string => id !== null),
    ),
  ];

  const clubsById = new Map<string, ClubRef>();
  const allowedClubIds = new Set<string>();
  for (const ids of chunkValues(clubIds, STAFF_READ_CHUNK_SIZE)) {
    let clubQuery = db
      .from('clubs')
      .select('id, tag, name, guild_id')
      .in('id', ids)
      .is('archived_at', null);
    if (guildId !== null) clubQuery = clubQuery.eq('guild_id', guildId);
    const { data, error } = await clubQuery;
    requireOk(error, 'Read clubs');
    for (const value of data ?? []) {
      const row = record(value);
      const clubId = asString(row?.['id']);
      if (clubId === null) continue;
      clubsById.set(clubId, { tag: asString(row?.['tag']), name: asString(row?.['name']) });
      allowedClubIds.add(clubId);
    }
  }

  const discordIdsByProfile = new Map<string, string>();
  const discordUserIds: string[] = [];
  for (const ids of chunkValues(profileIds, STAFF_READ_CHUNK_SIZE)) {
    const { data, error } = await db
      .from('profiles')
      .select('id, discord_user_id')
      .in('id', ids);
    requireOk(error, 'Read profiles');
    for (const value of data ?? []) {
      const row = record(value);
      const profileId = asString(row?.['id']);
      const discordUserId = asString(row?.['discord_user_id']);
      if (profileId === null || discordUserId === null) continue;
      discordIdsByProfile.set(profileId, discordUserId);
      discordUserIds.push(discordUserId);
    }
  }

  const usernamesById = new Map<string, string>();
  for (const ids of chunkValues([...new Set(discordUserIds)], STAFF_READ_CHUNK_SIZE)) {
    const { data, error } = await db
      .from('discord_users')
      .select('discord_user_id, username')
      .in('discord_user_id', ids);
    requireOk(error, 'Read Discord users');
    for (const value of data ?? []) {
      const row = record(value);
      const discordUserId = asString(row?.['discord_user_id']);
      const username = asString(row?.['username']);
      if (discordUserId !== null && username !== null) usernamesById.set(discordUserId, username);
    }
  }

  const rolesByProfile = new Map<string, StaffRoleEntry[]>();
  let globalCount = 0;
  let clubCount = 0;
  for (const row of staffRoles) {
    const scope = row['scope'];
    if (scope !== 'global' && scope !== 'club') continue;
    if (scope === 'global' && guildId !== null) continue;
    const profileId = asString(row['user_id']);
    if (profileId === null || !discordIdsByProfile.has(profileId)) continue;
    const role = row['role'];
    if (!isStaffRole(role)) continue;

    const clubId = scope === 'club' ? asString(row['club_id']) : null;
    if (scope === 'club' && clubId === null) continue;
    if (scope === 'club' && guildId !== null && !allowedClubIds.has(clubId!)) continue;
    const club = clubId === null ? null : clubsById.get(clubId) ?? null;
    const entry: StaffRoleEntry = {
      scope,
      role,
      clubId,
      clubTag: club?.tag ?? null,
      clubName: club?.name ?? null,
      // user_roles stores the grant time in created_at; tolerate legacy seeds.
      grantedAt: asString(row['created_at']) ?? asString(row['granted_at']),
    };
    const entries = rolesByProfile.get(profileId);
    if (entries === undefined) rolesByProfile.set(profileId, [entry]);
    else entries.push(entry);
    if (scope === 'global') globalCount += 1;
    else clubCount += 1;
  }

  const entries: StaffMember[] = [];
  for (const [profileId, roles] of rolesByProfile) {
    const orderedRoles = [...roles].sort(compareRoleEntries);
    const discordUserId = discordIdsByProfile.get(profileId) ?? '';
    let highestGlobalRole: Role | null = null;
    for (const role of orderedRoles) {
      if (role.scope === 'global') highestGlobalRole = higherRole(highestGlobalRole, role.role);
    }
    entries.push({
      profileId,
      discordUserId,
      discordUsername: usernamesById.get(discordUserId) ?? null,
      roles: orderedRoles,
      highestGlobalRole,
      permissions: unionPermissions(orderedRoles),
    });
  }

  return {
    entries: entries.sort(compareMembers),
    globalCount,
    clubCount,
    generatedAt: new Date(),
  };
}
