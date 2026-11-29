import { ActionRowBuilder, StringSelectMenuBuilder } from 'discord.js';

export const CLUB_VISUAL_MODES = ['image', 'trophies', 'activity'] as const;
export type ClubVisualMode = (typeof CLUB_VISUAL_MODES)[number];

export const CLUB_COMPARE_MODES = ['summary', 'history', 'chart', 'image'] as const;
export type ClubCompareMenuMode = (typeof CLUB_COMPARE_MODES)[number];

export const CLUB_VISUAL_CHOICES: ReadonlyArray<{
  readonly name: string;
  readonly value: ClubVisualMode;
}> = [
  { name: 'Club Image', value: 'image' },
  { name: 'Trophy Chart', value: 'trophies' },
  { name: 'Member Chart', value: 'activity' },
];

export const CLUB_COMPARE_CHOICES: ReadonlyArray<{
  readonly name: string;
  readonly value: ClubCompareMenuMode;
}> = [
  { name: 'Summary', value: 'summary' },
  { name: 'History', value: 'history' },
  { name: 'Chart', value: 'chart' },
  { name: 'Image', value: 'image' },
];

/** IDs are exact-match bindings, not secrets; keep them free of delimiters. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface ClubVisualSelectAction {
  readonly guildId: string;
  readonly userId: string;
  readonly tag: string;
}

export interface ClubCompareSelectAction {
  readonly guildId: string;
  readonly userId: string;
  readonly firstTag: string;
  readonly secondTag: string;
}

function safeId(value: string | null | undefined): string | null {
  return value !== null && value !== undefined && SAFE_ID.test(value) ? value : null;
}

/** Build the guild- and actor-bound custom ID for a club overview visual. */
export function clubVisualSelectCustomId(
  guildId: string,
  userId: string,
  tag: string,
): string | null {
  const guild = safeId(guildId);
  const user = safeId(userId);
  const clubTag = safeId(tag);
  if (guild === null || user === null || clubTag === null) return null;
  return `clubs:view:${guild}:${user}:${clubTag}`;
}

export function parseClubVisualSelectCustomId(customId: string): ClubVisualSelectAction | null {
  const parts = customId.split(':');
  if (parts.length !== 5 || parts[0] !== 'clubs' || parts[1] !== 'view') return null;
  const guildId = safeId(parts[2]);
  const userId = safeId(parts[3]);
  const tag = safeId(parts[4]);
  if (guildId === null || userId === null || tag === null) return null;
  return { guildId, userId, tag };
}

/** Build the guild- and actor-bound custom ID for a club comparison visual. */
export function clubCompareSelectCustomId(
  guildId: string,
  userId: string,
  firstTag: string,
  secondTag: string,
): string | null {
  const guild = safeId(guildId);
  const user = safeId(userId);
  const first = safeId(firstTag);
  const second = safeId(secondTag);
  if (guild === null || user === null || first === null || second === null) return null;
  return `clubs:compare-view:${guild}:${user}:${first}:${second}`;
}

export function parseClubCompareSelectCustomId(customId: string): ClubCompareSelectAction | null {
  const parts = customId.split(':');
  if (parts.length !== 6 || parts[0] !== 'clubs' || parts[1] !== 'compare-view') return null;
  const guildId = safeId(parts[2]);
  const userId = safeId(parts[3]);
  const firstTag = safeId(parts[4]);
  const secondTag = safeId(parts[5]);
  if (guildId === null || userId === null || firstTag === null || secondTag === null) return null;
  return { guildId, userId, firstTag, secondTag };
}

function selectRow(
  customId: string,
  placeholder: string,
  choices: ReadonlyArray<{ readonly name: string; readonly value: string }>,
  selected: string,
): ActionRowBuilder<StringSelectMenuBuilder> {
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(customId)
      .setPlaceholder(placeholder)
      .addOptions(
        choices.map((choice) => ({
          label: choice.name,
          value: choice.value,
          default: choice.value === selected,
        })),
      )
      .setMinValues(1)
      .setMaxValues(1),
  );
}

/** Dropdown attached to `/clubs overview` image and chart replies. */
export function clubVisualSelectRow(
  guildId: string,
  userId: string,
  tag: string,
  mode: ClubVisualMode,
): ActionRowBuilder<StringSelectMenuBuilder> | null {
  const customId = clubVisualSelectCustomId(guildId, userId, tag);
  return customId === null
    ? null
    : selectRow(customId, 'Switch club visual', CLUB_VISUAL_CHOICES, mode);
}

/** Dropdown attached to `/clubs compare` image, chart and text replies. */
export function clubCompareSelectRow(
  guildId: string | null,
  userId: string,
  firstTag: string,
  secondTag: string,
  mode: ClubCompareMenuMode,
): ActionRowBuilder<StringSelectMenuBuilder> | null {
  if (guildId === null) return null;
  const customId = clubCompareSelectCustomId(guildId, userId, firstTag, secondTag);
  return customId === null
    ? null
    : selectRow(customId, 'Switch comparison view', CLUB_COMPARE_CHOICES, mode);
}

export function isClubVisualMode(value: string): value is ClubVisualMode {
  return (CLUB_VISUAL_MODES as readonly string[]).includes(value);
}

export function isClubCompareMode(value: string): value is ClubCompareMenuMode {
  return (CLUB_COMPARE_MODES as readonly string[]).includes(value);
}

export function selectedClubVisualMode(values: readonly string[]): ClubVisualMode | null {
  const value = values[0];
  return value !== undefined && isClubVisualMode(value) ? value : null;
}

export function selectedClubCompareMode(values: readonly string[]): ClubCompareMenuMode | null {
  const value = values[0];
  return value !== undefined && isClubCompareMode(value) ? value : null;
}
