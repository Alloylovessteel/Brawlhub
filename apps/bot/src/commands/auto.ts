import { randomUUID } from 'node:crypto';
import { createLogger } from '@brawlhub/logging';
import { mdCode, mdList, mdParagraphs, mdSection } from '../discord/embed-format';
import { EMBED_COLORS } from '../discord/embed-style';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type Guild,
  type GuildBasedChannel,
} from 'discord.js';
import { replyAdminError } from '../admin/errors.js';
import { loadGuildSettings, requireGlobalPermission, updateGuildSettings } from '../admin/service.js';
import type { GuildSettingsView } from '../admin/types.js';
import type { CommandComponentInteraction } from '../discord/interactions.js';
import { getInteractionMemberRoleIds } from '../discord/permissions.js';
import {
  buildVerificationMessage,
  ensureVerifiedRole,
  setupGuildAutomation,
} from '../ranked-roles/service.js';
import { ensureUnverifiedRole, setupGuildAutoRoles } from '../role-automation/service.js';
import { ROLE_KINDS } from '../role-automation/tiers.js';

const logger = createLogger('bot/auto');
const EMBED_COLOR = EMBED_COLORS.success;
const SETUP_PREVIEW_TTL_MS = 5 * 60 * 1000;
const VERIFICATION_CHANNEL_NAME = 'bs-verify';
const VERIFICATION_LOG_CHANNEL_NAME = 'verifylog';

interface AutoSetupPreview {
  readonly guildId: string;
  readonly actorDiscordUserId: string;
  readonly verificationChannelId: string | null;
  readonly logChannelId: string | null;
  readonly expiresAt: number;
}

interface ChannelResolution {
  readonly id: string;
  readonly created: boolean;
  readonly name: string;
}

const setupPreviews = new Map<string, AutoSetupPreview>();

export const autoCommandData = new SlashCommandBuilder()
  .setName('auto')
  .setDescription('Set up BrawlHub automation for this server')
  .addSubcommand((subcommand) =>
    subcommand
      .setName('setup')
      .setDescription('Set up verification channels and auto roles (including Unverified)')
      .addChannelOption((option) =>
        option
          .setName('channel')
          .setDescription('Verification channel to reuse (defaults to bs-verify)')
          .addChannelTypes(ChannelType.GuildText)
          .setRequired(false),
      )
      .addChannelOption((option) =>
        option
          .setName('log-channel')
          .setDescription('Verification log channel to reuse (defaults to verifylog)')
          .addChannelTypes(ChannelType.GuildText)
          .setRequired(false),
      ),
  );

function permissionContext(interaction: ChatInputCommandInteraction | CommandComponentInteraction) {
  return {
    guildId: interaction.guildId,
    memberPermissions: interaction.memberPermissions,
    memberRoleIds: getInteractionMemberRoleIds(interaction.member),
    isGuildOwner: interaction.guild?.ownerId === interaction.user.id,
    discordUsername: interaction.user.username,
  };
}

/** Missing permissions are reported instead of attempting partial Discord writes. */
function missingSetupPermissions(guild: Guild): string[] {
  const permissions = guild.members?.me?.permissions ?? null;
  if (permissions === null || typeof permissions.has !== 'function') return [];
  const missing: string[] = [];
  if (!permissions.has(PermissionFlagsBits.ManageRoles)) missing.push('Manage Roles');
  if (!permissions.has(PermissionFlagsBits.ManageChannels)) missing.push('Manage Channels');
  return missing;
}

async function rolePlanLine(
  guild: Guild,
  configuredRoleId: string | null,
  name: string,
  emoji: string,
): Promise<string> {
  let cached = configuredRoleId === null ? undefined : guild.roles.cache.get(configuredRoleId);
  if (cached === undefined) {
    try {
      await guild.roles.fetch();
    } catch {
      // An unreadable role list is not proof that the role is absent.
    }
    cached = configuredRoleId === null ? undefined : guild.roles.cache.get(configuredRoleId);
  }
  if (cached !== undefined) return `${emoji} Reuse ${name}: <@&${cached.id}>`;
  return `🏷️ Create ${name}`;
}

async function channelPlanLine(
  guild: Guild,
  configuredChannelId: string | null,
  name: string,
  emoji: string,
): Promise<string> {
  const cached =
    configuredChannelId === null ? undefined : guild.channels.cache.get(configuredChannelId);
  if (cached !== undefined) return `${emoji} Reuse channel: <#${cached.id}> (${cached.name})`;
  const named = guild.channels.cache.find(
    (channel) => channel.type === ChannelType.GuildText && channel.name === name,
  );
  if (named !== undefined) return `${emoji} Reuse channel: <#${named.id}> (${named.name})`;
  return `${emoji} Create channel: ${mdCode(name)}`;
}

async function previewLines(
  guild: Guild,
  settings: GuildSettingsView,
): Promise<readonly string[]> {
  const verified = await rolePlanLine(guild, settings.verifiedRoleId, 'BrawlHub Verified', '✅');
  const unverified = await rolePlanLine(guild, settings.unverifiedRoleId, 'BrawlHub Unverified', '✅');
  const verification = await channelPlanLine(
    guild,
    settings.verificationChannelId,
    VERIFICATION_CHANNEL_NAME,
    '👥',
  );
  const log = await channelPlanLine(
    guild,
    settings.verificationLogChannelId,
    VERIFICATION_LOG_CHANNEL_NAME,
    '📝',
  );
  return [
    verified,
    unverified,
    verification,
    log,
    `ℹ️ Then ${mdCode('setupGuildAutomation')} and ${mdCode('setupGuildAutoRoles')} run for ${ROLE_KINDS.length} supported kinds.`,
  ];
}

async function resolveOrCreateTextChannel(
  guild: Guild,
  name: string,
  configuredChannelId: string | null,
  preferredChannelId: string | null,
): Promise<ChannelResolution> {
  const candidates = [...new Set([preferredChannelId, configuredChannelId].filter(
    (value): value is string => value !== null && value.trim() !== '',
  ))];
  for (const channelId of candidates) {
    let channel: GuildBasedChannel | null = null;
    try {
      channel = await guild.channels.fetch(channelId);
    } catch {
      channel = null;
    }
    if (
      channel !== null &&
      channel.guild.id === guild.id &&
      channel.type === ChannelType.GuildText
    ) {
      return { id: channel.id, created: false, name: channel.name };
    }
  }
  const named = guild.channels.cache.find(
    (channel) => channel.type === ChannelType.GuildText && channel.name === name,
  );
  if (named !== undefined) return { id: named.id, created: false, name: named.name };
  const created = await guild.channels.create({
    name,
    type: ChannelType.GuildText,
    reason: 'BrawlHub /auto setup verification channel',
  });
  return { id: created.id, created: true, name: created.name };
}

export async function handleAuto(interaction: ChatInputCommandInteraction): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (interaction.guild === null || interaction.guildId === null) {
    await interaction.editReply({ content: 'This command can only be used in a Discord server.' });
    return;
  }

  try {
    const actor = await requireGlobalPermission(
      interaction.user.id,
      'clubs:write',
      permissionContext(interaction),
    );
    const missing = missingSetupPermissions(interaction.guild);
    if (missing.length > 0) {
      await interaction.editReply({
        content: `❌ BrawlHub needs ${missing.join(' and ')} permission in this server before setup can run.`,
        allowedMentions: { parse: [] },
      });
      return;
    }

    const settings = await loadGuildSettings(interaction.guildId);
    const verificationChannelId =
      interaction.options.getChannel('channel')?.id ??
      settings.verificationChannelId ??
      interaction.channelId;
    const logChannelId =
      interaction.options.getChannel('log-channel')?.id ?? settings.verificationLogChannelId;
    const lines = await previewLines(interaction.guild, settings);
    const nonce = randomUUID();
    setupPreviews.set(nonce, {
      guildId: interaction.guildId,
      actorDiscordUserId: actor.discordUserId,
      verificationChannelId,
      logChannelId,
      expiresAt: Date.now() + SETUP_PREVIEW_TTL_MS,
    });

    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLOR)
          .setTitle('Confirm automation setup')
          .setDescription(mdSection('Planned changes', mdList([...lines])))
          .addFields({
            name: 'Verification',
            value: `<#${verificationChannelId}>${logChannelId === null ? '' : ` / <#${logChannelId}>`}`,
          }),
      ],
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`auto:confirm:${nonce}`)
            .setLabel('Confirm setup')
            .setStyle(ButtonStyle.Success),
          new ButtonBuilder()
            .setCustomId(`auto:cancel:${nonce}`)
            .setLabel('Cancel')
            .setStyle(ButtonStyle.Danger),
        ),
      ],
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    await replyAdminError(interaction, error);
  }
}

async function applyAutoSetup(
  interaction: ChatInputCommandInteraction | CommandComponentInteraction,
  preview: AutoSetupPreview,
): Promise<void> {
  const guild = interaction.guild;
  if (guild === null || interaction.guildId === null) return;
  const actor = await requireGlobalPermission(
    interaction.user.id,
    'clubs:write',
    permissionContext(interaction),
  );
  const missing = missingSetupPermissions(guild);
  if (missing.length > 0) {
    await interaction.editReply({
      content: `❌ BrawlHub still needs ${missing.join(' and ')} permission; no changes were made.`,
      allowedMentions: { parse: [] },
    });
    return;
  }

  const settings = await loadGuildSettings(interaction.guildId);
  const verifiedRoleId = await ensureVerifiedRole(guild, settings.verifiedRoleId);
  const unverifiedRoleId = await ensureUnverifiedRole(guild, settings.unverifiedRoleId);
  const verification = await resolveOrCreateTextChannel(
    guild,
    VERIFICATION_CHANNEL_NAME,
    settings.verificationChannelId,
    preview.verificationChannelId,
  );
  const log = await resolveOrCreateTextChannel(
    guild,
    VERIFICATION_LOG_CHANNEL_NAME,
    settings.verificationLogChannelId,
    preview.logChannelId,
  );

  // setupGuildAutomation owns guild_settings.verification_channel_id; these
  // settings are the ones exposed through GuildSettingsField.
  for (const update of [
    { field: 'verificationLogChannelId', value: log.id },
    { field: 'verifiedRoleId', value: verifiedRoleId },
    { field: 'unverifiedRoleId', value: unverifiedRoleId },
  ] as const) {
    await updateGuildSettings({
      actor,
      guildId: interaction.guildId,
      field: update.field,
      value: update.value,
    });
  }

  const state = await setupGuildAutomation(guild, actor, verification.id);
  const roleSummary = await setupGuildAutoRoles(guild, actor, verification.id);
  const kinds = ROLE_KINDS.map((entry) => entry.label).join(', ');
  logger.info('Confirmed automation setup finished', {
    guildId: interaction.guildId,
    verificationChannelId: verification.id,
    verificationLogChannelId: log.id,
  });

  await interaction.editReply({
    embeds: [
      new EmbedBuilder()
        .setColor(EMBED_COLOR)
        .setTitle('Automation setup complete')
        .setDescription(
          mdSection(
            'Summary',
            mdList([
              `✅ Verified role: <@&${verifiedRoleId}>.`,
              `✅ Unverified role: <@&${unverifiedRoleId}>.`,
              `👥 Verification channel: <#${verification.id}> (${verification.created ? 'created' : 'reused'}).`,
              `📝 Verification log: <#${log.id}> (${log.created ? 'created' : 'reused'}).`,
              `🏷️ ${roleSummary.configuredRoles} tier configurations written for ${kinds}.`,
              'ℹ️ The verification message was posted once and will be edited on future setup runs.',
            ]),
          ),
        )
        .addFields(
          {
            name: 'Verification message',
            value: `<#${state.verificationChannelId}> / ${mdCode(state.verificationMessageId ?? 'unknown')}`,
          },
          {
            name: 'Supported role kinds',
            value: kinds,
          },
          {
            name: 'Auto roles',
            value: `${roleSummary.configuredRoles} tiers configured; ${roleSummary.managedRoles} managed roles (${roleSummary.createdRoles} created, ${roleSummary.reusedRoles} reused).`,
            inline: true,
          },
          {
            name: 'Channels',
            value: mdParagraphs(
              `Verification: <#${verification.id}>. Log: <#${log.id}>.`,
              `Configure report and overview channels with ${mdCode('/settings')}.`,
            ),
          },
        ),
    ],
    allowedMentions: { parse: [] },
  });
}

export async function handleAutoComponent(interaction: CommandComponentInteraction): Promise<void> {
  const [prefix, action, third, fourth] = interaction.customId.split(':');
  if (prefix !== 'auto') return;

  if (action === 'guide') {
    if (interaction.guildId !== third) {
      await interaction.reply({
        content: 'This verification guide belongs to a different server.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const message = buildVerificationMessage(interaction.guildId ?? third ?? '');
    await interaction.editReply({
      embeds: [...message.embeds],
      allowedMentions: { parse: [] },
    });
    return;
  }

  const confirming = action === 'setup-confirm' || action === 'confirm';
  const cancelling = action === 'setup-cancel' || action === 'cancel';
  if (!confirming && !cancelling) return;

  // Both `auto:confirm:<nonce>` and the older guild-scoped
  // `auto:setup-confirm:<guildId>:<nonce>` shape are accepted. The stored
  // preview carries the authoritative guild and actor.
  const embeddedGuildId = fourth === undefined ? null : third;
  const nonce = fourth ?? third;
  if (embeddedGuildId !== null && interaction.guildId !== embeddedGuildId) {
    await interaction.reply({
      content: 'This setup confirmation belongs to a different server.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const preview = nonce === undefined ? undefined : setupPreviews.get(nonce);
    if (
      preview === undefined ||
      preview.guildId !== interaction.guildId ||
      preview.expiresAt <= Date.now()
    ) {
      await interaction.editReply({
        content: '❌ That setup preview has expired. Run `/auto setup` again.',
        allowedMentions: { parse: [] },
      });
      return;
    }
    if (preview.actorDiscordUserId !== interaction.user.id) {
      await interaction.editReply({
        content: '❌ That setup preview belongs to another user.',
        allowedMentions: { parse: [] },
      });
      return;
    }
    setupPreviews.delete(nonce ?? '');
    if (cancelling) {
      await interaction.editReply({
        content: 'ℹ️ Automation setup cancelled; no changes were made.',
        allowedMentions: { parse: [] },
      });
      return;
    }
    await applyAutoSetup(interaction, preview);
  } catch (error) {
    await replyAdminError(interaction, error);
  }
}
