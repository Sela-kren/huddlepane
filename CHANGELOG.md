# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Project scaffold: Tauri v2 app with a React, TypeScript, Vite and Tailwind frontend.
- IPC contract (profiles, sessions, PTY streaming, layout, settings, environment) documented in `ARCHITECTURE.md` and encoded as Rust and TypeScript types with stub commands.
- `agentdeck --host` and `agentdeck hook <event>` entry points (stubs).
- Placeholder UI: activity bar, sidebar and empty workspace.
- Open source files: dual MIT / Apache-2.0 license, contributing guide, code of conduct, security policy.
- CI for Windows, macOS and Linux, and a release workflow producing NSIS, DMG, AppImage and deb bundles.
