import { formatReadableCmd, redactSecrets } from './command-line.js';
import { findMcpClient, hostOnTheWay, isAppOrTerminal, recognizeProcess } from './recognition.js';
import { parseElapsedTime } from './system.js';
import { ProcessTree } from './tree.js';
import type { MonitoredProcess, PauseOutcome, PauseTarget, ProcessCategory, RawProcessInfo } from './types.js';

/**
 * How often pause looks at the process table after it has held the agents. Each look can find a
 * process that a tool call forked after the look before; a held process forks nothing more.
 */
const PAUSE_LOOKS = 3;

/**
 * After this long, pause stops holding what it finds and only names it: the answer to the question
 * runs synchronously, and a slow `ps` would freeze the screen and delay signal handling.
 */
const PAUSE_LOOK_BUDGET_MS = 1500;

/** An unlisted process the agents of this repository run (see PauseTarget), and its agent. */
interface PauseExtra {
  raw: RawProcessInfo;
  elapsedSec?: number;
  startedAt?: number;
  agent: number;
}

/** When this scan read the process table, on the monotonic clock. */
export interface ListTimes {
  /** After `ps` answered: when it had read the ages at the latest. */
  listedAt: number;
  /** Before `ps` was started: when it read the ages at the earliest. */
  listStartedAt: number;
}

export interface PauseControllerDeps {
  rootDir: string | null;
  selfPid: number;
  processKiller: (pid: number, signal?: NodeJS.Signals) => boolean;
  processAges: (pids: number[]) => Map<number, number>;
  processTree: () => RawProcessInfo[] | undefined;
  monotonicNow: () => number;
  getTracked: () => ReadonlyMap<number, MonitoredProcess>;
  getProcesses: () => MonitoredProcess[];
  getLastScan: () => { at: number; tree: ProcessTree };
  getLastSelfAncestors: () => ReadonlySet<number>;
  getAgentNames: () => ReadonlySet<string>;
  /** True while the PID is a helper program strayps runs for a scan (ps, lsof, footprint). */
  isScanHelper: (pid: number) => boolean;
  isTerminating: (pid: number) => boolean;
  endingAbove: (tree: ProcessTree, pid: number, agent: number | undefined) => boolean;
  onHeldPidContinued: (event: { pid: number; name: string }) => void;
  onProcessesPaused: (pids: number[]) => void;
  onProcessesResumed: (pids: number[]) => void;
}

/**
 * Owns the emergency-brake (SIGSTOP/SIGCONT) state: candidate selection, confirmed holds,
 * follow-up table looks for newly forked tool calls, PID-reuse reconciliation (H1), and the
 * `process.on('exit')` safety hook.
 */
export class PauseController {
  private readonly deps: PauseControllerDeps;
  private readonly paused: Set<number> = new Set();
  /** For each held PID: its age and the monotonic time when it was measured, to tell a reused PID. */
  private readonly heldSince: Map<number, { elapsedSec: number; at: number }> = new Map();
  /**
   * Held PIDs whose age `ps` did not give right before SIGSTOP, with the monotonic time of the hold:
   * the PID may have named another process by then (safety review H1, 06.12.2026).
   */
  private readonly heldUnchecked: Map<number, number> = new Map();
  /** Counts every SIGSTOP; per held PID the count at its hold, to tell holds newer than a scan's list. */
  private holdCount = 0;
  private readonly holdNumber: Map<number, number> = new Map();
  /** Unlisted processes the agents of this repository run, as of the last scan (see PauseTarget). */
  private pauseExtras: Map<number, PauseExtra> = new Map();
  private exitHookInstalled = false;
  private readonly continueOnExit = (): void => {
    this.resumePaused();
  };

  constructor(deps: PauseControllerDeps) {
    this.deps = deps;
  }

  /**
   * Captures the hold counter before a scan reads the process table. Returns a predicate that is
   * true for PIDs held after that point (while the scan waited for lsof or footprint).
   */
  public markListStart(): (pid: number) => boolean {
    // pause can answer while this scan waits for lsof or footprint, and hold processes this list
    // does not have yet: they must not be forgotten when the scan goes on (safety review, 22.11.2026)
    const holdsBeforeList = this.holdCount;
    return (pid: number): boolean => (this.holdNumber.get(pid) ?? 0) > holdsBeforeList;
  }

  /** PIDs strayps is holding right now. */
  public getPausedPids(): number[] {
    return Array.from(this.paused);
  }

  /** What `pause` would hold right now: the agents of the watched repository and what they started. */
  public getPauseTargets(): PauseTarget[] {
    return this.pauseCandidates()
      .filter((candidate) => !candidate.belowEnding)
      .map((candidate) => candidate.target);
  }

  /**
   * Refreshes the unlisted processes the agents of this repository run, as of the finished scan.
   */
  public refreshUnlistedTargets(tree: ProcessTree, selfAncestors: ReadonlySet<number>, listedAt: number): void {
    this.pauseExtras = this.unlistedPauseTargets(tree, selfAncestors, listedAt);
  }

  /** Continues a held process when `killProcess` sends it a termination signal, and forgets its hold. */
  public continueIfHeld(pid: number): void {
    // A held process only acts on SIGTERM once it runs again
    if (this.paused.has(pid)) this.deps.processKiller(pid, 'SIGCONT');
    this.forgetHold(pid);
  }

  /** Drops holds for PIDs that never made it into the list and are gone now. */
  public forgetGoneHolds(tree: ProcessTree, isGone: (pid: number) => boolean): void {
    // Held PIDs that never made it into the list and are gone now
    for (const pid of Array.from(this.paused)) {
      if (!tree.has(pid) && isGone(pid)) this.forgetHold(pid);
    }
  }

  /** Forgets that a PID is held; the caller continues it, or knows that it is gone. */
  public forgetHold(pid: number): void {
    this.paused.delete(pid);
    this.heldSince.delete(pid);
    this.heldUnchecked.delete(pid);
    this.holdNumber.delete(pid);
  }

  /** True when this PID is held and still names the process that was held. */
  public stillHeld(raw: RawProcessInfo, { listedAt, listStartedAt }: ListTimes, heldAfterList = false): boolean {
    if (!this.paused.has(raw.pid)) return false;
    // held after this list was read: `raw` may be the process that had the PID before
    if (heldAfterList) return true;
    const since = this.heldSince.get(raw.pid);
    if (since && raw.etime !== undefined) {
      const expected = since.elapsedSec + Math.max(0, listedAt - since.at) / 1000;
      const age = parseElapsedTime(raw.etime).elapsedSec;
      if (age + 2 < expected) {
        // The held process is gone and the PID names another one
        const heldAt = this.heldUnchecked.get(raw.pid);
        this.forgetHold(raw.pid);
        // Held without an age check, the SIGSTOP went to whatever had the PID then. A process that
        // already ran at the hold had the PID then, so it is the one stopped: forgotten without a
        // SIGCONT, it stayed stopped for good (safety review H1, maintainer decision 06.12.2026).
        // One that started after the hold was never stopped by strayps and is left alone; within
        // the 2 s of etime rounding it is continued, since a stop left in place costs more than a
        // SIGCONT to a running process. Measured from before ps ran: ps read the age at some point
        // after that, and a slow ps (a loaded machine, where ps also gave no ages) made the process
        // look born after the hold and left it stopped (safety review of H1, 06.12.2026)
        if (heldAt !== undefined && age + 2 >= Math.max(0, listStartedAt - heldAt) / 1000) {
          // Logged only when sent; the name is argv[0] where ps gave no comm, chosen by the process
          if (this.deps.processKiller(raw.pid, 'SIGCONT')) {
            this.deps.onHeldPidContinued({ pid: raw.pid, name: redactSecrets(raw.name) });
          }
        }
        return false;
      }
    }
    return true;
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
    // Listed in both: the time strayps first saw it, exact. Otherwise the start time, which is
    // known to a second from `etime`, so within 2 s
    const same = (a: PauseTarget, b: PauseTarget): boolean => {
      if (a.pid !== b.pid) return false;
      if (a.firstSeenAt !== undefined && b.firstSeenAt !== undefined) return a.firstSeenAt === b.firstSeenAt;
      if (a.startedAt === undefined || b.startedAt === undefined) return a.startedAt === b.startedAt;
      return Math.abs(a.startedAt - b.startedAt) <= 2000;
    };
    const candidates = this.pauseCandidates();
    let targets = candidates.filter((c) => !c.belowEnding).map((c) => c.target);
    const spared = candidates.filter((c) => c.belowEnding).map((c) => c.target);
    let gone: number[] = [];
    let notAsked: number[] = [];
    if (confirmed) {
      for (const target of targets) if (!confirmed.some((c) => same(c, target))) notAsked.push(target.pid);
      // below a process ended since the question: named as such, not as gone
      for (const c of confirmed) {
        if (!targets.some((target) => same(c, target)) && !spared.some((s) => same(c, s))) gone.push(c.pid);
      }
      targets = targets.filter((target) => confirmed.some((c) => same(c, target)));
    }
    // The list is up to one scan old. A process held under a reused PID would look new to the next
    // scan, drop out of what strayps holds and stay stopped: its age now must fit
    const ages = this.deps.processAges(targets.map((t) => t.pid));
    const held: number[] = [];
    const heldAgents = new Set<number>();
    let notHeld: number[] = [];
    const lastScanAt = this.deps.getLastScan().at;
    // The agents first, so they start nothing new while what they run is held
    targets.sort((a, b) => Number(b.category === 'agent') - Number(a.category === 'agent'));
    for (const target of targets) {
      // the age and monotonic time of the scan that saw it, so the next scans compare like with like
      const at =
        target.startedAt !== undefined && target.elapsedSec !== undefined
          ? target.startedAt + target.elapsedSec * 1000
          : lastScanAt;
      if (this.youngerThanExpected(ages.get(target.pid), target.elapsedSec, at)) {
        gone.push(target.pid);
        continue;
      }
      if (this.hold(target.pid, target.elapsedSec, at, ages.has(target.pid))) {
        held.push(target.pid);
        if (target.category === 'agent') heldAgents.add(target.pid);
      } else {
        notHeld.push(target.pid);
      }
    }
    // An agent at work starts its next tool call while the person reads the question; held only
    // as far as the question went, the agent stopped and the call ran on (maintainer decision,
    // 22.11.2026). The agents are stopped now and start nothing more.
    const { alsoHeld, missed, belowEnding: sparedNow, refused, alive } = this.holdWhatTheyStarted(heldAgents);
    held.push(...alsoHeld);
    // A failed SIGSTOP is named: as gone when the new look no longer finds the process, else as
    // not held; a PID the question showed for another process counts as gone already. Each PID is
    // named once (safety review, 30.11.2026). A process being ended never gets here: neither the
    // targets nor the looks offer it
    notHeld = Array.from(new Set([...notHeld, ...refused])).filter((pid) => !held.includes(pid) && !gone.includes(pid));
    gone.push(...notHeld.filter((pid) => alive !== undefined && !alive.has(pid) && !gone.includes(pid)));
    notHeld = notHeld.filter((pid) => alive === undefined || alive.has(pid));
    // A PID held now is neither "not held" nor "keeps running"; one the last look missed has ended
    gone = gone.filter((pid) => !alsoHeld.includes(pid));
    notAsked = Array.from(new Set([...notAsked, ...missed])).filter(
      (pid) => !held.includes(pid) && !notHeld.includes(pid) && (alive === undefined || alive.has(pid)),
    );
    // in the order of the tree, parents first; what only the last scan knew after that
    const belowEnding = Array.from(new Set([...sparedNow, ...spared.map((t) => t.pid)])).filter(
      (pid) => !held.includes(pid) && (alive === undefined || alive.has(pid)),
    );
    // Being ended, or below a process being ended, is not "had exited": each is named once, or not
    // at all when the person ended it (safety review, 22.11.2026)
    gone = gone.filter((pid) => !belowEnding.includes(pid) && !this.deps.isTerminating(pid));
    if (held.length > 0) this.deps.onProcessesPaused(held);
    // What the question showed is not "started by the agents after it", also when a look held it
    const shown = new Set(targets.map((target) => target.pid));
    return { pids: held, gone, notAsked, alsoHeld: alsoHeld.filter((pid) => !shown.has(pid)), belowEnding, notHeld };
  }

  /**
   * SIGSTOP for one process, remembered with its age at `at` (monotonic clock) to tell a reused PID
   * later. Never strayps, the processes that started it, a helper program it runs for a scan, or a
   * process inside its SIGTERM grace period: every SIGSTOP goes through here, so these refusals hold
   * whatever offered the process.
   * `ageChecked`: `ps` read the PID's age right before, and it fit `elapsedSec`.
   */
  public hold(pid: number, elapsedSec: number | undefined, at: number, ageChecked: boolean): boolean {
    // Without a current repository pause holds nothing: there is no session it could be meant for
    if (this.deps.rootDir === null) return false;
    if (pid === this.deps.selfPid || this.deps.getLastSelfAncestors().has(pid) || this.deps.isTerminating(pid)) {
      return false;
    }
    // A helper of a scan (ps, lsof, footprint) can have a PID the last list showed for a process
    // that has ended since: without an age from ps, nothing else tells them apart. Held, it never
    // answers, and the scan waits for it until resume or exit (safety review of H1, 06.12.2026)
    if (this.deps.isScanHelper(pid)) return false;
    if (!this.deps.processKiller(pid, 'SIGSTOP')) return false;
    this.paused.add(pid);
    this.holdCount += 1;
    this.holdNumber.set(pid, this.holdCount);
    if (elapsedSec !== undefined) this.heldSince.set(pid, { elapsedSec, at });
    else this.heldSince.delete(pid);
    if (ageChecked) this.heldUnchecked.delete(pid);
    else this.heldUnchecked.set(pid, this.deps.monotonicNow());
    const listed = this.deps.getTracked().get(pid);
    if (listed) listed.paused = true;
    // Whatever ends strayps from now on (a crash, process.exit, an uncaught exception, the normal
    // shutdown) must continue what it holds: a stopped agent stays stopped forever. Only SIGKILL
    // skips this, and nothing can run then.
    if (!this.exitHookInstalled) {
      process.on('exit', this.continueOnExit);
      this.exitHookInstalled = true;
    }
    return true;
  }

  /** Continues every process strayps is holding (SIGCONT). */
  public resumePaused(): number[] {
    const tracked = this.deps.getTracked();
    const resumed: number[] = [];
    for (const pid of Array.from(this.paused)) {
      this.forgetHold(pid);
      const proc = tracked.get(pid);
      if (proc) proc.paused = false;
      if (this.deps.processKiller(pid, 'SIGCONT')) resumed.push(pid);
    }
    if (this.exitHookInstalled) {
      process.off('exit', this.continueOnExit);
      this.exitHookInstalled = false;
    }
    if (resumed.length > 0) this.deps.onProcessesResumed(resumed);
    return resumed;
  }

  /**
   * The pause targets of the last scan, each marked when a process being ended lies above it now:
   * a kill can come after the scan, and pause must leave its subtree alone at once.
   */
  private pauseCandidates(): Array<{ target: PauseTarget; belowEnding: boolean }> {
    const tree = this.deps.getLastScan().tree;
    // Each from the scan that saw it: a scan in flight already moved lastScanAt, not the list
    // (safety review, 21.11.2026: the brake held nothing)
    const listed = this.deps
      .getProcesses()
      .filter((proc) => proc.pauseTarget && !proc.paused)
      .map((proc) => ({
        target: {
          pid: proc.pid,
          cmd: proc.cmd,
          category: proc.category,
          cwd: proc.cwd,
          listed: true,
          firstSeenAt: proc.firstSeenAt,
          startedAt: proc.startedAt,
          elapsedSec: proc.elapsedSec,
        },
        // an agent is always its own: it is asked about, whatever runs above it
        belowEnding: proc.category !== 'agent' && this.deps.endingAbove(tree, proc.pid, proc.agentPid),
      }));
    const unlisted = Array.from(this.pauseExtras.values())
      .filter(({ raw }) => !this.paused.has(raw.pid))
      .map(({ raw, elapsedSec, startedAt, agent }) => ({
        target: {
          pid: raw.pid,
          cmd: formatReadableCmd(raw.name, raw.cmd ?? raw.name, { isAgent: false }),
          category: 'child' as const,
          listed: false,
          startedAt,
          elapsedSec,
        },
        belowEnding: this.deps.endingAbove(tree, raw.pid, agent),
      }));
    return [...listed, ...unlisted];
  }

  /**
   * What the agents of this repository run beyond the list: pause holds that too. Never strayps,
   * its wrappers or what it runs: holding those would stop the brake itself.
   */
  private unlistedPauseTargets(
    tree: ProcessTree,
    selfAncestors: ReadonlySet<number>,
    listedAt: number,
  ): Map<number, PauseExtra> {
    const tracked = this.deps.getTracked();
    const extras = new Map<number, PauseExtra>();
    for (const raw of tree.raws) {
      if (tracked.has(raw.pid) || raw.pid === this.deps.selfPid || selfAncestors.has(raw.pid)) continue;
      // Ended a moment ago: no scan lists it, so it looked like a call its agent made. Held, it could
      // not clean up, and the escalation ended it with SIGKILL while stopped (safety review, 22.11.2026)
      if (this.deps.isTerminating(raw.pid)) continue;
      for (const cur of tree.ancestors(raw.pid)) {
        if (cur === this.deps.selfPid) break;
        const ancestor = tracked.get(cur);
        if (ancestor?.category === 'agent') {
          if (ancestor.pauseTarget && !hostOnTheWay(tree, raw.pid, cur)) {
            const elapsedSec = raw.etime !== undefined ? parseElapsedTime(raw.etime).elapsedSec : undefined;
            extras.set(raw.pid, {
              raw,
              elapsedSec,
              startedAt: elapsedSec === undefined ? undefined : listedAt - elapsedSec * 1000,
              agent: cur,
            });
          }
          break;
        }
      }
    }
    return extras;
  }

  /**
   * True when `ps` reads the PID as younger than the process seen `elapsedSec` old at `at`
   * (monotonic clock) must be by now: the PID names another process. The same test as `stillHeld`,
   * so that nothing is held that the next scan would take for another process, forget, and leave
   * stopped.
   */
  private youngerThanExpected(age: number | undefined, elapsedSec: number | undefined, at: number): boolean {
    if (age === undefined || elapsedSec === undefined) return false;
    return age + 2 < elapsedSec + Math.max(0, this.deps.monotonicNow() - at) / 1000;
  }

  /**
   * Holds what the given agents (held just now) started and nothing holds yet, as a new look at the
   * process table shows it; when the table cannot be read, as the last scan saw it. Looks again
   * while a look held something: a tool call can fork between a look and its SIGSTOP. Out of looks
   * or time, one more look only names what still runs (`missed`), as it does with every new agent
   * below them. What runs below a process being ended is left to it (`belowEnding`). `alive` is
   * every PID of the last new look, undefined without one.
   */
  private holdWhatTheyStarted(agents: Set<number>): {
    alsoHeld: number[];
    missed: number[];
    belowEnding: number[];
    refused: number[];
    alive?: Set<number>;
  } {
    const alsoHeld: number[] = [];
    const missed = new Set<number>();
    const spared = new Set<number>();
    const refused = new Set<number>();
    let alive: Set<number> | undefined;
    if (agents.size === 0) return { alsoHeld, missed: [], belowEnding: [], refused: [] };
    const startedAt = this.deps.monotonicNow();
    const lastScan = this.deps.getLastScan();
    for (let look = 0; ; look++) {
      let fresh: RawProcessInfo[] | undefined;
      try {
        fresh = this.deps.processTree();
      } catch {
        fresh = undefined;
      }
      const tree = fresh ? new ProcessTree(fresh) : lastScan.tree;
      // the ages in `tree` are those of this moment, or of the last scan (monotonic clock)
      const at = fresh ? this.deps.monotonicNow() : lastScan.at;
      if (fresh) alive = new Set(fresh.map((raw) => raw.pid));
      const { found, asked, belowEnding } = this.startedBy(agents, tree);
      for (const raw of asked) missed.add(raw.pid);
      for (const raw of belowEnding) spared.add(raw.pid);
      if (look >= PAUSE_LOOKS || this.deps.monotonicNow() - startedAt > PAUSE_LOOK_BUDGET_MS) {
        for (const raw of found) missed.add(raw.pid);
        break;
      }
      const ages = this.deps.processAges(found.map((raw) => raw.pid));
      let heldNow = false;
      for (const raw of found) {
        const elapsedSec = raw.etime !== undefined ? parseElapsedTime(raw.etime).elapsedSec : undefined;
        if (this.youngerThanExpected(ages.get(raw.pid), elapsedSec, at)) continue;
        if (this.hold(raw.pid, elapsedSec, at, ages.has(raw.pid))) {
          alsoHeld.push(raw.pid);
          heldNow = true;
        } else {
          refused.add(raw.pid);
        }
      }
      // The last scan shows the same each time; a new look shows more only below what was just held
      if (!fresh || !heldNow) break;
    }
    // What refused SIGSTOP is not something to pause again: it is named as not held
    return {
      alsoHeld,
      missed: Array.from(missed).filter((pid) => !alsoHeld.includes(pid) && !refused.has(pid)),
      belowEnding: Array.from(spared).filter((pid) => !alsoHeld.includes(pid)),
      refused: Array.from(refused).filter((pid) => !alsoHeld.includes(pid)),
      alive,
    };
  }

  /**
   * What runs below the given agents in `tree`, parents first: `found` is what pause may hold and
   * does not hold yet. Never what a person has to be asked about first, nor anything below it: a
   * process recognized as an agent (by its name, the `agents` setting or the MCP server it
   * started), which is named in `asked`; an editor, desktop app or terminal; strayps itself and the
   * wrappers that started it. Nor a process being ended or what runs below it: that is named in
   * `belowEnding`.
   */
  private startedBy(
    agents: Set<number>,
    tree: ProcessTree,
  ): { found: RawProcessInfo[]; asked: RawProcessInfo[]; belowEnding: RawProcessInfo[] } {
    const selfChain = new Set<number>([
      this.deps.selfPid,
      ...tree.ancestors(this.deps.selfPid, this.deps.getLastScan().tree),
    ]);

    // Everything below the agents, breadth first: parents before what they run
    const below = tree.below(agents);

    const agentNames = this.deps.getAgentNames();
    const tracked = this.deps.getTracked();
    const categories = new Map<number, ProcessCategory | undefined>();
    const categoryOf = (pid: number): ProcessCategory | undefined => {
      if (!categories.has(pid)) {
        const raw = tree.get(pid);
        categories.set(pid, raw ? recognizeProcess(raw, agentNames)?.category : undefined);
      }
      return categories.get(pid);
    };
    // The client of an MCP server is an agent, whatever it is called (agent recognition, rule 3).
    // A client below the agents has its servers below them as well.
    const clients = new Set<number>();
    for (const raw of below) {
      if (categoryOf(raw.pid) !== 'mcp') continue;
      const client = findMcpClient(raw, tree, categoryOf);
      if (client !== undefined) clients.add(client);
    }
    const isAgent = (raw: RawProcessInfo): boolean =>
      tracked.get(raw.pid)?.category === 'agent' || categoryOf(raw.pid) === 'agent' || clients.has(raw.pid);

    // Again from the agents, without passing what has to be asked about
    const found: RawProcessInfo[] = [];
    const asked: RawProcessInfo[] = [];
    const belowEnding: RawProcessInfo[] = [];
    const reached = new Set<number>(agents);
    // processes being ended below the agents, and what runs below them
    const ending = new Set<number>();
    for (const raw of below) {
      const underEnding = ending.has(raw.ppid ?? -1);
      if ((!reached.has(raw.ppid ?? -1) && !underEnding) || selfChain.has(raw.pid)) continue;
      // an agent first: it is named, whatever program runs it. Not one being ended: it runs only
      // until it exits, and "type pause again" would offer nothing (safety review, 22.11.2026)
      if (isAgent(raw)) {
        if (this.deps.isTerminating(raw.pid)) ending.add(raw.pid);
        else asked.push(raw);
        continue;
      }
      if (isAppOrTerminal(raw)) continue;
      // left to the process being ended, which may wait for it (maintainer decision, 22.11.2026)
      if (underEnding || this.deps.isTerminating(raw.pid)) {
        ending.add(raw.pid);
        if (underEnding && !this.paused.has(raw.pid) && !this.deps.isTerminating(raw.pid)) belowEnding.push(raw);
        continue;
      }
      reached.add(raw.pid);
      if (!this.paused.has(raw.pid)) found.push(raw);
    }
    return { found, asked, belowEnding };
  }
}
