import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Routes, SlashCommandBuilder, type Interaction } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import {
  commands,
  dispatchInteraction,
  pendingCommands,
  registerCommands,
  type CommandDefinition,
  type CommandRegistrationRest,
} from './index';

interface JsonOption {
  readonly name: string;
  readonly type?: number;
  readonly required?: boolean;
  readonly options?: readonly JsonOption[];
}

function requiredOptionOrderIssues(
  options: readonly JsonOption[] | undefined,
  path: string,
): string[] {
  const issues: string[] = [];
  let seenOptional = false;
  for (const option of options ?? []) {
    const isContainer = option.type === 1 || option.type === 2;
    if (!isContainer) {
      if (option.required === true && seenOptional) issues.push(`${path}${option.name}`);
      if (option.required !== true) seenOptional = true;
    }
    issues.push(...requiredOptionOrderIssues(option.options, `${path}${option.name}.`));
  }
  return issues;
}

function command(name: string, overrides: Partial<CommandDefinition> = {}): CommandDefinition {
  return {
    data: new SlashCommandBuilder().setName(name).setDescription(name),
    handle: vi.fn(async () => undefined),
    ...overrides,
  };
}

function autocompleteInteraction(commandName: string, responded = false): Interaction {
  return {
    commandName,
    responded,
    isAutocomplete: () => true,
    isButton: () => false,
    isAnySelectMenu: () => false,
    isModalSubmit: () => false,
    isChatInputCommand: () => false,
  } as unknown as Interaction;
}

function buttonInteraction(customId: string): Interaction {
  return {
    customId,
    replied: false,
    deferred: false,
    reply: vi.fn(async () => undefined),
    followUp: vi.fn(async () => undefined),
    isAutocomplete: () => false,
    isButton: () => true,
    isAnySelectMenu: () => false,
    isModalSubmit: () => false,
    isChatInputCommand: () => false,
  } as unknown as Interaction;
}

function modalInteraction(customId: string): Interaction {
  return {
    customId,
    replied: false,
    deferred: false,
    reply: vi.fn(async () => undefined),
    followUp: vi.fn(async () => undefined),
    isAutocomplete: () => false,
    isButton: () => false,
    isAnySelectMenu: () => false,
    isModalSubmit: () => true,
    isChatInputCommand: () => false,
  } as unknown as Interaction;
}

function chatInteraction(commandName: string): Interaction {
  return {
    commandName,
    replied: false,
    deferred: false,
    reply: vi.fn(async () => undefined),
    followUp: vi.fn(async () => undefined),
    isAutocomplete: () => false,
    isButton: () => false,
    isAnySelectMenu: () => false,
    isModalSubmit: () => false,
    isChatInputCommand: () => true,
  } as unknown as Interaction;
}

describe('command registry', () => {
  it('registers the 9 Option 3 anchors in order', () => {
    expect(commands.map((command) => command.data.name)).toEqual([
      'clubs',
      'me',
      'player',
      'members',
      'verify',
      'fn',
      'settings',
      'competition',
      'help',
    ]);
  });

  it('places required options before optional options in every registered command', () => {
    const issues = [...commands, ...pendingCommands].flatMap((definition) =>
      requiredOptionOrderIssues(
        definition.data.toJSON().options as readonly JsonOption[] | undefined,
        `${definition.data.name}.`,
      ),
    );

    expect(issues).toEqual([]);
  });

  it('keeps schema-dependent moderation commands unregistered', () => {
    expect(commands.map((command) => command.data.name)).not.toContain('blacklist');
    const blacklist = pendingCommands.find((command) => command.data.name === 'blacklist');
    expect(blacklist).toBeDefined();
    expect(blacklist?.autocomplete).toBeTypeOf('function');
    expect(blacklist?.handleComponent).toBeTypeOf('function');
  });

  it('uses composite handlers for the folded anchors', () => {
    for (const name of ['clubs', 'me', 'player', 'members', 'verify', 'fn', 'settings', 'help']) {
      expect(commands.find((command) => command.data.name === name)?.handleComponent).toBeTypeOf(
        'function',
      );
    }
    for (const name of ['clubs', 'me', 'player', 'members', 'verify']) {
      expect(commands.find((command) => command.data.name === name)?.autocomplete).toBeTypeOf(
        'function',
      );
    }
  });

  it('keeps handlers for the standalone command and every registered anchor', () => {
    expect(commands.find((command) => command.data.name === 'competition')?.autocomplete).toBeTypeOf(
      'function',
    );
    for (const command of commands) {
      expect(command.handleComponent, command.data.name).toBeTypeOf('function');
    }
  });
});

describe('registerCommands', () => {
  const CLIENT_ID = '123456789012345678';
  const PRIMARY_GUILD_ID = '1488531664962326571';
  const JOINED_GUILD_ID = '1501888916024856659';

  function registrar(
    get: ReturnType<typeof vi.fn> = vi.fn(async () => [{ id: JOINED_GUILD_ID }, { id: 'bad' }]),
  ): { rest: CommandRegistrationRest; get: ReturnType<typeof vi.fn>; put: ReturnType<typeof vi.fn> } {
    const put = vi.fn(async () => ({}));
    return { rest: { get, put } as unknown as CommandRegistrationRest, get, put };
  }

  it('registers globally once and clears stale guild copies in every joined guild', async () => {
    const { rest, get, put } = registrar();

    await registerCommands({
      rest,
      token: 'test-token',
      clientId: CLIENT_ID,
      guildId: PRIMARY_GUILD_ID,
      registrationStatePath: null,
    });

    expect(get).toHaveBeenCalledWith(Routes.userGuilds());
    expect(put).toHaveBeenCalledTimes(3);
    expect(put.mock.calls.map(([route]) => route)).toEqual([
      Routes.applicationCommands(CLIENT_ID),
      Routes.applicationGuildCommands(CLIENT_ID, JOINED_GUILD_ID),
      Routes.applicationGuildCommands(CLIENT_ID, PRIMARY_GUILD_ID),
    ]);
    expect(put.mock.calls[0]?.[1].body).toHaveLength(commands.length);
    expect(put.mock.calls[1]?.[1].body).toEqual([]);
    expect(put.mock.calls[2]?.[1].body).toEqual([]);
  });

  it('clears the configured guild command scope when guild listing fails', async () => {
    const get = vi.fn(async () => {
      throw new Error('guild list unavailable');
    });
    const { rest, put } = registrar(get);

    await registerCommands({
      rest,
      token: 'test-token',
      clientId: CLIENT_ID,
      guildId: PRIMARY_GUILD_ID,
      registrationStatePath: null,
    });

    expect(put.mock.calls.map(([route]) => route)).toEqual([
      Routes.applicationCommands(CLIENT_ID),
      Routes.applicationGuildCommands(CLIENT_ID, PRIMARY_GUILD_ID),
    ]);
    expect(put.mock.calls[1]?.[1].body).toEqual([]);
  });

  it('skips registration when the command body is unchanged', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'brawlhub-command-state-'));
    const registrationStatePath = join(directory, 'commands.json');
    try {
      const { rest, put } = registrar();
      const options = {
        rest,
        token: 'test-token',
        clientId: CLIENT_ID,
        guildId: PRIMARY_GUILD_ID,
        registrationStatePath,
      };

      await registerCommands(options);
      expect(put).toHaveBeenCalledTimes(3);

      put.mockClear();
      await registerCommands(options);
      expect(put).not.toHaveBeenCalled();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('leaves guild commands untouched when global registration fails', async () => {
    const { rest, put } = registrar();
    put.mockRejectedValueOnce(new Error('global unavailable'));

    await registerCommands({
      rest,
      token: 'test-token',
      clientId: CLIENT_ID,
      guildId: PRIMARY_GUILD_ID,
      registrationStatePath: null,
    });

    expect(put).toHaveBeenCalledTimes(1);
  });
});

describe('dispatchInteraction', () => {
  it('routes autocomplete interactions to the matching handler', async () => {
    const autocomplete = vi.fn(async () => undefined);
    await dispatchInteraction(
      autocompleteInteraction('club'),
      [command('club', { autocomplete })],
    );
    expect(autocomplete).toHaveBeenCalledOnce();
  });

  it('skips autocomplete handlers that are already acknowledged', async () => {
    const autocomplete = vi.fn(async () => undefined);
    await dispatchInteraction(
      autocompleteInteraction('club', true),
      [command('club', { autocomplete })],
    );
    expect(autocomplete).not.toHaveBeenCalled();
  });

  it('routes component interactions using the custom ID command prefix', async () => {
    const handleComponent = vi.fn(async () => undefined);
    await dispatchInteraction(
      buttonInteraction('club-members:page:2'),
      [command('club-members', { handleComponent })],
    );
    expect(handleComponent).toHaveBeenCalledOnce();
  });

  it('routes help pagination components to the help handler', async () => {
    const handleComponent = vi.fn(async () => undefined);
    await dispatchInteraction(
      buttonInteraction('help:page:2'),
      [command('help', { handleComponent })],
    );
    expect(handleComponent).toHaveBeenCalledOnce();
  });

  it('routes retired component prefixes to their Option 3 anchor', async () => {
    const handleComponent = vi.fn(async () => undefined);
    const interaction = buttonInteraction('club-members:page:2:TAG');
    await dispatchInteraction(interaction, [command('clubs', { handleComponent })]);
    expect(handleComponent).toHaveBeenCalledWith(interaction);
    expect((interaction as { customId: string }).customId).toBe('club-members:page:2:TAG');
  });

  it('routes modal submissions using the custom ID command prefix', async () => {
    const handleModal = vi.fn(async () => undefined);
    const interaction = modalInteraction('settings:modal:nonce:club_prefix:club-1');
    await dispatchInteraction(interaction, [command('settings', { handleModal })]);
    expect(handleModal).toHaveBeenCalledWith(interaction);
  });

  it('replies to modal submissions with no matching handler', async () => {
    const interaction = modalInteraction('retired-modal:nonce');

    await dispatchInteraction(interaction, [command('clubs')]);

    expect(
      (interaction as unknown as { reply: ReturnType<typeof vi.fn> }).reply,
    ).toHaveBeenCalledWith({
      content: 'This form has expired. Run the command again.',
      flags: 64,
    });
  });

  it('replies to components that no longer have a matching handler', async () => {
    const interaction = buttonInteraction('retired-menu:page:2');

    await dispatchInteraction(interaction, [command('clubs')]);

    expect((interaction as unknown as { reply: ReturnType<typeof vi.fn> }).reply).toHaveBeenCalledWith({
      content: 'This menu has expired. Run the command again.',
      flags: 64,
    });
  });

  it('never exposes raw errors to Discord', async () => {
    const reply = vi.fn(async () => undefined);
    const interaction = {
      commandName: 'broken',
      replied: false,
      deferred: false,
      reply,
      followUp: vi.fn(async () => undefined),
      isAutocomplete: () => false,
      isButton: () => false,
      isAnySelectMenu: () => false,
    isModalSubmit: () => false,
      isChatInputCommand: () => true,
    } as unknown as Interaction;

    await dispatchInteraction(
      interaction,
      [
        command('broken', {
          handle: async () => {
            throw new Error('DATABASE_PASSWORD=super-secret stack trace');
          },
        }),
      ],
    );

    expect(reply).toHaveBeenCalledWith({
      content: 'Something went wrong. Please try again later.',
      flags: 64,
    });
  });
});
