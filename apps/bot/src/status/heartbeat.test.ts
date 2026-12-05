import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ createTrustedClient: vi.fn() }));

vi.mock('@brawlhub/database', () => ({ createTrustedClient: mocks.createTrustedClient }));

import { BUILD_HEARTBEAT_ID, recordBuildHeartbeat } from './heartbeat';
import { APPLICATION_VERSION, applicationBuildCommit, applicationVersionLabel } from './version';

function fakeDb(result: { error: { message: string } | null } = { error: null }) {
  const upsert = vi.fn(async (_row: unknown, _options?: unknown) => result);
  const from = vi.fn(() => ({ upsert }));
  return { db: { from }, from, upsert };
}

const originalCommit = process.env.BRAWLHUB_COMMIT;

beforeEach(() => {
  mocks.createTrustedClient.mockReset();
  delete process.env.BRAWLHUB_COMMIT;
});

afterEach(() => {
  if (originalCommit === undefined) delete process.env.BRAWLHUB_COMMIT;
  else process.env.BRAWLHUB_COMMIT = originalCommit;
});

describe('recordBuildHeartbeat', () => {
  it('writes the running version, commit and start time', async () => {
    process.env.BRAWLHUB_COMMIT = 'ABCDEF1234';
    const { db, from, upsert } = fakeDb();
    mocks.createTrustedClient.mockReturnValue(db);
    const startedAt = new Date('2026-12-05T12:00:00.000Z');
    const now = new Date('2026-12-05T12:00:05.000Z');

    const heartbeat = await recordBuildHeartbeat({ startedAt, now, instanceId: 'container-1' });

    expect(from).toHaveBeenCalledWith('bot_build_heartbeats');
    expect(upsert).toHaveBeenCalledWith(
      {
        id: BUILD_HEARTBEAT_ID,
        application_version: APPLICATION_VERSION,
        build_commit: 'abcdef1234',
        instance_id: 'container-1',
        started_at: startedAt.toISOString(),
        recorded_at: now.toISOString(),
      },
      { onConflict: 'id' },
    );
    expect(heartbeat).toEqual({
      applicationVersion: APPLICATION_VERSION,
      buildCommit: 'abcdef1234',
      instanceId: 'container-1',
      startedAt: startedAt.toISOString(),
    });
  });

  it('records a null commit when none was baked in', async () => {
    const { db, upsert } = fakeDb();
    mocks.createTrustedClient.mockReturnValue(db);

    const heartbeat = await recordBuildHeartbeat({ instanceId: null });

    expect(upsert.mock.calls[0]?.[0]).toMatchObject({ build_commit: null });
    expect(heartbeat.buildCommit).toBeNull();
  });

  it('propagates database errors so startup can log them', async () => {
    mocks.createTrustedClient.mockReturnValue(fakeDb({ error: { message: 'table missing' } }).db);

    await expect(recordBuildHeartbeat({ instanceId: null })).rejects.toThrow('table missing');
  });

  it('uses a supplied client instead of creating one', async () => {
    const { db } = fakeDb();

    await recordBuildHeartbeat({ db: db as never, instanceId: null });

    expect(mocks.createTrustedClient).not.toHaveBeenCalled();
  });
});

describe('build version helpers', () => {
  it('reads a valid commit and lowercases it', () => {
    process.env.BRAWLHUB_COMMIT = 'ABCDEF1234';

    expect(applicationBuildCommit()).toBe('abcdef1234');
    expect(applicationVersionLabel()).toBe(`v${APPLICATION_VERSION} (abcdef1234)`);
  });

  it('ignores an invalid commit label', () => {
    process.env.BRAWLHUB_COMMIT = 'not-a-commit';

    expect(applicationBuildCommit()).toBeNull();
    expect(applicationVersionLabel()).toBe(`v${APPLICATION_VERSION}`);
  });
});
