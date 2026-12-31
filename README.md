# agnes-media-doc-prep

**零三方依赖（Zero-Dependency, Node.js 20/22 Built-Ins Only）** 的内容寻址文档渐进式索引器、意图/密度自适应切片引擎、确定性 CSV 评测算术预言机、图像/视频视觉 Token 与美元预算器，以及面向生产环境的 Shell-Free 二进制适配器（直接兼容 `ATR` 与 `ContextRail`）。

- **零外部 npm 依赖**：冷启动 `<25ms`，跨 Windows / macOS / Linux 原生运行。
- **Progressive Disclosure（渐进式披露）**：60 页技术报告先输出 `<320 Token` 章节目录（附精确 UTF-8 字节偏移），按需切片节省 **93.7%** 文档 Token。
- **0-Token 确定性算术**：RFC-4180 CSV/TSV 精确计算分子/分母、失败样本审计与百分点差值，彻底消除 LLM 算术幻觉。
- **视觉/视频预算封顶**：纯 JS 64 KiB 图片头解析 + 预算感知 FFmpeg 关键帧计划（30 分钟录屏视觉 Token 降低 **99.75%**）。

---

## 核心模块一览

| 模块 | 职责与核心能力 |
|---|---|
| `src/cache-store.cjs` | SHA-256 内容寻址有界 LRU 缓存（默认 `256` 条 / `64 MiB`，仅管理 32 位十六进制 `.json` 缓存文件）、`readBoundedFile`（20 MiB 硬上限）、跨平台 `safeResolveWithin`（兼容 macOS `/var -> /private/var` 与 Windows Junction 根路径别名，同时逐段严格拦截沙箱内部符号链接，`A2AB-05/16`）。 |
| `src/adaptive-profiles.cjs` | 5 套内置模型家族 Tokenizer/视觉/美元定价配置 + `TokenizerProfileRegistry` 自定义注册；运行期 EWMA `TokenizerCalibrator`（`[0.5, 2.0]` 钳制、有界历史、`.reclaim` 围栏跨进程文件锁 + `CALIBRATOR_LOCK_LOST` 写前所有权校验）；查询意图分类器与单遍文档/章节内容密度画像。 |
| `src/doc-indexer.cjs` | 零行数组流式 O(1) 辅存 Markdown/纯文本索引器（严格 UTF-8 校验 `INVALID_UTF8_INPUT`、CRLF/BOM/围栏代码块感知、单遍 `hasPipe` 表格检测）；意图+密度自适应 `sliceDocument`（支持 `maxTokens` / `maxCostUsd`、双领跑按分分配、O(N) 单调队列 `suffixMinTokens`、代理对安全截断）；有界磁盘区间读取 `readIndexedSection`（`fs.openSync` + `fs.readSync`）。 |
| `src/csv-oracle.cjs` | RFC-4180 引号/多行状态机解析器（1-based `row/col` 语法报错、重复规范化表头 `CSV_DUPLICATE_HEADER` 拦截）；`analyzeBenchmarkCsv`（严格列名校验 `CSV_COLUMN_NOT_FOUND`、仅表头零分母 `EMPTY_CSV_DATA` 返回 `null`、独立统计 `failedCount`/`invalidNumericCount`、原始计数百分点差值）。 |
| `src/media-budgeter.cjs` | 零依赖 64 KiB 有界二进制图片头解析（PNG/IHDR、JPEG 全 SOF 标记、WebP VP8X/VP8/VP8L、GIF87a/89a）；按模型家族（`tile` / `pixel-area` / `fixed`）计算视觉 Token 与美元成本；自适应 `planVideoKeyframes`（按 `maxVisionTokens`/`maxCostUsd` 自动由 `high` 降级 `low` 并裁剪帧数、优先场景+字幕重合锚点、FFmpeg 严格有界缩放盒）。 |
| `src/adapters.cjs` | 生产环境零依赖 Shell-Free 外部二进制适配器：`extractVideoKeyframes`（基于 `plan.ffmpegArgvList` 重写安全路径、支持 `dryRun`、`ffmpeg` 可用性探测与安装指引）与 `extractPdfText`（调用 `pdftotext -layout <pdf> -`，强制 `A2AB-05` 输入/输出 `maxBytes` 封顶并提供三端 Poppler 安装指引）。 |
| `bin/agnes-prep.cjs` | 统一 CLI 入口（纯 LF shebang `#!/usr/bin/env node\n`），支持 `index`、`slice`、`csv`、`inspect-image`、`video-plan`、`profiles`、`doctor`，支持 stdin `-`、人类可读表格与 `--json` 机器输出。 |

---

## 5 套内置模型 Tokenizer 与视觉定价配置

通过 `listModelProfiles()` 或 `agnes-prep profiles` 查看全部配置（支持 `registerModelProfile()` / `TokenizerProfileRegistry` 扩展自定义模型）：

| Profile | 适用模型家族 | CJK | Latin | Code | Digit | Input $/1M | Output $/1M | Vision 计费模式 |
|---|---|---:|---:|---:|---:|---:|---:|---|
| `generic-bpe` | 通用 BPE（向后兼容默认） | 1.35 | 0.28 | 0.28 | 0.28 | $2.00 | $8.00 | `tile` (512px, 85 + 170/tile, low=85) |
| `openai-o200k` | OpenAI GPT-4o / GPT-5 / GPT-6 (`o200k_base`) | 0.82 | 0.25 | 0.34 | 0.36 | $2.50 | $10.00 | `tile` (512px, 85 + 170/tile, low=85) |
| `anthropic-claude` | Anthropic Claude 3.5 / 4 | 1.25 | 0.27 | 0.36 | 0.42 | $3.00 | $15.00 | `pixel-area` (750 px/tok, max 1600, low=256) |
| `google-gemini` | Google Gemini 2.5 / 3 | 0.70 | 0.24 | 0.32 | 0.38 | $1.25 | $10.00 | `fixed` (258/img, low=66) |
| `deepseek-v3` | DeepSeek V3 / R1（高压缩中文 BPE） | 0.60 | 0.26 | 0.31 | 0.35 | $0.27 | $1.10 | `tile` (384px, 64 + 144/tile, low=64) |

---

## 编程接口快速示例

### 1. 渐进式索引、意图自适应切片与有界区间读取

```js
'use strict';
const fs = require('node:fs');
const {
  indexDocument,
  sliceDocument,
  readIndexedSection,
  TokenizerCalibrator
} = require('./src/index.cjs');

// 可选：接入运行期 EWMA 账单校准器（多进程安全文件锁持久化）
const calibrator = new TokenizerCalibrator({
  statePath: './.cache/calibrator.json',
  alpha: 0.25
});

const rawBuf = fs.readFileSync('report.md');
const idx = indexDocument(rawBuf, {
  docName: 'report.md',
  modelProfile: 'openai-o200k',
  calibrator
});

// 按查询意图（exact-metric / code-lookup / summary-overview / general）与美元上限自适应切片
const sliced = sliceDocument(rawBuf, idx, {
  query: 'p95 latency benchmark 80%',
  maxCostUsd: 0.002,
  modelProfile: 'openai-o200k',
  calibrator
});

// 收到真实 API usage 后回写校准（EWMA 自动收敛并钳制在 [0.5, 2.0]）
calibrator.recordObservation('openai-o200k', {
  estimatedTokens: sliced.usedTokens,
  actualTokens: Math.round(sliced.usedTokens * 1.08),
  calibrated: true
});

// 有界磁盘区间读取：仅读取目标章节的精确 UTF-8 字节范围，不加载整份大文件
const sec = idx.sections[0];
const exactChunk = readIndexedSection('report.md', sec, process.cwd(), {
  modelProfile: 'openai-o200k'
});
console.log(exactChunk.bytesRead, exactChunk.estimatedTokens);
```

### 2. 生产环境二进制适配器（`src/adapters.cjs`）

```js
'use strict';
const {
  planVideoKeyframes,
  extractVideoKeyframes,
  extractPdfText
} = require('./src/index.cjs');

// 1) 视频预算抽帧（严格 1024x512 high / 512x512 low 有界缩放盒，Shell-Free argv）
const plan = planVideoKeyframes({
  durationSec: 1800,
  maxFrames: 8,
  maxCostUsd: 0.002,
  modelProfile: 'openai-o200k',
  sceneTimestampsSec: [12, 125, 640],
  transcriptCuesSec: [126, 900]
});

// 先 dryRun 预览命令，再执行真实抽取（强制 rootDir 沙箱校验）
const preview = extractVideoKeyframes({
  videoPath: 'demo.mp4',
  rootDir: '/workspace/media',
  plan,
  outDir: 'keyframes',
  dryRun: true
});
const extracted = extractVideoKeyframes({
  videoPath: 'demo.mp4',
  rootDir: '/workspace/media',
  plan,
  outDir: 'keyframes'
});

// 2) Poppler pdftotext 文本抽取（强制 A2AB-05 输入/输出 maxBytes 封顶）
const pdf = extractPdfText({
  pdfPath: 'whitepaper.pdf',
  rootDir: '/workspace/docs',
  maxBytes: 10 * 1024 * 1024
});
if (!pdf.ok) {
  console.error(pdf.error); // 缺失 pdftotext 时附带 macOS / Windows / Ubuntu 安装指令
}
```

---

## 完整 CLI 参考（macOS / Linux & Windows PowerShell）

全部 7 个子命令均支持 `--json` 机器可读输出与 `--help`：

| 子命令 | ATR Tool 名 | 核心用途 |
|---|---|---|
| `agnes-prep index <file\|-> [--model-profile <name>] [--json]` | `prep.index` | 生成章节目录索引、UTF-8 字节偏移、密度画像与全文成本估算 |
| `agnes-prep slice <file\|-> (--query <q> \| --sections <IDs>) [--max-tokens N] [--max-cost-usd X] [--model-profile <name>] [--json]` | `prep.slice` | 意图+密度自适应切片，严格执行 Token/美元预算封顶 |
| `agnes-prep csv <file\|-> [--metric col] [--pass col] [--baseline col] [--delimiter ch] [--json]` | `prep.csv` | RFC-4180 CSV/TSV 确定性统计、失败行审计与基线百分点差值 |
| `agnes-prep inspect-image <file> [--model-profile <name>] [--json]` | `prep.inspect_image` | 有界 64 KiB 读取图片像素尺寸并估算各模型视觉 Token/成本 |
| `agnes-prep video-plan --duration <sec> [--max-frames N] [--max-vision-tokens N] [--max-cost-usd X] [--model-profile <name>] [--scene t1,t2] [--transcript t1,t2] [--min-gap sec] [--detail high\|low] [--input path] [--output-dir dir] [--json]` | `prep.video_plan` | 预算封顶视频关键帧采样规划与安全 `ffmpeg` 参数生成 |
| `agnes-prep profiles [--json]` | `prep.profiles` | 列出所有已注册模型 Tokenizer 与视觉计费配置 |
| `agnes-prep doctor [--cache-dir <dir>] [--json]` | `prep.doctor` | 检查 Node 运行时、缓存配额使用率、FFmpeg 可用性与模型配置 |

**退出码规范**：`0` 成功 · `1` I/O / 文件 / 解析错误（含无效 UTF-8、重复 CSV 表头） · `2` CLI 参数或列名用法错误。

### macOS / Linux (`bash` / `zsh`) 示例

```bash
# 直接执行（仓库保留 LF shebang 与 POSIX 可执行权限）
./bin/agnes-prep.cjs profiles
./bin/agnes-prep.cjs index report.md --model-profile deepseek-v3
cat report.md | ./bin/agnes-prep.cjs slice - --query "p95 latency 80%" --max-cost-usd 0.002 --model-profile openai-o200k --json
cat eval.csv | ./bin/agnes-prep.cjs csv - --metric latency_sec --pass v2_pass --baseline v1_pass
./bin/agnes-prep.cjs inspect-image screenshot-4k.png --model-profile google-gemini
./bin/agnes-prep.cjs video-plan --duration 1800 --max-frames 8 --max-cost-usd 0.001 --model-profile openai-o200k --scene 12,125,640 --transcript 126
./bin/agnes-prep.cjs doctor --json
```

### Windows PowerShell 5.1 / 7+ 示例

```powershell
# 使用 node 调用 CLI（支持管道标准输入 '-'）
node .\bin\agnes-prep.cjs profiles
node .\bin\agnes-prep.cjs index .\report.md --model-profile deepseek-v3
Get-Content -Raw -Encoding UTF8 .\report.md | node .\bin\agnes-prep.cjs slice - --query "p95 latency 80%" --max-cost-usd 0.002 --model-profile openai-o200k --json
Get-Content -Raw -Encoding UTF8 .\eval.csv | node .\bin\agnes-prep.cjs csv - --metric latency_sec --pass v2_pass --baseline v1_pass
node .\bin\agnes-prep.cjs inspect-image .\screenshot-4k.png --model-profile google-gemini
node .\bin\agnes-prep.cjs video-plan --duration 1800 --max-frames 8 --max-cost-usd 0.001 --model-profile openai-o200k --scene 12,125,640 --transcript 126
node .\bin\agnes-prep.cjs doctor --json
```

---

## 跨平台开发、3-OS CI 矩阵与 WSL2 工作流

### 仓库卫生与自动化矩阵
- **统一换行与编码**：`.gitattributes` 对所有源码、脚本与 `bin/*` 强制 `eol=lf`，配合 `.editorconfig`（UTF-8 / LF / 2 空格缩进）与 `.nvmrc`（Node `22`），避免 Windows 检出导致 POSIX shebang 出现 `^M` (`\r\n`) 错误。
- **跨平台测试发现**：`package.json` 使用 `"test": "node --test"`（而非依赖 Shell 展开通配符），在 Windows PowerShell/CMD、macOS、Linux 上一致发现全部 `tests/*.test.cjs`。
- **GitHub Actions 3-OS × 双版本 Node CI（`.github/workflows/ci.yml`）**：在 `ubuntu-latest`、`macos-latest`、`windows-latest` × Node `20` & `22` 共 6 组环境并行执行：
  1. `bin/agnes-prep.cjs` 纯 LF shebang（零 `\r`）校验；
  2. `npm test` 全部单元测试；
  3. `npm run bench` 端到端基准验证；
  4. `node bin/agnes-prep.cjs --help` 与（macOS/Linux）`./bin/agnes-prep.cjs --help` 直接可执行校验。

### macOS `/var -> /private/var`、Windows Junction 与 WSL2 协作
- **根路径别名兼容**：macOS `os.tmpdir()` 返回 `/var/folders/...`（实际指向 `/private/var/folders/...`），Windows 常见目录 Junction。`safeResolveWithin()` 将根路径及其祖先别名安全重映射到 `realRoot`，同时对 `realRoot` **内部**每一段路径执行 `fs.lstatSync()` 检查，阻断内部符号链接目录与符号链接文件。
- **Windows ↔ WSL2 协作建议**：
  - 优先在 WSL2 原生 Linux 文件系统（如 `~/repos/...`）或通过 `.gitattributes` LF 保护的仓库目录运行测试；
  - 若需在 Windows 与 WSL2 间共享缓存或校准器状态文件，请勿跨 `/mnt/c` 并发写入同一 `calibrator.json`（POSIX/NTFS 锁语义差异会导致延迟升高），建议分别配置独立的 `AGNES_PREP_CACHE_DIR`。
- **可选外部二进制安装（仅 `src/adapters.cjs` 实际抽取时按需安装）**：
  - **FFmpeg**：macOS `brew install ffmpeg` · Windows `winget install Gyan.FFmpeg` · Ubuntu `sudo apt install ffmpeg`
  - **Poppler (`pdftotext`)**：macOS `brew install poppler` · Windows `winget install oschwartz10612.Poppler` · Ubuntu `sudo apt install poppler-utils`

---

## 基准实测与 3 轮 Codex 对抗加固成果

### 快速运行测试与基准

```bash
npm test
npm run bench
```

### 端到端基准（`npm run bench`：60 页报告 + 30 分钟录屏）

| 指标 | 实测结果 |
|---|---|
| 端到端耗时（索引 + 自适应切片 + 30 分钟视频规划） | `~14 ms`（零三方依赖） |
| 60 页中文技术报告全文估算 | `47,727` tokens（TOC 仅 `313` tokens） |
| 目标切片消耗与节省率 | `3,006` tokens（节省 **93.7%** 文档 Token） |
| 30 分钟录屏关键帧规划（vs 1-FPS 1,800 帧） | 8 帧，视觉 Token 节省 **99.75%** |

### 3 轮 Codex 对抗评审性能与可靠性提升

| 轮次 | 关键加固项与基准变化 |
|---|---|
| **Round 1** | CRLF/BOM/围栏代码块精确 UTF-8 偏移与哈希；严格 `maxTokens` + 代理对安全截断；RFC-4180 多行引号 CSV 状态机；失败行与有效均值隔离；PNG/JPEG/WebP/GIF 完整文件头解析；视频 EOF seek 钳制；有界 LRU 磁盘缓存（`maxEntries=256` / `maxTotalBytes=64 MiB`）。 |
| **Round 2** | 5 套模型家族配置 + EWMA 校准器跨进程文件锁；`resolveValidatedMultiplier` `[0.5, 2.0]` 防毒化 + 切片后复验；FFmpeg 严格有界缩放盒（`1024x512` / `512x512` `force_original_aspect_ratio=decrease`）；CSV 列名严格校验；32-hex 缓存文件归属隔离；消除 `splitLinesPreserveEol` 全量行数组物化；小数与文件名意图解歧。 |
| **Round 3** | `.reclaim` 围栏过期锁回收 + `CALIBRATOR_LOCK_LOST` 写前所有权校验；单遍 `hasPipe` 跟踪彻底消除 O(N²) 竖线扫描（**100,000 行富标点无竖线文档索引从 `2,024 ms` 降至 `38.3 ms`，提速 52.8×**；50,000 行回归门限 `<150 ms`）；严格 UTF-8 `INVALID_UTF8_INPUT` 拦截；CSV 重复表头 `CSV_DUPLICATE_HEADER` 与零分母 `EMPTY_CSV_DATA` (`null`)；O(N) 单调队列 `suffixMinTokens` 替代 O(N²) 候选切片回扫。 |
| **Cross-Platform** | 修复 macOS `/var -> /private/var` 与 Windows Junction 根别名在 `safeResolveWithin` 下的误杀，并强化内部逐段 `lstatSync` 符号链接阻断；补齐 `src/adapters.cjs` 零依赖二进制适配器与 3-OS × Node 20/22 CI 矩阵。 |

---

## A2ABreak v2.0 安全基线映射

| 控制项 | 覆盖风险 | 实施落点 | 验证测试 |
|---|---|---|---|
| **A2AB-05（产物完整性与体积配额）** | 大文件/压缩炸弹 OOM、内容篡改、静默截断偏移错位 | `cache-store.cjs`（SHA-256 内容寻址、20 MiB `readBoundedFile`、64 MiB LRU 缓存配额、`CACHE_ENTRY_FILENAME_RE` 归属隔离）；`doc-indexer.cjs`（`INVALID_UTF8_INPUT` 严格解码、20 MiB `readIndexedSection` 上限）；`media-budgeter.cjs`（64 KiB `inspectImageFileHeader`）；`adapters.cjs`（`extractPdfText` 输入+输出 `maxBytes` 硬上限 `PDF_MAX_BYTES_EXCEEDED`） | `tests/prep.test.cjs`, `tests/r1-fixes.test.cjs`, `tests/r2-adaptive-ux.test.cjs`, `tests/r2-codex-fixes.test.cjs`, `tests/r3-hardening.test.cjs`, `tests/cross-platform-adapters.test.cjs` |
| **A2AB-16（执行沙箱、路径逃逸与命令注入防护）** | `..` 路径穿越、内部符号链接逃逸、Shell 元字符命令注入 | `cache-store.cjs`（`safeResolveWithin`：精确 `isEscapingRelative` 放行 `..notes.md`、支持根别名重映射、逐段 `lstatSync` 拦截内部目录与文件符号链接）；`media-budgeter.cjs` & `adapters.cjs`（`ffmpeg` 与 `pdftotext` 全程 `shell: false` 纯 `argv` 数组执行、输出文件名清洗与沙箱校验） | `tests/prep.test.cjs`, `tests/r2-adaptive-ux.test.cjs`, `tests/cross-platform-adapters.test.cjs` |
| **状态一致性与并发围栏** | 多进程并发写丢更新、过期锁误删活锁、CSV 静默覆盖/零分母伪造 | `adaptive-profiles.cjs`（`wx` 互斥锁 + `.reclaim` 围栏 + token/mtime 复验 + `CALIBRATOR_LOCK_LOST` 写前校验）；`csv-oracle.cjs`（`CSV_DUPLICATE_HEADER`、`CSV_COLUMN_NOT_FOUND`、`EMPTY_CSV_DATA`） | `tests/r2-codex-fixes.test.cjs`, `tests/r3-hardening.test.cjs` |
