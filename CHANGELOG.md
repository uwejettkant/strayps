# Changelog

All notable changes to `strayps` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- **MCP servers left behind under `npm exec` / `npx` / `uvx`:** when an agent dies, only the wrapper it started moves to PID 1 (or `systemd --user`), so the server below it stayed `STANDBY` ("waiting for tool call") for good. A process is now called `FROZEN` as well when the launcher or MCP server it was started through has lost its parent; its row says `DETACHED`, and the reason names that launcher. Nothing changes while the agent or app that started it still runs.
- **Old orphans:** a process whose parent is gone, older than `limits.staleSessionHours` and working outside the current repository, was `IDLE` for ten minutes and then `STALE`, and nothing said that its parent was gone. It is `FROZEN` from the first scan on now, also in `strayps status`.
- **Young orphans:** in its first 45 seconds an MCP server whose parent is gone was `STANDBY` ("PPID 1 alive"). It is `IDLE` until then now, and whenever an orphan is not `FROZEN`, its reason still names the parent that is gone.
- **One alert per orphan:** an orphan that uses a little CPU time now and then left `FROZEN` for one scan each time and was logged as a new critical alert with the next one. It is logged once now, also when it was logged as `STALE` before: that its parent is gone is news then.
- **Entry points of containers:** what PID 1 of a container started itself (it is in the process group of PID 1) is no longer taken for an orphan.
- **`strayps status` and stale processes:** one scan cannot tell whether an old process is idle, but `status` counted "0 stale/frozen" while `strayps watch` called the same processes `STALE`. It now says for how many processes older than `limits.staleSessionHours` this is not known, and counts only what is frozen until then.
- **Description of `limits.mcpSilenceTimeoutSec`:** `strayps config`, the README and the dashboard called it a time without CPU activity. It is the age from which an orphaned process that uses no CPU time counts as frozen. The behavior is unchanged.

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
