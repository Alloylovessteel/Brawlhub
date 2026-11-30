import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  clearVerificationOperationLocksForTests,
  verificationTagScope,
  verificationUserScope,
  withVerificationOperationLock,
} from './operation-lock';

interface LeaseRow {
  readonly owner: string;
  readonly acquiredAt: number;
}

interface FakeDb {
  readonly client: SupabaseClient;
  readonly leases: Map<string, LeaseRow>;
  readonly calls: Array<{ readonly name: string; readonly scope: string }>;
  acquireResult?: boolean | undefined;
}

function fakeDb(): FakeDb {
  const leases = new Map<string, LeaseRow>();
  const calls: Array<{ readonly name: string; readonly scope: string }> = [];
  let sequence = 0;
  const state: { acquireResult?: boolean | undefined } = {};

  return {
    client: {
      async rpc(name: string, args: Record<string, unknown>) {
        const scope = String(args['p_scope'] ?? '');
        calls.push({ name, scope });
        sequence += 1;
        const owner = String(args['p_owner_id'] ?? `owner-${sequence}`);

        if (name === 'acquire_bot_operation_lease') {
          if (state.acquireResult !== undefined) {
            return { data: state.acquireResult, error: null };
          }
          const existing = leases.get(scope);
          if (existing !== undefined && existing.owner !== owner) {
            return { data: false, error: null };
          }
          leases.set(scope, { owner, acquiredAt: sequence });
          return { data: true, error: null };
        }

        if (name === 'release_bot_operation_lease') {
          const existing = leases.get(scope);
          if (existing?.owner === owner) leases.delete(scope);
          return { data: true, error: null };
        }

        throw new Error(`Unexpected RPC ${name}`);
      },
    } as unknown as SupabaseClient,
    leases,
    calls,
    get acquireResult() {
      return state.acquireResult;
    },
    set acquireResult(value: boolean | undefined) {
      state.acquireResult = value;
    },
  };
}

beforeEach(() => {
  clearVerificationOperationLocksForTests();
});

describe('withVerificationOperationLock', () => {
  it('serializes same-user operations and releases every acquired scope', async () => {
    const db = fakeDb();
    const user = verificationUserScope('111111111111111111');
    const firstTag = verificationTagScope('YQPQ0Q2CL');
    const secondTag = verificationTagScope('2U8G9');
    let active = 0;
    let maxActive = 0;
    const task = async (label: string) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active -= 1;
      return label;
    };

    const [first, second] = await Promise.all([
      withVerificationOperationLock([user, firstTag], () => task('first'), { db: db.client }),
      withVerificationOperationLock([user, secondTag], () => task('second'), { db: db.client }),
    ]);

    expect(first).toEqual({ kind: 'ok', value: 'first' });
    expect(second).toEqual({ kind: 'ok', value: 'second' });
    expect(maxActive).toBe(1);
    expect(db.leases.size).toBe(0);
    expect(db.calls.filter((call) => call.name === 'acquire_bot_operation_lease')).toHaveLength(4);
  });

  it('returns busy without running the task when another process owns a scope', async () => {
    const db = fakeDb();
    const scope = verificationTagScope('YQPQ0Q2CL');
    db.leases.set(scope, { owner: 'other-process', acquiredAt: 0 });
    const task = vi.fn(async () => 'should-not-run');

    const result = await withVerificationOperationLock(
      [verificationUserScope('111111111111111111'), scope],
      task,
      { db: db.client },
    );

    expect(result).toEqual({ kind: 'busy' });
    expect(task).not.toHaveBeenCalled();
    expect(db.calls.some((call) => call.name === 'release_bot_operation_lease')).toBe(false);
  });

  it('releases only leases owned by this operation', async () => {
    const db = fakeDb();
    const user = verificationUserScope('111111111111111111');
    db.leases.set(user, { owner: 'other-process', acquiredAt: 0 });

    const result = await withVerificationOperationLock([user], async () => 'unreachable', {
      db: db.client,
    });

    expect(result).toEqual({ kind: 'busy' });
    expect(db.leases.get(user)?.owner).toBe('other-process');
    expect(db.calls.some((call) => call.name === 'release_bot_operation_lease')).toBe(false);
  });

  it('releases the local queue and database leases when the task fails', async () => {
    const db = fakeDb();
    const scope = verificationUserScope('111111111111111111');

    await expect(
      withVerificationOperationLock([scope], async () => {
        throw new Error('task failed');
      }, { db: db.client }),
    ).rejects.toThrow('task failed');
    expect(db.leases.size).toBe(0);

    const retry = await withVerificationOperationLock([scope], async () => 'retry', {
      db: db.client,
    });
    expect(retry).toEqual({ kind: 'ok', value: 'retry' });
    expect(db.leases.size).toBe(0);
  });
});
