# PaperFlow

[English](README.md) | 简体中文

[![CI](https://github.com/BoBoDai/PaperFlow/actions/workflows/ci.yml/badge.svg)](https://github.com/BoBoDai/PaperFlow/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/BoBoDai/PaperFlow?include_prereleases)](https://github.com/BoBoDai/PaperFlow/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Tauri v2 + Rust](https://img.shields.io/badge/Tauri%20v2-Rust%20%2B%20React-orange)

**克制高效的科研精读器与实时热点跟踪工具** —— 基于 **Tauri v2 + Rust + React 19** 构建的原生桌面应用，下载安装即用。

![PaperFlow 原版双语 PDF 阅读与三视角审稿](docs/screenshots/reader-bilingual.png)

## 为什么做 PaperFlow？

日常看论文经常在 5 个工具间反复横跳：刷 arXiv / HF 榜单、找引用脉络、把 PDF 丢进翻译软件、再复制到 AI 对话框提问、最后手工整理成 Obsidian 笔记。PaperFlow 把这条链路收拢到一个轻量原生桌面端里，坚持**克制、无膨胀、本地优先**。

## 核心特性

### 1. 原版排版 PDF 沉浸翻译（开箱即用）
- **三种阅读视图**：**原文 / 原版译文 / 双语对照** 一键切换，连续滚动无断页感。
- **内置排版引擎**：自动识别双栏（IEEE / CVPR 窄栏距）、保护表格、数学公式与彩色图表；提取原文衬线 / 无衬线 / 斜体样式，结合真实行距与 DOM 二次校验实现**自适应字号缩放**，防截断、防重叠。
- **双引擎可选**：
  - **极速（免 Key）**：内置批量神经翻译与多源回退，不配置 API Key 也能直接看全文译文；
  - **AI 精翻**：可在阅读器工具栏单独指定高速模型（如 MiniMax / DeepSeek）逐段流式精翻，同时不影响主对话模型。
- 译文自动按 `(paper_id, model, language)` 存入本地 SQLite，再次打开秒出。

### 2. 实时热点与精准检索
- **日 / 周 / 月最佳论文热榜**：聚合 **Hugging Face Daily Papers**（含镜像容灾）与 **OpenAlex 高引论文**，直观展示点赞、GitHub Stars 与被引数。
- **兴趣信息流**：支持关键词、`cat:cs.CV` 分类与 `author:作者名` 订阅，arXiv → OpenAlex 自动回退并按归一化标题跨源去重。
- **中英文自然语言检索**：输入中文自动经 LLM 转英文学术关键词检索，并明确展示实际发送的检索词。
- **OpenAlex 引用脉络**：按需拉取参考文献与施引文献，支持层层下钻与一键返回上一篇。

![PaperFlow 热门论文与 LLM 分析](docs/screenshots/feed.png)

### 3. 深度精读、审稿与知识沉淀
- **内置 + 本地 PDF 阅读器**：支持目录大纲、`Cmd/Ctrl+F` 全文查找、缩放适宽、自动记忆上次阅读页码；也支持直接拖入或打开本地 PDF。
- **流式摘要与 PDF 问答**：Markdown 渲染（含代码块、列表与行内公式），支持选区解释、当前页问答与全文问答（带字符预算控制，永不爆上下文）。
- **三视角批判性审稿（Critical Review）**：从 **严谨性 / 可复现性 / 洞察力** 三个维度并行挑刺，标出「最脆弱主张」，可一键带入全文问答核实原文证据。
- **划词摘录笔记 & Markdown 导出预览**：选中原文保存带页码的摘录与批注；本地 SQLite 论文库支持中文与笔记内容检索；点击「导出 MD」弹出**预览窗口**（渲染预览 / 源码切换、按需勾选模块、自定义文件名），一键复制或下载 Obsidian / Notion 就绪的 `.md` 文件。

![PaperFlow Markdown 导出预览弹窗](docs/screenshots/export-preview.png)

### 4. 零 API Key 本地 CLI & 多服务商 LLM
- **多服务商管理**：支持 DeepSeek、OpenAI、MiniMax 及任意 OpenAI 兼容端点，支持拖拽排序、一键拉取模型与连通性测试。
- **本地 CLI 直接接入**：无需额外申请 API Key，可直接复用本机已登录的 **Claude Code (`claude`)**、**Codex (`codex`)** 或 **Antigravity (`agy`)** CLI；默认在空目录沙箱运行并禁用工具调用，防范 PDF 提示词注入。
- **安全与隐私**：API Key 单独保存在本机 `credentials.json`（Unix `0600` 权限），只写不读、绝不进日志；PDF 下载仅限 Rust 侧公网 HTTPS（拒绝私网地址、32 MiB 上限、`%PDF-` 头校验）。

### 5. 舒适的跨语言桌面体验
- **中英双语界面**：首次启动自动跟随系统语言，可在设置中随时切换，摘要/问答/审稿/翻译输出语言同步跟随。
- **四种界面样式**：跟随系统 / 浅色 / 深色 / **护眼纸感**，顶部栏一键切换。
- **学术源直连开关**：代理出口被 arXiv / OpenAlex 限流（HTTP 429）时，可单独让学术源绕过代理直连。

---

## 下载与安装

### macOS（一行命令安装）

```bash
curl -fsSL https://raw.githubusercontent.com/BoBoDai/PaperFlow/main/install.sh | sh
```

自动识别 Apple Silicon / Intel 芯片，下载最新 Release 并安装到 `/Applications/PaperFlow.app`，装完可直接双击打开，不触发浏览器隔离拦截。

### 直接下载安装包（[GitHub Releases](https://github.com/BoBoDai/PaperFlow/releases)）

- **macOS（Apple Silicon / Intel）**：下载对应 `.dmg`，将 `PaperFlow.app` 拖入「应用程序」。
  - 当前安装包为 ad-hoc 签名（暂未经过 Apple 公证），通过浏览器下载后 macOS Sequoia (15+) 可能提示「已损坏，无法打开」，在终端清除隔离属性即可正常打开：
    ```bash
    xattr -dr com.apple.quarantine /Applications/PaperFlow.app
    ```
- **Windows / Linux**：提供 `.exe` / `.msi` / `.AppImage` / `.deb` / `.rpm`。Windows 未签名安装包首次运行如遇 SmartScreen 提示，点击「更多信息 → 仍要运行」。目前主力实测环境为 macOS，欢迎 Windows / Linux 用户提 Issue 反馈体验。

> **关于免费极速翻译的说明**：内置「极速（免 Key）」通道使用公开免鉴权翻译接口并做批量节流与多源兜底，适合快速通读，但不保证不受上游网络波动或限流影响；如需最高术语精度与稳定性，建议在设置中配置任意 LLM API 或本地 CLI。

---

## 本地开发与构建

前置环境：**Rust**（stable，支持 2024 edition）、**Node.js 24+**、**pnpm 10+** 及 [Tauri v2 系统依赖](https://v2.tauri.app/start/prerequisites/)。

```bash
pnpm install          # 安装根目录 Tauri CLI 与 ui/ 依赖
pnpm app:dev          # 启动完整桌面应用（Vite HMR + Rust 热编译）
pnpm app:build        # 构建当前平台安装包
pnpm dev              # 仅启动 Vite 前端（localhost:5173，无 Tauri IPC）
```

### 运行全量校验

```bash
pnpm test                                           # 前端单元测试（含双语与排版守卫）
pnpm typecheck                                      # TypeScript 类型检查
pnpm build                                          # 生产构建
cargo test --workspace                              # 全部 Rust 单元测试
cargo clippy --workspace --all-targets -- -D warnings
```

---

## 架构概览

依赖严格自上而下，**下层不得反向依赖上层**：

```text
ui/ (React 19 + Vite 8 + Tailwind v4)     纯渲染与交互，仅通过 ui/src/api/ipc.ts 调用 Rust
      │ Tauri IPC（无本地端口、无 CORS）
src-tauri/ (Tauri v2 壳)                  装配适配器、注册异步 command、管理任务取消
      │
crates/usecases/                          传输无关的业务编排（搜索 / 信息流 / 热榜 / 引用 / 问答 / 审稿 / 翻译）
      │
crates/core/  ←  crates/adapters/         core 零 IO 纯模型；adapters 封装 arXiv / OpenAlex / HF / LLM / CLI / PDF / SQLite
```

更多细节请参阅 [docs/architecture.md](docs/architecture.md)、[docs/decisions.md](docs/decisions.md) 与 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 开发路线图（Roadmap）

迭代方向与里程碑统一维护在置顶追踪 Issue：**[PaperFlow v0.3 / 2027 Q1 Roadmap (#4)](https://github.com/BoBoDai/PaperFlow/issues/4)**。

近期重点包括：KaTeX 数学公式渲染（[#1](https://github.com/BoBoDai/PaperFlow/issues/1)）、双语段落联动高亮与译文 PDF 导出、Obsidian 本地仓库一键直写、`ts-rs` 类型自动生成（[#2](https://github.com/BoBoDai/PaperFlow/issues/2)）以及 Windows / Linux 跨平台实测打磨（[#3](https://github.com/BoBoDai/PaperFlow/issues/3)）。欢迎在 Issue 下投票、反馈或认领 PR！

## 开源协议

基于 [MIT License](LICENSE) 开源。
