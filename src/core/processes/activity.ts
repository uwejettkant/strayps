import { MEMORY_READ_INTERVAL_MS } from './memory.js';
import { parseElapsedTime } from './system.js';
import type { MemorySource, MonitoredProcess, RawProcessInfo } from './types.js';

/**
 * A PID the system handed to a new process since the last scan: the new one is younger than the old
 * one was. What strayps knew of the old process (history, working directory) must not carry over.
 */
export function isReusedPid(raw: RawProcessInfo, previous: MonitoredProcess | undefined): boolean {
  return previous !== undefined && raw.etime !== undefined && parseElapsedTime(raw.etime).elapsedSec + 2 < previous.elapsedSec;
}

/** CPU time below this between two scans is measurement noise, not work. */
const CPU_TIME_TICK_SEC = 0.005;

/** Spacing of the CPU time samples kept per process for the window. */
const CPU_SAMPLE_SPACING_MS = 30_000;

export interface ProcessActivityTrackerOptions {
  staleQuietSec: number;
  memoryReader?: (pids: number[]) => Promise<Map<number, number>>;
}

export interface MeasuredActivity {
  cpu: number;
  memory: number;
  memoryMb: number;
  memorySource: MemorySource;
  existing: MonitoredProcess | undefined;
  cpuTimeSec: number | undefined;
  hasCpuActivity: boolean;
  usedInWindowSec: number | undefined;
  lastNewChildAt: number | undefined;
  lastActiveAt: number;
  silenceSec: number;
}

/**
 * Tracks per-PID activity history (CPU time windows, child-process appearances) and physical
 * memory footprints across scans.
 */
export class ProcessActivityTracker {
  private readonly staleQuietSec: number;
  private memoryReader: ((pids: number[]) => Promise<Map<number, number>>) | undefined;
  /** CPU time samples per PID, oldest first, spaced CPU_SAMPLE_SPACING_MS apart. */
  public readonly cpuSamples: Map<number, Array<{ at: number; cpuTimeSec: number }>> = new Map();
  /** Per monitored process: the descendants seen so far and when a new one last appeared. */
  public readonly children: Map<number, { known: Set<number>; lastNewAt?: number }> = new Map();
  /** Footprint in bytes per PID from the last read, for processes still listed. */
  public footprints: Map<number, number> = new Map();
  private lastMemoryReadAt = -Infinity;

  constructor(options: ProcessActivityTrackerOptions) {
    this.staleQuietSec = options.staleQuietSec;
    this.memoryReader = options.memoryReader;
  }

  /**
   * Prunes cached footprints for unlisted PIDs and refreshes them from `memoryReader` when the
   * read interval has elapsed.
   */
  public async refreshFootprints(pids: number[], listedPids: ReadonlyMap<number, unknown>, now: number): Promise<void> {
    // A value of a PID that is not listed any more must not end up on a new process with that PID
    for (const pid of this.footprints.keys()) {
      if (!listedPids.has(pid)) this.footprints.delete(pid);
    }
    if (this.memoryReader && now - this.lastMemoryReadAt >= MEMORY_READ_INTERVAL_MS) {
      this.lastMemoryReadAt = now;
      try {
        this.footprints = await this.memoryReader(pids);
      } catch (err) {
        // No footprint tool on this system: RSS from now on. Any other failure: RSS until the next read.
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') this.memoryReader = undefined;
        this.footprints = new Map();
      }
    }
  }

  /**
   * What a listed process did since the last scan: memory, CPU time, new processes. The history
   * per PID starts over when the system gave the PID to a new process.
   */
  public measure(
    raw: RawProcessInfo,
    previous: MonitoredProcess | undefined,
    now: number,
    descendants: number[],
  ): MeasuredActivity {
    const cpu = Number(raw.cpu ?? 0);
    const memory = Number(raw.memory ?? 0);

    // Its history (first seen, CPU samples) must not carry over to a new process under the same PID,
    // or a confirmation given for the old process would match the new one.
    const reusedPid = isReusedPid(raw, previous);
    if (reusedPid) {
      this.cpuSamples.delete(raw.pid);
      // A footprint read in this scan is the new process's own; an older one is not
      if (this.lastMemoryReadAt !== now) this.footprints.delete(raw.pid);
    }

    const footprintBytes = this.footprints.get(raw.pid);
    const memorySource: MemorySource = footprintBytes !== undefined ? 'footprint' : 'rss';
    const memoryMb =
      footprintBytes !== undefined
        ? Number((footprintBytes / (1024 * 1024)).toFixed(1))
        : typeof raw.rssKb === 'number'
          ? Number((raw.rssKb / 1024).toFixed(1))
          : Number((memory * 16).toFixed(1));
    const existing = reusedPid ? undefined : previous;
    // Measured activity: did the process use CPU time since the last scan? `ps %cpu` is a
    // decaying average on macOS and the lifetime average on Linux, so it says little about now.
    // It is the fallback only for the first scan and for a lister without CPU time.
    const cpuTimeSec = raw.cpuTimeSec;
    const usedCpuSinceLastScan =
      cpuTimeSec !== undefined && existing?.cpuTimeSec !== undefined
        ? cpuTimeSec - existing.cpuTimeSec > CPU_TIME_TICK_SEC
        : undefined;
    const hasCpuActivity = usedCpuSinceLastScan ?? cpu > 0;
    // CPU time used over the last STALE_QUIET_SEC, as far as this monitor has seen it.
    // Undefined when the CPU time is unknown or the process has not been watched that long:
    // then there is no evidence of inactivity at all.
    const usedInWindowSec = this.cpuUsedInWindow(raw.pid, cpuTimeSec, now);
    const lastNewChildAt = this.trackChildren(raw.pid, descendants, now, reusedPid);
    const lastActiveAt = existing && !hasCpuActivity ? existing.lastActiveAt : now;
    const silenceSec = Math.max(0, Math.floor((now - lastActiveAt) / 1000));
    return {
      cpu,
      memory,
      memoryMb,
      memorySource,
      existing,
      cpuTimeSec,
      hasCpuActivity,
      usedInWindowSec,
      lastNewChildAt,
      lastActiveAt,
      silenceSec,
    };
  }

  /** Drops all cached history for a PID (after it exited or was ended). */
  public forget(pid: number): void {
    this.cpuSamples.delete(pid);
    this.children.delete(pid);
    this.footprints.delete(pid);
  }

  /**
   * Remembers the descendants of a process and returns when a new one last appeared. The ones
   * there when watching starts are not new: an agent's MCP servers run all the time.
   */
  private trackChildren(pid: number, current: number[], now: number, reusedPid: boolean): number | undefined {
    const state = this.children.get(pid);
    if (!state || reusedPid) {
      this.children.set(pid, { known: new Set(current) });
      return undefined;
    }
    for (const child of current) {
      if (!state.known.has(child)) state.lastNewAt = now;
    }
    // Only the living ones: a PID used again later is a new process
    state.known = new Set(current);
    return state.lastNewAt;
  }

  /**
   * Records a CPU time sample and returns the CPU time used over the last staleQuietSec, or
   * undefined when the CPU time is unknown or the process has not been watched that long.
   */
  private cpuUsedInWindow(pid: number, cpuTimeSec: number | undefined, now: number): number | undefined {
    if (cpuTimeSec === undefined) {
      this.cpuSamples.delete(pid);
      return undefined;
    }
    const samples = this.cpuSamples.get(pid) ?? [];
    const last = samples[samples.length - 1];
    // a lower value means the PID was reused by another process: start over
    if (last && cpuTimeSec < last.cpuTimeSec) samples.length = 0;
    if (samples.length === 0 || now - samples[samples.length - 1].at >= CPU_SAMPLE_SPACING_MS) {
      samples.push({ at: now, cpuTimeSec });
    }
    const windowStart = now - this.staleQuietSec * 1000;
    // keep the newest sample at or before the window start as its anchor, drop the older ones
    while (samples.length > 1 && samples[1].at <= windowStart) samples.shift();
    this.cpuSamples.set(pid, samples);
    const anchor = samples[0];
    if (anchor.at > windowStart) return undefined;
    return Math.max(0, cpuTimeSec - anchor.cpuTimeSec);
  }
}
