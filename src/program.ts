import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import {
  CONFIG_FILENAME,
  CONFIG_KEY_INFO,
  CONFIG_KEYS,
  type ConfigKey,
  ConfigManager,
  type ConfigLimits,
  defaultGlobalConfigPath,
  legacyConfigNotice,
  parseConfigValue,
  resolveConfigKey,
  ownFolderProblem,
  writeConfigValueAt,
  writeDefaultConfig,
} from './core/config.js';
import type { ActivityEventType } from './core/events.js';
import { ProcessMonitor } from './core/process-monitor.js';
import { formatElapsedTime, parseElapsedTime, PS_BIN } from './core/processes/system.js';
import type { RawProcessInfo } from './core/processes/types.js';
import { findRepository, NO_REPOSITORY_HINT, NO_REPOSITORY_NOTICE } from './core/repository.js';
import { MonitorSession, type StatusSnapshot } from './core/session.js';
import { DEFAULT_PORT, listenDashboardServer, type RunningDashboardServer } from './server.js';
import {
  createPalette,
  formatClock,
  formatStatusReport,
  outputWidth,
  type Palette,
  sanitize,
  shouldUseColor,
  statusScanFailure,
  supportsTruecolor,
  tildify,
} from './ui/format.js';
import { PlainReporter } from './ui/plain.js';
import { TerminalUI } from './ui/terminal.js';
import { getVersion } from './version.js';

/** An error the user caused and can fix; printed without a stack trace, exit code 1. */
export class CliError extends Error {}

interface WatchOptions {
  port?: string;
  demo?: boolean;
  tui?: boolean;
  dashboard?: boolean;
  quiet?: boolean;
}

function resolveTargetDir(dir: string): string {
  const rootDir = path.resolve(process.cwd(), dir);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(rootDir);
  } catch {
    throw new CliError(`Directory not found: ${rootDir}`);
  }
  if (!stat.isDirectory()) {
    throw new CliError(`Not a directory: ${rootDir}`);
  }
  return rootDir;
}

/**
 * Where strayps was started and the repository that directory belongs to, if any: the nearest
 * folder with a .git at or above it, never the home directory or / (see findRepository).
 */
function resolveContext(dir: string): { startDir: string; rootDir: string | null } {
  const startDir = resolveTargetDir(dir);
  return { startDir, rootDir: findRepository(startDir) };
}

function realPathOf(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

/**
 * The repository a command that writes `.strayps.json` works on. Outside every repository there
 * is no such file: the error names the global file instead, and how to change it.
 */
function requireRepository(dir: string): string {
  const { startDir, rootDir } = resolveContext(dir);
  if (rootDir === null) {
    throw new CliError(
      `No repository at ${tildify(startDir)}: no .git there or in a folder above it (the home directory and / never count). Run this in your repository, or add --global to change ${tildify(defaultGlobalConfigPath())}.`,
    );
  }
  return rootDir;
}

function parsePort(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw.trim()) || Number(raw) > 65535) {
    throw new CliError(`Invalid --port "${raw}": expected a number between 0 and 65535`);
  }
  return Number(raw);
}

/**
 * A full-screen UI needs the terminal for itself: a background job that touches the
 * terminal settings or reads from it gets stopped by the shell (SIGTTOU / SIGTTIN).
 * `ps` marks members of the foreground process group with "+".
 */
function isForegroundProcess(): boolean {
  try {
    // By path, like every system program: through PATH, npx and npm scripts would run a `ps` from
    // the watched repository's node_modules/.bin (external audit, 21.11.2026)
    const stat = execFileSync(PS_BIN, ['-o', 'stat=', '-p', String(process.pid)], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
    });
    return stat.includes('+');
  } catch {
    return true;
  }
}

/** Believable sample processes for `--demo`: one of each classification. */
function createDemoProcesses(rootDir: string): RawProcessInfo[] {
  const otherRepo = path.join(os.homedir(), 'projects', 'old-shop');
  return [
    {
      pid: 48110,
      name: 'claude',
      cmd: 'claude --model claude-sonnet-5-5',
      cwd: rootDir,
      cpu: 6.4,
      rssKb: 231_400,
      etime: '12:31',
    },
    {
      pid: 48244,
      ppid: 48110,
      name: 'node',
      cmd: 'node ./node_modules/.bin/mcp-server-git --stdio',
      cwd: rootDir,
      cpu: 14.2,
      rssKb: 62_100,
      etime: '12:29',
    },
    {
      pid: 48210,
      ppid: 48110,
      name: 'node',
      cmd: 'npx @modelcontextprotocol/server-filesystem .',
      cwd: rootDir,
      cpu: 0,
      rssKb: 48_300,
      etime: '12:29',
    },
    {
      pid: 31877,
      name: 'claude',
      cmd: 'claude --model claude-sonnet-5-5',
      cwd: otherRepo,
      cpu: 0,
      // its CPU time does not move: after ten minutes of the demo it is called stale
      cpuTimeSec: 95.2,
      rssKb: 128_500,
      etime: '11-19:42:10',
    },
    {
      pid: 31902,
      ppid: 1,
      // its process group lost its leader: an orphan, not an app started by launchd
      pgid: 31890,
      name: 'node',
      cmd: 'node /Users/demo/.npm/_npx/15c8/node_modules/.bin/dataforseo-mcp-server',
      cpu: 0,
      rssKb: 18_200,
      etime: '11-19:42:01',
    },
  ];
}

function summaryLines(
  session: MonitorSession,
  startedAt: number,
  palette: Palette,
  continuedOnExit: number[] = [],
): string[] {
  const counters = session.getCounters();
  const n = (type: ActivityEventType) => counters[type] ?? 0;
  const seconds = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
  const duration =
    seconds >= 3600
      ? `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`
      : seconds >= 60
        ? `${Math.floor(seconds / 60)}m ${seconds % 60}s`
        : `${seconds}s`;
  const snapshot = session.getSnapshot();
  const lines = [
    `${palette.accent('strayps')} stopped after ${duration} — ${session.rootDir === null ? 'no current repository' : sanitize(tildify(session.rootDir))}`,
    `  ${n('process-alert')} process alerts · ${n('process-killed')} processes terminated`,
  ];
  // The last alert may still say "Paused": without this line a person may think they are still held
  if (continuedOnExit.length > 0) {
    lines.push(
      palette.warn(
        `  Continued the ${continuedOnExit.length} held process${continuedOnExit.length === 1 ? '' : 'es'} on exit (PID ${continuedOnExit.join(', ')})`,
      ),
    );
  }
  const alerts = snapshot.events.filter((e) => e.severity !== 'info').slice(0, 5).reverse();
  if (alerts.length > 0) {
    lines.push('  Last alerts:');
    for (const event of alerts) {
      const style = event.severity === 'critical' ? palette.danger : palette.warn;
      lines.push(`    ${palette.dim(formatClock(event.timestamp))}  ${style(sanitize(event.message))}`);
    }
  }
  return lines;
}

async function runWatch(dir: string, options: WatchOptions): Promise<void> {
  const { startDir, rootDir } = resolveContext(dir);
  const requestedPort = parsePort(options.port);
  const demo = Boolean(options.demo);
  const startedAt = Date.now();

  // The demo never writes, not even a settings file
  const configManager = new ConfigManager(rootDir, undefined, { readOnly: demo });
  const cfg = configManager.getConfig();
  // The demo looks at no file but the settings files, not even to see whether one is there
  const legacyNotice = demo || rootDir === null ? null : legacyConfigNotice(rootDir);

  let demoProcesses = demo ? createDemoProcesses(rootDir ?? startDir) : [];
  // The demo's processes age like real ones, on the monitor's clock: with a fixed age, a held
  // process looked like a new one under the same PID after two seconds, pause forgot it, and
  // resume said "Nothing is paused"
  const demoStartedAt = performance.now();
  const agedDemoProcesses = (): RawProcessInfo[] => {
    const sec = Math.floor((performance.now() - demoStartedAt) / 1000);
    return demoProcesses.map((p) =>
      p.etime === undefined ? p : { ...p, etime: formatElapsedTime(parseElapsedTime(p.etime).elapsedSec + sec) },
    );
  };
  const processMonitor = new ProcessMonitor({
    rootDir,
    mcpSilenceTimeoutSec: cfg.limits.mcpSilenceTimeoutSec,
    staleSessionHours: cfg.limits.staleSessionHours,
    agentNames: cfg.agents,
    pollIntervalMs: 2000,
    ...(demo
      ? {
          processLister: async () => agedDemoProcesses(),
          processKiller: (pid: number, signal?: NodeJS.Signals) => {
            // pause and resume only hold and continue; the demo process stays in the list
            if (signal === 'SIGSTOP' || signal === 'SIGCONT') {
              return demoProcesses.some((p) => p.pid === pid);
            }
            const before = demoProcesses.length;
            demoProcesses = demoProcesses.filter((p) => p.pid !== pid);
            return demoProcesses.length < before;
          },
          processAlive: () => false,
          // The demo's own numbers as the footprint: footprint must never inspect a made-up PID
          memoryReader: async (pids: number[]) =>
            new Map(
              demoProcesses
                .filter((p) => pids.includes(p.pid) && p.rssKb !== undefined)
                .map((p) => [p.pid, p.rssKb! * 1024]),
            ),
        }
      : {}),
  });

  const session = new MonitorSession({ rootDir, configManager, processMonitor });
  const subdirectory = rootDir === null ? '' : path.relative(rootDir, realPathOf(startDir));
  session.addEvent({
    type: 'monitor-started',
    message:
      rootDir === null
        ? // The notice first: a log line is cut at the width of the terminal
          `${NO_REPOSITORY_NOTICE} ${NO_REPOSITORY_HINT} Watching the agent and MCP processes of this machine.`
        : `Watching the agent and MCP processes of this machine; current repository ${tildify(rootDir)}${subdirectory ? ` (started in its subdirectory ${subdirectory})` : ''}`,
    severity: 'info',
  });
  processMonitor.start();
  // Edits to .strayps.json apply while strayps runs
  session.watchConfigFile();

  let running: RunningDashboardServer | null = null;
  if (options.dashboard !== false) {
    try {
      running = await listenDashboardServer({
        rootDir,
        configManager,
        processMonitor,
        session,
        port: requestedPort ?? DEFAULT_PORT,
        // An explicitly chosen port is a decision; only the default one may move.
        strictPort: requestedPort !== undefined,
      });
    } catch (err) {
      processMonitor.stop();
      session.dispose();
      throw new CliError(err instanceof Error ? err.message : String(err));
    }
  }

  const color = shouldUseColor(process.stdout);
  const palette = createPalette(color, supportsTruecolor());
  const wantsTui =
    options.tui !== false &&
    Boolean(process.stdin.isTTY) &&
    Boolean(process.stdout.isTTY) &&
    process.env.TERM !== 'dumb';
  const foreground = Boolean(process.stdin.isTTY) ? isForegroundProcess() : true;
  const interactive = wantsTui && foreground;

  let ui: TerminalUI | null = null;
  let reporter: PlainReporter | null = null;
  let shuttingDown = false;

  const shutdown = async (reason: string, exitCode: number = 0): Promise<void> => {
    if (shuttingDown) {
      // A second request while cleaning up: stop waiting, and send no SIGKILL on the way out. A
      // process left running can still be ended; one killed before it cleaned up cannot be undone
      // (audit 2.B, maintainer decision 30.11.2026)
      ui?.stop();
      // Synchronously: waiting for a write callback, a full pipe kept strayps from ending at all
      // (safety review, 30.11.2026)
      stopWaiting(processMonitor, (line) => fs.writeSync(1, `${line}\n`));
      process.exit(exitCode === 0 ? 130 : exitCode);
    }
    shuttingDown = true;
    ui?.stop();
    reporter?.stop();
    if (!interactive) {
      process.stdout.write(`\nShutting down strayps (${reason})...\n`);
    }
    const held = processMonitor.getPausedPids();
    // Continues what is held first: a process ending on SIGTERM may need its held children to exit
    processMonitor.stop();
    const continued = held.filter((pid) => !processMonitor.getPausedPids().includes(pid));
    // SIGKILL never comes before the grace period is over, not even on exit (audit 2.B, 30.11.2026).
    // Before the summary, so that an escalation is among its last alerts.
    // Its first check runs at once and drops what has exited: only what still runs is named
    const settled = processMonitor.settleTerminations();
    const waiting = terminationWaitLine(processMonitor.getTerminatingPids(), processMonitor.getKillGraceMs());
    if (waiting) process.stdout.write(`${waiting}\n`);
    await settled;
    const within = <T>(work: Promise<T>, ms: number) =>
      Promise.race([work, new Promise<void>((resolve) => setTimeout(resolve, ms).unref())]);
    if (running) {
      await within(running.close(), 1500);
    }
    const summary = summaryLines(session, startedAt, palette, continued).join('\n');
    session.dispose();
    process.stdout.write(`${summary}\n`, () => process.exit(exitCode));
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGHUP', () => void shutdown('SIGHUP'));
  // Ctrl+\ in plain mode: its default action ends the process without the exit event, which
  // would leave paused agents stopped
  process.on('SIGQUIT', () => void shutdown('SIGQUIT'));

  // Whatever happens, never leave the terminal in raw mode on the alternate screen
  process.on('exit', () => ui?.stop());
  const crash = (err: unknown) => {
    ui?.stop();
    const text = err instanceof Error ? (err.stack ?? err.message) : String(err);
    process.stderr.write(`strayps crashed: ${text.split('\n').map(sanitize).join('\n')}\n`);
    process.exit(1);
  };
  process.on('uncaughtException', crash);
  process.on('unhandledRejection', crash);

  if (interactive) {
    ui = new TerminalUI({
      session,
      stdin: process.stdin,
      stdout: process.stdout,
      version: getVersion(),
      dashboardUrl: running?.url ?? null,
      demo,
      color,
      truecolor: supportsTruecolor(),
      onExit: (reason) => void shutdown(reason),
    });
    // What the settings files set, and their problems, each line naming its file
    session.logSettingsAtStart();
    if (legacyNotice) session.addEvent({ type: 'config-reload', message: legacyNotice, severity: 'info' });
    ui.start();
    return;
  }

  // --- Plain output: pipes, logs, background jobs, --no-tui ---
  // Commands are read from a pipe, or from the terminal when we own it (foreground).
  const readsInput = !process.stdin.isTTY || foreground;
  const out = (line: string) => process.stdout.write(`${line}\n`);

  out('');
  out(`${palette.accent(`strayps v${getVersion()}`)} — agent and MCP processes, and what they leave behind${demo ? palette.warn('  [DEMO: simulated, nothing is touched]') : ''}`);
  if (rootDir === null) {
    out(palette.warn(`  Repo:        none. ${NO_REPOSITORY_NOTICE}`));
    out(palette.warn(`               ${NO_REPOSITORY_HINT}`));
  } else {
    out(`  Repo:        ${sanitize(rootDir)}`);
    if (subdirectory) out(palette.dim(`               started in its subdirectory ${sanitize(subdirectory)}`));
  }
  out(`  Dashboard:   ${running ? running.url : 'off (--no-dashboard)'}`);
  // Without a repository every session is "another" one: the limit applies to all of them
  out(`  Limits:      stale after ${cfg.limits.staleSessionHours}h idle${rootDir === null ? '' : ' in another repository'}, frozen after ${cfg.limits.mcpSilenceTimeoutSec}s as an orphan`);
  if (requestedPort === undefined && running && running.port !== DEFAULT_PORT) {
    out(palette.warn(`  Note:        port ${DEFAULT_PORT} was taken, using ${running.port}`));
  }
  // Values from the files, and warnings about them: the watched agent can write both files
  for (const line of configManager.getAppliedLines()) out(`  Config:      ${sanitize(line)}`);
  for (const line of configManager.getWarningLines()) {
    out(palette.warn(`  Config:      ${sanitize(line)}`));
  }
  if (legacyNotice) out(`  Config:      ${legacyNotice}`);
  if (wantsTui && !foreground) {
    out(palette.dim('  Running as a background job: live view and commands are off, stop with "kill -TERM".'));
  } else if (readsInput) {
    out(palette.dim('  Commands:    type "help" and press Enter; "exit" stops strayps.'));
  }
  out('');

  reporter = new PlainReporter({
    session,
    write: out,
    input: readsInput ? process.stdin : undefined,
    quiet: Boolean(options.quiet),
    color,
    width: outputWidth(process.stdout),
    onExit: (reason) => void shutdown(reason),
  });
  reporter.start();
}

async function runStatus(dir: string): Promise<void> {
  const { rootDir } = resolveContext(dir);
  const configManager = new ConfigManager(rootDir, undefined, { readOnly: true });
  const { limits, agents } = configManager.getConfig();
  const processMonitor = new ProcessMonitor({
    rootDir,
    mcpSilenceTimeoutSec: limits.mcpSilenceTimeoutSec,
    staleSessionHours: limits.staleSessionHours,
    agentNames: agents,
  });
  const session = new MonitorSession({ rootDir, configManager, processMonitor });
  await processMonitor.scan();

  const snapshot = session.getSnapshot();
  session.dispose();
  const palette = createPalette(shouldUseColor(process.stdout), supportsTruecolor());
  process.stdout.write(statusOutput(snapshot, palette, outputWidth(process.stdout)));
}

/**
 * What `strayps status` prints for one scan. A scan that failed is an error, never a machine
 * without agents: status said "No agent or MCP processes found." with exit code 0 (audit 2.A,
 * 30.11.2026).
 */
export function statusOutput(snapshot: StatusSnapshot, palette: Palette, width: number): string {
  const failure = statusScanFailure(snapshot);
  if (failure) throw new CliError(failure);
  return `\n${palette.accent('strayps status')}\n${formatStatusReport(snapshot, palette, width).join('\n')}\n\n`;
}

/**
 * On exit: the line saying which processes strayps still waits for after SIGTERM, and how to stop
 * waiting; null when none is still running. A background job cannot get Ctrl+C, so both ways are
 * named.
 */
export function terminationWaitLine(pids: readonly number[], graceMs: number): string | null {
  if (pids.length === 0) return null;
  const them = pids.length === 1 ? 'it' : 'them';
  return `Waiting up to ${Math.ceil(graceMs / 1000)}s for PID ${pids.join(', ')} to exit after SIGTERM (SIGKILL if it does not); stop again (Ctrl+C or kill -TERM) to leave ${them} running.`;
}

/**
 * A second request to stop while strayps waits out a grace period: it names what may still run
 * and sends nothing. A process left running can still be ended; one killed before it cleaned up
 * cannot be undone (audit 2.B, maintainer decision 30.11.2026). A line that cannot be written
 * (stdout closed or full) is dropped: ending matters more.
 */
export function stopWaiting(monitor: Pick<ProcessMonitor, 'getTerminatingPids'>, writeLine: (line: string) => void): void {
  const left = monitor.getTerminatingPids();
  if (left.length === 0) return;
  try {
    writeLine(`Stopped waiting: SIGTERM was sent to PID ${left.join(', ')}, which may still be running.`);
  } catch {
    // see above
  }
}

/** A value for the terminal; it may come from `.strayps.json`, so it is untrusted text. */
function displayValue(value: unknown): string {
  return sanitize(Array.isArray(value) ? value.join(', ') : String(value));
}

function effectiveValue(manager: ConfigManager, key: ConfigKey): string {
  const config = manager.getConfig();
  const list = (values: string[]) => (values.length > 0 ? values.join(', ') : 'none');
  if (key === 'agents') return list(config.agents);
  return String(config.limits[key.slice('limits.'.length) as keyof ConfigLimits]);
}

function runConfigShow(dir: string): void {
  const { startDir, rootDir } = resolveContext(dir);
  const manager = new ConfigManager(rootDir, undefined, { readOnly: true });
  const globalPath = sanitize(tildify(manager.globalConfigPath ?? defaultGlobalConfigPath()));
  const palette = createPalette(shouldUseColor(process.stdout), supportsTruecolor());
  const sources = manager.getSources();
  const hasRepoFile = manager.hasConfigFile();
  const hasGlobalFile = manager.hasGlobalConfigFile();
  const lines: string[] = [
    '',
    rootDir === null
      ? `${palette.accent('strayps config')} — no current repository (${sanitize(tildify(startDir))} is not inside one)`
      : `${palette.accent('strayps config')} — ${sanitize(tildify(rootDir))}`,
  ];
  if (rootDir !== null) {
    lines.push(
      hasRepoFile
        ? `  ${CONFIG_FILENAME} found; values marked (repo) come from it.`
        : `  No ${CONFIG_FILENAME} in this repository.`,
    );
  }
  lines.push(
    hasGlobalFile
      ? `  Global settings ${globalPath} found; values marked (global) come from it${rootDir === null ? '' : ' where the repository file does not set them'}.`
      : `  No global settings file (${globalPath}).`,
    hasRepoFile || hasGlobalFile ? '  All other values are built-in defaults.' : '  Every value is a built-in default.',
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

function requireConfigKey(input: string): ConfigKey {
  const key = resolveConfigKey(input);
  if (!key) {
    throw new CliError(`Unknown setting "${input}". Known settings: ${CONFIG_KEYS.join(', ')}`);
  }
  return key;
}

/** The file a `config set`, `config unset` or `init` writes: the global one, or the repository's. */
interface SettingsTarget {
  filePath: string;
  /** The repository, or null for the global file. */
  rootDir: string | null;
}

function settingsTarget(dir: string, global: boolean | undefined): SettingsTarget {
  if (global) return { filePath: defaultGlobalConfigPath(), rootDir: null };
  const rootDir = requireRepository(dir);
  return { filePath: path.join(rootDir, CONFIG_FILENAME), rootDir };
}

/** The settings as they are after a write, read the way watch reads them for that target. */
function managerFor(target: SettingsTarget): ConfigManager {
  return new ConfigManager(target.rootDir, undefined, { readOnly: true });
}

function writeOrFail(target: SettingsTarget, key: ConfigKey, value: number | string[] | undefined) {
  try {
    // The global file's folder is strayps's own: created when missing, refused when it is a link
    return writeConfigValueAt(target.filePath, key, value, { ownFolder: target.rootDir === null });
  } catch (err) {
    throw new CliError(err instanceof Error ? err.message : String(err));
  }
}

function reportConfigProblems(target: SettingsTarget): void {
  const manager = managerFor(target);
  const warnings = target.rootDir === null ? manager.getGlobalWarnings() : manager.getWarnings();
  for (const warning of warnings) {
    process.stdout.write(`  Note: ${sanitize(warning)}\n`);
  }
}

function runConfigSet(rawKey: string, rawValue: string, dir: string, global?: boolean): void {
  const target = settingsTarget(dir, global);
  const key = requireConfigKey(rawKey);
  const parsed = parseConfigValue(key, rawValue);
  if (!parsed.ok) {
    throw new CliError(parsed.error);
  }
  const result = writeOrFail(target, key, parsed.value);
  const was = result.previous !== undefined ? ` (was ${displayValue(result.previous)})` : '';
  process.stdout.write(
    `${result.created ? 'Created' : 'Updated'} ${sanitize(tildify(result.filePath))}: ${key} = ${displayValue(parsed.value)}${was}\n`,
  );
  reportConfigProblems(target);
  process.stdout.write('A running strayps picks this up within a second.\n');
}

function runConfigUnset(rawKey: string, dir: string, global?: boolean): void {
  const target = settingsTarget(dir, global);
  const key = requireConfigKey(rawKey);
  const result = writeOrFail(target, key, undefined);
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

function runInit(dir: string, options: { force?: boolean; global?: boolean }): void {
  const { filePath: target, rootDir } = settingsTarget(dir, options.global);
  const ownFolder = rootDir === null;
  // Before anything is looked at or removed: through a linked folder, --force deleted a file of
  // whatever the link points to (safety review, 29.11.2026)
  const folder = ownFolder ? ownFolderProblem(target) : null;
  if (folder) {
    throw new CliError(`${path.dirname(target)} is not usable: ${folder}; strayps writes only into a folder of its own there. Nothing was changed.`);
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
    throw new CliError(`${target} already exists. Edit it, or pass --force to replace it with the defaults.`);
  }
  let writtenPath: string;
  try {
    // A link is removed, never what it points to; a directory is refused
    if (present) fs.rmSync(target);
    // The defaults, never the values of the global file: copied into a repository, they would
    // hide later changes to the global file
    writtenPath = writeDefaultConfig(target, { ownFolder });
  } catch (err) {
    throw new CliError(`Could not write ${target}: ${err instanceof Error ? err.message : String(err)}`);
  }
  process.stdout.write(`Created ${sanitize(writtenPath)} with the default settings.\n`);
  const legacy = rootDir === null ? null : legacyConfigNotice(rootDir);
  if (legacy) process.stdout.write(`${legacy}\n`);
}

const GLOBAL_FILE_HELP = '$XDG_CONFIG_HOME/strayps/config.json, else ~/.config/strayps/config.json';

export function createCliProgram(): Command {
  const program = new Command();

  program
    .name('strayps')
    .description('See every AI coding agent and MCP server on this machine, and end the ones left behind')
    .version(getVersion());

  program
    .command('watch', { isDefault: true })
    .description('Show the agent and MCP processes of this machine live, and end the ones left behind')
    .argument('[dir]', 'Where to start: the repository it is in becomes the current one (its agents are what pause holds); outside every repository, no session is protected and pause is off', '.')
    .option('-p, --port <port>', `Port for the local web dashboard (default: ${DEFAULT_PORT}, next free port if taken)`)
    .option('--no-tui', 'Plain log output instead of the full-screen terminal view')
    .option('--no-dashboard', 'Do not start the local web dashboard')
    .option('-q, --quiet', 'Plain output only: print warnings and critical events only')
    .option('--demo', 'Simulated agent sessions and stale processes; reaches no real process')
    .action((dir: string, options: WatchOptions) => runWatch(dir, options));

  program
    .command('status')
    .description('Print a one-time table of active, standby, and stale agent/MCP processes')
    .argument('[dir]', 'Directory whose repository counts as the current one', '.')
    .action((dir: string) => runStatus(dir));

  program
    .command('init')
    .description('Create a .strayps.json with the default settings at the root of the repository (or the global file)')
    .argument('[dir]', 'A directory in the repository', '.')
    .option('-f, --force', 'Replace an existing file')
    .option('--global', `Create the global settings file instead (${GLOBAL_FILE_HELP})`)
    .action((dir: string, options: { force?: boolean; global?: boolean }) => runInit(dir, options));

  const config = program
    .command('config')
    .description("Show or change the settings: the repository's .strayps.json, or the global file");

  config
    .command('show', { isDefault: true })
    .description('Show every setting, its value, where it comes from and what it does')
    .argument('[dir]', 'A directory in the repository whose settings to show', '.')
    .action((dir: string) => runConfigShow(dir));

  config
    .command('set')
    .description("Set one value in the repository's .strayps.json (the file is created if missing)")
    .argument('<key>', 'Setting, e.g. limits.staleSessionHours, staleSessionHours or agents')
    .argument('<value>', 'New value; agents takes program names separated by commas')
    .option('-C, --dir <dir>', 'A directory in the repository', '.')
    .option('--global', `Set it in the global settings file instead (${GLOBAL_FILE_HELP})`)
    .action((key: string, value: string, options: { dir: string; global?: boolean }) =>
      runConfigSet(key, value, options.dir, options.global),
    );

  config
    .command('unset')
    .description('Remove one value from the file, so the global value or the built-in default applies')
    .argument('<key>', 'Setting, e.g. limits.staleSessionHours')
    .option('-C, --dir <dir>', 'A directory in the repository', '.')
    .option('--global', `Remove it from the global settings file instead (${GLOBAL_FILE_HELP})`)
    .action((key: string, options: { dir: string; global?: boolean }) => runConfigUnset(key, options.dir, options.global));

  return program;
}

/** Entry point of the `strayps` binary. */
export async function runCli(argv: string[] = process.argv): Promise<void> {
  try {
    await createCliProgram().parseAsync(argv);
  } catch (err) {
    if (err instanceof CliError) {
      // Messages can quote .strayps.json (V8 parse errors include its text): untrusted
      process.stderr.write(`strayps: ${sanitize(err.message)}\n`);
    } else {
      // A path in the message can hold control characters: each line through sanitize()
      const text = err instanceof Error ? (err.stack ?? err.message) : String(err);
      process.stderr.write(`strayps error: ${text.split('\n').map(sanitize).join('\n')}\n`);
    }
    process.exit(1);
  }
}
