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
  update: vi.fn(),
  delete: vi.fn(),
  updateLt: vi.fn(),
  neq: vi.fn(),
  selectUpdated: vi.fn(),
  deleteLt: vi.fn(),
  selectDeleted: vi.fn(),
}));

vi.mock('@brawlhub/database', () => ({
  createTrustedClient: () => ({ from: mocks.from }),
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
    mocks.neq.mockReturnValue({ select: mocks.selectUpdated });
    mocks.selectUpdated.mockResolvedValue({ data: [{ id: 'battle-1' }], error: null });
  });

  it('compares the jsonb raw column with a valid JSON literal string', async () => {
    const result = await trimOldBattleRaw(new Date('2026-11-21T00:00:00.000Z'));

    expect(mocks.from).toHaveBeenCalledWith('player_battles');
    expect(mocks.update).toHaveBeenCalledWith({ raw: {} });
    expect(mocks.updateLt).toHaveBeenCalledWith('battle_time', '2026-11-18T00:00:00.000Z');
    expect(mocks.neq).toHaveBeenCalledWith('raw', '{}');
    expect(mocks.selectUpdated).toHaveBeenCalledWith('id');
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
    mocks.deleteLt.mockReturnValue({ select: mocks.selectDeleted });
    mocks.selectDeleted.mockResolvedValue({ data: [{ id: 'battle-1' }, { id: 'battle-2' }], error: null });
  });

  it('deletes rows outside the 60-day window and reports the count', async () => {
    const result = await deleteOldBattles(new Date('2026-11-21T00:00:00.000Z'));

    expect(mocks.from).toHaveBeenCalledWith('player_battles');
    expect(mocks.deleteLt).toHaveBeenCalledWith('battle_time', '2026-09-22T00:00:00.000Z');
    expect(mocks.selectDeleted).toHaveBeenCalledWith('id');
    expect(result).toEqual({
      deleted: 2,
      cutoff: '2026-09-22T00:00:00.000Z',
    });
  });
});

describe('deleteOldSnapshots', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.from.mockImplementation((table: string) => ({
      delete: () => ({
        lt: () => ({
          select: async () =>
            table === 'club_snapshots'
              ? { data: [{ id: 'club-snap-1' }], error: null }
              : { data: [{ id: 'player-snap-1' }, { id: 'player-snap-2' }], error: null },
        }),
      }),
    }));
  });

  it('defaults to a 90-day window', () => {
    expect(SNAPSHOT_RETENTION_DAYS).toBe(90);
    expect(snapshotCutoff(new Date('2026-11-21T00:00:00.000Z'))).toBe('2026-08-23T00:00:00.000Z');
  });

  it('deletes club and player snapshots outside the window', async () => {
    const result = await deleteOldSnapshots(new Date('2026-11-21T00:00:00.000Z'));

    expect(mocks.from).toHaveBeenCalledWith('club_snapshots');
    expect(mocks.from).toHaveBeenCalledWith('player_snapshots');
    expect(result).toEqual({
      clubSnapshots: 1,
      playerSnapshots: 2,
      cutoff: '2026-08-23T00:00:00.000Z',
    });
  });
});

describe('deleteExpiredOfficialCache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.from.mockReturnValue({ delete: mocks.delete });
    mocks.delete.mockReturnValue({ lt: mocks.deleteLt });
    mocks.deleteLt.mockReturnValue({ select: mocks.selectDeleted });
    mocks.selectDeleted.mockResolvedValue({
      data: [{ provider: 'brawl_stars' }, { provider: 'brawl_stars' }],
      error: null,
    });
  });

  it('deletes cache rows whose expiry has passed', async () => {
    const result = await deleteExpiredOfficialCache(new Date('2026-11-21T00:00:00.000Z'));

    expect(mocks.from).toHaveBeenCalledWith('official_api_cache');
    expect(mocks.deleteLt).toHaveBeenCalledWith('expires_at', '2026-11-21T00:00:00.000Z');
    expect(result).toEqual({ deleted: 2 });
  });
});

describe('deleteOldApiMetrics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.from.mockReturnValue({ delete: mocks.delete });
    mocks.delete.mockReturnValue({ lt: mocks.deleteLt });
    mocks.deleteLt.mockReturnValue({ select: mocks.selectDeleted });
    mocks.selectDeleted.mockResolvedValue({ data: [{ provider: 'brawl_stars' }], error: null });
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
    expect(mocks.deleteLt).toHaveBeenCalledWith('requested_at', '2026-10-22T00:00:00.000Z');
    expect(result).toEqual({ deleted: 1, cutoff: '2026-10-22T00:00:00.000Z' });
  });
});

describe('deleteExpiredInteractionState', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.from.mockImplementation((table: string) => ({
      delete: () => ({
        lt: () => ({
          select: async () => ({ data: table === 'guild_interaction_sessions' ? [{}, {}] : [{}], error: null }),
        }),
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
