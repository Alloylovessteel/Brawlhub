import {
  MessageFlags,
  SlashCommandBuilder,
  SlashCommandSubcommandBuilder,
  type ChatInputCommandInteraction,
  type ModalSubmitInteraction,
  type SlashCommandSubcommandsOnlyBuilder,
} from 'discord.js';
import { handleAudit } from '../audit.js';
import { handleAuto, autoCommandData } from '../auto.js';
import { handleInactivity, inactivityCommandData } from '../inactivity.js';
import { handleSettings, handleSettingsModal, settingsCommandData } from '../settings.js';
import { handleSyncCommand, syncCommandData } from '../sync.js';
import { handleUpdate } from '../update.js';
import { asLegacyChatInput } from './adapter.js';
import { handleCompositeComponent } from './component-router.js';
import {
  appendSubcommands,
  groupWithSubcommands,
  sourceOptions,
  subcommandFromSource,
} from './option-copy.js';

function bare(name: string, description: string): SlashCommandSubcommandBuilder {
  return new SlashCommandSubcommandBuilder().setName(name).setDescription(description);
}

async function replyUnknown(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!interaction.replied && !interaction.deferred) {
    await interaction.reply({
      content: 'Unknown settings action.',
      flags: MessageFlags.Ephemeral,
    });
  }
}

const settingsBuilder = new SlashCommandBuilder()
  .setName('settings')
  .setDescription('Guild settings, reports, sync, automation and read-only audit access');

appendSubcommands(settingsBuilder as never, sourceOptions(settingsCommandData));

export const settingsAnchorData: SlashCommandSubcommandsOnlyBuilder = settingsBuilder
  .addSubcommandGroup(() =>
    groupWithSubcommands(syncCommandData, 'sync', 'Run or inspect BrawlHub club synchronisation'),
  )
  .addSubcommandGroup(() =>
    groupWithSubcommands(
      inactivityCommandData,
      'inactivity',
      'Configure the scheduled club inactivity digest',
    ),
  )
  .addSubcommandGroup((group) =>
    group
      .setName('audit')
      .setDescription('View the read-only BrawlHub audit log')
      .addSubcommand(() => bare('view', 'Show the latest audit log entries')),
  )
  .addSubcommandGroup((group) =>
    group
      .setName('automation')
      .setDescription('Set up BrawlHub verification channels and managed roles')
      .addSubcommand(() =>
        subcommandFromSource(
          autoCommandData,
          'setup',
          'setup',
          'Preview, create or reuse verification channels and auto roles',
        ),
      ),
  )
  .addSubcommand(() =>
    bare('refresh-roles', 'Refresh ranked and declarative auto roles from stored official data'),
  );

export async function handleSettingsAnchor(interaction: ChatInputCommandInteraction): Promise<void> {
  const group = interaction.options.getSubcommandGroup(false);
  const subcommand = interaction.options.getSubcommand(false);

  if (group === 'sync') {
    await handleSyncCommand(asLegacyChatInput(interaction, { group: null, subcommand }));
    return;
  }
  if (group === 'inactivity') {
    await handleInactivity(asLegacyChatInput(interaction, { group: null, subcommand }));
    return;
  }
  if (group === 'audit') {
    await handleAudit(asLegacyChatInput(interaction, { group: null, subcommand: 'view' }));
    return;
  }
  if (group === 'automation') {
    if (subcommand === 'setup') {
      await handleAuto(asLegacyChatInput(interaction, { group: null, subcommand }));
      return;
    }
    await replyUnknown(interaction);
    return;
  }
  if (subcommand === 'refresh-roles') {
    await handleUpdate(asLegacyChatInput(interaction, { group: null, subcommand: null }));
    return;
  }

  await handleSettings(interaction);
}

/** Settings owns the original settings, audit, auto and update component IDs. */
export const handleSettingsAnchorComponent = handleCompositeComponent;

/** Forward the per-club nickname prefix modal to /settings. */
export async function handleSettingsAnchorModal(
  interaction: ModalSubmitInteraction,
): Promise<void> {
  await handleSettingsModal(interaction);
}
