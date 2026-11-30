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

  it('answers "unknown" when ps ran and found no such process', () => {
    execFileSync.mockImplementation(() => {
      throw failure({ status: 1, signal: null });
    });
    expect(() => defaultProcessAge(4242)).not.toThrow();
    expect(defaultProcessAge(4242)).toBeUndefined();
  });

  it('throws when ps gave no answer, so that kill sends nothing to a PID it could not check', () => {
    // An age not read counted as a check passed (safety review, 30.11.2026)
    for (const fields of [
      { code: 'EAGAIN', status: null, signal: null },
      { code: 'ETIMEDOUT', status: null, signal: 'SIGTERM' },
    ]) {
      execFileSync.mockImplementation(() => {
        throw failure(fields);
      });
      expect(() => defaultProcessAge(4242), String(fields.code)).toThrow();
    }
  });
});
