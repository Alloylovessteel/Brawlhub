export interface HelpCommandEntry {
  readonly name: string;
  readonly usage: string;
  readonly description: string;
  readonly permission?: string;
}

export interface HelpCategory {
  readonly name: string;
  readonly entries: readonly HelpCommandEntry[];
  /** Feature flag that owns this category. Omitted for always-available categories. */
  readonly feature?: 'club_commands' | 'player_commands' | 'member_commands' | 'verification' | 'roles' | 'nicknames';
}

/**
 * Curated directory of commands that are registered in the current bot build.
 * Tests verify this list against the active command registry so unavailable or
 * pending commands cannot be advertised accidentally.
 */
export const HELP_CATEGORIES: readonly HelpCategory[] = [
  {
    name: 'Club',
    feature: 'club_commands',
    entries: [
      {
        name: 'clubs',
        usage:
          '/clubs details | /clubs overview [style:classic|image|chart] [tag:CLUBTAG] | /clubs members | /clubs leaderboard | /clubs rankings clubs|players|trophies|progression | /clubs events active|upcoming | /clubs log | /clubs history | /clubs compare [view:summary|history|chart|image] | /clubs view add|remove|list | /clubs fields | /clubs clublogs add|remove|list|preview | /clubs register | /clubs remove',
        description:
          'Show club details and overviews, members, logs, history, official events and leaderboards, compare clubs, and configure the server’s club overview, reports and full-page club-log PNG previews.',
        permission:
          'clubs:write for view, fields, clublogs, register and remove; details, overview, members, leaderboard, rankings, events, log, history and compare are public',
      },
    ],
  },
  {
    name: 'Player',
    feature: 'player_commands',
    entries: [
      {
        name: 'me',
        usage:
          '/me profile [tag:PLAYERTAG] | /me image [tag:PLAYERTAG] [mode:profile|brawler|rank|trophies|highest|season|history|win_rate|match_card|last_matches] | /me chart option:activity [tag:PLAYERTAG] [period:30d] | /me brawlers list|detail',
        description:
          'Show an interactive verified profile, post a public player image or chart, and browse verified brawler statistics. Leave tag blank to use your verified player; tag is only an override for verified users. Images and charts try BrawlTools first, then fall back to stored official data.',
      },
    ],
  },
  {
    name: 'Player insights',
    feature: 'player_commands',
    entries: [
      {
        name: 'player',
        usage:
          '/player history tag:PLAYERTAG | /player battles tag:PLAYERTAG | /player clubs tag:PLAYERTAG | /player compare first:PLAYERTAG second:OTHERTAG | /player ranked-history tag:PLAYERTAG | /player trophy-seasons tag:PLAYERTAG | /player push-stats tag:PLAYERTAG | /player best-performance tag:PLAYERTAG',
        description:
          'Show public player history, battles, clubs, comparisons, ranked seasons, trophy-season pushes, per-brawler push stats and best performances. Extra views try BrawlTools first and fall back to stored official data.',
      },
    ],
  },
  {
    name: 'Membership',
    feature: 'member_commands',
    entries: [
      {
        name: 'members',
        usage: '/members roster | /members history | /members find player query:PLAYERTAG',
        description: 'Show tracked members, club history and verified-member searches.',
        permission: 'members:verify for discord searches',
      },
    ],
  },
  {
    name: 'Verification',
    feature: 'verification',
    entries: [
      {
        name: 'verify',
        usage:
          '/verify tag tag:<tag> | /verify check | /verify cancel | /verify status | /verify info | /verify settings | /verify list | /verify accounts list|set-main | /verify links set user:@USER tag:<tag> | /verify find user|tag | /verify unverify-one user|tag | /verify unverify-all user:@USER | /verify delete-me | /verify set-verified-role | /verify clear-verified-role | /verify set-unverified-role | /verify clear-unverified-role | /verify set-verification-log-channel | /verify clear-verification-log-channel',
        description:
          'Verify ownership of a Brawl Stars account with automatic icon checks, manage your linked accounts, and let staff list, find or revoke links. Staff can also configure the verified/unverified roles and the verification log channel. `/verify check` remains an immediate fallback.',
        permission:
          'members:verify for staff link actions, clubs:write for verification roles/log channel, and members:delete for deletion',
      },
    ],
  },
  {
    name: 'Roles and automation',
    feature: 'roles',
    entries: [
      {
        name: 'fn',
        usage:
          '/fn list | /fn set tier:DIAMOND role:@ROLE | /fn me | /fn nickname view | /fn nickname set prefix:[TAG] [club:<registered club>] | /fn nickname clear [club] | /fn nickname enable | /fn nickname disable | /fn nickname me | /fn rules view|set|clear|enable|disable|refresh|me | /fn club-roles view|setup|set|clear|refresh|me',
        description:
          'View ranked roles, map an official tier to a Discord role, configure all official-stat auto roles in one rules editor, manage club-rank roles, refresh your own roles, and configure automatic verified-player nicknames with a server default or per-club prefix.',
        permission:
          'clubs:write for /fn set, /fn rules set|clear|enable|disable|refresh, /fn club-roles setup|set|clear|refresh and /fn nickname set, clear, enable and disable',
      },
    ],
  },
  {
    name: 'Administration',
    entries: [
      {
        name: 'settings',
        usage:
          '/settings view | /settings setup | /settings roles-view | /settings set-role-mapping | /settings clear-role-mapping | /settings set-announcement-channel | /settings clear-announcement-channel | /settings set-overview-channel | /settings clear-overview-channel | /settings set-verified-role | /settings clear-verified-role | /settings set-unverified-role | /settings clear-unverified-role | /settings set-verification-log-channel | /settings clear-verification-log-channel | /settings set-report-channel | /settings clear-report-channel | /settings sync run|status | /settings inactivity view|set|clear-channel|disable | /settings audit view | /settings automation setup | /settings refresh-roles',
        description:
          'View or change guild settings, open the grouped interactive setup menu (features, channels, roles, reports, verification, automation and per-club nickname prefixes), run or inspect sync, configure inactivity reports, open read-only audit access, preview automation setup, and refresh stored-role assignments. All modules start OFF; enable them in /settings setup → Features.',
        permission:
          'clubs:write for configuration, sync:run for /settings sync run and audit:read for /settings audit view',
      },
    ],
  },
  {
    name: 'Information',
    entries: [
      {
        name: 'help',
        usage: '/help directory | /help about | /help status | /help ping | /help staff overview|list',
        description:
          'Show this command directory, project information, status, bot connectivity or the public staff overview.',
      },
    ],
  },
];

export const ABOUT_SECTIONS: readonly { readonly title: string; readonly body: string }[] = [
  {
    title: 'Purpose',
    body:
      'BrawlHub is an independent community project for tracking Brawl Stars clubs, players, memberships and historical changes in one place.',
  },
  {
    title: 'Multi-club tools',
    body:
      'The bot can work across multiple registered clubs: browse club and player profiles, compare clubs or players, inspect stored history, follow tracked members and review leaderboards.',
  },
  {
    title: 'Discord bot',
    body:
      'BrawlHub exposes club, player and history data through slash commands and limits administrative actions to authorised global staff.',
  },
  {
    title: 'Official API data',
    body:
      'Club and player information is requested from the official Brawl Stars API on a best-effort basis. Requests are validated; when live data is unavailable, the bot can fall back to previously synchronised snapshots.',
  },
  {
    title: 'Important limitations',
    body:
      'BrawlHub is not affiliated with, endorsed by, or an official product of Supercell. Player ownership is verified only through an explicit in-game icon challenge confirmed via the official Brawl Stars API (players must set the exact required default brawler icon shown by the bot; other icons do not verify, and ownership is never inferred from names, tags, or Discord profiles). Blacklist commands remain disabled until safe schema support exists. Per-club sync successes and failures are not recorded by the current schema, and data may be stale if synchronisation fails.',
  },
];
