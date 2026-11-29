import {
  ActionRowBuilder,
  AttachmentBuilder,
  EmbedBuilder,
  StringSelectMenuBuilder,
} from 'discord.js';
import { fetchBrawlToolsClubChart, fetchBrawlToolsClubImage, loadClubHistoryContext } from '../clubs/brawltools-enrichment.js';
import { buildCompareEmbed } from '../clubs/embed';
import { loadCompareView } from '../clubs/service';
import type { ClubLookupFailure } from '../clubs/types';
import { getBotConfig } from '../config.js';
import { cleanTag, escapeMarkdown } from '../discord/format.js';
import { chartFailureMessage, loadOrRenderChart } from '../images/chart-service.js';
import {
  clubCompareSelectRow,
  clubVisualSelectRow,
  type ClubCompareMenuMode,
  type ClubVisualMode,
} from './club-image-select.js';

/** Reply shape shared by the slash command and the attached dropdown. */
export interface ClubVisualPayload {
  readonly content?: string;
  readonly embeds?: readonly EmbedBuilder[];
  readonly files: readonly AttachmentBuilder[];
  readonly components: readonly ActionRowBuilder<StringSelectMenuBuilder>[];
}

export type ClubVisualResult =
  | { readonly kind: 'ok'; readonly payload: ClubVisualPayload }
  | { readonly kind: 'failure'; readonly content: string }
  | { readonly kind: 'lookup-failure'; readonly failure: ClubLookupFailure };

/** Build one `/clubs overview` image/chart reply with its preset dropdown. */
export async function buildClubOverviewVisualReply(input: {
  readonly guildId: string;
  readonly userId: string;
  readonly tag: string;
  readonly mode: ClubVisualMode;
}): Promise<ClubVisualResult> {
  if (input.mode === 'image') {
    const png = await fetchBrawlToolsClubImage(input.tag, 1);
    if (png !== null) {
      const selector = clubVisualSelectRow(input.guildId, input.userId, input.tag, 'image');
      return {
        kind: 'ok',
        payload: {
          content: `Image by BrawlTools · club \`#${input.tag}\``,
          files: [new AttachmentBuilder(png, { name: `brawlhub-club-${input.tag}-image.png` })],
          components: selector === null ? [] : [selector],
        },
      };
    }
  }

  const option = input.mode === 'activity' ? 'activity' : 'trophies';
  const result = await loadOrRenderChart({
    guildId: input.guildId,
    kind: 'club',
    tag: input.tag,
    option,
    period: '90d',
  });
  if (result.kind === 'failure') {
    return { kind: 'failure', content: chartFailureMessage(result.failure) };
  }

  // If BrawlTools had no club image, the visible fallback is a chart and the
  // selected option should say so instead of leaving "Club Image" highlighted.
  const selectedMode = input.mode === 'image' ? 'trophies' : input.mode;
  const selector = clubVisualSelectRow(input.guildId, input.userId, input.tag, selectedMode);
  const label = input.mode === 'activity' ? 'member history' : 'trophy history';
  return {
    kind: 'ok',
    payload: {
      content:
        result.image.source === 'brawltools'
          ? `Image by BrawlTools · club \`#${input.tag}\``
          : `Stored ${label} for club \`#${input.tag}\``,
      files: [new AttachmentBuilder(result.image.png, { name: result.image.fileName })],
      components: selector === null ? [] : [selector],
    },
  };
}

/** Build one `/clubs compare` reply with its in-message view dropdown. */
export async function buildClubCompareReply(input: {
  readonly guildId: string | null;
  readonly userId: string;
  readonly firstTag: string;
  readonly secondTag: string;
  readonly mode: ClubCompareMenuMode;
}): Promise<ClubVisualResult> {
  const config = getBotConfig();
  const result = await loadCompareView({
    firstTag: input.firstTag,
    secondTag: input.secondTag,
    guildId: input.guildId,
    seasonStartIso: config.seasonStartIso,
  });
  if (result.kind !== 'ok') return { kind: 'lookup-failure', failure: result };

  const embed = buildCompareEmbed(result.value, config);
  const tags = [result.value.first.club.tag, result.value.second.club.tag];
  const selector = clubCompareSelectRow(
    input.guildId,
    input.userId,
    cleanTag(input.firstTag),
    cleanTag(input.secondTag),
    input.mode,
  );
  const components = selector === null ? [] : [selector];

  if (input.mode === 'history') {
    const contexts = await Promise.all(
      tags.map(async (tag) => ({
        tag,
        context: await loadClubHistoryContext(tag, '30d', {
          seasonStartIso: config.seasonStartIso,
        }),
      })),
    );
    const lines = contexts.flatMap(({ tag, context }) =>
      context === null ? [] : [`**#${escapeMarkdown(cleanTag(tag))}**`, context],
    );
    return {
      kind: 'ok',
      payload: {
        ...(lines.length === 0 ? {} : { content: lines.join('\n').slice(0, 1900) }),
        embeds: [embed],
        files: [],
        components,
      },
    };
  }

  if (input.mode === 'chart' || input.mode === 'image') {
    const option = input.mode === 'chart' ? 3 : 1;
    const images = await Promise.all(
      tags.map(async (tag) =>
        input.mode === 'chart'
          ? fetchBrawlToolsClubChart(tag, option)
          : fetchBrawlToolsClubImage(tag, option),
      ),
    );
    const files = images.flatMap((png, index) =>
      png === null
        ? []
        : [
            new AttachmentBuilder(png, {
              name: `brawlhub-club-${cleanTag(tags[index] ?? 'club')}-${input.mode}.png`,
            }),
          ],
    );
    if (files.length > 0) {
      return {
        kind: 'ok',
        payload: {
          content: `Image${files.length === 2 ? 's' : ''} by BrawlTools · stored official comparison below`,
          embeds: [embed],
          files,
          components,
        },
      };
    }
  }

  return {
    kind: 'ok',
    payload: { embeds: [embed], files: [], components },
  };
}
