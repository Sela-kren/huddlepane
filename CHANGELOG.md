# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

Milestone 1: the local workspace.

### Added

- VS Code style workspace: activity bar, Sessions, Accounts and Settings views, tabs, split right and down, drag tabs between groups and to edges, maximize, command palette, status bar, dark and light themes.
- Terminals on xterm.js with WebGL rendering, find, copy and paste (Ctrl+C copies a selection and interrupts otherwise), clickable links and correct resizing.
- Accounts (profiles) for Claude Code, Codex, Gemini CLI, Aider or a custom command, each with its own folder. Claude Code sessions get `CLAUDE_CONFIG_DIR` set to the account folder.
- Sessions that keep running when the window closes: a built-in background host on every OS (`agentdeck --host`, loopback only, token protected, 256 KB replay per session) and tmux on macOS and Linux. Reopening AgentDeck restores the layout and reattaches.
- Live session status (working, waiting for input, idle, stopped) from Claude Code hooks (`agentdeck hook <event>`), written into each account's `settings.json`.
- Optional git worktree per session (`../<repo>-<name>` on branch `agentdeck/<name>`).
- New Shell opens in the active session's folder, or your home folder, without a dialog.
- Friendly errors for a missing agent, a clashing session name, a missing or relative folder and a folder outside a git repository.
- Keyboard shortcuts for every main action, including Ctrl/Cmd+Shift+A for Add Account.
- A second launch focuses the running window and never starts a second host.
- Windows installer (NSIS): per-user, no admin rights, Start Menu shortcut, uninstaller, WebView2 bootstrapper. Setup stops the session host before an upgrade or uninstall (this ends running sessions) and never touches `~/.agentdeck`.
- `agentdeck --host-running` and `agentdeck --stop-host` for installers and scripts.
- Original app icon.
- Open source files: dual MIT / Apache-2.0 license, contributing guide, code of conduct, security policy.
- CI for Windows, macOS and Linux, and a release workflow producing NSIS, DMG, AppImage and deb bundles.

### Known limitations

- Builds are not code signed.
- Reattaching at a different terminal size can lose scrollback that ConPTY had already scrolled off (Windows); the visible screen is redrawn correctly.
- macOS and Linux builds have not been tested on real machines yet.
