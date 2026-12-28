import { describe, expect, it } from 'vitest';
import {
  classifyStatus,
  type ClassifyLimits,
  formatDuration,
  type ProcessFacts,
  type SinceOrphaned,
  STALE_CPU_BUDGET_SEC,
  STALE_QUIET_SEC,
} from '../src/core/processes/classify.js';

const limits: ClassifyLimits = {
  staleSessionSec: 6 * 3600,
  staleQuietSec: STALE_QUIET_SEC,
  mcpSilenceTimeoutSec: 45,
  agentActive: true,
};

/** An old session in another repository, watched for the whole window and idle in it. */
const facts = (extra: Partial<ProcessFacts> = {}): ProcessFacts => ({
  pid: 500,
  ppid: 400,
  pgid: 500,
  cmd: 'claude',
  category: 'agent',
  cwd: '/work/other',
  displayCwd: '/work/other',
  belongsToWatchedRepo: false,
  hasLiveParentChain: true,
  elapsedSec: 7 * 3600,
  formattedUptime: '7h 0m',
  hasCpuActivity: false,
  cpuTimeSec: 100,
  usedInWindowSec: 1,
  silenceSec: 600,
  paused: false,
  ...extra,
});

/** Without its parent since the scan that first listed it, and idle since then. */
const since = (extra: Partial<SinceOrphaned> = {}): SinceOrphaned => ({
  sec: 0,
  seenBefore: false,
  usedCpuSec: 0,
  startedProcess: false,
  ...extra,
});

describe('durations in reasons', () => {
  it('writes seconds below a minute, minutes below an hour, then hours and minutes', () => {
    expect(formatDuration(59)).toBe('59s');
    expect(formatDuration(60)).toBe('1m');
    expect(formatDuration(3599)).toBe('59m');
    expect(formatDuration(3600)).toBe('1h 0m');
    expect(formatDuration(3661)).toBe('1h 1m');
  });
});

describe('process status rules', () => {
  it('calls a session in another repository STALE from the configured age on, and only below the CPU budget', () => {
    expect(classifyStatus(facts(), limits).status).toBe('STALE');
    expect(classifyStatus(facts({ elapsedSec: limits.staleSessionSec }), limits).status).toBe('STALE');
    expect(classifyStatus(facts({ elapsedSec: limits.staleSessionSec - 1 }), limits).status).toBe('IDLE');
    expect(classifyStatus(facts({ usedInWindowSec: STALE_CPU_BUDGET_SEC - 0.01 }), limits).status).toBe('STALE');
    const busy = classifyStatus(facts({ usedInWindowSec: STALE_CPU_BUDGET_SEC }), limits);
    expect(busy.status).toBe('IDLE');
    expect(busy.reason).toContain('in use: 8.00 s CPU time in the last 10m');
  });

  it('never calls a session stale that started a process within the window, or that it cannot measure', () => {
    const recent = classifyStatus(facts({ sinceNewChildMs: STALE_QUIET_SEC * 1000 - 1 }), limits);
    expect(recent.status).toBe('IDLE');
    expect(recent.reason).toContain('in use: started a process 9m ago');
    expect(classifyStatus(facts({ sinceNewChildMs: STALE_QUIET_SEC * 1000 }), limits).status).toBe('STALE');
    expect(classifyStatus(facts({ usedInWindowSec: undefined }), limits).reason).toContain('watching for 10m whether it is still in use');
    expect(classifyStatus(facts({ cpuTimeSec: undefined, usedInWindowSec: undefined }), limits).reason).toContain(
      'its CPU time cannot be read, so it is never called stale',
    );
  });

  it('never calls a process strayps holds STALE or FROZEN, and says it is held', () => {
    expect(classifyStatus(facts({ paused: true }), limits)).toEqual({
      status: 'IDLE',
      reason: 'Paused by strayps; resume continues it',
    });
    const orphan = facts({ category: 'child', ppid: 1, pgid: 300, cwd: undefined, displayCwd: undefined, elapsedSec: 60 });
    expect(classifyStatus(orphan, limits).status).toBe('FROZEN');
    expect(classifyStatus({ ...orphan, paused: true }, limits).status).toBe('IDLE');
  });

  it('calls an orphan FROZEN only when it left the process group it was started in, and never an agent', () => {
    const orphan = facts({ category: 'child', ppid: 1, pgid: 300, cwd: undefined, displayCwd: undefined, elapsedSec: 60 });
    expect(classifyStatus(orphan, limits).reason).toBe('Orphaned: its parent is gone (PPID 1), running for 7h 0m');
    // an app launchd started leads its own group
    expect(classifyStatus({ ...orphan, pgid: orphan.pid }, limits).status).not.toBe('FROZEN');
    expect(classifyStatus({ ...orphan, pgid: undefined }, limits).status).not.toBe('FROZEN');
    expect(classifyStatus({ ...orphan, category: 'agent' }, limits).status).not.toBe('FROZEN');
    expect(classifyStatus({ ...orphan, elapsedSec: limits.mcpSilenceTimeoutSec }, limits).status).toBe('FROZEN');
    expect(classifyStatus({ ...orphan, elapsedSec: limits.mcpSilenceTimeoutSec - 1 }, limits).status).not.toBe('FROZEN');
    // an orphan that still works is not frozen
    expect(classifyStatus({ ...orphan, hasCpuActivity: true }, limits).status).toBe('ACTIVE');
  });

  it('calls an orphan adopted by Linux systemd --user FROZEN only when it left its process group, and never an agent', () => {
    const subreaperOrphan = facts({
      category: 'mcp',
      ppid: 770,
      pgid: 300,
      adoptedBySubreaper: true,
      hasLiveParentChain: false,
      cwd: undefined,
      displayCwd: undefined,
      elapsedSec: 60,
      formattedUptime: '1m 0s',
    });
    expect(classifyStatus(subreaperOrphan, limits)).toEqual({
      status: 'FROZEN',
      reason: 'Orphaned: its parent is gone (reparented to systemd --user), running for 1m 0s',
    });
    // a service systemd --user started itself leads its own group
    expect(classifyStatus({ ...subreaperOrphan, pgid: subreaperOrphan.pid }, limits).status).not.toBe('FROZEN');
    expect(classifyStatus({ ...subreaperOrphan, pgid: undefined }, limits).status).not.toBe('FROZEN');
    expect(classifyStatus({ ...subreaperOrphan, category: 'agent' }, limits).status).not.toBe('FROZEN');
    expect(classifyStatus({ ...subreaperOrphan, elapsedSec: limits.mcpSilenceTimeoutSec }, limits).status).toBe('FROZEN');
    expect(classifyStatus({ ...subreaperOrphan, elapsedSec: limits.mcpSilenceTimeoutSec - 1 }, limits).status).not.toBe('FROZEN');
    expect(classifyStatus({ ...subreaperOrphan, hasCpuActivity: true }, limits).status).toBe('ACTIVE');
  });

  it('calls a process behind a launcher that lost its parent FROZEN by the same limits, and never an agent', () => {
    const behind = facts({
      category: 'mcp',
      ppid: 200,
      pgid: 50,
      orphanedVia: { pid: 200, launcher: 'npm' },
      sinceOrphaned: since(),
      hasLiveParentChain: false,
      cwd: undefined,
      displayCwd: undefined,
      elapsedSec: 60,
      formattedUptime: '1m 0s',
    });
    expect(classifyStatus(behind, limits)).toEqual({
      status: 'FROZEN',
      reason: 'Orphaned: the launcher that started it (npm, PID 200) lost its parent, running for 1m 0s',
    });
    // when strayps knew it before its parent went, the time since then counts instead of its age
    const lost = (sec: number) => ({ ...behind, elapsedSec: 3600, sinceOrphaned: since({ sec, seenBefore: true }) });
    expect(classifyStatus(lost(limits.mcpSilenceTimeoutSec), limits).status).toBe('FROZEN');
    expect(classifyStatus(lost(limits.mcpSilenceTimeoutSec - 1), limits).status).toBe('IDLE');
    expect(classifyStatus({ ...behind, category: 'agent' }, limits).status).not.toBe('FROZEN');
    expect(classifyStatus({ ...behind, elapsedSec: limits.mcpSilenceTimeoutSec }, limits).status).toBe('FROZEN');
    expect(classifyStatus({ ...behind, elapsedSec: limits.mcpSilenceTimeoutSec - 1 }, limits).status).toBe('IDLE');
    // at work it is not FROZEN, and its reason still names the launcher
    expect(classifyStatus({ ...behind, hasCpuActivity: true, silenceSec: 0 }, limits)).toEqual({
      status: 'ACTIVE',
      reason: 'Running for 1m 0s · the launcher that started it (npm, PID 200) lost its parent',
    });
    expect(classifyStatus({ ...behind, paused: true }, limits).status).toBe('IDLE');
  });

  it('does not call an orphan FROZEN that was at work since its parent went, and only within the window', () => {
    // 20 s of CPU time and a new process in the last ten minutes: what of it came after its parent?
    const left = (did: Partial<SinceOrphaned>, extra: Partial<ProcessFacts> = {}) =>
      classifyStatus(
        facts({
          category: 'mcp',
          ppid: 1,
          pgid: 50,
          usedInWindowSec: 20,
          sinceNewChildMs: 60_000,
          sinceOrphaned: since({ sec: 300, ...did }),
          ...extra,
        }),
        limits,
      );
    // the reason says what was measured, not "in use": a server that spins because its client is gone looks the same
    const atWork = (what: string) => ({ status: 'IDLE', reason: `Running for 7h 0m; ${what} · its parent is gone (PPID 1)` });
    // also before it was watched for the whole window
    for (const watched of [{}, { usedInWindowSec: undefined, sinceNewChildMs: undefined }]) {
      expect(left({}, watched).status).toBe('FROZEN');
      expect(left({ usedCpuSec: STALE_CPU_BUDGET_SEC - 0.01 }, watched).status).toBe('FROZEN');
      expect(left({ usedCpuSec: undefined }, watched).status).toBe('FROZEN');
      expect(left({ usedCpuSec: STALE_CPU_BUDGET_SEC }, watched)).toMatchObject(atWork('8.00 s CPU time in the last 5m'));
    }
    expect(left({ startedProcess: true })).toEqual(atWork('started a process 1m ago'));

    const windowMs = limits.staleQuietSec * 1000;
    const longAgo = { sec: 7200, usedCpuSec: 100, startedProcess: true };
    expect(left(longAgo, { usedInWindowSec: 9, sinceNewChildMs: windowMs })).toEqual(atWork('9.00 s CPU time in the last 10m'));
    expect(left(longAgo, { usedInWindowSec: 1, sinceNewChildMs: windowMs - 1 })).toEqual(atWork('started a process 9m ago'));
    expect(left(longAgo, { usedInWindowSec: 1, sinceNewChildMs: windowMs }).status).toBe('FROZEN');
  });

  it('says of an orphan that its parent is gone before it judges its age, and judges an agent by its age alone', () => {
    // 7 h old, in another repository, idle for the whole window: STALE for any other process
    const orphan = facts({ category: 'mcp', ppid: 1, pgid: 300, sinceOrphaned: since() });
    const frozen = { status: 'FROZEN', reason: 'Orphaned: its parent is gone (PPID 1), running for 7h 0m' };
    expect(classifyStatus(orphan, limits)).toEqual(frozen);
    // from the first scan on, before the window is measured
    expect(classifyStatus({ ...orphan, usedInWindowSec: undefined }, limits)).toEqual(frozen);
    // the same without a directory to go by
    expect(classifyStatus({ ...orphan, cwd: undefined, displayCwd: undefined }, limits)).toEqual(frozen);

    // one that used CPU time since the last scan is not frozen; the age rules say what it is instead
    expect(classifyStatus({ ...orphan, hasCpuActivity: true }, limits)).toEqual({
      status: 'STALE',
      reason:
        'Session in /work/other, running for 7h 0m, idle: no new process and 1.00 s CPU time in the last 10m · its parent is gone (PPID 1)',
    });
    expect(classifyStatus({ ...orphan, hasCpuActivity: true, usedInWindowSec: STALE_CPU_BUDGET_SEC }, limits).status).toBe('ACTIVE');
    // whatever else the reason says while it is not FROZEN, it names the parent that is gone
    const atWork = { ...orphan, hasCpuActivity: true, silenceSec: 0 };
    const nowhere = { ...atWork, cwd: undefined, displayCwd: undefined };
    const reasons: Array<[string, ProcessFacts]> = [
      ['Session in /work/other (open for', { ...atWork, elapsedSec: 60 }],
      ['Session in /work/other (open for', { ...atWork, usedInWindowSec: undefined }],
      ['Running for 7h 0m; 8.00 s CPU time', { ...atWork, sinceOrphaned: since({ sec: 700, usedCpuSec: 8 }), usedInWindowSec: 8 }],
      ['Session in /work/other (open for', { ...atWork, cpuTimeSec: undefined, usedInWindowSec: undefined }],
      // that it used 20 s for a parent that has gone since: neither at work nor idle for ten minutes
      ['Session in /work/other (open for', { ...atWork, usedInWindowSec: 20 }],
      ['MCP process without a working directory', nowhere],
      ['Running for', { ...nowhere, elapsedSec: 60 }],
      ['Active in current repository', { ...atWork, belongsToWatchedRepo: true }],
      ['Running dev server', { ...nowhere, cmd: 'node /x/ui-mcp/node_modules/.bin/vite' }],
      // not at work, but younger than the limit
      ['Idle MCP process waiting for requests', { ...nowhere, hasCpuActivity: false, hasLiveParentChain: false, elapsedSec: 30 }],
    ];
    for (const [what, process] of reasons) {
      const { status, reason } = classifyStatus(process, limits);
      expect(status, what).not.toBe('FROZEN');
      expect(reason).toContain(what);
      expect(reason.endsWith(' · its parent is gone (PPID 1)'), reason).toBe(true);
    }

    // its parent went a moment ago: until the limit it has time to end by itself, whatever its age
    const lostFor = (sec: number) => ({ ...orphan, hasLiveParentChain: false, sinceOrphaned: since({ sec, seenBefore: true }) });
    const justLost = lostFor(limits.mcpSilenceTimeoutSec - 1);
    for (const process of [justLost, { ...justLost, hasCpuActivity: true }, { ...justLost, cwd: undefined, displayCwd: undefined }]) {
      const { status, reason } = classifyStatus(process, limits);
      expect(status).toBe(process.hasCpuActivity ? 'ACTIVE' : 'IDLE');
      expect(reason).toContain('its parent is gone (PPID 1)');
    }
    // not what was STALE before that, nor an agent: nobody was waiting for those
    expect(classifyStatus({ ...justLost, wasStale: true }, limits).status).toBe('STALE');
    expect(classifyStatus({ ...justLost, category: 'agent' }, limits).status).toBe('STALE');
    const lostLongAgo = lostFor(limits.mcpSilenceTimeoutSec);
    expect(classifyStatus(lostLongAgo, limits)).toEqual(frozen);
    expect(classifyStatus({ ...lostLongAgo, hasCpuActivity: true }, limits).status).toBe('STALE');

    // no orphan: it leads its own process group, or it is an agent
    expect(classifyStatus({ ...orphan, pgid: orphan.pid }, limits).status).toBe('STALE');
    const agent = classifyStatus({ ...orphan, category: 'agent' }, limits);
    expect(agent.status).toBe('STALE');
    expect(agent.reason).not.toContain('parent is gone');
  });

  it('marks what only watching can tell: old enough to be called STALE, but not watched for the whole window', () => {
    const unwatched = facts({ usedInWindowSec: undefined });
    expect(classifyStatus(unwatched, limits)).toMatchObject({ status: 'IDLE', staleUnknown: true });
    // CPU time used just now does not settle it: idle agents tick too
    expect(classifyStatus({ ...unwatched, hasCpuActivity: true }, limits)).toMatchObject({ status: 'ACTIVE', staleUnknown: true });
    // nor does a process it started: the window is not over yet
    expect(classifyStatus({ ...unwatched, sinceNewChildMs: 5_000 }, limits)).toMatchObject({ status: 'IDLE', staleUnknown: true });
    // the age rules judge a dev server in another repository like anything else there
    const devServer = facts({ usedInWindowSec: undefined, category: 'child', cmd: 'node node_modules/.bin/vite' });
    expect(classifyStatus(devServer, limits)).toMatchObject({ status: 'IDLE', staleUnknown: true });
    // and an orphan in a scan in which it is not FROZEN
    const orphanAtWork = facts({ usedInWindowSec: undefined, category: 'mcp', ppid: 1, pgid: 300, hasCpuActivity: true });
    expect(classifyStatus(orphanAtWork, limits)).toMatchObject({ status: 'ACTIVE', staleUnknown: true });
    // an MCP server that works nowhere, below a shell nobody may use any more
    const server = facts({ usedInWindowSec: undefined, category: 'mcp', cwd: undefined, displayCwd: undefined });
    expect(classifyStatus(server, limits)).toMatchObject({ status: 'STANDBY', staleUnknown: true });
    // a server whose agent may turn out to be STALE turns STALE with it
    const waiting = facts({ usedInWindowSec: undefined, category: 'mcp', parentAgentStatus: 'IDLE', parentAgentStaleUnknown: true });
    expect(classifyStatus(waiting, limits)).toMatchObject({ status: 'STANDBY', staleUnknown: true });
    expect(classifyStatus({ ...waiting, elapsedSec: limits.staleSessionSec - 1 }, limits).staleUnknown).toBeUndefined();

    // once it was watched for the window, its status says it
    expect(classifyStatus(facts(), limits)).toMatchObject({ status: 'STALE' });
    expect(classifyStatus(facts(), limits).staleUnknown).toBeUndefined();
    expect(classifyStatus({ ...server, usedInWindowSec: 0 }, limits).staleUnknown).toBeUndefined();

    // what no watching would call stale
    const settled: Array<[string, ProcessFacts]> = [
      ['younger than the limit', { ...unwatched, elapsedSec: limits.staleSessionSec - 1 }],
      ['of the current repository', { ...unwatched, belongsToWatchedRepo: true }],
      ['CPU time that cannot be read', { ...unwatched, cpuTimeSec: undefined }],
      ['held by strayps', { ...unwatched, paused: true }],
      ['an orphan', { ...unwatched, category: 'mcp', ppid: 1, pgid: 300 }],
      ['a server waiting for its agent', { ...unwatched, category: 'mcp', parentAgentStatus: 'IDLE' }],
      ['a server waiting for its app', { ...unwatched, category: 'mcp', host: 'VS Code' }],
      ['a server whose directory was not read', { ...server, cwdUnreadable: true }],
      ['a server of the current repository without a directory', { ...server, belongsToWatchedRepo: true }],
      ['an agent without a directory', { ...server, category: 'agent' }],
      ['a dev server', { ...server, name: 'node', cmd: 'node /x/ui-mcp/node_modules/.bin/vite' }],
    ];
    for (const [what, process] of settled) {
      expect(classifyStatus(process, limits).staleUnknown, what).toBeUndefined();
    }
  });

  it('uses the configured thresholds, never the defaults', () => {
    // a lower age setting makes a 2 h session old enough, a higher one keeps a 7 h session young
    const hourly: ClassifyLimits = { ...limits, staleSessionSec: 3600 };
    expect(classifyStatus(facts({ elapsedSec: 2 * 3600, formattedUptime: '2h 0m' }), hourly).status).toBe('STALE');
    expect(classifyStatus(facts(), { ...limits, staleSessionSec: 8 * 3600 }).status).toBe('IDLE');

    // the window for "started a process" is the configured one
    const shortWindow: ClassifyLimits = { ...limits, staleQuietSec: 120 };
    expect(classifyStatus(facts({ sinceNewChildMs: 200_000 }), shortWindow).status).toBe('STALE');
    expect(classifyStatus(facts({ sinceNewChildMs: 100_000 }), shortWindow).reason).toContain('in use: started a process 1m ago');
    expect(classifyStatus(facts({ usedInWindowSec: undefined }), shortWindow).reason).toContain('watching for 2m whether');

    // the silence timeout decides frozen and quiet
    const patient: ClassifyLimits = { ...limits, mcpSilenceTimeoutSec: 120 };
    const orphan = facts({ category: 'child', ppid: 1, pgid: 300, cwd: undefined, displayCwd: undefined, elapsedSec: 60 });
    expect(classifyStatus(orphan, patient).status).not.toBe('FROZEN');
    expect(classifyStatus({ ...orphan, elapsedSec: 120 }, patient).status).toBe('FROZEN');
    const tool = facts({ category: 'child', cwd: '/work/repo', belongsToWatchedRepo: true, elapsedSec: 600, silenceSec: 60 });
    expect(classifyStatus(tool, patient).reason).toBe('Active in current repository');
    expect(classifyStatus({ ...tool, silenceSec: 120 }, patient).reason).toBe('Quiet: no CPU activity for 120s');
  });

  it('calls a process quiet from the silence timeout on, and quiet is not frozen', () => {
    const tool = facts({ category: 'child', cwd: '/work/repo', belongsToWatchedRepo: true, elapsedSec: 600 });
    expect(classifyStatus({ ...tool, silenceSec: limits.mcpSilenceTimeoutSec }, limits)).toEqual({
      status: 'IDLE',
      reason: 'Quiet: no CPU activity for 45s',
    });
    expect(classifyStatus({ ...tool, silenceSec: limits.mcpSilenceTimeoutSec - 1 }, limits).reason).toBe(
      'Active in current repository',
    );
    expect(classifyStatus({ ...tool, silenceSec: 600 }, { ...limits, agentActive: false }).reason).toBe(
      'Active in current repository',
    );
  });

  it('keeps an idle MCP server of an open editor out of STALE, with or without a repo cwd, but not one in a terminal', () => {
    const noCwd = facts({ category: 'mcp', cmd: 'node some-mcp-server', cwd: undefined, displayCwd: undefined });
    expect(classifyStatus({ ...noCwd, host: 'VS Code' }, limits).status).toBe('STANDBY');
    expect(classifyStatus({ ...noCwd, host: 'terminal' }, limits).status).toBe('STALE');
    const withCwd = facts({ category: 'mcp', cmd: 'node some-mcp-server', cwd: '/work/other', displayCwd: '/work/other' });
    expect(classifyStatus({ ...withCwd, host: 'VS Code' }, limits).status).toBe('STANDBY');
    expect(classifyStatus({ ...withCwd, host: 'terminal' }, limits).status).toBe('STALE');
    // nor one whose editor is gone: only a living parent chain holds it
    expect(classifyStatus({ ...noCwd, host: 'VS Code', hasLiveParentChain: false }, limits).status).toBe('STALE');
    expect(classifyStatus({ ...withCwd, host: 'VS Code', hasLiveParentChain: false }, limits).status).toBe('STALE');
  });

  it('calls an MCP server without a working directory stale only when it is old, measured idle, outside the watched session and an MCP server', () => {
    const noCwd = facts({ category: 'mcp', cmd: 'node some-mcp-server', cwd: undefined, displayCwd: undefined, host: 'terminal' });
    expect(classifyStatus(noCwd, limits)).toEqual({
      status: 'STALE',
      reason: 'MCP process without a working directory, running for 7h 0m, idle: no new process and 1.00 s CPU time in the last 10m, attached to terminal',
    });
    // younger than the age setting: waiting for its next tool call
    expect(classifyStatus({ ...noCwd, elapsedSec: 5 * 3600 }, limits).status).toBe('STANDBY');
    // not watched for the whole window yet, or started a process in it
    expect(classifyStatus({ ...noCwd, usedInWindowSec: undefined }, limits).status).toBe('STANDBY');
    expect(classifyStatus({ ...noCwd, sinceNewChildMs: 60_000 }, limits).status).toBe('STANDBY');
    // part of the watched session
    expect(classifyStatus({ ...noCwd, belongsToWatchedRepo: true }, limits).status).toBe('STANDBY');
    // an agent or a child whose working directory cannot be read is not judged by this rule
    expect(classifyStatus({ ...noCwd, category: 'agent' }, limits).status).toBe('IDLE');
    expect(classifyStatus({ ...noCwd, category: 'child' }, limits).status).toBe('IDLE');
  });

  it('calls an MCP server standby only while it waits and its parent chain is alive', () => {
    const server = facts({ category: 'mcp', cmd: 'node some-mcp-server', cwd: undefined, displayCwd: undefined, elapsedSec: 600, formattedUptime: '10m 0s', silenceSec: 10 });
    expect(classifyStatus(server, limits).status).toBe('STANDBY');
    // working: active, and the reason says how long it runs and where it hangs off
    expect(classifyStatus({ ...server, hasCpuActivity: true, host: 'VS Code' }, limits)).toEqual({
      status: 'ACTIVE',
      reason: 'Running for 10m 0s, attached to VS Code',
    });
    // its parent chain is gone: idle, never "parent alive"
    expect(classifyStatus({ ...server, hasLiveParentChain: false }, limits)).toEqual({
      status: 'IDLE',
      reason: 'Idle MCP process waiting for requests',
    });
  });

  it('keeps an idle MCP server or child of a non-stale agent out of STALE, while a sub-agent is judged on its own', () => {
    const server = facts({ category: 'mcp', cmd: 'node some-mcp-server', host: 'Claude Desktop' });
    expect(classifyStatus({ ...server, parentAgentStatus: 'ACTIVE' }, limits).status).toBe('STANDBY');
    expect(classifyStatus({ ...server, parentAgentStatus: 'IDLE' }, limits).status).toBe('STANDBY');
    expect(classifyStatus({ ...server, parentAgentStatus: 'STALE' }, limits).status).toBe('STALE');
    // Same when the MCP server has no working directory of its own
    const rootServer = { ...server, cwd: undefined, displayCwd: undefined };
    expect(classifyStatus({ ...rootServer, parentAgentStatus: 'ACTIVE' }, limits).status).toBe('STANDBY');
    expect(classifyStatus({ ...rootServer, parentAgentStatus: 'STALE' }, limits).status).toBe('STALE');

    const child = facts({ category: 'child', cmd: 'Chromium --headless' });
    expect(classifyStatus({ ...child, parentAgentStatus: 'ACTIVE' }, limits).status).toBe('IDLE');
    expect(classifyStatus({ ...child, parentAgentStatus: 'STALE' }, limits).status).toBe('STALE');

    // A sub-agent in another repository is a session of its own
    expect(classifyStatus(facts({ category: 'agent', parentAgentStatus: 'ACTIVE' }), limits).status).toBe('STALE');
  });

  it('shows a dev server of this repository as one, also when an agent runs it, and never as quiet', () => {
    const vite = facts({ cmd: 'node node_modules/.bin/vite', cwd: '/work/repo', belongsToWatchedRepo: true });
    expect(classifyStatus(vite, limits)).toEqual({
      status: 'ACTIVE',
      reason: 'Running dev server in current repository (7h 0m)',
    });
    const elsewhere = facts({ cmd: 'node node_modules/.bin/vite', category: 'child', elapsedSec: 100, formattedUptime: '1m 40s' });
    expect(classifyStatus(elsewhere, limits).reason).toBe('Session in /work/other (open for 1m 40s)');
    for (const cmd of ['node node_modules/.bin/next dev', 'node node_modules/.bin/turbopack dev', 'node dist/cli.js test-server']) {
      expect(classifyStatus({ ...vite, cmd }, limits).reason, cmd).toBe('Running dev server in current repository (7h 0m)');
    }
    // without a known directory it is not said to be in the current repository: there may be none
    const nowhere = facts({ cmd: 'node node_modules/.bin/vite', cwd: undefined, displayCwd: undefined, category: 'child' });
    expect(classifyStatus(nowhere, limits)).toEqual({ status: 'ACTIVE', reason: 'Running dev server (7h 0m)' });
    // direct executables and variant paths still count as dev servers
    for (const cmd of [
      'vite --port 5173',
      'node /repo/node_modules/vite/bin/vite.js',
      'next dev --turbopack',
      'turbopack',
      'node /repo/dist/cli.js test-server --port 3000',
    ]) {
      expect(classifyStatus({ ...vite, cmd }, limits), cmd).toEqual({
        status: 'ACTIVE',
        reason: 'Running dev server in current repository (7h 0m)',
      });
    }
    // falls back to ProcessFacts.name when cmd is absent
    expect(classifyStatus({ ...vite, name: 'vite', cmd: undefined }, limits).reason).toBe(
      'Running dev server in current repository (7h 0m)',
    );
    expect(classifyStatus({ ...vite, name: 'vitest', cmd: undefined }, limits).reason).not.toContain(
      'Running dev server',
    );
  });

  it('E5: never mistakes invite-service, vitest, builds or arguments for a running dev server', () => {
    const orphan = facts({
      category: 'child',
      ppid: 1,
      pgid: 300,
      cwd: undefined,
      displayCwd: undefined,
      belongsToWatchedRepo: false,
      elapsedSec: 120,
      formattedUptime: '2m 0s',
      hasCpuActivity: false,
    });
    for (const cmd of [
      'node /opt/tools/invite-service/dist/server.js',
      '/opt/tools/invite-service/bin/worker',
      'node node_modules/.bin/vitest',
      'node node_modules/.bin/vitest run',
      'node node_modules/.bin/vite build',
      'node node_modules/.bin/next build --turbopack',
      'node scripts/notes.js next dev',
      'node scripts/notes.js cli.js test-server',
      'vim turbopack-notes.md',
      'node -pe vite',
    ]) {
      const result = classifyStatus({ ...orphan, cmd }, limits);
      expect(result.status, cmd).toBe('FROZEN');
      expect(result.reason, cmd).not.toContain('Running dev server');
    }
  });

  it('never calls an agent of the watched repository stale, however old and quiet', () => {
    const agent = facts({ cwd: '/work/repo', belongsToWatchedRepo: true, elapsedSec: 30 * 3600, formattedUptime: '1d 6h' });
    expect(classifyStatus(agent, limits)).toEqual({
      status: 'IDLE',
      reason: 'Agent session in current repository (open for 1d 6h)',
    });
    expect(classifyStatus({ ...agent, detectedBy: 'mcp-client' }, limits).reason).toBe(
      'Agent session in current repository (open for 1d 6h) · recognized as an agent by the MCP server it started',
    );
  });
});
