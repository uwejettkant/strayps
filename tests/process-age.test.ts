import { beforeEach, describe, expect, it, vi } from 'vitest';

// ps is never run here: execFileSync answers as measured on macOS (30.11.2026)
const execFileSync = vi.fn();
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync: (...args: unknown[]) => execFileSync(...args),
}));

const { defaultProcessAge } = await import('../src/core/processes/system.js');

const failure = (fields: Record<string, unknown>) => Object.assign(new Error('spawnSync /bin/ps failed'), fields);

describe('reading the age of one process', () => {
  beforeEach(() => {
    execFileSync.mockReset();
  });

  it('reads the age ps prints', () => {
    execFileSync.mockReturnValue('   01:02:03\n');
    expect(defaultProcessAge(4242)).toBe(3723);
  });

  it('answers "gone" when ps ran and found no such process', () => {
    execFileSync.mockImplementation(() => {
      throw failure({ status: 1, signal: null, stderr: '', stdout: '' });
    });
    expect(() => defaultProcessAge(4242)).not.toThrow();
    expect(defaultProcessAge(4242)).toBe('gone');
  });

  it('throws when ps gave no answer, so that kill sends nothing to a PID it could not check', () => {
    // An age not read counted as a check passed (safety review, 30.11.2026)
    for (const fields of [
      { code: 'EAGAIN', status: null, signal: null },
      { code: 'ETIMEDOUT', status: null, signal: 'SIGTERM' },
      // ran, but failed inside: exit code 1 too, with a message
      { code: 'exit 1 with stderr', status: 1, signal: null, stderr: 'ps: sysctl: Cannot allocate memory\n' },
    ]) {
      execFileSync.mockImplementation(() => {
        throw failure(fields);
      });
      expect(() => defaultProcessAge(4242), String(fields.code)).toThrow();
    }
    // ran, exited 0, printed no age
    execFileSync.mockReturnValue('\n');
    expect(() => defaultProcessAge(4242), 'no output').toThrow();
  });

  it('captures what ps writes to stderr, so that a failure inside ps can be told from "no such process"', () => {
    execFileSync.mockReturnValue('00:05\n');
    defaultProcessAge(4242);
    expect(execFileSync.mock.calls[0][2]).toMatchObject({ stdio: ['ignore', 'pipe', 'pipe'] });
  });
});
