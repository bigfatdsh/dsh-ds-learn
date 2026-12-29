# DS Learn 验证记录（2026-12-26）

> **当前状态指引（2026-12-29，v0.24.0）**：当前版本是「导入解析质量与 Android/Windows 适配」（`package.json` / `APP_VERSION` = 0.24.0，分支 `feat/import-quality-cross-platform-v0.24.0`）。离线 **733/733**、`tsc --noEmit` exit 0、build 成功、`scripts/check.mjs` **58/58**；新增统一答案契约、表格/两栏/集中答案区解析、文件内容识别、GBK/UTF-16 解码、质量后检与分块上传。**本轮未调用真实 AI、未写真实库；Android 真机与 Windows 真实宿主未运行。** 以下旧条目为历史证据；详见下方 v0.24.0 章节。
>
> **历史状态指引（2026-12-28，v0.23.0）**：当前版本是「跨平台导入引擎与移动端兼容」（`package.json` / `APP_VERSION` = 0.23.0），离线 **584/584**（0 skipped）通过、build 成功、check **56/56**；PDF 改 `@hyzyla/pdfium` WASM、Office 优先 `officeKit.convert` + PDFium、HEIC/BMP/TIFF 纯 JS/WASM，移除系统命令依赖；新增 `imports.capabilities` 与 `sourceMode` auto/page/text；移动端下载分享/剪贴板/作答图片压缩/布局兼容；`engines` 扩到 `>=0.3.0-rc.5 <0.4.0 || >=0.4.0-rc.1 <0.5.0`。本机重装 applied / 0.23.0；纯 WASM fixture 在 macOS Node 24 实测通过，**未在 Windows/Android 真机运行、未做带认证 RPC probe、未 live 调用 officeKit.convert/legacy kit；GitHub Actions 已实际运行（Ubuntu、Windows 通过；macOS 在较早运行通过、最新一次 runner 排队超时，见 Actions）**；本轮未写真实数据/AI；真实库只读 601 题 / 10 quizzes / 39 attempts / 11 wrong / 563 ai_jobs / pending 0；本文件旧章节保留。

## v0.24.0 — 2026-12-29（导入解析质量与 Android/Windows 适配）

- 统一答案契约：`src/shared/answer-contract.ts`；`service.ts` 质量后检/提交前/快速模式，`store.ts` 创建/更新，AI 变式/补答/相似题严格模式全部接入。
- 多选硬约束：至少 2 个互不重复的合法选项 key；显式多选仅 1 个 key 保留原答案并标 `answerStatus='conflict'`、`status='needs_review'`，不再进入 `active + ready/autoGradable`。旧 `answerText` 与结构化答案不一致记 `ANSWER_TEXT_MISMATCH` 并阻止自动判分。
- 来源解析：跨行/多分隔符/解析与答案分离、章节与重复题号、集中答案区、表格 `|` 行与 Word 表格整行展开；`document-text.ts` 统一 DOCX 表格、PDF 两栏、XLSX v9 与 UTF-8/UTF-16/GB18030 解码；XLSX/CSV/HTML 可回查。
- 文件识别：`import-file-identity.ts` 魔数/OOXML 结构优先；Android 无后缀、`.bin/.tmp`、`octet-stream`、WPS MIME 可用；Host 保存规范后缀。
- 质量后检：全部块完成后保持 `analyzing`，执行来源核对、答案契约、文本模式缺答案双解与再次校验，再置终态；`qualityMode:'quick'` 跳过来源核对/双解但仍执行契约校验。
- Android 分块上传：`imports.uploadChunk`/`imports.cancelUpload`，客户端 ≥1MB 两遍流式读取、增量 CRC32、逐块上传；Host 分片落盘、长度/CRC/大小校验与 TTL 清理；旧 base64 RPC 兼容。
- 取证夹具：`test/fixtures/import-quality/` 全为合成数据（最大单文件 38,012 B）；覆盖 Word 表格多选/多选单答案冲突/跨行答案、XLSX 多 sheet、GBK/UTF-16/UTF-8/CRLF 文本、Android `.bin` DOCX、两栏文字 PDF。

### 已执行离线证据（2026-12-29，macOS，Node v24.22.3）

| 检查 | 命令 | 结果 |
|---|---|---|
| TypeScript | `node node_modules/typescript/bin/tsc --noEmit` | exit 0 |
| 全量测试 | `node --test --test-timeout=180000 test/*.test.mjs` | 733 tests / 733 pass / 0 fail / 0 skipped |
| 构建 | `node scripts/build.mjs` | 成功；index.js / client.js / tools.js 已重建 |
| 静态门禁 | `node scripts/check.mjs` | ok 58 / failures [] |
| 空白检查 | `git diff --check` | exit 0 |
| 新端到端测试 | `node --test test/import-quality-pipeline.test.mjs` | 5/5（多选冲突入库阻断、quick 仍校验、Android .bin 表格 DOCX 修复、GBK/UTF-16 解码、分块上传与损坏分块） |

### 未验证/边界

- Android 真机（文件选择器、content URI 无后缀、低内存 42MB、WebView 分块上传）与 Windows 真实 DSH 宿主（`officeKit` 转换/失败降级、文件选择器）未在本轮运行；CI/Node 测试不能替代真机/宿主验证。
- 真实 AI provider 的新提示词效果、真实库写入/迁移未执行；本轮没有针对真实库 `choice=["A"]` 的题目做自动修复，修复需在后续用户触发的 `imports.repairSource` 或重新导入中验证。
- 页面模式（图片/扫描件）预览前不做缺答案双解；提交后仍由 v0.12 后台 AI 补全；页面模式来源修复仅在上传原文件有可提取文本时生效。
- 全文转写、文档分类、知识点/关系抽取、AI 答案区语义匹配、知识库答案匹配仍未默认自动执行。

## v0.23.0 — 2026-12-28（跨平台导入引擎与移动端兼容；`package.json` / `APP_VERSION` = 0.23.0）

**结论先行**：离线 **584/584**（0 skipped）、tsc exit 0、build 成功、check **56/56**。PDF/Office/HEIC/BMP/TIFF 导入不再依赖 macOS 系统命令/原生模块（PDFium WASM、officeKit.convert 优先、纯 JS/WASM 图片转换）；新增能力探测与 `sourceMode`；移动端下载分享/剪贴板/作答图片/布局兼容；engines 扩到 DSH 0.4.0-rc.1。**未做 Windows/Android 真机、未做带认证 RPC live probe、未 live 调用 officeKit.convert/legacy kit；GitHub Actions 已实际运行（Ubuntu、Windows 通过，macOS 见 Actions）；本轮未写真实数据/AI。**

### 已执行离线证据（2026-12-28 复跑，macOS，Node v24.22.3）

| 检查 | 命令 | 结果 |
|---|---|---|
| TypeScript | `node node_modules/typescript/bin/tsc --noEmit` | exit 0 |
| 全量测试 | `node --test --test-timeout=180000 test/*.test.mjs` | **584/584** 通过；0 skipped（本轮约 31.5s） |
| 构建 | `node scripts/build.mjs`（仓库临时副本） | exit 0；esbuild 成功生成 `index.js` / `tools.js` / `client.js`（KaTeX CSS 内嵌） |
| 静态门禁 | `node scripts/check.mjs` | `ok: 56`、`failures: []` |

- 新增测试共 57 项：`test/import-cross-platform.test.mjs`（12）、`test/import-cross-platform-source-mode.test.mjs`（14）、`test/client-import-platform.test.mjs`（14）、`test/client-mobile-compat.test.mjs`（17）；`client-navigation-reset` 增 2 条断言；旧 5 条 mac-only 测试解除 darwin skip（0 skipped）。
- 纯 WASM/JS 引擎与 fixture（PDF/HEIC/BMP/TIFF）在本机 macOS Node 24 实测通过；fake officeKit 契约 + PDFium 集成测试；**未在 Windows/Android 真机运行；未做带认证 RPC live probe；DSH 0.4.0-rc.1 的 officeKit.convert 未 live 调用；legacy darwin kit 未真实转换；CI 未运行。**

### 行为摘要

- PDF：`@hyzyla/pdfium` WASM + pngjs，page-0001.png、白底、scale [0.25,4] 默认2、最多1000页（`PDF_TOO_LONG`）、魔数前1024字节、finally 释放、错误 `AI_RENDER_UNAVAILABLE`/`AI_RENDER_FAILED`，全平台统一不再用 PDFKit/osascript。Office：`officeKit.convert`（abort-aware read、sha256 source version、maxBytes+1 哨兵）→ office.pdf → PDFium；仅 darwin legacy LibreOfficeKit fallback；无引擎/失败有明确错误与文本模式建议。图片：HEIC/HEIF heic-decode、BMP bmp-js（修 32 位 V4/BI_BITFIELDS 偏移、BGRA mask、ABGR→RGBA）、TIFF utif；pngjs 输出；>2400px 最近邻；5000 万像素上限；PNG/JPG/WebP/GIF 直传。
- `getImportCapabilities(ctx?, platform)` 返回 platform/page/pdf/office/images/text/imageConvert/engines/notes；office 需 officeKit.convert 存在且 `await discoverRuntime()` 为真；text 固定 true；`imports.capabilities` RPC。
- `sourceMode: auto|page|text`（start/preview，非法 BAD_REQUEST）：page 强制渲染不降级；text 强制文本 + warning；auto 渲染失败文本降级并 preview.warnings；成功 pageMode=false、保留原字节、sourceHash 按规范化文本重算；EMPTY_TEXT/PDF_PARSE_FAILED/DOCX_PARSE_FAILED/XLSX_PARSE_FAILED/PDF_TOO_LONG 等分类；PDF_TOO_LONG 重抛不吞；importer 不再包 LearnError；MIME `;` 参数剥离 + Android .bin/.tmp/无扩展名按 MIME 规范扩展名保存；base64 失败清 uploadDir。
- Import UI：capabilities loading/error/重试、seq+spaceId 防旧响应、失败默认 auto 不阻断、加载中解析 guard、到达后重新校验文件/移除不支持 HEIC；能力提示与文本降级风险；受限时 radio auto/text；仅 PDF/Office 传 sourceMode；错误建议全覆盖；上传 arrayBuffer/FileReader 90s 超时+onabort → 分块 base64 → 规范 MIME。
- 移动端：`saveBlobFile` share→anchor download 回退、状态 shared/downloadTriggered/cancelled/unsupported、toast 不谎称已保存；Settings 备份/Reports 导出/Knowledge 讲义接入；`copyTextToClipboard` clipboard→textarea execCommand 兜底与细分错误；作答图片 10MB 上限 + Canvas 最长边2000/JPEG0.85（失败/超时回退原图）；CSS color-mix fallback、safe-area、dvh、控制尺寸、`.dsl-page--quiz` 的 `:has` 回退。

### 依赖 / CI / 真实库与边界

- 新依赖 `@hyzyla/pdfium` 3.0.1（MIT WASM）、pngjs 7.0.0、heic-decode 2.1.0（libheif-js WASM）、bmp-js 0.1.0、utif 3.1.0（纯 JS/WASM，无原生安装）；build host external 已补；运行时需以依赖安装，不是单文件独立运行。engines：`>=0.3.0-rc.5 <0.4.0 || >=0.4.0-rc.1 <0.5.0`。
- `.github/workflows/ci.yml` 已在 GitHub 实际运行：ubuntu/windows/macos + Node 24 + pnpm 11.28.5 → `pnpm install --frozen-lockfile --config.auto-install-peers=false` → tsc → tests → build → check。Ubuntu 与 Windows 通过（提交 447acb3）；macOS 在较早运行 52287401108 通过，之后一次（运行 52288147075）因 runner 排队 15 分钟超时被取消（非测试失败），以最新 Actions 结果为准。
- 插件 remove/install → applied、version 0.23.0；**未做带认证 RPC probe**；真实库只读 601 题 / 10 quizzes / 39 attempts / 11 wrong / 563 ai_jobs / pending 0（与 v0.22 快照一致，本轮未写真实数据/AI）。
- 审查修复：backend P1 .bin/.tmp+MIME 规范扩展名、P1 officeKit/legacy 能力误报（discoverRuntime/实际 loader）、P2 PDF_TOO_LONG 被吞、PDF 魔数前 1024 字节、失败 uploadDir 清理、5000 万像素上限；client P1 MIME 带参数、P2 90s 超时/onabort、能力 loading guard。已知残留：能力加载中已发请求后的理论竞态未取消；纯空白 TXT/按类别文本可用性/低端机 42MB 内存/Canvas 真机/旧 WebView 焦点/禁用 :has 退化；文本模式会丢公式/版式/图片/表格/扫描；BMP/TIFF 不在前端选择器；CI、Windows/Android 真机、带认证 RPC、officeKit.convert/legacy 真转换均未验证；v0.22 及更早历史保留。

## v0.22.0 — 2026-12-28（DSH 工作区绑定；`package.json` / `APP_VERSION` = 0.22.0）

**结论先行**：离线 **527/527** 通过；新增设置页「DSH 工作区」面板与工作区状态/选项/手动关联 RPC，支持 `linked`/`unlinked`/`missing`/`registry_unavailable` 四态、重新检测、自动创建学习工作区、选择已有工作区并关联；修复 registry 懒查与 ensure 竞态。**运行时只读 probe，未执行真实 attach/ensure 写操作、真实绑定未变**：插件重装 applied / 0.22.0；`app.bootstrap` 0.22.0；`workspaceStatus` → linked（workspaceId `731d487e…`、title `DS Learn · 我的学习区`，无 path）；`workspaceOptions` 6 个；真实库 601 题 / 10 quizzes / 39 attempts / 11 wrong attempts / 563 ai_jobs / pending 0。

### 已执行离线证据（2026-12-28 复跑，macOS，Node v24.22.3）

| 检查 | 命令 | 结果 |
|---|---|---|
| TypeScript | `node node_modules/typescript/bin/tsc --noEmit` | exit 0 |
| 全量测试 | `node --test "test/*.test.mjs"` | **527/527** 通过；fail 0 / cancelled 0 / skipped 0 / todo 0 |
| 构建 | `node scripts/build.mjs`（仓库临时副本） | exit 0；esbuild 成功生成 `index.js` / `tools.js` / `client.js`（KaTeX CSS 内嵌） |
| 静态门禁 | `node scripts/check.mjs` | `ok: 45`、`failures: []` |

- 527 项均为离线测试（fake AI / 协议回放 / SQLite / 客户端状态与契约，0 次真实 provider 调用）。新增 `test/workspace-binding.test.mjs`（8）、`test/client-workspace-binding.test.mjs`（7）。

### 根因与修复摘要

- 根因：`makeWorkspaceBridge` 在 apply 时一次性 `ctx.get('workspaceRegistry')`（拿不到永久 undefined）；`ensureSpaceWorkspace` try/catch 静默；bootstrap 只试一次；无状态/选择已有/手动修复 API；`openChat` 只说“稍后重试”；Settings 学习区无“DSH 工作区”面板。
- 共享/RPC：`WorkspaceBindingState` 四态；`WorkspaceBindingInfo` / `WorkspaceOption`；`spaces.workspaceStatus` / `workspaceOptions` / `attachWorkspace` 与 client api。`makeWorkspaceBridge` 每次调用懒查 registry；`WorkspaceBridge` 新增可选 list/find；registry 不可用抛 `WORKSPACE_UNAVAILABLE`；真实 DSH Workspace 对象无 path getter，probe linked 只返回 workspaceId+title。
- ensure：已有绑定先 verify，linked 保持不替换；missing 重建；registry_unavailable 保留旧绑定并记错误状态；非严格不崩、strict 抛 `WORKSPACE_UNAVAILABLE`；**P1 竞态修复**：所有 await 后重读当前 space，若已被用户 attach 或并发 ensure 改为另一个值则不覆盖、清错、返回当前绑定；verify 后同样检查；并发 ensure 先写者保留。
- `workspaceStatus` 先 ensure 再校验返回四态；`workspaceOptions` 按 id 去重保首个、title zh-CN + id 排序、不接受客户端路径；`attachWorkspace` 校验空参 BAD_REQUEST / 不存在 WORKSPACE_NOT_FOUND / 占用 WORKSPACE_ALREADY_BOUND（带 spaceId）/ registry 不可用 WORKSPACE_UNAVAILABLE；只写 `spaces.workspace_id` + 审计 `space.workspace.attach`，不改工作区标题/文件、不搬数据。
- Settings UI：面板位于名称/说明/颜色/标签表单上方；seq/activeSpaceIdRef 防旧响应、lock+seq 防重、切换清状态；四态分层显示（linked 绿色/重新检测/更换；unlinked/missing 警告+原因+自动创建/选择已有/重新检测；registry_unavailable 只显示原因+重新检测）；已有工作区下拉（title — path、id 去重、加载/失败/空选项），关联成功刷新 spaces/status 并 toast；重新检测清错、收 picker；openChat 无绑定统一引导到设置页。不改 DSH 源码；未用 GUI 验证。

### 运行时 probe / 真实只读快照 / 边界

- `remove_bundle` + `install_bundle` → applied、version 0.22.0；`app.bootstrap` version 0.22.0；`spaces.workspaceStatus` → `{state:'linked', linked:true, workspaceId:'731d487e-1ec0-4e5d-a5c3-63f628275cb5', title:'DS Learn · 我的学习区'}`（无 path）；`spaces.workspaceOptions` → 6 个（大肥鱼的家 / 开发 / AIsp / default-workspace / DS Learn · 我的学习区 / dsh_orb）。**未执行真实 attach/ensure，真实绑定未变。**
- 真实库只读：user_version=12、integrity ok；601 questions / 10 quizzes / 39 attempts / 11 wrong attempts / 563 ai_jobs / pending 0；spaces 1（绑定 731d487e…）；最新 quiz `2026-12-28T03:29:58.810Z`、最新 ai_job `2026-12-28T01:45:36.978Z`（用户继续使用，非本轮写入）。本轮只读 RPC 触发既有 bootstrap 轻量维护，未创建题目/测验/作答、未调用真实 AI 模型、未改绑定。
- 边界：registry_unavailable 时只能重试/重启 DSH；真实 DSH 对象不提供 path 时 UI 不显示 path；选择已有工作区仅改绑定不搬数据/不改工作区文件，内容仍属当前学习区按标签聚合；不会重复绑定同一工作区；需刷新页面加载新客户端 UI（未用 GUI 验证）；新装 registry 未就绪时 bootstrap 不崩，进入设置重新检测/自动创建即可；手动 attach 优先于迟到自动 ensure；v0.21 及更早历史保留。

## v0.21.0 — 2026-12-28（测验首页返回滚动复位 + 顶栏 sticky 防御；`package.json` / `APP_VERSION` = 0.21.0）

**结论先行**：离线 **512/512** 通过；用户澄清的是作答/结果页点击「返回测验首页」后顶部菜单消失，不是返回 DSH。根因：`ReviewView.onHome → resetToSetup → stage=setup → SetupView` 不调用 `exitLearn`/`selectPanel`（Learn shellbar 无条件渲染），但实际滚动在 DSH 外层容器/window，之前的 `.dsl-main.scrollTop` 复位未覆盖外层祖先/`scrollingElement`/`window`，且 `.dsl-shellbar` 非 sticky；返回较短测验首页时保留结果页滚动位置，顶栏看似消失。**本轮真实库只读、未写真实内容**：600 题 / 5 quizzes / 24 attempts / 12 wrong attempts / 460 ai_jobs / pending 0；今日 AI 1 次 / estimatedCost 0.001475；runtime probe 0.21.0。

### 已执行离线证据（2026-12-28 复跑，macOS，Node v24.22.3）

| 检查 | 命令 | 结果 |
|---|---|---|
| TypeScript | `node node_modules/typescript/bin/tsc --noEmit` | exit 0 |
| 全量测试 | `node --test "test/*.test.mjs"` | **512/512** 通过；fail 0 / cancelled 0 / skipped 0 / todo 0，约 24.9s |
| 构建 | `node scripts/build.mjs`（仓库临时副本） | exit 0；esbuild 成功生成 `index.js` / `tools.js` / `client.js`（KaTeX CSS 内嵌） |
| 静态门禁 | `node scripts/check.mjs` | `ok: 45`、`failures: []` |

- 512 项均为离线测试（fake AI / 协议回放 / SQLite / 客户端状态与契约，0 次真实 provider 调用）。新增 `test/client-viewport-scroll-reset.test.mjs`（3：`scrollPageTop` 与 `LearnFrame` effect 执行，main/outer/scrollingElement/window 全归零；shellbar sticky）并更新 `test/client-navigation-reset.test.mjs`（10）。

### 修复摘要

- `Quiz.scrollPageTop` 与 `LearnFrame` `useLayoutEffect` 现在复位 main + 向上所有 scrollable ancestors（`parentElement` chain，guard 64）+ `ownerDocument.scrollingElement` + `window.scrollTo({top:0,left:0,behavior:'auto'})`（try / typeof window，兼容 SSR）。
- SetupView / TakingView / ReviewView mount 都调用 `scrollPageTop`（3 处）→ 点击返回测验首页后归零所有滚动。
- `.dsl-shellbar` 增加 `position:sticky; top:0; z-index:var(--dsl-z-sticky)` 防御；移动 `.dsl-mobile-top` 原 sticky。
- 不改 DSH 源码；v0.20 的 native 非空会话/leading 入口仍在（用于真正的返回 DSH 路径），不是这次根因。

### 真实只读与边界

- 真实库只读：600 题 / 5 quizzes / 24 attempts / 12 wrong attempts / 460 ai_jobs / pending 0；今日 AI 1 次、estimatedCost 0.001475（新一天探针）；**本轮未写真实内容**。
- 边界：需刷新页面/必要时重启 DSH 看 UI；若仍复现才查根组件/宿主异常，但本次已覆盖实际滚动容器与 sticky 视觉保底；v0.20 及更早历史保留。

## v0.20.0 — 2026-12-28（导入内容硬删除相关作答/测验历史 + 顶栏/退出导航修复；`package.json` / `APP_VERSION` = 0.20.0）

**结论先行**：离线 **509/509** 通过；用户澄清“错题”是**题目本身错了**、不是用户答错，所以删除导入内容时硬删除关联 `attempts`/`quiz_items`，不再保留错题/作答历史（不可恢复，UI 二次确认）；受影响测验重算或删除。顶栏/退出导航修复：确认 DSH 原生 ConversationHeader 对空会话 `hideChrome=blank`，退出优先切换最新非 blank 会话、await `openSession` 后 `selectPanel(null)`，并仅保留 `conversation.header.leading` 常驻入口。**本轮未执行真实删除**：真实库 600 题 / 5 quizzes / 24 attempts / 12 wrong attempts / 460 ai_jobs / pending 0；runtime probe 0.20.0。

### 已执行离线证据（2026-12-28 复跑，macOS，Node v24.22.3）

| 检查 | 命令 | 结果 |
|---|---|---|
| TypeScript | `node node_modules/typescript/bin/tsc --noEmit` | exit 0 |
| 全量测试 | `node --test "test/*.test.mjs"` | **509/509** 通过；fail 0 / cancelled 0 / skipped 0 / todo 0，约 23.2s |
| 构建 | `node scripts/build.mjs`（仓库临时副本） | exit 0；esbuild 成功生成 `index.js` / `tools.js` / `client.js`（KaTeX CSS 内嵌） |
| 静态门禁 | `node scripts/check.mjs` | `ok: 45`、`failures: []` |

- 509 项均为离线测试（fake AI / 协议回放 / SQLite / 客户端状态与契约，0 次真实 provider 调用）。新增 `test/import-delete-history.test.mjs`（4）、`test/quiz-analyze-stale.test.mjs`（2）及更新 `test/client-navigation-reset.test.mjs`、deletion-store、import-state/repair/contract/security 等。
- 审查：后端 PASS 无 P0/P1；P2 分析在途 stale aiAnalysis 已修（analyze 记 revision/校验、删除后丢弃旧分析 `QUIZ_STALE`）；UI P1 已修（leading/旧 slots 重复、openSession await/fallback/selectPanel、过滤 sessions）；错误题 pending 不计数已修。

### 行为摘要

- `importContentBlockers` 移除 attempts/quiz_items 阻断；`canDeleteContent` 不再因做题/测验引用受阻（仅保留 running 任务、共享节点外部引用等真实 blocker）。`getImportDeleteImpact` 新增 `history {attempts, wrongAttempts, quizItems, quizzes}`；`wrongAttempts` 排除 pending/unanswered，仅定稿 score<0.5；messages 明确删除数量。
- `deleteOwnedImportContentTx` 硬删除归属题目（FK cascade attempts/quiz_items）；测验无剩余 item→删 quiz/report；active→清 draft_answers/draft_meta 中 deleted keys、total 剩余数；submitted/graded/analyzed→`rebuildQuizReport(invalidateAnalysis:true)` 重算 score/total/status/report；counts/historyCleaned 写 audit/warning；kids detach/edges/nodes/docs 清理保留；shared node blocker 仍阻断。UI 删除选项说明“同时删除相关作答/测验条目，错题不保留”并有 history note/blocker/禁用；record-only 仍可用。
- 顶栏：确认 DSH 原生 `hideChrome=blank` 隐藏 native 标题/tabs、不改 DSH 源码；`pickNonBlankExitSessionId` 优先最新 `blank===false` 并过滤当前 workspace/archived/subagent/side；`openNonBlankExitSession` async await `uiWorkspace.openSession` 成功后 `ctx.layout.selectPanel(null)`，失败/无目标 fallback；移除旧 `conversation.session.header.actions` 与 hero 注册，仅保留 `conversation.header.leading` 常驻「学习工作台」按钮（blank 也显示）；`LearnFrame` root onExit/exitLearn 同 helper。

### 真实只读快照与边界

- 真实库只读：600 题 / 5 quizzes / 24 attempts / 12 wrong attempts / 460 ai_jobs / pending 0；**本轮未删除任何真实导入、未写数据**。
- 只读 impact：高数批 `canDeleteContent=true`、`blockers=[]`、history attempts5/wrong5/quizItems5/quizzes1；政治经济学批 17/7/17/4；均未执行删除。
- 边界：`importContentBlockers` 仍可能因共享知识点外部引用阻止整批（当前两批次 nodes=0 无此 blocker）；删除有作答/测验引用的题会删除相关作答与错题，旧测验分数会重算/删除（不可恢复，UI 二次确认）；active quiz 会去除被删题目并清 draft；不保留错题历史（用户明确）；顶栏实际 UI 需刷新后验证（本轮未用 GUI）；DSH 原生 `hideChrome` 行为仍由 DSH 决定；v0.19 及更早历史保留。

## v0.19.0 — 2026-12-28（导入时可选 AI 相似题 + 多选显示按选项顺序；`package.json` / `APP_VERSION` = 0.19.0）

**结论先行**：离线 **496/496** 通过；导入预览 footer 可取消 AI 相似题（默认勾选；false 时 `perQuestion=0`、done 且不生成相似子题，分类/缺答补全照常）；多选答案按选项声明顺序显示（BAC → ABC），判分不变、历史 attempt 显示层归一。**本轮未写真实数据、未提交任何真实导入**：新一天 AI usedToday=0 / estimatedCost=0；真实库仍 600 题 / 4 quizzes / 19 attempts / 459 ai_jobs；runtime probe 0.19.0。

### 已执行离线证据（2026-12-28 复跑，macOS，Node v24.22.3）

| 检查 | 命令 | 结果 |
|---|---|---|
| TypeScript | `node node_modules/typescript/bin/tsc --noEmit` | exit 0 |
| 全量测试 | `node --test "test/*.test.mjs"` | **496/496** 通过；fail 0 / cancelled 0 / skipped 0 / todo 0，约 23.0s |
| 构建 | `node scripts/build.mjs`（仓库临时副本） | exit 0；esbuild 成功生成 `index.js` / `tools.js` / `client.js`（KaTeX CSS 内嵌） |
| 静态门禁 | `node scripts/check.mjs` | `ok: 45`、`failures: []` |

- 496 项均为离线测试（fake AI / 协议回放 / SQLite / 客户端状态与契约，0 次真实 provider 调用）。新增 `test/import-similar-choice.test.mjs`（3：false/per0/done/no similar child；默认 true=1、显式 false=0、非布尔 BAD_REQUEST）、`test/client-import-similar-option.test.mjs`（2：checkbox 文案/默认/提交时仅取消才传 flag/重置）并更新 `test/client-quiz-sheet-types.test.mjs`（BAC/lower/duplicate/unknown/custom option order + source wiring）。
- 独立 UI 审查 P1 已修：从其它入口打开预览重置 checkbox；无补全 toast 也显示未生成相似题。

### 行为摘要

- `imports.commit` `generateAiSimilar?: boolean` 默认 true → 内部 `similarPerQuestion=1`；false → 0；非布尔 `BAD_REQUEST`；shared/rpc + client api `commitImport` 第 5 参默认 true、仅 false 才传。Import 预览 footer checkbox「同时生成 AI 相似题」默认勾选、提交/控制中禁用；打开预览（含从解析恢复/查看结果/继续核对）与成功后重置 true；成功 toast 在 `enrichmentStarted` 与无补全两分支都标 `（未生成 AI 相似题）`。
- false 仅跳过 similar phase：分类/缺答案补全仍正常（enrichment done、`perQuestion`/`requested=0`）；手动补全 0–3 不变；默认 true 保持旧行为；旧数据/已有相似题不回溯。
- `orderChoiceKeys(keys, options)` 按选项 key 声明顺序（trim/大写/去重；未知末尾稳定 localeCompare；无声明 A/B… fallback）用于 `handleChoiceChange` 保存前和 `ChoiceAnswerView` 渲染（用户答案与正确答案共用）；历史 BAC 自动显示 ABC、无需数据迁移；判分逻辑不变。

### 真实只读 probe 与边界

- 新一天真实库：AI usedToday=0 / estimatedCost=0；未提交任何真实导入、未改历史答案/相似题；仍为 600 题 / 4 quizzes / 19 attempts / 459 ai_jobs（截至上次真实快照）；本轮未写真实数据；runtime probe 0.19.0（页面刷新后生效）。
- 边界：导入选项仅控制本次相似题，不影响分类/补答；AI 不可用/失败照旧失败；多选排序不改变判分；历史 attempt 展示修复但原始 stored click-order 不迁移（显示层归一）；v0.18 及更早历史保留。

## v0.18.0 — 2026-12-27（会话标签全局管理；`package.json` / `APP_VERSION` = 0.18.0）

**结论先行**：离线 **490/490** 通过；新增全局标签 usage / 重命名合并 / 删除（含未提交 import proposals/chunks 迁移），解决“会话标签无法删除、改会话标签内容不继承”。**本轮仅只读 probe，未写真实标签数据**：真实库 600 题 / 4 quizzes（usage 1+3，可能含用户新做）/ 19 attempts / 459 ai_jobs；activeTag=`数学`，tags=`[数学, 政治经济学]`；runtime probe version=0.18.0。

### 已执行离线证据（2026-12-27 复跑，macOS，Node v24.22.3）

| 检查 | 命令 | 结果 |
|---|---|---|
| TypeScript | `node node_modules/typescript/bin/tsc --noEmit` | exit 0 |
| 全量测试 | `node --test "test/*.test.mjs"` | **490/490** 通过；fail 0 / cancelled 0 / skipped 0 / todo 0，约 29.7s |
| 构建 | `node scripts/build.mjs`（仓库临时副本） | exit 0；esbuild 成功生成 `index.js` / `tools.js` / `client.js`（KaTeX CSS 内嵌） |
| 静态门禁 | `node scripts/check.mjs` | `ok: 45`、`failures: []` |

- 490 项均为离线测试（fake AI / 协议回放 / SQLite / 客户端状态与契约，0 次真实 provider 调用）。新增 `test/tag-management.test.mjs`（2：当前 space usage、rename/merge/delete、审计、跨 space 隔离、未提交 import proposals/documentPlan/nodes/import_chunks.analysis 迁移防止旧标签复活）与 `test/client-tag-management.test.mjs`（14：usage 文案、空/同名校验、合并提示、删除二次确认、忙碌锁/ESC/关闭、刷新时序、activeTag 切换、新会话继承/失败 toast、同步 ref lock、无额度耦合）。
- 后端复审 P1（未提交 import proposal/chunk 旧标签复活）已修并测试；UI 复审 P1（busy 关闭 / 保存竞态 / 新会话静默失败 / 文案）已修。

### 真实只读 probe（2026-12-27，未写入）

- 真实库：user_version=12、integrity ok；600 题 / 4 quizzes / 19 attempts / 459 ai_jobs；本轮未改真实数据。
- activeTag=`数学`，tags=`[数学, 政治经济学]`；usage 只读核对：数学 1 session / 114 questions / 1 doc / 10 nodes / 1 quiz；政治经济学 1 / 454 / 1 / 5 / 3 quizzes。
- 方案 A 语义：标签是当前学习区全局范围；`tagSession` 只改会话成员、不迁移内容；内容改名/删除走全局「管理标签」；删除解除关联但保留内容；仅当前 space，标签归属按内容 tags / quiz config 而非 sessionId 所有权。
- 安装：v0.18.0 已安装（plugin manager 显示 restart-required，但 runtime probe version = 0.18.0）；页面刷新后生效。

### 安装与边界

- 会话标签 Modal 的「管理标签」→ `TagManagerModal` 显示 `N 会话 · N 题 · N 资料 · N 知识点 · N 测验`；重命名/删除均有校验、loading/error/retry/防重、busy 禁止关闭/返回/ESC，成功后 `refreshSpaces` + reload 草稿/usage。
- chip × 只“从该会话移出”；保存会话标签时若 activeTag 被移除则自动切到新标签/清空；新会话继承最新 activeTag；`saveSessionTags` ref lock + 保存中禁用输入/加标签/建议/保存；新会话 tagSession 失败 toast。
- 边界：本次未改变真实标签数据；v0.17 及更早历史保留。

## v0.17.0 — 2026-12-27（测验题型顺序与答题卡分组；`package.json` / `APP_VERSION` = 0.17.0）

**结论先行**：离线 **474/474** 通过；仅代码/构建/runtime 加载（`app.bootstrap` 0.17.0），**真实库本轮未写入**（约 600 题 / 3 测验 / 14 attempts / 456 jobs；pending 0 / missing 0 / conflict 0；`ai.budget` 仍 usedToday 456 / estimatedCost 1.446095）。新创建测验按题型顺序；旧/进行中测验不改顺序。

### 已执行离线证据（2026-12-27 复跑，macOS，Node v24.22.3）

| 检查 | 命令 | 结果 |
|---|---|---|
| TypeScript | `node node_modules/typescript/bin/tsc --noEmit` | exit 0 |
| 全量测试 | `node --test "test/*.test.mjs"` | **474/474** 通过；fail 0 / cancelled 0 / skipped 0 / todo 0，约 31.1s |
| 构建 | `node scripts/build.mjs`（仓库临时副本） | exit 0；esbuild 成功生成 `index.js` / `tools.js` / `client.js`（KaTeX CSS 内嵌） |
| 静态门禁 | `node scripts/check.mjs` | `ok: 45`、`failures: []` |

- 新增 `test/quiz-type-order.test.mjs`（4）：canonical order（所有采样路径）、`typeCounts`、`wrongFirst` 组内优先、显式 `questionIds` 组内原顺序、旧 quiz `quiz_items.position` 不改；新增 `test/client-quiz-sheet-types.test.mjs`（3）：分组/标签/aria/section 源码契约；更新 `test/v013-backend.test.mjs` 旧“wrong multiple globally first”断言为“single type first, wrong multiple inside multiple group”。
- 474 项均为离线测试（fake AI / 协议回放 / SQLite / 客户端状态与契约，0 次真实 provider 调用）。独立 UI 审查 PASS；P1（桌面长答题卡内部滚动已修、旧题序测试已补）已修；共享常量 host/client 双份维护为低风险，已由双份测试保持一致。

### 行为与边界

- `store.ts` 新增稳定 `sortQuizQuestionsByType`：`single → multiple → true_false → fill → numeric → short → calculation → essay`（未知题型末尾、保持组内相对顺序）；`selectQuizQuestions` 所有路径（普通随机、`wrongFirst`、`typeCounts`）最终稳定排序；`wrongFirst` 仅在相同题型组内优先；`typeCounts` 配额/数量不变；`createQuiz` 显式 `questionIds`（含 AI 变体补足）也按题型稳定排序。
- 旧测验/历史 `getQuiz` 仍按 `quiz_items.position` 原序，不迁移、不重排；仅新创建测验按题型顺序。
- 新 `src/client/pages/quiz-sheet.ts`（`groupQuestionsByType` / `QUIZ_TYPE_LABEL` / `QUIZ_TYPE_ORDER`）：按题型分组、保留全局 index、只显示有题型的组；桌面+移动答题卡组头显示题型名 + `N 题 · 已答 x / 未答 y`；题号按钮保持全局题号与 `is-current`/已答/标记状态，`aria-label` 含题型；桌面 `.dsl-quiz-sheet-card` 增加 `max-height` / `overflow-y:auto`（60 题 / 8 题型底部可达）；移动端保留横向滚动并增加分组间距。
- 已知：进行中/历史测验不改顺序；题目主区仍显示当前题 Badge + 全局第 N 题；题型顺序固定、缺类自动跳过；host/client 常量双份维护（双份测试保持一致）。
- 当前状态：runtime version 0.17.0（`app.bootstrap`）；本轮无真实库写入；v0.16 `application:"applied"` 与旧版本历史保留；页面刷新后生效。

## v0.16.0 — 2026-12-27（原文修复 + 取消每日 AI 次数上限 + 真实 AI 花费估算；`package.json` / `APP_VERSION` = 0.16.0）

**结论先行**：离线 **467/467** 通过；真实库 v12，**本轮多次运行 `imports.repairSource` 并写入真实数据（非只读）**：最新批 241 题全部 active（material 207 / ai_verified 32 / ai_adjudicated 1 / manual 1），全局 missing 0 / ai_conflict 0 / needs_review 0；enrichment `done`、answers 54/54/0/0。每日次数上限已移除；AI 花费为人民币估算（当前 usedToday 456 / estimatedCost 1.446095，**估算非账单**）。

### 已执行离线证据（2026-12-27 复跑，macOS，Node v24.22.3）

| 检查 | 命令 | 结果 |
|---|---|---|
| TypeScript | `node node_modules/typescript/bin/tsc --noEmit` | exit 0 |
| 全量测试 | `node --test "test/*.test.mjs"` | **467/467** 通过；fail 0 / cancelled 0 / skipped 0 / todo 0，约 37.9s |
| 构建 | `node scripts/build.mjs`（仓库临时副本） | exit 0；esbuild 成功生成 `index.js` / `tools.js` / `client.js`（KaTeX CSS 内嵌） |
| 静态门禁 | `node scripts/check.mjs` | `ok: 45`、`failures: []` |

- 467 项均为离线测试（fake AI / 协议回放 / SQLite / 客户端状态与契约，**0 次真实 provider 调用**）。新增 `test/ai-pricing.test.mjs`（3）、`test/client-import-repair.test.mjs`（4）、`test/import-source-repair-bundle.test.mjs`（2）、`test/import-source-repair.test.mjs`（11）及回归。
- 覆盖：价格峰谷/模型/缓存价/未知回退、budget info 新字段、source repair（自包含 docx zip / pdf / txt / md、题号/选项 A–H/答案标签、多小问拆分、明确截断标记不误伤）、`imports.repairSource`/提交前自动修复、幂等/`answerTargetIds`/`answers.total`、UI 修复按钮/toast/刷新/无额度文案等。
- 独立审查：后端 P1（宽泛“截断”误伤）/ P2（模型版本后缀价格）已修；UI P1（旧限额文案 / 修复与 enrichment 竞态 / 刷新时序 / 预算标题重复）已修；测试复核 PASS（低风险：`dailyAiLimit=0` 对 autoConfirm/explain/import enrich 无直测，docx 跨页主测试是 txt fixture；真实修复已验证）。

### 真实运行（2026-12-27，真实修复写入，非只读）

- 备份：`/tmp/dslearn-v016-pre-repair-20261227-215616.sqlite`。
- 根因：page 窗口切在题目中间（例：第 7 页 q2 只有 A/B；C/D 和答案 C 在下一页开头被丢）→ AI 对残题重解出现 missing/conflict；原文里答案其实完整。
- 真实 repair 多次：第一次 matched 69 / updated 39 / skipped 31 / remaining 2；解析增强后 matched 26 / updated 26 / remaining 0；统计修复后 matched 24 / updated 24（true_false options 反复问题）；最终幂等 matched 0 / updated 0 / skipped 0 / remaining 0。
- 最终最新批 241 题全部 active：`material` 207 / `ai_verified` 32 / `ai_adjudicated` 1 / `manual` 1；全局 questions 600 / quizzes 3 / attempts 14 / ai_jobs 456 / pending 0 / missing 0 / conflict 0；enrichment `done`、answers 54/54/0/0、classification 241、similar created 217 / duplicates 11；历史 7 missing + 2 conflict 已恢复。例子：`q_2f3e6797` 从 A/B 恢复 A–D + 答案 C；`q_d312` 从截断恢复完整题干；`q_1e7f…` 用 `课本要点答案` 修复。
- 真实库只读核对：answer_source `material` 219 / `ai_verified` 73 / `ai_adjudicated` 15 / `manual` 5 / `ai_generated` 288（共 600 题）；ai_jobs done 429 / failed 27（总 456），今日 456；旧 settings 仍有 `dailyAiLimit=500` 字段但不再阻断、Settings 不再显示/保存。`ai.budget` 快照：usedToday 456、estimatedCost 1.446095、input 521085 / output 229947 / cacheRead 261120 / cacheWrite 0 / total 1012152、resetAt 2026-12-27T16:00:00Z。
- 边界：纯图片/无文本扫描件不保证 source repair（仍回退既有 AI 路径）；真实修复已验证但未覆盖所有扫描排版；取消每日次数上限不等于免费；价格是估算、以服务商账单为准；v0.12/v0.14 的预算阻断描述为历史。

### 安装与当前状态

- v0.16.0 已构建并重载插件：`application:"applied"`，version 0.16.0；profile `node_modules/dsh-ds-learn` 指向当前仓库；`list_plugins` 中 `include:ds-learn` 与 `include:preset-ds-learn-tutor` 均 `enabled=true / fiberPhase=active`；页面刷新后生效。
- 当前版本为 v0.16.0；v0.15 及更早章节保留为历史记录。

## v0.15.0 — 2026-12-27（详细解析 + 错题知识点自动归类 + Q5 数据修正；`package.json` / `APP_VERSION` = 0.15.0）

**结论先行**：离线 **445/445** 通过；真实库已迁至 v12，并执行了真实 AI 详细解析/错题知识点归类与 Q5 数据修正/改判（**有真实调用与写入，非只读**）。Q5 已修正为 `3/2` 并重判 score 0，该测验 report 0/5（correctCount 0 / wrongCount 5 / accuracy 0 / graded，旧 `aiAnalysis` 已清空）；最终 142 题全部 active，旧 Q5 矛盾解析缓存保留但不用于当前 target。v0.15.0 已安装（`application:"applied"`，version 0.15.0），页面刷新后生效。

### 已执行离线证据（2026-12-27 复跑，macOS，Node v24.22.3）

| 检查 | 命令 | 结果 |
|---|---|---|
| TypeScript | `node node_modules/typescript/bin/tsc --noEmit` | exit 0 |
| 全量测试 | `node --test "test/*.test.mjs"` | **445/445** 通过；fail 0 / cancelled 0 / skipped 0 / todo 0，约 27.9s |
| 构建 | `node scripts/build.mjs`（仓库临时副本） | exit 0；esbuild 成功生成 `index.js` / `tools.js` / `client.js`（KaTeX CSS 内嵌） |
| 静态门禁 | `node scripts/check.mjs` | `ok: 45`、`failures: []` |

- 445 项均为离线测试（fake AI / 协议回放 / SQLite / 客户端状态与契约，**0 次真实 provider 调用**）。新增 `test/ai-explanation-knowledge.test.mjs`（5）、`test/client-explanation-modal.test.mjs`（15）、`test/client-navigation-reset.test.mjs`（5）、`test/v015-explain-knowledge.test.mjs`（13）及回归。
- 覆盖：导航/滚动复位、ExplanationDoc 结构/矛盾/不可解/坏 JSON、缓存命中补齐入库且 `needs_review`/`contradicts` 不自动入库、失败不缓存/并发单飞、错题知识点 worker（CAS/单飞/stale running/改判正确不写入/缓存 ready 不入库）、`questions.backfillWrongKnowledge`、Q5 类改判/报告重建等。
- 独立审查：provider PASS、migration PASS、UI 3 P1 已修、后端 P1（改判正确 running 仍入库）+ P2 已修、测试复核 2 中风险（缓存命中不补链、needs_review 自动入库）已修；全量 445。

### 真实运行（2026-12-27，真实 AI 调用与写入，非只读）

- 备份：`/tmp/dslearn-v015-pre-20261227-205928.sqlite`（迁移前）、`/tmp/dslearn-v015-pre-q5fix-20261227-210541.sqlite`（改 Q5 前）。
- v12 迁移后及修正后：142 题 / 1 quiz / 5 attempts / 1 quiz_report / 10 nodes / 10 question_nodes / 5 `question_knowledge_runs`（全部 applied）/ 3 explanation_docs（2 ready + 1 needs_review 旧 Q5 `contradicts` 缓存；`is_active` 按 hash）/ 122 ai_jobs。
- 错题归类：backfill 4 道错题 → 4 runs applied / 4 nodes / 4 links；Q5 改判自动归类后共 5 错题已归类；nodes 全部 kind concept / status confirmed / tags ["数学"] / `ai_generated=1`；Q1 3 links、Q5 4 links、其余各 1；报告 `byKnowledge` 当前 5 行基于快照主点。
- 详细解析真实：Q1 4 steps / 5 formulas / 2 verifications / 5 mistakes / `answerCheck=agrees` / `state=ready`；再次 get/generate `cached=true`、0s、AI job 不增加；Q5 修正后 6 steps / 3 formulas / 3 mistakes / `agrees` / `ready`；前面 2 次失败是未加 JSON 转义提示所致，保留 failed logs；旧 Q5 `contradicts` 缓存保留历史哈希但当前 target 不用。
- Q5 修正：真实 Q5 `q_fe380917…` 原 answer/rubric/answerText=0 错误，学生填 0 被误判对；经 RPC 修正 answer/rubric=`3/2`、answerText=`$\frac{3}{2}$`、`answerSource=manual`；同步该测验 `quiz_items` 快照；`quizzes.regrade` 该题 score 0；当前该测验 report `score=0,total=5,accuracy=0,correctCount=0,wrongCount=5,unansweredCount=0`、`status=graded`，旧 `aiAnalysis` 已清空。
- 真实库只读核对（最终）：142 题全部 active；原题 answer_source `ai_verified` 41 / `ai_adjudicated` 14 / `material` 12 / `manual` 4（AI 子题 71 `ai_generated`）；`question.explain` 3 done / 2 failed、`question.knowledge_classify` 5 done；ai_jobs 总 122、今日 122/500、running 0。

### 安装与边界

- v0.15.0 已构建并通过 `plugin_manager` `remove_bundle` + `install_bundle` 安装：`application:"applied"`，version 0.15.0；profile `node_modules/dsh-ds-learn` 指向当前仓库；`list_plugins` 中 `include:ds-learn` 与 `include:preset-ds-learn-tutor` 均 `enabled=true / fiberPhase=active`；页面刷新后生效。
- DSH 原生顶栏 blank 会话 `hideChrome` 仍由 DSH 决定；解析生成失败/修复需额外调用、失败不缓存；旧 Q5 contradict 缓存保留历史哈希但当前 target 不用；Q5 历史解释缓存（旧 hash）不是当前展示；旧 `aiAnalysis` 因改判清空需重新分析；详细解析的高置信知识点也会入库（Q1/Q5 多节点），与 auto-classify 单主点不同；真实 Q5 修正/改判是真实操作（非只读）。
- v0.14 及更早历史边界保留（如真实模型批改/分析质量未普遍验证、backup 无恢复、autoCapture 遗留字段等）；v0.14 章节里“仍余 1 个 ai_conflict”是当时时点记录，本 v0.15.0 只读快照已无 `needs_review` 题（原题 answer_source 见上）。

## v0.14.0 — 2026-12-27（待确认 AI 一键自动确认；`package.json` / `APP_VERSION` = 0.14.0）

**结论先行**：离线 **407/407** 通过；**真实库已执行 AI 自动确认并写入真实数据**（有真实 AI 调用，不是只读）：28 个待确认经第 1 次自动确认（14 确认 / 9 裁决 / 5 失败 / 5 剩余）与第 2 次对剩余 5 的重试（4 裁决 / 1 剩余 / 0 失败）后，仍余 **1** 个 `ai_conflict`（`q_af5cda52…`）保留 draft 待人工复核。**没有把所有待确认强行清零**。版本/迁移无变化（仍 v11）。

### 已执行离线证据（2026-12-27 复跑，macOS，Node v24.22.3）

| 检查 | 命令 | 结果 |
|---|---|---|
| TypeScript | `node node_modules/typescript/bin/tsc --noEmit` | exit 0 |
| 全量测试 | `node --test "test/*.test.mjs"` | **407/407** 通过；fail 0 / cancelled 0 / skipped 0 / todo 0，约 25.6s |
| 构建 | `node scripts/build.mjs`（仓库临时副本） | exit 0；esbuild 成功生成 `index.js` / `tools.js` / `client.js`（KaTeX CSS 内嵌） |
| 静态门禁 | `node scripts/check.mjs` | `ok: 45`、`failures: []` |

- 新增离线测试：`test/ai-conflict-review.test.mjs`（4）、`test/client-bank-auto-confirm.test.mjs`（11）、`test/v014-auto-confirm.test.mjs`（9）及 `test/service-enrichment.test.mjs` 主观题 confidence 阈值回归。
- 覆盖：Bank 入口/计数不受筛选影响、两段弹窗与默认开启冲突复核、执行期锁/失败刷新/结果警告、阶段 A 免 AI 批量确认、阶段 B `reviewConflictingAnswers`（独立解题/严格校验/低置信与失败保留）、`ai_adjudicated`、后续主观题 confidence>=0.85 直接 active、enrichment 统计与状态收敛、并发互斥（同参数共享、不同参数 `AUTO_CONFIRM_BUSY`、与 `imports.enrich`/`imports.retryConflicts` 互斥）。
- 独立后端/测试审查通过；UI 审查无 P0/P1；后端 P1 `includeConflicts` 并发已修并测试；版本/迁移无变化（仍 v11）。

### 真实运行（2026-12-27，真实 AI 调用与真实写入，非只读）

- 运行前 28 个 `needs_review` = 14 个 `ai_verified` 计算题 + 14 个 `ai_conflict`。操作前本机 SQLite 备份：`/tmp/dslearn-v014-pre-autoconfirm-20261227-195831.sqlite`。
- 第 1 次 `questions.autoConfirm`：scanned 28、confirmed 14、adjudicated 9、remaining 5、failed 5（一批 5 题模型输出不可解析 JSON，旧 draft 保留）。
- 第 2 次对剩余 5 重试：adjudicated 4、remaining 1、failed 0。
- 最终真实库只读核对：142 题；`active` 来源 `ai_adjudicated` 13、`ai_verified` 41、`material` 13、`manual` 3、`ai_generated` 71；`needs_review` 仅 `ai_conflict` 1（`q_af5cda52-10a9-460c-9aa8-7b9f8ba9df98`，有 `answerDraft`，未强行确认）。enrichment 收敛为 `partial` / `retryable`（answers total55 / filled54 / conflicts1 / unresolved0）。
- AI jobs 105（done 85 / failed 20 / running 0），今日 105/500；`question.conflict_review` 4（3 done / 1 failed）、`question.auto_confirm` audit 3、`question.conflict.adjudicate` audit 13；仍无 quizzes / attempts。

### 安装与边界

- v0.14.0 已构建并通过 `plugin_manager` `remove_bundle` + `install_bundle` 安装：`application:"applied"`，version 0.14.0；profile `node_modules/dsh-ds-learn` 指向当前仓库；`list_plugins` 中 `include:ds-learn` 与 `include:preset-ds-learn-tutor` 均 `enabled=true / fiberPhase=active`；当前运行实例已加载新 host；页面刷新后生效。
- 最后 1 道真实冲突仍需人工复核（可采用候选/手动编辑/后续再试）；AI 裁决可能失败，失败批保留原状/旧 draft；AI 复核不自动 repair JSON（失败需重试）；真实模型质量只在这 28 题上实际跑过，不等于普遍准确率保证。
- v0.13 的其他边界保留（真实模型批改/分析质量未验证、客观题无 errorTags、backup 无恢复、页面索引编辑后仍保守保留 indexOnly/前缀、`callsUsed` 可为逻辑计数、旧 settings autoCapture 字段遗留、`sessions.organize` 需显式 text/无 UI 按钮等）。

## v0.13.0 — 2026-12-27（全模块稳定 + 测验来源选择；`package.json` / `APP_VERSION` = 0.13.0）

**结论先行**：离线 **382/382** 通过；真实 v10→v11 迁移副本无损、真实 142 题快照副本的 fake AI 验证通过；**没有真实调用模型做测验组卷或判分**，真实库仍无 quizzes/attempts，真实模型批改/分析质量未验证。真实库只读核对：`user_version=11`、integrity ok、142 题 / 71 相似 / 17 冲突 / 1 资料 / quizzes 0 / attempts 0 / jobs 101。v0.13.0 已安装（`application:"applied"`，version 0.13.0；两个 include 均 `enabled=true / fiberPhase=active`），页面刷新后生效。

### 已执行离线证据（2026-12-27 复跑，macOS，Node v24.22.3）

| 检查 | 命令 | 结果 |
|---|---|---|
| TypeScript | `node node_modules/typescript/bin/tsc --noEmit` | exit 0 |
| 全量测试 | `node --test "test/*.test.mjs"` | **382/382** 通过；fail 0 / cancelled 0 / skipped 0 / todo 0，约 21.6s |
| 构建 | `node scripts/build.mjs`（仓库临时副本） | exit 0；esbuild 成功生成 `index.js` / `tools.js` / `client.js`（KaTeX CSS 内嵌） |
| 静态门禁 | `node scripts/check.mjs` | `ok: 45`、`failures: []` |

- 382 项均为离线测试（fake AI / 协议回放 / SQLite / 客户端状态与契约，**0 次真实 provider 调用**）。新增 `test/v013-backend.test.mjs`（11）、`test/v013-batch2.test.mjs`（11）、`test/v013-today-report.test.mjs`（14）、`test/v013-tutor-tools.test.mjs`（10）、`test/v013-knowledge-handout.test.mjs`（9）、`test/ai-quiz-variants.test.mjs`（5）、`test/client-conflict-answer.test.mjs`（8）、`test/client-graph-edge-actions.test.mjs`（7）、`test/client-knowledge-edit.test.mjs`（9）、`test/client-quiz-state.test.mjs`（22）、`test/client-settings-ui.test.mjs`（6）、`test/session-organizer.test.mjs`（6）及 import-state / deletion / enrichment / store 回归。
- 覆盖：测验 `questionOrigin`（original/ai/mixed、strict quota、原题模式禁 AI 补题、冲突/missing 排除、空答不建 Attempt）、冲突人工采用/旧假确认拦截/retryConflicts、AI 变式严格过滤与去重、判分/分析部分成功/改判/延迟恢复/sweeper、工具与知识库/讲义/备份、Today/Reports 口径、pending 边与自动整理等。

### 真实库只读与副本验证

- 真实库只读：`user_version=11`、`integrity_check=ok`、`foreign_key_check=0` 行；142 题（71 相似子题）、17 个 ai_conflict、1 份资料、**quizzes 0 / attempts 0**、ai_jobs 101。本次未写入测验/作答，也未真实调用模型做测验组卷/判分。
- 真实 v10→v11 迁移副本：旧 19 张表旧列逐行一致，v11 加 `quizzes.draft_meta`；无损。
- 真实 142 题快照副本（fake AI）：count-only 5 basic 成功、三种来源（original/ai/mixed）、冲突/missing 选中 0、空答 attempts 0 / unanswered 4。
- 独立审查：backend PASS（P2 version / 知识索引 / 审计事务已补）、quiz-gen PASS、ui-review 无 P0/P1（后续已补节点范围清除 / 可用题量 / 上传等待 / 改判 stale / reject 文案）、test PASS、migration PASS。

### 安装与状态

- v0.13.0 已构建并通过 `plugin_manager` `remove_bundle` + `install_bundle` 安装：`application:"applied"`，version 0.13.0；profile `node_modules/dsh-ds-learn` 指向当前仓库；`list_plugins` 中 `include:ds-learn` 与 `include:preset-ds-learn-tutor` 均 `enabled=true / fiberPhase=active`；当前运行实例已加载新 host；页面刷新后生效。

### 残余边界

- 真实模型批改/分析质量未真实验证；真实库仍无 quizzes/attempts。
- 客观题无 errorTags（不伪造）；讲义顺序重复生成仍可新建（并发单飞已做）；backup 无恢复（UI 明示）；页面索引正文编辑后仍保守保留 indexOnly/前缀；`callsUsed` 可为逻辑计数。
- 旧 settings autoCapture 字段遗留但 UI 已移除；`sessions.organize` 无历史正文读取须显式传 text、无 UI 按钮。
- v0.12 的 17 个 `ai_conflict` 仍需人工复核；v0.13.0 新增采用候选流程，不等同于自动清零。

## v0.12.0 — 2026-12-27（提交后 AI 补全与来源修复；`package.json` / `APP_VERSION` = 0.12.0）

**结论先行**：离线 264/264 通过；真实 AI 补全已实际发生并达到 `state=done`；仍保留 17 个 `ai_conflict`（有 `answerDraft`、`needs_review`、无答案、不自动判分），**不是“全部答案已生成”**。v0.12.0 已安装（`application:"applied"`，version 0.12.0），页面刷新后生效。

### 已执行离线证据（2026-12-27 复跑，macOS，Node v24.22.3）

| 检查 | 命令 | 结果 |
|---|---|---|
| TypeScript | `node node_modules/typescript/bin/tsc --noEmit` | exit 0 |
| 全量测试 | `node --test "test/*.test.mjs"` | **264/264** 通过；fail 0 / cancelled 0 / skipped 0 / todo 0，约 14.9s |
| 构建 | `node scripts/build.mjs`（仓库临时副本） | exit 0；esbuild 成功生成 `index.js` / `tools.js` / `client.js`（KaTeX CSS 内嵌） |
| 静态门禁 | `node scripts/check.mjs` | `ok: 45`、`failures: []` |

- 264 项均为离线测试（fake AI / 协议回放 / SQLite / 客户端状态与契约，**0 次真实 provider 调用**）。新增 `test/ai-enrichment.test.mjs`（13）、`test/enrichment-store.test.mjs`（5）、`test/service-enrichment.test.mjs`（22）、`test/client-question-origin.test.mjs`（4）及 import-state / deletion / store 回归；覆盖 v10 来源回填、commit 后自动启动与手动补跑、三阶段、CAS、归档不复活、预算/`AI_UNAVAILABLE`、partial 累计重算、重启恢复、UI 状态/按钮/轮询等。
- v9→v10 真实副本迁移演练无损：71 原题来源修正、AI/manual fixture 保持、ledger 不变。独立 backend / provider / UI / test 审查均 PASS；剩余非阻塞 minor：新补全方法不自动 repair 坏 JSON（需重跑）、`callsUsed` 不统计内部 repair/仅逻辑调用、17 个冲突需人工复核。

### 真实运行（2026-12-27，真实库只读核对，真实 provider 调用已发生）

- 真实库：`user_version=10`、`integrity_check=ok`、`foreign_key_check=0` 行；真实批 `imp_c33da686-3d06-47f6-97dc-fcb700ced537`（71 原题）提交后触发 AI 补全。
- 第 1 轮自动：classification 61/71 更新（10 题分类因模型返回不可解析 JSON 失败）；answers 40 filled / 17 conflicts / 1 unresolved；similar 70/71；state=`partial`（error 记 `AI_FAILED` 解析）。
- 第 2 轮手动补跑：classification 10/10、answers 1/1、similar 1/1；state=`done`；无运行中 AI job。
- 最终真实库：总题 142 = 71 原题 + 71 AI 相似子题；原题全部 `ai_generated=0`、`subject` 71/71、`explanation` 71/71（classification 更新 71）；原题答案来源 `material` 13 / `ai_verified` 41 / `ai_conflict` 17 / `missing` 0；71 道子题均有 `answerText`/`explanation`/`subject`/`parentQuestionId` 且 parent 存在；71/71 原题各有 1 个 AI 相似子题。**17 个 `ai_conflict` 仍无答案（有 `answerDraft`、`status=needs_review`、不自动判分），需人工复核/后续处理。**
- AI jobs：总 101（补全前 42），最终 done 82 / failed 19 / running 0；`dailyAiLimit=500`、today jobs 101；新补全 jobs 均有 `batch_id`；修复后统计重算为 classification total71 updated71、answers total58 filled41 conflicts17 unresolved0、similar requested71 created71。
- 以上只读核对基于当前真实库；本次未对真实库执行任何写操作/删除。

### 安装与兼容

- v0.12.0 已通过 `plugin_manager` `remove_bundle` + `install_bundle` 安装：`application:"applied"`，version 0.12.0；profile `node_modules/dsh-ds-learn` 指向当前仓库；`list_plugins` 中 `include:ds-learn` 与 `include:preset-ds-learn-tutor` 均 `enabled=true / fiberPhase=active`；当前运行实例已加载新 host；页面刷新后生效。
- v0.11 删除/归档保持兼容：AI 补全运行中撤销/删除被 `IMPORT_BUSY` 阻止，完成后正常；新 enrich jobs 带 `batchId`/`runId`，删除记录时同样隐藏/脱敏；AI jobs 保留每日额度计数。
- 边界：17 个 `ai_conflict` 需人工复核；classification 坏 JSON 不自动 repair；`callsUsed` 不含内部 repair/仅逻辑调用（真实额度以 `ai_jobs` 为准）；旧 AI 任务、弱引用清理、文件清理失败不回滚/无单独重试入口等 v0.11 边界沿用 v0.11.0 段。

## v0.11.0 — 2026-12-27（导入内容/导入记录可删除性全面补完；`package.json` / `APP_VERSION` = 0.11.0）

**结论先行**：v0.11.0 离线与副本演练通过；**真实用户库只完成 v9 迁移与只读核对，未执行任何真实删除**。v0.11.0 已安装（`application:"applied"`，version 0.11.0；两个 include 均 `enabled=true / fiberPhase=active`），页面刷新后生效。

### 已执行离线证据（2026-12-27 复跑，macOS，Node v24.22.3）

| 检查 | 命令 | 结果 |
|---|---|---|
| TypeScript | `node node_modules/typescript/bin/tsc --noEmit` | exit 0 |
| 全量测试 | `node --test "test/*.test.mjs"` | **209/209** 通过；fail 0 / cancelled 0 / skipped 0 / todo 0，约 22.1s |
| 构建 | `node scripts/build.mjs`（仓库临时副本） | exit 0；esbuild 成功生成 `index.js` / `tools.js` / `client.js`（KaTeX CSS 内嵌） |
| 静态门禁 | `node scripts/check.mjs` | `ok: 45`、`failures: []` |

- 209 项均为离线测试（fake AI / 协议回放 / SQLite / 客户端状态与契约，**0 次真实 provider 调用**）。新增 `test/deletion-store.test.mjs`、`test/service-deletion.test.mjs`、`test/client-deletion-content.test.mjs`、`test/client-graph-deletion.test.mjs` 及导入页状态/迁移回归；其中 `test/math-normalization.test.mjs` 14 项。
- 新增覆盖：v9 归属回填、隐式 concept 节点入账、`liveCounts`、committed 仅删记录/同时删内容、blockers 整批零删除、undone 残留清理、AI job 隐藏脱敏且额度不变、文件安全清理（symlink/非目录/缺失）、题目/资料/节点/关系删除影响与审计、UI 确认状态与 tombstone。

### 真实库只读核对（未执行任何真实删除）

- 只读打开 `~/.dsh/ds-learn/desktop/learn.sqlite`：`user_version=9`；`PRAGMA integrity_check=ok`；`foreign_key_check` 0 行；`import_batch_items` **159 行**；`ai_jobs` **36 条**（33 条有 `batch_id`、3 条 legacy `import.*` 无 `batch_id`：2 done + 1 failed）；`import_batches=6`、`import_chunks=18`、`nodes=5` 仍在（未删除任何批次/内容）。
- 未在真实库执行 `imports.delete` / `questions.delete` / `knowledge.delete` / `graph.deleteNode` / `graph.deleteEdge`；用户数据没有被清理。

### 副本演练（真实库副本，不是真实库）

- v8→v9：旧表行数与哈希无损、`FK check=0`、`import_batch_items` 回填 159。
- 删除 `undone` 批次 `ea92…`：清掉 3 个残留节点；`99f1…` 仍有 2 个残留节点。
- 删除 `preview_ready` 批次 `imp_9714…` 的导入记录（仅删记录）：隐藏 6 条 AI jobs、清 6 chunks，不删题库/其他批次；`countAiJobsToday` 保持 36；清掉该批文件目录而其他目录保留。
- 以上均为数据库副本演练结果，不能写成已经在真实库删除。

### 功能与边界摘要

- DB v9 新增 `import_batch_items` 归属账本与 `ai_jobs.hidden_at`；回填来自 `knowledge_docs.import_batch_id`、题目/节点 `source.batchId`、`audit import.commit` 的 created 清单；修复 `createQuestion → resolveKnowledgeNodes` 隐式新建 concept 节点漏入 created；`commitImport` 记录本批全部 created；`ImportBatch.liveCounts` 与历史 `counts` 分离。
- `imports.deleteImpact` / `imports.delete`：终态可删，active/paused/handle → `IMPORT_BUSY`；`committed` 可仅删记录（保留内容）或同时删内容（引用预检）；`undone` 强制清理残留；blockers（attempts、quiz_items、外部题关联、外部子节点、外部边）时内容整批零删除；AI jobs 保留计数、隐藏脱敏；只清安全 `dataDir/imports/<batchId>`，失败/跳过返回 warnings + `import.file_cleanup` 审计、不回滚 DB，无单独重试入口。
- 单条删除：题目（attempts/quiz_items 阻断，子变题 `parent_question_id` 置 NULL 保留，Bank「已归档」可恢复）；资料（展示分块/answerRefs，不影响题/树/作答，仅清可确定答案出处引用/evidence）；知识树节点（展示题关联/边/子节点上移/quizRefs，清 `quiz_items.knowledge_node_ids` 与 `quiz_reports.byKnowledge`/`masteryDelta`，保留作答）与关系（UI 入口、影响模态、审计）。
- UI：Import 删除按钮终态启用/active 禁用；删除 Modal 按 `removeContent` 模式显示文案、blockers/影响数/AI 额度提示；成功 tombstone 防轮询复活并更新 total/cursor；`warnings`/`clearedAnswerRefs` 持久提示；忙态/预览竞态修复；优先显示 `liveCounts` 并保留“导入时 …”历史 `counts`。Bank/Knowledge/Graph 正式确认 Modal、加载/失败/重试、旧响应丢弃、防重复；Knowledge 提交锁成功即释放。
- 已知边界：旧 AI 任务无 `batch_id` 的按唯一时间窗+文件名回填 27/30，剩余 3 条无法唯一归属，保留为全局任务记录（仍计额度，删除旧批次不会隐藏它们）；旧 `answerRef` 等弱引用只清可确定字段；文件清理失败不回滚 DB，有 warning + 审计但无单独重试入口；**真实删除尚未在真实用户库执行，只做了副本演练**。

## v0.10.1 — 2026-12-27（数学公式规范化与预览渲染修复；`package.json` / `APP_VERSION` = 0.10.1）

**结论先行**：离线通过；真实批次的 71 题只读规范化验证通过；**没有重新调用真实 provider 做 v0.10.1 整批验收**；v0.10.1 已安装（`application:"applied"`，version 0.10.1），页面需刷新。此前的 30/30 是历史事实（当时限额 30、`resetAt=2026-12-27T16:00:00.000Z`，旧批次 `imp_0076…` 仍 1/6）；随后观察到 `settings.dailyAiLimit=500`、今日 jobs 36（旧 30 + 新 6）。

### 根因

- 真实批次 `imp_9714b234-e38b-4e47-9239-06737d2d6745`（B1 PDF，6/6、71 题，由 **v0.10.0** 代码产生）里 71 题全部没有 `$` 包裹：49 个题干含线性/Unicode 数学（如 `lim(x→0)`、`∫₀¹`、`√`、`e^(2x)`、上下标），17 个选项文本是裸 LaTeX（如 `\frac...`）。
- Import 预览此前只有题干走 `MathText`；选项、答案、解析、AI 推导、证据用纯文本/`plainPreview`，因此即使有 `$...$` 也不渲染。

### 修复

- 新增 `src/shared/math.ts` 的确定性 `normalizeMathMarkdown`：识别/包裹线性与 Unicode 数学并转 TeX，处理 `^()`、根号、上下标、函数名、填空、分段括号；保留已有 `$...$` / `$$...$$` / `\(...\)` / `\[...\]`、inline code 与 Markdown 结构；幂等。
- `MathText` 渲染前自动规范化（已存批次/旧预览无需数据迁移即可渲染）；AI `questions` 提示词要求合法 `$LaTeX$`；提取落库时规范化 `content`、`option.text`、`answerText`、`explanation`（**不改结构化 `answer`**，判分不变）；Import 预览的选项、答案、解析、AI 推导、证据改用 `MathText`，继承字号/行高。
- 新增 `test/math-normalization.test.mjs` 14 项（含真实批次边界/误包防护）+ `test/ai-minimal-extraction.test.mjs` 1 项（规范化落库断言）。

### 验证（v0.10.1 离线）

- 最终离线门禁见下表（209/209、build、check 45/45、tsc exit 0；最终累计，含 v0.11.0 删除用例）。
- 真实批次只读验证（不产生新请求/不写库）：读取真实库 `imp_9714…` 的 71 题，按落库字段规范化后统计 **132 个字段发生规范化、224 个数学片段**，KaTeX 渲染 **0 个错误**、规范化后 **0 处明显公式残留**（扫描裸 TeX 命令、`^(`、`√` 等）、**幂等 0 失败**。这是对 v0.10.0 真实结果的离线回放验证，**不是 v0.10.1 的新真实调用**。
- 残余边界：`normalizeMathMarkdown` 是确定性启发式，不是任意手写数学的万能识别器；它会保护普通中英文正文、Markdown 表格、代码与已有 `$...$`，对裸 TeX 环境混合正文采取不破坏性降级（完整环境才包裹，混合正文保持原文）；核心公式模式已通过真实批次 224 片段 KaTeX 验证（132 字段规范化、幂等 0 失败）；**v0.10.1 尚未重新做真实 provider 整批验收**，待下一次实际导入。

## v0.10.0 — 2026-12-27（题目优先关键路径）

**真实 provider 6/6 证据（已发生，早于 v0.10.1 公式修复）**：批次 `imp_9714b234-e38b-4e47-9239-06737d2d6745`，source 高数 B1 PDF，`preview_ready`；创建 `2026-12-27T07:59:48.489Z` / 更新 `08:00:17.580Z`（CST 15:59:48–16:00:17）；`progress` 为 totalChunks=6、analyzedChunks=6、failedChunks=[]、blockedChunks=[]、callsUsed=6、budgetLimit=18；**71 道题**（各页 15/10/9/10/18/9）；6 个 `import.analyze` AIJob 全 `done`、`finishKind=stop`、`reasoningEffort=off`、`maxTokens=16000`，output tokens 951/866/894/902/658/2145（input 1834/1584/1582/1602/1582/1592），无截断/失败。今日 jobs 36（旧 30 + 新 6），此时 `dailyAiLimit=500`。该批次由 v0.10.0 代码产生，早于公式修复；其暴露的 71 题无 `$` 公式问题见 v0.10.1。**v0.10.1 未再调用真实 provider 做整批验收。**

**历史额度事实**：此前 `dailyAiLimit=30` 时当日用尽 30/30，`resetAt=2026-12-27T16:00:00.000Z`，`imports.start` / retry 被 `AI_BUDGET_EXCEEDED` 拒绝；后来观察到设置 `dailyAiLimit=500`，随后上述真实批次完成。旧失败批次 `imp_0076def3-c007-4b93-9c93-126dcd7751df` 仍为 1/6（原始行 `preview_ready`，读取层归一 `partial`）。

### 已执行离线证据（2026-12-27 复跑，macOS，Node v24.22.3）

| 检查 | 命令 | 结果 |
|---|---|---|
| TypeScript | `node node_modules/typescript/bin/tsc --noEmit` | exit 0 |
| 全量测试 | `node --test "test/*.test.mjs"` | **209/209** 通过；fail 0 / cancelled 0 / skipped 0 / todo 0，约 22.1s |
| 构建 | `node scripts/build.mjs`（仓库临时副本） | exit 0；esbuild 成功生成 `index.js` / `tools.js` / `client.js`（KaTeX CSS 内嵌） |
| 静态门禁 | `node scripts/check.mjs` | `ok: 45`、`failures: []`（移除恒真门禁、新增版本宿主包检查） |

- 工具误报说明：`plugin_doctor` 的静态扫描会把打包进来的 `unpdf` 中 `getWorkerSrc` 模板字符串 `await import("${new URL(e3, window.location).href}")` 当成缺失 import；该字符串在 v0.9.0 产物中同样存在，不是实际模块加载失败。v0.10.0 发布时曾用 `plugin_manager install_bundle` 得到 `application:"applied"`、version 0.10.0，且运行时 `include:ds-learn` / `include:preset-ds-learn-tutor` 均 `enabled=true, fiberPhase=active`（v0.10.0 历史安装记录）。
- 209 项均为离线测试（最终累计，含 v0.11.0 删除用例）：fake AI、协议回放、本地 SQLite 与客户端状态/契约，**0 次真实 provider 调用**。覆盖最小提取（每页/块一次 `stage:'questions'`、reasoning 按 `off → low → 不显式指定` 降级、无自动二分/修复、空题 `noQuestionsReason` 约束）、失败页不丢成功页、16000/24000/32000 三档与每批 cap `max(3, 块数×3)`、partial 显式 `allowPartial`、预算阻断与恢复续跑、只重试未完成块、真实 total + seen-set 游标分页、旧 `preview_ready` 读取归一、v7→v8 迁移，以及 v0.10.1 数学规范化（14 项，含真实批次边界/误包防护 + 落库 1 项）、v0.11.0 删除/归档/归属账本等。新增/调整文件包括 `test/import-v010.integration.test.mjs`、`test/service-v010.test.mjs`、`test/store-v010.test.mjs`、`test/ai-minimal-extraction.test.mjs`、`test/client-import-state.test.mjs`、`test/math-normalization.test.mjs`、`test/deletion-store.test.mjs`、`test/service-deletion.test.mjs`、`test/client-deletion-content.test.mjs`、`test/client-graph-deletion.test.mjs` 与 `test/fixtures/b1-pages/`。
- 其中 `test/fixtures/b1-pages/source.pdf`（6 页真实 B1 PDF，约 358K）经真实页面渲染 → 真实 `LearnService`/`LearnAI` → fake `llm.stream` 回放 synthetic protocol questions 的离线 E2E 通过：6/6 页、9 道题、6 个 AIJob（均 `stage=questions`、`reasoningEffort=off`、`maxTokens=16000`）、每页渲染 PNG 哈希与捕获页一致、`budgetLimit=18`；回放元数据明确 `synthetic=true / realModelOutput=false`。该测试本身是 synthetic 离线回放，不替代真实 provider 证据（真实证据见上方 v0.10.0 段）。
- 构建在临时副本执行以避免改写工作树 bundle；本项只证明当前源码可构建。

### 迁移演练 v7 → v8（真实用户库副本，非真实库原件）

- 副本目录：`/private/tmp/dsh-ds-learn-v7v8-56jxhewl/learn.sqlite`；演练时真实库 `~/.dsh/ds-learn/desktop/learn.sqlite` 为 v7，副本迁移后为 **v8**；演练未改写真实库原件。随后 v0.10.0 插件应用并加载新 host 时，真实库已实际迁移到 v8（只读核对：`user_version=8`，`ai_jobs` 已含 `batch_id`/`run_id`/`stage` 列；原 1/6 批次原始行仍为 `preview_ready`）。
- 结果：`PRAGMA user_version = 8`；`PRAGMA integrity_check = ok`；`foreign_key_check = 0`；`ai_jobs` 新增 `batch_id`/`run_id`/`stage` 与批次/运行索引，`import_batches(space_id, created_at DESC, id DESC)` 复合索引创建成功。
- 无损比对（演练当时快照，对迁移前后做 JSON 比对）：18 张既有表行数一致（当时 `ai_jobs=30`、`import_batches=5`、`import_chunks=12`、`nodes=5`、`audit=4`、`settings=5`、`spaces=1`、`questions=0` 等）；`import_chunks` 状态、`import_batches` 状态、`ai_jobs` 全量行逐项一致（`countsUnchanged/chunksUnchanged/batchesUnchanged/jobsUnchanged = true`）。在预算耗尽被拒的两轮尝试之后再次比对，同样一致。
- 旧记录校正：副本内真实批次 `imp_0076…` 原始记录为 `preview_ready`、1/6（chunk 1 done；chunk 0/2/3/4 `AI_OUTPUT_TRUNCATED`，chunk 5 `AI_BUDGET_EXCEEDED`）。新服务 `imports.job` 读取为 **`partial`**，error 为「旧记录状态校正：题目优先模式仅完成 1/6 块（失败 5、额度阻断 0），尚未就绪；已完成结果可查看。」；库中原始 status 仍是 `preview_ready`（读取层归一，不改库）。客户端 `effectiveBatchStatus` 同样派生为 `partial`。
- 历史分页：演练时 `imports.listPage` 返回真实 `total=5`，按 `limit=2` 三页（2+2+1）用 `nextCursor` 走完；最终实现已改为 seen-set 游标，跨页状态变化的不重不漏由离线测试单独覆盖。
- 预算与拒绝（历史）：演练当时新服务 `ai.budget` 返回 `dailyLimit=30, usedToday=30, remainingToday=0, runningToday=1, failedToday=16, resetAt=2026-12-27T16:00:00.000Z`；演练中 `imports.start` 与 `imports.control(retry)` 都被 `AI_BUDGET_EXCEEDED` 拒绝（「已使用 30/30 次」，带重置时间），拒绝后表行数、块状态、批次状态、`ai_jobs` 全量行仍与演练前一致（没有新增计费行）。此后观察到限额为 500，真实批次 `imp_9714…` 完成 6/6；该演练本身不是真实 6/6 证据。旧批次 `imp_0076…` 仍为 1/6。

### 当前状态与待办（v0.10.1）

- **真实 provider**：v0.10.0 已取得真实 6/6（`imp_9714…`，见上）；**v0.10.1 的真实整批重跑待下一次实际导入**——当前公式结论来自对真实批次数据的只读离线规范化 + 离线测试，未重新调用真实模型。
- **安装/状态**：v0.10.1 已通过 `plugin_manager` `remove_bundle` + `install_bundle` 安装：`application:"applied"`，version 0.10.1；profile `node_modules/dsh-ds-learn` 指向当前仓库；`list_plugins` 中 `include:ds-learn` 与 `include:preset-ds-learn-tutor` 均 `enabled=true / fiberPhase=active`。当前运行实例已加载新 host；**页面需刷新**后看到新 UI。v0.10.0 此前曾 `application:"applied"`（历史事实）。
- 刷新页面后验证：公式渲染（题干/选项/答案/解析/AI 推导/证据）、已存批次显示、预算条、块级错误、取消、partial 二次确认、历史分页。

---

## 以下为历史记录（2026-12-26 起，v0.1.0–v0.9.0，未修改）

基线：DSH `0.3.0-rc.5`（desktop profile），Node `v24.22.3`。环境限制：遵循本机约束，不操作前台 GUI、不使用 CUA、不做截图预览；下列“未验证”项不按通过计。

## 已执行并通过

| 检查 | 结果 |
|---|---|
| `tsc --noEmit` | exit 0（src 全部） |
| `node scripts/build.mjs` | 成功；`index.js` 约 5.0 MiB、`tools.js` 约 18 KiB、`client.js` 约 1.17 MiB（KaTeX CSS/woff2 已内嵌） |
| `node scripts/check.mjs` | 44 项静态门禁通过：包导出、bundle patch（Host + 专用预设 25 项工具）、文件存在、`node --check`、DSH module-loader 包装/id |
| `node --test test/*.test.mjs` | **36 / 36** 通过（约 3.5 s）：判分、掌握度、SQLite 状态机、导入（文本 + DOCX/PDF/XLSX/CSV fixture）、RPC 服务流、撤销安全、配额/截止/草稿过期、指纹标点、SSRF 限制，以及 Client 契约门禁（inject 覆盖直接服务访问、原生主区域壳层、科目模型、题目来源标注、原生会话返回学习工作台按钮） |
| `plugin_manager install_bundle`（绝对路径 `dsh-ds-learn`） | `application: "applied"`，`enabled: true`，version `0.1.0` |
| `plugin_manager list_plugins` | `include:ds-learn` 与 `include:preset-ds-learn-tutor` 均 `enabled: true / fiberPhase: active` |
| Client `Slots.listSubTree` | `sidebar.panellist` 中 `ds-learn-client / ds-learn / order -100 / active: true`；`shell.overlay` 中 `ds-learn.overlay / order -100 / active: true` |
| Host 路由（独立 bundle 冒烟） | 用假 Cordis 上下文加载打包后的 `index.js`：`/api/ds-learn/rpc` 注册成功；`app.bootstrap` 200、`questions.create` 200、坏 JSON 返回 400 `BAD_REQUEST`，数据库/文件写入给定 dataDir |
| 数据目录 | `~/.dsh/ds-learn/desktop/learn.sqlite` 已初始化；验证时 `spaces/questions/nodes/attempts/quizzes/import_batches` 均为 0，未向真实库写测试数据 |

## 安装/重载说明

- 包以 `link:` 方式链接到 profile（pnpm peer 警告是链接包常态；`@deepseek-ai/dsh-tools` 由 DSH 宿主解析，与已有本地插件模式一致）。
- 插件 `set_plugin` 对该未托管链接返回过 `restart-required`（reason: unmanaged-plugin）；最后一次通过 `remove_bundle` + `install_bundle` 重新应用并得到 `applied`。若当前已打开的 DSH 窗口仍显示旧 bundle，刷新页面或重启 DSH 即可载入最新构建；这属于 DSH 对链接插件的重载边界。
- 验证前的 profile 控制文件备份在项目 `.rollback/20261226-210651/`（未放进交付包）。

## 独立审查与修复

两组只读独立审查（Host 正确性/安全、Client 壳层/DSH 契约）发现并推动修复：

- Import 撤销误删复用已有知识点/边 → 记录 created 前先判存在；撤销前检查 attempts、quiz_items、其它题目的 question_nodes 关联、非本批子节点与其它边，冲突即 `UNDO_BLOCKED`；审计标记 `undone`。
- 客户端伪造 `aiGrades` / `autoSubmit` 绕过截止 → submitQuiz 完全忽略客户端 AI 分数（主观题先 pending，再由 Host AI 服务写回）；统一 1.5s 宽限，截止后 saveDraft 会直接触发终态交卷不再改写草稿，截止后提交只采信已存草稿。
- AI 变式部分落库 → 变式创建与建卷放进同一事务，不足即回滚。
- AI 预算并发超发、无超时、错误被吞 → resolveCallConfig 后二次预算校验、90s AbortSignal、关键预算错误上抛、批改/分析任务去重锁。
- AI `score/correct` 不一致 → 统一以 `score >= 0.5` 为正确；存储与证据展示一致。
- 任意 URL 导入 SSRF → 移除任意网页服务端抓取，仅保留 `chat.deepseek.com/share/<id>` 的公开 share/content API；其它 URL 明确提示改用粘贴正文（导入 UI 也只宣传 DeepSeek 分享链接）。
- 掌握度/报告在自动交卷后的快照不一致、graph 空会话返回全图、附件跨空间、上传 HTML/JS 风险、RPC 参数缺失 500、备份含宿主路径、指纹吞数学标点 等已修并有回归测试。
- Client：Modal 抢焦点（onClose ref + 仅 open 变化触发初始聚焦）、焦点回收/Tab 外部回收；顶栏安全区改用 `--dsh-frame-top-clearance`；openChat 代次/取消/卸载守卫与创建反馈；宿主侧栏 rail 时隐藏 DS 侧栏并给导航按钮（不再修改宿主侧栏布局）；waitForWorkspace 超时不再盲建；IME Enter 不提前提交；bootstrap 单飞；pending 提示条不压移动顶栏；安全链接/图片 URL 分离；绝对 `/api/ds-learn/rpc` 路径；插件卸载复位模块状态。

## 明确未验证（不声称通过）

- 真实页面的像素/排版/对比度/滚动/焦点/动画/移动端手势，以及完整点击流程（进入 Learn、建学习区、建题、基础/智能测验、图谱编辑、导入、备份）。
- 客户端 bundle 在真实 DSH Web/Desktop 页面内的实际执行与 RPC 往返；目前只有：client 模块已注册到 live 槽位（active）+ 生产 bundle 的同构打包/语法检查 + Host 路由 fake-Cordis 冒烟 + Host 服务单测。
- 真实模型调用（DeepSeek account provider 的 `ctx.llm.stream`、reasoning effort、图片 `attachments.saveImages`、分享链接外网可用性）；模型不可用/额度为 0 的降级路径有代码与单测覆盖，但没有在线调用证据。
- 新会话创建 + `ds-learn-tutor` 预设的实际激活、`learn_*` 工具是否出现在该会话、CUA 工具在自定义预设的可用性（基于 DSH 源码语义推断，未在 GUI 新建会话实测）。
- Windows / Android / Linux：未构建或真机运行；仅代码层使用跨平台 API（`node:sqlite`、纯 JS 解析依赖）与响应式 CSS。
- 独立 UI/UX 评分：因缺少真实呈现证据，不给出“≥9.1”的总体认证；可静态确认的设计 token、状态处理与代码审查已完成。

## 2026-12-26 21:36 用户实测后修复（第二轮）

- **根因（对话不可用）**：Client 插件 `inject` 只有 `slots/layout`，却直接读取 `ctx.uiWorkspace.openSession`；Cordis 对未注入服务的属性访问抛错，`openChat` catch 后回今日页。会话已在报错前创建成功，所以真实库留下 3 条只有初始化事件、预设为 `ds-learn-tutor` 的空会话。修复：`export const inject` 补齐 `uiWorkspace/sessions/workspaces/uiSession/remote`，并用 `ctx.get('uiWorkspace')` 取打开会话服务；新增 Client 静态契约测试（34 项）。
- **会话删除/归档**：为每条会话行加移除按钮与确认 Modal，调用 DSH `workspaces.archiveSession(id, {stopActivity:true})`；成功后按 `archivedSessionIds` 过滤列表，清理当前会话、`chatSessionId` 与本地记住的 tutor 会话；当前会话归档时调用 `uiWorkspace.clearMain()` 并回今日页。
- **科目新增**：侧栏科目区新增「＋ 科目」入口，Modal 中可添加/删除科目（最多 8 个），保存走 `spaces.update({patch:{subjectTags}})` 并刷新 bootstrap；测验「科目范围」旁新增「＋ 管理科目」；新建学习区仍保留标签字段。
- **重复空会话**：按学习区用 module map + localStorage 记住最近一次 tutor 会话，优先复用；列表找不到 projection 时以最近一条本区会话兜底；「＋ 新对话」仍显式创建。
- 仍需用户实际刷新/重启 DSH 后用真实点击复验；本轮受“禁止前台 GUI/CUA”约束，没有由我执行页面点击。构建产物时间 21:35:53，profile install 21:36:01（`application: applied`），compiled client 已包含 `inject ["slots","layout","uiWorkspace","sessions","workspaces","uiSession","remote"]`。

## 2026-12-26 22:00 壳层/分区第二轮（本轮）

- 废除 overlay 壳层：删除 `shell.overlay` 注册、LearnEntry/learnOpen store、自绘 `.dsl-sidebar`、侧栏宽度测量/ResizeObserver/MutationObserver hack；`main` 槽位 key `ds-learn` 直接渲染 `LearnRoot → LearnFrame`（原生主区域页面）。
- 新的原生主区域页面：`.dsl-root.dsl-embedded` + `.dsl-shellbar`（学习区（科目）下拉、新建科目、新对话、AI 导师、返回 DSH、8 个功能 tab）+ 原移动端 top bar/bottom nav；DSH 原生侧栏保持可见；AI 导师/新对话通过 `uiWorkspace.openSession` 切到原生 conversation；进入会话后 LearnFrame 随 main 面板切换自动卸载，返回学习工作台 = 点原生侧栏置顶 DS Learn。
- DslProvider：`initialView` 恢复上次 Learn 页面（不把 chat 当页面）；`navigate('chat', intent)` 直接走 `onOpenChat`，不设置 Learn 视图；移除 `updateSubjects`。
- 分区模型选 A（学习区=科目）：移除 `＋ 科目`/管理科目弹窗、设置页科目标签字段、新学习区弹窗标签字段；Today/Reports/Quiz/Bank/Graph 不再读取旧 `subjectTags`；题目级字段文案由「科目」改为「主题」。数据库旧 `subject_tags` 暂保留用于兼容，不作为 UI 分类。
- 会话管理：不再自绘会话列表/删除弹窗，DSH 原生侧栏可见后使用其会话菜单归档（`workspaces.archiveSession` 由 DSH 原生提供）。
- 回归门禁：`test/client-contract.test.mjs` 更新为断言 main 槽位注册、无 overlay/sidebar、chat 不再成为 Learn view、无旧 subjectTags 读取。自动测试 34/34 通过，tsc 0 错误，构建并 44 项静态门禁通过。
- 构建：22:04:03 `client.js` 1167 KiB、`index.js` 5099 KiB；安装返回 `restart-required (unmanaged-plugin)`。安装后 live `Slots` 检查显示 `main` 中 `ds-learn` active、`shell.overlay` 已无 ds-learn occupant（新 client 已重载）。仍须用户在前台真实刷新/重启后做点击验收（本会话按红线不执行 GUI 操作）。
- 独立只读复核（shell-final-audit，新原生壳层）：**P0 清零**；确认 main 容器高度契约、DslProvider chat 路由/initialView、uiWorkspace.selection 运行期存在与 priority -1000 预设锁、6 个 inject 服务存在、无残留 overlay/sidebar 渲染。复核指出的 CSS 构建时序问题已在本轮重新构建时解决（artifact 22:04:03 晚于源码）。

## 题库来源标注（2026-12-26 22:10 追加）

- `src/client/pages/Bank.tsx` 新增 `questionOrigin()`：`aiGenerated === true` 或 `source.kind === 'ai'` → 徽标「AI 生成」；其余 → 徽标「原题」。卡片顶部、详情顶部徽标和详情「题目来源」都显示；详情副标题与来源行同时保留具体来源（手动创建 / 来自文件 / 来自会话 / AI 出题流程 / 测验 / 分享）。
- `learn_add_question` 工具新增 `aiGenerated`（默认 false）与 `parentQuestionId` 参数；工具描述要求模型在生成/改写变式题时传 true，在录入用户原题/错题时传 false；Host 据此写入 `ai_generated` 与 `source.kind`（`ai` vs `session`）。
- 35/35 测试通过（新增 Bank 来源标注断言）、tsc 0、构建与 44 项静态门禁通过；构建后重新安装（`restart-required/unmanaged-plugin`），仍需刷新/重启 DSH 让新 client/tools 生效。

## 原生会话返回路径（2026-12-26 22:25 追加）

- 新增 DSH 原生槽位 `conversation.session.header.actions` 入口 `ds-learn.back`（order -20，注册方 `ds-learn-client`，active）。组件 `LearnSessionBackButton` 渲染「学习工作台」按钮，点击 `ctx.layout.selectPanel('ds-learn')` 返回 Learn 主区域（恢复上次页面）；不新增 overlay/自绘侧栏，原生侧栏置顶 DS Learn 入口仍可用。
- 36/36 测试通过（新增原生会话返回按钮契约断言）；tsc 0；重新构建与 44 项静态门禁通过；构建后重新安装（`restart-required/unmanaged-plugin`），仍需刷新/重启 DSH 让新 client 生效。live Slots 已确认 `conversation.session.header.actions` 中有 `ds-learn-client / ds-learn.back / active`。

## 返回按钮按会话过滤 + 空白会话入口（2026-12-27 10:25 追加）

- 问题一：`conversation.session.header.actions` 的返回按钮未按会话过滤，所有工作区/普通 DSH 会话都会显示。修复：`LearnSessionBackButton` 接收 slot 注入的 `sessionId` 与 `useSessions`，仅在 `projectionValues.agentPreset === 'ds-learn-tutor'` 或会话 ID 在 Learn 记录的导师会话集合（localStorage `dsl.tutorSessionIds` + 每次 openChat 的 markTutorSession + 从 `dsl.lastTutorSession.*` 种子）时渲染，否则返回 null。
- 问题二：DSH 对空白新会话传 `hideChrome: blank` 给 `conversation.session.header`，整个标题栏及 `header.actions` 都不渲染。修复：在 DSH 原生 `conversation.hero.options` 槽位注册 `ds-learn.hero-back`（order -20），复用同一过滤组件；空白新导师会话在 hero 行显示「学习工作台」，发送首条消息后标题栏的 `ds-learn.back` 接管。
- 验证：tsc 0；36/36 测试通过（返回按钮断言改为 header + hero options、preset/known 过滤、useSessions 读取）；`node scripts/build.mjs` 10:25:05 构建（client.js 1169 KiB / index.js 5099 KiB / tools.js 20 KiB）；`scripts/check.mjs` 44 项通过；重新安装返回 `restart-required/unmanaged-plugin`。
- Live Slots：`conversation.session.header.actions` 中 `ds-learn-client / ds-learn.back / order -20 / active`；`conversation.hero.options` 中 `ds-learn-client / ds-learn.hero-back / order -20 / active`。真实页面点击仍待用户刷新/重启 DSH 后验收（本会话不操作前台 GUI）。

## v0.2.0 会话为单元 + 标签聚合 + 知识库 + 按题型组卷（2026-12-27）

- 数据迁移 v2（增量）：`questions.session_id`；新增 `session_meta`、`knowledge_docs`、`knowledge_chunks`。`LearnStore.consolidateSingleLibrary()` 在 bootstrap 时把旧学习区数据按 `space_id` 合并到当前激活的学习库（若当前激活存在，否则第一个）；`session_meta` 一并迁移；旧 DSH 工作区不在 DS Learn 界面显示。代码层所有读写改为「一个学习库 + 会话标签范围」。
- 会话标签：`sessions.tag` / `sessions.meta` / `tags.select`；顶栏「学习范围」和「会话标签」弹窗；新会话继承当前标签；`listQuestions`/`listNodes`/`masterySnapshot`/`getToday`/`getReport`/`getGraphPayload`/`listQuizzes`/`selectQuizQuestions` 应用全局 activeTag 范围。题目归属会话用 `session_id`，节点归属用既有 `session_ids`（`createQuestion` 将 `sessionId` 同步给知识点关联）；直接内容可用自身 `tags` 参与范围。
- 知识库：`knowledge.import/list/get/update/delete/search/generateQuestions/generateHandout`；支持文件（DOCX/PDF/XLSX/CSV/MD/TXT/JSON ≤20MB）、DeepSeek 分享链接、粘贴文本；分块存储，带标签；`learn_search_knowledge` 工具按当前会话标签（再退回顶栏标签/全部）检索带出处的片段。
- 自动分类与相似题：`analyzeImport` prompt 扩展为最多 6 道原题 + 4 道 `similarQuestions`，八种题型（single/multiple/true_false/fill/numeric/short/calculation/essay）；`generateKnowledgeQuestions` 将 AI 结果写入待确认题目与待确认节点/边；题库详情卡片新增「确认采用」。导入中心预览同样包含相似题。
- 题型组卷：`QuizConfig.typeCounts/tag`；测验页 8 个题型数量输入（0–20，单型；总 1–60）；基础模式拒绝主观题，智能模式按题型缺口调用 `generateQuizVariants(typePlan)`，事务内校验每型配额；不足时错误信息列出缺口，不替换题型；`quizzes.list` 按 activeTag 的 config.tag 过滤。
- 讲义：`generateHandout` AI 方法 + `knowledge.generateHandout` 汇总当前标签下知识库（排除已生成讲义）、知识树节点、最多 8 道例题，输出 Markdown+LaTeX，存为 `kind='handout'` 知识文档（可查看/下载/删除，可被后续检索），带 AI 任务记录与每日预算。
- 测试：`test/features.test.mjs` 4 项新测试（两数学会话聚合/物理隔离、旧学习区合并、题型配额/基础模式拒绝/缺口提示、mock AI 的知识库导入→自动出题→检索→讲义全链路）；原有测试更新断言。最终：tsc 0 错误；40/40 通过；`node scripts/build.mjs` 成功（client.js 1224 KiB / index.js 5132 KiB / tools.js 22 KiB）；`scripts/check.mjs` 44 项通过。
- 迁移演练：复制真实 `learn.sqlite` 到临时文件运行 `LearnStore` + `consolidateSingleLibrary()`，真实库 user_version=2、2 个旧学习区合并为 1 个，0 题目/0 节点保留完整，`questions.session_id` 列存在；未修改真实库副本之外的任何数据。
- 安装：`plugin_manager remove_bundle` → `install_bundle`（本地链接）成功，version 0.2.0，返回 `restart-required/unmanaged-plugin`。本轮不操作前台 GUI；真实模型下的导入分类、讲义生成与 UI 点击需用户刷新/重启 DSH 后用真实 DSH 账号验收（自动化测试用 mock AI 走通代码路径）。


## 0.2.1 标签界面主题/响应式适配（2026-12-27）

- 根因：会话标签弹窗（以及同批新增的 Knowledge / Quiz 题型配额样式）引用了未在 base.css 定义的变量（如 `--dsl-card`、`--dsl-line`、`--dsl-focus-ring`），深色主题下回退到硬编码浅色（白底卡片）导致文字与背景对比异常；同时会话行是「标题 + 裸输入框」的横向布局，窄屏下不够清晰。
- 修复：全部改用真实主题 token（`--dsl-surface`、`--dsl-border`、`--dsl-ink`、`--dsl-surface-2`、`--dsl-accent-line`、`--dsl-error-soft`、`--dsl-warning-soft` 等）；会话标签编辑器改为 chip 标签（可单独移除）、已有标签快捷添加、输入后 Enter 或点保存提交；桌面/移动端响应式（≤600px 输入与保存按钮全宽、隐藏会话长 ID、行高/间距收敛）。
- 验证：tsc 0；41/41 测试通过（新增 CSS 变量定义完整性 + 标签编辑器/响应式规则契约测试）；build 成功；scripts/check.mjs 44 项通过；plugin_manager 重新安装（version 0.2.1，restart-required/unmanaged-plugin）。本轮未操作前台 GUI；真实页面刷新后由用户验收。

## 0.2.2 会话友好名称 + 旧学习工作区会话清理（2026-12-27）

- 会话名称：会话标签弹窗不再显示原始 `session-*` 编号，也不再以「会话 + id 前缀」回退；`sessionDisplayName()` 依次使用 DSH 原生标题、已存元数据标题，最后使用「首个标签 · 学习会话 · 最近更新时间」；新会话标题改为「首个标签/学习 · 导师对话 日期」，保存标签时写回友好标题。
- 旧会话清理：先在 `~/.dsh/backups/ds-learn-legacy-sessions-20261227-114514/` 备份 workspace.json、learn.sqlite、相关会话目录与 projection cache；把 6 个旧会话 ID 写入 learn.sqlite settings 的 `pendingLegacySessionCleanup` 队列（只含旧学习工作区中不在 session_meta 的会话；保留新模型会话 `session-16e9899b…`）。Host 重启/重载时 `runPendingLegacySessionCleanup()` 通过活跃 workspaceRegistry 逐个 `detachSession`，再删除 `~/.dsh/sessions/*ds-learn*/<sid>` 与 projection cache，成功后清空队列。
- 实际执行验证：安装 v0.2.2 后 Host 重载触发清理；`~/.dsh/sessions/*ds-learn*` 只剩新会话 `session-16e9899b-b0fc-4d13-a2ec-bd8072fa33d5`（1 个），DSH workspace.json 中 `DS Learn · 我的学习区` 的 sessionIds 也只剩该会话；旧 6 个 projection cache 文件已不存在，`pendingLegacySessionCleanup` 设置行已清空；learn.sqlite 中 questions/nodes 仍为 0，session_meta 保持原记录。空目录 `...sp_3e0706...` 会话父目录已无会话（仅留空目录）。
- 验证：tsc 0；41/41 测试通过；build 成功（client 1228 KiB / index 5136 KiB / tools 22 KiB）；scripts/check.mjs 44 项通过；安装 0.2.2（restart-required/unmanaged-plugin）。本轮未操作前台 GUI；标签弹窗的真实显示需刷新/重启 DSH 后验收。

## 0.3.0 导入解析全部交给 AI（2026-12-27）

- **移除本地语义解析链**：`service.previewImport` 不再调用 `buildLocalPreview`；`importer.ts` 删除 `parseQuestionsFromText` / `buildLocalPreview` / `guessSubject` / heading 节点提取 / 表头猜题；CSV/XLSX 改为纯 Markdown 表格解码（保留原行列），PDF 上限放宽到 1000 页、XLSX 去掉前 8 表/1500 行截断。`learn_add_question` 的题型必须由模型显式传 `type`，Host 不再猜测。
- **全量 AI 分块**：新增 `src/host/chunking.ts::chunkSourceText()`（默认 7000 字、400 字重叠，段落/标题边界切分，覆盖全文无中间丢失）。`service.analyzeImportText()` 逐块调用 `ai.analyzeImport({chunk:{index,total}})`；`ai.analyzeImport` 去掉 28k 截断，每块最多 24 节点 / 32 边 / 8 原题 + 5 相似题，每条带 evidence 与块号。跨块按标题合并节点、边签名去重、题干去重；返回 `coverage{totalChunks,analyzedChunks,failedChunks}`；失败块与不可用模型明确告警且绝不回退本地规则。`ImportPreview.engine` 新增 `'pending'`；导入中心展示「AI 解析 / 等待 AI 解析 / 已分析 x/y 块」。
- **知识库自动出题统一**：`generateKnowledgeQuestions()` 改为调用同一个 `analyzeImportText()`（全量分块），知识点/关系/题目仍写入待确认；`knowledge.import` 的资料正文分块保存不受影响。
- **AI 结果校验增强**：`normalizeVariant` 现在校验单选正确键存在、多选 >=2 个不重复且存在的正确键、判断题归一 true/false、填空必须有 accepted、数值必须有限、主观题必须有 reference/rubric/answerText；不合格项丢弃而不是猜测。
- **测试**：importer 测试重写为解码 + 分块覆盖；新增 `test/import-ai.test.mjs`（long text 逐块全部调用 AI、coverage、跨块合并、失败块不回退）；service 导入测试改为无 AI 不产出 + mock AI preview/commit/undo；features 既有知识库 mock AI 测试继续通过。结果：tsc 0；**43/43** 通过；build 成功（client 1229 KiB / index 5131 KiB / tools 23 KiB）；`scripts/check.mjs` 44 项通过。
- **明确未完成/边界**：长文档 AI 分块目前同步等待（没有可暂停/续跑的后台导入任务队列）；扫描 PDF/图片视觉 OCR、DOCX OMML 公式/图片结构保真依旧受当前解码链限制；真实模型下的长文档延迟、token 成本与答案正确性需用真实 DSH 账号验收；本轮自动化以 mock AI 验证分块调用和合并路径。

## 0.3.1 修复「导入很多题却只有四道题」（2026-12-27）

- 真实库只读排查：`questions=0`、`nodes=3`、`import_batches=2`。最新批次 `imp_ea92caa4…`（`高等数学B1复习题（2025）.pdf`，04:08）状态 `undone`，proposal 中 **engine=ai、coverage 1/1、questions=4（single 1 / calculation 2 / essay 1）、nodes=15、edges=22**；更早 03:51 的旧 `mixed` 批次有 84 题（46 fill / 35 short 等，多数是本地正则把 PDF 文字切坏的空答案题）。最新 AI job 用 `deepseek-account/deepseek-flash`，耗时 43 秒，任务 done；04:05 另一个 job 仍是 running（遗留状态）。
- 根因：a) 0.3.0 提示词仍写「最多 8 道原题 + 5 道相似题」且只提取带答案完整题，复习题 PDF 多数无答案 → 模型仅提取 4 题；b) `normalizeVariant` 严格校验拒绝无答案的填空/数值/主观题（无答案解析则返回 null）；c) PDF 抽取未按坐标还原行，公式与题号文字乱序，模型难以读懂。不是分块丢失：该 PDF 抽取 5062 字只占 1/2 块（0.3.0 cap 7000）。
- 修复：提示词改为全量提取（包括无答案/只有题干/计算证明题）并禁止编造答案；similarQuestions 最多 10 道且必须有答案；每块上限 80 原题/20 相似/32 节点/48 边、maxTokens 8000；`allowIncomplete` 仅用于源题，缺答案 → needs_review + 提示补充答案，生成变式仍严格拒绝；chunk 默认 2500 字/250 重叠；PDF 改用 `extractTextItems` 按 y 降序、x 升序重建行（纯格式解码），实测同一 PDF 文本长度 5062 字、可读题干/题号恢复、3 块。
- 测试：新增 `allowIncomplete` 源题/严格生成题用例；tsc 0；44/44 通过；build 与 44 项门禁通过后重新安装 0.3.1。真实模型重新导入后的题量需由用户 DSH 账号验收。

## 0.4.0 缺答案 AI 双解补答（2026-12-27）

- DB：迁移 v3 给 questions 增加 answer_source/answer_status/answer_confidence/answer_verified_at/answer_reasoning/answer_draft；Store 的 questionFromRow/createQuestion/updateQuestion 持久化这些字段；人工编辑答案转 answer_source=manual，材料来源不被 AI 覆盖。
- AI 提取：analyzeImport 源题标 answerSource=material/missing + source.chunkIndex，相似题标 ai_generated；无答案原题为 missing + needs_review。
- 双解：LearnAI.answerQuestions 只看该题分块原文与题目自身（不包含第一遍答案）；service.fillMissingAnswers 顺序调用独立解 A/B（每批 30 题），客观题按题型归一比较，主观题用 judgeAnswerAgreement 比较；一致且严格 normalizeVariant 通过才 ai_verified（保存答案、answerReasoning、取较小置信度；客观 active，主观 needs_review）；冲突 ai_conflict + answerDraft + 不写答案；无法确定/失败/预算不足保持 missing。调用失败/预算匹配后中止剩余批次；summary/warnings 回报补答/冲突/未补数量。
- UI：Import 预览 badge 「材料答案 / AI 补答 · 已校验 / AI 补答 · 冲突 / 缺答案 / 人工答案」+ AI 推导；Bank 详情显示同样来源 badge。
- 测试：import-ai 双解一致验证 → ai_verified/active；双解冲突 → ai_conflict、不写答案、answerDraft；SQLite 持久化 + 人工编辑 → manual；allowIncomplete 源题/严格生成题；tsc 0；47/47 通过；build 与 44 项门禁通过。
- 未做/边界：补答是同步执行（未做后台可暂停队列）；真实模型补答准确率、两次一致率与主观题裁判效果需真实账号验收；依赖图形/公式保真仍受限；verified 主观题仍为 AI 参考答案、建议人工复核。0.3.1 的 PDF 文本重排、提示词全量提取（无答案也提取）保留。

## 0.5.0 统一导入中心（阶段 1）（2026-12-27）

- 现状核实：导入中心 `previewImport`→`commitImport` 原先只保存 1800 字预览/提案，不建 knowledge_docs；知识库 `importKnowledge` 直接建 doc + 自动写 pending 题目/节点，删除文档不删题；两个入口各自独立。
- 迁移 v4：`import_batches.source_text` 保存完整原文；`knowledge_docs.import_batch_id` + 索引；`createImportPreview(spaceId, preview, sourceText)`；`createKnowledgeDoc` 增加 importBatchId。
- `previewImport` 新增 `documentPlan`（title/kind/tags/chunkCount/charCount），预览弹窗展示「提交时同时保存到知识库」信息；preview 阶段不写入知识库。
- `commitImport` 在同一事务内用 source_text+documentPlan 创建知识文档（importBatchId=batchId，带来源与标签），连同题目/节点/边一起提交；`created.documents` 返回；counts 增加 documents；提示/历史显示资料数。`undoImport` 按 audit.created.documents 删除对应文档，级联 chunks；旧批次无 documents 安全跳过。
- `Knowledge.tsx` 重写为 browse-only：移除导入表单、regenerate 按钮、upload/fileReader 等；仅查看/生成讲义/下载/删除；所有导入按钮跳转 `dsl.navigate('import')`，说明「导入中心是唯一导入入口」。旧的 knowledge.import / generateQuestions RPC 保留兼容但无 UI 调用。
- 测试：新增契约（知识库页不含 import RPC/file input、跳转到 import；Import 预览含 documentPlan）；service mock 导入测试断言 preview 后知识库为空 → commit 后 1 份文档（importBatchId、tags、完整原文、chunks）→ undo 后文档与题目均删除；tsc 0；48/48 通过；build 与 44 项门禁通过。
- 未完成：后台任务队列（暂停/续跑/块缓存）、文档级模型分类 pass、答案区跨块匹配、import_jobs/import_chunks/import_items 归一化表、重复文件 hash 复用。旧 knowledge.import 仍在服务器保留兼容。

## 0.6.0 统一导入中心阶段 2–3（后台任务、缓存、分类、暂停/续跑/重试）（2026-12-27）

- 迁移 v5：import_batches + source_hash/document_plan/stage/progress/error/paused/updated_at/doc_type/outline；import_chunks(batch_id, chunk_index, offsets, text_hash, status, analysis, error, updated_at) + hash 索引。
- Store：createImportJob/updateImportJob/getImportBatch/listImportChunks/updateImportChunk/findCachedChunkAnalysis/resetFailedImportChunks；commitImport 允许 status preview_ready；listImportBatches 映射 progress/paused/error/sourceHash/docType/outline。
- Service：imports.start 创建 job + 全量 source_text + 分块 rows，立即返回；ensureImportJobRunning 后台 worker（分类 → 逐块 analyzeImport，带缓存 → 合并 proposal → 答案双解 fillMissingAnswers 带 shouldStop/checkpoint → preview_ready）。imports.job 轮询状态；imports.control pause/resume/retry/cancel；imports.preview 同步兼容包装。bootstrap 自动恢复 queued/analyzing/answering 未暂停任务。失败块记录 failedChunks，retry 只重置 failed 块；已 done 块/同 text_hash 块直接复用缓存；source_hash 命中提示相同内容批次。文档级分类 classifyDocument 写入 docType/outline，失败 warning 不阻塞提取。补答 checkpoint 保存 proposal，暂停后 resume 只补仍未答的题并保留 ai_verified/ai_conflict（按题型+题干匹配）。
- 修复：后台 worker 合并时补上活跃标签到题目/节点；all chunks failed 时 warnings 包含 AI 不可用/无本地回退；替换 previewImport 时保留并恢复 uploadFile/backup 方法；遗留同步测试兼容。
- UI：Import 页 startImport + getImportJob 轮询（700ms）并显示进度/补答/冲突/文档类型，暂停/继续/后台运行；历史自动轮询进行中任务并显示进度、暂停/继续/查看预览；状态文案加入 queued/analyzing/answering/preview_ready/paused/cancelled；资料计划显示 docType/outline 可选。
- 测试：新增 import-jobs.test.mjs 4 项（后台分类+分块完成预览；暂停暂停后 analyzed<total/resume 不重跑 done；同内容第二次全部缓存命中；单块失败→retry 只重跑失败块），总计 53/53 通过；tsc 0；build + 44 项门禁通过。
- 明确未实现：import_items 归一化表（保留 import_batches.proposal JSON + import_chunks 持久化）；跨块答案区自动关联（仍由模型提取 + 双解补答）；扫描 PDF/图片 OCR。旧 knowledge.import/generateQuestions RPC 保留兼容但 UI 无入口。

## 0.7.0 文件答案区 / 知识库答案匹配 / 42MB（2026-12-27）

- 迁移 v6：questions + answer_evidence/answer_ref；questionFromRow/createQuestion/updateQuestion 完整持久化，人工编辑清空 evidence/ref 并转 manual。
- 类型：AnswerSource + material_matched/knowledge_matched；Question/QuestionInput + answerEvidence/answerRef；ImportProposalQuestion + sourceNumber/sourceSection；ImportPreview + answerKeys；ImportJobProgress + matchedFile/matchedKnowledge/matching_file/matching_knowledge；shared MAX_IMPORT_FILE_BYTES=42MiB。
- AI：analyzeImport prompt/schema 返回 answerKeys + sourceNumber/section；normalize 校验 answerKeys 必填数组（≤120）；新增 normalizeMatchedAnswer（严格按目标题型）、matchAnswerKeys（只选现有 key，不生成答案）、matchKnowledgeAnswers（结合知识库候选严格同题判定）；callJson 类型 import.answer.key_match / import.answer.knowledge_match。
- Service：worker 合并后在 fillMissingAnswers 前新增文件答案区确定性匹配（题号+章节+题型+唯一候选，0.98）和模型回退（置信度≥0.8、key 唯一）；随后知识库匹配（同 space 全 docs、排除本批次、标签权重、题干/选项 token Top5、模型≥0.85 + 候选合法 + normalize 通过）；证据/ref 写 question；同步 summary/progress/warnings；填充阶段只处理仍 missing 的题。checkpoint 保存 proposal，暂停恢复保留 matched 来源（preserveAnsweredImportQuestions 扩展）。
- UI：Import 预览徽标/答案依据/匹配来源；进度显示文件/知识库匹配计数；BatchRow 进度；Bank 详情徽标与答案依据；answerSourceMeta + answerRefSummary。文件 42MB 文案/常量/服务端限；RPC 30MB→80MB。
- 测试：answer-matching.test.mjs 4 项通过（跨块文件答案区、模型回退、知识库匹配、持久化/42MB）；总计 58/58；tsc 0；build + 44 项门禁通过。真实模型答案区抽取效果、极端排版与知识库召回准确率需真实账号验收；未做 embedding / OCR。

## 0.8.0 AI-native 文件/页面导入（2026-12-27）

- 新增 src/host/render.ts：PDFKit JXA（osascript）逐页 PNG 渲染，PDF 渲染脚本固定/参数化路径（无 shell 注入）；DOCX/XLSX 使用 DSH 绝对路径 LibreOffice kit 转 PDF 后渲染；sips 做 HEIC/BMP→PNG；均为格式转换不含语义识别。
- startImportJob：base64 文件限 42MB；PDF/image/Office 建立 pages 模式 job（每 2 页/窗口，import_chunks.kind='pages'，attachments 路径，hash 基于页面图片）；CSV/MD/TXT/JSON 直接 raw utf8 文本（不走 csv-parse/mammoth/unpdf）；text/share 路径保持 resolveInputText。createImportJob 增 inputMode/originalFile/kind/attachments；DB v7。
- AI：callJson 支持 inlineImages + timeoutMs；attachmentsFor 接受图片数组并限制 4 张；analyzeImport 新增 pages/window 模式（文本为空，页面图片直接给模型），transcript+sourcePage 输出，maxTokens 12000/timeout 180s；页面提示涵盖 OCR/扫描/公式/表格/答案区。worker 页面模式读取页面 PNG → ai.analyzeImport，合并 transcript → preview；fill/knowledge match 使用每窗口 AI transcript 上下文；commit 用 transcript 创建知识库正文。
- 旧 knowledge.import RPC 禁用（IMPORT_CENTER_ONLY）；importKnowledge 方法仍在但无入口；features.test 迁移到 imports.preview/commit；文件 accept 扩图片/Office/文本类型。
- 测试：ai-page-import.test.mjs 3 项（真实 1 页 PDF 渲染 → fake AI 收到 pages/no text → transcript preview + commit doc；PNG 直接页面；CSV raw text）；手动真实样例：高数 B1 PDF（6 页）→ fake AI 收到 3 个 2 页窗口（text=''）→ preview.transcript 3 段 → commit 创建 knowledge doc（3 chunks）；手动 docx（textutil 生成）→ LO render 1 页 PNG 成功。总测试 61/61；tsc 0；build + 44 门禁通过；DB 真实迁移 v7。
- 边界：本机 macOS 依赖 PDFKit/osascript、sips、DSH LibreOffice kit 绝对路径；默认模型必须支持图片视觉输入（本机 deepseek-flash 视觉能力未在真实导入调用中验收，仅 fake AI 测试）；未做原生 PDF document block 直传；转录/扫描识别质量需真实账号评测；知识库候选召回仍用本地 token Top-K（最终同题判断/格式校验由 AI），未做 embedding。

## 0.9.0 AI 截断保护、导入两阶段与全面修复（2026-12-27）

- 独立 subagent 审计（core/import/other/regression）后修复：callJson 截断错误码/details/独立 timeout；页面 1 页/窗口 transcribe→structured 分片；全部失败 status failed；UI 重试与空预览阻止；缓存版本/source 重绑/CRLF/页面 MIME/延迟分类/sourcePage；usedKeys 跨批唯一；其他模块分批组卷、逐题批改落库、讲义 coverage、analyzeTurn budget、旧 RPC 禁用、Graph 第二入口移除。
- 测试：test/truncation-fixes.test.mjs 6 + test/ai-resilience.test.mjs 9 + 原有 = 76/76；tsc 0；门禁 44。真实高数 B1 PDF 之前 3 块 max-tokens 失败，修复后路径需用真实模型重新验收（当前无真实视觉账号演练）；转写+结构化协议用 fake 验证。已知未做项见 CHANGELOG 0.9.0。
