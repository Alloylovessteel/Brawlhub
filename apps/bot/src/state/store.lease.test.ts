import { beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireRuntimeLease, clearStateCachesForTests } from './index.js';

const mocks = vi.hoisted(() => ({
  createTrustedClient: vi.fn(),
}));

vi.mock('@brawlhub/database', () => ({ createTrustedClient: mocks.createTrustedClient }));

type Row = Record<string, unknown>;

interface UpsertCall {
  readonly payload: Row;
  readonly options: unknown;
}

/**
 * Minimal stand-in for the `guild_runtime_leases` table. The real table has a
 * primary key on `(lease_kind, scope)`, so an `upsert` with
 * `ignoreDuplicates: true` returns no row when one already exists instead of
 * raising a 23505.
 */
function fakeLeaseTable(initial: Row | null): {
  client: { from: (table: string) => unknown };
  upserts: UpsertCall[];
  row: () => Row | null;
} {
  let row = initial;
  const upserts: UpsertCall[] = [];

  function builder(): Record<string, unknown> {
    let mode: 'select' | 'upsert' | 'update' = 'select';
    let payload: Row = {};
    const filters: Array<{ column: string; value: unknown }> = [];

    const query: Record<string, unknown> = {
      upsert(next: Row, options: unknown) {
        mode = 'upsert';
        payload = next;
        upserts.push({ payload: next, options });
        return query;
      },
      update(next: Row) {
        mode = 'update';
        payload = next;
        return query;
      },
      select() {
        return query;
      },
      eq(column: string, value: unknown) {
        filters.push({ column, value });
        return query;
      },
      lt(column: string, value: unknown) {
        filters.push({ column: `lt:${column}`, value });
        return query;
      },
      async maybeSingle() {
        if (mode === 'upsert') {
          if (row === null) {
            row = { ...payload };
            return { data: row, error: null };
          }
          return { data: null, error: null };
        }
        if (mode === 'update') {
          if (row === null) return { data: null, error: null };
          const matches = filters.every(({ column, value }) => {
            if (column.startsWith('lt:')) return true;
            return row?.[column] === value;
          });
          if (!matches) return { data: null, error: null };
          row = { ...row, ...payload };
          return { data: row, error: null };
        }
        return { data: row, error: null };
      },
    };
    return query;
  }

  return {
    client: { from: () => builder() },
    upserts,
    row: () => row,
  };
}

const LEASE_KEY = { leaseKind: 'managed-sync', scope: 'all-guilds' } as const;

function existingRow(overrides: Row = {}): Row {
  const now = Date.now();
  return {
    lease_kind: LEASE_KEY.leaseKind,
    scope: LEASE_KEY.scope,
    owner_id: 'owner-1',
    acquired_at: new Date(now - 60_000).toISOString(),
    expires_at: new Date(now - 1_000).toISOString(),
    released_at: new Date(now - 2_000).toISOString(),
    ...overrides,
  };
}

describe('acquireRuntimeLease (persistent)', () => {
  beforeEach(() => {
    clearStateCachesForTests();
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
    mocks.createTrustedClient.mockReset();
  });

  it('inserts through a conflict-ignoring upsert instead of a plain insert', async () => {
    const table = fakeLeaseTable(null);
    mocks.createTrustedClient.mockReturnValue(table.client);

    const result = await acquireRuntimeLease({ ...LEASE_KEY, ownerId: 'owner-1', ttlMs: 60_000 });

    expect(result.kind).toBe('acquired');
    expect(table.upserts).toHaveLength(1);
    expect(table.upserts[0]?.options).toEqual({
      onConflict: 'lease_kind,scope',
      ignoreDuplicates: true,
    });
    expect(table.row()?.owner_id).toBe('owner-1');
    expect(table.row()?.released_at).toBeNull();
  });

  it('re-acquires a released row after the ignored duplicate insert', async () => {
    const table = fakeLeaseTable(existingRow());
    mocks.createTrustedClient.mockReturnValue(table.client);

    const result = await acquireRuntimeLease({ ...LEASE_KEY, ownerId: 'owner-2', ttlMs: 60_000 });

    expect(result.kind).toBe('acquired');
    expect(table.upserts).toHaveLength(1);
    expect(table.row()?.owner_id).toBe('owner-2');
  });

  it('reports held when the existing lease is still active', async () => {
    const table = fakeLeaseTable(
      existingRow({
        owner_id: 'owner-1',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        released_at: null,
      }),
    );
    mocks.createTrustedClient.mockReturnValue(table.client);

    const result = await acquireRuntimeLease({ ...LEASE_KEY, ownerId: 'owner-2', ttlMs: 60_000 });

    expect(result.kind).toBe('held');
    expect(table.row()?.owner_id).toBe('owner-1');
  });
});
