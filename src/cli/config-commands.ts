import fs from 'node:fs';
import path from 'node:path';
import {
  CONFIG_FILENAME,
  CONFIG_KEY_INFO,
  CONFIG_KEYS,
  type ConfigKey,
  type ConfigLimits,
  ConfigManager,
  defaultGlobalConfigPath,
  legacyConfigNotice,
  ownFolderProblem,
  parseConfigValue,
  resolveConfigKey,
  writeConfigValueAt,
  writeDefaultConfig,
} from '../core/config.js';
import { createPalette, sanitize, shouldUseColor, supportsTruecolor, tildify } from '../ui/format.js';

export interface ConfigCommandDeps {
  resolveContext: (dir: string) => { startDir: string; rootDir: string | null };
  requireRepository: (dir: string) => string;
  fail: (message: string) => never;
}

function stringifyUntrusted(value: unknown): string {
  if (value === null || typeof value !== 'object') return String(value);
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '[object]';
  }
}

/** A value for the terminal; it may come from `.strayps.json`, so it is untrusted text. */
function displayValue(value: unknown): string {
  if (Array.isArray(value)) {
    return sanitize(value.length > 0 ? value.map(stringifyUntrusted).join(', ') : 'none');
  }
  return sanitize(stringifyUntrusted(value));
}

function effectiveValue(manager: ConfigManager, key: ConfigKey): string {
  const config = manager.getConfig();
  const list = (values: string[]) => (values.length > 0 ? values.join(', ') : 'none');
  if (key === 'agents') return list(config.agents);
  return String(config.limits[key.slice('limits.'.length) as keyof ConfigLimits]);
}

function requireConfigKey(input: string, fail: (message: string) => never): ConfigKey {
  const key = resolveConfigKey(input);
  if (!key) {
    fail(`Unknown setting "${input}". Known settings: ${CONFIG_KEYS.join(', ')}`);
  }
  return key;
}

/** The file a `config set`, `config unset` or `init` writes: the global one, or the repository's. */
interface SettingsTarget {
  filePath: string;
  /** The repository, or null for the global file. */
  rootDir: string | null;
}

function settingsTarget(dir: string, global: boolean | undefined, deps: ConfigCommandDeps): SettingsTarget {
  if (global) return { filePath: defaultGlobalConfigPath(), rootDir: null };
  const rootDir = deps.requireRepository(dir);
  return { filePath: path.join(rootDir, CONFIG_FILENAME), rootDir };
}

/** The settings as they are after a write, read the way watch reads them for that target. */
function managerFor(target: SettingsTarget): ConfigManager {
  return new ConfigManager(target.rootDir, undefined, { readOnly: true });
}

function writeOrFail(
  target: SettingsTarget,
  key: ConfigKey,
  value: number | string[] | undefined,
  fail: (message: string) => never,
) {
  try {
    // The global file's folder is strayps's own: created when missing, refused when it is a link
    return writeConfigValueAt(target.filePath, key, value, { ownFolder: target.rootDir === null });
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

function reportConfigProblems(target: SettingsTarget): void {
  const manager = managerFor(target);
  const warnings = target.rootDir === null ? manager.getGlobalWarnings() : manager.getWarnings();
  for (const warning of warnings) {
    process.stdout.write(`  Note: ${sanitize(warning)}\n`);
  }
}

export function runConfigShow(dir: string, deps: ConfigCommandDeps): void {
  const { startDir, rootDir } = deps.resolveContext(dir);
  const manager = new ConfigManager(rootDir, undefined, { readOnly: true });
  const globalPath = sanitize(tildify(manager.globalConfigPath ?? defaultGlobalConfigPath()));
  const palette = createPalette(shouldUseColor(process.stdout), supportsTruecolor());
  const sources = manager.getSources();
  const { repo: repoState, global: globalState } = manager.getFileStates();
  const lines: string[] = [
    '',
    rootDir === null
      ? `${palette.accent('strayps config')} — no current repository (${sanitize(tildify(startDir))} is not inside one)`
      : `${palette.accent('strayps config')} — ${sanitize(tildify(rootDir))}`,
  ];
  if (rootDir !== null) {
    lines.push(
      repoState === 'ok'
        ? `  ${CONFIG_FILENAME} found; values marked (repo) come from it.`
        : repoState === 'invalid'
          ? `  ${CONFIG_FILENAME} found, but could not be read (see problems below); none of its values apply.`
          : `  No ${CONFIG_FILENAME} in this repository.`,
    );
  }
  lines.push(
    globalState === 'ok'
      ? `  Global settings ${globalPath} found; values marked (global) come from it${rootDir === null ? '' : ' where the repository file does not set them'}.`
      : globalState === 'invalid'
        ? `  Global settings ${globalPath} could not be read (see problems below); none of its values apply.`
        : `  No global settings file (${globalPath}).`,
    repoState === 'ok' || globalState === 'ok' ? '  All other values are built-in defaults.' : '  Every value is a built-in default.',
  );
  const legacy = rootDir === null ? null : legacyConfigNotice(rootDir);
  if (legacy) lines.push(palette.warn(`  ${legacy}`));
  lines.push('');
  for (const key of CONFIG_KEYS) {
    const source = sources[key];
    const sourceLabel = source === 'default' ? palette.dim('(default)') : palette.ok(`(${source})`);
    lines.push(`  ${palette.strong(key)} = ${palette.accent(sanitize(effectiveValue(manager, key)))}  ${sourceLabel}`);
    lines.push(`      ${palette.dim(CONFIG_KEY_INFO[key])}`);
  }
  const warnings = manager.getWarningLines();
  if (warnings.length > 0) {
    lines.push('', palette.warn('  Problems in the settings files:'));
    for (const warning of warnings) lines.push(palette.warn(`    - ${sanitize(warning)}`));
  }
  const scope = rootDir === null ? ' --global' : '';
  lines.push(
    '',
    `  Change a value:    strayps config set${scope} staleSessionHours 12`,
    `  Back to default:   strayps config unset${scope} staleSessionHours`,
    rootDir === null
      ? `  Outside a repository only the global file applies; in a repository, its ${CONFIG_FILENAME} wins value by value.`
      : `  For every repository at once: strayps config set --global staleSessionHours 12`,
    `  Edits to the files, by hand or with these commands, apply to a running strayps within a second.`,
    '',
  );
  process.stdout.write(`${lines.join('\n')}\n`);
}

export function runConfigSet(
  rawKey: string,
  rawValue: string,
  dir: string,
  global: boolean | undefined,
  deps: ConfigCommandDeps,
): void {
  const target = settingsTarget(dir, global, deps);
  const key = requireConfigKey(rawKey, deps.fail);
  const parsed = parseConfigValue(key, rawValue);
  if (!parsed.ok) {
    deps.fail(parsed.error);
  }
  const result = writeOrFail(target, key, parsed.value, deps.fail);
  const was = result.previous !== undefined ? ` (was ${displayValue(result.previous)})` : '';
  process.stdout.write(
    `${result.created ? 'Created' : 'Updated'} ${sanitize(tildify(result.filePath))}: ${key} = ${displayValue(parsed.value)}${was}\n`,
  );
  reportConfigProblems(target);
  process.stdout.write('A running strayps picks this up within a second.\n');
}

export function runConfigUnset(
  rawKey: string,
  dir: string,
  global: boolean | undefined,
  deps: ConfigCommandDeps,
): void {
  const target = settingsTarget(dir, global, deps);
  const key = requireConfigKey(rawKey, deps.fail);
  const result = writeOrFail(target, key, undefined, deps.fail);
  const after = managerFor(target);
  const fallback = sanitize(effectiveValue(after, key));
  // In a repository, the global file can still set the value the repository file no longer does
  const what = after.getSources()[key] === 'global' ? 'value from the global file' : 'default';
  const fileName = target.rootDir === null ? sanitize(tildify(target.filePath)) : CONFIG_FILENAME;
  const elsewhere = target.rootDir === null ? `, except in a repository whose ${CONFIG_FILENAME} sets it` : '';
  if (!result.changed) {
    process.stdout.write(`${key} is not set in ${fileName}; the ${what} (${fallback}) already applies${elsewhere}.\n`);
    return;
  }
  process.stdout.write(`Removed ${key} from ${sanitize(tildify(result.filePath))}; the ${what} (${fallback}) applies now${elsewhere}.\n`);
  reportConfigProblems(target);
}

export function runInit(dir: string, options: { force?: boolean; global?: boolean }, deps: ConfigCommandDeps): void {
  const { filePath: target, rootDir } = settingsTarget(dir, options.global, deps);
  const ownFolder = rootDir === null;
  // Before anything is looked at or removed: through a linked folder, --force deleted a file of
  // whatever the link points to (safety review, 29.11.2026)
  const folder = ownFolder ? ownFolderProblem(target) : null;
  if (folder) {
    deps.fail(`${path.dirname(target)} is not usable: ${folder}; strayps writes only into a folder of its own there. Nothing was changed.`);
  }
  // lstat, not exists: a link to nowhere "did not exist", and --force left it in place for the
  // write to refuse with a stack trace (external audit, 21.11.2026)
  let present = true;
  try {
    fs.lstatSync(target);
  } catch {
    present = false;
  }
  if (present && !options.force) {
    deps.fail(`${target} already exists. Edit it, or pass --force to replace it with the defaults.`);
  }
  let writtenPath: string;
  try {
    // A link is removed, never what it points to; a directory is refused.
    // unlinkSync instead of rmSync: Node 24.11 on Linux returned without error from fs.rmSync on a
    // dangling symlink while leaving the symlink in place (Linux verification, 07.12.2026).
    if (present) fs.unlinkSync(target);
    // The defaults, never the values of the global file: copied into a repository, they would
    // hide later changes to the global file
    writtenPath = writeDefaultConfig(target, { ownFolder });
  } catch (err) {
    deps.fail(`Could not write ${target}: ${err instanceof Error ? err.message : String(err)}`);
  }
  process.stdout.write(`Created ${sanitize(writtenPath)} with the default settings.\n`);
  const legacy = rootDir === null ? null : legacyConfigNotice(rootDir);
  if (legacy) process.stdout.write(`${legacy}\n`);
}
