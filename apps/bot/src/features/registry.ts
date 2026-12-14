/**
 * Per-guild feature switches. Every flag defaults to OFF: a missing key is
 * treated as `false`, and admins opt in per server from `/settings setup`.
 *
 * Management-only paths (`/settings`, `/help`, `/info`, configuration
 * subcommands) deliberately bypass gating so a server can always turn a
 * module back on. Scheduled output always respects the flags.
 */
export const FEATURE_FLAGS = [
  {
    id: 'sync',
    label: 'Sync',
    description: 'Scheduled club/player sync and post-sync refreshes',
    group: 'Data',
  },
  {
    id: 'club_commands',
    label: 'Club commands',
    description: '/clubs browsing, logs, rankings, history and comparisons',
    group: 'Clubs',
  },
  {
    id: 'club_logs',
    label: 'Club logs',
    description: 'Scheduled club event and trophy log posts',
    group: 'Clubs',
  },
  {
    id: 'club_reports',
    label: 'Club reports',
    description: 'Scheduled daily/weekly/monthly and inactivity reports',
    group: 'Clubs',
  },
  {
    id: 'club_overview',
    label: 'Club overview',
    description: 'Auto-updating club overview message',
    group: 'Clubs',
  },
  {
    id: 'player_commands',
    label: 'Player commands',
    description: '/me and /player profiles, history and battles',
    group: 'Players',
  },
  {
    id: 'member_commands',
    label: 'Member commands',
    description: '/members roster, history and verified-member search',
    group: 'Players',
  },
  {
    id: 'verification',
    label: 'Verification',
    description: 'Player verification flow and account linking',
    group: 'Identity',
  },
  {
    id: 'roles',
    label: 'Roles',
    description: 'Ranked, club-rank and automatic role assignment',
    group: 'Automation',
  },
  {
    id: 'nicknames',
    label: 'Nicknames',
    description: 'Automatic verified-player nickname sync',
    group: 'Automation',
  },
] as const;

export type FeatureFlagId = (typeof FEATURE_FLAGS)[number]['id'];
export type FeatureFlagDefinition = (typeof FEATURE_FLAGS)[number];

export type FeatureFlagMap = Record<FeatureFlagId, boolean>;

export const FEATURE_FLAG_IDS = FEATURE_FLAGS.map((flag) => flag.id) as readonly FeatureFlagId[];

const FLAG_IDS = new Set<string>(FEATURE_FLAG_IDS);

export function isFeatureFlagId(value: string): value is FeatureFlagId {
  return FLAG_IDS.has(value);
}

export function featureFlagDefinition(id: FeatureFlagId): FeatureFlagDefinition {
  const definition = FEATURE_FLAGS.find((flag) => flag.id === id);
  if (definition === undefined) {
    throw new Error(`Unknown feature flag: ${id}`);
  }
  return definition;
}

/** Normalize arbitrary jsonb into a complete, default-off flag map. */
export function parseFeatureFlags(value: unknown): FeatureFlagMap {
  const record =
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  const flags = {} as FeatureFlagMap;
  for (const id of FEATURE_FLAG_IDS) {
    flags[id] = record?.[id] === true;
  }
  return flags;
}

export function allFeatureFlags(enabled: boolean): FeatureFlagMap {
  const flags = {} as FeatureFlagMap;
  for (const id of FEATURE_FLAG_IDS) flags[id] = enabled;
  return flags;
}

export function countEnabledFeatureFlags(flags: Readonly<FeatureFlagMap>): number {
  let count = 0;
  for (const id of FEATURE_FLAG_IDS) {
    if (flags[id]) count += 1;
  }
  return count;
}

export function enabledFeatureFlagIds(flags: Readonly<FeatureFlagMap>): FeatureFlagId[] {
  return FEATURE_FLAG_IDS.filter((id) => flags[id]);
}
