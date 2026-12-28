import fs from 'node:fs';
import path from 'node:path';
import { Command } from 'commander';
import {
  type ConfigCommandDeps,
  runConfigSet,
  runConfigShow,
  runConfigUnset,
  runInit,
} from './cli/config-commands.js';
import { createDemoMonitorOptions } from './cli/demo.js';
import { ConfigManager, defaultGlobalConfigPath, legacyConfigNotice } from './core/config.js';
import type { ActivityEventType } from './core/events.js';
import { ProcessMonitor } from './core/process-monitor.js';
import { PS_BIN, runHelperSync } from './core/processes/system.js';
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

const configCommandDeps: ConfigCommandDeps = {
  resolveContext,
  requireRepository,
  fail: (message) => {
    throw new CliError(message);
  },
};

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
    const stat = runHelperSync(PS_BIN, ['-o', 'stat=', '-p', String(process.pid)], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
    });
    return stat.includes('+');
  } catch {
    return true;
  }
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
  const alertCount = n('process-alert');
  const killedCount = n('process-killed');
  const lines = [
    `${palette.accent('strayps')} stopped after ${duration} — ${session.rootDir === null ? 'no current repository' : sanitize(tildify(session.rootDir))}`,
    `  ${alertCount} process alert${alertCount === 1 ? '' : 's'} · ${killedCount} process${killedCount === 1 ? '' : 'es'} terminated`,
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

  const processMonitor = new ProcessMonitor({
    rootDir,
    mcpSilenceTimeoutSec: cfg.limits.mcpSilenceTimeoutSec,
    staleSessionHours: cfg.limits.staleSessionHours,
    agentNames: cfg.agents,
    pollIntervalMs: 2000,
    ...(demo ? createDemoMonitorOptions(rootDir ?? startDir) : {}),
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
  const report = formatStatusReport(snapshot, palette, width, { oneScan: true });
  return `\n${palette.accent('strayps status')}\n${report.join('\n')}\n\n`;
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
    .description('Print a one-time table of the coding agents and MCP servers and the status one scan can tell')
    .argument('[dir]', 'Directory whose repository counts as the current one', '.')
    .action((dir: string) => runStatus(dir));

  program
    .command('init')
    .description('Create a .strayps.json with the default settings at the root of the repository (or the global file)')
    .argument('[dir]', 'A directory in the repository', '.')
    .option('-f, --force', 'Replace an existing file')
    .option('--global', `Create the global settings file instead (${GLOBAL_FILE_HELP})`)
    .action((dir: string, options: { force?: boolean; global?: boolean }) => runInit(dir, options, configCommandDeps));

  const config = program
    .command('config')
    .description("Show or change the settings: the repository's .strayps.json, or the global file");

  config
    .command('show', { isDefault: true })
    .description('Show every setting, its value, where it comes from and what it does')
    .argument('[dir]', 'A directory in the repository whose settings to show', '.')
    .action((dir: string) => runConfigShow(dir, configCommandDeps));

  config
    .command('set')
    .description("Set one value in the repository's .strayps.json (the file is created if missing)")
    .argument('<key>', 'Setting, e.g. limits.staleSessionHours, staleSessionHours or agents')
    .argument('<value>', 'New value; agents takes program names separated by commas')
    .option('-C, --dir <dir>', 'A directory in the repository', '.')
    .option('--global', `Set it in the global settings file instead (${GLOBAL_FILE_HELP})`)
    .action((key: string, value: string, options: { dir: string; global?: boolean }) =>
      runConfigSet(key, value, options.dir, options.global, configCommandDeps),
    );

  config
    .command('unset')
    .description('Remove one value from the file, so the global value or the built-in default applies')
    .argument('<key>', 'Setting, e.g. limits.staleSessionHours')
    .option('-C, --dir <dir>', 'A directory in the repository', '.')
    .option('--global', `Remove it from the global settings file instead (${GLOBAL_FILE_HELP})`)
    .action((key: string, options: { dir: string; global?: boolean }) =>
      runConfigUnset(key, options.dir, options.global, configCommandDeps),
    );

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
