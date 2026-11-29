import type { ChatInputCommandInteraction } from 'discord.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handleLeaderboard: vi.fn(async () => undefined),
  handleEvents: vi.fn(async () => undefined),
  handleBrawler: vi.fn(async () => undefined),
  handleBrawlers: vi.fn(async () => undefined),
  handleStaff: vi.fn(async () => undefined),
  handleAudit: vi.fn(async () => undefined),
  handleAuto: vi.fn(async () => undefined),
  handleInactivity: vi.fn(async () => undefined),
  handleSettings: vi.fn(async () => undefined),
  handleSyncCommand: vi.fn(async () => undefined),
  handleUpdate: vi.fn(async () => undefined),
  handleClubRoles: vi.fn(async () => undefined),
  handleFn: vi.fn(async () => undefined),
}));

vi.mock('../leaderboard.js', async (importActual) => ({
  ...(await importActual<typeof import('../leaderboard.js')>()),
  handleLeaderboard: mocks.handleLeaderboard,
}));
vi.mock('../events.js', async (importActual) => ({
  ...(await importActual<typeof import('../events.js')>()),
  handleEvents: mocks.handleEvents,
}));
vi.mock('../brawlers.js', async (importActual) => ({
  ...(await importActual<typeof import('../brawlers.js')>()),
  handleBrawler: mocks.handleBrawler,
  handleBrawlers: mocks.handleBrawlers,
}));
vi.mock('../staff.js', async (importActual) => ({
  ...(await importActual<typeof import('../staff.js')>()),
  handleStaff: mocks.handleStaff,
}));
vi.mock('../audit.js', async (importActual) => ({
  ...(await importActual<typeof import('../audit.js')>()),
  handleAudit: mocks.handleAudit,
}));
vi.mock('../auto.js', async (importActual) => ({
  ...(await importActual<typeof import('../auto.js')>()),
  handleAuto: mocks.handleAuto,
}));
vi.mock('../inactivity.js', async (importActual) => ({
  ...(await importActual<typeof import('../inactivity.js')>()),
  handleInactivity: mocks.handleInactivity,
}));
vi.mock('../settings.js', async (importActual) => ({
  ...(await importActual<typeof import('../settings.js')>()),
  handleSettings: mocks.handleSettings,
}));
vi.mock('../sync.js', async (importActual) => ({
  ...(await importActual<typeof import('../sync.js')>()),
  handleSyncCommand: mocks.handleSyncCommand,
}));
vi.mock('../update.js', async (importActual) => ({
  ...(await importActual<typeof import('../update.js')>()),
  handleUpdate: mocks.handleUpdate,
}));
vi.mock('../club-roles.js', async (importActual) => ({
  ...(await importActual<typeof import('../club-roles.js')>()),
  handleClubRoles: mocks.handleClubRoles,
}));
vi.mock('../fn.js', async (importActual) => ({
  ...(await importActual<typeof import('../fn.js')>()),
  handleFn: mocks.handleFn,
}));

import { handleClubsAnchor, handleHelpAnchor, handleMeAnchor } from './anchors';
import { handleFnAnchor } from './fn-anchor';
import { handleSettingsAnchor } from './settings-anchor';

function chat(group: string | null, subcommand: string | null): ChatInputCommandInteraction {
  return {
    options: {
      getSubcommandGroup: vi.fn(() => group),
      getSubcommand: vi.fn(() => subcommand),
    },
    reply: vi.fn(async () => undefined),
  } as unknown as ChatInputCommandInteraction;
}

function receivedSubcommand(mock: ReturnType<typeof vi.fn>): string | null {
  const interaction = mock.mock.calls[0]?.[0] as ChatInputCommandInteraction | undefined;
  return interaction?.options.getSubcommand(false) ?? null;
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockClear();
});

describe('folded chat-input routing', () => {
  it('routes /clubs rankings to the original leaderboard handler', async () => {
    await handleClubsAnchor(chat('rankings', 'progression'));

    expect(mocks.handleLeaderboard).toHaveBeenCalledOnce();
    expect(receivedSubcommand(mocks.handleLeaderboard)).toBe('progression');
  });

  it('routes /clubs events to the original events handler', async () => {
    await handleClubsAnchor(chat('events', 'upcoming'));

    expect(mocks.handleEvents).toHaveBeenCalledOnce();
    expect(receivedSubcommand(mocks.handleEvents)).toBe('upcoming');
  });

  it('routes /me brawlers detail to the original brawler handler', async () => {
    await handleMeAnchor(chat('brawlers', 'detail'));

    expect(mocks.handleBrawler).toHaveBeenCalledOnce();
    expect(mocks.handleBrawlers).not.toHaveBeenCalled();
  });

  it('routes /help staff list to the original staff handler', async () => {
    await handleHelpAnchor(chat('staff', 'list'));

    expect(mocks.handleStaff).toHaveBeenCalledOnce();
    expect(receivedSubcommand(mocks.handleStaff)).toBe('list');
  });

  it.each(['run', 'status'] as const)('routes /settings sync %s to the sync handler', async (subcommand) => {
    await handleSettingsAnchor(chat('sync', subcommand));

    expect(mocks.handleSyncCommand).toHaveBeenCalledOnce();
    expect(receivedSubcommand(mocks.handleSyncCommand)).toBe(subcommand);
  });

  it('routes /settings inactivity set to the inactivity handler', async () => {
    await handleSettingsAnchor(chat('inactivity', 'set'));

    expect(mocks.handleInactivity).toHaveBeenCalledOnce();
    expect(receivedSubcommand(mocks.handleInactivity)).toBe('set');
  });

  it('routes /settings audit view to the audit handler', async () => {
    await handleSettingsAnchor(chat('audit', 'view'));

    expect(mocks.handleAudit).toHaveBeenCalledOnce();
  });

  it('routes /settings automation setup to the auto setup handler', async () => {
    await handleSettingsAnchor(chat('automation', 'setup'));

    expect(mocks.handleAuto).toHaveBeenCalledOnce();
    expect(receivedSubcommand(mocks.handleAuto)).toBe('setup');
  });

  it('routes /settings refresh-roles to the role refresh handler', async () => {
    await handleSettingsAnchor(chat(null, 'refresh-roles'));

    expect(mocks.handleUpdate).toHaveBeenCalledOnce();
  });

  it('keeps the original settings subcommands on the settings handler', async () => {
    await handleSettingsAnchor(chat(null, 'view'));

    expect(mocks.handleSettings).toHaveBeenCalledOnce();
    expect(mocks.handleSyncCommand).not.toHaveBeenCalled();
  });

  it('routes /fn club-roles set to the original club-role handler', async () => {
    await handleFnAnchor(chat('club-roles', 'set'));

    expect(mocks.handleClubRoles).toHaveBeenCalledOnce();
    expect(receivedSubcommand(mocks.handleClubRoles)).toBe('set');
    expect(mocks.handleFn).not.toHaveBeenCalled();
  });

  it('keeps the original /fn routes on the fn handler', async () => {
    await handleFnAnchor(chat(null, 'list'));

    expect(mocks.handleFn).toHaveBeenCalledOnce();
    expect(mocks.handleClubRoles).not.toHaveBeenCalled();
  });
});
