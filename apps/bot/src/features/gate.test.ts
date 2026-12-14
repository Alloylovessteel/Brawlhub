import { describe, expect, it } from 'vitest';
import { resolveFeatureForCommand, resolveFeatureForComponent } from './gate';

describe('feature gate route resolution', () => {
  it('gates club usage but keeps club management available', () => {
    expect(resolveFeatureForCommand('clubs', null, 'details')).toBe('club_commands');
    expect(resolveFeatureForCommand('clubs', 'view', 'add')).toBeNull();
    expect(resolveFeatureForCommand('clubs', 'clublogs', 'add')).toBeNull();
    expect(resolveFeatureForCommand('clubs', null, 'register')).toBeNull();
    expect(resolveFeatureForCommand('clubs', null, 'remove')).toBeNull();
    expect(resolveFeatureForCommand('clubs', null, 'fields')).toBeNull();
  });

  it('gates player/member commands', () => {
    expect(resolveFeatureForCommand('me', null, 'profile')).toBe('player_commands');
    expect(resolveFeatureForCommand('player', null, 'history')).toBe('player_commands');
    expect(resolveFeatureForCommand('members', null, 'roster')).toBe('member_commands');
  });

  it('gates verification flow but keeps verification management available', () => {
    expect(resolveFeatureForCommand('verify', null, 'tag')).toBe('verification');
    expect(resolveFeatureForCommand('verify', null, 'check')).toBe('verification');
    expect(resolveFeatureForCommand('verify', null, 'status')).toBeNull();
    expect(resolveFeatureForCommand('verify', 'accounts', 'list')).toBeNull();
    expect(resolveFeatureForCommand('verify', null, 'set-verified-role')).toBeNull();
  });

  it('gates /fn participant actions but keeps config/repair actions available', () => {
    expect(resolveFeatureForCommand('fn', null, 'me')).toBe('roles');
    expect(resolveFeatureForCommand('fn', 'rules', 'me')).toBe('roles');
    expect(resolveFeatureForCommand('fn', 'nickname', 'me')).toBe('nicknames');
    expect(resolveFeatureForCommand('fn', 'nickname', 'set')).toBeNull();
    expect(resolveFeatureForCommand('fn', 'rules', 'refresh')).toBeNull();
    expect(resolveFeatureForCommand('fn', null, 'list')).toBeNull();
  });

  it('never gates settings/help', () => {
    expect(resolveFeatureForCommand('settings', null, 'view')).toBeNull();
    expect(resolveFeatureForCommand('help', null, 'directory')).toBeNull();
  });

  it('resolves component prefixes and bypasses management/config components', () => {
    expect(resolveFeatureForComponent('clubs:view:g1:u1:TAG')).toBe('club_commands');
    expect(resolveFeatureForComponent('clubs:overview:g1')).toBeNull();
    expect(resolveFeatureForComponent('club-overview:toggle:g1')).toBeNull();
    expect(resolveFeatureForComponent('settings:setup:n:back')).toBeNull();
    expect(resolveFeatureForComponent('help:page:2')).toBeNull();
    expect(resolveFeatureForComponent('fn:me:g1')).toBe('roles');
    expect(resolveFeatureForComponent('fn:rules-refresh:g1')).toBeNull();
    expect(resolveFeatureForComponent('verify:delete-me:tok')).toBeNull();
    expect(resolveFeatureForComponent('verify:start:tok')).toBe('verification');
  });
});
