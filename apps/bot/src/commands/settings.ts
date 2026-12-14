import { mdCode, mdLabelLines, mdParagraphs, mdSection } from '../discord/embed-format';
import { EMBED_COLORS } from '../discord/embed-style';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  EmbedBuilder,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  RoleSelectMenuBuilder,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import type { ChatInputCommandInteraction, ModalSubmitInteraction } from 'discord.js';
import type { Role } from '@brawlhub/shared';
import { createLogger } from '@brawlhub/logging';
import { refreshOverviewNow } from '../clubs/overview/service';
import { OVERVIEW_FIELD_KEYS, OVERVIEW_FIELD_LABELS } from '../clubs/overview/fields';
import { getRegisteredClubs } from '../clubs/service.js';
import { loadGuildClubRoleState, CLUB_ROLE_RANKS, clubRoleLabel } from '../club-roles/service.js';
import { loadGuildRankedRoleState, RANKED_TIERS } from '../ranked-roles/service.js';
import { listAutoRoleRules } from '../role-automation/service.js';
import { DEFAULT_TIER_KEYS, ROLE_KINDS, ROLE_KIND_LABELS } from '../role-automation/tiers.js';
import { readInactivitySettings, updateInactivitySettings } from '../reports/inactivity.js';
import {
  listGuildClubNicknamePrefixes,
  loadClubNicknamePrefix,
  loadGuildNicknameSettings,
  normalizePrefix,
  refreshNicknamesForClub,
  saveClubNicknamePrefix,
  saveGuildNicknameSettings,
} from '../nickname-sync/service.js';
import { updateGuildOverviewFields } from '../admin/service';
import {
  buildRoleMappingsEmbed,
  buildSettingsUpdatedEmbed,
  buildSettingsViewEmbed,
  type GuildSettingsExtras,
} from '../admin/embed';
import { replyAdminError } from '../admin/errors';
import {
  AdminServiceError,
  clearGuildRoleMapping,
  listGuildRoleMappings,
  loadGuildSettings,
  requireGlobalPermission,
  setGuildRoleMapping,
  updateGuildSettings,
} from '../admin/service';
import type { AdminActor, GuildSettingsField } from '../admin/types';
import {
  FEATURE_FLAGS,
  countEnabledFeatureFlags,
  featureFlagDefinition,
  isFeatureFlagId,
  loadGuildFeatureFlags,
  setAllGuildFeatureFlags,
  setGuildFeatureFlag,
  type FeatureFlagId,
} from '../features/index.js';
import {
  buildConfirmationRow,
  parseConfirmationCustomId,
} from '../discord/confirmation-components';
import { ConfirmationStore } from '../discord/confirmations';
import { isIgnorableInteractionError } from '../discord/errors.js';
import type { CommandComponentInteraction } from '../discord/interactions.js';
import { getInteractionMemberRoleIds } from '../discord/permissions.js';

const logger = createLogger('bot');
const COMMAND_NAME = 'settings';
const FORBIDDEN_MESSAGE = 'You do not have permission to manage BrawlHub guild settings.';
const NO_GUILD_MESSAGE = 'Guild settings can only be managed from within a Discord server.';
const SETUP_TTL_MS = 10 * 60 * 1000;

interface PendingSettingsChange {
  readonly actor: AdminActor;
  readonly guildId: string;
  readonly field: GuildSettingsField;
  readonly value: string | null;
  readonly label: string;
}

const pendingChanges = new ConfirmationStore<PendingSettingsChange>(
  undefined,
  undefined,
  'settings-change',
);

type SetupGroup = 'features' | 'channels' | 'roles' | 'reports' | 'verification' | 'automation';

type SetupStep =
  | { kind: 'root' }
  | { kind: 'group'; group: SetupGroup }
  | { kind: 'role_mappings' }
  | { kind: 'role_add_pick_discord' }
  | { kind: 'role_add_pick_brawlhub'; discordRoleId: string }
  | { kind: 'role_remove_pick' }
  | { kind: 'announcement_channel' }
  | { kind: 'overview_channel' }
  | { kind: 'report_channel'; reportType: ReportType }
  | { kind: 'inactivity_channel' }
  | { kind: 'verified_role' }
  | { kind: 'unverified_role' }
  | { kind: 'verification_channel' }
  | { kind: 'verification_log_channel' }
  | { kind: 'ranked_roles' }
  | { kind: 'club_roles' }
  | { kind: 'auto_roles' }
  | { kind: 'overview_fields' }
  | { kind: 'inactivity_days' }
  | { kind: 'nickname_sync' }
  | { kind: 'nickname_prefix' }
  | { kind: 'club_prefix_pick' }
  | { kind: 'club_prefix_edit'; clubId: string };

type ReportType = 'daily' | 'weekly' | 'monthly';

interface SetupSession {
  readonly userId: string;
  readonly guildId: string;
  step: SetupStep;
  expiresAt: number;
}

const setupSessions = new Map<string, SetupSession>();
const MAX_SETUP_SESSIONS = 200;

function sweepSetupSessions(now: number = Date.now()): void {
  for (const [nonce, session] of setupSessions) {
    if (session.expiresAt <= now) setupSessions.delete(nonce);
  }
}

/** Reset ephemeral stores (used by tests). */
export function clearPendingSettingsChanges(): void {
  pendingChanges.clear();
  setupSessions.clear();
}

function createSetupSession(userId: string, guildId: string): string {
  const now = Date.now();
  sweepSetupSessions(now);
  const nonce = `${now.toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  if (setupSessions.size >= MAX_SETUP_SESSIONS) {
    const oldest = setupSessions.keys().next();
    if (oldest.done !== true) setupSessions.delete(oldest.value);
  }
  setupSessions.set(nonce, {
    userId,
    guildId,
    step: { kind: 'root' },
    expiresAt: now + SETUP_TTL_MS,
  });
  return nonce;
}

function getSetupSession(nonce: string, userId: string): SetupSession | null {
  sweepSetupSessions();
  const session = setupSessions.get(nonce);
  if (session === undefined) return null;
  if (session.expiresAt <= Date.now() || session.userId !== userId) {
    setupSessions.delete(nonce);
    return null;
  }
  session.expiresAt = Date.now() + SETUP_TTL_MS;
  return session;
}

export const settingsCommandData = new SlashCommandBuilder()
  .setName(COMMAND_NAME)
  .setDescription('View and manage settings for this Discord server')
  .addSubcommand((subcommand) =>
    subcommand.setName('view').setDescription('Show the current guild settings'),
  )
  .addSubcommand((subcommand) =>
    subcommand.setName('setup').setDescription('Open the interactive per-guild setup menu'),
  )
  .addSubcommand((subcommand) =>
    subcommand.setName('roles-view').setDescription('Show Discord role to BrawlHub role mappings'),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('set-role-mapping')
      .setDescription('Map a Discord role to a BrawlHub role in this server')
      .addRoleOption((option) =>
        option.setName('discord_role').setDescription('Discord role to map').setRequired(true),
      )
      .addStringOption((option) =>
        option
          .setName('brawlhub_role')
          .setDescription('BrawlHub role/permission level to grant')
          .setRequired(true)
          .addChoices(
            { name: 'Owner (full access)', value: 'owner' },
            { name: 'Admin (manage, no audit/staff grant)', value: 'admin' },
            { name: 'Staff (verify, notify)', value: 'staff' },
            { name: 'Member (read-only)', value: 'member' },
          ),
      ),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('clear-role-mapping')
      .setDescription('Remove a Discord role to BrawlHub role mapping')
      .addRoleOption((option) =>
        option.setName('discord_role').setDescription('Discord role mapping to remove').setRequired(true),
      ),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('set-announcement-channel')
      .setDescription('Set the guild announcement channel')
      .addChannelOption((option) =>
        option
          .setName('channel')
          .setDescription('Text channel used for BrawlHub announcements')
          .addChannelTypes(ChannelType.GuildText)
          .setRequired(true),
      ),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('clear-announcement-channel')
      .setDescription('Clear the guild announcement channel'),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('set-overview-channel')
      .setDescription('Set the channel for the auto-updating club stats overview')
      .addChannelOption((option) =>
        option
          .setName('channel')
          .setDescription('Text channel that receives the club overview')
          .addChannelTypes(ChannelType.GuildText)
          .setRequired(true),
      ),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('clear-overview-channel')
      .setDescription('Stop posting the club overview in this server'),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('set-verified-role')
      .setDescription('Set the guild verified-member role')
      .addRoleOption((option) =>
        option
          .setName('role')
          .setDescription('Role assigned to verified BrawlHub members')
          .setRequired(true),
      ),
  )
  .addSubcommand((subcommand) =>
    subcommand.setName('clear-verified-role').setDescription('Clear the guild verified-member role'),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('set-unverified-role')
      .setDescription('Set the guild unverified-member role')
      .addRoleOption((option) =>
        option
          .setName('role')
          .setDescription('Role assigned to unverified BrawlHub members')
          .setRequired(true),
      ),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('clear-unverified-role')
      .setDescription('Clear the guild unverified-member role'),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('set-verification-log-channel')
      .setDescription('Set the channel for verification log notices')
      .addChannelOption((option) =>
        option
          .setName('channel')
          .setDescription('Text channel used for verification notices')
          .addChannelTypes(ChannelType.GuildText)
          .setRequired(true),
      ),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('clear-verification-log-channel')
      .setDescription('Clear the verification log channel'),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('set-report-channel')
      .setDescription('Set a channel for one of the scheduled club reports')
      .addStringOption((option) =>
        option
          .setName('report_type')
          .setDescription('Which scheduled report to configure')
          .setRequired(true)
          .addChoices(
            { name: 'Daily', value: 'daily' },
            { name: 'Weekly', value: 'weekly' },
            { name: 'Monthly', value: 'monthly' },
          ),
      )
      .addChannelOption((option) =>
        option
          .setName('channel')
          .setDescription('Text channel that receives this report')
          .addChannelTypes(ChannelType.GuildText)
          .setRequired(true),
      ),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('clear-report-channel')
      .setDescription('Send one scheduled report back to the overview channel')
      .addStringOption((option) =>
        option
          .setName('report_type')
          .setDescription('Which scheduled report to reset')
          .setRequired(true)
          .addChoices(
            { name: 'Daily', value: 'daily' },
            { name: 'Weekly', value: 'weekly' },
            { name: 'Monthly', value: 'monthly' },
          ),
      ),
  );

const FIELD_LABELS: Readonly<Record<GuildSettingsField, string>> = {
  announcementChannelId: 'Announcement channel',
  verifiedRoleId: 'Verified role',
  unverifiedRoleId: 'Unverified role',
  overviewChannelId: 'Overview channel',
  reportDailyChannelId: 'Daily report channel',
  reportWeeklyChannelId: 'Weekly report channel',
  reportMonthlyChannelId: 'Monthly report channel',
  verificationChannelId: 'Verification channel',
  verificationLogChannelId: 'Verification log channel',
};

const REPORT_TYPE_FIELDS: Readonly<Record<string, GuildSettingsField>> = {
  daily: 'reportDailyChannelId',
  weekly: 'reportWeeklyChannelId',
  monthly: 'reportMonthlyChannelId',
};

function reportField(reportType: string): GuildSettingsField {
  const field = REPORT_TYPE_FIELDS[reportType];
  if (field === undefined) {
    throw new AdminServiceError('invalid_channel', 'Choose daily, weekly, or monthly.');
  }
  return field;
}

function requireGuildId(interaction: { guildId: string | null }): string {
  if (interaction.guildId === null) {
    throw new AdminServiceError('invalid_guild', NO_GUILD_MESSAGE);
  }
  return interaction.guildId;
}

function currentValue(
  settings: Awaited<ReturnType<typeof loadGuildSettings>>,
  field: GuildSettingsField,
): string | null {
  if (field === 'announcementChannelId') return settings.announcementChannelId;
  if (field === 'verifiedRoleId') return settings.verifiedRoleId;
  if (field === 'unverifiedRoleId') return settings.unverifiedRoleId;
  if (field === 'overviewChannelId') return settings.overviewChannelId;
  if (field === 'reportDailyChannelId') return settings.reportDailyChannelId;
  if (field === 'reportWeeklyChannelId') return settings.reportWeeklyChannelId;
  if (field === 'reportMonthlyChannelId') return settings.reportMonthlyChannelId;
  if (field === 'verificationChannelId') return settings.verificationChannelId;
  if (field === 'verificationLogChannelId') return settings.verificationLogChannelId;
  return null;
}

function displayValue(field: GuildSettingsField, value: string | null): string {
  if (value === null) {
    return field.startsWith('report') ? 'Overview channel (fallback)' : 'Not configured';
  }
  if (
    field === 'announcementChannelId' ||
    field === 'overviewChannelId' ||
    field === 'verificationChannelId' ||
    field === 'verificationLogChannelId' ||
    field.startsWith('report')
  ) {
    return `<#${value}>`;
  }
  if (field === 'verifiedRoleId' || field === 'unverifiedRoleId') return `<@&${value}>`;
  return `\`${value}\``;
}

function setupCustomId(nonce: string, action: string): string {
  return `${COMMAND_NAME}:setup:${nonce}:${action}`;
}

function parseSetupCustomId(customId: string): { nonce: string; action: string } | null {
  const parts = customId.split(':');
  if (parts.length < 4 || parts[0] !== COMMAND_NAME || parts[1] !== 'setup') return null;
  const nonce = parts[2];
  const action = parts.slice(3).join(':');
  if (!nonce || !action) return null;
  return { nonce, action };
}

async function permissionContext(
  interaction: ChatInputCommandInteraction | CommandComponentInteraction | ModalSubmitInteraction,
) {
  return {
    guildId: interaction.guildId,
    memberPermissions: interaction.memberPermissions,
    memberRoleIds: getInteractionMemberRoleIds(interaction.member),
    isGuildOwner: interaction.guild?.ownerId === interaction.user.id,
    discordUsername: interaction.user.username,
  };
}

function channelValue(value: string | null | undefined): string {
  return value === null || value === undefined ? 'Not configured' : `<#${value}>`;
}

function roleValue(value: string | null | undefined): string {
  return value === null || value === undefined ? 'Not configured' : `<@&${value}>`;
}

async function loadSetupExtras(guildId: string): Promise<GuildSettingsExtras> {
  const [prefixes, clubs, rules] = await Promise.all([
    listGuildClubNicknamePrefixes(guildId).catch(() => []),
    getRegisteredClubs(guildId).catch(() => []),
    listAutoRoleRules(guildId).catch(() => []),
  ]);
  const clubLabels = new Map(clubs.map((club) => [club.id, `${club.name} (#${club.tag})`]));
  return {
    clubPrefixes: prefixes
      .map((entry) => ({
        label: clubLabels.get(entry.clubId) ?? entry.clubId,
        prefix: entry.prefix,
      }))
      .sort((a, b) => a.label.localeCompare(b.label)),
    autoRoleRuleCount: rules.length,
  };
}

async function buildSetupRoot(nonce: string, guildId: string) {
  const [settings, mappings, extras, flags] = await Promise.all([
    loadGuildSettings(guildId),
    listGuildRoleMappings(guildId),
    loadSetupExtras(guildId),
    loadGuildFeatureFlags(guildId).catch(() => null),
  ]);
  const featureSummary =
    flags === null
      ? 'Unavailable (could not read feature flags).'
      : `${countEnabledFeatureFlags(flags)}/${FEATURE_FLAGS.length} enabled. All modules default to OFF.`;
  const embed = buildSettingsViewEmbed(settings, mappings, extras)
    .setTitle('BrawlHub server setup')
    .setDescription(
      mdSection(
        'Overview',
        mdParagraphs(
          'Configure this Discord server’s BrawlHub integration.',
          'Choose a group below. Every setting is listed with its current value; complex settings show the command that owns them.',
          `Feature switches: ${featureSummary}`,
        ),
      ),
    );

  const menu = new StringSelectMenuBuilder()
    .setCustomId(setupCustomId(nonce, 'menu'))
    .setPlaceholder('Choose a settings group…')
    .addOptions(
      {
        label: 'Features',
        value: 'group_features',
        description: 'Turn BrawlHub modules on or off (default: off)',
      },
      {
        label: 'Channels',
        value: 'group_channels',
        description: 'Announcement, overview, reports and inactivity',
      },
      {
        label: 'Roles',
        value: 'group_roles',
        description: 'Verified, unverified, mappings, ranked and club-rank roles',
      },
      {
        label: 'Reports & overview',
        value: 'group_reports',
        description: 'Overview sections and inactivity threshold',
      },
      {
        label: 'Verification',
        value: 'group_verification',
        description: 'Verification channel and log channel',
      },
      {
        label: 'Automation & nicknames',
        value: 'group_automation',
        description: 'Nickname sync and prefixes, auto-role rules',
      },
      {
        label: 'View current settings',
        value: 'view',
        description: 'Show every setting and role mapping',
      },
      { label: 'Close', value: 'close', description: 'Close this setup menu' },
    );

  return {
    embeds: [embed],
    components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)],
    allowedMentions: { parse: [] as const },
  };
}

interface SetupGroupOption {
  readonly label: string;
  readonly value: string;
  readonly description: string;
}

const SETUP_GROUPS: Readonly<
  Record<Exclude<SetupGroup, 'features'>, { readonly title: string; readonly description: string; readonly options: readonly SetupGroupOption[] }>
> = {
  channels: {
    title: 'Channel settings',
    description: 'Announcement, overview, scheduled reports and the inactivity digest channel.',
    options: [
      { label: 'Announcement channel', value: 'announcement_channel', description: 'BrawlHub announcements' },
      { label: 'Overview channel', value: 'overview_channel', description: 'Auto-updating club overview' },
      { label: 'Daily report channel', value: 'daily_report', description: 'Scheduled daily club report' },
      { label: 'Weekly report channel', value: 'weekly_report', description: 'Scheduled weekly club report' },
      { label: 'Monthly report channel', value: 'monthly_report', description: 'Scheduled monthly club report' },
      { label: 'Inactivity digest channel', value: 'inactivity_channel', description: 'Where inactivity reports are posted' },
      { label: 'Back to setup', value: 'back', description: 'Return to the setup menu' },
    ],
  },
  roles: {
    title: 'Role settings',
    description: 'Verified/unverified roles, permission mappings and automatic role assignments.',
    options: [
      { label: 'Role mappings', value: 'role_mappings', description: 'Map Discord roles to BrawlHub permissions' },
      { label: 'Verified role', value: 'verified_role', description: 'Role for verified members' },
      { label: 'Unverified role', value: 'unverified_role', description: 'Role for unverified members' },
      { label: 'Ranked tier roles', value: 'ranked_roles', description: 'Roles assigned from official ranked tiers' },
      { label: 'Club-rank roles', value: 'club_roles', description: 'President, vice president and senior roles' },
      { label: 'Back to setup', value: 'back', description: 'Return to the setup menu' },
    ],
  },
  reports: {
    title: 'Report settings',
    description: 'Choose the sections shown in the overview and the inactivity threshold.',
    options: [
      { label: 'Overview sections', value: 'overview_fields', description: 'Fields shown in the club overview' },
      { label: 'Inactivity threshold', value: 'inactivity_days', description: 'Days before a member is inactive' },
      { label: 'Back to setup', value: 'back', description: 'Return to the setup menu' },
    ],
  },
  verification: {
    title: 'Verification settings',
    description: 'Where verification is offered and where verification results are logged.',
    options: [
      { label: 'Verification channel', value: 'verification_channel', description: 'Channel with the verification message' },
      { label: 'Verification log channel', value: 'verification_log_channel', description: 'Channel for verification notices' },
      { label: 'Verified role', value: 'verified_role', description: 'Role for verified members' },
      { label: 'Unverified role', value: 'unverified_role', description: 'Role for unverified members' },
      { label: 'Back to setup', value: 'back', description: 'Return to the setup menu' },
    ],
  },
  automation: {
    title: 'Automation and nicknames',
    description: 'Automatic nicknames and declarative auto roles.',
    options: [
      { label: 'Nickname sync', value: 'nickname_sync', description: 'Enable or disable automatic nicknames' },
      { label: 'Default nickname prefix', value: 'nickname_prefix', description: 'Server-wide prefix and edit command' },
      { label: 'Club nickname prefixes', value: 'club_prefixes', description: 'Per-club prefix overrides' },
      { label: 'Auto-role rules', value: 'auto_roles', description: 'View the configured rule count and edit command' },
      { label: 'Back to setup', value: 'back', description: 'Return to the setup menu' },
    ],
  },
};

function buildGroupView(nonce: string, group: Exclude<SetupGroup, 'features'>) {
  const definition = SETUP_GROUPS[group];
  const menu = new StringSelectMenuBuilder()
    .setCustomId(setupCustomId(nonce, `group_menu:${group}`))
    .setPlaceholder('Choose a setting…')
    .addOptions(definition.options.map((option) => ({ ...option })));
  const back = new ButtonBuilder()
    .setCustomId(setupCustomId(nonce, 'back'))
    .setLabel('Back to setup')
    .setStyle(ButtonStyle.Secondary);
  return {
    embeds: [
      new EmbedBuilder()
        .setColor(EMBED_COLORS.neutral)
        .setTitle(definition.title)
        .setDescription(definition.description),
    ],
    components: [
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu),
      new ActionRowBuilder<ButtonBuilder>().addComponents(back),
    ],
    allowedMentions: { parse: [] as const },
  };
}

function buildInfoView(
  nonce: string,
  title: string,
  description: string,
  fields: readonly { readonly name: string; readonly value: string; readonly inline?: boolean }[] = [],
  backAction = 'back',
) {
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.neutral)
    .setTitle(title)
    .setDescription(description);
  if (fields.length > 0) {
    embed.addFields(
      ...fields.slice(0, 25).map((field) => ({
        name: field.name,
        value: field.value.slice(0, 1024),
        inline: field.inline ?? false,
      })),
    );
  }
  const back = new ButtonBuilder()
    .setCustomId(setupCustomId(nonce, backAction))
    .setLabel('Back')
    .setStyle(ButtonStyle.Secondary);
  return {
    embeds: [embed],
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(back)],
    allowedMentions: { parse: [] as const },
  };
}

async function buildRoleMappingsView(nonce: string, guildId: string, notice?: string) {
  const mappings = await listGuildRoleMappings(guildId);
  const embed = buildRoleMappingsEmbed(guildId, mappings, notice);
  const menu = new StringSelectMenuBuilder()
    .setCustomId(setupCustomId(nonce, 'roles_action'))
    .setPlaceholder('Manage role mappings…')
    .addOptions(
      { label: 'Add or update mapping', value: 'add', description: 'Map a Discord role to a BrawlHub role' },
      { label: 'Remove mapping', value: 'remove', description: 'Remove an existing mapping' },
      { label: 'Back to setup', value: 'back', description: 'Return to the setup menu' },
    );
  return {
    embeds: [embed],
    components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)],
    allowedMentions: { parse: [] as const },
  };
}

function buildChannelPickView(
  nonce: string,
  title: string,
  description: string,
  action: string,
  clearAction: string,
  backAction = 'back',
) {
  const select = new ChannelSelectMenuBuilder()
    .setCustomId(setupCustomId(nonce, action))
    .setPlaceholder('Select a text channel…')
    .addChannelTypes(ChannelType.GuildText);
  const clear = new ButtonBuilder()
    .setCustomId(setupCustomId(nonce, clearAction))
    .setLabel('Clear')
    .setStyle(ButtonStyle.Danger);
  const back = new ButtonBuilder()
    .setCustomId(setupCustomId(nonce, backAction))
    .setLabel('Back')
    .setStyle(ButtonStyle.Secondary);
  return {
    embeds: [new EmbedBuilder().setColor(EMBED_COLORS.neutral).setTitle(title).setDescription(description)],
    components: [
      new ActionRowBuilder<ChannelSelectMenuBuilder>().addComponents(select),
      new ActionRowBuilder<ButtonBuilder>().addComponents(clear, back),
    ],
    allowedMentions: { parse: [] as const },
  };
}

function buildRolePickView(
  nonce: string,
  options: {
    title: string;
    description: string;
    selectAction: string;
    clearAction: string;
    placeholder: string;
    backAction?: string;
  },
) {
  const select = new RoleSelectMenuBuilder()
    .setCustomId(setupCustomId(nonce, options.selectAction))
    .setPlaceholder(options.placeholder);
  const clear = new ButtonBuilder()
    .setCustomId(setupCustomId(nonce, options.clearAction))
    .setLabel('Clear')
    .setStyle(ButtonStyle.Danger);
  const back = new ButtonBuilder()
    .setCustomId(setupCustomId(nonce, options.backAction ?? 'back'))
    .setLabel('Back')
    .setStyle(ButtonStyle.Secondary);
  return {
    embeds: [
      new EmbedBuilder().setColor(EMBED_COLORS.neutral).setTitle(options.title).setDescription(options.description),
    ],
    components: [
      new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(select),
      new ActionRowBuilder<ButtonBuilder>().addComponents(clear, back),
    ],
    allowedMentions: { parse: [] as const },
  };
}

function buildVerifiedRolePickView(nonce: string, settings: Awaited<ReturnType<typeof loadGuildSettings>>) {
  return buildRolePickView(nonce, {
    title: 'Verified role',
    description: mdParagraphs(
      mdLabelLines([
        `Current: ${settings.verifiedRoleId ? `<@&${settings.verifiedRoleId}>` : 'Not configured'}.`,
      ]),
      'Choose a Discord role to assign to verified BrawlHub members, or clear it.',
    ),
    selectAction: 'verified_role_select',
    clearAction: 'verified_role_clear',
    placeholder: 'Select the verified-member role…',
    backAction: 'group_back:verification',
  });
}

function buildUnverifiedRolePickView(nonce: string, settings: Awaited<ReturnType<typeof loadGuildSettings>>) {
  return buildRolePickView(nonce, {
    title: 'Unverified role',
    description: mdParagraphs(
      mdLabelLines([
        `Current: ${settings.unverifiedRoleId ? `<@&${settings.unverifiedRoleId}>` : 'Not configured'}.`,
      ]),
      'Choose a Discord role to assign to unverified BrawlHub members, or clear it.',
    ),
    selectAction: 'unverified_role_select',
    clearAction: 'unverified_role_clear',
    placeholder: 'Select the unverified-member role…',
    backAction: 'group_back:verification',
  });
}

async function buildRankedRolesView(nonce: string, guildId: string) {
  const state = await loadGuildRankedRoleState(guildId);
  return buildInfoView(
    nonce,
    'Ranked tier roles',
    mdParagraphs(
      'Roles assigned automatically from the verified main account’s stored official ranked tier.',
      `Edit a tier with ${mdCode('/fn set')} or view the setup with ${mdCode('/fn list')}.`,
    ),
    [
      {
        name: 'Current tiers',
        value: mdLabelLines(RANKED_TIERS.map((tier) => `${tier}: ${roleValue(state.mapping[tier])}`)),
      },
    ],
    'group_back:roles',
  );
}

async function buildClubRolesView(nonce: string, guildId: string) {
  const state = await loadGuildClubRoleState(guildId);
  return buildInfoView(
    nonce,
    'Club-rank roles',
    mdParagraphs(
      'Roles assigned automatically from each verified member’s current club rank.',
      `Edit with ${mdCode('/fn club-roles set')} or view with ${mdCode('/fn club-roles view')}.`,
    ),
    [
      {
        name: 'Current ranks',
        value: mdLabelLines(
          CLUB_ROLE_RANKS.map((rank) => `${clubRoleLabel(rank)}: ${roleValue(state.mapping[rank])}`),
        ),
      },
    ],
    'group_back:roles',
  );
}

async function buildAutoRolesView(nonce: string, guildId: string) {
  const rules = await listAutoRoleRules(guildId);
  const enabled = rules.filter((rule) => rule.enabled).length;
  return buildInfoView(
    nonce,
    'Auto-role rules',
    mdParagraphs(
      'Declarative tier rules that assign or remove Discord roles from stored official data.',
      `Edit rules with ${mdCode('/fn rules view')}.`,
    ),
    [
      { name: 'Configured rules', value: String(rules.length), inline: true },
      { name: 'Enabled rules', value: String(enabled), inline: true },
    ],
    'group_back:automation',
  );
}

async function buildOverviewFieldsView(nonce: string, guildId: string) {
  const settings = await loadGuildSettings(guildId);
  const labels = settings.overviewFields
    .map((field) => OVERVIEW_FIELD_LABELS[field] ?? field)
    .filter((label): label is string => label !== undefined);
  return buildInfoView(
    nonce,
    'Overview sections',
    mdParagraphs(
      'Choose which sections appear in the auto-updating club overview.',
      `Edit with ${mdCode('/clubs fields')}.`,
    ),
    [{ name: 'Enabled sections', value: labels.length === 0 ? 'All defaults' : mdLabelLines(labels) }],
    'group_back:reports',
  );
}

async function buildInactivityView(nonce: string, guildId: string) {
  const inactivity = await readInactivitySettings(guildId);
  return buildInfoView(
    nonce,
    'Inactivity threshold',
    mdParagraphs(
      'Members inactive for this many days are listed in the scheduled digest.',
      `Edit with ${mdCode('/settings inactivity')}.`,
    ),
    [
      {
        name: 'Threshold',
        value: inactivity.days === null ? 'Disabled' : `${inactivity.days} day(s)`,
        inline: true,
      },
      { name: 'Channel', value: channelValue(inactivity.channelId), inline: true },
    ],
    'group_back:reports',
  );
}

async function buildNicknameSyncView(nonce: string, guildId: string) {
  const settings = await loadGuildNicknameSettings(guildId);
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.neutral)
    .setTitle('Nickname sync')
    .setDescription(
      mdParagraphs(
        `Current state: ${settings.enabled ? 'Enabled' : 'Disabled'}.`,
        'Verified members receive a server nickname built from their linked player name and the applicable prefix.',
      ),
    );
  const enable = new ButtonBuilder()
    .setCustomId(setupCustomId(nonce, 'nickname_sync_enable'))
    .setLabel('Enable')
    .setStyle(ButtonStyle.Success)
    .setDisabled(settings.enabled);
  const disable = new ButtonBuilder()
    .setCustomId(setupCustomId(nonce, 'nickname_sync_disable'))
    .setLabel('Disable')
    .setStyle(ButtonStyle.Danger)
    .setDisabled(!settings.enabled);
  const back = new ButtonBuilder()
    .setCustomId(setupCustomId(nonce, 'group_back:automation'))
    .setLabel('Back')
    .setStyle(ButtonStyle.Secondary);
  return {
    embeds: [embed],
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(enable, disable, back)],
    allowedMentions: { parse: [] as const },
  };
}

async function buildNicknamePrefixView(nonce: string, guildId: string) {
  const settings = await loadGuildNicknameSettings(guildId);
  return buildInfoView(
    nonce,
    'Default nickname prefix',
    mdParagraphs(
      'The server-wide prefix is used when the verified main’s current club has no override.',
      `Set it with ${mdCode('/fn nickname set prefix:[TAG]')} or clear it with ${mdCode('/fn nickname clear')}.`,
    ),
    [
      {
        name: 'Current default',
        value: settings.prefix === null ? 'None (player name only)' : mdCode(settings.prefix),
        inline: true,
      },
      {
        name: 'Format',
        value: mdCode(settings.prefix === null ? 'PlayerName' : `${settings.prefix} PlayerName`),
        inline: true,
      },
    ],
    'group_back:automation',
  );
}

async function buildClubPrefixPickView(nonce: string, guildId: string) {
  const [clubs, prefixes] = await Promise.all([
    getRegisteredClubs(guildId),
    listGuildClubNicknamePrefixes(guildId),
  ]);
  if (clubs.length === 0) {
    return buildInfoView(
      nonce,
      'Club nickname prefixes',
      mdParagraphs(
        'No clubs are registered in this server yet.',
        `Register a club with ${mdCode('/clubs register')} before setting a club prefix.`,
      ),
      [],
      'group_back:automation',
    );
  }
  const prefixByClub = new Map(prefixes.map((entry) => [entry.clubId, entry.prefix]));
  const currentPrefixes = clubs
    .map((club) => {
      const prefix = prefixByClub.get(club.id);
      return `${club.name} (${mdCode(`#${club.tag}`)}): ${
        prefix === undefined ? 'server default' : mdCode(prefix)
      }`;
    })
    .join('\n')
    .slice(0, 1024);
  const select = new StringSelectMenuBuilder()
    .setCustomId(setupCustomId(nonce, 'club_prefix_select'))
    .setPlaceholder('Select a registered club…')
    .addOptions(
      clubs.slice(0, 25).map((club) => ({
        label: `${club.name} (#${club.tag})`.slice(0, 100),
        value: club.id,
        description: (prefixByClub.get(club.id) ?? 'Server default').slice(0, 100),
      })),
    );
  const back = new ButtonBuilder()
    .setCustomId(setupCustomId(nonce, 'group_back:automation'))
    .setLabel('Back')
    .setStyle(ButtonStyle.Secondary);
  return {
    embeds: [
      new EmbedBuilder()
        .setColor(EMBED_COLORS.neutral)
        .setTitle('Club nickname prefixes')
        .setDescription(
          mdParagraphs(
            'A club prefix overrides the server default for verified members whose current main is in that club.',
            'Select a club to set or clear its prefix. Clubs without an override use the server default.',
            ...(clubs.length > 25
              ? [
                  'The picker shows the first 25 clubs. Use `/fn nickname set club:<club>` or `/fn nickname clear club:<club>` for any other registered club.',
                ]
              : []),
          ),
        )
        .addFields({ name: 'Current prefixes', value: currentPrefixes }),
    ],
    components: [
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select),
      new ActionRowBuilder<ButtonBuilder>().addComponents(back),
    ],
    allowedMentions: { parse: [] as const },
  };
}

async function buildClubPrefixEditView(nonce: string, guildId: string, clubId: string) {
  const [clubs, current] = await Promise.all([
    getRegisteredClubs(guildId),
    loadClubNicknamePrefix(guildId, clubId),
  ]);
  const club = clubs.find((candidate) => candidate.id === clubId);
  if (club === undefined) {
    return buildInfoView(
      nonce,
      'Club nickname prefix',
      'That club is no longer registered to this server.',
      [],
      'group_back:automation',
    );
  }
  const set = new ButtonBuilder()
    .setCustomId(setupCustomId(nonce, `club_prefix_set:${club.id}`))
    .setLabel(current === null ? 'Set prefix' : 'Change prefix')
    .setStyle(ButtonStyle.Primary);
  const clear = new ButtonBuilder()
    .setCustomId(setupCustomId(nonce, `club_prefix_clear:${club.id}`))
    .setLabel('Clear prefix')
    .setStyle(ButtonStyle.Danger)
    .setDisabled(current === null);
  const back = new ButtonBuilder()
    .setCustomId(setupCustomId(nonce, 'club_prefix_list'))
    .setLabel('Back')
    .setStyle(ButtonStyle.Secondary);
  return {
    embeds: [
      new EmbedBuilder()
        .setColor(EMBED_COLORS.neutral)
        .setTitle(`${club.name} (#${club.tag}) nickname prefix`)
        .setDescription(
          mdLabelLines([
            `Current: ${current === null ? 'Server default' : mdCode(current)}.`,
            `Format: ${mdCode(current === null ? 'PlayerName' : `${current} PlayerName`)}.`,
          ]),
        ),
    ],
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(set, clear, back)],
    allowedMentions: { parse: [] as const },
  };
}

function buildClubPrefixModal(nonce: string, clubId: string, current: string | null) {
  const input = new TextInputBuilder()
    .setCustomId('prefix')
    .setLabel('Prefix (1–16 characters)')
    .setStyle(TextInputStyle.Short)
    .setMinLength(1)
    .setMaxLength(16)
    .setRequired(true)
    .setPlaceholder('[TAG]');
  if (current !== null) input.setValue(current);
  return new ModalBuilder()
    .setCustomId(`${COMMAND_NAME}:modal:${nonce}:club_prefix:${clubId}`)
    .setTitle('Club nickname prefix')
    .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
}

/** Shared "open one setting" behavior for the grouped setup menu. */
function featureStatusLabel(enabled: boolean): string {
  return enabled ? 'ON' : 'OFF';
}

async function buildFeaturesView(nonce: string, guildId: string) {
  const flags = await loadGuildFeatureFlags(guildId);
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.neutral)
    .setTitle('Feature switches')
    .setDescription(
      mdParagraphs(
        'Every module defaults to **OFF** for new servers. Enable only the modules this server uses.',
        'Management commands (`/settings`, `/help`) and configuration actions stay available even when a module is off.',
        `Enabled: **${countEnabledFeatureFlags(flags)}/${FEATURE_FLAGS.length}**`,
      ),
    );

  for (const flag of FEATURE_FLAGS) {
    embed.addFields({
      name: `${featureStatusLabel(flags[flag.id])} — ${flag.label}`,
      value: `${flag.description}\nID: \`${flag.id}\``,
      inline: false,
    });
  }

  const menu = new StringSelectMenuBuilder()
    .setCustomId(setupCustomId(nonce, 'features_menu'))
    .setPlaceholder('Enable/disable a module…')
    .addOptions(
      ...FEATURE_FLAGS.flatMap((flag) => [
        {
          label: `${flags[flag.id] ? 'Disable' : 'Enable'} ${flag.label}`,
          value: `${flags[flag.id] ? 'off' : 'on'}:${flag.id}`,
          description: flag.description.slice(0, 100),
        },
      ]),
      { label: 'Enable all modules', value: 'all:on', description: 'Turn every module on for this server' },
      { label: 'Disable all modules', value: 'all:off', description: 'Turn every module off for this server' },
      { label: 'Back to setup', value: 'back', description: 'Return to the setup menu' },
    );

  const back = new ButtonBuilder()
    .setCustomId(setupCustomId(nonce, 'back'))
    .setLabel('Back to setup')
    .setStyle(ButtonStyle.Secondary);

  return {
    embeds: [embed],
    components: [
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu),
      new ActionRowBuilder<ButtonBuilder>().addComponents(back),
    ],
    allowedMentions: { parse: [] as const },
  };
}

async function openSetupGroupChoice(
  interaction: CommandComponentInteraction,
  session: SetupSession,
  nonce: string,
  guildId: string,
  choice: string,
): Promise<void> {
  if (choice === 'back') {
    session.step = { kind: 'root' };
    await interaction.editReply(await buildSetupRoot(nonce, guildId));
    return;
  }

  const settings = await loadGuildSettings(guildId);
  const backTo = (group: SetupGroup) => `group_back:${group}`;

  if (choice === 'role_mappings') {
    session.step = { kind: 'role_mappings' };
    await interaction.editReply(await buildRoleMappingsView(nonce, guildId));
    return;
  }
  if (choice === 'verified_role') {
    session.step = { kind: 'verified_role' };
    await interaction.editReply(buildVerifiedRolePickView(nonce, settings));
    return;
  }
  if (choice === 'unverified_role') {
    session.step = { kind: 'unverified_role' };
    await interaction.editReply(buildUnverifiedRolePickView(nonce, settings));
    return;
  }
  if (choice === 'announcement_channel') {
    session.step = { kind: 'announcement_channel' };
    await interaction.editReply(
      buildChannelPickView(
        nonce,
        'Announcement channel',
        mdParagraphs(
          mdLabelLines([`Current: ${channelValue(settings.announcementChannelId)}.`]),
          'Select a text channel for BrawlHub announcements, or clear it.',
        ),
        'announcement_select',
        'announcement_clear',
        backTo('channels'),
      ),
    );
    return;
  }
  if (choice === 'overview_channel') {
    session.step = { kind: 'overview_channel' };
    await interaction.editReply(
      buildChannelPickView(
        nonce,
        'Overview channel',
        mdParagraphs(
          mdLabelLines([`Current: ${channelValue(settings.overviewChannelId)}.`]),
          'Select the channel that receives the auto-updating club overview, or clear it.',
        ),
        'overview_select',
        'overview_clear',
        backTo('channels'),
      ),
    );
    return;
  }
  if (choice === 'daily_report' || choice === 'weekly_report' || choice === 'monthly_report') {
    const reportType = choice.slice(0, choice.indexOf('_')) as ReportType;
    const field = reportField(reportType);
    session.step = { kind: 'report_channel', reportType };
    await interaction.editReply(
      buildChannelPickView(
        nonce,
        `${reportType[0]!.toUpperCase()}${reportType.slice(1)} report channel`,
        mdParagraphs(
          mdLabelLines([`Current: ${channelValue(currentValue(settings, field))}.`]),
          `Select the channel that receives the ${reportType} club report, or clear it to use the overview channel.`,
        ),
        `report_select:${reportType}`,
        `report_clear:${reportType}`,
        backTo('channels'),
      ),
    );
    return;
  }
  if (choice === 'inactivity_channel') {
    const inactivity = await readInactivitySettings(guildId);
    session.step = { kind: 'inactivity_channel' };
    await interaction.editReply(
      buildChannelPickView(
        nonce,
        'Inactivity digest channel',
        mdParagraphs(
          mdLabelLines([`Current: ${channelValue(inactivity.channelId)}.`]),
          'Select where the inactivity digest is posted, or clear it to fall back to the overview channel.',
        ),
        'inactivity_channel_select',
        'inactivity_channel_clear',
        backTo('channels'),
      ),
    );
    return;
  }
  if (choice === 'verification_channel') {
    session.step = { kind: 'verification_channel' };
    await interaction.editReply(
      buildChannelPickView(
        nonce,
        'Verification channel',
        mdParagraphs(
          mdLabelLines([`Current: ${channelValue(settings.verificationChannelId)}.`]),
          'Select the channel where the verification message is posted, or clear it.',
        ),
        'verification_channel_select',
        'verification_channel_clear',
        backTo('verification'),
      ),
    );
    return;
  }
  if (choice === 'verification_log_channel') {
    session.step = { kind: 'verification_log_channel' };
    await interaction.editReply(
      buildChannelPickView(
        nonce,
        'Verification log channel',
        mdParagraphs(
          mdLabelLines([`Current: ${channelValue(settings.verificationLogChannelId)}.`]),
          'Select a text channel for verification notices, or clear it.',
        ),
        'verification_log_select',
        'verification_log_clear',
        backTo('verification'),
      ),
    );
    return;
  }
  if (choice === 'ranked_roles') {
    session.step = { kind: 'ranked_roles' };
    await interaction.editReply(await buildRankedRolesView(nonce, guildId));
    return;
  }
  if (choice === 'club_roles') {
    session.step = { kind: 'club_roles' };
    await interaction.editReply(await buildClubRolesView(nonce, guildId));
    return;
  }
  if (choice === 'auto_roles') {
    session.step = { kind: 'auto_roles' };
    await interaction.editReply(await buildAutoRolesView(nonce, guildId));
    return;
  }
  if (choice === 'overview_fields') {
    session.step = { kind: 'overview_fields' };
    await interaction.editReply(await buildOverviewFieldsView(nonce, guildId));
    return;
  }
  if (choice === 'inactivity_days') {
    session.step = { kind: 'inactivity_days' };
    await interaction.editReply(await buildInactivityView(nonce, guildId));
    return;
  }
  if (choice === 'nickname_sync') {
    session.step = { kind: 'nickname_sync' };
    await interaction.editReply(await buildNicknameSyncView(nonce, guildId));
    return;
  }
  if (choice === 'nickname_prefix') {
    session.step = { kind: 'nickname_prefix' };
    await interaction.editReply(await buildNicknamePrefixView(nonce, guildId));
    return;
  }
  if (choice === 'club_prefixes') {
    session.step = { kind: 'club_prefix_pick' };
    await interaction.editReply(await buildClubPrefixPickView(nonce, guildId));
    return;
  }

  session.step = { kind: 'root' };
  await interaction.editReply(await buildSetupRoot(nonce, guildId));
}

function updatedSettingsResponse(
  nonce: string,
  updated: Awaited<ReturnType<typeof updateGuildSettings>>,
  fields: readonly string[],
  backAction: string,
) {
  const back = new ButtonBuilder()
    .setCustomId(setupCustomId(nonce, backAction))
    .setLabel('Back')
    .setStyle(ButtonStyle.Secondary);
  return {
    embeds: [buildSettingsUpdatedEmbed(updated, fields)],
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(back)],
    allowedMentions: { parse: [] as const },
  };
}

async function startChange(
  interaction: ChatInputCommandInteraction,
  field: GuildSettingsField,
  value: string | null,
): Promise<void> {
  const guildId = requireGuildId(interaction);
  if (!interaction.deferred && !interaction.replied) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  }
  const actor = await requireGlobalPermission(interaction.user.id, 'clubs:write', await permissionContext(interaction));
  const settings = await loadGuildSettings(guildId);

  const nonce = pendingChanges.create(
    interaction.user.id,
    {
      actor,
      guildId,
      field,
      value,
      label: FIELD_LABELS[field],
    },
    guildId,
  );

  const confirmation = new EmbedBuilder()
    .setColor(EMBED_COLORS.warning)
    .setTitle('Confirm guild settings change')
    .addFields(
      { name: 'Guild', value: `\`${guildId}\`` },
      { name: 'Setting', value: FIELD_LABELS[field] },
      { name: 'New value', value: displayValue(field, value) },
      { name: 'Current value', value: displayValue(field, currentValue(settings, field)) },
    );

  await interaction.editReply({
    embeds: [confirmation],
    components: [buildConfirmationRow(COMMAND_NAME, nonce)],
    allowedMentions: { parse: [] },
  });
}

export async function handleSettings(interaction: ChatInputCommandInteraction): Promise<void> {
  try {
    const subcommand = interaction.options.getSubcommand(false);
    if (subcommand === 'view') {
      const guildId = requireGuildId(interaction);
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await requireGlobalPermission(interaction.user.id, 'clubs:write', await permissionContext(interaction));
      const [settings, mappings, extras] = await Promise.all([
        loadGuildSettings(guildId),
        listGuildRoleMappings(guildId),
        loadSetupExtras(guildId),
      ]);
      await interaction.editReply({
        embeds: [buildSettingsViewEmbed(settings, mappings, extras)],
        allowedMentions: { parse: [] },
      });
      return;
    }

    if (subcommand === 'setup') {
      const guildId = requireGuildId(interaction);
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await requireGlobalPermission(interaction.user.id, 'clubs:write', await permissionContext(interaction));
      const nonce = createSetupSession(interaction.user.id, guildId);
      await interaction.editReply({
        ...(await buildSetupRoot(nonce, guildId)),
      });
      return;
    }

    if (subcommand === 'roles-view') {
      const guildId = requireGuildId(interaction);
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await requireGlobalPermission(interaction.user.id, 'clubs:write', await permissionContext(interaction));
      const mappings = await listGuildRoleMappings(guildId);
      await interaction.editReply({
        embeds: [buildRoleMappingsEmbed(guildId, mappings)],
        allowedMentions: { parse: [] },
      });
      return;
    }

    if (subcommand === 'set-role-mapping') {
      const guildId = requireGuildId(interaction);
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const actor = await requireGlobalPermission(interaction.user.id, 'clubs:write', await permissionContext(interaction));
      const discordRole = interaction.options.getRole('discord_role', true);
      const brawlhubRole = interaction.options.getString('brawlhub_role', true) as Role;
      const mappings = await setGuildRoleMapping({
        actor,
        guildId,
        discordRoleId: discordRole.id,
        brawlhubRole,
      });
      await interaction.editReply({
        embeds: [buildRoleMappingsEmbed(guildId, mappings, `Mapped <@&${discordRole.id}> to **${brawlhubRole}**.`)],
        allowedMentions: { parse: [] },
      });
      return;
    }

    if (subcommand === 'clear-role-mapping') {
      const guildId = requireGuildId(interaction);
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const actor = await requireGlobalPermission(interaction.user.id, 'clubs:write', await permissionContext(interaction));
      const discordRole = interaction.options.getRole('discord_role', true);
      const mappings = await clearGuildRoleMapping({ actor, guildId, discordRoleId: discordRole.id });
      await interaction.editReply({
        embeds: [buildRoleMappingsEmbed(guildId, mappings, `Removed mapping for <@&${discordRole.id}>.`)],
        allowedMentions: { parse: [] },
      });
      return;
    }

    if (subcommand === 'set-announcement-channel') {
      await startChange(interaction, 'announcementChannelId', interaction.options.getChannel('channel', true).id);
      return;
    }
    if (subcommand === 'clear-announcement-channel') {
      await startChange(interaction, 'announcementChannelId', null);
      return;
    }
    if (subcommand === 'set-overview-channel') {
      await startChange(interaction, 'overviewChannelId', interaction.options.getChannel('channel', true).id);
      return;
    }
    if (subcommand === 'clear-overview-channel') {
      await startChange(interaction, 'overviewChannelId', null);
      return;
    }
    if (subcommand === 'set-verified-role') {
      await startChange(interaction, 'verifiedRoleId', interaction.options.getRole('role', true).id);
      return;
    }
    if (subcommand === 'clear-verified-role') {
      await startChange(interaction, 'verifiedRoleId', null);
      return;
    }
    if (subcommand === 'set-unverified-role') {
      await startChange(interaction, 'unverifiedRoleId', interaction.options.getRole('role', true).id);
      return;
    }
    if (subcommand === 'clear-unverified-role') {
      await startChange(interaction, 'unverifiedRoleId', null);
      return;
    }
    if (subcommand === 'set-verification-log-channel') {
      await startChange(interaction, 'verificationLogChannelId', interaction.options.getChannel('channel', true).id);
      return;
    }
    if (subcommand === 'clear-verification-log-channel') {
      await startChange(interaction, 'verificationLogChannelId', null);
      return;
    }
    if (subcommand === 'set-report-channel') {
      await startChange(
        interaction,
        reportField(interaction.options.getString('report_type', true)),
        interaction.options.getChannel('channel', true).id,
      );
      return;
    }
    if (subcommand === 'clear-report-channel') {
      await startChange(
        interaction,
        reportField(interaction.options.getString('report_type', true)),
        null,
      );
      return;
    }

    await interaction.reply({ content: 'Choose a settings subcommand.', flags: MessageFlags.Ephemeral });
  } catch (error) {
    if (error instanceof AdminServiceError && error.code === 'forbidden') {
      const message = FORBIDDEN_MESSAGE;
      try {
        if (interaction.deferred) {
          await interaction.editReply({ content: message, embeds: [], components: [] });
        } else if (interaction.replied) {
          await interaction.followUp({ content: message, flags: MessageFlags.Ephemeral });
        } else {
          await interaction.reply({ content: message, flags: MessageFlags.Ephemeral });
        }
      } catch (replyError) {
        if (!isIgnorableInteractionError(replyError)) throw replyError;
      }
      return;
    }
    await replyAdminError(interaction, error);
  }
}

async function handleSettingsConfirmation(interaction: CommandComponentInteraction): Promise<boolean> {
  const action = parseConfirmationCustomId(interaction.customId, COMMAND_NAME);
  if (action === null) return false;

  await interaction.deferUpdate();
  const pending = await pendingChanges.take(action.nonce, interaction.user.id, interaction.guildId);

  if (action.kind === 'cancel') {
    await interaction.editReply({ content: 'Guild settings change cancelled.', embeds: [], components: [] });
    return true;
  }

  await requireGlobalPermission(interaction.user.id, 'clubs:write', await permissionContext(interaction));
  const freshSettings = await loadGuildSettings(pending.guildId);
  const changedFields = currentValue(freshSettings, pending.field) === pending.value ? [] : [pending.field];

  const updated = await updateGuildSettings({
    actor: pending.actor,
    guildId: pending.guildId,
    field: pending.field,
    value: pending.value,
  });

  let overviewNotice: string | undefined;
  if (pending.field === 'overviewChannelId' && updated.overviewChannelId !== null) {
    try {
      const outcome = await refreshOverviewNow(updated.guildId, {
        label: interaction.guild?.name ?? null,
        iconUrl: interaction.guild?.iconURL() ?? null,
      });
      overviewNotice = outcome.posted
        ? `Club overview posted to <#${updated.overviewChannelId}>.`
        : 'Club overview could not be posted right now; it will retry on the next refresh.';
    } catch (error) {
      logger.warn('Could not post club overview immediately after configuration', {
        guildId: updated.guildId,
        error: error instanceof Error ? error.message : 'unknown error',
      });
      overviewNotice = 'Club overview will be posted on the next refresh.';
    }
  }

  await interaction.editReply({
    ...(overviewNotice === undefined ? {} : { content: overviewNotice }),
    embeds: [buildSettingsUpdatedEmbed(updated, changedFields)],
    components: [],
    allowedMentions: { parse: [] },
  });
  return true;
}

async function handleSetupInteraction(interaction: CommandComponentInteraction): Promise<boolean> {
  const parsed = parseSetupCustomId(interaction.customId);
  if (parsed === null) return false;

  const session = getSetupSession(parsed.nonce, interaction.user.id);
  if (session === null) {
    try {
      if (interaction.deferred || interaction.replied) {
        await interaction.followUp({ content: 'This setup session has expired. Run `/settings setup` again.', flags: MessageFlags.Ephemeral });
      } else {
        await interaction.reply({ content: 'This setup session has expired. Run `/settings setup` again.', flags: MessageFlags.Ephemeral });
      }
    } catch (error) {
      if (!isIgnorableInteractionError(error)) throw error;
    }
    return true;
  }

  const guildId = session.guildId;
  const { action } = parsed;

  // Modals cannot be shown after deferUpdate, so handle the entry button first.
  if (action.startsWith('club_prefix_set:')) {
    const clubId = action.slice('club_prefix_set:'.length);
    await requireGlobalPermission(interaction.user.id, 'clubs:write', await permissionContext(interaction));
    const current = await loadClubNicknamePrefix(guildId, clubId);
    await interaction.showModal(buildClubPrefixModal(parsed.nonce, clubId, current));
    return true;
  }

  await interaction.deferUpdate();
  const actor = await requireGlobalPermission(interaction.user.id, 'clubs:write', await permissionContext(interaction));

  if (action === 'back') {
    session.step = { kind: 'root' };
    await interaction.editReply(await buildSetupRoot(parsed.nonce, guildId));
    return true;
  }

  if (action === 'menu' && interaction.isStringSelectMenu()) {
    const choice = interaction.values[0] ?? '';
    if (choice === 'close') {
      setupSessions.delete(parsed.nonce);
      await interaction.editReply({ content: 'Setup menu closed.', embeds: [], components: [] });
      return true;
    }
    if (choice === 'view') {
      const [settings, mappings, extras] = await Promise.all([
        loadGuildSettings(guildId),
        listGuildRoleMappings(guildId),
        loadSetupExtras(guildId),
      ]);
      const back = new ButtonBuilder().setCustomId(setupCustomId(parsed.nonce, 'back')).setLabel('Back').setStyle(ButtonStyle.Secondary);
      await interaction.editReply({
        embeds: [buildSettingsViewEmbed(settings, mappings, extras)],
        components: [new ActionRowBuilder<ButtonBuilder>().addComponents(back)],
        allowedMentions: { parse: [] },
      });
      return true;
    }
    if (choice.startsWith('group_')) {
      const group = choice.slice('group_'.length) as SetupGroup;
      if (group === 'features') {
        session.step = { kind: 'group', group: 'features' };
        await interaction.editReply(await buildFeaturesView(parsed.nonce, guildId));
        return true;
      }
      if (group in SETUP_GROUPS) {
        session.step = { kind: 'group', group: group as Exclude<SetupGroup, 'features'> };
        await interaction.editReply(
          buildGroupView(parsed.nonce, group as Exclude<SetupGroup, 'features'>),
        );
        return true;
      }
    }
    if (choice === 'back') {
      session.step = { kind: 'root' };
      await interaction.editReply(await buildSetupRoot(parsed.nonce, guildId));
      return true;
    }
    await openSetupGroupChoice(interaction, session, parsed.nonce, guildId, choice);
    return true;
  }

  if (action.startsWith('group_menu:') && interaction.isStringSelectMenu()) {
    const group = action.slice('group_menu:'.length) as SetupGroup;
    if (group === 'features') {
      session.step = { kind: 'group', group: 'features' };
      await interaction.editReply(await buildFeaturesView(parsed.nonce, guildId));
      return true;
    }
    if (group in SETUP_GROUPS) {
      session.step = { kind: 'group', group: group as Exclude<SetupGroup, 'features'> };
      const choice = interaction.values[0] ?? '';
      await openSetupGroupChoice(interaction, session, parsed.nonce, guildId, choice);
      return true;
    }
  }

  if (action.startsWith('group_back:')) {
    const group = action.slice('group_back:'.length) as SetupGroup;
    if (group === 'features') {
      session.step = { kind: 'group', group: 'features' };
      await interaction.editReply(await buildFeaturesView(parsed.nonce, guildId));
      return true;
    }
    if (group in SETUP_GROUPS) {
      session.step = { kind: 'group', group: group as Exclude<SetupGroup, 'features'> };
      await interaction.editReply(
        buildGroupView(parsed.nonce, group as Exclude<SetupGroup, 'features'>),
      );
      return true;
    }
  }

  if (action === 'features_menu' && interaction.isStringSelectMenu()) {
    const choice = interaction.values[0] ?? '';
    if (choice === 'back') {
      session.step = { kind: 'root' };
      await interaction.editReply(await buildSetupRoot(parsed.nonce, guildId));
      return true;
    }
    if (choice === 'all:on' || choice === 'all:off') {
      const enabled = choice === 'all:on';
      await setAllGuildFeatureFlags({ guildId, enabled, actor });
      await interaction.editReply({
        content: enabled
          ? `Enabled all ${FEATURE_FLAGS.length} modules for this server.`
          : `Disabled all ${FEATURE_FLAGS.length} modules for this server.`,
        ...(await buildFeaturesView(parsed.nonce, guildId)),
      });
      return true;
    }
    const [mode, featureId] = choice.split(':', 2);
    if ((mode === 'on' || mode === 'off') && featureId && isFeatureFlagId(featureId)) {
      await setGuildFeatureFlag({
        guildId,
        feature: featureId as FeatureFlagId,
        enabled: mode === 'on',
        actor,
      });
      await interaction.editReply(await buildFeaturesView(parsed.nonce, guildId));
      return true;
    }
  }

  if (action === 'roles_action' && interaction.isStringSelectMenu()) {
    const choice = interaction.values[0];
    if (choice === 'back') {
      session.step = { kind: 'root' };
      await interaction.editReply(await buildSetupRoot(parsed.nonce, guildId));
      return true;
    }
    if (choice === 'add') {
      session.step = { kind: 'role_add_pick_discord' };
      const select = new RoleSelectMenuBuilder()
        .setCustomId(setupCustomId(parsed.nonce, 'role_add_discord'))
        .setPlaceholder('Select the Discord role to map…');
      const back = new ButtonBuilder().setCustomId(setupCustomId(parsed.nonce, 'roles_back')).setLabel('Back').setStyle(ButtonStyle.Secondary);
      await interaction.editReply({
        embeds: [new EmbedBuilder().setColor(EMBED_COLORS.neutral).setTitle('Add/update role mapping').setDescription(`Select the Discord role (e.g. ${mdCode('Club Leaders')}) you want to grant BrawlHub permissions to in this server.`)],
        components: [
          new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(select),
          new ActionRowBuilder<ButtonBuilder>().addComponents(back),
        ],
      });
      return true;
    }
    if (choice === 'remove') {
      const mappings = await listGuildRoleMappings(guildId);
      if (mappings.length === 0) {
        session.step = { kind: 'role_mappings' };
        await interaction.editReply(await buildRoleMappingsView(parsed.nonce, guildId, 'No mappings to remove.'));
        return true;
      }
      session.step = { kind: 'role_remove_pick' };
      const options = mappings.slice(0, 25).map((m) => ({
        label: m.label.slice(0, 100),
        value: m.discordRoleId,
        description: `Remove mapping for role ID ${m.discordRoleId}`.slice(0, 100),
      }));
      const select = new StringSelectMenuBuilder()
        .setCustomId(setupCustomId(parsed.nonce, 'role_remove_select'))
        .setPlaceholder('Select a mapping to remove…')
        .addOptions(options);
      const back = new ButtonBuilder().setCustomId(setupCustomId(parsed.nonce, 'roles_back')).setLabel('Back').setStyle(ButtonStyle.Secondary);
      await interaction.editReply({
        embeds: [buildRoleMappingsEmbed(guildId, mappings, 'Select the Discord role mapping to remove.')],
        components: [
          new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select),
          new ActionRowBuilder<ButtonBuilder>().addComponents(back),
        ],
      });
      return true;
    }
  }

  if (action === 'roles_back') {
    session.step = { kind: 'role_mappings' };
    await interaction.editReply(await buildRoleMappingsView(parsed.nonce, guildId));
    return true;
  }

  if (action === 'role_add_discord' && interaction.isRoleSelectMenu()) {
    const discordRoleId = interaction.values[0];
    if (!discordRoleId) return true;
    session.step = { kind: 'role_add_pick_brawlhub', discordRoleId };
    const select = new StringSelectMenuBuilder()
      .setCustomId(setupCustomId(parsed.nonce, 'role_add_brawlhub'))
      .setPlaceholder('Choose the BrawlHub role to grant…')
      .addOptions(
        { label: 'Owner (full access)', value: 'owner', description: 'Full BrawlHub permissions in this server' },
        { label: 'Admin', value: 'admin', description: 'Manage clubs/sync/settings (no audit/staff grant)' },
        { label: 'Staff', value: 'staff', description: 'Verify members, notifications' },
        { label: 'Member', value: 'member', description: 'Read-only BrawlHub access' },
      );
    const back = new ButtonBuilder().setCustomId(setupCustomId(parsed.nonce, 'roles_back')).setLabel('Back').setStyle(ButtonStyle.Secondary);
    await interaction.editReply({
      embeds: [new EmbedBuilder().setColor(EMBED_COLORS.neutral).setTitle('Choose BrawlHub role').setDescription(
        mdParagraphs(
          mdLabelLines([`Selected Discord role: <@&${discordRoleId}>.`]),
          'Choose which BrawlHub role/permission level it should grant in this server.',
        ),
      )],
      components: [
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select),
        new ActionRowBuilder<ButtonBuilder>().addComponents(back),
      ],
    });
    return true;
  }

  if (action === 'role_add_brawlhub' && interaction.isStringSelectMenu() && session.step.kind === 'role_add_pick_brawlhub') {
    const brawlhubRole = interaction.values[0] as Role;
    const discordRoleId = session.step.discordRoleId;
    const mappings = await setGuildRoleMapping({ actor, guildId, discordRoleId, brawlhubRole });
    session.step = { kind: 'role_mappings' };
    await interaction.editReply(await buildRoleMappingsView(parsed.nonce, guildId, `Mapped <@&${discordRoleId}> to **${brawlhubRole}**.`));
    return true;
  }

  if (action === 'role_remove_select' && interaction.isStringSelectMenu()) {
    const discordRoleId = interaction.values[0];
    if (!discordRoleId) return true;
    const mappings = await clearGuildRoleMapping({ actor, guildId, discordRoleId });
    session.step = { kind: 'role_mappings' };
    await interaction.editReply(await buildRoleMappingsView(parsed.nonce, guildId, `Removed mapping for <@&${discordRoleId}>.`));
    return true;
  }

  if (action === 'announcement_select' && interaction.isChannelSelectMenu()) {
    const channelId = interaction.values[0];
    if (!channelId) return true;
    const updated = await updateGuildSettings({ actor, guildId, field: 'announcementChannelId', value: channelId });
    const back = new ButtonBuilder().setCustomId(setupCustomId(parsed.nonce, 'back')).setLabel('Back to setup').setStyle(ButtonStyle.Secondary);
    await interaction.editReply({ embeds: [buildSettingsUpdatedEmbed(updated, ['announcementChannelId'])], components: [new ActionRowBuilder<ButtonBuilder>().addComponents(back)], allowedMentions: { parse: [] } });
    return true;
  }
  if (action === 'announcement_clear' && interaction.isButton()) {
    const updated = await updateGuildSettings({ actor, guildId, field: 'announcementChannelId', value: null });
    const back = new ButtonBuilder().setCustomId(setupCustomId(parsed.nonce, 'back')).setLabel('Back to setup').setStyle(ButtonStyle.Secondary);
    await interaction.editReply({ embeds: [buildSettingsUpdatedEmbed(updated, ['announcementChannelId'])], components: [new ActionRowBuilder<ButtonBuilder>().addComponents(back)], allowedMentions: { parse: [] } });
    return true;
  }

  if (action === 'verified_role_select' && interaction.isRoleSelectMenu()) {
    const roleId = interaction.values[0];
    if (!roleId) return true;
    const updated = await updateGuildSettings({ actor, guildId, field: 'verifiedRoleId', value: roleId });
    const back = new ButtonBuilder().setCustomId(setupCustomId(parsed.nonce, 'back')).setLabel('Back to setup').setStyle(ButtonStyle.Secondary);
    await interaction.editReply({ embeds: [buildSettingsUpdatedEmbed(updated, ['verifiedRoleId'])], components: [new ActionRowBuilder<ButtonBuilder>().addComponents(back)], allowedMentions: { parse: [] } });
    return true;
  }
  if (action === 'verified_role_clear' && interaction.isButton()) {
    const updated = await updateGuildSettings({ actor, guildId, field: 'verifiedRoleId', value: null });
    const back = new ButtonBuilder().setCustomId(setupCustomId(parsed.nonce, 'back')).setLabel('Back to setup').setStyle(ButtonStyle.Secondary);
    await interaction.editReply({ embeds: [buildSettingsUpdatedEmbed(updated, ['verifiedRoleId'])], components: [new ActionRowBuilder<ButtonBuilder>().addComponents(back)], allowedMentions: { parse: [] } });
    return true;
  }

  if (action === 'unverified_role_select' && interaction.isRoleSelectMenu()) {
    const roleId = interaction.values[0];
    if (!roleId) return true;
    const updated = await updateGuildSettings({ actor, guildId, field: 'unverifiedRoleId', value: roleId });
    const back = new ButtonBuilder().setCustomId(setupCustomId(parsed.nonce, 'back')).setLabel('Back to setup').setStyle(ButtonStyle.Secondary);
    await interaction.editReply({ embeds: [buildSettingsUpdatedEmbed(updated, ['unverifiedRoleId'])], components: [new ActionRowBuilder<ButtonBuilder>().addComponents(back)], allowedMentions: { parse: [] } });
    return true;
  }
  if (action === 'unverified_role_clear' && interaction.isButton()) {
    const updated = await updateGuildSettings({ actor, guildId, field: 'unverifiedRoleId', value: null });
    const back = new ButtonBuilder().setCustomId(setupCustomId(parsed.nonce, 'back')).setLabel('Back to setup').setStyle(ButtonStyle.Secondary);
    await interaction.editReply({ embeds: [buildSettingsUpdatedEmbed(updated, ['unverifiedRoleId'])], components: [new ActionRowBuilder<ButtonBuilder>().addComponents(back)], allowedMentions: { parse: [] } });
    return true;
  }

  if (action === 'verification_log_select' && interaction.isChannelSelectMenu()) {
    const channelId = interaction.values[0];
    if (!channelId) return true;
    const updated = await updateGuildSettings({ actor, guildId, field: 'verificationLogChannelId', value: channelId });
    const back = new ButtonBuilder().setCustomId(setupCustomId(parsed.nonce, 'back')).setLabel('Back to setup').setStyle(ButtonStyle.Secondary);
    await interaction.editReply({ embeds: [buildSettingsUpdatedEmbed(updated, ['verificationLogChannelId'])], components: [new ActionRowBuilder<ButtonBuilder>().addComponents(back)], allowedMentions: { parse: [] } });
    return true;
  }
  if (action === 'verification_log_clear' && interaction.isButton()) {
    const updated = await updateGuildSettings({ actor, guildId, field: 'verificationLogChannelId', value: null });
    const back = new ButtonBuilder().setCustomId(setupCustomId(parsed.nonce, 'back')).setLabel('Back to setup').setStyle(ButtonStyle.Secondary);
    await interaction.editReply({ embeds: [buildSettingsUpdatedEmbed(updated, ['verificationLogChannelId'])], components: [new ActionRowBuilder<ButtonBuilder>().addComponents(back)], allowedMentions: { parse: [] } });
    return true;
  }

  if (action === 'overview_select' && interaction.isChannelSelectMenu()) {
    const channelId = interaction.values[0];
    if (!channelId) return true;
    const updated = await updateGuildSettings({ actor, guildId, field: 'overviewChannelId', value: channelId });
    await interaction.editReply(
      updatedSettingsResponse(parsed.nonce, updated, ['overviewChannelId'], 'group_back:channels'),
    );
    return true;
  }
  if (action === 'overview_clear' && interaction.isButton()) {
    const updated = await updateGuildSettings({ actor, guildId, field: 'overviewChannelId', value: null });
    await interaction.editReply(
      updatedSettingsResponse(parsed.nonce, updated, ['overviewChannelId'], 'group_back:channels'),
    );
    return true;
  }

  if (action.startsWith('report_select:') && interaction.isChannelSelectMenu()) {
    const reportType = action.slice('report_select:'.length);
    const field = reportField(reportType);
    const channelId = interaction.values[0];
    if (!channelId) return true;
    const updated = await updateGuildSettings({ actor, guildId, field, value: channelId });
    await interaction.editReply(updatedSettingsResponse(parsed.nonce, updated, [field], 'group_back:channels'));
    return true;
  }
  if (action.startsWith('report_clear:') && interaction.isButton()) {
    const reportType = action.slice('report_clear:'.length);
    const field = reportField(reportType);
    const updated = await updateGuildSettings({ actor, guildId, field, value: null });
    await interaction.editReply(updatedSettingsResponse(parsed.nonce, updated, [field], 'group_back:channels'));
    return true;
  }

  if (action === 'inactivity_channel_select' && interaction.isChannelSelectMenu()) {
    const channelId = interaction.values[0];
    if (!channelId) return true;
    const current = await readInactivitySettings(guildId);
    await updateInactivitySettings({ guildId, days: current.days, channelId, actor });
    await interaction.editReply(await buildInactivityView(parsed.nonce, guildId));
    return true;
  }
  if (action === 'inactivity_channel_clear' && interaction.isButton()) {
    const current = await readInactivitySettings(guildId);
    await updateInactivitySettings({ guildId, days: current.days, channelId: null, actor });
    await interaction.editReply(await buildInactivityView(parsed.nonce, guildId));
    return true;
  }

  if (action === 'verification_channel_select' && interaction.isChannelSelectMenu()) {
    const channelId = interaction.values[0];
    if (!channelId) return true;
    const updated = await updateGuildSettings({ actor, guildId, field: 'verificationChannelId', value: channelId });
    await interaction.editReply(
      updatedSettingsResponse(parsed.nonce, updated, ['verificationChannelId'], 'group_back:verification'),
    );
    return true;
  }
  if (action === 'verification_channel_clear' && interaction.isButton()) {
    const updated = await updateGuildSettings({ actor, guildId, field: 'verificationChannelId', value: null });
    await interaction.editReply(
      updatedSettingsResponse(parsed.nonce, updated, ['verificationChannelId'], 'group_back:verification'),
    );
    return true;
  }

  if (action === 'nickname_sync_enable' && interaction.isButton()) {
    await saveGuildNicknameSettings({ guildId, actor, enabled: true });
    await interaction.editReply(await buildNicknameSyncView(parsed.nonce, guildId));
    return true;
  }
  if (action === 'nickname_sync_disable' && interaction.isButton()) {
    await saveGuildNicknameSettings({ guildId, actor, enabled: false });
    await interaction.editReply(await buildNicknameSyncView(parsed.nonce, guildId));
    return true;
  }

  if (action === 'club_prefix_select' && interaction.isStringSelectMenu()) {
    const clubId = interaction.values[0];
    if (!clubId) return true;
    session.step = { kind: 'club_prefix_edit', clubId };
    await interaction.editReply(await buildClubPrefixEditView(parsed.nonce, guildId, clubId));
    return true;
  }
  if (action === 'club_prefix_list' && interaction.isButton()) {
    session.step = { kind: 'club_prefix_pick' };
    await interaction.editReply(await buildClubPrefixPickView(parsed.nonce, guildId));
    return true;
  }
  if (action.startsWith('club_prefix_clear:') && interaction.isButton()) {
    const clubId = action.slice('club_prefix_clear:'.length);
    await saveClubNicknamePrefix({ guildId, clubId, prefix: null, actor });
    await refreshClubNicknamesForSettings(interaction, guildId, clubId);
    session.step = { kind: 'club_prefix_edit', clubId };
    await interaction.editReply(await buildClubPrefixEditView(parsed.nonce, guildId, clubId));
    return true;
  }

  // Fallback: unknown action, return to root
  session.step = { kind: 'root' };
  await interaction.editReply(await buildSetupRoot(parsed.nonce, guildId));
  return true;
}

/** Refresh one club's managed nicknames without failing the settings action. */
async function refreshClubNicknamesForSettings(
  interaction: CommandComponentInteraction | ModalSubmitInteraction,
  guildId: string,
  clubId: string,
): Promise<void> {
  try {
    const summary = await refreshNicknamesForClub(interaction.client, guildId, clubId);
    logger.info('Refreshed nicknames after club prefix change', {
      guildId,
      clubId,
      members: summary.members,
      updated: summary.updated,
      failures: summary.failures,
    });
  } catch (error) {
    logger.warn('Could not refresh nicknames after club prefix change', {
      guildId,
      clubId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Modal handler for the per-club nickname prefix step. The modal id carries the
 * setup nonce and club id, so the normal permission checks and session TTL apply.
 */
export async function handleSettingsModal(interaction: ModalSubmitInteraction): Promise<boolean> {
  const match = /^settings:modal:([^:]+):club_prefix:(.+)$/.exec(interaction.customId);
  if (match === null) return false;
  const nonce = match[1]!;
  const clubId = match[2]!;
  const session = getSetupSession(nonce, interaction.user.id);
  if (session === null) {
    await interaction.reply({
      content: 'This setup session has expired. Run `/settings setup` again.',
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }
  if (interaction.guildId === null) {
    await interaction.reply({ content: NO_GUILD_MESSAGE, flags: MessageFlags.Ephemeral });
    return true;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const actor = await requireGlobalPermission(interaction.user.id, 'clubs:write', {
      guildId: interaction.guildId,
      memberPermissions: interaction.memberPermissions,
      memberRoleIds: getInteractionMemberRoleIds(interaction.member),
      isGuildOwner: interaction.guild?.ownerId === interaction.user.id,
      discordUsername: interaction.user.username,
    });
    const prefix = interaction.fields.getTextInputValue('prefix');
    await saveClubNicknamePrefix({ guildId: session.guildId, clubId, prefix, actor });
    await refreshClubNicknamesForSettings(interaction, session.guildId, clubId);
    await interaction.editReply(await buildClubPrefixEditView(nonce, session.guildId, clubId));
  } catch (error) {
    await replyAdminError(interaction, error);
  }
  return true;
}

export async function handleSettingsComponent(interaction: CommandComponentInteraction): Promise<void> {
  try {
    if (await handleSettingsConfirmation(interaction)) return;
    if (await handleSetupInteraction(interaction)) return;
  } catch (error) {
    await replyAdminError(interaction, error);
  }
}
