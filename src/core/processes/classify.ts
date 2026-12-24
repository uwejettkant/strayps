// The status and the reason a listed process is shown with, from what one scan observed about it.
// STALE and FROZEN describe what is observed. They are never presented as "safe to kill": age and
// silence alone have been wrong about sessions that were still in use. The rules and the incidents
// behind them: skill process-classification, section 2.

import { programCommand } from './program-names.js';
import { lostItsParent, NON_APP_HOSTS, type OrphanedVia } from './recognition.js';
import type { AgentDetection, ProcessCategory, ProcessHealthStatus } from './types.js';

/**
 * A session in another repository is called stale only after strayps has watched it for this
 * long, it started no new process in that window, and it used less than STALE_CPU_BUDGET_SEC of
 * CPU time in it. A freshly started strayps therefore calls nothing stale for this long.
 */
export const STALE_QUIET_SEC = 10 * 60;
/**
 * Idle is not zero. Measured on 20.11.2026 over 25 minutes, per 10 minutes: idle agy 0.8 to
 * 1.0 s, idle claude in a terminal 1.4 to 5.5 s, idle claude in Claude Desktop 4.6 to 6.5 s; working
 * claude 4.2 to 19.5 s. CPU time alone overlaps, so the main sign of work is a new child process
 * (a tool call: a shell, git, rg, tests), which no idle session started; this budget only catches
 * an agent that works for 10 minutes without starting anything.
 */
export const STALE_CPU_BUDGET_SEC = 8;

/** What an orphan did since the first scan that listed it without its parent. */
export interface SinceOrphaned {
  sec: number;
  /** Strayps knew it before that scan: these seconds count against the silence timeout, else its age. */
  seenBefore: boolean;
  /** CPU time used since then; undefined when the lister cannot read it. */
  usedCpuSec?: number;
  startedProcess: boolean;
}

/** What a scan observed about one listed process. */
export interface ProcessFacts {
  pid: number;
  ppid?: number;
  pgid?: number;
  name?: string;
  cmd?: string;
  category: ProcessCategory;
  detectedBy?: AgentDetection;
  /** Its working directory, if known (the real path). */
  cwd?: string;
  /** Its working directory was not read (the lookup gave no answer): not the same as having none. */
  cwdUnreadable?: boolean;
  /** The same as shown: the home directory as ~. */
  displayCwd?: string;
  /** It works inside the watched repository, or descends from a listed process that does. */
  belongsToWatchedRepo: boolean;
  host?: string;
  /**
   * Its parent is in the process table, and so is the parent's parent unless that is PID 1 or
   * unknown (the table as `ps` read it, not only what strayps lists). Never for an orphan, whose
   * parent in the table is only what adopted it (`lostItsParent`), or a launcher that lost its own
   * (`orphanedVia`).
   */
  hasLiveParentChain: boolean;
  /** Direct parent is Linux `systemd --user` (a child subreaper that adopts user-session orphans). */
  adoptedBySubreaper?: boolean;
  /** Its own parent runs, but only as a launcher that lost its parent. */
  orphanedVia?: OrphanedVia;
  /** Set when its parent is gone, directly or through that launcher. */
  sinceOrphaned?: SinceOrphaned;
  /** The last scan called it STALE. */
  wasStale?: boolean;
  elapsedSec: number;
  formattedUptime: string;
  /**
   * It used CPU time since the last scan. `ps %cpu` stands in where that cannot be compared: the
   * first scan, a PID the system gave to a new process, a lister without CPU time.
   */
  hasCpuActivity: boolean;
  /** CPU time used since it started; undefined when the lister cannot read it. */
  cpuTimeSec?: number;
  /** CPU time used over the quiet window; undefined until it has been watched that long. */
  usedInWindowSec?: number;
  /** Milliseconds since it last started a new process, if it ever did while watched. */
  sinceNewChildMs?: number;
  silenceSec: number;
  /** Held by strayps right now. */
  paused: boolean;
  /** Status of the nearest monitored agent above this process in this scan, if any. */
  parentAgentStatus?: ProcessHealthStatus;
  /** That agent may still turn out to be STALE (`MonitoredProcess.staleUnknown`). */
  parentAgentStaleUnknown?: boolean;
}

/** The thresholds the rules use: always the configured values, never the defaults as literals. */
export interface ClassifyLimits {
  staleSessionSec: number;
  staleQuietSec: number;
  mcpSilenceTimeoutSec: number;
  agentActive: boolean;
}

export function formatCpu(sec: number): string {
  return `${sec.toFixed(2)} s`;
}

function cpuNote(usedSec: number | undefined, withinSec: number): string | undefined {
  if (usedSec === undefined || usedSec < STALE_CPU_BUDGET_SEC) return undefined;
  return `${formatCpu(usedSec)} CPU time in the last ${formatDuration(withinSec)}`;
}

export function formatDuration(sec: number): string {
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
}

export interface Classification {
  status: ProcessHealthStatus;
  reason: string;
  /** See `MonitoredProcess.staleUnknown`. */
  staleUnknown?: true;
}

/** Decides in the order of the table in the skill; the first rule that matches wins. */
export function classifyStatus(facts: ProcessFacts, limits: ClassifyLimits): Classification {
  const { category, detectedBy, cpuTimeSec, usedInWindowSec, sinceNewChildMs, hasCpuActivity } = facts;
  const { elapsedSec, formattedUptime, displayCwd, belongsToWatchedRepo, host, silenceSec, sinceOrphaned } = facts;
  // What it did within the window that nothing idle does, if anything
  const startedNote =
    sinceNewChildMs !== undefined && sinceNewChildMs < limits.staleQuietSec * 1000
      ? `started a process ${formatDuration(Math.floor(sinceNewChildMs / 1000))} ago`
      : undefined;
  const workNote = startedNote ?? cpuNote(usedInWindowSec, limits.staleQuietSec);
  const quietLongEnough = usedInWindowSec !== undefined && workNote === undefined;
  // Of an orphan only what it did without its parent: a server whose agent died at work counted as
  // used for up to ten more minutes (safety review, 24.12.2026)
  const workNoteAlone =
    sinceOrphaned &&
    ((sinceOrphaned.startedProcess ? startedNote : undefined) ??
      cpuNote(
        Math.min(sinceOrphaned.usedCpuSec ?? 0, usedInWindowSec ?? Infinity),
        Math.min(sinceOrphaned.sec, limits.staleQuietSec),
      ));
  const idleNote = `idle: no new process and ${formatCpu(usedInWindowSec ?? 0)} CPU time in the last ${formatDuration(limits.staleQuietSec)}`;

  const isOtherRepo = typeof facts.cwd === 'string' && facts.cwd.length > 0 && !belongsToWatchedRepo;

  const isStaleByAge = elapsedSec >= limits.staleSessionSec;
  const isOrphaned =
    category !== 'agent' &&
    (facts.orphanedVia !== undefined || lostItsParent(facts, Boolean(facts.adoptedBySubreaper)));
  const hostNote = host && host !== 'detached' ? `, attached to ${host}` : '';
  const isDevServer = isDevServerProcess(facts.name, facts.cmd);

  // An idle MCP server of an open editor or desktop app waits for its next tool call; it was
  // called STALE after 10 idle minutes although the app was in use (20.11.2026). A terminal,
  // tmux or SSH session says nothing about whether anyone still uses what runs in it.
  const heldByRunningApp =
    facts.hasLiveParentChain &&
    facts.ppid !== 1 &&
    !facts.adoptedBySubreaper &&
    host !== undefined &&
    !NON_APP_HOSTS.has(host);

  // An MCP server or child process of an agent that is still in use waits for that agent; an MCP
  // server started directly by an open editor or desktop app (no agent in between) waits for the
  // app. Neither is stale on its own just because it sits idle while its owner is running
  // (22.11.2026: active Claude Desktop session's MCP server with a repo cwd was marked STALE).
  // A sub-agent in another repository is a session of its own and is still judged on its own.
  const heldByActiveAgent =
    category !== 'agent' &&
    facts.parentAgentStatus !== undefined &&
    facts.parentAgentStatus !== 'STALE' &&
    facts.parentAgentStatus !== 'FROZEN';
  const heldDirectlyByRunningApp =
    category === 'mcp' && facts.parentAgentStatus === undefined && heldByRunningApp;
  // Nor is one whose owner went a moment ago: it has the silence timeout to end by itself. The servers
  // of a session older than staleSessionHours were STALE, with an alert, in the scan that fell between
  // its exit and theirs (safety review, 24.12.2026).
  const orphanedSec = sinceOrphaned?.seenBefore ? sinceOrphaned.sec : undefined;
  const lostOwnerJustNow =
    isOrphaned && !facts.wasStale && orphanedSec !== undefined && orphanedSec < limits.mcpSilenceTimeoutSec;
  const keptAliveByOwner = heldByActiveAgent || heldDirectlyByRunningApp || lostOwnerJustNow;

  // Detached MCP process without a repository cwd. Not read is not none: it may work in a
  // repository (maintainer decision, 07.12.2026)
  const isMcpWithoutCwd = category === 'mcp' && !belongsToWatchedRepo && !facts.cwd && !facts.cwdUnreadable;
  // What the two age rules are about; whether it is idle takes the whole quiet window to tell
  const isOldElsewhere = (isOtherRepo || isMcpWithoutCwd) && isStaleByAge;
  const judgedByAge = isOldElsewhere && !keptAliveByOwner;

  let status: ProcessHealthStatus = hasCpuActivity ? 'ACTIVE' : 'IDLE';
  // The default when no rule below says more: where the process works, never a claim that it
  // is in the watched repository when it is not
  let reason = isOtherRepo
    ? `Session in ${displayCwd} (open for ${formattedUptime})${hostNote}`
    : belongsToWatchedRepo
      ? 'Active in current repository'
      : `Running for ${formattedUptime}${hostNote}`;

  if (!isOtherRepo && isDevServer) {
    status = 'ACTIVE';
    // Without a known directory it may run anywhere, and there may be no current repository at all
    reason = belongsToWatchedRepo
      ? `Running dev server in current repository (${formattedUptime})`
      : `Running dev server (${formattedUptime})`;
  } else if (isOrphaned && workNoteAlone) {
    // Left by its parent, but perhaps not behind: a server a script put in the background, say, which
    // its clients reach over HTTP. The orphan rule alone called it FROZEN between two requests. Not
    // "in use" either: a server that spins because its client is gone looks the same (safety review,
    // 24.12.2026).
    reason = `Running for ${formattedUptime}; ${workNoteAlone}`;
  } else if (isOrphaned && !hasCpuActivity && (orphanedSec ?? elapsedSec) >= limits.mcpSilenceTimeoutSec) {
    // Before the age rules: a parent that is gone says more than any age. An orphan older than
    // staleSessionHours was IDLE for ten minutes and then STALE, without a word about its parent
    // (23.12.2026).
    status = 'FROZEN';
    reason = `Orphaned: ${orphanNote(facts)}, running for ${formattedUptime}`;
  } else if (isOtherRepo && judgedByAge && quietLongEnough) {
    // Age alone called sessions stale that were still in use at an open editor:
    // a session in another repository is stale only when it is old AND has used no CPU time
    // for a measured window.
    status = 'STALE';
    reason = `Session in ${displayCwd}, running for ${formattedUptime}, ${idleNote}${hostNote}`;
  } else if (isOtherRepo && judgedByAge && !isOrphaned) {
    reason =
      cpuTimeSec === undefined
        ? `Session in ${displayCwd}, running for ${formattedUptime}${hostNote}; its CPU time cannot be read, so it is never called stale`
        : usedInWindowSec === undefined
          ? `Session in ${displayCwd}, running for ${formattedUptime}${hostNote}; watching for ${formatDuration(limits.staleQuietSec)} whether it is still in use`
          : `Session in ${displayCwd}, running for ${formattedUptime}${hostNote}; in use: ${workNote}`;
  } else if (judgedByAge && quietLongEnough) {
    status = 'STALE';
    reason = `MCP process without a working directory, running for ${formattedUptime}, ${idleNote}${hostNote}`;
  } else if (category === 'mcp' && !hasCpuActivity && facts.hasLiveParentChain) {
    // MCP child server whose parent is alive: 0% CPU is normal standby behavior
    // while it waits for stdin tool requests, regardless of session age.
    status = 'STANDBY';
    reason = `Standby MCP child (PPID ${facts.ppid} alive, age ${formattedUptime}) — waiting for tool call`;
  } else if (belongsToWatchedRepo && category === 'agent') {
    // An agent session in the currently watched repository is NEVER marked stale or frozen
    // just because the developer has been working in the repo for hours or is thinking.
    status = hasCpuActivity ? 'ACTIVE' : 'IDLE';
    reason = `Agent session in current repository (open for ${formattedUptime})`;
  } else if (limits.agentActive && silenceSec >= limits.mcpSilenceTimeoutSec && !isDevServer) {
    // Quiet is not frozen: a resting watch server, a browser or a session in another repo
    // waiting for its user were all called FROZEN after 45 s. Only a process
    // whose parent is gone (rule above) is called frozen.
    reason = `Quiet: no CPU activity for ${silenceSec}s`;
  } else if (category === 'mcp' && !hasCpuActivity) {
    reason = 'Idle MCP process waiting for requests';
  }
  // At work, or an orphan for a moment only: its parent is gone all the same
  if (isOrphaned && status !== 'FROZEN') reason += ` · ${orphanNote(facts)}`;
  if (detectedBy === 'mcp-client') {
    reason += ' · recognized as an agent by the MCP server it started';
  }

  // A held process uses no CPU by design: that is neither stale nor frozen
  if (facts.paused) {
    if (status === 'FROZEN' || status === 'STALE') status = 'IDLE';
    reason = 'Paused by strayps; resume continues it';
  }

  // Only what more watching can settle: not what a rule before the age rules decided, and not a
  // process whose CPU time cannot be read, which is never called stale. What waits for an agent
  // turns STALE with it: `status` counted that agent and left out its servers.
  const decidedBeforeAge = status === 'FROZEN' || facts.paused || (isDevServer && !isOtherRepo);
  const mayTurnStale = judgedByAge || (isOldElsewhere && facts.parentAgentStaleUnknown);
  const staleUnknown =
    mayTurnStale && !decidedBeforeAge && cpuTimeSec !== undefined && usedInWindowSec === undefined;
  return { status, reason, ...(staleUnknown ? { staleUnknown } : {}) };
}

/**
 * Whose parent is gone. A launcher is named by its program only: the list seldom shows it, and its
 * command line can hold a token.
 */
function orphanNote({ ppid, orphanedVia: via }: ProcessFacts): string {
  return via
    ? `the launcher that started it (${via.launcher}, PID ${via.pid}) lost its parent`
    : `its parent is gone (${ppid === 1 ? 'PPID 1' : 'reparented to systemd --user'})`;
}

/**
 * Matches known dev servers by program/script identity and immediate subcommand rather than
 * substrings, so `/opt/tools/invite-service/...`, `vitest` and `vite build` are never marked
 * ACTIVE as dev servers.
 */
function isDevServerProcess(name: string | undefined, cmd: string | undefined): boolean {
  const resolved = programCommand({ name: name ?? '', cmd });
  if (!resolved) return false;
  if (resolved.program === 'vite') return resolved.subcommand !== 'build';
  if (resolved.program === 'next') return resolved.subcommand === 'dev';
  if (resolved.program === 'turbopack') return true;
  if (resolved.file === 'cli.js') return resolved.subcommand === 'test-server';
  return false;
}
