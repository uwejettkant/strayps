# Changelog

All notable changes to `strayps` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
