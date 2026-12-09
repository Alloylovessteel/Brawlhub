import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  API_METRICS_RETENTION_DAYS,
  BATTLE_RAW_RETENTION_DAYS,
  BATTLE_ROW_RETENTION_DAYS,
  SNAPSHOT_RETENTION_DAYS,
  apiMetricsCutoff,
  battleRawCutoff,
  battleRowCutoff,
  deleteExpiredInteractionState,
  deleteExpiredOfficialCache,
  deleteOldApiMetrics,
  deleteOldBattles,
  deleteOldSnapshots,
  snapshotCutoff,
  trimOldBattleRaw,
} from './service';

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  rpc: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  updateLt: vi.fn(),
  neq: vi.fn(),
  deleteLt: vi.fn(),
}));

vi.mock('@brawlhub/database', () => ({
  createTrustedClient: () => ({ from: mocks.from, rpc: mocks.rpc }),
}));

describe('battle retention windows', () => {
  it('keeps raw payloads for 3 days and full rows for 60 days by default', () => {
    expect(BATTLE_RAW_RETENTION_DAYS).toBe(3);
    expect(BATTLE_ROW_RETENTION_DAYS).toBe(60);
    expect(battleRawCutoff(new Date('2026-11-21T00:00:00.000Z'))).toBe('2026-11-18T00:00:00.000Z');
    expect(battleRowCutoff(new Date('2026-11-21T00:00:00.000Z'))).toBe('2026-09-22T00:00:00.000Z');
  });

  it('respects an explicit day count', () => {
    expect(battleRawCutoff(new Date('2026-11-21T00:00:00.000Z'), 7)).toBe('2026-11-14T00:00:00.000Z');
    expect(battleRowCutoff(new Date('2026-11-21T00:00:00.000Z'), 30)).toBe('2026-10-22T00:00:00.000Z');
  });
});

describe('trimOldBattleRaw', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.from.mockReturnValue({ update: mocks.update });
    mocks.update.mockReturnValue({ lt: mocks.updateLt });
    mocks.updateLt.mockReturnValue({ neq: mocks.neq });
    mocks.neq.mockResolvedValue({ data: null, error: null, count: 1 });
  });

  it('compares the jsonb raw column with a valid JSON literal string', async () => {
    const result = await trimOldBattleRaw(new Date('2026-11-21T00:00:00.000Z'));

    expect(mocks.from).toHaveBeenCalledWith('player_battles');
    expect(mocks.update).toHaveBeenCalledWith({ raw: {} }, { count: 'exact' });
    expect(mocks.updateLt).toHaveBeenCalledWith('battle_time', '2026-11-18T00:00:00.000Z');
    expect(mocks.neq).toHaveBeenCalledWith('raw', '{}');
    expect(result).toEqual({
      trimmed: 1,
      cutoff: '2026-11-18T00:00:00.000Z',
    });
  });
});

describe('deleteOldBattles', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.from.mockReturnValue({ delete: mocks.delete });
    mocks.delete.mockReturnValue({ lt: mocks.deleteLt });
    mocks.deleteLt.mockResolvedValue({ data: null, error: null, count: 2 });
  });

  it('deletes rows outside the 60-day window and reports the count', async () => {
    const result = await deleteOldBattles(new Date('2026-11-21T00:00:00.000Z'));

    expect(mocks.from).toHaveBeenCalledWith('player_battles');
    expect(mocks.delete).toHaveBeenCalledWith({ count: 'exact' });
    expect(mocks.deleteLt).toHaveBeenCalledWith('battle_time', '2026-09-22T00:00:00.000Z');
    expect(result).toEqual({
      deleted: 2,
      cutoff: '2026-09-22T00:00:00.000Z',
    });
  });
});

describe('deleteOldSnapshots', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rpc.mockResolvedValue({
      data: [{ club_snapshots: 1, player_snapshots: 2 }],
      error: null,
    });
  });

  it('defaults to a 90-day window', () => {
    expect(SNAPSHOT_RETENTION_DAYS).toBe(90);
    expect(snapshotCutoff(new Date('2026-11-21T00:00:00.000Z'))).toBe('2026-08-23T00:00:00.000Z');
  });

  it('deletes unreferenced snapshots through the retention RPC', async () => {
    const result = await deleteOldSnapshots(new Date('2026-11-21T00:00:00.000Z'));

    expect(mocks.rpc).toHaveBeenCalledWith('purge_old_snapshots', {
      p_cutoff: '2026-08-23T00:00:00.000Z',
    });
    expect(result).toEqual({
      clubSnapshots: 1,
      playerSnapshots: 2,
      cutoff: '2026-08-23T00:00:00.000Z',
    });
  });

  it('surfaces RPC failures instead of silently reporting zero', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { message: 'boom' } });

    await expect(deleteOldSnapshots(new Date('2026-11-21T00:00:00.000Z'))).rejects.toThrow(
      'Snapshot retention failed: boom',
    );
  });
});

describe('deleteExpiredOfficialCache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.from.mockReturnValue({ delete: mocks.delete });
    mocks.delete.mockReturnValue({ lt: mocks.deleteLt });
    mocks.deleteLt.mockResolvedValue({ data: null, error: null, count: 2 });
  });

  it('deletes cache rows whose expiry has passed', async () => {
    const result = await deleteExpiredOfficialCache(new Date('2026-11-21T00:00:00.000Z'));

    expect(mocks.from).toHaveBeenCalledWith('official_api_cache');
    expect(mocks.delete).toHaveBeenCalledWith({ count: 'exact' });
    expect(mocks.deleteLt).toHaveBeenCalledWith('expires_at', '2026-11-21T00:00:00.000Z');
    expect(result).toEqual({ deleted: 2 });
  });
});

describe('deleteOldApiMetrics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.from.mockReturnValue({ delete: mocks.delete });
    mocks.delete.mockReturnValue({ lt: mocks.deleteLt });
    mocks.deleteLt.mockResolvedValue({ data: null, error: null, count: 1 });
  });

  it('defaults to a 30-day metrics window', () => {
    expect(API_METRICS_RETENTION_DAYS).toBe(30);
    expect(apiMetricsCutoff(new Date('2026-11-21T00:00:00.000Z'))).toBe(
      '2026-10-22T00:00:00.000Z',
    );
  });

  it('deletes metrics outside the window', async () => {
    const result = await deleteOldApiMetrics(new Date('2026-11-21T00:00:00.000Z'));

    expect(mocks.from).toHaveBeenCalledWith('api_call_metrics');
    expect(mocks.delete).toHaveBeenCalledWith({ count: 'exact' });
    expect(mocks.deleteLt).toHaveBeenCalledWith('requested_at', '2026-10-22T00:00:00.000Z');
    expect(result).toEqual({ deleted: 1, cutoff: '2026-10-22T00:00:00.000Z' });
  });
});

describe('deleteExpiredInteractionState', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.from.mockImplementation((table: string) => ({
      delete: () => ({
        lt: async () => ({ data: null, error: null, count: table === 'guild_interaction_sessions' ? 2 : 1 }),
      }),
    }));
  });

  it('deletes expired state rows after a one-day grace period', async () => {
    const result = await deleteExpiredInteractionState(new Date('2026-11-21T00:00:00.000Z'));

    expect(mocks.from).toHaveBeenCalledWith('guild_interaction_sessions');
    expect(mocks.from).toHaveBeenCalledWith('guild_interaction_replays');
    expect(mocks.from).toHaveBeenCalledWith('verification_challenges');
    expect(mocks.from).toHaveBeenCalledWith('guild_runtime_leases');
    expect(result).toEqual({
      sessions: 2,
      replays: 1,
      challenges: 1,
      leases: 1,
      cutoff: '2026-11-20T00:00:00.000Z',
    });
  });
});
