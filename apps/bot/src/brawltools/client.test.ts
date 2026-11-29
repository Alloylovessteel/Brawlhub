import { afterEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import {
  brawlToolsImageOptionForMode,
  createBrawlToolsClient,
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
  delete process.env.BRAWLTOOLS_TIMEOUT_MS;
});

describe('brawlToolsImageOptionForMode', () => {
  it('maps every /me image preset to a BrawlTools image option', () => {
    expect(brawlToolsImageOptionForMode('profile')).toBe(1);
    expect(brawlToolsImageOptionForMode('brawler')).toBe(3);
    expect(brawlToolsImageOptionForMode('rank')).toBe(4);
    expect(brawlToolsImageOptionForMode('trophies')).toBe(8);
    expect(brawlToolsImageOptionForMode('highest')).toBe(9);
    expect(brawlToolsImageOptionForMode('season')).toBe(10);
    expect(brawlToolsImageOptionForMode('history')).toBe(15);
    expect(brawlToolsImageOptionForMode('constructor')).toBeNull();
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
});
