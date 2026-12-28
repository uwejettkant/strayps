import fs from 'node:fs';
import path from 'node:path';
import type { ConfigKey, ConfigLimits, StraypsConfig } from './config.js';

export const CONFIG_FILENAME = '.strayps.json';

/** The file agent-leash read before the rename. strayps never opens it. */
export const LEGACY_CONFIG_FILENAME = '.agentguard.json';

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

export interface ValueError {
  /** What is wrong, without saying what happens instead. */
  message: string;
  /** What the startup load does instead, appended to the message. */
  startupSuffix: string;
}

export interface FileRead {
  state: 'missing' | 'ok' | 'invalid';
  invalidReason?: string;
  agents?: string[];
  limits: Partial<ConfigLimits>;
  /** Invalid values; they are left out of `agents` / `limits`. */
  errors: ValueError[];
  /** Things that are valid but probably not what was meant (unknown keys). */
  notices: string[];
}

export const EMPTY_READ: FileRead = { state: 'missing', limits: {}, errors: [], notices: [] };

export interface ConfigFileSchema {
  limitKeys: ReadonlyArray<keyof ConfigLimits>;
  defaultLimits: ConfigLimits;
  isProgramName: (value: unknown) => value is string;
  validLimit: (value: unknown) => number | null;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Something is there, followed or not (`lstat`). */
export function entryThere(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * A line for the user when a repository still has agent-leash's config file, which strayps
 * ignores. Only `lstat`: the file is never opened, so nothing in it is read or quoted, and a link
 * there is never followed (scenario pass, 20.11.2026: it was ignored without a word).
 */
export function legacyConfigNotice(rootDir: string): string | null {
  const there = (name: string): boolean => entryThere(path.join(path.resolve(rootDir), name));
  if (!there(LEGACY_CONFIG_FILENAME)) return null;
  const next = there(CONFIG_FILENAME)
    ? `carry over what you still need with "strayps config set", then the old file can go.`
    : `rename it to ${CONFIG_FILENAME} to keep its values.`;
  return `${LEGACY_CONFIG_FILENAME} is from agent-leash; strayps does not read it: ${next}`;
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
export function writeConfigText(filePath: string, text: string, options: SettingsFileOptions = {}): void {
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

export function readConfigFile(
  filePath: string,
  schema: ConfigFileSchema,
  options: SettingsFileOptions = {},
): FileRead {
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
      const names = record.agents.filter(schema.isProgramName).map((name) => name.trim());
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
        if (!(schema.limitKeys as ReadonlyArray<string>).includes(key)) {
          result.notices.push(`limits.${key} is not a known setting and is ignored`);
          continue;
        }
        const limitKey = key as keyof ConfigLimits;
        const valid = schema.validLimit(value);
        if (valid === null) {
          result.errors.push({
            message: `limits.${key} must be a whole number >= 1 (got ${JSON.stringify(value)})`,
            startupSuffix: `, using ${schema.defaultLimits[limitKey]}`,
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
 * Writes a settings file with the given defaults (`strayps init`), refusing a link at that path,
 * like every write.
 */
export function writeDefaultConfigFile(
  filePath: string,
  defaults: StraypsConfig,
  options: SettingsFileOptions = {},
): string {
  writeConfigText(filePath, JSON.stringify(defaults, null, 2) + '\n', options);
  return filePath;
}
