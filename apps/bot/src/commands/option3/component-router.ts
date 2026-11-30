import type { CommandComponentInteraction } from '../../discord/interactions.js';
import { replyUnknownComponent } from '../../discord/errors.js';
import { handleClubComponent } from '../club.js';
import { handleClubsComponent } from '../clubs.js';
import { handleClubMembersComponent } from '../club-members.js';
import { handleClubLeaderboardComponent } from '../club-leaderboard.js';
import { handleClubLogComponent } from '../club-log.js';
import { handleClubHistoryComponent } from '../club-history.js';
import { handleClubOverviewComponent } from '../club-overview.js';
import { handleClubLogsComponent } from '../clublogs.js';
import { handleEventsComponent } from '../events.js';
import { handleMeComponent } from '../me-components.js';
import { handlePlayerHistoryComponent } from '../player-history.js';
import { handlePlayerBattlesComponent } from '../player-battles.js';
import { handleBrawlersComponent } from '../brawlers.js';
import { handlePlayerClubsComponent } from '../player-clubs.js';
import { handleLeaderboardComponent } from '../leaderboard.js';
import { handleCompetitionComponent } from '../competition.js';
import { handleMembersComponent } from '../members.js';
import {
  handleUnverifyOneComponent,
  handleUnverifyAllComponent,
} from '../admin-identity.js';
import { handleDeleteMeComponent } from '../delete-me.js';
import { handleMemberHistoryComponent } from '../member-history.js';
import { handleMemberSearchComponent } from '../member-search.js';
import { handleStaffComponent } from '../staff.js';
import { handleRegisterClubComponent } from '../register-club.js';
import { handleSettingsComponent } from '../settings.js';
import { handleAuditComponent } from '../audit.js';
import { handleRemoveClubComponent } from '../remove-club.js';
import { handleHelpComponent } from '../help.js';
import { handleFnComponent } from '../fn.js';
import { handleAutoComponent } from '../auto.js';
import { handleUpdateComponent } from '../update.js';

export type ComponentHandler = (interaction: CommandComponentInteraction) => Promise<void>;

/** Original custom-ID prefix -> original component handler. Never rewrite IDs. */
export type ComponentHandlers = Readonly<Record<string, ComponentHandler>>;

interface CleanPrefixRoute {
  readonly legacyPrefix: string;
  readonly handler: ComponentHandler;
}

/**
 * New clean-prefix IDs are translated internally to the original custom ID so
 * the original parser, actor/guild binding, verification and permission checks
 * all still run on every click. The interaction itself is never rewritten.
 */
function withLegacyCustomId(
  interaction: CommandComponentInteraction,
  legacyCustomId: string,
): CommandComponentInteraction {
  return new Proxy(interaction, {
    get(target, property, receiver) {
      if (property === 'customId') return legacyCustomId;
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as CommandComponentInteraction;
}

export function createCleanPrefixComponentHandler(
  routes: Readonly<Record<string, CleanPrefixRoute>>,
): ComponentHandler {
  return async (interaction) => {
    const [, section, ...suffix] = interaction.customId.split(':');
    const route =
      section !== undefined && Object.hasOwn(routes, section) ? routes[section] : undefined;
    if (route === undefined) {
      await replyUnknownComponent(interaction);
      return;
    }
    const legacyCustomId =
      suffix.length === 0 ? route.legacyPrefix : `${route.legacyPrefix}:${suffix.join(':')}`;
    await route.handler(withLegacyCustomId(interaction, legacyCustomId));
  };
}

export const handlePlayerComponent = createCleanPrefixComponentHandler({
  history: { legacyPrefix: 'player-history', handler: handlePlayerHistoryComponent },
  battles: { legacyPrefix: 'player-battles', handler: handlePlayerBattlesComponent },
  clubs: { legacyPrefix: 'player-clubs', handler: handlePlayerClubsComponent },
});

export const handleVerifyComponent = createCleanPrefixComponentHandler({
  'unverify-one': { legacyPrefix: 'unverify-one', handler: handleUnverifyOneComponent },
  'unverify-all': { legacyPrefix: 'unverify-all', handler: handleUnverifyAllComponent },
  'delete-me': { legacyPrefix: 'delete-me', handler: handleDeleteMeComponent },
});

export const COMPONENT_HANDLERS: ComponentHandlers = {
  club: handleClubComponent,
  clubs: handleClubsComponent,
  'club-members': handleClubMembersComponent,
  'club-leaderboard': handleClubLeaderboardComponent,
  'club-log': handleClubLogComponent,
  'club-history': handleClubHistoryComponent,
  'club-overview': handleClubOverviewComponent,
  clublogs: handleClubLogsComponent,
  events: handleEventsComponent,
  me: handleMeComponent,
  'player-history': handlePlayerHistoryComponent,
  'player-battles': handlePlayerBattlesComponent,
  brawlers: handleBrawlersComponent,
  'player-clubs': handlePlayerClubsComponent,
  leaderboard: handleLeaderboardComponent,
  competition: handleCompetitionComponent,
  members: handleMembersComponent,
  'unverify-one': handleUnverifyOneComponent,
  'unverify-all': handleUnverifyAllComponent,
  'delete-me': handleDeleteMeComponent,
  'member-history': handleMemberHistoryComponent,
  'member-search': handleMemberSearchComponent,
  staff: handleStaffComponent,
  'register-club': handleRegisterClubComponent,
  settings: handleSettingsComponent,
  audit: handleAuditComponent,
  'remove-club': handleRemoveClubComponent,
  help: handleHelpComponent,
  player: handlePlayerComponent,
  verify: handleVerifyComponent,
  fn: handleFnComponent,
  auto: handleAutoComponent,
  update: handleUpdateComponent,
};

/**
 * Retired top-level command prefix -> Option 3 anchor. This keeps buttons and
 * select menus from older messages deliverable after the registry is reduced.
 */
export const LEGACY_COMPONENT_ALIASES: Readonly<Record<string, string>> = {
  club: 'clubs',
  'club-members': 'clubs',
  'club-leaderboard': 'clubs',
  'club-log': 'clubs',
  'club-history': 'clubs',
  'club-compare': 'clubs',
  view: 'clubs',
  'club-overview': 'clubs',
  clublogs: 'clubs',
  'register-club': 'clubs',
  'remove-club': 'clubs',
  'player-history': 'player',
  'player-battles': 'player',
  'player-clubs': 'player',
  'player-compare': 'player',
  brawler: 'me',
  brawlers: 'me',
  events: 'clubs',
  leaderboard: 'clubs',
  staff: 'help',
  sync: 'settings',
  inactivity: 'settings',
  audit: 'settings',
  auto: 'settings',
  update: 'settings',
  'club-roles': 'fn',
  'tag-set': 'verify',
  account: 'verify',
  'unverify-one': 'verify',
  'unverify-all': 'verify',
  'delete-me': 'verify',
  'member-history': 'members',
  'member-search': 'members',
  info: 'help',
  ping: 'help',
};

/** Resolves a legacy custom-ID prefix to the active Option 3 anchor name. */
export function resolveLegacyComponentCommand(prefix: string): string {
  return LEGACY_COMPONENT_ALIASES[prefix] ?? prefix;
}

/** Whether the original prefix still has a live component handler. */
export function hasComponentHandler(prefix: string): boolean {
  return COMPONENT_HANDLERS[prefix] !== undefined;
}

/**
 * Build a composite-anchor handler. The injected record keeps this dispatcher
 * testable without changing the original custom IDs or their handlers.
 */
export function createCompositeComponentHandler(
  handlers: ComponentHandlers = COMPONENT_HANDLERS,
): ComponentHandler {
  return async (interaction) => {
    const [prefix] = interaction.customId.split(':');
    const handler =
      prefix !== undefined && Object.hasOwn(handlers, prefix) ? handlers[prefix] : undefined;
    if (handler === undefined) {
      // Unknown/retired prefixes used to disappear silently; give explicit,
      // ephemeral feedback when the interaction can still be answered.
      await replyUnknownComponent(interaction);
      return;
    }
    await handler(interaction);
  };
}

/**
 * Component handler for composite anchors. It dispatches on the untouched
 * custom-ID prefix so original parsers, nonces and permission checks continue
 * to run unchanged.
 */
export const handleCompositeComponent = createCompositeComponentHandler();
