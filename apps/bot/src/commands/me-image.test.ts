import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatInputCommandInteraction } from 'discord.js';
import { SAFE_USER_ERROR } from '../discord/errors';

const mocks = vi.hoisted(() => {
  const fetchPlayerImage = vi.fn(async (): Promise<Buffer | null> => null);
  return {
    service: {
      loadPlayerProfile: vi.fn(),
      loadPlayerHistory: vi.fn(),
      loadPlayerBattles: vi.fn(),
      loadPlayerBrawlers: vi.fn(),
      searchPlayers: vi.fn(),
    },
    verification: {
      findVerifiedPlayerForDiscordUser: vi.fn(),
      listLinkedAccounts: vi.fn(),
    },
    assets: {
      resolvePlayerIconUrl: vi.fn(async (_iconId: number | null): Promise<string | null> => null),
      resolveBrawlerPortraitUrl: vi.fn(async (_name: string | null): Promise<string | null> => null),
    },
    card: {
      buildPlayerCardImage: vi.fn(async (): Promise<Buffer> => Buffer.from('fake-png')),
    },
    brawltools: {
      brawlToolsImageOptionForMode: vi.fn((mode: string): number | null => {
        const options: Record<string, number> = {
          profile: 1,
          brawler: 3,
          rank: 4,
          trophies: 8,
          highest: 9,
          season: 10,
          history: 15,
          win_rate: 14,
          match_card: 16,
          last_matches: 15,
        };
        return options[mode] ?? null;
      }),
      createBrawlToolsClient: vi.fn(() => ({ fetchPlayerImage })),
      fetchPlayerImage,
    },
  };
});

vi.mock('../brawltools/client.js', () => mocks.brawltools);
vi.mock('../players/service', () => mocks.service);
vi.mock('../config.js', () => ({
  getBotConfig: vi.fn(() => ({
    seasonStartIso: '2026-11-05T08:00:00.000Z',
    seasonEndIso: '2026-12-03T08:00:00.000Z',
  })),
}));
vi.mock('../verification/index', () => mocks.verification);
vi.mock('../metadata/assets.js', () => mocks.assets);
vi.mock('../players/card.js', () => mocks.card);

import { handleMeImage } from './me-image';

function chatInteraction(
  options: Record<string, string | null> = {},
  guildId: string | null = 'guild-1',
) {
  const interaction = {
    guildId,
    user: { id: '983248496884875286' },
    options: {
      getSubcommand: vi.fn(() => 'image'),
      getString: vi.fn((name: string) => options[name] ?? null),
    },
    replied: false,
    deferred: false,
    deferReply: vi.fn(async () => {
      interaction.deferred = true;
    }),
    editReply: vi.fn(async () => undefined),
    reply: vi.fn(async () => undefined),
    followUp: vi.fn(async () => undefined),
  };
  return interaction as unknown as ChatInputCommandInteraction & {
    editReply: ReturnType<typeof vi.fn>;
    followUp: ReturnType<typeof vi.fn>;
    deferReply: ReturnType<typeof vi.fn>;
  };
}

function profileResult() {
  return {
    kind: 'ok' as const,
    value: {
      player: {
        id: 'p1',
        tag: '2C0Y',
        name: 'Alpha',
        trophies: 5000,
        highestTrophies: 5200,
        expLevel: 35,
        iconId: 28000003,
        threeVsThreeVictories: 20,
        soloVictories: 5,
        duoVictories: 3,
      },
      currentClub: { tag: '8QCL', name: 'Alpha Club', role: 'president' },
      brawlers: [
        { name: 'Shelly', trophies: 900 },
        { name: 'Nita', trophies: 800 },
        { name: 'Colt', trophies: 700 },
        { name: 'Jessie', trophies: 600 },
      ],
      stats: { brawlerCount: 42 },
      source: 'live' as const,
      apiIssue: null,
      profileFetchedAt: '2026-11-21T08:00:00.000Z',
      latestSnapshotAt: '2026-11-20T08:00:00.000Z',
    },
  };
}

function payload(interaction: { editReply: ReturnType<typeof vi.fn> }): any {
  return interaction.editReply.mock.calls[0]?.[0] as any;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.service.loadPlayerProfile.mockResolvedValue(profileResult());
  mocks.service.loadPlayerHistory.mockResolvedValue({ kind: 'not-found', tag: '2C0Y' });
  mocks.service.loadPlayerBattles.mockResolvedValue({ kind: 'not-found', tag: '2C0Y' });
  mocks.service.loadPlayerBrawlers.mockResolvedValue({ kind: 'not-found', tag: '2C0Y' });
  mocks.verification.findVerifiedPlayerForDiscordUser.mockResolvedValue({ tag: '2C0Y' });
  mocks.verification.listLinkedAccounts.mockResolvedValue(null);
  mocks.assets.resolvePlayerIconUrl.mockResolvedValue(null);
  mocks.assets.resolveBrawlerPortraitUrl.mockResolvedValue(null);
  mocks.card.buildPlayerCardImage.mockResolvedValue(Buffer.from('fake-png'));
  mocks.brawltools.brawlToolsImageOptionForMode.mockImplementation((mode: string) => {
    const options: Record<string, number> = {
      profile: 1,
      brawler: 3,
      rank: 4,
      trophies: 8,
      highest: 9,
      season: 10,
      history: 15,
      win_rate: 14,
      match_card: 16,
      last_matches: 15,
    };
    return options[mode] ?? null;
  });
  mocks.brawltools.fetchPlayerImage.mockResolvedValue(null);
});

describe('/me image', () => {
  it('posts a public attachment built from official data and static asset URLs', async () => {
    mocks.verification.listLinkedAccounts.mockResolvedValue([
      { tag: '2C0Y', name: 'Alpha', isMain: true },
      { tag: 'OTHER', name: 'Other', isMain: false },
    ]);
    mocks.assets.resolvePlayerIconUrl.mockResolvedValue('https://cdn.example.test/icon.png');
    mocks.assets.resolveBrawlerPortraitUrl
      .mockResolvedValueOnce('https://cdn.example.test/shelly.png')
      .mockResolvedValueOnce('https://cdn.example.test/nita.png')
      .mockResolvedValueOnce('https://cdn.example.test/colt.png');
    const interaction = chatInteraction({ tag: '#2c0y' });

    await handleMeImage(interaction);

    expect(interaction.deferReply).toHaveBeenCalledOnce();
    expect(mocks.service.loadPlayerProfile).toHaveBeenCalledWith({
      tag: '#2c0y',
      guildId: 'guild-1',
      now: expect.any(Date),
    });
    expect(mocks.assets.resolvePlayerIconUrl).toHaveBeenCalledWith(28000003);
    expect(mocks.assets.resolveBrawlerPortraitUrl.mock.calls.map((call) => call[0])).toEqual([
      'Shelly',
      'Nita',
      'Colt',
    ]);
    expect(mocks.card.buildPlayerCardImage).toHaveBeenCalledWith(
      profileResult().value,
      expect.objectContaining({
        playerIconUrl: 'https://cdn.example.test/icon.png',
        brawlerPortraitUrls: [
          'https://cdn.example.test/shelly.png',
          'https://cdn.example.test/nita.png',
          'https://cdn.example.test/colt.png',
        ],
        badges: ['VERIFIED', 'MAIN'],
      }),
      expect.objectContaining({
        mode: 'profile',
        brawlers: expect.arrayContaining([expect.objectContaining({ name: 'Shelly' })]),
        now: expect.any(Date),
      }),
    );

    const reply = payload(interaction);
    expect(reply.flags).toBeUndefined();
    expect(reply.components).toHaveLength(1);
    expect(reply.components[0].components[0].data.custom_id).toBe(
      'me:image:2C0Y:983248496884875286',
    );
    expect(reply.attachments).toEqual([]);
    expect(reply.files).toHaveLength(1);
    expect(reply.files[0].name).toBe('brawlhub-2C0Y.png');
    expect(reply.content).toContain('Alpha');
  });

  it('adds an in-message preset picker with the current view selected', async () => {
    const interaction = chatInteraction({ tag: '#2c0y', mode: 'season' });

    await handleMeImage(interaction);

    const menu = payload(interaction).components[0].toJSON().components[0];
    expect(menu.custom_id).toBe('me:image:2C0Y:983248496884875286');
    expect(menu.placeholder).toBe('Switch player card view');
    expect(menu.options).toHaveLength(10);
    expect(menu.options.find((option: { value: string }) => option.value === 'season').default).toBe(
      true,
    );
    expect(
      menu.options.filter((option: { default?: boolean }) => option.default === true),
    ).toHaveLength(1);
  });

  it('uses the BrawlTools image with credit when the optional enhancer succeeds', async () => {
    mocks.brawltools.fetchPlayerImage.mockResolvedValueOnce(Buffer.from('brawltools-png'));
    const interaction = chatInteraction({ tag: '#2c0y' });

    await handleMeImage(interaction);

    expect(mocks.service.loadPlayerProfile).toHaveBeenCalledOnce();
    expect(mocks.brawltools.createBrawlToolsClient).toHaveBeenCalledOnce();
    expect(mocks.brawltools.fetchPlayerImage).toHaveBeenCalledWith('#2c0y', 1);
    expect(mocks.card.buildPlayerCardImage).not.toHaveBeenCalled();
    expect(payload(interaction).content).toContain('Image by BrawlTools');
    expect(payload(interaction).files[0].name).toBe('brawlhub-2C0Y.png');
  });

  it('falls back to the local image when BrawlTools is unavailable', async () => {
    mocks.brawltools.fetchPlayerImage.mockResolvedValueOnce(null);
    const interaction = chatInteraction({ tag: '#2c0y' });

    await handleMeImage(interaction);

    expect(mocks.card.buildPlayerCardImage).toHaveBeenCalledOnce();
    expect(payload(interaction).content).not.toContain('BrawlTools');
    expect(payload(interaction).files[0].name).toBe('brawlhub-2C0Y.png');
  });

  it('tries BrawlTools for history too, then falls back locally when it fails', async () => {
    mocks.brawltools.fetchPlayerImage.mockResolvedValueOnce(null);
    const interaction = chatInteraction({ tag: '#2c0y', mode: 'history' });

    await handleMeImage(interaction);

    expect(mocks.brawltools.createBrawlToolsClient).toHaveBeenCalledOnce();
    expect(mocks.brawltools.fetchPlayerImage).toHaveBeenCalledWith('#2c0y', 15);
    expect(mocks.card.buildPlayerCardImage).toHaveBeenCalledOnce();
  });

  it('tries BrawlTools for the new presets before falling back locally', async () => {
    const expected: ReadonlyArray<readonly [string, number]> = [
      ['win_rate', 14],
      ['match_card', 16],
      ['last_matches', 15],
    ];
    for (const [mode, option] of expected) {
      mocks.brawltools.fetchPlayerImage.mockClear();
      mocks.card.buildPlayerCardImage.mockClear();
      mocks.brawltools.fetchPlayerImage.mockResolvedValueOnce(null);
      const interaction = chatInteraction({ tag: '#2c0y', mode });

      await handleMeImage(interaction);

      expect(mocks.brawltools.fetchPlayerImage, mode).toHaveBeenCalledWith('#2c0y', option);
      expect(mocks.card.buildPlayerCardImage, mode).toHaveBeenCalledOnce();
    }
  });

  it('refuses an explicit tag when the caller is not verified', async () => {
    mocks.verification.findVerifiedPlayerForDiscordUser.mockResolvedValue(null);
    const interaction = chatInteraction({ tag: '#2c0y' });

    await handleMeImage(interaction);

    expect(mocks.service.loadPlayerProfile).not.toHaveBeenCalled();
    expect(mocks.card.buildPlayerCardImage).not.toHaveBeenCalled();
    expect(payload(interaction).content).toContain('do not have a verified Brawl Stars player');
    expect(payload(interaction).content).toContain('/verify tag');
    expect(payload(interaction).files).toBeUndefined();
  });

  it('uses the verified player and labels linked alts', async () => {
    mocks.verification.findVerifiedPlayerForDiscordUser.mockResolvedValue({ tag: '2C0Y' });
    mocks.verification.listLinkedAccounts.mockResolvedValue([
      { tag: '2C0Y', name: 'Alpha', isMain: false },
    ]);
    const interaction = chatInteraction();

    await handleMeImage(interaction);

    expect(mocks.verification.findVerifiedPlayerForDiscordUser).toHaveBeenCalledWith(
      '983248496884875286',
    );
    expect(mocks.service.loadPlayerProfile).toHaveBeenCalledWith({
      tag: '2C0Y',
      guildId: 'guild-1',
      now: expect.any(Date),
    });
    expect(mocks.card.buildPlayerCardImage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ badges: ['VERIFIED', 'ALT'] }),
      expect.objectContaining({
        mode: 'profile',
        brawlers: expect.arrayContaining([expect.objectContaining({ name: 'Shelly' })]),
        now: expect.any(Date),
      }),
    );
  });

  it('never attaches components in DMs', async () => {
    mocks.verification.findVerifiedPlayerForDiscordUser.mockResolvedValue({ tag: '2C0Y' });
    const interaction = chatInteraction({}, null);

    await handleMeImage(interaction);

    expect(payload(interaction).components).toEqual([]);
    expect(payload(interaction).files).toHaveLength(1);
  });

  it('does not build a card when the player lookup fails', async () => {
    mocks.service.loadPlayerProfile.mockResolvedValue({ kind: 'not-found', tag: 'QQQ' });
    const interaction = chatInteraction({ tag: 'QQQ' });

    await handleMeImage(interaction);

    expect(mocks.card.buildPlayerCardImage).not.toHaveBeenCalled();
    expect(payload(interaction).content).toContain('was not found');
    expect(payload(interaction).files).toBeUndefined();
  });

  it('returns a safe error if image rendering fails', async () => {
    mocks.card.buildPlayerCardImage.mockRejectedValueOnce(new Error('DATABASE_PASSWORD=secret'));
    const interaction = chatInteraction({ tag: '#2c0y' });

    await handleMeImage(interaction);

    expect(interaction.followUp).toHaveBeenCalledWith({
      content: SAFE_USER_ERROR,
      flags: 64,
    });
  });

  it('renders the brawler-trophies preset with all static portraits', async () => {
    mocks.assets.resolveBrawlerPortraitUrl.mockImplementation(
      async (name: string | null) => `https://cdn.example.test/${name}.png`,
    );
    const interaction = chatInteraction({ tag: '#2c0y', mode: 'trophies' });

    await handleMeImage(interaction);

    expect(mocks.card.buildPlayerCardImage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        allBrawlerPortraitUrls: {
          Shelly: 'https://cdn.example.test/Shelly.png',
          Nita: 'https://cdn.example.test/Nita.png',
          Colt: 'https://cdn.example.test/Colt.png',
          Jessie: 'https://cdn.example.test/Jessie.png',
        },
      }),
      expect.objectContaining({
        mode: 'trophies',
        brawlers: expect.arrayContaining([expect.objectContaining({ name: 'Shelly' })]),
      }),
    );
    expect(payload(interaction).files[0].name).toBe('brawlhub-2C0Y-trophies.png');
  });

  it('uses the full official brawler list for grid presets', async () => {
    mocks.service.loadPlayerBrawlers.mockResolvedValue({
      kind: 'ok',
      value: {
        brawlers: Array.from({ length: 18 }, (_, index) => ({
          name: `Brawler ${index + 1}`,
          trophies: 1500 - index * 40,
          highestTrophies: 1600 - index * 40,
          power: 11,
          rank: 30 - index,
          gadgets: [{ id: 1, name: 'Gadget', level: null }],
          starPowers: [],
          gears: [],
          hyperCharges: [],
        })),
      },
    });
    const interaction = chatInteraction({ tag: '#2c0y', mode: 'highest' });

    await handleMeImage(interaction);

    expect(mocks.card.buildPlayerCardImage).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        mode: 'highest',
        brawlers: expect.arrayContaining([
          expect.objectContaining({ name: 'Brawler 1', trophies: 1500, gadgets: 1 }),
        ]),
      }),
    );
    expect(payload(interaction).files[0].name).toBe('brawlhub-2C0Y-highest.png');
  });

  it('passes the configured season window to the season preset', async () => {
    const interaction = chatInteraction({ tag: '#2c0y', mode: 'season' });

    await handleMeImage(interaction);

    expect(mocks.card.buildPlayerCardImage).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        mode: 'season',
        brawlers: expect.arrayContaining([expect.objectContaining({ name: 'Shelly' })]),
        now: expect.any(Date),
        seasonWindow: {
          start: '2026-11-05T08:00:00.000Z',
          end: '2026-12-03T08:00:00.000Z',
        },
        snapshots: [],
        battles: [],
        modeStats: [],
      }),
    );
  });

  it('uses a snapshot-only season card in DMs', async () => {
    mocks.verification.findVerifiedPlayerForDiscordUser.mockResolvedValue({ tag: '2C0Y' });
    const interaction = chatInteraction({ mode: 'season' }, null);

    await handleMeImage(interaction);

    expect(mocks.service.loadPlayerHistory).not.toHaveBeenCalled();
    expect(mocks.service.loadPlayerBattles).not.toHaveBeenCalled();
    expect(mocks.card.buildPlayerCardImage).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        mode: 'season',
        brawlers: expect.arrayContaining([expect.objectContaining({ name: 'Shelly' })]),
        now: expect.any(Date),
        snapshots: [],
        battles: [],
        modeStats: [],
      }),
    );
  });

  it('loads accessory names for the brawler preset', async () => {
    mocks.service.loadPlayerBrawlers.mockResolvedValue({
      kind: 'ok',
      value: {
        brawlers: [
          {
            name: 'Shelly',
            gadgets: [{ id: 1, name: 'Clay Pigeon', level: null }],
            starPowers: [{ id: 2, name: 'Shell Shock', level: null }],
            gears: [{ id: 3, name: 'Damage', level: null }],
            hyperCharges: [{ id: 4, name: 'Overcharged', level: null }],
          },
        ],
      },
    });
    const interaction = chatInteraction({ tag: '#2c0y', mode: 'brawler' });

    await handleMeImage(interaction);

    expect(mocks.service.loadPlayerBrawlers).toHaveBeenCalledWith({
      tag: '#2c0y',
      guildId: 'guild-1',
      now: expect.any(Date),
    });
    expect(mocks.card.buildPlayerCardImage).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        mode: 'brawler',
        brawlerDetail: expect.objectContaining({ name: 'Shelly' }),
      }),
    );
    expect(payload(interaction).files[0].name).toBe('brawlhub-2C0Y-brawler.png');
  });

  it('passes all stored battles through while filtering mode stats to the season', async () => {
    mocks.service.loadPlayerHistory.mockResolvedValue({
      kind: 'ok',
      value: {
        points: [{ capturedAt: '2026-11-05T08:00:00.000Z', trophies: 4800 }],
        events: [],
        player: { megaPig: null },
      },
    });
    const battles = [
      {
        id: 'before-season',
        battleTime: '2026-11-04T23:59:00.000Z',
        mode: 'heist',
        result: 'victory',
      },
      {
        id: 'b1',
        battleTime: '2026-11-05T09:00:00.000Z',
        mode: 'gemGrab',
        result: 'victory',
      },
      {
        id: 'b2',
        battleTime: '2026-11-05T10:00:00.000Z',
        mode: 'gemGrab',
        result: 'defeat',
      },
      {
        id: 'b3',
        battleTime: '2026-11-05T11:00:00.000Z',
        mode: 'soloShowdown',
        result: 'defeat',
      },
      {
        id: 'b4',
        battleTime: '2026-11-08T09:00:00.000Z',
        mode: 'brawlBall',
        result: 'victory',
      },
      {
        id: 'after-season',
        battleTime: '2026-12-04T00:00:00.000Z',
        mode: 'knockout',
        result: 'victory',
      },
    ];
    mocks.service.loadPlayerBattles.mockResolvedValue({
      kind: 'ok',
      value: { battles },
    });
    const interaction = chatInteraction({ tag: '#2c0y', mode: 'season' });

    await handleMeImage(interaction);

    expect(mocks.service.loadPlayerHistory).toHaveBeenCalledWith({
      tag: '#2c0y',
      guildId: 'guild-1',
      period: 'all',
      now: expect.any(Date),
    });
    expect(mocks.service.loadPlayerBattles).toHaveBeenCalledWith({
      tag: '#2c0y',
      guildId: 'guild-1',
      period: 'all',
      now: expect.any(Date),
    });
    expect(mocks.card.buildPlayerCardImage).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        mode: 'season',
        seasonWindow: {
          start: '2026-11-05T08:00:00.000Z',
          end: '2026-12-03T08:00:00.000Z',
        },
        snapshots: [{ date: '2026-11-05T08:00:00.000Z', trophies: 4800 }],
        battles,
        modeStats: [
          { label: 'Gem Grab', wins: 1, matches: 2, winRate: 50 },
          { label: 'Solo Showdown', wins: 0, matches: 1, winRate: 0 },
          { label: 'Brawl Ball', wins: 1, matches: 1, winRate: 100 },
        ],
      }),
    );
    expect(payload(interaction).content).toContain('Season progress');
    expect(payload(interaction).files[0].name).toBe('brawlhub-2C0Y-season.png');
  });

  it('loads stored snapshots for the history preset', async () => {
    mocks.service.loadPlayerHistory.mockResolvedValue({
      kind: 'ok',
      value: {
        points: [
          { capturedAt: '2026-11-01T00:00:00.000Z', trophies: 4800 },
          { capturedAt: '2026-11-20T00:00:00.000Z', trophies: 5000 },
        ],
        events: [
          { eventType: 'join', toClub: { name: 'Alpha Club' }, detectedAt: '2026-11-02T00:00:00.000Z' },
          { eventType: 'leave', fromClub: { name: 'Old Club' }, detectedAt: '2026-11-10T00:00:00.000Z' },
        ],
        player: { megaPig: { date: '2026-11-01T00:00:00.000Z', wins: 5, draws: 1, losses: 2, ticketsUsed: 4 } },
      },
    });
    const interaction = chatInteraction({ tag: '#2c0y', mode: 'history' });

    await handleMeImage(interaction);

    expect(mocks.service.loadPlayerHistory).toHaveBeenCalledWith({
      tag: '#2c0y',
      guildId: 'guild-1',
      period: '30d',
      now: expect.any(Date),
    });
    expect(mocks.card.buildPlayerCardImage).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        mode: 'history',
        brawlers: expect.arrayContaining([expect.objectContaining({ name: 'Shelly' })]),
        now: expect.any(Date),
        history: {
          points: 2,
          firstAt: '2026-11-01T00:00:00.000Z',
          latestAt: '2026-11-20T00:00:00.000Z',
          firstTrophies: 4800,
          latestTrophies: 5000,
          clubChanges: 2,
          nameChanges: null,
          events: [
            { type: 'join', label: 'Joined Alpha Club', date: '2026-11-02T00:00:00.000Z' },
            { type: 'leave', label: 'Left Old Club', date: '2026-11-10T00:00:00.000Z' },
          ],
          megaPig: {
            date: '2026-11-01T00:00:00.000Z',
            wins: 5,
            draws: 1,
            losses: 2,
            ticketsUsed: 4,
          },
        },
        snapshots: [
          { date: '2026-11-01T00:00:00.000Z', trophies: 4800 },
          { date: '2026-11-20T00:00:00.000Z', trophies: 5000 },
        ],
      }),
    );
  });

  it('falls back to the profile preset for an unknown mode', async () => {
    const interaction = chatInteraction({ tag: '#2c0y', mode: 'mastery' });

    await handleMeImage(interaction);

    expect(mocks.card.buildPlayerCardImage).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        mode: 'profile',
        brawlers: expect.arrayContaining([expect.objectContaining({ name: 'Shelly' })]),
        now: expect.any(Date),
      }),
    );
    expect(payload(interaction).files[0].name).toBe('brawlhub-2C0Y.png');
  });
});
