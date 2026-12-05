import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BATTLE_RAW_RETENTION_DAYS,
  BATTLE_ROW_RETENTION_DAYS,
  battleRawCutoff,
  battleRowCutoff,
  deleteOldBattles,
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
