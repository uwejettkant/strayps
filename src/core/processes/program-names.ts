// What a command line says a process is: its executable and, for an interpreter or package
// launcher, its script or launched package. Agent, MCP and dev-server checks match against this
// identity, never as a substring of arbitrary arguments.

import type { RawProcessInfo } from './types.js';

/** Programs that run a script: the script's name is the program's real name. */
export const INTERPRETER = /^(node|nodejs|bun|deno|ruby|tsx|ts-node|python(\d+(\.\d+)*)?)$/;
const OPTIONS_WITH_VALUE = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--env-file',
  '-W',
  '-X',
]);

/** Package launchers whose first positional argument is the package or command they run. */
const DIRECT_PACKAGE_LAUNCHERS = new Set(['npx', 'npx-cli', 'pnpx', 'bunx', 'uvx']);
const SUBCOMMAND_PACKAGE_LAUNCHERS: Readonly<Record<string, ReadonlySet<string>>> = {
  npm: new Set(['exec']),
  'npm-cli': new Set(['exec']),
  pnpm: new Set(['dlx', 'exec']),
  yarn: new Set(['dlx', 'exec']),
  pipx: new Set(['run']),
  uv: new Set(['run']),
  deno: new Set(['run']),
  bun: new Set(['run', 'x']),
};
/** Launcher flags whose value names the launched package itself (`-p` is `--python` on uv/uvx). */
const LAUNCHER_PACKAGE_FLAGS = new Set(['-p', '--package', '--from']);
/** Launcher flags taking a non-package value (directories, extra deps, registries). */
const LAUNCHER_VALUE_FLAGS = new Set([
  '-C',
  '--cwd',
  '--dir',
  '--directory',
  '--prefix',
  '--project',
  '--filter',
  '--with',
  '--with-editable',
  '--with-requirements',
  '--python',
  '--spec',
  '--index-url',
  '--extra-index-url',
  '--registry',
  '--cache',
  '--userconfig',
  '--node-options',
]);

/** Claude Code install paths, matched only against the executable or interpreter script. */
const CLAUDE_CODE_INSTALL = /\/claude-code\/|anthropic\.claude-code|\/native-binary\/claude(?:$|\/)/i;
/** Standard Unix bin paths never contain spaces, so never scan past them into relative arguments. */
const STANDARD_BIN_PATH = /^\/(?:usr\/(?:local\/)?s?bin|s?bin|opt\/homebrew\/s?bin)\/[^/\s]+$/i;
const SCRIPT_FILE_EXT = /\.(?:m?js|cjs|m?ts|cts|py|rb)$/i;
const COMPLETE_SCRIPT_PATH = /\/(?:\.bin|bin)\/|\.(?:m?js|cjs|m?ts|cts|py|rb)$/i;

/** Lower-case file name of a path; a login shell shows up as "-zsh". */
export function baseName(value: string): string {
  const base = value.replace(/\\/g, '/').split('/').pop() ?? '';
  return base.replace(/^-/, '').toLowerCase();
}

function stripScriptExtension(name: string): string {
  return name.replace(/\.(m?js|cjs|ts|py)$/, '');
}

/**
 * The executable path at the start of `cmd`, preserving macOS spaces (such as "Application Support"
 * or "Visual Studio Code - Insiders.app") when `name` is the short binary name, without crossing
 * into tabs, options (` -x` / ` --x`), separate paths (` /`, ` ./`, ` ../`, ` ~/`) or relative
 * arguments behind standard `/bin` / `/usr/bin` symlinks.
 */
function executablePathInCmd(name: string, cmd: string): string {
  const trimmed = cmd.trim();
  if (!trimmed) return '';
  if (name.includes('/') && (trimmed === name || trimmed.startsWith(`${name} `) || trimmed.startsWith(`${name}\t`))) {
    return name;
  }
  const first = trimmed.split(/\s+/, 1)[0] ?? '';
  const shortName = baseName(name);
  if (
    shortName &&
    !name.includes('/') &&
    trimmed.startsWith('/') &&
    baseName(first) !== shortName &&
    !STANDARD_BIN_PATH.test(first)
  ) {
    let end = trimmed.length;
    for (const sep of ['\t', ' /', ' ./', ' ../', ' ~/']) {
      const idx = trimmed.indexOf(sep);
      if (idx !== -1 && idx < end) end = idx;
    }
    // CLI options look like ` -x` or ` --flag`, never ` - ` (as in "Visual Studio Code - Insiders.app")
    for (let pos = trimmed.indexOf(' -'); pos !== -1 && pos < end; pos = trimmed.indexOf(' -', pos + 2)) {
      if (pos + 2 < trimmed.length && trimmed[pos + 2] !== ' ') {
        end = pos;
        break;
      }
    }
    const prefix = trimmed.slice(0, end);
    const prefixLower = prefix.toLowerCase();
    const needle = `/${shortName}`;
    for (let pos = prefixLower.indexOf(needle); pos !== -1; pos = prefixLower.indexOf(needle, pos + 1)) {
      const after = pos + needle.length;
      if (after === prefix.length || prefix[after] === ' ' || prefix[after] === '\t') {
        return prefix.slice(0, after);
      }
    }
  }
  return first;
}

/**
 * True when `ps -o comm` (`name`) is a process title (such as npm's `npm exec ...` or `npm run ...`,
 * or `tmux: server` / `sshd: dev@pts/0`) rather than an executable path or short binary filename.
 *
 * On macOS `ps -o comm` prints the whole title (`name === cmd`); on Linux it truncates to 15 bytes
 * (so short scoped packages like `npm exec @a/b` or `npm exec @foo/b` still contain `/`). A real
 * executable path with spaces starts with `/`, `./` or `../`; a bare binary filename with spaces
 * (e.g. `Code Helper (Plugin)`) never contains `/` or `\` and is not a prefix of a full-path `cmd`.
 */
function isProcessTitle(name: string, cmd?: string): boolean {
  const trimmedName = name.trim();
  if (!trimmedName || !/\s/.test(trimmedName)) return false;
  if (trimmedName.startsWith('/') || trimmedName.startsWith('./') || trimmedName.startsWith('../')) {
    return false;
  }
  if (trimmedName.includes('/') || trimmedName.includes('\\')) return true;
  const trimmedCmd = (cmd ?? '').trim();
  return trimmedCmd.length > 0 && trimmedCmd.startsWith(trimmedName);
}

/**
 * Splits `cmd` into `[executable, ...rest]` while preserving spaces inside the executable path,
 * and returns the non-title executable name (`file`) from `ps -o comm` (`''` when `comm` is a
 * process title, so callers never mistake title arguments for a path or program name).
 */
export function parseProcessCommand(raw: Pick<RawProcessInfo, 'name' | 'cmd'>): { file: string; args: string[] } {
  const name = (raw.name ?? '').trim();
  const cmd = (raw.cmd ?? '').trim();
  const title = isProcessTitle(name, cmd);
  const file = title ? '' : name;
  const effectiveCmd = cmd || (title ? name : '');
  return { file, args: splitCommandArgs(file, effectiveCmd) };
}

/** Splits `cmd` into `[executable, ...rest]` while preserving spaces inside the executable path. */
function splitCommandArgs(name: string, cmd: string): string[] {
  const trimmed = cmd.trim();
  if (!trimmed) return [];
  const execPath = executablePathInCmd(name, trimmed);
  if (!execPath) return trimmed.split(/\s+/).filter(Boolean);
  const rest = trimmed.slice(execPath.length).trim();
  return rest ? [execPath, ...rest.split(/\s+/).filter(Boolean)] : [execPath];
}

function isInterpreterInlineFlag(arg: string): boolean {
  if (arg === '--eval' || arg === '--print' || arg.startsWith('--eval=') || arg.startsWith('--print=')) return true;
  if (arg.length >= 2 && arg[0] === '-' && arg[1] !== '-') {
    return arg.startsWith('-e') || arg.startsWith('-p') || arg.startsWith('-c') || /^-[a-zA-Z]+[epc]$/.test(arg);
  }
  return false;
}

function isLauncherInlineFlag(arg: string): boolean {
  if (arg === '--call' || arg.startsWith('--call=')) return true;
  if (arg.length >= 2 && arg[0] === '-' && arg[1] !== '-') {
    return arg.startsWith('-c') || /^-[a-zA-Z]+c$/.test(arg);
  }
  return false;
}

/**
 * Rejoins a script path that `ps` split on spaces (e.g. `~/Library/Application Support/.../index.js`
 * or `~/My Projects/app/node_modules/.bin/vite`) without ever crossing into flags or other arguments.
 */
function joinSpacedScript(args: string[], startIndex: number): { path: string; module: false; index: number } {
  const first = args[startIndex];
  if (!first.startsWith('/') || COMPLETE_SCRIPT_PATH.test(first)) {
    return { path: first, module: false, index: startIndex };
  }
  let lastEnd = startIndex;
  for (let j = startIndex + 1; j < args.length; j++) {
    const tok = args[j];
    if (
      tok.startsWith('-') ||
      tok.startsWith('/') ||
      tok.startsWith('~') ||
      tok.startsWith('./') ||
      tok.startsWith('../') ||
      tok.includes('://') ||
      !tok.includes('/')
    ) {
      break;
    }
    if (SCRIPT_FILE_EXT.test(tok) || tok.includes('/.bin/') || tok.includes('/bin/')) {
      lastEnd = j;
      break;
    }
  }
  return {
    path: lastEnd > startIndex ? args.slice(startIndex, lastEnd + 1).join(' ') : first,
    module: false,
    index: lastEnd,
  };
}

/**
 * The names a process runs as: its executable and, when that is an interpreter (node, python, ...),
 * the script or module it runs. Used to match agent names exactly instead of by substring, which
 * catches unrelated programs ("codex-mcp-server", "aider-stats.js").
 */
export function programNames(raw: Pick<RawProcessInfo, 'name' | 'cmd'>): string[] {
  const names = new Set<string>();
  const { file, args } = parseProcessCommand(raw);
  const executable = file ? baseName(file) : '';
  if (executable) names.add(stripScriptExtension(executable));

  const first = args.length > 0 ? baseName(args[0]) : '';
  if (first) names.add(stripScriptExtension(first));

  if (INTERPRETER.test(first) || INTERPRETER.test(executable)) {
    const script = interpreterScript(args);
    if (script) names.add(script.module ? baseName(script.path) : stripScriptExtension(baseName(script.path)));
  }
  return Array.from(names);
}

/** The script (or `-m` module) an interpreter runs, from its arguments, with its arg index. */
export function interpreterScript(args: string[]): { path: string; module: boolean; index: number } | undefined {
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') return args[i + 1] ? joinSpacedScript(args, i + 1) : undefined;
    if (arg === '-m') return args[i + 1] ? { path: args[i + 1], module: true, index: i + 1 } : undefined;
    if (arg.startsWith('-m') && arg.length > 2) return { path: arg.slice(2), module: true, index: i };
    if (OPTIONS_WITH_VALUE.has(arg)) {
      i += 1;
      continue;
    }
    if ((arg.startsWith('-W') || arg.startsWith('-X') || arg.startsWith('-r')) && arg.length > 2) continue;
    if (isInterpreterInlineFlag(arg)) return undefined;
    if (arg.startsWith('-')) continue;
    return joinSpacedScript(args, i);
  }
  return undefined;
}

/**
 * The package or command a package launcher (`npx`, `npm exec`, `uvx`, `uv run`, `pnpm dlx`,
 * `deno run`, `bun run`, `bun x`, ...) starts, ignoring trailing arguments (such as URLs passed
 * to `npx mcp-remote https://...`). Shells (`sh`, `bash`, `zsh`) are never package launchers.
 */
function launcherTargets(args: string[], startIndex: number): string[] {
  const launcher = stripScriptExtension(baseName(args[startIndex] ?? ''));
  let i = startIndex + 1;
  if (!DIRECT_PACKAGE_LAUNCHERS.has(launcher)) {
    const allowed = SUBCOMMAND_PACKAGE_LAUNCHERS[launcher];
    if (!allowed) return [];
    while (i < args.length && args[i].startsWith('-')) {
      const flag = args[i];
      if (flag === '--') return [];
      if (LAUNCHER_VALUE_FLAGS.has(flag)) i += 2;
      else i += 1;
    }
    const sub = args[i]?.toLowerCase();
    if (launcher === 'uv' && sub === 'tool' && args[i + 1]?.toLowerCase() === 'run') {
      i += 2;
    } else if (sub && allowed.has(sub)) {
      i += 1;
    } else {
      return [];
    }
  }

  const uvPythonShortFlag = launcher === 'uv' || launcher === 'uvx';
  const targets: string[] = [];
  const addCommand = (pos: number): void => {
    const token = args[pos];
    if (!token) return;
    if (INTERPRETER.test(baseName(token))) {
      targets.push(token);
      const script = interpreterScript(args.slice(pos));
      if (script) targets.push(script.path);
    } else {
      targets.push(joinSpacedScript(args, pos).path);
    }
  };

  for (; i < args.length; i++) {
    const arg = args[i];
    if (isLauncherInlineFlag(arg)) return targets;
    if (arg === '--') {
      addCommand(i + 1);
      return targets;
    }
    if (uvPythonShortFlag && arg === '-p') {
      i += 1;
      continue;
    }
    if (LAUNCHER_PACKAGE_FLAGS.has(arg)) {
      if (args[i + 1]) targets.push(args[i + 1]);
      i += 1;
      continue;
    }
    if (arg.startsWith('--package=') || arg.startsWith('--from=')) {
      const eq = arg.indexOf('=');
      if (eq + 1 < arg.length) targets.push(arg.slice(eq + 1));
      continue;
    }
    if (LAUNCHER_VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith('-')) continue;
    addCommand(i);
    return targets;
  }
  return targets;
}

function isPackageLauncher(name: string): boolean {
  const stripped = stripScriptExtension(name);
  return DIRECT_PACKAGE_LAUNCHERS.has(stripped) || Object.hasOwn(SUBCOMMAND_PACKAGE_LAUNCHERS, stripped);
}

/**
 * What a process is, for the host patterns: its executable and, for an interpreter, its script.
 * Never its other arguments: agy, started by the Antigravity IDE with "antigravity" in its
 * arguments, was taken for the IDE and so for no agent at all (scenario pass, 20.11.2026).
 */
export function programIdentity(raw: Pick<RawProcessInfo, 'name' | 'cmd'>): string {
  const { file, args } = parseProcessCommand(raw);
  // On macOS `file` is the full path of the executable (ps comm), spaces included; omitted when
  // `name` is a process title so title arguments never leak into host patterns.
  const parts: string[] = [];
  if (file) parts.push(file);
  if (args[0]) parts.push(args[0]);
  if (INTERPRETER.test(baseName(args[0] ?? '')) || (file && INTERPRETER.test(baseName(file)))) {
    const script = interpreterScript(args);
    if (script) parts.push(script.path);
  }
  return parts.join(' ');
}

/**
 * Parts of a process's own identity for MCP recognition: its executable, its interpreter script or
 * module path, and the launched package/command for package launchers (`npx`, `npm exec`, `uvx`,
 * `deno run`, `bun run`, ...). Never trailing arguments or inline shell strings.
 */
export function mcpIdentityParts(raw: Pick<RawProcessInfo, 'name' | 'cmd'>): string[] {
  const { file, args } = parseProcessCommand(raw);
  const first = args[0] ?? '';
  const firstBase = baseName(first);
  const parts: string[] = [];
  if (file) parts.push(file);
  if (first) parts.push(first);

  let resolvedLauncher = false;
  if (isPackageLauncher(firstBase)) {
    const targets = launcherTargets(args, 0);
    if (targets.length > 0) {
      parts.push(...targets);
      resolvedLauncher = true;
    }
  }
  if (!resolvedLauncher && INTERPRETER.test(firstBase)) {
    const script = interpreterScript(args);
    if (script) {
      parts.push(script.path);
      if (isPackageLauncher(baseName(script.path))) {
        parts.push(...launcherTargets(args, script.index));
      }
    }
  }
  return parts;
}

/**
 * True when the process's own executable or interpreter script lies inside a Claude Code install.
 * Arguments (such as `vim .../claude-code/README.md` or `tail -f .../claude-code/debug.log`) are
 * never checked.
 */
export function isClaudeCodeInstall(raw: Pick<RawProcessInfo, 'name' | 'cmd'>): boolean {
  const { file, args } = parseProcessCommand(raw);
  if (file && CLAUDE_CODE_INSTALL.test(file)) return true;
  const first = args[0] ?? '';
  if (first && CLAUDE_CODE_INSTALL.test(first)) return true;
  const firstBase = baseName(first);
  if (INTERPRETER.test(firstBase)) {
    const script = interpreterScript(args);
    if (script && CLAUDE_CODE_INSTALL.test(script.path)) return true;
  }
  return false;
}

/**
 * The resolved program/script name and its immediate subcommand, for dev-server matching.
 * Never inspects flags or arguments after the immediate subcommand.
 */
export function programCommand(
  raw: Pick<RawProcessInfo, 'name' | 'cmd'>,
): { file: string; program: string; subcommand?: string } | undefined {
  const { file: rawFile, args } = parseProcessCommand(raw);
  const firstBase = baseName(args[0] ?? '');
  if (INTERPRETER.test(firstBase)) {
    const script = interpreterScript(args);
    if (!script) return undefined;
    const file = baseName(script.path);
    return {
      file,
      program: script.module ? file : stripScriptExtension(file),
      subcommand: args[script.index + 1]?.toLowerCase(),
    };
  }
  const file = firstBase || (rawFile ? baseName(rawFile) : '');
  if (!file) return undefined;
  return {
    file,
    program: stripScriptExtension(file),
    subcommand: args[1]?.toLowerCase(),
  };
}
