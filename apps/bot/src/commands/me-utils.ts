import type { ChatInputCommandInteraction } from 'discord.js';
import { findVerifiedPlayerForDiscordUser } from '../verification/index.js';

export type MeSubcommand = 'profile' | 'image';

export type VerifiedTagResolution =
  | { readonly kind: 'ok'; readonly tag: string }
  | { readonly kind: 'no-verified' }
  | { readonly kind: 'lookup-error' };

export type MeTagResolution = VerifiedTagResolution;

/**
 * Resolve a player tag for a verified Discord user. Verification is mandatory:
 * `tag:` is only an override for users who already have a verified player,
 * never a way to bypass verification.
 */
export async function resolveVerifiedTagForUser(
  userId: string,
  suppliedTag?: string | null,
): Promise<VerifiedTagResolution> {
  try {
    const verified = await findVerifiedPlayerForDiscordUser(userId);
    if (verified === null) return { kind: 'no-verified' };
    const supplied = suppliedTag?.trim() ?? '';
    return { kind: 'ok', tag: supplied !== '' ? supplied : verified.tag };
  } catch {
    return { kind: 'lookup-error' };
  }
}

/** Resolve the tag from a slash command, preserving the verified-account contract. */
export async function resolveVerifiedTag(
  interaction: ChatInputCommandInteraction,
): Promise<VerifiedTagResolution> {
  return resolveVerifiedTagForUser(interaction.user.id, interaction.options.getString('tag'));
}

/** Resolve the `/me` tag without changing its verified-account contract. */
export async function resolveMeTag(
  interaction: ChatInputCommandInteraction,
  _subcommand: MeSubcommand,
): Promise<MeTagResolution> {
  return resolveVerifiedTag(interaction);
}

/** Safe, user-facing message when a verified player cannot be resolved. */
export function verifiedTagErrorMessage(
  resolution: Exclude<VerifiedTagResolution, { readonly kind: 'ok' }>,
  command: string,
): string {
  if (resolution.kind === 'no-verified') {
    return (
      'You do not have a verified Brawl Stars player yet. Use ' +
      '`/verify tag tag:YOURTAG` to link one before using ' +
      `\`${command}\`.`
    );
  }
  return 'Could not read your verified player right now. Please try again shortly.';
}

/** Safe, user-facing message for a failed verified-account lookup in `/me`. */
export function meTagErrorMessage(
  resolution: Exclude<MeTagResolution, { readonly kind: 'ok' }>,
  subcommand: MeSubcommand,
): string {
  return verifiedTagErrorMessage(resolution, `/me ${subcommand}`);
}
