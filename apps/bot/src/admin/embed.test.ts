import { describe, expect, it } from 'vitest';
import { mdCode } from '../discord/embed-format';
import { buildRoleMappingsEmbed, buildSettingsViewEmbed, buildSyncStatusEmbed } from './embed';
import type { GuildRoleMappingView, GuildSettingsView, SyncStatusView } from './types';

const lock = {
  scope: 'guild:1488531664962326571',
  lockedBy: 'token',
  lockedAt: '2026-11-20T06:06:09.000Z',
  lockedUntil: '2026-11-20T06:36:09.000Z',
  active: true,
};

const run = {
  id: 'run-1',
  status: 'running',
  periodStart: null,
  startedAt: '2026-11-20T06:06:08.000Z',
  finishedAt: null,
  error: null,
  lastError: 'Sync interrupted by process restart',
  recordsProcessed: 0,
  affectedClubIds: ['club-1'],
  clubTags: ['2UG9UGQJY'],
};

function settings(overrides: Partial<GuildSettingsView> = {}): GuildSettingsView {
  return {
    guildId: '123456789012345678',
    announcementChannelId: '111111111111111111',
    verifiedRoleId: '222222222222222222',
    unverifiedRoleId: '333333333333333333',
    overviewChannelId: null,
    overviewMessageId: null,
    overviewFields: [],
    reportDailyChannelId: null,
    reportWeeklyChannelId: null,
    reportMonthlyChannelId: null,
    rankedRoleIds: {},
    verificationChannelId: null,
    verificationMessageId: null,
    verificationLogChannelId: '444444444444444444',
    updatedAt: '2026-11-20T06:07:00.000Z',
    ...overrides,
  };
}

describe('buildSettingsViewEmbed', () => {
  it('renders unverified role and verification log channel', () => {
    const json = buildSettingsViewEmbed(settings()).toJSON();
    const fields = json.fields ?? [];

    expect(fields.find((field) => field.name === 'Unverified role')?.value).toBe(
      '<@&333333333333333333>',
    );
    expect(fields.find((field) => field.name === 'Verification log channel')?.value).toBe(
      '<#444444444444444444>',
    );
  });
});

describe('buildRoleMappingsEmbed', () => {
  it('renders custom role labels instead of raw IDs', () => {
    const mapping: GuildRoleMappingView = {
      guildId: '123456789012345678',
      discordRoleId: '999999999999999999',
      brawlhubRole: null,
      customRoleId: '11111111-1111-4111-8111-111111111111',
      customRoleName: 'Event lead',
      updatedAt: null,
      label: 'Event lead',
    };

    const json = buildRoleMappingsEmbed(mapping.guildId, [mapping]).toJSON();
    expect(JSON.stringify(json)).toContain('<@&999999999999999999> → **Event lead**');
    expect(JSON.stringify(json)).not.toContain('11111111-1111-4111-8111-111111111111');
  });
});

describe('buildSyncStatusEmbed', () => {
  it('labels a retained last_error as previous on an in-progress run', () => {
    const json = buildSyncStatusEmbed({
      latestRun: run,
      lock,
      generatedAt: new Date('2026-11-20T06:07:00.000Z'),
    } satisfies SyncStatusView).toJSON();
    const fields = json.fields ?? [];

    expect(fields.find((field) => field.name === 'Error')).toBeUndefined();
    expect(fields.find((field) => field.name === 'Previous error')?.value).toBe(
      mdCode('Sync interrupted by process restart'),
    );
  });

  it('shows the active error on a failed run', () => {
    const json = buildSyncStatusEmbed({
      latestRun: {
        ...run,
        status: 'failed',
        error: 'Official API rejected the request',
      },
      lock: { ...lock, active: false },
      generatedAt: new Date('2026-11-20T06:07:00.000Z'),
    } satisfies SyncStatusView).toJSON();
    const fields = json.fields ?? [];

    expect(fields.find((field) => field.name === 'Error')?.value).toBe(
      mdCode('Official API rejected the request'),
    );
  });
});
