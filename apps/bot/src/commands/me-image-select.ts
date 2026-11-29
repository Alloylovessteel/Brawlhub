import { brawlTagSchema, discordIdSchema } from '@brawlhub/shared';
import { ActionRowBuilder, StringSelectMenuBuilder } from 'discord.js';
import {
  ME_IMAGE_MODE_CHOICES,
  isMeImageMode,
  type MeImageMode,
} from './me-image-modes.js';

export interface MeImageSelectAction {
  /** Normalized player tag embedded by the verified caller's original post. */
  readonly tag: string;
  /** Discord user id bound to the selector so nobody else can drive it. */
  readonly userId: string;
}

/** Build the actor-bound custom ID for an in-message `/me image` picker. */
export function meImageSelectCustomId(tag: string, userId: string): string | null {
  const parsedTag = brawlTagSchema.safeParse(tag);
  const parsedUserId = discordIdSchema.safeParse(userId);
  if (!parsedTag.success || !parsedUserId.success) return null;
  return `me:image:${parsedTag.data}:${parsedUserId.data}`;
}

/** Read an image picker ID. The selected mode arrives in the interaction values. */
export function parseMeImageSelectCustomId(customId: string): MeImageSelectAction | null {
  const parts = customId.split(':');
  if (parts.length !== 4 || parts[0] !== 'me' || parts[1] !== 'image') return null;
  const tag = brawlTagSchema.safeParse(parts[2]);
  const userId = discordIdSchema.safeParse(parts[3]);
  if (!tag.success || !userId.success) return null;
  return { tag: tag.data, userId: userId.data };
}

/** Build the dropdown attached to a posted `/me image` card. */
export function meImageSelectRow(
  tag: string,
  userId: string,
  mode: MeImageMode,
): ActionRowBuilder<StringSelectMenuBuilder> | null {
  const customId = meImageSelectCustomId(tag, userId);
  if (customId === null) return null;
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(customId)
      .setPlaceholder('Switch player card view')
      .addOptions(
        ME_IMAGE_MODE_CHOICES.map((choice) => ({
          label: choice.name,
          value: choice.value,
          default: choice.value === mode,
        })),
      )
      .setMinValues(1)
      .setMaxValues(1),
  );
}

/** Read the chosen preset from a select-menu interaction. */
export function selectedMeImageMode(values: readonly string[]): MeImageMode | null {
  const value = values[0];
  return isMeImageMode(value) ? value : null;
}
