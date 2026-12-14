// Config is imported first: its top-level dotenv call must run before any other
// module (for example @brawlhub/logging) gets a chance to read environment variables.
import { getBotConfig } from './config.js';
import { createLogger } from '@brawlhub/logging';
import { Client, type Interaction } from 'discord.js';
import { handleInteraction, registerCommands } from './commands/index.js';
import { createDiscordNotifier } from './notifier.js';
import { notifySyncResult } from './operator-notifier.js';
import { recoverInterruptedSyncs, type SyncResult } from '@brawlhub/sync';
import { runManagedSync } from './sync/guard.js';
import { registerDiscordAuthorizationEvents } from './discord/events.js';
import { registerDiscordGrantRecheck } from './discord/grant-recheck.js';
import { getGatewayIntents } from './discord/intents.js';
import {
  getBotRuntimeSnapshot,
  markDiscordDisconnected,
  markDiscordReady,
} from './status/runtime.js';
import { recordBuildHeartbeat } from './status/heartbeat.js';
import {
  refreshOverviewNow,
  startClubOverviewSchedule,
  type GuildOverviewContext,
} from './clubs/overview/service.js';
import { nextClubLogBoundarySyncAt } from './clubs/logs/digest.js';
import { refreshTodayClubLogDigest, startClubLogsSchedule } from './clubs/logs/poster.js';
import { startReportsSchedule } from './reports/schedule.js';
import { waitForInFlightWork } from './shutdown.js';
import {
  acquireSingleInstanceLock,
  releaseSingleInstanceLock,
  SingleInstanceBusyError,
  type SingleInstanceLock,
} from './single-instance.js';
import { startBattleRawRetentionSchedule } from './retention/schedule.js';
import { refreshAllConfiguredClubRoles } from './club-roles/service.js';
import { refreshAllConfiguredNicknames, refreshGuildNicknames } from './nickname-sync/service.js';
import {
  reconcileAllConfiguredRoles,
  registerGuildMemberAddUnverifiedRole,
  setRoleAutomationClient,
} from './role-automation/index.js';
import { startVerificationAutoCheckSchedule } from './verification/auto-check.js';
import { isGuildFeatureEnabledSafe } from './features/index.js';

const logger = createLogger('bot');

/** Log a sanitized error message; the bot token is never included in logs. */
function safeError(error: unknown, secret?: string): string {
  const message = error instanceof Error ? error.message : String(error);
  if (secret !== undefined && secret !== '' && message.includes(secret)) {
    return message.split(secret).join('[REDACTED]');
  }
  return message;
}

async function releaseLockSafely(): Promise<void> {
  try {
    await releaseSingleInstanceLock(instanceLock);
  } catch (error) {
    logger.warn('Could not release the single-instance lock', {
      error: safeError(error, token),
    });
  }
}

const config = getBotConfig();
const { token } = config;

/** Read the sync cadence in minutes, defaulting to 60 and clamping to 1..1440. */
function readSyncIntervalMinutes(): number {
  const raw = process.env.SYNC_INTERVAL_MINUTES;
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  if (!Number.isFinite(parsed)) {
    return 60;
  }
  return Math.min(1440, Math.max(1, Math.floor(parsed)));
}

/** Read the auto-role reconciliation cadence in minutes, defaulting to 60. */
function readAutoRoleIntervalMinutes(): number {
  const raw = process.env.AUTO_ROLE_INTERVAL_MINUTES;
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  if (!Number.isFinite(parsed)) {
    return 60;
  }
  return Math.min(1440, Math.max(1, Math.floor(parsed)));
}

const SYNC_INTERVAL_MS = readSyncIntervalMinutes() * 60_000;
const AUTO_ROLE_INTERVAL_MS = readAutoRoleIntervalMinutes() * 60_000;
const INITIAL_SYNC_DELAY_MS = 5_000;
/** Capture a real official snapshot one minute before daily/weekly/season boundaries. */
const BOUNDARY_SYNC_LEAD_MS = 60_000;

let initialSyncTimer: ReturnType<typeof setTimeout> | undefined;
let autoRoleTimer: ReturnType<typeof setInterval> | undefined;
let syncTimer: ReturnType<typeof setInterval> | undefined;
let boundarySyncTimer: ReturnType<typeof setTimeout> | undefined;
let stopOverviewSchedule: (() => void) | undefined;
let stopClubLogsSchedule: (() => void) | undefined;
let stopReportsSchedule: (() => void) | undefined;
let stopRetentionSchedule: (() => void) | undefined;
let stopVerificationAutoCheckSchedule: (() => void) | undefined;
let activeSync: Promise<void> | undefined;
let activeRoleReconcile: Promise<void> | undefined;
let instanceLock: SingleInstanceLock | undefined;

const SHUTDOWN_SYNC_TIMEOUT_MS = 10_000;

/** Start a scheduled sync and remember it so shutdown can drain it. */
function startTrackedSync(captureBoundarySnapshots = false): void {
  const run = executeSync(captureBoundarySnapshots);
  activeSync = run;
  const clear = (): void => {
    if (activeSync === run) activeSync = undefined;
  };
  void run.then(clear, clear);
}

/** Refresh configured club-rank roles after a successful sync batch. */
async function refreshConfiguredClubRolesSafely(): Promise<void> {
  try {
    const result = await refreshAllConfiguredClubRoles(client, {
      guildFilter: (guildId) => isGuildFeatureEnabledSafe(guildId, 'roles'),
    });
    if (result.guilds > 0 || result.errors > 0) {
      logger.info('Club role refresh after sync', {
        guilds: result.guilds,
        planned: result.planned,
        processed: result.processed,
        cleanedMembers: result.cleanedMembers,
        errors: result.errors,
      });
    }
  } catch (error: unknown) {
    logger.warn('Club role refresh after sync failed', { error: safeError(error, token) });
  }
}

/** Reconcile declarative auto roles without affecting the sync outcome. */
async function refreshAutoRolesSafely(): Promise<void> {
  try {
    const result = await reconcileAllConfiguredRoles(client, {
      guildFilter: (guildId) => isGuildFeatureEnabledSafe(guildId, 'roles'),
    });
    if (result.configuredGuilds > 0 || result.errorCount > 0) {
      logger.info('Auto role reconciliation finished', {
        configuredGuilds: result.configuredGuilds,
        guilds: result.guilds,
        rolesAdded: result.rolesAdded,
        rolesRemoved: result.rolesRemoved,
        rolesUnchanged: result.rolesUnchanged,
        membersNotFound: result.membersNotFound,
        errors: result.errorCount,
      });
    }
  } catch (error) {
    logger.warn('Auto role reconciliation failed', { error: safeError(error, token) });
  }
  await refreshVerifiedNicknamesSafely();
}

/** Sync verified-member nicknames without affecting role reconciliation or sync outcomes. */
async function refreshVerifiedNicknamesSafely(): Promise<void> {
  try {
    const result = await refreshAllConfiguredNicknames(client, {
      guildFilter: (guildId) => isGuildFeatureEnabledSafe(guildId, 'nicknames'),
    });
    if (result.guilds > 0 || result.failures > 0) {
      logger.info('Verified nickname refresh finished', {
        guilds: result.guilds,
        members: result.members,
        updated: result.updated,
        unchanged: result.unchanged,
        notMembers: result.notMembers,
        unresolved: result.unresolved,
        restored: result.restored,
        released: result.released,
        failures: result.failures,
        cleanupIncomplete: result.cleanupIncomplete,
      });
    }
  } catch (error) {
    logger.warn('Verified nickname refresh failed', { error: safeError(error, token) });
  }
}

/** Start a tracked auto-role reconciliation so shutdown can drain it. */
function startTrackedRoleReconcile(): void {
  const run = refreshAutoRolesSafely();
  activeRoleReconcile = run;
  const clear = (): void => {
    if (activeRoleReconcile === run) activeRoleReconcile = undefined;
  };
  void run.then(clear, clear);
}

function startAutoRoleSchedule(): void {
  setRoleAutomationClient(client);
  autoRoleTimer = setInterval(() => {
    startTrackedRoleReconcile();
  }, AUTO_ROLE_INTERVAL_MS);
  logger.info('Auto role reconciliation enabled', {
    intervalMinutes: AUTO_ROLE_INTERVAL_MS / 60_000,
  });
}

function stopAutoRoleSchedule(): void {
  if (autoRoleTimer !== undefined) {
    clearInterval(autoRoleTimer);
    autoRoleTimer = undefined;
  }
}

/** Post operator summaries without letting notification failures affect sync. */
async function postOperatorSyncResult(result: SyncResult): Promise<void> {
  try {
    await notifySyncResult(result);
  } catch (error: unknown) {
    logger.warn('Operator sync notice failed', { error: safeError(error, token) });
  }
}

/** Edit today's club log in place after a completed scheduled sync. */
async function refreshDailyClubLogAfterScheduledSync(guildId: string): Promise<void> {
  if (!(await isGuildFeatureEnabledSafe(guildId, 'club_logs'))) return;
  try {
    await refreshTodayClubLogDigest(guildId);
  } catch (error: unknown) {
    logger.warn('Scheduled daily club log refresh failed', {
      guildId,
      error: safeError(error, token),
    });
  }
}

/** Resolve guild presentation details without letting Discord failures stop sync. */
async function resolveGuildOverviewContext(guildId: string): Promise<GuildOverviewContext> {
  try {
    const guild = await client.guilds.fetch(guildId);
    return { label: guild.name, iconUrl: guild.iconURL() ?? null };
  } catch {
    return { label: null, iconUrl: null };
  }
}

/** Refresh the posted overview as soon as scheduled sync makes snapshots visible. */
async function refreshOverviewAfterScheduledSync(guildId: string): Promise<void> {
  if (!(await isGuildFeatureEnabledSafe(guildId, 'club_overview'))) return;
  try {
    const context = await resolveGuildOverviewContext(guildId);
    await refreshOverviewNow(guildId, context);
  } catch (error: unknown) {
    logger.warn('Scheduled club overview refresh failed', {
      guildId,
      error: safeError(error, token),
    });
  }
}

/** Re-apply nicknames after a club join, leave or transfer so club prefixes follow. */
async function refreshNicknamesAfterMembershipChanges(guildId: string): Promise<void> {
  if (!(await isGuildFeatureEnabledSafe(guildId, 'nicknames'))) return;
  try {
    const guild = await client.guilds.fetch(guildId);
    const summary = await refreshGuildNicknames(guild);
    logger.info('Nickname sync after membership changes finished', {
      guildId,
      members: summary.members,
      updated: summary.updated,
      failures: summary.failures,
    });
  } catch (error: unknown) {
    logger.warn('Nickname sync after membership changes failed', {
      guildId,
      error: safeError(error, token),
    });
  }
}

/** Run scheduled sync for all guilds, skipping if a previous batch is running. */
async function executeSync(captureBoundarySnapshots = false): Promise<void> {
  const startedMs = Date.now();
  try {
    const outcome = await runManagedSync({
      notifierForGuild: (guildId) => createDiscordNotifier({ guildId }),
      captureBoundarySnapshots,
      guildFilter: (guildId) => isGuildFeatureEnabledSafe(guildId, 'sync'),
    });
    if (outcome.kind === 'overlap') {
      logger.warn('Scheduled sync skipped: a sync run is already in progress');
      return;
    }
    const followUps: Promise<void>[] = [];
    let playersChanged = 0;
    let dataChanged = false;
    for (const result of outcome.results) {
      const meta = {
        syncRunId: result.syncRunId,
        status: result.status,
        clubsProcessed: result.clubsProcessed,
        playersUpserted: result.playersUpserted,
        playersChanged: result.playersChanged,
        playersUnchanged: Math.max(0, result.playersUpserted - result.playersChanged),
        snapshotsWritten: result.snapshotsWritten,
        snapshotsSkipped: result.snapshotsSkipped,
        membershipEvents: result.membershipEvents,
        battlesCollected: result.battlesCollected,
        notificationsSent: result.notificationsSent,
        durationMs: Date.now() - startedMs,
        ...(result.error === undefined ? {} : { error: result.error }),
      };

      if (result.status === 'failed') {
        logger.warn('Scheduled sync failed', meta);
        followUps.push(postOperatorSyncResult(result));
        continue;
      }
      if (result.status === 'skipped') {
        if (typeof result.error === 'string' && result.error.includes('No clubs registered')) {
          logger.info('Scheduled sync skipped: no clubs registered', meta);
        } else {
          logger.warn('Scheduled sync skipped', meta);
        }
        continue;
      }

      logger.info('Scheduled sync finished', meta);
      playersChanged += result.playersChanged;
      if (result.snapshotsWritten > 0 || result.membershipEvents > 0) {
        dataChanged = true;
      }
      followUps.push(postOperatorSyncResult(result));
      if (result.guildId !== undefined && result.guildId !== '') {
        // Only refresh derived views when this run actually wrote new data.
        if (result.snapshotsWritten > 0) {
          followUps.push(refreshOverviewAfterScheduledSync(result.guildId));
          followUps.push(refreshDailyClubLogAfterScheduledSync(result.guildId));
        }
        if (result.membershipEvents > 0) {
          followUps.push(refreshNicknamesAfterMembershipChanges(result.guildId));
        }
      }
    }

    await Promise.allSettled(followUps);
    if (outcome.results.some((result) => result.status === 'completed')) {
      if (dataChanged) {
        await refreshConfiguredClubRolesSafely();
      }
      if (playersChanged > 0) {
        await refreshAutoRolesSafely();
      }
    }
  } catch (error: unknown) {
    logger.error('Scheduled sync failed', { error: safeError(error, token) });
  }
}

/** Release sync claims abandoned by a previous process before scheduling work. */
async function recoverSyncState(): Promise<void> {
  try {
    const outcome = await recoverInterruptedSyncs();
    if (outcome.recoveredRuns > 0) {
      logger.warn('Recovered sync runs interrupted by a previous process', {
        runs: outcome.recoveredRuns,
        scopes: outcome.clearedScopes.join(', '),
      });
    }
  } catch (error: unknown) {
    logger.warn('Could not recover interrupted sync runs', { error: safeError(error, token) });
  }
}

function scheduleBoundarySyncAt(now: Date = new Date()): void {
  const target = nextClubLogBoundarySyncAt(now, getBotConfig(), BOUNDARY_SYNC_LEAD_MS);
  const targetMs = target.getTime();
  boundarySyncTimer = setTimeout(() => {
    boundarySyncTimer = undefined;
    startTrackedSync(true);
    // Clamp a lead window that is already open, then advance beyond it so one
    // boundary can never reschedule itself in a tight loop.
    scheduleBoundarySyncAt(new Date(Math.max(Date.now(), targetMs) + BOUNDARY_SYNC_LEAD_MS + 1_000));
  }, Math.max(0, targetMs - Date.now()));
}

function startSyncSchedule(): void {
  initialSyncTimer = setTimeout(() => {
    startTrackedSync();
  }, INITIAL_SYNC_DELAY_MS);
  syncTimer = setInterval(() => {
    startTrackedSync();
  }, SYNC_INTERVAL_MS);
  scheduleBoundarySyncAt();

  logger.info('Scheduled sync enabled', {
    intervalMinutes: SYNC_INTERVAL_MS / 60_000,
    initialDelayMs: INITIAL_SYNC_DELAY_MS,
    boundaryLeadMs: BOUNDARY_SYNC_LEAD_MS,
  });
}

function stopSyncSchedule(): void {
  if (initialSyncTimer !== undefined) {
    clearTimeout(initialSyncTimer);
    initialSyncTimer = undefined;
  }
  if (syncTimer !== undefined) {
    clearInterval(syncTimer);
    syncTimer = undefined;
  }
  if (boundarySyncTimer !== undefined) {
    clearTimeout(boundarySyncTimer);
    boundarySyncTimer = undefined;
  }
}

if (token === undefined) {
  const missing: string[] = [];
  if (config.token === undefined) {
    missing.push('DISCORD_TOKEN');
  }
  if (config.clientId === undefined) {
    missing.push('DISCORD_CLIENT_ID');
  }
  if (config.guildId === undefined) {
    missing.push('DISCORD_GUILD_ID');
  }
  if (config.logLevel === undefined) {
    missing.push('LOG_LEVEL');
  }

  logger.warn(
    'BrawlHub bot is running in configuration-check (dry-run) mode: DISCORD_TOKEN is not configured, so no Discord connection will be attempted.'
  );
  logger.warn('Missing environment variables', { names: missing.join(', ') });
  process.exit(0);
}

try {
  instanceLock = await acquireSingleInstanceLock();
} catch (error) {
  if (error instanceof SingleInstanceBusyError) {
    logger.warn(error.message, {
      lockPath: error.lockPath,
      holderPid: error.holderPid,
    });
  } else {
    logger.error('Could not acquire the single-instance lock', {
      error: safeError(error, token),
    });
  }
  process.exit(1);
}

const client = new Client({
  intents: getGatewayIntents(),
});

registerDiscordAuthorizationEvents(client, config.guildId);
registerDiscordGrantRecheck(client, config.guildId);
// Uses the existing GuildMembers intent; the handler is best-effort and never
// blocks the Gateway dispatcher.
registerGuildMemberAddUnverifiedRole(client);

client.on('interactionCreate', (interaction: Interaction) => {
  handleInteraction(interaction).catch((error: unknown) => {
    logger.error('Unexpected error while handling an interaction', { error: safeError(error, token) });
  });
});

function logStartupError(label: string, error: unknown): void {
  logger.error(`Startup step failed: ${label}`, { error: safeError(error, token) });
}

client.on('shardReady', () => markDiscordReady());
client.on('shardDisconnect', () => markDiscordDisconnected());
client.on('shardReconnecting', () => markDiscordDisconnected());
client.on('shardResume', () => markDiscordReady());
client.on('shardError', (error: Error, shardId: number) => {
  logger.error('Gateway shard error', { shardId, error: safeError(error, token) });
});
client.on('error', (error: Error) => {
  logger.error('Discord client error', { error: safeError(error, token) });
});
client.on('warn', (message: string) => {
  logger.warn('Discord client warning', { message });
});

client.once('clientReady', async () => {
  markDiscordReady();
  logger.info(`Logged in as ${client.user?.tag ?? 'unknown'}`);
  recordBuildHeartbeat({ startedAt: getBotRuntimeSnapshot().startedAt }).catch((error: unknown) => {
    logger.warn('Could not record build heartbeat', { error: safeError(error, token) });
  });
  registerCommands().catch((error: unknown) => {
    logger.error('Unexpected error while registering commands', { error: safeError(error, token) });
  });
  try {
    await recoverSyncState();
  } catch (error) {
    logStartupError('sync state recovery', error);
  }

  // One failing scheduler must not prevent the remaining schedulers from
  // starting or turn into an unhandled rejection that exits the process.
  const steps: readonly (readonly [string, () => void])[] = [
    ['sync schedule', () => startSyncSchedule()],
    ['club overview schedule', () => {
      stopOverviewSchedule = startClubOverviewSchedule(
        resolveGuildOverviewContext,
        (guildId) => isGuildFeatureEnabledSafe(guildId, 'club_overview'),
      );
    }],
    ['club log schedule', () => {
      stopClubLogsSchedule = startClubLogsSchedule(
        (guildId) => isGuildFeatureEnabledSafe(guildId, 'club_logs'),
      );
    }],
    ['reports schedule', () => {
      stopReportsSchedule = startReportsSchedule(
        (guildId) => isGuildFeatureEnabledSafe(guildId, 'club_reports'),
      );
    }],
    ['battle retention schedule', () => {
      stopRetentionSchedule = startBattleRawRetentionSchedule();
    }],
    ['auto role schedule', () => startAutoRoleSchedule()],
    ['verification auto-check schedule', () => {
      stopVerificationAutoCheckSchedule = startVerificationAutoCheckSchedule(client);
    }],
  ];
  for (const [label, step] of steps) {
    try {
      step();
    } catch (error) {
      logStartupError(label, error);
    }
  }
});

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`${signal} received, shutting down`);
  stopSyncSchedule();
  stopOverviewSchedule?.();
  stopClubLogsSchedule?.();
  stopReportsSchedule?.();
  stopRetentionSchedule?.();
  stopAutoRoleSchedule();
  stopVerificationAutoCheckSchedule?.();

  if (activeRoleReconcile !== undefined) {
    const drained = await waitForInFlightWork(activeRoleReconcile, SHUTDOWN_SYNC_TIMEOUT_MS);
    if (drained) {
      logger.info('In-flight auto role reconciliation finished; shutting down');
    } else {
      logger.warn('In-flight auto role reconciliation did not finish in time; shutting down anyway');
    }
  }

  if (activeSync !== undefined) {
    logger.info('Waiting for in-flight sync before shutdown');
    const drained = await waitForInFlightWork(activeSync, SHUTDOWN_SYNC_TIMEOUT_MS);
    if (drained) {
      logger.info('In-flight sync finished; shutting down');
    } else {
      logger.warn('In-flight sync did not finish in time; shutting down anyway');
    }
  }

  client.destroy();
  await releaseLockSafely();
  process.exit(0);
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});

process.on('unhandledRejection', (reason: unknown) => {
  logger.error('Unhandled promise rejection', { error: safeError(reason, token) });
  void releaseLockSafely().finally(() => process.exit(1));
});

process.on('uncaughtException', (error: Error) => {
  logger.error('Uncaught exception', { error: safeError(error, token) });
  void releaseLockSafely().finally(() => process.exit(1));
});

try {
  await client.login(token);
} catch (error) {
  logger.error('Discord login failed', { error: safeError(error, token) });
  await releaseLockSafely();
  process.exit(1);
}
