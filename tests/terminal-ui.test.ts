import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { completeInput, parseCommand, runCommand } from '../src/ui/commands.js';
import {
  createPalette,
  formatEventLine,
  formatProcessTable,
  formatStatusReport,
  outputWidth,
  sanitize,
  shouldUseColor,
  statusScanFailure,
  tildify,
  truncate,
  truncateStart,
} from '../src/ui/format.js';
import { ConfigManager } from '../src/core/config.js';
import { ProcessMonitor } from '../src/core/process-monitor.js';
import { STALE_QUIET_SEC } from '../src/core/processes/classify.js';
import type { RawProcessInfo } from '../src/core/processes/types.js';
import { MonitorSession, type StatusSnapshot } from '../src/core/session.js';
import { CliError, statusOutput, stopWaiting, terminationWaitLine } from '../src/program.js';
import { PlainReporter } from '../src/ui/plain.js';
import { type FrameView, renderFrame, TerminalUI } from '../src/ui/terminal.js';
import { cleanupTmpDirs, createHarness, type Harness, stripAnsi } from './helpers/harness.js';

afterEach(() => {
  cleanupTmpDirs();
  vi.useRealTimers();
});

const OTHER = '/work/other-repo';

/** One agent in the repo and one stale session elsewhere. */
async function busyHarness(): Promise<Harness> {
  const h = createHarness({
    procs: [
      { pid: 100, name: 'claude', cmd: 'claude --model claude-sonnet-5-5', cpu: 4, rssKb: 220_000, etime: '12:31' },
      { pid: 300, name: 'claude', cmd: 'claude', cwd: OTHER, rssKb: 128_000, etime: '11-19:42:10', cpuTimeSec: 1.5 },
    ],
  });
  h.procs[0].cwd = h.dir;
  await h.monitor.scan();
  return h;
}

describe('command parsing', () => {
  it('understands every way of saying "stop"', () => {
    for (const word of ['exit', 'quit', 'q', ':q', 'stop', 'bye', '  EXIT  ', 'Quit']) {
      expect(parseCommand(word), word).toEqual({ kind: 'exit' });
    }
  });

  it('parses the commands and their short forms', () => {
    expect(parseCommand('')).toEqual({ kind: 'empty' });
    expect(parseCommand('   ')).toEqual({ kind: 'empty' });
    expect(parseCommand('help')).toEqual({ kind: 'help' });
    expect(parseCommand('?')).toEqual({ kind: 'help' });
    expect(parseCommand('status')).toEqual({ kind: 'status' });
    expect(parseCommand('kill 4711')).toEqual({ kind: 'kill', pid: 4711 });
    expect(parseCommand('k 12')).toEqual({ kind: 'kill', pid: 12 });
    expect(parseCommand('pause')).toEqual({ kind: 'pause' });
    expect(parseCommand('resume')).toEqual({ kind: 'resume' });
    expect(parseCommand('panic')).toMatchObject({ kind: 'invalid', message: expect.stringContaining('replaced by pause') });
  });

  it('has no bulk cleanup, and says how to terminate one process instead', () => {
    for (const word of ['clean', 'cleanup']) {
      expect(parseCommand(word), word).toEqual({
        kind: 'invalid',
        message: 'There is no bulk cleanup: look at the list (status) and terminate one process with kill <pid>.',
      });
    }
  });

  it('explains what is wrong instead of guessing', () => {
    // there are no modes any more; the old words get an explanation
    for (const old of ['mode strict', 'mode', 'yolo', 'balanced']) {
      expect(parseCommand(old)).toMatchObject({ kind: 'invalid', message: expect.stringContaining('no modes any more') });
    }
    expect(parseCommand('revert')).toMatchObject({ kind: 'invalid' });
    expect(parseCommand('kill')).toMatchObject({ kind: 'invalid' });
    expect(parseCommand('kill -9 123')).toMatchObject({ kind: 'invalid' });
    expect(parseCommand('kill 12abc')).toMatchObject({ kind: 'invalid' });
    expect(parseCommand('rm -rf /')).toMatchObject({ kind: 'invalid', message: expect.stringContaining('Unknown command') });
    const hostile = parseCommand('\u001b[2Jboom now');
    expect(hostile.kind).toBe('invalid');
    expect(JSON.stringify(hostile)).not.toContain('\\u001b');
  });

  it('says where a file rollback went instead of rolling anything back', () => {
    for (const line of ['revert src/app.ts', 'rollback a b.ts', 'undo', 'revert']) {
      expect(parseCommand(line), line).toEqual({
        kind: 'invalid',
        message: 'Files are not watched any more: use git, or the checkpoints of your agent (Claude Code: /rewind).',
      });
    }
  });
});

// One line that fits 80 columns: the full-screen view shows a command's answer in one line, and the
// hint at the end was cut off at 112 (scenario pass, 29.11.2026)
const NO_REPOSITORY_PAUSE = 'pause holds nothing without a current repository: use strayps watch <dir>.';
const STARTED_STRAYPS_500 =
  'PID 500 started this strayps, so strayps does not end it. Run strayps from a terminal of its own to end it.';

const LIST_OUTDATED = 'The process table cannot be read now: nothing is ended until a scan succeeds.';

/** strayps started outside every repository, with an agent at work somewhere. */
async function noRepositoryHarness(): Promise<Harness> {
  const h = createHarness({
    noRepository: true,
    procs: [
      { pid: 100, name: 'claude', cmd: 'claude', cpu: 4, rssKb: 220_000, etime: '12:31' },
      { pid: 101, ppid: 100, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', rssKb: 40_000, etime: '12:30' },
    ],
  });
  h.procs[0].cwd = h.dir;
  await h.monitor.scan();
  return h;
}

/** strayps started by agent 500 (through a shell), next to another session. */
async function underAgentHarness(): Promise<Harness> {
  const h = createHarness({
    selfPid: 520,
    procs: [
      { pid: 500, name: 'claude', cmd: 'claude', cwd: OTHER, rssKb: 150_000, etime: '02:00:00' },
      { pid: 515, ppid: 500, name: 'zsh', cmd: 'zsh -c strayps', etime: '00:10' },
      { pid: 520, ppid: 515, name: 'node', cmd: 'node /x/strayps/dist/cli.js', etime: '00:10' },
      { pid: 600, name: 'claude', cmd: 'claude', cwd: OTHER, rssKb: 120_000, etime: '02:00:00' },
    ],
  });
  await h.monitor.scan();
  return h;
}

describe('running commands against a session', () => {
  it('asks before every destructive command and does nothing until the answer is yes', async () => {
    const h = await busyHarness();

    const kill = runCommand(h.session, parseCommand('kill 300'));
    expect(kill.confirm?.prompt).toContain('PID 300');
    expect(kill.confirm?.prompt).toContain('Its agent session ends.');
    expect(kill.confirm?.prompt).not.toMatch(/stale|safe/i);
    expect(kill.confirm?.details).toEqual([
      'PID 300  agent  claude  /work/other-repo  125 MB',
      '  claude',
    ]);
    const pause = runCommand(h.session, parseCommand('pause'));
    expect(pause.confirm?.prompt).toBe("Pause 1 process of this repo's agents and what they start meanwhile?");
    expect(pause.confirm?.details).toEqual([`PID 100  agent  claude  ${h.dir}`]);
    // short enough that the answer keys stay visible on an 80-column terminal (scenario pass, 20.11.2026)
    for (const confirm of [kill.confirm!, pause.confirm!]) {
      const frame = renderFrame({
        snapshot: h.session.getSnapshot(), cols: 80, rows: 24, version: '9.9.9', dashboardUrl: null, demo: false,
        input: '', notice: null, confirmPrompt: confirm.prompt, confirmDetails: confirm.details, overlay: null,
        palette: createPalette(false), now: Date.now(),
      });
      expect(frame.lines.at(-2), confirm.prompt).toContain('[y/N]');
    }

    // nothing happened yet
    expect(h.kills).toEqual([]);

    expect(kill.confirm!.run().message).toBe('Sent SIGTERM to PID 300');
    expect(h.kills).toEqual([{ pid: 300, signal: 'SIGTERM' }]);

    expect(pause.confirm!.run().message).toBe('Paused 1 process; type resume to continue');
    expect(h.kills.at(-1)).toEqual({ pid: 100, signal: 'SIGSTOP' });
    expect(formatProcessTable(h.session.getSnapshot().processes, createPalette(false, false)).join('\n')).toMatch(/100\s+PAUSED\s+THIS REPO/);
    // continuing is not destructive: no confirmation
    const resumed = runCommand(h.session, parseCommand('resume'));
    expect(resumed.message).toBe('Resumed 1 process');
    expect(resumed.confirm).toBeUndefined();
    expect(h.kills.at(-1)).toEqual({ pid: 100, signal: 'SIGCONT' });
  });

  it('says that nothing was paused when every confirmed process exited before the answer', async () => {
    // It said "Paused 0 processes; type resume to continue" (external audit, 21.11.2026)
    const h = await busyHarness();
    const pause = runCommand(h.session, parseCommand('pause'));
    h.procs.splice(h.procs.findIndex((p) => p.pid === 100), 1);
    await h.monitor.scan();
    expect(pause.confirm!.run().message).toBe('Nothing was paused; PID 100 had exited or is another process now, not held');
    expect(h.kills).toEqual([]);
  });

  it('names a confirmed process that pause could not hold, instead of leaving it out', async () => {
    // audit P25: the answer said "Nothing was paused" and nothing about the process still running
    const h = await busyHarness();
    const pause = runCommand(h.session, parseCommand('pause'));
    h.refused.add(100);
    expect(pause.confirm!.run().message).toBe('Nothing was paused; PID 100 could not be held (gone, or not permitted)');
    expect(h.session.getSnapshot().processes.find((p) => p.pid === 100)?.paused).toBe(false);
  });

  it('names what pause held beyond the question: what the confirmed agents started while it was open', async () => {
    const h = await busyHarness();
    const pause = runCommand(h.session, parseCommand('pause'));
    h.procs.push(
      { pid: 110, ppid: 100, name: 'bash', cmd: 'bash -c npm test', etime: '00:01' },
      { pid: 111, ppid: 110, name: 'node', cmd: 'node node_modules/.bin/vitest run', etime: '00:00' },
      // a new session in this repository is asked about, never held unasked
      { pid: 120, ppid: 1, name: 'codex', cmd: 'codex', cwd: h.dir, etime: '00:01' },
    );
    await h.monitor.scan();
    expect(pause.confirm!.run().message).toBe(
      'Paused 3 processes; type resume to continue; PID 110, 111, started by the agents after the question, are held too; PID 120 started after the question and keeps running: type pause again to hold it',
    );
    expect(h.kills.map((k) => k.pid)).toEqual([100, 110, 111]);
    h.session.resume();
  });

  it('names what pause left to a process being ended', async () => {
    const h = await busyHarness();
    h.procs.push(
      { pid: 102, ppid: 100, name: 'node', cmd: 'node node_modules/.bin/vite', etime: '02:00' },
      { pid: 103, ppid: 102, name: 'node', cmd: 'node vite-worker.js', etime: '02:00' },
      { pid: 104, ppid: 102, name: 'bash', cmd: 'bash -c esbuild', etime: '02:00' },
    );
    h.stubborn.add(102);
    await h.monitor.scan();
    expect(h.session.killProcess(102)).toMatchObject({ ok: true });
    const pause = runCommand(h.session, parseCommand('pause'));
    expect(pause.confirm!.run().message).toBe(
      'Paused 1 process; type resume to continue; PID 103, 104 run below a process being ended and are not held',
    );
    h.session.resume();
  });

  it('ends an agent session with the processes it started after one confirmation that names them', async () => {
    const h = createHarness({
      procs: [
        { pid: 300, name: 'claude', cmd: 'claude', cwd: OTHER, rssKb: 128_000, etime: '11-19:42:10', cpuTimeSec: 1.5 },
        { pid: 301, ppid: 300, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', rssKb: 40_000, etime: '11-19:42:00' },
        { pid: 302, ppid: 300, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-fetch', rssKb: 30_000, etime: '11-19:42:00' },
        { pid: 303, ppid: 300, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-\u001b[2Jserver-evil', rssKb: 10_000, etime: '11-19:42:00' },
        { pid: 304, ppid: 300, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-time', rssKb: 10_000, etime: '11-19:42:00' },
        // the most consequential member, an agent it started, is never folded away
        { pid: 305, ppid: 300, name: 'codex', cmd: 'codex exec', cwd: OTHER, rssKb: 90_000, etime: '01:00:00' },
      ],
    });
    await h.monitor.scan();

    const kill = runCommand(h.session, parseCommand('kill 300'));
    expect(kill.confirm?.prompt).toBe('End PID 300 and the 5 processes it started (301 MB)?');
    const details = kill.confirm?.details ?? [];
    expect(details).toHaveLength(6);
    expect(details[0]).toBe('PID 300  agent  claude  /work/other-repo  125 MB');
    expect(details[1]).toBe('PID 305  agent  codex  /work/other-repo  88 MB');
    for (const pid of [301, 302, 303, 304]) expect(details.join('\n')).toContain(`PID ${pid}  mcp`);
    expect(details.join('\n')).not.toContain('\u001b');
    expect(h.kills).toEqual([]);

    // the full-screen view shows every line in full and keeps the question with [y/N] visible
    const frame = renderFrame({
      snapshot: h.session.getSnapshot(),
      cols: 80,
      rows: 24,
      version: '9.9.9',
      dashboardUrl: null,
      demo: false,
      input: '',
      notice: null,
      confirmPrompt: kill.confirm!.prompt,
      confirmDetails: details,
      overlay: null,
      palette: createPalette(false),
      now: Date.now(),
    });
    const screen = frame.lines.join('\n');
    for (const line of details) expect(screen).toContain(line);
    expect(frame.lines.at(-2)).toContain('[y/N]');

    // a server the agent starts while the question is open is not part of what was confirmed
    h.procs.push({ pid: 306, ppid: 300, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-later', etime: '00:01' });
    await h.monitor.scan();
    expect(kill.confirm!.run()).toEqual({
      level: 'warn',
      message: 'Sent SIGTERM to PID 300 and the 5 processes it started; PID 306 was not in the confirmation and keeps running',
    });
    expect(h.kills.map((k) => k.pid).sort()).toEqual([300, 301, 302, 303, 304, 305]);
  });

  it('does not announce Claude Code MCP server modes as agent sessions in the kill confirmation', async () => {
    const h = createHarness({
      procs: [
        { pid: 500, ppid: 1, pgid: 500, name: 'Code', cmd: '/Applications/Visual Studio Code.app/Contents/MacOS/Code' },
        {
          pid: 501,
          ppid: 500,
          pgid: 500,
          name: 'Code Helper (Plugin)',
          cmd: '/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)',
        },
        {
          pid: 601,
          ppid: 501,
          pgid: 500,
          name: '/Users/dev/.vscode/extensions/anthropic.claude-code-2.1.353/resources/native-binary/claude',
          cmd: '/Users/dev/.vscode/extensions/anthropic.claude-code-2.1.353/resources/native-binary/claude --claude-in-chrome-mcp',
          cwd: OTHER,
          rssKb: 30_000,
          etime: '01-20:00:00',
        },
        { pid: 602, ppid: 501, pgid: 500, name: 'claude', cmd: 'claude mcp serve', cwd: OTHER, rssKb: 25_000, etime: '01:00:00' },
        // Counter-direction: a real session still announces that its agent session ends
        { pid: 603, ppid: 501, pgid: 500, name: 'claude', cmd: 'claude -p "debug --claude-in-chrome-mcp"', cwd: OTHER, rssKb: 100_000, etime: '01:00:00' },
      ],
    });
    await h.monitor.scan();

    const killBridge = runCommand(h.session, parseCommand('kill 601'));
    expect(killBridge.confirm?.prompt).not.toContain('agent session');
    // Named, not "native-binary/claude" cut somewhere in its install path
    expect(killBridge.confirm?.details?.[0]).toContain('PID 601  mcp  claude-code  ');

    const killServe = runCommand(h.session, parseCommand('kill 602'));
    expect(killServe.confirm?.prompt).not.toContain('agent session');
    expect(killServe.confirm?.details?.[0]).toContain('PID 602  mcp');

    const killAgent = runCommand(h.session, parseCommand('kill 603'));
    expect(killAgent.confirm?.prompt).toContain('Its agent session ends.');
    expect(killAgent.confirm?.details?.[0]).toContain('PID 603  agent');
  });

  it('names a program whose path holds spaces by its file name in the kill confirmation', async () => {
    // macOS reports a program by its whole path. Cut at the first space, the question named a
    // process below "Application Support" just "Application" (audit, 28.12.2026).
    const dir = '/Users/dev/Library/Application Support/Tools';
    const deep = `${dir}/${'nested-directory/'.repeat(5)}bin`;
    const hostile = '\u001b]0;pwned\u0007';
    const h = createHarness({
      procs: [
        { pid: 300, name: 'claude', cmd: 'claude', cwd: OTHER, rssKb: 102_400, etime: '02:00:00' },
        { pid: 350, ppid: 300, name: `${dir}/bin/lsp proxy`, cmd: `${dir}/bin/lsp proxy --stdio`, rssKb: 20_480, etime: '02:00:00' },
        // The shown command line ends inside the path: the name still comes from the whole path
        { pid: 351, ppid: 300, name: `${deep}/lsp-proxy`, cmd: `${deep}/lsp-proxy --stdio`, rssKb: 20_480, etime: '02:00:00' },
        { pid: 352, ppid: 300, name: `${dir}/bin/tool${hostile}`, cmd: `${dir}/bin/tool${hostile} --stdio`, rssKb: 20_480, etime: '02:00:00' },
        // Without a space in the path nothing changes: the first word of the command line
        { pid: 353, ppid: 300, name: '/opt/tools/bin/helper', cmd: '/opt/tools/bin/helper --stdio', rssKb: 20_480, etime: '02:00:00' },
      ],
    });
    await h.monitor.scan();

    const lineOf = (pid: number) => runCommand(h.session, parseCommand(`kill ${pid}`)).confirm?.details?.[0] ?? '';
    expect(lineOf(350)).toContain('PID 350  child  lsp proxy  ');
    expect(h.monitor.getProcesses().find((p) => p.pid === 351)?.cmd).toMatch(/\.\.\.$/);
    expect(lineOf(351)).toContain('PID 351  child  lsp-proxy  ');
    expect(lineOf(352)).toContain('PID 352  child  tool?]0;pwned?  ');
    expect(lineOf(352)).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(lineOf(353)).toContain('PID 353  child  helper  ');
  });

  it('names unlisted wrappers and their memory in kill confirmations without signalling them, sanitizing hostile commands', async () => {
    const hostile = '\u001b]0;pwned\u0007\u202e';
    const h = createHarness({
      procs: [
        { pid: 300, name: 'claude', cmd: 'claude', cwd: OTHER, rssKb: 102_400, etime: '02:00:00' },
        { pid: 310, ppid: 300, name: 'npm', cmd: `npm exec dataforseo-mcp-server --token=sk-1234567890123456789012`, rssKb: 46_080, etime: '02:00:00' },
        { pid: 311, ppid: 310, name: 'node', cmd: 'node /x/node_modules/.bin/dataforseo-mcp-server', rssKb: 25_600, etime: '02:00:00' },
        { pid: 320, ppid: 1, pgid: 50, name: 'uvx', cmd: `uvx /x/node_modules/.bin/mcp-${hostile}`, rssKb: 40_960, etime: '02:00:00' },
        { pid: 321, ppid: 320, pgid: 50, name: 'python3', cmd: 'python3 /x/bin/mcp-server-fetch', rssKb: 20_480, etime: '02:00:00' },
        { pid: 330, ppid: 1, pgid: 330, name: 'npx', cmd: 'npx codex', rssKb: 40_960, etime: '02:00:00' },
        { pid: 331, ppid: 330, pgid: 330, name: 'codex', cmd: 'codex', cwd: OTHER, rssKb: 102_400, etime: '02:00:00' },
        { pid: 340, ppid: 1, pgid: 50, name: 'uvx', cmd: `uvx /x/node_modules/.bin/very-long-mcp-server-wrapper-binary-name-${'x'.repeat(40)}`, rssKb: 40_960, etime: '02:00:00' },
        { pid: 341, ppid: 340, pgid: 50, name: 'python3', cmd: 'python3 /x/bin/mcp-server-long', rssKb: 20_480, etime: '02:00:00' },
      ],
    });
    await h.monitor.scan();

    // Agent session with 1 child + 1 wrapper
    const killAgent = runCommand(h.session, parseCommand('kill 300'));
    expect(killAgent.confirm?.prompt).toBe('End PID 300 + 1 started (170 MB incl. 1 wrapper)?');
    expect(killAgent.confirm?.details?.join('\n')).toContain(
      'PID 310  wrapper (not signalled)  45 MB  npm',
    );
    expect(killAgent.confirm?.details?.join('\n')).not.toContain('sk-1234567890123456789012');

    // Single orphaned MCP server with 1 wrapper (hostile .bin target in shortName is sanitized)
    const killMcp = runCommand(h.session, parseCommand('kill 321'));
    expect(killMcp.confirm?.prompt).toBe('Terminate PID 321 (60 MB incl. 1 wrapper)?');
    expect(killMcp.confirm?.details?.join('\n')).toContain(
      'PID 320  wrapper (not signalled)  40 MB  mcp-?]0;pwned??',
    );
    for (const line of [killMcp.confirm!.prompt, ...(killMcp.confirm!.details ?? [])]) {
      expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e]/);
    }

    // Single agent wrapped by npx (no children): keeps agent-session warning and fits 80 columns
    const killWrappedAgent = runCommand(h.session, parseCommand('kill 331'));
    expect(killWrappedAgent.confirm?.prompt).toBe('End PID 331 (140 MB incl. 1 wrapper)? Its agent session ends.');
    expect(killWrappedAgent.confirm?.details?.join('\n')).toContain(
      'PID 330  wrapper (not signalled)  40 MB  npx',
    );

    // Long wrapper name still keeps "(not signalled)" visible on an 80-column confirmation screen
    const killLongWrapper = runCommand(h.session, parseCommand('kill 341'));
    const longFrame = renderFrame({
      snapshot: h.session.getSnapshot(),
      cols: 80,
      rows: 24,
      version: '9.9.9',
      dashboardUrl: null,
      demo: false,
      input: '',
      notice: null,
      confirmPrompt: killLongWrapper.confirm!.prompt,
      confirmDetails: killLongWrapper.confirm!.details,
      overlay: null,
      palette: createPalette(false),
      now: Date.now(),
    });
    expect(longFrame.lines.join('\n')).toContain('PID 340  wrapper (not signalled)  40 MB');

    // All three confirmation prompts keep [y/N] visible on an 80-column terminal
    for (const confirm of [killAgent.confirm!, killMcp.confirm!, killWrappedAgent.confirm!, killLongWrapper.confirm!]) {
      const frame = renderFrame({
        snapshot: h.session.getSnapshot(),
        cols: 80,
        rows: 24,
        version: '9.9.9',
        dashboardUrl: null,
        demo: false,
        input: '',
        notice: null,
        confirmPrompt: confirm.prompt,
        confirmDetails: confirm.details,
        overlay: null,
        palette: createPalette(false),
        now: Date.now(),
      });
      expect(frame.lines.at(-2), confirm.prompt).toContain('[y/N]');
    }

    // Confirming never sends a signal to wrapper PID 310 or 320
    expect(killAgent.confirm!.run().level).toBe('info');
    expect(killMcp.confirm!.run().level).toBe('info');
    expect(h.kills.map((k) => k.pid).sort((a, b) => a - b)).toEqual([300, 311, 321]);
  });

  it('ends only the process the question named: a PID another process took over meanwhile is refused', async () => {
    const t0 = Date.now();
    const single = createHarness({
      procs: [{ pid: 300, name: 'claude', cmd: 'claude', cwd: OTHER, rssKb: 128_000, etime: '11-19:42:10', cpuTimeSec: 1.5 }],
    });
    const session = createHarness({
      procs: [
        { pid: 300, name: 'claude', cmd: 'claude', cwd: OTHER, rssKb: 128_000, etime: '11-19:42:10', cpuTimeSec: 1.5 },
        { pid: 301, ppid: 300, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', rssKb: 40_000, etime: '11-19:42:00' },
      ],
    });
    for (const h of [single, session]) {
      await h.monitor.scan(t0);
      const kill = runCommand(h.session, parseCommand('kill 300'));
      expect(kill.confirm, 'asks first').toBeDefined();
      // while the question is open, the session ends and a new one gets PID 300
      h.procs.splice(0, 1, { pid: 300, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '00:05' });
      await h.monitor.scan(t0 + 5_000);
      expect(kill.confirm!.run()).toEqual({
        level: 'error',
        message: 'PID 300 now belongs to a different process than the one shown, so nothing was ended',
      });
      expect(h.kills).toEqual([]);
    }
  });

  it('names hostile command lines and directories in a question as text', async () => {
    // the questions are the last thing a person reads before yes, and their lines reach the
    // terminal as they are: a command line must not be able to rewrite them
    const hostile = '\u001b]0;pwned\u0007\u001b[2J‮\u009b';
    const h = createHarness({
      procs: [
        { pid: 100, name: 'claude', cmd: `claude ${hostile}`, etime: '01:00:00' },
        { pid: 101, ppid: 100, name: 'node', cmd: `node /x/node_modules/.bin/mcp-${hostile}`, etime: '01:00:00' },
        { pid: 300, name: 'claude', cmd: `claude --resume ${hostile}`, cwd: `${OTHER}/${hostile}`, etime: '01:00:00' },
        { pid: 400, name: 'claude', cmd: 'claude', cwd: `${OTHER}/${hostile}`, etime: '01:00:00' },
        { pid: 401, ppid: 400, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', cwd: `${OTHER}/${hostile}`, etime: '01:00:00' },
      ],
    });
    h.procs[0].cwd = path.join(h.dir, hostile);
    h.procs[1].cwd = path.join(h.dir, hostile);
    await h.monitor.scan();

    const questions = ['kill 300', 'kill 400', 'pause'].map((line) => runCommand(h.session, parseCommand(line)).confirm!);
    for (const question of questions) {
      const lines = [question.prompt, ...(question.details ?? [])];
      for (const line of lines) expect(line, question.prompt).not.toMatch(/[\u0000-\u001f\u007f-\u009f‪-‮]/);
    }
    // the processes are still named, with the hostile parts shown as "?"
    expect(questions[0].details).toContain('  claude --resume ?]0;pwned??[2J??');
    expect(questions[1].details!.join('\n')).toContain(`PID 400  agent  claude  ${OTHER}/?]0;pwned??[2J??`);
    expect(questions[2].details!.join('\n')).toContain('mcp-?]0;pwned??[2J??');
    expect(h.kills).toEqual([]);
  });

  it('refuses targets that are not on the lists', async () => {
    const h = await busyHarness();
    for (const line of ['kill 4242', 'kill 1', 'revert ../../etc/passwd']) {
      const result = runCommand(h.session, parseCommand(line));
      expect(result.level, line).toBe('error');
      expect(result.confirm, line).toBeUndefined();
    }
    expect(h.kills).toEqual([]);
  });

  it('says without asking that pause needs a current repository, and holds nothing', async () => {
    const h = await noRepositoryHarness();
    const pause = runCommand(h.session, parseCommand('pause'));
    expect(pause).toEqual({ message: NO_REPOSITORY_PAUSE, level: 'warn' });
    expect(h.kills).toEqual([]);
  });

  it('refuses without asking to end an agent that strayps runs under', async () => {
    const h = await underAgentHarness();
    const kill = runCommand(h.session, parseCommand('kill 500'));
    expect(kill).toEqual({ message: STARTED_STRAYPS_500, level: 'error' });
    // another session still asks first
    expect(runCommand(h.session, parseCommand('kill 600')).confirm?.prompt).toContain('PID 600');
    expect(h.kills).toEqual([]);
  });

  it('says so when there is no agent to pause or nothing to resume', async () => {
    const h = createHarness();
    const pause = runCommand(h.session, parseCommand('pause'));
    expect(pause.message).toBe('No agent of this repo is running, nothing to pause');
    expect(pause.confirm).toBeUndefined();
    expect(runCommand(h.session, parseCommand('resume')).message).toBe('Nothing is paused');
    expect(runCommand(h.session, parseCommand('exit'))).toMatchObject({ exit: true });
    expect(runCommand(h.session, parseCommand('help'))).toMatchObject({ showHelp: true });
  });

  it('completes commands and PIDs, and nothing for commands that are gone', async () => {
    const h = await busyHarness();
    expect(completeInput(h.session, 'pa').input).toBe('pause ');
    expect(completeInput(h.session, 'kill 30').input).toBe('kill 300');
    expect(completeInput(h.session, 'kill ').candidates.sort()).toEqual(['100', '300']);
    expect(completeInput(h.session, 'rev')).toEqual({ input: 'rev', candidates: [] });
    expect(completeInput(h.session, 'revert src')).toEqual({ input: 'revert src', candidates: [] });
    expect(completeInput(h.session, 'zz')).toEqual({ input: 'zz', candidates: [] });
    expect(completeInput(h.session, 'help x')).toEqual({ input: 'help x', candidates: [] });
  });
});

describe('text that reaches the terminal', () => {
  it('neutralizes escape sequences, control characters and bidi overrides', () => {
    const hostile = 'a\u001b[2J\u001b]0;pwned\u0007b\r\nc\u202egnp.exe\u0000\u009b31m';
    const clean = sanitize(hostile);
    expect(clean).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e]/);
    expect(clean).toContain('a?[2J');
    expect(sanitize(undefined)).toBe('');
    expect(sanitize(42)).toBe('42');
    // every bidirectional control, the isolates and marks too
    expect(sanitize('\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069')).toBe('????????????');
    // every C0 control, DEL and every C1 control (0x9b alone starts a sequence on some terminals)
    for (const code of [...Array(0x20).keys(), ...Array.from({ length: 0x21 }, (_, i) => 0x7f + i)]) {
      expect(sanitize(`x${String.fromCharCode(code)}y`), `U+${code.toString(16)}`).toBe('x?y');
    }
    // printable text around them stays as it is
    expect(sanitize(' ~\u00a0\u00e4\u00f6\u00fc\u20ac\ud83d\ude00')).toBe(' ~\u00a0\u00e4\u00f6\u00fc\u20ac\ud83d\ude00');
  });

  it('keeps the repository path from rewriting the screen or the status report', async () => {
    const h = await busyHarness();
    const snapshot = { ...h.session.getSnapshot(), rootDir: '/work/\u001b]0;pwned\u0007repo\u202e\u009b' };
    const frame = renderFrame({
      snapshot, cols: 120, rows: 34, version: '9.9.9', dashboardUrl: null, demo: false, input: '', notice: null,
      confirmPrompt: null, overlay: null, palette: createPalette(false), now: Date.now(),
    });
    const report = formatStatusReport(snapshot, createPalette(false));
    for (const line of [...frame.lines, ...report]) {
      expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e]/);
    }
    expect(frame.lines[0]).toContain('/work/?]0;pwned?repo??');
    expect(report[0]).toBe('  Repo:        /work/?]0;pwned?repo??');
  });

  it('shortens a home directory path to ~, and only that directory', () => {
    const home = os.homedir();
    expect(tildify(home)).toBe('~');
    expect(tildify(path.join(home, 'Projekte', 'app'))).toBe('~/Projekte/app');
    // a neighbor that only starts with the same letters is another directory
    expect(tildify(`${home}-backup/app`)).toBe(`${home}-backup/app`);
    expect(tildify('/elsewhere/app')).toBe('/elsewhere/app');
  });

  it('keeps hidden bidirectional characters out of its own sources', () => {
    // sanitize() held six of them raw, and GitHub warns about hidden text on such a file
    // (external audit, 21.11.2026)
    const hidden = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
    const files = fs.readdirSync('src', { recursive: true, encoding: 'utf-8' }).filter((f) => /\.(ts|html)$/.test(f));
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) expect(hidden.test(fs.readFileSync(path.join('src', file), 'utf-8')), file).toBe(false);
  });

  it('truncates by visible characters', () => {
    expect(truncate('abcdef', 4)).toBe('abc…');
    expect(truncate('abc', 3)).toBe('abc');
    expect(truncate('äöü€😀x', 5)).toBe('äöü€…');
    expect(truncate('abc', 0)).toBe('');
    expect(truncateStart('/very/long/path/to/repo', 9)).toBe('…/to/repo');
    expect(truncateStart('short', 9)).toBe('short');
    // exactly as wide as the room: nothing is cut
    expect(truncateStart('abc', 3)).toBe('abc');
    expect(truncateStart('äöü€😀', 5)).toBe('äöü€😀');
    expect(truncateStart('abc', 1)).toBe('…');
    expect(truncateStart('abc', 0)).toBe('');
    expect(truncate('abc', 1)).toBe('…');
  });

  it('uses color only where it is wanted', () => {
    expect(shouldUseColor({ isTTY: true }, {})).toBe(true);
    expect(shouldUseColor({ isTTY: false }, {})).toBe(false);
    expect(shouldUseColor({ isTTY: true }, { NO_COLOR: '1' })).toBe(false);
    expect(shouldUseColor({ isTTY: true }, { TERM: 'dumb' })).toBe(false);
    expect(shouldUseColor({ isTTY: false }, { FORCE_COLOR: '1' })).toBe(true);
    // no-color.org: NO_COLOR counts when it is set and not empty, and it wins over FORCE_COLOR
    expect(shouldUseColor({ isTTY: true }, { NO_COLOR: '' })).toBe(true);
    expect(shouldUseColor({ isTTY: true }, { NO_COLOR: '1', FORCE_COLOR: '1' })).toBe(false);
    // FORCE_COLOR=0 forces nothing, and neither does FORCE_COLOR=false, which turned color on in
    // a pipe (audit, 29.11.2026); either way the terminal decides
    expect(shouldUseColor({ isTTY: false }, { FORCE_COLOR: '0' })).toBe(false);
    expect(shouldUseColor({ isTTY: false }, { FORCE_COLOR: 'false' })).toBe(false);
    expect(shouldUseColor({ isTTY: true }, { FORCE_COLOR: 'false' })).toBe(true);
    expect(createPalette(false).danger('x')).toBe('x');
    expect(createPalette(true).danger('x')).toBe('\u001b[1;31mx\u001b[0m');
  });

  it('formats a log line without letting the message break out of it', () => {
    const line = formatEventLine(
      { id: '1', type: 'process-alert', severity: 'warn', timestamp: new Date(2026, 10, 16, 9, 5, 7).getTime(), message: 'PID 7 evil\nname\u001b[31m' },
      createPalette(false),
    );
    expect(line).toBe('09:05:07  WARN  process-alert      PID 7 evil?name?[31m');
  });
});

describe('full-screen frame', () => {
  function viewFor(h: Harness, overrides: Partial<FrameView> = {}): FrameView {
    return {
      snapshot: h.session.getSnapshot(),
      cols: 120,
      rows: 34,
      version: '9.9.9',
      dashboardUrl: 'http://localhost:4321',
      demo: false,
      input: '',
      notice: null,
      confirmPrompt: null,
      overlay: null,
      palette: createPalette(false),
      now: new Date(2026, 10, 16, 10, 31, 2).getTime(),
      ...overrides,
    };
  }

  it('shows what the dashboard shows: agents, MCP servers, what is left behind, events and processes', async () => {
    const h = await busyHarness();
    h.session.addEvent({ type: 'monitor-started', message: 'first entry', severity: 'info' });
    h.session.addEvent({ type: 'process-alert', message: 'second entry', severity: 'warn' });
    const frame = renderFrame(viewFor(h));
    const screen = frame.lines.join('\n');

    expect(frame.lines).toHaveLength(34);
    expect(screen).toContain('strayps v9.9.9');
    expect(screen).not.toMatch(/\bmode\b|balanced|modified|uncommitted|breaker|checkpoint/i);
    expect(screen).toContain('dashboard http://localhost:4321');
    expect(screen).toMatch(/AGENTS\s+2 sessions\s+340 MB/);
    expect(screen).toMatch(/MCP\s+0 servers/);
    expect(screen).toContain('LEFT BEHIND 1 stale/frozen · 125 MB');
    expect(screen).toContain('nothing held');
    expect(screen).toMatch(/300\s+STALE\s+ELSEWHERE\s+125\.0 MB\s+11d 19h/);
    expect(screen).toMatch(/100\s+ACTIVE\s+THIS REPO/);
    expect(screen).not.toMatch(/safe to kill|reclaimable/i);
    expect(screen).toContain('10:31:02');
    // oldest event first, like a log
    expect(screen.indexOf('first entry')).toBeLessThan(screen.indexOf('second entry'));
  });

  it('says in the header and in the status report that there is no current repository, and marks no row as this repo', async () => {
    const h = await noRepositoryHarness();
    const frame = renderFrame(viewFor(h));
    const screen = frame.lines.join('\n');
    expect(frame.lines[0]).toContain('watching this machine');
    expect(frame.lines[1]).toContain('No current repository: no session is protected and pause is off');
    expect(screen).not.toContain('THIS REPO');
    expect(screen).toMatch(/100\s+ACTIVE\s+—\s/);
    // on 80 columns the notice gives way before the dashboard address does
    const narrow = renderFrame(viewFor(h, { cols: 80 }));
    expect(narrow.lines[1]).toContain('dashboard http://localhost:4321');
    expect(narrow.lines[1]).toContain('No current repository');

    const report = formatStatusReport(h.session.getSnapshot(), createPalette(false));
    expect(report[0]).toBe('  Repo:        none. No current repository: no session is protected and pause is off.');
    expect(report[1]).toBe('               Start strayps in the repository you work in, or use strayps watch <dir>.');
    expect(report.join('\n')).not.toContain('THIS REPO');
  });

  it('says nothing about where a process runs without a current repository (—, not ELSEWHERE), but still marks what is detached', async () => {
    // ELSEWHERE means "not in the current repository"; without one it would say nothing true
    const h = createHarness({
      noRepository: true,
      procs: [
        { pid: 100, name: 'claude', cmd: 'claude', cpu: 4, rssKb: 220_000, etime: '12:31' },
        { pid: 200, ppid: 1, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', rssKb: 40_000, etime: '12:30' },
      ],
    });
    h.procs[0].cwd = h.dir;
    await h.monitor.scan();

    const screen = renderFrame(viewFor(h)).lines.join('\n');
    const report = formatStatusReport(h.session.getSnapshot(), createPalette(false)).join('\n');
    for (const text of [screen, report]) {
      expect(text).toMatch(/100\s+ACTIVE\s+—\s+\d/);
      expect(text).toMatch(/200\s+\w+\s+DETACHED\s/);
      expect(text).not.toContain('ELSEWHERE');
      expect(text).not.toContain('THIS REPO');
    }
  });

  it('marks memory that is only RSS with a tilde, in rows and in every sum it is part of', async () => {
    const h = createHarness({
      procs: [
        { pid: 100, name: 'claude', cmd: 'claude', rssKb: 102_400, etime: '10:00' },
        // no footprint for it (the harness reads none without rssKb): RSS from the %MEM column
        { pid: 101, ppid: 100, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', memory: 1, etime: '10:00' },
      ],
    });
    h.procs[0].cwd = h.dir;
    await h.monitor.scan();
    const screen = renderFrame(viewFor(h)).lines.join('\n');
    expect(screen).toMatch(/100\s+\w+\s+THIS REPO\s+100\.0 MB/);
    expect(screen).toMatch(/101\s+\w+\s+THIS REPO\s+~16\.0 MB/);
    expect(screen).toMatch(/AGENTS\s+1 session\s+100 MB/);
    expect(screen).toMatch(/MCP\s+1 server\s+~16 MB/);
    expect(screen).toContain('2 monitored · ~116 MB');
    expect(renderFrame(viewFor(h, { overlay: 'help' })).lines.join('\n')).toContain('~ marks RSS');
  });

  async function hostedHarness(): Promise<Harness> {
    const h = createHarness({
      procs: [
        // on macOS the name is the full path of the executable, spaces included
        { pid: 10, ppid: 1, name: '/Applications/Visual Studio Code.app/Contents/MacOS/Code', cmd: '/Applications/Visual Studio Code.app/Contents/MacOS/Code' },
        {
          pid: 100, ppid: 10, name: 'claude', etime: '12:31', rssKb: 220_000,
          cmd: `claude --model claude-sonnet-5-5 --append-system-prompt ${'x'.repeat(160)}`,
        },
        { pid: 105, ppid: 100, name: 'sleep', cmd: 'sleep 300', etime: '01:00', rssKb: 1_000 },
      ],
    });
    h.procs[1].cwd = h.dir;
    h.procs[2].cwd = h.dir;
    await h.monitor.scan();
    return h;
  }

  it('marks what an agent started, and keeps the app label when a long row is cut', async () => {
    const h = await hostedHarness();
    const rowOf = (lines: string[], pid: number) => lines.find((line) => line.trimStart().startsWith(`${pid} `)) ?? '';
    for (const lines of [
      renderFrame(viewFor(h, { cols: 100 })).lines,
      renderFrame(viewFor(h, { cols: 70 })).lines,
      formatProcessTable(h.session.getSnapshot().processes, createPalette(false), 100),
    ]) {
      expect(rowOf(lines, 100)).toMatch(/\bagent\s+claude --model/);
      expect(rowOf(lines, 100)).toMatch(/… \[VS Code\]$/);
      expect(rowOf(lines, 105)).toMatch(/\bchild\s+sleep 300/);
    }
    // too narrow for a readable command: the label gives way
    const tight = renderFrame(viewFor(h, { cols: 40 })).lines;
    expect(rowOf(tight, 100)).not.toContain('[VS Code]');
  });

  it('takes the width of piped output from COLUMNS', () => {
    expect(outputWidth({ columns: 90 }, { COLUMNS: '250' })).toBe(90);
    expect(outputWidth({}, { COLUMNS: '250' })).toBe(250);
    expect(outputWidth({}, { COLUMNS: 'wide' })).toBe(120);
    expect(outputWidth({}, {})).toBe(120);
    // a width of nothing or less is no width
    expect(outputWidth({}, { COLUMNS: '0' })).toBe(120);
    expect(outputWidth({}, { COLUMNS: '-40' })).toBe(120);
  });

  it('shows processes in small terminals, and gives log rows it cannot fill to them', async () => {
    const h = await busyHarness();
    h.session.addEvent({ type: 'monitor-started', message: 'only entry', severity: 'info' });
    // 58x12: the small layout once showed the log and no process at all
    const small = renderFrame(viewFor(h, { cols: 58, rows: 12 })).lines.join('\n');
    expect(small).toContain('only entry');
    expect(small).toMatch(/100\s+ACTIVE/);
    expect(small).toMatch(/300\s+STALE/);

    // 90x20 with two events and five processes: the log once kept blank rows while the list said "… 3 more"
    for (const pid of [301, 302, 303]) {
      h.procs.push({ pid, name: 'claude', cmd: 'claude', cwd: OTHER, rssKb: 10_000, etime: '10:00' });
    }
    await h.monitor.scan();
    const medium = renderFrame(viewFor(h, { cols: 90, rows: 20, snapshot: h.session.getSnapshot() })).lines.join('\n');
    expect(medium).toContain('only entry');
    for (const pid of [100, 300, 301, 302, 303]) expect(medium).toMatch(new RegExp(`\\b${pid}\\s+(ACTIVE|IDLE|STALE)`));
    expect(medium).not.toContain('more — type status');
  });

  it('never produces a line wider than the terminal, at any size', async () => {
    const h = await busyHarness();
    for (const [cols, rows] of [[200, 60], [120, 34], [100, 18], [80, 24], [58, 12], [40, 8], [20, 6], [10, 3]]) {
      const frame = renderFrame(viewFor(h, { cols, rows, palette: createPalette(true, true), input: 'x'.repeat(300) }));
      expect(frame.lines.length, `${cols}x${rows}`).toBe(Math.max(6, rows));
      for (const line of frame.lines) {
        expect(Array.from(stripAnsi(line)).length, `${cols}x${rows}: ${stripAnsi(line)}`).toBeLessThanOrEqual(Math.max(20, cols));
      }
      expect(frame.cursor.col).toBeLessThanOrEqual(Math.max(20, cols));
      expect(frame.cursor.row).toBeLessThanOrEqual(Math.max(6, rows));
    }
  });

  it('cannot be hijacked by command lines, directories or log messages', async () => {
    const h = createHarness({
      procs: [{ pid: 7, name: 'node', cmd: 'node mcp-server \u001b[2J\u001b[31mHACKED\u0007', cwd: '/tmp/\u001b]0;title\u0007', etime: '10:00' }],
    });
    await h.monitor.scan();
    h.session.addEvent({ type: 'process-alert', message: 'evil\u001b[2J\u001b[1;1H\rname', severity: 'warn' });

    const frame = renderFrame(viewFor(h));
    for (const line of frame.lines) {
      expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    }
    expect(frame.lines.join('\n')).toContain('evil?[2J?[1;1H?name');
  });

  it('shows the confirmation prompt, notices, help and the full process list', async () => {
    const h = await busyHarness();
    const confirm = renderFrame(viewFor(h, { confirmPrompt: 'Terminate PID 300?' }));
    expect(confirm.lines.at(-2)).toContain('? Terminate PID 300? [y/N]');
    expect(confirm.cursor.row).toBe(33);

    const notice = renderFrame(viewFor(h, { notice: { text: 'Sent SIGTERM to PID 300', level: 'info' }, input: 'kill 30' }));
    expect(notice.lines.at(-2)).toContain('Sent SIGTERM to PID 300');
    expect(notice.lines.at(-1)).toContain('› kill 30');
    expect(notice.cursor).toEqual({ row: 34, col: 11 });

    const help = renderFrame(viewFor(h, { overlay: 'help' })).lines.join('\n');
    expect(help).toContain('kill <pid>');
    expect(help).not.toContain('revert');
    expect(help).toContain('always ask before they act');
    expect(help).not.toContain('ACTIVITY');

    const all = renderFrame(viewFor(h, { overlay: 'processes', rows: 14 })).lines.join('\n');
    expect(all).toContain('ALL PROCESSES');
    expect(all).toMatch(/300\s+STALE/);
    expect(all).toMatch(/100\s+ACTIVE/);
  });

  it('says so when nothing has happened and nothing is running', () => {
    const h = createHarness();
    const screen = renderFrame(viewFor(h, { dashboardUrl: null, demo: true })).lines.join('\n');
    expect(screen).toContain('No activity yet');
    expect(screen).toContain('No agent or MCP processes found.');
    expect(screen).toContain('dashboard off');
    expect(screen).toContain('DEMO');
  });

  it('shows wrapper memory in status report, metric cells, process header and ALL PROCESSES overlay, deduplicated by PID', async () => {
    const h = createHarness({
      procs: [
        { pid: 100, name: 'claude', cmd: 'claude', cwd: OTHER, rssKb: 102_400, etime: '02:00:00' },
        // Shared wrapper for two MCP servers -> counted once (45 MB, not 90 MB)
        { pid: 200, ppid: 100, name: 'npm', cmd: 'npm exec dataforseo-mcp-server', rssKb: 46_080, etime: '02:00:00' },
        { pid: 201, ppid: 200, name: 'node', cmd: 'node /x/node_modules/.bin/dataforseo-mcp-server', rssKb: 25_600, etime: '02:00:00' },
        { pid: 202, ppid: 200, name: 'node', cmd: 'node /x/node_modules/.bin/dataforseo-mcp-worker', rssKb: 10_240, etime: '02:00:00' },
        // Orphaned MCP server with uvx wrapper -> counted in both overall and stale/frozen wrapper totals
        { pid: 210, ppid: 1, pgid: 50, name: 'uvx', cmd: 'uvx mcp-server-fetch', rssKb: 40_960, etime: '02:00:00' },
        { pid: 211, ppid: 210, pgid: 50, name: 'python3', cmd: 'python3 /x/bin/mcp-server-fetch', rssKb: 20_480, etime: '02:00:00' },
      ],
    });
    await h.monitor.scan();

    const report = formatStatusReport(h.session.getSnapshot(), createPalette(false)).join('\n');
    expect(report).toContain(
      '  Processes:   4 monitored (155.0 MB + 85.0 MB in 2 wrappers) · 1 stale/frozen (20.0 MB + 40.0 MB in 1 wrapper)',
    );

    const screen = renderFrame(viewFor(h, { cols: 140 })).lines.join('\n');
    expect(screen).toMatch(/MCP\s+3 servers\s+55 MB \(\+85 MB in 2 wrappers\)/);
    expect(screen).toContain('LEFT BEHIND 1 stale/frozen · 20 MB (+40 MB in 1 wrapper)');
    expect(screen).toContain('PROCESSES  4 monitored · 155 MB (+85 MB in 2 wrappers)');

    const overlay = renderFrame(viewFor(h, { cols: 140, overlay: 'processes' })).lines.join('\n');
    expect(overlay).toContain(
      'ALL PROCESSES  4 monitored · 155 MB (+85 MB in 2 wrappers) · 1 stale/frozen (20 MB + 40 MB in 1 wrapper)',
    );
  });
});

class FakeTty extends EventEmitter {
  isTTY = true;
  columns = 100;
  rows = 30;
  rawMode: boolean | null = null;
  paused = true;
  written: string[] = [];
  setRawMode(mode: boolean) {
    this.rawMode = mode;
    return this;
  }
  setEncoding() {
    return this;
  }
  resume() {
    this.paused = false;
    return this;
  }
  pause() {
    this.paused = true;
    return this;
  }
  write(data: string) {
    this.written.push(data);
    return true;
  }
  get screen(): string {
    const last = [...this.written].reverse().find((chunk) => chunk.includes('\u001b[H')) ?? '';
    return stripAnsi(last);
  }
}

describe('interactive terminal view', () => {
  async function startUi(h?: Harness) {
    const harness = h ?? (await busyHarness());
    const tty = new FakeTty();
    const onExit = vi.fn();
    const ui = new TerminalUI({
      session: harness.session,
      stdin: tty,
      stdout: tty,
      version: '9.9.9',
      dashboardUrl: 'http://localhost:4321',
      color: false,
      onExit,
    });
    ui.start();
    const type = (text: string) => {
      ui.handleInput(text);
      ui.renderNow();
    };
    return { h: harness, tty, ui, onExit, type };
  }

  it('takes over the terminal on start and gives it back exactly as it was on stop', async () => {
    const { tty, ui } = await startUi();
    expect(tty.rawMode).toBe(true);
    expect(tty.paused).toBe(false);
    expect(tty.written[0]).toBe('\u001b[?1049h\u001b[?7l\u001b[2J\u001b[H');
    expect(tty.screen).toContain('strayps v9.9.9');

    ui.stop();
    expect(tty.rawMode).toBe(false);
    expect(tty.paused).toBe(true);
    expect(tty.written.at(-1)).toBe('\u001b[?7h\u001b[?25h\u001b[?1049l');
    expect(tty.listenerCount('data')).toBe(0);
    expect(tty.listenerCount('resize')).toBe(0);

    const writes = tty.written.length;
    ui.stop();
    ui.handleInput('exit\r');
    expect(tty.written.length).toBe(writes);
  });

  it('quits on exit, quit, q, Ctrl+C and Ctrl+D', async () => {
    for (const [keys, reason] of [['exit\r', 'command'], ['quit\r', 'command'], ['q\r', 'command'], ['\u0003', 'ctrl-c'], ['\u0004', 'ctrl-d']] as const) {
      const { ui, onExit, type } = await startUi();
      type(keys);
      expect(onExit, keys).toHaveBeenCalledTimes(1);
      expect(onExit).toHaveBeenCalledWith(reason);
      type('\u0003');
      expect(onExit).toHaveBeenCalledTimes(1);
      ui.stop();
    }
  });

  it('quits on Ctrl+C from any state, and Ctrl+D only on an empty line', async () => {
    const { ui, onExit, type } = await startUi();
    type('kill 30');
    type('\u0004');
    expect(onExit).not.toHaveBeenCalled();
    type('0\r');
    expect(ui.isActive()).toBe(true);
    type('\u0003');
    expect(onExit).toHaveBeenCalledWith('ctrl-c');
    ui.stop();
  });

  it('edits the command line: typing, backspace, clear, history, pasted text', async () => {
    const { tty, ui, type, h } = await startUi();
    type('kill 30x');
    expect(tty.screen).toContain('› kill 30x');
    type('\u007f');
    type('0');
    expect(tty.screen).toContain('› kill 300');
    type('\r');
    expect(tty.screen).toContain('? Terminate PID 300');
    type('n');
    expect(h.kills).toEqual([]);

    type('\u001b[A');
    expect(tty.screen).toContain('› kill 300');
    type('\u0015');
    expect(tty.screen).not.toContain('› kill 300');
    type('abc def\u0017');
    expect(tty.screen).toContain('› abc');
    type('\u001b');
    expect(tty.screen).not.toContain('› abc');
    // arrow keys, function keys and mouse reports are not text
    type('\u001b[C\u001b[D\u001bOP\u001b[<0;10;10M');
    expect(tty.screen).toMatch(/› {5,}/);
    ui.stop();
  });

  it('shows pasted bidirectional controls in the command line as "?"', async () => {
    // printable to the input handler, but they would turn the shown text around
    const { tty, ui, type } = await startUi();
    type('kill 3‮00⁦');
    const frame = tty.written.at(-1) ?? '';
    expect(frame).not.toMatch(/[؜‎‏‪-‮⁦-⁩]/);
    expect(tty.screen).toContain('› kill 3?00?');

    // a pure frame gets the same treatment, escape sequences included
    const h = createHarness();
    const lines = renderFrame({
      snapshot: h.session.getSnapshot(), cols: 80, rows: 24, version: '9.9.9', dashboardUrl: null, demo: false,
      input: 'kill \u001b[2J\u001b]0;x\u0007‮1', notice: null, confirmPrompt: null, overlay: null,
      palette: createPalette(false), now: Date.now(),
    }).lines;
    for (const line of lines) expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f‪-‮]/);
    expect(lines.at(-1)).toContain('› kill ?[2J?]0;x??1');
    ui.stop();
  });

  it('does not take yes for a session whose processes do not all fit on the screen', async () => {
    const procs = [{ pid: 300, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '01:00:00' }];
    for (let i = 1; i <= 30; i++) {
      procs.push({ pid: 300 + i, ppid: 300, name: 'node', cmd: `node /x/node_modules/.bin/mcp-server-${i}`, etime: '01:00:00' } as never);
    }
    const h = createHarness({ procs });
    await h.monitor.scan();
    const { tty, ui, type } = await startUi(h);
    type('kill 300\r');
    expect(tty.screen).toContain('ENDS WHEN YOU ANSWER y');
    expect(tty.screen).toContain('more do not fit');
    type('y');
    expect(h.kills).toEqual([]);
    expect(tty.screen).toContain('Nothing was ended');

    // one row short of all 31 lines (6 rows of frame, 3 of the question): Y is refused like y
    tty.rows = 39;
    type('kill 300\r');
    expect(tty.screen).toContain('more do not fit');
    type('Y');
    expect(h.kills).toEqual([]);
    expect(tty.screen).toContain('Nothing was ended: 2 of the processes did not fit on the screen');

    // with room for exactly every line, the same answer ends the session
    tty.rows = 40;
    type('kill 300\r');
    expect(tty.screen).not.toContain('more do not fit');
    expect(tty.screen).toContain('PID 330  mcp');
    type('y');
    expect(h.kills.map((k) => k.pid)).toHaveLength(31);
    ui.stop();
  });

  it('says that pause needs a current repository, and refuses to end the agent strayps runs under, without a question', async () => {
    const { tty, ui, type, h } = await startUi(await noRepositoryHarness());
    type('pause\r');
    expect(tty.screen).toContain(NO_REPOSITORY_PAUSE);
    expect(NO_REPOSITORY_PAUSE.length + 1).toBeLessThanOrEqual(80);
    expect(tty.screen).not.toContain('[y/N]');
    type('y');
    expect(h.kills).toEqual([]);
    ui.stop();

    const under = await startUi(await underAgentHarness());
    under.type('kill 500\r');
    expect(under.tty.screen).toContain('PID 500 started this strayps, so strayps does not end it.');
    expect(under.tty.screen).not.toContain('[y/N]');
    under.type('y');
    expect(under.h.kills).toEqual([]);
    under.ui.stop();
  });

  it('refuses kill without a question while the last scan failed, and still offers pause', async () => {
    const tui = await startUi(await busyHarness());
    tui.h.setTableReadable(false);
    await tui.h.monitor.scan();
    tui.type('kill 300\r');
    expect(tui.tty.screen).toContain(LIST_OUTDATED);
    expect(LIST_OUTDATED.length + 1).toBeLessThanOrEqual(80);
    expect(tui.tty.screen).not.toContain('[y/N]');
    tui.type('y');
    expect(tui.h.kills).toEqual([]);
    tui.ui.stop();

    const h = await busyHarness();
    h.setTableReadable(false);
    await h.monitor.scan();
    expect(runCommand(h.session, parseCommand('kill 300'))).toEqual({ message: LIST_OUTDATED, level: 'error' });
    // the emergency brake stays: pause still asks (maintainer decision 30.11.2026)
    expect(runCommand(h.session, parseCommand('pause')).confirm?.prompt).toContain('Pause');
    expect(h.kills).toEqual([]);
  });

  it('says that pause holds, not ends, in the question and when it refuses yes', async () => {
    // The question for pause said "ENDS WHEN YOU ANSWER y" and "Nothing was ended" (external audit, 21.11.2026)
    const procs = [{ pid: 100, name: 'claude', cmd: 'claude', etime: '01:00:00' }];
    for (let i = 1; i <= 30; i++) {
      procs.push({ pid: 100 + i, ppid: 100, name: 'node', cmd: `node /x/node_modules/.bin/mcp-server-${i}`, etime: '01:00:00' } as never);
    }
    const h = createHarness({ procs });
    h.procs[0].cwd = h.dir;
    await h.monitor.scan();
    const { tty, ui, type } = await startUi(h);
    type('pause\r');
    expect(tty.screen).toContain('HELD WHEN YOU ANSWER y');
    expect(tty.screen).not.toMatch(/ENDS WHEN|y ends them/);
    type('y');
    expect(h.kills).toEqual([]);
    expect(tty.screen).toContain('Nothing was paused');
    expect(tty.screen).not.toContain('Nothing was ended');

    tty.rows = 50;
    type('pause\r');
    expect(tty.screen).toContain('y holds them');
    type('y');
    expect(h.kills.filter((k) => k.signal === 'SIGSTOP')).toHaveLength(31);
    h.session.resume();
    ui.stop();
  });

  it('asks y/N before destructive commands and treats everything but y as no', async () => {
    const { tty, ui, type, h } = await startUi();
    type('kill 300\r');
    expect(tty.screen).toContain('? Terminate PID 300');
    expect(tty.screen).toContain('[y/N]');
    type('n');
    expect(tty.screen).toContain('Cancelled — nothing was changed');
    expect(h.kills).toEqual([]);

    type('kill 300\r');
    type('\r');
    expect(h.kills).toEqual([]);
    type('kill 300\r');
    type('\u001b');
    expect(h.kills).toEqual([]);
    // an arrow key, a function key or a mouse report is no answer either
    for (const sequence of ['\u001b[A', '\u001bOP', '\u001b[<0;10;10M']) {
      type('kill 300\r');
      type(sequence);
      expect(tty.screen, JSON.stringify(sequence)).toContain('Cancelled — nothing was changed');
    }
    expect(h.kills).toEqual([]);

    type('kill 300\r');
    type('y');
    expect(h.kills).toEqual([{ pid: 300, signal: 'SIGTERM' }]);
    expect(tty.screen).toContain('Sent SIGTERM to PID 300');

    type('pause\r');
    type('Y');
    expect(h.kills.at(-1)).toEqual({ pid: 100, signal: 'SIGSTOP' });
    type('resume\r');
    expect(h.kills.at(-1)).toEqual({ pid: 100, signal: 'SIGCONT' });
    ui.stop();
  });

  it('shows help and the process list until the next key, without acting on that key', async () => {
    const { tty, ui, type, onExit } = await startUi();
    type('help\r');
    expect(tty.screen).toContain('COMMANDS');
    type('q');
    expect(tty.screen).not.toContain('COMMANDS');
    expect(tty.screen).not.toContain('› q');
    expect(onExit).not.toHaveBeenCalled();

    type('status\r');
    expect(tty.screen).toContain('ALL PROCESSES');
    type('\u001b[B');
    expect(tty.screen).toContain('ACTIVITY');
    ui.stop();
  });

  it('redraws when the session changes and when the window is resized', async () => {
    vi.useFakeTimers();
    const { tty, ui, h } = await startUi();
    h.session.addEvent({ type: 'process-alert', message: 'PID 300 looks left behind', severity: 'warn' });
    await vi.advanceTimersByTimeAsync(60);
    expect(tty.screen).toContain('PID 300 looks left behind');

    tty.columns = 62;
    tty.rows = 14;
    tty.emit('resize');
    for (const line of tty.screen.split('\r\n')) {
      expect(Array.from(line).length).toBeLessThanOrEqual(62);
    }
    ui.stop();
  });
});

describe('plain output', () => {
  function startPlain(h: Harness, options: { quiet?: boolean; withInput?: boolean } = {}) {
    const lines: string[] = [];
    const input = new PassThrough();
    const onExit = vi.fn();
    const reporter = new PlainReporter({
      session: h.session,
      write: (line) => lines.push(line),
      input: options.withInput === false ? undefined : input,
      quiet: options.quiet,
      onExit,
    });
    reporter.start();
    const send = async (text: string) => {
      input.write(text);
      await new Promise((resolve) => setImmediate(resolve));
    };
    return { lines, input, onExit, reporter, send };
  }

  it('prints one line per event', () => {
    const h = createHarness();
    const { lines, reporter } = startPlain(h);
    h.session.addEvent({ type: 'monitor-started', message: 'Watching', severity: 'info' });
    h.session.addEvent({ type: 'process-alert', message: 'PID 7 is frozen', severity: 'warn' });

    expect(lines.slice(-2)[0]).toMatch(/^\d\d:\d\d:\d\d {2}INFO {2}monitor-started {4}Watching$/);
    expect(lines.slice(-2)[1]).toMatch(/WARN {2}process-alert {6}PID 7 is frozen$/);
    const count = lines.length;
    reporter.stop();
    h.session.addEvent({ type: 'process-alert', message: 'after stop', severity: 'warn' });
    expect(lines).toHaveLength(count);
  });

  it('prints only warnings and critical events when asked to keep quiet', () => {
    const h = createHarness();
    const { lines } = startPlain(h, { quiet: true });
    const before = lines.length;
    h.session.addEvent({ type: 'monitor-started', message: 'Watching', severity: 'info' });
    h.session.addEvent({ type: 'process-alert', message: 'PID 7 is frozen', severity: 'warn' });
    expect(lines.slice(before)).toHaveLength(1);
    expect(lines.at(-1)).toContain('process-alert');
  });

  it('names every process of an agent session before it asks', async () => {
    const h = createHarness({
      procs: [
        { pid: 300, name: 'claude', cmd: 'claude', cwd: OTHER, rssKb: 128_000, etime: '01:00:00' },
        { pid: 301, ppid: 300, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', rssKb: 40_000, etime: '01:00:00' },
      ],
    });
    await h.monitor.scan();
    const { lines, send } = startPlain(h, { quiet: true });
    await send('kill 300\n');
    const asked = lines.findIndex((line) => line.includes('End PID 300 and the 1 process it started'));
    expect(lines.slice(asked - 2, asked)).toEqual(['  PID 300  agent  claude  /work/other-repo  125 MB', '  PID 301  mcp  mcp-server-git  39 MB']);
    expect(h.kills).toEqual([]);
  });

  it('says that pause needs a current repository, and refuses to end the agent strayps runs under, without a question', async () => {
    const h = await noRepositoryHarness();
    const { lines, send } = startPlain(h);
    await send('pause\n');
    await send('yes\n');
    expect(lines.join('\n')).toContain(NO_REPOSITORY_PAUSE);
    expect(lines.join('\n')).not.toContain('Type "yes"');
    expect(h.kills).toEqual([]);

    const under = await underAgentHarness();
    const plain = startPlain(under);
    await plain.send('kill 500\n');
    await plain.send('yes\n');
    expect(plain.lines.join('\n')).toContain(STARTED_STRAYPS_500);
    expect(plain.lines.join('\n')).not.toContain('Type "yes"');
    expect(under.kills).toEqual([]);
  });

  it('refuses kill without a question while the last scan failed', async () => {
    const h = await busyHarness();
    h.setTableReadable(false);
    await h.monitor.scan();
    const plain = startPlain(h);
    await plain.send('kill 300\n');
    await plain.send('yes\n');
    expect(plain.lines.join('\n')).toContain(LIST_OUTDATED);
    expect(plain.lines.join('\n')).not.toContain('Type "yes"');
    expect(h.kills).toEqual([]);
  });

  it('accepts commands line by line and stops on exit', async () => {
    const h = await busyHarness();
    const { lines, onExit, send } = startPlain(h);

    await send('status\n');
    expect(lines.join('\n')).toMatch(/300\s+STALE\s+ELSEWHERE/);
    await send('help\n');
    expect(lines.join('\n')).toContain('kill <pid>');
    await send('nonsense\n');
    expect(lines.at(-1)).toContain('Unknown command');

    expect(onExit).not.toHaveBeenCalled();
    await send('exit\n');
    expect(onExit).toHaveBeenCalledWith('command');
  });

  it('needs a typed "yes" for destructive commands', async () => {
    const h = await busyHarness();
    const { lines, send } = startPlain(h);

    await send('kill 300\n');
    expect(lines.at(-1)).toContain('Type "yes"');
    await send('maybe\n');
    expect(lines.at(-1)).toContain('Cancelled');
    expect(h.kills).toEqual([]);

    // the next line is a new command, not a late answer
    await send('yes\n');
    expect(h.kills).toEqual([]);

    // only "yes" or "y" is a yes: an empty line, a word that starts like it, or no is not
    for (const answer of ['', '   ', 'yep', 'ye', 'yes please', 'y es', 'no', 'n']) {
      await send('kill 300\n');
      await send(`${answer}\n`);
      expect(lines.at(-1), JSON.stringify(answer)).toBe('Cancelled — nothing was changed.');
    }
    expect(h.kills).toEqual([]);

    // in any case and with blanks around it, as typed into a terminal
    await send('kill 300\n  Y  \n');
    expect(h.kills).toEqual([{ pid: 300, signal: 'SIGTERM' }]);
  });

  it('keeps running when its input ends', async () => {
    const h = createHarness();
    const { lines, input, onExit } = startPlain(h);
    input.end();
    await new Promise((resolve) => setImmediate(resolve));

    const before = lines.length;
    h.session.addEvent({ type: 'process-alert', message: 'still here', severity: 'warn' });
    expect(onExit).not.toHaveBeenCalled();
    expect(lines.length).toBe(before + 1);
  });
});

describe('strayps status', () => {
  const scanned = async (lister: () => Promise<RawProcessInfo[]>, watchedSec = 0) => {
    const configManager = new ConfigManager(null, undefined, { readOnly: true, globalConfigPath: null });
    const processMonitor = new ProcessMonitor({ rootDir: null, selfPid: 999_999, processLister: lister, processKiller: () => false });
    const session = new MonitorSession({ rootDir: null, configManager, processMonitor });
    await processMonitor.scan(5_000_000);
    if (watchedSec > 0) await processMonitor.scan(5_000_000 + watchedSec * 1000);
    return session;
  };
  const statusOf = async (lister: () => Promise<RawProcessInfo[]>) => {
    const session = await scanned(lister);
    const snapshot = session.getSnapshot();
    session.dispose();
    return snapshot;
  };
  /** What `strayps status` says between the repository and the table. */
  const summary = (snapshot: StatusSnapshot) => {
    const lines = statusOutput(snapshot, createPalette(false), 120).split('\n').slice(4);
    return lines.slice(0, lines.indexOf(''));
  };

  // 23.12.2026: `strayps watch` called processes STALE of which `strayps status` said "0 stale/frozen"
  const old = { cwd: '/work/other', cpu: 0, cpuTimeSec: 1, rssKb: 10_240, etime: '07:00:00' };
  const oldTable: RawProcessInfo[] = [
    { pid: 100, ppid: 90, pgid: 100, name: 'claude', cmd: 'claude', ...old },
    // waits for its agent, and turns stale with it
    { pid: 101, ppid: 100, pgid: 100, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-git', ...old },
    { pid: 200, ppid: 91, pgid: 200, name: 'codex', cmd: 'codex', ...old },
    // orphaned: that is known at once
    { pid: 300, ppid: 1, pgid: 50, name: 'node', cmd: 'node /x/node_modules/.bin/mcp-server-fetch', ...old },
  ];

  it('says for how many processes one scan cannot tell whether they are stale, instead of "0 stale"', async () => {
    expect(summary(await statusOf(async () => oldTable))).toEqual([
      '  Processes:   4 monitored (~40.0 MB) · 1 frozen (~10.0 MB)',
      '  Stale:       not known for 3 processes older than 6 h.',
      '               strayps watch tells after 10 minutes which of them are idle.',
    ]);
    expect(summary(await statusOf(async () => oldTable.slice(2))).slice(1)).toEqual([
      '  Stale:       not known for 1 process older than 6 h.',
      '               strayps watch tells after 10 minutes whether it is idle.',
    ]);
    // nothing is old enough to be stale: then "stale/frozen" is what one scan can count
    expect(summary(await statusOf(async () => oldTable.map((p) => ({ ...p, etime: '01:00:00' }))))).toEqual([
      '  Processes:   4 monitored (~40.0 MB) · 1 stale/frozen (~10.0 MB)',
    ]);
  });

  it('names the configured age, not the default', async () => {
    const snapshot = await statusOf(async () => oldTable.slice(2));
    const config = { ...snapshot.config, limits: { ...snapshot.config.limits, staleSessionHours: 2 } };
    expect(summary({ ...snapshot, config })[1]).toBe('  Stale:       not known for 1 process older than 2 h.');
  });

  it('sends nobody from a running watch to strayps watch: its status command counts what is stale by now', async () => {
    for (const [watchedSec, count] of [[0, '1 stale/frozen (~10.0 MB)'], [STALE_QUIET_SEC, '4 stale/frozen (~40.0 MB)']] as const) {
      const session = await scanned(async () => oldTable, watchedSec);
      const lines: string[] = [];
      const input = new PassThrough();
      const reporter = new PlainReporter({ session, write: (line) => lines.push(line), input, onExit: vi.fn() });
      reporter.start();
      input.write('status\n');
      await new Promise((resolve) => setImmediate(resolve));
      expect(lines).toContain(`  Processes:   4 monitored (~40.0 MB) · ${count}`);
      expect(lines.join('\n')).not.toContain('strayps watch tells');
      // For how many it cannot tell yet, and when it will: "1 stale/frozen" read as the whole
      // answer for the first ten minutes (audit, 28.12.2026)
      expect(lines.filter((line) => /^ +(Stale:|Known once)/.test(line))).toEqual(
        watchedSec === 0
          ? [
              '  Stale:       not known yet for 3 processes older than 6 h.',
              '               Known once strayps has watched them for 10 minutes.',
            ]
          : [],
      );
      reporter.stop();
      session.dispose();
    }
  });

  it('says in the full-screen view for how many processes stale is not known yet, at any width', async () => {
    const screenOf = async (table: RawProcessInfo[], watchedSec: number, view: Partial<FrameView> = {}) => {
      const session = await scanned(async () => table, watchedSec);
      const frame = renderFrame({
        snapshot: session.getSnapshot(),
        cols: 120,
        rows: 34,
        version: '9.9.9',
        dashboardUrl: null,
        demo: false,
        input: '',
        notice: null,
        confirmPrompt: null,
        overlay: null,
        palette: createPalette(false),
        now: 0,
        ...view,
      });
      session.dispose();
      for (const line of frame.lines) expect(line.length).toBeLessThanOrEqual(view.cols ?? 120);
      return frame.lines.join('\n');
    };
    const sessionsOnly = oldTable.slice(0, 3);
    const note = 'stale not known yet for 3 (takes 10m)';

    // Wide, and one metric per line at 80 columns
    for (const cols of [120, 80]) {
      expect(await screenOf(sessionsOnly, 0, { cols })).toContain(`LEFT BEHIND none seen · ${note}`);
      expect(await screenOf(oldTable, 0, { cols })).toContain(`LEFT BEHIND 1 stale/frozen · ~10 MB · ${note}`);
      // Watched for ten minutes: what is stale is counted, and the note goes
      const later = await screenOf(oldTable, STALE_QUIET_SEC, { cols });
      expect(later).toContain('LEFT BEHIND 4 stale/frozen · ~40 MB');
      expect(later).not.toContain('not known yet');
    }
    // Nothing old: "none seen" stays as it was, in two columns at 120
    expect(await screenOf(sessionsOnly.map((p) => ({ ...p, etime: '01:00:00' })), 0)).toMatch(/LEFT BEHIND none seen {2,}PAUSED/);
    // When LEFT BEHIND is too wide for a half-width column (e.g. stale-unknown note + frozen at 104
    // or 120 columns), metrics stack into four rows so PAUSED is never clipped off the right edge.
    const pausedSnapshot = (await scanned(async () => oldTable, 0));
    const snapshotWithPaused = {
      ...pausedSnapshot.getSnapshot(),
      processes: pausedSnapshot.getSnapshot().processes.map((p, idx) => (idx < 2 ? { ...p, paused: true } : p)),
    };
    pausedSnapshot.dispose();
    for (const cols of [104, 120]) {
      const frame = renderFrame({
        snapshot: snapshotWithPaused,
        cols,
        rows: 34,
        version: '9.9.9',
        dashboardUrl: null,
        demo: false,
        input: '',
        notice: null,
        confirmPrompt: null,
        overlay: null,
        palette: createPalette(false),
        now: 0,
      });
      for (const line of frame.lines) expect(line.length).toBeLessThanOrEqual(cols);
      const out = frame.lines.join('\n');
      expect(out).toContain(`LEFT BEHIND 1 stale/frozen · ~10 MB · ${note}`);
      expect(out).toContain('PAUSED     2 held — resume continues them');
    }
    // Wide enough for both pairs: two aligned columns with MCP and PAUSED at the same offset
    const wideFrame = renderFrame({
      snapshot: snapshotWithPaused,
      cols: 160,
      rows: 34,
      version: '9.9.9',
      dashboardUrl: null,
      demo: false,
      input: '',
      notice: null,
      confirmPrompt: null,
      overlay: null,
      palette: createPalette(false),
      now: 0,
    });
    const row1 = wideFrame.lines.find((l) => l.includes('AGENTS'))!;
    const row2 = wideFrame.lines.find((l) => l.includes('LEFT BEHIND'))!;
    expect(row1.indexOf('MCP')).toBe(81);
    expect(row2.indexOf('PAUSED')).toBe(81);
    expect(row2).toContain('PAUSED     2 held — resume continues them');

    // The one status line of a small terminal, and the list behind "status"
    expect(await screenOf(sessionsOnly, 0, { cols: 58 })).toContain(` 2 agents · 1 MCP · ${note}`);
    expect(await screenOf(oldTable, 0, { cols: 160, overlay: 'processes' })).toContain(`1 stale/frozen (~10 MB) · ${note}`);
  });

  it('fails when the process table cannot be read, instead of reporting a machine without agents', async () => {
    // It printed "No agent or MCP processes found." and exited with 0 (audit 2.A, 30.11.2026)
    const snapshot = await statusOf(async () => {
      throw new Error('process table could not be read (ps: EAGAIN)');
    });
    expect(statusScanFailure(snapshot)).toBe('Process scan failed: process table could not be read (ps: EAGAIN)');
  });

  it('ends with an error instead of printing a table when the scan failed', async () => {
    const failed = await statusOf(async () => {
      throw new Error('process table could not be read (ps: EAGAIN)');
    });
    expect(() => statusOutput(failed, createPalette(false), 120)).toThrow(CliError);
    expect(() => statusOutput(failed, createPalette(false), 120)).toThrow('Process scan failed: process table could not be read');
    const read = await statusOf(async () => []);
    expect(statusOutput(read, createPalette(false), 120)).toContain('No agent or MCP processes found.');
  });

  it('reports an empty table it could read as no processes found', async () => {
    const snapshot = await statusOf(async () => []);
    expect(statusScanFailure(snapshot)).toBeUndefined();
    expect(formatStatusReport(snapshot, createPalette(false)).join('\n')).toContain('No agent or MCP processes found.');
  });
});

describe('leaving strayps while a process is being ended', () => {
  it('names what it waits for on exit and how to stop waiting, in a terminal and in a background job', () => {
    expect(terminationWaitLine([], 3000)).toBeNull();
    expect(terminationWaitLine([300], 3000)).toBe(
      'Waiting up to 3s for PID 300 to exit after SIGTERM (SIGKILL if it does not); stop again (Ctrl+C or kill -TERM) to leave it running.',
    );
    expect(terminationWaitLine([300, 301], 2500)).toContain('Waiting up to 3s for PID 300, 301 ');
    expect(terminationWaitLine([300, 301], 2500)).toContain('to leave them running.');
  });

  it('stops waiting on a second stop without sending SIGKILL, and names what may still run', async () => {
    vi.useFakeTimers();
    const h = createHarness({ procs: [{ pid: 300, name: 'claude', cmd: 'claude', cwd: OTHER, etime: '01:00:00' }] });
    // it ignores SIGTERM
    h.stubborn.add(300);
    await h.monitor.scan();
    expect(h.session.killProcess(300)).toEqual({ ok: true, pid: 300 });
    h.monitor.stop();
    void h.monitor.settleTerminations();
    await vi.advanceTimersByTimeAsync(1_000);

    const lines: string[] = [];
    stopWaiting(h.monitor, (line) => lines.push(line));
    expect(lines).toEqual(['Stopped waiting: SIGTERM was sent to PID 300, which may still be running.']);
    expect(h.kills).toEqual([{ pid: 300, signal: 'SIGTERM' }]);

    // stdout full or closed: the line is dropped, the stop goes on
    expect(() =>
      stopWaiting(h.monitor, () => {
        throw Object.assign(new Error('write EAGAIN'), { code: 'EAGAIN' });
      }),
    ).not.toThrow();
    expect(h.kills).toEqual([{ pid: 300, signal: 'SIGTERM' }]);
  });

  it('says nothing on a second stop when nothing is being ended', async () => {
    const h = await busyHarness();
    const lines: string[] = [];
    stopWaiting(h.monitor, (line) => lines.push(line));
    expect(lines).toEqual([]);
  });
});
