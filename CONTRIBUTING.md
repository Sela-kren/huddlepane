# Contributing to HuddlePane

Thanks for your interest in HuddlePane! Bug reports, ideas, docs and code are all welcome.

By participating you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Getting started

1. Install the prerequisites listed in the [README](README.md#build-from-source).
2. Fork and clone the repository.
3. Install dependencies and start the app:

   ```sh
   npm install
   npm run tauri dev
   ```

Read [ARCHITECTURE.md](ARCHITECTURE.md) before changing anything that crosses the frontend/backend boundary. It is the contract both sides rely on.

## Project layout

- `src/`: React + TypeScript frontend. All backend calls go through `src/ipc/api.ts`.
- `src-tauri/src/commands/`: thin Tauri command wrappers, no logic.
- `src-tauri/src/core/`: all platform logic. **No `tauri` imports in `core/`.**

## Checks

Run these before opening a pull request. CI runs the same on Windows, macOS and Linux.

```sh
# frontend
npm run lint
npm run typecheck
npm run format:check
npm test
npm run build

# backend (inside src-tauri/)
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

`npm run format` and `cargo fmt` fix formatting automatically.

## Changing the IPC contract

A change to a command, event or payload type must update, in the same pull request:

1. `ARCHITECTURE.md`
2. the Rust types in `src-tauri/src/core/` (and the JSON shape tests next to them)
3. `src/ipc/types.ts` and `src/ipc/api.ts`

Prefer additive changes. Never rename an existing error code.

## Pull requests

- Keep pull requests focused; one topic per PR.
- Use [Conventional Commits](https://www.conventionalcommits.org/) style messages (`feat:`, `fix:`, `docs:`, `chore:`, `ci:`, `refactor:`, `test:`).
- Add or update tests for behavior changes.
- Add a line under `Unreleased` in [CHANGELOG.md](CHANGELOG.md) for user-visible changes.
- Fill in the pull request template, including how you tested on which OS.

## Security and credentials

HuddlePane must never read, copy, upload or log agent credential files. Pull requests that do will not be accepted. See [SECURITY.md](SECURITY.md). Report vulnerabilities privately, not in public issues.

## License

By contributing you agree that your contributions are dual licensed under the MIT and Apache-2.0 licenses, as described in the [README](README.md#license).
