import { createTrustedClient } from '@brawlhub/database';
import { APPLICATION_VERSION, applicationBuildCommit } from './version.js';

type DatabaseClient = ReturnType<typeof createTrustedClient>;

/** Single logical row: the most recent bot process that reported in. */
export const BUILD_HEARTBEAT_ID = 'current';

export interface BuildHeartbeatInput {
  readonly db?: DatabaseClient;
  /** Container/host identity, useful when several processes share a database. */
  readonly instanceId?: string | null;
  readonly startedAt?: Date;
  readonly now?: Date;
}

export interface BuildHeartbeat {
  readonly applicationVersion: string;
  readonly buildCommit: string | null;
  readonly instanceId: string | null;
  readonly startedAt: string;
}

/**
 * Record which build is running so the deployed commit can be inspected
 * without shell access to the container. Best-effort: callers should log and
 * ignore failures, since a missing heartbeat must never block startup.
 */
export async function recordBuildHeartbeat(
  input: BuildHeartbeatInput = {},
): Promise<BuildHeartbeat> {
  const startedAt = input.startedAt ?? new Date();
  const now = input.now ?? new Date();
  const instanceId =
    input.instanceId !== undefined
      ? input.instanceId
      : (process.env.HOSTNAME?.trim() || null);
  const heartbeat: BuildHeartbeat = {
    applicationVersion: APPLICATION_VERSION,
    buildCommit: applicationBuildCommit(),
    instanceId,
    startedAt: startedAt.toISOString(),
  };

  const db = input.db ?? createTrustedClient();
  const { error } = await db.from('bot_build_heartbeats').upsert(
    {
      id: BUILD_HEARTBEAT_ID,
      application_version: heartbeat.applicationVersion,
      build_commit: heartbeat.buildCommit,
      instance_id: heartbeat.instanceId,
      started_at: heartbeat.startedAt,
      recorded_at: now.toISOString(),
    },
    { onConflict: 'id' },
  );
  if (error !== null) throw new Error(error.message);

  return heartbeat;
}
