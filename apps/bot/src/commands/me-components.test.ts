import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatInputCommandInteraction } from 'discord.js';
import type { CommandComponentInteraction } from '../discord/interactions.js';

const GUILD_ID = '1488531664962326571';
const USER_ID = '983248496884875286';

const mocks = vi.hoisted(() => ({
  service: {
    loadPlayerProfile: vi.fn(),
    loadPlayerBrawlers: vi.fn(),
    loadPlayerHistory: vi.fn(),
    loadPlayerBattles: vi.fn(),
    loadPlayerClubs: vi.fn(),
  },
  verification: {
    findVerifiedPlayerForDiscordUser: vi.fn(),
    listLinkedAccounts: vi.fn(),
  },
  brawltools: {
    loadMeBrawlToolsView: vi.fn(),
    loadMeClassicToolsView: vi.fn(),
  },
  image: {
    buildMeImageReply: vi.fn(),
  },
  resolvePlayerIconUrl: vi.fn(async () => null),
  resolveBrawlerPortraitUrl: vi.fn(async () => null),
}));

vi.mock('../config', () => ({ getBotConfig: () => ({}) }));
vi.mock('../players/service', () => mocks.service);
vi.mock('../verification/index', () => mocks.verification);
vi.mock('./me-image.js', () => mocks.image);
vi.mock('../metadata/assets.js', () => ({
  resolvePlayerIconUrl: mocks.resolvePlayerIconUrl,
  resolveBrawlerPortraitUrl: mocks.resolveBrawlerPortraitUrl,
}));
vi.mock('../players/embed', async () => {
  const { EmbedBuilder } = await import('discord.js');
  return {
    buildMeClassicProfileEmbed: vi.fn(() => new EmbedBuilder().setTitle('Classic Player')),
    buildMeBrawlersEmbed: vi.fn(() => new EmbedBuilder().setTitle('Brawlers')),
    buildMeMoreEmbed: vi.fn(() => new EmbedBuilder().setTitle('More')),
    buildMeActivityEmbed: vi.fn(() => new EmbedBuilder().setTitle('Activity')),
    buildMeHistoryEmbed: vi.fn(() => new EmbedBuilder().setTitle('History')),
    buildMeSeasonEmbed: vi.fn(() => new EmbedBuilder().setTitle('Season')),
    buildMeAccountsEmbed: vi.fn(() => new EmbedBuilder().setTitle('Accounts')),
  };
});
vi.mock('../players/brawltools-enrichment.js', () => mocks.brawltools);

import { handleMeComponent } from './me-components.js';
import { handleMe } from './player.js';

function chatInteraction(
  options: Record<string, string | null> = { tag: '#2c0y' },
  guildId: string | null = GUILD_ID,
): ChatInputCommandInteraction {
  const interaction = {
    guildId,
    user: { id: USER_ID, username: 'alpha' },
    options: {
      getSubcommand: vi.fn(() => 'profile'),
      getString: vi.fn((name: string) => options[name] ?? null),
      getFocused: vi.fn(() => ({ name: 'tag', value: '' })),
    },
    deferred: false,
    replied: false,
    deferReply: vi.fn(async () => {
      interaction.deferred = true;
    }),
    editReply: vi.fn(async () => undefined),
    reply: vi.fn(async () => undefined),
    followUp: vi.fn(async () => undefined),
  };
  return interaction as unknown as ChatInputCommandInteraction;
}

function componentInteraction(
  customId: string,
  options: {
    readonly guildId?: string | null;
    readonly userId?: string;
    readonly values?: readonly string[];
  } = {},
): CommandComponentInteraction {
  const interaction = {
    customId,
    guildId: options.guildId === undefined ? GUILD_ID : options.guildId,
    user: { id: options.userId ?? USER_ID },
    values: options.values ?? [],
    deferred: false,
    replied: false,
    isStringSelectMenu: () => customId.startsWith('me:image:'),
    deferUpdate: vi.fn(async () => {
      interaction.deferred = true;
    }),
    editReply: vi.fn(async () => undefined),
  };
  return interaction as unknown as CommandComponentInteraction;
}

interface ReplyPayload {
  readonly content?: string | null;
  readonly embeds?: unknown[];
  readonly components?: Array<{ components: Array<{ data: { custom_id?: string } }> }>;
  readonly files?: readonly unknown[];
  readonly attachments?: readonly unknown[];
  readonly allowedMentions?: { readonly parse?: readonly string[] };
}

function editPayload(interaction: ChatInputCommandInteraction | CommandComponentInteraction): ReplyPayload {
  const calls = (interaction.editReply as ReturnType<typeof vi.fn>).mock.calls;
  return calls.at(-1)?.[0] as ReplyPayload;
}

function customIds(payload: ReplyPayload): string[] {
  return (payload.components ?? [])
    .flatMap((row) => row.components.map((component) => component.data.custom_id))
    .filter((id): id is string => id !== undefined);
}

function nonceFrom(payload: ReplyPayload): string {
  const id = customIds(payload).find((customId) => customId.startsWith('me:section:'));
  expect(id).toBeDefined();
  return (id as string).split(':').at(-1) as string;
}

function embedTitle(payload: ReplyPayload): string | undefined {
  const embed = payload.embeds?.[0] as { toJSON?: () => { title?: string } } | undefined;
  return embed?.toJSON?.().title;
}

const okProfile = () => ({
  kind: 'ok',
  value: { player: { iconId: 28000003 } },
});

const okBrawlers = (count = 12) => ({
  kind: 'ok',
  value: {
    brawlers: Array.from({ length: count }, (_, index) => ({ name: `Brawler ${index}` })),
  },
});

const okStored = () => ({ kind: 'ok', value: { player: { iconId: 28000003 } } });

beforeEach(() => {
  for (const fn of Object.values(mocks.service)) fn.mockReset();
  mocks.resolvePlayerIconUrl.mockReset().mockResolvedValue(null);
  mocks.resolveBrawlerPortraitUrl.mockReset().mockResolvedValue(null);
  mocks.verification.findVerifiedPlayerForDiscordUser.mockReset().mockResolvedValue({ tag: '2C0Y' });
  mocks.verification.listLinkedAccounts.mockReset().mockResolvedValue([
    { tag: '2C0Y', name: 'Alpha', isMain: true, method: 'api_snapshot', verifiedAt: null },
  ]);
  mocks.brawltools.loadMeBrawlToolsView.mockReset().mockResolvedValue({
    ranked: null,
    seasons: null,
    credited: false,
  });
  mocks.brawltools.loadMeClassicToolsView.mockReset().mockResolvedValue({ summary: null });
  mocks.service.loadPlayerProfile.mockResolvedValue(okProfile());
  mocks.service.loadPlayerBrawlers.mockResolvedValue(okBrawlers());
  mocks.service.loadPlayerHistory.mockResolvedValue(okStored());
  mocks.service.loadPlayerBattles.mockResolvedValue(okStored());
  mocks.service.loadPlayerClubs.mockResolvedValue(okStored());
  mocks.image.buildMeImageReply.mockReset().mockResolvedValue({
    kind: 'ok',
    payload: {
      content: 'Player card for Alpha (#2C0Y) • Image by BrawlTools',
      files: [{ name: 'brawlhub-2C0Y.png' }],
      components: [],
    },
  });
});

describe('interactive /me', () => {
  it('requires verification even when a tag is supplied', async () => {
    mocks.verification.findVerifiedPlayerForDiscordUser.mockResolvedValue(null);
    const command = chatInteraction();

    await handleMe(command);

    expect(mocks.service.loadPlayerProfile).not.toHaveBeenCalled();
    expect(editPayload(command).content).toContain('do not have a verified Brawl Stars player');
    expect(editPayload(command).content).toContain('/verify tag');
    expect(editPayload(command).allowedMentions).toEqual({ parse: [] });
  });

  it('creates an actor-bound session and rotates the nonce after a section switch', async () => {
    const command = chatInteraction();
    await handleMe(command);

    const firstPayload = editPayload(command);
    expect(firstPayload.embeds).toHaveLength(1);
    expect(embedTitle(firstPayload)).toBe('Classic Player');
    expect(firstPayload.files).toBeUndefined();
    expect(firstPayload.content).toBeUndefined();
    expect(mocks.brawltools.loadMeClassicToolsView).toHaveBeenCalledWith('#2c0y');
    expect(mocks.image.buildMeImageReply).not.toHaveBeenCalled();
    const firstNonce = nonceFrom(firstPayload);

    const brawlersClick = componentInteraction(`me:section:brawlers:${firstNonce}`);
    await handleMeComponent(brawlersClick);

    expect(mocks.service.loadPlayerBrawlers).toHaveBeenCalledWith({
      tag: '#2c0y',
      guildId: GUILD_ID,
    });
    expect(mocks.resolveBrawlerPortraitUrl).toHaveBeenCalledWith('Brawler 0');
    const secondNonce = nonceFrom(editPayload(brawlersClick));
    expect(secondNonce).not.toBe(firstNonce);

    const replay = componentInteraction(`me:section:summary:${firstNonce}`);
    await handleMeComponent(replay);
    expect(editPayload(replay).content).toContain('expired');
    expect(mocks.service.loadPlayerProfile).toHaveBeenCalledTimes(1);

    const rotatedClick = componentInteraction(`me:section:summary:${secondNonce}`);
    await handleMeComponent(rotatedClick);
    expect(mocks.service.loadPlayerProfile).toHaveBeenCalledTimes(2);
    expect(embedTitle(editPayload(rotatedClick))).toBe('Classic Player');
  });

  it('keeps the text-only Start card when BrawlTools enrichment is unavailable', async () => {
    mocks.brawltools.loadMeClassicToolsView.mockResolvedValueOnce({ summary: null });
    const command = chatInteraction();

    await handleMe(command);

    expect(embedTitle(editPayload(command))).toBe('Classic Player');
    expect(editPayload(command).files).toBeUndefined();
    expect(editPayload(command).embeds).toHaveLength(1);
  });

  it('never embeds the player tag in component custom IDs', async () => {
    const command = chatInteraction();
    await handleMe(command);

    const sectionIds = customIds(editPayload(command));
    expect(sectionIds.length).toBeGreaterThan(0);
    expect(sectionIds.every((id) => !id.toLowerCase().includes('2c0y'))).toBe(true);
    expect(nonceFrom(editPayload(command))).toMatch(/^[a-f0-9]{16}$/);

    const brawlersClick = componentInteraction(`me:section:brawlers:${nonceFrom(editPayload(command))}`);
    await handleMeComponent(brawlersClick);
    const allIds = [...sectionIds, ...customIds(editPayload(brawlersClick))];
    expect(allIds.every((id) => !id.toLowerCase().includes('2c0y'))).toBe(true);
  });

  it('ignores an identical double-click without expiring the view', async () => {
    const command = chatInteraction();
    await handleMe(command);
    const firstNonce = nonceFrom(editPayload(command));
    const customId = `me:section:brawlers:${firstNonce}`;

    const firstClick = componentInteraction(customId);
    await handleMeComponent(firstClick);
    expect(mocks.service.loadPlayerBrawlers).toHaveBeenCalledTimes(1);
    expect((firstClick.editReply as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);

    const doubleClick = componentInteraction(customId);
    await handleMeComponent(doubleClick);
    expect(doubleClick.deferUpdate).toHaveBeenCalledOnce();
    expect(editPayload(doubleClick).content).toBe(
      'That button was already handled. Run /me profile again for a fresh view.',
    );
    expect(editPayload(doubleClick).components).toEqual([]);
    expect(mocks.service.loadPlayerBrawlers).toHaveBeenCalledTimes(1);
  });

  it('does not let another user replay a consumed click', async () => {
    const command = chatInteraction();
    await handleMe(command);
    const firstNonce = nonceFrom(editPayload(command));
    const customId = `me:section:brawlers:${firstNonce}`;

    await handleMeComponent(componentInteraction(customId));
    const replay = componentInteraction(customId, { userId: 'someone-else' });
    await handleMeComponent(replay);

    expect(editPayload(replay).content).toContain('expired');
    expect(mocks.service.loadPlayerBrawlers).toHaveBeenCalledTimes(1);
  });

  it('rejects another user and another guild without consuming the live session', async () => {
    const command = chatInteraction();
    await handleMe(command);
    const nonce = nonceFrom(editPayload(command));

    const otherUser = componentInteraction(`me:section:brawlers:${nonce}`, { userId: 'someone-else' });
    await handleMeComponent(otherUser);
    expect(editPayload(otherUser).content).toContain('expired');
    expect(mocks.service.loadPlayerBrawlers).not.toHaveBeenCalled();

    const otherGuild = componentInteraction(`me:section:brawlers:${nonce}`, { guildId: 'guild-2' });
    await handleMeComponent(otherGuild);
    expect(editPayload(otherGuild).content).toContain('expired');
    expect(mocks.service.loadPlayerBrawlers).not.toHaveBeenCalled();

    const owner = componentInteraction(`me:section:brawlers:${nonce}`);
    await handleMeComponent(owner);
    expect(mocks.service.loadPlayerBrawlers).toHaveBeenCalledTimes(1);
  });

  it('omits buttons and component handlers in DMs', async () => {
    const command = chatInteraction({ tag: '#2c0y' }, null);
    await handleMe(command);

    expect(editPayload(command).components).toEqual([]);
    expect(editPayload(command).embeds).toHaveLength(1);

    const click = componentInteraction('me:section:brawlers:dm', { guildId: null });
    await handleMeComponent(click);
    expect(editPayload(click).content).toContain('expired');
    expect(mocks.service.loadPlayerBrawlers).not.toHaveBeenCalled();
  });

  it('loads every stored section from the click-time guild', async () => {
    const command = chatInteraction();
    await handleMe(command);
    const firstNonce = nonceFrom(editPayload(command));

    const moreClick = componentInteraction(`me:section:more:${firstNonce}`);
    await handleMeComponent(moreClick);

    expect(mocks.service.loadPlayerHistory).toHaveBeenCalledWith({
      tag: '#2c0y',
      period: '30d',
      guildId: GUILD_ID,
    });
    expect(mocks.service.loadPlayerBattles).toHaveBeenCalledWith({
      tag: '#2c0y',
      period: '30d',
      guildId: GUILD_ID,
    });
    expect(mocks.service.loadPlayerClubs).toHaveBeenCalledWith({
      tag: '#2c0y',
      guildId: GUILD_ID,
    });
    expect(mocks.resolvePlayerIconUrl).toHaveBeenCalledWith(28000003);
  });

  it('keeps brawler pagination guild-bound and single-use', async () => {
    const command = chatInteraction();
    await handleMe(command);
    const firstNonce = nonceFrom(editPayload(command));

    const brawlersClick = componentInteraction(`me:section:brawlers:${firstNonce}`);
    await handleMeComponent(brawlersClick);
    const brawlersPayload = editPayload(brawlersClick);
    const brawlersNonce = nonceFrom(brawlersPayload);
    const nextPageId = customIds(brawlersPayload).find((id) => id.startsWith('me:page:2:'));
    expect(nextPageId).toBeDefined();

    const pageClick = componentInteraction(nextPageId as string);
    await handleMeComponent(pageClick);

    expect(mocks.service.loadPlayerBrawlers).toHaveBeenCalledTimes(2);
    const pageNonce = nonceFrom(editPayload(pageClick));
    expect(pageNonce).not.toBe(brawlersNonce);
    expect(customIds(editPayload(pageClick))).toContain(`me:page:1:${pageNonce}`);

    const duplicatePage = componentInteraction(nextPageId as string);
    await handleMeComponent(duplicatePage);
    expect(duplicatePage.deferUpdate).toHaveBeenCalledOnce();
    expect(editPayload(duplicatePage).content).toBe(
      'That button was already handled. Run /me profile again for a fresh view.',
    );
    expect(mocks.service.loadPlayerBrawlers).toHaveBeenCalledTimes(2);
  });

  it('switches /me image presets in place from the attached dropdown', async () => {
    const click = componentInteraction(`me:image:2C0Y:${USER_ID}`, { values: ['season'] });

    await handleMeComponent(click);

    expect(click.deferUpdate).toHaveBeenCalledOnce();
    const edits = (click.editReply as ReturnType<typeof vi.fn>).mock.calls;
    expect(edits[0]?.[0]).toMatchObject({
      content: 'Preparing Season Progress…',
      embeds: [],
      components: [],
      attachments: [],
      allowedMentions: { parse: [] },
    });
    expect(mocks.verification.findVerifiedPlayerForDiscordUser).toHaveBeenCalledWith(USER_ID);
    expect(mocks.image.buildMeImageReply).toHaveBeenCalledWith({
      guildId: GUILD_ID,
      userId: USER_ID,
      tag: '2C0Y',
      mode: 'season',
    });
    expect(editPayload(click).content).toContain('Player card for Alpha');
    expect(editPayload(click).attachments).toEqual([]);
    expect(editPayload(click).allowedMentions).toEqual({ parse: [] });
  });

  it('does not let another user drive an attached /me image dropdown', async () => {
    const click = componentInteraction(`me:image:2C0Y:${USER_ID}`, {
      userId: 'someone-else',
      values: ['season'],
    });

    await handleMeComponent(click);

    expect(mocks.image.buildMeImageReply).not.toHaveBeenCalled();
    expect(editPayload(click).content).toBe('That control is no longer valid.');
    expect(editPayload(click).components).toEqual([]);
  });

  it('rechecks verification before rebuilding a /me image preset', async () => {
    mocks.verification.findVerifiedPlayerForDiscordUser.mockResolvedValue(null);
    const click = componentInteraction(`me:image:2C0Y:${USER_ID}`, { values: ['win_rate'] });

    await handleMeComponent(click);

    expect(mocks.image.buildMeImageReply).not.toHaveBeenCalled();
    expect(editPayload(click).content).toContain('do not have a verified Brawl Stars player');
  });

  it('offers the BrawlTools-style page navigation', async () => {
    const command = chatInteraction();
    await handleMe(command);

    const nonce = nonceFrom(editPayload(command));
    expect(customIds(editPayload(command)).filter((id) => id.startsWith('me:section:'))).toEqual([
      `me:section:start:${nonce}`,
      `me:section:brawlers:${nonce}`,
      `me:section:activity:${nonce}`,
      `me:section:history:${nonce}`,
      `me:section:season:${nonce}`,
      `me:section:accounts:${nonce}`,
    ]);
  });

  it('renders the activity page from stored battles and snapshots without BrawlTools', async () => {
    const command = chatInteraction();
    await handleMe(command);
    const nonce = nonceFrom(editPayload(command));
    const click = componentInteraction(`me:section:activity:${nonce}`);

    await handleMeComponent(click);

    expect(mocks.service.loadPlayerHistory).toHaveBeenCalledWith({
      tag: '#2c0y',
      period: '30d',
      guildId: GUILD_ID,
    });
    expect(mocks.service.loadPlayerBattles).toHaveBeenCalledWith({
      tag: '#2c0y',
      period: '30d',
      guildId: GUILD_ID,
    });
    expect(mocks.brawltools.loadMeBrawlToolsView).not.toHaveBeenCalled();
    expect(embedTitle(editPayload(click))).toBe('Activity');
  });

  it('uses history enrichment only for the history and season pages', async () => {
    mocks.brawltools.loadMeBrawlToolsView.mockResolvedValue({
      ranked: { season: null, entries: 0, seasons: [], items: [] },
      seasons: [{ trophySeason: 42, timestamp: 1, trophyStart: 100, trophyEnd: 150, push: 50 }],
      credited: true,
    });
    const command = chatInteraction();
    await handleMe(command);
    expect(mocks.brawltools.loadMeBrawlToolsView).not.toHaveBeenCalled();
    const historyNonce = nonceFrom(editPayload(command));

    const historyClick = componentInteraction(`me:section:history:${historyNonce}`);
    await handleMeComponent(historyClick);
    expect(mocks.brawltools.loadMeBrawlToolsView).toHaveBeenCalledWith('#2c0y');
    expect(mocks.service.loadPlayerClubs).toHaveBeenCalledWith({ tag: '#2c0y', guildId: GUILD_ID });
    expect(embedTitle(editPayload(historyClick))).toBe('History');

    const seasonNonce = nonceFrom(editPayload(historyClick));
    const seasonClick = componentInteraction(`me:section:season:${seasonNonce}`);
    await handleMeComponent(seasonClick);
    expect(mocks.brawltools.loadMeBrawlToolsView).toHaveBeenCalledTimes(2);
    expect(embedTitle(editPayload(seasonClick))).toBe('Season');
  });

  it('shows linked accounts without loading player stats', async () => {
    const command = chatInteraction();
    await handleMe(command);
    const nonce = nonceFrom(editPayload(command));
    const click = componentInteraction(`me:section:accounts:${nonce}`);

    await handleMeComponent(click);

    expect(mocks.verification.listLinkedAccounts).toHaveBeenCalledWith(USER_ID);
    expect(mocks.service.loadPlayerProfile).toHaveBeenCalledTimes(1);
    expect(embedTitle(editPayload(click))).toBe('Accounts');
  });

  it('rechecks verification on every section click', async () => {
    const command = chatInteraction();
    await handleMe(command);
    const nonce = nonceFrom(editPayload(command));
    mocks.verification.findVerifiedPlayerForDiscordUser.mockResolvedValue(null);
    const click = componentInteraction(`me:section:brawlers:${nonce}`);

    await handleMeComponent(click);

    expect(mocks.service.loadPlayerBrawlers).not.toHaveBeenCalled();
    expect(editPayload(click).content).toContain('do not have a verified Brawl Stars player');
  });
});
