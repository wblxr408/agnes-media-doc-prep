# agnes-media-doc-prep

0-Token 内容寻址文档渐进式索引器、CSV 确定性评测算术预言机、图像/视频视觉 Token 预算器（直接适配 `ATR` 与 `ContextRail`）。

## 核心模块
1. `src/cache-store.cjs`：SHA-256 内容寻址去重缓存（团队一次解析、全员秒级复用）+ 路径沙箱与大小限额（`A2AB-05/16`）。
2. `src/doc-indexer.cjs`：Markdown/HTML 章节目录索引（精确 UTF-8 字节偏移 + 中英校准 Token 估算）+ 按预算按需切片。
3. `src/csv-oracle.cjs`：RFC-4180 CSV/TSV 解析器 + 确定性分子/分母/失败率/均值/中位数/P95 与 A/B 百分点差值计算。
4. `src/media-budgeter.cjs`：零依赖 PNG/JPEG/WebP 像素头解析 + LLM 视觉 Tile Token 计算 + 自适应视频关键帧采样计划与安全 `ffmpeg` 参数生成器。

## 快速运行
```bash
npm test
npm run bench
```
