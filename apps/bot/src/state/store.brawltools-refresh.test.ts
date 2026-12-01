import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearStateCachesForTests,
  readBrawlToolsRefreshMarker,
  recordBrawlToolsRefreshMarker,
} from './index.js';

const mocks = vi.hoisted(() => ({
  createTrustedClient: vi.fn(),
}));

vi.mock('@brawlhub/database', () => ({ createTrustedClient: mocks.createTrustedClient }));

type Row = Record<string, unknown>;

function fakeMarkerTable(): {
  client: { from: (table: string) => unknown };
  rows: () => readonly Row[];
} {
  const rows: Row[] = [];
  const builder = () => {
    let mode: 'select' | 'upsert' = 'select';
    let payload: Row = {};
    const filters: Array<{ column: string; value: unknown }> = [];

    const query: Record<string, unknown> = {
      select() {
        return query;
      },
      eq(column: string, value: unknown) {
        filters.push({ column, value });
        return query;
      },
      upsert(next: Row) {
        mode = 'upsert';
        payload = next;
        return query;
      },
      async maybeSingle() {
        if (mode === 'upsert') {
          const index = rows.findIndex((row) => row['club_tag'] === payload['club_tag']);
          if (index >= 0) rows[index] = { ...rows[index], ...payload };
          else rows.push({ ...payload });
          return { data: payload, error: null };
        }
        const row = rows.find((candidate) =>
          filters.every(({ column, value }) => candidate[column] === value),
        );
        return { data: row ?? null, error: null };
      },
    };
    return query;
  };
  return { client: { from: () => builder() }, rows: () => rows };
}

beforeEach(() => {
  clearStateCachesForTests();
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
  mocks.createTrustedClient.mockReset();
});

afterEach(() => {
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  clearStateCachesForTests();
});

describe('BrawlTools refresh markers', () => {
  it('persists a success and then a failure without losing the success timestamp', async () => {
    const table = fakeMarkerTable();
    mocks.createTrustedClient.mockReturnValue(table.client);
    const successAt = Date.parse('2026-12-01T00:00:00.000Z');
    const failureAt = Date.parse('2026-12-01T04:00:00.000Z');

    await recordBrawlToolsRefreshMarker({ clubTag: 'ALPHA', outcome: 'success', now: successAt });
    await recordBrawlToolsRefreshMarker({ clubTag: 'ALPHA', outcome: 'failure', now: failureAt });

    expect(table.rows()).toHaveLength(1);
    expect(table.rows()[0]).toEqual({
      club_tag: 'ALPHA',
      last_success_at: new Date(successAt).toISOString(),
      last_attempt_at: new Date(failureAt).toISOString(),
    });
  });

  it('reads persisted markers back as epoch milliseconds', async () => {
    const table = fakeMarkerTable();
    mocks.createTrustedClient.mockReturnValue(table.client);
    const successAt = Date.parse('2026-12-01T00:00:00.000Z');
    await recordBrawlToolsRefreshMarker({ clubTag: 'ALPHA', outcome: 'success', now: successAt });

    const marker = await readBrawlToolsRefreshMarker('ALPHA');

    expect(marker).toEqual({
      clubTag: 'ALPHA',
      lastSuccessAt: successAt,
      lastAttemptAt: successAt,
    });
  });

  it('keeps markers in memory when no service role key is configured', async () => {
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    clearStateCachesForTests();
    const now = Date.parse('2026-12-01T00:00:00.000Z');

    await recordBrawlToolsRefreshMarker({ clubTag: 'ALPHA', outcome: 'failure', now });

    expect(await readBrawlToolsRefreshMarker('ALPHA')).toEqual({
      clubTag: 'ALPHA',
      lastSuccessAt: null,
      lastAttemptAt: now,
    });
    expect(mocks.createTrustedClient).not.toHaveBeenCalled();
  });
});
