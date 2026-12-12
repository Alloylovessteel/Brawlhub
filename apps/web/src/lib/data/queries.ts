import { createTrustedClient } from '@brawlhub/database';
import { createServerSupabaseClient } from '@/lib/supabase';
import { z } from 'zod';
import type {
  AdminProfileRow,
  AuditLogRow,
  ClubPrivateRow,
  ClubRow,
  ClubSnapshotRow,
  GuildCustomRoleRow,
  GuildRoleMappingRow,
  GuildSettingsRow,
  MembershipEventRow,
  MembershipRow,
  NotificationRow,
  PlayerBattleRow,
  PlayerRow,
  PlayerSnapshotRow,
  QueryResult,
  SyncRunRow,
  UserRoleRow,
} from './types';

const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});

const searchSchema = z.string().trim().max(100).default('');
const uuidSchema = z.uuid();

export interface PaginationInput {
  page?: string | string[] | undefined;
  pageSize?: string | string[] | undefined;
}

function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function parsePagination(input: PaginationInput): { page: number; pageSize: number } {
  const parsed = paginationSchema.safeParse({
    page: firstValue(input.page) ?? '1',
    pageSize: firstValue(input.pageSize) ?? '50',
  });
  return parsed.success ? parsed.data : { page: 1, pageSize: 50 };
}

export function parseSearch(value: string | string[] | undefined): string {
  const parsed = searchSchema.safeParse(firstValue(value) ?? '');
  return parsed.success ? parsed.data : '';
}

function parseUuid(value: string): string | null {
  const parsed = uuidSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function errorText(error: { message: string } | null | undefined): string | null {
  return error === null || error === undefined ? null : error.message;
}

function emptyResult<T>(error: string | null): QueryResult<T> {
  return { rows: [], count: 0, error };
}

// Supabase sends `.in()` filters in the request URL. UUIDs are long enough
// that a few hundred ids can exceed the practical 8 KB request-line limit.
const REST_IN_CHUNK_SIZE = 100;

function chunkValues<T>(values: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push([...values.slice(index, index + size)]);
  }
  return chunks;
}

type AnyRecord = Record<string, any>;

function relationRecord(value: unknown): AnyRecord | undefined {
  const candidate = Array.isArray(value) ? value[0] : value;
  return typeof candidate === 'object' && candidate !== null ? (candidate as AnyRecord) : undefined;
}

function toClubRef(value: unknown): ClubRow | undefined {
  const row = relationRecord(value);
  if (row === undefined || typeof row['id'] !== 'string') return undefined;
  return {
    id: row['id'],
    guild_id: typeof row['guild_id'] === 'string' ? row['guild_id'] : '',
    tag: typeof row['tag'] === 'string' ? row['tag'] : '',
    name: typeof row['name'] === 'string' ? row['name'] : 'Unrecorded club',
    badge_id: typeof row['badge_id'] === 'number' ? row['badge_id'] : null,
  } as ClubRow;
}

function toPlayerRef(value: unknown): PlayerRow | undefined {
  const row = relationRecord(value);
  if (row === undefined || typeof row['id'] !== 'string') return undefined;
  return {
    id: row['id'],
    tag: typeof row['tag'] === 'string' ? row['tag'] : '',
    name: typeof row['name'] === 'string' ? row['name'] : 'Unrecorded player',
    trophies: typeof row['trophies'] === 'number' ? row['trophies'] : null,
  } as PlayerRow;
}

function normalizeMemberships(data: unknown): MembershipRow[] {
  return (Array.isArray(data) ? data : []).map((item) => {
    const row = item as AnyRecord;
    const club = toClubRef(row['club']);
    const player = toPlayerRef(row['player']);
    return {
      id: String(row['id']),
      club_id: String(row['club_id']),
      player_id: String(row['player_id']),
      role: typeof row['role'] === 'string' ? row['role'] : null,
      valid_from: String(row['valid_from']),
      valid_to: typeof row['valid_to'] === 'string' ? row['valid_to'] : null,
      ...(club === undefined ? {} : { club }),
      ...(player === undefined ? {} : { player }),
    };
  });
}

function normalizeEvents(data: unknown): MembershipEventRow[] {
  return (Array.isArray(data) ? data : []).map((item) => {
    const row = item as AnyRecord;
    const player = toPlayerRef(row['player']);
    const fromClub = toClubRef(row['from_club']);
    const toClub = toClubRef(row['to_club']);
    return {
      id: String(row['id']),
      player_id: String(row['player_id']),
      from_club_id: typeof row['from_club_id'] === 'string' ? row['from_club_id'] : null,
      to_club_id: typeof row['to_club_id'] === 'string' ? row['to_club_id'] : null,
      event_type: row['event_type'] as MembershipEventRow['event_type'],
      detected_at: String(row['detected_at']),
      ...(player === undefined ? {} : { player }),
      ...(fromClub === undefined ? {} : { from_club: fromClub }),
      ...(toClub === undefined ? {} : { to_club: toClub }),
    };
  });
}

function escapeIlike(value: string): string {
  return value.replace(/[%,()\\]/g, '\\$&');
}

function scopeEmpty(scope: readonly string[] | null | undefined): boolean {
  return Array.isArray(scope) && scope.length === 0;
}

export async function getClubs(input: {
  search?: string;
  page?: number;
  pageSize?: number;
  clubIds?: readonly string[];
} = {}): Promise<QueryResult<ClubRow>> {
  if (scopeEmpty(input.clubIds)) return emptyResult(null);
  const supabase = await createServerSupabaseClient();
  const page = input.page ?? 1;
  const pageSize = input.pageSize ?? 50;
  let query = supabase
    .from('clubs')
    .select(
      'id, guild_id, tag, name, description, badge_id, trophies, required_trophies, member_count, last_synced_at, created_at, updated_at',
      { count: 'exact' },
    )
    .is('archived_at', null)
    .order('trophies', { ascending: false, nullsFirst: false });
  if (input.clubIds !== undefined) query = query.in('id', [...input.clubIds]);

  const search = parseSearch(input.search);
  if (search.length > 0) {
    const escaped = escapeIlike(search);
    query = query.or(`name.ilike.%${escaped}%,tag.ilike.%${escaped}%`);
  }

  const { data, count, error } = await query.range((page - 1) * pageSize, page * pageSize - 1);
  return {
    rows: (data ?? []) as ClubRow[],
    count: count ?? 0,
    error: errorText(error),
  };
}

export async function getClubById(
  id: string,
  options: { clubIds?: readonly string[] } = {},
): Promise<QueryResult<ClubRow>> {
  const validId = parseUuid(id);
  if (validId === null) return emptyResult('Invalid club id');
  if (scopeEmpty(options.clubIds)) return emptyResult(null);
  if (options.clubIds !== undefined && !options.clubIds.includes(validId)) return emptyResult(null);
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from('clubs')
    .select(
      'id, guild_id, tag, name, description, badge_id, trophies, required_trophies, member_count, last_synced_at, created_at, updated_at',
    )
    .eq('id', validId)
    .is('archived_at', null)
    .maybeSingle();
  return {
    rows: data === null ? [] : [data as ClubRow],
    count: data === null ? 0 : 1,
    error: errorText(error),
  };
}

const WEB_SCOPE_PAGE_SIZE = 1000;
const WEB_SCOPE_MAX_PAGES = 1000;
const SNAPSHOT_PAGE_SIZE = 1000;

/**
 * Read a complete distinct player-id scope through the database RPC. Keyset
 * pagination continues until the final short page, so a club scope is never a
 * partial in-memory set that gets intersected with another capped query.
 */
async function getScopedPlayerIds(
  clubIds: readonly string[],
  currentOnly: boolean,
): Promise<{ ids: string[]; error: string | null }> {
  if (clubIds.length === 0) return { ids: [], error: null };
  const db = createTrustedClient();
  const ids: string[] = [];
  const seen = new Set<string>();
  let after: string | null = null;

  for (let page = 0; page < WEB_SCOPE_MAX_PAGES; page += 1) {
    const { data, error } = await db.rpc('web_scoped_player_ids', {
      p_club_ids: [...clubIds],
      p_current_only: currentOnly,
      p_limit: WEB_SCOPE_PAGE_SIZE,
      p_after: after,
    });
    if (error !== null && error !== undefined) {
      return { ids: [], error: error.message };
    }

    const rows = Array.isArray(data) ? data : [];
    if (rows.length === 0) break;
    let last: string | null = null;
    for (const value of rows) {
      const row = value as AnyRecord;
      const id = typeof row?.['player_id'] === 'string' ? row['player_id'] : null;
      if (id === null) continue;
      last = id;
      if (seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
    if (last === null || rows.length < WEB_SCOPE_PAGE_SIZE) break;
    if (after !== null && last === after) break;
    after = last;
  }

  return { ids, error: null };
}

interface SnapshotPageScope {
  readonly p_player_id?: string | null;
  readonly p_player_ids?: readonly string[] | null;
  readonly p_club_ids?: readonly string[] | null;
}

/**
 * Read player snapshots through the SQL-side page RPC. Scope, date bounds and
 * completed-run status are all applied before the row cap, and the keyset keeps
 * rows captured at the same instant from being lost between pages.
 */
async function readPlayerSnapshotPages(
  scope: SnapshotPageScope,
  input: { days?: number; limit?: number } = {},
): Promise<{ rows: PlayerSnapshotRow[]; error: string | null }> {
  const db = createTrustedClient();
  const since = input.days === undefined
    ? null
    : new Date(Date.now() - input.days * 24 * 60 * 60 * 1000).toISOString();
  const maxRows = input.limit === undefined ? undefined : Math.max(1, Math.floor(input.limit));
  const rows: PlayerSnapshotRow[] = [];
  const seen = new Set<string>();
  let afterCapturedAt: string | null = null;
  let afterId: string | null = null;

  for (let page = 0; page < WEB_SCOPE_MAX_PAGES; page += 1) {
    if (maxRows !== undefined && rows.length >= maxRows) break;
    const { data, error } = await db.rpc('player_snapshot_page', {
      p_player_id: scope.p_player_id ?? null,
      p_player_ids: Array.isArray(scope.p_player_ids) ? [...scope.p_player_ids] : null,
      p_club_ids: Array.isArray(scope.p_club_ids) ? [...scope.p_club_ids] : null,
      p_since: since,
      p_completed_only: false,
      p_newest_first: false,
      p_limit: SNAPSHOT_PAGE_SIZE,
      p_after_captured_at: afterCapturedAt,
      p_after_id: afterId,
    });
    if (error !== null && error !== undefined) return { rows: [], error: error.message };

    const pageRows = Array.isArray(data) ? data : [];
    for (const value of pageRows) {
      const row = value as AnyRecord;
      const id = typeof row?.['id'] === 'string' ? row['id'] : null;
      const playerId = typeof row?.['player_id'] === 'string' ? row['player_id'] : null;
      const syncRunId = typeof row?.['sync_run_id'] === 'string' ? row['sync_run_id'] : null;
      const capturedAt = typeof row?.['captured_at'] === 'string' ? row['captured_at'] : null;
      if (id === null || playerId === null || syncRunId === null || capturedAt === null) continue;
      if (seen.has(id)) continue;
      seen.add(id);
      rows.push({
        id,
        player_id: playerId,
        sync_run_id: syncRunId,
        captured_at: capturedAt,
        trophies: typeof row['trophies'] === 'number' ? row['trophies'] : null,
        payload_hash: typeof row['payload_hash'] === 'string' ? row['payload_hash'] : '',
      });
    }

    if (pageRows.length < SNAPSHOT_PAGE_SIZE) break;
    const last = pageRows[pageRows.length - 1] as AnyRecord;
    const capturedAt = typeof last?.['captured_at'] === 'string' ? last['captured_at'] : null;
    const id = typeof last?.['id'] === 'string' ? last['id'] : null;
    if (capturedAt === null || id === null) break;
    if (capturedAt === afterCapturedAt && id === afterId) break;
    afterCapturedAt = capturedAt;
    afterId = id;
  }

  return {
    rows: maxRows === undefined ? rows : rows.slice(0, maxRows),
    error: null,
  };
}

function snapshotPageCursor(row: AnyRecord): { capturedAt: string; id: string } | null {
  const capturedAt = typeof row?.['captured_at'] === 'string' ? row['captured_at'] : null;
  const id = typeof row?.['id'] === 'string' ? row['id'] : null;
  return capturedAt === null || id === null ? null : { capturedAt, id };
}

/**
 * Enumerate clubs that actually have snapshots without reading the whole
 * history. A keyset on club_id skips every remaining row of the last club seen,
 * so each bounded request discovers new clubs instead of re-reading one club.
 */
async function getClubSnapshotScopeIds(
  since: string | null,
): Promise<{ ids: string[]; error: string | null }> {
  const supabase = await createServerSupabaseClient();
  const ids: string[] = [];
  const seen = new Set<string>();
  let afterClubId: string | null = null;

  for (let page = 0; page < WEB_SCOPE_MAX_PAGES; page += 1) {
    let query = supabase
      .from('club_snapshots')
      .select('club_id')
      .order('club_id', { ascending: true })
      .limit(SNAPSHOT_PAGE_SIZE);
    if (afterClubId !== null) query = query.gt('club_id', afterClubId);
    if (since !== null) query = query.gte('captured_at', since);

    const { data, error } = await query;
    const message = errorText(error);
    if (message !== null) return { ids: [], error: message };

    const rows = Array.isArray(data) ? data : [];
    let maxClubId: string | null = null;
    for (const value of rows) {
      const clubId = typeof value?.['club_id'] === 'string' ? value['club_id'] : null;
      if (clubId === null) continue;
      if (!seen.has(clubId)) {
        seen.add(clubId);
        ids.push(clubId);
      }
      if (maxClubId === null || clubId > maxClubId) maxClubId = clubId;
    }
    if (rows.length < SNAPSHOT_PAGE_SIZE || maxClubId === null) break;
    if (maxClubId === afterClubId) break;
    afterClubId = maxClubId;
  }

  return { ids, error: null };
}

/** Migration 0057 exposes `raw` instead of `payload_hash`; re-read only hashes. */
async function hydrateClubSnapshotPayloadHashes(rows: ClubSnapshotRow[]): Promise<string | null> {
  const missingIds = rows
    .filter((row) => row.payload_hash === '')
    .map((row) => row.id);
  if (missingIds.length === 0) return null;

  const supabase = await createServerSupabaseClient();
  for (const chunk of chunkValues(missingIds, REST_IN_CHUNK_SIZE)) {
    const { data, error } = await supabase
      .from('club_snapshots')
      .select('id, payload_hash')
      .in('id', chunk);
    const message = errorText(error);
    if (message !== null) return message;

    const hashes = new Map<string, string>();
    for (const value of Array.isArray(data) ? data : []) {
      const id = typeof value?.['id'] === 'string' ? value['id'] : null;
      const hash = typeof value?.['payload_hash'] === 'string' ? value['payload_hash'] : null;
      if (id !== null && hash !== null) hashes.set(id, hash);
    }
    for (const row of rows) {
      const hash = hashes.get(row.id);
      if (hash !== undefined) row.payload_hash = hash;
    }
  }
  return null;
}

export async function getPlayers(input: {
  search?: string;
  clubId?: string;
  page?: number;
  pageSize?: number;
  allowedClubIds?: readonly string[];
} = {}): Promise<QueryResult<PlayerRow>> {
  if (scopeEmpty(input.allowedClubIds)) return emptyResult(null);
  const supabase = await createServerSupabaseClient();
  const page = input.page ?? 1;
  const pageSize = input.pageSize ?? 50;

  let scopeClubIds: readonly string[] | undefined = input.allowedClubIds;
  if (input.clubId !== undefined) {
    const validClubId = parseUuid(input.clubId);
    if (validClubId === null) return emptyResult('Invalid club id');
    if (input.allowedClubIds !== undefined && !input.allowedClubIds.includes(validClubId)) {
      return emptyResult(null);
    }
    scopeClubIds = [validClubId];
  }

  let playerIds: string[] | undefined;
  if (scopeClubIds !== undefined) {
    const scoped = await getScopedPlayerIds(scopeClubIds, true);
    if (scoped.error !== null) return emptyResult(scoped.error);
    if (scoped.ids.length === 0) return emptyResult(null);
    playerIds = scoped.ids;
  }

  const playerColumns =
    'id, tag, name, trophies, highest_trophies, exp_level, power_points, victories, solo_victories, team_victories, last_synced_at, created_at, updated_at';
  const search = parseSearch(input.search);
  const escaped = search.length > 0 ? escapeIlike(search) : null;
  const offset = (page - 1) * pageSize;
  const lastNeeded = offset + pageSize - 1;

  const buildQuery = (ids?: readonly string[]) => {
    let query = supabase
      .from('players')
      .select(playerColumns, { count: 'exact' })
      .order('trophies', { ascending: false, nullsFirst: false });
    if (ids !== undefined) query = query.in('id', [...ids]);
    if (escaped !== null) {
      query = query.or(`name.ilike.%${escaped}%,tag.ilike.%${escaped}%`);
    }
    return query;
  };

  if (playerIds === undefined) {
    const { data, count, error } = await buildQuery().range(offset, lastNeeded);
    return {
      rows: (data ?? []) as PlayerRow[],
      count: count ?? 0,
      error: errorText(error),
    };
  }

  const rows: PlayerRow[] = [];
  let count = 0;
  for (const chunk of chunkValues(playerIds, REST_IN_CHUNK_SIZE)) {
    const { data, count: chunkCount, error } = await buildQuery(chunk).range(0, Math.min(lastNeeded, 999));
    if (errorText(error) !== null) return emptyResult(errorText(error));
    rows.push(...((data ?? []) as PlayerRow[]));
    count += chunkCount ?? 0;
  }
  rows.sort((left, right) => {
    const leftTrophies = left.trophies ?? Number.NEGATIVE_INFINITY;
    const rightTrophies = right.trophies ?? Number.NEGATIVE_INFINITY;
    if (leftTrophies !== rightTrophies) return rightTrophies - leftTrophies;
    return left.id.localeCompare(right.id);
  });
  return {
    rows: rows.slice(offset, offset + pageSize),
    count,
    error: null,
  };
}

export async function getPlayerById(
  id: string,
  options: { allowedClubIds?: readonly string[] } = {},
): Promise<QueryResult<PlayerRow>> {
  const validId = parseUuid(id);
  if (validId === null) return emptyResult('Invalid player id');
  if (scopeEmpty(options.allowedClubIds)) return emptyResult(null);
  if (options.allowedClubIds !== undefined) {
    const scoped = await getScopedPlayerIds(options.allowedClubIds, true);
    if (scoped.error !== null) return emptyResult(scoped.error);
    if (!scoped.ids.includes(validId)) return emptyResult(null);
  }
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from('players')
    .select(
      'id, tag, name, trophies, highest_trophies, exp_level, power_points, victories, solo_victories, team_victories, last_synced_at, created_at, updated_at',
    )
    .eq('id', validId)
    .maybeSingle();
  return {
    rows: data === null ? [] : [data as PlayerRow],
    count: data === null ? 0 : 1,
    error: errorText(error),
  };
}

export async function getCurrentRoster(clubId: string): Promise<QueryResult<MembershipRow>> {
  const validClubId = parseUuid(clubId);
  if (validClubId === null) return emptyResult('Invalid club id');
  const supabase = await createServerSupabaseClient();
  const { data, count, error } = await supabase
    .from('club_memberships')
    .select(
      'id, club_id, player_id, role, valid_from, valid_to, player:players!club_memberships_player_id_fkey(id, tag, name, trophies)',
      { count: 'exact' },
    )
    .eq('club_id', validClubId)
    .is('valid_to', null);

  const rows = normalizeMemberships(data).sort(
    (a, b) => (b.player?.trophies ?? -1) - (a.player?.trophies ?? -1),
  );
  return { rows, count: count ?? rows.length, error: errorText(error) };
}

export async function getPlayerMemberships(
  playerId: string,
  options: { allowedClubIds?: readonly string[] } = {},
): Promise<QueryResult<MembershipRow>> {
  const validId = parseUuid(playerId);
  if (validId === null) return emptyResult('Invalid player id');
  if (scopeEmpty(options.allowedClubIds)) return emptyResult(null);
  const supabase = await createServerSupabaseClient();
  // A long-lived player can accumulate more than one REST page of membership
  // history, so page by a stable order instead of silently truncating it.
  const rows: MembershipRow[] = [];
  const seen = new Set<string>();
  let total: number | null = null;
  for (let page = 0; page < WEB_SCOPE_MAX_PAGES; page += 1) {
    const from = page * WEB_SCOPE_PAGE_SIZE;
    let query = supabase
      .from('club_memberships')
      .select(
        'id, club_id, player_id, role, valid_from, valid_to, club:clubs!club_memberships_club_id_fkey(id, guild_id, tag, name, badge_id)',
        { count: 'exact' },
      )
      .eq('player_id', validId)
      .order('valid_from', { ascending: false })
      .order('id', { ascending: false })
      .range(from, from + WEB_SCOPE_PAGE_SIZE - 1);
    if (options.allowedClubIds !== undefined) query = query.in('club_id', [...options.allowedClubIds]);
    const { data, count, error } = await query;
    const message = errorText(error);
    if (message !== null) return emptyResult(message);
    total = count ?? total;
    const batch = normalizeMemberships(data);
    for (const row of batch) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      rows.push(row);
    }
    if ((data?.length ?? 0) < WEB_SCOPE_PAGE_SIZE) break;
  }
  return { rows, count: total ?? rows.length, error: null };
}

const EVENT_SELECT = `
  id, player_id, from_club_id, to_club_id, event_type, detected_at,
  player:players!membership_events_player_id_fkey(id, tag, name, trophies),
  from_club:clubs!membership_events_from_club_id_fkey(id, guild_id, tag, name, badge_id),
  to_club:clubs!membership_events_to_club_id_fkey(id, guild_id, tag, name, badge_id)
`;

export async function getRecentEvents(
  limit = 20,
  options: { allowedClubIds?: readonly string[] } = {},
): Promise<QueryResult<MembershipEventRow>> {
  if (scopeEmpty(options.allowedClubIds)) return emptyResult(null);
  const supabase = await createServerSupabaseClient();
  const bounded = Math.min(Math.max(limit, 1), 100);
  if (options.allowedClubIds !== undefined) {
    const ids = [...options.allowedClubIds].join(',');
    const { data, error } = await supabase
      .from('membership_events')
      .select(EVENT_SELECT)
      .or(`from_club_id.in.(${ids}),to_club_id.in.(${ids})`)
      .order('detected_at', { ascending: false })
      .limit(bounded);
    return { rows: normalizeEvents(data), count: data?.length ?? 0, error: errorText(error) };
  }
  const { data, error } = await supabase
    .from('membership_events')
    .select(EVENT_SELECT)
    .order('detected_at', { ascending: false })
    .limit(bounded);
  return { rows: normalizeEvents(data), count: data?.length ?? 0, error: errorText(error) };
}

export async function getClubEvents(
  clubId: string,
  limit = 30,
): Promise<QueryResult<MembershipEventRow>> {
  const validClubId = parseUuid(clubId);
  if (validClubId === null) return emptyResult('Invalid club id');
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from('membership_events')
    .select(EVENT_SELECT)
    .or(`from_club_id.eq.${validClubId},to_club_id.eq.${validClubId}`)
    .order('detected_at', { ascending: false })
    .limit(Math.min(Math.max(limit, 1), 100));
  return { rows: normalizeEvents(data), count: data?.length ?? 0, error: errorText(error) };
}

export async function getPlayerEvents(
  playerId: string,
  options: { allowedClubIds?: readonly string[] } = {},
): Promise<QueryResult<MembershipEventRow>> {
  const validId = parseUuid(playerId);
  if (validId === null) return emptyResult('Invalid player id');
  if (scopeEmpty(options.allowedClubIds)) return emptyResult(null);
  const supabase = await createServerSupabaseClient();
  // Membership events are append-only, so a player can exceed the REST cap.
  const rows: MembershipEventRow[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < WEB_SCOPE_MAX_PAGES; page += 1) {
    const from = page * WEB_SCOPE_PAGE_SIZE;
    let query = supabase
      .from('membership_events')
      .select(EVENT_SELECT)
      .eq('player_id', validId)
      .order('detected_at', { ascending: false })
      .order('id', { ascending: false })
      .range(from, from + WEB_SCOPE_PAGE_SIZE - 1);
    if (options.allowedClubIds !== undefined) {
      const ids = [...options.allowedClubIds].join(',');
      query = query.or(`from_club_id.in.(${ids}),to_club_id.in.(${ids})`);
    }
    const { data, error } = await query;
    const message = errorText(error);
    if (message !== null) return emptyResult(message);
    const batch = data ?? [];
    for (const row of normalizeEvents(batch)) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      rows.push(row);
    }
    if (batch.length < WEB_SCOPE_PAGE_SIZE) break;
  }
  return { rows, count: rows.length, error: null };
}

export async function getClubSnapshots(
  clubId: string,
  input: { days?: number; limit?: number; newestFirst?: boolean } = {},
): Promise<QueryResult<ClubSnapshotRow>> {
  const validClubId = parseUuid(clubId);
  if (validClubId === null) return emptyResult('Invalid club id');
  const supabase = await createServerSupabaseClient();
  const newestFirst = input.newestFirst === true;
  const since = input.days === undefined
    ? null
    : new Date(Date.now() - input.days * 24 * 60 * 60 * 1000).toISOString();
  const maxRows = input.limit === undefined ? undefined : Math.max(1, Math.floor(input.limit));

  // Ninety days of hourly snapshots is well past the REST row cap, so an
  // ascending read without paging would silently drop the newest history.
  const rows: ClubSnapshotRow[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < WEB_SCOPE_MAX_PAGES; page += 1) {
    if (maxRows !== undefined && rows.length >= maxRows) break;
    const requested = maxRows === undefined
      ? SNAPSHOT_PAGE_SIZE
      : Math.min(SNAPSHOT_PAGE_SIZE, maxRows - rows.length);
    const from = page * SNAPSHOT_PAGE_SIZE;
    let query = supabase
      .from('club_snapshots')
      .select('id, club_id, sync_run_id, captured_at, trophies, member_count, payload_hash')
      .eq('club_id', validClubId)
      .order('captured_at', { ascending: !newestFirst })
      .order('id', { ascending: !newestFirst })
      .range(from, from + requested - 1);
    if (since !== null) query = query.gte('captured_at', since);
    const { data, error } = await query;
    const message = errorText(error);
    if (message !== null) return emptyResult(message);

    const batch = (data ?? []) as ClubSnapshotRow[];
    for (const row of batch) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      rows.push(row);
      if (maxRows !== undefined && rows.length >= maxRows) break;
    }
    if (batch.length < requested) break;
  }
  return { rows, count: rows.length, error: null };
}

export async function getPlayerSnapshots(
  playerId: string,
  input: { allowedClubIds?: readonly string[]; days?: number; limit?: number } = {},
): Promise<QueryResult<PlayerSnapshotRow>> {
  const validId = parseUuid(playerId);
  if (validId === null) return emptyResult('Invalid player id');
  if (scopeEmpty(input.allowedClubIds)) return emptyResult(null);
  const { rows, error } = await readPlayerSnapshotPages(
    {
      p_player_id: validId,
      ...(input.allowedClubIds === undefined ? {} : { p_club_ids: input.allowedClubIds }),
    },
    input,
  );
  return { rows, count: rows.length, error };
}

export async function getPlayerBattles(
  playerId: string,
  input: { allowedClubIds?: readonly string[]; days?: number; limit?: number } = {},
): Promise<QueryResult<PlayerBattleRow>> {
  const validId = parseUuid(playerId);
  if (validId === null) return emptyResult('Invalid player id');
  if (scopeEmpty(input.allowedClubIds)) return emptyResult(null);
  if (input.allowedClubIds !== undefined) {
    const scoped = await getScopedPlayerIds(input.allowedClubIds, false);
    if (scoped.error !== null) return emptyResult(scoped.error);
    if (!scoped.ids.includes(validId)) return emptyResult(null);
  }
  const supabase = await createServerSupabaseClient();
  let query = supabase
    .from('player_battles')
    .select(
      'id, player_id, sync_run_id, battle_time, mode, map, battle_type, result, trophy_change, created_at',
    )
    .eq('player_id', validId)
    .order('battle_time', { ascending: false });
  if (input.days !== undefined) {
    const since = new Date(Date.now() - input.days * 24 * 60 * 60 * 1000).toISOString();
    query = query.gte('battle_time', since);
  }
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
  const { data, count, error } = await query.limit(limit);
  return { rows: (data ?? []) as PlayerBattleRow[], count: count ?? 0, error: errorText(error) };
}

export async function getSyncRuns(
  limit = 20,
  options: { clubIds?: readonly string[] } = {},
): Promise<QueryResult<SyncRunRow>> {
  const supabase = await createServerSupabaseClient();
  let query = supabase
    .from('sync_runs')
    .select(
      'id, scope, period_start, status, started_at, finished_at, error, last_error, records_processed, affected_club_ids, club_tags',
    )
    .order('started_at', { ascending: false });
  if (options.clubIds !== undefined) {
    const clubIds = [...options.clubIds];
    if (clubIds.length === 0) return emptyResult<SyncRunRow>(null);
    query = query.overlaps('affected_club_ids', clubIds);
  }
  const { data, error } = await query.limit(Math.min(Math.max(limit, 1), 100));
  return { rows: (data ?? []) as SyncRunRow[], count: data?.length ?? 0, error: errorText(error) };
}

export async function getNotifications(limit = 50): Promise<QueryResult<NotificationRow>> {
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from('notifications')
    .select('id, event_id, event_type, channel_id, kind, discord_message_id, created_at')
    .order('created_at', { ascending: false })
    .limit(Math.min(Math.max(limit, 1), 100));
  return { rows: (data ?? []) as NotificationRow[], count: data?.length ?? 0, error: errorText(error) };
}

export async function getAuditLogs(limit = 50): Promise<QueryResult<AuditLogRow>> {
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from('audit_logs')
    .select('id, actor_profile_id, action, target_type, target_id, details, created_at')
    .order('created_at', { ascending: false })
    .limit(Math.min(Math.max(limit, 1), 100));
  return { rows: (data ?? []) as AuditLogRow[], count: data?.length ?? 0, error: errorText(error) };
}

export async function getGuildSettings(): Promise<QueryResult<GuildSettingsRow>> {
  const supabase = await createServerSupabaseClient();
  const rows: GuildSettingsRow[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < WEB_SCOPE_MAX_PAGES; page += 1) {
    const from = page * WEB_SCOPE_PAGE_SIZE;
    const { data, error } = await supabase
      .from('guild_settings')
      .select('guild_id, announcement_channel_id, verified_role_id, updated_at')
      .order('guild_id', { ascending: true })
      .range(from, from + WEB_SCOPE_PAGE_SIZE - 1);
    const message = errorText(error);
    if (message !== null) return emptyResult(message);
    const batch = (data ?? []) as GuildSettingsRow[];
    for (const row of batch) {
      if (seen.has(row.guild_id)) continue;
      seen.add(row.guild_id);
      rows.push(row);
    }
    if (batch.length < WEB_SCOPE_PAGE_SIZE) break;
  }
  return { rows, count: rows.length, error: null };
}

/** Service-role reads: custom role tables are deliberately denied to browser clients. */
export async function getGuildCustomRoles(): Promise<QueryResult<GuildCustomRoleRow>> {
  const db = createTrustedClient();
  const { data, error } = await db
    .from('guild_custom_roles')
    .select('id, guild_id, name, description, permissions, created_at, updated_at')
    .order('guild_id', { ascending: true })
    .order('name', { ascending: true })
    .limit(200);
  return { rows: (data ?? []) as GuildCustomRoleRow[], count: data?.length ?? 0, error: errorText(error) };
}

/** Service-role reads: mapping rows are scoped to their guild in the admin UI. */
export async function getGuildRoleMappings(): Promise<QueryResult<GuildRoleMappingRow>> {
  const db = createTrustedClient();
  const { data, error } = await db
    .from('guild_role_mappings')
    .select('id, guild_id, discord_role_id, brawlhub_role, custom_role_id, updated_at')
    .order('guild_id', { ascending: true })
    .order('discord_role_id', { ascending: true })
    .limit(200);
  return { rows: (data ?? []) as GuildRoleMappingRow[], count: data?.length ?? 0, error: errorText(error) };
}

export async function getUserRoles(): Promise<QueryResult<UserRoleRow>> {
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from('user_roles')
    .select('id, user_id, scope, club_id, role, source, created_at')
    .order('created_at', { ascending: false })
    .limit(100);
  return { rows: (data ?? []) as UserRoleRow[], count: data?.length ?? 0, error: errorText(error) };
}

export async function getAdminProfiles(
  profileIds?: readonly string[],
): Promise<QueryResult<AdminProfileRow>> {
  const supabase = await createServerSupabaseClient();
  if (profileIds !== undefined) {
    const ids = [...new Set(profileIds.map(parseUuid).filter((id): id is string => id !== null))];
    const rows: AdminProfileRow[] = [];
    for (const chunk of chunkValues(ids, REST_IN_CHUNK_SIZE)) {
      const { data, error } = await supabase
        .from('profiles')
        .select('id, discord_user_id, username')
        .in('id', chunk);
      const message = errorText(error);
      if (message !== null) return emptyResult(message);
      rows.push(...((data ?? []) as AdminProfileRow[]));
    }
    return { rows, count: rows.length, error: null };
  }

  const { data, error } = await supabase
    .from('profiles')
    .select('id, discord_user_id, username')
    .order('discord_user_id', { ascending: true })
    .limit(100);
  return { rows: (data ?? []) as AdminProfileRow[], count: data?.length ?? 0, error: errorText(error) };
}

export async function getClubPrivate(clubId: string): Promise<QueryResult<ClubPrivateRow>> {
  const validClubId = parseUuid(clubId);
  if (validClubId === null) return emptyResult('Invalid club id');
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from('club_private')
    .select('club_id, announcement_channel_id, verified_role_id, notes')
    .eq('club_id', validClubId)
    .maybeSingle();
  return {
    rows: data === null ? [] : [data as ClubPrivateRow],
    count: data === null ? 0 : 1,
    error: errorText(error),
  };
}

/** Returns the current club link for each requested player id. */
export async function getPlayerClubs(
  playerIds: string[],
  options: { allowedClubIds?: readonly string[] } = {},
): Promise<Map<string, MembershipRow>> {
  if (scopeEmpty(options.allowedClubIds)) return new Map();
  const validIds = playerIds.map(parseUuid).filter((id): id is string => id !== null);
  const result = new Map<string, MembershipRow>();
  if (validIds.length === 0) return result;

  const supabase = await createServerSupabaseClient();
  let query = supabase
    .from('club_memberships')
    .select(
      'id, club_id, player_id, role, valid_from, valid_to, club:clubs!club_memberships_club_id_fkey(id, guild_id, tag, name, badge_id)',
    )
    .in('player_id', validIds)
    .is('valid_to', null);
  if (options.allowedClubIds !== undefined) query = query.in('club_id', [...options.allowedClubIds]);
  const { data } = await query;
  for (const membership of normalizeMemberships(data)) {
    result.set(membership.player_id, membership);
  }
  return result;
}

export async function getAllClubSnapshots(
  days?: number,
  options: { clubIds?: readonly string[] } = {},
): Promise<QueryResult<ClubSnapshotRow>> {
  if (scopeEmpty(options.clubIds)) return emptyResult(null);
  const since = days === undefined
    ? null
    : new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const scope = options.clubIds === undefined
    ? await getClubSnapshotScopeIds(since)
    : { ids: [...new Set(options.clubIds)], error: null };
  if (scope.error !== null) return emptyResult(scope.error);

  const db = createTrustedClient();
  const rows: ClubSnapshotRow[] = [];
  const seen = new Set<string>();

  for (const clubId of scope.ids) {
    let afterCapturedAt: string | null = null;
    let afterId: string | null = null;

    for (let page = 0; page < WEB_SCOPE_MAX_PAGES; page += 1) {
      const { data, error } = await db.rpc('club_snapshot_page', {
        p_club_ids: [clubId],
        p_since: since,
        p_completed_only: false,
        p_newest_first: false,
        p_limit: SNAPSHOT_PAGE_SIZE,
        p_after_captured_at: afterCapturedAt,
        p_after_id: afterId,
      });
      if (error !== null && error !== undefined) {
        return emptyResult(errorText(error) ?? 'Club snapshot page read failed');
      }

      const pageRows = Array.isArray(data) ? data : [];
      for (const value of pageRows) {
        const row = value as AnyRecord;
        const id = typeof row?.['id'] === 'string' ? row['id'] : null;
        const rowClubId = typeof row?.['club_id'] === 'string' ? row['club_id'] : clubId;
        const syncRunId = typeof row?.['sync_run_id'] === 'string' ? row['sync_run_id'] : null;
        const capturedAt = typeof row?.['captured_at'] === 'string' ? row['captured_at'] : null;
        if (id === null || syncRunId === null || capturedAt === null || seen.has(id)) continue;
        seen.add(id);
        rows.push({
          id,
          club_id: rowClubId,
          sync_run_id: syncRunId,
          captured_at: capturedAt,
          trophies: typeof row['trophies'] === 'number' ? row['trophies'] : null,
          member_count: typeof row['member_count'] === 'number' ? row['member_count'] : null,
          payload_hash: typeof row['payload_hash'] === 'string' ? row['payload_hash'] : '',
        });
      }

      if (pageRows.length < SNAPSHOT_PAGE_SIZE) break;
      const cursor = snapshotPageCursor(pageRows[pageRows.length - 1] as AnyRecord);
      if (cursor === null) break;
      if (cursor.capturedAt === afterCapturedAt && cursor.id === afterId) break;
      afterCapturedAt = cursor.capturedAt;
      afterId = cursor.id;
    }
  }

  const hashError = await hydrateClubSnapshotPayloadHashes(rows);
  if (hashError !== null) return emptyResult(hashError);
  return { rows, count: rows.length, error: null };
}

export async function getAllPlayerSnapshots(
  days?: number,
  options: { clubIds?: readonly string[]; playerIds?: readonly string[] } = {},
): Promise<QueryResult<PlayerSnapshotRow>> {
  if (scopeEmpty(options.clubIds) || scopeEmpty(options.playerIds)) return emptyResult(null);
  const { rows, error } = await readPlayerSnapshotPages(
    {
      ...(options.clubIds === undefined ? {} : { p_club_ids: options.clubIds }),
      ...(options.playerIds === undefined ? {} : { p_player_ids: options.playerIds }),
    },
    days === undefined ? {} : { days },
  );
  return { rows, count: rows.length, error };
}

/**
 * Earliest stored snapshot for a read scope, independent of the selected chart
 * range. Used only for the "collection began" label, never for plotted values.
 */
export async function getSnapshotCollectionStart(
  options: { clubIds?: readonly string[] } = {},
): Promise<{ capturedAt: string | null; error: string | null }> {
  if (scopeEmpty(options.clubIds)) return { capturedAt: null, error: null };
  const supabase = await createServerSupabaseClient();

  let clubQuery = supabase
    .from('club_snapshots')
    .select('captured_at')
    .order('captured_at', { ascending: true })
    .limit(1);
  if (options.clubIds !== undefined) {
    clubQuery = clubQuery.in('club_id', [...options.clubIds]);
  }
  const clubTimes = await clubQuery;
  if (clubTimes.error !== null && clubTimes.error !== undefined) {
    return { capturedAt: null, error: errorText(clubTimes.error) };
  }

  const playerEarliestResult = await readPlayerSnapshotPages(
    options.clubIds === undefined ? {} : { p_club_ids: options.clubIds },
    { limit: 1 },
  );
  if (playerEarliestResult.error !== null) {
    return { capturedAt: null, error: playerEarliestResult.error };
  }

  const clubEarliest =
    typeof clubTimes.data?.[0]?.captured_at === 'string' ? clubTimes.data[0].captured_at : null;
  const playerEarliest = playerEarliestResult.rows[0]?.captured_at ?? null;
  if (clubEarliest === null) return { capturedAt: playerEarliest, error: null };
  if (playerEarliest === null) return { capturedAt: clubEarliest, error: null };
  return { capturedAt: clubEarliest < playerEarliest ? clubEarliest : playerEarliest, error: null };
}

export interface OverviewData {
  hasData: boolean;
  clubs: number;
  players: number;
  memberships: number;
  trophies: { total: number | null; average: number | null };
  latestSync: SyncRunRow | null;
  recentEvents: MembershipEventRow[];
  recentRuns: SyncRunRow[];
  staleSync: boolean;
  error: string | null;
}

interface OverviewStats {
  readonly clubs: number;
  readonly players: number;
  readonly memberships: number;
  readonly trophyCount: number;
  readonly trophySum: number;
  readonly trophyAverage: number | null;
}

function parseOverviewStats(value: unknown): OverviewStats {
  const row = typeof value === 'object' && value !== null ? (value as AnyRecord) : {};
  const numberValue = (key: string): number =>
    typeof row[key] === 'number' && Number.isFinite(row[key]) ? row[key] : 0;
  const average =
    typeof row['trophy_average'] === 'number' && Number.isFinite(row['trophy_average'])
      ? row['trophy_average']
      : null;
  const trophyCount = numberValue('trophy_count');
  const trophySum = numberValue('trophy_sum');
  return {
    clubs: numberValue('clubs'),
    players: numberValue('players'),
    memberships: numberValue('memberships'),
    trophyCount,
    trophySum,
    trophyAverage: average ?? (trophyCount > 0 ? Math.round(trophySum / trophyCount) : null),
  };
}

export async function getOverview(options: { clubIds?: readonly string[] } = {}): Promise<OverviewData> {
  const clubIds = options.clubIds;
  const db = createTrustedClient();
  const statsResult = await db.rpc('web_overview_stats', {
    p_club_ids: clubIds === undefined ? null : [...clubIds],
  });
  const stats = parseOverviewStats(statsResult.data);
  const statsError = errorText(statsResult.error);

  const [clubs, players, syncRuns, events] = await Promise.all([
    getClubs({ page: 1, pageSize: 1, ...(clubIds === undefined ? {} : { clubIds: [...clubIds] }) }),
    getPlayers({ page: 1, pageSize: 1, ...(clubIds === undefined ? {} : { allowedClubIds: [...clubIds] }) }),
    getSyncRuns(10, { ...(clubIds === undefined ? {} : { clubIds: [...clubIds] }) }),
    getRecentEvents(12, { ...(clubIds === undefined ? {} : { allowedClubIds: [...clubIds] }) }),
  ]);

  const latestSync = syncRuns.rows.find((run) => run.status === 'completed') ?? null;
  const intervalMinutes = Number(process.env.SYNC_INTERVAL_MINUTES ?? '60');
  const intervalMs = Number.isFinite(intervalMinutes) && intervalMinutes > 0 ? intervalMinutes : 60;
  const staleAfterMs = Math.max(intervalMs * 2, 2) * 60 * 1000;
  const staleSync =
    latestSync?.finished_at === null ||
    latestSync === null ||
    Date.now() - new Date(latestSync.finished_at ?? 0).getTime() > staleAfterMs;

  const error = statsError ?? clubs.error ?? players.error ?? syncRuns.error ?? events.error ?? null;

  return {
    hasData: clubs.count > 0 || players.count > 0,
    clubs: stats.clubs,
    players: stats.players,
    memberships: stats.memberships,
    trophies: {
      total: statsError === null && stats.trophyCount > 0 ? stats.trophySum : null,
      average: statsError === null ? stats.trophyAverage : null,
    },
    latestSync,
    recentEvents: events.rows,
    recentRuns: syncRuns.rows,
    staleSync,
    error,
  };
}

export interface ClubSummary {
  club: ClubRow;
  latestSnapshot: ClubSnapshotRow | null;
  snapshots: ClubSnapshotRow[];
  rosterCount: number;
  averageMemberTrophies: number | null;
}

export async function getClubSummaries(options: { clubIds?: readonly string[] } = {}): Promise<QueryResult<ClubSummary>> {
  const clubs = await getClubs({ page: 1, pageSize: 100, ...(options.clubIds === undefined ? {} : { clubIds: [...options.clubIds] }) });
  if (clubs.error !== null || clubs.rows.length === 0) {
    return emptyResult(clubs.error);
  }

  const summaries = await Promise.all(
    clubs.rows.map(async (club) => {
      const [snapshots, roster] = await Promise.all([
        getClubSnapshots(club.id),
        getCurrentRoster(club.id),
      ]);
      const trophyValues = roster.rows
        .map((row) => row.player?.trophies)
        .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
      const total = trophyValues.reduce((sum, value) => sum + value, 0);
      return {
        club,
        latestSnapshot: snapshots.rows.at(-1) ?? null,
        snapshots: snapshots.rows,
        rosterCount: roster.count,
        averageMemberTrophies: trophyValues.length > 0 ? Math.round(total / trophyValues.length) : null,
      } satisfies ClubSummary;
    }),
  );

  return { rows: summaries, count: summaries.length, error: null };
}