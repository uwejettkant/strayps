import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProcessMonitor } from '../src/core/process-monitor.js';
import { processTableSources, readProcessTable } from '../src/core/processes/system.js';
import { MonitorSession, type StatusSnapshot } from '../src/core/session.js';
import { parseCommand, runCommand } from '../src/ui/commands.js';
import { makeFakePs } from './helpers/fake-ps.js';
import { cleanupTmpDirs, commitAll, createHarness, exists, initGitRepo, read, writeFiles } from './helpers/harness.js';

afterEach(() => {
  cleanupTmpDirs();
  vi.useRealTimers();
});

const OTHER = '/work/other-repo';

describe('MonitorSession', () => {
  it('gives every front end one newest-first view of processes and session events', async () => {
    const h = createHarness({
      procs: [{ pid: 300, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '03-00:00:00', rssKb: 100_000, cpuTimeSec: 1.5 }],
    });
    await h.monitor.scan();
    h.session.addEvent({ type: 'scan-error', message: 'from the session', severity: 'warn' });

    const snapshot = h.session.getSnapshot();
    expect(snapshot.rootDir).toBe(h.dir);
    expect(snapshot.processes.map((p) => p.pid)).toEqual([300]);

    const types = snapshot.events.map((e) => e.type);
    expect(types).toContain('process-alert');
    expect(types).toContain('scan-error');
    const stamps = snapshot.events.map((e) => e.timestamp);
    expect(stamps).toEqual([...stamps].sort((a, b) => b - a));

    expect(h.session.getCounters()).toMatchObject({ 'process-alert': 1, 'scan-error': 1 });
  });

  it('terminates only monitored processes and says why it refuses', async () => {
    const h = createHarness({
      procs: [{ pid: 300, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '03-00:00:00', cpuTimeSec: 1.5 }],
    });
    await h.monitor.scan();

    expect(h.session.killProcess(4242)).toMatchObject({ ok: false, error: expect.stringContaining('not a monitored') });
    expect(h.session.killProcess(-1)).toMatchObject({ ok: false, error: 'Invalid PID' });
    // kill(0) would signal the whole process group of strayps
    expect(h.session.killProcess(0)).toMatchObject({ ok: false, error: 'Invalid PID' });
    expect(h.session.killProcess(1.5)).toMatchObject({ ok: false, error: 'Invalid PID' });
    expect(h.kills).toEqual([]);

    expect(h.session.killProcess(300)).toEqual({ ok: true, pid: 300 });
    expect(h.kills).toEqual([{ pid: 300, signal: 'SIGTERM' }]);
    expect(h.session.getSnapshot().events[0]).toMatchObject({
      type: 'process-killed',
      message: expect.stringContaining('Sent SIGTERM to PID 300'),
    });
  });

  it('ends an agent session together with the processes it started, exactly the ones confirmed', async () => {
    // Ending only the agent left its MCP servers behind as orphans, to be found and ended one by one
    const h = createHarness({
      procs: [
        { pid: 400, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '03-00:00:00', cpuTimeSec: 1.5 },
        { pid: 401, ppid: 400, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', etime: '03-00:00:00' },
        { pid: 402, ppid: 400, name: 'codex', cmd: 'codex exec', cwd: OTHER, etime: '01:00:00' },
        { pid: 403, ppid: 402, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-fetch', etime: '01:00:00' },
        { pid: 404, ppid: 400, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-time', etime: '01:00:00' },
        // another session and an editor's MCP server stay untouched
        { pid: 500, name: 'claude', cmd: 'claude', cwd: '/work/third-repo', etime: '01:00:00' },
        { pid: 501, ppid: 500, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', etime: '01:00:00' },
        { pid: 600, ppid: 1, pgid: 600, name: 'Code', cmd: '/Applications/Visual Studio Code.app/Contents/MacOS/Code' },
        { pid: 601, ppid: 600, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', etime: '01:00:00' },
      ],
    });
    await h.monitor.scan();

    const plan = h.session.getKillPlan(400)!;
    expect(plan.target.pid).toBe(400);
    // agents first: they are what a person most needs to see before saying yes
    expect(plan.alsoEnds[0].pid).toBe(402);
    expect(plan.alsoEnds.map((p) => p.pid).sort()).toEqual([401, 402, 403, 404]);
    // a nested agent's plan leaves out its parent and its siblings
    expect(h.session.getKillPlan(402)!.alsoEnds.map((p) => p.pid)).toEqual([403]);
    // a process that is not an agent ends alone
    expect(h.session.getKillPlan(401)!.alsoEnds).toEqual([]);
    expect(h.session.getKillPlan(4242)).toBeNull();

    const shown = (pid: number) => ({ pid, firstSeenAt: plan.alsoEnds.find((p) => p.pid === pid)?.firstSeenAt ?? 0 });
    // 501 and 601 are not part of this session; 404 was not confirmed; 999 is gone
    const result = h.session.killProcess(400, {
      also: [shown(401), shown(402), shown(403), { pid: 501, firstSeenAt: 0 }, { pid: 601, firstSeenAt: 0 }, { pid: 999, firstSeenAt: 0 }],
    });
    expect(result).toMatchObject({ ok: true, pid: 400, targetSignalled: true, leftRunning: [404], notFound: [501, 601, 999], failed: [] });
    expect(result.ok && [...(result.alsoEnded ?? [])].sort()).toEqual([401, 402, 403]);
    expect(h.kills.map((k) => k.pid).sort()).toEqual([400, 401, 402, 403]);
    expect(h.kills[0]).toEqual({ pid: 400, signal: 'SIGTERM' });
    expect(h.session.getSnapshot().events[0]).toMatchObject({
      type: 'process-alert',
      severity: 'warn',
      message: 'PID 404 belongs to the session of PID 400 but was not in the confirmation, so it keeps running',
    });
  });

  it('takes an agent it started only when that agent works in the same directory, never in home or /', async () => {
    // An editor that starts MCP servers and is not a known host counts as an agent; the sessions
    // in its terminal, in other repositories, must not end with it (nvim is a known host now)
    const home = os.homedir();
    const h = createHarness({
      procs: [
        { pid: 700, name: 'kak', cmd: 'kak', cwd: '/work', etime: '05:00:00' },
        { pid: 701, ppid: 700, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-hub', etime: '05:00:00' },
        // a repository below the target's directory is still another session
        { pid: 702, ppid: 700, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '04:00:00' },
        { pid: 703, ppid: 702, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', etime: '04:00:00' },
        // no working directory: not known to be the same directory either
        { pid: 704, ppid: 700, name: 'codex', cmd: 'codex', etime: '04:00:00' },
        // the same directory: part of the session
        { pid: 705, ppid: 700, name: 'codex', cmd: 'codex exec', cwd: '/work', etime: '04:00:00' },
        // started from the home directory, both of them: home is not a shared repository
        { pid: 800, name: 'kak', cmd: 'kak', cwd: home, etime: '05:00:00' },
        { pid: 801, ppid: 800, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-hub', etime: '05:00:00' },
        { pid: 802, ppid: 800, name: 'claude', cmd: 'claude', cwd: home, etime: '04:00:00' },
        { pid: 803, ppid: 800, name: 'claude', cmd: 'claude', cwd: `${home}/work/other`, etime: '04:00:00' },
        // started from '/', both of them: '/' is not a shared repository either
        { pid: 900, name: 'kak', cmd: 'kak', cwd: '/', etime: '05:00:00' },
        { pid: 901, ppid: 900, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-hub', etime: '05:00:00' },
        { pid: 902, ppid: 900, name: 'claude', cmd: 'claude', cwd: '/', etime: '04:00:00' },
        // nothing known about where either of them works: not known to be the same directory
        { pid: 950, name: 'kak', cmd: 'kak', etime: '05:00:00' },
        { pid: 951, ppid: 950, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-hub', etime: '05:00:00' },
        { pid: 952, ppid: 950, name: 'codex', cmd: 'codex', etime: '04:00:00' },
      ],
    });
    await h.monitor.scan();
    expect(h.session.getKillPlan(700)!.alsoEnds.map((p) => p.pid)).toEqual([705, 701]);
    expect(h.session.getKillPlan(800)!.alsoEnds.map((p) => p.pid)).toEqual([801]);
    expect(h.session.getKillPlan(900)!.alsoEnds.map((p) => p.pid)).toEqual([901]);
    expect(h.session.getKillPlan(950)!.alsoEnds.map((p) => p.pid)).toEqual([951]);
  });

  it('treats the home directory as home also when HOME ends with a slash', async () => {
    // HOME=/Users/x/ made /Users/x look like any other directory: an agent started in the home
    // directory took along the other agents started there (safety review, 21.11.2026)
    const before = process.env.HOME;
    const home = os.homedir().replace(/\/+$/, '');
    process.env.HOME = `${home}/`;
    try {
      const h = createHarness({
        procs: [
          { pid: 800, name: 'kak', cmd: 'kak', cwd: home, etime: '05:00:00' },
          { pid: 801, ppid: 800, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-hub', etime: '05:00:00' },
          { pid: 802, ppid: 800, name: 'claude', cmd: 'claude', cwd: home, etime: '04:00:00' },
        ],
      });
      await h.monitor.scan();
      expect(h.session.getSnapshot().processes.find((p) => p.pid === 800)?.cwd).toBe('~');
      expect(h.session.getKillPlan(800)!.alsoEnds.map((p) => p.pid)).toEqual([801]);
    } finally {
      process.env.HOME = before;
    }
  });

  it('does not end what an agent started in another directory: that is a session of its own', async () => {
    // An agent strayps does not recognize (no MCP server, not in the settings), started by a
    // recognized one in another repository, became its child and would have ended with it (review, 20.11.2026)
    const h = createHarness({
      procs: [
        { pid: 400, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '03-00:00:00' },
        { pid: 401, ppid: 400, name: 'node', cmd: 'node node_modules/.bin/vite', cwd: `${OTHER}/web`, etime: '02:00:00' },
        { pid: 402, ppid: 400, name: 'gemini', cmd: 'gemini', cwd: '/work/third-repo', etime: '02:00:00' },
        { pid: 403, ppid: 402, name: 'node', cmd: 'node node_modules/.bin/next dev', cwd: '/work/third-repo', etime: '02:00:00' },
        // nothing known about where it works: '/' says nothing, so it goes with the session
        { pid: 404, ppid: 400, name: 'Chromium', cmd: 'Chromium --headless', cwd: '/', etime: '02:00:00' },
        // a sibling directory whose name only starts like the session's is another directory
        { pid: 405, ppid: 400, name: 'node', cmd: 'node node_modules/.bin/vite', cwd: `${OTHER}-docs`, etime: '02:00:00' },
      ],
    });
    await h.monitor.scan();
    expect(h.session.getKillPlan(400)!.alsoEnds.map((p) => p.pid).sort()).toEqual([401, 404]);
  });

  it('keeps what an agent in the home directory, / or an unknown directory started in a folder of its own out of the plan', async () => {
    // Home and / say nothing about where an agent's work is, so "inside its directory" meant every
    // folder: an editor taken for an agent took along an unrecognized agent at work in a project
    // (audit S08, maintainer decision 30.11.2026)
    const home = os.homedir();
    const h = createHarness({
      procs: [
        { pid: 600, name: 'claude', cmd: 'claude', cwd: home, etime: '05:00:00' },
        { pid: 601, ppid: 600, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', etime: '05:00:00' },
        // in a folder of its own, below home or elsewhere: a session of its own
        { pid: 602, ppid: 600, name: 'gemini', cmd: 'gemini', cwd: `${home}/work/app`, etime: '04:00:00' },
        { pid: 603, ppid: 600, name: 'node', cmd: 'node node_modules/.bin/vite', cwd: '/srv/app', etime: '04:00:00' },
        // and what that session runs, wherever it works
        { pid: 607, ppid: 602, name: 'node', cmd: 'node server.js', cwd: '/', etime: '04:00:00' },
        // where nothing is known about the work, it goes with the agent
        { pid: 604, ppid: 600, name: 'Chromium', cmd: 'Chromium --headless', cwd: '/', etime: '04:00:00' },
        { pid: 605, ppid: 600, name: 'node', cmd: 'node scratch.js', cwd: home, etime: '04:00:00' },
        { pid: 606, ppid: 600, name: 'node', cmd: 'node worker.js', etime: '04:00:00' },
        { pid: 700, name: 'claude', cmd: 'claude', cwd: '/', etime: '05:00:00' },
        { pid: 701, ppid: 700, name: 'node', cmd: 'node node_modules/.bin/next dev', cwd: '/work/app', etime: '04:00:00' },
        { pid: 702, ppid: 700, name: 'node', cmd: 'node tool.js', cwd: '/', etime: '04:00:00' },
        { pid: 703, ppid: 700, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', cwd: '/srv/mcp', etime: '04:00:00' },
        // nothing known about where the agent works: the same as home or /
        { pid: 800, name: 'claude', cmd: 'claude', etime: '05:00:00' },
        { pid: 801, ppid: 800, name: 'node', cmd: 'node node_modules/.bin/vite', cwd: '/srv/x', etime: '04:00:00' },
        { pid: 802, ppid: 800, name: 'node', cmd: 'node worker.js', etime: '04:00:00' },
      ],
    });
    await h.monitor.scan();
    expect(h.session.getKillPlan(600)!.alsoEnds.map((p) => p.pid).sort()).toEqual([601, 604, 605, 606]);
    expect(h.session.getKillPlan(700)!.alsoEnds.map((p) => p.pid).sort()).toEqual([702, 703]);
    expect(h.session.getKillPlan(800)!.alsoEnds.map((p) => p.pid)).toEqual([802]);
  });

  it('keeps a program out of the plan whose directory lsof could not read, and what runs below it', async () => {
    // While lsof gave no answer every directory was "none", and "none" goes with the agent: a dev
    // server it had started in another repository was in its plan again (safety review, maintainer
    // decision 07.12.2026)
    const h = createHarness({
      procs: [
        { pid: 400, name: 'claude', cmd: 'claude', etime: '03-00:00:00' },
        { pid: 401, ppid: 400, name: 'node', cmd: 'node node_modules/.bin/vite', etime: '02:00:00' },
        // read, with no directory to go by: it goes with the agent, as before
        { pid: 402, ppid: 400, name: 'Chromium', cmd: 'Chromium --headless', etime: '02:00:00' },
      ],
    });
    h.lsofCwds.set(400, OTHER);
    h.lsofCwds.set(401, `${OTHER}/web`);
    await h.monitor.scan();
    h.setLsofAnswers(false);
    h.procs.push(
      { pid: 410, ppid: 400, name: 'node', cmd: 'node node_modules/.bin/next dev', etime: '00:30' },
      { pid: 411, ppid: 410, name: 'node', cmd: 'node worker.js', etime: '00:30' },
      // an MCP server goes with its agent wherever it runs
      { pid: 412, ppid: 400, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-fetch', etime: '00:30' },
    );
    await h.monitor.scan();
    expect(h.session.getKillPlan(400)!.alsoEnds.map((p) => p.pid).sort()).toEqual([401, 402, 412]);

    // read again: the directories decide, as before
    h.setLsofAnswers(true);
    h.lsofCwds.set(410, `${OTHER}/app`);
    h.lsofCwds.set(411, `${OTHER}/app`);
    await h.monitor.scan();
    expect(h.session.getKillPlan(400)!.alsoEnds.map((p) => p.pid).sort()).toEqual([401, 402, 410, 411, 412]);
  });

  it("ends an agent's MCP server with it also when the agent runs below a process that works elsewhere", async () => {
    // The walk up the tree stops at the agent being ended: what lies above it says nothing about its session
    const h = createHarness({
      procs: [
        { pid: 400, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '03-00:00:00' },
        // a script of that session, in a directory of its own, starts a second agent in a third one
        { pid: 410, ppid: 400, name: 'node', cmd: 'node scripts/run-agent.js', cwd: '/work/tools', etime: '02:00:00' },
        { pid: 420, ppid: 410, name: 'claude', cmd: 'claude', cwd: '/work/third-repo', etime: '02:00:00' },
        { pid: 421, ppid: 420, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', etime: '02:00:00' },
      ],
    });
    await h.monitor.scan();
    expect(h.session.getKillPlan(420)!.alsoEnds.map((p) => p.pid)).toEqual([421]);
  });

  it('keeps what a session elsewhere runs through a shell out of the plan, wherever it works', async () => {
    // The walk up the tree stopped at the first process not in the list (a shell, npx): a server
    // that an unrecognized agent in another repository ran through zsh, in '/', ended with this
    // session (external audit, 21.11.2026)
    const h = createHarness({
      procs: [
        { pid: 400, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '03-00:00:00' },
        { pid: 402, ppid: 400, name: 'gemini', cmd: 'gemini', cwd: '/work/third-repo', etime: '02:00:00' },
        { pid: 405, ppid: 402, name: 'zsh', cmd: '/bin/zsh -c node server.js', cwd: '/work/third-repo', etime: '02:00:00' },
        { pid: 406, ppid: 405, name: 'node', cmd: 'node server.js', cwd: '/', etime: '02:00:00' },
        { pid: 407, ppid: 405, name: 'node', cmd: 'node worker.js', etime: '02:00:00' },
        // the same shape under the session's own directory still ends with it
        { pid: 410, ppid: 400, name: 'zsh', cmd: '/bin/zsh -c node x.js', cwd: OTHER, etime: '02:00:00' },
        { pid: 411, ppid: 410, name: 'node', cmd: 'node x.js', cwd: '/', etime: '02:00:00' },
      ],
    });
    await h.monitor.scan();
    expect(h.session.getKillPlan(400)!.alsoEnds.map((p) => p.pid).sort()).toEqual([411]);
  });

  it('ends what an agent started with its session, and names it in the plan, but not the wrappers in between', async () => {
    const h = createHarness({
      procs: [
        { pid: 400, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '03-00:00:00' },
        { pid: 401, ppid: 400, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', etime: '03-00:00:00' },
        { pid: 402, ppid: 400, name: 'zsh', cmd: '/bin/zsh -c npm run dev', cwd: OTHER, etime: '02-00:00:00' },
        { pid: 403, ppid: 402, name: 'node', cmd: 'node node_modules/.bin/vite', cwd: OTHER, rssKb: 80_000, etime: '02-00:00:00' },
        // the user's own dev server in the same repository is not part of the session
        { pid: 500, name: 'zsh', cmd: '-zsh', cwd: OTHER, etime: '03-00:00:00' },
        { pid: 501, ppid: 500, name: 'node', cmd: 'node node_modules/.bin/vite', cwd: OTHER, etime: '02-00:00:00' },
      ],
    });
    await h.monitor.scan();
    const plan = h.session.getKillPlan(400)!;
    expect(plan.alsoEnds.map((p) => [p.pid, p.category]).sort()).toEqual([[401, 'mcp'], [403, 'child']]);

    const shown = plan.alsoEnds.map((p) => ({ pid: p.pid, firstSeenAt: p.firstSeenAt }));
    expect(h.session.killProcess(400, { also: shown })).toMatchObject({ ok: true, notFound: [], leftRunning: [] });
    expect(h.kills.map((k) => k.pid).sort()).toEqual([400, 401, 403]);
  });

  it('ends nothing of a session whose agent is gone or whose PIDs were reused since the question', async () => {
    const h = createHarness({
      procs: [
        { pid: 400, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '03-00:00:00' },
        { pid: 401, ppid: 400, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', etime: '03-00:00:00' },
      ],
    });
    const t0 = Date.now();
    await h.monitor.scan(t0);
    const shown = h.session.getKillPlan(400)!.alsoEnds.map((p) => ({ pid: p.pid, firstSeenAt: p.firstSeenAt }));

    // 401 exits and a different process gets the same PID while the question is open
    h.procs.splice(1, 1);
    await h.monitor.scan(t0 + 2000);
    h.procs.push({ pid: 401, ppid: 400, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-time', etime: '00:01' });
    await h.monitor.scan(t0 + 4000);
    expect(h.session.killProcess(400, { also: shown })).toMatchObject({ ok: true, alsoEnded: [], leftRunning: [401] });
    expect(h.kills.map((k) => k.pid)).toEqual([400]);

    // the agent itself is gone by the time the answer comes
    const g = createHarness({
      procs: [
        { pid: 400, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '03-00:00:00' },
        { pid: 401, ppid: 400, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', etime: '03-00:00:00' },
      ],
    });
    await g.monitor.scan();
    const confirmed = g.session.getKillPlan(400)!.alsoEnds.map((p) => ({ pid: p.pid, firstSeenAt: p.firstSeenAt }));
    g.procs.splice(0, 1);
    g.procs[0].ppid = 1;
    await g.monitor.scan();
    expect(g.session.killProcess(400, { also: confirmed })).toEqual({
      ok: false,
      pid: 400,
      error: 'PID 400 is no longer running, so nothing was ended; the processes it started are listed on their own now',
    });
    expect(g.kills).toEqual([]);
  });

  it('ends nothing when the named PID belongs to a different process than the one shown', async () => {
    const h = createHarness({ procs: [{ pid: 400, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '03-00:00:00' }] });
    const t0 = Date.now();
    await h.monitor.scan(t0);
    const shown = h.session.getKillPlan(400)!.target.firstSeenAt;
    // within one scan interval the PID goes to a new process: it is younger than the old one was
    h.procs[0] = { pid: 400, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '00:01' };
    await h.monitor.scan(t0 + 2000);
    expect(h.session.killProcess(400, { firstSeenAt: shown })).toEqual({
      ok: false,
      pid: 400,
      error: 'PID 400 now belongs to a different process than the one shown, so nothing was ended',
    });
    expect(h.kills).toEqual([]);
  });

  it('ends only the named process when no other PIDs are confirmed', async () => {
    const h = createHarness({
      procs: [
        { pid: 400, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '03-00:00:00', cpuTimeSec: 1.5 },
        { pid: 401, ppid: 400, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', etime: '03-00:00:00' },
      ],
    });
    await h.monitor.scan();
    expect(h.session.killProcess(400)).toEqual({ ok: true, pid: 400 });
    expect(h.kills).toEqual([{ pid: 400, signal: 'SIGTERM' }]);

    // an empty confirmation confirms nothing of the session either
    const g = createHarness({
      procs: [
        { pid: 400, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '03-00:00:00', cpuTimeSec: 1.5 },
        { pid: 401, ppid: 400, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', etime: '03-00:00:00' },
      ],
    });
    await g.monitor.scan();
    expect(g.session.killProcess(400, { also: [] })).toEqual({ ok: true, pid: 400 });
    expect(g.kills).toEqual([{ pid: 400, signal: 'SIGTERM' }]);
  });

  it('names the confirmed processes of a session whose signal could not be delivered', async () => {
    const h = createHarness({
      procs: [
        { pid: 400, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '03-00:00:00' },
        { pid: 401, ppid: 400, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', etime: '03-00:00:00' },
        { pid: 402, ppid: 400, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-time', etime: '03-00:00:00' },
      ],
    });
    await h.monitor.scan();
    const shown = h.session.getKillPlan(400)!.alsoEnds.map((p) => ({ pid: p.pid, firstSeenAt: p.firstSeenAt }));
    // 402 exits before the answer; no scan has seen that
    h.procs.splice(h.procs.findIndex((p) => p.pid === 402), 1);
    expect(h.session.killProcess(400, { also: shown })).toEqual({
      ok: true,
      pid: 400,
      targetSignalled: true,
      alsoEnded: [401],
      leftRunning: [],
      notFound: [],
      failed: [402],
    });
  });

  it('ends the confirmed processes of a session whose agent exited before the answer, and says the agent got nothing', async () => {
    const h = createHarness({
      procs: [
        { pid: 400, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '03-00:00:00' },
        { pid: 401, ppid: 400, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', etime: '03-00:00:00' },
      ],
    });
    await h.monitor.scan();
    const shown = h.session.getKillPlan(400)!.alsoEnds.map((p) => ({ pid: p.pid, firstSeenAt: p.firstSeenAt }));
    // the agent exits, its MCP server keeps running; no scan has seen that
    h.procs.splice(0, 1);
    expect(h.session.killProcess(400, { also: shown })).toEqual({
      ok: true,
      pid: 400,
      targetSignalled: false,
      alsoEnded: [401],
      leftRunning: [],
      notFound: [],
      failed: [],
    });
    expect(h.kills).toEqual([
      { pid: 400, signal: 'SIGTERM' },
      { pid: 401, signal: 'SIGTERM' },
    ]);
  });

  it('logs the processes of a session that were not confirmed as left running', async () => {
    const h = createHarness({
      procs: [
        { pid: 400, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '03-00:00:00' },
        { pid: 401, ppid: 400, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', etime: '03-00:00:00' },
        { pid: 402, ppid: 400, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-time', etime: '03-00:00:00' },
        { pid: 403, ppid: 400, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-fetch', etime: '03-00:00:00' },
      ],
    });
    await h.monitor.scan();
    const first = h.session.getKillPlan(400)!.alsoEnds.find((p) => p.pid === 401)!;
    expect(h.session.killProcess(400, { also: [{ pid: 401, firstSeenAt: first.firstSeenAt }] })).toMatchObject({
      ok: true,
      alsoEnded: [401],
      leftRunning: [402, 403],
    });
    expect(h.kills.map((k) => k.pid)).toEqual([400, 401]);
    expect(h.session.getSnapshot().events[0]).toMatchObject({
      type: 'process-alert',
      severity: 'warn',
      message: 'PID 402, 403 belong to the session of PID 400 but were not in the confirmation, so they keep running',
    });
  });

  it('refuses to end anything while the last scan failed, and says why; ends again once a scan succeeds', async () => {
    // A PID reused since the last good scan cannot be told apart while ps cannot run (safety
    // review, maintainer decision 30.11.2026)
    const h = createHarness({
      procs: [
        { pid: 300, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '01:00:00' },
        { pid: 301, ppid: 300, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', etime: '01:00:00' },
      ],
    });
    await h.monitor.scan();
    const also = h.session.getKillPlan(300)!.alsoEnds.map((p) => ({ pid: p.pid, firstSeenAt: p.firstSeenAt }));
    h.setTableReadable(false);
    await h.monitor.scan();
    expect(h.session.getKillPlan(300)?.listOutdated).toBe(true);
    const error = 'The process table cannot be read now: nothing is ended until a scan succeeds.';
    expect(h.session.killProcess(300, { also })).toEqual({ ok: false, pid: 300, error });
    expect(h.session.killProcess(301)).toEqual({ ok: false, pid: 301, error });
    expect(h.kills).toEqual([]);

    h.setTableReadable(true);
    await h.monitor.scan();
    expect(h.session.getKillPlan(300)?.listOutdated).toBe(false);
    expect(h.session.killProcess(301)).toEqual({ ok: true, pid: 301 });
  });

  it("never ends a helper program of strayps' own scan, even under a PID the list shows", async () => {
    // The listed agent ended and its PID went to a ps strayps runs now: where ps gave no age to tell,
    // kill sent that ps SIGTERM (safety review N8, maintainer decision 07.12.2026)
    const h = createHarness({
      procs: [{ pid: 300, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '01:00:00' }],
    });
    await h.monitor.scan();
    h.scanHelpers.add(300);
    expect(h.session.killProcess(300)).toEqual({
      ok: false,
      pid: 300,
      error: 'Nothing was sent: the process is gone, its PID belongs to another process now, or the signal was not permitted',
    });
    expect(h.kills).toEqual([]);
    h.scanHelpers.delete(300);
    expect(h.session.killProcess(300)).toEqual({ ok: true, pid: 300 });
  });

  it('counts a ps that hangs as a table not read: the list stays, and nothing is ended until a scan succeeds', async () => {
    // Without a timeout, a hanging ps kept the scan from ever ending, and kill went on from a list
    // that did not count as outdated (audit 5.10, 30.11.2026)
    const h = createHarness();
    const ps = makeFakePs();
    ps.setTable(
      [
        '  PID  PPID  PGID    RSS %CPU %MEM ELAPSED      TIME ARGS',
        '  300     1   300 150000  0.0  0.1 01:00:00   0:01.00 claude',
        '  301   300   300  30000  0.0  0.1 01:00:00   0:00.10 node /x/node_modules/.bin/mcp-server-git',
        '999999     1 999999 50000  0.0  0.1   00:10   0:00.50 node strayps',
        '',
      ].join('\n'),
      ['  PID COMM', '  300 claude', '  301 node', '999999 node', ''].join('\n'),
    );
    const kills: Array<{ pid: number; signal: NodeJS.Signals | undefined }> = [];
    let timeoutMs = 5000;
    const monitor = new ProcessMonitor({
      rootDir: h.dir,
      selfPid: 999_999,
      processLister: () => readProcessTable(processTableSources(ps.bin, timeoutMs), 999_999),
      processKiller: (pid, signal) => {
        kills.push({ pid, signal });
        return true;
      },
    });
    const session = new MonitorSession({ rootDir: h.dir, configManager: h.configManager, processMonitor: monitor });
    await monitor.scan();
    expect(session.getKillPlan(300)?.listOutdated).toBe(false);

    ps.setMode('hangs');
    timeoutMs = 500;
    await monitor.scan();
    expect(session.getSnapshot().events[0].message).toBe(
      'Process scan failed: process table could not be read (ps: timed out after 0.5 s)',
    );
    expect(session.getSnapshot().processes.map((p) => p.pid).sort()).toEqual([300, 301]);
    expect(session.getKillPlan(300)?.listOutdated).toBe(true);
    const error = 'The process table cannot be read now: nothing is ended until a scan succeeds.';
    expect(session.killProcess(301)).toEqual({ ok: false, pid: 301, error });
    expect(kills).toEqual([]);

    ps.setMode('answers');
    timeoutMs = 5000;
    await monitor.scan();
    expect(session.getKillPlan(300)?.listOutdated).toBe(false);
  });

  it('says why nothing was sent when ps cannot check the PID at the moment of the kill', async () => {
    const h = createHarness({
      procs: [
        { pid: 300, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '01:00:00' },
        { pid: 400, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '01:00:00' },
        { pid: 401, ppid: 400, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', etime: '01:00:00' },
      ],
    });
    const monitor = new ProcessMonitor({
      rootDir: h.dir,
      selfPid: 999_999,
      processLister: async () => h.procs.map((p) => ({ ...p })),
      processKiller: (pid, signal) => {
        h.kills.push({ pid, signal });
        return true;
      },
      processAlive: () => true,
      processAge: () => {
        throw Object.assign(new Error('spawnSync /bin/ps EAGAIN'), { code: 'EAGAIN' });
      },
    });
    const session = new MonitorSession({ rootDir: h.dir, configManager: h.configManager, processMonitor: monitor });
    await monitor.scan();
    const error = 'The process table cannot be read now: nothing is ended until a scan succeeds.';
    // an agent with the session it started, as confirmed
    const also = session.getKillPlan(400)!.alsoEnds.map((p) => ({ pid: p.pid, firstSeenAt: p.firstSeenAt }));
    expect(also.map((c) => c.pid)).toEqual([401]);
    expect(session.killProcess(400, { also })).toEqual({ ok: false, pid: 400, error });
    // one process; refused before ps is asked again, until a scan succeeds
    expect(session.killProcess(300)).toEqual({ ok: false, pid: 300, error });
    expect(h.kills).toEqual([]);
    session.dispose();
  });

  it('says which processes of a confirmed session it left running when ps stopped answering half-way', async () => {
    const h = createHarness({
      procs: [
        { pid: 400, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '01:00:00' },
        { pid: 401, ppid: 400, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', etime: '01:00:00' },
      ],
    });
    let reads = 0;
    const monitor = new ProcessMonitor({
      rootDir: h.dir,
      selfPid: 999_999,
      processLister: async () => h.procs.map((p) => ({ ...p })),
      processKiller: (pid, signal) => {
        h.kills.push({ pid, signal });
        return true;
      },
      processAlive: () => true,
      // the agent's age is read, then ps stops answering
      processAge: () => {
        if (reads++ > 0) throw Object.assign(new Error('spawnSync /bin/ps EAGAIN'), { code: 'EAGAIN' });
        return 3600;
      },
    });
    const session = new MonitorSession({ rootDir: h.dir, configManager: h.configManager, processMonitor: monitor });
    await monitor.scan();
    const also = session.getKillPlan(400)!.alsoEnds.map((p) => ({ pid: p.pid, firstSeenAt: p.firstSeenAt }));
    expect(runCommand(session, parseCommand('kill 400')).confirm?.run()).toEqual({
      message:
        'Sent SIGTERM to PID 400 and the 0 processes it started; PID 401: nothing sent, the process table cannot be read now (end it again once a scan succeeds)',
      level: 'warn',
    });
    expect(also.map((c) => c.pid)).toEqual([401]);
    expect(h.kills).toEqual([{ pid: 400, signal: 'SIGTERM' }]);
    session.dispose();
  });

  it('logs a process it continued because pause had stopped it under a PID that passed to it', async () => {
    const h = createHarness({
      procs: [
        { pid: 100, name: 'claude', cmd: 'claude', cwd: '<repo>', cpu: 1, etime: '10:00' },
        { pid: 105, ppid: 100, name: 'bash', cmd: 'bash -c make', cwd: '<repo>', etime: '10:00' },
      ],
    });
    for (const p of h.procs) p.cwd = h.dir;
    await h.monitor.scan();
    const shown = h.session.getPauseTargets();
    // 105 ended and another program got its PID before the answer; ps gave no age to check it
    Object.assign(h.procs[1], { ppid: 1, name: 'cupsd', cmd: '/usr/sbin/cupsd --token=s3cr3t', etime: '00:01' });
    expect(h.session.pause(shown).pids).toEqual([100, 105]);
    await h.monitor.scan();
    expect(h.kills.filter((k) => k.pid === 105).map((k) => k.signal)).toEqual(['SIGSTOP', 'SIGCONT']);
    expect(h.session.getSnapshot().events[0]).toMatchObject({
      type: 'process-resumed',
      severity: 'warn',
      message:
        'Continued PID 105 (cupsd): pause had stopped it, but by then the PID named another process than the one shown (its age could not be read before the hold)',
    });
    h.session.resume();
    h.session.dispose();
  });

  it('logs that it sent no SIGKILL when the table could not be read at the end of the grace period', async () => {
    vi.useFakeTimers();
    const h = createHarness({ procs: [{ pid: 300, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '01:00:00' }] });
    h.stubborn.add(300);
    await h.monitor.scan();
    expect(h.session.killProcess(300)).toEqual({ ok: true, pid: 300 });
    h.setTableReadable(false);
    await h.monitor.scan();
    await vi.advanceTimersByTimeAsync(3_100);
    expect(h.kills.map((k) => k.signal)).toEqual(['SIGTERM']);
    expect(h.session.getSnapshot().events[0]).toMatchObject({
      type: 'process-alert',
      severity: 'warn',
      message: 'PID 300 (claude) did not exit after SIGTERM; no SIGKILL, because the process table could not be read to check its PID',
    });
  });

  it('logs each signal it sent with the PID and command, and an escalation as such', async () => {
    vi.useFakeTimers();
    const h = createHarness({ procs: [{ pid: 300, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '01:00:00' }] });
    // it ignores SIGTERM
    h.stubborn.add(300);
    await h.monitor.scan();
    expect(h.session.killProcess(300)).toEqual({ ok: true, pid: 300 });
    expect(h.session.getSnapshot().events[0]).toMatchObject({
      type: 'process-killed',
      severity: 'warn',
      message: 'Sent SIGTERM to PID 300 (claude)',
    });

    await vi.advanceTimersByTimeAsync(3_100);
    expect(h.kills.map((k) => k.signal)).toEqual(['SIGTERM', 'SIGKILL']);
    expect(h.session.getSnapshot().events[0]).toMatchObject({
      type: 'process-killed',
      severity: 'warn',
      message: 'PID 300 (claude) did not exit after SIGTERM — sent SIGKILL',
    });
  });

  it('reports stale and frozen processes, but never terminates one because of its status', async () => {
    const h = createHarness({
      procs: [
        { pid: 100, name: 'claude', cmd: 'claude', cwd: '<repo>', cpu: 2, etime: '08:00:00' },
        { pid: 300, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '03-00:00:00', cpuTimeSec: 1.5 },
        { pid: 301, ppid: 1, pgid: 290, name: 'node', cmd: 'node some-mcp-server', cpu: 0, etime: '01:00:00' },
      ],
    });
    h.procs[0].cwd = h.dir;
    await h.monitor.scan();

    const byPid = new Map(h.session.getSnapshot().processes.map((p) => [p.pid, p]));
    expect(byPid.get(300)?.status).toBe('STALE');
    expect(byPid.get(301)?.status).toBe('FROZEN');
    // no bulk cleanup: a stale verdict has been wrong about sessions still in use
    expect('killStale' in h.session).toBe(false);
    expect(h.session.getPauseTargets().map((p) => p.pid)).toEqual([100]);
    expect(h.kills).toEqual([]);
  });

  it('never ends an agent that strayps runs under, directly or further up; what it started can still be ended one by one', async () => {
    // pause has never held these; kill ended them on a yes, and with them the session strayps
    // runs in, e.g. when an agent ran strayps as a tool (maintainer decision, 29.11.2026)
    const h = createHarness({
      selfPid: 520,
      procs: [
        { pid: 400, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '03:00:00' },
        { pid: 500, ppid: 400, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '02:00:00' },
        { pid: 501, ppid: 500, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', etime: '02:00:00' },
        { pid: 515, ppid: 500, name: 'zsh', cmd: 'zsh -c strayps', etime: '00:10' },
        { pid: 520, ppid: 515, name: 'node', cmd: 'node /x/strayps/dist/cli.js', etime: '00:10' },
        { pid: 600, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '02:00:00' },
      ],
    });
    await h.monitor.scan();
    expect(h.session.getSnapshot().processes.map((p) => p.pid).sort()).toEqual([400, 500, 501, 600]);

    for (const pid of [500, 400]) {
      expect(h.session.getKillPlan(pid)?.startedStrayps, String(pid)).toBe(true);
      const shown = h.session.getSnapshot().processes.find((p) => p.pid === pid)!;
      const also = h.session.getKillPlan(pid)!.alsoEnds.map((p) => ({ pid: p.pid, firstSeenAt: p.firstSeenAt }));
      expect(h.session.killProcess(pid, { firstSeenAt: shown.firstSeenAt, also })).toEqual({
        ok: false,
        pid,
        error: `PID ${pid} started this strayps, so strayps does not end it. Run strayps from a terminal of its own to end it.`,
      });
      // below the session: the monitor refuses it too
      expect(h.monitor.killProcess(pid)).toBe(false);
    }
    expect(h.kills).toEqual([]);

    // another session, and a process the agent started, can still be ended
    expect(h.session.getKillPlan(600)?.startedStrayps).toBe(false);
    expect(h.session.killProcess(501)).toEqual({ ok: true, pid: 501 });
    expect(h.session.killProcess(600)).toEqual({ ok: true, pid: 600 });
    expect(h.kills).toEqual([
      { pid: 501, signal: 'SIGTERM' },
      { pid: 600, signal: 'SIGTERM' },
    ]);
  });

  it('without a current repository, pause holds nothing and says why, and the snapshot names no repository', async () => {
    const h = createHarness({
      noRepository: true,
      procs: [
        { pid: 100, name: 'claude', cmd: 'claude', cpu: 5, etime: '10:00' },
        { pid: 101, ppid: 100, name: 'node', cmd: 'node some-mcp-server', cwd: '/', cpu: 0, etime: '10:00' },
      ],
    });
    h.procs[0].cwd = h.dir;
    await h.monitor.scan();

    expect(h.session.getSnapshot().rootDir).toBeNull();
    expect(h.session.hasRepository()).toBe(false);
    expect(h.session.getPauseTargets()).toEqual([]);
    expect(h.session.pause()).toEqual({ pids: [], noRepository: true });
    expect(h.kills).toEqual([]);
    expect(h.session.getSnapshot().events.filter((e) => e.type === 'process-paused')).toEqual([]);
    // kill works as anywhere else, after its question in the front ends
    expect(h.session.killProcess(101)).toEqual({ ok: true, pid: 101 });

    // the session refuses on its own, whatever its monitor would offer
    const withRepo = createHarness({ procs: [{ pid: 300, name: 'claude', cmd: 'claude', cpu: 5, etime: '10:00' }] });
    withRepo.procs[0].cwd = withRepo.dir;
    await withRepo.monitor.scan();
    expect(withRepo.monitor.getPauseTargets().map((t) => t.pid)).toEqual([300]);
    const machineWide = new MonitorSession({
      rootDir: null,
      configManager: withRepo.configManager,
      processMonitor: withRepo.monitor,
    });
    expect(machineWide.getPauseTargets()).toEqual([]);
    expect(machineWide.pause()).toEqual({ pids: [], noRepository: true });
    expect(withRepo.kills).toEqual([]);
  });

  it('pause holds the agents of the current repository and logs it; resume continues them', async () => {
    const h = createHarness({
      procs: [
        { pid: 100, name: 'claude', cmd: 'claude', cpu: 5, etime: '10:00' },
        { pid: 101, ppid: 100, name: 'node', cmd: 'node some-mcp-server', cwd: '/', cpu: 0, etime: '10:00' },
        { pid: 300, name: 'claude', cmd: 'claude', cwd: OTHER, cpu: 9, etime: '03-00:00:00' },
      ],
    });
    h.procs[0].cwd = h.dir;
    await h.monitor.scan();

    expect(h.session.getPauseTargets().map((p) => p.pid).sort()).toEqual([100, 101]);
    expect(h.session.pause().pids.sort()).toEqual([100, 101]);
    expect(h.kills.map((k) => k.signal)).toEqual(['SIGSTOP', 'SIGSTOP']);
    // nothing leaves the list
    expect(h.session.getSnapshot().processes.filter((p) => p.paused).map((p) => p.pid).sort()).toEqual([100, 101]);
    expect(h.session.getSnapshot().events[0]).toMatchObject({ type: 'process-paused', severity: 'warn' });

    expect(h.session.resume().pids.sort()).toEqual([100, 101]);
    expect(h.kills.slice(2).map((k) => k.signal)).toEqual(['SIGCONT', 'SIGCONT']);
    expect(h.session.getSnapshot().events[0].type).toBe('process-resumed');
    expect(h.session.resume().pids).toEqual([]);
  });

  it('logs pause and resume with how many processes and which PIDs, and nothing when nothing changed', async () => {
    const h = createHarness({
      procs: [
        { pid: 100, name: 'claude', cmd: 'claude', cpu: 5, etime: '10:00' },
        { pid: 101, ppid: 100, name: 'node', cmd: 'node some-mcp-server', cwd: '/', etime: '10:00' },
      ],
    });
    h.procs[0].cwd = h.dir;
    await h.monitor.scan();
    const logged = () => h.session.getSnapshot().events.filter((e) => e.type === 'process-paused' || e.type === 'process-resumed');

    expect(h.session.pause().pids).toEqual([100, 101]);
    expect(logged()).toEqual([
      expect.objectContaining({
        type: 'process-paused',
        severity: 'warn',
        message: "Paused 2 processes of this repository's agents (PID 100, 101); resume continues them",
      }),
    ]);
    // nothing more to hold, nothing to continue: nothing to log
    expect(h.session.pause().pids).toEqual([]);
    expect(h.session.resume().pids).toEqual([100, 101]);
    expect(h.session.resume().pids).toEqual([]);
    expect(logged()).toHaveLength(2);
    expect(logged()[0]).toMatchObject({ type: 'process-resumed', severity: 'info', message: 'Resumed 2 processes (PID 100, 101)' });

    expect(h.session.pause(h.session.getPauseTargets().filter((t) => t.pid === 101)).pids).toEqual([101]);
    expect(logged()[0].message).toBe("Paused 1 process of this repository's agents (PID 101); resume continues them");
    h.session.resume();
    expect(logged()[0].message).toBe('Resumed 1 process (PID 101)');
  });

  it('shows in the question exactly what pause then holds, the shell around a tool call included', async () => {
    const h = createHarness({
      procs: [
        { pid: 100, name: 'claude', cmd: 'claude', cpu: 5, etime: '10:00' },
        { pid: 105, ppid: 100, name: 'bash', cmd: 'bash -c make', etime: '00:01' },
      ],
    });
    h.procs[0].cwd = h.dir;
    h.procs[1].cwd = h.dir;
    await h.monitor.scan();
    const asked = h.session.getPauseTargets();
    expect(asked.map((t) => [t.pid, t.listed])).toEqual([
      [100, true],
      [105, false],
    ]);
    expect(h.session.pause(asked)).toEqual({ pids: [100, 105], gone: [], notAsked: [], alsoHeld: [], belowEnding: [], notHeld: [] });
    expect(h.kills.map((k) => `${k.pid}:${k.signal}`)).toEqual(['100:SIGSTOP', '105:SIGSTOP']);
    h.session.resume();
  });

  it('refreshes the front ends after resume also when nothing held could be continued', async () => {
    vi.useFakeTimers();
    const h = createHarness({
      procs: [
        { pid: 100, name: 'claude', cmd: 'claude', cpu: 5, etime: '10:00' },
        { pid: 101, ppid: 100, name: 'node', cmd: 'node some-mcp-server', cwd: '/', etime: '10:00' },
      ],
    });
    h.procs[0].cwd = h.dir;
    await h.monitor.scan();
    h.session.pause();
    await vi.advanceTimersByTimeAsync(100);
    const updates: StatusSnapshot[] = [];
    h.session.on('update', (snapshot: StatusSnapshot) => updates.push(snapshot));

    // both end from outside while held; no scan has seen that
    h.procs.splice(0, 2);
    expect(h.session.resume().pids).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    expect(updates).toHaveLength(1);
    expect(updates[0].processes.filter((p) => p.paused)).toEqual([]);
  });

  it('pause holds what the question showed and what those agents started since, never a new agent or a PID that names an unrelated process now', async () => {
    // pause asked about one list and, on yes, held whatever the list was by then (external audit,
    // 21.11.2026); what a confirmed agent starts while the question is open is held with it
    // (maintainer decision, 22.11.2026)
    const h = createHarness({
      procs: [
        { pid: 100, name: 'claude', cmd: 'claude', cpu: 5, etime: '10:00' },
        { pid: 101, ppid: 100, name: 'node', cmd: 'node some-mcp-server', cwd: '/', etime: '10:00' },
      ],
    });
    h.procs[0].cwd = h.dir;
    await h.monitor.scan();
    const asked = h.session.getPauseTargets();
    expect(asked.map((p) => p.pid).sort()).toEqual([100, 101]);

    // while the person reads the question: the agent starts a tool call, the MCP server ends and
    // its PID goes to an unrelated process, and a second agent starts in the repository
    h.procs.push({ pid: 102, ppid: 100, name: 'bash', cmd: 'bash -c ./deploy.sh', cwd: h.dir, etime: '00:01' });
    h.procs[1] = { pid: 101, ppid: 1, name: 'node', cmd: 'node other.js', etime: '00:01' };
    h.procs.push({ pid: 103, ppid: 1, name: 'codex', cmd: 'codex', cwd: h.dir, etime: '00:01' });
    await h.monitor.scan();

    const result = h.session.pause(asked);
    expect(result).toEqual({ pids: [100, 102], gone: [101], notAsked: [103], alsoHeld: [102], belowEnding: [], notHeld: [] });
    expect(h.kills).toEqual([
      { pid: 100, signal: 'SIGSTOP' },
      { pid: 102, signal: 'SIGSTOP' },
    ]);
    h.session.resume();
  });

  it('pause holds a newer process of a confirmed agent under a PID it showed as what it is: started since', async () => {
    const h = createHarness({
      procs: [
        { pid: 100, name: 'claude', cmd: 'claude', cpu: 5, etime: '10:00' },
        { pid: 101, ppid: 100, name: 'node', cmd: 'node some-mcp-server', cwd: '/', etime: '10:00' },
      ],
    });
    h.procs[0].cwd = h.dir;
    const t0 = Date.now();
    await h.monitor.scan(t0);
    const asked = h.session.getPauseTargets();
    // the MCP server ends, and its PID goes to a new MCP server of the same agent: not the process
    // the person was shown, but one the confirmed agent started
    h.procs[1] = { pid: 101, ppid: 100, name: 'node', cmd: 'node other-mcp-server', cwd: '/', etime: '00:06' };
    await h.monitor.scan(t0 + 2_000);
    expect(h.session.getPauseTargets().map((t) => t.pid).sort()).toEqual([100, 101]);

    const result = h.session.pause(asked);
    expect(result).toEqual({ pids: [100, 101], gone: [], notAsked: [], alsoHeld: [101], belowEnding: [], notHeld: [] });
    h.session.resume();
  });

  it('pause never holds a helper program of a scan (ps, lsof, footprint) under a PID the question showed', async () => {
    // A helper can get the PID of a process that has ended since the last list. Without an age
    // from ps, pause stopped it, and the scan waited for it until resume or exit (safety review of
    // H1, 06.12.2026)
    const h = createHarness({
      procs: [
        { pid: 100, name: 'claude', cmd: 'claude', cpu: 5, etime: '10:00' },
        { pid: 101, ppid: 100, name: 'node', cmd: 'node some-mcp-server', cwd: '/', etime: '10:00' },
      ],
    });
    h.procs[0].cwd = h.dir;
    await h.monitor.scan();
    const asked = h.session.getPauseTargets();
    expect(asked.map((t) => t.pid).sort()).toEqual([100, 101]);
    // 101 has ended, and the ps of the scan running now got its PID
    h.procs[1] = { pid: 101, ppid: 999_999, name: '/bin/ps', cmd: '/bin/ps -A -ww -o pid,comm', etime: '00:00' };
    h.scanHelpers.add(101);

    expect(h.session.pause(asked)).toEqual({
      pids: [100],
      gone: [],
      notAsked: [],
      alsoHeld: [],
      belowEnding: [],
      notHeld: [101],
    });
    expect(h.kills).toEqual([{ pid: 100, signal: 'SIGSTOP' }]);
    h.session.resume();
  });

  it('pause never holds a helper program of a scan that it finds below a held agent in the last scan', async () => {
    const h = createHarness({ procs: [{ pid: 100, name: 'claude', cmd: 'claude', cpu: 5, etime: '10:00' }] });
    h.procs[0].cwd = h.dir;
    await h.monitor.scan();
    const asked = h.session.getPauseTargets();
    // while the person reads the question, the agent starts a tool call, and the next scan sees it
    h.procs.push({ pid: 105, ppid: 100, name: 'sh', cmd: 'sh -c npm test', etime: '00:01' });
    await h.monitor.scan();
    // the call ends, a helper of the scan running now gets its PID, and pause cannot read the table
    // again: it goes by the last scan, where 105 is still the tool call
    h.procs[1] = { pid: 105, ppid: 999_999, name: '/usr/sbin/lsof', cmd: '/usr/sbin/lsof -a -d cwd -p 100 -Fn', etime: '00:00' };
    h.scanHelpers.add(105);
    h.setTreeReadable(false);

    expect(h.session.pause(asked)).toEqual({
      pids: [100],
      gone: [],
      notAsked: [],
      alsoHeld: [],
      belowEnding: [],
      notHeld: [105],
    });
    expect(h.kills).toEqual([{ pid: 100, signal: 'SIGSTOP' }]);
    h.session.resume();
  });

  it('pause names a PID that names another process now as gone, also when that process refuses to be held', async () => {
    // it was in both lists, "had exited or is another process now" and "could not be held"
    // (safety review, 30.11.2026)
    const h = createHarness({
      procs: [
        { pid: 100, name: 'claude', cmd: 'claude', cpu: 5, etime: '10:00' },
        { pid: 101, ppid: 100, name: 'node', cmd: 'node some-mcp-server', cwd: '/', etime: '10:00' },
      ],
    });
    h.procs[0].cwd = h.dir;
    const t0 = Date.now();
    await h.monitor.scan(t0);
    const asked = h.session.getPauseTargets();
    h.procs[1] = { pid: 101, ppid: 100, name: 'node', cmd: 'node other-mcp-server', cwd: '/', etime: '00:06' };
    await h.monitor.scan(t0 + 2_000);
    h.refused.add(101);

    const result = h.session.pause(asked);
    expect(result).toMatchObject({ pids: [100], gone: [101], alsoHeld: [], notHeld: [] });
    h.session.resume();
  });

  it('pause leaves what runs below a process being ended to it, and says which', async () => {
    const h = createHarness({
      procs: [
        { pid: 100, name: 'claude', cmd: 'claude', cpu: 5, etime: '10:00' },
        { pid: 102, ppid: 100, name: 'node', cmd: 'node node_modules/.bin/vite', etime: '02:00' },
        { pid: 103, ppid: 102, name: 'node', cmd: 'node vite-worker.js', etime: '02:00' },
      ],
    });
    h.procs[0].cwd = h.dir;
    // it takes its time to exit after SIGTERM
    h.stubborn.add(102);
    await h.monitor.scan();
    expect(h.session.killProcess(102)).toMatchObject({ ok: true });
    await h.monitor.scan();

    const result = h.session.pause(h.session.getPauseTargets());
    expect(result).toEqual({ pids: [100], gone: [], notAsked: [], alsoHeld: [], belowEnding: [103], notHeld: [] });
    expect(h.kills).toEqual([
      { pid: 102, signal: 'SIGTERM' },
      { pid: 100, signal: 'SIGSTOP' },
    ]);
    h.session.resume();
  });

  it('pause holds what was shown while a scan is running, and when the ages do not move', async () => {
    // A scan in flight had moved the clock the start times were computed with, but not the list,
    // and the demo's ages never move: the brake held nothing (safety review, 21.11.2026)
    const h = createHarness({
      procs: [
        { pid: 100, name: 'claude', cmd: 'claude', cpu: 5, etime: '10:00' },
        { pid: 101, ppid: 100, name: 'node', cmd: 'node some-mcp-server', cwd: '/', etime: '10:00' },
      ],
    });
    h.procs[0].cwd = h.dir;
    vi.useFakeTimers();
    await h.monitor.scan(Date.now());
    const asked = h.session.getPauseTargets();
    // the clocks move on, the ages in the table stay where they were
    vi.advanceTimersByTime(4_000);
    await h.monitor.scan(Date.now());
    vi.advanceTimersByTime(2_000);
    const inFlight = h.monitor.scan(Date.now());
    const result = h.session.pause(asked);
    await inFlight;
    expect(result.pids.sort()).toEqual([100, 101]);
    expect(result.gone).toEqual([]);
    expect(result.notAsked).toEqual([]);
    h.session.resume();
  });

  it('coalesces a burst of changes into a few updates', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const updates: StatusSnapshot[] = [];
    const events: string[] = [];
    h.session.on('update', (snapshot: StatusSnapshot) => updates.push(snapshot));
    h.session.on('event', (event: { type: string }) => events.push(event.type));

    for (let i = 0; i < 300; i++) h.session.addEvent({ type: 'process-alert', message: `alert ${i}`, severity: 'warn' });
    expect(events).toHaveLength(300);
    expect(updates).toHaveLength(0);

    // one update per 80 ms at most, with the state at its end
    await vi.advanceTimersByTimeAsync(79);
    expect(updates).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(updates).toHaveLength(1);
    expect(updates[0].events[0].message).toBe('alert 299');

    await vi.advanceTimersByTimeAsync(1000);
    expect(updates).toHaveLength(1);

    // the next change after a quiet spell gets an update of its own
    h.session.addEvent({ type: 'process-alert', message: 'later', severity: 'warn' });
    await vi.advanceTimersByTimeAsync(80);
    expect(updates).toHaveLength(2);
    expect(updates[1].events[0].message).toBe('later');
  });

  it('keeps the newest 80 entries in the snapshot and counts every entry', () => {
    const h = createHarness();
    for (let i = 0; i < 300; i++) h.session.addEvent({ type: 'process-alert', message: `alert ${i}`, severity: 'warn' });
    const { events } = h.session.getSnapshot();
    expect(events).toHaveLength(80);
    expect(events[0].message).toBe('alert 299');
    expect(events[79].message).toBe('alert 220');
    expect(h.session.getCounters()).toEqual({ 'process-alert': 300 });
  });

  it('reports a failing process scan once, not every two seconds', async () => {
    let fail = true;
    const h = createHarness();
    const failing = new (await import('../src/core/process-monitor.js')).ProcessMonitor({
      rootDir: h.dir,
      selfPid: 999_999,
      processLister: async () => {
        if (fail) throw new Error('ps exploded');
        return [];
      },
    });
    const { MonitorSession } = await import('../src/core/session.js');
    const session = new MonitorSession({
      rootDir: h.dir,
      configManager: h.configManager,
      processMonitor: failing,
    });

    await failing.scan();
    await failing.scan();
    await failing.scan();
    const errors = () => session.getSnapshot().events.filter((e) => e.type === 'scan-error');
    expect(errors()).toHaveLength(1);
    expect(errors()[0].message).toContain('ps exploded');

    fail = false;
    await failing.scan();
    fail = true;
    await failing.scan();
    expect(errors()).toHaveLength(2);
  });

  it('warns once while lsof gives no answer, and again after it has answered in between', async () => {
    const h = createHarness({ procs: [{ pid: 400, name: 'claude', cmd: 'claude', etime: '03-00:00:00' }] });
    h.lsofCwds.set(400, OTHER);
    await h.monitor.scan();
    h.setLsofAnswers(false);
    await h.monitor.scan();
    await h.monitor.scan();
    const warnings = () => h.session.getSnapshot().events.filter((e) => e.type === 'cwd-error');
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toMatchObject({
      severity: 'warn',
      message:
        'Working directories could not be read (lsof: timed out after 1.5 s): processes listed before keep the one read last; a program an agent started since then, other than an MCP server, is not ended with that agent',
    });

    h.setLsofAnswers(true);
    await h.monitor.scan();
    h.setLsofAnswers(false);
    await h.monitor.scan();
    expect(warnings()).toHaveLength(2);
  });

  it('stops listening after dispose', () => {
    const h = createHarness();
    const onEvent = vi.fn();
    h.session.on('event', onEvent);
    h.session.dispose();

    h.monitor.emit('process-frozen', { pid: 1, status: 'FROZEN', cmd: 'x', memoryMb: 0, reason: 'r' });
    expect(onEvent).not.toHaveBeenCalled();
    expect(h.monitor.listenerCount('scan-complete')).toBe(0);
  });

  it('E2: offers neither kill plan nor pause targets for vim on mcp-ideas.md inside GNU screen', async () => {
    const h = createHarness({
      procs: [
        { pid: 200, ppid: 1, pgid: 200, name: 'SCREEN', cmd: 'SCREEN -S work', cwd: '/work/current-repo', etime: '03:00:00' },
        { pid: 201, ppid: 200, pgid: 201, name: '-zsh', cmd: '-zsh', cwd: '/work/current-repo', etime: '03:00:00' },
        { pid: 202, ppid: 201, pgid: 202, name: 'vim', cmd: 'vim ~/notes/mcp-ideas.md', cwd: '/work/current-repo', etime: '01:00:00' },
      ],
    });
    await h.monitor.scan();
    expect(h.session.getKillPlan(200)).toBeNull();
    expect(h.session.getKillPlan(202)).toBeNull();
    expect(h.session.getPauseTargets()).toEqual([]);
  });

  it('lists unlisted wrappers in KillPlan for transparency, deduplicates shared ones, excludes elsewhere-shared ones, and NEVER signals them', async () => {
    const h = createHarness({
      procs: [
        { pid: 400, name: 'claude', cmd: 'claude', cwd: OTHER, rssKb: 128_000, etime: '03-00:00:00' },
        // Package-launcher wrappers under the agent
        { pid: 410, ppid: 400, name: 'npm', cmd: 'npm exec dataforseo-mcp-server@latest', rssKb: 45_000, etime: '03-00:00:00' },
        { pid: 411, ppid: 410, name: 'node', cmd: 'node /x/node_modules/.bin/dataforseo-mcp-server', rssKb: 25_000, etime: '03-00:00:00' },
        { pid: 420, ppid: 400, name: 'uv', cmd: 'uv tool run mcp-server-fetch', rssKb: 40_000, etime: '03-00:00:00' },
        { pid: 421, ppid: 420, name: 'python3', cmd: 'python3 /x/bin/mcp-server-fetch', rssKb: 20_000, etime: '03-00:00:00' },
        // One intermediate shell shared by two children that BOTH belong to the plan -> listed ONCE
        { pid: 430, ppid: 400, name: 'sh', cmd: 'sh -c "mcp-a & mcp-b"', rssKb: 6_000, etime: '02-00:00:00' },
        { pid: 431, ppid: 430, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-a', rssKb: 15_000, etime: '02-00:00:00' },
        { pid: 432, ppid: 430, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-b', rssKb: 15_000, etime: '02-00:00:00' },
        // Intermediate shell shared by a plan child AND an excluded elsewhere child -> excluded from plan.wrappers
        { pid: 440, ppid: 400, name: 'zsh', cmd: '/bin/zsh -c "vite & gemini"', cwd: OTHER, rssKb: 8_000, etime: '02-00:00:00' },
        { pid: 441, ppid: 440, name: 'node', cmd: 'node node_modules/.bin/vite', cwd: OTHER, rssKb: 60_000, etime: '02-00:00:00' },
        { pid: 442, ppid: 440, name: 'gemini', cmd: 'gemini', cwd: '/work/third-repo', rssKb: 50_000, etime: '02-00:00:00' },
        // Standalone MCP server in a user's terminal tab (no package launcher)
        { pid: 500, ppid: 1, pgid: 500, name: '/Applications/Warp.app/Contents/MacOS/stable', cmd: '/Applications/Warp.app/Contents/MacOS/stable', etime: '03-00:00:00' },
        { pid: 501, ppid: 500, pgid: 501, name: '-zsh', cmd: '-zsh', etime: '03-00:00:00' },
        { pid: 502, ppid: 501, pgid: 502, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', rssKb: 20_000, etime: '01-00:00:00' },
      ],
    });
    await h.monitor.scan();

    const plan = h.session.getKillPlan(400)!;
    expect(plan.alsoEnds.map((p) => p.pid).sort((a, b) => a - b)).toEqual([411, 421, 431, 432, 441]);
    expect(plan.wrappers.map((w) => w.pid).sort((a, b) => a - b)).toEqual([410, 420, 430]);
    expect(plan.wrappers.find((w) => w.pid === 410)?.memorySource).toBe('footprint');

    // Single MCP server under npm exec names its package-launcher wrapper; one under -zsh names none
    expect(h.session.getKillPlan(411)!.wrappers.map((w) => w.pid)).toEqual([410]);
    expect(h.session.getKillPlan(502)!.wrappers).toEqual([]);
    // Single MCP server sharing sh (430) with sibling 432 excludes shared wrapper 430
    expect(h.session.getKillPlan(431)!.wrappers).toEqual([]);

    // Confirming kill NEVER signals any wrapper PID, even if a caller injects a wrapper PID in `also`
    const shown = [
      ...plan.alsoEnds.map((p) => ({ pid: p.pid, firstSeenAt: p.firstSeenAt })),
      { pid: 410, firstSeenAt: 0 },
      { pid: 420, firstSeenAt: 0 },
    ];
    const result = h.session.killProcess(400, { firstSeenAt: plan.target.firstSeenAt, also: shown });
    expect(result).toMatchObject({ ok: true, notFound: [410, 420], leftRunning: [], failed: [] });
    expect(h.kills.map((k) => k.pid).sort((a, b) => a - b)).toEqual([400, 411, 421, 431, 432, 441]);
    for (const wPid of [410, 420, 430, 440]) {
      expect(h.monitor.killProcess(wPid), `monitor refuses wrapper ${wPid}`).toBe(false);
    }
  });
});
