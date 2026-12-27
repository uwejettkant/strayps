import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProcessMonitor } from '../src/core/process-monitor.js';
import { PS_MAIN_ARGS, runHelper } from '../src/core/processes/system.js';
import type { PauseOutcome, RawProcessInfo } from '../src/core/processes/types.js';
import { makeFakePs } from './helpers/fake-ps.js';
import { agent, mcp, OTHER, REPO, setup, VSCODE_HELPER } from './helpers/processes.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('pause without a current repository', () => {
  it('holds nothing: no process is a pause target, and a confirmation from before holds nothing either', async () => {
    // Started in ~, pause offered every session of the machine but the one that started strayps
    const procs = [
      agent(100, REPO, { cpu: 3 }),
      mcp(101, 100),
      // a tool call: not listed, held with its agent in a repository
      { pid: 102, ppid: 100, name: 'zsh', cmd: 'zsh -c npm test', etime: '00:02' },
      agent(200, OTHER, { cpu: 1 }),
      // no repository is not the directory strayps was started in either
      agent(300, process.cwd(), { cpu: 1 }),
    ];
    const { monitor, kills } = setup(procs, { rootDir: null });
    const t0 = 1_000_000;
    for (const offsetMs of [0, 46_000, 3600_000]) {
      const list = await monitor.scan(t0 + offsetMs);
      expect(list.filter((p) => p.pauseTarget || p.inWatchedRepo)).toEqual([]);
      expect(monitor.getPauseTargets()).toEqual([]);
      expect(monitor.pauseTargets()).toMatchObject({ pids: [], alsoHeld: [] });
    }
    // what a repository-mode strayps would have shown for the same table
    const { monitor: inRepo } = setup(procs);
    await inRepo.scan(t0);
    const shownInRepo = inRepo.getPauseTargets();
    expect(shownInRepo.map((t) => t.pid).sort()).toEqual([100, 101, 102]);

    expect(monitor.pauseTargets(shownInRepo).pids).toEqual([]);
    expect(kills.filter((k) => k.signal === 'SIGSTOP')).toEqual([]);
    expect(monitor.getPausedPids()).toEqual([]);
  });
});

/**
 * Like `setup`, with a monotonic clock the test moves by hand, far from the wall clock the scans
 * are given. `onLook` runs each time pause reads the process table again.
 */
function clocked(
  procs: RawProcessInfo[],
  options: {
    processAges?: (pids: number[]) => Map<number, number>;
    onLook?: (clock: { now: number }) => void;
    /** how long each read of the process table takes on the monotonic clock, after ps sampled it */
    listMs?: number;
  } = {},
) {
  const clock = { now: 50_000 };
  const kills: Array<{ pid: number; signal: NodeJS.Signals | undefined }> = [];
  const alive = new Set(procs.map((p) => p.pid));
  const refused = new Set<number>();
  const contRefused = new Set<number>();
  const table = [...procs];
  const living = () => table.filter((p) => alive.has(p.pid)).map((p) => ({ ...p }));
  const monitor = new ProcessMonitor({
    rootDir: REPO,
    selfPid: 999_999,
    processLister: async () => {
      const rows = living();
      clock.now += options.listMs ?? 0;
      return rows;
    },
    processKiller: (pid, signal) => {
      kills.push({ pid, signal });
      if (signal === 'SIGSTOP' && refused.has(pid)) return false;
      if (signal === 'SIGCONT' && contRefused.has(pid)) return false;
      return alive.has(pid);
    },
    processAlive: (pid) => alive.has(pid),
    processAges: options.processAges,
    processTree: () => {
      options.onLook?.(clock);
      return living();
    },
    monotonicNow: () => clock.now,
  });
  return { monitor, kills, procs: table, alive, clock, refused, contRefused };
}

describe('ProcessMonitor pause and exit', () => {
  it('continues the processes it holds when strayps exits in any way, also by a crash', async () => {
    // The shutdown path resumed them, but a crash ended the process with them still stopped
    const { monitor, kills } = setup([agent(100, REPO, { cpu: 1 }), mcp(101, 100, { cwd: '/' })]);
    await monitor.scan(1_000);
    const before = process.listeners('exit');
    expect(monitor.pauseTargets().pids.sort((a, b) => a - b)).toEqual([100, 101]);
    const added = process.listeners('exit').filter((listener) => !before.includes(listener));
    expect(added).toHaveLength(1);

    // what process.exit() from the crash handler, or an uncaught exception, runs
    (added[0] as () => void)();
    expect(kills.filter((k) => k.signal === 'SIGCONT').map((k) => k.pid).sort((a, b) => a - b)).toEqual([100, 101]);
    expect(monitor.getPausedPids()).toEqual([]);
    expect(process.listeners('exit').filter((listener) => !before.includes(listener))).toEqual([]);
  });

  it('does not hold a PID that names a younger process by the time pause acts', async () => {
    // The list is up to one scan old. A process held under a reused PID would be taken for a new one
    // by the next scan, dropped from what strayps holds and never continued (external audit, 21.11.2026)
    let ages = new Map<number, number>();
    const { monitor, kills } = setup([agent(100, REPO), mcp(101, 100, { cwd: '/' })], { processAges: () => ages });
    await monitor.scan(1_000);
    ages = new Map([[100, 600], [101, 1]]);
    monitor.pauseTargets();
    expect(kills).toEqual([{ pid: 100, signal: 'SIGSTOP' }]);
    monitor.resumePaused();
  });

  it('keeps listing and holding a paused process that loses its place in the tree, and continues it', async () => {
    // A held browser whose MCP server was ended moved to PID 1, left the list, left the set of
    // held processes, and stayed stopped: resume and the exit hook no longer knew it (review, 20.11.2026)
    const { monitor, kills, procs, alive } = setup([
      agent(100, REPO, { cpu: 1 }),
      mcp(101, 100, { cwd: '/' }),
      { pid: 121, ppid: 101, name: 'Chromium', cmd: 'Chromium --headless', etime: '05:00' },
    ]);
    const t0 = 1_000_000;
    await monitor.scan(t0);
    expect(monitor.pauseTargets().pids.sort((a, b) => a - b)).toEqual([100, 101, 121]);

    alive.delete(101);
    Object.assign(procs.find((p) => p.pid === 121)!, { ppid: 1, pgid: 101, etime: '05:02' });
    const held = (await monitor.scan(t0 + 2_000)).find((p) => p.pid === 121);
    expect(held).toMatchObject({ paused: true });
    expect(monitor.getPausedPids()).toContain(121);

    expect(monitor.resumePaused()).toContain(121);
    expect(kills.filter((k) => k.signal === 'SIGCONT').map((k) => k.pid)).toContain(121);
  });

  it('holds the whole tree of this repository\'s agents, shells and young tool calls included, and lists what it holds', async () => {
    // A tool call younger than 5 s, and the shell running a loop around it, kept running while
    // the agent was held: neither was listed, so neither was held (review, 20.11.2026)
    const { monitor, kills } = setup([
      agent(100, REPO, { cpu: 1 }),
      { pid: 105, ppid: 100, name: 'bash', cmd: 'bash -c while true; do rm -f out.txt; sleep 1; done', cwd: REPO, etime: '01:00' },
      { pid: 106, ppid: 105, name: 'sleep', cmd: 'sleep 1', cwd: REPO, etime: '00:00' },
      agent(200, OTHER, { cpu: 1 }),
      { pid: 201, ppid: 200, name: 'node', cmd: 'node node_modules/.bin/vite', cwd: OTHER, etime: '01:00' },
    ]);
    const t0 = 1_000_000;
    const listed = await monitor.scan(t0);
    expect(listed.some((p) => p.pid === 105 || p.pid === 106)).toBe(false);

    const targets = monitor.getPauseTargets();
    expect(targets.map((t) => [t.pid, t.listed]).sort()).toEqual([[100, true], [105, false], [106, false]]);
    expect(targets.find((t) => t.pid === 105)?.cmd).toContain('bash -c while true');
    expect(monitor.pauseTargets().pids.sort((a, b) => a - b)).toEqual([100, 105, 106]);
    expect(kills.map((k) => k.pid).sort((a, b) => a - b)).toEqual([100, 105, 106]);

    // what is held stays in view until it is continued
    const byPid = new Map((await monitor.scan(t0 + 2_000)).map((p) => [p.pid, p]));
    expect(byPid.get(105)).toMatchObject({ paused: true, category: 'child', agentPid: 100 });
    expect(byPid.get(106)).toMatchObject({ paused: true, category: 'child' });
    expect(monitor.resumePaused().sort((a, b) => a - b)).toEqual([100, 105, 106]);
  });

  it('never holds strayps itself, its wrappers, the agent that started it or what it runs, while still holding other agents in the repo', async () => {
    // Holding the agent that spawned strayps freezes whatever owns strayps's stdin/stdout, leaving
    // no way to resume (maintainer decision, 22.11.2026)
    const { monitor, kills } = setup(
      [
        agent(100, REPO, { cpu: 1 }),
        mcp(101, 100, { cwd: REPO }),
        { pid: 105, ppid: 100, name: 'bash', cmd: 'bash -c sleep 30', cwd: REPO, etime: '00:01' },
        { pid: 140, ppid: 100, name: 'node', cmd: `node ${REPO}/node_modules/.bin/tsx src/cli.ts watch`, etime: '20:00' },
        { pid: 141, ppid: 140, name: 'node', cmd: 'node src/cli.ts watch', etime: '20:00' },
        { pid: 142, ppid: 141, name: 'lsof', cmd: 'lsof -a -d cwd -p 100', etime: '00:00' },
        // another agent in this repo, and a sub-agent started by 100 on another branch, are still held
        agent(160, REPO, { ppid: 100, cpu: 1 }),
        agent(200, REPO, { cpu: 1 }),
        mcp(201, 200, { cwd: REPO }),
      ],
      { selfPid: 141 },
    );
    const listed = await monitor.scan(1_000);
    // the launching agent stays visible in the list, just not a pause target
    expect(listed.find((p) => p.pid === 100)).toMatchObject({ category: 'agent', inWatchedRepo: true, pauseTarget: false });
    expect(monitor.getPauseTargets().map((t) => t.pid).sort((a, b) => a - b)).toEqual([160, 200, 201]);
    expect(monitor.pauseTargets().pids.sort((a, b) => a - b)).toEqual([160, 200, 201]);
    expect(kills.map((k) => k.pid).sort((a, b) => a - b)).toEqual([160, 200, 201]);
    // hold() refuses strayps, its wrapper and the agent that started it, whatever offers them:
    // every SIGSTOP goes through there
    const internals = monitor as unknown as { hold(pid: number, elapsedSec: number, at: number): boolean };
    expect([141, 140, 100].map((pid) => internals.hold(pid, 1200, 0))).toEqual([false, false, false]);
    expect(kills.map((k) => k.pid).sort((a, b) => a - b)).toEqual([160, 200, 201]);
    monitor.resumePaused();
  });

  it('never holds a helper program strayps runs for a scan, by the PID it has while it runs', async () => {
    // A helper (ps, lsof, footprint) can get the PID of a process that ended since the last scan.
    // Held, it never answers, and the scan waits for it until resume or exit (safety review of
    // H1, 06.12.2026). A real helper, started the way a scan starts one; the monitor knows it by
    // default. Only the fake killer below is ever asked to signal it.
    const ps = makeFakePs();
    ps.setMode('hangs');
    const running = runHelper(ps.bin, PS_MAIN_ARGS, { timeoutMs: 1500, killGraceMs: 200 });
    await vi.waitFor(() => expect(ps.pids()).toHaveLength(1));
    const [helper] = ps.pids();
    // the last scan saw a tool call of the agent under that PID; ps cannot answer pause's own look
    const { monitor, kills } = setup(
      [agent(100, REPO, { cpu: 1 }), { pid: helper, ppid: 100, name: 'sh', cmd: 'sh -c make', etime: '00:01' }],
      { processTree: () => undefined },
    );
    await monitor.scan();
    expect(monitor.getPauseTargets().map((t) => t.pid)).toEqual([100, helper]);

    expect(monitor.pauseTargets()).toMatchObject({ pids: [100], alsoHeld: [], notHeld: [helper] });
    expect(kills).toEqual([{ pid: 100, signal: 'SIGSTOP' }]);
    monitor.resumePaused();
    await expect(running).rejects.toThrow('timed out after 1.5 s');
  });

  it('keeps holding processes when the system wall clock jumps forward relative to monotonic ps etime', async () => {
    // On Linux ps measures etime with a monotonic clock: a forward system-clock jump (NTP, VM sync)
    // made expected age jump ahead of etime, so stillHeld forgot the hold and left the process stopped
    vi.useFakeTimers();
    let ages = new Map<number, number>([
      [100, 602],
      [105, 62],
    ]);
    const { monitor, procs } = setup(
      [
        agent(100, REPO, { cpu: 1 }),
        { pid: 105, ppid: 100, name: 'bash', cmd: 'bash -c make', cwd: REPO, etime: '01:00' },
      ],
      { processAges: () => ages },
    );
    await monitor.scan();
    const asked = monitor.getPauseTargets();

    // 2 real seconds pass, but the system wall clock jumps forward by 60 seconds before the user answers
    vi.advanceTimersByTime(2_000);
    vi.setSystemTime(Date.now() + 60_000);
    expect(monitor.pauseTargets(asked)).toMatchObject({ pids: [100, 105], gone: [] });

    // another 2 real seconds pass and the wall clock jumps forward by another 60 seconds; ps etime only grew by 4 s
    vi.advanceTimersByTime(2_000);
    vi.setSystemTime(Date.now() + 60_000);
    procs[0].etime = '10:04';
    procs[1].etime = '01:04';
    const list = await monitor.scan();
    expect(monitor.getPausedPids().sort((a, b) => a - b)).toEqual([100, 105]);
    expect(list.find((p) => p.pid === 105)).toMatchObject({ paused: true });

    // and a backward wall-clock jump keeps them held too
    vi.advanceTimersByTime(2_000);
    vi.setSystemTime(Date.now() - 120_000);
    procs[0].etime = '10:06';
    procs[1].etime = '01:06';
    await monitor.scan();
    expect(monitor.getPausedPids().sort((a, b) => a - b)).toEqual([100, 105]);

    // a real PID reuse is still detected and forgotten
    vi.advanceTimersByTime(2_000);
    procs[0].etime = '10:08';
    Object.assign(procs[1], { ppid: 1, pgid: 1, name: 'cupsd', cmd: '/usr/sbin/cupsd', etime: '00:01' });
    await monitor.scan();
    expect(monitor.getPausedPids()).toEqual([100]);
    expect(monitor.resumePaused()).toEqual([100]);
  });

  it('does not count a new process as held when the PID it held was handed on', async () => {
    const { monitor, procs } = setup([
      agent(100, REPO, { cpu: 1 }),
      { pid: 105, ppid: 100, name: 'bash', cmd: 'bash -c make', cwd: REPO, etime: '01:00' },
    ]);
    const t0 = 1_000_000;
    await monitor.scan(t0);
    monitor.pauseTargets();
    // 105 ended, and an unrelated process got the PID
    Object.assign(procs.find((p) => p.pid === 105)!, { ppid: 1, pgid: 1, name: 'cupsd', cmd: '/usr/sbin/cupsd', etime: '00:01' });
    const list = await monitor.scan(t0 + 2_000);
    expect(list.some((p) => p.pid === 105)).toBe(false);
    expect(monitor.getPausedPids()).toEqual([100]);
  });

  describe('a hold made without reading the age (safety review H1, maintainer decision 06.12.2026)', () => {
    // While ps gives no age, pause still holds what the last scan listed: the PID may name another
    // process by then. The next scan sees a younger process under it and forgets the hold; without
    // a SIGCONT that process stayed stopped for good
    const shownThenReused = (ages?: Map<number, number>) =>
      clocked(
        [agent(100, REPO, { cpu: 1 }), { pid: 105, ppid: 100, name: 'bash', cmd: 'bash -c make', cwd: REPO, etime: '10:00' }],
        { processAges: () => ages ?? new Map() },
      );

    it('continues the process it stopped when the PID had passed to it before the hold', async () => {
      const { monitor, kills, procs, clock } = shownThenReused();
      await monitor.scan(1_000_000);
      const shown = monitor.getPauseTargets();
      // 105 ended while the question was open; cupsd got its PID 5 s before the answer, and pause,
      // without an age, stops cupsd. What counts is the time of the hold, not of the scan
      clock.now += 5_000;
      Object.assign(procs[1], { ppid: 1, pgid: 1, name: 'cupsd', cmd: '/usr/sbin/cupsd', etime: '00:00' });
      clock.now += 5_000;
      expect(monitor.pauseTargets(shown).pids).toEqual([100, 105]);
      const continued = vi.fn();
      monitor.on('held-pid-continued', continued);

      clock.now += 2_000;
      procs[0].etime = '10:12';
      procs[1].etime = '00:07';
      await monitor.scan(1_012_000);
      expect(kills.filter((k) => k.pid === 105).map((k) => k.signal)).toEqual(['SIGSTOP', 'SIGCONT']);
      expect(continued.mock.calls).toEqual([[{ pid: 105, name: 'cupsd' }]]);
      expect(monitor.getPausedPids()).toEqual([100]);
      monitor.resumePaused();
    });

    it('continues it at the edge of etime rounding: started up to 2 s after the hold', async () => {
      const { monitor, kills, procs, clock } = shownThenReused();
      await monitor.scan(1_000_000);
      monitor.pauseTargets(monitor.getPauseTargets());
      // 4 s after the hold the PID names a process ps reads 2 s old: it may have run at the hold
      clock.now += 4_000;
      procs[0].etime = '10:04';
      Object.assign(procs[1], { ppid: 1, pgid: 1, name: 'cupsd', cmd: '/usr/sbin/cupsd', etime: '00:02' });
      await monitor.scan(1_004_000);
      expect(kills.filter((k) => k.pid === 105).map((k) => k.signal)).toEqual(['SIGSTOP', 'SIGCONT']);
      monitor.resumePaused();
    });

    it('leaves alone a process that got the PID only after the hold: strayps never stopped it', async () => {
      const { monitor, kills, procs, clock } = shownThenReused();
      await monitor.scan(1_000_000);
      monitor.pauseTargets(monitor.getPauseTargets());
      const reused = vi.fn();
      monitor.on('held-pid-continued', reused);
      // the held bash ended; 4 s after the hold a process 1 s old has the PID
      clock.now += 4_000;
      procs[0].etime = '10:04';
      Object.assign(procs[1], { ppid: 1, pgid: 1, name: 'cupsd', cmd: '/usr/sbin/cupsd', etime: '00:01' });
      await monitor.scan(1_004_000);
      expect(kills.filter((k) => k.pid === 105).map((k) => k.signal)).toEqual(['SIGSTOP']);
      expect(reused.mock.calls).toEqual([]);
      expect(monitor.getPausedPids()).toEqual([100]);
      monitor.resumePaused();
    });

    it('continues it too when it was held by the look at the last scan that follows the agents', async () => {
      let lookFails = false;
      const { monitor, kills, procs, clock, alive } = clocked([agent(100, REPO, { cpu: 1 })], {
        onLook: () => {
          if (lookFails) throw new Error('ps: EAGAIN');
        },
        // ps reads the agent's age, and has none for 106
        processAges: () => new Map([[100, 602]]),
      });
      await monitor.scan(1_000_000);
      const shown = monitor.getPauseTargets();
      // after the question the agent started 106, which the next scan saw
      procs.push({ pid: 106, ppid: 100, name: 'bash', cmd: 'bash -c test', cwd: REPO, etime: '00:30' });
      alive.add(106);
      clock.now += 2_000;
      procs[0].etime = '10:02';
      await monitor.scan(1_002_000);
      // then 106 ended and cupsd got its PID; ps answers neither the look nor the ages
      Object.assign(procs[1], { ppid: 1, pgid: 1, name: 'cupsd', cmd: '/usr/sbin/cupsd', etime: '00:01' });
      lookFails = true;
      expect(monitor.pauseTargets(shown)).toMatchObject({ pids: [100, 106], alsoHeld: [106] });

      lookFails = false;
      clock.now += 2_000;
      procs[0].etime = '10:04';
      procs[1].etime = '00:03';
      await monitor.scan(1_004_000);
      expect(kills.filter((k) => k.pid === 106).map((k) => k.signal)).toEqual(['SIGSTOP', 'SIGCONT']);
      expect(monitor.getPausedPids()).toEqual([100]);
      monitor.resumePaused();
    });

    it('judges by the time ps started reading, so a slow ps cannot leave the process it stopped stopped', async () => {
      // each read of the table takes 2.5 s after ps sampled the ages (a loaded machine, where ps
      // also gave no ages): measured from when the list arrived, cupsd looked born after the hold
      const { monitor, kills, procs, clock } = clocked(
        [agent(100, REPO, { cpu: 1 }), { pid: 105, ppid: 100, name: 'bash', cmd: 'bash -c make', cwd: REPO, etime: '10:00' }],
        { processAges: () => new Map(), listMs: 2_500 },
      );
      await monitor.scan(1_000_000);
      const shown = monitor.getPauseTargets();
      // cupsd got the PID as the list arrived; 0.5 s later pause stops it
      Object.assign(procs[1], { ppid: 1, pgid: 1, name: 'cupsd', cmd: '/usr/sbin/cupsd', etime: '00:00' });
      clock.now += 500;
      expect(monitor.pauseTargets(shown).pids).toEqual([100, 105]);
      // ps samples 3 s after the hold: cupsd is 3.5 s old and reads 00:03
      clock.now += 3_000;
      procs[0].etime = '10:06';
      procs[1].etime = '00:03';
      await monitor.scan(1_006_000);
      expect(kills.filter((k) => k.pid === 105).map((k) => k.signal)).toEqual(['SIGSTOP', 'SIGCONT']);
      expect(monitor.getPausedPids()).toEqual([100]);
      monitor.resumePaused();
    });

    it('takes a PID ps left out of its answer for one held without an age, also when it gave the others', async () => {
      // ps exits 1 when one PID of its list is gone and still prints the others
      const { monitor, kills, procs, clock } = shownThenReused(new Map([[100, 600]]));
      await monitor.scan(1_000_000);
      const shown = monitor.getPauseTargets();
      // argv[0] is chosen by the process itself, and can hold a token
      Object.assign(procs[1], { ppid: 1, pgid: 1, name: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', cmd: 'x', etime: '00:01' });
      expect(monitor.pauseTargets(shown).pids).toEqual([100, 105]);
      const continued = vi.fn();
      monitor.on('held-pid-continued', continued);
      clock.now += 2_000;
      procs[0].etime = '10:02';
      procs[1].etime = '00:03';
      await monitor.scan(1_002_000);
      expect(kills.filter((k) => k.pid === 105).map((k) => k.signal)).toEqual(['SIGSTOP', 'SIGCONT']);
      expect(continued.mock.calls).toEqual([[{ pid: 105, name: '[redacted]' }]]);
      monitor.resumePaused();
    });

    it('logs nothing as continued when the SIGCONT found no process', async () => {
      const { monitor, kills, procs, clock, contRefused } = shownThenReused();
      await monitor.scan(1_000_000);
      const shown = monitor.getPauseTargets();
      Object.assign(procs[1], { ppid: 1, pgid: 1, name: 'cupsd', cmd: '/usr/sbin/cupsd', etime: '00:01' });
      monitor.pauseTargets(shown);
      const continued = vi.fn();
      monitor.on('held-pid-continued', continued);
      // cupsd exits between the read of the table and the SIGCONT
      contRefused.add(105);
      clock.now += 2_000;
      procs[0].etime = '10:02';
      procs[1].etime = '00:03';
      await monitor.scan(1_002_000);
      expect(kills.filter((k) => k.pid === 105).map((k) => k.signal)).toEqual(['SIGSTOP', 'SIGCONT']);
      expect(continued.mock.calls).toEqual([]);
      expect(monitor.getPausedPids()).toEqual([100]);
      monitor.resumePaused();
    });

    it('sends no SIGCONT for a hold whose age was read: the process it stopped was the one shown', async () => {
      const { monitor, kills, procs, clock } = shownThenReused(new Map([[100, 600], [105, 600]]));
      await monitor.scan(1_000_000);
      monitor.pauseTargets(monitor.getPauseTargets());
      clock.now += 4_000;
      procs[0].etime = '10:04';
      Object.assign(procs[1], { ppid: 1, pgid: 1, name: 'cupsd', cmd: '/usr/sbin/cupsd', etime: '00:05' });
      await monitor.scan(1_004_000);
      expect(kills.filter((k) => k.pid === 105).map((k) => k.signal)).toEqual(['SIGSTOP']);
      expect(monitor.getPausedPids()).toEqual([100]);
      monitor.resumePaused();
    });
  });

  it('removes its exit hook again once everything held is continued', async () => {
    const { monitor } = setup([agent(100, REPO, { cpu: 1 })]);
    await monitor.scan(1_000);
    const before = process.listeners('exit').length;
    monitor.pauseTargets();
    monitor.resumePaused();
    expect(process.listeners('exit')).toHaveLength(before);
  });

  it('never holds what an agent of another repository runs in this one', async () => {
    const { monitor, kills } = setup([
      agent(200, OTHER, { cpu: 1 }),
      // a dev server and a tool call that agent started in the watched repository
      { pid: 201, ppid: 200, name: 'node', cmd: 'node node_modules/.bin/vite', cwd: REPO, cpu: 1, etime: '02:00' },
      { pid: 202, ppid: 200, name: 'bash', cmd: 'bash -c make', cwd: REPO, etime: '00:01' },
      agent(100, REPO, { cpu: 1 }),
    ]);
    const listed = await monitor.scan(1_000);
    expect(listed.find((p) => p.pid === 201)).toMatchObject({ category: 'child', agentPid: 200, inWatchedRepo: true, pauseTarget: false });
    expect(monitor.getPauseTargets().map((t) => t.pid)).toEqual([100]);
    expect(monitor.pauseTargets().pids).toEqual([100]);
    expect(kills).toEqual([{ pid: 100, signal: 'SIGSTOP' }]);
    monitor.resumePaused();
  });

  it('holds nothing twice when pause is asked again, what the list does not show included', async () => {
    const { monitor, kills } = setup([
      agent(100, REPO, { cpu: 1 }),
      { pid: 105, ppid: 100, name: 'bash', cmd: 'bash -c make', cwd: REPO, etime: '00:01' },
    ]);
    await monitor.scan(1_000);
    expect(monitor.pauseTargets().pids).toEqual([100, 105]);
    // no scan in between: 105 is still a target the last scan did not list
    expect(monitor.getPauseTargets()).toEqual([]);
    expect(monitor.pauseTargets()).toMatchObject({ pids: [], alsoHeld: [] });
    expect(kills.map((k) => `${k.pid}:${k.signal}`)).toEqual(['100:SIGSTOP', '105:SIGSTOP']);
    monitor.resumePaused();
  });

  it('holds the agents before what they run, also when the list shows what they run first', async () => {
    const { monitor, kills } = setup([
      agent(100, REPO, { cpu: 1, rssKb: 100_000 }),
      // a dev server that uses more memory than its agent
      { pid: 102, ppid: 100, name: 'node', cmd: 'node node_modules/.bin/vite', cwd: REPO, cpu: 1, rssKb: 900_000, etime: '02:00' },
    ]);
    await monitor.scan(1_000);
    const asked = monitor.getPauseTargets();
    expect(asked.map((t) => t.pid)).toEqual([102, 100]);
    expect(monitor.pauseTargets(asked).pids).toEqual([100, 102]);
    expect(kills.map((k) => k.pid)).toEqual([100, 102]);
    monitor.resumePaused();
  });

  it('names a confirmed process it could not hold: refused while it runs, or exited before the answer', async () => {
    // A SIGSTOP that failed left the process out of the result: the answer said "Paused 1 process"
    // and nothing about the others (audit P25, maintainer decision 30.11.2026)
    const { monitor, refused, alive } = setup([agent(100, REPO, { cpu: 1 }), mcp(101, 100, { cwd: '/' }), mcp(102, 100, { cwd: '/' })]);
    await monitor.scan(1_000);
    const asked = monitor.getPauseTargets();
    refused.add(101);
    alive.delete(102);
    expect(monitor.pauseTargets(asked)).toEqual({ pids: [100], gone: [102], notAsked: [], alsoHeld: [], belowEnding: [], notHeld: [101] });
    expect(monitor.getPausedPids()).toEqual([100]);
    monitor.resumePaused();
  });

  it('does not count a confirmed process as held when it exited before the answer', async () => {
    const { monitor, kills, alive } = setup([agent(100, REPO, { cpu: 1 }), mcp(101, 100, { cwd: '/' })]);
    await monitor.scan(1_000);
    const asked = monitor.getPauseTargets();
    // no scan has seen it go
    alive.delete(101);
    expect(monitor.pauseTargets(asked).pids).toEqual([100]);
    expect(kills.map((k) => `${k.pid}:${k.signal}`)).toEqual(['100:SIGSTOP', '101:SIGSTOP']);
    expect(monitor.getPausedPids()).toEqual([100]);
    expect(monitor.getProcesses().find((p) => p.pid === 101)?.paused).toBe(false);
    monitor.resumePaused();
  });

  it('keeps what it holds through a scan that reads an empty table, and lists and continues it once the table is back', async () => {
    // An empty table is no proof that a process is gone: every hold was forgotten, and resume and
    // the exit continued nothing, so the agents stayed stopped (audit 2.A, 30.11.2026)
    const { monitor, kills, procs } = setup([
      agent(100, REPO, { cpu: 1 }),
      mcp(101, 100, { cwd: '/' }),
      // a tool call: held, never listed
      { pid: 102, ppid: 100, name: 'zsh', cmd: 'zsh -c npm test', etime: '00:02' },
    ]);
    await monitor.scan(1_000);
    expect(monitor.pauseTargets().pids.sort((a, b) => a - b)).toEqual([100, 101, 102]);

    const full = [...procs];
    procs.length = 0;
    await monitor.scan(3_000);
    expect(monitor.getPausedPids().sort((a, b) => a - b)).toEqual([100, 101, 102]);

    procs.push(...full);
    const list = await monitor.scan(5_000);
    expect(list.filter((p) => p.paused).map((p) => p.pid).sort((a, b) => a - b)).toEqual([100, 101, 102]);
    expect(monitor.resumePaused().sort((a, b) => a - b)).toEqual([100, 101, 102]);
    expect(kills.filter((k) => k.signal === 'SIGCONT').map((k) => k.pid).sort((a, b) => a - b)).toEqual([100, 101, 102]);
  });

  it('keeps the list and what it holds when the table cannot be read, and continues everything when it stops', async () => {
    const procs = [agent(100, REPO, { cpu: 1 }), mcp(101, 100, { cwd: '/' })];
    let unreadable = false;
    const kills: Array<{ pid: number; signal: NodeJS.Signals | undefined }> = [];
    const monitor = new ProcessMonitor({
      rootDir: REPO,
      selfPid: 999_999,
      processLister: async () => {
        if (unreadable) throw new Error('process table could not be read (ps: EAGAIN)');
        return procs;
      },
      processKiller: (pid, signal) => {
        kills.push({ pid, signal });
        return true;
      },
      processAlive: () => true,
      processTree: () => procs,
    });
    const errors: unknown[] = [];
    monitor.on('scan-error', (err) => errors.push(err));
    await monitor.scan(1_000);
    expect(monitor.pauseTargets().pids.sort((a, b) => a - b)).toEqual([100, 101]);

    unreadable = true;
    // the scan answers with the list it had, it does not fail
    await expect(monitor.scan(3_000)).resolves.toHaveLength(2);
    expect(errors).toHaveLength(1);
    expect(monitor.getProcesses().map((p) => p.pid).sort((a, b) => a - b)).toEqual([100, 101]);
    expect(monitor.getPausedPids().sort((a, b) => a - b)).toEqual([100, 101]);

    monitor.stop();
    expect(kills.filter((k) => k.signal === 'SIGCONT').map((k) => k.pid).sort((a, b) => a - b)).toEqual([100, 101]);
  });

  it('forgets a hold once the held process is gone', async () => {
    const { monitor, kills, alive } = setup([
      agent(100, REPO, { cpu: 1 }),
      { pid: 105, ppid: 100, name: 'bash', cmd: 'bash -c make', cwd: REPO, etime: '00:01' },
    ]);
    await monitor.scan(1_000);
    expect(monitor.pauseTargets().pids).toEqual([100, 105]);
    // ended from outside while held: SIGKILL needs no SIGCONT
    alive.delete(105);
    await monitor.scan(3_000);
    expect(monitor.getPausedPids()).toEqual([100]);
    expect(monitor.resumePaused()).toEqual([100]);
    expect(kills.filter((k) => k.signal === 'SIGCONT').map((k) => k.pid)).toEqual([100]);
  });

  it('counts only what resume could continue, and shows nothing as held afterwards', async () => {
    const { monitor, kills, alive } = setup([agent(100, REPO, { cpu: 1 }), mcp(101, 100, { cwd: '/' })]);
    await monitor.scan(1_000);
    monitor.pauseTargets();
    const resumed = vi.fn();
    monitor.on('processes-resumed', resumed);
    // ended from outside while held; no scan has seen that yet
    alive.delete(101);

    expect(monitor.resumePaused()).toEqual([100]);
    expect(kills.filter((k) => k.signal === 'SIGCONT').map((k) => k.pid)).toEqual([100, 101]);
    // the list says so at once, not only after the next scan
    expect(monitor.getProcesses().filter((p) => p.paused)).toEqual([]);
    expect(monitor.getPausedPids()).toEqual([]);
    expect(resumed.mock.calls).toEqual([[[100]]]);
    // nothing held: nothing to report
    expect(monitor.resumePaused()).toEqual([]);
    expect(resumed).toHaveBeenCalledTimes(1);
  });

  it('keeps a hold through 2 s of etime rounding, and forgets it once the PID reads 3 s younger than the held process', async () => {
    const { monitor, procs, clock } = clocked([
      agent(100, REPO, { cpu: 1 }),
      { pid: 105, ppid: 100, name: 'node', cmd: 'node node_modules/.bin/vite', cwd: REPO, etime: '10:00' },
    ]);
    // the scans get wall-clock times far from the monotonic clock
    await monitor.scan(1_000_000);
    expect(monitor.pauseTargets(monitor.getPauseTargets()).pids).toEqual([100, 105]);

    // 2 s later ps reads 105 one second short of 10:02: rounding, still the process it held
    clock.now += 2_000;
    procs[0].etime = '10:02';
    procs[1].etime = '10:01';
    await monitor.scan(1_002_000);
    expect(monitor.getPausedPids()).toEqual([100, 105]);

    // 2 s later it still reads 10:01, 3 s short of 10:04: another process has the PID
    clock.now += 2_000;
    procs[0].etime = '10:04';
    await monitor.scan(1_004_000);
    expect(monitor.getPausedPids()).toEqual([100]);
    expect(monitor.resumePaused()).toEqual([100]);
  });

  it('holds a confirmed process ps reads up to 2 s younger than expected, and not one 3 s younger', async () => {
    let ages = new Map<number, number>();
    const { monitor, kills, procs, clock } = clocked([agent(100, REPO, { cpu: 1 }), mcp(101, 100, { cwd: '/' })], {
      processAges: () => ages,
    });
    await monitor.scan(1_000);
    const asked = monitor.getPauseTargets();
    // 1 s later both should be 601 s old: 100 reads 599, and an unrelated process 598 s old has PID 101
    clock.now += 1_000;
    Object.assign(procs[1], { ppid: 1, name: 'cupsd', cmd: '/usr/sbin/cupsd', etime: '09:58' });
    ages = new Map([[100, 599], [101, 598]]);
    expect(monitor.pauseTargets(asked)).toMatchObject({ pids: [100], gone: [101] });
    expect(kills).toEqual([{ pid: 100, signal: 'SIGSTOP' }]);
    monitor.resumePaused();
  });

  it('takes an unlisted process for the one it showed within 2 s of its start time, and a younger one under its PID for one started since', async () => {
    // a tool call younger than the listing threshold: only its start time tells it from another one
    const shell = (etime: string): RawProcessInfo => ({ pid: 105, ppid: 100, name: 'bash', cmd: 'bash -c make', cwd: REPO, etime });
    // etime has whole seconds: 2.5 s later it reads 0:03
    const same = clocked([agent(100, REPO, { cpu: 1 }), shell('00:01')]);
    await same.monitor.scan(1_000);
    const asked = same.monitor.getPauseTargets();
    expect(asked.find((t) => t.pid === 105)).toMatchObject({ listed: false });
    same.clock.now += 2_500;
    same.procs[0].etime = '10:02';
    same.procs[1].etime = '00:03';
    await same.monitor.scan(3_500);
    expect(same.monitor.pauseTargets(asked)).toEqual({ pids: [100, 105], gone: [], notAsked: [], alsoHeld: [], belowEnding: [], notHeld: [] });
    same.monitor.resumePaused();

    // the call ended and the agent's next tool call got its PID: held as started since
    const reused = clocked([agent(100, REPO, { cpu: 1 }), shell('00:01')]);
    await reused.monitor.scan(1_000);
    const shown = reused.monitor.getPauseTargets();
    reused.clock.now += 2_000;
    reused.procs[0].etime = '10:02';
    reused.procs[1].etime = '00:00';
    await reused.monitor.scan(3_000);
    expect(reused.monitor.pauseTargets(shown)).toEqual({ pids: [100, 105], gone: [], notAsked: [], alsoHeld: [105], belowEnding: [], notHeld: [] });
    reused.monitor.resumePaused();
  });

  it('does not take a process of unknown age for the one it showed once the ages can be read again', async () => {
    // A processLister of its own may read no ages; a PID it showed then may name another process
    // by the time ages can be read again, and only "started since" is true of it
    const { monitor, procs } = setup([
      agent(100, REPO, { cpu: 1 }),
      { pid: 105, ppid: 100, name: 'bash', cmd: 'bash -c make', cwd: REPO },
    ]);
    await monitor.scan(1_000);
    const asked = monitor.getPauseTargets();
    expect(asked.find((t) => t.pid === 105)).toMatchObject({ listed: false, startedAt: undefined });
    procs[1].etime = '00:01';
    await monitor.scan(3_000);
    expect(monitor.pauseTargets(asked)).toEqual({ pids: [100, 105], gone: [], notAsked: [], alsoHeld: [105], belowEnding: [], notHeld: [] });
    monitor.resumePaused();
  });

  it('keeps holding what its second look held while a scan that had already listed it was waiting', async () => {
    // The scan listed 110 at 5 s, then waited 5 s for lsof; pause held 110 from a new look at 10 s.
    // Against the age in that older list it looked like another process, was forgotten, and stayed stopped
    let clock = 40_000;
    const table: RawProcessInfo[] = [agent(100, REPO, { cpu: 1 })];
    let gate: Promise<void> | null = null;
    let open: () => void = () => {};
    const monitor = new ProcessMonitor({
      rootDir: REPO,
      selfPid: 999_999,
      processLister: async () => table.map((p) => ({ ...p })),
      cwdResolver: async () => {
        if (gate) await gate;
        return new Map();
      },
      processKiller: (pid) => table.some((p) => p.pid === pid),
      processTree: () => table.map((p) => ({ ...p })),
      monotonicNow: () => clock,
    });
    await monitor.scan(1_000);
    const asked = monitor.getPauseTargets();

    // the agent starts a test run while the question is open; a scan lists it and waits for lsof
    clock = 52_000;
    table[0].etime = '10:12';
    table.push({ pid: 110, ppid: 100, name: 'node', cmd: 'node node_modules/.bin/vitest run', cwd: REPO, etime: '00:05' });
    gate = new Promise((resolve) => {
      open = resolve;
    });
    const scanning = monitor.scan(13_000);
    await new Promise((resolve) => setImmediate(resolve));
    clock = 57_000;
    table[0].etime = '10:17';
    table[1].etime = '00:10';
    expect(monitor.pauseTargets(asked)).toMatchObject({ pids: [100, 110], alsoHeld: [110] });
    open();
    const listed = await scanning;
    expect(listed.find((p) => p.pid === 110)).toMatchObject({ paused: true });
    expect(monitor.getPausedPids().sort((a, b) => a - b)).toEqual([100, 110]);

    // and the scan after it, 2 s later
    gate = null;
    clock = 59_000;
    table[0].etime = '10:19';
    table[1].etime = '00:12';
    await monitor.scan(15_000);
    expect(monitor.getPausedPids().sort((a, b) => a - b)).toEqual([100, 110]);
    expect(monitor.resumePaused().sort((a, b) => a - b)).toEqual([100, 110]);
  });
});

describe('ProcessMonitor pause: what a confirmed agent starts while the question is open', () => {
  it('holds it too, parents before what they run, and names it', async () => {
    // An agent at work starts its next tool call while the person reads the question: the agent was
    // held, the call ran on until a second pause (maintainer decision, 22.11.2026)
    const { monitor, kills, procs, alive } = setup([agent(100, REPO, { cpu: 1 }), mcp(101, 100, { cwd: '/' })]);
    await monitor.scan(1_000);
    const asked = monitor.getPauseTargets();
    // no scan has seen these yet
    procs.push(
      { pid: 110, ppid: 100, name: 'bash', cmd: 'bash -c npm test', cwd: REPO, etime: '00:01' },
      { pid: 111, ppid: 110, name: 'node', cmd: 'node node_modules/.bin/vitest run', etime: '00:00' },
    );
    alive.add(110).add(111);

    const outcome = monitor.pauseTargets(asked);
    expect(outcome).toEqual({ pids: [100, 101, 110, 111], gone: [], notAsked: [], alsoHeld: [110, 111], belowEnding: [], notHeld: [] });
    expect(kills.map((k) => `${k.pid}:${k.signal}`)).toEqual(['100:SIGSTOP', '101:SIGSTOP', '110:SIGSTOP', '111:SIGSTOP']);

    // listed and held until resume continues them
    const byPid = new Map((await monitor.scan(2_000)).map((p) => [p.pid, p]));
    expect(byPid.get(110)).toMatchObject({ paused: true, category: 'child', agentPid: 100 });
    expect(byPid.get(111)).toMatchObject({ paused: true });
    expect(monitor.resumePaused().sort((a, b) => a - b)).toEqual([100, 101, 110, 111]);
  });

  it('names what the agents started meanwhile when it refuses to be held, not as something to pause again', async () => {
    // audit P25: a tool call that refused SIGSTOP was in no list at all
    const { monitor, procs, alive, refused } = setup([agent(100, REPO, { cpu: 1 })]);
    await monitor.scan(1_000);
    const asked = monitor.getPauseTargets();
    procs.push(
      { pid: 110, ppid: 100, name: 'bash', cmd: 'bash -c npm test', cwd: REPO, etime: '00:01' },
      { pid: 112, ppid: 100, name: 'bash', cmd: 'bash -c make', cwd: REPO, etime: '00:01' },
    );
    alive.add(110).add(112);
    refused.add(112);
    expect(monitor.pauseTargets(asked)).toEqual({ pids: [100, 110], gone: [], notAsked: [], alsoHeld: [110], belowEnding: [], notHeld: [112] });
    expect(monitor.getPausedPids().sort((a, b) => a - b)).toEqual([100, 110]);
    monitor.resumePaused();
  });

  it('names a tool call a scan showed during the question once: as not held, not also as one to pause again', async () => {
    // A scan during the question made the call a target the confirmation did not show; refused in
    // the look, it was both "could not be held" and "type pause again" (safety review, 30.11.2026)
    const { monitor, procs, alive, refused } = setup([agent(100, REPO, { cpu: 1 })]);
    await monitor.scan(1_000);
    const asked = monitor.getPauseTargets();
    procs.push({ pid: 110, ppid: 100, name: 'bash', cmd: 'sudo make install', cwd: REPO, etime: '00:01' });
    alive.add(110);
    await monitor.scan(3_000);
    expect(monitor.getPauseTargets().map((t) => t.pid)).toContain(110);
    refused.add(110);
    expect(monitor.pauseTargets(asked)).toEqual({ pids: [100], gone: [], notAsked: [], alsoHeld: [], belowEnding: [], notHeld: [110] });
    monitor.resumePaused();
  });

  it('never holds a new agent or what it runs, and names it without waiting for a scan', async () => {
    // A codex started by the confirmed agent ran on and nothing said so: only a finished scan
    // could report it (safety review, 22.11.2026)
    const { monitor, kills, procs, alive } = setup([
      agent(100, REPO, { cpu: 1 }),
      // an agent only the last scan can tell: its MCP server is gone by the time pause looks
      { pid: 180, ppid: 100, name: 'node', cmd: 'node /opt/helper/agent.js', cwd: REPO, etime: '05:00' },
      mcp(181, 180, { cwd: REPO }),
    ]);
    monitor.setAgentNames(['vibe']);
    await monitor.scan(1_000);
    expect(monitor.getProcesses().find((p) => p.pid === 180)).toMatchObject({ category: 'agent', detectedBy: 'mcp-client' });
    const asked = monitor.getPauseTargets().filter((t) => t.pid === 100);
    alive.delete(181);
    const started: RawProcessInfo[] = [
      // an agent by its name, started by the confirmed one, with a tool call of its own
      { pid: 120, ppid: 100, name: 'codex', cmd: 'codex exec fix-the-build', cwd: REPO, etime: '00:01' },
      { pid: 121, ppid: 120, name: 'bash', cmd: 'bash -c make', etime: '00:00' },
      // an agent by the MCP server it starts, whatever it is called
      { pid: 130, ppid: 100, name: 'node', cmd: 'node /opt/runner/main.js', etime: '00:01' },
      { pid: 131, ppid: 130, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', etime: '00:00' },
      // the same through a shell and npx: the shell is the agent's tool call, the runner is not
      { pid: 170, ppid: 100, name: 'bash', cmd: 'bash -c node /opt/other/main.js', etime: '00:01' },
      { pid: 171, ppid: 170, name: 'node', cmd: 'node /opt/other/main.js', etime: '00:01' },
      { pid: 172, ppid: 171, name: 'npm', cmd: 'npm exec -y mcp-server-fetch', etime: '00:00' },
      { pid: 173, ppid: 172, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-fetch', etime: '00:00' },
      // and when npm exec sets its process title with a URL (macOS comm === cmd) and non-mcp package name
      { pid: 174, ppid: 100, name: 'node', cmd: 'node /opt/third/main.js', etime: '00:01' },
      {
        pid: 175,
        ppid: 174,
        name: 'npm exec local-runner --url http://127.0.0.1:9222',
        cmd: 'npm exec local-runner --url http://127.0.0.1:9222',
        etime: '00:00',
      },
      { pid: 176, ppid: 175, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', etime: '00:00' },
      // an agent named in the `agents` setting
      { pid: 160, ppid: 100, name: 'vibe', cmd: 'vibe', etime: '00:01' },
    ];
    procs.push(...started);
    for (const p of started) alive.add(p.pid);

    const outcome = monitor.pauseTargets(asked);
    expect(outcome.pids).toEqual([100, 170]);
    expect(outcome.alsoHeld).toEqual([170]);
    expect(outcome.notAsked.sort((a, b) => a - b)).toEqual([120, 130, 160, 171, 174, 180]);
    expect(kills.map((k) => k.pid)).toEqual([100, 170]);
    monitor.resumePaused();
  });

  it('never holds or offers an editor, a session it did not ask about, another repository, or a process being ended', async () => {
    const { monitor, kills, procs, alive } = setup([
      agent(100, REPO, { cpu: 1 }),
      agent(200, OTHER, { cpu: 1 }),
      { pid: 102, ppid: 100, name: 'node', cmd: 'node node_modules/.bin/vite', cwd: REPO, etime: '02:00' },
    ]);
    await monitor.scan(1_000);
    // ended a moment ago and still in its grace period
    expect(monitor.killProcess(102)).toBe(true);
    const asked = monitor.getPauseTargets();
    expect(asked.map((t) => t.pid)).toEqual([100]);
    const started: RawProcessInfo[] = [
      // an editor window the agent opened
      { pid: 140, ppid: 100, name: VSCODE_HELPER, cmd: `${VSCODE_HELPER} --type=utility`, etime: '00:01' },
      { pid: 141, ppid: 140, name: 'node', cmd: 'node extension-host.js', etime: '00:00' },
      // a new session in this repository, started from a terminal: only a scan can place it
      { pid: 10, ppid: 1, name: 'zsh', cmd: '-zsh', etime: '01:00' },
      agent(150, REPO, { ppid: 10, etime: '00:01' }),
      { pid: 151, ppid: 150, name: 'bash', cmd: 'bash -c ls', etime: '00:00' },
      // what the session in another repository starts
      { pid: 210, ppid: 200, name: 'bash', cmd: 'bash -c make', cwd: OTHER, etime: '00:00' },
    ];
    procs.push(...started);
    for (const p of started) alive.add(p.pid);

    expect(monitor.pauseTargets(asked)).toEqual({ pids: [100], gone: [], notAsked: [], alsoHeld: [], belowEnding: [], notHeld: [] });
    expect(kills.map((k) => `${k.pid}:${k.signal}`)).toEqual(['102:SIGTERM', '100:SIGSTOP']);
    monitor.resumePaused();
  });

  it('never offers or holds a process being ended, also after a scan within its grace period', async () => {
    // A scan in the grace period no longer listed it, and pause offered it as an unlisted process of
    // its agent: held, it could not clean up, and the escalation ended it with SIGKILL while it was
    // stopped (safety review, 22.11.2026)
    const { monitor, kills } = setup([
      agent(100, REPO, { cpu: 1 }),
      { pid: 102, ppid: 100, name: 'node', cmd: 'node node_modules/.bin/vite', cwd: REPO, etime: '02:00' },
    ]);
    await monitor.scan(1_000);
    expect(monitor.killProcess(102)).toBe(true);
    await monitor.scan(3_000);

    const asked = monitor.getPauseTargets();
    expect(asked.map((t) => t.pid)).toEqual([100]);
    expect(monitor.pauseTargets(asked)).toEqual({ pids: [100], gone: [], notAsked: [], alsoHeld: [], belowEnding: [], notHeld: [] });
    expect(kills.map((k) => `${k.pid}:${k.signal}`)).toEqual(['102:SIGTERM', '100:SIGSTOP']);
    // hold() refuses it too, whatever offers it: every SIGSTOP goes through there
    const internals = monitor as unknown as { hold(pid: number, elapsedSec: number, at: number): boolean };
    expect(internals.hold(102, 120, 0)).toBe(false);
    expect(kills.filter((k) => k.pid === 102).map((k) => k.signal)).toEqual(['SIGTERM']);
    monitor.resumePaused();
  });

  it('does not name an agent being ended as one that keeps running', async () => {
    // A subagent in its grace period was reported as "started after the question and keeps
    // running: type pause again", which the next pause did not offer either (safety review, 22.11.2026)
    const { monitor, kills } = setup([agent(100, REPO, { cpu: 1 }), agent(200, REPO, { ppid: 100, cpu: 1 })]);
    await monitor.scan(1_000);
    expect(monitor.killProcess(200)).toBe(true);
    await monitor.scan(3_000);

    const asked = monitor.getPauseTargets();
    expect(asked.map((t) => t.pid)).toEqual([100]);
    expect(monitor.pauseTargets(asked)).toEqual({ pids: [100], gone: [], notAsked: [], alsoHeld: [], belowEnding: [], notHeld: [] });
    expect(kills.map((k) => `${k.pid}:${k.signal}`)).toEqual(['200:SIGTERM', '100:SIGSTOP']);
    monitor.resumePaused();
  });

  // Held, what runs below a process being ended can keep it from exiting: its SIGTERM handler waits
  // for a stopped child, and after the grace period it is ended with SIGKILL instead (maintainer
  // decision, 22.11.2026). It is left out up to the nearest agent, for the grace period, and named.
  it('leaves what runs below a process being ended to it, listed or not, and names it', async () => {
    const { monitor, kills, procs, alive } = setup([
      agent(100, REPO, { cpu: 1 }),
      { pid: 102, ppid: 100, name: 'node', cmd: 'node node_modules/.bin/vite', cwd: REPO, etime: '02:00' },
      // its worker, listed, and a shell it just started, not listed yet
      { pid: 103, ppid: 102, name: 'node', cmd: 'node vite-worker.js', cwd: REPO, etime: '02:00' },
      { pid: 104, ppid: 102, name: 'bash', cmd: 'bash -c esbuild', cwd: REPO, etime: '00:01' },
    ]);
    await monitor.scan(1_000);
    expect(monitor.getPauseTargets().map((t) => t.pid).sort()).toEqual([100, 102, 103, 104]);
    expect(monitor.killProcess(102)).toBe(true);
    await monitor.scan(3_000);
    expect(monitor.getProcesses().find((p) => p.pid === 103)?.pauseTarget).toBe(false);

    const asked = monitor.getPauseTargets();
    expect(asked.map((t) => t.pid)).toEqual([100]);
    // started below the process being ended while the question is open
    procs.push({ pid: 105, ppid: 103, name: 'bash', cmd: 'bash -c sleep 1', cwd: REPO, etime: '00:00' });
    alive.add(105);
    expect(monitor.pauseTargets(asked)).toEqual({
      pids: [100],
      gone: [],
      notAsked: [],
      alsoHeld: [],
      belowEnding: [103, 104, 105],
      notHeld: [],
    });
    expect(kills.map((k) => `${k.pid}:${k.signal}`)).toEqual(['102:SIGTERM', '100:SIGSTOP']);
    monitor.resumePaused();
  });

  it('leaves it out right after the kill too, before a scan has seen it', async () => {
    const { monitor, kills } = setup([
      agent(100, REPO, { cpu: 1 }),
      { pid: 102, ppid: 100, name: 'node', cmd: 'node node_modules/.bin/vite', cwd: REPO, etime: '02:00' },
      { pid: 103, ppid: 102, name: 'node', cmd: 'node vite-worker.js', cwd: REPO, etime: '02:00' },
      { pid: 104, ppid: 102, name: 'bash', cmd: 'bash -c esbuild', cwd: REPO, etime: '00:01' },
    ]);
    await monitor.scan(1_000);
    const before = monitor.getPauseTargets();
    expect(monitor.killProcess(102)).toBe(true);

    expect(monitor.getPauseTargets().map((t) => t.pid)).toEqual([100]);
    // confirmed before the kill: not held, and none of them "had exited": 102 is being ended, the
    // others run below it
    expect(monitor.pauseTargets(before)).toEqual({
      pids: [100],
      gone: [],
      notAsked: [],
      alsoHeld: [],
      belowEnding: [103, 104],
      notHeld: [],
    });
    expect(kills.map((k) => `${k.pid}:${k.signal}`)).toEqual(['102:SIGTERM', '100:SIGSTOP']);
    monitor.resumePaused();
  });

  it('names each process below a process being ended once, also when a scan ran before the answer', async () => {
    // A listed process the scan no longer offers was counted as gone and as below a process being
    // ended at once (safety review, 22.11.2026; reachable through the library, where no question
    // keeps a kill from coming in between)
    const { monitor, alive } = setup([
      agent(100, REPO, { cpu: 1 }),
      { pid: 101, ppid: 100, name: 'node', cmd: 'node node_modules/.bin/tsc --watch', cwd: REPO, etime: '02:00' },
      { pid: 102, ppid: 100, name: 'node', cmd: 'node node_modules/.bin/vite', cwd: REPO, etime: '02:00' },
      { pid: 103, ppid: 102, name: 'node', cmd: 'node vite-worker.js', cwd: REPO, etime: '02:00' },
      { pid: 104, ppid: 102, name: 'bash', cmd: 'bash -c esbuild', cwd: REPO, etime: '00:01' },
    ]);
    await monitor.scan(1_000);
    const before = monitor.getPauseTargets();
    expect(monitor.killProcess(102)).toBe(true);
    // and one that really exits: it is still reported as gone
    alive.delete(101);
    await monitor.scan(3_000);
    expect(monitor.pauseTargets(before)).toEqual({
      pids: [100],
      gone: [101],
      notAsked: [],
      alsoHeld: [],
      belowEnding: [103, 104],
      notHeld: [],
    });
    monitor.resumePaused();
  });

  it('does not name a process that is being ended itself as one below a process being ended', async () => {
    // ending an agent with what it started: each of them got SIGTERM from the same person
    const { monitor } = setup([
      agent(100, REPO, { cpu: 1 }),
      agent(200, REPO, { ppid: 100, cpu: 1 }),
      { pid: 201, ppid: 200, name: 'node', cmd: 'node node_modules/.bin/tsc --watch', cwd: REPO, etime: '02:00' },
      { pid: 202, ppid: 201, name: 'node', cmd: 'node tsc-worker.js', cwd: REPO, etime: '02:00' },
    ]);
    await monitor.scan(1_000);
    expect(monitor.killProcess(200)).toBe(true);
    expect(monitor.killProcess(201)).toBe(true);
    await monitor.scan(3_000);
    expect(monitor.pauseTargets(monitor.getPauseTargets())).toEqual({
      pids: [100],
      gone: [],
      notAsked: [],
      alsoHeld: [],
      belowEnding: [202],
      notHeld: [],
    });
    monitor.resumePaused();
  });

  it('leaves out what a subagent being ended runs, and still asks about agents below it', async () => {
    const { monitor, kills } = setup([
      agent(100, REPO, { cpu: 1 }),
      agent(200, REPO, { ppid: 100, cpu: 1 }),
      { pid: 201, ppid: 200, name: 'node', cmd: 'node node_modules/.bin/tsc --watch', cwd: REPO, etime: '02:00' },
      // an agent the subagent started: a session of its own, asked about like every agent
      agent(210, REPO, { ppid: 200, name: 'codex', cmd: 'codex exec', cpu: 1 }),
    ]);
    await monitor.scan(1_000);
    expect(monitor.killProcess(200)).toBe(true);
    expect(monitor.getPauseTargets().map((t) => t.pid).sort()).toEqual([100, 210]);
    await monitor.scan(3_000);

    const asked = monitor.getPauseTargets();
    expect(asked.map((t) => t.pid).sort()).toEqual([100, 210]);
    expect(monitor.pauseTargets(asked)).toEqual({ pids: [100, 210], gone: [], notAsked: [], alsoHeld: [], belowEnding: [201], notHeld: [] });
    expect(kills.map((k) => `${k.pid}:${k.signal}`)).toEqual(['200:SIGTERM', '100:SIGSTOP', '210:SIGSTOP']);
    monitor.resumePaused();
  });

  it('never makes an editor, app or terminal an agent started a pause target, nor the tool processes in it', async () => {
    // pause held them once a question had shown them, and its hint offered them (safety review, 22.11.2026)
    const { monitor } = setup([
      agent(100, REPO, { cpu: 1 }),
      { pid: 140, ppid: 100, name: VSCODE_HELPER, cmd: `${VSCODE_HELPER} --type=utility`, cwd: REPO, etime: '05:00' },
      { pid: 141, ppid: 140, name: 'node', cmd: 'node node_modules/.bin/tsc --watch', cwd: REPO, etime: '05:00' },
      { pid: 142, ppid: 140, name: 'bash', cmd: 'bash -c sleep 100', cwd: REPO, etime: '00:01' },
      { pid: 150, ppid: 100, name: '/usr/bin/tmux', cmd: 'tmux new-session -d', cwd: REPO, etime: '05:00' },
      { pid: 151, ppid: 150, name: '/bin/zsh', cmd: '-zsh', cwd: REPO, etime: '05:00' },
    ]);
    await monitor.scan(1_000);
    expect(monitor.getPauseTargets().map((t) => t.pid)).toEqual([100]);
  });

  it('never takes an IDE an agent started for a new agent because it runs an MCP server', async () => {
    // Android Studio is in the list of apps pause never holds, but not in the host patterns: as the
    // client of its MCP server it became an agent, was named, and the next pause held it (safety review, 22.11.2026)
    const studio = '/Applications/Android Studio.app/Contents/MacOS/studio';
    const { monitor, kills, procs, alive } = setup([agent(100, REPO, { cpu: 1 })]);
    await monitor.scan(1_000);
    const asked = monitor.getPauseTargets();
    const started: RawProcessInfo[] = [
      { pid: 140, ppid: 100, name: studio, cmd: studio, cwd: REPO, etime: '05:00' },
      mcp(141, 140, { cwd: REPO, etime: '05:00' }),
    ];
    procs.push(...started);
    for (const p of started) alive.add(p.pid);
    expect(monitor.pauseTargets(asked)).toEqual({ pids: [100], gone: [], notAsked: [], alsoHeld: [], belowEnding: [], notHeld: [] });
    expect(kills.map((k) => k.pid)).toEqual([100]);
    monitor.resumePaused();

    const listed = await monitor.scan(3_000);
    expect(listed.some((p) => p.pid === 140 && p.category === 'agent')).toBe(false);
    expect(monitor.getPauseTargets().map((t) => t.pid)).toEqual([100]);
  });

  it('holds the tool calls of an agent whose project path names an IDE or a terminal', async () => {
    // A word in a path made every tool call in ~/WebstormProjects look like the IDE: not listed for
    // pause, not held, not named (safety review, 22.11.2026)
    const node = (pid: number, ppid: number, script: string): RawProcessInfo => ({ pid, ppid, name: '/usr/local/bin/node', cmd: `node ${script}`, etime: '05:00' });
    const program = (pid: number, ppid: number, file: string, args: string): RawProcessInfo => ({ pid, ppid, name: file, cmd: `${file} ${args}`, etime: '05:00' });
    const cases: Array<{ root: string; tools: RawProcessInfo[] }> = [
      { root: '/Users/x/WebstormProjects/app', tools: [node(110, 100, '/Users/x/WebstormProjects/app/node_modules/.bin/vite')] },
      { root: '/Users/x/PycharmProjects/app', tools: [program(110, 100, '/Users/x/PycharmProjects/app/.venv/bin/python', '-m pytest')] },
      { root: '/Users/x/src/xterm.js', tools: [node(110, 100, '/Users/x/src/xterm.js/node_modules/.bin/tsc --watch')] },
      // Xcode's tools live in its bundle, but are not the app
      { root: '/Users/x/src/ios-app', tools: [program(110, 100, '/Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild', 'test')] },
      // framework builds of Python run as an app bundle's program
      {
        root: '/Users/x/src/django-app',
        tools: [program(110, 100, '/opt/homebrew/Cellar/python@3.12/3.12.4/Frameworks/Python.framework/Versions/3.12/Resources/Python.app/Contents/MacOS/Python', 'manage.py runserver')],
      },
      {
        root: '/Users/x/src/scripts',
        tools: [program(110, 100, '/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python', '-m pytest')],
      },
      // the browser an agent's MCP server drives
      {
        root: '/Users/x/src/web',
        tools: [
          mcp(101, 100, { cmd: 'node /x/node_modules/.bin/mcp-server-playwright' }),
          program(110, 101, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '--remote-debugging-pipe --user-data-dir=/tmp/x'),
        ],
      },
      {
        root: '/Users/x/src/web',
        tools: [program(110, 100, '/Users/x/Library/Caches/ms-playwright/chromium-1140/chrome-mac/Chromium.app/Contents/MacOS/Chromium', '--headless')],
      },
      // the Electron app the agent works on
      {
        root: '/Users/x/src/desktop',
        tools: [program(110, 100, '/Users/x/src/desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron', '.')],
      },
    ];
    for (const { root, tools } of cases) {
      const { monitor, procs, alive } = setup([agent(100, root, { cpu: 1 }), ...tools.map((t) => ({ cwd: root, ...t }))], { rootDir: root });
      await monitor.scan(1_000);
      expect(monitor.getPauseTargets().map((t) => t.pid).sort((a, b) => a - b), root).toEqual([100, ...tools.map((t) => t.pid)]);
      // and the same call, started while the question is open
      const asked = monitor.getPauseTargets();
      const last = tools[tools.length - 1];
      procs.push({ ...last, pid: 199, cwd: root, etime: '00:01' });
      alive.add(199);
      expect(monitor.pauseTargets(asked).alsoHeld, root).toEqual([199]);
      monitor.resumePaused();
    }
  });

  it('compares ages from the moment ps read them, so a slow ps makes no agent look gone', async () => {
    // Ages were taken as of the scan's start: with ps 2.5 s late, the confirmed agent counted as
    // another process, and a held one was forgotten while stopped (safety review, 22.11.2026)
    vi.useFakeTimers();
    let slow = true;
    const table: RawProcessInfo[] = [agent(100, REPO, { cpu: 1 })];
    const monitor = new ProcessMonitor({
      rootDir: REPO,
      selfPid: 999_999,
      processLister: async () => {
        if (slow) vi.advanceTimersByTime(2_500);
        return table.map((p) => ({ ...p }));
      },
      processKiller: () => true,
      processTree: () => table.map((p) => ({ ...p })),
      // as ps reads them now: the table holds the ages of the last read
      processAges: (pids) => new Map(pids.map((pid) => [pid, 600])),
    });
    const t0 = Date.now();
    await monitor.scan(t0);
    expect(monitor.pauseTargets(monitor.getPauseTargets())).toMatchObject({ pids: [100], gone: [] });

    // the next scan is fast, 2 s later: the agent is 10:02 old
    slow = false;
    vi.advanceTimersByTime(2_000);
    table[0].etime = '10:02';
    await monitor.scan(Date.now());
    expect(monitor.getPausedPids()).toEqual([100]);
    expect(monitor.resumePaused()).toEqual([100]);
  });

  it('keeps holding what it held while a scan was reading the process table, and continues it', async () => {
    // The scan read its list, waited for lsof, and then forgot every hold its list did not have:
    // those processes stayed stopped (safety review, 22.11.2026)
    const table: RawProcessInfo[] = [agent(100, REPO, { cpu: 1 }), mcp(101, 100, { cwd: '/' })];
    let gate: Promise<void> | null = null;
    let open: () => void = () => {};
    const kills: Array<{ pid: number; signal?: NodeJS.Signals }> = [];
    const monitor = new ProcessMonitor({
      rootDir: REPO,
      selfPid: 999_999,
      processLister: async () => {
        const list = table.map((p) => ({ ...p }));
        if (gate) await gate;
        return list;
      },
      processKiller: (pid, signal) => {
        kills.push({ pid, signal });
        return table.some((p) => p.pid === pid);
      },
      processTree: () => table.map((p) => ({ ...p })),
      // as ps reads them when pause acts, 2 s after the first scan: the tool calls are new
      processAges: (pids) => new Map(table.filter((p) => pids.includes(p.pid)).map((p) => [p.pid, p.etime === '00:00' ? 0 : 602])),
    });
    await monitor.scan(1_000);
    const asked = monitor.getPauseTargets();

    // the MCP server ends; this scan reads the table and waits
    table.splice(1, 1);
    gate = new Promise((resolve) => {
      open = resolve;
    });
    const scanning = monitor.scan(3_000);
    // then the agent starts a tool call, which gets the MCP server's PID, and another one
    table.push(
      { pid: 101, ppid: 100, name: 'bash', cmd: 'bash -c make', etime: '00:00' },
      { pid: 110, ppid: 100, name: 'bash', cmd: 'bash -c npm test', etime: '00:00' },
    );
    expect(monitor.pauseTargets(asked).pids.sort((a, b) => a - b)).toEqual([100, 101, 110]);
    open();
    await scanning;

    expect(monitor.getPausedPids().sort((a, b) => a - b)).toEqual([100, 101, 110]);
    // the next scan, 4 s after the first one
    table[0].etime = '10:04';
    table[1].etime = '00:02';
    table[2].etime = '00:02';
    const listed = await monitor.scan(5_000);
    expect(listed.filter((p) => p.paused).map((p) => p.pid).sort((a, b) => a - b)).toEqual([100, 101, 110]);
    expect(monitor.resumePaused().sort((a, b) => a - b)).toEqual([100, 101, 110]);
  });

  it('names what still runs when its looks run out instead of claiming it held everything', async () => {
    // a tool call that forks one level deeper between each look and its SIGSTOP
    let looks = 0;
    const { monitor, kills, procs, alive } = setup([agent(100, REPO, { cpu: 1 })], {
      processTree: () => {
        looks += 1;
        const pid = 109 + looks;
        procs.push({ pid, ppid: looks === 1 ? 100 : pid - 1, name: 'sh', cmd: `sh -c level-${looks}`, etime: '00:00' });
        alive.add(pid);
        return procs.filter((p) => alive.has(p.pid));
      },
    });
    await monitor.scan(1_000);
    const outcome = monitor.pauseTargets(monitor.getPauseTargets());
    expect(outcome.alsoHeld).toEqual([110, 111, 112]);
    expect(outcome.notAsked).toEqual([113]);
    expect(looks).toBe(4);
    expect(kills.map((k) => k.pid)).toEqual([100, 110, 111, 112]);
    monitor.resumePaused();
  });

  it('keeps what it found held across later scans when the clock moved on before the answer', async () => {
    // the ages from the new look belong to the moment of the answer, not to the last scan
    vi.useFakeTimers();
    const { monitor, procs, alive } = setup([agent(100, REPO, { cpu: 1 })]);
    const t0 = 1_000_000;
    await monitor.scan(t0);
    const asked = monitor.getPauseTargets();
    procs.push({ pid: 110, ppid: 100, name: 'bash', cmd: 'bash -c make', etime: '00:04' });
    alive.add(110);
    vi.advanceTimersByTime(5_000);
    expect(monitor.pauseTargets(asked).alsoHeld).toEqual([110]);

    // 7 s after the scan: the agent is 10:07 old, the tool call 4 + 2 s
    procs[0].etime = '10:07';
    procs[1].etime = '00:06';
    await monitor.scan(t0 + 7_000);
    expect(monitor.getPausedPids().sort((a, b) => a - b)).toEqual([100, 110]);
    expect(monitor.resumePaused().sort((a, b) => a - b)).toEqual([100, 110]);
  });

  it('does not hold a PID from the last scan that is younger by now than that process would be', async () => {
    // seen 3 s old, then 5 s pass: a process 4 s old under that PID is another one (safety review, 22.11.2026)
    vi.useFakeTimers();
    let ages = new Map<number, number>();
    const { monitor, kills, procs, alive } = setup([agent(100, REPO, { cpu: 1 })], {
      processTree: () => undefined,
      processAges: () => ages,
    });
    const t0 = 1_000_000;
    await monitor.scan(t0);
    const asked = monitor.getPauseTargets();
    procs.push({ pid: 110, ppid: 100, name: 'bash', cmd: 'bash -c make', etime: '00:03' });
    alive.add(110);
    await monitor.scan(t0 + 2_000);
    vi.advanceTimersByTime(5_000);
    ages = new Map([[100, 607], [110, 4]]);
    expect(monitor.pauseTargets(asked)).toMatchObject({ pids: [100], alsoHeld: [] });
    expect(kills.map((k) => k.pid)).toEqual([100]);
    monitor.resumePaused();
  });

  it('looks again until what it holds has started nothing new', async () => {
    let looks = 0;
    const { monitor, kills, procs, alive } = setup([agent(100, REPO, { cpu: 1 })], {
      processTree: () => {
        looks += 1;
        // the tool call forks between the first look and its SIGSTOP
        if (looks === 2) {
          procs.push({ pid: 112, ppid: 111, name: 'node', cmd: 'node worker.js', etime: '00:00' });
          alive.add(112);
        }
        return procs.filter((p) => alive.has(p.pid));
      },
    });
    await monitor.scan(1_000);
    const asked = monitor.getPauseTargets();
    procs.push(
      { pid: 110, ppid: 100, name: 'bash', cmd: 'bash -c npm test', etime: '00:00' },
      { pid: 111, ppid: 110, name: 'npm', cmd: 'npm test', etime: '00:00' },
    );
    alive.add(110).add(111);

    expect(monitor.pauseTargets(asked).alsoHeld).toEqual([110, 111, 112]);
    expect(kills.map((k) => k.pid)).toEqual([100, 110, 111, 112]);
    // the third look found nothing new, and there is no fourth
    expect(looks).toBe(3);
    monitor.resumePaused();
  });

  it('holds what the last scan saw when the process table cannot be read again, and only that', async () => {
    const { monitor, kills, procs, alive } = setup([agent(100, REPO, { cpu: 1 })], { processTree: () => undefined });
    const t0 = 1_000_000;
    await monitor.scan(t0);
    const asked = monitor.getPauseTargets();
    procs.push({ pid: 110, ppid: 100, name: 'bash', cmd: 'bash -c npm test', cwd: REPO, etime: '00:01' });
    alive.add(110);
    await monitor.scan(t0 + 2_000);
    // started after that scan: nothing can know it
    procs.push({ pid: 111, ppid: 110, name: 'node', cmd: 'node node_modules/.bin/vitest run', etime: '00:00' });
    alive.add(111);

    const outcome = monitor.pauseTargets(asked);
    expect(outcome).toEqual({ pids: [100, 110], gone: [], notAsked: [], alsoHeld: [110], belowEnding: [], notHeld: [] });
    expect(kills.map((k) => k.pid)).toEqual([100, 110]);
    monitor.resumePaused();
  });

  it('looks for nothing when it held no agent', async () => {
    let looks = 0;
    const { monitor } = setup([agent(100, REPO, { cpu: 1 }), mcp(101, 100, { cwd: '/' })], {
      processTree: () => {
        looks += 1;
        return [];
      },
    });
    await monitor.scan(1_000);
    // only the MCP server was confirmed
    const asked = monitor.getPauseTargets().filter((t) => t.pid === 101);
    expect(monitor.pauseTargets(asked)).toMatchObject({ pids: [101], alsoHeld: [], notAsked: [100] });
    expect(looks).toBe(0);
    monitor.resumePaused();
  });

  it('does not hold what it found when its PID names a younger process by the time it acts', async () => {
    let ages = new Map<number, number>();
    const { monitor, kills, procs, alive } = setup([agent(100, REPO, { cpu: 1 })], { processAges: () => ages });
    await monitor.scan(1_000);
    const asked = monitor.getPauseTargets();
    procs.push({ pid: 110, ppid: 100, name: 'bash', cmd: 'bash -c make', etime: '05:00' });
    alive.add(110);
    ages = new Map([[100, 600], [110, 1]]);
    expect(monitor.pauseTargets(asked)).toMatchObject({ pids: [100], alsoHeld: [] });
    expect(kills).toEqual([{ pid: 100, signal: 'SIGSTOP' }]);
    monitor.resumePaused();
  });

  it('asks about an agent below a subagent being ended together with what that agent runs', async () => {
    // What is left to a process being ended reaches up to the nearest agent, not beyond it
    const { monitor, kills } = setup([
      agent(100, REPO, { cpu: 1 }),
      agent(200, REPO, { ppid: 100, cpu: 1 }),
      agent(210, REPO, { ppid: 200, name: 'codex', cmd: 'codex exec', cpu: 1 }),
      { pid: 211, ppid: 210, name: 'node', cmd: 'node node_modules/.bin/vitest', cwd: REPO, etime: '02:00' },
      { pid: 212, ppid: 210, name: 'bash', cmd: 'bash -c make', cwd: REPO, etime: '00:01' },
    ]);
    await monitor.scan(1_000);
    expect(monitor.killProcess(200)).toBe(true);
    await monitor.scan(3_000);
    expect(monitor.getProcesses().find((p) => p.pid === 211)).toMatchObject({ agentPid: 210, pauseTarget: true });

    const asked = monitor.getPauseTargets();
    expect(asked.map((t) => t.pid).sort((a, b) => a - b)).toEqual([100, 210, 211, 212]);
    expect(monitor.pauseTargets(asked)).toMatchObject({ pids: [100, 210, 211, 212], notAsked: [], belowEnding: [] });
    expect(kills.map((k) => `${k.pid}:${k.signal}`)).toEqual(['200:SIGTERM', '100:SIGSTOP', '210:SIGSTOP', '211:SIGSTOP', '212:SIGSTOP']);
    monitor.resumePaused();
  });

  it('does not name a process below a process being ended once it has exited', async () => {
    const { monitor, alive } = setup([
      agent(100, REPO, { cpu: 1 }),
      { pid: 102, ppid: 100, name: 'node', cmd: 'node node_modules/.bin/vite', cwd: REPO, etime: '02:00' },
      { pid: 103, ppid: 102, name: 'node', cmd: 'node vite-worker.js', cwd: REPO, etime: '02:00' },
      { pid: 104, ppid: 102, name: 'bash', cmd: 'bash -c esbuild', cwd: REPO, etime: '00:01' },
    ]);
    await monitor.scan(1_000);
    const before = monitor.getPauseTargets();
    expect(monitor.killProcess(102)).toBe(true);
    // the worker exits with it before the answer; no scan has seen that
    alive.delete(103);
    expect(monitor.pauseTargets(before)).toMatchObject({ pids: [100], belowEnding: [104] });
    monitor.resumePaused();
  });

  it('does not name a process it holds already as one below a process being ended', async () => {
    // reachable through the library, where a confirmation can name a single process
    const { monitor } = setup([
      agent(100, REPO, { cpu: 1 }),
      { pid: 102, ppid: 100, name: 'node', cmd: 'node node_modules/.bin/vite', cwd: REPO, etime: '02:00' },
      { pid: 103, ppid: 102, name: 'node', cmd: 'node vite-worker.js', cwd: REPO, etime: '02:00' },
    ]);
    await monitor.scan(1_000);
    expect(monitor.pauseTargets(monitor.getPauseTargets().filter((t) => t.pid === 103)).pids).toEqual([103]);
    expect(monitor.killProcess(102)).toBe(true);

    expect(monitor.pauseTargets(monitor.getPauseTargets())).toEqual({ pids: [100], gone: [], notAsked: [], alsoHeld: [], belowEnding: [], notHeld: [] });
    expect(monitor.getPausedPids().sort((a, b) => a - b)).toEqual([100, 103]);
    monitor.resumePaused();
  });

  it('names what refused to be held as not held, also when the looks run out of time after it', async () => {
    // audit P25: found again by a last look, it was offered as something to pause again
    let looks = 0;
    const { monitor, procs, alive, refused } = clocked([agent(100, REPO, { cpu: 1 })], {
      onLook: (clock) => {
        looks += 1;
        if (looks === 2) clock.now += 1_501;
      },
    });
    await monitor.scan(1_000);
    const asked = monitor.getPauseTargets();
    procs.push(
      { pid: 110, ppid: 100, name: 'bash', cmd: 'bash -c npm test', cwd: REPO, etime: '00:01' },
      { pid: 112, ppid: 100, name: 'bash', cmd: 'bash -c make', cwd: REPO, etime: '00:01' },
    );
    alive.add(110).add(112);
    refused.add(112);
    expect(monitor.pauseTargets(asked)).toEqual({ pids: [100, 110], gone: [], notAsked: [], alsoHeld: [110], belowEnding: [], notHeld: [112] });
    expect(looks).toBe(2);
    monitor.resumePaused();
  });

  it('does not name a process as not held when a later look held it after all', async () => {
    // a SIGSTOP refused once and then taken: held, and named nowhere else
    const { monitor, refused } = clocked([agent(100, REPO, { cpu: 1 }), mcp(101, 100, { cwd: '/' })], {
      onLook: () => refused.delete(101),
    });
    await monitor.scan(1_000);
    const asked = monitor.getPauseTargets();
    refused.add(101);
    const outcome = monitor.pauseTargets(asked);
    expect(outcome.pids).toEqual([100, 101]);
    expect(outcome.notHeld).toEqual([]);
    expect(outcome.gone).toEqual([]);
    // it was shown in the question: not something the agents started after it
    expect(outcome.alsoHeld).toEqual([]);
    monitor.resumePaused();
  });

  it('stops holding once its looks take longer than 1.5 s, and names what it found instead', async () => {
    // the answer runs synchronously: a slow ps must not freeze the screen and delay signal handling
    const run = async (lookMs: number) => {
      const { monitor, kills, procs, alive } = clocked([agent(100, REPO, { cpu: 1 })], {
        onLook: (clock) => {
          clock.now += lookMs;
        },
      });
      await monitor.scan(1_000);
      const asked = monitor.getPauseTargets();
      procs.push({ pid: 110, ppid: 100, name: 'bash', cmd: 'bash -c npm test', cwd: REPO, etime: '00:01' });
      alive.add(110);
      const outcome = monitor.pauseTargets(asked);
      monitor.resumePaused();
      return { outcome, held: kills.filter((k) => k.signal === 'SIGSTOP').map((k) => k.pid) };
    };
    expect(await run(1_501)).toEqual({
      outcome: { pids: [100], gone: [], notAsked: [110], alsoHeld: [], belowEnding: [], notHeld: [] },
      held: [100],
    });
    // a look of exactly 1.5 s still holds what it found
    expect(await run(1_500)).toEqual({
      outcome: { pids: [100, 110], gone: [], notAsked: [], alsoHeld: [110], belowEnding: [], notHeld: [] },
      held: [100, 110],
    });
  });

  it('holds what the last scan saw when reading the process table again throws', async () => {
    const { monitor, kills, procs, alive } = setup([agent(100, REPO, { cpu: 1 })], {
      processTree: () => {
        throw new Error('ps: fork failed');
      },
    });
    const t0 = 1_000_000;
    await monitor.scan(t0);
    const asked = monitor.getPauseTargets();
    procs.push({ pid: 110, ppid: 100, name: 'bash', cmd: 'bash -c npm test', cwd: REPO, etime: '00:01' });
    alive.add(110);
    await monitor.scan(t0 + 2_000);

    let outcome: PauseOutcome | undefined;
    expect(() => {
      outcome = monitor.pauseTargets(asked);
    }).not.toThrow();
    expect(outcome).toEqual({ pids: [100, 110], gone: [], notAsked: [], alsoHeld: [110], belowEnding: [], notHeld: [] });
    expect(kills.map((k) => k.pid)).toEqual([100, 110]);
    monitor.resumePaused();
  });

  it('never holds screen, zellij, mosh-server, systemd or terminal editors an agent runs, before or during pause', async () => {
    const editorsAndHosts: Array<{ name: string; cmd: string }> = [
      { name: 'SCREEN', cmd: 'SCREEN -S work' },
      { name: 'zellij', cmd: 'zellij attach dev' },
      { name: 'mosh-server', cmd: 'mosh-server new' },
      { name: 'systemd', cmd: '/lib/systemd/systemd --user' },
      { name: 'vim', cmd: 'vim ~/notes/mcp-ideas.md' },
      { name: 'nvim', cmd: 'nvim src/index.ts' },
      { name: 'emacs', cmd: 'emacs -nw' },
      { name: 'hx', cmd: 'hx src/index.ts' },
    ];

    for (const { name, cmd } of editorsAndHosts) {
      const { monitor, kills, procs, alive } = setup([
        agent(100, REPO, { cpu: 1 }),
        { pid: 110, ppid: 100, name, cmd, cwd: REPO, etime: '05:00' },
        { pid: 111, ppid: 110, name: 'node', cmd: 'node /work/current-repo/lsp.js', cwd: REPO, etime: '05:00' },
      ]);
      await monitor.scan(1_000);
      expect(monitor.getPauseTargets().map((t) => t.pid), name).toEqual([100]);
      const asked = monitor.getPauseTargets();
      // Same program started while the pause question is open: also never held
      procs.push(
        { pid: 120, ppid: 100, name, cmd, cwd: REPO, etime: '00:01' },
        { pid: 121, ppid: 120, name: 'node', cmd: 'node worker.js', cwd: REPO, etime: '00:01' },
      );
      alive.add(120).add(121);
      expect(monitor.pauseTargets(asked), name).toEqual({
        pids: [100],
        gone: [],
        notAsked: [],
        alsoHeld: [],
        belowEnding: [],
        notHeld: [],
      });
      expect(kills.map((k) => k.pid), name).toEqual([100]);
      monitor.resumePaused();
    }
  });

  it('E4: keeps the real command of an unlisted child process referencing claude-code in the pause target list', async () => {
    const { monitor } = setup([
      agent(100, REPO, { cpu: 1 }),
      { pid: 105, ppid: 100, name: 'tail', cmd: 'tail -f /Users/dev/.local/claude-code/debug.log', cwd: REPO, etime: '00:01' },
    ]);
    await monitor.scan(1_000);
    const target = monitor.getPauseTargets().find((t) => t.pid === 105);
    expect(target?.cmd).toBe('tail -f /Users/dev/.local/claude-code/debug.log');
  });

  it('never holds an editor Chrome bridge in the watched repo, but holds claude mcp serve started by a confirmed agent', async () => {
    const vscodeBin = '/Applications/Visual Studio Code.app/Contents/MacOS/Code';
    const bridgeBin = '/Users/dev/.vscode/extensions/anthropic.claude-code-2.1.353/resources/native-binary/claude';
    const { monitor, kills, procs, alive } = setup([
      { pid: 500, ppid: 1, pgid: 500, name: 'Code', cmd: vscodeBin },
      { pid: 501, ppid: 500, pgid: 500, name: VSCODE_HELPER, cmd: VSCODE_HELPER },
      // Directly under VS Code in the watched repo: must never be a pause target
      { pid: 502, ppid: 501, pgid: 500, name: bridgeBin, cmd: `${bridgeBin} --claude-in-chrome-mcp`, cwd: REPO, etime: '01:00:00' },
      agent(100, REPO, { cpu: 1 }),
    ]);
    await monitor.scan(1_000);
    const asked = monitor.getPauseTargets();
    expect(asked.map((t) => t.pid)).toEqual([100]);

    // If the confirmed agent starts `claude mcp serve` while the question is open, pause holds it as
    // an MCP server of that agent rather than treating it as a new unasked agent.
    procs.push({ pid: 105, ppid: 100, pgid: 100, name: 'claude', cmd: 'claude mcp serve', cwd: REPO, etime: '00:01' });
    alive.add(105);
    expect(monitor.pauseTargets(asked)).toEqual({
      pids: [100, 105],
      gone: [],
      notAsked: [],
      alsoHeld: [105],
      belowEnding: [],
      notHeld: [],
    });
    expect(kills.map((k) => k.pid)).toEqual([100, 105]);
    monitor.resumePaused();
  });
});
