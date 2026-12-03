import { describe, expect, it } from 'vitest';
import {
  buildClubLogEventEmbed,
  buildClubLogsConfigEmbed,
  buildScheduledClubLogDigestEmbed,
  buildScheduledClubLogEventEmbed,
} from './embed';
import type { ClubLogView } from '../types';
import type { ClubLogDigestBoundary } from './digest';
import type { ClubLogConfig, ClubLogEvent } from './types';

const GUILD_ID = '123456789012345678';
const LOG: ClubLogConfig = {
  id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  guildId: GUILD_ID,
  clubId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  clubTag: 'ALPHA',
  clubName: 'Alpha',
  channelId: '111111111111111222',
  periods: ['today'],
};

function event(overrides: Partial<ClubLogEvent> = {}): ClubLogEvent {
  return {
    kind: 'membership',
    id: 'e1',
    clubId: LOG.clubId,
    playerTag: 'PLAYER',
    playerName: 'Player',
    description: '#PLAYER joined #ALPHA',
    detectedAt: '2026-11-20T12:00:00.000Z',
    ...overrides,
  };
}

/** Compare the information in a value without depending on markdown wrappers. */
function plain(value: string | undefined | null): string {
  return (value ?? '').replace(/\*\*/g, '').replace(/`/g, '');
}

function contentLength(json: {
  title?: string;
  description?: string;
  fields?: readonly { name: string; value: string }[];
  footer?: { text: string };
}): number {
  return (
    (json.title?.length ?? 0) +
    (json.description?.length ?? 0) +
    (json.footer?.text.length ?? 0) +
    (json.fields ?? []).reduce((sum, field) => sum + field.name.length + field.value.length, 0)
  );
}

describe('buildClubLogsConfigEmbed', () => {
  it('lists this guild’s logs with club tags and channel mentions', () => {
    const embed = buildClubLogsConfigEmbed({
      guildId: GUILD_ID,
      logs: [
        LOG,
        {
          ...LOG,
          id: 'log-2',
          clubTag: 'BRAVO',
          clubName: 'Bravo',
          channelId: '333',
          periods: ['week', 'season'],
        },
      ],
      notice: 'Club log configured.',
    });
    const json = embed.toJSON();

    expect(plain(json.description)).toContain(GUILD_ID);
    expect(json.fields?.map((field) => plain(field.value))).toEqual([
      'Club log configured.',
      '<#111111111111111222> • Today',
      '<#333> • This Week, This Season',
    ]);
    expect(json.fields?.map((field) => field.name)).toEqual([
      'Update',
      'Alpha (#ALPHA)',
      'Bravo (#BRAVO)',
    ]);
    expect(contentLength(json as never)).toBeLessThanOrEqual(6000);
  });

  it('states when a guild has no logs', () => {
    const json = buildClubLogsConfigEmbed({ guildId: GUILD_ID, logs: [] }).toJSON();
    expect(json.description).toContain('No club logs');
    expect(json.description).toContain(GUILD_ID);
  });
});

describe('buildClubLogEventEmbed', () => {
  it('renders stored events with timestamps and the stored-history footer', () => {
    const embed = buildClubLogEventEmbed({
      log: LOG,
      events: [
        event(),
        event({
          kind: 'role',
          id: 'e2',
          description: 'Player (64,809 🏆) was demoted to Member.',
          detectedAt: '2026-11-20T12:05:00.000Z',
        }),
        event({
          kind: 'capacity',
          id: 'e3',
          playerTag: null,
          description: 'Club full | members (30/30)',
          detectedAt: '2026-11-20T12:10:00.000Z',
        }),
      ],
      now: new Date('2026-11-20T12:15:00.000Z'),
    });
    const json = embed.toJSON();

    expect(json.title).toBe('#ALPHA club log');
    expect(json.footer?.text).toBe('From stored BrawlHub sync history • not live');
    expect(json.fields).toHaveLength(3);
    expect(json.fields?.map((field) => field.name)).toEqual([
      expect.stringContaining('Membership'),
      expect.stringContaining('Role updated'),
      expect.stringContaining('Capacity'),
    ]);
    expect(json.fields?.[1]?.value).toContain('Player (64,809 🏆) was demoted to Member.');
    const expectedTimestamp = `<t:${Math.floor(Date.parse('2026-11-20T12:05:00.000Z') / 1000)}:f>`;
    expect(json.fields?.[1]?.value).toContain(expectedTimestamp);
  });

  it('truncates long and numerous events within Discord limits', () => {
    const events = Array.from({ length: 30 }, (_, index) =>
      event({ id: `e${index}`, description: 'X'.repeat(4000), detectedAt: `2026-11-20T12:${String(index % 60).padStart(2, '0')}:00.000Z` }),
    );
    const json = buildClubLogEventEmbed({
      log: LOG,
      events,
      now: new Date('2026-11-20T12:30:00.000Z'),
    }).toJSON();

    expect(json.fields).toHaveLength(25);
    for (const field of json.fields ?? []) {
      expect(field.name.length).toBeLessThanOrEqual(256);
      expect(field.value.length).toBeLessThanOrEqual(1024);
    }
    expect(contentLength(json as never)).toBeLessThanOrEqual(6000);
  });
});

function digestView(): ClubLogView {
  return {
    club: {
      id: LOG.clubId,
      tag: 'ALPHA',
      name: 'Alpha',
      description: null,
      trophies: 1_552_046,
      requiredTrophies: null,
      memberCount: 30,
      lastSyncedAt: '2026-11-21T23:59:59.999Z',
    },
    period: 'today',
    rows: [
      {
        rank: 1,
        member: {
          tag: '#PLAYER',
          name: 'Player',
          trophies: 65_650,
          role: null,
          playerId: null,
          highestTrophies: 65_650,
        },
        change: 1_000,
      },
      {
        rank: 2,
        member: {
          tag: '#MISSING',
          name: 'Missing',
          trophies: 50_000,
          role: null,
          playerId: null,
          highestTrophies: 50_000,
        },
        change: 0,
        unavailable: true,
      },
    ],
    unavailable: 1,
    latestSnapshotAt: '2026-11-21T23:59:59.999Z',
    latestSyncAt: '2026-11-21T23:59:59.999Z',
  };
}

const DIGEST_BOUNDARY: ClubLogDigestBoundary = {
  period: 'today',
  periodKey: '2026-11-21',
  windowStart: new Date('2026-11-21T00:00:00.000Z'),
  windowEnd: new Date('2026-11-21T23:59:59.999Z'),
  label: 'Nov 21',
};

describe('scheduled club log embeds', () => {
  it('renders Members & Roles as a text embed with no image and bounded fields', () => {
    const events = Array.from({ length: 30 }, (_, index) =>
      event({ id: `e${index}`, description: 'X'.repeat(4000) }),
    );
    const embed = buildScheduledClubLogEventEmbed(
      { name: 'Alpha', tag: 'ALPHA' },
      events,
      { memberCount: 30, isFull: true },
    );

    expect(embed.title).toBe('Alpha • Club Logs');
    expect(embed.image).toBeUndefined();
    expect(embed.fields?.length).toBeLessThanOrEqual(25);
    expect(embed.fields?.find((field) => field.name === 'Capacity')?.value).toBe('30/30 full');
    expect(embed.fields?.find((field) => field.name === 'Membership')?.value).toBe('20');
    for (const field of embed.fields ?? []) {
      expect(field.name.length).toBeLessThanOrEqual(256);
      expect(field.value.length).toBeLessThanOrEqual(1000);
    }
    expect(contentLength(embed as never)).toBeLessThanOrEqual(6000);
  });

  it('renders daily trophy progression with no BrawlTools credit', () => {
    const embed = buildScheduledClubLogDigestEmbed(digestView(), DIGEST_BOUNDARY);

    expect(embed.title).toBe('Alpha • Club Log / Trophy Progression');
    expect(embed.description).toBe('Daily • Nov 21 (UTC) • 2 members • 1 unavailable');
    expect(embed.image).toBeUndefined();
    expect(embed.fields?.[0]?.value).toContain('#PLAYER');
    expect(embed.fields?.[0]?.value).toContain('+1,000');
    expect(embed.fields?.[0]?.value).toContain('—');
    expect(JSON.stringify(embed)).not.toContain('BrawlTools');
    expect(contentLength(embed as never)).toBeLessThanOrEqual(6000);
  });

  it('labels a live digest as the current UTC day', () => {
    const embed = buildScheduledClubLogDigestEmbed(digestView(), DIGEST_BOUNDARY, true);

    expect(embed.description).toBe('Daily • current UTC day (UTC) • 2 members • 1 unavailable');
    expect(embed.footer?.text).toContain('Current UTC day');
  });
});
