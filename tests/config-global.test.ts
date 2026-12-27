import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CONFIG_FILENAME,
  ConfigManager,
  DEFAULT_CONFIG,
  defaultGlobalConfigPath,
  writeConfigValue,
  writeConfigValueAt,
  writeDefaultConfig,
} from '../src/core/config.js';
import type { ActivityEvent } from '../src/core/events.js';
import { cleanupTmpDirs, createHarness, makeTmpDir, writeFiles } from './helpers/harness.js';

afterEach(cleanupTmpDirs);

/** A global settings file in a folder of its own, not created yet. */
function globalFile(): string {
  return path.join(makeTmpDir('strayps-xdg-'), 'strayps', 'config.json');
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : `${JSON.stringify(value)}\n`);
}

function configEvents(events: ActivityEvent[]) {
  return events.filter((e) => e.type === 'config-reload');
}

describe('the global settings file', () => {
  it('lives in XDG_CONFIG_HOME when that is an absolute path, else in ~/.config', () => {
    expect(defaultGlobalConfigPath({ XDG_CONFIG_HOME: '/srv/conf' }, '/home/dev')).toBe('/srv/conf/strayps/config.json');
    // a relative value is not a place: the specification says to ignore it
    expect(defaultGlobalConfigPath({ XDG_CONFIG_HOME: 'conf' }, '/home/dev')).toBe('/home/dev/.config/strayps/config.json');
    expect(defaultGlobalConfigPath({ XDG_CONFIG_HOME: '' }, '/home/dev')).toBe('/home/dev/.config/strayps/config.json');
    expect(defaultGlobalConfigPath({}, '/home/dev')).toBe('/home/dev/.config/strayps/config.json');
    // the test suite points it at its own temporary folder
    expect(defaultGlobalConfigPath()).toBe(path.join(process.env.XDG_CONFIG_HOME!, 'strayps', 'config.json'));
    expect(defaultGlobalConfigPath().startsWith(os.homedir())).toBe(false);
  });

  it('takes each setting from the repository file first, then the global file, then the default', () => {
    const repo = makeTmpDir();
    const global = globalFile();
    writeJson(global, { agents: ['vibe'], limits: { staleSessionHours: 12, mcpSilenceTimeoutSec: 90 } });
    writeFiles(repo, { [CONFIG_FILENAME]: JSON.stringify({ limits: { staleSessionHours: 3 } }) });

    const manager = new ConfigManager(repo, undefined, { globalConfigPath: global });
    expect(manager.getConfig()).toEqual({ agents: ['vibe'], limits: { staleSessionHours: 3, mcpSilenceTimeoutSec: 90 } });
    expect(manager.getSources()).toEqual({
      'limits.staleSessionHours': 'repo',
      'limits.mcpSilenceTimeoutSec': 'global',
      agents: 'global',
    });
    expect(manager.globalConfigPath).toBe(global);
    expect(manager.configFilePath).toBe(path.join(repo, CONFIG_FILENAME));

    // a list in the repository file replaces the global one, it is not added to it
    writeFiles(repo, { [CONFIG_FILENAME]: JSON.stringify({ agents: ['opencode'] }) });
    manager.reload();
    expect(manager.getConfig().agents).toEqual(['opencode']);
    expect(manager.getConfig().limits.staleSessionHours).toBe(12);
    expect(manager.getSources()['limits.staleSessionHours']).toBe('global');

    // without a global file, every value not in the repository file is a default
    const plain = new ConfigManager(repo, undefined, { globalConfigPath: globalFile() });
    expect(plain.getConfig()).toEqual({ ...DEFAULT_CONFIG, agents: ['opencode'] });
  });

  it('reads only the global file without a current repository', () => {
    const global = globalFile();
    writeJson(global, { limits: { staleSessionHours: 12 } });
    const manager = new ConfigManager(null, undefined, { globalConfigPath: global });

    expect(manager.configFilePath).toBeNull();
    expect(manager.hasConfigFile()).toBe(false);
    expect(manager.getConfig().limits.staleSessionHours).toBe(12);
    expect(manager.getSources()['limits.staleSessionHours']).toBe('global');
    expect(manager.watchedFiles()).toEqual([global]);
    expect(() => manager.saveConfig()).toThrow('no current repository');
  });

  it('reads the global file only when it is a plain file, never through a link, and says which file has a problem', () => {
    const secretDir = makeTmpDir();
    const secret = path.join(secretDir, '.env');
    fs.writeFileSync(secret, 'API_KEY=SECRET-123\n');
    const global = globalFile();
    fs.mkdirSync(path.dirname(global), { recursive: true });
    fs.symlinkSync(secret, global);

    const manager = new ConfigManager(null, undefined, { globalConfigPath: global });
    expect(manager.getConfig()).toEqual(DEFAULT_CONFIG);
    expect(manager.getWarnings()).toEqual([]);
    expect(manager.getGlobalWarnings().join(' ')).toContain('symbolic link');
    expect(manager.getWarningLines()).toEqual([
      `${global}: it is a symbolic link; strayps reads only a plain file there, using the defaults`,
    ]);
    expect(JSON.stringify([manager.getWarningLines(), manager.reload()])).not.toContain('SECRET');
  });

  it('names the file in every warning line: the repository file as .strayps.json, the global one by its path', () => {
    const repo = makeTmpDir();
    const global = globalFile();
    writeJson(global, { limits: { staleSessionHours: 0 } });
    writeFiles(repo, { [CONFIG_FILENAME]: JSON.stringify({ limits: 'x' }) });
    const manager = new ConfigManager(repo, undefined, { globalConfigPath: global });
    expect(manager.getWarningLines()).toEqual([
      '.strayps.json: limits must be an object, using the defaults',
      `${global}: limits.staleSessionHours must be a whole number >= 1 (got 0), using 6`,
    ]);
  });

  it('names each file whose values apply, with those values, for the start of strayps', () => {
    // A value the watched agent wrote into either file applied at startup without a word; only
    // later edits were logged (safety review L5, maintainer decision 30.11.2026)
    const repo = makeTmpDir();
    const global = globalFile();
    writeJson(global, { agents: ['vibe', 'crush'], limits: { staleSessionHours: 12, mcpSilenceTimeoutSec: 90 } });
    writeFiles(repo, { [CONFIG_FILENAME]: JSON.stringify({ limits: { staleSessionHours: 3 } }) });
    expect(new ConfigManager(repo, undefined, { globalConfigPath: global }).getAppliedLines()).toEqual([
      'Settings from .strayps.json: limits.staleSessionHours = 3',
      `Settings from ${global}: limits.mcpSilenceTimeoutSec = 90; agents = vibe, crush`,
    ]);
    // what the repository file sets is not named for the global file, where it does not apply
    writeFiles(repo, { [CONFIG_FILENAME]: JSON.stringify({ agents: [], limits: { staleSessionHours: 3, mcpSilenceTimeoutSec: 45 } }) });
    expect(new ConfigManager(repo, undefined, { globalConfigPath: global }).getAppliedLines()).toEqual([
      'Settings from .strayps.json: limits.mcpSilenceTimeoutSec = 45; limits.staleSessionHours = 3; agents = none',
    ]);
    // without a repository only the global file applies; without files, there is no line
    expect(new ConfigManager(null, undefined, { globalConfigPath: global }).getAppliedLines()).toEqual([
      `Settings from ${global}: limits.mcpSilenceTimeoutSec = 90; limits.staleSessionHours = 12; agents = vibe, crush`,
    ]);
    expect(new ConfigManager(makeTmpDir(), undefined, { globalConfigPath: globalFile() }).getAppliedLines()).toEqual([]);
    // a value given on the command line comes from no file
    expect(new ConfigManager(null, { limits: { staleSessionHours: 2 } }, { globalConfigPath: globalFile() }).getAppliedLines()).toEqual([]);
  });

  it('writes a value to the global file only when asked, creating its folder, and keeps the rest of it', () => {
    const global = globalFile();
    expect(fs.existsSync(path.dirname(global))).toBe(false);

    const first = writeConfigValueAt(global, 'limits.staleSessionHours', 12, { ownFolder: true });
    expect(first).toMatchObject({ filePath: global, created: true, changed: true });
    expect(fs.statSync(path.dirname(global)).mode & 0o777).toBe(0o700);
    writeConfigValueAt(global, 'agents', ['vibe'], { ownFolder: true });
    expect(JSON.parse(fs.readFileSync(global, 'utf-8'))).toEqual({ limits: { staleSessionHours: 12 }, agents: ['vibe'] });

    // removing what is not there creates nothing
    const elsewhere = globalFile();
    expect(writeConfigValueAt(elsewhere, 'agents', undefined, { ownFolder: true })).toMatchObject({ changed: false });
    expect(fs.existsSync(path.dirname(elsewhere))).toBe(false);

    // a link in its place is refused, not followed
    const target = path.join(makeTmpDir(), 'target.json');
    fs.writeFileSync(target, '{}');
    fs.mkdirSync(path.dirname(elsewhere), { recursive: true });
    fs.symlinkSync(target, elsewhere);
    expect(() => writeConfigValueAt(elsewhere, 'agents', ['vibe'], { ownFolder: true })).toThrow('symbolic link');
    expect(fs.readFileSync(target, 'utf-8')).toBe('{}');
  });

  it('never reads or writes the global file through a linked folder: the strayps folder must be a folder of its own', () => {
    // A watched agent could link ~/.config/strayps to a repository: its config.json would be read,
    // rewritten by config set --global and deleted by init --global --force (safety review, 29.11.2026)
    const repo = makeTmpDir();
    const victim = path.join(repo, 'config.json');
    fs.writeFileSync(victim, '{"limits":{"staleSessionHours":2},"private":"marker"}\n');
    const xdg = makeTmpDir('strayps-xdg-');
    fs.symlinkSync(repo, path.join(xdg, 'strayps'));
    const global = path.join(xdg, 'strayps', 'config.json');

    const manager = new ConfigManager(null, undefined, { globalConfigPath: global });
    expect(manager.getConfig()).toEqual(DEFAULT_CONFIG);
    expect(manager.getFileStates()).toEqual({ repo: 'missing', global: 'invalid' });
    expect(manager.getSources()['limits.staleSessionHours']).toBe('default');
    expect(manager.getWarningLines()).toEqual([
      `${global}: its folder is a symbolic link; strayps reads only a plain file in a folder of its own there, using the defaults`,
    ]);
    expect(JSON.stringify(manager.getWarningLines())).not.toContain('marker');
    expect(manager.reload()).toMatchObject({ applied: false, files: [global] });

    expect(() => writeConfigValueAt(global, 'agents', ['vibe'], { ownFolder: true })).toThrow('is a symbolic link');
    expect(() => writeDefaultConfig(global, { ownFolder: true })).toThrow('is a symbolic link');
    expect(fs.readFileSync(victim, 'utf-8')).toBe('{"limits":{"staleSessionHours":2},"private":"marker"}\n');
  });

  it('creates no folder for a repository file: a write into a folder that does not exist fails', () => {
    const missing = path.join(makeTmpDir(), 'no-such-repo');
    expect(() => writeConfigValue(missing, 'agents', ['vibe'])).toThrow();
    expect(() => writeDefaultConfig(path.join(missing, CONFIG_FILENAME))).toThrow();
    expect(() => new ConfigManager(missing).saveConfig()).toThrow();
    expect(fs.existsSync(missing)).toBe(false);
  });

  it('writes the defaults, never values from another file, when a file is created with init', () => {
    const repo = makeTmpDir();
    // the global file every ConfigManager reads by default (in the suite's own XDG_CONFIG_HOME):
    // the values init must not copy
    const global = defaultGlobalConfigPath();
    writeJson(global, { agents: ['vibe'], limits: { staleSessionHours: 12 } });
    try {
      const written = writeDefaultConfig(path.join(repo, CONFIG_FILENAME));
      expect(written).toBe(path.join(repo, CONFIG_FILENAME));
      expect(JSON.parse(fs.readFileSync(written, 'utf-8'))).toEqual(DEFAULT_CONFIG);

      const fresh = globalFile();
      writeDefaultConfig(fresh, { ownFolder: true });
      expect(JSON.parse(fs.readFileSync(fresh, 'utf-8'))).toEqual(DEFAULT_CONFIG);
    } finally {
      fs.rmSync(path.dirname(global), { recursive: true, force: true });
    }
  });
});

describe('a running session with a global file', () => {
  it('logs at its start each file whose values apply, and each problem in them, as warnings naming the file', () => {
    // As warnings, like every reload: they show with --quiet (safety review L5, 30.11.2026)
    const global = globalFile();
    writeJson(global, { agents: ['vibe'], limits: { mcpSilenceTimeoutSec: 0 } });
    const h = createHarness({ files: { [CONFIG_FILENAME]: JSON.stringify({ limits: { staleSessionHours: 9 } }) }, globalConfigPath: global });
    h.session.logSettingsAtStart();
    expect(configEvents(h.session.getSnapshot().events).map((e) => [e.severity, e.message]).reverse()).toEqual([
      ['warn', 'Settings from .strayps.json: limits.staleSessionHours = 9'],
      ['warn', `Settings from ${global}: agents = vibe`],
      ['warn', `${global}: limits.mcpSilenceTimeoutSec must be a whole number >= 1 (got 0), using 45`],
    ]);
  });

  it('applies a valid change to the global file at once and warns about it, naming the file', () => {
    const h = createHarness({ noRepository: true });
    const global = h.configManager.globalConfigPath!;
    writeJson(global, { limits: { staleSessionHours: 12 } });

    const result = h.session.reloadConfig();
    expect(result.applied).toBe(true);
    expect(h.monitor.getStaleSessionHours()).toBe(12);
    const [event] = configEvents(h.session.getSnapshot().events);
    // the watched agent can write this file as well as the user can: visible with --quiet
    expect(event.severity).toBe('warn');
    expect(event.message).toBe(`${global} reloaded: limits.staleSessionHours 6 → 12`);
  });

  it('keeps the previous settings when an edit to either file is not valid, and says which file', () => {
    const h = createHarness();
    const global = h.configManager.globalConfigPath!;
    writeJson(global, { limits: { staleSessionHours: 12 } });
    h.session.reloadConfig();

    writeJson(global, '{ broken');
    writeFiles(h.dir, { [CONFIG_FILENAME]: JSON.stringify({ limits: { mcpSilenceTimeoutSec: 90 } }) });
    const result = h.session.reloadConfig();
    expect(result.applied).toBe(false);
    // not even the valid repository file is applied: a half-applied pair is a state nobody wrote
    expect(h.monitor.getSilenceTimeoutSec()).toBe(45);
    expect(h.monitor.getStaleSessionHours()).toBe(12);
    const [event] = configEvents(h.session.getSnapshot().events);
    expect(event.severity).toBe('warn');
    expect(event.message).toBe(
      `${global} changed but was not applied, previous settings kept: file is not valid JSON (line 1, column 3)`,
    );

    // both broken: both files are named, and each problem with its file
    writeFiles(h.dir, { [CONFIG_FILENAME]: '{ broken' });
    expect(h.session.reloadConfig()).toMatchObject({ applied: false, files: [CONFIG_FILENAME, global] });
    const [both] = configEvents(h.session.getSnapshot().events);
    expect(both.message).toBe(
      `${CONFIG_FILENAME} and ${global} changed but was not applied, previous settings kept: ` +
        `${CONFIG_FILENAME}: file is not valid JSON (line 1, column 3); ${global}: file is not valid JSON (line 1, column 3)`,
    );
    expect(h.monitor.getSilenceTimeoutSec()).toBe(45);
    expect(h.monitor.getStaleSessionHours()).toBe(12);
  });

  it('logs nothing when a global change is hidden by the repository file', () => {
    const h = createHarness({ files: { [CONFIG_FILENAME]: JSON.stringify({ limits: { staleSessionHours: 3 } }) } });
    const global = h.configManager.globalConfigPath!;
    writeJson(global, { limits: { staleSessionHours: 12 } });
    expect(h.session.reloadConfig()).toMatchObject({ applied: true, changes: [] });
    expect(configEvents(h.session.getSnapshot().events)).toEqual([]);
    expect(h.session.getSnapshot().config.limits.staleSessionHours).toBe(3);
  });

  it('notices edits to the global file by itself, with and without a current repository', async () => {
    // in a repository both files are watched, not only the first one
    for (const h of [createHarness({ noRepository: true }), createHarness()]) {
      const global = h.configManager.globalConfigPath!;
      h.session.watchConfigFile(25);
      try {
        await new Promise((resolve) => setTimeout(resolve, 60));
        writeJson(global, { limits: { staleSessionHours: 11 } });
        const started = Date.now();
        while (h.session.getSnapshot().config.limits.staleSessionHours !== 11) {
          if (Date.now() - started > 4000) {
            throw new Error(`change to the global file was not picked up (repository: ${h.session.hasRepository()})`);
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      } finally {
        h.session.unwatchConfigFile();
      }
    }
  });
});
