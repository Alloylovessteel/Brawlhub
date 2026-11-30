import {
  createBrawlToolsClient,
  hasBrawlToolsApiKey,
  type BrawlToolsClient,
  type BrawlToolsPlayerSummary,
  type BrawlToolsRankedHistory,
  type BrawlToolsTrophySeason,
} from '../brawltools/client.js';

/**
 * Optional BrawlTools history for the BrawlTools-style `/me` pages.
 *
 * Every field is nullable. Official and stored official data remain the source
 * of truth; these values only fill ranked/season history that local snapshots
 * cannot prove, and `credited` is true only when at least one value was used.
 */
export interface MeBrawlToolsView {
  readonly ranked: BrawlToolsRankedHistory | null;
  readonly seasons: readonly BrawlToolsTrophySeason[] | null;
  readonly credited: boolean;
}

export const EMPTY_ME_BRAWLTOOLS_VIEW: MeBrawlToolsView = {
  ranked: null,
  seasons: null,
  credited: false,
};

export interface MeBrawlToolsOptions {
  readonly tools?: BrawlToolsClient;
  readonly apiKey?: string | null;
  /** Test/ops override; when omitted the key is read from the environment. */
  readonly configured?: boolean;
}

/** Free summary fields used only when official stored data cannot supply them. */
export interface MeClassicToolsView {
  readonly summary: BrawlToolsPlayerSummary | null;
}

export const EMPTY_ME_CLASSIC_TOOLS_VIEW: MeClassicToolsView = {
  summary: null,
};

/**
 * Load the text-only Classic Player card enrichment. Official/stored values
 * always win in the embed builder; the builder decides whether this summary
 * was actually used before crediting BrawlTools.
 */
export async function loadMeClassicToolsView(
  tag: string,
  options: MeBrawlToolsOptions = {},
): Promise<MeClassicToolsView> {
  const apiKeyOption = options.apiKey === undefined ? {} : { apiKey: options.apiKey };
  const configured =
    options.configured ??
    (options.tools !== undefined ? true : hasBrawlToolsApiKey(apiKeyOption));
  if (!configured) return EMPTY_ME_CLASSIC_TOOLS_VIEW;

  const tools = options.tools ?? createBrawlToolsClient(apiKeyOption);
  try {
    return { summary: await tools.fetchPlayerSummary(tag) };
  } catch {
    return EMPTY_ME_CLASSIC_TOOLS_VIEW;
  }
}

/** Load the two BrawlTools history pages used by `/me history` and `/me season`. */
export async function loadMeBrawlToolsView(
  tag: string,
  options: MeBrawlToolsOptions = {},
): Promise<MeBrawlToolsView> {
  const apiKeyOption = options.apiKey === undefined ? {} : { apiKey: options.apiKey };
  const configured =
    options.configured ??
    (options.tools !== undefined ? true : hasBrawlToolsApiKey(apiKeyOption));
  if (!configured) return EMPTY_ME_BRAWLTOOLS_VIEW;

  const tools = options.tools ?? createBrawlToolsClient(apiKeyOption);
  const [rankedResult, seasonsResult] = await Promise.allSettled([
    tools.fetchRankedHistory(tag, { limit: 12 }),
    tools.fetchTrophySeasonHistory(tag, { limit: 12 }),
  ]);
  const ranked = rankedResult.status === 'fulfilled' ? rankedResult.value : null;
  const seasons = seasonsResult.status === 'fulfilled' ? seasonsResult.value : null;
  return {
    ranked,
    seasons,
    credited:
      (ranked !== null && (ranked.entries > 0 || ranked.seasons.length > 0)) ||
      (seasons !== null && seasons.length > 0),
  };
}
