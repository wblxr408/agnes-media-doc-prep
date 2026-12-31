# agnes-media-doc-prep 架构设计与工程演进

## 一、行业痛点调研与结构性优化

面向多 Agent 文档与多模态预处理场景，调研 **IBM `Docling`**、**Microsoft `MarkItDown`**、**`Unstructured`** 及常见 1-FPS 视频抽帧管线后，提炼出四类结构性瓶颈及本仓库的架构解法：

| 维度 | 常规开源方案的结构性瓶颈 | `agnes-media-doc-prep` 的本质优化 |
|---|---|---|
| **Token 膨胀与成本失控** | `MarkItDown` 将 60 页文档拍平为无索引纯文本全量送入模型，输入 Token 放大 8–15×；30 分钟录屏按 1 FPS 抽帧高达 1,800 帧导致视觉 Token 爆炸；不同模型（OpenAI/Claude/Gemini/DeepSeek）的中文压缩率与视觉计费差异巨大，静态估算严重偏离真实账单。 | **渐进式披露索引（Progressive Disclosure TOC）+ 5 模型家族定价配置 + 运行期 EWMA 账单校准 + 美元硬预算切片/抽帧**：先产出 `<320 Token` 章节目录与精确 UTF-8 字节偏移，Agent 按查询意图与 `maxTokens`/`maxCostUsd` 按需拉取，实测 60 页报告节省 **93.7%**、30 分钟录屏节省 **99.75%** 视觉 Token。 |
| **算术幻觉与统计失真** | 将原始 CSV 评测表交给 LLM 计算均值、通过率与基线差值，既昂贵又频繁出现分母剔除失败样本、百分点与相对涨幅混淆、重复表头静默覆盖或空表伪造 `0%` 的统计错误。 | **0-Token 确定性 CSV 算术预言机（`src/csv-oracle.cjs`）**：RFC-4180 状态机解析器 + 严格列名与重复表头校验 + 失败样本独立计数与告警 + 原始计数精确百分点差值，100% 确定且零 LLM Token 消耗。 |
| **部署体积、内存与重复解析** | `Docling` 依赖高达 ~1,032 MB（88+ 包）且对大文件易出现内存峰值；无跨会话内容寻址缓存导致团队重复解析同一份源文件；大文档索引时构造整份 `lines[]` 数组与二次扫描引起 O(N²) 退化。 | **零三方依赖 Node 20/22 内核（冷启动 `<25ms`）+ 有界磁盘 I/O + 流式单遍索引 + SHA-256 有界 LRU 缓存**：`indexDocument` 零行数组流式扫描（100k 行 `2,024ms -> 38.3ms`），`readIndexedSection` 按字节区间 `fs.readSync`，`inspectImageFileHeader` 仅读前 `64 KiB` 文件头，团队级 SHA-256 缓存一次解析全员秒级复用。 |
| **跨平台与安全边界** | Windows/macOS/Linux 换行与符号链接语义不一致（例如 macOS `/var -> /private/var` 导致朴素路径沙箱误杀）；外部命令字符串拼接存在命令注入风险；缺少体积上限与并发状态写围栏。 | **A2ABreak v2.0 纵深防护 + 跨平台工程卫生**：`safeResolveWithin` 根别名重映射 + 内部逐段 `lstatSync` 符号链接拦截；`src/adapters.cjs` 全程 `shell: false` 纯 `argv` 调用 `ffmpeg`/`pdftotext`；`.reclaim` 围栏跨进程锁；`.gitattributes` 强制 LF + 3-OS × Node 20/22 CI 矩阵。 |

---

## 二、总体架构与模块数据流

```text
                    +-------------------------------------------+
                    |   CLI (bin/agnes-prep.cjs, Pure LF)       |
                    |   ATR Manifest (atr-manifest.json, 7 ops) |
                    +---------------------+---------------------+
                                          |
                                          v
                           +--------------+--------------+
                           |    Facade: src/index.cjs    |
                           +--------------+--------------+
                                          |
       +------------------+---------------+---------------+------------------+
       |                  |                               |                  |
       v                  v                               v                  v
+--------------+  +------------------+          +-------------------+  +---------------+
| cache-store  |  | adaptive-profiles|          | doc-indexer       |  | media-budgeter|
| - SHA-256    |  | - 5 ModelProfiles|--------->| - Streaming TOC   |  | - 64KB Header |
| - Bounded LRU|  | - Registry       |          | - Strict UTF-8    |  | - Vision Cost |
| - A2AB-16    |  | - EWMA Calibrator|--------->| - Intent/Density  |  | - Bounded Box |
|   SafePath   |  |   (.reclaim lock)|          |   Adaptive Slice  |  |   Video Plan  |
+------+-------+  | - Intent/Density |          | - Bounded Range   |  +-------+-------+
       |          +------------------+          |   readIndexedSec  |          |
       |                                        +-------------------+          |
       |          +------------------+                                         |
       +--------->|   adapters.cjs   |<----------------------------------------+
                  | - extractVideoKeyframes (shell-free ffmpeg + dryRun)       |
                  | - extractPdfText        (shell-free pdftotext + maxBytes)  |
                  +------------------+                                         |
                                                                               |
                  +------------------+                                         |
                  |   csv-oracle.cjs | (RFC-4180 + Deterministic Oracle)       |
                  +------------------+
```

---

## 三、核心子系统深度设计

### 1. 5 套模型家族配置与运行期 EWMA 校准（`src/adaptive-profiles.cjs`）
- **多维字符分类计数**：单遍 UTF-16 代理对安全扫描器将文本分类为 `cjk`、`latin`、`code`、`digit` 四类，避免为每个模型配置重复扫串。内置 5 套不可变配置（`generic-bpe`、`openai-o200k`、`anthropic-claude`、`google-gemini`、`deepseek-v3`），同时支持 `TokenizerProfileRegistry` 局部隔离实例与 `registerModelProfile()` 全局扩展。
- **统一视觉定价模型**：抽象 `tile`（OpenAI / DeepSeek / generic-bpe）、`pixel-area`（Anthropic Claude，750 px/token、上限 1600）、`fixed`（Google Gemini，258 high / 66 low）三类视觉计费规则，并支持 `usdBudgetToTokenCap()` 将美元预算精准折算为整数 Token 上限。
- **EWMA 反馈校准器（`TokenizerCalibrator`）**：
  - 依据真实 API `actualTokens / estimatedTokens` 按平滑因子 $\alpha$（默认 `0.25`）更新模型倍率，严格钳制于 `[0.5, 2.0]` 并维护有界观测历史（默认 `maxHistory = 64`）；所有调用点通过 `resolveValidatedMultiplier()` 抵御 `NaN`/`0`/`Infinity`/异常抛出等毒化输入。
  - **跨进程围栏文件锁**：`recordObservation()` 在 `autoPersist` 模式下通过 `fs.openSync(lockPath, 'wx')` 获取排他锁，执行 `reload -> update -> temp write -> atomic rename`；过期锁回收通过独立 `.reclaim` 互斥锁 + 二次校验（`mtimeMs`/`size`/`token`/`raw`）+ 原子改名墓碑文件实现，**绝不无条件 `unlink`**；最终状态落盘前执行 `_assertLockOwnership()`，若锁被他人接管则立即以 `CALIBRATOR_LOCK_LOST` 中止并清理临时文件。

### 2. 流式索引、意图/密度自适应切片与有界区间读取（`src/doc-indexer.cjs`）
- **零行数组 O(1) 辅存流式扫描**：直接以游标遍历原始文本并同步完成字符分类、`hasPipe` 竖线检测与 UTF-8 字节计数，彻底移除 `splitLinesPreserveEol` 数组物化与二次 `indexOf('|')` 扫描。
- **严格 UTF-8 字节保真**：使用 `new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })` 拒绝非法 UTF-8 字节序列（抛出 `INVALID_UTF8_INPUT`），防止静默替换为 `U+FFFD` 引起字节偏移漂移；完整保留原始 CRLF/LF 与 BOM 字节以对齐 `ContextRail` 偏移契约。
- **意图与内容密度自适应重排**：
  - `classifyQueryIntent()` 将查询分类为 `exact-metric`、`code-lookup`、`summary-overview`、`general`（通过正则边界将 `12.5`、`99.9%` 等小数路由到 `exact-metric`，将 `server.cjs`、`config.yaml` 等真实文件名路由到 `code-lookup`）。
  - 结合单遍产出的每节内容密度画像（`tableRows`、`numericTokens`、`codeBlocks`、`codeRatio`、`isIntro`/`isConclusion`/`isSummaryHeading`）动态加权排序。
- **预算分配与复杂度保证**：
  - 双领跑章节超出预算时按得分比例动态切分；
  - 顺序装配阶段采用 O(N) 单调队列预计算 `suffixMinTokens`（在 `score[j] >= score[i] * 0.7` 的合格同伴窗口内 O(1) 查询是否存在可完整装入的后续章节）；
  - 截断采用码点级预算扫描并避开 UTF-16 代理对与 CRLF 拆分，落选前通过 `acceptVerifiedSlice()` 复验确保 `usedTokens <= budgetTokens` 永不越界。
- **有界磁盘区间读取（`readIndexedSection`）**：直接基于索引 `byteStart..byteEnd` 使用 `fs.openSync` + `fs.readSync` 仅读取目标字节片段，强制执行 `safeResolveWithin`（`A2AB-16`）与 20 MiB 单片体积上限（`A2AB-05`）。

### 3. 图像 64 KiB 有界头解析与 FFmpeg 有界视频缩放盒（`src/media-budgeter.cjs`）
- `inspectImageFileHeader()` 仅从磁盘读取前 `64 KiB`（可配）解析 PNG（8 字节签名 + IHDR）、JPEG（跳过独立标记与填充 `0xFF`，支持全系列 SOF 帧头）、WebP（VP8X / VP8 / VP8L）与 GIF87a/89a 像素尺寸，避免为获取宽高而将数十 MB 原图读入内存。
- `planVideoKeyframes()` 采用严格有界 FFmpeg 缩放盒：
  - `high`：`scale='min(1024,iw)':'min(512,ih)':force_original_aspect_ratio=decrease`
  - `low`：`scale='min(512,iw)':'min(512,ih)':force_original_aspect_ratio=decrease`
  并按缩放盒最坏情况（`calcWorstCaseBoxTokens`）预估单帧 Token，确保 16:9、9:16、4:3、21:9 等任意纵横比真实渲染帧的视觉 Token **绝不超过**计划预算；预算紧张时先将 `imageDetail` 由 `high` 降级至 `low` 保留时间覆盖，再压缩帧数，同时优先保留场景变更与转写时间码重合的高信息密度锚点。

### 4. 生产环境零依赖二进制适配器（`src/adapters.cjs`）
- `extractVideoKeyframes({ videoPath, rootDir, plan, outDir, dryRun, timeoutMs, execImpl })`：
  - 入口即通过 `safeResolveWithin` 校验 `videoPath` 与 `outDir`，并将 `plan.ffmpegArgvList` 中的输入 `-i` 与清洗后的输出文件名重写至沙箱内目标路径；
  - 支持 `dryRun: true` 零副作用预览；执行模式先以 `shell: false` 探测 `ffmpeg -version`，缺失时返回结构化 `FFMPEG_NOT_FOUND` 与 macOS / Windows / Ubuntu 安装指引，随后逐帧执行并汇总 `{ ok, extractedFiles, commands, skipped }`。
- `extractPdfText({ pdfPath, rootDir, maxBytes, timeoutMs, execImpl })`：
  - 通过 `safeResolveWithin` 与 `fs.lstatSync` 校验普通本地 PDF 文件；
  - 在调用前校验输入 PDF 字节数 <= `maxBytes`，调用 `pdftotext`（`['-layout', resolvedPdf, '-']`，`shell: false`，`maxBuffer: maxBytes + 1`）并校验抽取输出 <= `maxBytes`（防止压缩文本炸弹，超限抛出 `PDF_MAX_BYTES_EXCEEDED`）；
  - 未安装 `pdftotext` 时返回 `PDFTOTEXT_NOT_FOUND` 与明确的 Poppler 安装命令（`brew install poppler` / `winget install oschwartz10612.Poppler` / `sudo apt install poppler-utils`）。

---

## 四、3 轮 Codex 对抗评审与性能演进记录

| 阶段 | 核心缺陷修复与架构升级 | 验证指标 / 回归门限 |
|---|---|---|
| **Round 1（正确性与安全基线）** | 修复 CRLF 偏移漂移、BOM 标题漏检、围栏内假标题、代理对截断、`maxTokens` 10% 越界；重构 RFC-4180 CSV 状态机与失败样本分母隔离；补齐 PNG/JPEG/WebP/GIF 头校验；视频 EOF seek 钳制与 `-y`；磁盘缓存 LRU 配额。 | `tests/r1-fixes.test.cjs`（7 项全过） |
| **Round 2（多模型自适应、并发与 UX）** | 新增 5 套模型配置、EWMA 校准器、意图/密度自适应切片、USD 预算、有界区间读、64 KiB 图片头读与完整 7 子命令 CLI；随后完成 7 项 Codex 加固：校准倍率边界校验+切片复验、FFmpeg 有界缩放盒、CSV 严格列名报错、32-hex 缓存归属隔离、跨进程文件锁、流式去行数组索引、小数/文件名意图解歧。 | `tests/r2-adaptive-ux.test.cjs` + `tests/r2-codex-fixes.test.cjs`（12 项全过） |
| **Round 3（极端对抗与复杂度消除）** | 1) 过期锁回收引入 `.reclaim` 围栏与写前 `CALIBRATOR_LOCK_LOST` 所有权校验；2) 单遍 `hasPipe` 彻底消除 `indexOf('|')` 二次扫描，**100,000 行富标点无竖线文档索引耗时从 `2,024 ms` 降至 `38.3 ms`（52.8× 提速）**；3) 严格 UTF-8 `INVALID_UTF8_INPUT`；4) 重复 CSV 表头 `CSV_DUPLICATE_HEADER` 与零分母 `EMPTY_CSV_DATA` (`null`)；5) `sliceDocument` O(N) 单调队列 `suffixMinTokens`。 | `tests/r3-hardening.test.cjs`（5 项全过；50k 行 `<150 ms`；2,002 节切片 `<250 ms`） |
| **Cross-Platform & Adapters（跨平台收敛）** | 修复 `safeResolveWithin` 在 macOS `/var -> /private/var` 及 Windows Junction 根路径别名下的 P1 误拦，同时保持 `realRoot` 内部逐段 `lstatSync` 符号链接阻断与 `..notes.md` 放行；新增 `src/adapters.cjs`、`atr-manifest.json` 7 工具同步、`.gitattributes`/`.editorconfig`/`.nvmrc` 与 3-OS × Node 20/22 CI 矩阵。 | `tests/cross-platform-adapters.test.cjs`（4 项全过；全套测试 100% 通过） |

---

## 五、跨平台路径沙箱（macOS `/var -> /private/var` 与 Windows Junction）

在 macOS 上，`os.tmpdir()` 返回 `/var/folders/...`，而 `fs.realpathSync()` 解析为 `/private/var/folders/...`。旧版 `safeResolveWithin` 直接对 `realRoot` 与原始绝对路径求 `path.relative`，导致合法路径被误判为越界；同时仅检查末尾文件是否符号链接会漏掉内部符号链接子目录。

新版 `safeResolveWithin(rootDir, targetPath)` 采用两段式设计：
1. **外部根别名重映射**：
   - 计算 `rawRoot = path.resolve(rootDir)` 与 `realRoot = fs.realpathSync(rawRoot)`，使用精确的 `isEscapingRelative(rel)`（匹配 `rel === '..'`、`rel.startsWith('..' + path.sep)`、`rel.startsWith('../')`、`path.isAbsolute(rel)`），确保 `..notes.md` 等合法文件名不被误杀；
   - 绝对路径依次检查是否位于 `realRoot` 内、位于 `rawRoot` 内（重映射至 `realRoot`），或存在位于 `realRoot` **之上或等于 `realRoot`** 的最浅祖先别名（如 `rootDir = realBase` 而调用方传入 `aliasBase/doc.md` 或 `/var/folders/...`）；任何指向 `realRoot` 内部子目录的外部符号链接均被直接拒绝（`路径越界拦截`）。
2. **A2AB-16 严格内部符号链接守卫**：
   - 从 `realRoot` 向下逐段遍历 `candidate` 的每一个内部路径段，对每个已存在节点调用 `fs.lstatSync(cur)`（可同时捕获悬空符号链接），一旦发现 `st.isSymbolicLink()` 立即抛出 `禁止访问符号链接`。

---

## 六、A2ABreak v2.0 安全基线控制矩阵

| 基线条目 | 防护目标 | 代码执行点 | 自动化验证 |
|---|---|---|---|
| **A2AB-05** | 产物完整性、防内存/解压炸弹、缓存配额与文件归属隔离 | `src/cache-store.cjs` (`sha256Buffer`, `readBoundedFile` 20 MiB, `ContentAddressedCache` 256/64 MiB LRU, `CACHE_ENTRY_FILENAME_RE`); `src/doc-indexer.cjs` (`decodeStrictUtf8Buffer`, `readIndexedSection` 20 MiB); `src/media-budgeter.cjs` (`inspectImageFileHeader` 64 KiB); `src/adapters.cjs` (`extractPdfText` 输入+stdout `maxBytes` + `maxBuffer`) | `tests/prep.test.cjs`, `tests/r1-fixes.test.cjs`, `tests/r2-adaptive-ux.test.cjs`, `tests/r2-codex-fixes.test.cjs`, `tests/r3-hardening.test.cjs`, `tests/cross-platform-adapters.test.cjs` |
| **A2AB-16** | 执行沙箱、防路径穿越、防内部符号链接逃逸、防 Shell 命令注入 | `src/cache-store.cjs` (`safeResolveWithin` 精确 `isEscapingRelative` + 根别名重映射 + 逐段 `lstatSync`); `src/media-budgeter.cjs` (`planVideoKeyframes` 纯 `argv` 数组); `src/adapters.cjs` (`extractVideoKeyframes` & `extractPdfText` 全程 `shell: false`、沙箱校验与输出文件名清洗) | `tests/prep.test.cjs`, `tests/r2-adaptive-ux.test.cjs`, `tests/cross-platform-adapters.test.cjs` |
| **状态并发与统计完整性** | 跨进程校准状态不丢更新、防误删活锁、防 CSV 静默数据失真 | `src/adaptive-profiles.cjs` (`_withLock`, `_tryReclaimStaleLock`, `_assertLockOwnership`, `resolveValidatedMultiplier`); `src/csv-oracle.cjs` (`CSV_DUPLICATE_HEADER`, `CSV_COLUMN_NOT_FOUND`, `EMPTY_CSV_DATA`) | `tests/r2-codex-fixes.test.cjs`, `tests/r3-hardening.test.cjs` |
