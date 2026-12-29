# DS Learn 交接任务清单（当前）

> 生成日期：2026-12-29。配套文档：[HANDOFF.md](./HANDOFF.md)、[verification.md](./verification.md)。
> 代码基线：`d84b2ab`（v0.23.0）；分支 `feat/cross-platform-import-v0.23.0`；生成时工作树干净、与 `origin` 同步。交接文档提交后 HEAD 会前移，**以 `git log -1` 为准**。
> 这里只列当前还有价值的工作。v0.9.0 旧任务已归档到 [archive/](./archive/README.md)，不要执行。

## 2026-12-29 v0.24.0 更新（旧 v0.23 任务仍保留为历史）

- [x] 统一答案契约、来源解析 v2、DOCX 表格/PDF 两栏/XLSX 共享提取、GBK/UTF-16 解码、文件内容识别、质量后检、Android 分块上传、题库/AI 写入契约、预览冲突 UI 已实现。
- [x] 离线 733/733、tsc exit 0、build 成功、check 58/58；未写真实库、未调用真实 AI。
- [ ] 下一优先：Android 真机验证（文件选择器、content URI 无后缀、`.bin`/WPS MIME、低内存 42MB、WebView 分块上传）——当前环境无 Android 真机。
- [ ] 下一优先：Windows 真实 DSH 宿主验证（`officeKit` 转换/失败降级、GBK/UTF-16 文件、Word 表格、文件选择器）与 Windows CI 复跑。
- [ ] 在用户明确同意后，用临时 dataDir/fake AI 或真实样例验证 `imports.repairSource` 能修正历史 `multiple choice=["A"]`，不要自动迁移真实库。
- [ ] 如继续版本发布：确认 commit/tag/PR 策略，重建 `index.js`/`client.js`/`tools.js`，并更新 verification 的最新 CI 证据。

## 接手第一步（必做，约 10 分钟）

- [ ] 读 [HANDOFF.md](./HANDOFF.md) 的「先读这段」与「已知边界」，再读本文件。
- [ ] 只读核对：`git status --short --branch`、`git log -3 --oneline`、`git rev-parse HEAD` 与 `git rev-parse origin/feat/cross-platform-import-v0.23.0`。
- [ ] 只读核对当前真实库快照（不要写入）：
  ```bash
  sqlite3 -readonly -header -column "$HOME/.dsh/ds-learn/desktop/learn.sqlite" \
    "PRAGMA user_version; SELECT (SELECT COUNT(*) FROM questions) questions,(SELECT COUNT(*) FROM quizzes) quizzes,(SELECT COUNT(*) FROM attempts) attempts,(SELECT COUNT(*) FROM ai_jobs) ai_jobs;"
  ```
  生成时为 user_version=12、601 题、10 quizzes、39 attempts、563 ai_jobs、11 次错答 attempts、1 个学习区（我的学习区 → `731d487e-1ec0-4e5d-a5c3-63f628275cb5`）。
- [ ] 向用户汇报你读到的现状、你打算做的第一件事，再开始写代码/改数据。
- [ ] 不要重新做 v0.23.0 已完成的跨平台导入实现；先看本清单的优先级。

## P0 — 真实宿主与真机验证

### P0-1 DSH 真实宿主上的 Office 页面渲染（未 live 验证）

- 现状：`renderOfficePages` 仅在 fake `officeKit.convert` 契约 + PDFium 集成测试中验证；真实 DSH `ctx.get('officeKit').convert` 从未 live 调用。`getImportCapabilities` 会在 DSH 0.4.0-rc.1 上检查 `officeKit.discoverRuntime()`；真实宿主上的返回值也未通过带认证 RPC 读到。
- 动作：在真实 DSH 宿主（本机 macOS 0.4.0-rc.1，或 Windows/Android 的目标 DSH）验证：
  - 打开导入页能读取 `imports.capabilities`（页面能力提示应反映真实 officeKit/pdf 状态）。
  - 在**不污染真实学习数据**的前提下（临时 dataDir/测试学习区，或先获得用户明确许可）用一个小 DOCX/XLSX 走 `auto` 导入，确认 `officeKit.convert` → PDF → PDFium → 页面 PNG 链路。
- 验收：记录 capabilities 实际输出、officeKit 是否可用、真实导入 warning/结果；更新 [verification.md](./verification.md)。如果 officeKit 不可用：确认自动降级为文本模式并显示 warning；`page` 模式给出清晰错误。
- 注意：本机 DSH Web 需要认证，旧的签名 cookie 伪造尝试失败；不要用前台 GUI/CUA。可通过用户提供授权的本地会话、DSH 自身界面由用户确认，或设置可注入的测试 renderer 做后台验证。

### P0-2 Android 真机与 Windows 原生环境（Android 未真机验证）

- 现状：GitHub Actions Windows runner 已通过；本机 macOS 通过；**Android 真机从未运行**（也无 Android 宿主环境）。CI 只覆盖 Node/桌面类测试，不代表 Android WebView / 文件选择器 / 下载分享真实行为。
- 动作（用户允许在真机操作时）：
  - Android 上导入 `.pdf`、`.docx`/`.xlsx`、`.heic`，以及无扩展名/`.bin` 文件（content URI）；确认 MIME 兜底、HEIC 转换、Office 能力提示、文本模式开关。
  - 测试导入页的文件选择、42MB 限制、读取超时、下载备份/讲义/报告、剪贴板复制、Quiz 图片压缩。
- 验收：在 verification 记录每条结果/设备/宿主版本；发现缺陷则开新修复分支（不要直接在真实库上试破坏性操作）。
- 边界：当前 README 明确 Android 真机未验证；CI 的 Ubuntu/Windows 成功只覆盖测试套件。

### P0-3 GitHub Actions macOS runner 排队（基础设施，不是代码失败）

- 现状（截至生成时）：最新运行 `52292614731`（提交 `d84b2ab`）中 Ubuntu、Windows 通过；macOS 任务排队满 15 分钟被 GitHub 自动取消；较早运行 `52287401108` 中 macOS 任务通过（42 秒完成全部 9 步）。
- 动作：在 Actions 页面重跑 macOS 任务，或稍后重推/改 runner label（如 `macos-15`，先确认可用性）获取完整通过；若仍只差排队，保留两条证据即可，不要误报成测试失败。
- 验收：最新提交三系统全部成功；如果继续受 runner 限制，在 verification 中明确写“Ubuntu/Windows 通过 + macOS 较早运行通过 + 最新 macOS 排队取消 + 本机 macOS 584/584”。
- 可选改进：给 workflow 加 `concurrency` / 文档 paths-ignore 减少排队；这是工作流改动，会触发新一次 CI。

## P1 — 代码/测试质量与已知缺口

### P1-1 按文件类别的文本能力与错误建议

- 现状：`ImportCapabilities.text` 为 `{pdf, office}`，但 `importCapabilityView` / 文本模式可用性是全局 OR；`importSourceModeForFile` 在当前类别 text=false 时会静默回退 auto。当前 host 固定 text 全 true，所以暂未暴露；混和能力下 PDF/Office 会误导。
- 动作：在 `import-state.ts`/`Import.tsx` 按当前文件类别计算文本可用性/建议；修纯空白 TXT 被提示为“扫描件转图片”的文案；补对应单测。
- 验收：混合能力下 UI 与后端行为一致；`client-import-platform` 增加按类别测试。

### P1-2 42MB 上传内存与移动端压缩真机验证

- 现状：客户端已从 data URL 改为 `arrayBuffer` + 分块 base64（无 `readAsDataURL`），但 42MB 单文件仍产生 56MB base64 串 + JSON 请求体；Android 低内存 WebView 有 OOM/卡顿风险。Quiz 图片压缩（10MB 上限、Canvas 最长边 2000、JPEG 0.85）仅静态测试通过，未真机验证。
- 动作：在真实 Android 设备测 20–42MB PDF/Office 文件；若问题复现，考虑分块流式上传/降低移动端上限/提前压缩；给 Canvas 压缩补至少一个可注入 canvas 的运行时测试（或明确写边界）。
- 验收：真机结果记录；低端设备不崩溃/有清晰超时错误；不要静默丢数据。

### P1-3 能力探测与真实 RPC 的工具链

- 现状：`imports.capabilities` 的 service dispatch 测试覆盖（fake ctx/RPC 层）；没有带认证的 live RPC probe。capability 的 `officeKit.discoverRuntime()` 有 6s 超时保护；若超时/不可用会显示不可用（auto 仍先试页面再 text fallback）。
- 动作：如有需要，建立可复现的本地带认证探测方式（不要伪造/泄露会话凭据）；或在用户确认下让用户从界面触发导入并观察能力输出。不要把 live 未验证写成已验证。
- 验收：至少一次真实宿主 capability 输出和真实导入截图/日志证据（遵守无前台 GUI 约束，可用后台日志/脚本）。

## P2 — 更小但仍值得做的项

- [ ] 旧 Android WebView（Chrome<105）`:has()` 的焦点/禁用样式退化：核心布局已加 `.dsl-page--quiz` 回退，但 `quiz.css` 焦点/禁用 `:has` 仍仅现代 WebView；可加 `@supports not selector(:has(*))` 回退。
- [ ] HEIC/超大图解码峰值：目前有 5000 万像素上限，但 HEIC 需先解出完整像素；可在解前读取尺寸或降低上限，需真机内存测试。
- [ ] 旧 WebView 的 `color-mix` 仅关键表面加了 fallback；其他 hover/边框/徽标仍依赖 color-mix（Chrome<111 会丢声明）。
- [ ] CI workflow 可在用户同意下加 `concurrency`/`paths-ignore`，减少 docs-only 提交与重复 macOS 排队。
- [ ] 文档/交接最终状态：如果后来 CI 全绿，在 README/CHANGELOG/verification 更新为最新 run；当前文档已如实写“Ubuntu/Windows 通过，macOS 较早运行通过，最新 macOS 排队取消”。
- [ ] 合并/发布：分支 `feat/cross-platform-import-v0.23.0` **未合并到 main**；PR 链接：https://github.com/bigfatdsh/dsh-ds-learn/pull/new/feat/cross-platform-import-v0.23.0 。是否合并、是否打 tag 需要用户明确指示；不要擅自合并。

## 已确认无需重做的事（避免浪费时间）

- [x] 不再把 PDF 页面渲染改回 macOS `osascript`/PDFKit，也不再用 `/usr/bin/sips` 转图片；`@napi-rs/canvas` 在本机 DSH Node 因 macOS 代码签名无法 dlopen，已弃用。见 [HANDOFF.md](./HANDOFF.md) 的决策记录。
- [x] pnpm 配置已稳定：`pnpm-workspace.yaml` 的 `allowBuilds: { esbuild: true }` + `autoInstallPeers: false`；`package.json` 的 `pnpm` 字段在 pnpm v11 已不被读取，不要加回去。不要裸跑 `pnpm add`（曾把 @deepseek-ai peer 装进 node_modules 导致 tsc 失败）。
- [x] Windows LF：`.gitattributes` 已强制文本 LF；不要把二进制测试 fixtures（heic/bmp/tiff 等）当文本转换。
- [x] v0.23 已跑本地 584/584、tsc、build、check 56；未做真实 AI/真实数据写入。不要重新开一版“v0.23 跨平台实现”。

## 操作红线

1. 用户要求：复杂改动前先汇报已知内容和方案，获批后动手；不要试图通过提问索取执行授权。
2. 禁止任何前台 GUI/CUA 操作；只做后台检查、脚本和测试；UI 可由用户刷新后确认。
3. 不要调用真实模型/AI provider、不要写真实库或执行真实删除/导入，除非用户针对该操作明确同意；优先用 fake AI 与临时 dataDir。
4. 不修改 DSH 官方源码；只改 `dsh-ds-learn`（或明确属于本任务的用户配置）。
5. 不打印、不提交 token/密钥；`~/.dsh/github-token` 现已升级为全权限 GitHub CLI OAuth token，旧 token 备份在 `~/.dsh/github-token.repo-scope-20261228193321.bak`。如果不再需要 GitHub 写入权限，在 GitHub Settings → Applications → GitHub CLI 撤销并在本机清理凭据。
6. 每次代码变更后重建 `index.js`/`client.js`/`tools.js`（它们是仓库跟踪产物）并提交；保留 584+ 测试全绿、tsc、build、check 56+。
7. 上下文接近满时：停止继续实现，生成/更新交接文档（本文件与 HANDOFF.md），保留未完成事项和证据，不要带着错误状态继续。
