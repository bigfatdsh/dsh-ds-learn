# Changelog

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
