# PaperFlow

English | [简体中文](README.zh-CN.md)

[![CI](https://github.com/BoBoDai/PaperFlow/actions/workflows/ci.yml/badge.svg)](https://github.com/BoBoDai/PaperFlow/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/BoBoDai/PaperFlow?include_prereleases)](https://github.com/BoBoDai/PaperFlow/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Tauri v2 + Rust](https://img.shields.io/badge/Tauri%20v2-Rust%20%2B%20React-orange)

**A fast, restrained desktop app for deep paper reading and real-time research discovery** — built natively with **Tauri v2 + Rust + React 19**, ready out of the box.

![PaperFlow Bilingual PDF Reader & Critical Review](docs/screenshots/reader-bilingual.png)

## Why PaperFlow?

Deep-reading papers usually means juggling five tabs: browsing arXiv/HF Daily, checking citations, uploading PDFs to a translator, pasting passages into an AI chat, and manually exporting notes to Obsidian. PaperFlow brings that entire research loop into one lightweight, local-first desktop app without bloat.

## Key Features

### 1. Layout-Preserving PDF Translation (Out of the Box)
- **Three reading modes**: Instant toggle between **Original**, **Translated Overlay**, and **Bilingual Side-by-Side** inside a smooth continuous-scroll reader.
- **Built-in academic layout engine**: Detects two-column IEEE/CVPR gutters, protects tables, equations, and figures, preserves serif/sans/italic hierarchy, and adapts font size & line height dynamically (including pre-paint DOM overflow checks) so translated text stays readable and collision-free at any zoom level.
- **Dual translation engines**:
  - **Fast (No API Key)**: Batched neural translation with automatic multi-endpoint fallback so you can translate pages right after installing;
  - **AI Precision**: Pick any configured LLM provider (e.g. a fast HTTP API like MiniMax or DeepSeek) directly from the PDF toolbar for streaming block-by-block translation without switching your main Q&A model.
- Translations cache automatically in local SQLite per `(paper_id, model, language)`.

### 2. Real-Time Discovery & Academic Search
- **Daily / Weekly / Monthly Top Papers**: Curated boards powered by **Hugging Face Daily Papers** (with automatic mirror fallback) and **OpenAlex high-cited recent works**, surfacing upvotes, GitHub stars, and citation counts.
- **Interest Feed**: Follow topics, arXiv categories (`cat:cs.CV`), and authors (`author:Name`) with automatic arXiv → OpenAlex fallback and cross-source title deduplication.
- **Bilingual Search**: Chinese queries are automatically translated into English academic keywords via your LLM, showing the exact query sent upstream.
- **OpenAlex Citation Graph**: Inspect referenced papers and follow-up citing papers on demand, with a breadcrumb back-stack for effortless exploration.

![PaperFlow Top Papers & Markdown Analysis](docs/screenshots/feed.png)

### 3. Deep Reading, Critical Review & Notes
- **Built-in & Local PDF Reader**: Document outline sidebar, in-PDF search (`Cmd/Ctrl+F`), zoom / fit-width, automatic reading progress memory, and direct local PDF opening.
- **Streaming Summaries & Grounded Q&A**: Safe Markdown rendering (code blocks, lists, inline math), selection explain/translate, current-page Q&A, and full-paper Q&A with strict character budgets.
- **3-Lens Critical Review**: Parallel evaluation from **Rigor**, **Reproducibility**, and **Insight** personas, highlighting each lens's *riskiest claim* with one-click follow-up verification in Q&A.
- **Excerpts, Library & Markdown Export Preview**: Save page-linked PDF excerpts and annotations; search your local SQLite library across titles, abstracts, CJK substrings, and notes; click **Export MD** to open an interactive **preview modal** (rendered preview vs. raw source, section toggles, custom filename) to copy or download Obsidian/Notion-ready `.md` notes.

![PaperFlow Markdown Export Preview](docs/screenshots/export-preview.png)

### 4. Local CLI (Zero API Key) & Multi-Provider LLM
- **OpenAI-compatible providers**: Built-in presets for DeepSeek, OpenAI, MiniMax, and custom endpoints with drag-to-reorder, model fetching, and connection testing.
- **Local CLI backends**: Reuse your locally authenticated **Claude Code (`claude`)**, **Codex (`codex`)**, or **Antigravity (`agy`)** CLI with zero API key setup—executed in an isolated empty sandbox directory with tool use disabled to mitigate PDF prompt injection.
- **Security by design**: API keys are stored separately in `credentials.json` (`0600` on Unix), write-only (never logged or returned via IPC). PDF downloads happen exclusively in Rust over public HTTPS (private/loopback IPs blocked, 32 MiB cap, `%PDF-` magic validation).

### 5. Polished Desktop Experience
- **Auto-detected English / Chinese UI**: Follows your system locale on first launch and switches live in Settings—synced with LLM output language.
- **Four themes**: System, Light, Dark, and **Warm Paper** for comfortable long reading sessions.
- **Direct Academic Access toggle**: Bypass your system proxy for arXiv/OpenAlex if a shared proxy IP hits HTTP 429 rate limits.

---

## Download & Install

### macOS (One-Line Install)

```bash
curl -fsSL https://raw.githubusercontent.com/BoBoDai/PaperFlow/main/install.sh | sh
```

Automatically detects Apple Silicon / Intel, installs the latest release to `/Applications/PaperFlow.app`, and avoids browser quarantine warnings.

### Direct Installers ([GitHub Releases](https://github.com/BoBoDai/PaperFlow/releases))

- **macOS (Apple Silicon / Intel)**: Download the `aarch64.dmg` (Apple Silicon) or `x64.dmg` (Intel) installer and drag `PaperFlow.app` into **Applications**.
  - Builds are currently ad-hoc signed (not yet Apple-notarized). If downloaded via a browser on macOS Sequoia (15+), Gatekeeper may say *"PaperFlow is damaged and can't be opened"* until you clear the quarantine attribute:
    ```bash
    xattr -dr com.apple.quarantine /Applications/PaperFlow.app
    ```
- **Windows / Linux**: Download `.exe` / `.msi` / `.AppImage` / `.deb` / `.rpm`. On Windows, click *More info → Run anyway* if SmartScreen prompts for an unsigned binary. macOS is currently the primary verified platform—feedback and bug reports on Windows/Linux are very welcome!

> **Note on Fast (Free) PDF Translation**: The built-in key-free translator uses public translation endpoints with batching and multi-source fallback on a best-effort basis. For maximum terminology accuracy and reliability, configure an OpenAI-compatible API or a local CLI provider in Settings.

---

## Development

Prerequisites: **Rust** (stable, edition 2024), **Node.js 24+**, **pnpm 10+**, and [Tauri v2 prerequisites](https://v2.tauri.app/start/prerequisites/).

```bash
pnpm install          # Install root Tauri CLI and ui/ dependencies
pnpm app:dev          # Launch full desktop app (Vite HMR + Rust rebuild)
pnpm app:build        # Build platform installer
pnpm dev              # UI-only Vite server (localhost:5173, no Tauri IPC)
```

### Verification Suite

```bash
pnpm test                                           # Frontend unit & i18n guard tests
pnpm typecheck                                      # TypeScript typecheck
pnpm build                                          # Production UI build
cargo test --workspace                              # Full Rust workspace tests
cargo clippy --workspace --all-targets -- -D warnings
```

---

## Architecture

Dependencies flow strictly top-down—lower layers never depend on upper layers:

```text
ui/ (React 19 + Vite 8 + Tailwind v4)     Presentation only; all Rust calls go through ui/src/api/ipc.ts
      │ Tauri IPC (no local HTTP server, no CORS)
src-tauri/ (Tauri v2 shell)               Adapter wiring, async IPC commands, cancellable task registry
      │
crates/usecases/                          Transport-agnostic workflows (search, feed, trending, citations, Q&A, review, translate)
      │
crates/core/  ←  crates/adapters/         core: zero-IO domain models; adapters: arXiv, OpenAlex, HF, LLM, CLI, PDF, SQLite
```

See [docs/architecture.md](docs/architecture.md), [docs/decisions.md](docs/decisions.md), and [CONTRIBUTING.md](CONTRIBUTING.md) for deeper engineering details.

## Roadmap

Development tracks and upcoming milestones are maintained in our pinned tracking issue: **[PaperFlow v0.3 / 2027 Q1 Roadmap (#4)](https://github.com/BoBoDai/PaperFlow/issues/4)**.

Upcoming highlights include KaTeX math rendering ([#1](https://github.com/BoBoDai/PaperFlow/issues/1)), bilingual hover-sync & translated PDF export, one-click Obsidian vault export, `ts-rs` Rust-to-TypeScript type generation ([#2](https://github.com/BoBoDai/PaperFlow/issues/2)), and Windows/Linux hands-on QA ([#3](https://github.com/BoBoDai/PaperFlow/issues/3)). Feedback, upvotes, and PRs are welcome!

## License

Released under the [MIT License](LICENSE).
