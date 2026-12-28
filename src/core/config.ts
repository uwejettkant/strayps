import os from 'node:os';
import path from 'node:path';
import {
  CONFIG_FILENAME,
  type ConfigFileSchema,
  EMPTY_READ,
  entryThere,
  type FileRead,
  readConfigFile,
  type SettingsFileOptions,
  writeConfigText,
  writeConfigValueAt,
  type WriteConfigValueResult,
  writeDefaultConfigFile,
} from './config-file.js';

export {
  CONFIG_FILENAME,
  LEGACY_CONFIG_FILENAME,
  legacyConfigNotice,
  ownFolderProblem,
  type SettingsFileOptions,
  writeConfigValueAt,
  type WriteConfigValueResult,
} from './config-file.js';

export interface ConfigLimits {
  /**
   * Seconds after which an idle process whose parent is gone counts as frozen: from the scan that saw
   * the parent go, else from its start.
   */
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

function validLimit(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

const CONFIG_SCHEMA: ConfigFileSchema = {
  limitKeys: LIMIT_KEYS,
  defaultLimits: DEFAULT_CONFIG.limits,
  isProgramName,
  validLimit,
};

/** What each setting does. Shown by `strayps config`; the README table mirrors it. */
export const CONFIG_KEY_INFO: Record<ConfigKey, string> = {
  'limits.mcpSilenceTimeoutSec': 'seconds after which an idle process whose parent is gone counts as frozen: from the scan that saw the parent go, else from its start',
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
  private fileState: { repo: FileRead['state']; global: FileRead['state'] } = {
    repo: 'missing',
    global: 'missing',
  };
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

  /** Whether each settings file was missing, read as a valid object, or refused/invalid. */
  public getFileStates(): { repo: FileRead['state']; global: FileRead['state'] } {
    return { ...this.fileState };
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
    this.fileState = { repo: repo.read.state, global: global.read.state };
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
    this.fileState = { repo: repo.read.state, global: global.read.state };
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
    this.fileState.repo = 'ok';
    for (const key of CONFIG_KEYS) this.sources[key] = 'repo';
    return filePath;
  }

  private readLayers(): { repo: Layer; global: Layer } {
    const repoPath = this.configFilePath;
    const globalPath = this.globalPath;
    return {
      repo: {
        path: repoPath ?? '',
        label: CONFIG_FILENAME,
        read: repoPath ? readConfigFile(repoPath, CONFIG_SCHEMA) : EMPTY_READ,
      },
      global: {
        path: globalPath ?? '',
        label: globalPath ? displayPath(globalPath) : 'global settings',
        read: globalPath ? readConfigFile(globalPath, CONFIG_SCHEMA, { ownFolder: true }) : EMPTY_READ,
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
        notices.push(`limits.${key} override must be a whole number >= 1 (got ${JSON.stringify(overrideValue)}), ignored`);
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
 * Writes a settings file with every default (`strayps init`), never the values of another file:
 * copied into a repository, the global ones would hide later changes to the global file. Refuses a
 * link at that path, like every write.
 */
export function writeDefaultConfig(filePath: string, options: SettingsFileOptions = {}): string {
  return writeDefaultConfigFile(filePath, DEFAULT_CONFIG, options);
}
