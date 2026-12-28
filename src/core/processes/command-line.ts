// Command lines as strayps shows them: secrets redacted first, then shortened. They come from
// every process on the machine and end up in screenshots and logs.

import { claudeMcpServerMode, isClaudeCodeInstall } from './program-names.js';
import { redactSecrets } from './redact.js';

export { redactSecrets } from './redact.js';

/**
 * Redacted first, shortened after: cut first, a URL lost its "@" and a token its length, and the
 * visible part of a secret was shown (external audit, 21.11.2026).
 *
 * Shortens to `claude-code` only when the process is actually recognized as that agent (never for
 * unrelated commands such as `vim .../claude-code/README.md` or `tail -f .../claude-code/debug.log`).
 * Claude Code running as an MCP server keeps its mode: `claude-code --claude-in-chrome-mcp`.
 */
export function formatReadableCmd(
  rawName: string,
  rawCmd: string,
  options?: { isAgent?: boolean },
): string {
  return readableCmd(rawName, redactSecrets(rawCmd), options?.isAgent ?? true);
}

function readableCmd(rawName: string, rawCmd: string, isAgent: boolean): string {
  const cmd = rawCmd.trim();

  if (isClaudeCodeInstall({ name: rawName, cmd })) {
    if (isAgent) {
      const modelMatch = cmd.match(/--model[=\s]+([^\s]+)/);
      const modelSuffix = modelMatch ? ` (${modelMatch[1]})` : '';
      return `claude-code${modelSuffix}`;
    }
    // Not a session but Claude Code as an MCP server (the Chrome bridge of the VS Code extension,
    // `mcp serve`): named by its mode. The install path alone filled the line, and the kill
    // question called the bridge "native-bin..." (audit, 28.12.2026).
    const mode = claudeMcpServerMode({ name: rawName, cmd });
    if (mode) return `claude-code ${mode}`;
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
