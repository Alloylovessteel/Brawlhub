import type { SupabaseClient } from '@supabase/supabase-js';
import type { ClubRef } from './roles';

// PostgREST caps a response at max_rows (1000 by default). Discord grant
// derivation still needs every active club, so discovery has to page.
const CLUB_REF_PAGE_SIZE = 1000;
const CLUB_REF_MAX_PAGES = 1000;

/** Every active registered club, paged past the REST row cap. */
export async function readActiveClubRefs(
  db: SupabaseClient,
): Promise<{ data: ClubRef[] | null; error: unknown }> {
  const clubs: ClubRef[] = [];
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
    for (const club of batch) {
      if (typeof club.id !== 'string' || seen.has(club.id)) continue;
      seen.add(club.id);
      clubs.push(club);
    }
    if (batch.length < CLUB_REF_PAGE_SIZE) break;
  }
  return { data: clubs, error: null };
}
