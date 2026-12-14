import { createLogger } from '@brawlhub/logging';
import { MessageFlags, type Interaction } from 'discord.js';
import { featureFlagDefinition, type FeatureFlagId } from './registry';
import { guildIdFromInteraction, isGuildFeatureEnabled } from './service';

const logger = createLogger('bot');

/**
 * Management-only routes stay available while a module is off so a server can
 * always configure, repair or re-enable it. Everything else that *uses* a
 * module is gated.
 */
const CLUBS_MANAGEMENT_SUBCOMMANDS = new Set(['register', 'remove', 'fields']);
const CLUBS_MANAGEMENT_GROUPS = new Set(['view', 'clublogs', 'logs']);

const VERIFY_PLAYER_SUBCOMMANDS = new Set([
  'tag',
  'start',
  'verify-start',
  'check',
  'verify-check',
]);
const VERIFY_MANAGEMENT_GROUPS = new Set(['find', 'links', 'accounts', 'unverify-one']);
const VERIFY_MANAGEMENT_SUBCOMMANDS = new Set([
  'cancel',
  'status',
  'info',
  'settings',
  'list',
  'unverify-all',
  'delete-me',
  'set-verified-role',
  'clear-verified-role',
  'set-unverified-role',
  'clear-unverified-role',
  'set-verification-log-channel',
  'clear-verification-log-channel',
]);

const FN_MANAGEMENT_SUBCOMMANDS = new Set(['list', 'set']);

/** Resolve the feature that owns a chat-input command route, or null for management. */
export function resolveFeatureForCommand(
  commandName: string,
  group: string | null,
  subcommand: string | null,
): FeatureFlagId | null {
  if (commandName === 'clubs') {
    if (group !== null && CLUBS_MANAGEMENT_GROUPS.has(group)) return null;
    if (subcommand !== null && CLUBS_MANAGEMENT_SUBCOMMANDS.has(subcommand)) return null;
    return 'club_commands';
  }

  if (commandName === 'me' || commandName === 'player') return 'player_commands';
  if (commandName === 'members') return 'member_commands';

  if (commandName === 'verify') {
    if (group !== null && VERIFY_MANAGEMENT_GROUPS.has(group)) return null;
    if (subcommand !== null && VERIFY_MANAGEMENT_SUBCOMMANDS.has(subcommand)) return null;
    if (subcommand !== null && VERIFY_PLAYER_SUBCOMMANDS.has(subcommand)) return 'verification';
    return null;
  }

  if (commandName === 'fn') {
    // Participant output is gated; configuration and repair actions are not.
    if (group === 'nickname') return subcommand === 'me' ? 'nicknames' : null;
    if (group === 'rules' || group === 'club-roles' || group === 'club_roles') {
      return subcommand === 'me' ? 'roles' : null;
    }
    if (subcommand === 'me') return 'roles';
    if (subcommand !== null && FN_MANAGEMENT_SUBCOMMANDS.has(subcommand)) return null;
    return null;
  }

  // /settings, /help (including /info aliases) and unregistered admin tools
  // remain available so a server can always recover or re-enable modules.
  return null;
}

/** Component prefixes owned by a gated module. Config/management prefixes are absent. */
const COMPONENT_FEATURES: Readonly<Record<string, FeatureFlagId>> = {
  club: 'club_commands',
  clubs: 'club_commands',
  'club-members': 'club_commands',
  'club-leaderboard': 'club_commands',
  'club-log': 'club_commands',
  'club-history': 'club_commands',
  'club-compare': 'club_commands',
  view: 'club_commands',
  leaderboard: 'club_commands',
  events: 'club_commands',

  me: 'player_commands',
  player: 'player_commands',
  'player-history': 'player_commands',
  'player-battles': 'player_commands',
  brawlers: 'player_commands',
  brawler: 'player_commands',
  'player-clubs': 'player_commands',
  'player-compare': 'player_commands',

  members: 'member_commands',
  'member-history': 'member_commands',
  'member-search': 'member_commands',

  verify: 'verification',
  'tag-set': 'verification',
  account: 'verification',

  'club-roles': 'roles',
  club_roles: 'roles',
};

/** Management/configuration components that stay usable while their module is off. */
const COMPONENT_BYPASS_PREFIXES = new Set([
  'settings',
  'help',
  'info',
  'ping',
  'staff',
  'audit',
  'auto',
  'update',
  'sync',
  'inactivity',
  'clublogs',
  'club-overview',
  'register-club',
  'remove-club',
  'unverify-one',
  'unverify-all',
  'delete-me',
  'blacklist',
]);

/** Resolve the feature that owns a component custom ID, or null for management. */
export function resolveFeatureForComponent(customId: string): FeatureFlagId | null {
  const [prefix, section] = customId.split(':');
  if (prefix === undefined || prefix.length === 0) return null;
  if (COMPONENT_BYPASS_PREFIXES.has(prefix)) return null;

  // The overview select menu configures which clubs appear; it is management.
  if (prefix === 'clubs' && section === 'overview') return null;

  // Clean-prefix verification components keep their handler under `verify`.
  if (prefix === 'verify' && section !== undefined) {
    if (section === 'unverify-one' || section === 'unverify-all' || section === 'delete-me') {
      return null;
    }
  }

  // `/fn` buttons: refreshing server-wide roles is a repair action, while
  // refreshing one member's roles uses the roles module.
  if (prefix === 'fn') {
    if (section === 'rules-refresh') return null;
    if (section === 'me' || section === 'rules-me') return 'roles';
    return null;
  }

  return COMPONENT_FEATURES[prefix] ?? null;
}

export interface FeatureGateResolver {
  readonly feature: FeatureFlagId;
  readonly guildId: string;
}

/** Resolve the active feature for any dispatched interaction. */
export function resolveFeatureForInteraction(
  interaction: Interaction,
): FeatureGateResolver | null {
  const guildId = guildIdFromInteraction(interaction);
  if (guildId === null) return null;

  if (interaction.isAutocomplete() || interaction.isChatInputCommand()) {
    const group = interaction.options.getSubcommandGroup(false);
    const subcommand = interaction.options.getSubcommand(false);
    const feature = resolveFeatureForCommand(interaction.commandName, group, subcommand);
    return feature === null ? null : { feature, guildId };
  }

  if (interaction.isModalSubmit()) return null;

  if (interaction.isButton() || interaction.isAnySelectMenu()) {
    const feature = resolveFeatureForComponent(interaction.customId);
    return feature === null ? null : { feature, guildId };
  }

  return null;
}

function disabledMessage(feature: FeatureFlagId): string {
  const definition = featureFlagDefinition(feature);
  return `**${definition.label}** is disabled on this server. A manager can enable it in \`/settings setup\` → Features.`;
}

async function replyDisabled(interaction: Interaction, feature: FeatureFlagId): Promise<void> {
  const content = disabledMessage(feature);
  try {
    if (interaction.isAutocomplete()) {
      if (!interaction.responded) await interaction.respond([]);
      return;
    }
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp({ content, flags: MessageFlags.Ephemeral });
    } else {
      await interaction.reply({ content, flags: MessageFlags.Ephemeral });
    }
  } catch (error) {
    logger.warn('Could not reply to a disabled feature interaction', {
      feature,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Enforce the owning feature flag. Returns true when the interaction was
 * answered because the module is disabled.
 *
 * Flag-read failures fail open (with a log) so a transient settings outage
 * cannot lock every command; scheduled work re-checks before touching data.
 */
export async function enforceFeatureGate(interaction: Interaction): Promise<boolean> {
  const resolved = resolveFeatureForInteraction(interaction);
  if (resolved === null) return false;

  let enabled: boolean;
  try {
    enabled = await isGuildFeatureEnabled(resolved.guildId, resolved.feature);
  } catch (error) {
    logger.warn('Could not read feature flags; allowing interaction', {
      guildId: resolved.guildId,
      feature: resolved.feature,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }

  if (enabled) return false;
  await replyDisabled(interaction, resolved.feature);
  return true;
}
