import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface ConfigLimits {
  /** Seconds without CPU activity before an orphaned process (parent gone) counts as frozen. */
  mcpSilenceTimeoutSec: number;
  /** Hours after which a session outside the current repository (any, without one) counts as stale. */
  staleSessionHours: number;
}

/** What the process monitor needs to know beyond its built-in rules. */
export interface StraypsConfig {
  /** Program names to treat as coding agents, on top of the built-in names and MCP clients. */
  agents: string[];
  limits: ConfigLimits;
}

/** Values that take precedence over `.strayps.json`, e.g. from the programmatic API. */
export interface ConfigOverrides {
  agents?: string[];
  limits?: Partial<ConfigLimits>;
}

export interface ConfigManagerOptions {
  /** Never write `.strayps.json` (used by `--demo`). Reading and reloading still work. */
  readOnly?: boolean;
  /**
   * The global settings file, for every repository and for strayps without one (default:
   * `defaultGlobalConfigPath()`); null reads none.
   */
  globalConfigPath?: string | null;
}

export const CONFIG_FILENAME = '.strayps.json';

/**
 * Where the global settings file lives: `$XDG_CONFIG_HOME/strayps/config.json`, or
 * `~/.config/strayps/config.json` when that variable is not an absolute path (the XDG Base
 * Directory specification says to ignore a relative one).
 */
export function defaultGlobalConfigPath(env: NodeJS.ProcessEnv = process.env, homeDir: string = os.homedir()): string {
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(homeDir, '.config');
  return path.join(base, 'strayps', 'config.json');
}

/** A path as a person reads it in a message: the home directory as ~. */
function displayPath(filePath: string): string {
  const home = os.homedir().replace(/\/+$/, '');
  if (home.length > 1 && (filePath === home || filePath.startsWith(`${home}/`))) return `~${filePath.slice(home.length)}`;
  return filePath;
}

/** The file agent-leash read before the rename. strayps never opens it. */
export const LEGACY_CONFIG_FILENAME = '.agentguard.json';

/**
 * A line for the user when a repository still has agent-leash's config file, which strayps
 * ignores. Only `lstat`: the file is never opened, so nothing in it is read or quoted, and a link
 * there is never followed (scenario pass, 20.11.2026: it was ignored without a word).
 */
export function legacyConfigNotice(rootDir: string): string | null {
  const there = (name: string): boolean => {
    try {
      fs.lstatSync(path.join(path.resolve(rootDir), name));
      return true;
    } catch {
      return false;
    }
  };
  if (!there(LEGACY_CONFIG_FILENAME)) return null;
  const next = there(CONFIG_FILENAME)
    ? `carry over what you still need with "strayps config set", then the old file can go.`
    : `rename it to ${CONFIG_FILENAME} to keep its values.`;
  return `${LEGACY_CONFIG_FILENAME} is from agent-leash; strayps does not read it: ${next}`;
}

export const DEFAULT_CONFIG: StraypsConfig = {
  agents: [],
  limits: {
    mcpSilenceTimeoutSec: 45,
    staleSessionHours: 6,
  },
};

const LIMIT_KEYS: ReadonlyArray<keyof ConfigLimits> = [
  'mcpSilenceTimeoutSec',
  'staleSessionHours',
];

export type ConfigKey = 'agents' | `limits.${keyof ConfigLimits}`;

export const CONFIG_KEYS: ConfigKey[] = [...LIMIT_KEYS.map((key) => `limits.${key}` as ConfigKey), 'agents'];

/** A program name as `ps` shows it: no path, no spaces. */
function isProgramName(value: unknown): value is string {
  return typeof value === 'string' && /^[^\s/\\]+$/.test(value.trim());
}

/** What each setting does. Shown by `strayps config`; the README table mirrors it. */
export const CONFIG_KEY_INFO: Record<ConfigKey, string> = {
  'limits.mcpSilenceTimeoutSec': 'seconds without CPU activity before an orphaned process (its parent is gone) counts as frozen',
  'limits.staleSessionHours': 'hours after which a session outside the current repository (any session when there is none) counts as stale, if it is also idle for ten minutes (no new process, under 8 s CPU time)',
  agents:
    'more program names to treat as coding agents (exact name, e.g. vibe); agents that start MCP servers are found without this',
};

/**
 * Where an effective value comes from: the built-in default, the global file, the repository's
 * `.strayps.json`, or an override from the programmatic API.
 */
export type ConfigSource = 'default' | 'global' | 'repo' | 'override';

export interface ConfigReloadResult {
  /** True if both files were valid and their values are now in effect. */
  applied: boolean;
  /** Settings whose effective value changed, e.g. "limits.staleSessionHours 6 → 12". */
  changes: string[];
  /**
   * When `applied` is false: the problems that are the reason, each prefixed with its file when
   * both files have one. Otherwise: the notices about `.strayps.json` (see `getWarnings`).
   */
  warnings: string[];
  /**
   * The files this result is about, as a person reads them (`.strayps.json`, the global file's
   * path): the invalid ones when nothing was applied, otherwise the ones that changed.
   */
  files: string[];
}

/** Upper bound for .strayps.json; a real one is a few hundred bytes. */
const CONFIG_MAX_BYTES = 1024 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
/** A FIFO put in place of .strayps.json must not block strayps in open(). */
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

/** How a settings file is read and written. */
export interface SettingsFileOptions {
  /**
   * The file lives in a folder of strayps's own (the global file's `strayps` folder): that folder
   * is created when a value is written, and refused when it is a symbolic link. A watched agent
   * could link it to a repository, whose config.json would then be read, rewritten and deleted
   * (safety review, 29.11.2026). The repository's `.strayps.json` sits in the repository root,
   * which strayps never creates.
   */
  ownFolder?: boolean;
}

/** Why the folder of a file in a folder of strayps's own cannot be used, or null when it can. */
export function ownFolderProblem(filePath: string): string | null {
  try {
    const stat = fs.lstatSync(path.dirname(filePath));
    if (stat.isSymbolicLink()) return 'its folder is a symbolic link';
    if (!stat.isDirectory()) return 'its folder is not a folder';
  } catch {
    // not there yet: created when a value is written
  }
  return null;
}

/**
 * Reads .strayps.json only when it is a plain file. A link there would make strayps read
 * whatever it points to (.env), and the JSON error message would quote it into the log.
 */
function readConfigText(
  filePath: string,
  options: SettingsFileOptions = {},
): { state: 'missing' } | { state: 'ok'; text: string } | { state: 'invalid'; reason: string } {
  const folder = options.ownFolder ? ownFolderProblem(filePath) : null;
  if (folder) return { state: 'invalid', reason: `${folder}; strayps reads only a plain file in a folder of its own there` };
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    return { state: 'missing' };
  }
  if (stat.isSymbolicLink()) {
    return { state: 'invalid', reason: 'it is a symbolic link; strayps reads only a plain file there' };
  }
  if (!stat.isFile() || stat.nlink !== 1) return { state: 'invalid', reason: 'it is not a plain file' };
  if (stat.size > CONFIG_MAX_BYTES) return { state: 'invalid', reason: 'it is larger than 1 MB' };
  // The agent can swap the file between lstat and open: check again on what was opened, and never
  // let a read error escape (it would end strayps from inside a reload)
  let fd: number;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch {
    return { state: 'invalid', reason: 'it cannot be read as a plain file' };
  }
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1) return { state: 'invalid', reason: 'it is not a plain file' };
    if (opened.size > CONFIG_MAX_BYTES) return { state: 'invalid', reason: 'it is larger than 1 MB' };
    return { state: 'ok', text: fs.readFileSync(fd, 'utf-8') };
  } catch {
    return { state: 'invalid', reason: 'it cannot be read as a plain file' };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Where JSON.parse failed, without its message: that message quotes the start of the text, and
 * the text is not necessarily a configuration.
 */
function describeJsonError(err: unknown): string {
  const message = err instanceof Error ? err.message : '';
  const lineColumn = message.match(/line (\d+) column (\d+)/);
  if (lineColumn) return `file is not valid JSON (line ${lineColumn[1]}, column ${lineColumn[2]})`;
  const position = message.match(/position (\d+)/);
  if (position) return `file is not valid JSON (at character ${Number(position[1]) + 1})`;
  return 'file is not valid JSON';
}

/**
 * Writes a settings file; refuses a link at that path instead of writing to its target. Only a
 * folder of strayps's own is created when missing, private to the user, and never used through a
 * link.
 */
function writeConfigText(filePath: string, text: string, options: SettingsFileOptions = {}): void {
  if (options.ownFolder) {
    const folder = ownFolderProblem(filePath);
    if (folder) {
      throw new Error(`${path.dirname(filePath)} is not usable: ${folder}; strayps writes only into a folder of its own there. Nothing was changed.`);
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  }
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) {
      throw new Error(`${filePath} is a symbolic link; strayps writes only a plain file there. Nothing was changed.`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o644);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) {
      throw new Error(`${filePath} is not a plain file of its own; strayps writes only a plain file there. Nothing was changed.`);
    }
    const content = Buffer.from(text, 'utf-8');
    fs.ftruncateSync(fd, 0);
    fs.writeFileSync(fd, content);
  } finally {
    fs.closeSync(fd);
  }
}

// --- Reading the file -------------------------------------------------------------------------

interface ValueError {
  /** What is wrong, without saying what happens instead. */
  message: string;
  /** What the startup load does instead, appended to the message. */
  startupSuffix: string;
}

interface FileRead {
  state: 'missing' | 'ok' | 'invalid';
  invalidReason?: string;
  agents?: string[];
  limits: Partial<ConfigLimits>;
  /** Invalid values; they are left out of `agents` / `limits`. */
  errors: ValueError[];
  /** Things that are valid but probably not what was meant (unknown keys). */
  notices: string[];
}

function validLimit(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readConfigFile(filePath: string, options: SettingsFileOptions = {}): FileRead {
  const result: FileRead = { state: 'missing', limits: {}, errors: [], notices: [] };
  const file = readConfigText(filePath, options);
  if (file.state === 'missing') return result;
  if (file.state === 'invalid') {
    result.state = 'invalid';
    result.invalidReason = file.reason;
    return result;
  }

  let record: Record<string, unknown>;
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.text) as unknown;
  } catch (err) {
    result.state = 'invalid';
    result.invalidReason = describeJsonError(err);
    return result;
  }
  if (!isRecord(parsed)) {
    result.state = 'invalid';
    result.invalidReason = 'file is not valid JSON (top level must be a JSON object)';
    return result;
  }
  record = parsed;
  result.state = 'ok';

  for (const key of Object.keys(record)) {
    if (key === 'mode') {
      // The modes were removed: an old file still loads, the key just has no effect
      result.notices.push('"mode" no longer exists and is ignored: strayps always watches by the settings in this file');
      continue;
    }
    if (key === 'protectedFiles') {
      // The file guard was removed: an old file still loads, the key just has no effect
      result.notices.push('"protectedFiles" no longer exists and is ignored: only processes are monitored');
      continue;
    }
    if (key !== 'agents' && key !== 'limits') {
      result.notices.push(`"${key}" is not a known setting and is ignored`);
    }
  }

  if (record.agents !== undefined) {
    if (Array.isArray(record.agents)) {
      const names = record.agents.filter(isProgramName).map((name) => name.trim());
      if (names.length !== record.agents.length) {
        result.errors.push({
          message: 'agents contains entries that are not program names (a name like "vibe", no path, no spaces)',
          startupSuffix: ', they were ignored',
        });
      }
      result.agents = names;
    } else {
      result.errors.push({
        message: 'agents must be an array of program names',
        startupSuffix: ', using none',
      });
    }
  }

  if (record.limits !== undefined) {
    if (isRecord(record.limits)) {
      for (const [key, value] of Object.entries(record.limits)) {
        if (!(LIMIT_KEYS as ReadonlyArray<string>).includes(key)) {
          result.notices.push(`limits.${key} is not a known setting and is ignored`);
          continue;
        }
        const limitKey = key as keyof ConfigLimits;
        const valid = validLimit(value);
        if (valid === null) {
          result.errors.push({
            message: `limits.${key} must be a number >= 1 (got ${JSON.stringify(value)})`,
            startupSuffix: `, using ${DEFAULT_CONFIG.limits[limitKey]}`,
          });
        } else {
          result.limits[limitKey] = valid;
        }
      }
    } else {
      result.errors.push({ message: 'limits must be an object', startupSuffix: ', using the defaults' });
    }
  }

  return result;
}

function describeChanges(before: StraypsConfig, after: StraypsConfig): string[] {
  const changes: string[] = [];
  for (const key of LIMIT_KEYS) {
    if (before.limits[key] !== after.limits[key]) {
      changes.push(`limits.${key} ${before.limits[key]} → ${after.limits[key]}`);
    }
  }
  const agentsRemoved = before.agents.filter((name) => !after.agents.includes(name));
  const agentsAdded = after.agents.filter((name) => !before.agents.includes(name));
  if (agentsRemoved.length > 0) changes.push(`no longer treated as agents: ${agentsRemoved.join(', ')}`);
  if (agentsAdded.length > 0) changes.push(`now treated as agents: ${agentsAdded.join(', ')}`);
  return changes;
}

// --- The manager ------------------------------------------------------------------------------

/** One settings file as last read: where it is, what a person calls it, what was in it. */
interface Layer {
  path: string;
  label: string;
  read: FileRead;
}

/** The warnings a file read at startup gives: invalid values fall back to the defaults. */
function startupWarnings(file: FileRead): string[] {
  const warnings: string[] = [];
  if (file.state === 'invalid') warnings.push(`${file.invalidReason}, using the defaults`);
  for (const error of file.errors) warnings.push(`${error.message}${error.startupSuffix}`);
  warnings.push(...file.notices);
  return warnings;
}

/** A file whose content a running strayps does not apply: broken, unreadable, or a bad value. */
function cannotApply(file: FileRead): string[] | null {
  if (file.state === 'invalid') return [file.invalidReason ?? 'file is not valid JSON'];
  if (file.errors.length > 0) return [...file.errors.map((e) => e.message), ...file.notices];
  return null;
}

/** What was read, to tell which file a reload changed. */
function signature(file: FileRead): string {
  return JSON.stringify([file.state, file.invalidReason, file.agents, file.limits, file.errors, file.notices]);
}

const EMPTY_READ: FileRead = { state: 'missing', limits: {}, errors: [], notices: [] };

/**
 * The settings strayps works with, from up to two files: the `.strayps.json` of the current
 * repository, and a global file for every repository and for strayps without one. Each setting
 * comes from the repository file, else from the global file, else from the default.
 */
export class ConfigManager {
  private rootDir: string | null;
  private globalPath: string | null;
  private config: StraypsConfig;
  /** About `.strayps.json`, and about overrides. */
  private warnings: string[] = [];
  /** About the global file. */
  private globalWarnings: string[] = [];
  private overrides: ConfigOverrides;
  private readOnly: boolean;
  private sources: Record<ConfigKey, ConfigSource>;
  private lastSignature = { repo: signature(EMPTY_READ), global: signature(EMPTY_READ) };

  /**
   * `rootDir` is the current repository; null when there is none, and then no `.strayps.json` is
   * read at all, only the global file.
   */
  constructor(
    rootDir: string | null = process.cwd(),
    initialConfig?: ConfigOverrides,
    options: ConfigManagerOptions = {},
  ) {
    this.rootDir = rootDir === null ? null : path.resolve(rootDir);
    this.globalPath =
      options.globalConfigPath === null ? null : path.resolve(options.globalConfigPath ?? defaultGlobalConfigPath());
    this.overrides = initialConfig ?? {};
    this.readOnly = options.readOnly ?? false;
    this.sources = Object.fromEntries(CONFIG_KEYS.map((key) => [key, 'default'])) as Record<
      ConfigKey,
      ConfigSource
    >;
    this.config = this.loadFromDiskOrDefaults();
  }

  /** The repository's `.strayps.json`, or null without a current repository. */
  public get configFilePath(): string | null {
    return this.rootDir === null ? null : path.join(this.rootDir, CONFIG_FILENAME);
  }

  /** The global settings file, or null when none is read. */
  public get globalConfigPath(): string | null {
    return this.globalPath;
  }

  /** The files a running strayps watches for changes. */
  public watchedFiles(): string[] {
    return [this.configFilePath, this.globalPath].filter((file): file is string => file !== null);
  }

  public getConfig(): StraypsConfig {
    return {
      agents: [...this.config.agents],
      limits: { ...this.config.limits },
    };
  }

  /** Problems found in `.strayps.json` (and in overrides) during the last load or reload. */
  public getWarnings(): string[] {
    return [...this.warnings];
  }

  /** Problems found in the global file during the last load or reload. */
  public getGlobalWarnings(): string[] {
    return [...this.globalWarnings];
  }

  /** Every warning as a line for a person, each starting with the file it is about. */
  public getWarningLines(): string[] {
    const globalLabel = this.globalPath ? displayPath(this.globalPath) : 'global settings';
    return [
      ...this.warnings.map((warning) => `${CONFIG_FILENAME}: ${warning}`),
      ...this.globalWarnings.map((warning) => `${globalLabel}: ${warning}`),
    ];
  }

  /**
   * One line per settings file whose values apply now, naming those values: at startup a value the
   * watched agent wrote into either file applied without a word, while every later edit is logged
   * (safety review L5, maintainer decision 30.11.2026). The values are untrusted text.
   */
  public getAppliedLines(): string[] {
    const config = this.getConfig();
    const valueOf = (key: ConfigKey): string =>
      key === 'agents'
        ? config.agents.length > 0 ? config.agents.join(', ') : 'none'
        : String(config.limits[key.slice('limits.'.length) as keyof ConfigLimits]);
    const files: Array<[ConfigSource, string]> = [
      ['repo', CONFIG_FILENAME],
      ['global', this.globalPath ? displayPath(this.globalPath) : 'global settings'],
    ];
    const lines: string[] = [];
    for (const [source, label] of files) {
      const keys = CONFIG_KEYS.filter((key) => this.sources[key] === source);
      if (keys.length > 0) lines.push(`Settings from ${label}: ${keys.map((key) => `${key} = ${valueOf(key)}`).join('; ')}`);
    }
    return lines;
  }

  /** Where each effective value comes from: built-in default, the global file, the repository file, or an override. */
  public getSources(): Record<ConfigKey, ConfigSource> {
    return { ...this.sources };
  }

  /**
   * Something is there as `.strayps.json`, followed or not: a link that points nowhere is
   * reported, not called missing. False without a current repository.
   */
  public hasConfigFile(): boolean {
    return this.configFilePath !== null && entryThere(this.configFilePath);
  }

  /** Something is there as the global file, followed or not. */
  public hasGlobalConfigFile(): boolean {
    return this.globalPath !== null && entryThere(this.globalPath);
  }

  public isReadOnly(): boolean {
    return this.readOnly;
  }

  /**
   * Loads the files as at startup: invalid values fall back to the defaults, with a warning each.
   * Passing `overrides` replaces the overrides given to the constructor.
   */
  public loadFromDiskOrDefaults(overrides?: ConfigOverrides): StraypsConfig {
    if (overrides) this.overrides = overrides;
    const { repo, global } = this.readLayers();
    const merged = this.merge(repo.read, global.read);
    this.config = merged.config;
    this.warnings = [...startupWarnings(repo.read), ...merged.notices];
    this.globalWarnings = startupWarnings(global.read);
    this.lastSignature = { repo: signature(repo.read), global: signature(global.read) };
    return this.getConfig();
  }

  /**
   * Re-reads both files while strayps runs. When either has invalid content, nothing is applied:
   * the previous settings stay in effect and the result says why. A half-applied pair would be a
   * state nobody wrote.
   */
  public reload(): ConfigReloadResult {
    const { repo, global } = this.readLayers();
    const problems = [repo, global]
      .map((layer) => ({ layer, problems: cannotApply(layer.read) }))
      .filter((entry): entry is { layer: Layer; problems: string[] } => entry.problems !== null);
    if (problems.length > 0) {
      const warnings =
        problems.length === 1
          ? problems[0].problems
          : problems.flatMap(({ layer, problems: list }) => list.map((problem) => `${layer.label}: ${problem}`));
      return { applied: false, changes: [], warnings, files: problems.map(({ layer }) => layer.label) };
    }

    const changedFiles = [
      ...(signature(repo.read) !== this.lastSignature.repo ? [repo.label] : []),
      ...(signature(global.read) !== this.lastSignature.global ? [global.label] : []),
    ];
    const before = this.getConfig();
    const merged = this.merge(repo.read, global.read);
    this.config = merged.config;
    this.warnings = [...repo.read.notices, ...merged.notices];
    this.globalWarnings = [...global.read.notices];
    this.lastSignature = { repo: signature(repo.read), global: signature(global.read) };
    return {
      applied: true,
      changes: describeChanges(before, this.config),
      warnings: this.getWarnings(),
      files: changedFiles.length > 0 ? changedFiles : [repo.label],
    };
  }

  /** Writes the complete effective configuration to `.strayps.json` (library API). */
  public saveConfig(customConfig?: StraypsConfig): string {
    if (this.readOnly) {
      throw new Error(`${CONFIG_FILENAME} is read-only in this session`);
    }
    const filePath = this.configFilePath;
    if (filePath === null) {
      throw new Error(`${CONFIG_FILENAME} cannot be written: there is no current repository`);
    }
    if (customConfig) {
      this.config = {
        agents: [...(customConfig.agents ?? [])],
        limits: { ...customConfig.limits },
      };
    }
    writeConfigText(filePath, JSON.stringify(this.config, null, 2) + '\n');
    for (const key of CONFIG_KEYS) this.sources[key] = 'repo';
    return filePath;
  }

  private readLayers(): { repo: Layer; global: Layer } {
    const repoPath = this.configFilePath;
    const globalPath = this.globalPath;
    return {
      repo: { path: repoPath ?? '', label: CONFIG_FILENAME, read: repoPath ? readConfigFile(repoPath) : EMPTY_READ },
      global: {
        path: globalPath ?? '',
        label: globalPath ? displayPath(globalPath) : 'global settings',
        read: globalPath ? readConfigFile(globalPath, { ownFolder: true }) : EMPTY_READ,
      },
    };
  }

  private merge(repo: FileRead, global: FileRead): { config: StraypsConfig; notices: string[] } {
    const notices: string[] = [];
    const sources = { ...this.sources };

    const limits = { ...DEFAULT_CONFIG.limits };
    for (const key of LIMIT_KEYS) {
      const overrideValue = this.overrides.limits?.[key];
      const validOverride = overrideValue === undefined ? null : validLimit(overrideValue);
      if (overrideValue !== undefined && validOverride === null) {
        notices.push(`limits.${key} override must be a number >= 1 (got ${JSON.stringify(overrideValue)}), ignored`);
      }
      if (validOverride !== null) {
        limits[key] = validOverride;
        sources[`limits.${key}`] = 'override';
      } else if (repo.limits[key] !== undefined) {
        limits[key] = repo.limits[key]!;
        sources[`limits.${key}`] = 'repo';
      } else if (global.limits[key] !== undefined) {
        limits[key] = global.limits[key]!;
        sources[`limits.${key}`] = 'global';
      } else {
        sources[`limits.${key}`] = 'default';
      }
    }

    // A list in the repository file replaces the global one: one place says which names count
    let agents: string[];
    if (this.overrides.agents) {
      agents = [...this.overrides.agents];
      sources.agents = 'override';
    } else if (repo.agents) {
      agents = [...repo.agents];
      sources.agents = 'repo';
    } else if (global.agents) {
      agents = [...global.agents];
      sources.agents = 'global';
    } else {
      agents = [...DEFAULT_CONFIG.agents];
      sources.agents = 'default';
    }

    this.sources = sources;
    return { config: { agents, limits }, notices };
  }
}

/** Something is there, followed or not (`lstat`). */
function entryThere(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

// --- Changing single values (strayps config set / unset) ----------------------------------

/** Accepts `limits.staleSessionHours`, `staleSessionHours` or any capitalization of either. */
export function resolveConfigKey(input: string): ConfigKey | null {
  const wanted = input.trim().toLowerCase();
  for (const key of CONFIG_KEYS) {
    if (key.toLowerCase() === wanted) return key;
    if (key.startsWith('limits.') && key.slice('limits.'.length).toLowerCase() === wanted) return key;
  }
  return null;
}

export type ParsedConfigValue =
  | { ok: true; value: number | string[] }
  | { ok: false; error: string };

/** Validates a value typed on the command line for one setting. */
export function parseConfigValue(key: ConfigKey, raw: string): ParsedConfigValue {
  const text = raw.trim();
  if (key === 'agents') {
    const names = text
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean);
    if (names.length === 0) {
      return { ok: false, error: 'expected one or more program names, separated by commas' };
    }
    const invalid = names.find((name) => !isProgramName(name));
    return invalid
      ? { ok: false, error: `"${invalid}" is not a program name (no path, no spaces), e.g. vibe` }
      : { ok: true, value: names };
  }
  // 400 digits are a number too, but Infinity, written to the file as null
  if (!/^\d+$/.test(text) || Number(text) < 1 || !Number.isSafeInteger(Number(text))) {
    return { ok: false, error: `${key} must be a whole number >= 1 (got "${raw}")` };
  }
  return { ok: true, value: Number(text) };
}

export interface WriteConfigValueResult {
  filePath: string;
  /** The file did not exist before. */
  created: boolean;
  /** The value that was in the file before, if any. */
  previous: unknown;
  /** False when there was nothing to change (unset of a key that is not in the file). */
  changed: boolean;
}

/**
 * Sets one key in `.strayps.json` (or removes it when `value` is undefined), keeping every
 * other key exactly as it is. Refuses to touch a file that is not valid JSON.
 */
export function writeConfigValue(
  rootDir: string,
  key: ConfigKey,
  value: number | string[] | undefined,
): WriteConfigValueResult {
  return writeConfigValueAt(path.join(path.resolve(rootDir), CONFIG_FILENAME), key, value);
}

/**
 * Like `writeConfigValue`, for a settings file anywhere: the global one, with `ownFolder`. Its
 * folder is then created when the value is written, never when there is nothing to change.
 */
export function writeConfigValueAt(
  filePath: string,
  key: ConfigKey,
  value: number | string[] | undefined,
  options: SettingsFileOptions = {},
): WriteConfigValueResult {
  const file = readConfigText(filePath, options);
  if (file.state === 'invalid') {
    throw new Error(`${filePath} cannot be changed: ${file.reason}. Nothing was changed.`);
  }
  const exists = file.state === 'ok';
  let record: Record<string, unknown> = {};
  if (file.state === 'ok') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(file.text) as unknown;
    } catch (err) {
      throw new Error(`${filePath}: ${describeJsonError(err)}. Fix it first; nothing was changed.`);
    }
    if (!isRecord(parsed)) {
      throw new Error(`${filePath} must contain a JSON object. Fix it first; nothing was changed.`);
    }
    record = parsed;
  }

  let previous: unknown;
  if (key.startsWith('limits.')) {
    const limitKey = key.slice('limits.'.length);
    const limits = isRecord(record.limits) ? { ...record.limits } : {};
    previous = limits[limitKey];
    if (value === undefined) {
      delete limits[limitKey];
    } else {
      limits[limitKey] = value;
    }
    if (Object.keys(limits).length > 0) {
      record.limits = limits;
    } else {
      delete record.limits;
    }
  } else {
    previous = record[key];
    if (value === undefined) {
      delete record[key];
    } else {
      record[key] = value;
    }
  }

  const changed = value !== undefined || previous !== undefined;
  if (!changed) {
    return { filePath, created: false, previous, changed: false };
  }
  writeConfigText(filePath, JSON.stringify(record, null, 2) + '\n', options);
  return { filePath, created: !exists, previous, changed: true };
}

/**
 * Writes a settings file with every default (`strayps init`), never the values of another file:
 * copied into a repository, the global ones would hide later changes to the global file. Refuses a
 * link at that path, like every write.
 */
export function writeDefaultConfig(filePath: string, options: SettingsFileOptions = {}): string {
  writeConfigText(filePath, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n', options);
  return filePath;
}
