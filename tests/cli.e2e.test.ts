import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import * as library from '../src/index.js';
import { cleanupTmpDirs, makeRepoDir, makeTmpDir, read, writeFiles } from './helpers/harness.js';

/**
 * End-to-end: the real CLI entry point in a child process, driven the way a shell,
 * a pipe or an agent's background task drives it (no terminal, so plain output).
 *
 * Every run that could reach processes uses --demo, which has its own fake process table.
 */
const repoRoot = path.resolve(__dirname, '..');
const cliEntry = path.join(repoRoot, 'src/cli.ts');
const packageVersion = (JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf-8')) as { version: string }).version;

interface Run {
  child: ChildProcessWithoutNullStreams;
  output: () => string;
  waitFor: (text: string | RegExp, timeoutMs?: number) => Promise<void>;
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

const children: ChildProcessWithoutNullStreams[] = [];
const servers: http.Server[] = [];

afterEach(async () => {
  for (const child of children.splice(0, children.length)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const server of servers.splice(0, servers.length)) {
    await new Promise((resolve) => server.close(resolve));
  }
  cleanupTmpDirs();
});

function runCli(args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Run {
  const child = spawn(process.execPath, ['--import', 'tsx', cliEntry, ...args], {
    cwd: options.cwd ?? repoRoot,
    env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: undefined, ...options.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  }) as ChildProcessWithoutNullStreams;
  children.push(child);

  let buffer = '';
  child.stdout.on('data', (chunk: Buffer) => (buffer += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (buffer += chunk.toString()));
  // closing our end of stdin must not surface as an EPIPE in the test
  child.stdin.on('error', () => {});

  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });

  const waitFor = async (text: string | RegExp, timeoutMs = 10_000) => {
    const started = Date.now();
    const found = () => (typeof text === 'string' ? buffer.includes(text) : text.test(buffer));
    while (!found()) {
      if (Date.now() - started > timeoutMs) {
        throw new Error(`timed out waiting for ${String(text)}; output so far:\n${buffer}`);
      }
      if (child.exitCode !== null) {
        throw new Error(`process exited (${child.exitCode}) before printing ${String(text)}:\n${buffer}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };

  return { child, output: () => buffer, waitFor, exit };
}

/**
 * The exit status, or "still running" when the CLI has not exited within `ms`: a run that should
 * have stopped at once fails on an assertion, not on the test timeout (afterEach ends it).
 */
function exitWithin(run: Run, ms = 10_000): Promise<{ code: number | null; signal: NodeJS.Signals | null } | 'still running'> {
  return Promise.race([
    run.exit,
    new Promise<'still running'>((resolve) => setTimeout(() => resolve('still running'), ms).unref()),
  ]);
}

const READY = 'Limits:';

describe('strayps CLI', () => {
  it('reports the version from package.json', async () => {
    const run = runCli(['--version']);
    expect(await run.exit).toEqual({ code: 0, signal: null });
    expect(run.output().trim()).toBe(packageVersion);
  });

  it('keeps its version in package.json only, never as a literal in the sources', () => {
    // one source per fact: a copied version string goes stale with the next release
    const literal = new RegExp(`(?<![\\w.])v?${packageVersion.replaceAll('.', '\\.')}(?![\\w.])`);
    const sources = fs
      .readdirSync(path.join(repoRoot, 'src'), { recursive: true, encoding: 'utf-8' })
      .filter((file) => /\.(ts|html)$/.test(file));
    expect(sources.length).toBeGreaterThan(10);
    for (const file of sources) {
      expect(fs.readFileSync(path.join(repoRoot, 'src', file), 'utf-8'), file).not.toMatch(literal);
    }
  });

  it('stops with a one-line error for a missing directory, a file and a bad port', async () => {
    const dir = makeRepoDir();
    writeFiles(dir, { 'a.ts': 'a\n' });
    // --demo: should a check ever let one through, it watches the fake process table, not this machine
    const cases: Array<[string[], string]> = [
      [['watch', path.join(dir, 'missing'), '--demo', '--no-dashboard'], 'Directory not found'],
      [['watch', path.join(dir, 'a.ts'), '--demo', '--no-dashboard'], 'Not a directory'],
      [['watch', dir, '--demo', '--no-dashboard', '--port', 'banana'], 'Invalid --port "banana"'],
      [['watch', dir, '--demo', '--no-dashboard', '--port', '70000'], 'Invalid --port "70000"'],
      [['watch', dir, '--demo', '--no-dashboard', '--port', '65536'], 'Invalid --port "65536"'],
      [['watch', dir, '--demo', '--no-dashboard', '--port', '80.5'], 'Invalid --port "80.5"'],
      [['status', path.join(dir, 'missing')], 'Directory not found'],
    ];
    const runs = cases.map(([args]) => runCli(args));
    const results = await Promise.all(runs.map((run) => exitWithin(run)));

    cases.forEach(([args, message], index) => {
      const output = runs[index].output();
      expect(results[index], args.join(' ')).toEqual({ code: 1, signal: null });
      expect(output).toContain(`strayps: ${message}`);
      expect(output, 'no stack trace').not.toMatch(/\n\s+at /);
      expect(output.trim().split('\n')).toHaveLength(1);
    });
  });

  it('takes every port up to 65535', async () => {
    const dir = makeRepoDir();
    const run = runCli(['watch', dir, '--demo', '--no-dashboard', '--port', '65535']);
    await run.waitFor(READY);
    expect(run.output()).not.toContain('Invalid --port');
    run.child.stdin.write('exit\n');
    expect(await run.exit).toEqual({ code: 0, signal: null });
  });

  it('never lets a directory name rewrite its output', async () => {
    // the name of the directory it watches reaches the header, the log and the summary
    const parent = makeTmpDir();
    const dir = path.join(parent, 'repo\u001b]0;pwned\u0007\u001b[2J‮');
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    const run = runCli(['watch', dir, '--demo', '--no-dashboard']);
    await run.waitFor(READY);
    await run.waitFor('process-alert');
    run.child.stdin.write('status\n');
    await run.waitFor(/48110\s+\w+\s+THIS REPO/);
    run.child.stdin.write('exit\n');
    expect(await run.exit).toEqual({ code: 0, signal: null });

    const output = run.output();
    expect(output).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮]/);
    expect(output).toContain('repo?]0;pwned??[2J?');
    expect(output).toMatch(/Repo: {8}.*repo\?\]0;pwned\?\?\[2J\?/);
    expect(output).toMatch(/strayps stopped after \d+s — .*repo\?\]0;pwned\?\?\[2J\?/);
  });

  it('stops when "exit" is typed, and summarizes the session', async () => {
    const dir = makeRepoDir();
    const run = runCli(['watch', dir, '--demo', '--no-dashboard']);
    await run.waitFor(READY);
    expect(run.output()).toContain('DEMO');
    expect(run.output()).toContain('Dashboard:   off');
    expect(run.output()).toContain('"exit" stops strayps');

    await run.waitFor('process-alert');
    run.child.stdin.write('exit\n');

    expect(await run.exit).toEqual({ code: 0, signal: null });
    expect(run.output()).toContain('Shutting down strayps (command)');
    expect(run.output()).toMatch(/strayps stopped after \d+s/);
    // "1 process alerts" was printed for a single alert: the noun follows the count
    expect(run.output()).toMatch(
      /  (?:1 process alert|(?:0|[2-9]|\d{2,}) process alerts) · (?:1 process|(?:0|[2-9]|\d{2,}) processes) terminated/,
    );
    expect(run.output()).not.toMatch(/file edits|protected-file|checkpoint/);
  });

  it('shows alerts and command results as log lines', async () => {
    const dir = makeRepoDir();
    const run = runCli(['watch', dir, '--demo', '--no-dashboard']);
    await run.waitFor(READY);

    await run.waitFor(/CRIT {2}process-alert {6}FROZEN: PID 31902/);
    // files are not watched: the old command says where to go instead of asking
    run.child.stdin.write('revert session.ts\n');
    await run.waitFor('Files are not watched any more: use git, or the checkpoints of your agent');
    expect(run.output()).not.toContain('Type "yes"');

    run.child.stdin.write('status\n');
    // old and idle, but watched for less than ten minutes: not called stale yet
    await run.waitFor(/31877\s+IDLE\s+ELSEWHERE/);
    await run.waitFor(/31902\s+FROZEN/);
    run.child.stdin.write('kill 31877\n');
    await run.waitFor('Type "yes"');
    run.child.stdin.write('yes\n');
    await run.waitFor('Sent SIGTERM to PID 31877');
    run.child.stdin.write('pause\n');
    await run.waitFor("Pause 3 processes of this repo's agents");
    run.child.stdin.write('yes\n');
    await run.waitFor('Paused 3 processes; type resume to continue');
    run.child.stdin.write('resume\n');
    await run.waitFor('Resumed 3 processes');
    run.child.stdin.write('quit\n');
    expect((await run.exit).code).toBe(0);
    expect(run.output()).not.toContain('Continued the');
  });

  it('stops at once after a kill in the demo, without a wait or SIGKILL, with exit code 0', async () => {
    // strayps waits out the SIGTERM grace period on exit only while a process is still there; the
    // demo's processes are gone at once, so this guards the exit path, not the wait (tested in
    // process-kill and terminal-ui)
    const dir = makeRepoDir();
    const run = runCli(['watch', dir, '--demo', '--no-dashboard']);
    await run.waitFor(READY);
    run.child.stdin.write('kill 31877\n');
    await run.waitFor('Type "yes"');
    run.child.stdin.write('yes\n');
    await run.waitFor('Sent SIGTERM to PID 31877');
    const asked = Date.now();
    run.child.stdin.write('exit\n');
    expect(await exitWithin(run, 2_500)).toEqual({ code: 0, signal: null });
    expect(Date.now() - asked).toBeLessThan(2_500);
    expect(run.output()).not.toContain('SIGKILL');
    expect(run.output()).not.toContain('Waiting');
  });

  it('keeps holding the demo processes across scans, so resume continues them later', async () => {
    // The demo's processes had a fixed age: two seconds after pause they looked like new processes
    // under the same PIDs, pause forgot them, and resume said "Nothing is paused"
    const dir = makeRepoDir();
    const run = runCli(['watch', dir, '--demo', '--no-dashboard']);
    await run.waitFor(READY);
    run.child.stdin.write('pause\n');
    await run.waitFor("Pause 3 processes of this repo's agents");
    run.child.stdin.write('yes\n');
    await run.waitFor('Paused 3 processes; type resume to continue');
    // two scans (every 2 s) after the hold
    await new Promise((resolve) => setTimeout(resolve, 4_500));
    run.child.stdin.write('resume\n');
    await run.waitFor('Resumed 3 processes');
    expect(run.output()).not.toContain('Nothing is paused');
    run.child.stdin.write('exit\n');
    expect((await run.exit).code).toBe(0);
  }, 30_000);

  it('says on exit that it continued what it held', async () => {
    const dir = makeRepoDir();
    const run = runCli(['watch', dir, '--demo', '--no-dashboard']);
    await run.waitFor(READY);
    run.child.stdin.write('pause\n');
    // the processes are named one per line before the question
    await run.waitFor(/PID 48110 {2}agent {2}claude/);
    run.child.stdin.write('yes\n');
    await run.waitFor('Paused 3 processes');
    run.child.stdin.write('exit\n');
    expect((await run.exit).code).toBe(0);
    expect(run.output()).toMatch(/Continued the 3 held processes on exit \(PID [\d, ]+\)/);
  });

  it('keeps running when its input closes, and stops cleanly on SIGINT, SIGTERM, SIGHUP and SIGQUIT', async () => {
    const dir = makeRepoDir();
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const) {
      const run = runCli(['watch', dir, '--demo', '--no-dashboard']);
      await run.waitFor(READY);
      run.child.stdin.end();
      await run.waitFor('process-alert');
      expect(run.child.exitCode, 'still running after stdin closed').toBeNull();

      run.child.kill(signal);
      expect(await run.exit, signal).toEqual({ code: 0, signal: null });
      expect(run.output()).toContain(`Shutting down strayps (${signal})`);
      expect(run.output()).toContain('strayps stopped after');
    }
  });

  it('refuses an explicitly chosen port that is taken, and moves on from the default one', async () => {
    const blocker = http.createServer((_req, res) => res.end('other app'));
    servers.push(blocker);
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const taken = (blocker.address() as AddressInfo).port;
    const dir = makeRepoDir();

    const strict = runCli(['watch', dir, '--demo', '--port', String(taken)]);
    expect(await exitWithin(strict)).toEqual({ code: 1, signal: null });
    expect(strict.output()).toContain(`strayps: Port ${taken} is already in use`);
    expect(strict.output()).not.toMatch(/\n\s+at /);

    // the default port, taken: by this test, or already by another program on this machine
    const defaultBlocker = http.createServer((_req, res) => res.end('other app'));
    await new Promise<void>((resolve) => {
      defaultBlocker.once('error', () => resolve());
      defaultBlocker.listen(4321, '127.0.0.1', () => {
        servers.push(defaultBlocker);
        resolve();
      });
    });
    const moved = runCli(['watch', dir, '--demo']);
    await moved.waitFor(READY);
    const port = Number(moved.output().match(/Dashboard: {3}http:\/\/localhost:(\d+)/)?.[1]);
    expect(port).toBeGreaterThan(4321);
    expect(moved.output()).toContain(`Note:        port 4321 was taken, using ${port}`);
    moved.child.stdin.write('exit\n');
    expect(await moved.exit).toEqual({ code: 0, signal: null });
  });

  it('serves the dashboard on the loopback interface only', async () => {
    const dir = makeRepoDir();
    const run = runCli(['watch', dir, '--demo', '--port', '0']);
    await run.waitFor(/Dashboard: {3}http:\/\/localhost:\d+/);
    const port = Number(run.output().match(/Dashboard: {3}http:\/\/localhost:(\d+)/)![1]);

    const status = await fetch(`http://127.0.0.1:${port}/api/status`);
    expect(status.status).toBe(200);
    // read-only: pausing and ending run in the terminal
    const pause = await fetch(`http://127.0.0.1:${port}/api/pause`, { method: 'POST' });
    expect(pause.status).toBe(405);

    run.child.kill('SIGINT');
    expect((await run.exit).code).toBe(0);
  });

  it('creates a config file once and never overwrites it unasked', async () => {
    const dir = makeRepoDir();
    const first = runCli(['init', dir]);
    expect((await first.exit).code).toBe(0);
    const defaults = { agents: [], limits: { mcpSilenceTimeoutSec: 45, staleSessionHours: 6 } };
    expect(JSON.parse(read(dir, '.strayps.json'))).toEqual(defaults);

    writeFiles(dir, { '.strayps.json': '{"agents":["vibe"]}\n' });
    const second = runCli(['init', dir]);
    expect((await second.exit).code).toBe(1);
    expect(second.output()).toContain('already exists');
    expect(read(dir, '.strayps.json')).toContain('vibe');

    const forced = runCli(['init', dir, '--force']);
    expect((await forced.exit).code).toBe(0);
    expect(JSON.parse(read(dir, '.strayps.json'))).toEqual(defaults);
  });

  it('treats a link or a directory where the config file goes as present, and fails without a stack trace', async () => {
    // A link to nowhere counted as absent; the write then refused with a raw stack trace, even
    // with --force (external audit, 21.11.2026)
    const dir = makeRepoDir();
    const elsewhere = path.join(makeTmpDir(), 'target.json');
    fs.symlinkSync(elsewhere, path.join(dir, '.strayps.json'));
    const refused = runCli(['init', dir]);
    expect((await refused.exit).code).toBe(1);
    expect(refused.output()).toContain('already exists');
    expect(refused.output()).not.toMatch(/\n\s+at /);

    const forced = runCli(['init', dir, '--force']);
    expect((await forced.exit).code).toBe(0);
    expect(fs.lstatSync(path.join(dir, '.strayps.json')).isFile()).toBe(true);
    expect(fs.existsSync(elsewhere), 'the link target is never written').toBe(false);

    // Same for a link pointing to an existing file: only the link is replaced, the target stays untouched
    const withExistingTarget = makeRepoDir();
    const realTarget = path.join(makeTmpDir(), 'keep.json');
    fs.writeFileSync(realTarget, '{"keep":true}\n');
    fs.symlinkSync(realTarget, path.join(withExistingTarget, '.strayps.json'));
    const forcedExisting = runCli(['init', withExistingTarget, '--force']);
    expect((await forcedExisting.exit).code).toBe(0);
    expect(fs.lstatSync(path.join(withExistingTarget, '.strayps.json')).isFile()).toBe(true);
    expect(fs.readFileSync(realTarget, 'utf-8')).toBe('{"keep":true}\n');

    const withFolder = makeRepoDir();
    fs.mkdirSync(path.join(withFolder, '.strayps.json'));
    const folder = runCli(['init', withFolder, '--force']);
    expect((await folder.exit).code).toBe(1);
    expect(folder.output()).toContain('strayps: Could not write');
    expect(folder.output()).not.toMatch(/\n\s+at /);
    expect(fs.statSync(path.join(withFolder, '.strayps.json')).isDirectory()).toBe(true);
  });

  it('tells the user about problems in the config file at startup', async () => {
    const dir = makeRepoDir();
    writeFiles(dir, { '.strayps.json': '{"mode":"turbo","protectedFiles":[".env*"],"limits":{"staleSessionHours":-1}}' });
    const run = runCli(['watch', dir, '--demo', '--no-dashboard']);
    await run.waitFor(READY);
    await run.waitFor('"mode" no longer exists and is ignored');
    expect(run.output()).toContain('"protectedFiles" no longer exists and is ignored');
    expect(run.output()).toContain('limits.staleSessionHours must be a whole number >= 1 (got -1), using 6');
    expect(run.output()).toContain('stale after 6h');
    run.child.kill('SIGINT');
    await run.exit;
  });
});

describe('strayps config', () => {
  const configFile = (dir: string) => path.join(dir, '.strayps.json');

  it('says that an .agentguard.json from agent-leash is ignored, without opening it', async () => {
    const dir = makeRepoDir();
    writeFiles(dir, { '.agentguard.json': '{"limits":{"mcpSilenceTimeoutSec":90},"note":"private-marker"}' });

    const show = runCli(['config', dir]);
    expect(await show.exit).toEqual({ code: 0, signal: null });
    expect(show.output()).toContain('.agentguard.json is from agent-leash; strayps does not read it: rename it to .strayps.json to keep its values.');
    expect(show.output()).toMatch(/limits\.mcpSilenceTimeoutSec = 45 {2}\(default\)/);
    expect(show.output()).not.toContain('private-marker');

    const init = runCli(['init', dir]);
    expect(await init.exit).toEqual({ code: 0, signal: null });
    expect(init.output()).toContain('carry over what you still need with "strayps config set"');

    const clean = runCli(['config', makeRepoDir()]);
    await clean.exit;
    expect(clean.output()).not.toContain('agentguard');
  });

  it('never opens .agentguard.json: a FIFO there would make an open hang', async () => {
    const dir = makeRepoDir();
    execFileSync('mkfifo', [path.join(dir, '.agentguard.json')]);
    const show = runCli(['config', dir]);
    expect(await show.exit).toEqual({ code: 0, signal: null });
    expect(show.output()).toContain('.agentguard.json is from agent-leash; strayps does not read it');
  });

  it('says nothing about .agentguard.json in the demo, which looks at no file but the settings files', async () => {
    const dir = makeRepoDir();
    writeFiles(dir, { '.agentguard.json': '{}' });
    const run = runCli(['watch', dir, '--demo', '--no-dashboard']);
    await run.waitFor('Commands:');
    expect(run.output()).not.toContain('agentguard');
    run.child.kill('SIGINT');
    await run.exit;
  });

  it('shows every setting with its value and where it comes from, without creating a file', async () => {
    const dir = makeRepoDir();
    const bare = runCli(['config', dir]);
    expect(await bare.exit).toEqual({ code: 0, signal: null });
    expect(bare.output()).toContain(
      `  No .strayps.json in this repository.\n  No global settings file (${path.join(process.env.XDG_CONFIG_HOME!, 'strayps', 'config.json')}).\n  Every value is a built-in default.`,
    );
    expect(bare.output()).toMatch(/limits\.mcpSilenceTimeoutSec = 45 {2}\(default\)/);
    expect(bare.output()).toMatch(/limits\.staleSessionHours = 6 {2}\(default\)/);
    expect(bare.output()).not.toMatch(/maxFiles|maxEdits|protectedFiles/);
    expect(fs.existsSync(configFile(dir)), 'showing never creates the file').toBe(false);

    writeFiles(dir, { '.strayps.json': '{"agents":["vibe"],"limits":{"staleSessionHours":20,"maxFilesWarn":3}}' });
    const withFile = runCli(['config', 'show', dir]);
    expect(await withFile.exit).toEqual({ code: 0, signal: null });
    expect(withFile.output()).toContain(
      `  .strayps.json found; values marked (repo) come from it.\n  No global settings file (${path.join(process.env.XDG_CONFIG_HOME!, 'strayps', 'config.json')}).\n  All other values are built-in defaults.`,
    );
    expect(withFile.output()).not.toContain('Every value is a built-in default');
    expect(withFile.output()).toMatch(/agents = vibe {2}\(repo\)/);
    expect(withFile.output()).toMatch(/limits\.staleSessionHours = 20 {2}\(repo\)/);
    expect(withFile.output()).toMatch(/limits\.mcpSilenceTimeoutSec = 45 {2}\(default\)/);
    expect(withFile.output()).toContain('limits.maxFilesWarn is not a known setting and is ignored');

    // A symlinked or broken .strayps.json must not claim values marked (repo) come from it
    const linked = makeRepoDir();
    fs.symlinkSync('missing-target.json', configFile(linked));
    const showLinked = runCli(['config', linked]);
    expect(await showLinked.exit).toEqual({ code: 0, signal: null });
    expect(showLinked.output()).toContain('.strayps.json found, but could not be read (see problems below); none of its values apply.');
    expect(showLinked.output()).not.toContain('values marked (repo) come from it');
    expect(showLinked.output()).toContain('Every value is a built-in default.');
    expect(showLinked.output()).toContain('symbolic link');
  });

  it('sets and removes one value at a time and keeps the rest of the file', async () => {
    const dir = makeRepoDir();
    const run = async (...args: string[]) => {
      const cli = runCli(['config', ...args, '-C', dir]);
      expect(await cli.exit, args.join(' ')).toEqual({ code: 0, signal: null });
      return cli.output();
    };

    const created = await run('set', 'staleSessionHours', '20');
    expect(created).toContain('Created');
    expect(created).toContain('limits.staleSessionHours = 20');
    expect(created).toContain('A running strayps picks this up within a second.');
    expect(JSON.parse(read(dir, '.strayps.json'))).toEqual({ limits: { staleSessionHours: 20 } });

    await run('set', 'AGENTS', 'vibe, opencode');
    expect(await run('set', 'limits.staleSessionHours', '25')).toContain('Updated');
    expect(JSON.parse(read(dir, '.strayps.json'))).toEqual({ agents: ['vibe', 'opencode'], limits: { staleSessionHours: 25 } });

    // Replacing an empty agents list (as written by `strayps init`) says "(was none)", not "(was )"
    writeFiles(dir, { '.strayps.json': JSON.stringify({ agents: [], limits: { staleSessionHours: 25 } }) });
    const fromEmpty = await run('set', 'agents', 'vibe');
    expect(fromEmpty).toContain('agents = vibe (was none)');
    expect(fromEmpty).not.toContain('(was )');

    // Poisoned JSON objects (null-prototype-like `{toString: null, valueOf: null}`) must not throw TypeError
    writeFiles(dir, {
      '.strayps.json': JSON.stringify({
        agents: [{ toString: null, valueOf: null }],
        limits: { staleSessionHours: { toString: null, valueOf: null } },
      }),
    });
    const fromPoisonedAgents = await run('set', 'agents', 'vibe');
    expect(fromPoisonedAgents).toContain('agents = vibe (was {"toString":null,"valueOf":null})');
    const fromPoisonedLimit = await run('set', 'staleSessionHours', '25');
    expect(fromPoisonedLimit).toContain('limits.staleSessionHours = 25 (was {"toString":null,"valueOf":null})');
    await run('set', 'AGENTS', 'vibe, opencode');

    expect(await run('unset', 'staleSessionHours')).toContain('Removed limits.staleSessionHours');
    // an empty "limits" object is removed with its last key
    expect(JSON.parse(read(dir, '.strayps.json'))).toEqual({ agents: ['vibe', 'opencode'] });
    expect(await run('unset', 'staleSessionHours')).toContain(
      'limits.staleSessionHours is not set in .strayps.json; the default (6) already applies.',
    );
  }, 30_000);

  it('refuses unknown settings, invalid values and a broken file with a one-line error, changing nothing', async () => {
    const dir = makeRepoDir();
    const broken = path.join(dir, 'broken');
    // a repository of its own: inside dir, it would count as dir's subdirectory
    writeFiles(dir, { 'broken/.strayps.json': '{ "agents": ' });
    fs.mkdirSync(path.join(broken, '.git'));
    const cases: Array<[string[], string]> = [
      [['config', 'set', 'staleSesionHours', '3', '-C', dir], 'Unknown setting "staleSesionHours". Known settings: limits.mcpSilenceTimeoutSec'],
      [['config', 'set', 'staleSessionHours', '0', '-C', dir], 'limits.staleSessionHours must be a whole number >= 1 (got "0")'],
      [['config', 'set', 'mode', 'strict', '-C', dir], 'Unknown setting "mode"'],
      [['config', 'set', 'protectedFiles', '.env*', '-C', dir], 'Unknown setting "protectedFiles"'],
      [['config', 'set', 'maxFilesWarn', '20', '-C', dir], 'Unknown setting "maxFilesWarn"'],
      [['config', 'set', 'agents', 'vibe', '-C', broken], 'is not valid JSON'],
      [['config', 'unset', 'agents', '-C', broken], 'Fix it first; nothing was changed.'],
      [['config', 'unset', 'nope', '-C', dir], 'Unknown setting "nope"'],
      [['config', 'show', path.join(dir, 'missing')], 'Directory not found'],
    ];
    const runs = cases.map(([args]) => runCli(args));
    const results = await Promise.all(runs.map((cli) => cli.exit));

    cases.forEach(([args, message], index) => {
      const output = runs[index].output();
      expect(results[index], args.join(' ')).toEqual({ code: 1, signal: null });
      expect(output).toContain('strayps: ');
      expect(output).toContain(message);
      expect(output, 'no stack trace').not.toMatch(/\n\s+at /);
      expect(output.trim().split('\n')).toHaveLength(1);
    });
    expect(fs.existsSync(configFile(dir)), 'no file for a refused value').toBe(false);
    expect(read(broken, '.strayps.json')).toBe('{ "agents": ');
  });

  it('never prints control characters from .strayps.json to the terminal', async () => {
    // The watched agent can write this file: its keys, values and broken JSON are untrusted text
    const hostile = '\u001b]0;pwned\u0007\u001b[2J';
    const dir = makeRepoDir();
    writeFiles(dir, {
      '.strayps.json': JSON.stringify({ [`x${hostile}`]: 1, limits: { staleSessionHours: `20${hostile}` } }),
    });
    const broken = makeRepoDir();
    // V8 quotes the start of the text in this parse error, control characters included
    writeFiles(broken, { '.strayps.json': `{"agents": a${hostile}}` });

    const set = runCli(['config', 'set', 'staleSessionHours', '25', '-C', dir]);
    const refused = runCli(['config', 'set', 'agents', 'vibe', '-C', broken]);
    const watch = runCli(['watch', broken, '--demo', '--no-dashboard']);
    const watchUnknownKey = runCli(['watch', dir, '--demo', '--no-dashboard']);
    // a valid agent name may hold control characters: watch names it at its start (safety review L5)
    const named = makeRepoDir();
    writeFiles(named, { '.strayps.json': JSON.stringify({ agents: [`vibe${hostile}`] }) });
    const watchNamed = runCli(['watch', named, '--demo', '--no-dashboard']);
    for (const run of [watch, watchUnknownKey, watchNamed]) {
      await run.waitFor('Commands:');
      run.child.stdin.write('exit\n');
    }
    await Promise.all([set.exit, refused.exit, watch.exit, watchUnknownKey.exit, watchNamed.exit]);

    expect(set.output()).toContain('(was 20?]0;pwned??[2J)');
    expect(refused.output()).toContain('is not valid JSON');
    expect(watchNamed.output()).toContain('Settings from .strayps.json: agents = vibe?]0;pwned??[2J');
    for (const run of [set, refused, watch, watchUnknownKey, watchNamed]) {
      expect(run.output()).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/);
    }
  }, 30_000);

  it('never echoes control characters from its arguments in an error', async () => {
    // a path or a value can come from a repository's name; the error quotes it
    const hostile = '\u001b]0;pwned\u0007\u001b[2J';
    const dir = makeRepoDir();
    const cases: Array<[string[], string]> = [
      [['config', 'set', `stale${hostile}`, '3', '-C', dir], 'Unknown setting "stale?]0;pwned??[2J"'],
      [['config', 'set', 'staleSessionHours', `1${hostile}`, '-C', dir], '(got "1?]0;pwned??[2J")'],
      [['config', 'show', path.join(dir, `missing${hostile}`)], 'Directory not found: '],
      [['watch', dir, '--demo', '--no-dashboard', '--port', `1${hostile}`], 'Invalid --port "1?]0;pwned??[2J"'],
    ];
    const runs = cases.map(([args]) => runCli(args));
    const results = await Promise.all(runs.map((run) => exitWithin(run)));
    cases.forEach(([args, message], index) => {
      const output = runs[index].output();
      expect(results[index], args[0] + ' ' + args[1]).toEqual({ code: 1, signal: null });
      expect(output).toContain(message);
      expect(output).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
    });
    expect(fs.existsSync(configFile(dir)), 'no file for a refused value').toBe(false);
  });

  it('applies edits to .strayps.json while watching', async () => {
    const dir = makeRepoDir();
    writeFiles(dir, { '.strayps.json': '{"limits":{"staleSessionHours":6}}\n' });
    // the demo reloads the file like a real run, and reaches no real process (AGENTS.md section 6)
    const run = runCli(['watch', dir, '--demo', '--no-dashboard']);
    await run.waitFor(READY);
    expect(run.output()).toContain('stale after 6h');
    await new Promise((resolve) => setTimeout(resolve, 150));

    writeFiles(dir, { '.strayps.json': '{"limits":{"staleSessionHours":9}}\n' });
    await run.waitFor(/WARN {2}config-reload +\.strayps\.json reloaded: limits\.staleSessionHours 6 → 9/);

    // a broken save is not applied and does not stop strayps
    writeFiles(dir, { '.strayps.json': '{"limits":{"staleSessionHours":' });
    await run.waitFor('.strayps.json changed but was not applied, previous settings kept');

    // saving the same values again is no change worth reporting
    writeFiles(dir, { '.strayps.json': '{"limits":{"staleSessionHours":9}}\n' });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(run.output().match(/reloaded:/g)).toHaveLength(1);

    run.child.stdin.write('exit\n');
    expect((await run.exit).code).toBe(0);
  }, 30_000);

  it('names at the start each settings file whose values apply, with the values', async () => {
    // A value the watched agent wrote applied at startup without a word (safety review L5)
    const dir = makeRepoDir();
    const xdg = makeTmpDir('strayps-xdg-');
    writeFiles(dir, { '.strayps.json': '{"limits":{"staleSessionHours":9}}\n' });
    writeFiles(xdg, { 'strayps/config.json': '{"agents":["vibe"],"limits":{"staleSessionHours":12}}\n' });
    const run = runCli(['watch', dir, '--demo', '--no-dashboard'], { env: { XDG_CONFIG_HOME: xdg } });
    await run.waitFor('Commands:');
    expect(run.output()).toContain('  Config:      Settings from .strayps.json: limits.staleSessionHours = 9\n');
    expect(run.output()).toContain(`  Config:      Settings from ${path.join(xdg, 'strayps', 'config.json')}: agents = vibe\n`);
    run.child.stdin.write('exit\n');
    expect((await run.exit).code).toBe(0);

    // nothing to name without a file
    const bare = runCli(['watch', makeRepoDir(), '--demo', '--no-dashboard'], { env: { XDG_CONFIG_HOME: makeTmpDir('strayps-xdg-') } });
    await bare.waitFor('Commands:');
    expect(bare.output()).not.toContain('Settings from');
    bare.child.stdin.write('exit\n');
    expect((await bare.exit).code).toBe(0);
  }, 30_000);

  it('never writes the config file in the demo', async () => {
    const dir = makeRepoDir();
    const original = '{\n  "limits": { "staleSessionHours": 9 }\n}\n';
    writeFiles(dir, { '.strayps.json': original });
    const withFile = runCli(['watch', dir, '--demo', '--no-dashboard']);
    await withFile.waitFor(READY);
    await withFile.waitFor('process-alert');
    withFile.child.stdin.write('kill 31877\nyes\npause\nyes\nresume\n');
    await withFile.waitFor('Resumed');
    withFile.child.stdin.write('exit\n');
    expect((await withFile.exit).code).toBe(0);
    expect(read(dir, '.strayps.json')).toBe(original);

    const bare = makeRepoDir();
    const withoutFile = runCli(['watch', bare, '--demo', '--no-dashboard']);
    await withoutFile.waitFor(READY);
    withoutFile.child.stdin.write('exit\n');
    expect((await withoutFile.exit).code).toBe(0);
    expect(fs.existsSync(configFile(bare))).toBe(false);
  }, 30_000);
});

describe('strayps outside a repository', () => {
  const NO_REPOSITORY = 'No current repository: no session is protected and pause is off.';
  const HINT = 'Start strayps in the repository you work in, or use strayps watch <dir>.';
  const globalFile = () => path.join(process.env.XDG_CONFIG_HOME!, 'strayps', 'config.json');

  afterEach(() => {
    fs.rmSync(process.env.XDG_CONFIG_HOME!, { recursive: true, force: true });
  });

  it('says at the start that there is no current repository, marks no row as this repo, and pause holds nothing', async () => {
    const dir = makeTmpDir();
    const run = runCli(['watch', dir, '--demo', '--no-dashboard']);
    await run.waitFor(READY);
    expect(run.output()).toContain(`  Repo:        none. ${NO_REPOSITORY}\n               ${HINT}\n`);
    expect(run.output()).toContain('Limits:      stale after 6h idle, frozen after 45s as an orphan');

    run.child.stdin.write('status\n');
    await run.waitFor(/48110\s+\w+\s+—\s/);
    expect(run.output()).not.toContain('THIS REPO');
    expect(run.output()).not.toContain('ELSEWHERE');
    run.child.stdin.write('pause\n');
    await run.waitFor('pause holds nothing without a current repository: use strayps watch <dir>.');
    run.child.stdin.write('yes\nresume\n');
    await run.waitFor('Nothing is paused');
    expect(run.output()).not.toMatch(/Paused \d|Pause \d/);
    // kill still asks and ends what it named, as in a repository
    run.child.stdin.write('kill 31877\nyes\n');
    await run.waitFor('Sent SIGTERM to PID 31877');
    run.child.stdin.write('exit\n');
    expect((await run.exit).code).toBe(0);
    expect(run.output()).toMatch(/strayps stopped after \d+s — no current repository/);
  }, 30_000);

  it('takes the home directory for no repository, even with a .git in it', async () => {
    const home = makeRepoDir('strayps-home-');
    const run = runCli(['watch', home, '--demo', '--no-dashboard'], { env: { HOME: home } });
    await run.waitFor(READY);
    expect(run.output()).toContain(`  Repo:        none. ${NO_REPOSITORY}`);
    run.child.stdin.write('exit\n');
    expect((await run.exit).code).toBe(0);
  });

  it('watches the root of the repository a subdirectory belongs to, and pause reaches its agents', async () => {
    const repo = makeRepoDir();
    const sub = path.join(repo, 'packages', 'web');
    fs.mkdirSync(sub, { recursive: true });
    writeFiles(repo, { '.strayps.json': '{"limits":{"staleSessionHours":9}}' });
    const run = runCli(['watch', sub, '--demo', '--no-dashboard']);
    await run.waitFor(READY);
    // the root, not the subdirectory: the line ends there
    expect(run.output()).toContain(`  Repo:        ${repo}\n               started in its subdirectory packages/web\n`);
    expect(run.output()).toContain('stale after 9h idle in another repository');
    run.child.stdin.write('pause\n');
    await run.waitFor("Pause 3 processes of this repo's agents");
    run.child.stdin.write('yes\n');
    await run.waitFor('Paused 3 processes');
    run.child.stdin.write('exit\n');
    expect((await run.exit).code).toBe(0);
  }, 30_000);

  it('changes settings outside a repository only in the global file, and only when asked to with --global', async () => {
    const dir = makeTmpDir();
    const refused = runCli(['config', 'set', 'staleSessionHours', '12', '-C', dir]);
    expect(await refused.exit).toEqual({ code: 1, signal: null });
    expect(refused.output().trim()).toBe(
      `strayps: No repository at ${dir}: no .git there or in a folder above it (the home directory and / never count). Run this in your repository, or add --global to change ${globalFile()}.`,
    );
    const refusedInit = runCli(['init', dir]);
    expect((await refusedInit.exit).code).toBe(1);
    expect(refusedInit.output()).toContain(`strayps: No repository at ${dir}`);
    expect(fs.existsSync(path.join(dir, '.strayps.json'))).toBe(false);
    expect(fs.existsSync(globalFile())).toBe(false);

    const set = runCli(['config', 'set', '--global', 'staleSessionHours', '12', '-C', dir]);
    expect(await set.exit).toEqual({ code: 0, signal: null });
    expect(set.output()).toContain(`Created ${globalFile()}: limits.staleSessionHours = 12`);
    expect(JSON.parse(fs.readFileSync(globalFile(), 'utf-8'))).toEqual({ limits: { staleSessionHours: 12 } });
    expect(fs.existsSync(path.join(dir, '.strayps.json'))).toBe(false);

    const show = runCli(['config', dir]);
    expect(await show.exit).toEqual({ code: 0, signal: null });
    expect(show.output()).toContain(`strayps config — no current repository`);
    expect(show.output()).toMatch(/limits\.staleSessionHours = 12 {2}\(global\)/);
    expect(show.output()).toMatch(/limits\.mcpSilenceTimeoutSec = 45 {2}\(default\)/);
    expect(show.output()).toContain('strayps config set --global staleSessionHours 12');

    // a repository's own file wins over the global one, value by value
    const repo = makeRepoDir();
    const local = runCli(['config', 'set', 'mcpSilenceTimeoutSec', '90', '-C', repo]);
    expect((await local.exit).code).toBe(0);
    const inRepo = runCli(['config', repo]);
    await inRepo.exit;
    expect(inRepo.output()).toMatch(/limits\.staleSessionHours = 12 {2}\(global\)/);
    expect(inRepo.output()).toMatch(/limits\.mcpSilenceTimeoutSec = 90 {2}\(repo\)/);

    // aimed outside every repository: ignoring --global would fail here instead of changing a
    // repository's file (without -C, that would be the strayps checkout the tests run in)
    const unset = runCli(['config', 'unset', '--global', 'staleSessionHours', '-C', dir]);
    expect(await unset.exit).toEqual({ code: 0, signal: null });
    expect(unset.output()).toContain(`Removed limits.staleSessionHours from ${globalFile()}`);
    expect(JSON.parse(fs.readFileSync(globalFile(), 'utf-8'))).toEqual({});
  }, 30_000);

  it('creates the global file with init --global, and the repository file at the root of the repository', async () => {
    // aimed outside every repository: ignoring --global would fail here instead of writing a
    // repository's file (without a directory, that would be the strayps checkout the tests run in)
    const outside = makeTmpDir();
    const defaults = { agents: [], limits: { mcpSilenceTimeoutSec: 45, staleSessionHours: 6 } };
    const init = runCli(['init', '--global', outside]);
    expect(await init.exit).toEqual({ code: 0, signal: null });
    expect(init.output()).toContain(`Created ${globalFile()} with the default settings.`);
    expect(JSON.parse(fs.readFileSync(globalFile(), 'utf-8'))).toEqual(defaults);
    const again = runCli(['init', '--global', outside]);
    expect((await again.exit).code).toBe(1);
    expect(again.output()).toContain('already exists');
    expect(fs.existsSync(path.join(outside, '.strayps.json'))).toBe(false);

    // the repository file gets the defaults, never the values of the global file
    fs.writeFileSync(globalFile(), '{"agents":["vibe"],"limits":{"staleSessionHours":12}}\n');
    const repo = makeRepoDir();
    const sub = path.join(repo, 'src');
    fs.mkdirSync(sub);
    const inSub = runCli(['init', sub]);
    expect(await inSub.exit).toEqual({ code: 0, signal: null });
    expect(fs.existsSync(path.join(sub, '.strayps.json'))).toBe(false);
    expect(fs.existsSync(path.join(repo, '.strayps.json'))).toBe(true);
    expect(JSON.parse(read(repo, '.strayps.json'))).toEqual(defaults);
  }, 30_000);

  it('never changes or deletes a file through a linked global settings folder', async () => {
    // A watched agent could link the strayps folder to a repository (safety review, 29.11.2026)
    const repo = makeRepoDir();
    const victim = path.join(repo, 'config.json');
    fs.writeFileSync(victim, '{"keep":true}\n');
    fs.mkdirSync(process.env.XDG_CONFIG_HOME!, { recursive: true });
    fs.symlinkSync(repo, path.dirname(globalFile()));
    const outside = makeTmpDir();

    const init = runCli(['init', '--global', '--force', outside]);
    const set = runCli(['config', 'set', '--global', 'agents', 'vibe', '-C', outside]);
    const show = runCli(['config', outside]);
    const results = await Promise.all([init.exit, set.exit, show.exit]);
    expect(results).toEqual([
      { code: 1, signal: null },
      { code: 1, signal: null },
      { code: 0, signal: null },
    ]);
    expect(fs.existsSync(victim), 'the linked repository keeps its file').toBe(true);
    expect(fs.readFileSync(victim, 'utf-8')).toBe('{"keep":true}\n');
    expect(init.output()).toContain('is a symbolic link');
    expect(set.output()).toContain('is a symbolic link');
    expect(show.output()).toContain(`Global settings ${globalFile()} could not be read (see problems below); none of its values apply.`);
    expect(show.output()).not.toContain('values marked (global) come from it');
    expect(show.output()).toContain('Every value is a built-in default.');
  });

  it('applies edits to the global file while watching, and logs them as warnings', async () => {
    const dir = makeTmpDir();
    const run = runCli(['watch', dir, '--demo', '--no-dashboard']);
    await run.waitFor(READY);
    await new Promise((resolve) => setTimeout(resolve, 150));
    fs.mkdirSync(path.dirname(globalFile()), { recursive: true });
    fs.writeFileSync(globalFile(), '{"limits":{"staleSessionHours":9}}\n');
    await run.waitFor(`WARN  config-reload      ${globalFile()} reloaded: limits.staleSessionHours 6 → 9`);
    run.child.stdin.write('exit\n');
    expect((await run.exit).code).toBe(0);
    // the demo writes no file
    expect(fs.readFileSync(globalFile(), 'utf-8')).toBe('{"limits":{"staleSessionHours":9}}\n');
  }, 30_000);
});

describe('strayps as a library', () => {
  it('can be imported without starting anything', () => {
    for (const name of [
      'ConfigManager',
      'ProcessMonitor',
      'MonitorSession',
      'createDashboardApp',
      'startDashboardServer',
      'listenDashboardServer',
      'createCliProgram',
      'runCli',
      'TerminalUI',
      'PlainReporter',
      'renderFrame',
      'getVersion',
    ]) {
      expect(library, name).toHaveProperty(name);
    }
    expect(library).not.toHaveProperty('RepoWatcher');
    expect(library).not.toHaveProperty('LoopDetector');
    expect(library.getVersion()).toBe(packageVersion);
    expect(library.createCliProgram().commands.map((c) => c.name()).sort()).toEqual(['config', 'init', 'status', 'watch']);
  });

  it('leaves nothing running after an import: a process that only imports it exits by itself', async () => {
    // A server, a scan loop, a timer or a read from stdin would keep the process alive. From a
    // directory of its own, so that nothing it might start looks at this repository.
    const cwd = makeTmpDir();
    const entry = pathToFileURL(path.join(repoRoot, 'src/index.ts')).href;
    const loader = pathToFileURL(path.join(repoRoot, 'node_modules/tsx/dist/loader.mjs')).href;
    const child = spawn(
      process.execPath,
      [
        '--import',
        loader,
        '--input-type=module',
        '-e',
        // the sources load as CommonJS, so the API may sit on `default`
        `const lib = await import(${JSON.stringify(entry)}); const api = lib.getVersion ? lib : lib.default; process.stdout.write('imported ' + typeof api.listenDashboardServer + ' ' + api.getVersion());`,
      ],
      { cwd, env: { ...process.env, NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'] },
    ) as unknown as ChildProcessWithoutNullStreams;
    children.push(child);
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.on('exit', (code, signal) => resolve({ code, signal }));
    });

    const result = await Promise.race([
      exit,
      new Promise<'still running'>((resolve) => setTimeout(() => resolve('still running'), 8_000).unref()),
    ]);
    expect(result, output).toEqual({ code: 0, signal: null });
    expect(output).toBe(`imported function ${packageVersion}`);
  });

  it('keeps Node running while it waits out a grace period after stop, so the SIGKILL still comes', async () => {
    // The grace timers do not keep Node alive: without a timer that does, a shutdown that waits
    // for them ends with nothing sent and no summary. Fake process table, a killer that only
    // records: no real process is reached.
    const cwd = makeTmpDir();
    const entry = pathToFileURL(path.join(repoRoot, 'src/index.ts')).href;
    const loader = pathToFileURL(path.join(repoRoot, 'node_modules/tsx/dist/loader.mjs')).href;
    const script = `
      const lib = await import(${JSON.stringify(entry)});
      const { ProcessMonitor } = lib.ProcessMonitor ? lib : lib.default;
      const sent = [];
      const monitor = new ProcessMonitor({
        rootDir: null,
        selfPid: 999999,
        killGraceMs: 300,
        processLister: async () => [{ pid: 4242, name: 'claude', cmd: 'claude', cwd: '/work/x', cpu: 0, etime: '10:00' }],
        processKiller: (pid, signal) => { sent.push(signal); return true; },
        processAlive: () => true,
      });
      await monitor.scan();
      monitor.killProcess(4242);
      monitor.stop();
      await monitor.settleTerminations();
      process.stdout.write('settled ' + sent.join(','));
    `;
    const child = spawn(process.execPath, ['--import', loader, '--input-type=module', '-e', script], {
      cwd,
      env: { ...process.env, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }) as unknown as ChildProcessWithoutNullStreams;
    children.push(child);
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.on('exit', (code, signal) => resolve({ code, signal }));
    });
    const result = await Promise.race([
      exit,
      new Promise<'still running'>((resolve) => setTimeout(() => resolve('still running'), 8_000).unref()),
    ]);
    expect(output).toBe('settled SIGTERM,SIGKILL');
    expect(result).toEqual({ code: 0, signal: null });
  });
});
