import { createLogger } from '@brawlhub/logging';
import { SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import { ConfirmationStore } from '../discord/confirmations.js';
import {
  buildConfirmationRow,
  parseConfirmationCustomId,
} from '../discord/confirmation-components.js';
import type { CommandComponentInteraction } from '../discord/interactions.js';
import { reconcileGuildRolesAfterUnverify } from '../role-automation/index.js';
import { deleteUserDataForDiscordUser } from '../verification/index.js';

const COMMAND_NAME = 'delete-me';
const logger = createLogger('bot/delete-me');
const pending = new ConfirmationStore<{ readonly discordUserId: string }>(
  undefined,
  undefined,
  COMMAND_NAME,
);

export const deleteMeCommandData = new SlashCommandBuilder()
  .setName(COMMAND_NAME)
  .setDescription('Permanently delete your BrawlHub identity data');

export async function handleDeleteMe(interaction: ChatInputCommandInteraction): Promise<void> {
  await interaction.deferReply({ flags: 64 });
  const nonce = pending.create(
    interaction.user.id,
    { discordUserId: interaction.user.id },
    interaction.guildId,
  );
  await interaction.editReply({
    content: [
      'This will permanently delete your BrawlHub profile, Discord identity link and every verified account link.',
      'Public Brawl Stars player statistics synced by BrawlHub are **not** deleted because they are game data, not your personal data.',
      'This action cannot be undone.',
    ].join('\n\n'),
    components: [buildConfirmationRow(COMMAND_NAME, nonce)],
    allowedMentions: { parse: [] },
  });
}

async function reconcileRolesAfterDelete(
  interaction: CommandComponentInteraction,
  discordUserId: string,
): Promise<void> {
  if (interaction.guildId === null) return;
  try {
    const result = await reconcileGuildRolesAfterUnverify(
      interaction.guildId,
      discordUserId,
      { client: interaction.client },
    );
    if (result.kind === 'ok' && (result.rolesAdded > 0 || result.rolesRemoved > 0)) {
      logger.info('Delete-me auto roles reconciled', {
        guildId: interaction.guildId,
        discordUserId,
        rolesAdded: result.rolesAdded,
        rolesRemoved: result.rolesRemoved,
      });
    }
  } catch (error) {
    // The identity delete succeeded; a Discord role cleanup failure is not a
    // reason to tell the member the deletion did not happen.
    logger.warn('Delete-me auto role reconciliation failed', {
      guildId: interaction.guildId,
      discordUserId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function handleDeleteMeComponent(interaction: CommandComponentInteraction): Promise<void> {
  const action = parseConfirmationCustomId(interaction.customId, COMMAND_NAME);
  if (action === null) return;
  await interaction.deferUpdate();
  const payload = await pending.take(action.nonce, interaction.user.id, interaction.guildId);
  if (action.kind === 'cancel') {
    await interaction.editReply({ content: 'Cancelled.', components: [], embeds: [] });
    return;
  }
  const result = await deleteUserDataForDiscordUser(payload.discordUserId);
  const message =
    result.kind === 'ok'
      ? 'Your BrawlHub identity data has been deleted.'
      : result.kind === 'not-found'
        ? 'You did not have any stored BrawlHub identity data.'
        : result.kind === 'auth-delete-failed'
          ? 'Could not delete your sign-in record right now. Nothing was removed; please try again later.'
          : 'Could not delete your data right now. Please try again later.';
  if (result.kind === 'ok') {
    await reconcileRolesAfterDelete(interaction, payload.discordUserId);
  }
  await interaction.editReply({ content: message, components: [], embeds: [] });
}
