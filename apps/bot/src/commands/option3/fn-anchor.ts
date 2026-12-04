import {
  MessageFlags,
  SlashCommandBuilder,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  type SlashCommandSubcommandsOnlyBuilder,
} from 'discord.js';
import { handleClubRoles, clubRolesCommandData } from '../club-roles.js';
import { fnCommandData, handleFn, handleFnAutocomplete } from '../fn.js';
import { respondToAutocomplete } from '../../discord/errors.js';
import { asLegacyChatInput } from './adapter.js';
import { handleCompositeComponent } from './component-router.js';
import {
  appendSubcommandGroups,
  appendSubcommands,
  groupWithSubcommands,
  sourceOptions,
} from './option-copy.js';

async function replyUnknown(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!interaction.replied && !interaction.deferred) {
    await interaction.reply({
      content: 'Unknown /fn action.',
      flags: MessageFlags.Ephemeral,
    });
  }
}

const fnBuilder = new SlashCommandBuilder()
  .setName('fn')
  .setDescription('Ranked roles, automatic roles, nickname sync and club-rank roles');

const fnOptions = sourceOptions(fnCommandData);
appendSubcommands(fnBuilder as never, fnOptions);
appendSubcommandGroups(fnBuilder as never, fnOptions);

export const fnAnchorData: SlashCommandSubcommandsOnlyBuilder = fnBuilder.addSubcommandGroup(() =>
  groupWithSubcommands(
    clubRolesCommandData,
    'club-roles',
    'Configure Discord roles from verified club ranks',
  ),
);

export async function handleFnAnchor(interaction: ChatInputCommandInteraction): Promise<void> {
  const group = interaction.options.getSubcommandGroup(false);
  const subcommand = interaction.options.getSubcommand(false);

  if (group === 'club-roles' || group === 'club_roles') {
    if (subcommand === null) {
      await replyUnknown(interaction);
      return;
    }
    await handleClubRoles(asLegacyChatInput(interaction, { group: null, subcommand }));
    return;
  }

  await handleFn(interaction);
}

/** /fn owns the original fn and club-role component prefixes. */
export const handleFnAnchorComponent = handleCompositeComponent;

/** /fn nickname and /fn club-roles expose club autocomplete. */
export async function handleFnAnchorAutocomplete(
  interaction: AutocompleteInteraction,
): Promise<void> {
  const group = interaction.options.getSubcommandGroup(false);
  if (group === 'club-roles' || group === 'club_roles') {
    // Club-rank commands take rank choices, not a free-text autocomplete.
    await respondToAutocomplete(interaction, []);
    return;
  }
  await handleFnAutocomplete(interaction);
}
