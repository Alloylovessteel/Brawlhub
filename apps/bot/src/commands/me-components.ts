import { randomUUID } from 'node:crypto';
import { createLogger } from '@brawlhub/logging';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  type InteractionEditReplyOptions,
} from 'discord.js';
import { getBotConfig } from '../config';
import type { CommandComponentInteraction } from '../discord/interactions.js';
import { replyWithSafeError } from '../discord/errors';
import {
  buildPaginationRowWithState,
  isPaginationButtonWithState,
  paginate,
  parsePaginationCustomIdWithState,
} from '../discord/pagination';
import { resolveBrawlerPortraitUrl, resolvePlayerIconUrl } from '../metadata/assets.js';
import { loadMeBrawlToolsView } from '../players/brawltools-enrichment.js';
import { listLinkedAccounts } from '../verification/index.js';
import { buildMeImageReply } from './me-image.js';
import { ME_IMAGE_MODE_CHOICES, type MeImageMode } from './me-image-modes.js';
import {
  parseMeImageSelectCustomId,
  selectedMeImageMode,
  type MeImageSelectAction,
} from './me-image-select.js';
import { meTagErrorMessage, resolveVerifiedTagForUser } from './me-utils.js';
import { playerLookupFailureMessage } from './player-utils.js';
import {
  createPersistentSession,
  deletePersistentSession,
  listPersistentReplays,
  listPersistentSessions,
  persistVoid,
  recordPersistentReplay,
  takePersistentSession,
} from '../state/index.js';
import {
  buildMeAccountsEmbed,
  buildMeActivityEmbed,
  buildMeBrawlersEmbed,
  buildMeHistoryEmbed,
  buildMeMoreEmbed,
  buildMeSeasonEmbed,
  buildMeSummaryEmbed,
} from '../players/embed';
import {
  loadPlayerBattles,
  loadPlayerBrawlers,
  loadPlayerClubs,
  loadPlayerHistory,
  loadPlayerProfile,
} from '../players/service';
import type { PlayerLookupFailure } from '../players/types';

const logger = createLogger('bot');
const PAGE_SIZE = 10;
const SESSION_TTL_MS = 10 * 60 * 1000;
/** Discord can deliver the same button press twice; ignore an identical replay. */
const REPLAY_WINDOW_MS = 5 * 1000;

/** Canonical BrawlTools-style pages shown as navigation buttons. */
export const ME_SECTIONS = [
  'start',
  'brawlers',
  'activity',
  'history',
  'season',
  'accounts',
] as const;
/** Older custom IDs remain valid until their short-lived session expires. */
export type MeSection = (typeof ME_SECTIONS)[number] | 'summary' | 'more';

export const ME_SECTION_LABELS: Readonly<Record<MeSection, string>> = {
  start: 'Start',
  brawlers: 'Brawlers',
  activity: 'Activity',
  history: 'History',
  season: 'Season',
  accounts: 'Accounts',
  summary: 'Start',
  more: 'More',
};

export function isMeSection(value: string): value is MeSection {
  return Object.prototype.hasOwnProperty.call(ME_SECTION_LABELS, value);
}

export function normalizeMeSection(value: MeSection): MeSection {
  return value === 'summary' ? 'start' : value;
}

export interface MeSession {
  readonly guildId: string;
  readonly userId: string;
  readonly tag: string;
  readonly section: MeSection;
  readonly page: number;
  readonly expiresAt: number;
}

export type MeSessionInput = Omit<MeSession, 'expiresAt'>;

const SESSION_COMMAND = 'me';
const REPLAY_COMMAND = 'me';
const SESSION_KIND = 'single-use';

const sessions = new Map<string, MeSession>();

interface ReplayEntry {
  readonly guildId: string;
  readonly userId: string;
  readonly expiresAt: number;
}

const consumedClicks = new Map<string, ReplayEntry>();

/** Hydrate the synchronous mirrors from Supabase when a service role is configured. */
function hydrateMeMirrors(): void {
  persistVoid(
    listPersistentSessions({ command: SESSION_COMMAND })
      .then((rows) => {
        for (const row of rows) {
          const session = row.payload as unknown as MeSession;
          if (
            typeof session.guildId === 'string' &&
            typeof session.userId === 'string' &&
            typeof session.tag === 'string' &&
            typeof session.expiresAt === 'number' &&
            session.expiresAt > Date.now()
          ) {
            sessions.set(row.nonce, session);
          }
        }
      })
      .catch(() => undefined),
    'hydrate /me sessions',
  );
  persistVoid(
    listPersistentReplays()
      .then((rows) => {
        for (const row of rows) {
          if (row.guildId === '' || row.actionKey.length === 0) continue;
          consumedClicks.set(`${row.nonce}:${row.actionKey}`, {
            guildId: row.guildId,
            userId: row.actorDiscordUserId,
            expiresAt: row.expiresAt,
          });
        }
      })
      .catch(() => undefined),
    'hydrate /me replays',
  );
}

hydrateMeMirrors();

function pruneExpiredSessions(now: number): void {
  for (const [nonce, session] of sessions) {
    if (session.expiresAt <= now) sessions.delete(nonce);
  }
  for (const [key, entry] of consumedClicks) {
    if (entry.expiresAt <= now) consumedClicks.delete(key);
  }
}

function replayKey(nonce: string, action: string): string {
  return `${nonce}:${action}`;
}

/** Only the same actor, guild and button may replay a just-consumed nonce. */
function isDuplicateMeClick(
  interaction: CommandComponentInteraction,
  nonce: string | null,
  action: string | null,
): boolean {
  if (nonce === null || action === null || interaction.guildId === null) return false;
  const key = replayKey(nonce, action);
  const entry = consumedClicks.get(key);
  if (entry === undefined) return false;
  if (entry.expiresAt <= Date.now()) {
    consumedClicks.delete(key);
    return false;
  }
  return entry.guildId === interaction.guildId && entry.userId === interaction.user.id;
}

function rememberMeClick(
  interaction: CommandComponentInteraction,
  nonce: string,
  action: string,
): void {
  if (interaction.guildId === null) return;
  pruneExpiredSessions(Date.now());
  const expiresAt = Date.now() + REPLAY_WINDOW_MS;
  consumedClicks.set(replayKey(nonce, action), {
    guildId: interaction.guildId,
    userId: interaction.user.id,
    expiresAt,
  });
  persistVoid(
    recordPersistentReplay({
      guildId: interaction.guildId,
      actorDiscordUserId: interaction.user.id,
      nonce,
      actionKey: action,
      expiresAt,
    }),
    'remember /me click',
  );
}

async function acknowledgeDuplicate(interaction: CommandComponentInteraction): Promise<void> {
  if (!interaction.deferred && !interaction.replied) await interaction.deferUpdate();
  await interaction.editReply({
    content: 'That button was already handled. Run /me profile again for a fresh view.',
    embeds: [],
    components: [],
    allowedMentions: { parse: [] },
  });
}

/** Create a single-use, actor- and guild-bound `/me` component session. */
export function createMeSession(input: MeSessionInput): string {
  pruneExpiredSessions(Date.now());
  const nonce = randomUUID().replace(/-/g, '').slice(0, 16);
  const session: MeSession = { ...input, expiresAt: Date.now() + SESSION_TTL_MS };
  sessions.set(nonce, session);
  persistVoid(
    createPersistentSession({
      guildId: session.guildId,
      command: SESSION_COMMAND,
      kind: SESSION_KIND,
      actorDiscordUserId: session.userId,
      nonce,
      payload: session as unknown as Record<string, unknown>,
      expiresAt: session.expiresAt,
    }),
    'create /me session',
  );
  return nonce;
}

/** Read and consume a session. A stale or cross-user click cannot be reused. */
export function readMeSession(
  interaction: CommandComponentInteraction,
  nonce: string | null,
): MeSession | null {
  if (nonce === null) return null;
  const session = sessions.get(nonce);
  if (session === undefined) return null;
  if (session.expiresAt <= Date.now()) {
    sessions.delete(nonce);
    return null;
  }

  const guildId = interaction.guildId;
  if (guildId === null || session.guildId !== guildId || session.userId !== interaction.user.id) {
    return null;
  }

  // Only the bound actor in the bound guild consumes the nonce. A stray click
  // from someone else must not invalidate a live view.
  sessions.delete(nonce);
  persistVoid(
    takePersistentSession({
      guildId,
      command: SESSION_COMMAND,
      actorDiscordUserId: interaction.user.id,
      nonce,
    }),
    'take /me session',
  );
  return session;
}

export function deleteMeSession(nonce: string): void {
  const session = sessions.get(nonce);
  sessions.delete(nonce);
  if (session === undefined) return;
  persistVoid(
    deletePersistentSession({
      guildId: session.guildId,
      command: SESSION_COMMAND,
      actorDiscordUserId: session.userId,
      nonce,
    }),
    'delete /me session',
  );
}

function parseSectionCustomId(customId: string): { section: MeSection; nonce: string } | null {
  const parts = customId.split(':');
  if (parts.length !== 4 || parts[0] !== 'me' || parts[1] !== 'section') return null;
  const section = parts[2];
  const nonce = parts[3];
  if (section === undefined || nonce === undefined || nonce === '' || !isMeSection(section)) {
    return null;
  }
  return { section, nonce };
}

function sectionRows(
  nonce: string,
  active: MeSection,
): ActionRowBuilder<ButtonBuilder>[] {
  const activeSection = normalizeMeSection(active);
  const buttons = ME_SECTIONS.map((section) =>
    new ButtonBuilder()
      .setCustomId(`me:section:${section}:${nonce}`)
      .setLabel(ME_SECTION_LABELS[section])
      .setStyle(section === activeSection ? ButtonStyle.Primary : ButtonStyle.Secondary),
  );
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  for (let index = 0; index < buttons.length; index += 3) {
    rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(index, index + 3)));
  }
  return rows;
}

export interface MePayload {
  readonly embeds: EmbedBuilder[];
  readonly components: ActionRowBuilder<ButtonBuilder>[];
  /** Credit/caption for the attached profile card, including BrawlTools credit when used. */
  readonly content?: string | null;
  /** The BrawlTools-style profile PNG, with the local renderer as fallback. */
  readonly files?: readonly AttachmentBuilder[];
}

export type MeBuildResult =
  | { readonly kind: 'ok'; readonly payload: MePayload }
  | { readonly kind: 'lookup-failure'; readonly failure: PlayerLookupFailure };

/** Load one `/me` section using the guild context from the interaction. */
export async function buildMeResponse(
  session: MeSessionInput,
  nonce: string,
): Promise<MeBuildResult> {
  const config = getBotConfig();
  const guildId = session.guildId;
  const section = normalizeMeSection(session.section);

  if (section === 'accounts') {
    const accounts = (await listLinkedAccounts(session.userId)) ?? [];
    return {
      kind: 'ok',
      payload: {
        embeds: [buildMeAccountsEmbed(accounts, session.tag, config)],
        components: sectionRows(nonce, section),
      },
    };
  }

  if (section === 'start') {
    const result = await loadPlayerProfile({ tag: session.tag, guildId });
    if (result.kind !== 'ok') return { kind: 'lookup-failure', failure: result };
    const iconUrl = await resolvePlayerIconUrl(result.value.player.iconId);

    // Start is the BrawlTools-style player card page. Official profile data is
    // already loaded above; the card builder retries it with the same rules and
    // uses BrawlTools only as a best-effort image enhancement.
    let content: string | null = null;
    let files: readonly AttachmentBuilder[] = [];
    try {
      const card = await buildMeImageReply({
        guildId,
        userId: session.userId,
        tag: session.tag,
        mode: 'profile',
      });
      if (card.kind === 'ok') {
        content = card.payload.content;
        files = card.payload.files;
      }
    } catch (error) {
      // The stored-data summary remains valid; a card failure never breaks /me.
      logger.warn('Could not attach the /me profile card', {
        error: error instanceof Error ? error.message : 'unknown error',
      });
    }

    return {
      kind: 'ok',
      payload: {
        embeds: [buildMeSummaryEmbed(result.value, config, iconUrl)],
        components: sectionRows(nonce, section),
        content,
        files,
      },
    };
  }

  if (section === 'brawlers') {
    const result = await loadPlayerBrawlers({ tag: session.tag, guildId });
    if (result.kind !== 'ok') return { kind: 'lookup-failure', failure: result };
    const page = paginate(result.value.brawlers, session.page, PAGE_SIZE);
    const portraitUrl = await resolveBrawlerPortraitUrl(page.items[0]?.name ?? null);
    const pagination = buildPaginationRowWithState('me', page.page, page.pageCount, nonce);
    const components = sectionRows(nonce, section);
    if (pagination !== null) components.push(pagination);
    return {
      kind: 'ok',
      payload: {
        embeds: [buildMeBrawlersEmbed(result.value, page, config, portraitUrl)],
        components,
      },
    };
  }

  const [history, battles, clubs] = await Promise.all([
    loadPlayerHistory({ tag: session.tag, period: '30d', guildId }),
    loadPlayerBattles({ tag: session.tag, period: '30d', guildId }),
    loadPlayerClubs({ tag: session.tag, guildId }),
  ]);
  const failed = [history, battles, clubs].find((result) => result.kind !== 'ok');
  if (failed !== undefined) {
    return { kind: 'lookup-failure', failure: failed };
  }
  if (history.kind !== 'ok' || battles.kind !== 'ok' || clubs.kind !== 'ok') {
    return { kind: 'lookup-failure', failure: { kind: 'not-found', tag: session.tag } };
  }

  const iconUrl = await resolvePlayerIconUrl(history.value.player.iconId);
  if (session.section === 'more') {
    return {
      kind: 'ok',
      payload: {
        embeds: [
          buildMeMoreEmbed(
            { history: history.value, battles: battles.value, clubs: clubs.value },
            config,
            iconUrl,
          ),
        ],
        components: sectionRows(nonce, section),
      },
    };
  }

  if (section === 'activity') {
    return {
      kind: 'ok',
      payload: {
        embeds: [buildMeActivityEmbed(history.value, battles.value, config, iconUrl)],
        components: sectionRows(nonce, section),
      },
    };
  }

  if (section === 'history' || section === 'season') {
    const enrichment = await loadMeBrawlToolsView(session.tag);
    return {
      kind: 'ok',
      payload: {
        embeds: [
          section === 'history'
            ? buildMeHistoryEmbed(history.value, clubs.value, enrichment, config, iconUrl)
            : buildMeSeasonEmbed(history.value, enrichment, config, iconUrl),
        ],
        components: sectionRows(nonce, section),
      },
    };
  }

  return {
    kind: 'ok',
    payload: {
      embeds: [
        buildMeActivityEmbed(history.value, battles.value, config, iconUrl),
      ],
      components: sectionRows(nonce, section),
    },
  };
}

async function replyExpired(interaction: CommandComponentInteraction): Promise<void> {
  if (!interaction.deferred && !interaction.replied) await interaction.deferUpdate();
  await interaction.editReply({
    content: 'This `/me profile` view has expired. Run `/me profile` again.',
    embeds: [],
    components: [],
    allowedMentions: { parse: [] },
  });
}

async function respondWithSession(
  interaction: CommandComponentInteraction,
  session: MeSession,
): Promise<void> {
  // A click must not outlive verification. Re-run the same verified-account
  // check used by the slash command before loading any section or enrichment.
  const verified = await resolveVerifiedTagForUser(interaction.user.id);
  if (verified.kind !== 'ok') {
    await interaction.editReply({
      content: meTagErrorMessage(verified, 'profile'),
      embeds: [],
      components: [],
      allowedMentions: { parse: [] },
    });
    return;
  }

  const nonce = createMeSession(session);
  const built = await buildMeResponse(session, nonce);
  if (built.kind === 'lookup-failure') {
    deleteMeSession(nonce);
    await interaction.editReply({
      content: 'This player is no longer available in this server.',
      embeds: [],
      components: [],
      allowedMentions: { parse: [] },
    });
    return;
  }
  const editPayload: InteractionEditReplyOptions = {
    ...built.payload,
    allowedMentions: { parse: [] },
  };
  // Keep the profile-card caption/credit visible while navigating sections.
  // Omitting `content` on other pages leaves the existing caption untouched.
  await interaction.editReply(editPayload);
}

async function respondInvalidControl(interaction: CommandComponentInteraction): Promise<void> {
  if (!interaction.deferred && !interaction.replied) await interaction.deferUpdate();
  await interaction.editReply({
    content: 'That control is no longer valid.',
    embeds: [],
    components: [],
    allowedMentions: { parse: [] },
  });
}

/** Short status shown immediately while a preset's image is being prepared. */
function imagePreparingStatus(mode: MeImageMode): string {
  const choice = ME_IMAGE_MODE_CHOICES.find((entry) => entry.value === mode);
  return `Preparing ${choice?.name ?? 'Player Profile'}…`;
}

/** Rebuild a posted `/me image` card from the dropdown's verified selection. */
async function handleMeImageSelection(
  interaction: CommandComponentInteraction,
  action: MeImageSelectAction,
): Promise<void> {
  if (interaction.user.id !== action.userId) {
    await respondInvalidControl(interaction);
    return;
  }
  if (typeof interaction.isStringSelectMenu !== 'function' || !interaction.isStringSelectMenu()) {
    await respondInvalidControl(interaction);
    return;
  }
  const mode = selectedMeImageMode(interaction.values);
  if (mode === null) {
    await respondInvalidControl(interaction);
    return;
  }

  try {
    if (!interaction.deferred && !interaction.replied) await interaction.deferUpdate();
    // The first fetch of a preset can take a few seconds. Replace the old card
    // with a plain status first so the click is visibly acknowledged.
    await interaction.editReply({
      content: imagePreparingStatus(mode),
      embeds: [],
      components: [],
      attachments: [],
      allowedMentions: { parse: [] },
    });
    const resolved = await resolveVerifiedTagForUser(interaction.user.id, action.tag);
    if (resolved.kind !== 'ok') {
      await interaction.editReply({
        content: meTagErrorMessage(resolved, 'image'),
        embeds: [],
        components: [],
        allowedMentions: { parse: [] },
      });
      return;
    }

    const built = await buildMeImageReply({
      guildId: interaction.guildId,
      userId: interaction.user.id,
      tag: resolved.tag,
      mode,
    });
    if (built.kind === 'lookup-failure') {
      await interaction.editReply({
        content: playerLookupFailureMessage(built.failure) ?? 'That player is no longer available.',
        embeds: [],
        components: [],
        allowedMentions: { parse: [] },
      });
      return;
    }
    await interaction.editReply({
      ...built.payload,
      attachments: [],
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    logger.error('Interactive /me image preset switch failed', {
      error: error instanceof Error ? error.message : 'unknown error',
    });
    await replyWithSafeError(interaction);
  }
}

/** Handle Summary/Brawlers/More buttons, image presets and brawler pagination for `/me`. */
export async function handleMeComponent(
  interaction: CommandComponentInteraction,
): Promise<void> {
  const imageAction = parseMeImageSelectCustomId(interaction.customId);
  if (imageAction !== null) {
    await handleMeImageSelection(interaction, imageAction);
    return;
  }

  if (interaction.guildId === null) {
    await replyExpired(interaction);
    return;
  }

  if (isPaginationButtonWithState(interaction, 'me')) {
    const parsed = parsePaginationCustomIdWithState(interaction.customId, 'me');
    const nonce = parsed?.state ?? null;
    const action = parsed === null ? null : `page:${parsed.page}`;
    if (isDuplicateMeClick(interaction, nonce, action)) {
      await acknowledgeDuplicate(interaction);
      return;
    }

    const session = readMeSession(interaction, nonce);
    if (parsed === null || session === null || nonce === null || action === null) {
      await replyExpired(interaction);
      return;
    }
    rememberMeClick(interaction, nonce, action);

    try {
      await interaction.deferUpdate();
      await respondWithSession(interaction, {
        ...session,
        section: 'brawlers',
        page: parsed.page,
      });
    } catch (error) {
      logger.error('Interactive /me pagination failed', {
        error: error instanceof Error ? error.message : 'unknown error',
      });
      await replyWithSafeError(interaction);
    }
    return;
  }

  const action = parseSectionCustomId(interaction.customId);
  const nonce = action?.nonce ?? null;
  const actionKey = action === null ? null : `section:${action.section}`;
  if (isDuplicateMeClick(interaction, nonce, actionKey)) {
    await acknowledgeDuplicate(interaction);
    return;
  }

  const session = readMeSession(interaction, nonce);
  if (action === null || session === null || nonce === null || actionKey === null) {
    await replyExpired(interaction);
    return;
  }
  rememberMeClick(interaction, nonce, actionKey);

  try {
    await interaction.deferUpdate();
    await respondWithSession(interaction, {
      ...session,
      section: action.section,
      page: action.section === 'brawlers' ? session.page : 1,
    });
  } catch (error) {
    logger.error('Interactive /me section switch failed', {
      error: error instanceof Error ? error.message : 'unknown error',
    });
    await replyWithSafeError(interaction);
  }
}
