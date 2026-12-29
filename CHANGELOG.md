# Changelog

All notable changes to `strayps` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.4] - 2026-12-29

### Changed

- **Dependency ranges:** raised the minimum ranges in `package.json` to `@hono/node-server@^2.1.13` and `hono@^5.0.3` to match the security updates already resolved in `package-lock.json` (#47).

### Fixed

- **Claude Code labels and macOS spaced paths:** Claude Code running in its MCP-server modes (`--claude-in-chrome-mcp`, `mcp serve`) is now shown by mode (`claude-code --claude-in-chrome-mcp`, `claude-code mcp serve`) instead of a truncated install path (`…/resources/native-bin...`), sessions started from Claude Desktop's `claude-code-*` copy are shortened to `claude-code` and excluded from `isAppOrTerminal` so wrapper accounting and pause trees stay intact, and `kill` confirmations extract the executable filename rather than the first space-delimited segment (e.g. `Application`) for macOS paths containing spaces (#47, #48).
- **`watch` during the first ten minutes (`staleUnknown`):** the full-screen terminal view, the `status` command inside a running `watch`, and the web dashboard now report how many processes older than `limits.staleSessionHours` cannot be judged as `STALE` yet (`stale not known yet for N (takes 10m)`), dimming `none seen` until the 10-minute window has elapsed; the full-screen metric grid also stacks into four rows automatically whenever a wide `LEFT BEHIND` cell would push `PAUSED` past the right edge (#47).
- **Dashboard selection indicator:** when live updates to the activity log or process list are deferred while text inside it is selected, the list subtitle now shows `waits while text in it is selected` in amber without shifting layout (#47).
- **Shutdown summary wording:** fixed singular/plural grammar (`1 process alert`, `1 process terminated`) in the exit summary line (#47).

## [0.1.3] - 2026-12-28

### Changed

- **Unlisted wrapper RAM accounting & `kill` transparency:** package-launcher wrappers (`npm exec`, `npx`, `uvx`, `uv tool run`, `uv run`, `bun x`, `pnpx`, `pnpm dlx/exec`, `yarn dlx/exec`, `pipx run`) and intermediate launchers under an agent are now measured in the same `footprint` pass (with RSS `~` fallback), attached as `MonitoredProcess.wrappers` and `KillPlan.wrappers` (deduplicated by PID, never including interactive user shells or wrappers shared with excluded processes), and reported alongside memory totals in `strayps status`, `strayps watch`, the web dashboard, and `kill` confirmations (`wrapper (not signalled)`). Unlisted wrappers are never signalled by `kill` (#45).
- **Dashboard layout for wide and tall windows:** from `lg` up the page fills the viewport height and width instead of capping at `1280px` / `460px`; the activity log takes a fixed sidebar column with wrapped messages, while the process list fills the remaining width with an auto-filling multi-column grid and multi-line wrapped reasons (#45).
- **Dependencies:** Updated `@hono/node-server` from `2.1.11` to `2.1.13` (security fixes) and `hono` from `5.0.2` to `5.0.3` (#43).

### Fixed

- **`uvx` / package-launcher double-listing:** wrapper hiding previously only matched `npm exec `, causing `uvx`, `uv tool run`, `npx`, `bun x`, and `node .../npm-cli.js exec` wrappers to be listed twice alongside their MCP servers. Package-launcher wrappers are now hidden whenever a recognized MCP server runs below them (while keeping leaf launchers whose child does not name MCP visible, and keeping `deno run` / `bun run` eligible as Rule-3 agents) (#45).
- **Claude Code MCP server modes (`--claude-in-chrome-mcp`, `claude mcp serve`):** Claude Code's Chrome bridge started by VS Code and `claude mcp serve` were previously recognized as `agent` sessions, turning `STALE` after 6 h + 10 min idle, showing up as pause targets in the watched repository and announcing "Its agent session ends." on `kill`. Both are now recognized as `mcp` servers via a closed leading-argument check (`STANDBY` while their editor runs, `FROZEN` when orphaned), while prompts or later flags mentioning those tokens remain `agent` sessions (#45).
- **Dashboard polish:** replaced invalid `py-0.2` pill padding classes with `py-px`, fixed singular/plural wording on the event count badge (`1 event`), and preserved active text selections and tooltips across live stream updates by skipping unchanged list rewrites and deferring DOM replacement while text inside a list is selected (#45).
- **`strayps config` output and limit validation:** `strayps config set agents …` now prints `(was none)` instead of `(was )` when replacing an empty list; `strayps config` no longer claims values come from a symlinked or unreadable `.strayps.json` or global settings file; fractional limits (such as `staleSessionHours: 1.5`) and unsafe integers in settings files, reloads and overrides are now rejected with a warning instead of being silently truncated (#45).
- **Long command lines during scans:** `parseProcessCommand` now tokenizes trailing arguments on demand and caches parsed commands per process record, keeping scans fast even when processes carry 300 KB argument lists (#45).
- **MCP servers left behind under `npm exec` / `npx` / `uvx`:** when an agent dies, only the wrapper it started moves to PID 1 (or `systemd --user`), so the server below it stayed `STANDBY` ("waiting for tool call") for good. A process is now called `FROZEN` as well when the launcher it was started through has lost its parent, and the reason names that launcher. Nothing changes while the agent, the app or the other MCP server that started it still runs (#45).
- **Old orphans:** a process whose parent is gone, older than `limits.staleSessionHours` and working outside the current repository, was `IDLE` for ten minutes and then `STALE`, and nothing said that its parent was gone. When it is idle, it is `FROZEN` from the first scan on now, also in `strayps status` (#45).
- **Orphans that are still used:** a server that a script put in the background and that its clients reach over HTTP was `FROZEN` between two requests. It is `ACTIVE` or `IDLE` now once strayps has seen it at work without its parent: it started a process, or used 8 seconds of CPU time, within the last ten minutes. What it did before its parent went does not count (#45).
- **Servers that end a moment after their agent:** when a scan fell in between, such a server was logged as `FROZEN` at once, or as `STALE` when it was older than `limits.staleSessionHours`. The 45 seconds of `limits.mcpSilenceTimeoutSec` count from the scan that saw the parent go now, and it is neither before they are over. They were the age of the process, and still are for one whose parent was gone before strayps saw it. `strayps config`, the README and the dashboard, which called the setting a time without CPU activity, say so (#45).
- **Young orphans:** in its first 45 seconds an MCP server whose parent is gone was `STANDBY` ("PPID 1 alive"). It is `IDLE` until then now, and whenever an orphan is not `FROZEN`, its reason still names the parent that is gone (#45).
- **One alert per orphan:** an orphan that uses a little CPU time now and then left `FROZEN` for one scan each time and was logged as a new critical alert with the next one. It is logged once now, also when it was logged as `STALE` before: that its parent is gone is news then (#45).
- **Containers:** a process in the process group of PID 1 is no longer taken for an orphan, because in a container that is what the entry point started. An orphan that an agent left behind in that group is not recognized any more either (#45).
- **`strayps status` and stale processes:** one scan cannot tell whether an old process is idle, but `status` counted "0 stale/frozen" while `strayps watch` called the same processes `STALE`. It now says for how many processes older than `limits.staleSessionHours` this is not known, and counts only what is frozen until then (#45).

## [0.1.2] - 2026-12-22

### Fixed

- **Process title handling for `npm exec` / `npx` wrappers:** `npm` (and `npx`, which delegates to `npm exec`) sets `process.title` to `npm <args>`, which macOS `ps -o comm` prints verbatim (`name === cmd`) and Linux truncates to 15 bytes. Titles containing `/` (scoped packages such as `@playwright/mcp` or `@a/b`, URLs, or path arguments) were previously mistaken for executable paths, turning `npm exec` wrappers into Rule-3 `agent` rows and dragging their MCP servers into `STALE` even while the real agent stayed active. Process titles are now detected centrally (`parseProcessCommand`) so title arguments never leak into `programNames`, `programIdentity`, `mcpIdentityParts`, `isClaudeCodeInstall`, `programCommand`, `isAppOrTerminal`, `addWhatAgentsStarted`, or `pause` follow-up scans (#41).
- **TypeScript `node10` consumer declarations:** Added explicit return types to `createDashboardApp` and `startDashboardServer` in `src/server.ts` so `dist/server.d.ts` no longer emits `import("hono/types")` with `hono@5.0.2`, keeping CommonJS/`node10` TypeScript consumers green.

### Changed

- **Dependencies:** Updated `hono` from `4.13.23` to `5.0.2` (#37).

## [0.1.1] - 2026-12-07

First release built and staged through GitHub Actions via npm Trusted Publishing (OIDC) with cryptographic build provenance.

### Changed

- **Release pipeline:** Automated tag-triggered release workflow (`.github/workflows/release.yml`) using OIDC Trusted Publishing, `npm stage publish --provenance`, and environment approval gates (no long-lived npm tokens).

## [0.1.0] - 2026-12-07

First public release on npm (`strayps@0.1.0`). Replaces the pre-release prototype tagged `v0.1-full-guard` (`agent-leash`; file watching and rollback were removed).

### Added

- **Machine-wide agent & MCP monitoring (`strayps`, `strayps watch`, `strayps status`)** on macOS and Ubuntu Linux (`procps-ng`), with optional repository context: agents in the current repository are marked `THIS REPO`, never called stale, and are the only ones `pause` holds.
- **Process recognition without a product list:** detects coding agents by MCP server parentage, built-in names (`claude`, `codex`, `aider`), or user-configured names (`agents`), plus MCP servers by program identity and long-running `child` processes via the process tree.
- **Observation-based status classification** (`ACTIVE`, `IDLE`, `STANDBY`, `STALE`, `FROZEN`) using process trees, CPU time deltas (`/proc/<pid>/stat` on Linux, `ps` on macOS), working directories (`/proc/<pid>/cwd` on Linux, `lsof` on macOS), and macOS physical `footprint` (RSS with `~` fallback on Linux).
- **Three front ends on one session:** interactive full-screen terminal UI, plain line output (`--no-tui`, pipes, background jobs), and a read-only local web dashboard on `127.0.0.1:4321` (GET + SSE only, Host allowlist, no external assets).
- **Confirmed process actions:** `kill <pid>` ends one process or one agent session after `[y/N]` confirmation (SIGTERM followed by SIGKILL after a 3 s grace period; refuses own parent chain, scan helpers, and reused PIDs); `pause` and `resume` hold and continue only the current repository's agents and their trees (`SIGSTOP`/`SIGCONT`, automatically continued on exit).
- **Simulation mode (`--demo`):** runs a realistic demo session without reading or signaling real processes or writing files.
- **Live-reloaded configuration (`strayps init`, `strayps config`):** repository `.strayps.json` and global `~/.config/strayps/config.json` (`$XDG_CONFIG_HOME/strayps/config.json`) with symlink/hardlink guards, live reload warnings, and automatic command-line secret redaction.
- **Programmatic TypeScript API:** CJS/ESM library exports (`ConfigManager`, `ProcessMonitor`, `MonitorSession`, `findRepository`, `listenDashboardServer`) with full `.d.ts` declarations.
