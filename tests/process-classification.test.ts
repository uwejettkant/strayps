import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDemoProcesses } from '../src/cli/demo.js';
import { ProcessMonitor } from '../src/core/process-monitor.js';
import type { CwdLookup } from '../src/core/processes/cwd.js';
import { STALE_QUIET_SEC } from '../src/core/processes/classify.js';
import { isAppOrTerminal } from '../src/core/processes/recognition.js';
import type { RawProcessInfo } from '../src/core/processes/types.js';
import { agent, mcp, OTHER, REPO, setup, VSCODE_HELPER } from './helpers/processes.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('ProcessMonitor classification (production rules)', () => {
  it('treats an idle MCP server with a living parent as STANDBY, however long it waits', async () => {
    const { monitor } = setup([agent(100, REPO, { cpu: 3 }), mcp(101, 100, { etime: '09:12:00' })]);

    const t0 = 1_000_000;
    await monitor.scan(t0);
    const later = await monitor.scan(t0 + 10 * 60_000);

    const child = later.find((p) => p.pid === 101)!;
    expect(child.status).toBe('STANDBY');
    expect(child.agentPid).toBe(100);
    expect(monitor.getFrozenProcesses()).toHaveLength(0);
  });

  it('keeps tool processes of the watched session out of STALE, whatever their own working directory is', async () => {
    // Second half of the "22,042 seconds" incident: the session's MCP server was flagged too.
    // MCP servers often run in "/" (unresolvable) or in their own install directory.
    const { monitor } = setup([
      agent(100, REPO, { cpu: 3, etime: '06:07:22' }),
      mcp(101, 100, { etime: '06:07:20' }),
      mcp(102, 100, { etime: '06:07:20', cwd: '/opt/tools/some-mcp' }),
    ]);

    const list = await monitor.scan(1_000);
    for (const pid of [101, 102]) {
      const child = list.find((p) => p.pid === pid)!;
      expect(child.status).toBe('STANDBY');
      expect(child.inWatchedRepo).toBe(true);
    }
    expect(monitor.getFrozenProcesses()).toHaveLength(0);
  });

  it('never marks the agent session of the watched repo as stale or frozen, across scans and beyond 6 hours', async () => {
    // Regression for the "22,042 seconds" incident: an idle moment after six hours of work
    const { monitor } = setup([agent(62536, REPO, { ppid: 62163, etime: '06:07:22', cpu: 0 })]);
    const onFrozen = vi.fn();
    monitor.on('process-frozen', onFrozen);

    const t0 = 2_000_000;
    await monitor.scan(t0);
    await monitor.scan(t0 + 46_000);
    const list = await monitor.scan(t0 + 30 * 60_000);

    expect(list[0].status).toBe('IDLE');
    expect(list[0].inWatchedRepo).toBe(true);
    expect(list[0].pauseTarget).toBe(true);
    expect(onFrozen).not.toHaveBeenCalled();
  });

  it('protects no session without a current repository: an old idle agent anywhere is called STALE, with its MCP server', async () => {
    // Started in ~ the whole home directory was "this repo": every agent was protected by the rule
    // above and STALE never came. Without a repository, every session is judged by the same rules
    // (maintainer decision, 29.11.2026). Still an observation: nothing is ended because of it.
    const table = () => [
      agent(600, REPO, { etime: '07:00:00', cpu: 0, cpuTimeSec: 40 }),
      mcp(601, 600, { cwd: REPO, etime: '07:00:00', cpuTimeSec: 2 }),
    ];
    const { monitor } = setup(table(), { rootDir: null });
    // no repository is not the directory strayps was started in either
    const { monitor: inCwd } = setup([agent(700, process.cwd(), { cpu: 0, etime: '07:00:00', cpuTimeSec: 40 })], { rootDir: null });
    const [startedHere] = await inCwd.scan(1_000);
    expect(startedHere.inWatchedRepo).toBe(false);
    expect(startedHere.pauseTarget).toBe(false);
    const { monitor: inRepo } = setup(table());
    const t0 = 3_000_000;
    const at = async (m: ProcessMonitor, offsetMs: number) => {
      const list = await m.scan(t0 + offsetMs);
      return { agent: list.find((p) => p.pid === 600)!, server: list.find((p) => p.pid === 601)! };
    };

    for (const offsetMs of [0, 46_000]) {
      const { agent: seen, server } = await at(monitor, offsetMs);
      expect(seen.status, `${offsetMs} ms`).toBe('IDLE');
      expect(seen.inWatchedRepo).toBe(false);
      expect(seen.pauseTarget).toBe(false);
      expect(server.inWatchedRepo).toBe(false);
      expect(server.pauseTarget).toBe(false);
      // it is not said to be in a current repository: there is none
      expect(seen.reason).not.toContain('current repository');
      expect(seen.reason).toContain('Session in /work/current-repo');
    }
    const late = await at(monitor, STALE_QUIET_SEC * 1000);
    expect(late.agent.status).toBe('STALE');
    expect(late.server.status).toBe('STALE');
    const farBeyond = await at(monitor, 3 * 3600_000);
    expect(farBeyond.agent.status).toBe('STALE');

    // the other direction: started in that repository, the same session stays protected
    for (const offsetMs of [0, 46_000, STALE_QUIET_SEC * 1000, 3 * 3600_000]) {
      const { agent: seen, server } = await at(inRepo, offsetMs);
      expect(seen.status, `${offsetMs} ms`).toBe('IDLE');
      expect(seen.inWatchedRepo).toBe(true);
      expect(seen.pauseTarget).toBe(true);
      expect(server.status).toBe('STANDBY');
    }
  });

  it('flags an old session in another repository as STALE once it has used no CPU time for the quiet window', async () => {
    const { monitor, procs, alive } = setup([
      { pid: 500, ppid: 1, name: 'Code', cmd: '/Applications/Visual Studio Code.app/Contents/MacOS/Code' },
      { pid: 501, ppid: 500, name: 'Code Helper (Plugin)', cmd: '/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)' },
      // ps %cpu still shows a decaying average; the CPU time does not move
      agent(502, OTHER, { ppid: 501, etime: '02-15:40:05', cpu: 0.3, cpuTimeSec: 812.4 }),
      mcp(503, 502, { cwd: OTHER, etime: '02-15:40:01', cpuTimeSec: 3.1 }),
    ]);
    const t0 = Date.now();
    const at = async (offsetSec: number) => (await monitor.scan(t0 + offsetSec * 1000)).find((p) => p.pid === 502)!;
    const onFrozen = vi.fn();
    const onRecovered = vi.fn();
    monitor.on('process-frozen', onFrozen);
    monitor.on('process-recovered', onRecovered);

    // strayps has only just started watching: no evidence of inactivity yet
    expect((await at(0)).status).not.toBe('STALE');
    expect((await at(STALE_QUIET_SEC - 1)).status).not.toBe('STALE');

    // idle is not zero: timers and housekeeping use a little CPU time
    procs.find((p) => p.pid === 502)!.cpuTimeSec = 812.45;
    const session = await at(STALE_QUIET_SEC);
    expect(session.status).toBe('STALE');
    expect(session.host).toBe('VS Code');
    expect(session.reason).toBe(
      'Session in /work/other-repo, running for 2d 15h, idle: no new process and 0.05 s CPU time in the last 10m, attached to VS Code',
    );
    // an observation, not a verdict: age alone has been wrong about sessions still in use
    expect(session.reason).not.toMatch(/safe to kill/i);
    expect(session.inWatchedRepo).toBe(false);
    expect(session.pauseTarget).toBe(false);
    // the editor itself is not an agent process
    expect((await monitor.scan(t0 + STALE_QUIET_SEC * 1000)).map((p) => p.pid).sort()).toEqual([502, 503]);
    // reported once, with its idle MCP server, and among the processes that look left behind
    expect(onFrozen.mock.calls.map(([proc]) => proc.pid)).toEqual([502, 503]);
    expect(monitor.getFrozenProcesses().map((p) => p.pid)).toContain(502);

    // as soon as it works again, it is no longer stale: a tool call starts a process
    procs.push({ pid: 504, ppid: 502, name: 'git', cmd: 'git status' });
    alive.add(504);
    const working = await at(STALE_QUIET_SEC + 2);
    expect(working.status).not.toBe('STALE');
    expect(working.reason).toContain('in use: started a process 0s ago');
    expect(onRecovered.mock.calls.map(([proc]) => proc.pid)).toEqual([502, 503]);
    // and it stays in use for the whole window after that, even when the process is gone again
    procs.splice(procs.findIndex((p) => p.pid === 504), 1);
    expect((await at(STALE_QUIET_SEC * 2)).status).not.toBe('STALE');
    expect((await at(STALE_QUIET_SEC * 2 + 4)).status).toBe('STALE');
  });

  it('calls a resting agent stale although it ticks: idle agents used up to 6.5 s of CPU time per 10 minutes', async () => {
    // Measured on 20.11.2026: idle agy 0.8 to 1.0 s, idle claude in a terminal 1.4 to 5.5 s, idle
    // claude in Claude Desktop 4.6 to 6.5 s per 10 minutes; none of them started a process
    const { monitor, procs } = setup([agent(502, OTHER, { etime: '02-15:40:05', cpuTimeSec: 100 }), mcp(503, 502, { cwd: OTHER, cpuTimeSec: 0.4 })]);
    const t0 = Date.now();
    for (let minute = 0; minute <= 10; minute++) {
      procs[0].cpuTimeSec = 100 + minute * 0.65;
      await monitor.scan(t0 + minute * 60_000);
    }
    const session = (await monitor.scan(t0 + 10 * 60_000)).find((p) => p.pid === 502)!;
    expect(session.status).toBe('STALE');
    expect(session.reason).toContain('idle: no new process and 6.50 s CPU time in the last 10m');
  });

  it('never calls a session stale while it starts processes, however little CPU time it uses', async () => {
    // a working agent runs tools (a shell, git, rg, tests); a resting one starts nothing
    const { monitor, procs, alive } = setup([agent(502, OTHER, { etime: '02-15:40:05', cpuTimeSec: 100 })]);
    const t0 = Date.now();
    for (let minute = 0; minute <= 60; minute++) {
      if (minute % 8 === 0) {
        procs.push({ pid: 9000 + minute, ppid: 502, name: 'zsh', cmd: '/bin/zsh -c git diff' });
        alive.add(9000 + minute);
      }
      const [session] = (await monitor.scan(t0 + minute * 60_000)).filter((p) => p.pid === 502);
      expect(session.status, `minute ${minute}`).not.toBe('STALE');
    }
  });

  it('does not count the processes strayps starts itself as work of the agent that started it', async () => {
    // strayps runs ps every 2 s; started from an agent's shell, that agent looked busy forever
    const { monitor, procs, alive } = setup(
      [
        agent(502, OTHER, { etime: '02-15:40:05', cpuTimeSec: 100 }),
        { pid: 600, ppid: 502, name: 'node', cmd: 'node strayps watch' },
      ],
      { selfPid: 600 },
    );
    const t0 = Date.now();
    for (let minute = 0; minute <= 10; minute++) {
      procs.push({ pid: 7000 + minute, ppid: 600, name: 'ps', cmd: 'ps -Ao pid,comm' });
      alive.add(7000 + minute);
      await monitor.scan(t0 + minute * 60_000);
    }
    const session = (await monitor.scan(t0 + 10 * 60_000)).find((p) => p.pid === 502)!;
    expect(session.status).toBe('STALE');
  });

  it('starts watching a process anew when one scan did not list it', async () => {
    // its CPU time samples from before the gap must not count as a watched window
    const { monitor, procs, alive } = setup([agent(502, OTHER, { etime: '02-15:40:05', cpuTimeSec: 100 })]);
    const t0 = Date.now();
    await monitor.scan(t0);
    alive.delete(502);
    expect(await monitor.scan(t0 + 2_000)).toEqual([]);
    alive.add(502);
    procs[0].etime = '02-15:50:05';
    procs[0].cpuTimeSec = 100.5;
    const [session] = await monitor.scan(t0 + STALE_QUIET_SEC * 1000);
    expect(session.status).not.toBe('STALE');
    expect(session.reason).toContain('watching for 10m whether it is still in use');
  });

  it('counts a process as new when its PID comes back for another tool call', async () => {
    const { monitor, alive } = setup([
      agent(502, OTHER, { etime: '02-15:40:05', cpuTimeSec: 100 }),
      { pid: 600, ppid: 502, name: 'zsh', cmd: '/bin/zsh -c git status', etime: '00:01' },
    ]);
    const t0 = Date.now();
    await monitor.scan(t0);
    alive.delete(600);
    await monitor.scan(t0 + 2_000);
    alive.add(600);
    const [session] = (await monitor.scan(t0 + STALE_QUIET_SEC * 1000)).filter((p) => p.pid === 502);
    expect(session.status).not.toBe('STALE');
    expect(session.reason).toContain('in use: started a process 0s ago');
  });

  it('takes the working directories of the listed processes from the resolver, as the real lister reads none', async () => {
    const asked: { cwd: number[][]; memory: number[][] } = { cwd: [], memory: [] };
    const monitor = new ProcessMonitor({
      rootDir: REPO,
      selfPid: 999_999,
      processLister: async () => [
        { pid: 50, ppid: 1, name: 'zsh', cmd: '-zsh' },
        agent(100, REPO, { ppid: 50, cwd: undefined }),
        mcp(101, 100),
        agent(200, OTHER, { cwd: undefined }),
        { pid: 300, ppid: 1, name: 'vim', cmd: 'vim notes.md' },
      ],
      cwdResolver: async (pids) => {
        asked.cwd.push([...pids].sort((a, b) => a - b));
        return new Map([
          [50, REPO],
          [100, REPO],
          [101, '/opt/tools/some-mcp'],
          [200, OTHER],
        ]);
      },
      memoryReader: async (pids) => {
        asked.memory.push([...pids].sort((a, b) => a - b));
        return new Map();
      },
    });
    const byPid = new Map((await monitor.scan(1_000)).map((p) => [p.pid, p]));
    // only what is listed is looked up, never the shell or the editor of the user
    expect(asked).toEqual({ cwd: [[100, 101, 200]], memory: [[100, 101, 200]] });
    expect(byPid.get(100)).toMatchObject({ cwd: REPO, inWatchedRepo: true });
    // through the agent's resolved directory, not its own
    expect(byPid.get(101)).toMatchObject({ cwd: '/opt/tools/some-mcp', inWatchedRepo: true });
    expect(byPid.get(200)).toMatchObject({ cwd: OTHER, inWatchedRepo: false });
  });

  it('never calls an old session in another repository stale while it keeps using CPU time', async () => {
    // a two-day-old session at an open editor window was called stale by age alone
    const { monitor, procs } = setup([agent(502, OTHER, { etime: '02-15:40:05', cpuTimeSec: 100 })]);
    const t0 = Date.now();
    for (let minute = 0; minute <= 60; minute += 5) {
      // working without starting a process (a long answer): 1 s of CPU time per minute
      procs[0].cpuTimeSec = 100 + minute * 1.0;
      const [session] = await monitor.scan(t0 + minute * 60_000);
      expect(session.status, `minute ${minute}`).not.toBe('STALE');
    }
  });

  it('says where a young session in another repository works instead of calling it the current one', async () => {
    const { monitor } = setup([agent(502, OTHER, { etime: '30:00', cpuTimeSec: 1 })]);
    const [session] = await monitor.scan(Date.now());
    expect(session.reason).toBe('Session in /work/other-repo (open for 30m 0s)');
  });

  it('never calls a session stale when its CPU time cannot be read', async () => {
    const { monitor } = setup([agent(502, OTHER, { etime: '13-00:00:00', cpu: 0 })]);
    const t0 = Date.now();
    for (const offset of [0, STALE_QUIET_SEC, 24 * 3600]) {
      const [session] = await monitor.scan(t0 + offset * 1000);
      expect(session.status).not.toBe('STALE');
    }
    const [session] = await monitor.scan(t0 + 1000);
    expect(session.reason).toContain('its CPU time cannot be read, so it is never called stale');
  });

  it('does not call a quiet process frozen while its parent is alive, however long it is quiet', async () => {
    // a resting watch server, a browser and a young session in another repository
    // were "frozen" after 45 quiet seconds. Quiet is not frozen.
    const { monitor } = setup([
      { pid: 50, name: 'zsh', cmd: '-zsh', cwd: REPO, cpu: 0, etime: '02:00:00' },
      agent(52, REPO, { ppid: 50, etime: '40:00' }),
      { pid: 51, ppid: 52, name: 'node', cmd: 'node node_modules/.bin/tsx watch src/server.ts', cwd: REPO, cpu: 0, etime: '30:00' },
      { pid: 60, name: 'zsh', cmd: '-zsh', cwd: OTHER, cpu: 0, etime: '02:00:00' },
      agent(62, OTHER, { ppid: 60, etime: '15:00' }),
      { pid: 61, ppid: 62, name: 'Chromium', cmd: 'Chromium --headless --remote-debugging-port=9222', cpu: 0, etime: '14:00' },
    ]);
    const t0 = Date.now();
    for (const t of [t0, t0 + 46_000, t0 + 3_600_000]) {
      const list = await monitor.scan(t);
      for (const pid of [51, 61, 62]) {
        const proc = list.find((p) => p.pid === pid);
        expect(proc, `PID ${pid} at +${(t - t0) / 1000}s`).toBeDefined();
        expect(proc?.status, `PID ${pid} at +${(t - t0) / 1000}s`).not.toBe('FROZEN');
      }
    }
    expect(monitor.getFrozenProcesses()).toEqual([]);
  });

  it('calls a quiet process frozen only when its parent is gone', async () => {
    // Its process group (that of the agent that started it) has no leader any more
    const { monitor } = setup([mcp(70, 1, { pgid: 69, etime: '01:00:00' })]);
    const t0 = Date.now();
    await monitor.scan(t0);
    const [orphan] = await monitor.scan(t0 + 46_000);
    expect(orphan.status).toBe('FROZEN');
    expect(orphan.reason).toContain('its parent is gone');
  });

  it('does not take an app started from the Dock or Finder for an orphan', async () => {
    // On macOS launchd (PID 1) is the parent of every app it starts, and makes each one the
    // leader of its own process group. A process whose parent died keeps its old group.
    const t0 = Date.now();
    const { monitor } = setup([
      { pid: 80, ppid: 1, pgid: 80, name: 'mcp-inspector', cmd: '/Applications/MCP Inspector.app/Contents/MacOS/mcp-inspector', cpu: 0, etime: '05:00:00' },
      // without a process group (a lister that reads none) there is no evidence that the parent is gone
      mcp(81, 1, { etime: '05:00:00' }),
    ]);
    for (const t of [t0, t0 + 46_000, t0 + 3_600_000]) {
      const list = await monitor.scan(t);
      expect(list.map((p) => [p.pid, p.status]).sort()).toEqual([
        [80, 'IDLE'],
        [81, 'IDLE'],
      ]);
    }
  });

  it('keeps an idle MCP server of a running app in STANDBY, however old it is', async () => {
    // Measured on 20.11.2026: an MCP server of the open Antigravity app, without a working
    // directory, 10 h old and 0.00 s CPU time in 10 min, was called STALE. It waits for tool calls.
    const t0 = Date.now();
    const { monitor } = setup([
      { pid: 90, ppid: 1, pgid: 90, name: 'Electron', cmd: '/Applications/Antigravity.app/Contents/MacOS/Electron', cpu: 0, etime: '10:07:00' },
      { pid: 91, ppid: 90, pgid: 90, name: 'Antigravity Helper', cmd: '/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper', cpu: 0, etime: '10:07:00' },
      mcp(92, 91, { pgid: 90, etime: '10:07:00', cpuTimeSec: 0.4 }),
    ]);
    for (const offset of [0, 46, STALE_QUIET_SEC, STALE_QUIET_SEC + 3600]) {
      const server = (await monitor.scan(t0 + offset * 1000)).find((p) => p.pid === 92)!;
      expect(server.status, `after ${offset} s`).toBe('STANDBY');
      expect(server.host).toBe('Antigravity');
    }
  });

  it('keeps an MCP server Claude Desktop started itself in STANDBY, but not one in an SSH session', async () => {
    const t0 = Date.now();
    const { monitor } = setup([
      { pid: 600, ppid: 1, pgid: 600, name: '/Applications/Claude.app/Contents/MacOS/Claude', cmd: '/Applications/Claude.app/Contents/MacOS/Claude', etime: '2-00:00:00' },
      mcp(601, 600, { pgid: 600, etime: '10:07:00', cpuTimeSec: 0.4 }),
      // an SSH login says nothing about whether anyone still uses what runs in it
      { pid: 700, ppid: 1, pgid: 700, name: 'sshd', cmd: '/usr/sbin/sshd -D', etime: '9-00:00:00' },
      { pid: 701, ppid: 700, pgid: 701, name: 'sshd', cmd: 'sshd: dev@pts/0', etime: '2-00:00:00' },
      { pid: 702, ppid: 701, pgid: 702, name: 'bash', cmd: '-bash', etime: '2-00:00:00' },
      mcp(703, 702, { pgid: 703, etime: '10:07:00', cpuTimeSec: 0.4 }),
    ]);
    await monitor.scan(t0);
    const byPid = new Map((await monitor.scan(t0 + STALE_QUIET_SEC * 1000)).map((p) => [p.pid, p]));
    expect(byPid.get(601)).toMatchObject({ host: 'Claude Desktop', status: 'STANDBY' });
    expect(byPid.get(601)?.agentPid).toBeUndefined();
    expect(byPid.get(703)).toMatchObject({ host: 'SSH session', status: 'STALE' });
    expect(byPid.get(703)?.reason).toContain('attached to SSH session');
  });

  it('still calls an old idle MCP server stale when no app holds it', async () => {
    const t0 = Date.now();
    const { monitor } = setup([
      // detached: started by launchd, leader of its own group, nobody waiting for its answers
      mcp(93, 1, { pgid: 93, etime: '10:07:00', cpuTimeSec: 0.4 }),
      // held by a terminal, not by an app: the terminal says nothing about whether it is in use
      { pid: 94, ppid: 1, pgid: 94, name: 'tmux', cmd: 'tmux new -s work', cpu: 0, etime: '2-00:00:00' },
      { pid: 95, ppid: 94, pgid: 95, name: 'zsh', cmd: '-zsh', cpu: 0, etime: '2-00:00:00' },
      mcp(96, 95, { pgid: 96, etime: '10:07:00', cpuTimeSec: 0.4 }),
    ]);
    await monitor.scan(t0);
    const list = await monitor.scan(t0 + STALE_QUIET_SEC * 1000);
    expect(list.filter((p) => p.pid === 93 || p.pid === 96).map((p) => [p.pid, p.status])).toEqual([
      [93, 'STALE'],
      [96, 'STALE'],
    ]);
    expect(list.find((p) => p.pid === 93)!.reason).toContain('MCP process without a working directory');
    // launchd is no app: the server is detached, and the reason does not call that an attachment
    expect(list.find((p) => p.pid === 93)!.host).toBe('detached');
    expect(list.find((p) => p.pid === 93)!.reason).not.toContain('attached to');
    expect(list.find((p) => p.pid === 96)!.host).toBe('tmux');
  });

  it('keeps an idle MCP server of an active agent in another repository in STANDBY, and marks it STALE once the agent is stale', async () => {
    // Seen on 22.11.2026: an active Claude Desktop session in another repo (PID 3397) had its
    // dataforseo MCP server (PID 3578, same repo cwd) marked STALE because rule 3 ran before
    // STANDBY without checking the agent. Put the MCP servers before the agent in ps order so the
    // test also proves scan order does not lag by a scan.
    const t0 = Date.now();
    const { monitor, procs, alive } = setup([
      mcp(504, 503, { cwd: OTHER, etime: '1-03:00:00', cpuTimeSec: 0.4 }),
      mcp(505, 502, { etime: '1-03:00:00', cpuTimeSec: 0.4 }),
      { pid: 500, ppid: 1, pgid: 500, name: '/Applications/Claude.app/Contents/MacOS/Claude', cmd: '/Applications/Claude.app/Contents/MacOS/Claude', etime: '2-00:00:00' },
      { pid: 501, ppid: 500, pgid: 501, name: '/Applications/Claude.app/Contents/Helpers/disclaimer', cmd: '/Applications/Claude.app/Contents/Helpers/disclaimer', etime: '1-03:00:00' },
      agent(502, OTHER, { ppid: 501, pgid: 501, etime: '1-03:00:00', cpu: 1.0, cpuTimeSec: 100 }),
      { pid: 503, ppid: 502, pgid: 501, name: 'npm', cmd: 'npm exec dataforseo-mcp-server@latest', cwd: OTHER, etime: '1-03:00:00' },
    ]);
    const find = (list: Awaited<ReturnType<typeof monitor.scan>>, pid: number) => list.find((p) => p.pid === pid)!;

    // While the agent keeps working across 46s, 10m and 1h, both MCP servers stay STANDBY
    for (const [step, offsetSec] of [0, 46, STALE_QUIET_SEC, STALE_QUIET_SEC + 3600].entries()) {
      procs.find((p) => p.pid === 502)!.cpuTimeSec = 100 + step * 15;
      const list = await monitor.scan(t0 + offsetSec * 1000);
      expect(find(list, 502).status, `agent at +${offsetSec}s`).not.toBe('STALE');
      expect(find(list, 504).status, `repo-cwd MCP at +${offsetSec}s`).toBe('STANDBY');
      expect(find(list, 505).status, `root-cwd MCP at +${offsetSec}s`).toBe('STANDBY');
    }

    // Once the agent sits idle for the quiet window, agent and its idle MCP servers become STALE together
    const staleAt = t0 + (STALE_QUIET_SEC * 2 + 3600) * 1000;
    const staleList = await monitor.scan(staleAt);
    expect(find(staleList, 502).status).toBe('STALE');
    expect(find(staleList, 504).status).toBe('STALE');
    expect(find(staleList, 505).status).toBe('STALE');

    // As soon as the agent starts a tool call again, its MCP servers return to STANDBY on the same scan
    procs.push({ pid: 509, ppid: 502, name: 'git', cmd: 'git status' });
    alive.add(509);
    const resumed = await monitor.scan(staleAt + 2000);
    expect(find(resumed, 502).status).not.toBe('STALE');
    expect(find(resumed, 504).status).toBe('STANDBY');
    expect(find(resumed, 505).status).toBe('STANDBY');
  });

  it('keeps an idle MCP server of a running editor in STANDBY even with a working directory in another repository', async () => {
    const t0 = Date.now();
    const { monitor } = setup([
      { pid: 600, ppid: 1, pgid: 600, name: '/Applications/Visual Studio Code.app/Contents/MacOS/Code', cmd: '/Applications/Visual Studio Code.app/Contents/MacOS/Code', etime: '10:07:00' },
      { pid: 601, ppid: 600, pgid: 600, name: 'Code Helper (Plugin)', cmd: '/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)', etime: '10:07:00' },
      mcp(602, 601, { pgid: 600, cwd: OTHER, etime: '10:07:00', cpuTimeSec: 0.4 }),
      // Other direction: a terminal-held MCP server in another repo (no app, no agent) still becomes STALE
      { pid: 610, ppid: 1, pgid: 610, name: 'tmux', cmd: 'tmux new -s work', etime: '2-00:00:00' },
      { pid: 611, ppid: 610, pgid: 611, name: 'zsh', cmd: '-zsh', cwd: OTHER, etime: '2-00:00:00' },
      mcp(612, 611, { pgid: 612, cwd: OTHER, etime: '10:07:00', cpuTimeSec: 0.4 }),
    ]);
    for (const offset of [0, 46, STALE_QUIET_SEC, STALE_QUIET_SEC + 3600]) {
      const list = await monitor.scan(t0 + offset * 1000);
      expect(list.find((p) => p.pid === 602)!.status, `editor MCP at +${offset}s`).toBe('STANDBY');
    }
    const afterQuiet = await monitor.scan(t0 + (STALE_QUIET_SEC + 3602) * 1000);
    expect(afterQuiet.find((p) => p.pid === 612)!.status).toBe('STALE');
  });

  it('keeps an idle child of an active agent in another repo out of STALE, while a sub-agent in another repo is judged on its own', async () => {
    const t0 = Date.now();
    const { monitor, procs } = setup([
      agent(700, OTHER, { etime: '08:00:00', cpu: 2.0, cpuTimeSec: 100 }),
      { pid: 701, ppid: 700, name: 'Chromium', cmd: 'Chromium --headless', cwd: OTHER, etime: '08:00:00', cpu: 0, cpuTimeSec: 0.4 },
      agent(702, '/work/third-repo', { ppid: 700, etime: '08:00:00', cpu: 0, cpuTimeSec: 10 }),
    ]);
    await monitor.scan(t0);
    procs.find((p) => p.pid === 700)!.cpuTimeSec = 120;
    const list = await monitor.scan(t0 + STALE_QUIET_SEC * 1000);
    expect(list.find((p) => p.pid === 700)!.status).not.toBe('STALE');
    expect(list.find((p) => p.pid === 701)!.status).not.toBe('STALE');
    expect(list.find((p) => p.pid === 702)!.status).toBe('STALE');
  });

  it('marks tool processes started by an agent of the watched repo as belonging to it', async () => {
    const { monitor } = setup([
      agent(100, REPO, { cpu: 2 }),
      { pid: 110, ppid: 100, name: 'npm', cmd: 'npm exec some-mcp-server' },
      mcp(111, 110, { cwd: '/' }),
      agent(200, OTHER, { cpu: 2 }),
      mcp(201, 200, { cwd: OTHER }),
    ]);

    const list = await monitor.scan(1_000);
    const byPid = new Map(list.map((p) => [p.pid, p]));
    expect(byPid.get(100)?.inWatchedRepo).toBe(true);
    expect(byPid.get(111)?.inWatchedRepo).toBe(true);
    expect(byPid.get(200)?.inWatchedRepo).toBe(false);
    expect(byPid.get(201)?.inWatchedRepo).toBe(false);
    // the npm wrapper with a running child is not listed separately
    expect(byPid.has(110)).toBe(false);
  });

  it('counts only the repository and what is inside it as the watched repository', async () => {
    const { monitor } = setup([agent(100, `${REPO}-old`), agent(101, `${REPO}/packages/app`), agent(102, REPO)]);
    const byPid = new Map((await monitor.scan(1_000)).map((p) => [p.pid, p]));
    expect(byPid.get(100)).toMatchObject({ inWatchedRepo: false, pauseTarget: false });
    expect(byPid.get(101)?.inWatchedRepo).toBe(true);
    expect(byPid.get(102)?.inWatchedRepo).toBe(true);
  });

  it('names the nearest agent a process descends from, through shells and wrappers that are not listed', async () => {
    // agentPid decides what ends with an agent: a sub-agent's server ends with the sub-agent
    const { monitor } = setup([
      agent(100, REPO, { cpu: 1 }),
      { pid: 101, ppid: 100, name: 'zsh', cmd: '/bin/zsh -c codex', cwd: REPO, etime: '20:00' },
      { pid: 102, ppid: 101, name: 'codex', cmd: 'codex --full-auto', cwd: REPO, cpu: 1, etime: '20:00' },
      { pid: 103, ppid: 102, name: 'npm', cmd: 'npm run dev', cwd: REPO, etime: '10:00' },
      { pid: 104, ppid: 103, name: 'node', cmd: 'node node_modules/.bin/next dev', cwd: REPO, etime: '10:00' },
      mcp(105, 102),
      mcp(106, 100),
    ]);
    const byPid = new Map((await monitor.scan(1_000)).map((p) => [p.pid, p]));
    expect([...byPid.keys()].sort((a, b) => a - b)).toEqual([100, 102, 104, 105, 106]);
    expect(byPid.get(102)?.agentPid).toBe(100);
    expect(byPid.get(104)?.agentPid).toBe(102);
    expect(byPid.get(105)?.agentPid).toBe(102);
    expect(byPid.get(106)?.agentPid).toBe(100);
    expect(byPid.get(100)?.agentPid).toBeUndefined();
  });

  it('never lists strayps or the wrappers that started it when their paths name MCP', async () => {
    // a checkout of strayps in ~/code/mcp/... made its own wrapper an MCP server of the agent
    const { monitor } = setup(
      [
        { pid: 10, ppid: 1, name: 'zsh', cmd: '-zsh' },
        agent(15, REPO, { ppid: 10, cpu: 1 }),
        { pid: 20, ppid: 15, name: 'node', cmd: 'node /work/mcp-tools/strayps/node_modules/.bin/tsx src/cli.ts watch', etime: '05:00' },
        { pid: 30, ppid: 20, name: 'node', cmd: 'node /work/mcp-tools/strayps/src/cli.ts watch', etime: '05:00' },
      ],
      { selfPid: 30 },
    );
    const list = await monitor.scan(1_000);
    expect(list.map((p) => [p.pid, p.category])).toEqual([[15, 'agent']]);
  });

  it('does not list the wrappers that launched strayps itself', async () => {
    const { monitor } = setup(
      [
        { pid: 10, ppid: 1, name: 'zsh', cmd: '-zsh' },
        agent(15, REPO, { ppid: 10, cpu: 1 }),
        { pid: 20, ppid: 15, name: 'node', cmd: `node ${REPO}/node_modules/.bin/tsx src/cli.ts watch`, etime: '05:00' },
        { pid: 30, ppid: 20, name: 'node', cmd: 'node src/cli.ts watch', etime: '05:00' },
        { pid: 40, ppid: 15, name: 'node', cmd: 'node ./node_modules/.bin/tsx watch server.ts', cwd: REPO, etime: '05:00' },
      ],
      { selfPid: 30 },
    );

    const list = await monitor.scan(1_000);
    expect(list.map((p) => [p.pid, p.category])).toEqual([[15, 'agent'], [40, 'child']]);
  });

  it('measures activity by CPU time between scans: ps %cpu only on the first scan, and a tick below 5 ms is noise', async () => {
    const { monitor, procs } = setup([agent(100, REPO, { cpu: 3, cpuTimeSec: 10 })]);
    const t0 = Date.now();
    expect((await monitor.scan(t0))[0].status).toBe('ACTIVE');
    // %cpu is a decaying average: it still says 3 % when the process did nothing
    procs[0].cpuTimeSec = 10.004;
    expect((await monitor.scan(t0 + 2_000))[0].status).toBe('IDLE');
    procs[0].cpu = 0;
    procs[0].cpuTimeSec = 10.1;
    expect((await monitor.scan(t0 + 4_000))[0].status).toBe('ACTIVE');
  });

  it('calls an idle MCP server standby only while its parent chain is in the process table', async () => {
    const { monitor } = setup([
      // started by an app launchd started: PID 1 itself is not in the table, and need not be
      { pid: 600, ppid: 1, pgid: 600, name: '/Applications/Claude.app/Contents/MacOS/Claude', cmd: '/Applications/Claude.app/Contents/MacOS/Claude' },
      mcp(601, 600),
      // its client is listed, the client's parent is not: the chain is broken
      { pid: 700, ppid: 650, name: 'node', cmd: 'node /opt/tools/agent-host.js', cwd: OTHER, etime: '10:00' },
      mcp(701, 700),
    ]);
    const byPid = new Map((await monitor.scan(1_000)).map((p) => [p.pid, p]));
    expect(byPid.get(601)?.status).toBe('STANDBY');
    expect(byPid.get(701)?.status).not.toBe('STANDBY');
    expect(byPid.get(701)?.reason).toBe('Idle MCP process waiting for requests');
  });

  it('keeps the previous list and reports when the process scan itself fails', async () => {
    let fail = false;
    const monitor = new ProcessMonitor({
      rootDir: REPO,
      selfPid: 999_999,
      processLister: async () => {
        if (fail) throw new Error('ps: command not found');
        return [agent(100, REPO, { cpu: 1 })];
      },
    });
    const onError = vi.fn();
    monitor.on('scan-error', onError);

    await monitor.scan(1_000);
    fail = true;
    const scanned = monitor.scan(2_000);
    // a failed ps never rejects the scan: front ends keep showing the last list
    await expect(scanned).resolves.toBeInstanceOf(Array);
    const list = await scanned;

    expect(list.map((p) => p.pid)).toEqual([100]);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('runs one scan at a time when calls overlap', async () => {
    let calls = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const monitor = new ProcessMonitor({
      rootDir: REPO,
      selfPid: 999_999,
      processLister: async () => {
        calls += 1;
        await gate;
        return [agent(100, REPO)];
      },
    });

    const first = monitor.scan(1_000);
    const second = monitor.scan(1_001);
    release();
    await Promise.all([first, second]);
    expect(calls).toBe(1);
  });
});

describe('ProcessMonitor agent detection (no list of products to keep up to date)', () => {
  // A terminal tab as seen on macOS: the terminal app, a login shell in it
  const terminalTab: RawProcessInfo[] = [
    { pid: 70, ppid: 1, name: '/Applications/Warp.app/Contents/MacOS/stable', cmd: '/Applications/Warp.app/Contents/MacOS/stable' },
    { pid: 71, ppid: 70, name: '-zsh', cmd: '-zsh' },
  ];

  it('finds an agent it has never heard of by the MCP server it starts', async () => {
    // Shape observed on 17.11.2026 with the Antigravity CLI: agent -> npm exec wrapper -> MCP server
    const { monitor } = setup([
      ...terminalTab,
      { pid: 80, ppid: 71, name: 'tool-agent', cmd: '/Users/dev/.local/bin/tool-agent', cwd: REPO, cpu: 0, rssKb: 90_000, etime: '33:08' },
      { pid: 81, ppid: 80, name: 'npm', cmd: 'npm exec some-mcp-server@latest', cwd: REPO },
      mcp(82, 81, { cwd: REPO }),
    ]);

    const t0 = 3_000_000;
    await monitor.scan(t0);
    const list = await monitor.scan(t0 + 30 * 60_000);
    const agentProc = list.find((p) => p.pid === 80);
    expect(agentProc).toMatchObject({ category: 'agent', detectedBy: 'mcp-client', inWatchedRepo: true });
    expect(['ACTIVE', 'IDLE']).toContain(agentProc!.status);
    expect(list.find((p) => p.pid === 82)).toMatchObject({ category: 'mcp', inWatchedRepo: true, agentPid: 80 });
    // the terminal, the shell and the npm wrapper are not listed
    expect(list.map((p) => p.pid).sort((a, b) => a - b)).toEqual([80, 82]);
  });

  it('never takes an editor, a desktop app or a terminal that starts MCP servers for an agent', async () => {
    const { monitor } = setup([
      { pid: 500, ppid: 1, name: '/Applications/Visual Studio Code.app/Contents/MacOS/Code', cmd: '/Applications/Visual Studio Code.app/Contents/MacOS/Code' },
      { pid: 501, ppid: 500, name: 'Code Helper (Plugin)', cmd: '/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)', cwd: REPO },
      mcp(502, 501, { cwd: REPO }),
      { pid: 600, ppid: 1, name: '/Applications/Claude.app/Contents/MacOS/Claude', cmd: '/Applications/Claude.app/Contents/MacOS/Claude' },
      mcp(601, 600),
      // an MCP proxy is no client of the server it runs: the app above both is
      mcp(602, 601, { cmd: 'node /x/node_modules/.bin/mcp-remote https://mcp.example.com/sse' }),
      ...terminalTab,
      mcp(73, 71, { cwd: REPO }),
    ]);

    const list = await monitor.scan(1_000);
    expect(list.filter((p) => p.category === 'agent')).toEqual([]);
    expect(list.map((p) => p.pid).sort((a, b) => a - b)).toEqual([73, 502, 601, 602]);
    expect(list.find((p) => p.pid === 502)?.host).toBe('VS Code');
  });

  it('recognizes an agent an IDE started even when its arguments name the IDE, and the IDE stays a host', async () => {
    // Seen on 20.11.2026: agy started by the Antigravity IDE, with "antigravity" in its arguments,
    // was taken for the IDE itself. It was not listed, and pause would not have held it.
    const app = '/Applications/Antigravity IDE.app/Contents';
    const { monitor } = setup([
      { pid: 300, ppid: 1, pgid: 300, name: `${app}/MacOS/Electron`, cmd: `${app}/MacOS/Electron` },
      {
        pid: 301,
        ppid: 300,
        name: `${app}/Frameworks/Antigravity IDE Helper (Plugin).app/Contents/MacOS/Antigravity IDE Helper (Plugin)`,
        cmd: `${app}/Frameworks/Antigravity IDE Helper (Plugin).app/Contents/MacOS/Antigravity IDE Helper (Plugin) --type=utility`,
      },
      { pid: 302, ppid: 301, name: '/Users/dev/.gemini/bin/agy', cmd: '/Users/dev/.gemini/bin/agy --client antigravity --stdio', cwd: REPO, cpu: 1, etime: '05:00:00' },
      { pid: 303, ppid: 302, name: 'npm', cmd: 'npm exec x-mcp-server', cwd: REPO, etime: '05:00:00' },
      mcp(304, 303, { cwd: REPO }),
      // an MCP server the IDE starts itself: the IDE is its host, not an agent
      mcp(305, 301, { cwd: REPO }),
    ]);
    const byPid = new Map((await monitor.scan(1_000)).map((p) => [p.pid, p]));
    expect(byPid.get(302)).toMatchObject({ category: 'agent', detectedBy: 'mcp-client', host: 'Antigravity', pauseTarget: true });
    expect(byPid.get(304)).toMatchObject({ category: 'mcp', agentPid: 302 });
    expect(byPid.get(305)?.agentPid).toBeUndefined();
    expect(byPid.get(305)?.host).toBe('Antigravity');
    expect(byPid.has(300) || byPid.has(301)).toBe(false);
  });

  it('never takes a program for a host because of a word in its arguments', async () => {
    // an agent named in the settings, run with arguments that name a terminal and an editor
    const { monitor } = setup([
      ...terminalTab,
      { pid: 90, ppid: 71, name: 'vibe', cmd: 'vibe --term xterm-256color --open-in windsurf', cwd: REPO, cpu: 1, etime: '05:00' },
      mcp(91, 90, { cwd: REPO }),
    ]);
    monitor.setAgentNames(['vibe']);
    const byPid = new Map((await monitor.scan(1_000)).map((p) => [p.pid, p]));
    expect(byPid.get(91)).toMatchObject({ agentPid: 90, host: 'terminal' });
  });

  it('never takes a program for an app because an app path or an app name is one of its arguments', async () => {
    const { monitor } = setup([
      ...terminalTab,
      // an agent nobody named, told to open an editor: still found by its MCP server
      { pid: 92, ppid: 71, name: 'tool-agent', cmd: 'tool-agent --open /Applications/Cursor.app/Contents/MacOS/Cursor', cwd: REPO, cpu: 1, etime: '05:00' },
      mcp(93, 92, { cwd: REPO }),
      // a tmux session named after an IDE is tmux, not the IDE
      { pid: 94, ppid: 1, pgid: 94, name: 'tmux', cmd: 'tmux new -s antigravity', etime: '2-00:00:00' },
      { pid: 95, ppid: 94, pgid: 95, name: 'zsh', cmd: '-zsh', etime: '2-00:00:00' },
      mcp(96, 95, { pgid: 96, etime: '10:07:00' }),
    ]);
    const byPid = new Map((await monitor.scan(1_000)).map((p) => [p.pid, p]));
    expect(byPid.get(92)).toMatchObject({ category: 'agent', detectedBy: 'mcp-client', host: 'terminal' });
    expect(byPid.get(93)).toMatchObject({ category: 'mcp', agentPid: 92 });
    expect(byPid.get(96)?.host).toBe('tmux');
  });

  it('names the nearest app a process hangs off: an editor started from a terminal hosts its MCP servers', async () => {
    const app = '/Applications/Cursor.app/Contents';
    const { monitor } = setup([
      ...terminalTab,
      { pid: 75, ppid: 71, name: `${app}/MacOS/Cursor`, cmd: `${app}/MacOS/Cursor` },
      { pid: 76, ppid: 75, name: `${app}/Frameworks/Cursor Helper (Plugin).app/Contents/MacOS/Cursor Helper (Plugin)`, cmd: `${app}/Frameworks/Cursor Helper (Plugin).app/Contents/MacOS/Cursor Helper (Plugin)` },
      mcp(77, 76, { cwd: REPO }),
    ]);
    const [server] = await monitor.scan(1_000);
    expect(server).toMatchObject({ pid: 77, host: 'Cursor' });
    expect(server.agentPid).toBeUndefined();
  });

  it('stops looking for the client of an MCP server at a terminal or a system helper, and never goes past one', async () => {
    // A Linux desktop session: the user's service manager started the terminal. Walked past the
    // terminal, the service manager became an agent, and every process of the session its child.
    const { monitor } = setup([
      { pid: 60, ppid: 1, name: 'systemd', cmd: '/lib/systemd/systemd --user' },
      { pid: 61, ppid: 60, name: 'gnome-terminal-server', cmd: '/usr/libexec/gnome-terminal-server' },
      { pid: 62, ppid: 61, name: 'bash', cmd: 'bash' },
      mcp(63, 62, { cwd: REPO }),
      { pid: 64, ppid: 60, name: 'node', cmd: 'node /home/dev/app/server.js', cwd: REPO, etime: '01:00:00' },
      // a system helper service that runs a bundled MCP server is no agent either
      { pid: 85, ppid: 1, name: '/Library/Example/Helper.xpc/Contents/MacOS/Helper', cmd: '/Library/Example/Helper.xpc/Contents/MacOS/Helper' },
      mcp(86, 85),
    ]);
    const list = await monitor.scan(1_000);
    expect(list.filter((p) => p.category === 'agent')).toEqual([]);
    expect(list.map((p) => p.pid).sort((a, b) => a - b)).toEqual([63, 86]);
    expect(list.find((p) => p.pid === 63)?.host).toBe('terminal');
  });

  it('recognizes an agent by its MCP server even when its path names an IDE, while refusing real IDEs and their helpers', async () => {
    // HOST_PATTERNS matched words anywhere in a path, so an MCP client inside ~/WebstormProjects
    // or ~/PycharmProjects looked like the IDE and was missed (maintainer decision, 22.11.2026)
    const { monitor } = setup([
      ...terminalTab,
      { pid: 80, ppid: 71, name: '/usr/local/bin/node', cmd: 'node /Users/x/WebstormProjects/my-agent/cli.js', cwd: REPO, cpu: 1, etime: '10:00' },
      mcp(81, 80, { cwd: REPO }),
      {
        pid: 82,
        ppid: 71,
        name: '/Users/x/PycharmProjects/bot/.venv/bin/python',
        cmd: '/Users/x/PycharmProjects/bot/.venv/bin/python /Users/x/PycharmProjects/bot/bot.py',
        cwd: REPO,
        cpu: 1,
        etime: '10:00',
      },
      mcp(83, 82, { cwd: REPO }),
      // other direction: real IDE processes that start MCP servers must never become agents
      { pid: 90, ppid: 1, pgid: 90, name: '/Applications/Antigravity.app/Contents/MacOS/Antigravity', cmd: '/Applications/Antigravity.app/Contents/MacOS/Antigravity' },
      {
        pid: 91,
        ppid: 90,
        pgid: 90,
        name: '/Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server',
        cmd: '/Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server --port 9000',
      },
      { pid: 92, ppid: 91, name: 'npm', cmd: 'npm exec x-mcp-server' },
      mcp(93, 92),
      { pid: 94, ppid: 1, pgid: 94, name: '/opt/jetbrains/bin/webstorm', cmd: '/opt/jetbrains/bin/webstorm' },
      mcp(95, 94, { cwd: REPO }),
      { pid: 96, ppid: 1, pgid: 96, name: '/home/dev/.vscode-server/bin/abc/node', cmd: '/home/dev/.vscode-server/bin/abc/node /home/dev/.vscode-server/bin/abc/out/server-main.js' },
      mcp(97, 96, { cwd: REPO }),
    ]);
    const byPid = new Map((await monitor.scan(1_000)).map((p) => [p.pid, p]));
    expect(byPid.get(80)).toMatchObject({ category: 'agent', detectedBy: 'mcp-client', host: 'terminal', pauseTarget: true });
    expect(byPid.get(81)).toMatchObject({ category: 'mcp', agentPid: 80, host: 'terminal' });
    expect(byPid.get(82)).toMatchObject({ category: 'agent', detectedBy: 'mcp-client', host: 'terminal', pauseTarget: true });
    expect(byPid.get(83)).toMatchObject({ category: 'mcp', agentPid: 82, host: 'terminal' });
    for (const idePid of [90, 91, 94, 96]) {
      expect(byPid.has(idePid), `IDE PID ${idePid} must not become an agent`).toBe(false);
    }
    expect(byPid.get(93)?.agentPid).toBeUndefined();
    expect(byPid.get(93)?.host).toBe('Antigravity');
    expect(byPid.get(95)?.agentPid).toBeUndefined();
    expect(byPid.get(95)?.host).toBe('JetBrains IDE');
    expect(byPid.get(97)?.agentPid).toBeUndefined();
  });

  it('does not take the login program of a terminal tab for an agent', async () => {
    // Terminal.app and Ghostty start the shell through login; an MCP server run by hand in such a
    // tab made login an agent, and everything in the tab its session (review, 20.11.2026)
    const { monitor } = setup([
      { pid: 80, ppid: 1, pgid: 80, name: '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal', cmd: '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal' },
      { pid: 81, ppid: 80, name: 'login', cmd: 'login -pf dev', cwd: REPO },
      { pid: 82, ppid: 81, name: '-zsh', cmd: '-zsh', cwd: REPO },
      { pid: 83, ppid: 82, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-inspector', cwd: REPO, etime: '10:00' },
      { pid: 84, ppid: 82, name: 'vim', cmd: 'vim notes.md', cwd: REPO, etime: '30:00' },
    ]);
    const list = await monitor.scan(1_000);
    expect(list.filter((p) => p.category === 'agent')).toEqual([]);
    expect(list.map((p) => p.pid)).toEqual([83]);
    expect(list[0].host).toBe('terminal');
  });

  it('recognizes programs named in the agents setting, by their exact name', async () => {
    const { monitor } = setup([
      ...terminalTab,
      { pid: 90, ppid: 71, name: 'vibe', cmd: 'vibe', cwd: REPO, cpu: 1, etime: '05:00' },
      { pid: 91, ppid: 71, name: 'python3', cmd: 'python3 /home/dev/.local/bin/vibe --resume', cwd: REPO, cpu: 1, etime: '05:00' },
      { pid: 92, ppid: 71, name: 'node', cmd: `node ${REPO}/tools/vibe-check.js`, cwd: REPO, cpu: 1, etime: '05:00' },
      { pid: 93, ppid: 71, name: 'node', cmd: 'node /home/dev/tools/vibe.mjs', cwd: REPO, cpu: 1, etime: '05:00' },
    ]);

    expect((await monitor.scan(1_000)).filter((p) => p.category === 'agent')).toEqual([]);

    monitor.setAgentNames(['Vibe']);
    const list = await monitor.scan(2_000);
    const agents = list.filter((p) => p.category === 'agent');
    expect(agents.map((p) => p.pid).sort((a, b) => a - b)).toEqual([90, 91, 93]);
    expect(agents.every((p) => p.detectedBy === 'setting')).toBe(true);
    // vibe-check.js only contains the name: no agent, and nothing an agent started
    expect(list.some((p) => p.pid === 92)).toBe(false);
  });

  it('does not take a program for an agent because its name merely contains one', async () => {
    const { monitor } = setup([
      agent(100, REPO, { cpu: 1 }),
      { pid: 101, ppid: 100, name: 'node', cmd: 'node /x/node_modules/.bin/codex-mcp-server', cwd: REPO },
      { pid: 102, ppid: 1, name: 'node', cmd: `node ${REPO}/scripts/aider-stats.js`, cwd: REPO },
      // an argument that names an agent does not make the program one
      { pid: 103, ppid: 1, name: 'git', cmd: 'git clone https://example.com/tools/aider', cwd: REPO, etime: '01:00' },
    ]);

    const list = await monitor.scan(1_000);
    expect(list.find((p) => p.pid === 101)?.category).toBe('mcp');
    // not an agent, so not listed at all: nothing an agent started either
    expect(list.some((p) => p.pid === 102)).toBe(false);
    expect(list.some((p) => p.pid === 103)).toBe(false);
  });

  it('still recognizes Claude Code, Codex and Aider by name, however they are started', async () => {
    const { monitor } = setup([
      agent(100, REPO),
      { pid: 110, ppid: 71, name: 'codex', cmd: '/usr/local/lib/node_modules/@openai/codex/vendor/aarch64-apple-darwin/codex/codex', cwd: REPO },
      { pid: 111, ppid: 71, name: 'node', cmd: 'node /usr/local/bin/codex --full-auto', cwd: REPO },
      { pid: 112, ppid: 71, name: 'python3.12', cmd: '/opt/homebrew/bin/python3.12 /Users/dev/.local/bin/aider --model x', cwd: REPO },
      { pid: 113, ppid: 71, name: 'python3', cmd: 'python3 -m aider', cwd: REPO },
      { pid: 114, ppid: 71, name: 'node', cmd: 'node /Users/dev/.vscode/extensions/anthropic.claude-code-2.1.0/cli.js', cwd: REPO },
      { pid: 115, ppid: 71, name: 'node', cmd: 'node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js', cwd: REPO },
      { pid: 116, ppid: 71, name: 'node', cmd: 'node -r dotenv/config /usr/local/bin/codex', cwd: REPO },
      ...terminalTab,
    ]);

    const list = await monitor.scan(1_000);
    const agents = list.filter((p) => p.category === 'agent');
    expect(agents.map((p) => p.pid).sort((a, b) => a - b)).toEqual([100, 110, 111, 112, 113, 114, 115, 116]);
    expect(agents.every((p) => p.detectedBy === 'name')).toBe(true);
  });
});

describe('editors, desktop apps and terminals, by their program file', () => {
  const app = (name: string, cmd = name) => isAppOrTerminal({ name, cmd });

  it('recognizes the programs of named app bundles, their helpers and bundled servers', () => {
    expect(app('/Applications/Visual Studio Code.app/Contents/MacOS/Code')).toBe(true);
    expect(app('/Applications/Claude.app/Contents/MacOS/Claude')).toBe(true);
    expect(app('/Applications/Claude.app/Contents/Helpers/disclaimer')).toBe(true);
    expect(app('/Applications/Cursor.app/Contents/Resources/app/bin/cursor-tunnel')).toBe(true);
    // the short name macOS ps can show for a helper
    expect(app('Cursor Helper (Renderer)', 'Cursor Helper (Renderer) --type=renderer')).toBe(true);
    expect(app('Claude Helper (Renderer)', 'Claude Helper (Renderer) --type=renderer')).toBe(true);
    // a short name with the full path only in the command line
    expect(app('Code', '/Applications/Visual Studio Code.app/Contents/MacOS/Code --inspect')).toBe(true);
  });

  it('recognizes terminals and editors by their exact program name, also when they renamed themselves', () => {
    expect(app('tmux: server', 'tmux: server (/tmp/tmux-1000/default)')).toBe(true);
    expect(app('sshd:', 'sshd: dev@pts/0')).toBe(true);
    expect(app('kitty')).toBe(true);
    // a remote editor server, also when an interpreter from elsewhere runs it
    expect(app('/home/dev/.vscode-server/bin/abc/node', '/home/dev/.vscode-server/bin/abc/node /home/dev/.vscode-server/bin/abc/out/server-main.js')).toBe(true);
    expect(app('node', 'node /home/dev/.cursor-server/bin/abc/out/server-main.js --port 0')).toBe(true);
  });

  it('never takes Claude Code for Claude Desktop, nor another program of an app bundle for the app', () => {
    // Claude Code's native binary lives in a bundle named claude.app: it is the coding agent
    const native = '/Users/dev/Library/Application Support/Claude/claude-code/2.1.308/claude.app/Contents/MacOS/claude';
    const desktopCopy = '/Users/dev/Library/Application Support/Claude/claude-code-fixed/a/claude.app/Contents/MacOS/claude';
    expect(app(native)).toBe(false);
    expect(app('claude', '/opt/claude-code/2.1.308/claude.app/Contents/MacOS/claude --model x')).toBe(false);
    expect(app(desktopCopy)).toBe(false);
    expect(app('claude', `${desktopCopy} --model x`)).toBe(false);
    // Counter-direction: a helper binary or editor whose arguments mention claude-code still counts as an app
    expect(
      app(
        '/Users/dev/Library/Application Support/Claude/claude-code-fixed/a/claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper',
      ),
    ).toBe(true);
    expect(
      app(
        '/Applications/Visual Studio Code.app/Contents/MacOS/Code',
        '/Applications/Visual Studio Code.app/Contents/MacOS/Code /work/claude-code/cli.js',
      ),
    ).toBe(true);
    // build tools, bundled Java, framework Python and browsers an agent drives are not the app
    expect(app('/Applications/Xcode.app/Contents/Developer/usr/bin/git')).toBe(false);
    expect(app('/Applications/IntelliJ IDEA.app/Contents/jbr/Contents/Home/bin/java', '/Applications/IntelliJ IDEA.app/Contents/jbr/Contents/Home/bin/java -jar x.jar')).toBe(false);
    expect(app('/Library/Frameworks/Python.framework/Versions/3.12/Resources/Python.app/Contents/MacOS/Python')).toBe(false);
    expect(app('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')).toBe(false);
  });

  it('keeps wrapper accounting and pause targets intact under Claude Desktop claude-code-* sessions', async () => {
    const desktopCopy = '/Users/dev/Library/Application Support/Claude/claude-code-fixed/a/claude.app/Contents/MacOS/claude';
    const { monitor } = setup([
      { pid: 100, ppid: 1, pgid: 100, name: desktopCopy, cmd: `${desktopCopy} --args-from-env`, cwd: REPO, rssKb: 102_400, etime: '00:10:00' },
      // Intermediate shell launcher under the agent + MCP server: only collected as wrapper when the agent is not mistaken for an app
      { pid: 101, ppid: 100, pgid: 100, name: 'zsh', cmd: 'zsh -c "node /x/node_modules/.bin/mcp-server-git"', cwd: REPO, rssKb: 10_240, etime: '00:10:00' },
      { pid: 102, ppid: 101, pgid: 100, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', cwd: REPO, rssKb: 20_480, etime: '00:10:00' },
      // Sub-agent of the same binary running a child tool process: hostOnTheWay must not treat the sub-agent as an app
      { pid: 110, ppid: 100, pgid: 100, name: desktopCopy, cmd: `${desktopCopy} --args-from-env`, cwd: REPO, rssKb: 81_920, etime: '00:08:00' },
      { pid: 111, ppid: 110, pgid: 100, name: 'node', cmd: 'node /x/node_modules/.bin/vitest', cwd: REPO, rssKb: 30_720, etime: '00:05:00' },
    ]);
    const byPid = new Map((await monitor.scan(5_000_000)).map((p) => [p.pid, p]));
    expect(byPid.get(100)).toMatchObject({ category: 'agent', cmd: 'claude-code', pauseTarget: true });
    expect(byPid.get(102)).toMatchObject({
      category: 'mcp',
      agentPid: 100,
      pauseTarget: true,
      wrappers: [expect.objectContaining({ pid: 101 })],
    });
    expect(byPid.get(111)).toMatchObject({ category: 'child', agentPid: 110, pauseTarget: true });
  });

  it('never takes a program for an app because of a word in a path or an argument', () => {
    expect(app('/usr/local/bin/node', 'node /Users/x/WebstormProjects/my-agent/cli.js')).toBe(false);
    expect(app('vibe', 'vibe --open /Applications/Cursor.app/Contents/MacOS/Cursor')).toBe(false);
    expect(app('node', 'node /x/node_modules/.bin/tsx watch --term xterm')).toBe(false);
    // Process titles containing app bundles, editor names, remote server paths or helper names in arguments
    expect(app('npm exec tool --open /Applications/Cursor.app/Contents/MacOS/Cursor')).toBe(false);
    expect(app('npm exec tool --dir /work/code')).toBe(false);
    expect(app('npm exec @org/vim')).toBe(false);
    expect(app('npm exec tool --dir /home/dev/.vscode-server/bin/x')).toBe(false);
    expect(app('npm exec foo --file /x/Cursor Helper (Renderer)')).toBe(false);
    // Counter-direction: process titles of tmux and sshd themselves still match
    expect(app('tmux: server (/tmp/tmux-1000/default)')).toBe(true);
    expect(app('sshd: dev@pts/0')).toBe(true);
  });
});

describe('ProcessMonitor: what an agent started', () => {
  // A "node", "chromium" or "playwright" anywhere in a command line was enough to be listed: the
  // user's own dev servers, test runners and browser apps showed up next to the agents (cut on
  // 20.11.2026). What is not an agent or an MCP server is listed only because an agent started it.
  const tree = (): RawProcessInfo[] => [
    agent(100, REPO, { cpu: 3 }),
    mcp(101, 100),
    // a dev server the agent started through a shell and npm
    { pid: 105, ppid: 100, name: 'zsh', cmd: '/bin/zsh -c npm run dev', cwd: REPO, etime: '08:00' },
    { pid: 106, ppid: 105, name: 'npm', cmd: 'npm run dev', cwd: REPO, etime: '08:00' },
    { pid: 110, ppid: 106, name: 'node', cmd: 'node node_modules/.bin/next dev', cwd: REPO, cpu: 2, rssKb: 90_000, etime: '07:59' },
    // a browser its MCP server opened
    { pid: 121, ppid: 101, name: 'Chromium', cmd: 'Chromium --headless --remote-debugging-port=9222', rssKb: 120_000, etime: '05:00' },
    // its crash reporter is part of the browser, not something to list
    { pid: 122, ppid: 121, name: 'chrome_crashpad_handler', cmd: '/x/chrome_crashpad_handler --database=/x/Crashpad', etime: '05:00' },
    // a tool call that just started
    { pid: 130, ppid: 100, name: 'git', cmd: 'git status', cwd: REPO, etime: '00:01' },
    // what the user started: a terminal with a watch server, a browser app, an orphaned test run
    { pid: 200, name: 'zsh', cmd: '-zsh', cwd: REPO, etime: '02:00:00' },
    { pid: 201, ppid: 200, name: 'node', cmd: 'node node_modules/.bin/tsx watch src/server.ts', cwd: REPO, etime: '30:00' },
    { pid: 300, ppid: 1, pgid: 300, name: 'Chromium', cmd: '/Applications/Chromium.app/Contents/MacOS/Chromium', etime: '03:00:00' },
    { pid: 301, ppid: 1, pgid: 299, name: 'node', cmd: 'node node_modules/.bin/playwright test', cwd: REPO, etime: '01:00:00' },
    { pid: 302, name: 'node', cmd: 'node node_modules/.bin/vitest', cwd: REPO, etime: '10:00' },
  ];

  it('lists what an agent started and is still running, and nothing that only looks like a tool', async () => {
    const { monitor } = setup(tree());
    const t0 = Date.now();
    for (const t of [t0, t0 + 46_000, t0 + 3_600_000]) {
      const byPid = new Map((await monitor.scan(t)).map((p) => [p.pid, p]));
      expect([...byPid.keys()].sort((a, b) => a - b), `+${(t - t0) / 1000}s`).toEqual([100, 101, 110, 121]);
      for (const pid of [110, 121]) {
        expect(byPid.get(pid)).toMatchObject({ category: 'child', agentPid: 100, pauseTarget: true });
        expect(byPid.get(pid)?.status).not.toBe('FROZEN');
      }
    }
  });

  it('lists a process an agent started once it is a few seconds old, so tool calls do not flicker by', async () => {
    const { monitor, procs } = setup(tree());
    const t0 = Date.now();
    expect((await monitor.scan(t0)).some((p) => p.pid === 130)).toBe(false);
    procs.find((p) => p.pid === 130)!.etime = '00:04';
    expect((await monitor.scan(t0 + 3_000)).some((p) => p.pid === 130)).toBe(false);
    procs.find((p) => p.pid === 130)!.etime = '00:05';
    expect((await monitor.scan(t0 + 4_000)).find((p) => p.pid === 130)?.category).toBe('child');
  });

  it('lists a shell an agent started when it runs no process of its own, and not when it only wraps one', async () => {
    const { monitor } = setup([
      agent(100, REPO, { cpu: 1 }),
      // a watch loop in a shell script: the shell is the work
      { pid: 140, ppid: 100, name: 'bash', cmd: 'bash ./scripts/watch.sh', cwd: REPO, etime: '10:00' },
      { pid: 150, ppid: 100, name: 'zsh', cmd: '/bin/zsh -c npm test', cwd: REPO, etime: '10:00' },
      { pid: 151, ppid: 150, name: 'node', cmd: 'node node_modules/.bin/vitest --watch', cwd: REPO, etime: '10:00' },
    ]);
    const list = await monitor.scan(1_000);
    expect(list.map((p) => [p.pid, p.category]).sort(([a], [b]) => Number(a) - Number(b))).toEqual([
      [100, 'agent'],
      [140, 'child'],
      [151, 'child'],
    ]);
  });

  it('lists nothing an agent started when its age is unknown', async () => {
    const procs = tree().map((p) => (p.pid === 110 ? { ...p, etime: undefined } : p));
    const { monitor } = setup(procs);
    expect((await monitor.scan(Date.now())).some((p) => p.pid === 110)).toBe(false);
  });

  it('no longer knows whose a process was once its agent is gone', async () => {
    // A known limit (README, "What strayps cannot see"): no memory of where a process came from
    const { monitor, procs, alive } = setup(tree());
    const t0 = Date.now();
    await monitor.scan(t0);
    alive.delete(100);
    alive.delete(105);
    alive.delete(106);
    procs.find((p) => p.pid === 110)!.ppid = 1;
    procs.find((p) => p.pid === 110)!.pgid = 105;
    const list = await monitor.scan(t0 + 2_000);
    expect(list.some((p) => p.pid === 110)).toBe(false);
  });

  it('never lists strayps itself, the wrappers that started it or what it runs', async () => {
    // started from an agent's shell: ending that agent's session must not end strayps
    const { monitor } = setup(
      [
        agent(100, REPO, { cpu: 1 }),
        { pid: 140, ppid: 100, name: 'node', cmd: `node ${REPO}/node_modules/.bin/tsx src/cli.ts watch`, etime: '20:00' },
        { pid: 141, ppid: 140, name: 'node', cmd: 'node src/cli.ts watch', etime: '20:00' },
        { pid: 142, ppid: 141, name: 'lsof', cmd: 'lsof -a -d cwd -p 100', etime: '00:30' },
      ],
      { selfPid: 141 },
    );
    const list = await monitor.scan(Date.now());
    expect(list.map((p) => p.pid)).toEqual([100]);
  });
});

describe('program-identity recognition and exclusion hardening (P1 + P3)', () => {
  const terminalTab: RawProcessInfo[] = [
    { pid: 70, ppid: 1, name: '/Applications/Warp.app/Contents/MacOS/stable', cmd: '/Applications/Warp.app/Contents/MacOS/stable' },
    { pid: 71, ppid: 70, name: '-zsh', cmd: '-zsh' },
  ];

  it('E1: never recognizes shells, inline code, arguments or substring collisions as MCP servers', async () => {
    const { monitor } = setup([
      ...terminalTab,
      { pid: 101, ppid: 71, name: 'sh', cmd: 'sh -c "echo mcp && sleep 60"', cwd: REPO, etime: '05:00' },
      { pid: 102, ppid: 71, name: 'sh', cmd: 'sh -c "npx @modelcontextprotocol/server-filesystem ."', cwd: REPO, etime: '05:00' },
      { pid: 103, ppid: 71, name: 'bash', cmd: 'bash -lc "rg mcp src/"', cwd: REPO, etime: '05:00' },
      { pid: 104, ppid: 71, name: 'tail', cmd: 'tail -f /Users/dev/notes/mcp-notes.md', cwd: REPO, etime: '05:00' },
      { pid: 105, ppid: 71, name: 'node', cmd: 'node /work/app/server.js --docs ~/mcp-notes.md', cwd: REPO, etime: '05:00' },
      { pid: 106, ppid: 71, name: 'node', cmd: 'node -e "console.log(\'mcp\')"', cwd: REPO, etime: '05:00' },
      { pid: 107, ppid: 71, name: 'python3', cmd: 'python3 -c "import mcp; print(1)"', cwd: REPO, etime: '05:00' },
      { pid: 108, ppid: 71, name: 'npx', cmd: 'npx -c "echo mcp"', cwd: REPO, etime: '05:00' },
      { pid: 116, ppid: 71, name: 'npx', cmd: 'npx -c "mcp-check --dry-run"', cwd: REPO, etime: '05:00' },
      { pid: 109, ppid: 71, name: 'npx', cmd: 'npx -y cowsay https://mcp.example.com/sse', cwd: REPO, etime: '05:00' },
      { pid: 110, ppid: 71, name: 'uv', cmd: 'uv run --directory /Users/dev/mcp-docs python /work/app/main.py', cwd: REPO, etime: '05:00' },
      { pid: 111, ppid: 71, name: 'npm', cmd: 'npm run dev -- --mcp-debug', cwd: REPO, etime: '05:00' },
      { pid: 115, ppid: 71, name: 'pnpm', cmd: 'pnpm --dir /Users/dev/mcp-docs exec node /work/app/index.js', cwd: REPO, etime: '05:00' },
      // Substring collisions in user paths and unrelated binaries
      { pid: 112, ppid: 71, name: 'node', cmd: 'node /Users/mcpherson/app/index.js', cwd: REPO, etime: '05:00' },
      { pid: 113, ppid: 71, name: 'mcpp', cmd: '/usr/bin/mcpp input.c', cwd: REPO, etime: '05:00' },
      { pid: 114, ppid: 71, name: 'mcproxy', cmd: '/usr/sbin/mcproxy -f /etc/mcproxy.conf', cwd: REPO, etime: '05:00' },
    ]);

    const t0 = 5_000_000;
    for (const offsetMs of [0, 46_000, 3_600_000]) {
      expect(await monitor.scan(t0 + offsetMs), `+${offsetMs}ms`).toEqual([]);
    }
  });

  it('E2: never turns vim on mcp-ideas.md or its GNU screen host into an MCP server or agent', async () => {
    const { monitor } = setup([
      { pid: 200, ppid: 1, pgid: 200, name: 'SCREEN', cmd: 'SCREEN -S work', cwd: REPO, etime: '03:00:00' },
      { pid: 201, ppid: 200, pgid: 201, name: '-zsh', cmd: '-zsh', cwd: REPO, etime: '03:00:00' },
      { pid: 202, ppid: 201, pgid: 202, name: 'vim', cmd: 'vim ~/notes/mcp-ideas.md', cwd: REPO, etime: '01:00:00' },
      { pid: 203, ppid: 201, pgid: 203, name: 'node', cmd: 'node /work/current-repo/server.js', cwd: REPO, etime: '01:00:00' },
      // Also when screen runs in ~
      { pid: 210, ppid: 1, pgid: 210, name: '/usr/bin/screen', cmd: '/usr/bin/screen -S home', cwd: '/Users/dev', etime: '03:00:00' },
      { pid: 211, ppid: 210, pgid: 211, name: 'bash', cmd: 'bash', cwd: '/Users/dev', etime: '03:00:00' },
      { pid: 212, ppid: 211, pgid: 212, name: 'vim', cmd: 'vim /Users/dev/notes/mcp-ideas.md', cwd: '/Users/dev', etime: '01:00:00' },
    ]);

    const t0 = 5_000_000;
    for (const offsetMs of [0, 46_000, 3_600_000]) {
      expect(await monitor.scan(t0 + offsetMs), `+${offsetMs}ms`).toEqual([]);
      expect(monitor.getPauseTargets()).toEqual([]);
    }
  });

  it('E3: never turns systemd --user into an agent, never lists desktop siblings, and does not shield its MCP servers from STALE', async () => {
    const { monitor } = setup([
      { pid: 60, ppid: 1, pgid: 60, name: 'systemd', cmd: '/lib/systemd/systemd --user', etime: '5-00:00:00' },
      // An MCP server directly under systemd --user (and one through a shell)
      mcp(61, 60, { pgid: 61, etime: '10:00:00', cpuTimeSec: 0.4 }),
      { pid: 62, ppid: 60, pgid: 62, name: 'sh', cmd: '/bin/sh -c exec-mcp', etime: '10:00:00' },
      mcp(63, 62, { pgid: 62, cwd: OTHER, etime: '10:00:00', cpuTimeSec: 0.4 }),
      // Desktop session processes under systemd --user must never become child processes
      { pid: 64, ppid: 60, pgid: 64, name: 'gnome-shell', cmd: '/usr/bin/gnome-shell', etime: '5-00:00:00' },
      { pid: 65, ppid: 60, pgid: 65, name: 'firefox', cmd: '/usr/lib/firefox/firefox', etime: '4-00:00:00' },
      { pid: 66, ppid: 60, pgid: 66, name: 'pipewire', cmd: '/usr/bin/pipewire', etime: '5-00:00:00' },
    ]);

    const t0 = 5_000_000;
    for (const offsetMs of [0, 46_000]) {
      const list = await monitor.scan(t0 + offsetMs);
      expect(list.map((p) => p.pid).sort((a, b) => a - b)).toEqual([61, 63]);
      expect(list.every((p) => p.category === 'mcp' && p.agentPid === undefined && p.host === undefined)).toBe(true);
    }
    const staleList = await monitor.scan(t0 + STALE_QUIET_SEC * 1000);
    expect(staleList.map((p) => p.pid).sort((a, b) => a - b)).toEqual([61, 63]);
    expect(staleList.find((p) => p.pid === 61)?.status).toBe('STALE');
    expect(staleList.find((p) => p.pid === 63)?.status).toBe('STALE');
  });

  it('E4: never recognizes vim or tail on claude-code paths as agents and never shortens their command line to claude-code', async () => {
    const { monitor } = setup([
      ...terminalTab,
      // Standalone user processes reading files under a claude-code path
      { pid: 301, ppid: 71, name: 'vim', cmd: 'vim /Users/dev/Projekte/claude-code/README.md', cwd: REPO, etime: '10:00' },
      { pid: 302, ppid: 71, name: 'tail', cmd: 'tail -f /Users/dev/.local/claude-code/debug.log', cwd: REPO, etime: '10:00' },
      { pid: 303, ppid: 71, name: '/usr/bin/vim', cmd: '/usr/bin/vim /Users/dev/.vscode/extensions/anthropic.claude-code-2.1.0/README.md', cwd: REPO, etime: '10:00' },
      { pid: 304, ppid: 71, name: 'less', cmd: 'less /Users/dev/.vscode/extensions/anthropic.claude-code/resources/native-binary/claude', cwd: REPO, etime: '10:00' },
      { pid: 305, ppid: 71, name: 'node', cmd: 'node /Users/dev/app/server.js --log /Users/dev/claude-code/debug.log', cwd: REPO, etime: '10:00' },
      // Same commands started by a real agent: listed as child, never promoted to agent or shortened to claude-code
      agent(310, REPO, { ppid: 71, cpu: 1 }),
      { pid: 311, ppid: 310, name: 'tail', cmd: 'tail -f /Users/dev/.local/claude-code/debug.log', cwd: REPO, etime: '02:00' },
      { pid: 312, ppid: 310, name: 'vim', cmd: 'vim /Users/dev/Projekte/claude-code/README.md', cwd: REPO, etime: '02:00' },
    ]);

    const t0 = 5_000_000;
    for (const offsetMs of [0, 46_000, 3_600_000]) {
      const list = await monitor.scan(t0 + offsetMs);
      const byPid = new Map(list.map((p) => [p.pid, p]));
      for (const pid of [301, 302, 303, 304, 305]) {
        expect(byPid.has(pid), `standalone PID ${pid}`).toBe(false);
      }
      expect(byPid.get(310)).toMatchObject({ category: 'agent' });
      expect(byPid.get(311)).toMatchObject({
        category: 'child',
        agentPid: 310,
        cmd: 'tail -f /Users/dev/.local/claude-code/debug.log',
      });
      expect(byPid.get(312)).toMatchObject({
        category: 'child',
        agentPid: 310,
        cmd: 'vim /Users/dev/Projekte/claude-code/README.md',
      });
    }
  });

  it('recognizes screen, zellij, mosh-server, systemd and terminal editors in isAppOrTerminal without breaking real agents inside them', async () => {
    for (const prog of ['screen', 'SCREEN', '/usr/bin/screen', 'zellij', 'mosh-server', 'systemd', '/lib/systemd/systemd', 'vim', 'nvim', 'emacs', 'hx']) {
      expect(isAppOrTerminal({ name: prog, cmd: `${prog} --flag` }), prog).toBe(true);
    }
    for (const other of ['screenplay', 'systemd-journald', 'vim-server', 'emacsclient-wrapper']) {
      expect(isAppOrTerminal({ name: other, cmd: other }), other).toBe(false);
    }

    const { monitor } = setup([
      // Multiplexers and mosh-server host MCP servers as NON_APP_HOSTS (not agents, still STALE when old & idle)
      { pid: 400, ppid: 1, pgid: 400, name: 'SCREEN', cmd: 'SCREEN -S dev', etime: '2-00:00:00' },
      { pid: 401, ppid: 400, pgid: 401, name: 'zsh', cmd: '-zsh', etime: '2-00:00:00' },
      mcp(402, 401, { pgid: 402, etime: '10:00:00', cpuTimeSec: 0.4 }),
      { pid: 410, ppid: 1, pgid: 410, name: 'zellij', cmd: 'zellij --server /tmp/z', etime: '2-00:00:00' },
      { pid: 411, ppid: 410, pgid: 411, name: 'zsh', cmd: '-zsh', etime: '2-00:00:00' },
      mcp(412, 411, { pgid: 412, etime: '10:00:00', cpuTimeSec: 0.4 }),
      { pid: 420, ppid: 1, pgid: 420, name: 'mosh-server', cmd: 'mosh-server new -s', etime: '2-00:00:00' },
      { pid: 421, ppid: 420, pgid: 421, name: 'bash', cmd: '-bash', etime: '2-00:00:00' },
      mcp(422, 421, { pgid: 422, etime: '10:00:00', cpuTimeSec: 0.4 }),
      // Terminal editors starting MCP servers (e.g. mcphub.nvim, Emacs MCP) never become agents,
      // and their sibling LSP/buffers never become child processes
      ...terminalTab,
      { pid: 430, ppid: 71, pgid: 430, name: 'nvim', cmd: 'nvim src/index.ts', cwd: REPO, etime: '10:00:00' },
      mcp(431, 430, { pgid: 431, etime: '10:00:00', cpuTimeSec: 0.4 }),
      { pid: 432, ppid: 430, pgid: 432, name: 'typescript-language-server', cmd: 'typescript-language-server --stdio', cwd: REPO, etime: '10:00:00' },
      { pid: 440, ppid: 71, pgid: 440, name: 'emacs', cmd: 'emacs -nw', cwd: REPO, etime: '10:00:00' },
      mcp(441, 440, { pgid: 441, etime: '10:00:00', cpuTimeSec: 0.4 }),
      { pid: 450, ppid: 71, pgid: 450, name: 'hx', cmd: 'hx src/index.ts', cwd: REPO, etime: '10:00:00' },
      mcp(451, 450, { pgid: 451, etime: '10:00:00', cpuTimeSec: 0.4 }),
      // Counter-direction: a real coding agent running inside nvim's :terminal is still an agent and pause target
      { pid: 460, ppid: 430, pgid: 460, name: 'zsh', cmd: '-zsh', cwd: REPO, etime: '01:00:00' },
      agent(461, REPO, { ppid: 460, pgid: 461, cpu: 1, etime: '01:00:00' }),
    ]);

    const t0 = 5_000_000;
    await monitor.scan(t0);
    await monitor.scan(t0 + 46_000);
    const byPid = new Map((await monitor.scan(t0 + STALE_QUIET_SEC * 1000)).map((p) => [p.pid, p]));

    for (const forbidden of [400, 410, 420, 430, 432, 440, 450]) {
      expect(byPid.has(forbidden), `PID ${forbidden} must not be listed`).toBe(false);
    }
    expect(byPid.get(402)).toMatchObject({ category: 'mcp', host: 'screen', status: 'STALE', agentPid: undefined });
    expect(byPid.get(412)).toMatchObject({ category: 'mcp', host: 'zellij', status: 'STALE', agentPid: undefined });
    expect(byPid.get(422)).toMatchObject({ category: 'mcp', host: 'mosh', status: 'STALE', agentPid: undefined });
    // Terminal editors inherit the enclosing terminal host and do not shield MCP servers from STALE
    for (const pid of [431, 441, 451]) {
      expect(byPid.get(pid), `PID ${pid}`).toMatchObject({ category: 'mcp', host: 'terminal', status: 'STALE', agentPid: undefined });
    }
    expect(byPid.get(461)).toMatchObject({ category: 'agent', inWatchedRepo: true, pauseTarget: true });
  });

  it('counter-direction: still recognizes real MCP servers (launchers, interpreters, binaries, local builds, fastmcp), Rule-3 agents, real claude-code and demo processes', async () => {
    const { monitor } = setup([
      ...terminalTab,
      // Rule-3 unknown agent (agy shape) with npm exec wrapper -> local build MCP server
      { pid: 500, ppid: 71, name: 'agy', cmd: '/Users/dev/.local/bin/agy', cwd: REPO, cpu: 1, etime: '20:00' },
      { pid: 501, ppid: 500, name: 'npm', cmd: 'npm exec -y dataforseo-mcp-server@latest', cwd: REPO, etime: '20:00' },
      { pid: 502, ppid: 501, name: 'node', cmd: 'node /Users/dev/tools/gsc-mcp/dist/index.js --stdio', cwd: REPO, etime: '20:00' },
      // Direct package launchers & interpreters & own binaries
      { pid: 510, ppid: 71, name: 'node', cmd: 'npx -y @modelcontextprotocol/server-filesystem /work/repo', cwd: REPO, etime: '10:00' },
      { pid: 511, ppid: 71, name: 'npx', cmd: 'npx --yes mcp-remote https://mcp.example.com/sse', cwd: REPO, etime: '10:00' },
      { pid: 512, ppid: 71, name: 'npx', cmd: 'npx -p @modelcontextprotocol/server-everything server --stdio', cwd: REPO, etime: '10:00' },
      { pid: 513, ppid: 71, name: 'npx', cmd: 'npx --package=@modelcontextprotocol/server-everything server', cwd: REPO, etime: '10:00' },
      { pid: 514, ppid: 71, name: 'pnpx', cmd: 'pnpx @modelcontextprotocol/server-memory', cwd: REPO, etime: '10:00' },
      { pid: 515, ppid: 71, name: 'bunx', cmd: 'bunx @modelcontextprotocol/server-memory', cwd: REPO, etime: '10:00' },
      { pid: 516, ppid: 71, name: 'pnpm', cmd: 'pnpm dlx @modelcontextprotocol/server-memory', cwd: REPO, etime: '10:00' },
      { pid: 517, ppid: 71, name: 'yarn', cmd: 'yarn dlx @modelcontextprotocol/server-memory', cwd: REPO, etime: '10:00' },
      { pid: 518, ppid: 71, name: 'uvx', cmd: 'uvx mcp-server-git --repository /work/repo', cwd: REPO, etime: '10:00' },
      { pid: 519, ppid: 71, name: 'uvx', cmd: 'uvx --from fastmcp fastmcp run server.py', cwd: REPO, etime: '10:00' },
      { pid: 520, ppid: 71, name: 'uv', cmd: 'uv run python -m mcp_server_time', cwd: REPO, etime: '10:00' },
      { pid: 521, ppid: 71, name: 'uv', cmd: 'uv run /opt/gsc-mcp/server.py', cwd: REPO, etime: '10:00' },
      { pid: 522, ppid: 71, name: 'pipx', cmd: 'pipx run mcp-server-fetch', cwd: REPO, etime: '10:00' },
      { pid: 523, ppid: 71, name: 'npm', cmd: 'npm exec -y dataforseo-mcp-server@latest', cwd: REPO, etime: '10:00' },
      { pid: 524, ppid: 71, name: 'mcp-server-git', cmd: '/usr/local/bin/mcp-server-git --stdio', cwd: REPO, etime: '10:00' },
      { pid: 525, ppid: 71, name: 'python3', cmd: 'python3 -m mcp_server_git --repository /work/repo', cwd: REPO, etime: '10:00' },
      { pid: 526, ppid: 71, name: 'python3', cmd: 'python3 -m fastmcp', cwd: REPO, etime: '10:00' },
      { pid: 527, ppid: 71, name: 'automcp', cmd: '/usr/local/bin/automcp --stdio', cwd: REPO, etime: '10:00' },
      { pid: 528, ppid: 71, name: 'node', cmd: 'node /Users/dev/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js', cwd: REPO, etime: '10:00' },
      { pid: 529, ppid: 71, name: 'node', cmd: 'node /usr/local/bin/npx -y @modelcontextprotocol/server-filesystem .', cwd: REPO, etime: '10:00' },
      { pid: 530, ppid: 71, name: 'node', cmd: 'node /opt/homebrew/lib/node_modules/npm/bin/npm-cli.js exec dataforseo-mcp-server', cwd: REPO, etime: '10:00' },
      { pid: 531, ppid: 71, name: 'uv', cmd: 'uv tool run mcp-server-fetch', cwd: REPO, etime: '10:00' },
      { pid: 532, ppid: 71, name: 'npm', cmd: 'npm --yes exec -- @modelcontextprotocol/server-github', cwd: REPO, etime: '10:00' },
      // Real Claude Code installs
      { pid: 540, ppid: 71, name: 'node', cmd: 'node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js --model claude-sonnet-5-5', cwd: REPO, etime: '10:00' },
      { pid: 541, ppid: 71, name: 'claude', cmd: '/Users/dev/.vscode/extensions/anthropic.claude-code/resources/native-binary/claude --model=claude-sonnet-5-5', cwd: REPO, etime: '10:00' },
      { pid: 542, ppid: 71, name: 'claude', cmd: '/Users/dev/Library/Application Support/Claude/claude-code/2.1.308/claude.app/Contents/MacOS/claude --model=claude-sonnet-5-5', cwd: REPO, etime: '10:00' },
    ]);

    const t0 = 5_000_000;
    for (const offsetMs of [0, 46_000, 3_600_000]) {
      const byPid = new Map((await monitor.scan(t0 + offsetMs)).map((p) => [p.pid, p]));
      expect(byPid.get(500), `agy at +${offsetMs}ms`).toMatchObject({ category: 'agent', detectedBy: 'mcp-client' });
      expect(byPid.has(501)).toBe(false);
      expect(byPid.get(502)).toMatchObject({ category: 'mcp', agentPid: 500 });
      for (let pid = 510; pid <= 532; pid++) {
        expect(byPid.get(pid), `MCP PID ${pid} at +${offsetMs}ms`).toMatchObject({ category: 'mcp' });
      }
      for (const pid of [540, 541, 542]) {
        expect(byPid.get(pid), `Claude Code PID ${pid} at +${offsetMs}ms`).toMatchObject({
          category: 'agent',
          detectedBy: 'name',
          cmd: 'claude-code (claude-sonnet-5-5)',
        });
      }
    }

    // Demo process table stays unchanged
    const { monitor: demoMonitor } = setup(createDemoProcesses(REPO));
    const demoByPid = new Map((await demoMonitor.scan(t0)).map((p) => [p.pid, p]));
    expect([...demoByPid.keys()].sort((a, b) => a - b)).toEqual([31877, 31902, 48110, 48210, 48244]);
    expect(demoByPid.get(48110)?.category).toBe('agent');
    expect(demoByPid.get(48210)).toMatchObject({ category: 'mcp', agentPid: 48110 });
    expect(demoByPid.get(48244)).toMatchObject({ category: 'mcp', agentPid: 48110 });
    expect(demoByPid.get(31877)?.category).toBe('agent');
    expect(demoByPid.get(31902)).toMatchObject({ category: 'mcp', status: 'FROZEN' });
  });

  it('E5 (multi-scan): marks orphaned processes under invite-service or with vitest as FROZEN instead of ACTIVE dev servers', async () => {
    const { monitor } = setup([
      { pid: 601, ppid: 1, pgid: 600, name: 'node', cmd: 'node /opt/tools/invite-service/gsc-mcp/dist/index.js', cpu: 0, etime: '01:00:00' },
      { pid: 602, ppid: 1, pgid: 600, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-test --runner vitest', cpu: 0, etime: '01:00:00' },
      // Counter-direction: a real vite dev server whose lister only provided `name` still counts as ACTIVE
      agent(610, REPO, { cpu: 1 }),
      { pid: 611, ppid: 610, name: 'vite', cmd: undefined, cwd: REPO, cpu: 0, etime: '01:00:00' },
    ]);

    const t0 = 5_000_000;
    for (const offsetMs of [0, 46_000, 3_600_000]) {
      const byPid = new Map((await monitor.scan(t0 + offsetMs)).map((p) => [p.pid, p]));
      expect(byPid.get(601), `invite-service at +${offsetMs}ms`).toMatchObject({ status: 'FROZEN' });
      expect(byPid.get(602), `vitest arg at +${offsetMs}ms`).toMatchObject({ status: 'FROZEN' });
      expect(byPid.get(611), `vite by name at +${offsetMs}ms`).toMatchObject({
        status: 'ACTIVE',
        reason: 'Running dev server in current repository (1h 0m)',
      });
    }
  });

  it('stays linear-time on very long command lines (100,000 chars)', async () => {
    const pad = 'a'.repeat(50_000);
    const { monitor } = setup([
      { pid: 701, ppid: 1, name: 'node', cmd: `node /Users/${pad}mcpherson/app.js --arg ${pad}`, etime: '01:00' },
      { pid: 702, ppid: 1, name: 'claude', cmd: `/Users/${pad}/claude-code/bin/claude --arg ${pad}`, cwd: REPO, etime: '01:00' },
      { pid: 703, ppid: 1, name: 'npx', cmd: `npx -y ${pad}-tool --arg ${pad}`, etime: '01:00' },
    ]);
    const started = performance.now();
    const list = await monitor.scan(5_000_000);
    expect(performance.now() - started).toBeLessThan(500);
    expect(list.map((p) => [p.pid, p.category])).toEqual([[702, 'agent']]);
  });

  it('handles spaced macOS executable and script paths (fnm, Application Support, My Projects) for agents, MCP servers and dev servers (safety review M1)', async () => {
    const fnmNode = '/Users/dev/Library/Application Support/fnm/node-versions/v22.12.0/installation/bin/node';
    const fnmNpx = '/Users/dev/Library/Application Support/fnm/node-versions/v22.12.0/installation/bin/npx';
    const { monitor } = setup([
      ...terminalTab,
      // Claude Code via fnm (spaced interpreter executable)
      { pid: 801, ppid: 71, name: fnmNode, cmd: `${fnmNode} /opt/claude/node_modules/@anthropic-ai/claude-code/cli.js --model claude-sonnet-5-5`, cwd: REPO, etime: '10:00' },
      // Local MCP server via fnm (spaced interpreter executable)
      { pid: 802, ppid: 71, name: fnmNode, cmd: `${fnmNode} /Users/dev/tools/gsc-mcp/dist/index.js --stdio`, cwd: REPO, etime: '10:00' },
      // npx MCP server via fnm (spaced package-launcher executable)
      { pid: 803, ppid: 71, name: fnmNpx, cmd: `${fnmNpx} -y @modelcontextprotocol/server-filesystem .`, cwd: REPO, etime: '10:00' },
      // MCP server in spaced script path (Claude Desktop Extensions)
      { pid: 804, ppid: 71, name: '/opt/homebrew/bin/node', cmd: '/opt/homebrew/bin/node /Users/dev/Library/Application Support/Claude/Claude Extensions/local.mcp-server/dist/index.js --stdio', cwd: REPO, etime: '10:00' },
      // Claude Code in spaced script path (fnm global lib)
      { pid: 805, ppid: 71, name: '/opt/homebrew/bin/node', cmd: '/opt/homebrew/bin/node /Users/dev/Library/Application Support/fnm/node-versions/v22.12.0/installation/lib/node_modules/@anthropic-ai/claude-code/cli.js --model claude-sonnet-5-5', cwd: REPO, etime: '10:00' },
      // Dev server in spaced script path under an agent
      { pid: 806, ppid: 801, name: '/opt/homebrew/bin/node', cmd: '/opt/homebrew/bin/node /Users/dev/My Projects/app/node_modules/.bin/vite --port 5173', cwd: REPO, cpu: 0, etime: '10:00' },
      // Counter-direction: non-MCP tool with spaced directory argument must not join across arguments
      { pid: 807, ppid: 71, name: '/opt/homebrew/bin/node', cmd: '/opt/homebrew/bin/node /Users/dev/app/my-cli notes/mcp-notes.md', cwd: REPO, etime: '10:00' },
      { pid: 808, ppid: 71, name: '/opt/homebrew/bin/node', cmd: '/opt/homebrew/bin/node /Users/dev/app/node_modules/.bin/tsx src/mcp-docs.ts', cwd: REPO, etime: '10:00' },
      // Spaced script followed by a relative .ts/.js argument must stop at the script end
      { pid: 809, ppid: 71, name: '/opt/homebrew/bin/node', cmd: '/opt/homebrew/bin/node /Users/dev/My Projects/app/node_modules/.bin/tsx src/mcp-docs.ts', cwd: REPO, etime: '10:00' },
      { pid: 810, ppid: 71, name: 'node', cmd: 'node /Users/dev/My Projects/linter/check.js src/claude.ts', cwd: REPO, etime: '10:00' },
    ]);

    const t0 = 5_000_000;
    for (const offsetMs of [0, 46_000, 3_600_000]) {
      const byPid = new Map((await monitor.scan(t0 + offsetMs)).map((p) => [p.pid, p]));
      expect(byPid.get(801), `fnm claude-code +${offsetMs}ms`).toMatchObject({ category: 'agent', detectedBy: 'name', cmd: 'claude-code (claude-sonnet-5-5)' });
      expect(byPid.get(802), `fnm gsc-mcp +${offsetMs}ms`).toMatchObject({ category: 'mcp' });
      expect(byPid.get(803), `fnm npx mcp +${offsetMs}ms`).toMatchObject({ category: 'mcp' });
      expect(byPid.get(804), `spaced script mcp +${offsetMs}ms`).toMatchObject({ category: 'mcp' });
      expect(byPid.get(805), `spaced script claude-code +${offsetMs}ms`).toMatchObject({ category: 'agent', detectedBy: 'name', cmd: 'claude-code (claude-sonnet-5-5)' });
      expect(byPid.get(806), `spaced script vite +${offsetMs}ms`).toMatchObject({ category: 'child', status: 'ACTIVE', reason: 'Running dev server in current repository (10m 0s)' });
      expect(byPid.has(807)).toBe(false);
      expect(byPid.has(808)).toBe(false);
      expect(byPid.has(809)).toBe(false);
      expect(byPid.has(810)).toBe(false);
    }
  });

  it('rejects bundled/attached inline-code flags, symlink relative-arg crossings, and uv -p python paths while supporting deno/bun/python flags (safety review M2 + m1–m3)', async () => {
    const { monitor } = setup([
      ...terminalTab,
      // M2: bundled and attached inline-code flags must never produce agents or MCP servers
      { pid: 901, ppid: 71, name: 'node', cmd: 'node -pe claude + 1', cwd: REPO, etime: '05:00' },
      { pid: 902, ppid: 71, name: 'python3', cmd: 'python3 -cimport claude as c', cwd: REPO, etime: '05:00' },
      { pid: 903, ppid: 71, name: 'node', cmd: "node --eval=import claude from './x'", cwd: REPO, etime: '05:00' },
      { pid: 904, ppid: 71, name: 'node', cmd: 'node -pe mcp + 1', cwd: REPO, etime: '05:00' },
      { pid: 905, ppid: 71, name: 'python3', cmd: 'python3 -uc mcp.run()', cwd: REPO, etime: '05:00' },
      { pid: 906, ppid: 71, name: 'python3', cmd: 'python3 -cimport mcp; print(1)', cwd: REPO, etime: '05:00' },
      { pid: 907, ppid: 71, name: 'npx', cmd: 'npx --call=echo mcp', cwd: REPO, etime: '05:00' },
      { pid: 908, ppid: 71, name: 'npx', cmd: 'npx -yc mcp-check --dry-run', cwd: REPO, etime: '05:00' },
      // m2: symlinked binary + relative/tab argument must never cross into arguments
      { pid: 909, ppid: 71, name: 'less', cmd: '/usr/bin/pager docs/claude-code/less', cwd: REPO, etime: '05:00' },
      { pid: 910, ppid: 71, name: 'dash', cmd: '/bin/sh ./gsc-mcp/dash', cwd: REPO, etime: '05:00' },
      { pid: 911, ppid: 71, name: 'less', cmd: '/usr/bin/pager\t/Users/dev/claude-code/less', cwd: REPO, etime: '05:00' },
      // m3 negative: value-taking flags must not leak as script/package
      { pid: 912, ppid: 71, name: 'node', cmd: 'node --env-file /Users/dev/mcp/.env /work/app/server.js', cwd: REPO, etime: '05:00' },
      { pid: 913, ppid: 71, name: 'uv', cmd: 'uv run -p /Users/dev/mcp-venv/bin/python /work/app/main.py', cwd: REPO, etime: '05:00' },
      // m1 + m3 positive: deno run, bun run/x, python -W/-X/-m attached, node --env-file
      { pid: 920, ppid: 71, name: 'deno', cmd: 'deno run -A /opt/gsc-mcp/main.ts', cwd: REPO, etime: '10:00' },
      { pid: 921, ppid: 71, name: 'deno', cmd: 'deno run --allow-net jsr:@modelcontextprotocol/server-fetch', cwd: REPO, etime: '10:00' },
      { pid: 922, ppid: 71, name: 'bun', cmd: 'bun run /opt/gsc-mcp/index.ts', cwd: REPO, etime: '10:00' },
      { pid: 923, ppid: 71, name: 'bun', cmd: 'bun x @modelcontextprotocol/server-memory', cwd: REPO, etime: '10:00' },
      { pid: 924, ppid: 71, name: 'bun', cmd: 'bun /opt/gsc-mcp/index.ts', cwd: REPO, etime: '10:00' },
      { pid: 925, ppid: 71, name: 'python3', cmd: 'python3 -W ignore /opt/gsc-mcp/server.py', cwd: REPO, etime: '10:00' },
      { pid: 926, ppid: 71, name: 'python3', cmd: 'python3 -X utf8 -mmcp_server_git', cwd: REPO, etime: '10:00' },
      { pid: 927, ppid: 71, name: 'node', cmd: 'node --env-file .env /opt/gsc-mcp/index.js', cwd: REPO, etime: '10:00' },
      // m2 positive: macOS path containing " - " (VS Code Insiders) still shortens Claude Code
      {
        pid: 928,
        ppid: 71,
        name: 'claude',
        cmd: '/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/extensions/anthropic.claude-code/resources/native-binary/claude --model=claude-sonnet-5-5',
        cwd: REPO,
        etime: '10:00',
      },
    ]);

    const t0 = 5_000_000;
    for (const offsetMs of [0, 46_000, 3_600_000]) {
      const byPid = new Map((await monitor.scan(t0 + offsetMs)).map((p) => [p.pid, p]));
      for (let pid = 901; pid <= 913; pid++) {
        expect(byPid.has(pid), `false positive PID ${pid} at +${offsetMs}ms`).toBe(false);
      }
      for (let pid = 920; pid <= 927; pid++) {
        expect(byPid.get(pid), `positive MCP PID ${pid} at +${offsetMs}ms`).toMatchObject({ category: 'mcp' });
      }
      expect(byPid.get(928), `VS Code Insiders Claude Code at +${offsetMs}ms`).toMatchObject({
        category: 'agent',
        detectedBy: 'name',
        cmd: 'claude-code (claude-sonnet-5-5)',
      });
    }
  });

  it('Linux systemd --user subreaper: marks adopted orphans (pgid !== pid) FROZEN while keeping real user services (pgid === pid) non-frozen', async () => {
    // Verified on Ubuntu 24.04 (07.12.2026): orphans inside systemd --user receive PPID of
    // systemd --user with their old PGID (pgid !== pid), while user services lead their own group.
    const { monitor } = setup([
      { pid: 770, ppid: 1, pgid: 770, name: 'systemd', cmd: '/usr/lib/systemd/systemd --user --deserialize=24', etime: '5-00:00:00' },
      // Real orphan adopted by systemd --user: young first (30s -> IDLE, not STANDBY), then aged (60s -> FROZEN)
      mcp(801, 770, { pgid: 700, etime: '00:30', cpuTimeSec: 0.4 }),
      mcp(802, 770, { pgid: 700, etime: '01:00', cpuTimeSec: 0.4 }),
      // Active orphan under systemd --user stays ACTIVE, never FROZEN
      mcp(803, 770, { pgid: 700, etime: '01:00', cpu: 2, cpuTimeSec: 1.5 }),
      // Counter-direction: legitimate systemd --user MCP service (pgid === pid) is NOT orphaned
      mcp(804, 770, { pgid: 804, etime: '01:00', cpuTimeSec: 0.4 }),
      // Counter-direction: orphan without known pgid is never called FROZEN
      mcp(805, 770, { etime: '01:00', cpuTimeSec: 0.4 }),
      // Counter-direction: an orphaned agent under systemd --user is never called FROZEN
      agent(806, OTHER, { ppid: 770, pgid: 700, etime: '01:00', cpuTimeSec: 1.0 }),
      // Non-root-parented process pretending to be systemd --user is NOT a subreaper
      { pid: 810, ppid: 500, pgid: 810, name: 'systemd', cmd: 'systemd --user', etime: '01:00' },
      mcp(811, 810, { pgid: 700, etime: '01:00', cpuTimeSec: 0.4 }),
    ]);

    const t0 = 5_000_000;
    const scan0 = new Map((await monitor.scan(t0)).map((p) => [p.pid, p]));
    expect(scan0.has(770), 'systemd --user must never become a Rule-3 agent').toBe(false);
    // Young orphan is IDLE (not misleadingly STANDBY with "PPID 770 alive") and detached
    expect(scan0.get(801)).toMatchObject({ status: 'IDLE', host: 'detached' });
    expect(scan0.get(802)).toMatchObject({ status: 'FROZEN', host: 'detached' });
    expect(scan0.get(802)?.reason).toContain('reparented to systemd --user');
    expect(scan0.get(803)).toMatchObject({ status: 'ACTIVE', host: 'detached' });
    expect(scan0.get(804)).toMatchObject({ status: 'STANDBY', host: undefined });
    expect(scan0.get(805)).toMatchObject({ status: 'STANDBY', host: undefined });
    expect(scan0.get(806)?.status).not.toBe('FROZEN');
    expect(scan0.get(811)?.status).not.toBe('FROZEN');

    for (const offsetMs of [46_000, 3_600_000]) {
      const later = new Map((await monitor.scan(t0 + offsetMs)).map((p) => [p.pid, p]));
      expect(later.get(802), `orphan at +${offsetMs}ms`).toMatchObject({ status: 'FROZEN', host: 'detached' });
      expect(later.get(804), `user service at +${offsetMs}ms`).toMatchObject({ status: 'STANDBY', host: undefined });
      expect(later.get(805), `no-pgid at +${offsetMs}ms`).toMatchObject({ status: 'STANDBY', host: undefined });
      expect(later.get(806)?.status, `agent at +${offsetMs}ms`).not.toBe('FROZEN');
    }
  });

  it('Linux remote servers and native desktop editors are recognized as app hosts and keep their direct MCP servers in STANDBY', async () => {
    const { monitor } = setup([
      // .cursor-server remote SSH server
      { pid: 900, ppid: 1, pgid: 900, name: 'node', cmd: '/home/dev/.cursor-server/bin/abc/node /home/dev/.cursor-server/bin/abc/out/server-main.js', etime: '10:00:00' },
      mcp(901, 900, { pgid: 900, cwd: OTHER, etime: '10:00:00', cpuTimeSec: 0.4 }),
      // Native Linux VS Code, VS Code Insiders, Cursor, Zed (zed-editor & zed)
      { pid: 910, ppid: 1, pgid: 910, name: 'code', cmd: '/usr/share/code/code', etime: '10:00:00' },
      mcp(911, 910, { pgid: 910, cwd: OTHER, etime: '10:00:00', cpuTimeSec: 0.4 }),
      { pid: 920, ppid: 1, pgid: 920, name: 'code-insiders', cmd: '/usr/share/code-insiders/code-insiders', etime: '10:00:00' },
      mcp(921, 920, { pgid: 920, cwd: OTHER, etime: '10:00:00', cpuTimeSec: 0.4 }),
      { pid: 930, ppid: 1, pgid: 930, name: 'cursor', cmd: '/usr/share/cursor/cursor', etime: '10:00:00' },
      mcp(931, 930, { pgid: 930, cwd: OTHER, etime: '10:00:00', cpuTimeSec: 0.4 }),
      { pid: 940, ppid: 1, pgid: 940, name: 'zed-editor', cmd: '/usr/libexec/zed-editor', etime: '10:00:00' },
      mcp(941, 940, { pgid: 940, cwd: OTHER, etime: '10:00:00', cpuTimeSec: 0.4 }),
      // Counter-direction: a non-editor agent living in a directory named /home/dev/code/ is still an agent
      ...terminalTab,
      { pid: 950, ppid: 71, pgid: 950, name: 'node', cmd: '/usr/bin/node /home/dev/code/my-agent/cli.js', cwd: REPO, cpu: 1, etime: '01:00:00' },
      mcp(951, 950, { pgid: 950, cwd: REPO, etime: '01:00:00', cpuTimeSec: 0.4 }),
    ]);

    const t0 = 5_000_000;
    for (const offsetMs of [0, 46_000, STALE_QUIET_SEC * 1000, STALE_QUIET_SEC * 1000 + 3_600_000]) {
      const byPid = new Map((await monitor.scan(t0 + offsetMs)).map((p) => [p.pid, p]));
      for (const editorPid of [900, 910, 920, 930, 940]) {
        expect(byPid.has(editorPid), `Linux editor PID ${editorPid} must not become an agent`).toBe(false);
      }
      expect(byPid.get(901), `cursor-server MCP +${offsetMs}ms`).toMatchObject({ status: 'STANDBY', host: 'Cursor', agentPid: undefined });
      expect(byPid.get(911), `linux code MCP +${offsetMs}ms`).toMatchObject({ status: 'STANDBY', host: 'VS Code', agentPid: undefined });
      expect(byPid.get(921), `linux code-insiders MCP +${offsetMs}ms`).toMatchObject({ status: 'STANDBY', host: 'VS Code', agentPid: undefined });
      expect(byPid.get(931), `linux cursor MCP +${offsetMs}ms`).toMatchObject({ status: 'STANDBY', host: 'Cursor', agentPid: undefined });
      expect(byPid.get(941), `linux zed-editor MCP +${offsetMs}ms`).toMatchObject({ status: 'STANDBY', host: 'Zed', agentPid: undefined });
      expect(byPid.get(950), `agent in /home/dev/code/ +${offsetMs}ms`).toMatchObject({ category: 'agent', detectedBy: 'mcp-client', host: 'terminal' });
      expect(byPid.get(951)).toMatchObject({ category: 'mcp', agentPid: 950, host: 'terminal' });
    }
  });
});

describe('working directories while lsof gives no answer', () => {
  /** A lookup that reads `read` until `state.answers` is false (lsof timed out, or still runs). */
  const lsof = (read: Map<number, string>) => {
    const state = { answers: true };
    const cwdResolver = async (pids: number[]): Promise<CwdLookup> =>
      state.answers
        ? { cwds: new Map([...read].filter(([pid]) => pids.includes(pid))), failed: false }
        : { cwds: new Map(), failed: true, error: 'lsof: timed out after 1.5 s' };
    return { state, cwdResolver };
  };

  it('keeps the directory read last for a process listed before: this repo, pause and stale stay as they were', async () => {
    // Every directory of a scan was "none" while lsof hung: the agents of this repository were no
    // longer held by pause, and no session in another repository was called stale (safety review, 07.12.2026)
    const { state, cwdResolver } = lsof(
      new Map([
        [100, REPO],
        [200, OTHER],
      ]),
    );
    const t0 = Date.now();
    const { monitor } = setup(
      [
        agent(100, REPO, { cwd: undefined, cpuTimeSec: 10 }),
        // works in '/': read, with no directory to go by; this repository's through its agent
        mcp(101, 100),
        agent(200, OTHER, { cwd: undefined, etime: '02-15:40:05', cpuTimeSec: 1 }),
      ],
      { cwdResolver },
    );
    await monitor.scan(t0);
    state.answers = false;
    for (const at of [t0 + STALE_QUIET_SEC * 1000, t0 + STALE_QUIET_SEC * 1000 + 46_000]) {
      const byPid = new Map((await monitor.scan(at)).map((p) => [p.pid, p]));
      expect(byPid.get(100)).toMatchObject({ cwd: REPO, inWatchedRepo: true, pauseTarget: true });
      expect(byPid.get(101)).toMatchObject({ inWatchedRepo: true, pauseTarget: true });
      expect(byPid.get(200)).toMatchObject({ cwd: OTHER, inWatchedRepo: false, status: 'STALE' });
      expect([...byPid.values()].filter((p) => p.cwdUnreadable)).toEqual([]);
    }
    expect(
      monitor
        .getPauseTargets()
        .map((t) => t.pid)
        .sort(),
    ).toEqual([100, 101]);
  });

  it('marks what it sees first while lsof gives no answer as not read, a PID used again too, until lsof answers', async () => {
    const read = new Map([
      [100, REPO],
      [300, OTHER],
    ]);
    const { state, cwdResolver } = lsof(read);
    const { monitor, procs, alive } = setup(
      [agent(100, REPO, { cwd: undefined }), agent(300, OTHER, { cwd: undefined, etime: '05:00:00' })],
      { cwdResolver },
    );
    await monitor.scan(1_000);
    state.answers = false;
    // started meanwhile by the agent of this repository, and a new process under the PID of an older one
    procs.push({ pid: 102, ppid: 100, name: 'node', cmd: 'node server.js', cpu: 0, etime: '00:30' });
    alive.add(102);
    procs.find((p) => p.pid === 300)!.etime = '00:10';
    let byPid = new Map((await monitor.scan(3_000)).map((p) => [p.pid, p]));
    expect(byPid.get(102)).toMatchObject({ cwdUnreadable: true });
    expect(byPid.get(102)?.cwd).toBeUndefined();
    expect(byPid.get(300)).toMatchObject({ cwdUnreadable: true });
    expect(byPid.get(300)?.cwd).toBeUndefined();
    expect(byPid.get(100)).toMatchObject({ cwd: REPO });
    expect(byPid.get(100)?.cwdUnreadable).toBeUndefined();

    // read again: the mark goes, and what was read counts
    state.answers = true;
    read.set(102, '/srv/other');
    byPid = new Map((await monitor.scan(5_000)).map((p) => [p.pid, p]));
    expect(byPid.get(102)).toMatchObject({ cwd: '/srv/other' });
    expect(byPid.get(102)?.cwdUnreadable).toBeUndefined();
    expect(byPid.get(300)).toMatchObject({ cwd: OTHER });
    expect(byPid.get(300)?.cwdUnreadable).toBeUndefined();
  });

  it('never gives a process the directory read for one that was ended under the same PID', async () => {
    // kill forgets the ended process at once, so no age is left to tell the new one apart by
    const { state, cwdResolver } = lsof(new Map([[300, REPO]]));
    const { monitor, procs } = setup([agent(300, REPO, { cwd: undefined, etime: '05:00:00' })], {
      cwdResolver,
      killGraceMs: 0,
    });
    await monitor.scan(1_000);
    expect(monitor.killProcess(300)).toBe(true);
    state.answers = false;
    procs[0].etime = '00:10';
    const [proc] = await monitor.scan(3_000);
    expect(proc).toMatchObject({ pid: 300, cwdUnreadable: true, inWatchedRepo: false, pauseTarget: false });
    expect(proc.cwd).toBeUndefined();
  });

  it('never calls an MCP server stale for having no working directory when its directory was not read', async () => {
    // Rule 4 is about an MCP server that works nowhere; one whose directory lsof could not read may
    // work in a repository: not read is not none (maintainer decision, 07.12.2026)
    const { state, cwdResolver } = lsof(new Map());
    state.answers = false;
    const t0 = Date.now();
    const { monitor } = setup([mcp(93, 1, { pgid: 93, etime: '10:07:00', cpuTimeSec: 0.4 })], { cwdResolver });
    await monitor.scan(t0);
    const unread = (await monitor.scan(t0 + STALE_QUIET_SEC * 1000)).find((p) => p.pid === 93)!;
    expect(unread.cwdUnreadable).toBe(true);
    expect(unread.status).not.toBe('STALE');
    // read, and no directory to go by: the rule applies as before
    state.answers = true;
    const read = (await monitor.scan(t0 + STALE_QUIET_SEC * 1000 + 2_000)).find((p) => p.pid === 93)!;
    expect(read.status).toBe('STALE');
    expect(read.reason).toContain('MCP process without a working directory');
  });
});

describe('npm exec wrapper whose ps comm is the npm process title', () => {
  // npm (and npx, which delegates to npm exec) sets its process title, and macOS `ps -o comm`
  // then prints that title instead of the program path (`name === cmd`). Seen on 22.12.2026 with
  // the Claude Code extension in VS Code, whose MCP servers run under `npm exec`.
  const NPM_TITLES = [
    'npm exec chrome-devtools-mcp@1.6.0 --browser-url http://127.0.0.1:9222',
    'npm exec @playwright/mcp@0.0.78 --cdp-endpoint http://127.0.0.1:9222',
    'npm exec @modelcontextprotocol/server-filesystem .',
    'npm exec some-mcp-server --config /etc/x.json',
  ];

  const session = (wrapperName: string, wrapperCmd: string) =>
    setup([
      agent(100, OTHER, { etime: '18:00:00', cpu: 1, cpuTimeSec: 100 }),
      { pid: 200, ppid: 100, name: wrapperName, cmd: wrapperCmd, cwd: OTHER, etime: '18:00:00', cpuTimeSec: 1 },
      mcp(201, 200, { cwd: OTHER, etime: '18:00:00', cpuTimeSec: 1 }),
    ]);

  /** Scans while the agent keeps working (15 s of CPU time per step) and returns the last list. */
  async function scanWhileAgentWorks(run: ReturnType<typeof session>) {
    const t0 = 2_000_000;
    let list = await run.monitor.scan(t0);
    for (const [step, offsetSec] of [46, STALE_QUIET_SEC, STALE_QUIET_SEC + 3600].entries()) {
      run.procs.find((p) => p.pid === 100)!.cpuTimeSec = 100 + (step + 1) * 15;
      list = await run.monitor.scan(t0 + offsetSec * 1000);
    }
    return list;
  }

  it.each(NPM_TITLES)('does not take the wrapper "%s" for an agent and attaches its MCP server to the real agent', async (title) => {
    const list = await session(title, title).monitor.scan(1_000_000);
    expect(list.find((p) => p.pid === 200)).toBeUndefined();
    expect(list.find((p) => p.pid === 201)).toMatchObject({ category: 'mcp', agentPid: 100 });
  });

  it('keeps the MCP server below such a wrapper in STANDBY while its agent is in use, and turns STALE with it when idle', async () => {
    const run = session(NPM_TITLES[0], NPM_TITLES[0]);
    const list = await scanWhileAgentWorks(run);
    expect(list.find((p) => p.pid === 100)!.status).not.toBe('STALE');
    expect(list.find((p) => p.pid === 200)).toBeUndefined();
    expect(list.find((p) => p.pid === 201)!.status).toBe('STANDBY');
    expect(list.filter((p) => p.status === 'STALE').map((p) => p.pid)).toEqual([]);

    // Counter-direction: once the real agent sits idle for the quiet window, agent and server turn STALE together
    const staleList = await run.monitor.scan(2_000_000 + (STALE_QUIET_SEC * 2 + 3600) * 1000);
    expect(staleList.find((p) => p.pid === 100)!.status).toBe('STALE');
    expect(staleList.find((p) => p.pid === 201)!.status).toBe('STALE');
  });

  it('handles Linux 15-byte truncated comm for short and long scoped npm exec wrappers', async () => {
    const cases: Array<[string, string]> = [
      ['npm exec @a/b', 'npm exec @a/b'],
      ['npm exec @a/b', 'npm exec @a/b --stdio'],
      ['npm exec @foo/b', 'npm exec @foo/bar --stdio'],
    ];
    for (const [comm, cmd] of cases) {
      const run = session(comm, cmd);
      const list = await scanWhileAgentWorks(run);
      expect(list.find((p) => p.pid === 200), `${comm} | ${cmd}`).toBeUndefined();
      expect(list.find((p) => p.pid === 201), `${comm} | ${cmd}`).toMatchObject({
        category: 'mcp',
        agentPid: 100,
        status: 'STANDBY',
      });
    }
  });

  it('still finds an unknown Rule-3 agent through an npm exec wrapper even when the title names an editor or app path', async () => {
    const terminalTab: RawProcessInfo[] = [
      { pid: 70, ppid: 1, name: '/Applications/Warp.app/Contents/MacOS/stable', cmd: '/Applications/Warp.app/Contents/MacOS/stable' },
      { pid: 71, ppid: 70, name: '-zsh', cmd: '-zsh' },
    ];
    const titleWithAppArg = 'npm exec some-mcp-server --open /Applications/Cursor.app/Contents/MacOS/Cursor';
    const titleWithEditorDir = 'npm exec some-mcp-server --dir /work/code';
    const { monitor } = setup([
      ...terminalTab,
      { pid: 80, ppid: 71, name: 'tool-agent', cmd: '/Users/dev/.local/bin/tool-agent', cwd: REPO, cpu: 1, etime: '20:00' },
      { pid: 81, ppid: 80, name: titleWithAppArg, cmd: titleWithAppArg, cwd: REPO, etime: '20:00' },
      mcp(82, 81, { cwd: REPO, etime: '20:00' }),
      { pid: 83, ppid: 80, name: titleWithEditorDir, cmd: titleWithEditorDir, cwd: REPO, etime: '20:00' },
      mcp(84, 83, { cwd: REPO, etime: '20:00' }),
    ]);
    const t0 = 3_000_000;
    for (const offsetMs of [0, 46_000, 3_600_000]) {
      const byPid = new Map((await monitor.scan(t0 + offsetMs)).map((p) => [p.pid, p]));
      expect([...byPid.keys()].sort((a, b) => a - b), `+${offsetMs}ms`).toEqual([80, 82, 84]);
      expect(byPid.get(80)).toMatchObject({ category: 'agent', detectedBy: 'mcp-client', pauseTarget: true });
      expect(byPid.get(82)).toMatchObject({ category: 'mcp', agentPid: 80, pauseTarget: true });
      expect(byPid.get(84)).toMatchObject({ category: 'mcp', agentPid: 80, pauseTarget: true });
    }
  });

  it('skips npm wrappers with process titles in addWhatAgentsStarted and never promotes title arguments to agents or MCP servers', async () => {
    const terminalTab: RawProcessInfo[] = [
      { pid: 70, ppid: 1, name: '/Applications/Warp.app/Contents/MacOS/stable', cmd: '/Applications/Warp.app/Contents/MacOS/stable' },
      { pid: 71, ppid: 70, name: '-zsh', cmd: '-zsh' },
    ];
    const runDevTitle = 'npm run dev -- --host http://127.0.0.1:5173';
    const mcpFlagTitle = 'npm run dev -- --mcp-debug';
    const cowsayTitle = 'npm exec cowsay https://mcp.example.com/sse';
    const claudeScopeTitle = 'npm exec @scope/claude';
    const claudePathTitle = 'npm run lint /Users/dev/Projekte/claude-code/x.ts';
    const { monitor } = setup([
      ...terminalTab,
      // Agent -> npm run wrapper with URL in title -> vite dev server: wrapper is not listed as child
      agent(100, REPO, { ppid: 71, cpu: 1, etime: '10:00' }),
      { pid: 101, ppid: 100, name: runDevTitle, cmd: runDevTitle, cwd: REPO, etime: '10:00' },
      { pid: 102, ppid: 101, name: 'node', cmd: 'node node_modules/.bin/vite --host http://127.0.0.1:5173', cwd: REPO, etime: '10:00' },
      // User-started npm processes with mcp/claude words in title arguments: none listed at all
      { pid: 201, ppid: 71, name: mcpFlagTitle, cmd: mcpFlagTitle, cwd: REPO, etime: '10:00' },
      { pid: 202, ppid: 71, name: cowsayTitle, cmd: cowsayTitle, cwd: REPO, etime: '10:00' },
      { pid: 203, ppid: 71, name: claudeScopeTitle, cmd: claudeScopeTitle, cwd: REPO, etime: '10:00' },
      { pid: 204, ppid: 71, name: claudePathTitle, cmd: claudePathTitle, cwd: REPO, etime: '10:00' },
    ]);
    const t0 = 4_000_000;
    for (const offsetMs of [0, 46_000, 3_600_000]) {
      const byPid = new Map((await monitor.scan(t0 + offsetMs)).map((p) => [p.pid, p]));
      expect([...byPid.keys()].sort((a, b) => a - b), `+${offsetMs}ms`).toEqual([100, 102]);
      expect(byPid.get(102)).toMatchObject({ category: 'child', agentPid: 100, status: 'ACTIVE' });
    }
  });

  // Control, already green before the fix: the same trees with the short name `npm` in comm
  it.each(NPM_TITLES)('control: with comm "npm" the wrapper "%s" is no agent and its server stays STANDBY', async (title) => {
    const first = await session('npm', title).monitor.scan(1_000_000);
    expect(first.find((p) => p.pid === 200)).toBeUndefined();
    expect(first.find((p) => p.pid === 201)).toMatchObject({ category: 'mcp', agentPid: 100 });

    const list = await scanWhileAgentWorks(session('npm', title));
    expect(list.find((p) => p.pid === 201)!.status).toBe('STANDBY');
    expect(list.filter((p) => p.status === 'STALE').map((p) => p.pid)).toEqual([]);
  });
});

describe('orphans behind a launcher', () => {
  // As on a real machine: PID 1 is in the table, and what an agent or app started keeps the process
  // group it was started in (50 here, its leader is gone) instead of leading one of its own.
  const init: RawProcessInfo = { pid: 1, ppid: 0, pgid: 1, name: '/sbin/launchd', cmd: '/sbin/launchd', etime: '20-00:00:00' };
  const NPX = 'npm exec @playwright/mcp@0.0.78 --cdp-endpoint http://127.0.0.1:9222';
  const wrapper = (pid: number, ppid: number, extra: Partial<RawProcessInfo> = {}): RawProcessInfo => ({
    pid,
    ppid,
    pgid: 50,
    name: NPX,
    cmd: NPX,
    cpu: 0,
    etime: '01:00',
    ...extra,
  });
  const server = (pid: number, ppid: number, extra: Partial<RawProcessInfo> = {}): RawProcessInfo =>
    mcp(pid, ppid, { pgid: 50, etime: '01:00', cpuTimeSec: 0.4, ...extra });
  const OFFSETS_SEC = [0, 46, STALE_QUIET_SEC, STALE_QUIET_SEC + 3600];
  const hour = { etime: '01:00:00' };
  /** The shared monitor with a monotonic clock that shows the time each scan is given. */
  const watched = (...[procs, options]: Parameters<typeof setup>): ReturnType<typeof setup> => {
    let clock = 0;
    const world = setup(procs, { ...options, monotonicNow: () => clock });
    const scan = world.monitor.scan.bind(world.monitor);
    world.monitor.scan = (now = clock) => scan((clock = now));
    return world;
  };
  /** The shell of a terminal tab, for an agent that runs in it. */
  const tab: RawProcessInfo = { pid: 71, ppid: 1, pgid: 71, name: 'zsh', cmd: '-zsh', etime: '02:00:00' };

  it('calls an MCP server FROZEN when the launcher above it lost its parent, through any number of launchers', async () => {
    // Real run on 23.12.2026: an agent had started the same server twice, directly and through
    // `npm exec`, and was killed. The direct one became FROZEN; the other stayed STANDBY ("PPID 98490
    // alive ... waiting for tool call"), because only its wrapper had moved to PID 1.
    const { monitor } = watched([
      init,
      wrapper(200, 1),
      server(201, 200),
      server(202, 1),
      // sh -> npm exec -> sh -> server
      { pid: 210, ppid: 1, pgid: 50, name: 'sh', cmd: 'sh -c "npx some-mcp-server --token s3cr3t"', etime: '01:00' },
      wrapper(211, 210),
      { pid: 212, ppid: 211, pgid: 50, name: 'sh', cmd: 'sh -c some-mcp-server', etime: '01:00' },
      server(213, 212),
      // uvx / uv tool run wraps the Python server: hidden as a wrapper instead of double-listed
      { pid: 220, ppid: 1, pgid: 50, name: 'uv', cmd: 'uv tool run mcp-server-fetch', rssKb: 40_000, etime: '01:00' },
      { pid: 221, ppid: 220, pgid: 50, name: 'python3', cmd: 'python3 /x/bin/mcp-server-fetch', rssKb: 25_000, etime: '01:00' },
    ]);
    const t0 = 5_000_000;
    for (const offsetSec of OFFSETS_SEC) {
      const list = await monitor.scan(t0 + offsetSec * 1000);
      expect(list.map((p) => [p.pid, p.status, p.host]).sort(), `+${offsetSec}s`).toEqual(
        [201, 202, 213, 221].map((pid) => [pid, 'FROZEN', 'detached']),
      );
      const byPid = new Map(list.map((p) => [p.pid, p]));
      const reasons = new Map(list.map((p) => [p.pid, p.reason]));
      expect(reasons.get(201)).toBe('Orphaned: the launcher that started it (npm, PID 200) lost its parent, running for 1m 0s');
      // the topmost launcher is the one without a parent; only its name is shown, never its arguments
      expect(reasons.get(213)).toBe('Orphaned: the launcher that started it (sh, PID 210) lost its parent, running for 1m 0s');
      expect(reasons.get(221)).toContain('the launcher that started it (uv, PID 220) lost its parent');
      expect(reasons.get(202)).toContain('its parent is gone (PPID 1)');
      expect(byPid.get(201)?.wrappers?.map((w) => w.pid)).toEqual([200]);
      expect(byPid.get(213)?.wrappers?.map((w) => w.pid)).toEqual([212, 211]);
      expect(byPid.get(221)?.wrappers?.map((w) => w.pid)).toEqual([220]);
      expect(byPid.get(202)?.wrappers).toBeUndefined();
    }
    expect(monitor.getFrozenProcesses()).toHaveLength(4);
  });

  it('keeps an MCP server behind a launcher in STANDBY while its agent or app runs, or without evidence that the launcher is an orphan', async () => {
    const hour = { etime: '01:00:00' };
    const { monitor } = watched([
      init,
      // the agent outlived its terminal: an orphan by its parent, but alive, and the server waits for it
      agent(100, OTHER, { ppid: 1, pgid: 50, ...hour }),
      wrapper(101, 100, hour),
      server(102, 101, hour),
      // an editor, started from the Dock
      { pid: 110, ppid: 1, pgid: 110, name: '/Applications/Visual Studio Code.app/Contents/MacOS/Code', cmd: '/Applications/Visual Studio Code.app/Contents/MacOS/Code', ...hour },
      { pid: 111, ppid: 110, pgid: 110, name: VSCODE_HELPER, cmd: VSCODE_HELPER, ...hour },
      wrapper(112, 111, { pgid: 110, ...hour }),
      server(113, 112, { pgid: 110, ...hour }),
      // launchd started this wrapper itself: it leads its own process group
      wrapper(120, 1, { pgid: 120, ...hour }),
      server(121, 120, { pgid: 120, ...hour }),
      // the lister read no process group: no evidence
      wrapper(130, 1, { pgid: undefined, ...hour }),
      server(131, 130, hour),
      // an agent nobody listed, itself without a parent: found by its server, and still its client
      { pid: 140, ppid: 1, pgid: 50, name: 'tool-agent', cmd: '/x/bin/tool-agent', cwd: OTHER, ...hour },
      wrapper(141, 140, hour),
      server(142, 141, hour),
      // an agent the `agents` setting names like a launcher is an agent all the same
      { pid: 150, ppid: 1, pgid: 50, name: 'yarn', cmd: 'yarn my-agent', cwd: OTHER, ...hour },
      server(151, 150, hour),
      // a remote editor server whose start script is gone: an orphan by its group, but it runs, and its servers wait for it
      { pid: 160, ppid: 1, pgid: 50, name: '/home/dev/.vscode-server/bin/abc/node', cmd: '/home/dev/.vscode-server/bin/abc/node /home/dev/.vscode-server/bin/abc/out/server-main.js', ...hour },
      wrapper(161, 160, hour),
      server(162, 161, hour),
      // an agent a script had started through npx: as detached as its launcher, and still the one its server waits for
      { pid: 170, ppid: 1, pgid: 50, name: 'npx', cmd: 'npx codex', ...hour },
      { pid: 171, ppid: 170, pgid: 50, name: 'codex', cmd: 'codex', cwd: OTHER, ...hour },
      server(172, 171, hour),
    ]);
    monitor.setAgentNames(['yarn']);
    const t0 = 5_000_000;
    for (const offsetSec of OFFSETS_SEC) {
      const byPid = new Map((await monitor.scan(t0 + offsetSec * 1000)).map((p) => [p.pid, p]));
      for (const [pid, agentPid, host] of [
        [102, 100, undefined],
        [113, undefined, 'VS Code'],
        [121, undefined, undefined],
        [131, undefined, undefined],
        [142, 140, undefined],
        [151, 150, undefined],
        [162, undefined, 'VS Code'],
        [172, 171, undefined],
      ] as const) {
        expect(byPid.get(pid), `PID ${pid} at +${offsetSec}s`).toMatchObject({ status: 'STANDBY', category: 'mcp' });
        expect(byPid.get(pid)?.agentPid, `agent of PID ${pid}`).toBe(agentPid);
        expect(byPid.get(pid)?.host, `host of PID ${pid}`).toBe(host);
      }
      // directly under PID 1 or behind a launcher there: both agents are detached
      expect([byPid.get(100)?.host, byPid.get(171)?.host]).toEqual(['detached', 'detached']);
      expect(byPid.get(171)?.reason).not.toContain('lost its parent');
      expect(monitor.getFrozenProcesses()).toEqual([]);
    }
  });

  it('leaves a server in STANDBY behind an MCP server that lost its parent: that one is its client, and it runs', async () => {
    // Safety review of 24.12.2026: a busy proxy, put in the background by a script, and every server
    // behind it was FROZEN while it waited for the next request of the proxy
    for (const busy of [true, false]) {
      const { monitor, procs } = watched([
        init,
        server(230, 1, { cmd: 'node /x/node_modules/.bin/mcp-proxy', cpu: busy ? 2 : 0 }),
        server(231, 230),
        wrapper(232, 230),
        server(233, 232),
      ]);
      for (const offsetSec of OFFSETS_SEC) {
        if (busy) procs[1].cpuTimeSec = 1 + offsetSec / 10;
        const list = await monitor.scan(5_000_000 + offsetSec * 1000);
        expect(list.map((p) => [p.pid, p.status]).sort(), `proxy ${busy ? 'busy' : 'idle'}, +${offsetSec}s`).toEqual([
          [230, busy ? 'ACTIVE' : 'FROZEN'],
          [231, 'STANDBY'],
          [233, 'STANDBY'],
        ]);
      }
    }
  });

  it('does not call an orphan FROZEN once it was seen at work, such as a server a script put in the background', async () => {
    // Safety review of 24.12.2026: `npx some-mcp-server --port 3000 &` in a script, used over HTTP.
    // The age rules had said "in use: ..." of it; with the orphan rule before them it was FROZEN.
    for (const ageSec of [3600, 7 * 3600]) {
      const { monitor, procs } = watched([init, wrapper(200, 1, { cwd: OTHER }), server(201, 200, { cwd: OTHER }), server(202, 1)]);
      const t0 = 5_000_000;
      const scanAt = async (sec: number) => {
        for (const proc of procs) if (proc.pid !== 1) proc.etime = etime(ageSec + sec);
        return (await monitor.scan(t0 + sec * 1000)).sort((a, b) => a.pid - b.pid);
      };
      // half a second of CPU time every 20 s: 15 s in ten minutes
      for (let sec = 0; sec <= 2 * STALE_QUIET_SEC; sec += 10) {
        const isUsedNow = sec % 20 === 10;
        if (isUsedNow) for (const proc of procs.slice(2)) proc.cpuTimeSec = proc.cpuTimeSec! + 0.5;
        const list = await scanAt(sec);
        // the first 8 s of CPU time are the evidence: until then one look says no more than that its parent is gone
        const isKnownAtWork = sec >= 310;
        if (!isUsedNow || isKnownAtWork) {
          expect(list.map((p) => [p.pid, p.status]), `${ageSec} s old, +${sec}s`).toEqual(
            [201, 202].map((pid) => [pid, isUsedNow ? 'ACTIVE' : isKnownAtWork ? 'IDLE' : 'FROZEN']),
          );
        }
        if (sec === 320) expect(list[1].reason).toContain('; 8.00 s CPU time in the last 5m · its parent is gone');
        if (sec < STALE_QUIET_SEC) continue;
        // what was measured, not "in use": a server that spins because its client is gone looks the same
        expect(list[0].reason).toMatch(/^Running for [^;]*; 15\.\d\d s CPU time in the last 10m · the launcher that started it \(npm, PID 200\) lost its parent$/);
        expect(list[1].reason).toMatch(/^Running for [^;]*; 15\.\d\d s CPU time in the last 10m · its parent is gone \(PPID 1\)$/);
      }
      // nobody has used it for ten minutes: left behind after all
      await scanAt(3 * STALE_QUIET_SEC - 10);
      expect((await scanAt(3 * STALE_QUIET_SEC + 10)).map((p) => p.status)).toEqual(['FROZEN', 'FROZEN']);
    }
  });

  it('counts only what a server did since its agent went: before that it worked for the agent', async () => {
    // Safety review of 24.12.2026: an agent died at work, and its servers counted as used for up to ten more minutes
    for (const ageSec of [3600, 7 * 3600]) {
      const browser: RawProcessInfo = { pid: 300, ppid: 203, pgid: 50, name: 'chrome', cmd: '/x/chrome --headless', etime: '02:00' };
      const { monitor, procs, alive } = watched([
        init,
        tab,
        agent(100, OTHER, { ppid: 71, pgid: 50, cpuTimeSec: 50 }),
        wrapper(200, 100, { cwd: OTHER }),
        server(201, 200, { cwd: OTHER }),
        server(202, 100, { cwd: OTHER }),
        server(203, 100, { cwd: OTHER }),
        browser,
      ]);
      const alerts: Array<[number, string]> = [];
      monitor.on('process-frozen', (p) => alerts.push([p.pid, p.status]));
      const scanAt = async (sec: number) => {
        for (const proc of procs) if (proc.pid !== 1 && proc.pid !== 300) proc.etime = etime(ageSec + sec);
        const list = await monitor.scan(5_000_000 + sec * 1000);
        return list.filter((p) => p.category === 'mcp').sort((a, b) => a.pid - b.pid);
      };
      const statuses = (list: Awaited<ReturnType<typeof scanAt>>) => list.map((p) => p.status);
      alive.delete(300);
      await scanAt(0);
      // ten minutes of work for the agent: 12 s of CPU time each, and a browser at the end
      for (const index of [2, 4, 5]) procs[index].cpuTimeSec = procs[index].cpuTimeSec! + 12;
      await scanAt(STALE_QUIET_SEC - 120);
      alive.add(300);
      await scanAt(STALE_QUIET_SEC - 2);

      const gone = STALE_QUIET_SEC;
      alive.delete(100);
      for (const index of [3, 5, 6]) procs[index].ppid = 1;
      for (const sec of [0, 2, 44]) {
        const list = await scanAt(gone + sec);
        expect(statuses(list), `${ageSec} s old, +${sec}s`).toEqual(['IDLE', 'IDLE', 'IDLE']);
        for (const p of list) expect(p.reason).toMatch(/^(Quiet: no CPU activity for \d+s|Idle MCP process waiting for requests) · /);
      }
      expect(alerts).toEqual([]);
      // a tick after that says nothing about its age either
      procs[5].cpuTimeSec = procs[5].cpuTimeSec! + 0.1;
      const [, ticking] = await scanAt(gone + 45);
      expect([ticking.status, ticking.reason]).toEqual([
        'ACTIVE',
        expect.stringMatching(/^Session in \/work\/other-repo \(open for [^)]*\) · its parent is gone \(PPID 1\)$/),
      ]);
      expect(statuses(await scanAt(gone + 47))).toEqual(['FROZEN', 'FROZEN', 'FROZEN']);
      expect(alerts.sort()).toEqual([[201, 'FROZEN'], [202, 'FROZEN'], [203, 'FROZEN']]);

      // someone does use two of them: that counts
      procs[5].cpuTimeSec = procs[5].cpuTimeSec! + 8;
      procs.push({ ...browser, pid: 301, etime: '00:01' });
      alive.add(301);
      await scanAt(gone + 60);
      const used = await scanAt(gone + 62);
      expect(statuses(used)).toEqual(['FROZEN', 'IDLE', 'IDLE']);
      expect(used[1].reason).toContain('; 8.10 s CPU time in the last 1m · its parent is gone');
      expect(used[2].reason).toContain('; started a process 2s ago · its parent is gone');
      expect(alerts).toHaveLength(3);
    }
  });

  it('does not lose count of the 45 s when the system clock is set back', async () => {
    // Safety review of 24.12.2026: on Linux the age from ps does not follow that clock. A known orphan was
    // IDLE again for as long as the clock had been set back.
    let clock = 0;
    const { monitor, procs, alive } = setup(
      [init, tab, agent(100, OTHER, { ppid: 71, pgid: 50, ...hour }), server(202, 100, hour), server(203, 100, hour)],
      { monotonicNow: () => clock },
    );
    const alerts: number[] = [];
    monitor.on('process-frozen', (p) => alerts.push(p.pid));
    const statusAt = async (sec: number, systemClockSec = sec) => {
      clock = sec * 1000;
      return (await monitor.scan(9_000_000 + systemClockSec * 1000)).filter((p) => p.pid > 200).map((p) => p.status);
    };
    await statusAt(0);
    alive.delete(100);
    for (const index of [3, 4]) procs[index] = { ...procs[index], ppid: 1 };
    expect(await statusAt(2)).toEqual(['IDLE', 'IDLE']);
    expect(await statusAt(40, 40 - 3600)).toEqual(['IDLE', 'IDLE']);
    expect(await statusAt(47, 47 - 3600)).toEqual(['FROZEN', 'FROZEN']);
    expect(await statusAt(200, 200 - 7200)).toEqual(['FROZEN', 'FROZEN']);
    expect(alerts).toEqual([202, 203]);
  });

  it('does not say that the parent of an orphan is alive while it is too young to be FROZEN', async () => {
    // 24.12.2026: in its first 45 s an orphan was STANDBY, "PPID 1 alive", because PID 1 is in the table
    const young = { etime: '00:30' };
    const { monitor } = watched([init, wrapper(200, 1, young), server(201, 200, young), server(202, 1, young), server(203, 1, { pgid: 203, ...young })]);
    const byPid = new Map((await monitor.scan(5_000_000)).map((p) => [p.pid, p]));
    expect(byPid.get(201)).toMatchObject({
      status: 'IDLE',
      host: 'detached',
      reason: 'Idle MCP process waiting for requests · the launcher that started it (npm, PID 200) lost its parent',
    });
    expect(byPid.get(202)).toMatchObject({
      status: 'IDLE',
      host: 'detached',
      reason: 'Idle MCP process waiting for requests · its parent is gone (PPID 1)',
    });
    // one that leads its own group was started by PID 1 itself: its parent is alive
    expect(byPid.get(203)).toMatchObject({ status: 'STANDBY' });
    expect(byPid.get(203)?.reason).not.toContain('gone');
  });

  it('does not call what PID 1 itself started an orphan: in a container that is the program, not an init that adopts', async () => {
    // Under docker PID 1 leads group 1. Under `unshare --pid --fork` its group lies outside the PID
    // namespace, and Linux shows it as 0.
    for (const pgid of [1, 0]) {
      const { monitor } = watched([
        // docker run ... npx some-mcp-server: what PID 1 starts stays in its group
        wrapper(1, 0, { pgid }),
        { pid: 7, ppid: 1, pgid, name: 'sh', cmd: 'sh -c some-mcp-server', etime: '01:00' },
        server(8, 7, { pgid }),
        server(9, 1, { pgid }),
        // left behind by a shell that ran in the same container and is gone (group 50)
        wrapper(60, 1),
        server(61, 60),
        server(62, 1),
      ]);
      for (const offsetSec of OFFSETS_SEC) {
        const list = await monitor.scan(5_000_000 + offsetSec * 1000);
        const status = new Map(list.map((p) => [p.pid, p.status]));
        expect([8, 9].map((pid) => status.get(pid)), `group ${pgid}, +${offsetSec}s`).toEqual(['STANDBY', 'STANDBY']);
        expect([61, 62].map((pid) => status.get(pid)), `group ${pgid}, +${offsetSec}s`).toEqual(['FROZEN', 'FROZEN']);
      }
    }
  });

  it('gives the servers of an agent that ended 45 s to end by themselves before it calls them FROZEN', async () => {
    // Safety review of 24.12.2026: judged by its age alone, a server was FROZEN with a critical alert
    // when a scan fell between the exit of its agent and its own, a moment later
    const { monitor, procs, alive } = watched([
      init,
      agent(100, OTHER, { ppid: 71, pgid: 50, ...hour }),
      wrapper(200, 100, hour),
      server(201, 200, hour),
      server(202, 100, hour),
      server(203, 100, hour),
      tab,
    ]);
    const alerts: number[] = [];
    monitor.on('process-frozen', (p) => alerts.push(p.pid));
    const t0 = 5_000_000;
    const statusAt = async (sec: number) =>
      (await monitor.scan(t0 + sec * 1000)).filter((p) => p.pid > 200).map((p) => [p.pid, p.status]).sort();
    expect(await statusAt(0)).toEqual([[201, 'STANDBY'], [202, 'STANDBY'], [203, 'STANDBY']]);

    alive.delete(100);
    for (const index of [2, 4, 5]) procs[index] = { ...procs[index], ppid: 1 };
    expect(await statusAt(2)).toEqual([[201, 'IDLE'], [202, 'IDLE'], [203, 'IDLE']]);
    expect(monitor.getProcesses().find((p) => p.pid === 201)?.reason).toContain('the launcher that started it (npm, PID 200) lost its parent');
    // most servers end with their agent, some a little later
    alive.delete(203);
    expect(await statusAt(6)).toEqual([[201, 'IDLE'], [202, 'IDLE']]);
    expect(await statusAt(46)).toEqual([[201, 'IDLE'], [202, 'IDLE']]);
    expect(alerts).toEqual([]);
    // the others are left behind, 45 s after the scan that saw their parent gone
    expect(await statusAt(47)).toEqual([[201, 'FROZEN'], [202, 'FROZEN']]);
    expect(alerts.sort()).toEqual([201, 202]);
  });

  it('gives an npm exec wrapper the same 45 s, which is listed only once the server below it has ended', async () => {
    // Measured on 24.12.2026: it outlives that server by 15 to 45 ms, so at a scan every 2 s about
    // one exit in a hundred was a critical alert about a process that no longer existed
    const shell = (ppid: number): RawProcessInfo => ({ pid: 199, ppid, pgid: 50, name: 'sh', cmd: 'sh -c "npx @playwright/mcp"', ...hour });
    const session = agent(100, OTHER, { ppid: 71, pgid: 50, ...hour });
    const cases: Array<[string, RawProcessInfo[], RawProcessInfo[], number[]]> = [
      ['the agent started it', [session, wrapper(200, 100, hour), server(201, 200, hour)], [wrapper(200, 1, hour)], []],
      // only the shell moves to PID 1: the parent of the wrapper itself is the same as before
      ['the agent started it in a shell', [session, shell(100), wrapper(200, 199, hour), server(201, 200, hour)], [shell(1), wrapper(200, 199, hour)], []],
      // reported with its server; that this one ends, by itself or by `kill`, is no news about the wrapper
      ['left behind before, now its server ends', [wrapper(200, 1, hour), server(201, 200, hour)], [wrapper(200, 1, hour)], [201]],
    ];
    for (const [what, before, after, known] of cases) {
      const { monitor, procs } = watched([init, tab, ...before]);
      const alerts: number[] = [];
      monitor.on('process-frozen', (p) => alerts.push(p.pid));
      const statusAt = async (sec: number) => (await monitor.scan(5_000_000 + sec * 1000)).map((p) => [p.pid, p.status]);
      await statusAt(0);
      expect(alerts, what).toEqual(known);
      procs.splice(2, procs.length, ...after);
      expect(await statusAt(2), what).toEqual([[200, 'IDLE']]);
      expect(await statusAt(46), what).toEqual([[200, 'IDLE']]);
      expect(alerts, what).toEqual(known);
      // it did not end: left behind on its own
      expect(await statusAt(47), what).toEqual([[200, 'FROZEN']]);
      expect(alerts, what).toEqual([...known, 200]);
    }
  });

  it('does not call the servers of an old session STALE when their agent ends, in the 45 s they have to end by themselves', async () => {
    // Safety review of 24.12.2026: kept alive by their agent until then, they were older than 6 h and idle
    // for ten minutes, so a scan between its exit and theirs logged STALE for each of them
    const old = { cwd: OTHER, etime: '07:00:00' };
    const { monitor, procs, alive } = watched([
      init,
      tab,
      agent(100, OTHER, { ppid: 71, pgid: 50, etime: '07:00:00', cpuTimeSec: 50 }),
      wrapper(200, 100, old),
      server(201, 200, old),
      server(202, 100, old),
      // no agent waits for this one, only a shell: STALE before the tab is closed, and after it
      { pid: 72, ppid: 71, pgid: 50, name: 'sh', cmd: 'sh start.sh', etime: '07:00:00' },
      server(203, 72, old),
    ]);
    const alerts: Array<[number, string]> = [];
    const recovered: number[] = [];
    monitor.on('process-frozen', (p) => alerts.push([p.pid, p.status]));
    monitor.on('process-recovered', (p) => recovered.push(p.pid));
    const t0 = 5_000_000 + STALE_QUIET_SEC * 1000;
    const statusAt = async (sec: number) =>
      (await monitor.scan(t0 + sec * 1000)).filter((p) => p.pid > 200).map((p) => [p.pid, p.status]).sort();
    await statusAt(-STALE_QUIET_SEC);
    procs[2].cpuTimeSec = 90; // the agent worked in these ten minutes
    expect(await statusAt(0)).toEqual([[201, 'STANDBY'], [202, 'STANDBY'], [203, 'STALE']]);

    for (const pid of [100, 71, 72]) alive.delete(pid);
    for (const index of [3, 5, 7]) procs[index] = { ...procs[index], ppid: 1 };
    for (const sec of [2, 46]) {
      expect(await statusAt(sec), `+${sec}s`).toEqual([[201, 'IDLE'], [202, 'IDLE'], [203, 'STALE']]);
    }
    expect(monitor.getProcesses().find((p) => p.pid === 202)?.reason).toContain('its parent is gone (PPID 1)');
    expect(alerts).toEqual([[203, 'STALE']]);
    expect(await statusAt(47)).toEqual([[201, 'FROZEN'], [202, 'FROZEN'], [203, 'FROZEN']]);
    expect(alerts.slice(1).sort()).toEqual([[201, 'FROZEN'], [202, 'FROZEN'], [203, 'FROZEN']]);
    expect(recovered).toEqual([]);
  });

  it('knows an orphan again after a table that missed its launcher: its parent does not come back', async () => {
    const { monitor, alive } = watched([init, wrapper(200, 1, hour), server(201, 200, hour)]);
    const alerts: number[] = [];
    monitor.on('process-frozen', (p) => alerts.push(p.pid));
    const statuses: string[] = [];
    for (const [sec, isListed] of [[0, true], [2, false], [4, true], [60, true]] as const) {
      if (isListed) alive.add(200);
      else alive.delete(200);
      statuses.push((await monitor.scan(5_000_000 + sec * 1000)).find((p) => p.pid === 201)!.status);
    }
    expect(statuses).toEqual(['FROZEN', 'IDLE', 'FROZEN', 'FROZEN']);
    expect(alerts).toEqual([201]);
  });

  it('counts the 45 s once: a server does not start over when the launcher it came through ends too', async () => {
    const { monitor, procs, alive } = watched([
      init,
      tab,
      agent(100, OTHER, { ppid: 71, pgid: 50, ...hour }),
      wrapper(200, 100, hour),
      server(201, 200, hour),
      // left behind before strayps started: its age is all there is to go by
      wrapper(210, 1, hour),
      server(211, 210, hour),
    ]);
    const alerts: number[] = [];
    monitor.on('process-frozen', (p) => alerts.push(p.pid));
    const t0 = 5_000_000;
    const statusAt = async (sec: number) =>
      (await monitor.scan(t0 + sec * 1000)).filter((p) => p.pid > 200).map((p) => [p.pid, p.status]).sort();
    expect(await statusAt(0)).toEqual([[201, 'STANDBY'], [211, 'FROZEN']]);
    alive.delete(100);
    procs[3] = { ...procs[3], ppid: 1 };
    expect(await statusAt(2)).toEqual([[201, 'IDLE'], [211, 'FROZEN']]);
    for (const [launcher, index] of [[200, 4], [210, 6]]) {
      alive.delete(launcher);
      procs[index] = { ...procs[index], ppid: 1 };
    }
    expect(await statusAt(30)).toEqual([[201, 'IDLE'], [211, 'FROZEN']]);
    expect(monitor.getProcesses().map((p) => p.reason).join()).not.toContain('launcher');
    expect(await statusAt(47)).toEqual([[201, 'FROZEN'], [211, 'FROZEN']]);
    expect(alerts).toEqual([211, 201]);
  });

  /** `ps etime` for an age in seconds: [[dd-]hh:]mm:ss. */
  const etime = (sec: number): string => {
    const two = (value: number) => String(Math.floor(value)).padStart(2, '0');
    return `${two(sec / 86_400)}-${two((sec / 3600) % 24)}:${two((sec / 60) % 60)}:${two(sec % 60)}`;
  };

  it('calls an orphan FROZEN from the first scan on, however old it is and wherever it works', async () => {
    // Simulated on 23.12.2026: from 6 h on, an orphan with a directory was IDLE ("watching for 10m
    // whether it is still in use") and then STALE. That its parent is gone was said nowhere.
    for (const rootDir of [REPO, null]) {
      for (const ageSec of [60, 6 * 3600 - 300, 7 * 3600]) {
        const { monitor, procs } = watched(
          [
            init,
            wrapper(200, 1, { cwd: OTHER }),
            server(201, 200, { cwd: OTHER }),
            server(202, 1, { cwd: OTHER }),
            server(203, 1),
            // in the current repository: that protects its agents, not what they left behind
            server(204, 1, { cwd: REPO }),
          ],
          { rootDir },
        );
        for (const watchedSec of [0, 46, STALE_QUIET_SEC - 1, STALE_QUIET_SEC, STALE_QUIET_SEC + 3600]) {
          for (const proc of procs) if (proc.pid !== 1) proc.etime = etime(ageSec + watchedSec);
          const list = await monitor.scan(5_000_000 + watchedSec * 1000);
          const seen = list.map((p) => [p.pid, p.status, p.reason.startsWith('Orphaned: ')]).sort();
          expect(seen, `${ageSec} s old, watched for ${watchedSec} s, repository ${rootDir}`).toEqual([
            [201, 'FROZEN', true],
            [202, 'FROZEN', true],
            [203, 'FROZEN', true],
            [204, 'FROZEN', true],
          ]);
        }
      }
    }
  });

  it('reports an orphan once, however often it uses a little CPU time, and a session again after it was in use', async () => {
    // Simulated on 23.12.2026: 0.01 s of CPU time every 10 s ended FROZEN for one scan each time, and
    // the activity log got a new critical alert with the next one, 140 in 23 minutes
    for (const ageSec of [60, 7 * 3600]) {
      const { monitor, procs } = watched([init, server(202, 1, { cwd: OTHER }), agent(300, OTHER, { ppid: 71, pgid: 300, cpuTimeSec: 50 })]);
      const alerts: Array<[number, string]> = [];
      const recovered: number[] = [];
      monitor.on('process-frozen', (p) => alerts.push([p.pid, p.status]));
      monitor.on('process-recovered', (p) => recovered.push(p.pid));
      const [orphan, session] = [procs[1], procs[2]];
      const lateStatuses = new Set<string>();
      for (let sec = 0; sec <= 3 * STALE_QUIET_SEC; sec += 5) {
        orphan.etime = etime(ageSec + sec);
        session.etime = etime(7 * 3600 + sec);
        if (sec % 10 === 5) orphan.cpuTimeSec = orphan.cpuTimeSec! + 0.01;
        // the session is used once, long after it was called stale
        if (sec === 1.5 * STALE_QUIET_SEC) session.cpuTimeSec = 90;
        const seen = (await monitor.scan(5_000_000 + sec * 1000)).find((p) => p.pid === 202)!;
        if (sec > STALE_QUIET_SEC) lateStatuses.add(seen.status);
        // also in the scans where it is not FROZEN, its row says that its parent is gone
        expect(seen.reason, `+${sec}s`).toContain('its parent is gone (PPID 1)');
      }
      expect(alerts.filter(([pid]) => pid === 202), `${ageSec} s old`).toEqual([[202, 'FROZEN']]);
      // it did leave FROZEN in between: the single alert is not for lack of changes
      expect(recovered.filter((pid) => pid === 202).length).toBeGreaterThan(10);
      expect(lateStatuses).toEqual(new Set(ageSec === 60 ? ['FROZEN', 'ACTIVE'] : ['FROZEN', 'STALE']));
      // a session that was in use and is left alone again is news each time
      expect(alerts.filter(([pid]) => pid === 300)).toEqual([[300, 'STALE'], [300, 'STALE']]);
    }
  });

  it('does not report a known orphan again when it turns STALE after it was busy for a while', async () => {
    const { monitor, procs } = watched([init, server(202, 1, { cwd: OTHER, etime: '07:00:00', cpuTimeSec: 1 })]);
    const alerts: string[] = [];
    monitor.on('process-frozen', (p) => alerts.push(p.status));
    const statuses: string[] = [];
    // 20 s of work, then one tick in ten minutes: CPU time in that scan keeps it out of FROZEN, not out of STALE
    for (const [sec, cpuTimeSec] of [[0, 1], [30, 21], [30 + STALE_QUIET_SEC, 21.01]]) {
      procs[1].cpuTimeSec = cpuTimeSec;
      statuses.push((await monitor.scan(5_000_000 + sec * 1000))[0].status);
    }
    expect(statuses).toEqual(['FROZEN', 'ACTIVE', 'STALE']);
    expect(alerts).toEqual(['FROZEN']);
  });

  it('reports a server again that was STALE with its agent, once the agent is gone and left it behind', async () => {
    const old = { cwd: OTHER, etime: '07:00:00' };
    const { monitor, procs, alive } = watched([
      init,
      agent(100, OTHER, { ppid: 71, pgid: 50, cpuTimeSec: 1, etime: '07:00:00' }),
      wrapper(200, 100, old),
      server(201, 200, old),
    ]);
    const alerts: Array<[number, string]> = [];
    monitor.on('process-frozen', (p) => alerts.push([p.pid, p.status]));
    const t0 = 5_000_000 + STALE_QUIET_SEC * 1000;
    await monitor.scan(5_000_000);
    await monitor.scan(t0);
    expect(alerts).toEqual([[100, 'STALE'], [201, 'STALE']]);
    // the agent is closed: its wrapper moves to PID 1. That the server is still there is news.
    alive.delete(100);
    procs[2] = { ...procs[2], ppid: 1 };
    await monitor.scan(t0 + 2000);
    expect(alerts).toHaveLength(2);
    await monitor.scan(t0 + 47_000);
    await monitor.scan(t0 + 49_000);
    expect(alerts.slice(2)).toEqual([[201, 'FROZEN']]);
  });

  it('reports a new orphan under the PID of one it reported before', async () => {
    const { monitor, procs, alive } = watched([init, server(202, 1, { etime: '02:00:00' })], { killGraceMs: 0 });
    const alerts: number[] = [];
    monitor.on('process-frozen', (p) => alerts.push(p.pid));
    await monitor.scan(5_000_000);
    await monitor.scan(5_002_000);
    expect(alerts).toEqual([202]);
    // the PID went to another server, still at work when the next scan sees it, then left behind too
    procs[1] = server(202, 1, { etime: '00:50', cmd: 'node /x/node_modules/.bin/other-mcp-server', cpu: 3 });
    await monitor.scan(5_060_000);
    expect(alerts).toEqual([202]);
    procs[1] = { ...procs[1], etime: '00:52', cpu: 0 };
    await monitor.scan(5_062_000);
    expect(alerts).toEqual([202, 202]);

    // that one exits, and its PID goes to the next orphan a while later
    alive.delete(202);
    await monitor.scan(5_064_000);
    alive.add(202);
    await monitor.scan(5_124_000);
    expect(alerts).toEqual([202, 202, 202]);
    // the same after strayps ended it (without a grace period here: its PID is free at once)
    expect(monitor.killProcess(202)).toBe(true);
    alive.delete(202);
    await monitor.scan(5_126_000);
    alive.add(202);
    await monitor.scan(5_186_000);
    expect(alerts).toEqual([202, 202, 202, 202]);
  });

  it('reports the next orphan under a PID also when it is FROZEN in the first scan that sees it', async () => {
    // a minute without a scan (the machine slept): the first one is gone, and the next is old enough at once
    const { monitor, procs } = watched([init, server(202, 1, { etime: '02:00:00' })]);
    const alerts: number[] = [];
    monitor.on('process-frozen', (p) => alerts.push(p.elapsedSec));
    await monitor.scan(5_000_000);
    procs[1] = server(202, 1, { etime: '00:50' });
    await monitor.scan(5_060_000);
    await monitor.scan(5_062_000);
    expect(alerts).toEqual([7200, 50]);
  });

  it('knows nothing of a new process under the PID of an orphan: it gets its own 45 s and its own report', async () => {
    const { monitor, procs, alive } = watched([init, tab, agent(100, OTHER, { ppid: 71, pgid: 50, ...hour }), server(202, 1, hour)]);
    const alerts: number[] = [];
    monitor.on('process-frozen', (p) => alerts.push(p.elapsedSec));
    const t0 = 5_000_000;
    const statusAt = async (sec: number) =>
      (await monitor.scan(t0 + sec * 1000)).find((p) => p.pid === 202)?.status;
    expect(await statusAt(0)).toBe('FROZEN');
    // between two scans it ended, and its PID went to a server of the agent that still runs
    procs[3] = server(202, 100, { etime: '00:01' });
    expect(await statusAt(2)).toBe('STANDBY');
    // ten minutes later that agent is gone, too
    alive.delete(100);
    procs[3] = server(202, 1, { etime: '10:01' });
    expect(await statusAt(602)).toBe('IDLE');
    expect(alerts).toEqual([3600]);
    expect(await statusAt(647)).toBe('FROZEN');
    expect(alerts).toEqual([3600, 601]);
  });

  it('Linux: a launcher systemd --user adopted leaves its server behind as an orphan, one it started as a service does not', async () => {
    const { monitor } = watched([
      { pid: 770, ppid: 1, pgid: 770, name: 'systemd', cmd: '/usr/lib/systemd/systemd --user', etime: '5-00:00:00' },
      // Linux cuts comm to 15 bytes
      wrapper(800, 770, { name: 'npm exec @playw' }),
      server(801, 800),
      // younger than the silence timeout: not FROZEN yet, but not said to wait under a living parent either
      server(802, 800, { etime: '00:30' }),
      // it still works
      server(803, 800, { cpu: 2 }),
      wrapper(810, 770, { pgid: 810, name: 'npm exec @playw' }),
      server(811, 810, { pgid: 810 }),
      // in the group of systemd --user itself: started by it, not adopted
      wrapper(820, 770, { pgid: 770, name: 'npm exec @playw' }),
      server(821, 820, { pgid: 770 }),
      server(822, 770, { pgid: 770 }),
    ]);
    const byPid = new Map((await monitor.scan(5_000_000)).map((p) => [p.pid, p]));
    expect(byPid.get(801)).toMatchObject({ status: 'FROZEN', host: 'detached' });
    expect(byPid.get(801)?.reason).toContain('the launcher that started it (npm, PID 800) lost its parent');
    expect(byPid.get(802)).toMatchObject({ status: 'IDLE', host: 'detached' });
    expect(byPid.get(803)).toMatchObject({ status: 'ACTIVE', host: 'detached' });
    expect(byPid.get(811)).toMatchObject({ status: 'STANDBY', host: undefined });
    expect(byPid.get(821)).toMatchObject({ status: 'STANDBY', host: undefined });
    expect(byPid.get(822)).toMatchObject({ status: 'STANDBY', host: undefined });
  });
});

describe('Claude Code MCP server modes', () => {
  const VSCODE_BIN = '/Applications/Visual Studio Code.app/Contents/MacOS/Code';
  const VSCODE_EXT_CLAUDE =
    '/Users/dev/.vscode/extensions/anthropic.claude-code-2.1.353/resources/native-binary/claude';
  const SPACED_CLAUDE =
    '/Users/dev/Library/Application Support/Claude/claude-code/2.1.353/claude.app/Contents/MacOS/claude';
  const NODE_CLAUDE_CLI = '/opt/tools/node_modules/@anthropic-ai/claude-code/cli.js';
  const old = { etime: '01-20:00:00', cpu: 0, cpuTimeSec: 12 };

  it('classifies --claude-in-chrome-mcp and mcp serve as mcp servers: STANDBY under an open editor, never STALE or a pause target', async () => {
    // Real incident (23.12.2026): VS Code's Claude Code extension starts `<claude> --claude-in-chrome-mcp`.
    // Recognized as `agent`, it turned STALE after 6 h + 10 min idle, became a pauseTarget when its
    // cwd happened to be the watched repo, and `kill` announced "Its agent session ends."
    const { monitor } = setup([
      { pid: 500, ppid: 1, pgid: 500, name: 'Code', cmd: VSCODE_BIN },
      { pid: 501, ppid: 500, pgid: 500, name: VSCODE_HELPER, cmd: VSCODE_HELPER },
      // Native VS Code extension binary with cwd in another repo
      { pid: 601, ppid: 501, pgid: 500, name: VSCODE_EXT_CLAUDE, cmd: `${VSCODE_EXT_CLAUDE} --claude-in-chrome-mcp`, cwd: OTHER, ...old },
      // Spaced macOS install path running in the watched repo: must never be a pauseTarget
      { pid: 602, ppid: 501, pgid: 500, name: SPACED_CLAUDE, cmd: `${SPACED_CLAUDE} --claude-in-chrome-mcp`, cwd: REPO, ...old },
      // `claude mcp serve` with trailing flag
      { pid: 603, ppid: 501, pgid: 500, name: 'claude', cmd: 'claude mcp serve --debug', cwd: OTHER, ...old },
      // Node-launched Claude Code CLI for both modes
      { pid: 604, ppid: 501, pgid: 500, name: 'node', cmd: `node ${NODE_CLAUDE_CLI} --claude-in-chrome-mcp`, cwd: OTHER, ...old },
      { pid: 605, ppid: 501, pgid: 500, name: 'node', cmd: `node --no-warnings ${NODE_CLAUDE_CLI} mcp serve`, cwd: OTHER, ...old },
    ]);
    const t0 = 5_000_000;
    for (const offsetSec of [0, 46, STALE_QUIET_SEC, STALE_QUIET_SEC + 7200]) {
      const list = await monitor.scan(t0 + offsetSec * 1000);
      for (const pid of [601, 602, 603, 604, 605]) {
        const proc = list.find((p) => p.pid === pid)!;
        expect(proc, `pid ${pid} at +${offsetSec}s`).toMatchObject({
          category: 'mcp',
          status: 'STANDBY',
          host: 'VS Code',
          pauseTarget: false,
        });
        expect(proc.detectedBy, `pid ${pid}`).toBeUndefined();
        // Not shortened to plain "claude-code", so the user sees it is the bridge/server
        expect(proc.cmd, `pid ${pid}`).not.toBe('claude-code');
      }
      expect(monitor.getFrozenProcesses(), `+${offsetSec}s`).toHaveLength(0);
    }
  });

  it('names Claude Code as an MCP server by its mode, and the copy of the Claude desktop app as claude-code', async () => {
    // Audit of 28.12.2026: the bridge was listed by its install path, cut after 97
    // characters ("…/resources/native-bin..."), and so was the session the Claude desktop app
    // starts from "claude-code-fixed" ("…/Contents/MacOS/c...").
    const VSCODE_EXT_ARM =
      '/Users/dev/.vscode/extensions/anthropic.claude-code-2.1.353-darwin-arm64/resources/native-binary/claude';
    const DESKTOP_CLAUDE =
      '/Users/dev/Library/Application Support/Claude/claude-code-fixed/a/claude.app/Contents/MacOS/claude';
    const { monitor } = setup([
      { pid: 500, ppid: 1, pgid: 500, name: 'Code', cmd: VSCODE_BIN },
      { pid: 501, ppid: 500, pgid: 500, name: VSCODE_HELPER, cmd: VSCODE_HELPER },
      { pid: 611, ppid: 501, pgid: 500, name: VSCODE_EXT_ARM, cmd: `${VSCODE_EXT_ARM} --claude-in-chrome-mcp`, cwd: OTHER },
      { pid: 612, ppid: 501, pgid: 500, name: SPACED_CLAUDE, cmd: `${SPACED_CLAUDE} mcp serve --debug`, cwd: OTHER },
      { pid: 613, ppid: 501, pgid: 500, name: 'node', cmd: `node --no-warnings ${NODE_CLAUDE_CLI} mcp serve`, cwd: OTHER },
      { pid: 614, ppid: 501, pgid: 500, name: DESKTOP_CLAUDE, cmd: `${DESKTOP_CLAUDE} --claude-in-chrome-mcp`, cwd: OTHER },
      // `claude` from the PATH keeps its own command line, as before
      { pid: 615, ppid: 501, pgid: 500, name: 'claude', cmd: 'claude mcp serve --debug', cwd: OTHER },
      // Sessions of the desktop app's copy
      { pid: 620, ppid: 501, pgid: 500, name: DESKTOP_CLAUDE, cmd: `${DESKTOP_CLAUDE} --args-from-env`, cwd: OTHER },
      { pid: 621, ppid: 501, pgid: 500, name: DESKTOP_CLAUDE, cmd: `${DESKTOP_CLAUDE} --model claude-opus-5-6`, cwd: OTHER },
      // Not Claude Code: another program below such a directory, and files named there as arguments
      { pid: 630, ppid: 501, pgid: 500, name: '/opt/claude-code-router/bin/ccr', cmd: '/opt/claude-code-router/bin/ccr start', cwd: OTHER },
      { pid: 631, ppid: 501, pgid: 500, name: 'less', cmd: 'less /Users/dev/claude-code-fixed/a/claude', cwd: OTHER },
      { pid: 632, ppid: 501, pgid: 500, name: 'node', cmd: 'node /opt/app/server.js --log /Users/dev/claude-code-fixed/a/claude', cwd: OTHER },
    ]);
    const byPid = new Map((await monitor.scan(5_000_000)).map((p) => [p.pid, p]));

    for (const pid of [611, 614]) {
      expect(byPid.get(pid), `pid ${pid}`).toMatchObject({ category: 'mcp', cmd: 'claude-code --claude-in-chrome-mcp' });
    }
    for (const pid of [612, 613]) {
      expect(byPid.get(pid), `pid ${pid}`).toMatchObject({ category: 'mcp', cmd: 'claude-code mcp serve' });
    }
    expect(byPid.get(615)).toMatchObject({ category: 'mcp', cmd: 'claude mcp serve --debug' });
    expect(byPid.get(620)).toMatchObject({ category: 'agent', detectedBy: 'name', cmd: 'claude-code' });
    expect(byPid.get(621)).toMatchObject({ category: 'agent', detectedBy: 'name', cmd: 'claude-code (claude-opus-5-6)' });
    for (const pid of [630, 631, 632]) {
      expect(byPid.has(pid), `pid ${pid} must not be listed`).toBe(false);
    }
  });

  it('flags an orphaned Chrome bridge or mcp serve as FROZEN, and links one started by an agent to that agent', async () => {
    const { monitor } = setup([
      { pid: 1, ppid: 0, pgid: 1, name: 'launchd', cmd: '/sbin/launchd' },
      // Left behind after VS Code exited: orphaned, older than 6 h -> FROZEN on the first scan
      { pid: 701, ppid: 1, pgid: 500, name: VSCODE_EXT_CLAUDE, cmd: `${VSCODE_EXT_CLAUDE} --claude-in-chrome-mcp`, cwd: OTHER, ...old },
      { pid: 702, ppid: 1, pgid: 500, name: 'claude', cmd: 'claude mcp serve', cwd: OTHER, ...old },
      // Started by another agent in the watched repo -> tied to that agent via agentPid & pauseTarget
      agent(800, REPO, { name: 'codex', cmd: 'codex', cpu: 2, cpuTimeSec: 20 }),
      { pid: 801, ppid: 800, pgid: 800, name: 'claude', cmd: 'claude mcp serve', cwd: REPO, etime: '00:10:00', cpu: 0, cpuTimeSec: 1 },
    ]);
    const list = await monitor.scan(5_000_000);
    const byPid = new Map(list.map((p) => [p.pid, p]));
    expect(byPid.get(701)).toMatchObject({ category: 'mcp', status: 'FROZEN', host: 'detached', pauseTarget: false });
    expect(byPid.get(702)).toMatchObject({ category: 'mcp', status: 'FROZEN', host: 'detached', pauseTarget: false });
    expect(byPid.get(801)).toMatchObject({ category: 'mcp', status: 'STANDBY', agentPid: 800, pauseTarget: true, inWatchedRepo: true });
  });

  it('keeps real Claude sessions as agents when those tokens appear in prompts or later flags, and ignores non-Claude programs', async () => {
    const { monitor } = setup([
      { pid: 500, ppid: 1, pgid: 500, name: 'Code', cmd: VSCODE_BIN },
      { pid: 501, ppid: 500, pgid: 500, name: VSCODE_HELPER, cmd: VSCODE_HELPER },
      { pid: 901, ppid: 501, pgid: 500, name: 'claude', cmd: 'claude -p "debug --claude-in-chrome-mcp"', cwd: OTHER, ...old },
      { pid: 902, ppid: 501, pgid: 500, name: 'claude', cmd: 'claude -p "explain mcp serve"', cwd: OTHER, ...old },
      { pid: 903, ppid: 501, pgid: 500, name: 'claude', cmd: 'claude --model sonnet --mcp-config /tmp/mcp.json', cwd: OTHER, ...old },
      { pid: 904, ppid: 501, pgid: 500, name: 'claude', cmd: 'claude --resume abc --claude-in-chrome-mcp', cwd: OTHER, ...old },
      { pid: 905, ppid: 501, pgid: 500, name: 'claude', cmd: 'claude mcp list', cwd: OTHER, ...old },
      { pid: 906, ppid: 501, pgid: 500, name: 'claude', cmd: 'claude mcp', cwd: OTHER, ...old },
      { pid: 907, ppid: 501, pgid: 500, name: 'node', cmd: `node ${NODE_CLAUDE_CLI} -p "--claude-in-chrome-mcp"`, cwd: OTHER, ...old },
      // Another configured agent with the same flag stays an agent
      { pid: 908, ppid: 501, pgid: 500, name: 'vibe', cmd: 'vibe --claude-in-chrome-mcp', cwd: OTHER, ...old },
      // Non-Claude programs must not be matched by the Claude MCP-mode list
      { pid: 909, ppid: 501, pgid: 500, name: 'python3', cmd: 'python3 /opt/app/tool.py mcp serve', cwd: OTHER, ...old },
      { pid: 910, ppid: 501, pgid: 500, name: 'sh', cmd: '/bin/sh -c "claude --claude-in-chrome-mcp"', cwd: OTHER, ...old },
      { pid: 911, ppid: 501, pgid: 500, name: 'npm exec claude --claude-in-chrome-mcp', cmd: 'npm exec claude --claude-in-chrome-mcp', cwd: OTHER, ...old },
    ]);
    monitor.setAgentNames(['vibe']);
    const t0 = 5_000_000;
    await monitor.scan(t0);
    const late = await monitor.scan(t0 + STALE_QUIET_SEC * 1000);
    const byPid = new Map(late.map((p) => [p.pid, p]));

    for (const pid of [901, 902, 903, 904, 905, 906, 907]) {
      expect(byPid.get(pid), `pid ${pid}`).toMatchObject({ category: 'agent', detectedBy: 'name', status: 'STALE' });
    }
    expect(byPid.get(908)).toMatchObject({ category: 'agent', detectedBy: 'setting', status: 'STALE' });
    for (const pid of [909, 910, 911]) {
      expect(byPid.get(pid), `pid ${pid} must not be listed`).toBeUndefined();
    }
  });
});

describe('unlisted package-launcher wrappers', () => {
  const terminalTab: RawProcessInfo[] = [
    { pid: 70, ppid: 1, pgid: 70, name: '/Applications/Warp.app/Contents/MacOS/stable', cmd: '/Applications/Warp.app/Contents/MacOS/stable', etime: '02:00:00' },
    { pid: 71, ppid: 70, pgid: 71, name: 'login', cmd: 'login -fp dev', etime: '02:00:00' },
    { pid: 72, ppid: 71, pgid: 72, name: '-zsh', cmd: '-zsh', etime: '02:00:00' },
  ];

  it('hides package-launcher wrappers above recognized MCP servers and attaches them as wrappers with redacted commands', async () => {
    const { monitor } = setup([
      ...terminalTab,
      agent(100, REPO, { ppid: 72, pgid: 100, cpu: 1, cpuTimeSec: 50, etime: '01:00:00' }),
      // uvx -> python mcp server
      { pid: 200, ppid: 100, pgid: 100, name: 'uvx', cmd: 'uvx mcp-server-fetch --token=sk-1234567890123456789012', rssKb: 45_000, etime: '01:00:00' },
      { pid: 201, ppid: 200, pgid: 100, name: 'python3', cmd: 'python3 /x/bin/mcp-server-fetch', rssKb: 25_000, etime: '01:00:00' },
      // node .../npm-cli.js exec -> node mcp server (nested under sh -c)
      { pid: 210, ppid: 100, pgid: 100, name: 'sh', cmd: 'sh -c "npm exec dataforseo-mcp-server"', rssKb: 4_000, etime: '01:00:00' },
      { pid: 211, ppid: 210, pgid: 100, name: 'node', cmd: 'node /opt/homebrew/lib/node_modules/npm/bin/npm-cli.js exec dataforseo-mcp-server', rssKb: 42_000, etime: '01:00:00' },
      { pid: 212, ppid: 211, pgid: 100, name: 'node', cmd: 'node /x/node_modules/.bin/dataforseo-mcp-server', rssKb: 30_000, etime: '01:00:00' },
      // bun x -> node mcp server
      { pid: 220, ppid: 100, pgid: 100, name: 'bun', cmd: 'bun x @modelcontextprotocol/server-memory', rssKb: 35_000, etime: '01:00:00' },
      { pid: 221, ppid: 220, pgid: 100, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-memory', rssKb: 20_000, etime: '01:00:00' },
      // Standalone in terminal tab: Terminal -> login -> -zsh -> npx -> node mcp
      { pid: 230, ppid: 72, pgid: 230, name: 'npx', cmd: 'npx -y @modelcontextprotocol/server-git', rssKb: 48_000, etime: '01:00:00' },
      { pid: 231, ppid: 230, pgid: 230, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', rssKb: 28_000, etime: '01:00:00' },
      // Standalone in terminal tab WITHOUT package launcher: Terminal -> login -> -zsh -> node mcp
      { pid: 240, ppid: 72, pgid: 240, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-time', rssKb: 22_000, etime: '01:00:00' },
    ]);

    const t0 = 5_000_000;
    for (const offsetSec of [0, 46, STALE_QUIET_SEC, STALE_QUIET_SEC + 3600]) {
      const list = await monitor.scan(t0 + offsetSec * 1000);
      const byPid = new Map(list.map((p) => [p.pid, p]));
      // None of the package-launcher wrappers are double-listed
      for (const wPid of [200, 210, 211, 220, 230]) {
        expect(byPid.has(wPid), `wrapper ${wPid} at +${offsetSec}s`).toBe(false);
      }
      // Every real MCP server stays listed and attaches to the right agent/wrappers
      expect(byPid.get(201)).toMatchObject({ category: 'mcp', agentPid: 100 });
      expect(byPid.get(201)?.wrappers).toHaveLength(1);
      expect(byPid.get(201)?.wrappers?.[0]).toMatchObject({ pid: 200, memorySource: 'rss' });
      expect(byPid.get(201)?.wrappers?.[0].cmd).not.toContain('sk-1234567890123456789012');
      expect(byPid.get(201)?.wrappers?.[0].cmd).toContain('[redacted]');

      expect(byPid.get(212)).toMatchObject({ category: 'mcp', agentPid: 100 });
      expect(byPid.get(212)?.wrappers?.map((w) => w.pid)).toEqual([211, 210]);

      expect(byPid.get(221)).toMatchObject({ category: 'mcp', agentPid: 100 });
      expect(byPid.get(221)?.wrappers?.map((w) => w.pid)).toEqual([220]);

      // Terminal tab wrappers stop at npx and NEVER include -zsh or login
      expect(byPid.get(231)?.wrappers?.map((w) => w.pid)).toEqual([230]);
      // Without a package launcher above it, -zsh and login are never treated as wrappers
      expect(byPid.get(240)?.wrappers).toBeUndefined();
    }
  });

  it('counter-direction: keeps a package launcher listed when its child does not name MCP, and keeps deno/bun run agents recognized', async () => {
    const { monitor } = setup([
      { pid: 1, ppid: 0, pgid: 1, name: '/sbin/launchd', cmd: '/sbin/launchd', etime: '20-00:00:00' },
      ...terminalTab,
      // Orphaned uvx whose child is a generic python script without "mcp" in its path: must NOT vanish
      { pid: 300, ppid: 1, pgid: 50, name: 'uvx', cmd: 'uvx my-mcp-pkg', rssKb: 40_000, etime: '01:00:00' },
      { pid: 301, ppid: 300, pgid: 50, name: 'python3', cmd: 'python3 /opt/venv/server.py', rssKb: 20_000, etime: '01:00:00' },
      // Nested npx -> npm exec -> generic script: leaf npm exec stays listed, npx becomes its wrapper
      { pid: 310, ppid: 1, pgid: 50, name: 'npx', cmd: 'npx my-mcp-pkg', rssKb: 35_000, etime: '01:00:00' },
      { pid: 311, ppid: 310, pgid: 50, name: 'npm', cmd: 'npm exec my-mcp-pkg', rssKb: 42_000, etime: '01:00:00' },
      { pid: 312, ppid: 311, pgid: 50, name: 'node', cmd: 'node /opt/app/index.js', rssKb: 25_000, etime: '01:00:00' },
      // In-process runtimes (deno run / bun run) starting MCP servers are still Rule-3 agents
      { pid: 320, ppid: 72, pgid: 320, name: 'deno', cmd: 'deno run my-agent.ts', cwd: REPO, cpu: 1, etime: '01:00:00' },
      { pid: 321, ppid: 320, pgid: 320, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', etime: '01:00:00' },
      { pid: 330, ppid: 72, pgid: 330, name: 'bun', cmd: 'bun run my-agent.ts', cwd: REPO, cpu: 1, etime: '01:00:00' },
      { pid: 331, ppid: 330, pgid: 330, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-time', etime: '01:00:00' },
    ]);

    const list = await monitor.scan(5_000_000);
    const byPid = new Map(list.map((p) => [p.pid, p]));
    expect(byPid.get(300)).toMatchObject({ category: 'mcp', status: 'FROZEN', host: 'detached' });
    expect(byPid.has(301)).toBe(false);
    expect(byPid.has(310)).toBe(false);
    expect(byPid.get(311)).toMatchObject({ category: 'mcp', status: 'FROZEN', host: 'detached' });
    expect(byPid.get(311)?.wrappers?.map((w) => w.pid)).toEqual([310]);
    expect(byPid.get(320)).toMatchObject({ category: 'agent', detectedBy: 'mcp-client' });
    expect(byPid.get(321)).toMatchObject({ category: 'mcp', agentPid: 320 });
    expect(byPid.get(330)).toMatchObject({ category: 'agent', detectedBy: 'mcp-client' });
    expect(byPid.get(331)).toMatchObject({ category: 'mcp', agentPid: 330 });
  });

  it('measures wrapper physical footprint in the same memoryReader pass and drops stale footprint on PID reuse', async () => {
    const requestedBatches: number[][] = [];
    const footprints = new Map<number, number>([
      [100, 150 * 1024 * 1024],
      [200, 48 * 1024 * 1024],
      [201, 24 * 1024 * 1024],
    ]);
    const procs: RawProcessInfo[] = [
      agent(100, REPO, { rssKb: 100_000, etime: '01:00:00' }),
      { pid: 200, ppid: 100, name: 'npm', cmd: 'npm exec dataforseo-mcp-server', rssKb: 10_000, etime: '01:00:00' },
      mcp(201, 200, { rssKb: 12_000, etime: '01:00:00' }),
    ];
    const monitor = new ProcessMonitor({
      rootDir: REPO,
      selfPid: 999_999,
      processLister: async () => procs.map((p) => ({ ...p })),
      memoryReader: async (pids) => {
        requestedBatches.push([...pids].sort((a, b) => a - b));
        return new Map(pids.filter((pid) => footprints.has(pid)).map((pid) => [pid, footprints.get(pid)!]));
      },
    });

    const t0 = 5_000_000;
    const first = await monitor.scan(t0);
    expect(requestedBatches).toEqual([[100, 200, 201]]);
    expect(first.find((p) => p.pid === 201)?.wrappers).toEqual([
      { pid: 200, cmd: 'npm exec dataforseo-mcp-server', memoryMb: 48, memorySource: 'footprint' },
    ]);

    // Before the 15 s memory-read interval elapses, wrapper PID 200 is reused by a brand-new wrapper
    procs[1] = { pid: 200, ppid: 100, name: 'uvx', cmd: 'uvx mcp-server-other', rssKb: 16_384, etime: '00:01' };
    const second = await monitor.scan(t0 + 2_000);
    expect(requestedBatches).toHaveLength(1);
    expect(second.find((p) => p.pid === 201)?.wrappers).toEqual([
      { pid: 200, cmd: 'uvx mcp-server-other', memoryMb: 16, memorySource: 'rss' },
    ]);

    // When a launcher starts listed (before its MCP child spawns) and transitions to a wrapper on
    // the next scan, its cached physical footprint is kept instead of falling back to RSS
    const transProcs: RawProcessInfo[] = [
      agent(100, REPO, { rssKb: 100_000, etime: '01:00:00' }),
      { pid: 250, ppid: 100, name: 'uvx', cmd: 'uvx mcp-server-fetch', rssKb: 10_000, etime: '00:10' },
    ];
    const transMonitor = new ProcessMonitor({
      rootDir: REPO,
      selfPid: 999_999,
      processLister: async () => transProcs.map((p) => ({ ...p })),
      memoryReader: async (pids) =>
        new Map(pids.filter((pid) => pid === 250 || pid === 100).map((pid) => [pid, pid === 250 ? 44 * 1024 * 1024 : 150 * 1024 * 1024])),
    });
    const scan1 = await transMonitor.scan(t0);
    expect(scan1.find((p) => p.pid === 250)).toMatchObject({ category: 'mcp', memoryMb: 44, memorySource: 'footprint' });
    transProcs.push({ pid: 251, ppid: 250, name: 'python3', cmd: 'python3 /x/bin/mcp-server-fetch', rssKb: 12_000, etime: '00:01' });
    const scan2 = await transMonitor.scan(t0 + 2_000);
    expect(scan2.find((p) => p.pid === 250)).toBeUndefined();
    expect(scan2.find((p) => p.pid === 251)?.wrappers).toEqual([
      { pid: 250, cmd: 'uvx mcp-server-fetch', memoryMb: 44, memorySource: 'footprint' },
    ]);
    // On the next scan (still inside the 15 s memory cache window), the cached footprint must still be intact
    const scan3 = await transMonitor.scan(t0 + 4_000);
    expect(scan3.find((p) => p.pid === 251)?.wrappers).toEqual([
      { pid: 250, cmd: 'uvx mcp-server-fetch', memoryMb: 44, memorySource: 'footprint' },
    ]);
  });

  it('never includes strayps selfAncestors as wrappers', async () => {
    const { monitor } = setup(
      [
        agent(400, REPO, { etime: '01:00:00' }),
        { pid: 410, ppid: 400, name: 'npm', cmd: 'npm exec strayps', etime: '00:10' },
        { pid: 420, ppid: 410, name: 'node', cmd: 'node /x/strayps/dist/cli.js', etime: '00:10' },
        // Another MCP server somehow under the same launcher chain as strayps -> 410 is in selfAncestors
        mcp(421, 410, { etime: '00:10' }),
        // Counter-direction: a sibling MCP server under a separate wrapper under the same agent DOES keep its wrapper
        { pid: 430, ppid: 400, name: 'npm', cmd: 'npm exec dataforseo-mcp-server', etime: '00:10' },
        mcp(431, 430, { etime: '00:10' }),
      ],
      { selfPid: 420 },
    );
    const list = await monitor.scan(5_000_000);
    expect(list.find((p) => p.pid === 421)?.wrappers).toBeUndefined();
    expect(list.find((p) => p.pid === 431)?.wrappers?.map((w) => w.pid)).toEqual([430]);
  });

  it('drops stale cached footprint on PID reuse across the listed <-> wrapper boundary', async () => {
    const t0 = 5_000_000;
    // Direction 1: listed process (500 MB) exits and its PID is reused by a new wrapper within 15 s
    const procs1: RawProcessInfo[] = [
      agent(100, REPO, { rssKb: 100_000, etime: '02:00:00' }),
      agent(250, OTHER, { rssKb: 200_000, etime: '02:00:00' }),
    ];
    const m1 = new ProcessMonitor({
      rootDir: REPO,
      selfPid: 999_999,
      processLister: async () => procs1.map((p) => ({ ...p })),
      memoryReader: async (pids) =>
        new Map(pids.filter((pid) => pid === 250).map((pid) => [pid, 500 * 1024 * 1024])),
    });
    const a1 = await m1.scan(t0);
    expect(a1.find((p) => p.pid === 250)).toMatchObject({ memoryMb: 500, memorySource: 'footprint' });

    procs1.splice(
      1,
      1,
      { pid: 250, ppid: 100, name: 'uvx', cmd: 'uvx mcp-server-fetch', rssKb: 12_288, etime: '00:01' },
      { pid: 251, ppid: 250, name: 'python3', cmd: 'python3 /x/bin/mcp-server-fetch', rssKb: 20_480, etime: '00:01' },
    );
    const a2 = await m1.scan(t0 + 2_000);
    expect(a2.find((p) => p.pid === 251)?.wrappers).toEqual([
      { pid: 250, cmd: 'uvx mcp-server-fetch', memoryMb: 12, memorySource: 'rss' },
    ]);

    // Direction 2: wrapper (48 MB) exits and its PID is reused by a new listed agent within 15 s
    const procs2: RawProcessInfo[] = [
      agent(100, REPO, { rssKb: 100_000, etime: '02:00:00' }),
      { pid: 260, ppid: 100, name: 'npm', cmd: 'npm exec dataforseo-mcp-server', rssKb: 10_000, etime: '02:00:00' },
      mcp(261, 260, { rssKb: 12_000, etime: '02:00:00' }),
    ];
    const m2 = new ProcessMonitor({
      rootDir: REPO,
      selfPid: 999_999,
      processLister: async () => procs2.map((p) => ({ ...p })),
      memoryReader: async (pids) =>
        new Map(pids.filter((pid) => pid === 260).map((pid) => [pid, 48 * 1024 * 1024])),
    });
    const b1 = await m2.scan(t0);
    expect(b1.find((p) => p.pid === 261)?.wrappers).toEqual([
      { pid: 260, cmd: 'npm exec dataforseo-mcp-server', memoryMb: 48, memorySource: 'footprint' },
    ]);

    procs2.splice(1, 2, agent(260, OTHER, { rssKb: 163_840, etime: '00:01' }));
    const b2 = await m2.scan(t0 + 2_000);
    expect(b2.find((p) => p.pid === 260)).toMatchObject({ category: 'agent', memoryMb: 160, memorySource: 'rss' });
  });

  it('stops findMcpClient at a configured agent named like a launcher instead of promoting its parent', async () => {
    const { monitor } = setup([
      { pid: 90, ppid: 1, pgid: 90, name: 'node', cmd: 'node /opt/supervisor.js', cwd: REPO, etime: '02:00:00' },
      { pid: 91, ppid: 90, pgid: 90, name: 'node', cmd: 'node /opt/unrelated-worker.js', cwd: REPO, etime: '02:00:00' },
      { pid: 100, ppid: 90, pgid: 100, name: 'yarn', cmd: 'yarn my-agent', cwd: OTHER, etime: '01:00:00' },
      mcp(200, 100, { pgid: 100, etime: '01:00:00' }),
    ]);
    monitor.setAgentNames(['yarn']);
    const list = await monitor.scan(5_000_000);
    const byPid = new Map(list.map((p) => [p.pid, p]));
    expect(byPid.has(90)).toBe(false);
    expect(byPid.has(91)).toBe(false);
    expect(byPid.get(100)).toMatchObject({ category: 'agent', detectedBy: 'setting' });
    expect(byPid.get(200)).toMatchObject({ category: 'mcp', agentPid: 100 });
  });

  it('deduplicates ancestors on a racy wrapper PID cycle and flags orphaned bun x via orphanedVia', async () => {
    const { monitor } = setup([
      { pid: 1, ppid: 0, pgid: 1, name: '/sbin/launchd', cmd: '/sbin/launchd', etime: '20-00:00:00' },
      // Racy cycle between two wrappers above a real MCP server
      { pid: 200, ppid: 201, pgid: 50, name: 'npx', cmd: 'npx mcp-server-cycle', rssKb: 30_000, etime: '01:00:00' },
      { pid: 201, ppid: 200, pgid: 50, name: 'npm', cmd: 'npm exec mcp-server-cycle', rssKb: 40_000, etime: '01:00:00' },
      { pid: 202, ppid: 201, pgid: 50, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-cycle', rssKb: 20_000, etime: '01:00:00' },
      // Orphaned `bun x` (recognized via isPackageLauncherProcess, absent from LAUNCHER_NAMES)
      { pid: 210, ppid: 1, pgid: 50, name: 'bun', cmd: 'bun x @modelcontextprotocol/server-memory', rssKb: 35_000, etime: '01:00:00' },
      { pid: 211, ppid: 210, pgid: 50, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-memory', rssKb: 20_000, etime: '01:00:00' },
    ]);
    const list = await monitor.scan(5_000_000);
    const byPid = new Map(list.map((p) => [p.pid, p]));
    expect(byPid.get(202)?.wrappers?.map((w) => w.pid)).toEqual([201, 200]);
    expect(byPid.has(210)).toBe(false);
    expect(byPid.get(211)).toMatchObject({ category: 'mcp', status: 'FROZEN', host: 'detached' });
    expect(byPid.get(211)?.reason).toContain('the launcher that started it (bun, PID 210) lost its parent');
    expect(byPid.get(211)?.wrappers?.map((w) => w.pid)).toEqual([210]);
  });

  it('omits a wrapper killed mid-scan while transitioning from listed to wrapper', async () => {
    const procs: RawProcessInfo[] = [
      agent(100, REPO, { etime: '01:00:00' }),
      { pid: 250, ppid: 100, name: 'uvx', cmd: 'uvx mcp-server-fetch', etime: '01:00:00' },
    ];
    let releaseCwd: (() => void) | null = null;
    let blockCwd = false;
    const monitor = new ProcessMonitor({
      rootDir: REPO,
      selfPid: 999_999,
      killGraceMs: 3000,
      processLister: async () => procs.map((p) => ({ ...p })),
      processKiller: () => true,
      processAlive: () => true,
      cwdResolver: async () => {
        if (blockCwd) {
          await new Promise<void>((resolve) => {
            releaseCwd = resolve;
          });
        }
        return new Map<number, string>();
      },
    });
    await monitor.scan(5_000_000);
    expect(monitor.isTracked(250)).toBe(true);

    // Child spawns so scan 2 classifies 250 as a wrapper; user kills 250 while scan 2 awaits cwdResolver
    procs.push({ pid: 251, ppid: 250, name: 'python3', cmd: 'python3 /x/bin/mcp-server-fetch', etime: '00:01' });
    blockCwd = true;
    const scan2 = monitor.scan(5_002_000);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(monitor.killProcess(250)).toBe(true);
    releaseCwd!();
    const list = await scan2;
    expect(list.find((p) => p.pid === 251)?.wrappers).toBeUndefined();
    monitor.stop();
  });
});
