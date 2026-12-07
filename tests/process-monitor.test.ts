import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ProcessMonitor } from '../src/core/process-monitor.js';
import type * as CwdModule from '../src/core/processes/cwd.js';
import type * as MemoryModule from '../src/core/processes/memory.js';
import { parseElapsedTime } from '../src/core/processes/system.js';
import type { RawProcessInfo } from '../src/core/processes/types.js';

// The real lsof and footprint must never run in this file: a mutation or a wrong default would
// point them at the made-up PIDs of a fake table, which on a real machine name anyone's process.
const realTools = vi.hoisted(() => ({
  readFootprints: vi.fn(async () => new Map<number, number>()),
  resolveProcessCwds: vi.fn(async () => ({ cwds: new Map<number, string>(), failed: false as const })),
}));
vi.mock('../src/core/processes/memory.js', async (importOriginal) => ({
  ...(await importOriginal<typeof MemoryModule>()),
  readFootprints: realTools.readFootprints,
}));
vi.mock('../src/core/processes/cwd.js', async (importOriginal) => ({
  ...(await importOriginal<typeof CwdModule>()),
  resolveProcessCwds: realTools.resolveProcessCwds,
}));

describe('ProcessMonitor', () => {
  it('never reads working directories or memory of the PIDs of a custom process table', async () => {
    realTools.readFootprints.mockClear();
    realTools.resolveProcessCwds.mockClear();
    const monitor = new ProcessMonitor({
      rootDir: '/Users/dev/projects/current-app',
      selfPid: 1000,
      processLister: async () => [{ pid: 4201, name: 'claude', cmd: 'claude', cpu: 1, rssKb: 2048 }],
    });
    const [proc] = await monitor.scan(1_000);
    expect(proc).toMatchObject({ pid: 4201, memorySource: 'rss', memoryMb: 2 });
    expect(proc.cwd).toBeUndefined();
    expect(realTools.readFootprints).not.toHaveBeenCalled();
    expect(realTools.resolveProcessCwds).not.toHaveBeenCalled();
  });

  it('keeps a threshold when it is set to zero or less', () => {
    const monitor = new ProcessMonitor({ selfPid: 1000, processLister: async () => [], staleSessionHours: 2, mcpSilenceTimeoutSec: 30 });
    monitor.setStaleSessionHours(0);
    monitor.setStaleSessionHours(-1);
    monitor.setSilenceTimeoutSec(0);
    monitor.setSilenceTimeoutSec(-5);
    expect(monitor.getStaleSessionHours()).toBe(2);
    expect(monitor.getSilenceTimeoutSec()).toBe(30);
    monitor.setStaleSessionHours(0.5);
    monitor.setSilenceTimeoutSec(90);
    expect(monitor.getStaleSessionHours()).toBe(0.5);
    expect(monitor.getSilenceTimeoutSec()).toBe(90);
  });

  it('lists MCP servers and tracks their CPU activity, but no browser or app that no agent started', async () => {
    let mockProcesses: RawProcessInfo[] = [
      {
        pid: 4101,
        name: 'node',
        cmd: 'node /usr/local/bin/playwright-mcp-server',
        cpu: 12.5,
        memory: 2.1,
      },
      {
        pid: 4102,
        name: 'Chromium',
        cmd: '/Applications/Chromium.app --headless --remote-debugging-port=9222',
        cpu: 0,
        memory: 4.5,
      },
      {
        pid: 9999,
        name: 'Finder',
        cmd: '/System/Library/CoreServices/Finder.app',
        cpu: 0.2,
        memory: 1.0,
      },
      // an MCP server named only by the package scope of the protocol
      {
        pid: 4103,
        name: 'node',
        cmd: 'node /usr/local/lib/node_modules/@modelcontextprotocol/server-memory/dist/index.js',
        cpu: 0,
        memory: 0.3,
      },
    ];

    const t0 = 1_000_000;
    const monitor = new ProcessMonitor({
      rootDir: '/Users/dev/projects/strayps',
      mcpSilenceTimeoutSec: 45,
      selfPid: 1000,
      processLister: async () => mockProcesses,
    });

    const list = await monitor.scan(t0);

    expect(list.map((p) => p.pid)).toEqual([4101, 4103]);
    expect(list[0].category).toBe('mcp');
    expect(list[0].status).toBe('ACTIVE');
    expect(list[1].category).toBe('mcp');
  });

  it('marks an orphaned MCP process as FROZEN after mcpSilenceTimeoutSec and can terminate it', async () => {
    let mockProcesses: RawProcessInfo[] = [
      {
        pid: 5001,
        ppid: 1,
        pgid: 5000,
        name: 'node',
        cmd: 'npx @playwright/mcp@latest',
        cpu: 0,
        memory: 3.4,
      },
    ];

    const killedPids: number[] = [];
    const onFrozen = vi.fn();
    const onKilled = vi.fn();

    const t0 = 2_000_000;
    const monitor = new ProcessMonitor({
      rootDir: '/Users/dev/projects/strayps',
      mcpSilenceTimeoutSec: 45,
      agentActive: true,
      selfPid: 1000,
      processLister: async () => mockProcesses,
      processKiller: (pid) => {
        killedPids.push(pid);
        mockProcesses = mockProcesses.filter((p) => p.pid !== pid);
        return true;
      },
    });

    monitor.on('process-frozen', onFrozen);
    monitor.on('process-killed', onKilled);

    // Initial scan at t0
    await monitor.scan(t0);
    expect(monitor.getFrozenProcesses()).toHaveLength(0);

    // Scan at t0 + 30s (still below 45s threshold)
    await monitor.scan(t0 + 30_000);
    expect(monitor.getFrozenProcesses()).toHaveLength(0);

    // Scan at t0 + 46s (exceeds 45s silence threshold -> FROZEN!)
    await monitor.scan(t0 + 46_000);
    const frozen = monitor.getFrozenProcesses();
    expect(frozen).toHaveLength(1);
    expect(frozen[0].pid).toBe(5001);
    expect(frozen[0].status).toBe('FROZEN');
    expect(frozen[0].silenceSec).toBe(46);
    expect(onFrozen).toHaveBeenCalledTimes(1);
    // reported once, not on every scan it stays frozen
    await monitor.scan(t0 + 48_000);
    expect(onFrozen).toHaveBeenCalledTimes(1);

    // 1-Click Kill
    const killed = monitor.killProcess(5001);
    expect(killed).toBe(true);
    expect(killedPids).toContain(5001);
    expect(onKilled).toHaveBeenCalledTimes(1);
    expect(monitor.getProcesses()).toHaveLength(0);
  });

  it('recovers an orphaned FROZEN process on a CPU heartbeat', async () => {
    const mockProcesses: RawProcessInfo[] = [
      {
        pid: 6001,
        ppid: 1,
        pgid: 6000,
        name: 'node',
        cmd: 'node /x/node_modules/.bin/mcp-server-fetch',
        cpu: 0,
        memory: 2.0,
      },
    ];

    const t0 = 5_000_000;
    const monitor = new ProcessMonitor({
      mcpSilenceTimeoutSec: 45,
      agentActive: true,
      selfPid: 1000,
      processLister: async () => mockProcesses,
    });

    const onRecovered = vi.fn();
    monitor.on('process-recovered', onRecovered);
    await monitor.scan(t0);
    await monitor.scan(t0 + 50_000);
    expect(monitor.getFrozenProcesses()).toHaveLength(1);
    expect(onRecovered).not.toHaveBeenCalled();

    // its own CPU activity does
    mockProcesses[0].cpu = 3;
    await monitor.scan(t0 + 52_000);
    expect(monitor.getFrozenProcesses()).toHaveLength(0);
    expect(onRecovered).toHaveBeenCalledTimes(1);
    expect(onRecovered.mock.calls[0][0]).toMatchObject({ pid: 6001, status: 'ACTIVE' });
  });

  it('monitors multiple simultaneous AI coding agents and MCP servers across repositories', async () => {
    const mockProcesses: RawProcessInfo[] = [
      {
        pid: 62536,
        name: 'claude',
        cmd: '/Users/dev/.vscode/extensions/anthropic.claude-code/resources/native-binary/claude --model=claude-sonnet-5-5 --allowedTools=mcp__computer-use',
        cwd: '/Users/dev/projects/current-app',
        cpu: 4.2,
        memory: 1.3,
      },
      {
        pid: 66817,
        name: 'claude',
        cmd: 'claude',
        cwd: '/Users/dev/projects/current-app',
        cpu: 0.8,
        memory: 0.7,
      },
      {
        pid: 62979,
        name: 'node',
        cmd: 'node /Users/dev/.npm/_npx/15c8/node_modules/.bin/dataforseo-mcp-server',
        cwd: '/Users/dev/projects/current-app',
        cpu: 0.0,
        memory: 0.2,
      },
      {
        pid: 12317,
        name: 'node',
        cmd: 'node /Users/dev/.npm/_npx/15c8/node_modules/.bin/dataforseo-mcp-server',
        cwd: '/Users/dev/projects/old-app',
        cpu: 0.0,
        memory: 0.1,
      },
    ];

    const monitor = new ProcessMonitor({
      rootDir: '/Users/dev/projects/current-app',
      mcpSilenceTimeoutSec: 45,
      selfPid: 1000,
      processLister: async () => mockProcesses,
    });

    const list = await monitor.scan(10_000);
    expect(list).toHaveLength(4);

    const agents = list.filter((p) => p.category === 'agent');
    const mcps = list.filter((p) => p.category === 'mcp');

    expect(agents).toHaveLength(2);
    expect(agents.map((a) => a.cmd)).toContain('claude-code (claude-sonnet-5-5)');
    expect(mcps).toHaveLength(2);
  });

  it('parses POSIX elapsed uptime and reports multi-day processes from other repos as STALE with exact RAM in MB', async () => {
    expect(parseElapsedTime('13-19:48:03')).toEqual({
      elapsedSec: 13 * 86400 + 19 * 3600 + 48 * 60 + 3,
      formattedUptime: '13d 19h',
    });
    expect(parseElapsedTime('01:49:20')).toEqual({
      elapsedSec: 1 * 3600 + 49 * 60 + 20,
      formattedUptime: '1h 49m',
    });

    const mockProcesses: RawProcessInfo[] = [
      {
        pid: 11905,
        ppid: 11904,
        name: 'claude',
        cmd: '/Users/dev/Library/Application Support/Claude/claude-code/2.1.308/claude.app/Contents/MacOS/claude --model=claude-sonnet-5-5',
        cwd: '/Users/dev/projects/old-app',
        rssKb: 69308,
        etime: '13-19:48:03',
        cpuTimeSec: 42.5,
        cpu: 0.1,
        memory: 0.4,
      },
      {
        pid: 91585,
        ppid: 1,
        name: 'Claude',
        cmd: '/Applications/Claude.app/Contents/MacOS/Claude',
        rssKb: 124000,
        etime: '14-20:55:13',
        cpu: 4.1,
        memory: 0.8,
      },
    ];

    const monitor = new ProcessMonitor({
      rootDir: '/Users/dev/projects/current-app',
      mcpSilenceTimeoutSec: 45,
      selfPid: 1000,
      staleQuietSec: 0,
      processLister: async () => mockProcesses,
    });

    const list = await monitor.scan(10_000);
    // Main Claude Desktop GUI app (91585) is filtered out; stale agent from the old project (11905) is flagged STALE
    expect(list).toHaveLength(1);
    expect(list[0].pid).toBe(11905);
    expect(list[0].status).toBe('STALE');
    expect(list[0].pauseTarget).toBe(false);
    expect(list[0].memoryMb).toBe(67.7);
    expect(list[0].uptime).toBe('13d 19h');
  });

  it('never marks a long-running (>6h) agent session in the CURRENTLY watched repository as STALE', async () => {
    const mockProcesses: RawProcessInfo[] = [
      {
        pid: 62536,
        ppid: 62163,
        name: 'claude',
        cmd: '/Users/dev/.vscode/extensions/anthropic.claude-code/resources/native-binary/claude',
        cwd: '/Users/dev/projects/current-app',
        rssKb: 198963,
        etime: '06:07:12',
        cpu: 0.0,
        memory: 1.2,
      },
    ];

    const monitor = new ProcessMonitor({
      rootDir: '/Users/dev/projects/current-app',
      mcpSilenceTimeoutSec: 45,
      selfPid: 1000,
      processLister: async () => mockProcesses,
    });

    const list = await monitor.scan(10_000);
    expect(list).toHaveLength(1);
    expect(list[0].status).not.toBe('STALE');
    expect(list[0].pauseTarget).toBe(true);
  });
});

describe('system programs', () => {
  it('runs ps, lsof and footprint by their constant, never by a bare name through PATH', () => {
    // Through PATH, npx and npm scripts run a program of that name from the watched repository's
    // node_modules/.bin. isForegroundProcess still called a bare 'ps' (external audit, 21.11.2026)
    const root = path.join(import.meta.dirname, '..', 'src');
    const files = fs.readdirSync(root, { recursive: true, encoding: 'utf-8' }).filter((f) => f.endsWith('.ts'));
    const bare = /\b(?:execFile|execFileSync|execFileAsync|spawn|spawnSync|exec|execSync)\(\s*['"`](?:ps|lsof|footprint)\b/;
    const offenders = files.filter((f) => bare.test(fs.readFileSync(path.join(root, f), 'utf-8')));
    expect(files.length).toBeGreaterThan(5);
    expect(offenders).toEqual([]);
  });

  it('runs every synchronous helper program through runHelperSync, which ends it with SIGKILL at its timeout', () => {
    // execFileSync's own SIGTERM left a ps that ignored it running, and strayps waiting for it with
    // the event loop stopped (safety review, maintainer decision 07.12.2026)
    const root = path.join(import.meta.dirname, '..', 'src');
    const files = fs.readdirSync(root, { recursive: true, encoding: 'utf-8' }).filter((f) => f.endsWith('.ts'));
    const calls = files.flatMap((file) =>
      fs
        .readFileSync(path.join(root, file), 'utf-8')
        .split('\n')
        .filter((line) => /\bexecFileSync\(/.test(line))
        .map((line) => ({ file, line: line.trim() })),
    );
    expect(calls).toEqual([
      { file: path.join('core', 'processes', 'system.ts'), line: expect.stringContaining("killSignal: 'SIGKILL'") },
    ]);
  });
});
