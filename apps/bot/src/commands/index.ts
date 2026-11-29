import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '@brawlhub/logging';
import {
  MessageFlags,
  REST,
  Routes,
  SlashCommandBuilder,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  type Interaction,
  type SlashCommandOptionsOnlyBuilder,
  type SlashCommandSubcommandsOnlyBuilder,
} from 'discord.js';
import type { CommandComponentInteraction } from '../discord/interactions.js';
import { getBotConfig } from '../config.js';
import {
  isIgnorableInteractionError,
  logAutocompleteError,
  replyWithSafeError,
  safeErrorMessage,
} from '../discord/errors.js';
import {
  brawlersAnchorData,
  clubsAnchorData,
  handleAnchoredComponent,
  handleBrawlersAnchor,
  handleBrawlersAnchorAutocomplete,
  handleClubsAnchor,
  handleClubsAnchorAutocomplete,
  handleHelpAnchor,
  handleMembersAnchor,
  handleMembersAnchorAutocomplete,
  handlePlayerAnchor,
  handlePlayerAnchorAutocomplete,
  helpAnchorData,
  membersAnchorData,
  playerAnchorData,
} from './option3/anchors.js';
import {
  handleTagSet,
  handleVerifyAnchor,
  handleVerifyAnchorAutocomplete,
  tagSetCommandData,
  verifyAnchorData,
} from './option3/verify-anchor.js';
import { resolveLegacyComponentCommand } from './option3/component-router.js';
import {
  eventsCommandData,
  handleEvents,
  handleEventsComponent,
} from './events.js';
import {
  meCommandData,
  handleMe,
  handleMeAutocomplete,
} from './player.js';
import { handleMeComponent } from './me-components.js';
import {
  leaderboardCommandData,
  handleLeaderboard,
  handleLeaderboardComponent,
} from './leaderboard.js';
import {
  handleCompetition,
  handleCompetitionAutocomplete,
  handleCompetitionComponent,
  competitionCommandData,
} from './competition.js';
import {
  staffCommandData,
  handleStaff,
  handleStaffComponent,
} from './staff.js';
import { syncCommandData, handleSyncCommand } from './sync.js';
import { settingsCommandData, handleSettings, handleSettingsComponent } from './settings.js';
import { inactivityCommandData, handleInactivity } from './inactivity.js';
import { auditCommandData, handleAudit, handleAuditComponent } from './audit.js';
import {
  fnCommandData,
  handleFn,
  handleFnComponent,
} from './fn.js';
import {
  autoCommandData,
  handleAuto,
  handleAutoComponent,
} from './auto.js';
import {
  updateCommandData,
  handleUpdate,
  handleUpdateComponent,
} from './update.js';
import { clubRolesCommandData, handleClubRoles } from './club-roles.js';
import {
  blacklistCommandData,
  handleBlacklist,
  handleBlacklistAutocomplete,
  handleBlacklistComponent,
} from './blacklist.js';

const logger = createLogger('bot');
const PROJECT_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

function errorMessage(error: unknown): string {
  const { token } = getBotConfig();
  return safeErrorMessage(error, token === undefined ? [] : [token]);
}

export type { CommandComponentInteraction } from '../discord/interactions.js';

export interface CommandDefinition {
  readonly data:
    | SlashCommandBuilder
    | SlashCommandOptionsOnlyBuilder
    | SlashCommandSubcommandsOnlyBuilder;
  readonly handle: (interaction: ChatInputCommandInteraction) => Promise<void>;
  readonly autocomplete?: (interaction: AutocompleteInteraction) => Promise<void>;
  readonly handleComponent?: (interaction: CommandComponentInteraction) => Promise<void>;
}

export const commands: readonly CommandDefinition[] = [
  {
    data: clubsAnchorData,
    handle: handleClubsAnchor,
    autocomplete: handleClubsAnchorAutocomplete,
    handleComponent: handleAnchoredComponent,
  },
  {
    data: meCommandData,
    handle: handleMe,
    autocomplete: handleMeAutocomplete,
    handleComponent: handleMeComponent,
  },
  {
    data: brawlersAnchorData,
    handle: handleBrawlersAnchor,
    autocomplete: handleBrawlersAnchorAutocomplete,
    handleComponent: handleAnchoredComponent,
  },
  {
    data: playerAnchorData,
    handle: handlePlayerAnchor,
    autocomplete: handlePlayerAnchorAutocomplete,
    handleComponent: handleAnchoredComponent,
  },
  {
    data: leaderboardCommandData,
    handle: handleLeaderboard,
    handleComponent: handleLeaderboardComponent,
  },
  {
    data: eventsCommandData,
    handle: handleEvents,
    handleComponent: handleEventsComponent,
  },
  {
    data: competitionCommandData,
    handle: handleCompetition,
    autocomplete: handleCompetitionAutocomplete,
    handleComponent: handleCompetitionComponent,
  },
  {
    data: membersAnchorData,
    handle: handleMembersAnchor,
    autocomplete: handleMembersAnchorAutocomplete,
    handleComponent: handleAnchoredComponent,
  },
  {
    data: verifyAnchorData,
    handle: handleVerifyAnchor,
    autocomplete: handleVerifyAnchorAutocomplete,
    handleComponent: handleAnchoredComponent,
  },
  {
    data: tagSetCommandData,
    handle: handleTagSet,
    handleComponent: handleAnchoredComponent,
  },
  {
    data: staffCommandData,
    handle: handleStaff,
    handleComponent: handleStaffComponent,
  },
  {
    data: syncCommandData,
    handle: handleSyncCommand,
  },
  {
    data: settingsCommandData,
    handle: handleSettings,
    handleComponent: handleSettingsComponent,
  },
  {
    data: inactivityCommandData,
    handle: handleInactivity,
  },
  {
    data: auditCommandData,
    handle: handleAudit,
    handleComponent: handleAuditComponent,
  },
  {
    data: helpAnchorData,
    handle: handleHelpAnchor,
    handleComponent: handleAnchoredComponent,
  },
  {
    data: fnCommandData,
    handle: handleFn,
    handleComponent: handleFnComponent,
  },
  {
    data: autoCommandData,
    handle: handleAuto,
    handleComponent: handleAutoComponent,
  },
  {
    data: updateCommandData,
    handle: handleUpdate,
    handleComponent: handleUpdateComponent,
  },
  {
    data: clubRolesCommandData,
    handle: handleClubRoles,
  },
];

/**
 * Implemented but intentionally not registered. `blacklist` calls RPCs added by
 * 0009_moderation_blacklists.sql, which remains unapplied.
 * registerCommands() and handleInteraction() only use `commands`, so these
 * definitions are never deployed or dispatched.
 */
export const pendingCommands: readonly CommandDefinition[] = [
  {
    data: blacklistCommandData,
    handle: handleBlacklist,
    autocomplete: handleBlacklistAutocomplete,
    handleComponent: handleBlacklistComponent,
  },
];

/** Alias kept for callers that prefer the descriptive name. */
export const commandDefinitions = commands;

export interface CommandRegistrationRest {
  get(route: string): Promise<unknown>;
  put(route: string, options: { body: unknown }): Promise<unknown>;
}

export interface CommandRegistrationOptions {
  /** Injectable REST client for tests. */
  readonly rest?: CommandRegistrationRest;
  readonly token?: string;
  readonly clientId?: string;
  /** `null` disables the configured-guild fast path without reading config. */
  readonly guildId?: string | null;
  /** Override the guild list used for instant per-guild registration in tests. */
  readonly guildIds?: readonly string[];
  /**
   * File used to skip unchanged global command registrations. `null` disables
   * the cache, primarily for tests that need to exercise every registration.
   */
  readonly registrationStatePath?: string | null;
}

async function listBotGuildIds(rest: CommandRegistrationRest): Promise<readonly string[]> {
  const guilds = await rest.get(Routes.userGuilds());
  if (!Array.isArray(guilds)) return [];
  return guilds
    .map((guild) =>
      guild !== null && typeof guild === 'object' && 'id' in guild ? guild.id : null,
    )
    .filter((id): id is string => typeof id === 'string' && /^\d{17,20}$/.test(id));
}

interface CommandRegistrationStateFile {
  readonly clientId: string;
  readonly hash: string;
}

function hashCommandBody(body: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

function defaultCommandRegistrationStatePath(clientId: string): string {
  const key = createHash('sha256')
    .update(`${PROJECT_ROOT}\n${clientId}`)
    .digest('hex')
    .slice(0, 16);
  return resolve(tmpdir(), `brawlhub-commands-${key}.json`);
}

async function readRegisteredCommandHash(
  statePath: string,
  clientId: string,
): Promise<string | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(statePath, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return null;
    const candidate = parsed as Partial<CommandRegistrationStateFile>;
    if (candidate.clientId !== clientId || typeof candidate.hash !== 'string') return null;
    return candidate.hash;
  } catch {
    return null;
  }
}

async function writeRegisteredCommandHash(
  statePath: string,
  clientId: string,
  hash: string,
): Promise<void> {
  try {
    await writeFile(statePath, JSON.stringify({ clientId, hash } satisfies CommandRegistrationStateFile), 'utf8');
  } catch (error) {
    logger.warn('Could not record the registered slash command hash', {
      error: errorMessage(error),
    });
  }
}

/**
 * Register the full command set once, globally. Any stale guild-scoped copies
 * are cleared afterwards so Discord never shows two versions of the same
 * command (for example `/verify delete-me` twice). If global registration
 * fails, guild commands are left untouched so the bot remains usable.
 */
export async function registerCommands(options: CommandRegistrationOptions = {}): Promise<void> {
  const config = getBotConfig();
  const token = options.token ?? config.token;
  const clientId = options.clientId ?? config.clientId;
  const guildId =
    options.guildId === undefined
      ? config.guildId
      : (options.guildId ?? undefined);

  if (clientId === undefined) {
    logger.warn(
      'Skipping slash command registration: DISCORD_CLIENT_ID must be configured'
    );
    return;
  }

  if (token === undefined) {
    logger.warn('Skipping slash command registration: DISCORD_TOKEN is not configured');
    return;
  }

  const body = commands.map((command) => command.data.toJSON());
  const commandHash = hashCommandBody(body);
  const statePath =
    options.registrationStatePath === undefined
      ? defaultCommandRegistrationStatePath(clientId)
      : options.registrationStatePath;
  if (statePath !== null && (await readRegisteredCommandHash(statePath, clientId)) === commandHash) {
    logger.info('Slash commands are unchanged; skipping Discord registration');
    return;
  }
  const rest: CommandRegistrationRest = options.rest ?? new REST().setToken(token);

  try {
    await rest.put(Routes.applicationCommands(clientId), { body });
    logger.info(
      `Registered ${body.length} global application slash command(s); propagation to new servers may take up to ~1 hour`
    );
  } catch (error) {
    logger.error('Failed to register global slash commands', { error: errorMessage(error) });
    return;
  }

  let joinedGuildIds = options.guildIds;
  if (joinedGuildIds === undefined) {
    try {
      joinedGuildIds = await listBotGuildIds(rest);
    } catch (error) {
      logger.warn('Could not list joined guilds for slash command registration', {
        error: errorMessage(error),
      });
      joinedGuildIds = [];
    }
  }

  const targets = new Set<string>(joinedGuildIds);
  if (guildId !== undefined) targets.add(guildId);

  let allGuildClearsSucceeded = true;
  for (const targetGuildId of targets) {
    try {
      await rest.put(Routes.applicationGuildCommands(clientId, targetGuildId), { body: [] });
      logger.info(`Cleared stale guild slash command(s) for ${targetGuildId}`);
    } catch (error) {
      allGuildClearsSucceeded = false;
      logger.error('Failed to clear stale guild slash commands', {
        guildId: targetGuildId,
        error: errorMessage(error),
      });
    }
  }

  if (statePath !== null && allGuildClearsSucceeded) {
    await writeRegisteredCommandHash(statePath, clientId, commandHash);
  }
}

/** Dispatch chat-input, autocomplete and component interactions to commands. */
export async function handleInteraction(interaction: Interaction): Promise<void> {
  await dispatchInteraction(interaction, commands);
}

/** Testable dispatcher that accepts an explicit command set. */
export async function dispatchInteraction(
  interaction: Interaction,
  definitions: readonly CommandDefinition[],
): Promise<void> {
  if (interaction.isAutocomplete()) {
    if (interaction.responded) return;
    const command = definitions.find((candidate) => candidate.data.name === interaction.commandName);
    if (command?.autocomplete === undefined) {
      return;
    }
    try {
      await command.autocomplete(interaction);
    } catch (error) {
      if (!isIgnorableInteractionError(error)) {
        logAutocompleteError(logger, interaction.commandName, error);
      }
    }
    return;
  }

  if (interaction.isButton() || interaction.isAnySelectMenu()) {
    const [commandName] = interaction.customId.split(':');
    const resolvedName = commandName === undefined ? undefined : resolveLegacyComponentCommand(commandName);
    const command =
      definitions.find((candidate) => candidate.data.name === commandName) ??
      definitions.find((candidate) => candidate.data.name === resolvedName);
    if (command?.handleComponent === undefined) {
      logger.warn('Component interaction has no matching handler', {
        customId: interaction.customId,
      });
      const content = 'This menu has expired. Run the command again.';
      try {
        if (interaction.replied || interaction.deferred) {
          await interaction.followUp({ content, flags: MessageFlags.Ephemeral });
        } else {
          await interaction.reply({ content, flags: MessageFlags.Ephemeral });
        }
      } catch {
        // Discord may have already expired the interaction; nothing else to do.
      }
      return;
    }
    try {
      await command.handleComponent(interaction);
    } catch (error) {
      if (isIgnorableInteractionError(error)) {
        logger.warn('Component interaction expired or was already acknowledged', {
          command: commandName,
          error: errorMessage(error),
        });
      } else {
        logger.error('Component handler failed', {
          command: commandName,
          error: errorMessage(error),
        });
        await replyWithSafeError(interaction).catch(() => undefined);
      }
    }
    return;
  }

  if (!interaction.isChatInputCommand()) {
    return;
  }

  const command = definitions.find((candidate) => candidate.data.name === interaction.commandName);
  if (command === undefined) {
    logger.warn('Received an unknown chat-input command', { command: interaction.commandName });
    return;
  }

  try {
    await command.handle(interaction);
  } catch (error) {
    if (isIgnorableInteractionError(error)) {
      logger.warn('Command interaction expired or was already acknowledged', {
        command: interaction.commandName,
        error: errorMessage(error),
      });
    } else {
      logger.error('Command handler failed', {
        command: interaction.commandName,
        error: errorMessage(error),
      });
      await replyWithSafeError(interaction).catch(() => undefined);
    }
  }
}
