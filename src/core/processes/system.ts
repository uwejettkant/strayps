// The real process table and the real signals: `ps` is read here, and this is the only module that
// signals a process. The monitor gets these functions as defaults; tests and the demo inject fakes
// instead (AGENTS.md, section 2, rule 1).

import { type ChildProcess, type ExecFileSyncOptionsWithStringEncoding, execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { RawProcessInfo } from './types.js';

/**
 * Resolves a system utility by full path when available so a program of the same name in a
 * repository's `node_modules/.bin` (first in PATH under npx and npm scripts) cannot shadow it
 * (review, 20.11.2026). Falls back to PATH lookup on systems with non-standard paths (e.g. NixOS).
 */
export function resolveSystemBin(
  candidates: readonly string[],
  fallback: string,
  exists: (candidate: string) => boolean = fs.existsSync,
): string {
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  return fallback;
}

const IS_MAC = process.platform === 'darwin';
export const PS_BIN = IS_MAC ? '/bin/ps' : resolveSystemBin(['/usr/bin/ps', '/bin/ps'], 'ps');
export const LSOF_BIN = IS_MAC ? '/usr/sbin/lsof' : resolveSystemBin(['/usr/bin/lsof', '/usr/sbin/lsof'], 'lsof');
export const FOOTPRINT_BIN = '/usr/bin/footprint';

/**
 * Parses the CPU time a process has used so far, as `ps -o time` prints it: `mmm:ss.cc` on macOS,
 * `[dd-]hh:mm:ss` on Linux. Returns undefined for anything else, so a misread column never
 * passes for "no CPU used".
 */
export function parseCpuTime(time?: string): number | undefined {
  const match = time?.trim().match(/^(?:(\d+)-)?(\d+):(\d+)(?::(\d+))?(?:\.(\d+))?$/);
  if (!match) return undefined;
  const [, days, a, b, c, fraction] = match;
  const whole =
    c === undefined
      ? Number(a) * 60 + Number(b)
      : Number(days ?? 0) * 86400 + Number(a) * 3600 + Number(b) * 60 + Number(c);
  return fraction === undefined ? whole : whole + Number(`0.${fraction}`);
}

/**
 * Parses Linux `/proc/<pid>/stat` and returns total process CPU time (utime + stime) in seconds
 * at kernel tick resolution (typically 100 Hz = 0.01 s, matching macOS `ps -o time`, whereas Linux
 * `ps -o time` truncates to whole seconds). Returns undefined on malformed input so a misread file
 * never passes for zero CPU time.
 */
export function parseProcStatCpuTime(stat: string, clkTck = 100): number | undefined {
  if (!Number.isFinite(clkTck) || clkTck <= 0) return undefined;
  // `comm` is wrapped in `(...)` and may itself contain spaces or parentheses: anchor on the last `)`.
  const closeParen = stat.lastIndexOf(')');
  if (closeParen === -1) return undefined;
  // Fields after `(comm)`: 0=state, 1=ppid, ..., 11=utime, 12=stime
  const fields = stat.slice(closeParen + 1).trim().split(/\s+/);
  if (fields.length < 13) return undefined;
  if (!/^\d+$/.test(fields[11]) || !/^\d+$/.test(fields[12])) return undefined;
  const ticks = Number(fields[11]) + Number(fields[12]);
  if (!Number.isFinite(ticks) || ticks < 0) return undefined;
  return ticks / clkTck;
}

let cachedLinuxClkTck: number | undefined;

function linuxClockTicksPerSec(): number {
  if (cachedLinuxClkTck !== undefined) return cachedLinuxClkTck;
  try {
    const getconf = resolveSystemBin(['/usr/bin/getconf', '/bin/getconf'], 'getconf');
    const raw = runHelperSync(getconf, ['CLK_TCK'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 500 }).trim();
    const parsed = Number(raw);
    cachedLinuxClkTck = Number.isInteger(parsed) && parsed > 0 ? parsed : 100;
  } catch {
    cachedLinuxClkTck = 100;
  }
  return cachedLinuxClkTck;
}

/**
 * Refines `cpuTimeSec` on Linux from `/proc/<pid>/stat` (centisecond resolution instead of `ps`'s
 * whole-second truncation, so lightly active processes do not flicker IDLE between 2 s scans).
 * Keeps the `ps -o time` value whenever `/proc/<pid>/stat` cannot be read.
 */
function applyLinuxProcCpuTimes(rows: RawProcessInfo[]): void {
  const clkTck = linuxClockTicksPerSec();
  for (const row of rows) {
    try {
      const stat = fs.readFileSync(`/proc/${row.pid}/stat`, 'utf-8');
      const precise = parseProcStatCpuTime(stat, clkTck);
      if (precise !== undefined) row.cpuTimeSec = precise;
    } catch {
      // Process exited between ps and /proc read, or hidden by hidepid: keep ps fallback
    }
  }
}

/**
 * Parses POSIX `ps` elapsed time (`[[dd-]hh:]mm:ss`) into seconds and a compact human label.
 */
export function parseElapsedTime(etime?: string): { elapsedSec: number; formattedUptime: string } {
  if (!etime || !etime.trim()) {
    return { elapsedSec: 0, formattedUptime: '0s' };
  }

  const raw = etime.trim();
  let days = 0;
  let timePart = raw;

  if (raw.includes('-')) {
    const [dStr, rest] = raw.split('-');
    days = Number(dStr) || 0;
    timePart = rest ?? '00:00';
  }

  const parts = timePart.split(':').map((n) => Number(n) || 0);
  let hours = 0;
  let minutes = 0;
  let seconds = 0;

  if (parts.length === 3) {
    [hours, minutes, seconds] = parts;
  } else if (parts.length === 2) {
    [minutes, seconds] = parts;
  } else if (parts.length === 1) {
    [seconds] = parts;
  }

  const elapsedSec = days * 86400 + hours * 3600 + minutes * 60 + seconds;

  let formattedUptime: string;
  if (days > 0) {
    formattedUptime = `${days}d ${hours}h`;
  } else if (hours > 0) {
    formattedUptime = `${hours}h ${minutes}m`;
  } else if (minutes > 0) {
    formattedUptime = `${minutes}m ${seconds}s`;
  } else {
    formattedUptime = `${seconds}s`;
  }

  return { elapsedSec, formattedUptime };
}

/** The age of a process as `ps -o etime` prints it (`[[dd-]hh:]mm:ss`): the inverse of `parseElapsedTime`. */
export function formatElapsedTime(sec: number): string {
  const whole = Math.max(0, Math.floor(sec));
  const days = Math.floor(whole / 86400);
  const hours = Math.floor((whole % 86400) / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const seconds = whole % 60;
  const two = (n: number): string => String(n).padStart(2, '0');
  if (days > 0) return `${days}-${two(hours)}:${two(minutes)}:${two(seconds)}`;
  if (hours > 0) return `${two(hours)}:${two(minutes)}:${two(seconds)}`;
  return `${two(minutes)}:${two(seconds)}`;
}

/**
 * Arguments for reading the full process table. `-ww` disables column-width truncation: on Linux
 * (`procps-ng`), `ps -Ao ...,args` truncates to 80 columns (or `$COLUMNS`) when piped, cutting off
 * script names and `mcp` keywords in long paths. `-A -ww -o` works on both macOS BSD `ps` and
 * Linux `procps-ng`.
 */
export const PS_MAIN_ARGS = ['-A', '-ww', '-o', 'pid,ppid,pgid,rss,pcpu,pmem,etime,time,args'] as const;
export const PS_COMM_ARGS = ['-A', '-ww', '-o', 'pid,comm'] as const;

/**
 * Turns the output of `ps -A -ww -o pid,ppid,pgid,rss,pcpu,pmem,etime,time,args` and of
 * `ps -A -ww -o pid,comm` into process records. `comm` comes from its own call, where it is the
 * last column: on macOS it is the full program path, which can contain spaces ("Application
 * Support"), and in the middle of a line it shifted every column after it into the wrong field.
 */
export function parsePsOutput(main: string, comm: string): RawProcessInfo[] {
  const commByPid = new Map<number, string>();
  for (const line of comm.split('\n').slice(1)) {
    const match = line.trim().match(/^(\d+)\s+(.+)$/);
    if (match) commByPid.set(Number(match[1]), match[2]);
  }
  const results: RawProcessInfo[] = [];
  for (const line of main.trim().split('\n').slice(1)) {
    const match = line
      .trim()
      .match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+([\d.]+)\s+(\S+)\s+(\S+)\s+(.*)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const cmd = match[9];
    results.push({
      pid,
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      rssKb: Number(match[4]) || 0,
      cpu: Number(match[5]) || 0,
      memory: Number(match[6]) || 0,
      etime: match[7],
      cpuTimeSec: parseCpuTime(match[8]),
      name: commByPid.get(pid) ?? cmd.split(/\s+/)[0] ?? '',
      cmd,
    });
  }
  return results;
}

/**
 * Numbers from `ps` in one format: under de_DE, macOS ps writes "0,0", and those lines were dropped.
 * Only the number format is fixed; the character set stays the user's, so paths with umlauts stay
 * readable. LC_ALL would override LC_NUMERIC, so its value moves to LC_CTYPE.
 */
function psEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_NUMERIC: 'C' };
  const ctype = env.LC_ALL || env.LC_CTYPE || env.LANG;
  delete env.LC_ALL;
  if (ctype) env.LC_CTYPE = ctype;
  return env;
}

/** One way to read the process table, named in the error when every way fails. */
export interface ProcessTableSource {
  name: string;
  read: () => Promise<RawProcessInfo[]>;
}

/**
 * The table of the first source that can read it, checked: a source that fails, or returns a table
 * without strayps itself in it, counts as not read. When none can, this rejects with each reason.
 * An empty table used to come back instead and was taken for an empty machine: the monitor forgot
 * every process it held, and resume and the exit had nothing left to continue (audit 2.A,
 * 30.11.2026). The process limit of the user, the moment `ps` cannot start (EAGAIN), is reached
 * exactly when an agent starts processes without end, when pause is what a person reaches for.
 */
export async function readProcessTable(sources: readonly ProcessTableSource[], selfPid: number): Promise<RawProcessInfo[]> {
  const reasons: string[] = [];
  for (const source of sources) {
    try {
      const rows = await source.read();
      if (rows.some((row) => row.pid === selfPid)) return rows;
      reasons.push(`${source.name}: strayps itself is not in it`);
    } catch (err) {
      reasons.push(`${source.name}: ${failureReason(err)}`);
    }
  }
  throw new Error(`process table could not be read (${reasons.join('; ')})`);
}

/**
 * A short reason: the error code, the exit code or signal, else the first line of the message.
 * Never the rest of an execFile message, which repeats the command line.
 */
function failureReason(err: unknown): string {
  const { code, signal, message } = (err ?? {}) as { code?: unknown; signal?: unknown; message?: unknown };
  if (typeof code === 'string' && code) return code;
  if (typeof code === 'number') return `exit code ${code}`;
  if (typeof signal === 'string' && signal) return signal;
  const first = typeof message === 'string' ? message.split('\n')[0].trim() : String(err);
  if (first.startsWith('Command failed')) return 'failed';
  return first.length > 80 ? `${first.slice(0, 79)}…` : first || 'failed';
}

/**
 * How long one `ps` call of a scan may take before the table counts as not read. Reading the whole
 * table takes well under a second, also with thousands of processes; a `ps` that takes longer is
 * stuck (on Linux, reading the command line of a process stuck in the kernel).
 */
export const PS_TIMEOUT_MS = 5000;

/** After the SIGTERM of a timeout: how long a helper program gets before SIGKILL. */
export const HELPER_KILL_GRACE_MS = 1000;

export interface HelperOptions {
  /** After this long the helper gets SIGTERM, and the call rejects with "timed out". */
  timeoutMs: number;
  /** After that SIGTERM: SIGKILL, and the call rejects whether the helper has ended or not. */
  killGraceMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Bytes of output at most (default 1 MiB, as execFile has it). */
  maxBuffer?: number;
}

/** A helper program strayps runs, from its start until Node has reaped it. */
interface RunningHelper {
  child: ChildProcess;
  file: string;
  /**
   * Its call has given up on it while it had not ended yet: stuck in the kernel, where not even
   * SIGKILL ends it, or not reaped yet right after SIGKILL. Its program is not started again
   * before it has ended.
   */
  givenUp: boolean;
}

/**
 * The helper programs strayps runs right now, by PID, from their start until Node has reaped them:
 * until then no other process can have the PID.
 */
const runningHelpers = new Map<number, RunningHelper>();

/**
 * True while `pid` is a helper program strayps runs for a scan. A helper can get the PID of a
 * process that ended since the last list; pause held it then, and the scan waited for it until
 * resume or exit (safety review of H1, 06.12.2026).
 */
export function isScanHelper(pid: number): boolean {
  return runningHelpers.has(pid);
}

/** The error of a call refused because an earlier one of the same program still runs. */
const EARLIER_CALL_RUNS = 'still running from an earlier scan after its timeout; not started again until it ends';

/**
 * Runs a helper program of a scan (`ps`, `lsof`, `footprint`) and gives its output, known by its
 * PID while it runs (`isScanHelper`). It never waits longer than `timeoutMs` and the grace period:
 * at the timeout the helper gets SIGTERM, after the grace period SIGKILL, and the call rejects then
 * also when the helper has not ended (stuck in the kernel) or a process it started keeps its output
 * open. A `ps` without a timeout froze the scan silently, and the list it kept never counted as
 * outdated (audit 5.10, 30.11.2026). While a helper the call gave up on still runs, the same program
 * is not started again: the call rejects at once. On a failure the error carries what the helper
 * printed (`stdout`, `stderr`), as the promise form of execFile does: lsof prints the PIDs it could
 * read before it fails.
 */
export function runHelper(
  file: string,
  args: readonly string[],
  options: HelperOptions,
): Promise<{ stdout: string; stderr: string }> {
  // execFile's own default; passed as undefined, it would lift the limit
  const { timeoutMs, killGraceMs = HELPER_KILL_GRACE_MS, env, maxBuffer = 1024 * 1024 } = options;
  // A helper stuck in the kernel ends on no signal. Started again for every scan and stuck again,
  // they piled up until the user's process limit was reached (safety review, 07.12.2026)
  for (const helper of runningHelpers.values()) {
    if (helper.file === file && helper.givenUp) return Promise.reject(new Error(EARLIER_CALL_RUNS));
  }
  const timedOut = (): Error => new Error(`timed out after ${timeoutMs / 1000} s`);
  return new Promise((resolve, reject) => {
    let settled = false;
    let expired = false;
    let pid: number | undefined;
    let timer: NodeJS.Timeout | undefined;
    let grace: NodeJS.Timeout | undefined;
    // The first answer settles the call. A helper not reaped by then (its entry is still there) is
    // given up on: it stays known by its PID until it ends, and its program is not started again
    const settle = (): boolean => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      const entry = pid === undefined ? undefined : runningHelpers.get(pid);
      if (entry && entry.child === child) entry.givenUp = true;
      return true;
    };
    const child = execFile(file, [...args], { encoding: 'utf8', env, maxBuffer }, (err, stdout, stderr) => {
      if (!settle()) return;
      if (err) reject(Object.assign(expired ? timedOut() : err, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
    // Known from here on, before anything else can run; forgotten once Node has reaped it ('exit')
    pid = child.pid;
    if (pid !== undefined) {
      const own = pid;
      runningHelpers.set(own, { child, file, givenUp: false });
      child.once('exit', () => {
        // Only its own entry: between the reaping and this event other callbacks can run, and a
        // helper started in them can have the PID already (safety review, 07.12.2026)
        if (runningHelpers.get(own)?.child === child) runningHelpers.delete(own);
      });
    }
    // `kill` goes to the handle of this child, and does nothing once Node has reaped it: never to a
    // process that got its PID since
    timer = setTimeout(() => {
      expired = true;
      child.kill('SIGTERM');
      // a SIGTERM that failed (EPERM) has settled the call already
      if (settled) return;
      grace = setTimeout(() => {
        // a stopped helper acts on SIGTERM only once it runs again
        child.kill('SIGKILL');
        if (settle()) reject(timedOut());
      }, killGraceMs);
    }, timeoutMs);
  });
}

async function readWithPs(psBin: string, timeoutMs: number): Promise<RawProcessInfo[]> {
  const options = { timeoutMs, maxBuffer: 16 * 1024 * 1024, env: psEnvironment() };
  const [main, comm] = await Promise.all([
    runHelper(psBin, PS_MAIN_ARGS, options),
    runHelper(psBin, PS_COMM_ARGS, options),
  ]);
  const rows = parsePsOutput(main.stdout, comm.stdout);
  if (process.platform === 'linux') {
    applyLinuxProcCpuTimes(rows);
  }
  return rows;
}

/** A ps-list call the scan gave up on while it still runs. */
let psListGivenUp: Promise<unknown> | undefined;

/**
 * ps-list's own `ps` calls cannot be ended from here: at the timeout the scan stops waiting for
 * them, and ps-list is not called again before that call has ended. Started again for every scan,
 * stuck calls piled up (safety review, 07.12.2026).
 */
async function readWithPsList(timeoutMs: number): Promise<RawProcessInfo[]> {
  if (psListGivenUp) throw new Error(EARLIER_CALL_RUNS);
  const psListMod = await import('ps-list');
  const call = psListMod.default();
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      psListGivenUp = call;
      const forget = (): void => {
        if (psListGivenUp === call) psListGivenUp = undefined;
      };
      call.then(forget, forget);
      reject(new Error(`timed out after ${timeoutMs / 1000} s`));
    }, timeoutMs);
  });
  try {
    const list = await Promise.race([call, expired]);
    return list.map((proc) => ({
      pid: proc.pid,
      ppid: proc.ppid,
      name: proc.name,
      cmd: proc.cmd ?? proc.name,
      cpu: typeof proc.cpu === 'number' ? proc.cpu : 0,
      memory: typeof proc.memory === 'number' ? proc.memory : 0,
    }));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The ways to read the process table, in order: `ps` at its fixed path, with a timeout. ps-list runs
 * `ps` from PATH, where under npx and npm scripts a repository's `node_modules/.bin` comes first
 * (review, 20.11.2026): it is a fallback only where `ps` has no fixed path either (NixOS), so never
 * on macOS (audit 5.10, 30.11.2026).
 */
export function processTableSources(psBin: string = PS_BIN, timeoutMs: number = PS_TIMEOUT_MS): ProcessTableSource[] {
  const sources: ProcessTableSource[] = [{ name: 'ps', read: () => readWithPs(psBin, timeoutMs) }];
  if (!path.isAbsolute(psBin)) sources.push({ name: 'ps-list', read: () => readWithPsList(timeoutMs) });
  return sources;
}

/**
 * Default OS process lister: POSIX `ps` (with RSS in KB and elapsed uptime), ps-list only where
 * `ps` has no fixed path.
 */
export function defaultProcessLister(): Promise<RawProcessInfo[]> {
  return readProcessTable(processTableSources(), process.pid);
}

/**
 * The process table as `defaultProcessLister` reads it, but synchronously: pause reads it while the
 * agents it just held wait, and the answer to the question runs synchronously in both front ends.
 */
export function defaultProcessTree(): RawProcessInfo[] | undefined {
  try {
    const options: SyncHelperOptions = {
      maxBuffer: 16 * 1024 * 1024,
      env: psEnvironment(),
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1000,
    };
    const main = runHelperSync(PS_BIN, PS_MAIN_ARGS, options);
    const comm = runHelperSync(PS_BIN, PS_COMM_ARGS, options);
    return parsePsOutput(main, comm);
  } catch {
    return undefined;
  }
}

/** Options of `runHelperSync`: those of execFileSync, with a timeout that is never left out. */
export type SyncHelperOptions = Omit<ExecFileSyncOptionsWithStringEncoding, 'encoding' | 'killSignal' | 'timeout'> & {
  timeout: number;
};

/**
 * Runs a helper program synchronously: `ps` for ages, for pause's looks and for the foreground
 * check, `getconf` on Linux. At its timeout it gets SIGKILL, not execFileSync's SIGTERM, after which
 * execFileSync waits for the child without end: a `ps` that ignored SIGTERM stopped the event loop,
 * and with it the handlers that continue held processes on SIGINT and SIGTERM (safety review,
 * maintainer decision 07.12.2026). A process stuck in the kernel outlives SIGKILL too.
 */
export function runHelperSync(file: string, args: readonly string[], options: SyncHelperOptions): string {
  return execFileSync(file, [...args], { ...options, encoding: 'utf-8', killSignal: 'SIGKILL' });
}

export function defaultProcessKiller(pid: number, signal: NodeJS.Signals = 'SIGTERM'): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * True when an execFileSync error says that ps ran and found no such process: exit code 1 and
 * nothing on stderr (measured on macOS, 30.11.2026). ps that failed inside (a sysctl, /proc with
 * the file table full) exits with 1 too, but says why on stderr. Without an exit code ps gave no
 * answer at all: it could not start (EAGAIN at the process limit, ENOENT) or the timeout ended it.
 */
export function psFoundNothing(err: unknown): boolean {
  const { status, stderr } = (err ?? {}) as { status?: unknown; stderr?: unknown };
  return status === 1 && typeof stderr === 'string' && stderr.trim() === '';
}

/**
 * Seconds since `pid` started, from `ps -o etime=`; 'gone' when ps finds no such process. Throws
 * for anything else: an age not read counted as a check passed, and kill sent SIGTERM and SIGKILL
 * to a PID it could not check (safety review, 30.11.2026).
 */
export function defaultProcessAge(pid: number): number | 'gone' {
  let etime: string;
  try {
    etime = runHelperSync(PS_BIN, ['-o', 'etime=', '-p', String(pid)], {
      // stderr is how a failure inside ps differs from "no such process"
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 1000,
      env: { ...process.env, LC_NUMERIC: 'C' },
    }).trim();
  } catch (err) {
    if (psFoundNothing(err)) return 'gone';
    throw err;
  }
  if (!etime) throw new Error('ps printed no age');
  return parseElapsedTime(etime).elapsedSec;
}

/** Seconds since each PID started, from one `ps -o pid=,etime=` call; unknown ones are left out. */
export function defaultProcessAges(pids: number[]): Map<number, number> {
  const ages = new Map<number, number>();
  if (pids.length === 0) return ages;
  let out: string;
  try {
    out = runHelperSync(PS_BIN, ['-o', 'pid=,etime=', '-p', pids.join(',')], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1000,
      env: { ...process.env, LC_NUMERIC: 'C' },
    });
  } catch (err) {
    // ps exits 1 when one of the PIDs is gone, and still prints the others: dropping them switched
    // the age check off for all (safety review, 21.11.2026)
    const stdout = (err as { stdout?: unknown }).stdout;
    out = typeof stdout === 'string' ? stdout : '';
  }
  for (const line of out.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\S+)$/);
    if (match && pids.includes(Number(match[1]))) ages.set(Number(match[1]), parseElapsedTime(match[2]).elapsedSec);
  }
  return ages;
}

export function defaultProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to someone else
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
