import { afterEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import {
  brawlToolsChartOptionForMode,
  brawlToolsImageOptionForMode,
  clearBrawlToolsImageCache,
  createBrawlToolsClient,
  resetBrawlToolsRateLimit,
} from './client.js';

async function pngBytes(): Promise<Buffer> {
  return sharp({
    create: { width: 1, height: 1, channels: 4, background: '#ff0000' },
  })
    .png()
    .toBuffer();
}

function response(body: Buffer | string, status = 200, contentType = 'image/png'): Response {
  const payload = typeof body === 'string' ? body : new Uint8Array(body);
  return new Response(payload, { status, headers: { 'content-type': contentType } });
}

afterEach(() => {
  delete process.env.BRAWLTOOLS_API_KEY;
  delete process.env.BRAWLTOOLS_BASE_URL;
  delete process.env.BRAWLTOOLS_CDN_BASE_URL;
  delete process.env.BRAWLTOOLS_TIMEOUT_MS;
  delete process.env.BRAWLTOOLS_IMAGE_CACHE_TTL_MS;
  clearBrawlToolsImageCache();
  resetBrawlToolsRateLimit();
});

describe('BrawlTools option maps', () => {
  it('maps every /me image preset to a BrawlTools image option', () => {
    expect(brawlToolsImageOptionForMode('profile')).toBe(1);
    expect(brawlToolsImageOptionForMode('brawler')).toBe(3);
    expect(brawlToolsImageOptionForMode('rank')).toBe(4);
    expect(brawlToolsImageOptionForMode('trophies')).toBe(8);
    expect(brawlToolsImageOptionForMode('highest')).toBe(9);
    expect(brawlToolsImageOptionForMode('season')).toBe(10);
    expect(brawlToolsImageOptionForMode('history')).toBe(15);
    expect(brawlToolsImageOptionForMode('win_rate')).toBe(14);
    expect(brawlToolsImageOptionForMode('match_card')).toBe(16);
    expect(brawlToolsImageOptionForMode('last_matches')).toBe(15);
    expect(brawlToolsImageOptionForMode('constructor')).toBeNull();
  });

  it('maps stored chart options to BrawlTools chart options', () => {
    expect(brawlToolsChartOptionForMode('trophies')).toBe(1);
    expect(brawlToolsChartOptionForMode('activity')).toBe(2);
    expect(brawlToolsChartOptionForMode('monthly_activity')).toBe(3);
    expect(brawlToolsChartOptionForMode('vs_wins')).toBe(4);
    expect(brawlToolsChartOptionForMode('solo_wins')).toBe(5);
    expect(brawlToolsChartOptionForMode('duo_wins')).toBe(6);
    expect(brawlToolsChartOptionForMode('mastery')).toBe(7);
    expect(brawlToolsChartOptionForMode('fame')).toBe(8);
    expect(brawlToolsChartOptionForMode('record')).toBe(9);
    expect(brawlToolsChartOptionForMode('win_rate')).toBeNull();
  });
});

describe('createBrawlToolsClient', () => {
  it('returns PNG bytes and sends the key only as a header', async () => {
    const fetchFn = vi.fn(async () => response(await pngBytes()));
    const client = createBrawlToolsClient({
      apiKey: 'bt-secret',
      baseUrl: 'https://api.example.test/',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const image = await client.fetchPlayerImage('#2c0y', 1);

    expect(image).not.toBeNull();
    expect((await sharp(image!).metadata()).format).toBe('png');
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.example.test/players/%232C0Y/image?option=1');
    expect(url).not.toContain('bt-secret');
    expect((init.headers as Record<string, string>)['X-API-Key']).toBe('bt-secret');
  });

  it('parses the free player summary without putting the key in the URL', async () => {
    const fetchFn = vi.fn(async () =>
      response(
        JSON.stringify({
          timestamp: 1796017844,
          data: {
            name: 'Alpha',
            expLevel: 173,
            playedHours: 705.6,
            creationYear: 2021,
            recordRank: 6,
            recordPoints: 27580,
            masteryPoints: 121740,
            seasonHighestTrophies: 31795,
            '3vs3Victories': 8734,
            club: { name: 'Test Club', tag: '#2UG9UGQJY' },
            brawlers: [{ power: 11, starPowers: [1, 2], gadgets: [3], gears: [], hyperCharges: [4] }],
          },
        }),
        200,
        'application/json',
      ),
    );
    const client = createBrawlToolsClient({
      apiKey: 'bt-secret',
      baseUrl: 'https://api.example.test',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const summary = await client.fetchPlayerSummary('#2c0y');

    expect(summary).toMatchObject({
      tag: '2C0Y',
      name: 'Alpha',
      playedHours: 705.6,
      creationYear: 2021,
      recordRank: 6,
      recordPoints: 27580,
      masteryPoints: 121740,
      seasonHighestTrophies: 31795,
      threeVsThreeVictories: 8734,
      club: { name: 'Test Club', tag: '#2UG9UGQJY' },
      brawlers: [{ power: 11, starPowers: 2, gadgets: 1, gears: 0, hyperCharges: 1 }],
    });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.example.test/players/%232C0Y');
    expect(url).not.toContain('bt-secret');
    expect((init.headers as Record<string, string>)['X-API-Key']).toBe('bt-secret');
  });

  it('reuses a successful image for repeated preset requests', async () => {
    const fetchFn = vi.fn(async () => response(await pngBytes()));
    const client = createBrawlToolsClient({
      apiKey: null,
      baseUrl: 'https://cache.example.test',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const first = await client.fetchPlayerImage('#2c0y', 10);
    const second = await client.fetchPlayerImage('2C0Y', 10);

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(second).toEqual(first);
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it('does not cache failed image requests', async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(response('server error', 500, 'application/json'))
      .mockResolvedValueOnce(response(await pngBytes()));
    const client = createBrawlToolsClient({
      apiKey: null,
      baseUrl: 'https://cache-failure.example.test',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    await expect(client.fetchPlayerImage('2C0Y', 10)).resolves.toBeNull();
    await expect(client.fetchPlayerImage('2C0Y', 10)).resolves.not.toBeNull();
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('can disable the image cache with a zero TTL', async () => {
    process.env.BRAWLTOOLS_IMAGE_CACHE_TTL_MS = '0';
    const fetchFn = vi.fn(async () => response(await pngBytes()));
    const client = createBrawlToolsClient({
      apiKey: null,
      baseUrl: 'https://cache-disabled.example.test',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    await client.fetchPlayerImage('2C0Y', 10);
    await client.fetchPlayerImage('2C0Y', 10);

    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('returns null on rate limits and quota failures so callers keep the local image', async () => {
    const fetchFn = vi.fn(async () => response('limit', 429, 'application/json'));
    const client = createBrawlToolsClient({
      apiKey: null,
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    await expect(client.fetchPlayerImage('2C0Y', 1)).resolves.toBeNull();
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it('returns null for unexpected content types and malformed images', async () => {
    const wrongType = createBrawlToolsClient({
      apiKey: null,
      fetchFn: (async () => response('{}', 200, 'application/json')) as unknown as typeof fetch,
    });
    const badImage = createBrawlToolsClient({
      apiKey: null,
      fetchFn: (async () => response('not-an-image', 200, 'image/png')) as unknown as typeof fetch,
    });

    await expect(wrongType.fetchPlayerImage('2C0Y', 1)).resolves.toBeNull();
    await expect(badImage.fetchPlayerImage('2C0Y', 1)).resolves.toBeNull();
  });

  it('returns null without a request for invalid tags or options', async () => {
    const fetchFn = vi.fn(async () => response(await pngBytes()));
    const client = createBrawlToolsClient({
      apiKey: null,
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    await expect(client.fetchPlayerImage('bad tag!', 1)).resolves.toBeNull();
    await expect(client.fetchPlayerImage('2C0Y', -1)).resolves.toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('returns null when the network throws', async () => {
    const client = createBrawlToolsClient({
      apiKey: 'bt-secret',
      fetchFn: (async () => {
        throw new Error('network bt-secret failure');
      }) as unknown as typeof fetch,
    });

    await expect(client.fetchPlayerImage('2C0Y', 1)).resolves.toBeNull();
  });

  it('reads the optional key from its own environment variable', async () => {
    process.env.BRAWLTOOLS_API_KEY = 'env-key';
    const fetchFn = vi.fn(async () => response(await pngBytes()));
    const client = createBrawlToolsClient({ fetchFn: fetchFn as unknown as typeof fetch });

    await client.fetchPlayerImage('2C0Y', 1);

    const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>)['X-API-Key']).toBe('env-key');
  });

  it('stops all calls after a 429 until the breaker is reset', async () => {
    const fetchFn = vi.fn(async () => response('limit', 429, 'application/json'));
    const client = createBrawlToolsClient({
      apiKey: null,
      baseUrl: 'https://breaker.example.test',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    await expect(client.fetchPlayerImage('2C0Y', 1)).resolves.toBeNull();
    await expect(client.fetchRankedHistory('2C0Y')).resolves.toBeNull();
    expect(fetchFn).toHaveBeenCalledOnce();

    resetBrawlToolsRateLimit();
    await expect(client.fetchPlayerImage('2C0Y', 1)).resolves.toBeNull();
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('rejects an oversized content-length before reading the body', async () => {
    const fetchFn = vi.fn(async () =>
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'content-type': 'application/json', 'content-length': '99999999' },
      }),
    );
    const client = createBrawlToolsClient({
      apiKey: null,
      baseUrl: 'https://content-length.example.test',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    await expect(client.fetchRankedHistory('2C0Y')).resolves.toBeNull();
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it('caps streamed JSON by bytes instead of buffered characters', async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(0x61);
    const fetchFn = vi.fn(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let index = 0; index < 5; index += 1) controller.enqueue(chunk);
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const client = createBrawlToolsClient({
      apiKey: null,
      baseUrl: 'https://stream-cap.example.test',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    await expect(client.fetchRankedHistory('2C0Y')).resolves.toBeNull();
  });

  it('shares one in-flight image request between simultaneous clicks', async () => {
    const deferred: { release: ((bytes: Buffer) => void) | null } = { release: null };
    const fetchFn = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          deferred.release = (bytes) => resolve(response(bytes));
        }),
    );
    const client = createBrawlToolsClient({
      apiKey: null,
      baseUrl: 'https://inflight.example.test',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const first = client.fetchPlayerImage('2C0Y', 77);
    const second = client.fetchPlayerImage('2C0Y', 77);
    deferred.release?.(await pngBytes());
    const [firstImage, secondImage] = await Promise.all([first, second]);

    expect(fetchFn).toHaveBeenCalledOnce();
    expect(firstImage).not.toBeNull();
    expect(secondImage).toEqual(firstImage);
  });
});

describe('BrawlTools chart and club images', () => {
  it('uses the documented chart and club image paths without leaking the key', async () => {
    const fetchFn = vi.fn(async () => response(await pngBytes()));
    const client = createBrawlToolsClient({
      apiKey: 'bt-secret',
      baseUrl: 'https://api.example.test',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    await client.fetchPlayerChart('#2C0Y', 2);
    await client.fetchClubImage('#2GYVR08LL', 1);
    await client.fetchClubChart('#2GYVR08LL', 3);

    const calls = fetchFn.mock.calls as unknown as readonly [string, RequestInit][];
    expect(calls.map(([url]) => url)).toEqual([
      'https://api.example.test/players/%232C0Y/chart?option=2',
      'https://api.example.test/clubs/%232GYVR08LL/image?option=1',
      'https://api.example.test/clubs/%232GYVR08LL/chart?option=3',
    ]);
    for (const [url, init] of calls) {
      expect(url).not.toContain('bt-secret');
      expect((init.headers as Record<string, string>)['X-API-Key']).toBe('bt-secret');
    }
  });

  it('adds a bounded chart date range without putting the key in the URL', async () => {
    const fetchFn = vi.fn(async () => response(await pngBytes()));
    const client = createBrawlToolsClient({
      apiKey: 'bt-secret',
      baseUrl: 'https://api.example.test',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    await client.fetchClubChart('#2GYVR08LL', 1, {
      from: '23.11.2026',
      to: '29.11.2026',
    });

    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      'https://api.example.test/clubs/%232GYVR08LL/chart?option=1&from=23.11.2026&to=29.11.2026',
    );
    expect(url).not.toContain('bt-secret');
    expect((init.headers as Record<string, string>)['X-API-Key']).toBe('bt-secret');
  });
});

function jsonResponse(body: unknown): Response {
  return response(JSON.stringify(body), 200, 'application/json');
}

describe('BrawlTools JSON enrichment', () => {
  it('parses ranked history, trophy seasons and push stats strictly', async () => {
    const ranked = vi.fn(async () =>
      jsonResponse({
        timestamp: 1,
        data: {
          season: null,
          entries: 3,
          seasons: [
            {
              season: 151,
              entries: 22,
              firstTimestamp: 10,
              lastTimestamp: 20,
              start: { rank: 14, points: 5249 },
              end: { rank: 15, points: 5924 },
              highest: { rank: 16, points: 6381 },
            },
          ],
          items: [{ timestamp: 20, season: 151, rank: 15, points: 5924, trophies: 99174 }],
        },
      }),
    );
    const seasons = vi.fn(async () =>
      jsonResponse({
        timestamp: 1,
        data: {
          items: [
            {
              trophySeason: 55,
              timestamp: 20,
              trophyStart: 86475,
              trophyEnd: 89158,
              push: 2683,
            },
          ],
        },
      }),
    );
    const push = vi.fn(async () =>
      jsonResponse({
        timestamp: 1,
        data: {
          brawlerDaily: [{ id: 16000000, trophies: 1388, highestTrophies: 1418 }],
        },
      }),
    );
    const html = (fn: typeof ranked) =>
      createBrawlToolsClient({ apiKey: null, fetchFn: fn as unknown as typeof fetch });

    const rankedResult = await html(ranked).fetchRankedHistory('#2C0Y', { limit: 3 });
    expect(rankedResult?.seasons[0]?.highest.points).toBe(6381);
    expect(rankedResult?.items[0]?.trophies).toBe(99174);

    const seasonResult = await html(seasons).fetchTrophySeasonHistory('2C0Y');
    expect(seasonResult?.[0]?.push).toBe(2683);

    const pushResult = await html(push).fetchPushStats('2C0Y');
    expect(pushResult?.[0]?.id).toBe(16000000);
  });

  it('parses club history and member log entries strictly', async () => {
    const history = vi.fn(async () =>
      jsonResponse({
        timestamp: 1,
        data: {
          items: [
            {
              timestamp: 20,
              trophies: 415689,
              '3vs3Wins': 83607,
              duoWins: 6104,
              soloWins: 6742,
              members: 6,
              vices: 3,
              elders: 1,
            },
          ],
        },
      }),
    );
    const log = vi.fn(async () =>
      jsonResponse({
        timestamp: 1,
        data: {
          items: [
            {
              type: 'members',
              timestamp: 20,
              data: {
                player: { tag: '#LC890GCPG', name: 'Zyraxx', role: 'member' },
                joined: true,
              },
            },
          ],
        },
      }),
    );
    const html = (fn: typeof history) =>
      createBrawlToolsClient({ apiKey: null, fetchFn: fn as unknown as typeof fetch });

    const historyResult = await html(history).fetchClubHistory('#2GYVR08LL', 3);
    expect(historyResult?.[0]?.threeVsThreeWins).toBe(83607);

    const logResult = await html(log).fetchClubLog('#2GYVR08LL', 3);
    expect(logResult?.[0]?.playerTag).toBe('#LC890GCPG');
    expect(logResult?.[0]?.joined).toBe(true);
  });

  it('returns null for malformed JSON and quota failures', async () => {
    const malformed = createBrawlToolsClient({
      apiKey: null,
      fetchFn: (async () => response('{bad', 200, 'application/json')) as unknown as typeof fetch,
    });
    const limited = createBrawlToolsClient({
      apiKey: null,
      fetchFn: (async () => response('limit', 429, 'application/json')) as unknown as typeof fetch,
    });

    await expect(malformed.fetchRankedHistory('#2C0Y')).resolves.toBeNull();
    await expect(limited.fetchPushStats('#2C0Y')).resolves.toBeNull();
  });
});

describe('BrawlTools CDN URLs', () => {
  it('builds documented PNG URLs only from numeric ids or safe mode hashes', () => {
    const client = createBrawlToolsClient({ cdnBaseUrl: 'https://cdn.example.test/' });

    expect(client.cdnBrawlerPortraitUrl(16000000)).toBe(
      'https://cdn.example.test/brawlers/borders/16000000.png',
    );
    expect(client.cdnBrawlerPortraitUrl(16000001, 'borderless')).toBe(
      'https://cdn.example.test/brawlers/borderless/16000001.png',
    );
    expect(client.cdnPlayerIconUrl(28000000)).toBe(
      'https://cdn.example.test/player-icons/28000000.png',
    );
    expect(client.cdnClubBadgeUrl(8000046)).toBe(
      'https://cdn.example.test/club-badges/8000046.png',
    );
    expect(client.cdnStarPowerUrl(23000001)).toBe(
      'https://cdn.example.test/star-powers/regular/23000001.png',
    );
    expect(client.cdnGadgetUrl(23000002)).toBe(
      'https://cdn.example.test/gadgets/regular/23000002.png',
    );
    expect(client.cdnHyperChargeUrl(16000002)).toBe(
      'https://cdn.example.test/hypercharges/16000002.png',
    );
    expect(client.cdnGearUrl(62000001)).toBe(
      'https://cdn.example.test/gears/regular/62000001.png',
    );
    expect(client.cdnMapUrl(15000026)).toBe('https://cdn.example.test/maps/15000026.png');
    expect(client.cdnGameModeUrl(48000005)).toBe(
      'https://cdn.example.test/game-modes/regular/48000005.png',
    );
    expect(client.cdnGameModeUrl('gemgrab')).toBe(
      'https://cdn.example.test/game-modes/gemgrab.png',
    );
    expect(client.cdnMapUrl('bad id')).toBeNull();
  });
});
