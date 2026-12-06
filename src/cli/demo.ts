import os from 'node:os';
import path from 'node:path';
import type { ProcessMonitorOptions } from '../core/process-monitor.js';
import { formatElapsedTime, parseElapsedTime } from '../core/processes/system.js';
import type { RawProcessInfo } from '../core/processes/types.js';

/** Believable sample processes for `--demo`: one of each classification. */
export function createDemoProcesses(rootDir: string): RawProcessInfo[] {
  const otherRepo = path.join(os.homedir(), 'projects', 'old-shop');
  return [
    {
      pid: 48110,
      name: 'claude',
      cmd: 'claude --model claude-sonnet-5-5',
      cwd: rootDir,
      cpu: 6.4,
      rssKb: 231_400,
      etime: '12:31',
    },
    {
      pid: 48244,
      ppid: 48110,
      name: 'node',
      cmd: 'node ./node_modules/.bin/mcp-server-git --stdio',
      cwd: rootDir,
      cpu: 14.2,
      rssKb: 62_100,
      etime: '12:29',
    },
    {
      pid: 48210,
      ppid: 48110,
      name: 'node',
      cmd: 'npx @modelcontextprotocol/server-filesystem .',
      cwd: rootDir,
      cpu: 0,
      rssKb: 48_300,
      etime: '12:29',
    },
    {
      pid: 31877,
      name: 'claude',
      cmd: 'claude --model claude-sonnet-5-5',
      cwd: otherRepo,
      cpu: 0,
      // its CPU time does not move: after ten minutes of the demo it is called stale
      cpuTimeSec: 95.2,
      rssKb: 128_500,
      etime: '11-19:42:10',
    },
    {
      pid: 31902,
      ppid: 1,
      // its process group lost its leader: an orphan, not an app started by launchd
      pgid: 31890,
      name: 'node',
      cmd: 'node /Users/demo/.npm/_npx/15c8/node_modules/.bin/dataforseo-mcp-server',
      cpu: 0,
      rssKb: 18_200,
      etime: '11-19:42:01',
    },
  ];
}

/**
 * Fake process table, signal handler, liveness check and footprint reader for `--demo`.
 * Nothing in demo mode ever touches a real process or reads a real PID's memory.
 */
export function createDemoMonitorOptions(
  rootDir: string,
): Pick<ProcessMonitorOptions, 'processLister' | 'processKiller' | 'processAlive' | 'memoryReader'> {
  let demoProcesses = createDemoProcesses(rootDir);
  // The demo's processes age like real ones, on the monitor's clock: with a fixed age, a held
  // process looked like a new one under the same PID after two seconds, pause forgot it, and
  // resume said "Nothing is paused"
  const demoStartedAt = performance.now();
  const agedDemoProcesses = (): RawProcessInfo[] => {
    const sec = Math.floor((performance.now() - demoStartedAt) / 1000);
    return demoProcesses.map((p) =>
      p.etime === undefined ? p : { ...p, etime: formatElapsedTime(parseElapsedTime(p.etime).elapsedSec + sec) },
    );
  };
  return {
    processLister: async () => agedDemoProcesses(),
    processKiller: (pid: number, signal?: NodeJS.Signals) => {
      // pause and resume only hold and continue; the demo process stays in the list
      if (signal === 'SIGSTOP' || signal === 'SIGCONT') {
        return demoProcesses.some((p) => p.pid === pid);
      }
      const before = demoProcesses.length;
      demoProcesses = demoProcesses.filter((p) => p.pid !== pid);
      return demoProcesses.length < before;
    },
    processAlive: () => false,
    // The demo's own numbers as the footprint: footprint must never inspect a made-up PID
    memoryReader: async (pids: number[]) =>
      new Map(
        demoProcesses
          .filter((p) => pids.includes(p.pid) && p.rssKb !== undefined)
          .map((p) => [p.pid, p.rssKb! * 1024]),
      ),
  };
}
