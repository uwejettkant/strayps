import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfigManager, type ConfigOverrides } from '../../src/core/config.js';
import { ProcessMonitor } from '../../src/core/process-monitor.js';
import type { RawProcessInfo } from '../../src/core/processes/types.js';
import { MonitorSession } from '../../src/core/session.js';

const created: string[] = [];

/** A fresh temp directory (real path, so it compares equal to what the monitor resolves). */
export function makeTmpDir(prefix = 'strayps-test-'): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  created.push(dir);
  return dir;
}

/**
 * A fresh temp directory that strayps takes for a repository: it has a `.git` (strayps only checks
 * that one is there). Started outside a repository, strayps protects no session and pause is off.
 */
export function makeRepoDir(prefix = 'strayps-repo-'): string {
  const dir = makeTmpDir(prefix);
  fs.mkdirSync(path.join(dir, '.git'));
  return dir;
}

export function cleanupTmpDirs(): void {
  for (const dir of created.splice(0, created.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function writeFiles(root: string, files: Record<string, string | Buffer>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

export function read(root: string, rel: string): string {
  return fs.readFileSync(path.join(root, rel), 'utf-8');
}

export function exists(root: string, rel: string): boolean {
  return fs.existsSync(path.join(root, rel));
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function initGitRepo(dir: string): void {
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test User');
  git(dir, 'config', 'commit.gpgsign', 'false');
}

export function commitAll(dir: string, message = 'init'): void {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
}

export interface Harness {
  dir: string;
  configManager: ConfigManager;
  monitor: ProcessMonitor;
  session: MonitorSession;
  /** Every signal the fake killer received, in order. */
  kills: Array<{ pid: number; signal: NodeJS.Signals | undefined }>;
  /** The fake process table. Mutate it to change what the next scan sees. */
  procs: RawProcessInfo[];
  /** PIDs that survive SIGTERM (only SIGKILL removes them). */
  stubborn: Set<number>;
  /** PIDs that refuse SIGSTOP while they run, as a process of another user does (EPERM). */
  refused: Set<number>;
  /** false: every scan fails as when ps cannot run (the table stays as it is). */
  setTableReadable: (readable: boolean) => void;
  /** false: the look pause takes right after holding the agents fails, and it uses the last scan. */
  setTreeReadable: (readable: boolean) => void;
  /** PIDs that are helper programs strayps runs for a scan right now (ps, lsof, footprint). */
  scanHelpers: Set<number>;
  /** Working directories the fake lsof reads, for processes the table lists without one. */
  lsofCwds: Map<number, string>;
  /** false: the fake lsof gives no answer (it timed out), and no working directory is read. */
  setLsofAnswers: (answers: boolean) => void;
}

export interface HarnessOptions {
  dir?: string;
  files?: Record<string, string | Buffer>;
  config?: ConfigOverrides;
  procs?: RawProcessInfo[];
  killGraceMs?: number;
  /** No current repository: strayps started outside one (machine-wide mode). */
  noRepository?: boolean;
  /** PID of the strayps process in the fake table (default: one that is not in it). */
  selfPid?: number;
  /** The global settings file (default: one of its own, not created). */
  globalConfigPath?: string;
}

/**
 * Monitor and session wired together like the CLI does it, but with a fake process table and a
 * fake killer. Nothing here can reach a real process.
 */
export function createHarness(options: HarnessOptions = {}): Harness {
  const dir = options.dir ?? makeTmpDir();
  if (options.files) writeFiles(dir, options.files);

  const rootDir = options.noRepository ? null : dir;
  // A global file of its own: one test's file must not leak into the next
  const globalConfigPath = options.globalConfigPath ?? path.join(makeTmpDir('strayps-xdg-'), 'strayps', 'config.json');
  const configManager = new ConfigManager(rootDir, options.config, { globalConfigPath });
  const kills: Harness['kills'] = [];
  const procs: RawProcessInfo[] = [...(options.procs ?? [])];
  const stubborn = new Set<number>();
  const refused = new Set<number>();
  const scanHelpers = new Set<number>();
  const lsofCwds = new Map<number, string>();
  let readable = true;
  let treeReadable = true;
  let lsofAnswers = true;

  const monitor = new ProcessMonitor({
    rootDir,
    selfPid: options.selfPid ?? 999_999,
    // front-end tests need a STALE row at once; the window itself is tested in process-classification
    staleQuietSec: 0,
    killGraceMs: options.killGraceMs ?? 3000,
    processLister: async () => {
      if (!readable) throw new Error('process table could not be read (ps: EAGAIN; ps-list: EAGAIN)');
      return procs.map((p) => ({ ...p }));
    },
    processKiller: (pid, signal) => {
      kills.push({ pid, signal });
      const index = procs.findIndex((p) => p.pid === pid);
      if (index === -1) return false;
      if (signal === 'SIGSTOP' && refused.has(pid)) return false;
      // pause and resume hold and continue a process; they never end it
      if (signal === 'SIGSTOP' || signal === 'SIGCONT') return true;
      if (signal === 'SIGKILL' || !stubborn.has(pid)) {
        procs.splice(index, 1);
      }
      return true;
    },
    processAlive: (pid) => procs.some((p) => p.pid === pid),
    // what pause sees when it looks again right after holding the agents
    processTree: () => (treeReadable ? procs.map((p) => ({ ...p })) : undefined),
    isScanHelper: (pid) => scanHelpers.has(pid),
    cwdResolver: async (pids) => {
      if (!lsofAnswers) return { cwds: new Map(), failed: true, error: 'lsof: timed out after 1.5 s' };
      return { cwds: new Map([...lsofCwds].filter(([pid]) => pids.includes(pid))), failed: false };
    },
    // the table's RSS stands in for the footprint; RSS-only display is tested in process-bookkeeping
    memoryReader: async (pids) =>
      new Map(procs.filter((p) => pids.includes(p.pid) && p.rssKb !== undefined).map((p) => [p.pid, p.rssKb! * 1024])),
  });

  const session = new MonitorSession({ rootDir, configManager, processMonitor: monitor });
  return {
    dir,
    configManager,
    monitor,
    session,
    kills,
    procs,
    stubborn,
    refused,
    setTableReadable: (value) => (readable = value),
    setTreeReadable: (value) => (treeReadable = value),
    scanHelpers,
    lsofCwds,
    setLsofAnswers: (value) => (lsofAnswers = value),
  };
}

/** Removes ANSI escape sequences so assertions can look at what a user would read. */
export function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;?]*[@-~]/g, '');
}
