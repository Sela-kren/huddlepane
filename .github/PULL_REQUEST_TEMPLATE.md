## Summary

<!-- What does this change and why? Link related issues (Fixes #123). -->

## How was this tested?

<!-- Commands run, manual steps, and on which OS (Windows / macOS / Linux) and backend (native / tmux). -->

## Checklist

- [ ] `npm run lint`, `npm run typecheck`, `npm run format:check`, `npm test` pass
- [ ] `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test` pass (in `src-tauri/`)
- [ ] If the IPC contract changed: `ARCHITECTURE.md`, Rust types in `core/` and `src/ipc/` are all updated
- [ ] No code reads, copies or logs agent credential files
- [ ] `CHANGELOG.md` updated for user-visible changes
