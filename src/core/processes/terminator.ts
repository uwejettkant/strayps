import type { ProcessTree } from './tree.js';
import type { MonitoredProcess, ProcessKilledEvent } from './types.js';

export interface ProcessTerminatorDeps {
  killGraceMs: number;
  processKiller: (pid: number, signal?: NodeJS.Signals) => boolean;
  processAlive: (pid: number) => boolean;
  processAge: (pid: number) => number | undefined | 'gone';
  monotonicNow: () => number;
  isScanFailed: () => boolean;
  /** True while the PID is a helper program strayps runs for a scan (see `isScanHelper` in system.ts). */
  isScanHelper: (pid: number) => boolean;
  markScanFailed: () => void;
  onProcessKilled: (event: ProcessKilledEvent) => void;
  onEscalationSkipped: (event: ProcessKilledEvent) => void;
}

/**
 * Manages graceful process termination: pre-signal age verification, SIGTERM delivery,
 * grace-period timers, guarded SIGKILL escalation, and shutdown settling.
 */
export class ProcessTerminator {
  private readonly deps: ProcessTerminatorDeps;
  /** PIDs that received SIGTERM and are inside their grace period. */
  private readonly terminating: Map<number, { timer: NodeJS.Timeout; process: MonitoredProcess; sentAt: number }> =
    new Map();

  constructor(deps: ProcessTerminatorDeps) {
    this.deps = deps;
  }

  /** True while `pid` has received SIGTERM and is inside its grace period. */
  public isTerminating(pid: number): boolean {
    return this.terminating.has(pid);
  }

  /** PIDs that got SIGTERM and are inside their grace period. */
  public getTerminatingPids(): number[] {
    return Array.from(this.terminating.keys());
  }

  /** How long a process gets after SIGTERM before SIGKILL, in milliseconds. */
  public getKillGraceMs(): number {
    return this.deps.killGraceMs;
  }

  /**
   * Resolves once no SIGTERM grace period is open: each process has exited, or its grace timer ran
   * `escalateKill` (with every check there), so it takes `killGraceMs` at most. The first check runs
   * at once. The checks run on a timer that keeps Node running while strayps shuts down: the grace
   * timers do not, and without it they would never fire.
   */
  public settleTerminations(pollMs = 50): Promise<void> {
    return new Promise((resolve) => {
      const check = (): void => {
        for (const [pid, pending] of Array.from(this.terminating)) {
          if (this.deps.processAlive(pid)) continue;
          clearTimeout(pending.timer);
          this.terminating.delete(pid);
        }
        if (this.terminating.size === 0) resolve();
        else setTimeout(check, pollMs);
      };
      check();
    });
  }

  /**
   * True when a process being ended (inside its SIGTERM grace period) lies above `pid`, up to and
   * including its agent. Held, what runs below it can keep it from exiting: its SIGTERM handler
   * waits for a stopped child, and the escalation ends it with SIGKILL (maintainer decision,
   * 22.11.2026). Left out for the grace period only: then it is gone, or no agent is above it.
   */
  public endingAbove(tree: ProcessTree, pid: number, agent: number | undefined): boolean {
    if (agent === undefined) return false;
    for (const cur of tree.ancestors(pid)) {
      if (this.terminating.has(cur)) return true;
      if (cur === agent) return false;
    }
    return false;
  }

  /**
   * Verifies `proc`'s age against PID reuse, sends `signal`, runs `onSent` cleanup before emitting
   * `'process-killed'`, and schedules SIGKILL escalation after `killGraceMs`.
   */
  public terminate(proc: MonitoredProcess, signal: NodeJS.Signals, onSent: () => void): boolean {
    if (this.deps.isScanFailed()) return false;
    const pid = proc.pid;
    // The list is up to one scan old: the process may have exited and its PID gone to a new one,
    // which is younger than the listed process was. Pause has checked this since fe40c47; kill did
    // not (external audit, 21.11.2026)
    const age = this.readAge(pid);
    // gone: a PID handed on since would get the signal (safety review, 30.11.2026)
    if (age === null || age === 'gone') return false;
    if (age !== undefined && age + 2 < proc.elapsedSec) return false;

    const sent = this.deps.processKiller(pid, signal);
    if (!sent) return false;

    onSent();
    this.deps.onProcessKilled({ pid, process: proc, signal });

    if (signal !== 'SIGKILL' && this.deps.killGraceMs > 0) {
      const timer = setTimeout(() => this.escalateKill(pid), this.deps.killGraceMs);
      timer.unref();
      // An earlier timer for this PID would escalate the new entry before its grace period ends
      const earlier = this.terminating.get(pid);
      if (earlier) clearTimeout(earlier.timer);
      this.terminating.set(pid, { timer, process: proc, sentAt: this.deps.monotonicNow() });
    }
    return true;
  }

  /**
   * The age `ps` reads for a PID (undefined: unknown), or null when ps gave no answer. Then the
   * table cannot be read either: the list counts as out of date, as after a failed scan, until a
   * scan succeeds (safety review, 30.11.2026).
   */
  private readAge(pid: number): number | undefined | 'gone' | null {
    try {
      return this.deps.processAge(pid);
    } catch {
      this.deps.markScanFailed();
      return null;
    }
  }

  private escalateKill(pid: number): void {
    const pending = this.terminating.get(pid);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.terminating.delete(pid);
    if (!this.deps.processAlive(pid)) return;
    // ps cannot read the table, so the checks below cannot read the age either and would let
    // SIGKILL through to whatever has the PID now. Left running is the mistake that can be undone.
    const age = this.deps.isScanFailed() ? null : this.readAge(pid);
    if (age === null) {
      this.deps.onEscalationSkipped({ pid, process: pending.process, signal: 'SIGKILL' });
      return;
    }
    // exited on SIGTERM after all; a PID reused just now would get SIGKILL (safety review, 30.11.2026)
    if (age === 'gone') return;
    // The process may have exited on SIGTERM and the system handed its PID to a new one within the
    // grace period: a process younger than our SIGTERM is not the one that was confirmed
    if (age !== undefined && age + 1 < Math.max(0, this.deps.monotonicNow() - pending.sentAt) / 1000) return;
    // or, gone and replaced before SIGTERM, a process younger than the one that was listed
    if (age !== undefined && age + 2 < pending.process.elapsedSec) return;
    // It ended on SIGTERM and its PID went to a helper of strayps' own scan, which the checks above
    // tell only where ps answers (safety review N8, maintainer decision 07.12.2026)
    if (this.deps.isScanHelper(pid)) return;
    if (this.deps.processKiller(pid, 'SIGKILL')) {
      this.deps.onProcessKilled({
        pid,
        process: pending.process,
        signal: 'SIGKILL',
        escalated: true,
      });
    }
  }
}
