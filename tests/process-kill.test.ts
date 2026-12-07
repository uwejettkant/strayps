import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProcessMonitor } from '../src/core/process-monitor.js';
import { MEMORY_READ_INTERVAL_MS } from '../src/core/processes/memory.js';
import { takeBlockedKills } from './helpers/kill-guard.js';
import { agent, mcp, OTHER, REPO, setup } from './helpers/processes.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('ProcessMonitor termination', () => {
  it('refuses the agent strayps runs under even when the scan that listed it broke off half-way', async () => {
    // The parent chain of strayps was recorded only after every process had been observed: a scan
    // that failed in between left the agent listed and killable (safety review, 29.11.2026)
    const { monitor, kills } = setup(
      [
        agent(500, OTHER, { cpu: 1 }),
        { pid: 515, ppid: 500, name: 'zsh', cmd: 'zsh -c strayps', etime: '00:10' },
        { pid: 520, ppid: 515, name: 'node', cmd: 'node /x/strayps/dist/cli.js', etime: '00:10' },
        // observed after the agent; its alert is where the scan breaks off
        mcp(600, 1, { pgid: 590, etime: '01:00:00' }),
      ],
      { selfPid: 520 },
    );
    monitor.on('process-frozen', () => {
      throw new Error('a listener failed');
    });
    const errors: unknown[] = [];
    monitor.on('scan-error', (err) => errors.push(err));
    await monitor.scan(1_000);
    expect(errors).toHaveLength(1);
    expect(monitor.isTracked(500)).toBe(true);

    expect(monitor.startedStrayps(500)).toBe(true);
    expect(monitor.killProcess(500)).toBe(false);
    expect(kills).toEqual([]);
  });

  it('does not put a process back into the list that was ended while a scan was waiting', async () => {
    // The candidates were checked against the processes being ended before the scan waited for
    // working directories and memory, up to 10 s (review, 20.11.2026)
    const procs = [agent(100, OTHER, { cpu: 1 }), mcp(101, 100)];
    let release: (value: Map<number, number>) => void = () => {};
    let block = false;
    const kills: number[] = [];
    const monitor = new ProcessMonitor({
      rootDir: REPO,
      selfPid: 999_999,
      killGraceMs: 60_000,
      processLister: async () => procs,
      processKiller: (pid) => {
        kills.push(pid);
        return true;
      },
      processAlive: () => true,
      processAge: () => 600,
      memoryReader: (pids) =>
        block ? new Promise((resolve) => (release = resolve)) : Promise.resolve(new Map(pids.map((pid) => [pid, 1024]))),
    });
    const t0 = 1_000_000;
    await monitor.scan(t0);
    block = true;
    const scanning = monitor.scan(t0 + MEMORY_READ_INTERVAL_MS);
    await new Promise((resolve) => setImmediate(resolve));
    const before = monitor.getProcesses().find((p) => p.pid === 101)!;
    expect(monitor.killProcess(101)).toBe(true);
    release(new Map());
    const list = await scanning;
    expect(list.some((p) => p.pid === 101)).toBe(false);
    expect(before.firstSeenAt).toBe(t0);
    expect(kills).toEqual([101]);
    monitor.stop();
  });

  it('only terminates processes from its own list, never an arbitrary PID', async () => {
    const { monitor, kills } = setup([agent(100, REPO)]);
    await monitor.scan(1_000);

    expect(monitor.killProcess(4242)).toBe(false);
    expect(monitor.killProcess(1)).toBe(false);
    expect(monitor.killProcess(process.pid)).toBe(false);
    expect(kills).toEqual([]);
  });

  it('asks nicely first: SIGTERM, and no SIGKILL if the process exits in time', async () => {
    vi.useFakeTimers();
    const { monitor, kills, alive } = setup([agent(100, REPO)]);
    await monitor.scan(1_000);
    const onKilled = vi.fn();
    monitor.on('process-killed', onKilled);

    expect(monitor.killProcess(100)).toBe(true);
    expect(kills).toEqual([{ pid: 100, signal: 'SIGTERM' }]);
    expect(monitor.getProcesses()).toHaveLength(0);

    alive.delete(100); // it exits cleanly
    await vi.advanceTimersByTimeAsync(3100);
    expect(kills).toHaveLength(1);
    expect(onKilled).toHaveBeenCalledTimes(1);
    expect(onKilled.mock.calls[0][0]).toMatchObject({ pid: 100, signal: 'SIGTERM' });
  });

  it('escalates to SIGKILL when SIGTERM is ignored, and hides the process meanwhile', async () => {
    vi.useFakeTimers();
    const { monitor, kills } = setup([agent(100, REPO)]);
    await monitor.scan(1_000);
    const onKilled = vi.fn();
    monitor.on('process-killed', onKilled);

    monitor.killProcess(100);
    // still running, but not offered for a second kill during the grace period
    expect(await monitor.scan(2_000)).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(3100);
    expect(kills).toEqual([
      { pid: 100, signal: 'SIGTERM' },
      { pid: 100, signal: 'SIGKILL' },
    ]);
    expect(onKilled).toHaveBeenLastCalledWith(
      expect.objectContaining({ pid: 100, signal: 'SIGKILL', escalated: true }),
    );
  });

  it("refuses to end a PID a helper of strayps' own scan has now, before any signal", async () => {
    // Defense in depth before each signal: the age check catches a reused PID only where ps answers
    // (safety review N8, maintainer decision 07.12.2026)
    const helpers = new Set<number>();
    const { monitor, kills } = setup([agent(100, REPO)], { isScanHelper: (pid) => helpers.has(pid) });
    await monitor.scan(1_000);
    helpers.add(100);
    expect(monitor.killProcess(100)).toBe(false);
    expect(kills).toEqual([]);
    helpers.delete(100);
    expect(monitor.killProcess(100)).toBe(true);
    expect(kills).toEqual([{ pid: 100, signal: 'SIGTERM' }]);
  });

  it("sends no SIGKILL when the PID belongs to a helper of strayps' own scan by the end of the grace period", async () => {
    vi.useFakeTimers();
    const helpers = new Set<number>();
    const { monitor, kills } = setup([agent(100, REPO)], { isScanHelper: (pid) => helpers.has(pid) });
    await monitor.scan(1_000);
    monitor.killProcess(100);
    // it ended on SIGTERM, and its PID went to a ps strayps runs now
    helpers.add(100);
    await vi.advanceTimersByTimeAsync(3100);
    expect(kills).toEqual([{ pid: 100, signal: 'SIGTERM' }]);
  });

  it('sends no SIGKILL when the PID belongs to a new process by the end of the grace period', async () => {
    // The process exited on SIGTERM and the system gave its PID to another one within 3 s
    vi.useFakeTimers();
    let age = 3600;
    const { monitor, kills } = setup([agent(100, REPO)], { processAge: () => age });
    await monitor.scan(1_000);
    monitor.killProcess(100);
    age = 1;
    await vi.advanceTimersByTimeAsync(3100);
    expect(kills).toEqual([{ pid: 100, signal: 'SIGTERM' }]);

    // the same, older process still running: SIGKILL as before
    const second = setup([agent(200, REPO)], { processAge: () => 3600 });
    await second.monitor.scan(1_000);
    second.monitor.killProcess(200);
    await vi.advanceTimersByTimeAsync(3100);
    expect(second.kills.map((k) => k.signal)).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('sends no SIGTERM when the PID belongs to a process younger than the one listed', async () => {
    // The list is up to one scan old: the listed process exited and its PID went to a new one
    // before the answer came (external audit, 21.11.2026)
    let age = 1;
    const { monitor, kills } = setup([agent(100, REPO, { etime: '10:00' })], { processAge: () => age });
    await monitor.scan(1_000);
    expect(monitor.killProcess(100)).toBe(false);
    expect(kills).toEqual([]);

    // the listed process itself, older by now
    age = 605;
    expect(monitor.killProcess(100)).toBe(true);
    expect(kills).toEqual([{ pid: 100, signal: 'SIGTERM' }]);
    monitor.stop();
  });

  it('allows 2 s of etime rounding before SIGTERM, and sends nothing to a PID read 3 s younger than listed', async () => {
    // etime has whole seconds; a PID read younger than that names another process
    let age = 597;
    const { monitor, kills } = setup([agent(100, REPO, { etime: '10:00' })], { processAge: () => age });
    await monitor.scan(1_000);
    expect(monitor.killProcess(100)).toBe(false);
    expect(kills).toEqual([]);

    age = 598;
    expect(monitor.killProcess(100)).toBe(true);
    expect(kills).toEqual([{ pid: 100, signal: 'SIGTERM' }]);
    monitor.stop();
  });

  it('waits the whole grace period before it sends SIGKILL', async () => {
    vi.useFakeTimers();
    const { monitor, kills } = setup([agent(100, REPO)], { killGraceMs: 3000 });
    await monitor.scan(1_000);
    monitor.killProcess(100);

    await vi.advanceTimersByTimeAsync(2_999);
    expect(kills.map((k) => k.signal)).toEqual(['SIGTERM']);
    await vi.advanceTimersByTimeAsync(1);
    expect(kills.map((k) => k.signal)).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('never escalates when the grace period is 0', async () => {
    vi.useFakeTimers();
    const { monitor, kills } = setup([agent(100, REPO)], { killGraceMs: 0 });
    await monitor.scan(1_000);
    expect(monitor.killProcess(100)).toBe(true);

    await vi.advanceTimersByTimeAsync(10_000);
    monitor.stop();
    expect(kills).toEqual([{ pid: 100, signal: 'SIGTERM' }]);
  });

  it('sends SIGKILL once when it is asked for directly, and nothing after the grace period', async () => {
    vi.useFakeTimers();
    const { monitor, kills } = setup([agent(100, REPO)]);
    await monitor.scan(1_000);
    expect(monitor.killProcess(100, 'SIGKILL')).toBe(true);

    await vi.advanceTimersByTimeAsync(5_000);
    monitor.stop();
    expect(kills).toEqual([{ pid: 100, signal: 'SIGKILL' }]);
  });

  it('sends no SIGKILL to a PID that a process younger than the SIGTERM took during the grace period', async () => {
    // A process listed 1 s old exits on SIGTERM and its PID goes to a new one: its listed age cannot
    // tell them apart, only the time since SIGTERM can
    vi.useFakeTimers();
    const run = async (ageAtEscalation: number) => {
      let age = 1;
      const kills: Array<NodeJS.Signals | undefined> = [];
      const monitor = new ProcessMonitor({
        rootDir: REPO,
        selfPid: 999_999,
        killGraceMs: 3000,
        processLister: async () => [agent(100, REPO, { etime: '00:01' })],
        processKiller: (_pid, signal) => {
          kills.push(signal);
          return true;
        },
        processAlive: () => true,
        processAge: () => age,
        monotonicNow: () => Date.now(),
      });
      await monitor.scan(Date.now());
      expect(monitor.killProcess(100)).toBe(true);
      age = ageAtEscalation;
      await vi.advanceTimersByTimeAsync(3_000);
      return kills;
    };
    // 3 s after SIGTERM, ps reads a process 1 s old under the PID
    expect(await run(1)).toEqual(['SIGTERM']);
    // the listed process itself, 3 s older by then, is still ended with SIGKILL
    expect(await run(4)).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('places what an agent being ended runs with the nearest agent that is still listed', async () => {
    // agentPid names a monitored agent: pointing at the PID being ended, it took what that agent
    // ran out of the session of the agent above it
    const { monitor } = setup([
      agent(100, REPO, { cpu: 1 }),
      agent(200, REPO, { ppid: 100, cpu: 1 }),
      { pid: 201, ppid: 200, name: 'node', cmd: 'node node_modules/.bin/tsc --watch', cwd: REPO, etime: '02:00' },
      // an agent only its MCP server makes one, with a server of its own
      { pid: 300, ppid: 100, name: 'node', cmd: 'node /opt/runner/main.js', cwd: REPO, etime: '05:00' },
      mcp(301, 300, { cwd: REPO }),
      { pid: 302, ppid: 300, name: 'node', cmd: 'node node_modules/.bin/vite', cwd: REPO, etime: '02:00' },
    ]);
    await monitor.scan(1_000);
    expect(monitor.getProcesses().find((p) => p.pid === 300)).toMatchObject({ category: 'agent', detectedBy: 'mcp-client' });
    expect(monitor.killProcess(200)).toBe(true);
    expect(monitor.killProcess(300)).toBe(true);

    const byPid = new Map((await monitor.scan(3_000)).map((p) => [p.pid, p]));
    expect(byPid.has(200) || byPid.has(300)).toBe(false);
    expect([201, 301, 302].map((pid) => byPid.get(pid)?.agentPid)).toEqual([100, 100, 100]);
    monitor.stop();
  });

  it('reads the real age with ps before SIGTERM and sends nothing to a PID younger than the listed process', async () => {
    // read-only: ps on the parent of this test process, listed as ten days old; the real killer is
    // used, and the suite-wide guard would record a kill that got through
    const monitor = new ProcessMonitor({
      rootDir: REPO,
      selfPid: 999_999,
      processLister: async () => [agent(process.ppid, REPO, { etime: '10-00:00:00' })],
    });
    await monitor.scan(1_000);
    expect(monitor.killProcess(process.ppid)).toBe(false);
    expect(takeBlockedKills()).toEqual([]);
    monitor.stop();
  });

  it('sends no SIGKILL to a PID that a younger process took before SIGTERM, once it can be read', async () => {
    // ps could not read the age before SIGTERM; three seconds later it reads a process younger
    // than the listed one, but older than the SIGTERM
    vi.useFakeTimers();
    const ages: Array<number | undefined> = [undefined, 5];
    const { monitor, kills } = setup([agent(100, REPO, { etime: '10:00' })], { processAge: () => ages.shift() });
    await monitor.scan(1_000);
    expect(monitor.killProcess(100)).toBe(true);
    await vi.advanceTimersByTimeAsync(3100);
    expect(kills).toEqual([{ pid: 100, signal: 'SIGTERM' }]);
  });

  it('ends nothing while the last scan could not read the table, and again once one could', async () => {
    // The list stays after a failed scan (audit 2.A), but ps cannot check a PID then: one reused
    // since the last good scan got SIGTERM (safety review, maintainer decision 30.11.2026)
    const { monitor, kills, setReadable } = setup([agent(100, REPO), agent(200, OTHER)]);
    await monitor.scan(1_000);
    setReadable(false);
    await monitor.scan(3_000);
    expect(monitor.lastScanFailed()).toBe(true);
    expect(monitor.killProcess(100)).toBe(false);
    expect(monitor.killProcess(200, 'SIGKILL')).toBe(false);
    expect(kills).toEqual([]);

    setReadable(true);
    await monitor.scan(5_000);
    expect(monitor.lastScanFailed()).toBe(false);
    expect(monitor.killProcess(100)).toBe(true);
    expect(kills).toEqual([{ pid: 100, signal: 'SIGTERM' }]);
  });

  it('sends no SIGKILL at the end of the grace period while the table cannot be read, and says so', async () => {
    vi.useFakeTimers();
    const { monitor, kills, setReadable } = setup([agent(100, REPO)]);
    await monitor.scan(1_000);
    const skipped = vi.fn();
    monitor.on('escalation-skipped', skipped);
    monitor.killProcess(100);
    setReadable(false);
    await monitor.scan(3_000);
    await vi.advanceTimersByTimeAsync(3_100);
    expect(kills).toEqual([{ pid: 100, signal: 'SIGTERM' }]);
    expect(skipped).toHaveBeenCalledTimes(1);
    expect(skipped).toHaveBeenCalledWith(expect.objectContaining({ pid: 100 }));
    expect(monitor.getTerminatingPids()).toEqual([]);
  });

  it('sends no SIGTERM when ps cannot read the age right now, even after a good scan, and refuses until the next one', async () => {
    // The last scan read the table, then ps stopped answering (process limit reached): the age
    // check passed unread and SIGTERM went to whatever has the PID now (safety review, 30.11.2026)
    let psWorks = true;
    const { monitor, kills } = setup([agent(100, REPO), agent(200, OTHER)], {
      processAge: () => {
        if (!psWorks) throw Object.assign(new Error('spawnSync /bin/ps EAGAIN'), { code: 'EAGAIN' });
        return 600;
      },
    });
    await monitor.scan(1_000);
    psWorks = false;
    expect(monitor.killProcess(100)).toBe(false);
    expect(monitor.lastScanFailed()).toBe(true);
    psWorks = true;
    // the list is still the one ps could not check: refused until a scan succeeds
    expect(monitor.killProcess(200)).toBe(false);
    expect(kills).toEqual([]);

    await monitor.scan(3_000);
    expect(monitor.killProcess(100)).toBe(true);
    expect(kills).toEqual([{ pid: 100, signal: 'SIGTERM' }]);
  });

  it('sends no SIGKILL when ps cannot read the age at the end of the grace period, though the last scan succeeded', async () => {
    vi.useFakeTimers();
    let psWorks = true;
    const { monitor, kills } = setup([agent(100, REPO)], {
      processAge: () => {
        if (!psWorks) throw Object.assign(new Error('spawnSync /bin/ps EAGAIN'), { code: 'EAGAIN' });
        return 600;
      },
    });
    await monitor.scan(1_000);
    const skipped = vi.fn();
    monitor.on('escalation-skipped', skipped);
    expect(monitor.killProcess(100)).toBe(true);
    psWorks = false;
    await vi.advanceTimersByTimeAsync(3_100);
    expect(kills).toEqual([{ pid: 100, signal: 'SIGTERM' }]);
    expect(skipped).toHaveBeenCalledTimes(1);
    expect(monitor.lastScanFailed()).toBe(true);
  });

  it('sends nothing to a PID that ps reports gone, and leaves kill unlocked', async () => {
    // "gone" counted as "unknown" and the check passed: a PID reused since got the signal
    // (safety review, 30.11.2026)
    let age: number | 'gone' = 'gone';
    const { monitor, kills } = setup([agent(100, REPO), agent(200, OTHER)], { processAge: () => age });
    await monitor.scan(1_000);
    expect(monitor.killProcess(100)).toBe(false);
    expect(monitor.lastScanFailed()).toBe(false);
    age = 600;
    expect(monitor.killProcess(200)).toBe(true);
    expect(kills).toEqual([{ pid: 200, signal: 'SIGTERM' }]);
  });

  it('sends no SIGKILL when ps reports the PID gone at the end of the grace period', async () => {
    vi.useFakeTimers();
    let age: number | 'gone' = 600;
    const { monitor, kills } = setup([agent(100, REPO)], { processAge: () => age });
    await monitor.scan(1_000);
    const skipped = vi.fn();
    monitor.on('escalation-skipped', skipped);
    expect(monitor.killProcess(100)).toBe(true);
    // processAlive still says yes: the process exited right after, or the PID went on
    age = 'gone';
    await vi.advanceTimersByTimeAsync(3_100);
    expect(kills).toEqual([{ pid: 100, signal: 'SIGTERM' }]);
    expect(skipped).not.toHaveBeenCalled();
  });

  it('sends nothing but SIGTERM when it stops inside the grace period', async () => {
    // stop() sent SIGKILL at once: "kill, yes, exit" ended a process milliseconds after SIGTERM,
    // before it could clean up (audit 2.B, 30.11.2026)
    vi.useFakeTimers();
    const { monitor, kills } = setup([agent(100, REPO)]);
    await monitor.scan(1_000);
    monitor.killProcess(100);
    monitor.stop();
    expect(kills).toEqual([{ pid: 100, signal: 'SIGTERM' }]);
    expect(monitor.getTerminatingPids()).toEqual([100]);
  });

  it('waits out the rest of the grace period after it stops, then sends SIGKILL once and settles', async () => {
    vi.useFakeTimers();
    const { monitor, kills } = setup([agent(100, REPO)]);
    await monitor.scan(1_000);
    monitor.killProcess(100);
    monitor.stop();
    let settled = false;
    void monitor.settleTerminations().then(() => (settled = true));

    await vi.advanceTimersByTimeAsync(2_999);
    expect(kills.map((k) => k.signal)).toEqual(['SIGTERM']);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(kills.map((k) => k.signal)).toEqual(['SIGTERM', 'SIGKILL']);
    await vi.advanceTimersByTimeAsync(100);
    expect(settled).toBe(true);
    expect(monitor.getTerminatingPids()).toEqual([]);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(kills).toHaveLength(2);
  });

  it('settles without SIGKILL as soon as the process exits within the grace period', async () => {
    vi.useFakeTimers();
    const { monitor, kills, alive } = setup([agent(100, REPO)]);
    await monitor.scan(1_000);
    monitor.killProcess(100);
    monitor.stop();
    let settled = false;
    void monitor.settleTerminations().then(() => (settled = true));

    await vi.advanceTimersByTimeAsync(500);
    expect(settled).toBe(false);
    alive.delete(100);
    await vi.advanceTimersByTimeAsync(150);
    expect(settled).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(kills).toEqual([{ pid: 100, signal: 'SIGTERM' }]);
  });

  it('drops a process that has already exited as soon as it is asked to settle, before any timer', async () => {
    // the shutdown names what it waits for right after asking: never a process that is gone
    const { monitor, alive } = setup([agent(100, REPO), agent(200, REPO)]);
    await monitor.scan(1_000);
    monitor.killProcess(100);
    monitor.killProcess(200);
    alive.delete(100);
    monitor.stop();
    const settled = monitor.settleTerminations();
    expect(monitor.getTerminatingPids()).toEqual([200]);
    alive.delete(200);
    await settled;
    expect(monitor.getTerminatingPids()).toEqual([]);
  });

  it('settles at once when nothing is being ended, or the grace period is 0', async () => {
    vi.useFakeTimers();
    const settledAtOnce = async (monitor: ProcessMonitor) => {
      let settled = false;
      void monitor.settleTerminations().then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(0);
      return settled;
    };
    const idle = setup([agent(100, REPO)]);
    await idle.monitor.scan(1_000);
    idle.monitor.stop();
    expect(await settledAtOnce(idle.monitor)).toBe(true);

    const noGrace = setup([agent(100, REPO)], { killGraceMs: 0 });
    await noGrace.monitor.scan(1_000);
    noGrace.monitor.killProcess(100);
    noGrace.monitor.stop();
    expect(await settledAtOnce(noGrace.monitor)).toBe(true);
    expect(noGrace.kills).toEqual([{ pid: 100, signal: 'SIGTERM' }]);
  });

  it('sends no SIGKILL after it stops when the PID belongs to a new process by the end of the grace period', async () => {
    vi.useFakeTimers();
    let age = 3600;
    const { monitor, kills } = setup([agent(100, REPO)], { processAge: () => age });
    await monitor.scan(1_000);
    monitor.killProcess(100);
    monitor.stop();
    let settled = false;
    void monitor.settleTerminations().then(() => (settled = true));
    age = 1;
    await vi.advanceTimersByTimeAsync(3_100);
    expect(settled).toBe(true);
    expect(kills).toEqual([{ pid: 100, signal: 'SIGTERM' }]);
  });

  it('pauses only the agents of the watched repository and what they started, and resumes them', async () => {
    const { monitor, kills } = setup([
      agent(100, REPO, { cpu: 1 }),
      mcp(101, 100, { cwd: '/' }),
      // a test watcher the agent started
      { pid: 102, ppid: 100, name: 'node', cmd: 'node node_modules/.bin/vitest', cwd: REPO, cpu: 1, etime: '02:00' },
      agent(200, OTHER, { cpu: 1 }),
      mcp(201, 200, { cwd: OTHER }),
      // the developer's own dev server, started from a terminal in the same repository
      { pid: 10, ppid: 1, name: 'zsh', cmd: '-zsh' },
      { pid: 300, ppid: 10, name: 'node', cmd: `node ${REPO}/node_modules/.bin/tsx watch server.ts`, cwd: REPO, cpu: 1 },
      // an MCP server of the editor, which is not an agent and must not lose its tools
      { pid: 500, ppid: 1, name: 'Code Helper (Plugin)', cmd: '/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)' },
      mcp(501, 500, { cwd: REPO }),
    ]);
    await monitor.scan(1_000);

    expect(monitor.getPauseTargets().map((p) => p.pid).sort((a, b) => a - b)).toEqual([100, 101, 102]);
    expect(monitor.pauseTargets().pids.sort((a, b) => a - b)).toEqual([100, 101, 102]);
    // held, not terminated: nothing leaves the list, nothing is killed
    expect(kills.map((k) => `${k.pid}:${k.signal}`).sort()).toEqual(['100:SIGSTOP', '101:SIGSTOP', '102:SIGSTOP']);
    // the developer's dev server is not even listed: no agent started it
    expect(monitor.getProcesses().map((p) => p.pid).sort((a, b) => a - b)).toEqual([100, 101, 102, 200, 201, 501]);
    expect(monitor.getPausedPids().sort((a, b) => a - b)).toEqual([100, 101, 102]);
    // pausing again holds nothing twice
    expect(monitor.pauseTargets().pids).toEqual([]);

    expect(monitor.resumePaused().sort((a, b) => a - b)).toEqual([100, 101, 102]);
    expect(kills.slice(3).map((k) => `${k.pid}:${k.signal}`).sort()).toEqual(['100:SIGCONT', '101:SIGCONT', '102:SIGCONT']);
    expect(monitor.getPausedPids()).toEqual([]);
  });

  it('continues only the held process it ends, never what pause held below it', async () => {
    // Continuing the held children would let work run again that the person had stopped, by a
    // kill they confirmed for another process (maintainer decision, 22.11.2026). They stay held and
    // listed until resume, or until they are ended themselves.
    const { monitor, kills } = setup([
      agent(100, REPO, { cpu: 1 }),
      { pid: 102, ppid: 100, name: 'node', cmd: 'node node_modules/.bin/vite', cwd: REPO, etime: '02:00' },
      { pid: 103, ppid: 102, name: 'node', cmd: 'node vite-worker.js', cwd: REPO, etime: '02:00' },
      { pid: 104, ppid: 102, name: 'bash', cmd: 'bash -c esbuild', cwd: REPO, etime: '00:01' },
    ]);
    await monitor.scan(1_000);
    expect(monitor.pauseTargets(monitor.getPauseTargets()).pids.sort()).toEqual([100, 102, 103, 104]);
    kills.length = 0;

    expect(monitor.killProcess(102)).toBe(true);
    expect(kills.map((k) => `${k.pid}:${k.signal}`)).toEqual(['102:SIGTERM', '102:SIGCONT']);
    expect(monitor.getPausedPids().sort()).toEqual([100, 103, 104]);
    await monitor.scan(3_000);
    expect(monitor.getProcesses().filter((p) => p.paused).map((p) => p.pid).sort()).toEqual([100, 103, 104]);
    monitor.resumePaused();
  });

  it('never leaves an agent held when strayps stops', async () => {
    const { monitor, kills } = setup([agent(100, REPO, { cpu: 1 })]);
    await monitor.scan(1_000);
    monitor.pauseTargets();
    monitor.stop();
    expect(kills.map((k) => k.signal)).toEqual(['SIGSTOP', 'SIGCONT']);
  });

  it('does not report a held process as frozen, and says why it is quiet', async () => {
    const { monitor } = setup([agent(100, REPO, { cpu: 1 }), mcp(101, 100, { cwd: '/' })]);
    const onFrozen = vi.fn();
    monitor.on('process-frozen', onFrozen);
    const t0 = 5_000_000;
    await monitor.scan(t0);
    monitor.pauseTargets();
    const list = await monitor.scan(t0 + 10 * 60_000);
    for (const proc of list) {
      expect(proc.paused).toBe(true);
      expect(['IDLE', 'STANDBY', 'ACTIVE']).toContain(proc.status);
      expect(proc.reason).toBe('Paused by strayps; resume continues it');
    }
    expect(onFrozen).not.toHaveBeenCalled();
  });

  it('the default killer cannot reach a real process from inside the test suite', async () => {
    const monitor = new ProcessMonitor({
      rootDir: REPO,
      selfPid: 999_999,
      // listed no older than it is: the age check before SIGTERM reads the real one
      processLister: async () => [agent(process.ppid, REPO, { etime: '00:00' })],
      // no processKiller: this is the real one
    });
    await monitor.scan(1_000);

    expect(monitor.killProcess(process.ppid)).toBe(false);
    expect(takeBlockedKills()).toEqual([{ pid: process.ppid, signal: 'SIGTERM' }]);
    monitor.stop();
  });
});
