// Working directories of processes: where an agent works decides which repository it belongs to.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { promisify } from 'node:util';
import { LSOF_BIN } from './system.js';

const execFileAsync = promisify(execFile);

/**
 * Rejects `/` (says nothing about a repository), relative/empty strings, Linux kernel `(deleted)`
 * markers on removed working directories, and Linux `lsof` stdout diagnostics such as
 * `/proc/1/cwd (readlink: Permission denied)` that `lsof` prints with exit code 0.
 */
function isUsableCwdPath(rawPath: string): boolean {
  if (!rawPath || rawPath === '/' || !rawPath.startsWith('/')) return false;
  if (rawPath.endsWith(' (deleted)')) return false;
  if (/\s\((?:readlink|stat): [^)]+\)$/.test(rawPath)) return false;
  return true;
}

/**
 * Parses `lsof -a -d cwd -p <pids> -Fn` output (`p<pid>` / `n<path>` records).
 */
export function parseLsofCwdOutput(stdout: string): Map<number, string> {
  const cwdMap = new Map<number, string>();
  let currentPid: number | null = null;
  for (const line of stdout.split('\n')) {
    if (line.startsWith('p')) {
      currentPid = Number(line.slice(1));
    } else if (line.startsWith('n') && currentPid !== null) {
      const rawPath = line.slice(1).trim();
      if (isUsableCwdPath(rawPath)) {
        cwdMap.set(currentPid, rawPath);
      }
    }
  }
  return cwdMap;
}

async function resolveCwdsViaLsof(pids: number[]): Promise<Map<number, string>> {
  try {
    const { stdout } = await execFileAsync(
      LSOF_BIN,
      ['-a', '-d', 'cwd', '-p', pids.join(','), '-Fn'],
      { timeout: 1500 },
    );
    return parseLsofCwdOutput(stdout);
  } catch (err) {
    // lsof exits non-zero when some PIDs vanished but still prints the rest
    const partial = (err as { stdout?: unknown }).stdout;
    if (typeof partial === 'string' && partial.length > 0) {
      return parseLsofCwdOutput(partial);
    }
    // lsof missing, permission boundary, or timeout
  }
  return new Map();
}

/**
 * Resolves the working directory (`cwd`) for a list of PIDs: `/proc/<pid>/cwd` on Linux,
 * `lsof` elsewhere. Unresolvable PIDs are simply missing from the result.
 */
export async function resolveProcessCwds(
  pids: number[],
  readLink: (target: string) => string = fs.readlinkSync,
  platform: NodeJS.Platform = process.platform,
  hasProc?: () => boolean,
  lsofFallback: (pids: number[]) => Promise<Map<number, string>> = resolveCwdsViaLsof,
): Promise<Map<number, string>> {
  const cwdMap = new Map<number, string>();
  if (pids.length === 0) return cwdMap;

  if (platform === 'linux') {
    const procAvailable = hasProc ? hasProc() : readLink !== fs.readlinkSync || fs.existsSync('/proc/self');
    if (procAvailable) {
      for (const pid of pids) {
        try {
          const cwd = readLink(`/proc/${pid}/cwd`);
          if (isUsableCwdPath(cwd)) cwdMap.set(pid, cwd);
        } catch {
          // Process gone or owned by another user
        }
      }
      // On Linux, /proc/<pid>/cwd is the authoritative kernel interface: falling back to lsof when
      // cwdMap is empty (all PIDs in "/" or owned by another user) cannot read more, adds ~700 ms
      // on Docker hosts, and emits "/proc/<pid>/cwd (readlink: Permission denied)" on stdout
      // (Linux verification, 07.12.2026).
      return cwdMap;
    }
  }

  return lsofFallback(pids);
}

/**
 * The home directory as strayps compares it: HOME=/Users/x/ names the same directory as /Users/x.
 * With the slash, an agent started in the home directory was not seen as working there, and its
 * kill plan took along the other agents started there (safety review, 21.11.2026).
 */
export function homeDirectory(): string {
  return os.homedir().replace(/\/+$/, '');
}
