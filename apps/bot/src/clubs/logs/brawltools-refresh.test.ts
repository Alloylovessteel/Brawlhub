import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrawlToolsRefreshMarker } from '../../state/store.js';

const mocks = vi.hoisted(() => ({
  readMarker: vi.fn(),
  recordMarker: vi.fn(),
  logger: { warn: vi.fn() },
}));

vi.mock('../../state/store.js', () => ({
  readBrawlToolsRefreshMarker: mocks.readMarker,
  recordBrawlToolsRefreshMarker: mocks.recordMarker,
}));
vi.mock('@brawlhub/logging', () => ({ createLogger: () => mocks.logger }));

import {
  DEFAULT_BRAWLTOOLS_REFRESH_MINUTES,
  DEFAULT_BRAWLTOOLS_RETRY_MINUTES,
  readBrawlToolsRefreshMinutes,
  readBrawlToolsRetryMinutes,
  recordBrawlToolsLiveResult,
  resetBrawlToolsLiveRefreshGate,
  shouldRefreshBrawlToolsLive,
} from './brawltools-refresh';

const START = new Date('2026-12-01T00:00:00.000Z');
const OPTIONS = { successIntervalMinutes: 240, retryIntervalMinutes: 15 };

function at(minutes: number): Date {
  return new Date(START.getTime() + minutes * 60_000);
}

let markers: Map<string, BrawlToolsRefreshMarker>;

beforeEach(() => {
  markers = new Map<string, BrawlToolsRefreshMarker>();
  mocks.readMarker.mockReset();
  mocks.readMarker.mockImplementation(async (clubTag: string) => markers.get(clubTag) ?? null);
  mocks.recordMarker.mockReset();
  mocks.recordMarker.mockImplementation(async (input: {
    readonly clubTag: string;
    readonly outcome: 'success' | 'failure';
    readonly now: number;
  }) => {
    const previous = markers.get(input.clubTag) ?? null;
    const marker = {
      clubTag: input.clubTag,
      lastSuccessAt: input.outcome === 'success' ? input.now : (previous?.lastSuccessAt ?? null),
      lastAttemptAt: input.now,
    };
    markers.set(marker.clubTag, marker);
    return marker;
  });
  mocks.logger.warn.mockReset();
  resetBrawlToolsLiveRefreshGate();
});

describe('cadence settings', () => {
  it('defaults to 240 minutes for success and 15 for retries', () => {
    expect(DEFAULT_BRAWLTOOLS_REFRESH_MINUTES).toBe(240);
    expect(DEFAULT_BRAWLTOOLS_RETRY_MINUTES).toBe(15);
    expect(readBrawlToolsRefreshMinutes({})).toBe(240);
    expect(readBrawlToolsRetryMinutes({})).toBe(15);
  });

  it('ignores blank/invalid values and clamps to 1..1440', () => {
    expect(readBrawlToolsRefreshMinutes({ BRAWLTOOLS_REFRESH_MINUTES: '  ' })).toBe(240);
    expect(readBrawlToolsRetryMinutes({ BRAWLTOOLS_RETRY_MINUTES: 'soon' })).toBe(15);
    expect(readBrawlToolsRefreshMinutes({ BRAWLTOOLS_REFRESH_MINUTES: '0' })).toBe(1);
    expect(readBrawlToolsRetryMinutes({ BRAWLTOOLS_RETRY_MINUTES: '9999' })).toBe(1440);
    expect(readBrawlToolsRefreshMinutes({ BRAWLTOOLS_REFRESH_MINUTES: '12.9' })).toBe(12);
  });
});

describe('shouldRefreshBrawlToolsLive', () => {
  it('allows the first lookup and blocks only for a short retry cooldown after a failure', async () => {
    expect(await shouldRefreshBrawlToolsLive('ALPHA', START, OPTIONS)).toBe(true);
    await recordBrawlToolsLiveResult('ALPHA', 'failure', START);

    expect(await shouldRefreshBrawlToolsLive('ALPHA', at(14), OPTIONS)).toBe(false);
    expect(await shouldRefreshBrawlToolsLive('ALPHA', at(15), OPTIONS)).toBe(true);
  });

  it('blocks for four hours after a success, not just the retry cooldown', async () => {
    await recordBrawlToolsLiveResult('ALPHA', 'success', START);

    expect(await shouldRefreshBrawlToolsLive('ALPHA', at(15), OPTIONS)).toBe(false);
    expect(await shouldRefreshBrawlToolsLive('ALPHA', at(239), OPTIONS)).toBe(false);
    expect(await shouldRefreshBrawlToolsLive('ALPHA', at(240), OPTIONS)).toBe(true);
  });

  it('does not lose a previous success timestamp when a later attempt fails', async () => {
    await recordBrawlToolsLiveResult('ALPHA', 'success', at(60));
    await recordBrawlToolsLiveResult('ALPHA', 'failure', at(240));

    // Success was 195 minutes ago, so the long cooldown still applies even
    // though the short retry cooldown has expired.
    expect(await shouldRefreshBrawlToolsLive('ALPHA', at(255), OPTIONS)).toBe(false);
    expect(await shouldRefreshBrawlToolsLive('ALPHA', at(300), OPTIONS)).toBe(true);
  });

  it('tracks each cleaned club tag independently', async () => {
    await recordBrawlToolsLiveResult('#alpha', 'success', START);
    await recordBrawlToolsLiveResult('BETA', 'success', START);

    expect(await shouldRefreshBrawlToolsLive('ALPHA', at(1), OPTIONS)).toBe(false);
    expect(await shouldRefreshBrawlToolsLive('beta', at(1), OPTIONS)).toBe(false);
    expect(await shouldRefreshBrawlToolsLive('GAMMA', at(1), OPTIONS)).toBe(true);
  });

  it('stays fail-open for an empty tag and a backwards clock', async () => {
    expect(await shouldRefreshBrawlToolsLive('   ', START, OPTIONS)).toBe(true);
    expect(await shouldRefreshBrawlToolsLive('ALPHA', at(60), OPTIONS)).toBe(true);
    await recordBrawlToolsLiveResult('ALPHA', 'success', at(60));
    expect(await shouldRefreshBrawlToolsLive('ALPHA', at(30), OPTIONS)).toBe(true);
    expect(await shouldRefreshBrawlToolsLive('ALPHA', at(61), OPTIONS)).toBe(false);
  });

  it('falls back to local state when the persistent marker is unavailable', async () => {
    mocks.readMarker.mockRejectedValue(new Error('relation does not exist'));
    mocks.recordMarker.mockRejectedValue(new Error('relation does not exist'));

    expect(await shouldRefreshBrawlToolsLive('ALPHA', START, OPTIONS)).toBe(true);
    await recordBrawlToolsLiveResult('ALPHA', 'failure', START);

    expect(await shouldRefreshBrawlToolsLive('ALPHA', at(14), OPTIONS)).toBe(false);
    expect(await shouldRefreshBrawlToolsLive('ALPHA', at(15), OPTIONS)).toBe(true);
    expect(mocks.logger.warn).toHaveBeenCalledTimes(1);
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'BrawlTools refresh marker unavailable; using local state',
      expect.any(Object),
    );
  });
});
