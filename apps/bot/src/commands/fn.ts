import { createLogger } from '@brawlhub/logging';
import { mdCode, mdLabelLines } from '../discord/embed-format';
import { EMBED_COLORS } from '../discord/embed-style';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  SlashCommandBuilder,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { replyAdminError } from '../admin/errors.js';
import { requireGlobalPermission } from '../admin/service.js';
import { filterRegisteredClubs, getRegisteredClubs } from '../clubs/service.js';
import { getInteractionMemberRoleIds } from '../discord/permissions.js';
import type { CommandComponentInteraction } from '../discord/interactions.js';
import {
  replyExpiredComponent,
  respondToAutocomplete,
  respondWithLookupUnavailableChoice,
} from '../discord/errors.js';
import {
  listGuildClubNicknamePrefixes,
  loadGuildNicknameSettings,
  refreshNicknamesForClub,
  releaseManagedNicknamesAfterDisable,
  saveClubNicknamePrefix,
  saveGuildNicknameSettings,
  syncMemberNickname,
} from '../nickname-sync/service.js';
import {
  clearAutoRoleRule,
  DEFAULT_TIER_KEYS,
  getAutoRoleRule,
  isRoleKind,
  listAutoRoleRules,
  reconcileGuildRoles,
  reconcileGuildRolesForPlayer,
  ROLE_KINDS,
  ROLE_KIND_LABELS,
  saveAutoRoleRule,
  setAutoRoleRuleEnabled,
  type AutoRoleConfig,
  type RoleKind,
} from '../role-automation/index.js';
import {
  loadGuildRankedRoleState,
  RANKED_TIERS,
  refreshMemberRankedRole,
  saveGuildRankedRoleMapping,
  type RankedTier,
} from '../ranked-roles/service.js';

const logger = createLogger('bot/fn');
const EMBED_COLOR = EMBED_COLORS.neutral;
const SUCCESS_COLOR = EMBED_COLORS.success;

/** Every supported declarative kind is editable; MegaPig is not an auto-role kind. */
const RULE_KIND_CHOICES = ROLE_KINDS.map((entry) => ({
  name: entry.label,
  value: entry.kind,
}));
const RULE_UNSUPPORTED_NOTE =
  'MegaPig — unsupported. Official Brawl Stars data does not expose MegaPig victories, so no rule or role is offered.';

export const fnCommandData = new SlashCommandBuilder()
  .setName('fn')
  .setDescription('View and manage BrawlHub ranked and automatic roles')
  .addSubcommand((subcommand) =>
    subcommand.setName('list').setDescription('Show this server’s ranked role setup'),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('set')
      .setDescription('Set the Discord role for one official ranked tier')
      .addStringOption((option) =>
        option
          .setName('tier')
          .setDescription('Official ranked tier')
          .setRequired(true)
          .addChoices(...RANKED_TIERS.map((tier) => ({ name: tier, value: tier }))),
      )
      .addRoleOption((option) =>
        option.setName('role').setDescription('Discord role to use').setRequired(true),
      ),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('me')
      .setDescription('Refresh your ranked role from your verified main account'),
  )
  .addSubcommandGroup((group) =>
    group
      .setName('nickname')
      .setDescription('Configure automatic verified-player nicknames')
      .addSubcommand((subcommand) =>
        subcommand.setName('view').setDescription('Show this server’s nickname sync settings and club prefixes'),
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName('set')
          .setDescription('Set the default prefix or one registered club’s prefix')
          .addStringOption((option) =>
            option
              .setName('prefix')
              .setDescription('Prefix such as [TAG]; brackets are kept as typed')
              .setRequired(true)
              .setMaxLength(16),
          )
          .addStringOption((option) =>
            option
              .setName('club')
              .setDescription('Registered club to override; omit to set the server default')
              .setAutocomplete(true)
              .setMaxLength(100),
          ),
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName('clear')
          .setDescription('Remove the default prefix or one registered club’s prefix')
          .addStringOption((option) =>
            option
              .setName('club')
              .setDescription('Registered club override to remove; omit to clear the server default')
              .setAutocomplete(true)
              .setMaxLength(100),
          ),
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName('enable')
          .setDescription('Enable automatic nickname sync in this server'),
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName('disable')
          .setDescription('Disable automatic nickname sync in this server'),
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName('me')
          .setDescription('Refresh your own nickname from your verified main account'),
      ),
  )
  .addSubcommandGroup((group) =>
    group
      .setName('rules')
      .setDescription('View and manage declarative auto-role rules')
      .addSubcommand((subcommand) =>
        subcommand.setName('view').setDescription('Show every auto-role rule in this server'),
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName('set')
          .setDescription('Set the role for one kind and tier')
          .addStringOption((option) =>
            option
              .setName('kind')
              .setDescription('Auto-role kind')
              .setRequired(true)
              .addChoices(...RULE_KIND_CHOICES),
          )
          .addStringOption((option) =>
            option
              .setName('tier')
              .setDescription('Tier key from /fn rules view')
              .setRequired(true),
          )
          .addRoleOption((option) =>
            option.setName('role').setDescription('Discord role to use').setRequired(true),
          ),
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName('clear')
          .setDescription('Remove one auto-role rule')
          .addStringOption((option) =>
            option
              .setName('kind')
              .setDescription('Auto-role kind')
              .setRequired(true)
              .addChoices(...RULE_KIND_CHOICES),
          )
          .addStringOption((option) =>
            option
              .setName('tier')
              .setDescription('Tier key from /fn rules view')
              .setRequired(true),
          )
          .addRoleOption((option) =>
            option.setName('role').setDescription('Currently configured role').setRequired(true),
          ),
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName('enable')
          .setDescription('Enable one auto-role rule')
          .addStringOption((option) =>
            option
              .setName('kind')
              .setDescription('Auto-role kind')
              .setRequired(true)
              .addChoices(...RULE_KIND_CHOICES),
          )
          .addStringOption((option) =>
            option
              .setName('tier')
              .setDescription('Tier key from /fn rules view')
              .setRequired(true),
          ),
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName('disable')
          .setDescription('Disable one auto-role rule')
          .addStringOption((option) =>
            option
              .setName('kind')
              .setDescription('Auto-role kind')
              .setRequired(true)
              .addChoices(...RULE_KIND_CHOICES),
          )
          .addStringOption((option) =>
            option
              .setName('tier')
              .setDescription('Tier key from /fn rules view')
              .setRequired(true),
          ),
      )
      .addSubcommand((subcommand) =>
        subcommand.setName('refresh').setDescription('Reconcile all auto roles in this server'),
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName('me')
          .setDescription('Reconcile your own roles from your verified main account'),
      ),
  );

function permissionContext(
  interaction: ChatInputCommandInteraction | CommandComponentInteraction,
) {
  return {
    guildId: interaction.guildId,
    memberPermissions: interaction.memberPermissions,
    memberRoleIds: getInteractionMemberRoleIds(interaction.member),
    isGuildOwner: interaction.guild?.ownerId === interaction.user.id,
    discordUsername: interaction.user.username,
  };
}

async function requireGuild(interaction: ChatInputCommandInteraction): Promise<string | null> {
  if (interaction.guild === null || interaction.guildId === null) {
    await interaction.reply({
      content: 'This command can only be used in a Discord server.',
      flags: MessageFlags.Ephemeral,
    });
    return null;
  }
  return interaction.guildId;
}

function roleLabel(roleId: string | undefined): string {
  return roleId === undefined ? 'Not configured' : `<@&${roleId}>`;
}

async function resolveNicknameClub(
  guildId: string,
  clubId: string,
): Promise<{ readonly id: string; readonly tag: string; readonly name: string } | null> {
  const clubs = await getRegisteredClubs(guildId);
  return clubs.find((club) => club.id === clubId) ?? null;
}

async function refreshClubNicknames(
  interaction: ChatInputCommandInteraction,
  guildId: string,
  clubId: string,
): Promise<void> {
  try {
    await refreshNicknamesForClub(interaction.client, guildId, clubId);
  } catch (error) {
    logger.warn('Could not refresh nicknames after a club prefix change', {
      guildId,
      clubId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function handleNicknameSubcommand(
  interaction: ChatInputCommandInteraction,
  guildId: string,
  subcommand: string,
): Promise<void> {
  if (subcommand === 'view') {
    const [settings, prefixes, clubs] = await Promise.all([
      loadGuildNicknameSettings(guildId),
      listGuildClubNicknamePrefixes(guildId),
      getRegisteredClubs(guildId),
    ]);
    const prefixByClub = new Map(prefixes.map((entry) => [entry.clubId, entry.prefix]));
    const clubLines =
      clubs.length === 0
        ? ['No clubs are registered in this server.']
        : clubs.map((club) => {
            const prefix = prefixByClub.get(club.id);
            return `${club.name} (${mdCode(`#${club.tag}`)}): ${
              prefix === undefined ? 'server default' : mdCode(prefix)
            }`;
          });
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLOR)
          .setTitle('Verified player nicknames')
          .setDescription(
            mdLabelLines([
              `Automatic sync: ${settings.enabled ? 'Enabled' : 'Disabled'}`,
              `Default prefix: ${settings.prefix === null ? 'None (player name only)' : mdCode(settings.prefix)}`,
              `Default format: ${mdCode(settings.prefix === null ? 'PlayerName' : `${settings.prefix} PlayerName`)}`,
            ]),
          )
          .addFields(
            {
              name: 'Club prefixes',
              value: clubLines.join('\n').slice(0, 1024),
            },
            {
              name: 'Resolution order',
              value:
                'The verified main account’s current club prefix wins. If that club has no prefix, the server default is used. A member with no registered club uses the server default.',
            },
            {
              name: 'How it works',
              value:
                'Verified members receive a server nickname built from their linked Brawl Stars player name and the applicable prefix. Changes are applied automatically after verification, after sync, when a club prefix changes, and during scheduled reconciliation.',
            },
          ),
      ],
      allowedMentions: { parse: [] },
    });
    return;
  }

  if (subcommand === 'me') {
    const result = await syncMemberNickname(interaction.guild!, interaction.user.id);
    if (result.kind === 'not-verified') {
      await interaction.editReply({
        content: 'No verified main account was found for you in this server. Verify with `/verify tag` first.',
      });
      return;
    }
    if (result.kind === 'disabled') {
      await interaction.editReply({ content: 'Automatic nickname sync is disabled in this server.' });
      return;
    }
    if (result.kind === 'not-member') {
      await interaction.editReply({ content: 'You are not a member of this server.' });
      return;
    }
    if (result.kind === 'failed') {
      await interaction.editReply({
        content: 'A nickname could not be changed. Check that BrawlHub has Manage Nicknames permission and a role above the target member.',
      });
      return;
    }
    await interaction.editReply({
      content:
        result.kind === 'unchanged'
          ? `Your nickname is already ${mdCode(result.nickname ?? '')}.`
          : result.kind === 'skipped-owner' || result.kind === 'skipped-bot'
            ? 'This member’s nickname is managed by Discord, not BrawlHub.'
            : `Your nickname is now ${mdCode(result.nickname ?? '')}.`,
      allowedMentions: { parse: [] },
    });
    return;
  }

  const actor = await requireGlobalPermission(
    interaction.user.id,
    'clubs:write',
    permissionContext(interaction),
  );

  if (subcommand === 'set') {
    const prefix = interaction.options.getString('prefix', true);
    const clubId = interaction.options.getString('club');
    if (clubId !== null) {
      const club = await resolveNicknameClub(guildId, clubId);
      if (club === null) {
        await interaction.editReply({
          content: 'That club is not registered to this server. Use autocomplete to pick a registered club.',
          allowedMentions: { parse: [] },
        });
        return;
      }
      const saved = await saveClubNicknamePrefix({
        guildId,
        clubId: club.id,
        prefix,
        actor,
      });
      await refreshClubNicknames(interaction, guildId, club.id);
      await interaction.editReply({
        embeds: [
          new EmbedBuilder()
            .setColor(SUCCESS_COLOR)
            .setTitle('Club nickname prefix updated')
            .addFields(
              {
                name: 'Club',
                value: `${club.name} (${mdCode(`#${club.tag}`)})`,
                inline: true,
              },
              {
                name: 'Prefix',
                value: saved === null ? 'None' : mdCode(saved.prefix),
                inline: true,
              },
              {
                name: 'Format',
                value: mdCode(saved === null ? 'PlayerName' : `${saved.prefix} PlayerName`),
              },
            ),
        ],
        allowedMentions: { parse: [] },
      });
      return;
    }

    const saved = await saveGuildNicknameSettings({
      guildId,
      actor,
      prefix,
      enabled: true,
    });
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(SUCCESS_COLOR)
          .setTitle('Nickname prefix updated')
          .addFields(
            {
              name: 'Default prefix',
              value: saved.prefix === null ? 'None' : mdCode(saved.prefix),
              inline: true,
            },
            {
              name: 'Sync',
              value: saved.enabled ? 'Enabled' : 'Disabled',
              inline: true,
            },
            {
              name: 'Format',
              value: mdCode(
                saved.prefix === null ? 'PlayerName' : `${saved.prefix} PlayerName`,
              ),
            },
          ),
      ],
      allowedMentions: { parse: [] },
    });
    return;
  }

  if (subcommand === 'clear') {
    const clubId = interaction.options.getString('club');
    if (clubId !== null) {
      const club = await resolveNicknameClub(guildId, clubId);
      if (club === null) {
        await interaction.editReply({
          content: 'That club is not registered to this server. Use autocomplete to pick a registered club.',
          allowedMentions: { parse: [] },
        });
        return;
      }
      await saveClubNicknamePrefix({ guildId, clubId: club.id, prefix: null, actor });
      await refreshClubNicknames(interaction, guildId, club.id);
      await interaction.editReply({
        content: `Cleared the nickname prefix for ${club.name} (${mdCode(`#${club.tag}`)}). Its members now use the server default.`,
        allowedMentions: { parse: [] },
      });
      return;
    }

    const saved = await saveGuildNicknameSettings({ guildId, actor, prefix: null });
    await interaction.editReply({
      content: `Default nickname prefix cleared. Clubs without an override use ${mdCode('PlayerName')} only.`,
      allowedMentions: { parse: [] },
    });
    return;
  }

  if (subcommand === 'enable' || subcommand === 'disable') {
    const saved = await saveGuildNicknameSettings({
      guildId,
      actor,
      enabled: subcommand === 'enable',
    });
    await interaction.editReply({
      content: `Automatic nickname sync is now ${saved.enabled ? 'enabled' : 'disabled'} in this server.`,
      allowedMentions: { parse: [] },
    });
    if (!saved.enabled) {
      // Best-effort: restore/clear nicknames BrawlHub previously applied.
      try {
        const cleanup = await releaseManagedNicknamesAfterDisable(interaction.guild!);
        if (cleanup.cleanupIncomplete) {
          await interaction.followUp({
            content: 'ℹ️ Nickname cleanup could not read every managed nickname. Some BrawlHub nicknames may remain; an administrator can restore them manually.',
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
          });
        }
      } catch (error) {
        // Cleanup must not turn a successful disable into an error, but the
        // administrator still needs to know that nicknames may remain.
        logger.warn('Managed nickname cleanup after disable threw', {
          guildId,
          error: error instanceof Error ? error.message : String(error),
        });
        await interaction.followUp({
          content: 'ℹ️ Nickname cleanup could not finish. Some BrawlHub nicknames may remain; an administrator can restore them manually.',
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
      }
    }
    return;
  }

  await interaction.editReply({ content: 'Use `/fn nickname view` to see the current nickname setup.' });
}

function readRuleKey(interaction: ChatInputCommandInteraction): {
  readonly kind: RoleKind;
  readonly tierKey: string;
} | null {
  const rawKind = interaction.options.getString('kind', true);
  if (
    !isRoleKind(rawKind) ||
    !RULE_KIND_CHOICES.some((choice) => choice.value === rawKind)
  ) {
    return null;
  }
  const tierKey = interaction.options.getString('tier', true).trim();
  if (!DEFAULT_TIER_KEYS[rawKind].includes(tierKey)) return null;
  return { kind: rawKind, tierKey };
}

function ruleLabel(rule: AutoRoleConfig | undefined): string {
  if (rule === undefined) return 'Not configured';
  return `${roleLabel(rule.roleId)} (${rule.enabled ? 'Enabled' : 'Disabled'})`;
}

async function handleRulesView(
  interaction: ChatInputCommandInteraction,
  guildId: string,
): Promise<void> {
  const rules = await listAutoRoleRules(guildId);
  const lines = ROLE_KINDS.flatMap(({ kind, label }) =>
    DEFAULT_TIER_KEYS[kind].map(
      (tierKey) =>
        `${label} / ${tierKey}: ${ruleLabel(rules.find((rule) => rule.kind === kind && rule.tierKey === tierKey))}`,
    ),
  );
  const fields: { readonly name: string; readonly value: string }[] = [];
  for (let index = 0; index < lines.length; index += 8) {
    fields.push({
      name: `Rules ${index + 1}–${Math.min(index + 8, lines.length)}`,
      value: mdLabelLines(lines.slice(index, index + 8)),
    });
  }
  fields.push({ name: 'Unsupported kinds', value: RULE_UNSUPPORTED_NOTE });

  await interaction.editReply({
    embeds: [
      new EmbedBuilder()
        .setColor(EMBED_COLOR)
        .setTitle('Auto-role rules')
        .setDescription(
          'Tier keys use stored official Brawl Stars data only. Unverified is fixed to one tier and is removed after verification.',
        )
        .addFields(...fields),
    ],
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`fn:rules-me:${guildId}`)
          .setLabel('Refresh my roles')
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(`fn:rules-refresh:${guildId}`)
          .setLabel('Refresh server roles')
          .setStyle(ButtonStyle.Secondary),
      ),
    ],
    allowedMentions: { parse: [] },
  });
}

async function handleRulesSubcommand(
  interaction: ChatInputCommandInteraction,
  guildId: string,
  subcommand: string,
): Promise<void> {
  if (subcommand === 'view') {
    await handleRulesView(interaction, guildId);
    return;
  }

  if (subcommand === 'me') {
    const result = await reconcileGuildRolesForPlayer(guildId, interaction.user.id, {
      client: interaction.client,
    });
    await interaction.editReply({
      content:
        result.kind === 'not-verified'
          ? 'No verified main account was found for you in this server. Verify with `/verify tag` first.'
          : result.kind === 'not-member'
            ? 'You are not a member of this server.'
            : result.kind === 'guild-unavailable' || result.kind === 'not-configured'
              ? 'Auto roles are not available in this server right now.'
              : `Auto roles refreshed: ${result.rolesAdded} added, ${result.rolesRemoved} removed.`,
      allowedMentions: { parse: [] },
    });
    return;
  }

  const actor = await requireGlobalPermission(
    interaction.user.id,
    'clubs:write',
    permissionContext(interaction),
  );

  if (subcommand === 'refresh') {
    const result = await reconcileGuildRoles(interaction.guild!, guildId);
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(SUCCESS_COLOR)
          .setTitle('Auto roles reconciled')
          .addFields(
            { name: 'Configured roles', value: String(result.configuredRoles), inline: true },
            { name: 'Roles added', value: String(result.rolesAdded), inline: true },
            { name: 'Roles removed', value: String(result.rolesRemoved), inline: true },
            { name: 'Members not found', value: String(result.membersNotFound), inline: true },
          ),
      ],
      allowedMentions: { parse: [] },
    });
    return;
  }

  const target = readRuleKey(interaction);
  if (target === null) {
    await interaction.editReply({
      content: `Choose a supported kind and a tier from ${mdCode('/fn rules view')}.`,
    });
    return;
  }

  if (subcommand === 'set') {
    const role = interaction.options.getRole('role', true);
    const saved = await saveAutoRoleRule({
      guildId,
      kind: target.kind,
      tierKey: target.tierKey,
      roleId: role.id,
      actor,
    });
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(SUCCESS_COLOR)
          .setTitle('Auto-role rule updated')
          .addFields(
            { name: 'Kind', value: mdCode(ROLE_KIND_LABELS[saved.kind]), inline: true },
            { name: 'Tier', value: mdCode(saved.tierKey), inline: true },
            { name: 'Role', value: `<@&${saved.roleId}>` },
          ),
      ],
      allowedMentions: { parse: [] },
    });
    return;
  }

  if (subcommand === 'clear') {
    const role = interaction.options.getRole('role', true);
    const existing = await getAutoRoleRule(guildId, target.kind, target.tierKey);
    if (existing !== null && existing.roleId !== role.id) {
      await interaction.editReply({
        content: `That rule currently uses <@&${existing.roleId}>. Run ${mdCode('/fn rules view')} and try again.`,
        allowedMentions: { parse: [] },
      });
      return;
    }
    await clearAutoRoleRule({ guildId, kind: target.kind, tierKey: target.tierKey, actor });
    await interaction.editReply({
      content: `Cleared ${mdCode(`${ROLE_KIND_LABELS[target.kind]} / ${target.tierKey}`)}. Other rules were left unchanged.`,
      allowedMentions: { parse: [] },
    });
    return;
  }

  if (subcommand === 'enable' || subcommand === 'disable') {
    const saved = await setAutoRoleRuleEnabled({
      guildId,
      kind: target.kind,
      tierKey: target.tierKey,
      enabled: subcommand === 'enable',
      actor,
    });
    await interaction.editReply({
      content:
        saved === null
          ? `No ${mdCode(`${ROLE_KIND_LABELS[target.kind]} / ${target.tierKey}`)} rule is configured yet.`
          : `${mdCode(`${ROLE_KIND_LABELS[target.kind]} / ${target.tierKey}`)} is now ${saved.enabled ? 'enabled' : 'disabled'}.`,
      allowedMentions: { parse: [] },
    });
    return;
  }

  await interaction.editReply({ content: 'Use `/fn rules view` to see the current rules.' });
}

export async function handleFn(interaction: ChatInputCommandInteraction): Promise<void> {
  const guildId = await requireGuild(interaction);
  if (guildId === null) return;
  const group = interaction.options.getSubcommandGroup(false);
  const subcommand = interaction.options.getSubcommand();
  const isPublic =
    subcommand === 'list' ||
    (group === 'nickname' && subcommand === 'view') ||
    (group === 'rules' && subcommand === 'view');
  await interaction.deferReply({ flags: isPublic ? undefined : MessageFlags.Ephemeral });

  try {
    if (group === 'nickname') {
      await handleNicknameSubcommand(interaction, guildId, subcommand);
      return;
    }
    if (group === 'rules') {
      await handleRulesSubcommand(interaction, guildId, subcommand);
      return;
    }

    const state = await loadGuildRankedRoleState(guildId);

    if (subcommand === 'set') {
      const actor = await requireGlobalPermission(
        interaction.user.id,
        'clubs:write',
        permissionContext(interaction),
      );
      const tier = interaction.options.getString('tier', true) as RankedTier;
      const role = interaction.options.getRole('role', true);
      if (!RANKED_TIERS.includes(tier)) {
        await interaction.editReply({ content: 'Choose one of the supported ranked tiers.' });
        return;
      }
      const saved = await saveGuildRankedRoleMapping({
        guildId,
        actor,
        mapping: { ...state.mapping, [tier]: role.id },
      });
      await interaction.editReply({
        embeds: [
          new EmbedBuilder()
            .setColor(SUCCESS_COLOR)
            .setTitle('Ranked role updated')
            .addFields(
              { name: 'Tier', value: mdCode(tier), inline: true },
              { name: 'Role', value: `<@&${role.id}>`, inline: true },
              {
                name: 'Configured roles',
                value: mdLabelLines(
                  RANKED_TIERS.map((name) => `${name}: ${roleLabel(saved.mapping[name])}`),
                ),
              },
            ),
        ],
        allowedMentions: { parse: [] },
      });
      return;
    }

    if (subcommand === 'me') {
      const result = await refreshMemberRankedRole(interaction.guild!, interaction.user.id);
      if (result.kind === 'not-verified') {
        await interaction.editReply({
          content: 'No verified main account was found for you in this server. Verify with `/verify tag` first.',
        });
        return;
      }
      if (result.kind === 'not-member') {
        await interaction.editReply({ content: 'You are not a member of this server.' });
        return;
      }
      await interaction.editReply({
        content:
          result.tier === null
            ? 'Your verified main account has no stored official ranked rank, so ranked roles were cleared.'
            : `Your ranked role is now ${mdCode(result.tier)}.`,
        allowedMentions: { parse: [] },
      });
      return;
    }

    const components = [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`fn:me:${guildId}`)
          .setLabel('Refresh my ranked role')
          .setStyle(ButtonStyle.Primary),
      ),
    ];
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLOR)
          .setTitle('Ranked roles')
          .setDescription(
            'Roles are assigned from the verified main account using stored official Brawl Stars ranked data.',
          )
          .addFields(
            RANKED_TIERS.map((tier) => ({
              name: tier,
              value: roleLabel(state.mapping[tier]),
              inline: true,
            })),
          ),
      ],
      components,
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    await replyAdminError(interaction, error);
  }
}

/** Offer the registered clubs for the optional `club` option on /fn nickname set|clear. */
export async function handleFnAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
  const group = interaction.options.getSubcommandGroup(false);
  if (group !== 'nickname') {
    await respondToAutocomplete(interaction, []);
    return;
  }
  const focused = interaction.options.getFocused(true);
  if (focused.name !== 'club') {
    await respondToAutocomplete(interaction, []);
    return;
  }
  if (interaction.guildId === null) {
    await respondToAutocomplete(interaction, []);
    return;
  }
  try {
    const clubs = await getRegisteredClubs(interaction.guildId);
    const matches = filterRegisteredClubs(clubs, String(focused.value ?? ''));
    await respondToAutocomplete(
      interaction,
      matches.slice(0, 25).map((club) => ({
        name: `${club.name} (#${club.tag})`.slice(0, 100),
        value: club.id,
      })),
    );
  } catch (error) {
    logger.warn('Could not load clubs for /fn nickname autocomplete', {
      guildId: interaction.guildId,
      error: error instanceof Error ? error.message : String(error),
    });
    await respondWithLookupUnavailableChoice(interaction);
  }
}

export async function handleFnComponent(interaction: CommandComponentInteraction): Promise<void> {
  const [, action, embeddedGuildId] = interaction.customId.split(':');
  const rulesAction = action === 'rules-me' || action === 'rules-refresh';
  if (action !== 'me' && !rulesAction) return;
  if (interaction.guild === null || interaction.guildId !== embeddedGuildId) {
    await replyExpiredComponent(
      interaction,
      rulesAction
        ? 'That auto-role button belongs to another server. Run `/fn rules view` here.'
        : 'That ranked-role button belongs to another server. Run `/fn list` here.',
    );
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    if (action === 'rules-refresh') {
      const actor = await requireGlobalPermission(
        interaction.user.id,
        'clubs:write',
        permissionContext(interaction),
      );
      const result = await reconcileGuildRoles(interaction.guild, interaction.guildId);
      logger.info('Auto roles refreshed from /fn component', {
        guildId: interaction.guildId,
        actorProfileId: actor.profileId,
        rolesAdded: result.rolesAdded,
        rolesRemoved: result.rolesRemoved,
      });
      await interaction.editReply({
        content: `Auto roles refreshed: ${result.rolesAdded} added, ${result.rolesRemoved} removed.`,
        allowedMentions: { parse: [] },
      });
      return;
    }
    if (action === 'rules-me') {
      const result = await reconcileGuildRolesForPlayer(
        interaction.guildId ?? embeddedGuildId ?? '',
        interaction.user.id,
        { client: interaction.client },
      );
      await interaction.editReply({
        content:
          result.kind === 'not-verified'
            ? 'No verified main account was found for you in this server. Verify with `/verify tag` first.'
            : result.kind === 'not-member'
              ? 'You are not a member of this server.'
              : result.kind === 'guild-unavailable' || result.kind === 'not-configured'
                ? 'Auto roles are not available in this server right now.'
                : `Auto roles refreshed: ${result.rolesAdded} added, ${result.rolesRemoved} removed.`,
        allowedMentions: { parse: [] },
      });
      return;
    }
    const result = await refreshMemberRankedRole(interaction.guild, interaction.user.id);
    await interaction.editReply({
      content:
        result.kind === 'ok'
          ? result.tier === null
            ? 'Ranked roles cleared: no stored official rank on your verified main account.'
            : `Ranked role refreshed to ${mdCode(result.tier)}.`
          : result.kind === 'not-member'
            ? 'You are not a member of this server.'
            : 'No verified main account was found for you in this server.',
    });
  } catch (error) {
    await replyAdminError(interaction, error);
  }
}
