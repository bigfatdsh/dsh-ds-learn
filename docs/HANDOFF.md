# DS Learn 导入修复 — AI 任务转接文档

> **历史快照（已由 v0.23.0 取代）**：以下 v0.9.0 状态与待办是 2026-12-27 约 14:40 的转接记录，不是当前状态。v0.10.0 真实 6/6；v0.10.1 公式；v0.11.0 删除；v0.12.0 自动 AI 补全；v0.13.0 全模块稳定与测验来源；v0.14.0 自动确认；v0.15.0 详细解析/错题知识点；v0.16.0 原文跨页修复/取消限额/价格花费；v0.17.0 测验按题型排序；v0.18.0 全局标签管理；v0.19.0 导入相似题选项+多选顺序；v0.20.0 导入硬清理+顶栏；v0.21.0 测验首页外层滚动复位；v0.22.0 工作区绑定状态/手动修复入口；v0.23.0 跨平台导入（PDFium WASM、officeKit、纯 JS/WASM 图片解码、sourceMode、能力预检、移动端 helpers；584/584 测试通过、56 门禁、已重装 0.23.0）。当前状态请看 [verification.md](./verification.md) 的 v0.23.0 小节。

> 快照时间：2026-12-27 约 14:40（Asia/Shanghai）
> 接手的 AI：先读本文件，再做只读确认，然后先向用户汇报计划、等确认后再改代码。**不要直接宣布修复成功。**

---

## 0. 一句话现状

**v0.9.0 已构建、已安装、已被当前运行进程加载，不是旧包/没重启；但真实高数 PDF 导入仍然只成功 1/6 页，5/6 页失败。根因是 AI 输出义务/输出预算设计错误，不是简单的 maxTokens 数字问题。现在用户要下个 AI 接手，先全面理解本文件和真实失败证据。**

样本：`/Users/yangletian/Downloads/高等数学B1复习题（2025）.pdf`（6 页，公式密集的试卷，含填空/选择/计算/应用/证明）。

---

## 1. 用户要求与当前授权状态

### 最新授权（截至快照）

- 用户要求“全面修复”并“排满子智能体”“独立审核”“找问题”，这些已完成到 v0.9.0。
- 但 v0.9.0 在真实用户场景上仍失败，用户非常不满，要求“全面分析、检讨、找问题”，并要求**找问题/分析全部由子智能体完成**；随后要求“**全面编写转接文档，梳理转接任务流程，给下个 AI 完成**”。
- 当前状态：**只写转接文档，尚未获得新的具体修复方案批准**。下一个 AI 应先向用户汇报方案并等待确认；不要直接恢复旧代码路径或开始烧 AI 额度。
- 用户语气负面是事实，不要用“已修复/测试全绿”安抚；必须诚实说明当前未解决。

### 长期要求（保留，不要回退）

1. **统一导入中心**：知识库/题库/知识树的导入统一从导入中心进入；一次提交同时保存知识库资料、题目、知识点/关系；整批撤销三库联动；知识库页面只浏览/检索/讲义/下载/删除，不再有独立导入表单。
2. **后台导入任务**：导入任务要异步、可暂停/继续/失败重试/查询进度/历史；`imports.start/job/control`。
3. **AI 读取文件**：用户此前明确要求“**全部交给 AI，不要代码识别**”。后来 v0.8/0.9 把 PDF/图片/Office 渲染成页面图片交给视觉 AI；TXT/MD/JSON/CSV 直接把原文本交给 AI；导入链路禁用 `knowledge.import` / `knowledge.generateQuestions`。**这是用户当时的硬要求，下个 AI 不要擅自恢复 PDF 本地文本抽取（即使架构审计建议这样做）；若要改，必须先把取舍向用户说清楚并取得明确批准。**
4. **42MB 单文件上限**：客户端/服务端共享 `MAX_IMPORT_FILE_BYTES = 42 * 1024 * 1024`；Host RPC body 80MB 支持 base64。
5. **答案处理链（之前已建好）**：
   - 同题材料答案 `material`
   - 文件答案区 `material_matched`
   - 知识库同题答案 `knowledge_matched`
   - 缺答案两次独立 AI 补答 → `ai_verified` / `ai_conflict`
   - 人工 `manual`；缺答案 `missing`
   - 题目字段：`answerSource`, `answerStatus`, `answerConfidence`, `answerVerifiedAt`, `answerReasoning`, `answerDraft`, `answerEvidence`, `answerRef`
   - 答案证据/答案引用/是否保存、人工编辑转 `manual` 并清空证据。
6. **默认每日 AI 上限 30 次**（`src/shared/defaults.ts`），失败/拆分/子调用也计数——本次正是被耗尽。
7. **纯后台验证**：用户禁止前台 GUI/CUA/截图/点击验证；可以 tsc、node 测试、构建、调用后台 RPC/服务逻辑/DOM 测试（不要用 CUA）。
8. 仓库发布要更新 README/CHANGELOG/verification，并做 build + test + check + 安装。GitHub 推送经常超时，历史使用 GitHub API（见第 10 节）。
9. 不要泄露 `~/.dsh/github-token`；不要提交 `node_modules` 等。

---

## 2. 环境与版本

- 仓库：`/Users/yangletian/Documents/deepseek-harness/开发/dsh-ds-learn`
- 当前 HEAD（local 与 origin/main 对齐）：`6b85207`；tag `v0.9.0`；上一版 `25bb759` v0.8.0。
- 构建产物：`index.js` / `client.js` 已重建并与工作树一致；当前已安装（profile symlink 到仓库）并被运行中的 DSH 进程加载（2026-12-27 14:25 重启；最新批次 14:25:41 之后使用 v0.9 新路径）。**不要再让用户重装/清缓存/重启来解决。**
- 数据库：`~/.dsh/ds-learn/desktop/learn.sqlite`（当前 `user_version=7`）。
- 导入页图片：`~/.dsh/ds-learn/desktop/imports/<batchId>/pages/page-XXXX.png`。
- 样本 PDF：`/Users/yangletian/Downloads/高等数学B1复习题（2025）.pdf`。
- 默认模型（当前会话配置）：`deepseek-account/deepseek-flash`，`reasoningEffort: max`（`~/.dsh/profiles/desktop/cordis.patch.yml`、`orb-agent-models.json`；**不要改用户配置除非明确批准**）。
- Node：`/Users/yangletian/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node`。
- 常用命令（先 export PATH 包含上述 node 目录）：
  ```bash
  cd /Users/yangletian/Documents/deepseek-harness/开发/dsh-ds-learn
  ./node_modules/.bin/tsc --noEmit
  node --test --test-timeout=120000 test/*.test.mjs
  node scripts/build.mjs
  node scripts/check.mjs
  ```
- pnpm（若要安装依赖）：`node /Users/yangletian/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/pnpm/bin/pnpm.cjs ...`；注意直接 `pnpm add` 曾因 DSH 私有 peer `@deepseek-ai/dsh-type-meta` 404 失败，当前没有新增依赖。
- 插件安装/重装：用 `plugin_manager`（`remove_bundle` → `install_bundle`，target 为仓库路径）；最后结果 `application:"applied"`；真实修改后仍需提醒用户刷新页面。

---

## 3. 真实最新失败证据（已由只读取证子智能体核对）

最新批次：

```
id: imp_0076def3-c007-4b93-9c93-126dcd7751df
source: 高等数学B1复习题（2025）.pdf
input_mode: pages
status: preview_ready   stage: ready   error: NULL
progress: {"totalChunks":6,"analyzedChunks":1,"failedChunks":[0,2,3,4,5],"answered":0,"conflicts":0,"unanswered":10,"stage":"ready","message":"预览已就绪","matchedFile":0,"matchedKnowledge":0}
created_at: 2026-12-27T06:25:41.152Z (14:25:41 CST)
updated_at: 2026-12-27T06:33:08.175Z (14:33:08 CST)
```

- 只有 chunk index 1（第 2 页）成功：10 题、9 节点、3 边、10 题全 `missing`；`transcript` 1,181 字符、analysis JSON 15,126 字符。
- 5 个失败块：
  - chunk 0（第 1 页）：`AI_OUTPUT_TRUNCATED`，structured 阶段，6000 tokens，已生成 1206 字符
  - chunk 2（第 3 页）：structured，6000，已生成 3257
  - chunk 3（第 4 页）：**transcribe 阶段**，6000，已生成 1447
  - chunk 4（第 5 页）：structured，6000，已生成 5091
  - chunk 5（第 6 页）：`AI_BUDGET_EXCEEDED`（今日 30 次上限），无 AI job 创建
- 本导入共 19 个 `import.analyze` job：5 transcribe（4 成功 1 失败）、14 structured（5 成功 9 失败）；10 个失败全部 `finish=max-tokens, maxTokens=6000`。多处“已生成 0 字符”仍 max-tokens。
- 当天 ai_jobs 总 30，包含旧遗留 `running` job 也计数；额度已满，**现在重试只会继续 AI_BUDGET_EXCEEDED；先不要继续点击重试/重导**。
- proposal warnings 有预算耗尽/失败提示，但顶层 `error` 为空、1/6 成功仍是 `preview_ready`，历史显示“预览·未确认/预览已就绪”，可以确认导入已识别部分——**状态不诚实**。
- 旧 v0.8 批次 `imp_9c8c…` 是 3 块全失败、0 题；最新 v0.9 比旧的好一点（1/6、10 题），但目标场景未修复。
- 文档分类在 pages 模式改成合并后调用，但当日额度已满，`doc_type=NULL`、无 classify job；补答也被额度阻断。

---

## 4. 根因（独立审计汇总）

1. **reasoningEffort=max 吃输出预算**
   - 请求同时带 `maxTokens` 和路由的 `reasoningEffort: max`，流式收集只看 `text-delta`，不读 reasoning/usage。
   - 已出现 6000 tokens、partialText 0 字符仍 max-tokens。
   - 仅加 maxTokens/拆分不稳；应先对辅助提取调用尝试关闭/low reasoning，并记录 usage。
2. **6000 token 对真实密集页不足**
   - `transcribe` 固定 6000/180s，单页也可能 0 或 1447 字符就截断；
   - `structured` 6000，要求全量题目/节点/关系/答案区/解析/evidence，1181 字符转写已能压爆 6000；
   - v0.8 的 12000 也仍 3/3 失败，说明不是单纯调大，schema/输出义务太大。
3. **输出义务过大 + schema 字段顺序**
   - 结构化输出包含 nodes（每节点可 8000 字 content）、edges、questions（含所有字段）、answerKeys、evidence；
   - schema 顺序 summary→nodes→edges→questions→answerKeys，预算先花在知识点上，用户最想要的题目在后面；
   - 单页 transcribe 要求“不省略、不摘要”，转写和结构化各写一遍答案/公式。
4. **transcribe 无截断恢复**
   - 仅 structured 有二分递归；transcribe 一旦截断整页失败。
5. **structured 递归丢弃成功子片**
   - 只有整页所有分片都成功才 `updateImportChunk(status='done')`；一半成功一半失败则整页 `analysis=NULL`、源成功结果丢失、额度照扣。
6. **retry 原样重发**
   - retry 只重置 failed 块；同一图片/prompt/6000/reasoning max，不改变有效输入/预算；还消耗已满额度。
7. **额度与熔断**
   - 失败/中间子调用都计数；一次 6 页导入 19 次只出 1 页，30/天被耗尽；第 6 页及分类/补答被阻断；
   - 旧遗留 running job 也计额度。
8. **部分成功被标 ready**
   - 只要 doneChunks>0 就 preview_ready；1/6 仍“预览已就绪”；
   - UI 只对 0 成功/全失败特殊处理；旧 `preview_ready` 0/3 批次也无迁移；
   - failed 批次可能依然有部分 preview；UI 没有强阻断整批确认（只警告）。
9. **已知但不限于**
   - `imports.start` 在创建 job 前同步渲染 PDF/Office（长渲染无法查进度/暂停，审计已指出 README 仍写“立即返回”）；
   - 纯文本 full 模式仍是 8000 token 无恢复（txt/md/csv 的 2500 字块可能复发）；
   - `matchAnswerKeys`/`matchKnowledgeAnswers` 遇 AI_OUTPUT_TRUNCATED 只 warning + break，放弃后续批次（不写错但少用答案）；
   - 讲义未做分节续写，只做覆盖警告；
   - Graph CSS 死样式等。
10. **不是根因的**
    - 不是旧 bundle/未重启（已证明 v0.9 host/client 被加载）；
    - 不是 PDF 渲染失败/图片附件失败（6 页 PNG 1190×1684 都可读，transcribe 有成功案例）；
    - 不是文档分类导致本次失败（没有 classify job）；
    - 不是 deepseek-flash 不支持图片（transcribe 成功多次）。

---

## 5. “最近导入只有三条”审计

- **当前代码没有 3 条硬上限**：`imports.list` 服务端默认 30、SQL `ORDER BY created_at DESC LIMIT 30`；前端 `batches.map` 全量渲染，无 slice/折叠；`Import.tsx` 无 3 条切片。
- 真实库当时同 space 有 **5 条**记录（3 条 preview_ready + 2 条 undone），不是 3。若用户现场只见 3 条，最可能是首屏/滚动位置/旧前端缓存/视觉高度；只读审计无法直接读浏览器渲染，不能定论。
- 真正问题：默认 **30 条、无分页/加载更多/真实总数/状态筛选**；旧失败记录被 `preview_ready` 伪装、被新记录挤到下面；首屏看不到“需要处理/失败 + 重试”；`共 N 批` 实际只是已加载页数（≤30）。
- 其他 UX 问题（审计）：失败批次只有 `batch.error`/summary 显示，块级错误不通过 API 返回 UI；0/总块旧记录仍显示 preview；旧 failed 无 source_text 却显示重试（重试会再失败）；预算耗尽仍允许点重试；无取消按钮；`lastResult` 在新导入开始/失败时不清，可能残留“上一次导入完成”；轮询在 `loadBatches` 瞬时失败后不重新排定时器（`batchesError` 不在 effect 依赖、batches 引用不变），可能永久停在旧“分析中”；`controlImportJob('retry')` 在 job handle 仍存在时直接返回状态，可能偶发点了不重试；移动端布局不隐藏，但刷新整体 opacity .65 闪烁；重试失败只 toast、不持久行内显示。

---

## 6. v0.9.0 已做的（不要重复造）

- 中央 `callJson`：每次 attempt 独立 timeout；`AI_OUTPUT_TRUNCATED` 错误码；details / ai_jobs.result 保存 partialText、finishKind、maxTokens；`finish.kind` 非 stop 兼容文案；显式 maxTokens 覆盖全部 11 个调用；resolveCallConfig 超时仍有错分类小问题（AI_UNAVAILABLE 而非 AI_TIMEOUT）。
- 页面两阶段：每页 1 窗口；`stage:'transcribe'` 仅转写；`stage:'structured'` 从转写纯文本分片提取；structured 遇 AI_OUTPUT_TRUNCATED 二分递归（但成功子片丢失）；1 页 1 chunks 的 `kind='pages'`；页面 MIME 按扩展名；页面模式分类在 transcript 后调用；来源 `source.page` 确定性兜底；缓存版本 v2；CRLF 归一。
- 全失败（doneChunks=0 且 failed>0）批次置 failed；部分失败仍 preview_ready（问题所在）；UI 增加 failed 卡、重试失败块、0 块隐藏确认导入；历史自动刷新/成功后刷新；`retry` RPC 存在；`cancel` 后端存在但前端无按钮。
- 其他模块：组卷分批（≤12、累计≤60）、逐题批改即时落库、handout coverage 元数据/警告、analyzeTurn 预算与 audit/warning、旧 `knowledge.generateQuestions` 禁用、Graph 移除第二导入弹窗、答案匹配 usedKeys/完整性校验、matchAnswerKeys projection 等。
- 测试：76/76 全绿，但全部是 fake AI/service/stream 或源码字符串，**0 个真实 provider 调用**；`test/truncation-fixes` 甚至把 transcribe 截断→failed 当预期通过。这是假绿。

---

## 7. 接手后的推荐任务流程

> 必须先向用户汇报计划并确认；不要立即修复或调用 30/30 额度。

### Phase 0：只读确认与决策

1. 读本文件 + 最新 commit `git show --stat` + 真实库快照，确认 v0.9.0 状态与根因没有变化。
2. 向用户汇报并确认以下决策点：
   - **A. 是否采用“最小提取优先”**：每页/每块只让 AI 输出题目+答案，先给用户结果；转写/知识点/关系/答案区/答案匹配/双解补答/文档分类全部移到结果之后的异步可选阶段。推荐 A。
   - **B. 是否仍坚持“不做任何本地文本抽取”**：对数字版 PDF，本地文本抽取是更稳路径（此前文本批次抽出约 5061 字），但用户此前明确要求全部 AI、不要代码识别；**恢复它必须得到用户明确批准**，不能擅自回退。
   - **C. 是否允许提高每日 AI 上限/提供真实模型验收预算**：当天已 30/30，测试和真实 e2e 需要额度；不得擅自改用户设置。
   - **D. 是否先用真实页测量 reasoning/usage**：辅助调用关闭或降低 reasoning、记录 input/output/reasoning tokens；修改前先得到授权。
3. 决定新版本号（如 v0.10.0）与验收目标：同一份高数 B1 6 页 → 6/6 页成功、0 次 `AI_OUTPUT_TRUNCATED`、有完整题目；至少连续多次真实运行。

### Phase 1：先修测量/预算与最小提取（P0）

1. `callJson`/AI job：
   - 记录 input/output/reasoning tokens、usage、finishKind、stage、split depth/shard；把这些写入 ai_jobs.params/result 并暴露到 AIJob API（可选）。
   - 给 import 辅助调用（transcribe/structured/classify，尤其如果保留）显式 reasoningEffort `'off'`/low；验证当前 `deepseek-account/deepseek-flash` 是否接受。不要依赖 `backgroundModel` 的默认。
2. **关键路径简化**：
   - 推荐 per page one call → 返回最小 `{questions:[{content,type,options,answer,answerText?}]}`（不需要 transcript/nodes/edges/answerKeys/evidence/解析/相似题）。
   - 让模型先输出 questions 再可选字段；JSON 不要全有或全无；考虑 Markdown 兜底解析（但解析由代码做结构，不是语义识别）。
   - 提取题目之后再异步/用户点击做：知识点、关系、答案区匹配、知识库匹配、双解补答；不要把答案补全放在“看到题目”之前。
   - 数字版 PDF 路径是否恢复本地文本，先按 Phase 0 B 决策，不擅自。
3. **部分结果与落库**：
   - 每页/子片完成立即写入/可读；transcribe 成功先保存 transcript，structured 子片成功保存 sub-analysis；一半失败不丢失一半。
   - 返回 `partial/incomplete` 状态，不用 `preview_ready` 表示 1/6；未完成页/预算耗尽要主状态可见；默认阻止整批确认或明确二次确认。
   - 去掉或严格限制递归重试；重试必须改变策略（更小片段/关推理/更高预算或切片），不能原样再烧额度。
4. **预算与熔断**：
   - 每次导入/每页硬上限（例如页数×2 + 小数）；剩余额度不足时启动前/preview 明确提示；失败/子调用也要可见计数；不要让一次失败把 30 次耗尽。
   - 修复旧遗留 `running` job 计数/状态；retry 前预检。
   - 重试 reuse 已完成 transcript/partial。

### Phase 2：UI 与历史

1. 将 failure/partial/budget-blocked 置顶“需要处理”；真实总数 + cursor/limit 分页/加载更多；不要 30 条后不可达；标题不要虚报“共 N 批”。至少确认“三条”是视口问题还是 DOM/缓存问题（可加调试信息；用户禁止前台 GUI，所以用后台组件测试，不自行点 UI）。
2. 把 `import_chunks.error` 返回给 UI（coverage failures 带 code/message/retryable）。
3. 失败卡主操作：重试（预算不足时禁用并显示“去设置”）、重新导入、查看技术详情；取消按钮；修复 `lastResult` 残留、轮询错误不续排、retry handle race。
4. 旧 `preview_ready` 0/3 记录 UI 派生为失败/兼容回填；旧 failed 无原文隐藏无效重试。
5. 预算 UI：显示今日 30/30 及重置时间；可去设置；不要把已耗尽情况显示成可重试。

### Phase 3：测试与真实验收

1. 保留 76 逻辑回归，但**新增真实模型/真实 B1 回放验收**：
   - 用生产渲染的 6 页 PNG（记录像素/字节/哈希）；每请求记录 model/provider/effort/maxTokens/usage/finishKind/partial length/time。
   - 目标：6/6 页 transcribe/提取成功；0 次 max-tokens；至少 6 页都有题目；无静默丢页。
   - 若仍截断，验收失败，不要用“状态 failed”当通过。
   - 当前额度 30/30；先向用户申请预算或等次日/提高上限，别自己烧。
2. 补真实页面 fixture（最密页/扫描/手写/表格至少 1 个）；1×1 PNG 不算页面测试。
3. UI 用渲染/组件测试或后台逻辑验证 failed、partial、0/total、budget 耗尽、retry 行为；目前只有 regex 契约测试。
4. 构建后验证实际 `index.js`/`client.js` 含新代码；当前加载证据已知。

### Phase 4：发布

- 更新 CHANGELOG/README（不要虚报“立即返回/完整讲义/全部修复”）；保留已知边界。
- `tsc`、全量测试、build、check、真实 E2E（真实成功证据）、安装、用户刷新。
- 用 GitHub API 发布（见下）并给中文汇报：已验证 vs 仅实现待验收 vs 已知失败三态。

---

## 8. 验收标准（建议直接作为新版本门槛）

- 目标 PDF 6/6 页成功，0 `AI_OUTPUT_TRUNCATED`，每页 transcript/题目非空或明确报“页面无内容”；不是 1/6。
- 用户可在失败/预算时看到真实原因、重试不会在已耗尽额度时假装可重试。
- 部分成功不会叫 preview_ready；不完整不能默认整批提交；已成功子片不丢。
- 每次 AI 调用记录 usage/effort/maxTokens/finishKind/stage；真实证据可复核。
- 最近导入有真实总数/加载更多/失败优先；没有隐藏的 3 条限制（若现有视口问题，定位并让记录可达）。
- 旧数据可读，旧 preview/failed 状态不误导；DB 迁移非破坏。
- 组合测试 + 真实 provider 成功证据；没有真实凭证时明确写“未验证”。

---

## 9. 禁止/注意

- **不要现在点击重试/重导耗尽额度**；今天 30/30 已满。先询问用户是否提高日额度或等重置；不要修改用户配置。
- 不要把“76/76 全绿”当真实验收；现有测试大量 fake，无真实 provider 调用。
- 不要把失败页数收缩成“隐藏”或 crop 掉内容；用户要完整识别。
- 不要擅自把数字 PDF 改回本地文本抽取（与用户旧要求冲突，先确认）。
- 不要继续在 structured 里加更多字段/递归二分；输出义务过大是根因。
- 不要仅提高 6000 到 12000 就宣称修复（v0.8 12000 也失败；reasoning 未计）。
- 不要打印 token、不要提交 secrets、不要动 DSH 官方源码；只改插件仓库。
- 不要用 CUA/前台 GUI 验证（用户硬性禁止）。
- 用户要求重要方案先汇报获批；不要问“要不要我继续”这类无授权泛问，但要给出明确方案让用户确认。
- Git push 易超时；历史用 GitHub API Data API（blobs/trees/commits/PATCH refs/tags）并校验 remote base；详见 git 历史/前次操作；token 从 `~/.dsh/github-token` 读取但绝不泄露。

---

## 10. 关键文件与链接

- 代码仓库：`/Users/yangletian/Documents/deepseek-harness/开发/dsh-ds-learn`
- 导入 AI：`src/host/ai.ts`（callJson、analyzeImport stage、transcribe/structured/full、answer questions/matching、quiz/handout）
- 导入后台/匹配/预算：`src/host/service.ts`（startImportJob、runImportJob、analyzePageImportChunk、matchFileAnswerKeys、matchKnowledgeBaseAnswers、fillMissingAnswers、generateQuiz、gradePendingQuiz、generateHandout、analyzeTurn）
- 持久化：`src/host/store.ts`、`src/host/db.ts`（迁移到 v7）、`src/shared/types.ts`
- 页面渲染：`src/host/render.ts`（PDFKit JXA、DSH LibreOfficeKit、sips）
- 导入 UI：`src/client/pages/Import.tsx`、`src/client/pages/import.css`；图谱入口 `src/client/pages/Graph.tsx`（已移除独立导入弹窗）
- 测试：`test/truncation-fixes.test.mjs`、`test/ai-resilience.test.mjs`、`test/ai-page-import.test.mjs`、`test/import-jobs.test.mjs`、`test/answer-matching.test.mjs`、其余 `test/*.test.mjs`（当前 76/76 fake）
- 真实失败数据：`~/.dsh/ds-learn/desktop/learn.sqlite` → `import_batches` / `import_chunks` / `ai_jobs`；最新批次见上。
- 最新高数 PDF：`/Users/yangletian/Downloads/高等数学B1复习题（2025）.pdf`
- 当前版本文件：`CHANGELOG.md`、`README.md`、`docs/verification.md`（注意其中仍有历史未做/过度声明项，不要盲信）。

---

## 11. 新 AI 第一步建议回复用户

> “我已经读完转接文档和真实失败证据。当前结论：v0.9.0 已加载但目标 PDF 仍只 1/6 页成功；根因是 reasoning=max 吃预算 + 单页 6000 不够 + 输出义务过大 + 递归丢弃成功子片 + 额度耗尽 + 状态误标。我建议先按最小提取优先（每页一次只出题目+答案，其他后置）、关闭/降低 reasoning 并记录 usage、保留部分结果、预算熔断、修 UI 失败状态；数字 PDF 是否恢复本地文本需要你确认。请确认上述方向和可用的 AI 验收额度，我再改代码。”

**本文件只做转接，不代表修复方案已获批准，也不代表目标场景已修复。**
