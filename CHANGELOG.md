# Changelog

## 0.24.0 — 2026-12-29

导入解析质量与 Android/Windows 适配：统一题型—答案契约；Word 表格/PDF 两栏/集中答案区与章节题号解析；文件内容签名与 GBK/UTF-16 解码；默认质量后检；Android 两遍流式分块上传。**离线 733/733、tsc 0、build 成功、check 58/58；本轮未调用真实 AI、未写真实库；Android 真机与 Windows 真实宿主未在本轮验证。**

### 根因

- 默认题目优先路径只做单次 AI 抽取：答案区/原文核对、缺答双解校验不在质量路径中，答案来源与题型没有统一写入门禁。
- 来源参考答案解析器取答案首行并扫描全部 `A–H` 字母，跨行/表格/解析同行会漏选或误收；显式多选只给一个 key 时仍可写成 `active + material + ready`（真实库存在 `type=multiple, choice=["A"]`）。
- DOCX 文本提取按 `w:t`/`w:p` 流式拼接，不保留表格行列；PDF 文本提取在初次导入与来源修复使用两套逻辑；XLSX 来源修复不可读；TXT/CSV 仅按 UTF-8 解码。
- Android `content://` 无扩展名、`.bin`、通用 MIME/WPS MIME 容易在客户端被拒或被误判；42MB 文件在客户端组装完整 base64 存在 OOM 风险；Windows 的 GBK/UTF-16 文本会变成乱码。

### 统一答案契约与写入闸门

- 新增 `src/shared/answer-contract.ts`：规范化选项 key、严格解析选择答案（`AC`、`A、C`、`A,C`、`A/C`、`A和C` 等；不扫描解析文字中的字母）、生成规范 `answerText`、校验所有题型。
- 多选必须至少 2 个合法且不重复的选项 key；单选必须恰好 1 个；显式多选单答案记为 `MULTIPLE_SINGLE_CHOICE`、`conflict=true`，不静默改为单选；旧 `answerText` 与结构化答案不同记 `ANSWER_TEXT_MISMATCH`。
- `service.ts` 的 `applyAnswerContractToImportQuestion` 在质量后检/提交前/快速模式统一执行：冲突、答案文本不一致、非法 key 不会被保留为 `active + ready`；缺答案与题型冲突分开处理，不再把冲突折成 `missing`。
- `store.ts` 题目创建/更新接入同一契约（结构化优先、严格文本回退、规范化 `answerText`、非法答案 `autoGradable=false`）；AI 变式/补答/相似题严格模式拒绝多选单 key、单选多 key、`answerText` 不一致、解析明确引用错误选项的候选。

### 来源解析与文档提取

- `parseSourceQuestions` 重写：答案与解析分离，支持跨行答案、`A、C`/`AC`、`正确答案：A。解析：B项错误`（只取 A）、判断题、表格 `|` 选项/答案行；识别章节标题并隔离重复题号；解析并应用文末集中答案区（`参考答案：1.A 2.AC`、区间、`| 题号 | 答案 |` 表）；无法消歧时不串题。
- Word 表格展开为 `题号 | 题干 | 选项A–D | 正确答案` 行后进入同一答案解析器；显式“（多选）”但只有 A 的题保留 `type=multiple, choice=["A"]` 并进入冲突。
- 新增 `src/host/document-text.ts`：UTF-8/UTF-16LE/BE（含 BOM 与明显 NUL 交替）/GB18030 解码；DOCX 保留表格行与单元格 ` | ` 分隔；PDF 多栏保守阅读顺序（含空页 `第 N 页` 标记）；XLSX 按 read-excel-file v9 的 `[{sheet,data}]` 读取。
- `importer.ts` 与 `import-source-repair.ts` 改用共享提取：DOCX 表格、PDF 同一阅读顺序、XLSX/CSV/HTML 来源可回查；`textFromBuffer` 解码与表格格式统一。

### 文件识别、入口与 Android 分块上传

- 新增 `src/shared/import-file-identity.ts`：文件头/OOXML 结构优先，其次扩展名/MIME；支持 Android 无后缀、`.bin/.tmp`、`octet-stream`、WPS MIME、伪扩展名；普通 ZIP 与旧 Office 明确拒绝。客户端对歧义文件不再提前拒绝，Host 按字节识别并保存规范扩展名。
- Host `startImportJob`：保存前嗅探格式，替换错误后缀；文本分支使用共享解码；上传会话统一消费后再进入导入。
- 新增 `src/shared/import-upload.ts` + `src/host/import-upload-host.ts`：默认 384KiB、3 字节对齐、增量 CRC32（第一遍 `File.slice` 算整文件 CRC，第二遍逐块上传）、严格 base64 长度/分块/整文件 CRC/大小校验、Host 分片落盘与 24h TTL 清理；`imports.start` 兼容 `uploadId`。
- 客户端 ≥1MB 文件走 `startImportWithChunks`（不生成完整 base64；失败/取消清理已传分块）；小文件保持原 base64 RPC 兼容；RPC 类型新增 `imports.uploadChunk`/`imports.cancelUpload`。

### 质量后检、UI 与提示词

- `runImportJob` 全部块完成后：先保持 `analyzing`，执行 `finalizeImportQuality`（来源文档核对 → 答案契约 → 文本模式缺答案双解 → 再次契约），完成后再置 `preview_ready/partial`，避免半成品被操作。
- 新增 `qualityMode: 'quality' | 'quick'`（默认 quality；quick 跳过来源核对/双解但**仍执行**契约校验并显示明确 warning）。
- Import 预览对 `answerStatus='conflict'` 显示“题型/答案冲突”；`countImportAnswerStates` 把任何 `answerStatus='conflict'` 计入冲突。
- AI `analyzeImport`/`answerQuestions` 提示词与 schema 增加多选完整数组、题型与答案区冲突不得改题型、解析只能引用最终正确答案等规则；`questions` 分支保留 `explanation`/`sourceSection` 用于冲突检测，区分“缺答案”和“给了答案但冲突”。

### 验证与边界

- 离线：**733/733**（0 skipped）、`tsc --noEmit` exit 0、`node scripts/build.mjs` 成功、`node scripts/check.mjs` **58/58**；新增回归夹具 `test/fixtures/import-quality/`（合成 DOCX 表格、XLSX、GBK/UTF-16/UTF-8 文本、两栏 PDF、`.bin` DOCX；全部 <200KB，无真实个人信息）。
- 新增测试：答案契约 29、文档提取 24、文件识别 29、分块上传 16、来源解析 v2 9、AI 提示词/校验、题库契约 7、端到端导入质量流水线 5、夹具 12。
- **未验证**：Android 真机文件选择器/低内存 42MB 表现；Windows 真实 DSH 宿主 `officeKit` 转换与文件选择器；真实 AI provider 的新提示词效果；真实库写入/迁移。Windows CI 与 Node 离线测试不等于真机/宿主验证。
- 既有边界仍保留：扫描图片/PDF 的可提取文本有限；页面模式不做预览前缺答双解，仍走提交后后台补全；全文转写、文档分类、知识点/关系与 AI 答案区语义匹配未恢复自动执行。

## 0.23.0 — 2026-12-28

跨平台导入与移动端兼容：PDF/Office/HEIC/BMP/TIFF 改为纯 WASM/JS/宿主 `officeKit`，移除系统命令依赖；导入新增 `imports.capabilities` 与 `sourceMode`（auto/page/text）；移动端上传/下载分享/剪贴板/作答图片/布局兼容；`engines` 扩到 DSH 0.4.0-rc.1。**离线 584/584、check 56/56；未做 Android 真机（Windows 由 GitHub Actions Windows runner 验证通过）；GitHub Actions 已实际运行，Ubuntu、Windows 通过，macOS 见 Actions；未写真实数据。**

### 根因

- v0.22 的文件上传（base64）强制页面渲染：PDF 渲染写死 `/usr/bin/osascript`（PDFKit），Office 写死 `/Applications/DeepSeek Harness.app/.../libreoffice-kit` + PDFKit，HEIC/BMP/TIFF 用 `/usr/bin/sips`；非 macOS 必然失败（用户 Android/Windows 报“解析 PDF 工具不存在”）。另测试 mac-only 跳过、无 CI、engines 不匹配。
- 目标：跨平台导入可用，不依赖系统命令/原生模块。

### 后端渲染（`src/host/render.ts`）

- **PDF**：`@hyzyla/pdfium` WASM + pngjs，逐页 `page-0001.png…`，白色不透明底，scale [0.25,4]（默认 2），最多 1000 页（`PDF_TOO_LONG`“PDF 超过 1000 页，请拆分后再导入。”）；魔数允许前 1024 字节；page/doc/lib finally 释放；模块/初始化失败 `AI_RENDER_UNAVAILABLE`，坏文件/渲染失败 `AI_RENDER_FAILED`；全平台统一（含 macOS），不再用 PDFKit/osascript。
- **Office**：优先 `ctx.get('officeKit').convert({ extension, priority:'foreground', source:{key:'ds-learn:office:'+resolve(inputPath), version: sha256(file), bytes, read(signal,maxBytes)} })`（read 检查 abort、独立 Uint8Array、maxBytes+1 哨兵）→ office.pdf → PDFium。convert 错/无 PDF → `AI_RENDER_FAILED`“Word/Excel 页面渲染失败…可改用文本提取模式”。仅 darwin 保留旧 `@deepseek-ai/libreoffice-kit` legacy fallback（最终仍 PDFium）；非 darwin 不碰 `/Applications`；无引擎 → `AI_RENDER_UNAVAILABLE`“…可改用文本提取模式。”
- **图片**：HEIC/HEIF→heic-decode；BMP→bmp-js（修 macOS sips 32 位 V4/BI_BITFIELDS 偏移：40 字节 DIB 头 + 标准 BGRA mask；无 alpha 的 32 位 BI_RGB 视为不透明；ABGR→RGBA）；TIF/TIFF→utif（decode/decodeImage/toRGBA8）；pngjs 写 PNG；>2400px 最近邻下采样；5000 万像素上限；PNG/JPG/JPEG/WebP/GIF 直传；错误友好化；无系统命令。
- `getImportCapabilities(ctx?, platform)` → `ImportCapabilities {platform, page{pdf,office,images}, text{pdf,office}, imageConvert{heic,bmp,tiff}, engines{pdf,office,images}, notes}`。office 仅当 `officeKit.convert` 存在且 `await discoverRuntime()` 真（darwin 旧 loader 实际检查）；图片按模块实际可加载；text 固定 true；notes 说明 pdfium/文本降级/Office 缺失。

### RPC / sourceMode / 兼容

- `imports.capabilities`（校验 space）；`imports.start`/`imports.preview` 支持 `sourceMode: 'auto'|'page'|'text'`（默认 auto；非法写文件前 `BAD_REQUEST`；非 base64 也校验）。
- base64：textLike 原逻辑；图片 sourceMode=text → `IMAGE_IMPORT_UNSUPPORTED`；PDF/Office：page 强制渲染、失败不降级；text 强制 textFromBuffer + warning；auto 先渲染，失败尝试文本降级并写 preview.warnings“页面渲染不可用（<code>: <reason>），已改用文本提取模式：公式、版式、图片、表格和扫描内容可能无法还原。”；成功 pageMode=false、sourceKind=file、原字节保留、sourceHash 按规范化文本重算。扫描/空文本 PDF → EMPTY_TEXT；保留 PDF_PARSE_FAILED/DOCX_PARSE_FAILED/XLSX_PARSE_FAILED/PDF_TOO_LONG，其余 IMPORT_TEXT_FALLBACK_FAILED；importer 不再包 LearnError；PDF_TOO_LONG 在 auto/page 重抛不降级；page AI_RENDER_FAILED 原样，仅 AI_RENDER_UNAVAILABLE/未知追加文本建议。
- Android content URI：rawMime 统一 `split(';')[0].trim().toLowerCase()`；未知/无扩展名/.bin/.tmp 按 MIME 推规范扩展名并保存（`photo.bin`+image/heic→`photo.heic`）；officeKit extension 与图片转换从最终路径取；direct 图片 MIME 从最终扩展名映射；textFromBuffer 用规范文件名+MIME；rawMime 也传非 base64 resolveInputText。
- 失败清理：base64 在写/渲染/提取期间抛错清 uploadDir（尚未 createImportJob）；constructor 第 5 可选 `renderer` 供测试注入，旧 4 参兼容。

### 前端 / 移动端

- Import：挂载/spaceId 变化调 `api.importCapabilities`；loading/error/重试；seq+spaceId 防旧响应；失败/未知默认 auto 且不阻断；capabilities 加载中解析提示稍候；能力到达后重新校验已选文件（移除不支持 HEIC）。能力提示/文本降级风险/HEIC 不支持移除；accept 含扩展名+MIME；受限时 radio「自动（优先页面渲染）」「文本提取（兼容）」；图片/纯文本永远 auto，仅 PDF/Office 传 sourceMode；错误建议覆盖各 code 与 HEIC；validateFile 大小写不敏感/MIME 兜底/42MB/空文件/HEIC。
- 上传改 `file.arrayBuffer()`（fallback FileReader，90s 超时/onabort/error）→ `bytesToBase64` 分块（96KiB 3 字节对齐 / 32KiB btoa）→ `normalizeImportMime`（剥参数）；preview.warnings 保留；前端扩展名仍 14 种（BMP/TIFF 仅后端支持）。
- `platform-compat.ts`：`saveBlobFile` 优先 navigator.share（canShare files/File；AbortError=cancelled；其他分享失败回退）→ anchor download（Blob URL 60s revoke）；toast 仅“已发起下载/已通过系统分享发送”，不谎称已保存；Settings 备份/Reports 导出/Knowledge 讲义下载接入，不支持给可读错误。`copyTextToClipboard` clipboard.writeText → 隐藏 textarea execCommand 兜底（清焦点/选区），错误分 insecure/unsupported/denied/security/failed；Settings 诊断接入。
- Quiz 作答图片：单张 10MB 上限（FileReader 前），≤10MB 的 jpeg/png/webp 且 >1.5MB 或最长边 >2000 → Canvas 最长边 2000、JPEG 0.85（透明填白；失败/不支持/压缩更大/15s 超时回退原图；GIF/HEIC 不压缩）；仍最多 4 张。
- CSS：关键表面 color-mix 前加 var fallback；safe-area-inset-top；移动 select 42px、图标按钮 40px、tag chip × 28px；Modal 88/92vh+dvh、quiz sheet 100dvh、graph 3 处 vh+dvh；`:has` 测验外层保留但加 `.dsl-page--quiz` 回退；旧 WebView 的 hover/禁用 :has 仍仅视觉退化。

### 依赖 / CI

- 新依赖 `@hyzyla/pdfium` 3.0.1（MIT WASM）、pngjs 7.0.0、heic-decode 2.1.0（libheif-js WASM）、bmp-js 0.1.0、utif 3.1.0（全纯 JS/WASM，无原生安装）；build host external 已补；运行时仍需以依赖形式安装（非单文件独立运行）。
- `engines.dsh` 改为 `>=0.3.0-rc.5 <0.4.0 || >=0.4.0-rc.1 <0.5.0`（当前 0.4.0-rc.1）。
- 新增 `.github/workflows/ci.yml`：ubuntu/windows/macos + Node 24 + pnpm 11.28.5；frozen lockfile/auto-install-peers=false → tsc → tests → build → check。**已在 GitHub 实际运行**：Ubuntu 与 Windows 通过（提交 447acb3）；macOS 在较早运行 52287401108 通过，之后一次因 runner 排队 15 分钟超时被取消（非测试失败），以最新 Actions 结果为准。

### 验证与审查

- 已执行：`tsc --noEmit` exit 0；`node --test --test-timeout=180000 test/*.test.mjs` **584/584**（0 skipped）通过；build 成功；check **56/56**。新增 `test/import-cross-platform.test.mjs`（12）、`test/import-cross-platform-source-mode.test.mjs`（14）、`test/client-import-platform.test.mjs`（14）、`test/client-mobile-compat.test.mjs`（17），共 57；`client-navigation-reset` +2；旧 5 条 mac-only 测试解除 darwin skip。
- 纯 WASM/JS 引擎与 fixture（PDF/HEIC/BMP/TIFF）在本机 macOS Node 24 实测通过；fake officeKit 契约 + PDFium 集成测试；**未在 Windows/Android 真机运行；未做带认证 RPC live probe；DSH 0.4.0-rc.1 的 officeKit.convert 未 live 调用；legacy darwin kit 未真实转换；CI 未跑**。
- 安装：插件 remove/install → `application:"applied"`、version 0.23.0；真实库只读 601 题 / 10 quizzes / 39 attempts / 11 wrong / 563 ai_jobs / pending 0（与 v0.22 快照一致；本轮未写真实数据/AI）。
- 审查修复：backend P1 伪扩展名 .bin/.tmp+MIME（按 MIME 规范扩展名）、P1 officeKit/legacy 能力误报（discoverRuntime/实际加载）、P2 PDF_TOO_LONG 被吞/误导建议、PDF 魔数前 1024 字节、base64 失败残留目录、5000 万像素上限；B1 哈希测试改自洽、旧 manifest 仍用于 protocol replay。client P1 MIME 带参数（后端剥参数 + 前端 canonical MIME）、P2 读取超时/onabort、能力加载中解析竞态 guard；旧 WebView `:has` 布局已加回退，焦点/禁用 :has 仍可能仅视觉退化。

### 已知边界

- 文本模式可能丢公式/版式/图片/扫描/版式；纯图片/扫描 PDF 仍受 OCR/文本可用性限制。
- 剩余“已发请求后能力返回”理论竞态只保护 UI、未取消进行中请求；按类别文本可用性、纯空白 TXT、低端机 42MB 内存/Canvas 压缩真机表现、旧 WebView 焦点/禁用 `:has` 未完全验证。
- 未做 Windows/Android 真机、未做带认证 RPC live probe、officeKit.convert 未 live 调用、legacy darwin kit 未真实转换；GitHub Actions 已实际运行（Ubuntu、Windows 通过，macOS 见 Actions）；BMP/TIFF 后端支持但不在前端选择器；运行时依赖必须安装。
- v0.22 及更早历史边界保留。

## 0.22.0 — 2026-12-28

DSH 工作区绑定：设置新增「DSH 工作区」面板、工作区状态/选项/手动关联 RPC 与延迟解析 registry；解决新装插件不知道关联 DSH 工作区、工作台没有关联入口。**离线 527/527；运行时只读 probe，未执行真实 attach/ensure 写操作。**

### 根因

1. `makeWorkspaceBridge` 在插件 apply 时一次性 `ctx.get('workspaceRegistry')`，拿不到就永久 undefined；2. `ensureSpaceWorkspace` try/catch 静默；bootstrap 只对默认学习区尝试一次；3. 没有工作区状态/选择已有/手动修复 API；4. `openChat` 只说“稍后重试”；5. Settings 学习区只编辑名称/标签/说明/颜色，没有“DSH 工作区”面板；6. “不再按科目新建工作区”容易误导没有工作区入口。

### 共享 / RPC 与后端

- `WorkspaceBindingState = 'linked' | 'unlinked' | 'missing' | 'registry_unavailable'`；`WorkspaceBindingInfo {state, linked, workspaceId?, title?, path?, message?}`；`WorkspaceOption {id, title, path?}`；RPC/API `spaces.workspaceStatus(spaceId)`、`spaces.workspaceOptions(spaceId)`、`spaces.attachWorkspace(spaceId, workspaceId)`（client api `getWorkspaceStatus` / `listWorkspaceOptions` / `attachWorkspace`）。
- `makeWorkspaceBridge` 导出；有 ctx 返回 bridge，ensure/list/find/rename 每次调用时懒查 `ctx.get('workspaceRegistry')`，不再 apply 时缓存；`WorkspaceBridge` 新增可选 `list?(): Promise<WorkspaceOption[]|null>`、`find?(workspaceId): Promise<WorkspaceOption|null>`。
- registry 缺失/无 create 等抛 `LearnError('WORKSPACE_UNAVAILABLE', 明确原因, {reason})` 并 logger.warn；list 不可用返回 null；find 不可用抛错；option 映射 `{id,title,path?}`（path 仅 registry 实际提供）。**真实 DSH Workspace 对象只有 id/title/时间/sessions，无 path getter**，真实 linked 状态只返回 workspaceId+title。
- `ensureSpaceWorkspace(space, strict=false)`：已有 workspaceId 先 verify（find/list）；linked 保持不替换（手动绑定不被自动专用工作区覆盖）；missing → 自动重建；registry_unavailable 保留旧绑定但记录错误状态；失败记录 workspaceErrors/workspaceErrorStates，非严格返回最新 space 不崩，strict 抛 WORKSPACE_UNAVAILABLE。bootstrap / spaces.create 非严格；spaces.ensureWorkspace strict。
- **竞态修复（审查 P1）**：所有 await 后重新读取当前 space；若 workspaceId 已从 snapshot 变为另一个值（用户 attach ws-2 或并发 ensure 胜出）则不覆盖、清错、返回当前绑定；仅当前仍为空/原 stale id 时才写回自动创建结果；verify 后同样先检查；并发 ensure 先写者保留。
- `spaces.workspaceStatus` 先 ensure 自动修复再校验，返回四态（linked 带 workspaceId/title/(path 有则)；unknown 验证降级返回 linked+旧 id/名称；unlinked 附原因；missing 保留旧 id；registry_unavailable 说明重启/重试）。`spaces.workspaceOptions` 校验 space，返回 registry 全部工作区（按 id 去重保首个、按 title zh-CN + id 排序）；不接受客户端路径；registry 不可用抛 WORKSPACE_UNAVAILABLE；`loadRegistryWorkspaceOptions` 统一去重。`spaces.attachWorkspace` 空参数 BAD_REQUEST、不存在 WORKSPACE_NOT_FOUND、已被其他学习区占用 WORKSPACE_ALREADY_BOUND（带占用 spaceId）、registry 不可用 WORKSPACE_UNAVAILABLE；只写 `spaces.workspace_id` + 审计 `space.workspace.attach`（diff old/new/workspaceId/title/path?）；不改工作区标题/文件、不搬数据；返回最新 status。

### Settings UI 与 openChat

- Settings「学习区」新增「DSH 工作区」面板（名称/说明/颜色/标签表单上方）：进入/切换 activeSpace 自动加载 status；loading/error/重试；seq 防旧响应、activeSpaceIdRef 校验；操作 lock+seq 防重复；切换 space 清空状态。
- 四态分层：linked 绿色「已关联」+ 工作区名/path(有则)/workspaceId + 「重新检测」「更换工作区」；unlinked/missing 警告 + 原因 + 「自动创建学习工作区」「选择已有工作区」「重新检测」；registry_unavailable 只显示原因 + 「重新检测」，隐藏创建/选择。
- 选择已有工作区：下拉列全部选项（title — path；含加载/失败重试/空选项），按 id 去重；选中后「关联工作区」，busy/无选择禁用；attach 成功 refreshSpaces + 重载 status + toast「已关联 DSH 工作区。」；ensure 仅当原本 unlinked/missing 且 workspaceId 变化才 toast「已自动创建并关联 DSH 工作区。」，否则「已重新检测到工作区。」；失败 inline + toast。重新检测开始即清错误、成功清旧错并收 picker/清选择；状态切 linked/registry_unavailable 自动收 picker。
- openChat 保留自动 ensureWorkspace；抛错或返回无 workspaceId 统一提示「当前学习区还没有关联 DSH 工作区，请到 设置 → 学习区 → DSH 工作区 重新检测/自动创建/选择已有工作区」。说明文案：学习区与 DSH 工作区绑定；题库/资料按会话标签聚合；未关联可在本页修复；修改名称不搬数据；绑定用于会话/导师/上下文；选择已有工作区不改其文件。不改 DSH 源码；未用 GUI 验证。

### 运行时 probe / 真实快照 / 验证

- `remove_bundle` + `install_bundle` → `application:"applied"`、version 0.22.0；`app.bootstrap` version 0.22.0；`spaces.workspaceStatus` → `{state:'linked', linked:true, workspaceId:'731d487e-1ec0-4e5d-a5c3-63f628275cb5', title:'DS Learn · 我的学习区'}`（无 path）；`spaces.workspaceOptions` → 6 个：大肥鱼的家 / 开发 / AIsp / default-workspace / DS Learn · 我的学习区 / dsh_orb。**未执行真实 attach/ensure 写操作，真实绑定未变。**
- 真实库只读：user_version=12、integrity ok；601 questions / 10 quizzes / 39 attempts / 11 wrong attempts / 563 ai_jobs / pending 0；spaces 1（我的学习区绑 731d487e…）；最新 quiz `2026-12-28T03:29:58.810Z`、最新 ai_job `2026-12-28T01:45:36.978Z`（用户继续使用，非本轮写入）。本轮只读 RPC 触发既有 bootstrap 轻量维护，未创建题目/测验/作答、未调用真实 AI 模型、未改绑定。
- 离线：`tsc --noEmit` exit 0；`node --test "test/*.test.mjs"` **527/527** 通过（0 fail/skip/cancel/todo）；build 成功；check **45/45**；新增 `test/workspace-binding.test.mjs`（8）、`test/client-workspace-binding.test.mjs`（7）。

### 已知边界

- registry_unavailable 时只能重试/重启 DSH（不提供选择）；真实 DSH 对象不提供 path 时 UI 不显示 path；选择已有工作区仅改绑定不搬数据/不改工作区文件，内容仍属当前学习区按标签聚合；不会重复绑定同一工作区；需刷新页面加载新客户端 UI（未用 GUI 验证）；如新装初始化时 registry 尚未就绪，bootstrap 不崩，进入设置点重新检测/自动创建即可；手动 attach 优先于迟到的自动 ensure。

## 0.21.0 — 2026-12-28

测验首页返回滚动复位 + 顶栏 sticky 防御。用户澄清是**作答/结果页点击「返回测验首页」**后顶部菜单消失，不是返回 DSH；根因是实际滚动容器/window 未被复位、shellbar 非 sticky。**离线 512/512；真实库本轮只读、未写真实内容。**

### 根因与修复

- 路径：`ReviewView.onHome → resetToSetup → stage=setup → SetupView`；不调用 `exitLearn` / `selectPanel`，Learn shellbar 本来无条件渲染。之前两次只复位 `.dsl-main.scrollTop`，但实际滚动在 DSH 外层容器/window，`window` / `document.scrollingElement` / 外层祖先从未复位，且 `.dsl-shellbar` 非 sticky；返回较短测验首页时保留结果页滚动位置，顶栏看似消失。
- `Quiz.scrollPageTop` 与 `LearnFrame` `useLayoutEffect` 现在复位 main + 向上所有 scrollable ancestors（`parentElement` chain，guard 64）+ `ownerDocument.scrollingElement` + `window.scrollTo({top:0,left:0,behavior:'auto'})`（try / typeof window，兼容 SSR）。
- SetupView / TakingView / ReviewView mount 都调用 `scrollPageTop`（3 处）→ 返回测验首页时归零所有滚动。
- `.dsl-shellbar` 增加 `position:sticky; top:0; z-index:var(--dsl-z-sticky)` 防御；移动 `.dsl-mobile-top` 原 sticky。
- 不改 DSH 源码；v0.20 的 native 非空会话/leading 入口仍在（用于真正的返回 DSH 路径），不是这次根因。

### 验证

- 已执行：`tsc --noEmit` exit 0；`node --test "test/*.test.mjs"` **512/512** 通过（0 fail/skip/cancel/todo，约 24.9s）；build 成功；check **45/45**。新增 `test/client-viewport-scroll-reset.test.mjs`（3：scrollPageTop 与 LearnFrame effect 执行，main/outer/scrollingElement/window 全归零；shellbar sticky）并更新 `test/client-navigation-reset.test.mjs`（10）。
- 真实库只读：600 题 / 5 quizzes / 24 attempts / 12 wrong attempts / 460 ai_jobs / pending 0；今日 AI 1 次、estimatedCost 0.001475（新一天探针）；**本轮未写真实内容**；runtime probe 0.21.0。

### 已知边界

- 需刷新页面/必要时重启 DSH 看 UI；若仍复现才查根组件/宿主异常，但本次已覆盖实际滚动容器与 sticky 视觉保底。
- v0.20 及更早历史边界保留。

## 0.20.0 — 2026-12-28

导入内容硬删除相关作答/测验历史 + 顶栏/退出导航修复。用户澄清“错题”指**题目本身错了**、不是用户答错，因此删除导入内容时硬删除关联 attempts/quiz_items，不再保留错题历史（不可恢复，二次确认）。**离线 509/509；本轮未执行真实删除。**

### 导入删除

- `importContentBlockers` 移除 attempts/quiz_items 阻断；`canDeleteContent` 不再因做题/测验引用受阻（保留 running 任务、共享节点外部引用等真实 blocker）。
- `getImportDeleteImpact` 新增 `history {attempts, wrongAttempts, quizItems, quizzes}`；`wrongAttempts` 排除 pending/unanswered，仅定稿 score<0.5；messages 明确“删除 X 条作答（其中 Y 错题）、Z 测验条目、M 场重算或删除空测验”。
- `deleteOwnedImportContentTx` 硬删除归属题目（FK cascade attempts/quiz_items）；受影响 quiz：无剩余 item→删 quiz/report；active→清 draft_answers/draft_meta 中 deleted keys、total 剩余数；submitted/graded/analyzed→`rebuildQuizReport(invalidateAnalysis:true)` 重算 score/total/status/report；counts/historyCleaned 写 audit/warning；kids detach/edges/nodes/docs 清理保留；shared node blocker 仍阻断。
- UI：删除记录与内容选项说明“同时删除相关作答/测验条目，错题不保留”，新增 history note、blocker/禁用逻辑；record-only 仍可用。
- 只读 impact：高数批 `canDeleteContent=true`、`blockers=[]`、history attempts5/wrong5/quizItems5/quizzes1；政治经济学批 17/7/17/4；未执行真实删除。
- 审查：后端 PASS 无 P0/P1；P2 分析在途 stale aiAnalysis 已修（analyze revision/校验、删除后丢弃旧分析 `QUIZ_STALE`）；UI P1 已修；错误题 pending 不计数已修。

### 顶栏与退出导航

- 确认 DSH 原生 ConversationHeader 对空会话 `hideChrome=blank`，native 标题/tabs 隐藏；不修改 DSH 官方源码。
- `exitLearn`/`onExit` 修复：`pickNonBlankExitSessionId` 优先最新 `blank===false`，过滤当前 workspace/archived/subagent/side；`openNonBlankExitSession` async await `uiWorkspace.openSession`，成功后 `ctx.layout.selectPanel(null)`，失败/无目标 fallback。
- 移除旧重复入口 `conversation.session.header.actions` 与 hero 旧注册；仅保留 `conversation.header.leading` 常驻「学习工作台」按钮（blank 也显示）；`LearnFrame` root onExit/exitLearn 均用 helper。

### 验证

- 已执行：`tsc --noEmit` exit 0；`node --test "test/*.test.mjs"` **509/509** 通过（0 fail/skip/cancel/todo，约 23.2s）；build 成功；check **45/45**。新增 `test/import-delete-history.test.mjs`（4）、`test/quiz-analyze-stale.test.mjs`（2）及更新 navigation/deletion/import-state 等。
- runtime probe 0.20.0；真实库只读：600 题 / 5 quizzes / 24 attempts / 12 wrong attempts / 460 ai_jobs / pending 0；本轮未删除任何真实导入、未写数据。

### 已知边界

- `importContentBlockers` 仍可能因共享知识点外部引用阻止整批（当前两批次 nodes=0 无此 blocker）；删除有作答/测验引用的题会删除相关作答与错题，旧测验分数会重算/删除（不可恢复，UI 二次确认）；active quiz 会去除被删题目并清 draft；不保留错题历史（用户明确）。
- 顶栏实际 UI 需刷新后验证（本轮未用 GUI）；DSH 原生 `hideChrome` 行为仍由 DSH 决定。

## 0.19.0 — 2026-12-28

导入时可选 AI 相似题 + 多选显示按选项顺序：预览 footer 新增默认勾选的相似题开关；多选答案按选项声明顺序显示（BAC → ABC），判分不变。**离线 496/496；本轮未写真实数据、未提交真实导入。**

### 导入时可选 AI 相似题

- `imports.commit` 新参 `generateAiSimilar?: boolean`（默认 `true` → 内部 `similarPerQuestion=1`；`false` → 0；非布尔 `BAD_REQUEST`）；shared/rpc 与 client api `commitImport` 第 5 参默认 true，仅 false 才传。
- Import 预览 footer checkbox「同时生成 AI 相似题」默认勾选、提交/控制中禁用；文案“每道原题最多生成 1 道…不勾选时只做分类与缺答案 AI 补全，不生成相似题”；确认提交传 `wantsAiSimilar`；打开预览（含从解析恢复/查看结果/继续核对）重置 true，成功也重置 true；成功 toast 在 `enrichmentStarted` 与无补全两个分支都标 `（未生成 AI 相似题）`。
- 后端 false 时 enrichment `perQuestion` / `requested=0`，done 且不产生相似子题；分类/缺答案补全仍正常（per=0 仅跳过 similar phase）；已完成后手动 AI 补全 0–3 不变；默认 true 保持旧行为；旧数据/已有相似题不回溯。
- 独立 UI 审查 P1 已修：从其它入口打开预览重置 checkbox、无补全 toast 也显示未生成相似题。

### 多选显示按选项顺序

- 根因：`handleChoiceChange` 按点击顺序追加 choice（BAC）；判分 `normalizeChoice` 排序+Set 仍正确；`YourAnswerView` 的 `ChoiceAnswerView` 按原数组顺序渲染。
- 新增 `orderChoiceKeys(keys, options)`：按选项 key 声明顺序（trim/大写/去重；未知键末尾稳定 `localeCompare`；无声明的选项按 A/B… fallback）；用于 `handleChoiceChange` 保存前与 `ChoiceAnswerView` 渲染（用户答案和正确答案共用）；历史 BAC 自动显示 ABC，无需数据迁移；判分逻辑不变。
- `test/client-quiz-sheet-types.test.mjs` 覆盖 BAC / lower / duplicate / unknown / custom option order + source wiring。

### 验证

- 已执行：`tsc --noEmit` exit 0；`node --test "test/*.test.mjs"` **496/496** 通过（0 fail/skip/cancel/todo，约 23.0s）；build 成功；check **45/45**。新增 `test/import-similar-choice.test.mjs`（3：false/per0/done/no similar child；默认 true=1、显式 false=0、非布尔 BAD_REQUEST）、`test/client-import-similar-option.test.mjs`（2）并更新 client quiz tests。
- 真实库只读 probe（新一天）：AI usedToday=0 / estimatedCost=0；未提交任何真实导入，未改历史答案/相似题；当前数据仍 600 题 / 4 quizzes / 19 attempts / 459 ai_jobs；runtime probe 0.19.0（本轮未写真实数据）。

### 已知边界

- 导入选项仅控制本次相似题，不影响分类/补答；AI 不可用/失败照旧失败。
- 多选排序不改变判分；历史 attempt 展示修复但原始 stored click-order 不迁移（显示层归一）。
- v0.18 及更早历史边界保留。

## 0.18.0 — 2026-12-27

会话标签全局管理：顶栏会话标签内新增「管理标签」，可查看 usage、重命名/合并、删除当前学习区所有引用（会话/Docs/题目/知识点/测验/activeTag 与未提交 import previews）；解决“会话标签无法删除、改会话标签内容不继承”。**离线 490/490；本轮只读 probe，未写真实标签数据。**

### 根因与方案

- 根因：`session_meta.tags` 与内容 tags（questions/docs/nodes/quizzes config.tag）独立；`tagSession` 只更新 session_meta；`listAllTags` 还包含 session_meta、docs、activeTag；无全局删除/改名/迁移 API；题目/资料无 sessionId；新会话继承 activeTag，不随改会话标签自动更新。方案 A：标签作为**当前学习区（workspace）全局范围**管理。

### 后端

- `listTagUsage(spaceId)`：按当前 space 的 `session_meta.tags` ∪ `knowledge_docs.tags` ∪ `activeTag` 汇总每个 tag 的 sessions/questions/docs/nodes/quizzes 计数，中文排序。
- `renameTag(spaceId, from, to)`：事务内替换并去重 `session_meta.tags`、`questions.tags`、`knowledge_docs.tags`、`nodes.tags`、`quizzes.config.tag`、`settings.activeTag`；`to` 已存在则合并；审计 `tag.rename`。
- `deleteTag(spaceId, tag)`：事务内从上述所有引用移除（`quizzes.config.tag` 字段删除）；`activeTag` 若等于被删标签则清空；审计 `tag.delete`。
- RPC：`tags.usage` / `tags.rename` / `tags.delete`。
- 同步迁移当前 space 所有 `import_batches.proposal` 的 questions/nodes/documentPlan/root tags、`import_batches.document_plan.tags` 与 `import_chunks.analysis` 中 tags，避免待提交/暂停预览提交或续跑时旧标签复活；非法 JSON 安全跳过；跨 space 隔离。
- `tagSession` 语义保持**只改成员**，不自动迁移内容。

### UI

- 顶栏「会话标签」Modal 新增「管理标签」入口；`TagManagerModal` 显示 usage（`N 会话 · N 题 · N 资料 · N 知识点 · N 测验`），支持 inline 重命名（空/同名禁用、目标已存在提示合并）、删除二次确认（不可恢复、内容保留仅解除关联）、loading/error/retry/防重；busy 时禁止关闭/返回/ESC；成功后 `refreshSpaces` + reload 会话草稿/usage。
- 会话标签 chip × 文案改「从该会话移出」；Modal 说明“重命名会迁移所有引用，删除会移除引用；这里只调整会话归属，已有内容用管理标签”。
- 保存会话标签后，若当前 activeTag 属于旧标签且被移除 → 自动切到新标签/清空；新对话继承最新 activeTag；`saveSessionTags` 同步 ref lock + 保存中禁用输入/加标签/建议/保存；新会话创建 `tagSession` 失败 toast、读取最新 activeTag。

### 验证

- 已执行：`tsc --noEmit` exit 0；`node --test "test/*.test.mjs"` **490/490** 通过（0 fail/skip/cancel/todo，约 29.7s）；build 成功；check **45/45**。新增 `test/tag-management.test.mjs`（2：usage/rename/merge/delete/audit/跨 space；未提交 import proposals/chunks 迁移）、`test/client-tag-management.test.mjs`（14）及契约回归。
- 后端复审 P1（未提交 import proposal/chunk 旧标签复活）已修并测试；UI 复审 P1（busy 关闭 / 保存竞态 / 新会话静默失败 / 文案）已修。
- 真实库只读 probe：activeTag=`数学`，tags=`[数学, 政治经济学]`；usage：数学 1 session / 114 questions / 1 doc / 10 nodes / 1 quiz；政治经济学 1 / 454 / 1 / 5 / 3 quizzes。当前库 600 题 / 4 quizzes（usage 1+3，可能含用户新做）/ 19 attempts / 459 ai_jobs；本轮未改真实数据。
- 安装：v0.18.0 已安装（plugin manager 显示 restart-required，但 runtime probe version = 0.18.0），页面刷新后生效。

### 已知边界

- 会话上移出标签只变更归属，不移动内容；内容改名/删除必须用全局「管理标签」；删除解除标签但保留内容；只对当前 space 操作；标签归属仍按内容 tags / quiz config，不是 sessionId 所有权。

## 0.17.0 — 2026-12-27

测验题型顺序与答题卡分组：新创建测验统一按题型顺序稳定排列，答题卡按题型分组并显示组内已答/未答；旧/进行中测验不改顺序。**离线 474/474；真实库本轮未写入。**

### 改动

- `store.ts` 新增稳定 `sortQuizQuestionsByType`（共享顺序 single → multiple → true_false → fill → numeric → short → calculation → essay，未知题型末尾、组内保持相对顺序）；`selectQuizQuestions` 所有路径（普通随机、`wrongFirst`、`typeCounts`）最终按题型稳定排序；`wrongFirst` 只在同题型组内错题优先，不再跨题型把错题提前；`typeCounts` 配额/数量不变；`createQuiz` 显式 `questionIds`（含 AI 变体补足路径）也按题型稳定排序；旧测验/历史 `getQuiz` 仍按 `quiz_items.position` 原序，不迁移、不重排（回归测试）。
- 新增 `src/client/pages/quiz-sheet.ts`（`groupQuestionsByType` / `QUIZ_TYPE_LABEL` / `QUIZ_TYPE_ORDER`）按题型分组、保留全局 index、只显示有题型的组；`Quiz.tsx` 桌面+移动答题卡改为 `.dsl-quiz-sheet-sections`，每组 header 显示题型名 + `N 题 · 已答 x / 未答 y`；题号按钮仍按全局题号，`is-current`/已答/标记状态不变，`aria-label` 含题型；桌面 `.dsl-quiz-sheet-card` 增加 `max-height` / `overflow-y:auto` 防止 60 题 / 8 题型时底部不可达；移动端保持横向滚动并加分组间距。
- 测试：新增 `test/quiz-type-order.test.mjs`（4）（canonical order、typeCounts、wrongFirst 组内、显式 questionIds 组内原顺序、旧 quiz position 不改）与 `test/client-quiz-sheet-types.test.mjs`（3）（分组/标签/aria/section 源码契约）；更新 `test/v013-backend.test.mjs` 旧“wrong multiple globally first”断言为“single type first, wrong multiple inside multiple group”。

### 验证

- 已执行：`tsc --noEmit` exit 0；`node --test "test/*.test.mjs"` **474/474** 通过（0 fail/skip/cancel/todo，约 31.1s）；build 成功；check **45/45**。
- 独立 UI 审查 PASS；P1（桌面长答题卡内部滚动已修、旧题序测试已补）已修；共享常量重复维护为低风险，已通过双份测试保持一致。
- 当前真实库未写入（仅代码/安装）：约 600 题 / 3 测验 / 14 attempts / 456 jobs；`ai.budget` 仍 usedToday 456 / estimatedCost 1.446095；`app.bootstrap` runtime version 为 0.17.0。

### 已知边界

- 已有进行中/历史测验不改顺序；只有新创建测验按题型顺序；题目主区仍显示当前题 Badge + 全局第 N 题；题型顺序固定，缺类自动跳过。
- 共享题型常量在 host/client 两份维护（双份测试保持一致）；v0.16 及更早历史边界保留。

## 0.16.0 — 2026-12-27

原文修复 + 取消每日 AI 次数上限 + 真实 AI 花费估算：修复 page 窗口截断导致“原文有答案但答案丢了”的导入残题；移除所有每日额度阻断；按模型与北京时间峰谷价估算人民币花费（估算非账单）。

### 根因与原文修复

- 根因：page 窗口切在题目中间（例：第 7 页 q2 只有 A/B，C/D 和答案 C 在下一页开头被丢）；后续 AI 对残题重解产生 missing/conflict；官方原文里答案本来完整。
- 新增 `src/host/import-source-repair.ts`：自包含 DOCX（zip EOCD / central directory + zlib inflate + document.xml；不依赖 mammoth；修打包 `Dynamic require of url`）、PDF（unpdf）、TXT/MD 文本提取与 source parser；解析题号/单选多选判断/计算简答、A–H 选项、正确答案/参考要点答案/课本要点答案/要点答案、多小问 `(1)(2)…` 拆分；截断标记仅匹配明确页截断文字（避免“截断误差”误伤）。
- `imports.repairSource` RPC；提交前自动从原文修复 preview；manual 答案不覆盖、完整题不改；恢复题干/选项/答案，置 `material`/`ready`/`active`、清 draft；多小问/主观题有处理；enrichment `answerTargetIds` 持久化、重复 repair 幂等、`answers.total` 保持 54；修复后无缺失时 `state=done` / `retryable=false`。
- UI：Import 批次新增「从原文修复缺题」按钮（有 missing/conflict 且非 enrichment active；loading/防重复/inline 错误/成功 toast「从原文匹配 X 题，修复 Y 题，仍缺 Z 题」/await 刷新列表+花费+preview，保留选择）；旧 `budgetBlocked` 进度不再显示 `callsUsed`/`budgetLimit` 分数；全局 client 不再显示额度/预算文案；ExplanationModal/Bank 文案改“产生花费 / AI 服务受限”。
- 真实 repair 多次：首次 matched 69 / updated 39 / skipped 31 / remaining 2；解析增强后 matched 26 / updated 26 / remaining 0；统计修复后 matched 24 / updated 24（true_false options 反复问题）；最终幂等 matched 0 / updated 0 / skipped 0 / remaining 0。最终最新批 241 题全 active：`material` 207 / `ai_verified` 32 / `ai_adjudicated` 1 / `manual` 1；全局 `missing=0` / `ai_conflict=0` / `needs_review=0`；enrichment `done`、answers 54/54/0/0、classification 241、similar created 217 / duplicates 11；历史 7 missing + 2 conflict 已恢复。
- 例子：`q_2f3e6797` 原只有 A/B → 现 A–D + 答案 C；计算题 `q_d312` 从“题干在本页被截断”恢复为完整“（2）甲公司流动资本…年周转价值总额多少万元？”+ 原文要点答案；名词解释 `q_1e7f…` 用 `课本要点答案` 修复。
- 边界：纯图片/无文本扫描件不保证 source repair（仍回退既有 AI 路径）。

### 取消每日次数上限

- 移除 `ai.ts` / `service` 全部 `dailyAiLimit` / `remainingToday` / `AI_BUDGET_EXCEEDED` 阻断（callJson、导入分析/补齐、自动确认、解析、知识点 worker 等）；`dailyAiLimit=0` 不再关闭 AI；Settings 不显示/不保存该控件；`budgetBlocked` / `budgetLimit` 仅 legacy 兼容、不再阻断、新状态 false；旧 budgetBlocked 文案改“AI 服务异常”。v0.12/v0.14 历史章节的预算阻断描述为当时行为。
- 取消的是每日调用次数上限，不是无限免费：真实 AI 调用仍计量并估算花费。

### 真实价格花费（估算）

- 新增 `src/shared/ai-pricing.ts`，口径对齐 `~/.dsh/profiles/desktop/tools/day-cost.js`：价格 元/百万 tokens；flash / v4-flash idle {hit 0.02 / miss 1 / out 4}、peak {0.04 / 2 / 8}；v4-pro idle {0.15 / 4.5 / 13.5}、peak {0.3 / 9 / 27}；北京时间工作日 9–12、14–18 为 peak，周末 idle；miss = input + cacheWrite、hit = cacheRead、out = output，除 1e6；provider 前缀/version 后缀按已知模型最长前缀匹配，未知回退 flash。
- `AiBudgetInfo` 新字段：`usedToday` / `runningToday` / `failedToday` / `resetAt` / `inputTokens` / `outputTokens` / `cacheReadTokens` / `cacheWriteTokens` / `totalTokens` / `estimatedCost`（无 `dailyLimit` / `remainingToday`）。Settings / Import 显示「今日 AI 花费」人民币估算（<1 四位、≥1 两位，如 ￥1.45）+ 今日调用次数 + “按当前模型价格估算，实际账单以服务商为准”；不再显示 token 花费/额度控件；隐藏 token 仅内部估算。
- 当前真实 `ai.budget` 快照：`usedToday=456`、`estimatedCost=1.446095`（input 521085 / output 229947 / cacheRead 261120 / cacheWrite 0 / total 1012152；今日历史 runs 456；`resetAt=2026-12-27T16:00:00Z`）。**估算非账单。**
- 当前真实库：questions 600（312 原题 + 288 AI 子题）、quizzes 3、attempts 14、ai_jobs 456（done 429 / failed 27）、pending 0 / missing 0 / conflict 0；answer_source `material` 219 / `ai_verified` 73 / `ai_adjudicated` 15 / `manual` 5 / `ai_generated` 288；最新批 done 54/54。真实修复写入过数据（非只读）；备份 `/tmp/dslearn-v016-pre-repair-20261227-215616.sqlite`。

### 验证

- 已执行：`tsc --noEmit` exit 0；`node --test "test/*.test.mjs"` **467/467** 通过（0 fail/skip/cancel/todo，约 37.9s）；build 成功；check **45/45**。新增 `test/ai-pricing.test.mjs`（3）、`test/client-import-repair.test.mjs`（4）、`test/import-source-repair-bundle.test.mjs`（2）、`test/import-source-repair.test.mjs`（11）及回归。
- 独立审查：后端 P1（宽泛“截断”误伤）/ P2（模型版本后缀价格）已修；UI P1（旧限额文案 / 修复与 enrichment 竞态 / 刷新时序 / 预算标题重复）已修；测试复核 PASS（低风险：未加 `dailyAiLimit=0` 的 autoConfirm/explain/import enrich 直测，docx 跨页主测试是 txt fixture；真实修复已验证）。
- 安装：v0.16.0 已构建并重载插件（`application:"applied"`，version 0.16.0；两个 include 均 `enabled=true / fiberPhase=active`），页面刷新后生效。

### 已知边界

- 纯图片/无文本扫描件不保证 source repair（仍回退既有 AI 路径）；真实修复已验证但未覆盖所有扫描排版。
- 价格是估算、实际账单以服务商为准；取消每日次数上限不等于免费；`budgetBlocked`/`budgetLimit` 仅 legacy 兼容字段，不再阻断。
- v0.15 及更早历史边界保留。

## 0.15.0 — 2026-12-27

详细解析 + 错题知识点自动归类 + Q5 真实数据修正；修复页面切换后滚动未复位导致的顶部导航“消失”。**真实库已迁至 v12，执行了真实 AI 解析/知识点归类与 Q5 修正/改判（非只读）；离线 445/445。**

### 导航与数据（v12）

- LearnFrame 在 view / space / activeTag 变化时立即复位 `.dsl-main` 的 `scrollTop=0`；shellbar / mobile-top 仍无条件渲染；新增 `client-navigation-reset` 测试。DSH 原生空会话 `hideChrome` 是宿主行为，本插件未改 DSH。
- 迁移 v12：新增 `explanation_docs`、`question_knowledge_runs`、`nodes.aliases`、`questions.knowledge_mode`、`question_nodes` 新列（space_id / origin / role / confidence / weight / run_id / created_at）回填；旧数据无损（142 题 / 5 attempts / 1 quiz 等）。

### 详细解析

- 新增 AI `explainQuestion` → 结构化 `ExplanationDoc`（goal / given / formulas / steps what-why-math-result / verification / commonMistakes / finalAnswer / answerCheck / knowledgePoints；面向基础薄弱、禁跳步、独立推导、矛盾必须 `contradicts`）；提示词提醒 JSON 中 LaTeX 反斜杠双写（explain-v2）。
- `explanations.get` / `explanations.generate`：内容哈希缓存、`force`、并发单飞、失败不缓存、跨 question / quiz_item / import 共享、目标权限校验。
- Quiz 逐题、Bank/错题详情、Import 预览「详细解析」+ 共享 `ExplanationModal`（加载/错误/重试/重新生成二次确认/答案冲突或不可解警示/公式 MathText/移动端/a11y/关闭后不取消生成）。`needs_review` / `contradicts` 不自动入库知识点；缓存命中后补齐入库。
- 真实：Q1 详细解析 4 steps / 5 formulas / 2 verifications / 5 mistakes / `agrees` / `ready`；再次 get/generate `cached=true`、0s、AI job 不增加；Q5 修正后 6 steps / 3 formulas / 3 mistakes / `agrees` / `ready`；前面 2 次失败是缺少 JSON 转义提示所致，保留 failed logs；旧 Q5 `contradicts` 缓存保留历史哈希、当前 target 不用。

### 错题知识点自动归类

- 错误定稿（客观 code、AI 批改、人工改判、练习）入队 `question_knowledge_runs`；worker（10s timer + backfill kick，CAS/单飞、stale running 回收、兼容 manual/归档/预算）用 AI `classifyWrongKnowledge` 提炼高置信知识点；统一 ingest 节点/别名去重（同 space，NFKC），写 `question_nodes`（`origin=ai`）；高置信 primary 自动建/复用并关联；入队时捕获 `scopeTag`（数学）；改判正确取消 queued/running 且 worker 返回后复查不写；成功后回填 `quiz_items` 空 knowledge 快照并重建 `quiz_reports`（保留 aiAnalysis）；`questions.backfillWrongKnowledge` RPC。
- 真实：backfill 4 道错题 → 4 runs applied / 4 nodes / 4 links；Q5 改判自动归类后共 5 错题已归类；nodes 全部 concept / confirmed / tags ["数学"] / `ai_generated=1`；Q1 3 links、Q5 4 links、其余各 1；`nodes=10`、`question_nodes=10`；`explanation_docs=3`（2 ready + 1 needs_review 旧 Q5 contradicts）；详细解析的高置信知识点也会入库（与 auto-classify 单主点不同）。

### Q5 数据修正与改判（真实操作）

- Q5 `q_fe380917…`（lim...=3/2）原 answer/rubric/answerText=0 错误，学生填 0 被误判对；经 RPC 修正 answer/rubric=3/2、`answerText=$\frac{3}{2}$`、`answerSource=manual`；同步 `quiz_items` 快照；`quizzes.regrade` 该题 score 0；当前该测验 report 0/5、correct0 / wrong5 / accuracy0、`status=graded`（旧 `aiAnalysis` 已清空）。
- 当前真实库只读核对：142 题 / 1 quiz / 5 attempts / 1 report / 10 nodes / 10 question_nodes / 5 applied knowledge runs / 3 explanation_docs / 122 ai_jobs；原题 answer_source 为 `ai_verified` 41 / `ai_adjudicated` 14 / `material` 12 / `manual` 4（AI 子题 71 `ai_generated`），142 题全部 active；`question.explain` 3 done / 2 failed，`question.knowledge_classify` 5 done；今日 122/500、running 0。备份：`/tmp/dslearn-v015-pre-20261227-205928.sqlite`（迁移前）、`/tmp/dslearn-v015-pre-q5fix-20261227-210541.sqlite`（改 Q5 前）。

### 验证

- 已执行：`tsc --noEmit` exit 0；`node --test "test/*.test.mjs"` **445/445** 通过（0 fail/skip/cancel/todo，约 27.9s）；build 成功；check **45/45**。新增 `test/ai-explanation-knowledge.test.mjs`（5）、`test/client-explanation-modal.test.mjs`（15）、`test/client-navigation-reset.test.mjs`（5）、`test/v015-explain-knowledge.test.mjs`（13）及回归。
- 独立审查：provider PASS、migration PASS、UI 3 P1 已修、后端 P1（改判正确 running 仍入库）+ P2 已修、测试复核 2 中风险（缓存命中不补链、needs_review 自动入库）已修；全量 445。
- 安装：v0.15.0 已构建并通过 `plugin_manager` `remove_bundle` + `install_bundle` 安装（`application:"applied"`，version 0.15.0；两个 include 均 `enabled=true / fiberPhase=active`），页面刷新后生效。

### 已知边界

- DSH 原生顶栏 blank 会话 `hideChrome` 仍由 DSH 决定；解析生成失败/修复需额外调用、失败不缓存；旧 Q5 contradict 缓存保留历史哈希但当前 target 不用；Q5 历史解释缓存（旧 hash）不是当前展示；旧 `aiAnalysis` 因改判清空需重新分析；详细解析的高置信知识点也会入库（Q1/Q5 多节点），与 auto-classify 单主点不同；真实 Q5 修正/改判是真实操作（非只读）。

## 0.14.0 — 2026-12-27

待确认 AI 一键自动确认：Bank 待确认页可一键批量确认已校验题，并可选 AI 独立复核冲突题；新增 `ai_adjudicated` 来源与审计。**真实库已执行自动确认（真实 AI 调用与写入），最终仍余 1 个冲突待人工复核；离线 407/407。**

### 入口与流程

- Bank 待确认 tab 顶部「AI 一键自动确认（待处理 N 题）」：N 是当前 activeTag 全部待确认数，不受搜索/科目/题型筛选影响；0 时隐藏。弹窗两段：已校验题直接批量确认（不扣 AI）+ 可关闭的“同时 AI 复核冲突题”（默认开启，会消耗每日额度）。执行期间防重复/选项不可改；失败或超时也刷新；无进度或仍有剩余不显示绿色成功；结果 toast/警告，刷新列表/计数/详情。
- `questions.autoConfirm`（RPC/API，`includeConflicts?`）：scope = 当前 space + activeTag 的 `needs_review`。
  - 阶段 A：`ai_verified` + `answerStatus=ready` + `confidence>=0.85` + 有答案 → 批量 `active`，保留原 `answerSource`，不调用 AI。
  - 阶段 B：`ai_conflict` → 新增 `reviewConflictingAnswers`（独立解题，A/B 都可能错、不盲从，reasoning off，batchId/runId 归属，maxTokens 自适应，无 repair）；仅 `resolved=true` + `confidence>=0.85` + 严格格式校验通过 → `answerSource='ai_adjudicated'`、`answerStatus=ready`、清 `answerDraft`、`active`，写 `question.conflict.adjudicate` 审计；低置信/未解决/失败保留旧 `ai_conflict`+draft。
  - 返回 `scanned`/`confirmed`/`adjudicated`/`remaining`/`failed` + ids/messages；汇总/逐题审计；收敛 enrichment 统计与 state/retryable/error/message；冲突复核并发互斥（同参数共享 in-flight promise，不同 mode 返回 `AUTO_CONFIRM_BUSY`，与 `imports.enrich`/`imports.retryConflicts` 互斥，避免重复扣 AI）。
- 新枚举 `answerSource='ai_adjudicated'`，Bank/Import 显示「AI 复核确认」；后续导入：双解一致的主观题 confidence>=0.85 直接 active，<0.85 才 needs_review；objective 继续 active，conflict 继续待复核；`answers.filled` 含 ai_verified+ai_adjudicated，`conflicts` 只算剩余冲突。

### 真实运行（2026-12-27，真实库发生写入，非只读）

- 运行前 28 个 needs_review = 14 ai_verified 计算 + 14 ai_conflict。第一次 `questions.autoConfirm`：scanned 28、confirmed 14、adjudicated 9、remaining 5、failed 5（一批 5 题模型输出不可解析 JSON，旧 draft 保留）；第二次对剩余 5 重试：adjudicated 4、remaining 1、failed 0。
- 最终真实库 142 题：active ai_adjudicated 13、ai_verified 41、material 13、manual 3、ai_generated 71；needs_review 仅 ai_conflict 1（`q_af5cda52…`，保留 draft）；enrichment partial/retryable（answers total55 filled54 conflicts1 unresolved0）。
- AI jobs 105（done 85 / failed 20 / running 0），今日 105/500；`question.conflict_review` jobs 4（3 done / 1 failed）、`question.auto_confirm` audit 3、`question.conflict.adjudicate` audit 13。操作前本机 SQLite 备份：`/tmp/dslearn-v014-pre-autoconfirm-20261227-195831.sqlite`。

### 验证

- 已执行：`tsc --noEmit` exit 0；`node --test "test/*.test.mjs"` **407/407** 通过（0 fail/skip/cancel/todo，约 25.6s）；build 成功；check **45/45**。新增 `test/ai-conflict-review.test.mjs`（4）、`test/client-bank-auto-confirm.test.mjs`（11）、`test/v014-auto-confirm.test.mjs`（9）及 enrichment 回归（主观题 confidence 阈值）。
- 独立后端/测试审查通过；UI 审查无 P0/P1；后端 P1 `includeConflicts` 并发已修（不同参数 `AUTO_CONFIRM_BUSY`、与 enrich/retry 互斥）并有测试；版本/迁移无变化（仍 v11）。
- 安装：v0.14.0 已构建并通过 `plugin_manager` `remove_bundle` + `install_bundle` 安装（`application:"applied"`，version 0.14.0；两个 include 均 `enabled=true / fiberPhase=active`），页面刷新后生效。

### 剩余边界

- 最后 1 道真实冲突（`q_af5cda52…`）仍需人工复核（可采用候选/手动编辑/后续再试）。
- AI 裁决可能失败（失败批保留原状/旧 draft）；AI 复核不自动 repair JSON；真实模型质量只在这次 28 题上实际跑过，不等于普遍保证。
- v0.13 其他边界保留（真实模型批改/分析质量未验证、客观题无 errorTags、backup 无恢复等）。

## 0.13.0 — 2026-12-27

全模块稳定 + 测验来源选择：测验可按原题/AI/混合组卷并严格 quota；冲突/缺答案题隔离与人工采用；判分/分析/草稿恢复、AI 变式、工具、知识库/讲义、备份、Today/Reports、图谱/组织的一轮稳定修复。**离线 382/382；真实 v10→v11 迁移与 142 题快照副本验证通过；未真实调用模型做测验组卷/判分；真实库仍无 quizzes/attempts。**

### 测验来源与判分安全

- `QuizConfig.questionOrigin: original|ai|mixed`（默认 `mixed`）：原题 = `aiGenerated=false && source.kind!=='ai'`，AI = `aiGenerated || source.kind==='ai'`；原题模式禁止 AI 补题；严格 quota；count-only 预填不再五等分；`knowledgeNodeIds` 透传与清除；三选一 UI，摘要/历史/报告显示来源。
- 所有来源排除 `ai_conflict` / `missing`（新卷不选；旧卷提交、旧 pending 同样隔离、不送 AI）；空答不建 Attempt、不计错题/Stats/掌握度，`GradedBy='unanswered'`、report `unansweredCount`；`questions.attempt` 禁止伪造 quizId/itemId。
- 冲突人工复核：Bank 详情展示两轮答案/推理/证据/置信度/judgeReason；`questions.adoptConflict` 真正写答案/清 draft/写 audit/事务；旧假确认采用被拦截；`imports.retryConflicts` 只重试选中冲突；Enrichment `done+conflicts` 状态改 warning。
- AI 变式：按 subject/difficulty 严格过滤并补额、strict type、统一指纹去重（含 seeds/原题）、忽略模型 parent、`answerSource=ai_generated`；`autoVariants=false` 时禁用并明确提示。
- 判分/分析：`quizzes.analyze` 部分成功返回已批改 quiz + `analysisError`；缓存/`force`、`analyzed` 持久化；改判清 AI analysis / status graded 并写审计事务；`submittedAt` 服务端按 deadline / now；10s 后台 sweeper + 宽限、unread/unref；v11 `quizzes.draft_meta` 保存 confidence/hints/duration 并支持迟到恢复；自动/退出交卷等待图片上传且有限重试；归档后历史统计不消失。

### 工具、知识库/讲义、备份与设置

- 工具：`learn_record_answer` 对不可自动判分题拒绝假成功、选择题严格解析；`learn_search_bank` 返回 options/status/conflict/parent 等，标签范围优先会话标签，显式 space 权限守卫；`learn_add_question` 校验；`learn_add_knowledge` 正确 update；`learn_search_knowledge` 带 `indexOnly`/`inputMode` 提示。
- 知识库/讲义：字段级截断提示；Markdown 正文编辑回写 re-chunk/audit/清 answerRef；并发单飞、来源引用后验、显式 tag；页面模式每块非全文前缀与 search `indexOnly` 标记；chunks/meta 一致；知识库删除在 answer provenance 保留时给显式 warning；顺序重复生成讲义仍可新建。
- 备份：补齐缺失表（jobs/audit/import chunks/ownership/settings/space），**仍只导出、无恢复**；UI 明示不含恢复/附件。
- 设置/任务：移除 autoCapture 开关；今日预算 + 刷新 `ai.status`、中文 job kind、版本从 bootstrap 读取。

### Today / Reports / 图谱与组织

- Today/Reports：`avgMastery` 仅已评估 confirmed（无则 null/空态）、分布排除 pending、`independentAccuracy` 为 null/带样本数、独立样本保留 import 无提示、到期间隔算法 + 60 上限、预填使用 `quizBasicAvailable`/`quizSmartAvailable`（basic=49 / smart=97 为当前数学范围快照，真实库以现场为准）、标签先过滤再 limit、真实 quizCount、strongest 全量、headline/plan 统一。
- 图谱/组织：pending 边支持确认/编辑/拒绝/删除；自动整理重试 2 次、幂等去重审计、失败审计、隐式父节点计数、sessionTitle 优先 session_meta；手动 `sessions.organize`（需显式 text；无 UI 按钮）；Graph 节点范围清除。

### 验证

- 已执行（2026-12-27，macOS，Node v24.22.3）：`tsc --noEmit` exit 0；`node --test "test/*.test.mjs"` **382/382** 通过（0 fail/skip/cancel/todo，约 21.6s）；`node scripts/build.mjs` 成功；`node scripts/check.mjs` **45/45** 通过。
- 新增/调整测试：`v013-backend`（11）、`v013-batch2`（11）、`v013-today-report`（14）、`v013-tutor-tools`（10）、`v013-knowledge-handout`（9）、`ai-quiz-variants`（5）、`client-conflict-answer`（8）、`client-graph-edge-actions`（7）、`client-knowledge-edit`（9）、`client-quiz-state`（22）、`client-settings-ui`（6）、`session-organizer`（6）及 import-state/deletion/enrichment/store 回归。
- 真实 v10→v11 迁移副本无损：旧 19 张表旧列逐行一致、v11 加 `quizzes.draft_meta`；真实 142 题快照副本（fake AI）：count-only 5 basic 成功、三种来源、冲突/missing 选中 0、空答 attempts 0 / unanswered 4；真实库只读：`user_version=11`、integrity ok、142 题 / 71 相似 / 17 冲突 / 1 资料 / **quizzes 0 / attempts 0** / jobs 101。**未真实调用模型做测验组卷/判分**，真实模型批改/分析质量未验证。
- 独立审查：backend PASS（P2 version/知识索引/审计事务已补）、quiz-gen PASS、ui-review 无 P0/P1（后续已补节点范围清除/可用题量/上传等待/改判 stale/reject 文案）、test PASS、migration PASS。
- 安装：v0.13.0 已构建并通过 `plugin_manager` `remove_bundle` + `install_bundle` 安装（`application:"applied"`，version 0.13.0；`include:ds-learn` 与 `include:preset-ds-learn-tutor` 均 `enabled=true / fiberPhase=active`），页面刷新后生效。

### 剩余边界

- 真实模型批改/分析质量未真实验证；真实库仍无 quizzes/attempts。
- 客观题无 errorTags（不伪造）；讲义顺序重复生成仍可新建（并发单飞已做）；backup 无恢复（UI 明示）；页面索引正文编辑后仍保守保留 indexOnly/前缀；`callsUsed` 可为逻辑计数。
- 旧 settings autoCapture 字段遗留但 UI 已移除；`sessions.organize` 无历史正文读取须显式传 text、无 UI 按钮。
- 真实库本次只读核对，未写入测验/作答；v0.12 的 17 个 `ai_conflict` 仍需人工复核（v0.13.0 新增采用候选流程，但不等于自动清零）。

## 0.12.0 — 2026-12-27

提交后自动 AI 补全 + 原题来源修复：分类字段、缺答案双解验证、相似子题。v0.10.0 从预览关键路径移除的缺答案双解与相似题，在 v0.12.0 以**提交后后台补全阶段**重新提供（预览前仍不自动执行）。**离线 264/264 与真实库补全到 done 已验证；仍有 17 个 `ai_conflict` 待人工复核，不是“全部答案已生成”。**

### 数据与来源（DB v10）

- 迁移 v10：`import_batches` 增加 `enrichment`（TEXT NOT NULL DEFAULT '{}'）；把 `source.kind in ('file','share','text')` 且 `ai_generated=1` 的原题回填为 `ai_generated=0`（AI 变式/手动题不改）；AI 题目提取出的原题改为 `aiGenerated=false`；Bank 原题详情、AI 生成筛选与父题 ID 文案修正。真实库最终 71 原题全部 `ai_generated=0`，另有 71 道 AI 相似子题。
- v0.11 删除/归档能力保持兼容；AI 补全调用也带 `batchId`/`runId`，计入 import jobs 与每日额度；删除记录时隐藏/脱敏（含新 enrich jobs）；补全运行中撤销/删除被 `IMPORT_BUSY` 阻止，完成后正常。

### 自动补全（commit 后后台启动，不阻塞提交；`imports.enrich` 手动补跑）

- 入口：`imports.commit` 成功后自动启动后台 handle；`imports.enrich` 手动补跑，`similarPerQuestion` 0–3（默认 1）。界面：已提交无 enrichment 的批次显示「AI 补全」按钮 + 确认弹窗（0/1/2/3 相似题）；`queued`/`running` 进度与轮询；`done`/`partial`/`failed` 汇总、警告、重试；busy/preview 时禁用，补全中禁用撤销/删除/重复触发。
- 三阶段：**classification**（`subject`、题型复核/兼容修正、`difficulty`、`tags`、`explanation`；10 题/批、reasoning off）→ **answers**（仅缺答案；页面模式按 chunk 读取页面图片随 AI 发送，文本模式用 `source_text`；独立两遍 A/B；客观题归一比较、主观题 judge；一致 `ai_verified`；冲突 `ai_conflict` + `answerDraft` 不写入答案、`needs_review`；judge 失败/无解 `unresolved`；已有 `material` 答案不覆盖）→ **similar**（按每道原题生成 0–3 个，4 seeds/批，同题型、答案/解析完整、去重、`parentQuestionId`=原题、`source.kind='ai'`、`ai_generated=true`；不写入 `import_batch_items`，原题删除时子题按既有策略解绑保留）。
- 并发/边界：写回前 CAS（`fresh.updatedAt` 未变、未归档、`answerSource` 仍 `missing`；相似题要求父题存在/未归档/未改）；归档题不参与、不复活；分类改 type 仅 missing、无 attempts、选项兼容；预算错误只标 `budgetBlocked`，`AI_UNAVAILABLE` 不算预算；普通异常允许部分完成；仍有剩余项 → `partial`；无操作重跑按 DB 重算真实累计统计；重启遗留的 `queued`/`running` 标 `failed`/可重试。

### 真实运行（2026-12-27，真实 provider 调用已发生）

- 真实库已迁至 v10：`user_version=10`、`integrity_check=ok`、`foreign_key_check=0`；真实批 `imp_c33da686-3d06-47f6-97dc-fcb700ced537` 提交后触发 AI 补全。
- 第 1 轮自动：classification 61/71 更新（10 题分类因模型返回不可解析 JSON 失败）；answers 40 filled / 17 conflicts / 1 unresolved；similar 70/71；state `partial`（error 记 `AI_FAILED` 解析）。
- 第 2 轮手动补跑：classification 10/10、answers 1/1、similar 1/1；state `done`；无运行中 AI job。
- 最终真实库：总题 142 = 71 原题 + 71 AI 相似子题；原题 `answer_source`：`material` 13 / `ai_verified` 41 / `ai_conflict` 17 / `missing` 0；原题 `subject` 71/71、`explanation` 71/71（classification 更新 71）；71 道相似子题全部有 `answerText`/`explanation`/`subject`/`parentQuestionId` 且 parent 存在；71/71 原题各有 1 个 AI 相似子题。**17 个 `ai_conflict` 仍无答案（有 `answerDraft`、`needs_review`、不自动判分），需人工复核/后续处理。**
- AI jobs：总 101（补全前 42），最终 done 82 / failed 19 / running 0；`dailyAiLimit=500`、today jobs 101；新补全 jobs 都有 `batch_id`；修复后统计重算为 classification total71 updated71、answers total58 filled41 conflicts17 unresolved0、similar requested71 created71。

### 验证

- 已执行（2026-12-27，macOS，Node v24.22.3）：`tsc --noEmit` exit 0；`node --test "test/*.test.mjs"` **264/264** 通过（0 fail/skip/cancel/todo，约 14.9s）；`node scripts/build.mjs` 成功；`node scripts/check.mjs` **45/45** 通过。新增 `test/ai-enrichment.test.mjs`（13）、`test/enrichment-store.test.mjs`（5）、`test/service-enrichment.test.mjs`（22）、`test/client-question-origin.test.mjs`（4）及 import-state/deletion/store 回归。
- v9→v10 真实副本迁移演练无损：71 原题来源修正、AI/manual fixture 保持、ledger 不变。独立 backend/provider/UI/test 审查 PASS；剩余非阻塞 minor：新补全方法不自动 repair 坏 JSON（需重跑）、`callsUsed` 不统计内部 repair/仅逻辑调用、17 个冲突需人工复核。
- 安装：v0.12.0 已通过 `plugin_manager` `remove_bundle` + `install_bundle` 安装（`application:"applied"`，version 0.12.0；`include:ds-learn` 与 `include:preset-ds-learn-tutor` 均 `enabled=true / fiberPhase=active`），页面刷新后生效。

### 残余边界

- 17 个 `ai_conflict` 无答案、不自动判分，需人工复核或后续处理。
- classification 批次坏 JSON 不自动 repair，失败项需手动重跑；`callsUsed` 不含内部 repair/逻辑调用（真实额度以 `ai_jobs` 为准）。
- v0.11 删除/归档边界仍适用（旧无 `batch_id` AI 任务、弱引用只清可确定字段、文件清理失败不回滚/无单独重试入口等）。

## 0.11.0 — 2026-12-27

导入内容/导入记录可删除性全面补完：导入记录删除（保留内容或同时删内容）、题目/知识库资料/知识树节点与关系永久删除、归档恢复、DB v9 归属账本与安全清理。**离线与副本演练通过；真实用户库仅迁移与只读核对，未执行真实删除。**

### 数据与归属（DB v9）

- 新增 `import_batch_items` 归属账本（`batch_id` / `entity_kind` / `entity_id` / `relation='created'` / `created_at` + 索引），迁移从 `knowledge_docs.import_batch_id`、`questions/nodes` 的 `source.batchId`、`audit import.commit` 的 created 清单按批回填；`ai_jobs` 新增 `hidden_at`；v9 迁移同时回填无 `batch_id` 的 legacy AI 任务（唯一时间窗 + 文件名，27/30 可归属，余 3 条保留为全局任务）。
- 修复 `createQuestion → resolveKnowledgeNodes` 隐式新建 concept 节点未计入 created 的漏账；`commitImport` 记录本批全部 created 内容（含隐式节点）；`ImportBatch.liveCounts`（当前仍存在）与历史 `counts`（导入时）分离。

### 导入记录删除

- 新增 `imports.deleteImpact` + `imports.delete`：终态（非 active/paused 且无 job handle）可删；运行中/暂停中/有 handle → `IMPORT_BUSY`。`committed` 支持「仅删除记录，保留已导入内容」（清 `knowledge_docs.import_batch_id`、隐藏+脱敏该批 AI 任务；不删题库/知识树/作答）或「同时删除内容」（先做引用预检）；`undone` 删除记录时强制安全清理残留；`deleteImpact` 给出状态、计数、`answerRefs`、`aiJobs`、文件存在、`blockers`、可删性。
- 阻断：题目有 `attempts` / `quiz_items` 引用、节点有外部题目关联/外部子节点、外部边等 `blockers` 时，内容清理整批零删除；`committed` 仍可仅删记录保留内容。
- AI 任务：不物理删除（`countAiJobsToday` 仍计入额度），改为 `hidden_at` 标记 + 白名单脱敏（清 `inputPreview` / `partialText` / `error` 等，保留用量/状态等安全字段）；`ai.jobs` 列表过滤 `hidden_at`。
- 文件清理：仅清理安全 `batchId`（字符集/范围校验）对应的 `dataDir/imports/<batchId>`，`lstat` 拒绝符号链接/非目录；失败或跳过加入 `warnings` 并写 `import.file_cleanup` 审计，DB 不回滚；目录缺失按幂等处理；目前没有单独的重试清理入口。
- UI：终态显示删除按钮（active 禁用）；按 `removeContent` 模式切换确认 Modal 文案，展示 blockers/影响数/AI 额度提示；成功 tombstone 防轮询复活并更新 total/cursor；`warnings` / `clearedAnswerRefs` 持久提示；忙态/旧预览竞态修复；优先显示 `liveCounts` 并保留“导入时 …”历史 `counts`。

### 单条永久删除与归档

- 题库 `questions.deleteImpact` / `questions.delete`：`attempts` 或 `quiz_items` 引用阻断；否则删除题目、子变题 `parent_question_id` 置 NULL（保留子题）、写 `question.delete` 审计；Bank 新增「已归档」页签可恢复，卡片菜单/详情均可永久删除并展示 nodeLinks/子变题影响。
- 知识库 `knowledge.deleteImpact` / `knowledge.delete`：展示分块数与 `answerRefs`；删除不影响题目/知识树/作答，仅清理可确定的答案出处引用/evidence，写 `knowledge.delete` 审计。
- 知识树 `graph.deleteNodeImpact` / `graph.deleteNode` / `graph.deleteEdgeImpact` / `graph.deleteEdge`：展示题目关联/边/子节点（删除后上移）/quizRefs；删除节点清 `quiz_items.knowledge_node_ids` 与 `quiz_reports.byKnowledge` / `masteryDelta`，保留题目与作答，写审计；关系删除有 UI 入口、影响模态与审计。
- Bank / Knowledge / Graph 的确认 Modal 含加载/失败/重试、旧响应丢弃、防重复提交；Knowledge 的提交锁在成功时立即释放。

### 验证与演练

- 已执行（2026-12-27，macOS，Node v24.22.3）：`tsc --noEmit` exit 0；`node --test "test/*.test.mjs"` **209/209** 通过（0 fail/skip/cancel/todo，约 22.1s）；`node scripts/build.mjs` 成功；`node scripts/check.mjs` **45/45** 通过。新增 `test/deletion-store.test.mjs`、`test/service-deletion.test.mjs`、`test/client-deletion-content.test.mjs`、`test/client-graph-deletion.test.mjs` 及导入页状态/迁移回归。
- 真实库只读核对（**未执行删除**）：`user_version=9`、`integrity_check=ok`、`foreign_key_check=0`；`import_batch_items` 159 行；36 条 `ai_jobs` 中 33 条有 `batch_id`，3 条 legacy `import.*` 未归属；6 批次 / 18 chunks / 5 nodes 仍在（没有执行真实删除）。
- 副本演练：v8→v9 旧表行数/哈希无损、FK check=0、回填 159；删除 `undone` 批次 `ea92…` 清掉 3 个残留节点，`99f1…` 仍有 2 个残留节点；删除 `preview_ready` 批次 `imp_9714…` 记录时隐藏 6 条 AI jobs、清 6 chunks、不删题库/其他批次，`countAiJobsToday` 保持 36；清掉该批文件目录而其他目录保留。
- 安装：v0.11.0 已通过 `plugin_manager` `remove_bundle` + `install_bundle` 安装（`application:"applied"`，version 0.11.0；`include:ds-learn` 与 `include:preset-ds-learn-tutor` 均 `enabled=true / fiberPhase=active`），页面刷新后生效。

### 已知边界

- 旧 AI 任务无 `batch_id`：迁移按唯一时间窗 + 文件名回填 27/30；剩余 3 条无法唯一归属，保留为全局任务记录（仍计额度，删除旧批次不会隐藏它们）。
- 旧 `answerRef` 等弱引用清理只清可确定字段，不猜测无法确定的引用。
- 文件清理在 DB 提交后单独执行，失败不回滚 DB，只给 `warnings` + `import.file_cleanup` 审计；当前没有单独重试清理入口。
- 真实删除尚未在真实用户库执行（仅副本演练）；真实删除结果与文件清理尚待实际用户操作验收。

## 0.10.1 — 2026-12-27

修复导入题目数学公式不渲染（真实 B1 批次 71 题全部没有 `$` 包裹）；已存批次无需数据迁移。**离线验证通过；未重新调用真实 provider 做 v0.10.1 整批验收；v0.10.1 已安装（application:"applied"），页面需刷新。**

### 根因

- 真实批次 `imp_9714b234-e38b-4e47-9239-06737d2d6745`（v0.10.0 产出）71 题全部没有合法 `$...$`：49 个题干含线性/Unicode 数学（`lim(x→0)`、`∫₀¹`、`√`、`e^(2x)`、上下标等），17 个选项文本是裸 LaTeX（如 `\frac...`）；`questions` 提示词原先未强制 `$LaTeX$`。
- Import 预览此前只有题干走 `MathText`；选项、答案、解析、AI 推导、证据仍用纯文本/`plainPreview`，即使有 `$...$` 也不渲染。

### 修复

- 新增 `src/shared/math.ts` 的确定性 `normalizeMathMarkdown`：识别/包裹线性与 Unicode 数学并转 TeX，处理 `^()`、根号、上下标、函数名、填空、分段括号；保留已有 `$...$` / `$$...$$` / `\(...\)` / `\[...\]`、inline code 与 Markdown 结构；幂等。
- `MathText` 渲染前自动规范化（已存批次/旧预览直接可渲染，无需数据迁移）；AI `questions` 提示词强制合法 `$LaTeX$`；提取落库时规范化 `content`、`option.text`、`answerText`、`explanation`（**不改结构化 `answer`**，判分不变）。
- Import 预览的选项、答案、解析、AI 推导、证据改用 `MathText`，继承字号/行高；补对应 CSS。

### 验证

- 新增 `test/math-normalization.test.mjs` 14 项（含真实批次边界/误包防护）+ `test/ai-minimal-extraction.test.mjs` 1 项（线性/Unicode 数学、裸 LaTeX、上下标/根号/`^()`、分段括号、保留已有数学与 inline code、幂等、落库规范化不改结构化答案）。
- 最终离线：`tsc --noEmit` exit 0；`node --test "test/*.test.mjs"` **163/163** 通过（约 9.5s；0 真实 provider）；build 成功；`node scripts/check.mjs` **45/45** 通过。
- 对真实批次 `imp_9714…` 的 71 题做只读离线规范化：132 个字段发生规范化、224 个数学片段，KaTeX 0 个错误、0 处明显公式残留、幂等 0 失败（离线回放验证，非新真实调用）。
- **真实 provider（v0.10.0，已发生）**：`imp_9714b234-e38b-4e47-9239-06737d2d6745`，2026-12-27T07:59:48.489Z 创建 / 08:00:17.580Z 更新（CST 15:59:48–16:00:17），B1 PDF，`preview_ready`；6/6 chunks done、`failedChunks=[]`、71 题（各页 15/10/9/10/18/9）；6 个 `import.analyze` job 全 `done`、`finishKind=stop`、`reasoningEffort=off`、`maxTokens=16000`，output tokens 951/866/894/902/658/2145（input 1834/1584/1582/1602/1582/1592）。今日 jobs 36（旧 30 + 新 6），此时 `dailyAiLimit=500`。**该批次由 v0.10.0 代码产生，早于本公式修复；v0.10.1 未重新做真实 provider 整批验收。** 此前 30/30 是历史事实（当时限额 30、`resetAt` 2026-12-27T16:00:00.000Z）。
- 安装：v0.10.1 已通过 `plugin_manager` `remove_bundle` + `install_bundle` 安装（`application:"applied"`，version 0.10.1）；profile `node_modules/dsh-ds-learn` 指向当前仓库；`list_plugins` 中 `include:ds-learn` 与 `include:preset-ds-learn-tutor` 均 `enabled=true / fiberPhase=active`；页面需刷新后生效。v0.10.0 曾以 `application:"applied"` 安装并产出上述真实批次。

### 残余边界

- `normalizeMathMarkdown` 是确定性启发式，不是任意手写数学的万能识别器；它保护普通中英文正文、Markdown 表格、代码与已有 `$...$`，对裸 TeX 环境混合正文采取不破坏性降级（完整环境才包裹，混合正文保持原文）；核心公式模式已通过真实批次 224 片段 KaTeX 验证（132 字段规范化、幂等 0 失败）。
- v0.10.1 的真实整批重跑待下一次实际导入（最好同一份 B1 PDF）；当前真实证据为 v0.10.0 批次 + 0.10.1 离线规范化验证。

## 0.10.0 — 2026-12-27

题目优先关键路径：把「先拿到题目」作为导入唯一必需输出，修复 v0.9.0 真实 6 页高数 PDF 只成功 1/6 页的设计根因。**离线门禁通过；后续已取得真实 provider 6/6 证据（见 0.10.1）。**

### 根因（v0.9.0 真实失败）

- 根因不是简单调大 `maxTokens`：每页先 `transcribe` 再 `structured`，要求全文转写 + 知识点（每节点可含长 `contentMarkdown`）+ 关系 + 题目 + 答案区 + 相似题 + evidence；输出义务过大且 schema 顺序把知识点放在题目前面，6000 token 预算先耗在用户不急需的内容上。路由 `reasoningEffort: max` 与 `maxTokens` 并用时还会占用输出预算（出现 6000 tokens、partialText 0 字符仍 `finish=max-tokens`）。
- 真实批次 `imp_0076def3-c007-4b93-9c93-126dcd7751df`（6 页）：1 页成功、5 页失败（4 页 `AI_OUTPUT_TRUNCATED`、第 6 页 `AI_BUDGET_EXCEEDED`）；单批 19 次 `import.analyze` 把当日 30 次额度耗尽。`structured` 二分成功子片只在整页成功时落盘，部分成功会整页丢弃；`transcribe` 截断无恢复；旧 `retry` 仍用同一图片/prompt/6000/reasoning max 原样重发；遗留 `running` job 也计入额度。
- 状态与提交不诚实：只要有成功块就 `preview_ready`（1/6 仍“预览已就绪”），旧 `preview_ready`（含 0/3、1/6）不做校正；部分成功只警告、不强制阻断提交；块级错误不回传 UI；历史只取前 30 条、无真实 total/分页，失败记录被新记录挤走；无取消按钮；`imports.start` 在返回前同步渲染 PDF/Office 却写成“立即返回”。

### 关键路径（题目优先）

- 新增 `analyzeImport stage: 'questions'`：页面模式仍每页 1 个窗口（1 页 1 chunk），文本按块；每页/块**仅 1 次请求**、`reasoningEffort: 'off'`、`allowRepair: false`（不自动二分、不追加修复调用）。只返回 `questions`（题干、题型、选项、材料已有答案、题号）；不再请求 transcript、nodes、edges、answerKeys、相似题。输出档位 16000/24000/32000 tokens（首轮 16000；重试计数 1→24000、2→32000），实际发送值按 `cfg.maxTokens` 夹取；页面 180s / 文本 90s。`reasoningEffort` 不支持时按 `off → low → 不显式指定` 解析降级（不额外发模型请求）。
- 空题保护：`questions` 原始数组为空时必须带 1–200 字 `noQuestionsReason` 才可视为合法无题块；空数组无理由、或原始有题但归一化后为空，抛 `AI_EMPTY_QUESTIONS` 记该块失败，不当成功。
- 已完成块立即写 `import_chunks`；单块失败/阻断不影响其他块，成功页/块的结果全部保留。全部块 `done` 才 `preview_ready`；有成功也有未完成 → `partial`；零成功且额度受限 → `blocked`；其余零成功 → `failed`。块级失败带 code/message（`chunkFailures`），进度带 `failedChunks`/`blockedChunks`/`chunkFailures` 并回传 UI。
- 旧能力（全文转写、文档分类/目录/主题、知识点与关系、答案区匹配、知识库匹配、双解补答/AI 验证、相似题）**保留代码与历史数据但不在新关键路径自动执行，未恢复自动执行**；相关私有方法当前已无调用点（仅旧批次历史数据/遗留代码存在），旧预览与已保存的题目/节点/答案来源标签不丢，仍可查看，提交按当前 partial/`allowPartial` 规则处理。页面导入无全文转写时，`preview.transcript` 及知识库正文为明确标注的「题目优先索引文本」（由已提取题目、答案与无题说明拼成，非完整原文）；文本导入保留原始正文。

### 预算、观测与重试

- 每请求一行 `ai_jobs`：迁移 v8 给 `ai_jobs` 增加 `batch_id`/`run_id`/`stage` 及索引；`result` 记录 `finishKind`/`maxTokens`/`reasoningEffort`/`partialChars`/`reasoningChars`/`usage`（input/output/total/cacheRead/cacheWrite/reasoning tokens，reasoning 已含在 output 时不重复累加）。
- 每批 AI 调用硬上限 `max(3, 块数×3)`（页面即 `页数×3`，含重试），按 `ai_jobs.batch_id` 行数计数（失败/重试请求都算）；达到即把尚未处理的块标 `blocked` 并停止。新增 `ai.budget` RPC 与 `getAiBudgetInfo`（dailyLimit/usedToday/remainingToday/runningToday/failedToday/resetAt，失败/运行中也计数）；`imports.start` 与重试前预检，额度 0 时以 `AI_BUDGET_EXCEEDED` 拒绝并带重置时间、不创建任务；`markStaleAiJobs` 清理超时 running（不退还已用次数）。`startImportJob` 仍同步做文件解码/保存与 PDF/Office 页面渲染，之后 AI 提取才转入后台（不宣称立即返回）。
- 重试仅把 `failed`/`blocked` 重置为 `pending`，`done` 不重跑；正常最多 2 次 retry（24000 → 32000 tokens；`retryCount≥2` 拒绝）；额度中断的 `blocked`（`budgetBlocked=true`）在额度恢复后可 `resume`/`retry` 续跑未完成块（仍受批 cap 与重试次数约束）。增加可重试性预检（无原文/页面、运行中、暂停中、已提交/撤销/取消、无预算等拒绝并给原因）。暂停/继续/取消在块间生效，取消保留已完成结果；已有 `done` 的取消批次读取层按 `partial` 展示、可预览，提交须显式 `allowPartial`。刷新/重启 best-effort 恢复未暂停的 `queued`/`analyzing` 任务。
- 进度新增 `budgetLimit`/`callsUsed`/`budgetBlocked`/`retryCount`/`failedChunks`/`blockedChunks`/`chunkFailures`；`ai.budget` 显示重置时间。

### 历史、提交与界面

- 新增 `imports.listPage`（`limit` 默认 30 最大 100 + 不透明 seen-set `cursor`），返回真实 `total`/`hasMore`/`nextCursor`；游标携带已返回的 seen 集合，跨页期间状态变化不重复返回已见项、不漏未读项。排序：进行中（`queued`/`analyzing`/`answering`）优先 → `failed`/`partial`/`blocked`（及已有 `done` 的 `cancelled`、旧 `preview_ready` 带失败/阻断/额度标记）→ `preview_ready` → 其他，再按 `created_at DESC, id DESC`；新增 `import_batches` 复合索引。UI 支持「加载更多」并按真实 total 展示，活跃任务与失败加载自动轮询（带退避），不再只有前 30 条不可达。
- `imports.commit` 新增 `allowPartial`：`partial`（含已有 `done` 的取消批次）必须显式 `allowPartial:true`；UI 默认禁用普通确认，必须勾选「仅导入已完成部分」按钮才可用；`failed`/`blocked` 即使有成功内容也不能直接提交（需先重试未完成块，无成功内容直接拒绝）；完整覆盖才能普通确认；旧记录同样适用。旧 `preview_ready` 但进度不完整/有失败阻断/额度标记的记录在服务读取层归一为 `partial`（`imports.job` / `imports.listPage`；原 error 为空时附「旧记录状态校正」，UI `effectiveBatchStatus` 同步派生；不重写库中旧状态）。
- 导入页新增今日 AI 额度条（已用/上限/剩余/重置时间与额度引导）、逐块失败详情（code + 页/块位置）、取消按钮、重试禁用原因、`lastResult` 清理、移动端样式；部分成功展示「仅导入已完成部分」二次确认。

### 数据与迁移

- 迁移 v8（增量）：`ai_jobs` 加 `batch_id`/`run_id`/`stage`；新增索引 `idx_ai_jobs_batch(batch_id, created_at)`、`idx_ai_jobs_run(run_id)`、`idx_import_batches_space_cursor(space_id, created_at DESC, id DESC)`。不改既有列/表。
- 真实库副本 v7→v8 演练：18 张既有表行数一致；`import_chunks`/`import_batches` 状态与 `ai_jobs` 全量行逐项比对一致；`integrity_check=ok`、`foreign_key_check=0`。

### 验证边界（后续更新）

- 最终离线复跑（含 0.10.1 公式测试）：`tsc --noEmit` exit 0；`node --test "test/*.test.mjs"` **163/163** 通过（约 9.5s；fake AI / 协议回放 / SQLite，0 真实 provider）；`node scripts/build.mjs` 成功；`node scripts/check.mjs` **45/45** 通过。新增/调整 `test/import-v010.integration.test.mjs`、`test/service-v010.test.mjs`、`test/store-v010.test.mjs`、`test/ai-minimal-extraction.test.mjs`、`test/client-import-state.test.mjs`、`test/math-normalization.test.mjs` 及 `test/fixtures/b1-pages/`。其中 `test/fixtures/b1-pages/source.pdf`（6 页真实 PDF）走真实页面渲染 → 真实 `LearnService`/`LearnAI` → fake `llm.stream` 回放 synthetic protocol questions 的离线 E2E 通过：6/6、9 题、6 个 AIJob、每页哈希匹配；这是 synthetic 离线回放，不替代真实 provider 证据（见 0.10.1）。
- 真实 provider：v0.10.0 后取得真实 6/6 证据 `imp_9714…`（见 0.10.1 节）；此前 `dailyAiLimit=30` 时用尽 30/30（`resetAt` 2026-12-27T16:00:00.000Z）为历史事实，后来观察到限额 500。v0.10.0 曾以 `application:"applied"` 安装并产出上述真实批次（`include:ds-learn` 与 `include:preset-ds-learn-tutor` 均 `enabled=true / fiberPhase=active`）；**v0.10.1 已安装（`application:"applied"`，version 0.10.1），页面刷新后生效**。
- 仍存在：页面/图片无独立页数或像素硬上限；PDF/Office 渲染仍在 `imports.start` 同步执行（长渲染期间无 job 进度/不能取消）；v0.10.1 公式规范化仍为启发式（保护正文/表格/代码/已有数学，裸 TeX 环境混合正文不破坏性降级）。

## 0.9.0 — 2026-12-27

全面修复 AI 截断与失败恢复（导入 + 其他 AI 模块 + 独立审计修复）。

- **中央 AI 调用层**：每次 attempt 独立 timeout；max-tokens/length 等截断识别为 `AI_OUTPUT_TRUNCATED`，不再当普通失败；details 保存 finishKind/maxTokens/partialText，AI job.result 保存 partialText；截断不盲目重试；非截断 finish 文案/错误码兼容。所有 callJson 调用点补显式 maxTokens。resolveCallConfig 超时归 AI_TIMEOUT；HTTP 错误映射保留 AI_OUTPUT_TRUNCATED。
- **导入两阶段/1页窗口**：`analyzeImport` 新增 stage `full|transcribe|structured`；页面模式每页 1 个窗口，先 transcribe 页面图片（AI 视觉转写），再把 transcript 做纯文本分片交给 structured（AI 提取）；structured 遇到 AI_OUTPUT_TRUNCATED 自动二分递归重试；合并节点/边/题目/answerKeys 并保留完整 transcript；兼容旧 text/full 模式。启动窗口 2→1；页面缓存版本升 v2，text 缓存版本升 v2；修复 CRLF 偏移、JPG/WebP/GIF 页面 MIME、缓存复用后来源文件名/chunkIndex、提交后 source.page 丢失（题目与答案答案引用带 sourcePage）；页面模式文档分类改在 transcript 产出后进行。
- **导入失败/重试状态**：所有块失败（`doneChunks=0 && failed>0`）时批次状态改为 failed（不再 preview_ready），error 含截断/失败信息，warnings/proposal 保留，retry 只重置失败块（成功后清空错误）；部分成功仍 preview_ready。UI：失败历史显示失败摘要与“重试失败块”，preview_ready 部分失败显示失败块数/重试，0/总块时隐藏确认导入并硬拦截提交；failed 不再显示“预览”误导；控制支持 retry。
- **答案匹配/补答修复**：文件答案区模型匹配跨批写回 usedKeys（不再把同一答案键配给多题）；answerQuestions 整批截断二分递归重试（1 题下限、保留暂停/checkpoint）；matchAnswerKeys/matchKnowledgeAnswers 校验去重且要求完整 id 覆盖；matchAnswerKeys 投影 answer 字段；补答错误保留并恢复 lastError；sourcePage 写入 answerRef。
- **其他 AI 模块**：generateQuizVariants 按 ≤12 题自动分批、支持最高 60 题/typePlan 配额、跨批去重续补、错误部分保留（不再因 cap 20/30 必报 AI_VARIANTS_SHORT）；变式专用精简 schema（不再误用导入分析 schema）；批改改为每题完成即落库（onGrade/onItemFailure），fatal/AI_OUTPUT_TRUNCATED/AI_IMAGE_UNAVAILABLE 保留已完成成绩并写“批改提示”/审计，图片答案有图无文不再判“未作答”，声明图片但附件未送达会 AI_IMAGE_UNAVAILABLE；讲义记录 coverage 元数据（includedDocIds/omittedSources/partialSources/truncated/warnings）并在正文/来源提示，输出前 corpus 限制 30000 字、maxTokens 12000/timeout 180s，不再虚报资料数（未实现续写）；analyzeTurn 预算对齐（maxTokens 8000、输入上限 12500、字段长度收紧），失败/截断写 audit/warning；旧 knowledge.generateQuestions 禁用（IMPORT_CENTER_ONLY），knowledge.import 已禁用；Graph 页移除 ShareLinkModal 的第二导入入口与直接 imports.preview/commit，按钮跳转导入中心（无预填）。
- **测试**：新增 test/truncation-fixes.test.mjs 6 项（真实 callJson finish max-tokens code、文本块截断、页面 1 页/窗口 transcribe+structured、structured 递归拆分、全失败 failed→不预览、retry 恢复、页面转写截断）；新增 test/ai-resilience.test.mjs 9 项（分批组卷、逐题批改落库、讲义 coverage、旧 generateQuestions 禁用、匹配完整性等）；旧 ai-page-import 测试改为 stage fake。总计 76/76 通过；tsc 0；build +44 项门禁通过（待最终运行）。
- **边界/未尽项**：页面转写仍是 1 页 1 次视觉调用，单页极端密集/超高分辨率仍可能 transcribe 截断（会被标 failed，部分保留并可重试，但未做图片切片续转写）；`imports.start` 仍在创建 job 前同步渲染 PDF/Office（长渲染无 job/进度，独立审计已指出）；页面/图片未设页数或像素上限；handout 未做分节续写，只做显式覆盖提示与警告；自动整理仅 audit/日志，不新增 UI 提醒；Graph 只移除入口未清理 graph.css 死样式；`knowledge.generateQuestions` 已禁用但旧 RPC 类型/客户端死代码仍在。

## 0.8.0 — 2026-12-27

导入彻底 AI 化：PDF / 图片 / Office 直接给 AI 页面图像，不再用本地文本抽取决定 AI 能看到什么。

- **AI-native 文件导入**：文件上传（≤42MB）保存原始字节到数据目录；PDF 通过 macOS PDFKit（JXA，固定渲染脚本）逐页渲染为 PNG；DOCX/XLSX 通过 DSH 的 `@deepseek-ai/libreoffice-kit` 转为 PDF 再逐页渲染；PNG/JPG/WEBP/GIF 直接作为图片附件，HEIC/BMP 等用 sips 转 PNG；每 2 页一个页面窗口（后台任务 `import_chunks.kind='pages'`，attachments 记录页面图片路径，text_hash 由页面字节决定，缓存/暂停/重试/恢复沿用后台队列）。TXT/MD/JSON/CSV 原样文本交给 AI（不再用 csv-parse/mammoth/unpdf 文本抽取做导入解析）。
- **视觉 AI**：`analyzeImport` 新增 page mode：`pages` 图片附件通过 DSH `attachments.saveImages` 送入模型（`callJson` 支持 inlineImages）；提示模型逐页 OCR/阅读版面、转写 transcript、提取题目/题型/知识点/答案区，返回 sourcePage；每窗口最多 2 张页面图，timeout 180s/maxTokens 12000。**导入链路不再调用本地 PDF/Word/Excel 文本解码**；旧 `knowledge.import` RPC 已禁用并提示走导入中心。
- **AI 转写入库**：worker 合并每块 transcript；preview.textPreview = AI 转写（不再只显示原文本）；commit 时若 source_text 为空则用 AI transcript 创建知识库文档（含 inputMode/pageCount 来源信息），文本抽取不参与知识库正文；AI 全部失败仍保留占位/警告，不退回代码识别。
- **DB v7**：import_batches.input_mode/original_file；import_chunks.kind/attachments；ImportPreview 增 transcript、documentPlan.inputMode/pageCount；题目/答案区条目增 sourcePage；store createImportJob/listImportChunks/importBatchFromRow 支持。旧 text 模式批次保持可用。
- **UI**：Import 文件选择支持 pdf/png/jpg/jpeg/webp/gif/heic/docx/xlsx/csv/md/markdown/txt/json；页面描述更新为直接给视觉 AI 阅读；42MB 限制/80MB RPC body 保留；原有 AI 答案匹配/知识库匹配/双解补答/来源证据/统一导入中心/后台任务/知识库浏览页全部保留。
- **测试**：新增 `test/ai-page-import.test.mjs` 3 项（真实最小 PDF → PDFKit 渲染 → fake AI 收到 pages 且 `text=''` → preview transcript/commit 知识库；图片上传直接走 AI 页面；CSV 原样文本不解析）；旧 knowledge.import 测试迁移到 imports.preview+commit。总计 61/61 通过；tsc 0；build + 44 项门禁通过。真实视觉模型对扫描 PDF 的识别质量需真实账号验收；Office/PDF 渲染走本机 macOS 系统能力，跨平台另需渲染后端；本轮未做原生 PDF 直传（DSH 当前插件可用的图片附件通道）。
## 0.7.0 — 2026-12-27

答案区适配、知识库同题答案检索、42MB 单文件上限（统一导入中心阶段 4）。

- **文件答案区提取**：`analyzeImport` prompt/schema 新增 `answerKeys`（label/section/typeHint/answer/answerText/explanation/evidence），明确答案区不是普通题目/知识点；题目新增 `sourceNumber`/`sourceSection`。AI 校验返回 `answerKeys`（`AiImportAnalysis` 必填数组）；每块答案区结果随 chunk analysis 持久化并在 worker 合并。
- **文件答案区自动匹配**：worker 合并后、知识库/双解前新增 `matching_file` 阶段。确定性匹配：题号 + 章节 + 题型兼容 + 候选唯一 → `answerSource=material_matched`（置信度 0.98）；剩余题用 `LearnAI.matchAnswerKeys` 仅选择已提取的答案区条目（不能生成答案），confidence≥0.8 且答案条目唯一 → 匹配（matchedBy=model）。冲突/重复答案条目不应用，继续后续阶段。
- **知识库同题答案检索**：新增 `matching_knowledge` 阶段；从当前学习区全部知识库 chunks 用题干/选项/学科的中文二元组+英文/数字 token 召回 Top 5（同标签权重 ×1.25，排除当前批次），再调用 `LearnAI.matchKnowledgeAnswers` 严格判断“同一道题”，confidence≥0.85 且候选/格式有效才写入 `answerSource=knowledge_matched`，记录知识库 docId/title/ordinal/score/evidence。无可靠匹配不写，继续走 AI 双解补答。
- **优先级**：同题材料答案 `material`（不覆盖）→ 文件答案区 `material_matched` → 知识库 `knowledge_matched` → AI 双解 `ai_verified/ai_conflict` → `missing`；matched 题不会再进入 `fillMissingAnswers`。`normalizeMatchedAnswer` 对匹配答案按目标题型严格归一/校验（单选/多选/判断/填空/数值/主观题型，支持 answerText 字符串转换），格式不合法一律不写。
- **来源展示**：`questions.answer_evidence` / `answer_ref`（迁移 v6）持久化；`AnswerSource` 增加 `material_matched`/`knowledge_matched`；Store 映射/create/update 写入，人工改答案改为 manual 并清空证据/引用。Import 预览显示文件答案区/知识库匹配徽标、答案依据、匹配来源（《资料》第 N 段 / 答案区题号+原块）；Bank 详情显示来源徽标与答案依据；`AnswerSource` 类型、questionFromRow 等同步。
- **匹配进度/断点**：`ImportJobProgress` 增加 matchedFile/matchedKnowledge 与 matching_file/matching_knowledge 阶段；worker 在文件匹配/知识库匹配/补答批次 checkpoint 保存 proposal；暂停后继续只处理仍 missing 的题，保留 material_matched/knowledge_matched；UI 进度与历史显示匹配计数；cue 同源文件续跑。
- **42MB**：新增共享 `MAX_IMPORT_FILE_BYTES = 42*1024*1024`（shared/types）；客户端 Import.tsx 校验与文案改为 42 MB；服务端 importer 解码后校验改为同一常量；host RPC body 上限由 30MB 提升至 80MB（容纳 42MB 文件的 ~56MB base64 JSON）；README ≤42MB。
- **测试**：新增 `test/answer-matching.test.mjs` 4 项（跨块确定性文件答案区匹配→material_matched、无 two-pass 调用、进度/摘要/证据；模型回退匹配 leftover key；知识库检索匹配→knowledge_matched+docId/ordinal/evidence；证据持久化+人工编辑清空+42MB 常量）。总计 58/58 通过（含新增 UI 契约），tsc 0；build + 44 项门禁通过。
- **边界**：答案区条目仍由模型抽取，极端排版/答案组合行可能不拆分为逐题（模型会保留原文组或返回 []）；未做向量 embedding，知识库召回是基于本地 token 的 Top-K + 模型严格复核；仍未实现扫描 PDF/图片 OCR；旧 knowledge.import/generateQuestions RPC 保持兼容但界面无入口。

## 0.6.0 — 2026-12-27

统一导入中心阶段 2–3：后台任务、分块持久化/缓存、文档级分类、进度/暂停/续跑/重试。

- **后台导入任务**：新增 `imports.start` / `imports.job` / `imports.control` RPC；`imports.preview` 保留为同步兼容包装（启动同一 job 并等待）。导入在后台逐块执行，页面可关闭/「后台运行」；导入历史自动轮询进行中的任务并显示进度，完成后点「查看预览」。支持暂停/继续（在块/补答批之间生效）、失败块重试、取消。
- **DB 迁移 v5**：`import_batches` 增加 source_hash、document_plan、stage、progress、error、paused、updated_at、doc_type、outline；新增 `import_chunks` 表（batch_id/chunk_index/offset/text_hash/status/analysis/error），索引 text_hash。分块分析结果逐块持久化；DSH 重启/刷新后 bootstrap 会自动恢复 queued/analyzing/answering 且未暂停的任务。`createImportJob`/`updateImportChunk`/`findCachedChunkAnalysis`/`updateImportJob`/`resetFailedImportChunks` 新增。
- **分块缓存/复用**：相同 text_hash 的已完成块会直接复用，必要时以 source_hash 提示「相同内容已由批次 xxx 导入」；重新导入同文件不重复消耗 AI 分析调用。失败块可单独重试，已完成块不重跑。
- **文档级模型分类**：新增 `LearnAI.classifyDocument()`（`import.classify` 作业）：模型先判断 docType（textbook/handout/exam/answer_sheet/notes/mixed）、subjectTags、outline、摘要；失败不阻塞逐块提取。结果写入 job.docType/outline 和预览 `documentPlan.docType/outline`；导入中心的资料计划显示。
- **进度的双解补答断点**：fillMissingAnswers 支持 shouldStop/checkpoint：每批补答后把 proposal 中间结果写入 import_batches；暂停在批次边界生效，恢复时只处理仍缺失答案的题，保留已校验/冲突结果（按题型+题干匹配）。最终 summary/warnings 记录补答数、冲突数、未解数。
- **UI**：导入页改用 start + 轮询 job：显示阶段/已分析块数/失败块/补答数/冲突数/文档类型；提供暂停/继续/后台运行；历史记录显示 `AI 分析中 / 补答校验中 / 已暂停 / 预览未确认` 与进度，进行中任务每 1.5s 自动刷新；支持从历史打开 `preview_ready` 预览。状态文案与预览 docType。
- **测试**：新增 `test/import-jobs.test.mjs`（start 后轮询到 preview_ready + 分类结果 + 覆盖；暂停后 analyzed<total、resume 补齐且不重跑已完成块；相同内容第二次导入全部命中分块缓存；单块失败保留 coverage、retry 只重跑失败块）。总计 tsc 0；53/53 通过；build + 44 项门禁通过。
- **明确边界**：本次未实现真正的 `import_items` 归一化表（仍以 import_batches.proposal JSON + import_chunks 为主）、跨块答案区/题号自动关联（仍走提取 + 双解补答）、扫描 PDF/图片视觉 OCR。旧 knowledge.import / generateQuestions RPC 保持兼容但无界面入口；导入页面「重新分析」需通过重新导入/重试失败块完成。

## 0.5.0 — 2026-12-27

统一导入中心（阶段 1）：知识库、题库、知识树共用一次导入生命周期。

- **导入中心成为唯一导入入口**：知识库页面移除文件/文本/DeepSeek 链接的独立导入表单、自动出题/重新分类按钮；改为只读管理（查看、标签筛选、搜索、生成讲义、下载、删除）并提供「去导入中心导入资料」跳转（`Knowledge.tsx` 不再调用 `knowledge.import`/`knowledge.generateQuestions`）。
- **一次导入同时生成三库**：`imports.preview` 新增 `documentPlan`（标题、来源类型、标签、块数、字数）；预览弹窗显示「提交时同时保存到知识库」及完整资料信息。`createImportPreview` 在 `import_batches.source_text` 保存完整原文（不仅 1800 字预览），源文本不再丢失。
- **一次提交原子写入**：`commitImport` 在同一事务里保存：完整知识库文档（`knowledge_docs.import_batch_id` 关联批次，生成 chunks、标签、来源）、所选题目、知识点、关系；`created.documents` 返回文档 id；`ImportBatch.counts` 增加 `documents`。只有实际 commit 才写入知识库，preview 不污染资料库。
- **一次撤销覆盖三库**：`undoImport` 根据 audit.created 删除该批次创建的文档（同时级联 chunks）、题目、节点、边；原有题目作答/测验/外部引用等安全拦截保持不变。导入历史/成功提示显示资料数。
- **DB 迁移 v4**：import_batches.source_text；knowledge_docs.import_batch_id + 索引。向后兼容旧批次（无 source_text/documentPlan → 不自动建文档；无 documents → undo 跳过）。
- **测试**：新增契约断言知识库页无独立导入/自动出题、跳到导入中心；service 导入 mock 测试断言 preview 不写知识库 → commit 创建 1 份带同批次 id/标签/完整原文的文档 → undo 同时删除文档与题目；tsc 0；48/48 通过；build 与 44 项门禁通过。
- **未完成（后续阶段）**：后台任务队列/断点续跑/块级缓存、独立 document-level 分类 pass（文档类型/段落角色 answer_key 关联）、跨块答案区匹配、归一化 import_jobs/import_chunks/import_items 表、重复资料 hash 复用与跨库去重。旧 `knowledge.import` / `knowledge.generateQuestions` RPC 暂时保留仅兼容，不再有 UI 入口。

## 0.4.0 — 2026-12-27

导入缺答案题目的 AI 双解补答与校验。

- **答案来源与状态字段**：DB 迁移 v3 为 questions 增加 `answer_source`（material / ai_generated / ai_verified / ai_conflict / manual / missing）、`answer_status`（ready / needs_review / conflict）、`answer_confidence`、`answer_verified_at`、`answer_reasoning`、`answer_draft`。`createQuestion`/`updateQuestion`/`questionFromRow` 完整持久化；人工编辑答案会把来源改为 manual；材料答案绝不覆盖。
- **AI 提取标记**：`ai.analyzeImport` 给每个原题写入 `answerSource=material`（材料有答案）或 `missing`（允许缺答案，status needs_review）以及 `source.chunkIndex`；相似题为 `ai_generated`。
- **两次独立 AI 补答**：新增 `LearnAI.answerQuestions()`（仅依据该题所在分块原文 + 题目自身，绝不提供第一遍答案或其它题答案；要求无法确定时 `solvable=false`，禁止编造），`service.fillMissingAnswers()` 先跑独立解 A、再跑独立解 B；客观题按题型归一比较（单选/判断/多选集合/填空 accepted 交集/数值容差），主观题由新增 `judgeAnswerAgreement()` 第三方复核核心结论/关键步骤是否一致。只有双解一致且严格格式校验通过才写入答案 → `ai_verified`、`ready`、置信度取较小值；客观题 status=active，主观题保留 needs_review 并标 AI 参考答案；冲突 → `ai_conflict`、`conflict`、不写 answer/answerText、保存两次候选到 answerDraft、warning 禁止自动判分；无法确定/调用失败/预算不足 → 仍 missing，warning 说明，绝不用本地规则猜。每批 30 题，与提取分块上下文绑定；审核作业计入每日 AI 上限。
- **UI**：导入预览与题库详情显示「材料答案 / AI 补答 · 已校验 / AI 补答 · 冲突 / 缺答案 / 人工答案」徽标；已校验补答在预览显示 AI 推导摘要；冲突与未补答案会随 warnings 显示。知识库导入的自动出题同样走这套补答逻辑，仍全部进待确认。
- **测试**：`test/import-ai.test.mjs` 新增双解一致（fill 验证 → ai_verified/active）、双解冲突（不写答案、ai_conflict/answerDraft）、SQLite 持久化与人工编辑转 manual、`allowIncomplete`；tsc 0；47/47 测试通过；build 与 44 项门禁通过，安装 0.4.0。
- **边界**：补答仍同步执行（大量缺答案题会较慢，后台可暂停队列未实现）；主观题/证明题即使双解一致仍只是 AI 参考答案，建议人工复核；依赖缺失图形的题模型应返回 solvable=false，不会硬编答案；无答案原题可先导入但不会进入自动判分直到 verified/人工补充。

## 0.3.1 — 2026-12-27

修复「导入很多题却只有四道题」：根因与导入完整性修复。

- **根因 1（提示词主动少提取）**：0.3.0 的 `analyzeImport` 提示词仍要求「只提取带答案的完整题目，最多 8 道原题 + 5 道相似题」。用户导入的高数复习 PDF 大多数题目没有答案，模型因此跳过绝大部分；实际最新批次只返回 4 题（single / calculation / calculation / essay）。现在改为：**必须提取本块出现的全部题目，包括没有答案、只有题干/选项、填空空白、计算/证明题；不得因缺少答案跳过，不得编造答案**；相似题 0–10 道必须给答案。每块校验上限放宽到 80 道原题 / 20 道相似题、32 节点 / 48 关系，analyzeImport 传 `maxTokens: 8000`。
- **根因 2（严格校验把无答案原题丢弃）**：`normalizeVariant` 之前对填空/数值/主观题缺答案、多选不足 2 个正确项一律返回 null。现在新增 `allowIncomplete`：材料原题允许缺答案 → `status='needs_review'`、置信度 0.68、警告「请补充答案后再用于自动判分」；`similarQuestions` / 测验变式仍严格校验（缺答案直接拒绝）。已标为待确认的无答案原题可先入库，不进入自动判分。
- **根因 3（PDF 文本抽取顺序错乱导致模型看不懂）**：unpdf `extractText` 输出按绘制顺序，公式/行被拆乱；改为 `extractTextItems` 按 y 基线（上→下）、x（左→右）重建行后再送给模型（纯格式解码，无语义），实测同一份「高等数学B1复习题（2025）.pdf」文字从乱序变为可读的题号/题干行，文本 5062 字、3 块。DOCX OMML 公式与扫描件 OCR 限制仍在。
- **分块更细防止输出超限**：默认从 7000 字/400 重叠改为 2500 字/250 重叠；更多块、每块输出更可控。导入中心仍显示 `已分析 x/y 块`。0.3.0 已确认的「最近一次 AI 批次」在 DB 中状态为 `undone`，题目为 0，残留 3 个知识点（旧批次 diff 残留，非本次修改）；修复后请在刷新页面后重新导入该 PDF。
- 测试新增：未作答原题 `allowIncomplete` 归一为 `needs_review`，未作答严格生成题仍为 null；总数 **44/44** 通过；tsc 0；构建与 44 项门禁通过。真实模型下重新导入的题量需用用户 DSH 账号验收（自动化测试为 mock AI + 真实 PDF 解码）。

## 0.3.0 — 2026-12-27

**导入解析全部交给模型**（会话/讲义/教材/文件/粘贴文本）；本地只剩无损格式解码、格式校验与存储。

- **AI-only 语义解析**：移除 `imports.preview` 的本地规则解析（`buildLocalPreview`、`parseQuestionsFromText`、`guessSubject`、heading 节点/表头猜题等）与本地回退；导入预览现在只接受 AI 产出的题目、知识点、关系。AI 不可用/失败时预览为 `pending`，原文保留但不生成任何本地题目/知识点，警告明确提示后续重试。
- **全量分块，不再截断**：新增 `chunkSourceText()`；长材料按 ~7000 字分块（少量重叠），逐块调用 `ai.analyzeImport`，每块都覆盖；不再使用 28k 截断（前 22k + 后 4k），也不再限制总题数。跨块知识点按标题合并、边去重、题目按标准化题干去重；每块 AI job 记录块号。预览增加 `coverage`（总块数/已分析/失败块）和 UI 徽标；部分失败时保留已完成块并明确警告，不用本地规则补。
- **AI 输出上限与提示词升级**：每块最多 24 节点 / 32 关系 / 8 道原题 + 5 道相似题；每条知识点/题目带 evidence 原文引用与块号；八种题型全部由模型判断。新增严格题型校验（单选正确选项必须存在；多选至少 2 个不重复正确项；判断归一 true/false；填空必须给 accepted；数值必须有限；主观题必须有 reference），不合格结果直接丢弃而不是本地猜。
- **知识库/导入中心统一走 AI 分块链**：知识库导入后自动分类/相似题也复用同一分块 AI 分析（`analyzeImportText`），不再单次截断；失败块在警告中说明，计数只记成功块；导入设计、问答工具、auto-organizer 仍共用同一 DSH 模型通道与每日额度。
- **格式解码去语义化**：CSV/XLSX 改为 Markdown 表格原文（保留原行列，供 AI 判断题目/答案列）；移除表头猜题；PDF 从 250 页上限放宽到 1000 页；XLSX 不再只取前 8 个工作表/每表前 1500 行。DOCX 仍用 mammoth 纯文本解码（公式/图片结构限制继续存在，扫描件图片仍提示需视觉/OCR 路线）。
- **工具调用同样不做本地题型猜测**：`learn_add_question` 现在必须由模型显式传 `type`，Host 不再按选项/答案形状猜题型。
- **测试**：importer 测试重写为格式解码 + 全量分块覆盖；service 导入测试改为 AI-only 无模型不解析 + mock AI 预览/commit/undo；新增 `import-ai.test.mjs` 验证多块全部调用 AI、coverage、跨块合并及失败块不回退本地。文档、UI 文案同步为「AI 解析 / 等待 AI 解析 / 已分析 x/y 块」。
- **边界（未变）**：后台 AI 仍是 DSH 文本模型通道；扫描 PDF/图片 OCR/视觉解析、DOCX OMML 公式保真、后台可暂停导入队列尚未实现；长文档目前是同步分块调用（可能等待较久，受每日 AI 上限与单次 90s 超时约束）。

## 0.2.2 — 2026-12-27

- 会话显示名称而非会话号码：会话标签弹窗不再显示原始 `session-*` 编号；无标题会话使用「标签 · 学习会话 · 更新时间」友好名称（不回退到 ID）；新会话标题从当前标签生成（如「数学 · 导师对话 12/27」），保存标签时也会把友好名称写入会话元数据。日期只用于区分同名会话，不展示会话号。
- 清理旧学习工作区会话：新增一次性受控清理队列 `pendingLegacySessionCleanup`。Host 启动/重载时从 DSH 活跃 workspaceRegistry 中 detach 指定旧会话（同步 workspace.json），再删除其会话日志目录与 projection cache；只包含旧版学习工作区中不存在的 session_meta 的 6 个旧会话，保留新模型的会话。队列消费完即清空，后续启动为空操作。
- 客户端契约测试新增：无会话 ID 回退、使用 sessionDisplayName。测试 41/41、tsc 0、构建与 44 项门禁。

## 0.2.1 — 2026-12-27

- 修复「会话标签」弹窗没有做主题/响应式适配的问题：`dsl-session-*` 样式改用真实 DS Learn 主题 token（`--dsl-surface` / `--dsl-border` / `--dsl-ink` 等），不再在深色主题回退成浅色卡片；标签编辑区改为标签 chip（可单个移除）、已有标签快速添加、输入框回车保存、移动端（≤600px）全宽折行排版。
- 同步修复本轮新增的 Knowledge 页面与 Quiz 题型配额样式中的无效 token（`--dsl-card`、`--dsl-line`、`--dsl-focus-ring` 等），避免深色主题白底/对比度异常；错误/警告提示改用主题 soft token。
- 增加客户端契约测试：扫描 `base.css` / `knowledge.css` / `quiz.css` 确保只引用已定义的主题变量，并断言标签 chip 编辑器与 600px 响应式规则；测试 41/41 通过，构建/44 项门禁通过。

## 0.2.0 — 2026-12-27

会话为单元 + 标签聚合 + 知识库 + 按题型组卷。

- **会话为学习单元**：取消按科目新建 DSH 工作区的 UI；所有导师会话进入同一个学习库/工作区。旧学习区在 bootstrap 时合并到第一个学习库（数据按 space_id 重新归属，旧空工作区不在 DS Learn 侧显示）。新增 `session_meta` 会话标签表与顶栏「学习范围」标签筛选；「会话标签」弹窗可给任意历史/新导师会话编辑标签（逗号分隔）。新会话继承当前标签。
- **标签聚合**：题目新增 `session_id`；`listQuestions`、`listNodes`、掌握度快照、错题、今日、报告与图形页都按当前标签过滤；同一标签下的多个会话共用题库与知识树，同名知识点合并，题目保留来源会话。知识树边只保留两端节点都在范围内的关系。
- **知识库**：新增 `knowledge_docs` / `knowledge_chunks`；可导入 DeepSeek 分享链接、PDF/DOCX/XLSX/CSV、Markdown/TXT/JSON 与粘贴文本（≤20MB），带标签、分段与来源。新增知识库页面（导入、按标签列表、查看、删除、重新分类/出题、下载）。新增 `learn_search_knowledge` 工具，按当前会话标签/顶栏标签检索并返回带出处的片段。
- **自动分类与相似题**：AI 导入分析扩展为最多 6 道材料原题 + 4 道同知识点相似题，并分类到 single/multiple/true_false/fill/numeric/short/calculation/essay 八种题型；导入知识库时自动执行（资料先保存，AI 失败不丢资料），生成的题目进入题库「待确认」，节点/边进入待确认；题库详情新增「确认采用」。原导入预览也受益于相似题。
- **按题型自选数量组卷**：`QuizConfig` 新增 `typeCounts` 与 `tag`；测验页用 8 个题型数量输入替代单题量输入（各 0–20，合计 1–60）。基础模式只允许客观题（单选/多选/判断/填空/数值）；智能模式可按缺少的题型让 AI 生成相似变式补齐并校验题型，不足时给出各题型缺口，不静默换题型。`quizzes.create` 多题型校验、生成与事务保存，`listQuizzes` 按标签过滤。
- **一键生成整合讲义**：知识库页按当前标签汇总资料、知识树知识点与例题，通过后台模型生成带来源引用的 Markdown+LaTeX 讲义，保存为 `kind='handout'` 资料，可在知识库查看/下载/删除；带 AI 每日上限与任务记录。新增 AI 方法 `generateHandout` 与 `learn_search_knowledge` 检索路径。
- **测试与兼容性**：新增 `test/features.test.mjs`（标签聚合与隔离、旧学习区合并、题型配额与基础模式拒绝、知识库导入自动出题/检索/讲义 mock AI 全链路）；更新客户端契约；版本号 0.2.0。数据库迁移 v2 为增量 ALTER/CREATE，新会话列 `session_id` 可空兼容旧数据。

## 0.1.0 — 2026-12-26

首个可安装版本（DSH 0.3.0-rc.5）。

- 新增 DeepSeek Learn 学习工作台：侧栏入口、全窗口 Learning Shell、学习区切换、移动端导航。
- 新增学习区、题库、错题库、测验（基础/智能）、知识树、知识抽屉、导入中心、学习报告与设置页面。
- Host 新增 SQLite 学习数据服务（`node:sqlite`，WAL/外键/版本化迁移）、会话/学习区桥接、作答判分、错题状态、掌握度证据模型与备份导出。
- 新增专用预设 `ds-learn-tutor`：复制标准预设完整工具组合，并加入 `learn_*` 学习工具；Computer Use 按 DSH 默认 CUA 机制提供（macOS/Windows）。
- 新增文档导入：DOCX / PDF / XLSX / CSV / Markdown / TXT 本地解析，DeepSeek 分享链接专用接口与回退提示；支持预览、确认与撤销。
- 新增 AI 后台任务（分类整理、错题变式、主观题批改、学情分析、导入知识点整理）：复用 DSH 当前模型账户，带每日次数上限与任务记录；AI 不可用时自动回退本地结果并诚实提示。
- 新增 KaTeX 自托管公式渲染（字体内嵌，无 CDN 依赖）与「晨光书房 × 学习仪表」浅/深色设计系统。
- 修复：Client 插件未注入 `uiWorkspace` 导致「AI 导师」/会话点击创建会话后无法进入对话的问题；新增 Client 服务访问静态契约测试。
- 修复：侧栏科目现在有显式的「＋ 科目」管理入口（添加/删除，即写当前学习区的 `subjectTags`）；测验科目范围可直接打开管理科目。
- 新增：会话行移除按钮，确认后归档会话并清理当前会话状态；会话列表按 DSH 归档状态过滤。
- 修复：复用当前学习区最近一次导师会话（本地记住会话 ID + 既有会话兜底），减少重复创建空会话。
- 重构（废除 overlay 壳层）：Learn 页面改为 DSH 原生 `main` 面板（key `ds-learn`），DSH 原生侧栏作为唯一全局导航；不再注册 `shell.overlay`，不再自绘侧栏、测量或修改 DSH 原生 grid。
- 学习工作台新增页内顶栏：学习区（科目）切换、新建科目、学习功能标签、AI 导师/新对话/返回 DSH；页面在原生主区域获得完整宽度，侧栏折叠、审批/追问/设置模态交还 DSH 原生机制。
- 会话入口改为 DSH 原生 conversation：AI 导师/新对话打开原生会话；会话切换、重命名、归档（删除）使用 DSH 原生侧栏的会话菜单；保留导师会话的 hero 预设固定标记（仅当前会话为导师会话时生效）。
- 分区模型统一为「学习区 = 科目」：移除侧栏科目标签管理、科目管理弹窗、测验页管理科目入口与新学习区弹窗的科目标签字段；旧 `subjectTags` 字段保留但不参与 UI 默认筛选；设置页移除科目标签编辑。
- 做题/导入/报告使用学习区隔离；题目级「科目」文案改为「主题」，题目主题筛选保留。
- 题库来源标注：每道题的卡片与详情始终显示「原题」或「AI 生成」徽标（AI 变式/提取或手动/导入/会话原题），详情「题目来源」同时展示具体来源；AI 导师工具 `learn_add_question` 新增 `aiGenerated` 与 `parentQuestionId` 参数，要求模型如实标明 AI 生成题。
- 原生会话页标题旁新增「学习工作台」返回按钮（DSH 原生 `conversation.session.header.actions` 槽位，仅当前平台注入，无 overlay）；从任何 DSH 原生 conversation 都能一键回到 Learn 上次打开的页面，原生侧栏的 DS Learn 入口继续保留。
- 修复返回按钮范围与空白会话缺口：标题栏按钮现在只对 `ds-learn-tutor` 会话（或 Learn 创建并记录的会话）显示，普通工作区/普通预设会话返回 `null`；另在 DSH 原生 `conversation.hero.options` 注册同款按钮，覆盖标题栏被 DSH `hideChrome: blank` 隐藏的空白新导师会话，首条消息发送后由标题栏按钮接管。
