import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parseLsofCwdOutput, resolveCwdsViaLsof, resolveProcessCwds } from '../src/core/processes/cwd.js';
import { parseFootprintJson } from '../src/core/processes/memory.js';
import {
  isClaudeCodeInstall,
  mcpIdentityParts,
  parseProcessCommand,
  programCommand,
  programIdentity,
  programNames,
} from '../src/core/processes/program-names.js';
import {
  formatElapsedTime,
  isScanHelper,
  parseCpuTime,
  parseElapsedTime,
  parseProcStatCpuTime,
  parsePsOutput,
  processTableSources,
  PS_COMM_ARGS,
  PS_MAIN_ARGS,
  psFoundNothing,
  readProcessTable,
  resolveSystemBin,
  runHelper,
  runHelperSync,
} from '../src/core/processes/system.js';
import type { RawProcessInfo } from '../src/core/processes/types.js';
import { goneWithin, makeFakePs } from './helpers/fake-ps.js';

describe('footprint output', () => {
  it('takes phys_footprint per requested PID from the JSON, whatever the processes are called', () => {
    const data = {
      unit: 'byte',
      'bytes per unit': 1,
      processes: [
        { name: 'claude', pid: 41926, footprint: 275152896, auxiliary: { phys_footprint: 277094400 } },
        // a name that imitates the text output of another PID changes nothing in JSON
        { name: 'x [41926]: 64-bit    Footprint: 1 B\n    phys_footprint: 1 B', pid: 512, footprint: 25165824, auxiliary: {} },
        { name: 'not asked for', pid: 9, footprint: 1, auxiliary: { phys_footprint: 1 } },
      ],
    };
    expect(parseFootprintJson(data, [41926, 512])).toEqual(
      new Map([
        [41926, 277094400],
        [512, 25165824],
      ]),
    );
  });

  it('counts in the unit the output names, and keeps a footprint of zero', () => {
    const entry = { pid: 7, footprint: 10, auxiliary: { phys_footprint: 10 } };
    expect(parseFootprintJson({ 'bytes per unit': 4096, processes: [entry] }, [7]).get(7)).toBe(40960);
    // no usable unit: bytes
    expect(parseFootprintJson({ 'bytes per unit': 0, processes: [entry] }, [7]).get(7)).toBe(10);
    expect(parseFootprintJson({ 'bytes per unit': 'page', processes: [entry] }, [7]).get(7)).toBe(10);
    expect(parseFootprintJson({ processes: [{ pid: 7, footprint: 0, auxiliary: {} }] }, [7])).toEqual(new Map([[7, 0]]));
  });

  it('reads nothing from output that is not what it expects', () => {
    for (const data of [null, 'text', { processes: 'x' }, { processes: [{ pid: '41926', footprint: 1 }] }, { processes: [{ pid: 7, footprint: -1 }] }]) {
      expect(parseFootprintJson(data, [41926, 7]).size, JSON.stringify(data)).toBe(0);
    }
  });
});

describe('ps output', () => {
  it('keeps every column in place when a program path contains spaces', () => {
    const main = [
      '  PID  PPID  PGID    RSS  %CPU %MEM     ELAPSED      TIME ARGS',
      '41926 41925 41925 377772   1.5  2.1    20:39:41   4:09.88 /Users/me/Library/Application Support/Claude/claude-code/claude --model x',
      '  512     1   512   1024   0.0  0.0 01-02:03:04   0:00.45 node /x/node_modules/.bin/mcp-server-git',
      // an orphan keeps the group of the parent that is gone; it started after the comm call
      '  777     1   700   2048   0.0  0.1       05:00   0:01.00 node /x/node_modules/.bin/mcp-server-time',
    ].join('\n');
    const comm = ['  PID COMM', '41926 /Users/me/Library/Application Support/Claude/claude-code/claude', '  512 node'].join('\n');
    expect(parsePsOutput(main, comm)).toEqual([
      {
        pid: 41926,
        ppid: 41925,
        pgid: 41925,
        rssKb: 377772,
        cpu: 1.5,
        memory: 2.1,
        etime: '20:39:41',
        cpuTimeSec: 249.88,
        name: '/Users/me/Library/Application Support/Claude/claude-code/claude',
        cmd: '/Users/me/Library/Application Support/Claude/claude-code/claude --model x',
      },
      expect.objectContaining({ pid: 512, ppid: 1, pgid: 512, name: 'node', cpuTimeSec: 0.45, etime: '01-02:03:04', cmd: 'node /x/node_modules/.bin/mcp-server-git' }),
      // without a comm line the name is the first word of the command line
      expect.objectContaining({ pid: 777, ppid: 1, pgid: 700, name: 'node', rssKb: 2048, cpuTimeSec: 1 }),
    ]);
  });

  it('requests unlimited column width (-ww) from ps so Linux does not truncate long command lines at 80 columns', () => {
    expect(PS_MAIN_ARGS).toContain('-ww');
    expect(PS_COMM_ARGS).toContain('-ww');
    expect(PS_MAIN_ARGS[PS_MAIN_ARGS.length - 1]).toMatch(/,args$/);
    expect(PS_COMM_ARGS[PS_COMM_ARGS.length - 1]).toMatch(/,comm$/);
  });

  it('parses ps lines in linear time without dropping rows whose args or comm hold many spaces and line separators', () => {
    // CodeQL alerts #1 & #2 (js/polynomial-redos): `\s+` followed by `.+`/`.*` backtracked
    // quadratically and dropped the row whenever args or comm contained `\r` or `\u2028`
    const padding = '  '.repeat(10_000);
    const main = [
      '  PID  PPID  PGID    RSS  %CPU %MEM     ELAPSED      TIME ARGS',
      `   42     1    42   1024   0.0  0.0       00:10   0:00.10 ${padding}node\u2028mcp-server`,
      `   43     1    43   1024   0.0  0.0       00:10   0:00.10 ${padding}claude\r--flag`,
      // PID with nothing after it in comm or malformed main row is still skipped
      '   44     1    44   1024   0,0  0.0       00:10   0:00.10 node bad-locale',
    ].join('\n');
    const comm = ['  PID COMM', `   42 ${padding}node\u2028app`, '   43   '].join('\n');

    const started = performance.now();
    const rows = parsePsOutput(main, comm);
    const elapsedMs = performance.now() - started;

    expect(elapsedMs).toBeLessThan(200);
    expect(rows).toEqual([
      expect.objectContaining({ pid: 42, name: 'node\u2028app', cmd: 'node\u2028mcp-server' }),
      expect.objectContaining({ pid: 43, name: 'claude', cmd: 'claude\r--flag' }),
    ]);
  });
});

describe('CPU time from ps', () => {
  it('reads the macOS and the Linux format, and nothing else', () => {
    expect(parseCpuTime('0:00.45')).toBeCloseTo(0.45);
    expect(parseCpuTime('240:42.31')).toBeCloseTo(240 * 60 + 42.31);
    expect(parseCpuTime('00:01:23')).toBe(83);
    expect(parseCpuTime('2-03:04:05')).toBe(2 * 86400 + 3 * 3600 + 4 * 60 + 5);
    expect(parseCpuTime('')).toBeUndefined();
    expect(parseCpuTime('-')).toBeUndefined();
    expect(parseCpuTime('abc')).toBeUndefined();
    // a column read out of place never passes for a CPU time
    expect(parseCpuTime('1:23.45x')).toBeUndefined();
    expect(parseCpuTime('x1:23')).toBeUndefined();
  });

  it('reads centisecond CPU time from Linux /proc/<pid>/stat, even when comm contains spaces and parentheses', () => {
    // Fields: pid (comm) state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime ...
    expect(parseProcStatCpuTime('1234 (node) S 1 1234 1234 0 -1 4194304 10 0 0 0 142 38 0 0 20 0 1 0 1000', 100)).toBeCloseTo(1.8);
    expect(
      parseProcStatCpuTime('5678 (Web Content (1)) R 100 5678 100 0 -1 4194304 0 0 0 0 12 3 0 0 20 0', 100),
    ).toBeCloseTo(0.15);
    expect(parseProcStatCpuTime('9 (idle) S 1 9 9 0 -1 0 0 0 0 0 0 0 0 0', 100)).toBe(0);
    expect(parseProcStatCpuTime('9 (custom-hz) S 1 9 9 0 -1 0 0 0 0 0 250 50', 250)).toBeCloseTo(1.2);
    // Malformed, truncated, or invalid clkTck never passes for zero CPU time
    expect(parseProcStatCpuTime('')).toBeUndefined();
    expect(parseProcStatCpuTime('1234 no-parens S 1 2 3 4 5 6 7 8 9 10 11 12')).toBeUndefined();
    expect(parseProcStatCpuTime('1234 (short) S 1 2 3')).toBeUndefined();
    expect(parseProcStatCpuTime('1234 (bad) S 1 2 3 4 5 6 7 8 9 10 -1 5')).toBeUndefined();
    expect(parseProcStatCpuTime('1234 (node) S 1 2 3 4 5 6 7 8 9 10 5 5', 0)).toBeUndefined();
  });
});

describe('resolving system utilities', () => {
  it('picks the first existing full path and falls back to the bare command name when none exist', () => {
    expect(resolveSystemBin(['/usr/bin/ps', '/bin/ps'], 'ps', (p) => p === '/bin/ps')).toBe('/bin/ps');
    expect(resolveSystemBin(['/usr/bin/ps', '/bin/ps'], 'ps', (p) => p === '/usr/bin/ps')).toBe('/usr/bin/ps');
    expect(resolveSystemBin(['/usr/bin/ps', '/bin/ps'], 'ps', () => false)).toBe('ps');
  });
});

describe('elapsed time as ps prints it', () => {
  it('reads seconds, minutes, hours and days, and an unknown age as zero', () => {
    expect(parseElapsedTime('00:05')).toEqual({ elapsedSec: 5, formattedUptime: '5s' });
    expect(parseElapsedTime('42')).toEqual({ elapsedSec: 42, formattedUptime: '42s' });
    expect(parseElapsedTime('30:00')).toEqual({ elapsedSec: 1800, formattedUptime: '30m 0s' });
    expect(parseElapsedTime('2-00:00:00')).toEqual({ elapsedSec: 2 * 86400, formattedUptime: '2d 0h' });
    expect(parseElapsedTime('')).toEqual({ elapsedSec: 0, formattedUptime: '0s' });
    expect(parseElapsedTime(undefined)).toEqual({ elapsedSec: 0, formattedUptime: '0s' });
  });

  it('writes an age the way ps does, so that reading it back gives the same seconds', () => {
    expect(formatElapsedTime(0)).toBe('00:00');
    expect(formatElapsedTime(751)).toBe('12:31');
    expect(formatElapsedTime(3600)).toBe('01:00:00');
    expect(formatElapsedTime(11 * 86400 + 19 * 3600 + 42 * 60 + 10)).toBe('11-19:42:10');
    expect(formatElapsedTime(-5)).toBe('00:00');
    for (const sec of [0, 59, 60, 3599, 3600, 86399, 86400, 1_000_000]) {
      expect(parseElapsedTime(formatElapsedTime(sec)).elapsedSec).toBe(sec);
    }
  });
});

describe('program names from a command line', () => {
  it('names the executable and the script an interpreter runs, without its file extension', () => {
    expect(programNames({ name: 'python3', cmd: 'python3 /home/dev/aider/aider.py --model x' })).toEqual(['python3', 'aider']);
    expect(programNames({ name: 'node', cmd: 'node /home/dev/tools/vibe.mjs' })).toEqual(['node', 'vibe']);
    // a module keeps its dotted name
    expect(programNames({ name: 'python3', cmd: 'python3 -m aider.main' })).toEqual(['python3', 'aider.main']);
  });

  it('skips the value of a loader option, so the script after it is still found', () => {
    expect(programNames({ name: 'node', cmd: 'node -r dotenv/config /usr/local/bin/codex --full-auto' })).toEqual(['node', 'codex']);
    expect(programNames({ name: 'node', cmd: 'node --require ./hook.cjs --import tsx /x/vibe.js' })).toEqual(['node', 'vibe']);
  });

  it('finds no script when an interpreter runs inline code', () => {
    expect(programNames({ name: 'node', cmd: 'node -e require("codex")' })).toEqual(['node']);
    expect(programNames({ name: 'python3', cmd: 'python3 -c import aider' })).toEqual(['python3']);
  });

  it('never names a program by its other arguments', () => {
    expect(programNames({ name: 'git', cmd: 'git clone https://example.com/tools/aider' })).toEqual(['git']);
    // a host is told by the program file: a tmux session named after an IDE is still tmux
    expect(programIdentity({ name: 'tmux', cmd: 'tmux new -s antigravity' })).not.toMatch(/antigravity/);
    expect(programIdentity({ name: 'node', cmd: 'node /x/server.js --editor windsurf' })).toBe('node node /x/server.js');
  });

  it('reads npm as the sole program when ps comm is an npm process title (macOS full title and Linux 15-byte comm)', () => {
    // npm (and npx, which rewrites argv to npm exec) sets process.title to "npm <args>".
    // macOS ps -o comm prints that title verbatim; Linux ps -o comm truncates it to 15 bytes.
    const titles = [
      'npm exec chrome-devtools-mcp@1.6.0 --browser-url http://127.0.0.1:9222',
      'npm exec @playwright/mcp@0.0.78 --cdp-endpoint http://127.0.0.1:9222',
      'npm exec @modelcontextprotocol/server-filesystem .',
      'npm exec some-mcp-server --config /etc/x.json',
      'npm exec some-mcp-server@latest',
      'npm exec @scope/claude',
      'npm exec tool --dir /work/claude',
      'npm exec @scope/node foo.js',
    ];
    for (const title of titles) {
      expect(programNames({ name: title, cmd: title }), title).toEqual(['npm']);
    }
    // Linux 15-byte comm: short scoped package fits verbatim, longer ones are truncated mid-token
    expect(programNames({ name: 'npm exec @a/b', cmd: 'npm exec @a/b' })).toEqual(['npm']);
    expect(programNames({ name: 'npm exec @a/b', cmd: 'npm exec @a/b --stdio' })).toEqual(['npm']);
    expect(programNames({ name: 'npm exec @foo/b', cmd: 'npm exec @foo/bar --stdio' })).toEqual(['npm']);
    expect(
      programNames({
        name: 'npm exec chrome',
        cmd: 'npm exec chrome-devtools-mcp@1.6.0 --browser-url http://127.0.0.1:9222',
      }),
    ).toEqual(['npm']);
    // Even without cmd, a title containing a path separator never yields its trailing segment as a program name
    expect(programNames({ name: 'npm exec @a/b', cmd: undefined })).toEqual(['npm']);
    expect(programNames({ name: 'npm exec tool --pattern a\\claude', cmd: undefined })).toEqual(['npm']);
    // Counter-direction: real spaced executable paths (macOS /Applications, Application Support, relative ./ and ../) still resolve
    expect(
      programNames({
        name: '/Users/dev/Library/Application Support/fnm/node-versions/v22.12.0/installation/bin/node',
        cmd: '/Users/dev/Library/Application Support/fnm/node-versions/v22.12.0/installation/bin/node /opt/app/cli.js',
      }),
    ).toEqual(['node', 'cli']);
    expect(programNames({ name: './my tools/claude', cmd: './my tools/claude --model x' })).toEqual(['claude']);
    expect(programNames({ name: '../my tools/claude', cmd: '../my tools/claude --model x' })).toEqual(['claude']);
  });

  it('keeps process-title arguments out of programIdentity, mcpIdentityParts, isClaudeCodeInstall and programCommand', () => {
    // programIdentity must not leak arguments from a process title into host patterns
    expect(
      programIdentity({ name: 'npm exec tool --open-in windsurf', cmd: 'npm exec tool --open-in windsurf' }),
    ).toBe('npm');
    expect(programIdentity({ name: 'sshd: cursor@pts/0', cmd: 'sshd: cursor@pts/0' })).toBe('sshd:');

    // mcpIdentityParts must inspect the launched package, not trailing args in a process title
    expect(
      mcpIdentityParts({ name: 'npm run dev -- --mcp-debug', cmd: 'npm run dev -- --mcp-debug' }),
    ).toEqual(['npm']);
    expect(
      mcpIdentityParts({
        name: 'npm exec cowsay https://mcp.example.com/sse',
        cmd: 'npm exec cowsay https://mcp.example.com/sse',
      }),
    ).toEqual(['npm', 'cowsay']);
    expect(
      mcpIdentityParts({
        name: 'npm exec @playwright/mcp@0.0.78 --cdp-endpoint http://127.0.0.1:9222',
        cmd: 'npm exec @playwright/mcp@0.0.78 --cdp-endpoint http://127.0.0.1:9222',
      }),
    ).toEqual(['npm', '@playwright/mcp@0.0.78']);

    // isClaudeCodeInstall must not match a path argument inside a process title
    expect(
      isClaudeCodeInstall({
        name: 'npm run lint /Users/dev/Projekte/claude-code/x.ts',
        cmd: 'npm run lint /Users/dev/Projekte/claude-code/x.ts',
      }),
    ).toBe(false);
    expect(
      isClaudeCodeInstall({
        name: 'npm exec cat /Users/dev/.vscode/extensions/anthropic.claude-code/README.md',
        cmd: 'npm exec cat /Users/dev/.vscode/extensions/anthropic.claude-code/README.md',
      }),
    ).toBe(false);
    // Counter-direction: real spaced macOS Claude Code install still matches
    expect(
      isClaudeCodeInstall({
        name: '/Users/dev/Library/Application Support/Claude/claude-code/2.1.308/claude.app/Contents/MacOS/claude',
        cmd: '/Users/dev/Library/Application Support/Claude/claude-code/2.1.308/claude.app/Contents/MacOS/claude --model x',
      }),
    ).toBe(true);

    // programCommand must not take the trailing segment of a title argument for a dev server
    expect(
      programCommand({
        name: 'npm exec some-mcp --cwd /work/vite',
        cmd: 'npm exec some-mcp --cwd /work/vite',
      }),
    ).toEqual({ file: 'npm', program: 'npm', subcommand: 'exec' });
  });

  it('parses 300 KB trailing argument lists lazily without splitting the tail, and invalidates its cache on mutation', () => {
    const bigTail = 'word '.repeat(60_000);
    const row = {
      name: 'node',
      cmd: `node /opt/app/worker.js --payload ${bigTail}`,
    };
    const started = performance.now();
    // Fresh objects simulate separate processes in a scan: eager splitting of 60,000 tokens each
    // takes hundreds of milliseconds, while lazy prefix tokenization finishes in a few ms.
    for (let i = 0; i < 30; i++) {
      const fresh = { ...row };
      expect(programNames(fresh)).toEqual(['node', 'worker']);
      expect(mcpIdentityParts(fresh)).toEqual(['node', 'node', '/opt/app/worker.js']);
      expect(isClaudeCodeInstall(fresh)).toBe(false);
      expect(programCommand(fresh)).toEqual({ file: 'worker.js', program: 'worker', subcommand: '--payload' });
    }
    expect(performance.now() - started).toBeLessThan(150);

    // Same object reference with updated name/cmd must not return stale cached results
    const firstParsed = parseProcessCommand(row);
    expect(parseProcessCommand(row)).toBe(firstParsed);
    row.cmd = 'node /x/node_modules/.bin/mcp-server-git';
    const secondParsed = parseProcessCommand(row);
    expect(secondParsed).not.toBe(firstParsed);
    expect(programNames(row)).toEqual(['node', 'mcp-server-git']);
    expect(mcpIdentityParts(row)).toEqual(['node', 'node', '/x/node_modules/.bin/mcp-server-git']);
    // Mutating `name` alone with `cmd` unchanged must also invalidate the cache
    row.name = 'Code Helper (Plugin)';
    const thirdParsed = parseProcessCommand(row);
    expect(thirdParsed).not.toBe(secondParsed);
    expect(thirdParsed.file).toBe('Code Helper (Plugin)');
    expect(programNames(row)).toContain('code helper (plugin)');
  });
});

describe('working directory resolution', () => {
  it('parses lsof field output and skips the root directory', () => {
    const map = parseLsofCwdOutput('p100\nfcwd\nn/work/repo\np200\nfcwd\nn/\np300\nfcwd\nn/work/with space\n');
    expect(Array.from(map.entries())).toEqual([
      [100, '/work/repo'],
      [300, '/work/with space'],
    ]);
    // a path before any process record belongs to none
    expect(Array.from(parseLsofCwdOutput('n/stray\np100\nn/work/repo\n').entries())).toEqual([[100, '/work/repo']]);
  });

  it('rejects Linux lsof permission diagnostics and deleted directories while keeping valid paths with parentheses', () => {
    // Measured on Ubuntu 24.04 (07.12.2026): non-root lsof on PID 1 exits 0 and prints a
    // readlink diagnostic on stdout, which was accepted as a working directory.
    const out = [
      'p1',
      'n/proc/1/cwd (readlink: Permission denied)',
      'p2',
      'n/proc/2/cwd (stat: No such file or directory)',
      'p3',
      'n/tmp/removed-dir (deleted)',
      'p4',
      'n/work/app (v2)',
      'p5',
      'nrelative/not-a-path',
    ].join('\n');
    expect(Array.from(parseLsofCwdOutput(out).entries())).toEqual([[4, '/work/app (v2)']]);
  });

  it('reads /proc/<pid>/cwd on Linux without spawning lsof, even when every PID is unreadable, in "/" or deleted', async () => {
    const asked: string[] = [];
    const lookup = await resolveProcessCwds(
      [100, 200, 300, 400],
      (target) => {
        asked.push(target);
        if (target === '/proc/200/cwd') throw new Error('EACCES');
        if (target === '/proc/300/cwd') return '/';
        if (target === '/proc/400/cwd') return '/tmp/removed-worktree (deleted)';
        return '/work/repo';
      },
      'linux',
    );
    expect(asked).toEqual(['/proc/100/cwd', '/proc/200/cwd', '/proc/300/cwd', '/proc/400/cwd']);
    expect(lookup).toEqual({ cwds: new Map([[100, '/work/repo']]), failed: false });

    // When all PIDs resolve to "/" or throw EACCES (cwdMap.size === 0), Linux must NOT fall back
    // to lsof (which takes ~700 ms on Docker hosts and prints Permission denied on stdout).
    const lsofFallback = async () => {
      throw new Error('lsof fallback must not be called when /proc is available on Linux');
    };
    const empty = await resolveProcessCwds(
      [1, 2, 3],
      (target) => {
        if (target === '/proc/1/cwd') throw new Error('EACCES');
        if (target === '/proc/2/cwd') return '/';
        return '/tmp/gone (deleted)';
      },
      'linux',
      () => true,
      lsofFallback,
    );
    // /proc always answers: a link it cannot read belongs to a process that is gone or another
    // user's, never to a lookup that gave no answer
    expect(empty).toEqual({ cwds: new Map(), failed: false });
  });

  it('returns an empty map for an empty PID list', async () => {
    expect(await resolveProcessCwds([])).toEqual({ cwds: new Map(), failed: false });
  });

  it('takes lsof that exits with 1 because a PID is gone or another user\'s as an answer: it read what there is', async () => {
    // Measured on macOS (07.12.2026): exit code 1 and nothing on stderr, whether it printed the
    // other PIDs or nothing at all
    const lsof = makeFakePs();
    lsof.setTable('p100\nfcwd\nn/work/repo\n', '');
    lsof.setMode('answers-exit-1');
    expect(await resolveCwdsViaLsof([100, 999_999], lsof.bin)).toEqual({
      cwds: new Map([[100, '/work/repo']]),
      failed: false,
    });
    lsof.setTable('', '');
    expect(await resolveCwdsViaLsof([999_999], lsof.bin)).toEqual({ cwds: new Map(), failed: false });
  });

  it('counts lsof that times out or cannot start as a lookup without an answer, keeping what it printed by then', async () => {
    // Without the difference, every directory of a scan was "none" while lsof hung, and a dev server
    // an agent had started in another repository was in its kill plan again (safety review, 07.12.2026)
    const lsof = makeFakePs();
    lsof.setTable('p100\nfcwd\nn/work/repo\n', '');
    lsof.setMode('answers-then-hangs');
    expect(await resolveCwdsViaLsof([100, 200], lsof.bin, 300)).toEqual({
      cwds: new Map([[100, '/work/repo']]),
      failed: true,
      error: 'lsof: timed out after 0.3 s',
    });
    for (const pid of lsof.pids()) expect(await goneWithin(pid, 2000)).toBe(true);

    const missing = await resolveCwdsViaLsof([100], path.join(path.dirname(lsof.bin), 'no-such-lsof'));
    expect(missing).toMatchObject({ cwds: new Map(), failed: true });
    expect(missing.failed && missing.error).toMatch(/^lsof: spawn .*no-such-lsof ENOENT$/);
  });

  it('counts lsof not started again, while one an earlier scan gave up on still runs, as a lookup without an answer', async () => {
    const lsof = makeFakePs();
    lsof.setMode('ignores-sigterm');
    // given up (SIGKILL after the grace period) but not reaped yet: the next call is refused
    const refused = await runHelper(lsof.bin, [], { timeoutMs: 300 }).catch(() => resolveCwdsViaLsof([100], lsof.bin));
    expect(refused).toEqual({
      cwds: new Map(),
      failed: true,
      error: 'lsof: still running from an earlier scan after its timeout; not started again until it ends',
    });
    const [stuck] = lsof.pids();
    await vi.waitFor(() => expect(isScanHelper(stuck)).toBe(false), { timeout: 3000, interval: 50 });
  });
});

describe('reading the process table', () => {
  const SELF = 4242;
  const table = (...pids: number[]): RawProcessInfo[] => pids.map((pid) => ({ pid, name: 'x', cmd: 'x', cpu: 0, memory: 0 }));
  const source = (name: string, result: RawProcessInfo[] | Error) => ({
    name,
    read: async () => {
      if (result instanceof Error) throw result;
      return result;
    },
  });
  // execFile puts the whole command line into its message; the reason must not repeat it
  const failed = (code: string | number) =>
    Object.assign(new Error('Command failed: /bin/ps -A -ww -o pid,args\nps: fork: Resource temporarily unavailable'), { code });

  it('takes the table of the second source when the first cannot be read', async () => {
    const rows = await readProcessTable([source('ps', failed('EAGAIN')), source('other', table(1, SELF))], SELF);
    expect(rows.map((r) => r.pid)).toEqual([1, SELF]);
  });

  it('rejects with the reason of each source when neither can be read, never with an empty table', async () => {
    // An empty table was taken for an empty machine: every hold was forgotten, and resume and the
    // exit had nothing left to continue (audit 2.A, 30.11.2026)
    const read = readProcessTable([source('ps', failed('EAGAIN')), source('other', failed(1))], SELF);
    await expect(read).rejects.toThrow('process table could not be read (ps: EAGAIN; other: exit code 1)');
    await expect(read).rejects.not.toThrow('/bin/ps');
  });

  it('counts a table without strayps itself as not read, and falls back', async () => {
    const rows = await readProcessTable([source('ps', table(1, 2)), source('other', table(1, SELF))], SELF);
    expect(rows.map((r) => r.pid)).toEqual([1, SELF]);
  });

  it('rejects when no source lists strayps itself', async () => {
    await expect(readProcessTable([source('ps', []), source('other', table(1))], SELF)).rejects.toThrow(
      'process table could not be read (ps: strayps itself is not in it; other: strayps itself is not in it)',
    );
  });
});

describe('the helper programs of a scan', () => {
  const SELF = 4242;
  const MAIN = [
    '  PID  PPID  PGID    RSS %CPU %MEM ELAPSED      TIME ARGS',
    ` ${SELF}     1  ${SELF}  50000  0.0  0.1   00:10   0:00.50 node strayps`,
    '',
  ].join('\n');
  const COMM = ['  PID COMM', ` ${SELF} node`, ''].join('\n');

  it('reads the table with ps at its path, and gives up on a ps that hangs: the table counts as not read', async () => {
    // Without a timeout, a hanging ps froze the scan silently, and the list it kept never counted
    // as outdated (audit 5.10, 30.11.2026)
    const ps = makeFakePs();
    ps.setTable(MAIN, COMM);
    const lcAllBefore = process.env.LC_ALL;
    process.env.LC_ALL = 'de_DE.UTF-8';
    try {
      expect((await readProcessTable(processTableSources(ps.bin, 5000), SELF)).map((row) => row.pid)).toEqual([SELF]);
    } finally {
      if (lcAllBefore === undefined) delete process.env.LC_ALL;
      else process.env.LC_ALL = lcAllBefore;
    }
    // numbers as "0.0", not "0,0" (de_DE dropped those lines); the character set stays the user's
    expect(ps.lastLocale()).toBe('C|unset|de_DE.UTF-8');

    ps.setMode('hangs');
    const started = performance.now();
    await expect(readProcessTable(processTableSources(ps.bin, 500), SELF)).rejects.toThrow(
      'process table could not be read (ps: timed out after 0.5 s)',
    );
    expect(performance.now() - started).toBeLessThan(2500);
    // both calls, for the table and for the program names
    expect(ps.pids()).toHaveLength(2);
    for (const pid of ps.pids()) expect(await goneWithin(pid, 2000)).toBe(true);
  });

  it('ends a synchronous helper with SIGKILL at its timeout: one that ignores SIGTERM cannot stop strayps', async () => {
    // execFileSync sends SIGTERM at its timeout and then waits for the child without end: a ps that
    // ignored it stopped the event loop, and with it the handlers that continue held processes on
    // SIGINT and SIGTERM (safety review, maintainer decision 07.12.2026)
    const ps = makeFakePs();
    ps.setMode('ignores-sigterm');
    const started = performance.now();
    expect(() => runHelperSync(ps.bin, [], { timeout: 500, stdio: ['ignore', 'pipe', 'ignore'] })).toThrow();
    expect(performance.now() - started).toBeLessThan(2500);
    for (const pid of ps.pids()) expect(await goneWithin(pid, 500)).toBe(true);
  });

  it('ends a helper that ignores SIGTERM with SIGKILL after the grace period', async () => {
    // A stopped process acts on SIGTERM only once it runs again
    const ps = makeFakePs();
    ps.setMode('ignores-sigterm');
    const started = performance.now();
    await expect(runHelper(ps.bin, PS_MAIN_ARGS, { timeoutMs: 500, killGraceMs: 200 })).rejects.toThrow(
      'timed out after 0.5 s',
    );
    expect(performance.now() - started).toBeLessThan(2500);
    expect(ps.pids()).toHaveLength(1);
    expect(await goneWithin(ps.pids()[0], 2000)).toBe(true);
  });

  it('stops waiting after the grace period, also while a process the helper started keeps its output open', async () => {
    const ps = makeFakePs();
    ps.setMode('leaves-pipe-open');
    const started = performance.now();
    await expect(runHelper(ps.bin, PS_MAIN_ARGS, { timeoutMs: 500, killGraceMs: 200 })).rejects.toThrow(
      'timed out after 0.5 s',
    );
    // the process it started keeps the output open for 3 s
    expect(performance.now() - started).toBeLessThan(2500);
    expect(ps.pids()).toHaveLength(1);
  });

  it('starts no helper again while one it gave up on still runs: helpers stuck for good never pile up', async () => {
    // A helper stuck in the kernel ends on no signal. Started again for every scan and stuck again,
    // they piled up until the user's process limit was reached (safety review, 07.12.2026). Here the
    // helper is given up on right as it gets SIGKILL, and asked for again before it has ended
    const ps = makeFakePs();
    const other = makeFakePs();
    ps.setMode('ignores-sigterm');
    let stuck = 0;
    let otherProgram: Promise<unknown> = Promise.resolve();
    const first = runHelper(ps.bin, PS_MAIN_ARGS, { timeoutMs: 500, killGraceMs: 200 });
    const again = first.catch(() => {
      [stuck] = ps.pids();
      ps.setMode('answers');
      // another program is not held back by it
      otherProgram = runHelper(other.bin, PS_MAIN_ARGS, { timeoutMs: 2000 });
      return runHelper(ps.bin, PS_MAIN_ARGS, { timeoutMs: 2000 });
    });
    await expect(first).rejects.toThrow('timed out after 0.5 s');
    await expect(again).rejects.toThrow(
      'still running from an earlier scan after its timeout; not started again until it ends',
    );
    await expect(otherProgram).resolves.toEqual({ stdout: '', stderr: '' });
    expect(stuck).toBeGreaterThan(0);
    expect(ps.pids()).toEqual([]);

    // once it has ended, the program runs again
    await vi.waitFor(() => expect(isScanHelper(stuck)).toBe(false));
    await expect(runHelper(ps.bin, PS_MAIN_ARGS, { timeoutMs: 2000 })).resolves.toEqual({ stdout: '', stderr: '' });
    expect(ps.pids()).toHaveLength(1);
  });

  it('knows the PID of each helper while it runs, and forgets it once the helper has ended', async () => {
    // pause never holds one (safety review of H1, 06.12.2026); once it has ended, its PID can name
    // any other process
    const ps = makeFakePs();
    ps.setMode('hangs');
    const running = runHelper(ps.bin, PS_MAIN_ARGS, { timeoutMs: 1000, killGraceMs: 200 });
    await vi.waitFor(() => expect(ps.pids()).toHaveLength(1));
    const [pid] = ps.pids();
    expect(isScanHelper(pid)).toBe(true);
    expect(isScanHelper(process.pid)).toBe(false);

    await expect(running).rejects.toThrow('timed out after 1 s');
    await vi.waitFor(() => expect(isScanHelper(pid)).toBe(false));
  });

  it('keeps the limit of 1 MiB of output that execFile has, unless the caller sets another', async () => {
    const ps = makeFakePs();
    ps.setMode('floods');
    await expect(runHelper(ps.bin, [], { timeoutMs: 5000 })).rejects.toMatchObject({
      code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
    });
    const { stdout } = await runHelper(ps.bin, [], { timeoutMs: 5000, maxBuffer: 2 * 1024 * 1024 });
    expect(stdout).toHaveLength(1_100_000);
  });

  it('reads the process table with ps alone, wherever ps is: there is no other way that runs a ps from PATH', () => {
    // ps-list, the fallback where ps had no fixed path, ran its own ps from PATH, where under npx and
    // npm scripts a repository's node_modules/.bin comes first, and that ps could not be ended at the
    // timeout (review, 20.11.2026; safety review, maintainer decision 07.12.2026)
    for (const bin of ['/bin/ps', '/usr/bin/ps', 'ps']) {
      expect(processTableSources(bin).map((source) => source.name)).toEqual(['ps']);
    }
  });
});

describe('telling "ps found no such process" from "ps could not answer"', () => {
  it('takes only a ps that ran, exited with 1 and said nothing on stderr for "no such process"', () => {
    // Shapes of execFileSync errors, as measured on macOS (30.11.2026)
    expect(psFoundNothing({ status: 1, signal: null, stderr: '' })).toBe(true);
    // ps ran but failed inside (a sysctl, /proc with the file table full): it says so on stderr,
    // with the same exit code 1 (safety review, 30.11.2026)
    expect(psFoundNothing({ status: 1, signal: null, stderr: 'ps: sysctl: Cannot allocate memory\n' })).toBe(false);
    expect(psFoundNothing({ status: 1, signal: null, stderr: 'ps: process id too large: 999999\n' })).toBe(false);
    expect(psFoundNothing({ status: 2, signal: null, stderr: '' })).toBe(false);
    // stderr not captured: nothing to tell the two apart by
    expect(psFoundNothing({ status: 1, signal: null })).toBe(false);
    // could not start (process limit, missing binary), or killed by the timeout: no answer at all
    expect(psFoundNothing({ code: 'EAGAIN', status: null, signal: null })).toBe(false);
    expect(psFoundNothing({ code: 'ENOENT', status: null, signal: null })).toBe(false);
    expect(psFoundNothing({ code: 'ETIMEDOUT', status: null, signal: 'SIGTERM' })).toBe(false);
    expect(psFoundNothing(new Error('anything else'))).toBe(false);
  });
});
