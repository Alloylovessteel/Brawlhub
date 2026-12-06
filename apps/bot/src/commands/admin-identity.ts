import { createLogger } from '@brawlhub/logging';
import { normalizeBrawlTag } from '@brawlhub/shared';
import { mdBold, mdCode, mdList } from '../discord/embed-format';
import { EMBED_COLORS } from '../discord/embed-style';
import {
  EmbedBuilder,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { replyAdminError } from '../admin/errors.js';
import { recordAdminAudit, requireGlobalPermission } from '../admin/service.js';
import type { AdminActor } from '../admin/types.js';
import { ConfirmationStore } from '../discord/confirmations.js';
import {
  buildConfirmationRow,
  parseConfirmationCustomId,
} from '../discord/confirmation-components.js';
import type { CommandComponentInteraction } from '../discord/interactions.js';
import { getInteractionMemberRoleIds } from '../discord/permissions.js';
import { refreshGuildNicknameAfterLinkChange } from '../nickname-sync/service.js';
import { notifyVerificationCompleted } from '../operator-notifier.js';
import {
  reconcileGuildRolesAfterUnverify,
  reconcileGuildRolesForPlayer,
} from '../role-automation/index.js';
import {
  linkPlayerManually,
  listGuildVerifiedLinks,
  revokeAllLinksForDiscordUser,
  revokeVerification,
  type RegisteredLinkView,
} from '../verification/index.js';

const EMBED_COLOR = EMBED_COLORS.neutral;
const logger = createLogger('bot/admin-identity');

async function syncNicknameAfterLinkMutation(
  interaction: ChatInputCommandInteraction | CommandComponentInteraction,
  discordUserId: string,
  source: string,
): Promise<void> {
  if (interaction.guildId == null) return;
  try {
    await refreshGuildNicknameAfterLinkChange(
      interaction.client,
      interaction.guildId,
      discordUserId,
      { source },
    );
  } catch (error) {
    // Nickname cleanup is best-effort and never changes the staff action outcome.
    logger.warn('Nickname refresh after link mutation failed', {
      guildId: interaction.guildId,
      discordUserId,
      source,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function reconcileRolesAfterStaffLink(
  interaction: ChatInputCommandInteraction,
  discordUserId: string,
): Promise<void> {
  if (interaction.guildId === null) return;
  try {
    const result = await reconcileGuildRolesForPlayer(
      interaction.guildId,
      discordUserId,
      { client: interaction.client },
    );
    if (result.kind === 'ok' && (result.rolesAdded > 0 || result.rolesRemoved > 0)) {
      logger.info('Staff-link auto roles reconciled', {
        guildId: interaction.guildId,
        discordUserId,
        rolesAdded: result.rolesAdded,
        rolesRemoved: result.rolesRemoved,
      });
    }
  } catch (error) {
    // A successful staff link must not be reported as failed because of roles.
    logger.warn('Staff-link auto role reconciliation failed', {
      guildId: interaction.guildId,
      discordUserId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function reconcileRolesAfterUnverify(
  interaction: ChatInputCommandInteraction | CommandComponentInteraction,
  discordUserId: string,
  source: string,
): Promise<void> {
  if (interaction.guildId === null) return;
  try {
    const result = await reconcileGuildRolesAfterUnverify(
      interaction.guildId,
      discordUserId,
      { client: interaction.client },
    );
    if (result.kind === 'ok' && (result.rolesAdded > 0 || result.rolesRemoved > 0)) {
      logger.info('Unverify auto roles reconciled', {
        guildId: interaction.guildId,
        discordUserId,
        source,
        rolesAdded: result.rolesAdded,
        rolesRemoved: result.rolesRemoved,
      });
    }
  } catch (error) {
    // A successful revoke must not be reported as failed because of roles.
    logger.warn('Unverify auto role reconciliation failed', {
      guildId: interaction.guildId,
      discordUserId,
      source,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function postVerificationOperatorNotice(
  interaction: ChatInputCommandInteraction,
  input: {
    readonly playerName: string | null;
    readonly playerTag: string;
    readonly discordUserId: string;
  },
): Promise<void> {
  if (interaction.guildId === null) return;
  try {
    await notifyVerificationCompleted({
      guildId: interaction.guildId,
      playerName: input.playerName,
      playerTag: input.playerTag,
      discordUserId: input.discordUserId,
      method: 'staff-linked',
    });
  } catch {
    // Operator notices are best-effort.
  }
}

export const tagCommandData = new SlashCommandBuilder()
  .setName('tag')
  .setDescription('Manage staff-forced Brawl Stars account links')
  .addSubcommand((subcommand) =>
    subcommand
      .setName('set')
      .setDescription('Link a Discord user to a Brawl Stars player (fully verified)')
      .addUserOption((option) =>
        option.setName('user').setDescription('The Discord user').setRequired(true),
      )
      .addStringOption((option) =>
        option.setName('tag').setDescription('Brawl Stars player tag').setRequired(true),
      )
      .addStringOption((option) =>
        option.setName('reason').setDescription('Optional staff reason').setRequired(false),
      ),
  );

export const registerListCommandData = new SlashCommandBuilder()
  .setName('register-list')
  .setDescription('List verified account links for players in this server’s clubs');

export const findCommandData = new SlashCommandBuilder()
  .setName('find')
  .setDescription('Find a verified account link in this server')
  .addSubcommand((subcommand) =>
    subcommand
      .setName('user')
      .setDescription('Find links for a Discord user')
      .addUserOption((option) =>
        option.setName('user').setDescription('Discord user').setRequired(true),
      ),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('tag')
      .setDescription('Find links for a Brawl Stars player tag')
      .addStringOption((option) =>
        option.setName('tag').setDescription('Player tag').setRequired(true),
      ),
  );

export const unverifyOneCommandData = new SlashCommandBuilder()
  .setName('unverify-one')
  .setDescription('Revoke one verified account link')
  .addSubcommand((subcommand) =>
    subcommand
      .setName('user')
      .setDescription('Revoke a link by Discord user and tag')
      .addUserOption((option) =>
        option.setName('user').setDescription('Discord user').setRequired(true),
      )
      .addStringOption((option) =>
        option.setName('tag').setDescription('Player tag').setRequired(true),
      ),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('tag')
      .setDescription('Revoke the link for a player tag')
      .addStringOption((option) =>
        option.setName('tag').setDescription('Player tag').setRequired(true),
      ),
  );

export const unverifyAllCommandData = new SlashCommandBuilder()
  .setName('unverify-all')
  .setDescription('Revoke every verified account link for a Discord user')
  .addUserOption((option) =>
    option.setName('user').setDescription('Discord user').setRequired(true),
  );

interface PendingUnverify {
  readonly actor: AdminActor;
  readonly guildId: string | null;
  readonly verificationId: string;
  readonly discordUserId: string;
  readonly tag: string;
}

interface PendingUnverifyAll {
  readonly actor: AdminActor;
  readonly guildId: string | null;
  readonly discordUserId: string;
}

const pendingOne = new ConfirmationStore<PendingUnverify>(undefined, undefined, 'unverify-one');
const pendingAll = new ConfirmationStore<PendingUnverifyAll>(undefined, undefined, 'unverify-all');

function permissionContext(interaction: ChatInputCommandInteraction | CommandComponentInteraction) {
  return {
    guildId: interaction.guildId,
    memberPermissions: interaction.memberPermissions,
    memberRoleIds: getInteractionMemberRoleIds(interaction.member),
    isGuildOwner: interaction.guild?.ownerId === interaction.user.id,
    discordUsername: interaction.user.username,
  };
}

/** Global identity changes must not be authorized by a single server's roles. */
function requireTrueGlobalPermission(
  interaction: ChatInputCommandInteraction | CommandComponentInteraction,
): Promise<AdminActor> {
  return requireGlobalPermission(interaction.user.id, 'members:verify', {
    discordUsername: interaction.user.username,
  });
}

/**
 * In a guild, verification changes may be authorized by the guild owner,
 * Administrator permission or a mapped admin role, like the other member
 * commands. A DM has no guild context, so it keeps the stricter global check.
 */
function requireMemberVerifyPermission(
  interaction: ChatInputCommandInteraction | CommandComponentInteraction,
): Promise<AdminActor> {
  if (interaction.guildId === null || interaction.guildId === undefined) {
    return requireTrueGlobalPermission(interaction);
  }
  return requireGlobalPermission(interaction.user.id, 'members:verify', permissionContext(interaction));
}

function linksEmbed(links: RegisteredLinkView[], title: string): EmbedBuilder {
  const lines = links.slice(0, 25).map((link) => {
    const label = link.isMain ? mdBold('MAIN') : 'Alt';
    const source = link.method === 'manual_staff' ? 'staff-linked' : 'icon-verified';
    return `<@${link.discordUserId}> — ${link.name ?? 'Unknown'} (${mdCode(`#${link.tag}`)}) [${label}, ${source}]`;
  });
  return new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(title)
    .setDescription(lines.length > 0 ? mdList(lines) : 'No matching verified account links in this server.')
    .setFooter({ text: `${links.length} link(s) shown${links.length > 25 ? ' (first 25)' : ''}` });
}

export async function handleTag(interaction: ChatInputCommandInteraction): Promise<void> {
  await interaction.deferReply({ flags: 64 });
  try {
    const actor = await requireMemberVerifyPermission(interaction);
    const user = interaction.options.getUser('user', true);
    const tag = interaction.options.getString('tag', true);
    const reason = interaction.options.getString('reason');
    const result = await linkPlayerManually({
      actorProfileId: actor.profileId,
      actorDiscordUserId: interaction.user.id,
      discordUserId: user.id,
      tagInput: tag,
      reason,
    });
    if (result.kind !== 'ok') {
      const messages: Record<string, string> = {
        'invalid-tag': 'That player tag is not valid.',
        'invalid-user': 'That Discord user cannot be linked.',
        'player-not-found': 'No Brawl Stars player was found for that tag in the official API.',
        'api-unavailable': 'The official Brawl Stars API could not be reached right now.',
        'already-linked-self': 'That player is already linked to this Discord user.',
        'already-linked-other': 'That player is already linked to a different Discord user. Revoke it first.',
      };
      await interaction.editReply({
        content: messages[result.kind] ?? 'Could not link that account right now.',
        allowedMentions: { parse: [] },
      });
      return;
    }
    await recordAdminAudit({
      actor,
      action: 'member.verification.linked',
      targetType: 'player_verification',
      targetId: null,
      guildId: interaction.guildId,
      details: { discordUserId: user.id, tag: result.account.tag, method: 'manual_staff' },
    });
    await interaction.editReply({
      content: `<@${user.id}> is now fully verified for #${result.account.tag} (staff-linked${result.account.isMain ? ', main account' : ''}).`,
      allowedMentions: { parse: [] },
    });
    await postVerificationOperatorNotice(interaction, {
      playerName: result.account.name,
      playerTag: result.account.tag,
      discordUserId: user.id,
    });
    await syncNicknameAfterLinkMutation(interaction, user.id, 'staff-link');
    await reconcileRolesAfterStaffLink(interaction, user.id);
  } catch (error) {
    await replyAdminError(interaction, error);
  }
}

export async function handleRegisterList(interaction: ChatInputCommandInteraction): Promise<void> {
  await interaction.deferReply({ flags: 64 });
  try {
    await requireGlobalPermission(interaction.user.id, 'members:verify', permissionContext(interaction));
    const links = await listGuildVerifiedLinks(interaction.guildId ?? '');
    await interaction.editReply({
      embeds: [linksEmbed(links, 'Verified accounts in this server')],
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    await replyAdminError(interaction, error);
  }
}

export async function handleFind(interaction: ChatInputCommandInteraction): Promise<void> {
  await interaction.deferReply({ flags: 64 });
  try {
    await requireGlobalPermission(interaction.user.id, 'members:verify', permissionContext(interaction));
    const links = await listGuildVerifiedLinks(interaction.guildId ?? '');
    const subcommand = interaction.options.getSubcommand();
    const needle = subcommand === 'user'
      ? interaction.options.getUser('user', true).id
      : normalizeBrawlTag(interaction.options.getString('tag', true));
    const matches = links.filter((link) =>
      subcommand === 'user' ? link.discordUserId === needle : link.tag === needle,
    );
    await interaction.editReply({
      embeds: [linksEmbed(matches, `Verified accounts matching ${subcommand === 'user' ? `<@${needle}>` : `#${needle}`}`)],
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    await replyAdminError(interaction, error);
  }
}

export async function handleUnverifyOne(interaction: ChatInputCommandInteraction): Promise<void> {
  await interaction.deferReply({ flags: 64 });
  try {
    const actor = await requireGlobalPermission(
      interaction.user.id,
      'members:verify',
      permissionContext(interaction),
    );
    const subcommand = interaction.options.getSubcommand();
    const user = subcommand === 'user' ? interaction.options.getUser('user', true) : null;
    const tag = normalizeBrawlTag(interaction.options.getString('tag', true));
    const links = await listGuildVerifiedLinks(interaction.guildId ?? '');
    const match = links.find((link) =>
      link.tag === tag && (user === null || link.discordUserId === user.id),
    );
    if (match === undefined) {
      await interaction.editReply({
        content: 'No matching verified account link was found in this server.',
        allowedMentions: { parse: [] },
      });
      return;
    }
    const nonce = pendingOne.create(
      interaction.user.id,
      {
        actor,
        guildId: interaction.guildId,
        verificationId: match.verificationId,
        discordUserId: match.discordUserId,
        tag: match.tag,
      },
      interaction.guildId,
    );
    await interaction.editReply({
      content: `Revoke <@${match.discordUserId}>’s link to #${match.tag}? This cannot be undone.`,
      components: [buildConfirmationRow('unverify-one', nonce)],
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    await replyAdminError(interaction, error);
  }
}

export async function handleUnverifyOneComponent(interaction: CommandComponentInteraction): Promise<void> {
  const action = parseConfirmationCustomId(interaction.customId, 'unverify-one');
  if (action === null) return;
  await interaction.deferUpdate();
  try {
    const pending = await pendingOne.take(action.nonce, interaction.user.id, interaction.guildId);
    await requireGlobalPermission(interaction.user.id, 'members:verify', permissionContext(interaction));
    if (action.kind === 'cancel') {
      await interaction.editReply({ content: 'Cancelled.', components: [], embeds: [] });
      return;
    }
    const result = await revokeVerification(pending.verificationId, pending.actor.profileId);
    if (result.kind !== 'ok') {
      await interaction.editReply({ content: 'That link is no longer active.', components: [], embeds: [] });
      return;
    }
    await recordAdminAudit({
      actor: pending.actor,
      action: 'member.verification.revoked',
      targetType: 'player_verification',
      targetId: pending.verificationId,
      guildId: pending.guildId,
      details: { discordUserId: pending.discordUserId, tag: pending.tag },
    });
    await reconcileRolesAfterUnverify(interaction, pending.discordUserId, 'unverify-one');
    await interaction.editReply({
      content: `Revoked #${pending.tag} from <@${pending.discordUserId}>.${result.promoted ? ' Another account was promoted to main.' : ''}`,
      components: [],
      embeds: [],
      allowedMentions: { parse: [] },
    });
    await syncNicknameAfterLinkMutation(interaction, pending.discordUserId, 'unverify-one');
  } catch (error) {
    await replyAdminError(interaction, error);
  }
}

export async function handleUnverifyAll(interaction: ChatInputCommandInteraction): Promise<void> {
  await interaction.deferReply({ flags: 64 });
  try {
    const actor = await requireMemberVerifyPermission(interaction);
    const user = interaction.options.getUser('user', true);
    const links = await listGuildVerifiedLinks(interaction.guildId ?? '');
    if (!links.some((link) => link.discordUserId === user.id)) {
      await interaction.editReply({
        content: 'No verified account links for that user were found in this server.',
        allowedMentions: { parse: [] },
      });
      return;
    }
    const nonce = pendingAll.create(
      interaction.user.id,
      {
        actor,
        guildId: interaction.guildId,
        discordUserId: user.id,
      },
      interaction.guildId,
    );
    await interaction.editReply({
      content: `Revoke **all** verified account links for <@${user.id}>? This cannot be undone.`,
      components: [buildConfirmationRow('unverify-all', nonce)],
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    await replyAdminError(interaction, error);
  }
}

export async function handleUnverifyAllComponent(interaction: CommandComponentInteraction): Promise<void> {
  const action = parseConfirmationCustomId(interaction.customId, 'unverify-all');
  if (action === null) return;
  await interaction.deferUpdate();
  try {
    const pending = await pendingAll.take(action.nonce, interaction.user.id, interaction.guildId);
    await requireMemberVerifyPermission(interaction);
    if (action.kind === 'cancel') {
      await interaction.editReply({ content: 'Cancelled.', components: [], embeds: [] });
      return;
    }
    const result = await revokeAllLinksForDiscordUser(pending.discordUserId, pending.actor.profileId);
    if (result.kind !== 'ok') {
      await interaction.editReply({ content: 'Those links are no longer active.', components: [], embeds: [] });
      return;
    }
    await recordAdminAudit({
      actor: pending.actor,
      action: 'member.verification.revoked_all',
      targetType: 'profile',
      targetId: pending.discordUserId,
      guildId: pending.guildId,
      details: { revoked: result.revoked },
    });
    await reconcileRolesAfterUnverify(interaction, pending.discordUserId, 'unverify-all');
    await interaction.editReply({
      content: `Revoked ${result.revoked} link(s) from <@${pending.discordUserId}>.`,
      components: [],
      embeds: [],
      allowedMentions: { parse: [] },
    });
    await syncNicknameAfterLinkMutation(interaction, pending.discordUserId, 'unverify-all');
  } catch (error) {
    await replyAdminError(interaction, error);
  }
}
