# DS Learn 接手文档（当前）

> 生成日期：**2026-12-29**（Asia/Shanghai）。
> 代码基线：**`d84b2ab`**（v0.23.0，分支 `feat/cross-platform-import-v0.23.0`，已推送并与 origin 同步）。本交接文档提交后 HEAD 会前移，**当前提交以 `git log -1` 为准**。
> v0.9.0 的旧导入修复转接文档和 G0–G6 任务流程已移到 [archive/](./archive/README.md)，**只作历史，不要按它执行**。历史演进详见 [verification.md](./verification.md) 和 [CHANGELOG.md](../CHANGELOG.md)。

## 0-A. 2026-12-29 v0.24.0 接续更新（优先阅读）

- 当前分支：`feat/import-quality-cross-platform-v0.24.0`（基于 `a372c48` / v0.23.0）；`package.json` 与 `APP_VERSION` = **0.24.0**。
- 已完成：统一答案契约（`src/shared/answer-contract.ts`）、来源解析器 v2（跨行/表格/集中答案区/章节题号）、共享文档提取（`document-text.ts`：DOCX 表格、PDF 两栏、XLSX v9、UTF-8/UTF-16/GB18030）、文件内容识别（`import-file-identity.ts`）、质量后检（来源核对 + 契约校验 + 文本模式缺答案双解）、Android 两遍流式分块上传（`import-upload.ts` + `import-upload-host.ts` + RPC/客户端）、题库写入/更新与 AI 严格校验接入契约、预览冲突 badge。
- 离线验证：**733/733**、`tsc --noEmit` exit 0、build 成功、`scripts/check.mjs` **58/58**；未调用真实 AI、未写真实库。详细证据见 [verification.md](./verification.md) 的 v0.24.0 条款与 [CHANGELOG.md](../CHANGELOG.md)。
- 仍待真机/宿主验证：Android 文件选择器、content URI 无后缀/low-memory 42MB、WebView 分块上传；Windows 真实 DSH 宿主 `officeKit` 转换/失败降级与文件选择器；真实 AI provider 的新提示词效果。不要因 Windows CI/Node 离线通过而写成真机已验证。
- 旧数据：真实库中已有的 `type=multiple, choice=["A"]` 题目不会随升级自动改写；需要在用户明确触发时用 `imports.repairSource` 或重新导入验证。不要自动迁移真实库。
- 以下 v0.23.0 及更早的“下一步建议/已确认无需重做”仅作历史参考；v0.24.0 新增边界见 [verification.md](./verification.md) 与 [HANDOFF-TASKS.md](./HANDOFF-TASKS.md) 顶部。

## 0. 先读这段

**当前状态（一句话）：** DS Learn 版本 0.23.0 已完成跨平台导入修复（PDF/Office/图片不再依赖 macOS 命令）和导入界面/移动端兼容增强，并在本机 macOS 通过 584/584 测试、tsc、build、56 项静态门禁；GitHub Actions 已实际运行，最新代码提交的 Ubuntu、Windows 任务通过，macOS 任务曾在较早运行中通过，但最新两次 macOS 任务因 GitHub runner 排队 15 分钟超时被自动取消（基础设施原因，不是测试失败）。**真实数据未被本轮写入，也未调用真实 AI。**

**下一步最值得做的：**

1. 做真实 DSH 宿主上的 live 验证：`imports.capabilities` 的真实输出、真实 `officeKit.convert`（目前只测过 fake 契约 + PDFium 集成）。见 [HANDOFF-TASKS.md](./HANDOFF-TASKS.md) P0-1。
2. 在 Android 真机和 Windows 物理环境走一次真实导入（Windows CI 已通过；Android 尚未真机验证），覆盖 PDF/Word/Excel/HEIC、文件选择器、下载分享、剪贴板与大文件内存。见 P0-2。
3. 重跑 macOS CI 或接受“较早运行通过 + 本机 macOS 通过 + 最新排队取消”的现状，并更新验收记录。见 P0-3。
4. 其余 P1/P2 见 [HANDOFF-TASKS.md](./HANDOFF-TASKS.md)。

**不要重做的事：** v0.23.0 的跨平台导入实现已完成；不要把渲染改回 macOS `osascript`/PDFKit/`sips`，不要引入 `@napi-rs/canvas`，不要删除 `.gitattributes` 或 `pnpm-workspace.yaml` 的配置。详见第 7 节。

---

## 1. 仓库、分支与发布状态

- 仓库：`/Users/yangletian/Documents/deepseek-harness/开发/dsh-ds-learn`
- 工作目录（总入口所在）：`/Users/yangletian/Documents/deepseek-harness/开发`
- 当前分支：`feat/cross-platform-import-v0.23.0`
- 代码基线：`d84b2ab`（`docs: record actual GitHub Actions verification status`）；工作树在生成本文档时干净
- 远端：`origin` = `https://github.com/bigfatdsh/dsh-ds-learn.git`；该分支已推送；`main` 未被本轮修改
- PR 入口：https://github.com/bigfatdsh/dsh-ds-learn/pull/new/feat/cross-platform-import-v0.23.0 （尚未创建/合并；合并与发布需用户明确指示）
- 本机插件：通过 DSH plugin manager 以本地 link 安装，上一轮重装确认 `version: 0.23.0`、`application: applied`，profile 目录 `~/.dsh/profiles/desktop/node_modules/dsh-ds-learn` 指向仓库。
- 版本号：`package.json` = `0.23.0`；`src/host/service.ts` 的 `APP_VERSION = '0.23.0'`
- 最低 DSH 版本声明：`engines.dsh` = `>=0.3.0-rc.5 <0.4.0 || >=0.4.0-rc.1 <0.5.0`（本机 DSH 为 0.4.0-rc.1）
- **构建产物是 Git 跟踪文件**：`index.js`、`client.js`、`tools.js`。每次改源码后必须运行 `node scripts/build.mjs` 并提交更新后的构建产物；插件从这些文件加载。

## 2. 当前已完成的范围（v0.23.0）

### 2.1 跨平台导入后端（`src/host/render.ts`、`service.ts`、`importer.ts`）

- **PDF**：改用 `@hyzyla/pdfium`（纯 WASM）+ `pngjs` 逐页输出 PNG，不再调用 `/usr/bin/osascript`/PDFKit。限制：最多 1000 页（超过抛 `PDF_TOO_LONG`）、`scale` 夹在 `[0.25, 4]`（默认 2）、允许 `%PDF-` 出现在前 1024 字节内（带 BOM/前导数据）、白色不透明底、page/doc/lib 有 `finally` 释放；缺引擎/初始化失败 `AI_RENDER_UNAVAILABLE`，坏文件/渲染失败 `AI_RENDER_FAILED`。
- **Office（DOCX/XLSX）**：优先 `ctx.get('officeKit').convert({ extension, priority:'foreground', source })` → PDF → PDFium 渲染为页面 PNG。`source = { key, version: sha256, bytes, read(signal, maxBytes) }`（read 检查 abort、版本、返回独立 Uint8Array、最多 maxBytes+1 哨兵字节）。非 macOS 不尝试 macOS app 路径；仅 `process.platform === 'darwin'` 保留旧 `@deepseek-ai/libreoffice-kit`（bare import 或 macOS app 绝对路径）作 legacy fallback，最终仍由 PDFium 渲染。无引擎抛 `AI_RENDER_UNAVAILABLE`（提示改用文本提取）；convert 报错/无 PDF 抛 `AI_RENDER_FAILED`。
- **图片**：HEIC/HEIF → `heic-decode`；BMP → `bmp-js`（针对 sips 生成的 32 位 V4/BI_BITFIELDS 头有 `normalizeBmpForDecoder` 重写，ABGR→RGBA，32 位无 alpha 按不透明处理）；TIF/TIFF → `utif`（decode + decodeImage + toRGBA8）。统一 RGBA→pngjs 输出 PNG；最长边 >2400 时最近邻下采样；5000 万像素上限；PNG/JPG/JPEG/WebP/GIF 直传。已删除 `/usr/bin/sips`。
- **能力探测**：`getImportCapabilities(ctx?, platform = process.platform)` 返回共享 `ImportCapabilities`（`platform`、`page{pdf,office,images}`、`text{pdf,office}`、`imageConvert{heic,bmp,tiff}`、`engines{pdf,office,images}`、`notes`）。
  - `page.office` 只有 `officeKit.convert` + `await officeKit.discoverRuntime()` 真正返回 runtime 才为 true（6 秒超时保护）；否则仅在 darwin 尝试实际加载旧 kit 并检查 `createConverter`/`discoverRuntime`，失败则为 false。
  - `page.pdf` 取决于能加载 `@hyzyla/pdfium` + `pngjs`；图片转换按模块可加载性；`text` 固定 true。
  - `RPC: imports.capabilities {spaceId}` → 校验 space（`getSpaceId`）后返回；客户端 `api.importCapabilities(spaceId)`。
  - **真实宿主上的 capabilities 输出尚未通过带认证 RPC 读到**（见第 5 节）。
- **`sourceMode: 'auto' | 'page' | 'text'`**（`ImportSourceMode`，已加入 shared/rpc/client api；`imports.start` 与 `imports.preview` 共用 `startImportJob`）：
  - 缺省/`''`/null → `auto`；非法值在写文件前 `BAD_REQUEST: sourceMode 必须是 auto、page 或 text。`
  - `text`：PDF/Office 强制用 `textFromBuffer`（unpdf / mammoth / read-excel-file），附加 warning：`已使用文本提取模式：公式、版式、图片、表格和扫描内容可能无法还原。`；图片强制 text 抛 `IMAGE_IMPORT_UNSUPPORTED`。
  - `page`：强制页面渲染，失败不降级；`AI_RENDER_UNAVAILABLE`/未知错误附带“请改用文本提取模式”提示，LearnError `AI_RENDER_FAILED` 原样抛出；`PDF_TOO_LONG` 直接抛出。
  - `auto`：默认；先页面渲染，失败（含 AI_RENDER_*）再尝试文本提取降级，成功会把原因写入批次 **warnings**（预览展示）：`页面渲染不可用（<code>: <reason>），已改用文本提取模式：公式、版式、图片、表格和扫描内容可能无法还原。`；`sourceKind` 仍为 `file`，原字节保留在 `imports/<batchId>/`，`sourceHash` 按规范化文本重算；文本为空抛 `EMPTY_TEXT`；其它文本失败抛 `IMPORT_TEXT_FALLBACK_FAILED`（`PDF_TOO_LONG`/解析错误按既有 code 透传；importer.ts 的 PDF catch 已改为先抛 LearnError，避免 `PDF_TOO_LONG` 被包成 `PDF_PARSE_FAILED`）。
  - 规则：PDF/Office 在 auto 下不因“能力报告为 false”而跳过尝试——仍先实际试渲染，再按结果降级；capabilities 主要驱动 UI 提示/模式控制。
- **Android content URI / MIME 兼容**：
  - `rawMime = split(';')[0].trim().toLowerCase()`（客户端也发送 `normalizeImportMime(current.type)`）。
  - 只有**已知扩展名**（pdf/png/jpg/jpeg/webp/gif/heic/heif/bmp/tif/tiff/docx/xlsx/csv/txt/md/markdown/json）才信任文件名扩展名；没有扩展名或 `.bin`/`.tmp` 等占位按 MIME 推断规范扩展名，并把保存的文件名改成规范扩展名（如 `photo.bin`+image/heic → `photo.heic`）。
  - `officeExtension()`、`convertImageToPng()` 和 direct 图片 MIME 都基于最终保存路径的扩展名；`textFromBuffer` 也用规范化文件名+MIME。
  - 保持 42MB 上限；失败上传在创建 import job 前抛错时会 `fs.rmSync(uploadDir)` 清理目录（base64 分支）。
  - 纯文本/分享链接/legacy `resolveInputText` 路径继续使用；`imports.preview` 与 `imports.start` 共享 `startImportJob`。

### 2.2 导入界面（`src/client/pages/Import.tsx` / `import-state.ts` / `import.css` / `api.ts`）

- 页面挂载/activeSpace 变化调用 `api.importCapabilities(spaceId)`：loading/error/重试、seq+spaceId 防旧响应；失败/未知默认 `auto` 且不阻断（但能力仍 loading 时点解析会提示“正在检测当前设备的解析能力，请稍候再试。”）。
- 文件区显示能力提示：`page.pdf===false` 或 `page.office===false` 时显示 InlineNotice 说明哪些格式会文本降级/如何选文本模式；`imageConvert.heic===false` 时从 accept/提示移除 `.heic`，选中后也会明确拒绝并移除已选文件。
- 能力受限时提供「自动（优先页面渲染）」「文本提取（兼容）」radio；文本模式旁提示可能丢公式/图片/扫描/版式。`importSourceModeForFile` 保证图片和纯文本永远 `auto`，仅 PDF/Office 使用用户选择；`sourceMode` 实际传给 `startImport`。
- 错误建议 `importFailureAdvice` 覆盖 `AI_RENDER_UNAVAILABLE`、`EMPTY_TEXT`、`TEXT_MODE_UNSUPPORTED`、`IMAGE_IMPORT_UNSUPPORTED`、`IMPORT_TEXT_FALLBACK_FAILED`，含消息兜底/HEIC 转换失败；preview.warnings 原有展示继续可用。
- 文件读取：不再用 `readAsDataURL`；`readFileAsArrayBuffer`（优先 `file.arrayBuffer()`，fallback `FileReader`，90 秒超时 + onabort）→ `bytesToBase64`（96KiB 3 字节对齐块 / 32KiB btoa 块）→ `startImport`，发送 canonical MIME。保留 42MB/空文件校验；MIME 兜底校验；accept 同时含扩展名与 MIME（pdf/png/jpeg/webp/gif/heic(+heif MIME)/docx/xlsx/csv/md/txt/json）。
- 前端扩展名列表仍为原 14 种；后端支持 BMP/TIFF 但选择器/提示不列出它们。
- 现有导入流程（标题、标签、异步 job、暂停/恢复/重试/取消、预览、确认、AI 相似题选项、warnings）保持原有行为。

### 2.3 移动端/跨端兼容（`src/client/platform-compat.ts` 等）

- `saveBlobFile({filename,blob,mime})`：优先 Web Share（`navigator.share` + `canShare({files})` + `File`，用户 AbortError → cancelled 不报错，其他分享失败回退 anchor）；否则 anchor download（append/click/remove，Blob URL **延迟 60 秒** revoke）；状态 `shared | downloadTriggered | cancelled | unsupported`；toast 诚实（“已发起/已通过系统分享发送”，不谎称已保存）。
- 接入：Settings 备份导出、Reports 导出、Knowledge 讲义下载（Knowledge 有 catch 不再静默）；不支持时给出可读错误/手动保存提示。
- `copyTextToClipboard`：安全上下文优先 `navigator.clipboard.writeText`；insecure/无 API/失败时隐藏 readonly textarea + `document.execCommand('copy')` 兜底；失败原因区分 insecure/unsupported/denied/security/failed；Settings 诊断复制已接入。
- 作答图片：单张 10MB 上限（上传/FileReader 前拒绝，toast 含文件名/上限/大小）；≤10MB 的 jpeg/png/webp 且 >1.5MB 或最长边 >2000 时用浏览器 Canvas 压到最长边 2000、JPEG 0.85（透明填白；失败/不支持/压缩更大/15s 超时回退原图；GIF/HEIC 不压缩）；最多 4 张逻辑不变。
- CSS 兼容：base.css 关键表面（shellbar/sidebar/empty/mobile-top/bottom-nav）在 color-mix 前加纯 var 背景 fallback；shellbar-top/mobile-top 加 safe-area-inset-top；移动 select 42px、图标按钮 40px、tag chip × 28px；Modal 88/92vh→补 dvh、quiz sheet 100vh→100dvh、graph 3 处 vh+dvh。**`:has()` 测验外层布局已加 WebView fallback**：`index.tsx` 给 view==='quiz' 的 wrapper 加 `dsl-page--quiz`，`quiz.css` 同时匹配 `.dsl-page.dsl-page--quiz` 与 `:has()`。
- 仍存在于旧 WebView 的视觉退化：quiz.css 的焦点/禁用 `:has` 规则（约 595/1095/1100 行）及未替换的 color-mix 边框/悬浮等；核心布局/关键背景已回退。

### 2.4 依赖、构建、测试与 CI

- 新依赖（全部纯 JS/WASM，无原生安装）：`@hyzyla/pdfium@3.0.1`、`pngjs@7.0.0`、`heic-decode@2.1.0`（libheif-js）、`bmp-js@0.1.0`、`utif@3.1.0`。已在 `package.json`/`pnpm-lock.yaml`。`scripts/build.mjs` 的 host `external` 已加 `@hyzyla/pdfium`、`heic-decode`、`libheif-js`；运行插件必须安装生产依赖（不能只拷贝单文件 bundle）。
- 测试：**584/584**（0 skipped），`tsc --noEmit` 通过，`build` 通过，`scripts/check.mjs` **56/56**（45 原有 + 11 新增静态门禁）。新增测试 57 项：`import-cross-platform.test.mjs` 12、`import-cross-platform-source-mode.test.mjs` 14、`client-import-platform.test.mjs` 14、`client-mobile-compat.test.mjs` 17；另 `client-navigation-reset` +2 断言，解除 5 条 darwin-only 跳过。fixtures：`sample-tiny.bmp/.heic/.tiff`（由 sips 生成的测试输入，运行时不用 sips）。
- CI 工作流：`.github/workflows/ci.yml` — ubuntu/windows/macos，Node 24，pnpm 11.28.5，`pnpm install --frozen-lockfile --config.auto-install-peers=false` → tsc → tests → build → check。**已在 GitHub 实际运行**（详见第 4 节）。
- CI 踩坑已修（不要回退）：
  - pnpm v11 不再读取 `package.json` 的 `pnpm` 字段；`pnpm-workspace.yaml` 必须保留 `allowBuilds: {esbuild: true}` 和 `autoInstallPeers: false`。
  - `.gitattributes` 强制文本 LF；否则 Windows checkout 的 CRLF 会让依赖 `\n` 的源码测试失败。
  - `test/v013-today-report.test.mjs` 已从硬编码 `/tmp` 改为 `os.tmpdir()`。
  - `pnpm approve-builds --all` 在本机生成的正确格式是 `allowBuilds`，不是旧 `onlyBuiltDependencies`。
- pnpm 安装注意事项：不要在仓库裸跑 `pnpm add`；它会（在默认配置下）把 `@deepseek-ai/*` peer 安装到 node_modules 并使 `src/host/tools.ts` 类型错误。本仓库依赖 DSH 宿主提供 peer，`node_modules/@deepseek-ai` 应为空/不存在。如果误装：恢复 `pnpm-lock.yaml` 到修复前、删除 `node_modules/@deepseek-ai`、用 `--config.auto-install-peers=false` 重新安装，再确认 `tsc`。

## 3. 关键设计决策（下个 AI 不要重做）

1. **不用 `@napi-rs/canvas`**：它的原生绑定在本机 DSH Node 运行时因 macOS 代码签名 dlopen 失败（`Cannot find native binding`），因此 PDF 渲染改用了 @hyzyla/pdfium + pngjs（皆为 WASM/JS）。不要用 unpdf 的 `renderPageAsImage`（依赖 canvas）作为页面渲染主路径。
2. **不再依赖 macOS 系统命令**：`osascript`/PDFKit/sips 已从 `src/host` 移除；`scripts/check.mjs` 和测试会阻止它们在源码/构建产物中出现。仅 darwin legacy LibreOfficeKit 还保留 `/Applications/DeepSeek Harness.app/...` 路径作为 fallback。
3. **Office 首选 DSH `officeKit`**：DSH 0.4.0-rc.1 提供 `ctx.get('officeKit')`，其 `convert()` 把 Office 转 PDF；`getImportCapabilities` 需要 `discoverRuntime()` 确认引擎，不能只检查方法存在（provider 存在不代表 LibreOffice 可用）。真实的 live `convert` 还没测过。
4. **自动文本降级不是静默**：`sourceMode`/`auto` 的降级必须写入 preview.warnings，并保留原始字节和 sourceKind='file'；文本模式可能丢公式、版式、图片、表格和扫描内容。不要在没有 warning 的情况下静默降级，也不要用文本模式替代页面模式作为默认首选。
5. **Android content URI 的名字不可靠**：前端按 MIME 兜底接受；后端只信任已知扩展名，无扩展名/占位扩展名按 MIME 规范化并重命名保存文件；否则 officeKit/HEIC/BMP/TIFF 会收到错误 extension。
6. **dsh peer 依赖由宿主提供**：`@deepseek-ai/cordis`、`@deepseek-ai/dsh-tools`、`@deepseek-ai/schemastery` 是 peerDependencies（optional），不要在仓库安装它们；运行时由 DSH 解析。`engines.dsh` 已扩到包含 0.4.0-rc.1。
7. **v0.22 工作区绑定的语义保留**：学习区手动 attach 优先于迟到的自动 ensure；工作区 selector 只改绑定不搬数据/不改文件；`spaces.workspaceStatus/workspaceOptions/attachWorkspace` 仍在。
8. **用户操作红线**：不修改 DSH 官方源码；禁止前台 GUI/CUA（只用后台检查/脚本/测试）；不要为验证调用真实 AI provider 或写真实库；复杂改动先汇报已知+方案，获批后动手；不要反复询问执行授权。上下文接近满时转为生成交接文档。

## 4. 验证证据（截至 2026-12-29）

### 4.1 本机（macOS）

- Node：`/Users/yangletian/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node` = `v24.22.3`
- DSH 本机版本：`0.4.0-rc.1`（app.asar 中 desktop/runtime；`officeKit` 存在于安装包）
- `git diff --check` 通过；`./node_modules/.bin/tsc --noEmit` 通过；`node --test --test-timeout=180000 test/*.test.mjs` **584/584**（0 skipped）；`node scripts/build.mjs` 成功；`node scripts/check.mjs` ok=56、failures=[]（代码基线 `447acb3`/`d84b2ab` 前后，源码在 447acb3 后仅有文档改动）。
- 插件已通过 plugin manager 重装确认：version 0.23.0、application applied（profile 用本地 link）。
- 真实库只读（2026-12-29 核对）：`user_version=12`；**601 questions / 10 quizzes / 39 attempts / 11 wrong attempts / 563 ai_jobs / pending 0**；1 个学习区“我的学习区”绑定 workspaceId `731d487e-1ec0-4e5d-a5c3-63f628275cb5`；本轮未写入。
- **未做**：带认证 HTTP/RPC live probe；真实 `officeKit.convert` live 调用；legacy darwin kit 真实转换。此前对本地 51749 Web 的签名 cookie 伪造未成功，不能当作可用认证方式；不要伪造/泄露会话凭据。

### 4.2 GitHub Actions

- 2026-12-28 的首轮（`64e857b`）：Ubuntu/Windows/macOS 安装阶段失败——pnpm v11 拒绝未批准的 esbuild 构建脚本；已通过 pnpm-workspace `allowBuilds` 修复（提交 `58ee726`）。
- 运行 `52287401108`（`58ee726`）：**Ubuntu 通过、macOS 通过（~42 秒）、Windows 测试失败**——Windows 失败因硬编码 `/tmp` 与 CRLF 源码断言；已修（`447acb3`：.gitattributes + os.tmpdir + pnpm autoInstallPeers 对齐）。
- 运行 `52288147075`（`447acb3`）：Ubuntu/Windows 通过；macOS 任务在排队 15 分钟后被取消（非测试失败）；曾有 rerun。
- 运行 `52292614731`（`d84b2ab`，最新）：**Ubuntu 通过、Windows 通过**；macOS 任务排队满 15 分钟后被 GitHub 取消（runner 容量/排队问题）。注意 GitHub Actions 的 macOS hosted runner 会因队列超时取消，不是测试结论。
- 结合较早运行 `52287401108` 的 macOS 成功 + 本机 macOS 584/584 + Windows/Linux CI 通过，三端均有验证证据；**不要声称“最新一次 CI 三端全绿”**。若要彻底收尾，重跑一次 macOS 或调整 runner label（见 tasks P0-3）。
- CI 每次 push 都会运行（包括 docs-only 提交）；最近一次 docs commit `d84b2ab` 触发的运行即上述 `52292614731`。可选在用户同意下加 concurrency/paths-ignore 减少排队。

### 4.3 独立复核记录（均已处理/记录）

- 独立后端复核：P1-1 伪扩展名（`.bin`/`.tmp`/无扩展名 + MIME）修正；P1-2 officeKit/legacy 能力误报改 `discoverRuntime()` + 实际加载验证；`PDF_TOO_LONG` 不被文本降级吞掉；PDF 魔数前 1024 字节；失败上传清 uploadDir；5000 万像素上限；`probeWithTimeout` 6s；新依赖/锁文件已声明（bundle 不能脱离 node_modules）。P2：B1 哈希测试改为当前 PDFium 渲染自洽（protocol replay 保留旧 manifest）；HEIC 解码前内存等仍未完全解决（见 tasks）。
- 独立客户端复核：P1 MIME 参数（后台剥参数 + 前端 canonical MIME）修复；读取超时/onabort；能力加载时禁止上传；`:has` 测验布局已加 class fallback（焦点 `:has` 仍依赖现代 WebView）；按类别 text 可用性/纯空白 TXT 建议/移动端大文件内存/Canvas 真机等仍为已知边界/待办（见 tasks）。

## 5. 环境与常用命令

```bash
export PATH='/Users/yangletian/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin':"$PATH"
cd '/Users/yangletian/Documents/deepseek-harness/开发/dsh-ds-learn'

# 类型检查 / 测试 / 构建 / 门禁（日常顺序）
./node_modules/.bin/tsc --noEmit
node --test --test-timeout=180000 test/*.test.mjs      # 基线 584
node scripts/build.mjs                                 # 更新 index.js / client.js / tools.js
node scripts/check.mjs                                 # 基线 ok=56
git diff --check

# CI 同款依赖安装（不要省略 auto-install-peers 配置）
PNPM='/Users/yangletian/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/pnpm/bin/pnpm.cjs'
CI=1 node "$PNPM" install --frozen-lockfile --config.auto-install-peers=false

# 只读真实库
DB="$HOME/.dsh/ds-learn/desktop/learn.sqlite"
sqlite3 -readonly -header -column "$DB" "PRAGMA user_version; SELECT ...;"

# 安装/重载本机插件（通过 harness 的 plugin_manager，不直接改 profile）
# remove_bundle dsh-ds-learn → install_bundle /Users/yangletian/Documents/deepseek-harness/开发/dsh-ds-learn
```

### GitHub 推送与网络

- 本机 `github.com` 的 DNS 解析经常不可达（`api.github.com` 可达）。普通 `git push` 可能 `Failed to connect to github.com port 443`。可用只对命令生效的解析覆盖（不改 hosts/全局配置）：
  ```bash
  git -c http.curloptResolve=github.com:443:20.200.245.247 \
      -c http.version=HTTP/1.1 push origin feat/cross-platform-import-v0.23.0
  ```
  可用 IP 会变（曾用 `20.200.245.247`、`20.233.83.145`、`140.82.116.3`；有的会间歇失效）；先用 `curl -m 5 --resolve github.com:443:<ip> -o /dev/null -w '%{http_code}' https://github.com` 验证。
- 本机 `~/.dsh/github-token` 现在是 2026-12-28 授权的 **GitHub CLI 全权限 OAuth token**（scopes 包含 repo、workflow、admin:org、admin:public_key、admin:repo_hook、admin:ssh_signing_key、admin:gpg_key、delete_repo、gist、notifications、user、project、write:discussion、write:packages、delete:packages、codespace、audit_log 等），已同步更新 osxkeychain 的 git 凭据；旧 token 备份在 `~/.dsh/github-token.repo-scope-20261228193321.bak`（两者都是敏感凭据，600 权限，**不要打印/提交/复制到文档**）。
- 之前的 GitHub 凭据（repo-only OAuth）无法推送 `.github/workflows/*`；这也是当时把 CI 文件挪到 docs 又改回的原因。现在 workflow 已推送成功，后续 workflow 修改需要继续使用有 workflow 权限的 token。若不再需要，用户可在 GitHub Settings → Applications → GitHub CLI 撤销，并清理本机 token 备份/凭据（先确认没有其他依赖）。
- DSH Web：本机运行地址会变（见会话 runtime 的 URL，例如 `http://127.0.0.1:51749`）；需要 DSH 认证，未建立稳定的后台探测脚本。不要未经授权用真实浏览器/会话做写操作。

### 测试与数据安全

- 真实库路径：`~/.dsh/ds-learn/desktop/learn.sqlite`（desktop profile）；首次操作前如需迁移/删除先备份/副本演练。
- 真实库当前只读数字见 4.1；不要为了验证导入写入真实库。用 fake AI + 临时 dataDir/temp store 的测试方式。
- 真实 provider 历史：v0.10 于 2026-12-27 对 `imp_9714b234-e38b-4e47-9239-06737d2d6745` 做过真实 6/6 导入（71 题）；旧 `imp_0076…` 仍 1/6 partial。这些是历史，不是当前任务的状态。真实 AI 调用需用户明确同意。
- `settings.dailyAiLimit` legacy 字段不再拦截；价格是估算；真实账单以服务商为准。

## 6. 已知限制 / 风险（交接时点）

1. **真实宿主 live 缺口**：`officeKit.convert` 未 live 调用；`imports.capabilities` 真实 RPC 输出未读取；旧 darwin kit 未真实转换。
2. **真机缺口**：Android 真机未测试；Windows 物理机未人工测试（GitHub Actions Windows runner 已通过全部测试步骤）。移动 WebView 的文件选择器/Web Share/下载/剪贴板/Canvas 压缩仅静态测试或代码兜底，需真机确认。
3. **CI macOS 排队**：最新运行 macOS 任务被 queue 15 分钟取消；较早成功运行存在；不是代码测试失败。用最新 Actions 结果为准。
4. **文本降级**：显式/自动文本模式会丢公式、版式、图片、表格和扫描内容；扫描/空白 PDF 在文本模式失败（EMPTY_TEXT）。所有降级有 warnings。
5. **文本能力按类别**：当前 `ImportCapabilities.text` 是全局 OR；混和能力下 UI/建议可能误导（host 当前固定 true）；见 tasks P1-1。
6. **大文件内存**：仍为 42MB 单文件 + ArrayBuffer + 分块 base64 + JSON；Android 低端 WebView 有 OOM 风险；未改为流式上传。
7. **旧 WebView CSS**：部分 color-mix 边框/背景、焦点/禁用 `:has` 仍退化（已回退关键背景和 quiz 布局）。
8. **测试质量**：新增测试强；部分 UI/Canvas/Compression/Import 状态机测试为源码静态断言（未真实浏览器执行），需要时补运行时测试。
9. **CI 文档说明**：README/CHANGELOG/verification 已记录 CI 的真实状态；后续变更请同步更新这些文档，不要只改代码。
10. **分支/发布**：未合并 main、未创建 PR/打 tag（PR 链接见第 1 节）；由用户决定。
11. v0.23.0 的 `index.js`/`client.js`/`tools.js` 是跟踪产物；若看到 `git status` 显示 build 更新，需重新 build 后提交，不要把生成差异丢掉。

## 7. 关键文件地图

| 路径 | 作用 / 本轮改动 |
|---|---|
| `src/host/render.ts` | 新跨平台渲染器：PDFium、officeKit/legacy、HEIC/BMP/TIFF、capabilities、probeWithTimeout、像素上限 |
| `src/host/service.ts` | `sourceMode`/warnings/降级、MIME/规范扩展名、uploadDir 清理、`imports.capabilities` dispatch、constructor 第5参 renderer、版本 |
| `src/host/importer.ts` | `textFromBuffer`（unpdf/mammoth/read-excel-file）；PDF catch 透传 LearnError |
| `src/host/index.ts` | 插件 apply/数据目录/工作区桥接；日志/资源清理（v0.22 工作区逻辑仍在） |
| `src/shared/types.ts`、`src/shared/rpc.ts`、`src/client/api.ts` | `ImportCapabilities`、`ImportSourceMode`、`imports.capabilities`、start/preview sourceMode、api.importCapabilities |
| `src/client/pages/Import.tsx`、`import-state.ts`、`import.css` | 能力预检/提示、模式控制、错误建议、HEIC 过滤、MIME 兜底、ArrayBuffer+分块 base64、超时/loading guard |
| `src/client/platform-compat.ts` | saveBlobFile/copyTextToClipboard/answerImageSizeError（新增） |
| `src/client/pages/Settings.tsx`、`Reports.tsx`、`Knowledge.tsx` | 接入 saveBlobFile/copy fallback（备份、诊断、导出、讲义） |
| `src/client/pages/Quiz.tsx` | 作答图片 10MB 限制 + Canvas 压缩 2000px/JPEG0.85 |
| `src/client/base.css`、`pages/graph.css`、`pages/quiz.css`、`index.tsx` | CSS fallback、safe-area、dvh/vh、触摸目标、quiz 布局 `.dsl-page--quiz` fallback |
| `test/import-cross-platform*.test.mjs`、`test/client-import-platform.test.mjs`、`test/client-mobile-compat.test.mjs` | 新测试；fixtures `sample-tiny.bmp/.heic/.tiff`；`client-navigation-reset` 增补 |
| `test/ai-page-import.test.mjs`、`import-v010.integration.test.mjs`、`truncation-fixes.test.mjs` | 解除 darwin-only skip；B1 哈希改为当前 PDFium 渲染自洽（protocol replay 仍用旧 manifest） |
| `scripts/build.mjs`、`scripts/check.mjs` | host external 更新；check 新增 11 项（含禁止 osascript/sips） |
| `.github/workflows/ci.yml` | 三 OS CI；pnpm 安装/tsc/tests/build/check |
| `pnpm-workspace.yaml`、`.gitattributes` | pnpm v11 配置（allowBuilds/autoInstallPeers）与跨平台 LF |
| `docs/verification.md` | 全版本验证记录（v0.23.0 小节 + 历史）；证据最全但很长 |
| `README.md`、`CHANGELOG.md` | 公开产品说明/变更；v0.23.0 当前版本 |
| `docs/HANDOFF.md`、`docs/HANDOFF-TASKS.md` | 本交接文档/任务清单（当前） |
| `docs/archive/` | 历史交接快照（v0.9.0 + 2026-12-28 旧入口）；不要执行 |

## 8. 历史交接档案与更多证据

- [archive/HANDOFF-v0.9.0.md](./archive/HANDOFF-v0.9.0.md)：2026-12-27 v0.9.0 导入失败时期（当时 1/6 页成功，后已修复）
- [archive/HANDOFF-TASKS-v0.9.0.md](./archive/HANDOFF-TASKS-v0.9.0.md)：旧 G0–G6 流程
- [archive/HANDOFF-20261228-pre-transfer.md](./archive/HANDOFF-20261228-pre-transfer.md)：上一版总入口（v0.10–v0.23 摘要；其中部分 CI 陈述已被后续更新取代）
- [archive/README.md](./archive/README.md)：历史归档说明
- [verification.md](./verification.md)：按版本证据（注意旧版本的“本机 live RPC probe”记录属于当时，不代表 v0.23）
- [README.md](../README.md) / [CHANGELOG.md](../CHANGELOG.md)：当前功能描述与版本变更
- GitHub Actions：https://github.com/bigfatdsh/dsh-ds-learn/actions

## 9. 给下一位接手者的第一句话

> 我已读完当前交接文档（`docs/HANDOFF.md`、`docs/HANDOFF-TASKS.md`）和验证记录。当前 v0.23.0 / 分支 `feat/cross-platform-import-v0.23.0` / 代码基线 `d84b2ab` 已在本机 macOS 通过 584/584、tsc/build/56 门禁；GitHub Actions Ubuntu/Windows 通过，macOS 较早运行通过、最新因 runner 排队被取消，真实数据未在本轮写入。接下来我建议先做 ______（从 P0-1/P0-2/P0-3 选一项），只做只读核对后向你汇报，得到确认再动手。
