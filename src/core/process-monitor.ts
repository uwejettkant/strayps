import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { isReusedPid, type MeasuredActivity, ProcessActivityTracker } from './processes/activity.js';
import { classifyStatus, STALE_QUIET_SEC } from './processes/classify.js';
import { formatReadableCmd } from './processes/command-line.js';
import { type CwdLookup, homeDirectory, resolveProcessCwds } from './processes/cwd.js';
import { readFootprints } from './processes/memory.js';
import { type ListTimes, PauseController } from './processes/pause-controller.js';
import { isPackageLauncherProcess, programNames } from './processes/program-names.js';
import {
  detectHost,
  findMcpClient,
  hostOnTheWay,
  IGNORED_SYSTEM_PATTERNS,
  isAppOrTerminal,
  isSystemdUser,
  LAUNCHER_NAMES,
  lostItsParent,
  orphanedVia,
  recognizeProcess,
} from './processes/recognition.js';
import {
  defaultProcessAge,
  defaultProcessAges,
  defaultProcessAlive,
  defaultProcessKiller,
  defaultProcessLister,
  defaultProcessTree,
  isScanHelper,
  parseElapsedTime,
} from './processes/system.js';
import { ProcessTerminator } from './processes/terminator.js';
import { ProcessTree } from './processes/tree.js';
import type {
  AgentDetection,
  MonitoredProcess,
  PauseOutcome,
  PauseTarget,
  ProcessCategory,
  ProcessHealthStatus,
  ProcessWrapper,
  RawProcessInfo,
} from './processes/types.js';

export interface ProcessMonitorOptions {
  /**
   * The current repository: its agents are "this repo", never called stale, and what pause holds.
   * Null when strayps runs outside every repository (machine-wide): no process belongs to one, no
   * session is protected, and pause holds nothing. Defaults to the current directory.
   */
  rootDir?: string | null;
  pollIntervalMs?: number;
  mcpSilenceTimeoutSec?: number;
  /** Window for measured inactivity before STALE (default STALE_QUIET_SEC); tests use 0. */
  staleQuietSec?: number;
  staleSessionHours?: number;
  agentActive?: boolean;
  selfPid?: number;
  processLister?: () => Promise<RawProcessInfo[]>;
  processKiller?: (pid: number, signal?: NodeJS.Signals) => boolean;
  /**
   * Resolves working directories for PIDs. Defaults to `/proc` (Linux) or `lsof` (macOS) with the
   * built-in lister, and to "unknown" when a custom `processLister` is supplied. A Map is a lookup
   * that answered; `{ failed: true }` says it gave none (see `CwdLookup`).
   */
  cwdResolver?: (pids: number[]) => Promise<Map<number, string> | CwdLookup>;
  /**
   * Liveness check used to escalate from SIGTERM to SIGKILL. Defaults to `process.kill(pid, 0)` with
   * the built-in killer, and to "already gone" when a custom `processKiller` is supplied.
   */
  processAlive?: (pid: number) => boolean;
  /**
   * Seconds since the process with this PID started, undefined if unknown, or 'gone' when no such
   * process runs. Before SIGTERM and SIGKILL the monitor checks that the PID still names the process
   * it listed; nothing is sent to one that is gone. Throws when the age cannot be read right now (ps
   * gave no answer): nothing is sent then either. Defaults to `ps` with the built-in killer, and to
   * "unknown" when a custom `processKiller` is supplied.
   */
  processAge?: (pid: number) => number | undefined | 'gone';
  /**
   * Seconds since each of these processes started, read right before pause holds them; a PID
   * missing from the result is unknown. Defaults to one `ps` call with the built-in killer, and to
   * "unknown" when a custom `processKiller` is supplied.
   */
  processAges?: (pids: number[]) => Map<number, number>;
  /**
   * The whole process table, read right after pause has held the agents, to find what they started
   * while the question was open; undefined when it cannot be read, and pause then uses the last
   * scan. Defaults to `ps` with the built-in killer, and to undefined when a custom
   * `processKiller` is supplied.
   */
  processTree?: () => RawProcessInfo[] | undefined;
  /** Time a process gets to exit after SIGTERM before SIGKILL is sent (default 3000 ms, 0 disables). */
  killGraceMs?: number;
  /** More program names to treat as coding agents (the `agents` setting); matched exactly. */
  agentNames?: string[];
  /**
   * Physical footprint in bytes per PID. Defaults to macOS `footprint` with the built-in lister, and
   * to none when a custom `processLister` is supplied: its PIDs are not real ones (tests, demo).
   * Without a value for a PID its RSS is shown, marked as approximate.
   */
  memoryReader?: (pids: number[]) => Promise<Map<number, number>>;
  /**
   * Monotonic clock in milliseconds for process-age checks and pause budgets, so system wall-clock
   * jumps (NTP, VM sync) never make a held process look replaced. Defaults to `performance.now`.
   */
  monotonicNow?: () => number;
  /**
   * True while the PID is a helper program strayps runs for a scan (ps, lsof, footprint): pause
   * never holds one, and kill never signals one. Defaults to the helpers this strayps runs right
   * now, also with a custom `processLister`: a refusal can never reach a process.
   */
  isScanHelper?: (pid: number) => boolean;
}

/**
 * How old a process an agent started must be before it is listed. The shells, git and rg calls of
 * a tool call end within a second or two; listed, they would flicker through the table.
 */
const CHILD_MIN_AGE_SEC = 5;

/** A process a scan lists, and why. */
interface Candidate {
  raw: RawProcessInfo;
  category: ProcessCategory;
  detectedBy?: AgentDetection;
}

/** What a scan lists, in the order it found it. */
interface Candidates {
  list: Candidate[];
  byPid: Map<number, Candidate>;
}

/** A listed process whose parent is gone, as the first scan that listed it that way found it. */
interface KnownOrphan {
  /** That scan, on the monotonic clock: a system clock set back must not start its 45 s over. */
  at: number;
  /** The scan before it had this process in its table. */
  seenBefore: boolean;
  /** What it had done by then, it did for its parent: CPU time used, and when it last started a process. */
  cpuTimeSec?: number;
  lastNewChildAt?: number;
  /** Reported as FROZEN. */
  reported: boolean;
}

/** What one scan knows beyond a single process, built once per scan. */
interface ScanContext extends ListTimes {
  now: number;
  tree: ProcessTree;
  selfAncestors: Set<number>;
  candidateByPid: Map<number, Candidate>;
  descendantsOf: Map<number, number[]>;
  /** Working directory of each listed process for this scan: read now, or read before (`placeCwds`). */
  cwdMap: Map<number, string>;
  /** Listed processes whose working directory was not read (see `placeCwds`). */
  unreadableCwds: Set<number>;
  homeDir: string;
  /** PIDs whose own working directory lies in the watched repository. */
  repoPids: Set<number>;
  /** True for a PID pause held after this scan read its list. */
  heldAfterList: (pid: number) => boolean;
  /** Processes already observed in this scan: agents are observed first so their MCP servers and children see their current status. */
  observedByPid: Map<number, MonitoredProcess>;
  /** Unlisted launcher wrappers per listed process PID, resolved before memory reads. */
  wrappersByPid: Map<number, ProcessWrapper[]>;
}

export class ProcessMonitor extends EventEmitter {
  /** The current repository as a real path, or null without one (see ProcessMonitorOptions). */
  private rootDir: string | null;
  private pollIntervalMs: number;
  private mcpSilenceTimeoutSec: number;
  private staleSessionSec: number;
  private staleQuietSec: number;
  private agentActive: boolean;
  private selfPid: number;
  private processLister: () => Promise<RawProcessInfo[]>;
  private processAlive: (pid: number) => boolean;
  private cwdResolver: (pids: number[]) => Promise<Map<number, string> | CwdLookup>;
  private isScanHelper: (pid: number) => boolean;
  private monotonicNow: () => number;
  private agentNames: Set<string> = new Set();

  private timer: NodeJS.Timeout | null = null;
  private tracked: Map<number, MonitoredProcess> = new Map();
  /**
   * Every process the last finished scan saw, listed or not (shells and npx are not listed), and
   * its monotonic time: what pause falls back to, and where `parentOf` looks.
   */
  private lastScan: { at: number; tree: ProcessTree } = { at: 0, tree: new ProcessTree([]) };
  /** Ancestors of strayps (wrappers, shell, launching agent) as of the last scan; never held. */
  private lastSelfAncestors: Set<number> = new Set();
  private alertedPids: Set<number> = new Set();
  /** The listed processes whose parent is gone (`knownOrphan`). */
  private orphans: Map<number, KnownOrphan> = new Map();
  private scanInFlight: Promise<MonitoredProcess[]> | null = null;
  /**
   * The last scan could not read the process table, or ps gave no answer since when an age was read
   * for kill. The list stays (a held process must not be forgotten, audit 2.A), but nothing is ended
   * from it until a scan succeeds: ps cannot check then whether a PID still names the listed process
   * (safety review, maintainer decision 30.11.2026).
   */
  private scanFailed = false;
  /**
   * Working directory of each process the last scan listed, as read: undefined when it was read and
   * there is none to go by (`/`, another user's). A process missing here was not read.
   */
  private readCwds: Map<number, string | undefined> = new Map();
  /** The last scan's working-directory lookup gave no answer (see `CwdLookup`). */
  private cwdsNotRead = false;

  private readonly activity: ProcessActivityTracker;
  private readonly terminator: ProcessTerminator;
  private readonly pauseController: PauseController;

  constructor(options: ProcessMonitorOptions = {}) {
    super();
    // null is no repository, never the current directory: started in ~, that directory made every
    // session of the machine "this repo" (maintainer decision, 29.11.2026)
    if (options.rootDir === null) {
      this.rootDir = null;
    } else {
      const resolvedRoot = path.resolve(options.rootDir ?? process.cwd());
      try {
        // The real path, as lsof reports working directories (e.g. /tmp -> /private/tmp on macOS)
        this.rootDir = fs.realpathSync(resolvedRoot);
      } catch {
        this.rootDir = resolvedRoot;
      }
    }
    this.pollIntervalMs = options.pollIntervalMs ?? 2000;
    this.mcpSilenceTimeoutSec = options.mcpSilenceTimeoutSec ?? 45;
    this.staleSessionSec = (options.staleSessionHours ?? 6) * 3600;
    this.staleQuietSec = options.staleQuietSec ?? STALE_QUIET_SEC;
    this.agentActive = options.agentActive ?? true;
    this.selfPid = options.selfPid ?? process.pid;
    this.processLister = options.processLister ?? defaultProcessLister;
    const processKiller = options.processKiller ?? defaultProcessKiller;
    this.processAlive =
      options.processAlive ?? (options.processKiller ? () => false : defaultProcessAlive);
    const processAge = options.processAge ?? (options.processKiller ? () => undefined : defaultProcessAge);
    const processAges = options.processAges ?? (options.processKiller ? () => new Map() : defaultProcessAges);
    const processTree = options.processTree ?? (options.processKiller ? () => undefined : defaultProcessTree);
    this.cwdResolver =
      options.cwdResolver ??
      (options.processLister ? async () => new Map<number, string>() : resolveProcessCwds);
    this.isScanHelper = options.isScanHelper ?? isScanHelper;
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
    const memoryReader =
      options.memoryReader ??
      (options.processLister || process.platform !== 'darwin' ? undefined : readFootprints);

    this.activity = new ProcessActivityTracker({
      staleQuietSec: this.staleQuietSec,
      memoryReader,
    });
    this.terminator = new ProcessTerminator({
      killGraceMs: options.killGraceMs ?? 3000,
      processKiller,
      processAlive: this.processAlive,
      processAge,
      monotonicNow: this.monotonicNow,
      isScanFailed: () => this.scanFailed,
      isScanHelper: this.isScanHelper,
      markScanFailed: () => {
        this.scanFailed = true;
      },
      onProcessKilled: (event) => this.emit('process-killed', event),
      onEscalationSkipped: (event) => this.emit('escalation-skipped', event),
    });
    this.pauseController = new PauseController({
      rootDir: this.rootDir,
      selfPid: this.selfPid,
      processKiller,
      processAges,
      processTree,
      monotonicNow: this.monotonicNow,
      getTracked: () => this.tracked,
      getProcesses: () => this.getProcesses(),
      getLastScan: () => this.lastScan,
      getLastSelfAncestors: () => this.lastSelfAncestors,
      getAgentNames: () => this.agentNames,
      isScanHelper: this.isScanHelper,
      isTerminating: (pid) => this.terminator.isTerminating(pid),
      endingAbove: (tree, pid, agent) => this.terminator.endingAbove(tree, pid, agent),
      onHeldPidContinued: (event) => this.emit('held-pid-continued', event),
      onProcessesPaused: (pids) => this.emit('processes-paused', pids),
      onProcessesResumed: (pids) => this.emit('processes-resumed', pids),
    });
    this.setAgentNames(options.agentNames ?? []);
  }

  // Delegators preserving internal access used by white-box safety tests.
  private get cpuSamples() {
    return this.activity.cpuSamples;
  }

  private get children() {
    return this.activity.children;
  }

  private get footprints() {
    return this.activity.footprints;
  }

  private hold(pid: number, elapsedSec: number | undefined, at: number, ageChecked = false): boolean {
    return this.pauseController.hold(pid, elapsedSec, at, ageChecked);
  }

  public start(): void {
    if (this.timer) return;
    void this.scan();
    this.timer = setInterval(() => {
      void this.scan();
    }, this.pollIntervalMs);
  }

  /**
   * Stops polling and continues what is held. Processes inside their SIGTERM grace period are left
   * to it: SIGKILL at once ended a process milliseconds after SIGTERM when a person typed "exit"
   * right after a kill (audit 2.B, 30.11.2026). `settleTerminations` waits out the rest.
   */
  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    // Never leave an agent held when strayps goes away. Before the wait for what is being ended:
    // a process cleaning up on SIGTERM may need the children pause held until now.
    this.resumePaused();
  }

  /**
   * Resolves once no SIGTERM grace period is open: each process has exited, or its grace timer ran
   * `escalateKill` (with every check there), so it takes `killGraceMs` at most. The first check runs
   * at once. The checks run on a timer that keeps Node running while strayps shuts down: the grace
   * timers do not, and without it they would never fire.
   */
  public settleTerminations(pollMs = 50): Promise<void> {
    return this.terminator.settleTerminations(pollMs);
  }

  /** True while ps cannot be relied on (see `scanFailed`): `killProcess` refuses then. */
  public lastScanFailed(): boolean {
    return this.scanFailed;
  }

  /** True when the last scan's working-directory lookup gave no answer (lsof timed out or still runs). */
  public cwdLookupFailed(): boolean {
    return this.cwdsNotRead;
  }

  /** PIDs that got SIGTERM and are inside their grace period. */
  public getTerminatingPids(): number[] {
    return this.terminator.getTerminatingPids();
  }

  /** How long a process gets after SIGTERM before SIGKILL, in milliseconds. */
  public getKillGraceMs(): number {
    return this.terminator.getKillGraceMs();
  }

  public setSilenceTimeoutSec(seconds: number): void {
    if (seconds > 0) {
      this.mcpSilenceTimeoutSec = seconds;
    }
  }

  public getSilenceTimeoutSec(): number {
    return this.mcpSilenceTimeoutSec;
  }

  /** Age after which a session in another repository counts as stale. */
  public setStaleSessionHours(hours: number): void {
    if (hours > 0) {
      this.staleSessionSec = hours * 3600;
    }
  }

  public getStaleSessionHours(): number {
    return this.staleSessionSec / 3600;
  }

  /** Program names from the `agents` setting; replaces the previous list. */
  public setAgentNames(names: readonly string[]): void {
    this.agentNames = new Set(names.map((name) => name.trim().toLowerCase()).filter(Boolean));
  }

  public getAgentNames(): string[] {
    return Array.from(this.agentNames);
  }

  public setAgentActive(active: boolean): void {
    this.agentActive = active;
  }

  public isAgentActive(): boolean {
    return this.agentActive;
  }

  /**
   * Performs a single scan of running processes and updates inactivity timers,
   * real RAM usage (MB), uptime, classification and pause targets.
   * Overlapping calls share the scan that is already running.
   */
  public scan(now: number = Date.now()): Promise<MonitoredProcess[]> {
    if (this.scanInFlight) {
      return this.scanInFlight;
    }
    this.scanInFlight = this.performScan(now)
      .catch((err: unknown) => {
        this.scanFailed = true;
        this.emit('scan-error', err);
        return this.getProcesses();
      })
      .finally(() => {
        this.scanInFlight = null;
      });
    return this.scanInFlight;
  }

  /**
   * One scan, in phases: read the table; find what to list; read working directories and memory;
   * observe each listed process; forget what is gone; note what pause would hold beyond the list.
   * The three awaits are where pause can run in between: a hold made then is newer than this list.
   */
  private async performScan(now: number): Promise<MonitoredProcess[]> {
    const heldAfterList = this.pauseController.markListStart();
    // ps samples the ages at some moment between these two; see `stillHeld`
    const listStartedAt = this.monotonicNow();
    const rawList = await this.processLister();
    // Monotonic clock when ps had read the ages: Linux ps measures etime monotonically, so a wall
    // clock jump (NTP, VM sync) must never make a held process look replaced and stay stopped.
    // Reading after processLister also keeps a slow ps on the safe side (safety review, 22.11.2026).
    const listedAt = this.monotonicNow();
    const tree = new ProcessTree(rawList);
    // The chain of processes that launched strayps (npm, tsx, npx wrappers, the shell).
    const selfAncestors = new Set(tree.ancestors(this.selfPid));

    const candidates = this.listedByOwnCommandLine(tree, selfAncestors);
    this.addMcpClients(tree, candidates);
    this.addWhatAgentsStarted(tree, candidates, selfAncestors, { listedAt, listStartedAt }, heldAfterList);
    const pids = candidates.list.map((c) => c.raw.pid);
    const { rawByPid: wrapperRawByPid, wrapperPids } = this.collectWrappers(tree, candidates, selfAncestors);
    const memoryPids = new Set<number>([...pids, ...wrapperPids]);

    const found = await this.cwdResolver(pids);
    const lookup: CwdLookup = found instanceof Map ? { cwds: found, failed: false } : found;
    const { cwdMap, unreadableCwds } = this.placeCwds(candidates.list, lookup);
    this.cwdsNotRead = lookup.failed;
    if (lookup.failed) this.emit('cwd-error', lookup.error);
    await this.activity.refreshFootprints([...memoryPids], memoryPids, now);

    const { wrappersByPid, activeWrapperPids } = this.formatWrappers(wrapperRawByPid, now);

    const scan: ScanContext = {
      now,
      listedAt,
      listStartedAt,
      tree,
      selfAncestors,
      candidateByPid: candidates.byPid,
      descendantsOf: this.descendantsOf(tree, candidates.byPid),
      cwdMap,
      unreadableCwds,
      homeDir: homeDirectory(),
      repoPids: new Set(),
      heldAfterList,
      observedByPid: new Map(),
      wrappersByPid,
    };
    // PIDs whose own working directory lies in the watched repository
    for (const { raw } of candidates.list) {
      if (this.isInsideRoot(raw.cwd ?? cwdMap.get(raw.pid))) scan.repoPids.add(raw.pid);
    }

    // Before any process of this list is tracked: a scan that breaks off while observing (a listener
    // that throws) left the agent that started strayps tracked and killable (safety review, 29.11.2026).
    // Nothing below awaits, so no pause or kill runs in between.
    this.lastSelfAncestors = selfAncestors;

    // Observe agents before their MCP servers and children so each sees its agent's status from
    // this scan rather than lagging by one scan (or missing mcp-client agents added after servers)
    const ordered = [
      ...candidates.list.filter((c) => c.category === 'agent'),
      ...candidates.list.filter((c) => c.category !== 'agent'),
    ];
    const seenPids = new Set<number>();
    for (const candidate of ordered) {
      // Ended while this scan waited for working directories or memory: it must not come back
      // with a new firstSeenAt, to be ended a second time (review, 20.11.2026)
      if (this.terminator.isTerminating(candidate.raw.pid)) continue;
      seenPids.add(candidate.raw.pid);
      const monitored = this.observe(candidate, scan);
      scan.observedByPid.set(monitored.pid, monitored);
      this.tracked.set(monitored.pid, monitored);
      this.reportStatusChange(monitored);
    }

    this.forgetWhatIsGone(seenPids, activeWrapperPids, tree, heldAfterList);
    this.pauseController.refreshUnlistedTargets(tree, selfAncestors, listedAt);
    // With the list it belongs to: set while a scan waits, it paired a new tree with the old list
    this.lastScan = { at: listedAt, tree };

    this.scanFailed = false;
    const processes = this.getProcesses();
    this.emit('scan-complete', processes);
    return processes;
  }

  /** Coding agents and MCP servers, recognized by their own command line. */
  private listedByOwnCommandLine(tree: ProcessTree, selfAncestors: Set<number>): Candidates {
    const rawCandidates: Candidate[] = [];
    const mcpCandidates = new Map<number, Candidate>();
    for (const raw of tree.raws) {
      if (raw.pid === this.selfPid) continue;
      if (this.terminator.isTerminating(raw.pid)) continue;
      const recognized = recognizeProcess(raw, this.agentNames);
      if (!recognized) continue;
      // Wrappers that started strayps itself are not agent work; killing them would kill us.
      if (selfAncestors.has(raw.pid) && recognized.category !== 'agent') continue;
      const candidate: Candidate = { raw, ...recognized };
      rawCandidates.push(candidate);
      if (candidate.category === 'mcp') mcpCandidates.set(raw.pid, candidate);
    }

    // Hide package-launcher wrappers (`npm exec`, `npx`, `uvx`, `uv tool run`, `bun x`, ...) when
    // a more specific MCP candidate runs below them so they are not double-listed; their RAM is
    // accounted in `wrappers` instead. A leaf launcher whose child does not name MCP stays listed
    // so orphaned servers cannot vanish. Checking against `keptMcp` also stays safe on a PID cycle.
    const keptMcp = new Set<number>();
    for (const [pid, candidate] of mcpCandidates) {
      if (
        !isPackageLauncherProcess(candidate.raw) ||
        !tree.below([pid]).some((desc) => mcpCandidates.has(desc.pid))
      ) {
        keptMcp.add(pid);
      }
    }
    const list = rawCandidates.filter(
      (c) =>
        c.category !== 'mcp' ||
        keptMcp.has(c.raw.pid) ||
        !tree.below([c.raw.pid]).some((desc) => keptMcp.has(desc.pid)),
    );
    return { list, byPid: new Map(list.map((c) => [c.raw.pid, c])) };
  }

  /**
   * Every MCP server is started by a client. A client that is not an editor, a desktop app or a
   * terminal is a coding agent, whatever it is called, so no list of agent products is needed.
   */
  private addMcpClients(tree: ProcessTree, candidates: Candidates): void {
    for (const server of candidates.list.filter((c) => c.category === 'mcp')) {
      const clientPid = findMcpClient(server.raw, tree, (pid) => candidates.byPid.get(pid)?.category);
      if (clientPid === undefined || clientPid === this.selfPid || this.terminator.isTerminating(clientPid)) {
        continue;
      }
      const known = candidates.byPid.get(clientPid);
      if (known) {
        if (known.category !== 'agent') {
          known.category = 'agent';
          known.detectedBy = 'mcp-client';
        }
        continue;
      }
      const client: Candidate = { raw: tree.get(clientPid)!, category: 'agent', detectedBy: 'mcp-client' };
      candidates.list.push(client);
      candidates.byPid.set(clientPid, client);
    }
  }

  /**
   * What an agent started and is still running: a dev server, a test watcher, a browser its MCP
   * server opened. Decided by the process tree alone: "node", "chromium" or "playwright" in a
   * command line listed the user's own servers and apps as well (cut on 20.11.2026). Also every
   * process strayps holds, wherever it is in the tree now.
   */
  private addWhatAgentsStarted(
    tree: ProcessTree,
    candidates: Candidates,
    selfAncestors: Set<number>,
    times: ListTimes,
    heldAfterList: (pid: number) => boolean,
  ): void {
    const agentAbove = (pid: number): boolean => {
      for (const cur of tree.ancestors(pid)) {
        // its own subtree: what it runs is no work of the agent that started it
        if (cur === this.selfPid) return false;
        if (candidates.byPid.get(cur)?.category === 'agent') return true;
      }
      return false;
    };
    for (const raw of tree.raws) {
      if (candidates.byPid.has(raw.pid) || raw.pid === this.selfPid || this.terminator.isTerminating(raw.pid)) continue;
      // The wrappers that started strayps: ending the agent's session must not end strayps
      if (selfAncestors.has(raw.pid)) continue;
      // A held process stays in view until it is continued or gone, wherever it is in the tree now:
      // a held browser whose MCP server was ended moved to PID 1, left the list and the set of held
      // processes, and stayed stopped for good (review, 20.11.2026)
      if (this.pauseController.stillHeld(raw, times, heldAfterList(raw.pid))) {
        const held: Candidate = { raw, category: this.tracked.get(raw.pid)?.category ?? 'child' };
        candidates.list.push(held);
        candidates.byPid.set(raw.pid, held);
        continue;
      }
      if (!agentAbove(raw.pid)) continue;
      // Without a known age a tool call cannot be told from a server
      if (raw.etime === undefined || parseElapsedTime(raw.etime).elapsedSec < CHILD_MIN_AGE_SEC) continue;
      const text = `${raw.name} ${raw.cmd ?? ''}`.toLowerCase();
      if (IGNORED_SYSTEM_PATTERNS.some((pattern) => text.includes(pattern))) continue;
      // A shell, npm or package launcher with a process under it only wraps that process
      if (
        tree.hasChildren(raw.pid) &&
        (programNames(raw).some((name) => LAUNCHER_NAMES.has(name)) || isPackageLauncherProcess(raw))
      ) {
        continue;
      }
      const child: Candidate = { raw, category: 'child' };
      candidates.list.push(child);
      candidates.byPid.set(raw.pid, child);
    }
  }

  /**
   * Resolves the unlisted launcher wrappers sitting directly above each listed process so their
   * physical footprint can be measured in the same pass. Inside a monitored agent's subtree, all
   * contiguous unlisted launchers up to the parent listed process count; outside one (terminal,
   * editor, detached), only launchers up to the highest package launcher count — never the user's
   * interactive shell (`zsh`, `bash`, `login`).
   */
  private collectWrappers(
    tree: ProcessTree,
    candidates: Candidates,
    selfAncestors: Set<number>,
  ): { rawByPid: Map<number, RawProcessInfo[]>; wrapperPids: Set<number> } {
    const rawByPid = new Map<number, RawProcessInfo[]>();
    const wrapperPids = new Set<number>();

    const isEligibleWrapper = (raw: RawProcessInfo): boolean => {
      if (raw.pid === this.selfPid || selfAncestors.has(raw.pid)) return false;
      if (candidates.byPid.has(raw.pid) || this.terminator.isTerminating(raw.pid)) return false;
      if (isAppOrTerminal(raw)) return false;
      const text = `${raw.name} ${raw.cmd ?? ''}`.toLowerCase();
      if (IGNORED_SYSTEM_PATTERNS.some((pattern) => text.includes(pattern))) return false;
      return (
        programNames(raw).some((name) => LAUNCHER_NAMES.has(name)) ||
        isPackageLauncherProcess(raw)
      );
    };

    const hasAgentAtOrAbove = (pid: number): boolean => {
      for (const cur of tree.selfAndAncestors(pid)) {
        if (cur === this.selfPid) return false;
        const raw = tree.get(cur);
        if (raw && isAppOrTerminal(raw)) return false;
        if (candidates.byPid.get(cur)?.category === 'agent') return true;
      }
      return false;
    };

    for (const candidate of candidates.list) {
      const chain: RawProcessInfo[] = [];
      const seen = new Set<number>([candidate.raw.pid]);
      let stoppedAt: number | undefined;
      for (const cur of tree.ancestors(candidate.raw.pid)) {
        if (seen.has(cur)) break;
        seen.add(cur);
        const above = tree.get(cur);
        if (!above || !isEligibleWrapper(above)) {
          stoppedAt = cur;
          break;
        }
        chain.push(above);
      }
      if (chain.length === 0) continue;

      let chosen: RawProcessInfo[];
      if (stoppedAt !== undefined && candidates.byPid.has(stoppedAt) && hasAgentAtOrAbove(stoppedAt)) {
        chosen = chain;
      } else {
        let highestPkgIdx = -1;
        for (let i = 0; i < chain.length; i++) {
          if (isPackageLauncherProcess(chain[i])) highestPkgIdx = i;
        }
        if (highestPkgIdx === -1) continue;
        chosen = chain.slice(0, highestPkgIdx + 1);
      }
      rawByPid.set(candidate.raw.pid, chosen);
      for (const wrapper of chosen) wrapperPids.add(wrapper.pid);
    }
    return { rawByPid, wrapperPids };
  }

  private formatWrappers(
    rawByPid: Map<number, RawProcessInfo[]>,
    now: number,
  ): { wrappersByPid: Map<number, ProcessWrapper[]>; activeWrapperPids: Set<number> } {
    const formattedByWrapperPid = new Map<number, ProcessWrapper>();
    const wrappersByPid = new Map<number, ProcessWrapper[]>();
    const activeWrapperPids = new Set<number>();
    for (const [procPid, raws] of rawByPid) {
      const list: ProcessWrapper[] = [];
      for (const raw of raws) {
        // Re-check after async cwd/memory awaits: a wrapper killed while transitioning from listed
        // must not appear in `wrappers` labeled as not signalled or keep its cached footprint
        if (this.terminator.isTerminating(raw.pid)) continue;
        let formatted = formattedByWrapperPid.get(raw.pid);
        if (!formatted) {
          const { memoryMb, memorySource } = this.activity.measureWrapperMemory(raw, now);
          formatted = {
            pid: raw.pid,
            cmd: formatReadableCmd(raw.name, raw.cmd ?? raw.name, { isAgent: false }),
            memoryMb,
            memorySource,
          };
          formattedByWrapperPid.set(raw.pid, formatted);
        }
        activeWrapperPids.add(raw.pid);
        list.push(formatted);
      }
      if (list.length > 0) wrappersByPid.set(procPid, list);
    }
    return { wrappersByPid, activeWrapperPids };
  }

  /**
   * Descendants of every listed process, for "did it start a process?". strayps's own subtree is
   * left out: its ps calls would make the agent that started it look busy forever.
   */
  private descendantsOf(tree: ProcessTree, listed: Map<number, Candidate>): Map<number, number[]> {
    const descendantsOf = new Map<number, number[]>();
    for (const r of tree.raws) {
      if (r.pid === this.selfPid) continue;
      const chain = tree.ancestors(r.pid);
      if (chain.includes(this.selfPid)) continue;
      for (const ancestor of chain) {
        if (!listed.has(ancestor)) continue;
        const list = descendantsOf.get(ancestor);
        if (list) list.push(r.pid);
        else descendantsOf.set(ancestor, [r.pid]);
      }
    }
    return descendantsOf;
  }

  /**
   * The working directory of each listed process for this scan. While the lookup gives no answer
   * (lsof timed out or still runs), a process listed before keeps the directory read last, unless
   * its PID went to a new process: "this repo", pause and stale stay as they were. A process seen
   * first then has none read (`unreadableCwds`), which is not the same as having none: its agent's
   * kill plan leaves it out (safety review, maintainer decision 07.12.2026).
   */
  private placeCwds(list: Candidate[], lookup: CwdLookup): { cwdMap: Map<number, string>; unreadableCwds: Set<number> } {
    const cwdMap = new Map<number, string>();
    const unreadableCwds = new Set<number>();
    const read = new Map<number, string | undefined>();
    for (const { raw } of list) {
      let cwd = raw.cwd ?? lookup.cwds.get(raw.pid);
      if (cwd === undefined && lookup.failed) {
        const previous = this.tracked.get(raw.pid);
        if (!previous || isReusedPid(raw, previous) || !this.readCwds.has(raw.pid)) {
          unreadableCwds.add(raw.pid);
          continue;
        }
        cwd = this.readCwds.get(raw.pid);
      }
      read.set(raw.pid, cwd);
      if (cwd !== undefined) cwdMap.set(raw.pid, cwd);
    }
    this.readCwds = read;
    return { cwdMap, unreadableCwds };
  }

  private isInsideRoot(cwd: string | undefined): boolean {
    if (this.rootDir === null) return false;
    if (typeof cwd !== 'string' || cwd.length === 0) return false;
    const resolved = path.resolve(cwd);
    return resolved === this.rootDir || resolved.startsWith(this.rootDir + path.sep);
  }

  /** The current repository (real path), or null when strayps runs machine-wide. */
  public getRootDir(): string | null {
    return this.rootDir;
  }

  /** One listed process as this scan sees it: measured, placed, classified, and whether pause holds it. */
  private observe({ raw, category, detectedBy }: Candidate, scan: ScanContext): MonitoredProcess {
    const { now, listedAt, tree, selfAncestors } = scan;
    const activity = this.activity.measure(raw, this.tracked.get(raw.pid), now, scan.descendantsOf.get(raw.pid) ?? []);
    const { silenceSec } = activity;
    const { elapsedSec, formattedUptime } = raw.etime
      ? parseElapsedTime(raw.etime)
      : { elapsedSec: silenceSec, formattedUptime: `${silenceSec}s` };

    const rawCwd = raw.cwd ?? scan.cwdMap.get(raw.pid);
    const cwdUnreadable = scan.unreadableCwds.has(raw.pid);
    const homeDir = scan.homeDir;
    // Only the home directory and what is inside it: /Users/uj-backup is not ~-backup
    const displayCwd = rawCwd
      ? homeDir.length > 1 && (rawCwd === homeDir || rawCwd.startsWith(`${homeDir}/`))
        ? `~${rawCwd.slice(homeDir.length)}`
        : rawCwd
      : undefined;

    const hasRepoAncestor = (pid: number): boolean => tree.ancestors(pid).some((cur) => scan.repoPids.has(cur));
    // A tool process started by an agent of the watched repo belongs to that session,
    // wherever its own working directory is (many MCP servers run in "/" or their install dir).
    const belongsToWatchedRepo = this.isInsideRoot(rawCwd) || hasRepoAncestor(raw.pid);

    // Behind a launcher that lost its parent it is as detached as that launcher
    const via = orphanedVia(raw, tree, (pid) => scan.candidateByPid.get(pid)?.category);
    const host = via ? 'detached' : detectHost(raw, tree);

    // Check whether this process (or its parent wrapper) has a living parent agent.
    // An orphan has lost its real parent even though PID 1 or `systemd --user`, which adopted it, is
    // alive in the process table (Linux verification, 07.12.2026).
    const parent = raw.ppid ? tree.get(raw.ppid) : undefined;
    const adoptedBySubreaper = Boolean(parent && isSystemdUser(parent));
    const grandparent = raw.ppid ? tree.parentOf(raw.ppid) : undefined;
    const lostParent = via !== undefined || lostItsParent(raw, adoptedBySubreaper);
    const orphan = this.knownOrphan(raw, lostParent, activity, listedAt);
    const hasLiveParentChain = Boolean(
      !lostParent &&
        raw.ppid &&
        tree.has(raw.ppid) &&
        (!grandparent || grandparent === 1 || tree.has(grandparent)),
    );

    // Pause holds the agents of this repository and what they started, nothing else:
    // not a dev server from the user's terminal, not an editor, not another session, and never
    // the agent that started strayps itself (holding it freezes whatever owns strayps's terminal
    // or pipe and leaves no way to resume).
    const agentPid = tree.ancestors(raw.pid).find((cur) => scan.candidateByPid.get(cur)?.category === 'agent');
    const pauseTarget =
      belongsToWatchedRepo &&
      !selfAncestors.has(raw.pid) &&
      (category === 'agent' ||
        (agentPid !== undefined &&
          (scan.repoPids.has(agentPid) || hasRepoAncestor(agentPid)) &&
          !selfAncestors.has(agentPid) &&
          !hostOnTheWay(tree, raw.pid, agentPid) &&
          !this.terminator.endingAbove(tree, raw.pid, agentPid)));
    const paused = this.pauseController.stillHeld(raw, scan, scan.heldAfterList(raw.pid));
    const parentAgent = agentPid !== undefined ? scan.observedByPid.get(agentPid) : undefined;

    const { status, reason, staleUnknown } = classifyStatus(
      {
        pid: raw.pid,
        ppid: raw.ppid,
        pgid: raw.pgid,
        name: raw.name,
        cmd: raw.cmd,
        category,
        detectedBy,
        cwd: rawCwd,
        cwdUnreadable,
        displayCwd,
        belongsToWatchedRepo,
        host,
        hasLiveParentChain,
        adoptedBySubreaper,
        orphanedVia: via,
        sinceOrphaned: orphan && {
          sec: Math.floor((listedAt - orphan.at) / 1000),
          seenBefore: orphan.seenBefore,
          usedCpuSec:
            activity.cpuTimeSec === undefined || orphan.cpuTimeSec === undefined
              ? undefined
              : activity.cpuTimeSec - orphan.cpuTimeSec,
          startedProcess: activity.lastNewChildAt !== orphan.lastNewChildAt,
        },
        wasStale: activity.existing?.status === 'STALE',
        elapsedSec,
        formattedUptime,
        hasCpuActivity: activity.hasCpuActivity,
        cpuTimeSec: activity.cpuTimeSec,
        usedInWindowSec: activity.usedInWindowSec,
        sinceNewChildMs: activity.lastNewChildAt === undefined ? undefined : now - activity.lastNewChildAt,
        silenceSec,
        paused,
        parentAgentStatus: parentAgent?.status,
        parentAgentStaleUnknown: parentAgent?.staleUnknown,
      },
      {
        staleSessionSec: this.staleSessionSec,
        staleQuietSec: this.staleQuietSec,
        mcpSilenceTimeoutSec: this.mcpSilenceTimeoutSec,
        agentActive: this.agentActive,
      },
    );

    return {
      pid: raw.pid,
      ppid: raw.ppid,
      name: raw.name,
      cmd: formatReadableCmd(raw.name, raw.cmd ?? raw.name, { isAgent: category === 'agent' }),
      cwd: displayCwd,
      ...(cwdUnreadable ? { cwdUnreadable: true } : {}),
      category,
      cpu: activity.cpu,
      memory: activity.memory,
      memoryMb: activity.memoryMb,
      memorySource: activity.memorySource,
      uptime: formattedUptime,
      elapsedSec,
      startedAt: listedAt - elapsedSec * 1000,
      firstSeenAt: activity.existing?.firstSeenAt ?? now,
      lastActiveAt: activity.lastActiveAt,
      cpuTimeSec: activity.cpuTimeSec,
      silenceSec,
      status,
      reason,
      ...(staleUnknown ? { staleUnknown } : {}),
      inWatchedRepo: belongsToWatchedRepo,
      pauseTarget,
      paused,
      host,
      ...(category === 'agent' ? { detectedBy: detectedBy ?? 'name' } : {}),
      agentPid,
      ...(scan.wrappersByPid.has(raw.pid) ? { wrappers: scan.wrappersByPid.get(raw.pid) } : {}),
    };
  }

  /**
   * What is known of a process without its parent, from the first scan that listed it that way. Judged
   * by its age alone, a server was FROZEN, with a critical alert, when a scan fell between the exit of
   * its agent and its own a moment later (safety review, 24.12.2026); so the 45 s count from that scan
   * for whatever the last one had in its table. The table, not only the list: an `npm exec` wrapper is
   * listed only once the server below it has ended, which it outlives by 15 to 45 ms (measured). The
   * record stays while the PID is the same process: a parent that is gone does not come back, and a
   * table that missed the launcher once made the orphan news again.
   */
  private knownOrphan(
    raw: RawProcessInfo,
    lostParent: boolean,
    { existing, cpuTimeSec, lastNewChildAt }: MeasuredActivity,
    listedAt: number,
  ): KnownOrphan | undefined {
    const seenBefore = this.tracked.has(raw.pid) ? existing !== undefined : this.lastScan.tree.has(raw.pid);
    // A new process under the PID of an orphan was never reported, and has its own 45 s
    if (!seenBefore) this.orphans.delete(raw.pid);
    if (!lostParent) return undefined;
    const known = this.orphans.get(raw.pid);
    if (known) return known;
    const orphan: KnownOrphan = { at: listedAt, seenBefore, cpuTimeSec, lastNewChildAt, reported: false };
    this.orphans.set(raw.pid, orphan);
    return orphan;
  }

  /**
   * Tells the front ends when a process turns STALE or FROZEN, and when it no longer is. An orphan is
   * told once: its parent does not come back, but each time it used a little CPU time it left FROZEN
   * for one scan and was a new critical alert in the next (140 in 23 minutes, simulated on
   * 23.12.2026). A session that was in use and is left alone again is news, and so is a process
   * known as STALE that lost its parent.
   */
  private reportStatusChange(monitored: MonitoredProcess): void {
    const { pid, status } = monitored;
    if (status === 'FROZEN' || status === 'STALE') {
      const orphan = this.orphans.get(pid);
      const isNews = !orphan?.reported && (status === 'FROZEN' || !this.alertedPids.has(pid));
      this.alertedPids.add(pid);
      if (orphan && status === 'FROZEN') orphan.reported = true;
      if (isNews) this.emit('process-frozen', monitored);
    } else if (this.alertedPids.delete(pid)) {
      this.emit('process-recovered', monitored);
    }
  }

  /**
   * Drops the history of what this scan no longer lists, and the holds of what is gone. A hold is
   * forgotten only when its process is gone (or `stillHeld` found its PID on a younger process),
   * never because a table does not list it: a table read wrong forgot every hold, and the agents
   * stayed stopped for good (audit 2.A, 30.11.2026). A process still alive is listed as held again
   * by the next table that has it (`addWhatAgentsStarted`).
   */
  private forgetWhatIsGone(
    seenPids: Set<number>,
    activeWrapperPids: ReadonlySet<number>,
    tree: ProcessTree,
    heldAfterList: (pid: number) => boolean,
  ): void {
    const gone = (pid: number): boolean => !heldAfterList(pid) && !this.processAlive(pid);
    for (const pid of Array.from(this.tracked.keys())) {
      if (!seenPids.has(pid)) {
        this.tracked.delete(pid);
        if (gone(pid)) this.pauseController.forgetHold(pid);
        this.alertedPids.delete(pid);
        this.orphans.delete(pid);
        this.activity.forget(pid, { keepFootprint: activeWrapperPids.has(pid) });
      }
    }
    this.pauseController.forgetGoneHolds(tree, gone);
  }

  public getProcesses(): MonitoredProcess[] {
    const rank = (s: ProcessHealthStatus): number => {
      if (s === 'FROZEN') return 0;
      if (s === 'STALE') return 1;
      if (s === 'ACTIVE') return 2;
      if (s === 'STANDBY') return 3;
      return 4;
    };

    return Array.from(this.tracked.values()).sort((a, b) => {
      const rDiff = rank(a.status) - rank(b.status);
      if (rDiff !== 0) return rDiff;
      return b.memoryMb - a.memoryMb;
    });
  }

  public getFrozenProcesses(): MonitoredProcess[] {
    return this.getProcesses().filter((p) => p.status === 'FROZEN' || p.status === 'STALE');
  }

  public isTracked(pid: number): boolean {
    return this.tracked.has(pid);
  }

  /** True for a process strayps runs under, as of the last scan: the wrappers, the shell, an agent. */
  public startedStrayps(pid: number): boolean {
    return this.lastSelfAncestors.has(pid);
  }

  /**
   * Parent PID as of the last scan, for every process, listed or not. A walk up the tree over the
   * list alone stops at the first shell or npx in between.
   */
  public parentOf(pid: number): number | undefined {
    return this.lastScan.tree.parentOf(pid);
  }

  /**
   * True when `pid` has a currently monitored descendant outside `allowedPids`, according to the
   * last finished scan's process tree. Keeps wrappers shared with excluded processes out of a kill
   * plan's wrapper list.
   */
  public hasOtherTrackedDescendant(pid: number, allowedPids: ReadonlySet<number>): boolean {
    for (const desc of this.lastScan.tree.below([pid])) {
      if (this.tracked.has(desc.pid) && !allowedPids.has(desc.pid)) return true;
    }
    return false;
  }

  /**
   * Terminates one monitored process: SIGTERM first, SIGKILL if it is still alive after the
   * grace period. Only PIDs from the current process list can be terminated — this is never
   * a general-purpose kill for arbitrary PIDs.
   */
  public killProcess(pid: number, signal: NodeJS.Signals = 'SIGTERM'): boolean {
    // Never strayps, nor an agent it runs under: ending that ends the session strayps runs in
    // (maintainer decision, 29.11.2026; pause has refused it since 22.11.2026)
    if (pid === this.selfPid || this.lastSelfAncestors.has(pid)) return false;
    // A helper of strayps' own scan has this PID now, so the listed process is gone. The age check
    // refuses that too, but only where ps answers (safety review N8, maintainer decision 07.12.2026)
    if (this.isScanHelper(pid)) return false;
    if (this.scanFailed) return false;
    const proc = this.tracked.get(pid);
    if (!proc) return false;
    return this.terminator.terminate(proc, signal, () => {
      this.pauseController.continueIfHeld(pid);
      this.tracked.delete(pid);
      this.alertedPids.delete(pid);
      this.orphans.delete(pid);
      // Out of `tracked`, the pruning after a scan never reaches these again: a new process under
      // this PID would inherit their history (external audit, 21.11.2026)
      this.activity.forget(pid);
    });
  }

  /** What `pause` would hold right now: the agents of the watched repository and what they started. */
  public getPauseTargets(): PauseTarget[] {
    return this.pauseController.getPauseTargets();
  }

  /** PIDs strayps is holding right now. */
  public getPausedPids(): number[] {
    return this.pauseController.getPausedPids();
  }

  /**
   * Holds the pause targets with SIGSTOP. Nothing is terminated and nothing is lost: `resume`
   * continues every process where it stopped. A long autonomous run is paid work; an emergency
   * brake must not throw it away.
   *
   * With `confirmed`, the targets a person was shown, each still the same process: the list can
   * change while the question is open (external audit, 21.11.2026). Of what changed, only what the
   * confirmed agents started in the meantime is held too, never a new agent (`alsoHeld`).
   */
  public pauseTargets(confirmed?: PauseTarget[]): PauseOutcome {
    return this.pauseController.pauseTargets(confirmed);
  }

  /** Continues every process strayps is holding (SIGCONT). */
  public resumePaused(): number[] {
    return this.pauseController.resumePaused();
  }
}
