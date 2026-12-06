// Command lines as strayps shows them: secrets redacted first, then shortened. They come from
// every process on the machine and end up in screenshots and logs.

import { redactSecrets } from './redact.js';

export { redactSecrets } from './redact.js';

/**
 * Redacted first, shortened after: cut first, a URL lost its "@" and a token its length, and the
 * visible part of a secret was shown (external audit, 21.11.2026).
 */
export function formatReadableCmd(rawName: string, rawCmd: string): string {
  return readableCmd(rawName, redactSecrets(rawCmd));
}

function readableCmd(rawName: string, rawCmd: string): string {
  const cmd = rawCmd.trim();

  if (
    cmd.includes('claude-code') ||
    cmd.includes('/native-binary/claude') ||
    cmd.includes('/claude.app/Contents/MacOS/claude')
  ) {
    const modelMatch = cmd.match(/--model[=\s]+([^\s]+)/);
    const modelSuffix = modelMatch ? ` (${modelMatch[1]})` : '';
    return `claude-code${modelSuffix}`;
  }

  if (rawName === 'claude' || cmd === 'claude' || cmd.startsWith('claude ')) {
    return cmd.length > 80 ? `${cmd.slice(0, 77)}...` : cmd;
  }

  const binMatch = cmd.match(/\.bin\/([^\s]+)/);
  if (binMatch) {
    return `node .bin/${binMatch[1]}`;
  }

  return cmd.length > 100 ? `${cmd.slice(0, 97)}...` : cmd;
}
