# Contributing to PaperFlow

Thank you for your interest in contributing to PaperFlow! Whether you are fixing a bug, improving PDF layout translation, testing Windows/Linux builds, or proposing a thoughtful feature, contributions are welcome.

## Project Philosophy

PaperFlow aims to stay a **restrained, fast, local-first research reader and paper discovery desktop app**:

- Self-contained native desktop experience with zero external runtime setup.
- Strict layered Rust architecture (`core` → `adapters` → `usecases` → `src-tauri` → `ui`).
- Read [`docs/architecture.md`](docs/architecture.md) and [`docs/decisions.md`](docs/decisions.md) before proposing architectural changes.

## Prerequisites

- **Rust** (stable toolchain supporting Rust 2024 edition)
- **Node.js 24+** and **pnpm**
- Platform Tauri prerequisites:
  - **macOS**: Xcode Command Line Tools
  - **Windows**: Visual Studio C++ Build Tools + WebView2
  - **Linux**: `libwebkit2gtk-4.1-dev`, `libappindicator3-dev`, `librsvg2-dev`, `patchelf`

## Local Development

```bash
pnpm install
pnpm app:dev        # Full desktop app with Vite HMR + Rust rebuild
pnpm dev            # UI-only dev server on http://localhost:5173 (no Tauri IPC)
```

## Verification Before Opening a PR

All pull requests should pass the full test and lint suite:

```bash
pnpm test
pnpm typecheck
pnpm build
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
```

## Key Engineering Guardrails

1. **Layer boundaries**: Keep `crates/core` IO-free and `crates/usecases` transport-agnostic (no `tauri::` or `axum::`).
2. **Type sync**: Rust types in `crates/core` are the source of truth; mirror any wire changes in `ui/src/types.ts`.
3. **Bilingual UI**: Never hardcode Chinese strings in React `.tsx` components—put every user-facing string in `ui/src/lib/i18n.ts` (`pnpm test` enforces this automatically).
4. **LLM safety**: Validate structured LLM outputs explicitly instead of silently falling back to raw text. Never log API keys or return them over IPC.
5. **Code comments**: Write code comments in English.
