# DeepSeek Learn（DS Learn · dsl）

> DSH 原生学习工作台：让 AI 导师不只回答问题，还把例题、错题、知识点、掌握度与复习串成一个真正能用的学习闭环。

- **适用**：DeepSeek Harness 当前 **0.4.0-rc.1**（`engines.dsh` 约束 `>=0.3.0-rc.5 <0.4.0 || >=0.4.0-rc.1 <0.5.0`）
- **当前版本**：0.23.0（跨平台导入引擎与移动端兼容；已包含 v0.10 题目优先、v0.10.1 公式规范化渲染、v0.11 删除/归档、v0.12 AI 补全与来源修复、v0.13 测验来源选择与全模块稳定、v0.14 待确认自动确认、v0.15 详细解析与错题知识点、v0.16 原文修复与 AI 花费、v0.17 测验题型顺序与答题卡分组、v0.18 标签全局管理、v0.19 导入相似题开关与多选顺序、v0.20 导入硬删除与顶栏退出导航、v0.21 测验首页滚动复位、v0.22 DSH 工作区绑定）
- **形态**：DSH 插件（一个 Host 入口 + 一个 Client 界面 + 一个专用 Agent 预设），不是独立 App、不是套壳网页、不接管 DSH 账号。
- **视觉语言**：晨光书房 × 学习仪表。暖纸白 / 深墨绿双主题，玉青为行动色、朱砂为错误色，系统浅/深色 + 减少动效 + 高对比。

## 它有什么

| 模块 | 能力 |
|---|---|
| 会话与标签 | **会话是学习单元**：所有导师会话进入同一个学习工作区，不再按科目新建工作区。每个会话可打多个标签（数学、高数…）；顶栏按标签聚合范围，多个带同一标签的会话共用题库与知识树（同名知识点合并，题目保留来源会话）。顶栏「会话标签」可管理所有历史/新会话的标签；v0.13.0 起自动整理重试 2 次、幂等去重与失败审计，手动 `sessions.organize` 需显式 text（无 UI 按钮）；v0.18.0 起提供「管理标签」（usage / 重命名合并 / 删除，见「标签管理（v0.18.0）」），chip × 仅“从该会话移出”。 |
| 标签管理（v0.18.0） | 当前学习区全局标签管理：`tags.usage` 返回每个标签的 sessions/questions/docs/nodes/quizzes 引用数；`tags.rename` 事务内迁移并去重（`session_meta.tags`、`questions.tags`、`knowledge_docs.tags`、`nodes.tags`、`quizzes.config.tag`、`settings.activeTag`，并迁移未提交 import proposals/chunks）；`tags.delete` 事务内移除所有引用（quiz config.tag 字段删除、activeTag 清空）；审计 `tag.rename` / `tag.delete`。标签是内容关联，不是 session 所有权。 |
| 导入删除（v0.20.0） | 删除导入内容时硬删除归属题目及相关 attempts/quiz_items（**错题历史不保留**，不可恢复，UI 二次确认）；受影响测验无 item→删除，active→清 draft/total，submitted/graded/analyzed→重算 report；`importDeleteImpact.history` 返回 attempts/wrongAttempts/quizItems/quizzes；共享节点外部引用仍可阻塞。 |
| 顶栏/退出（v0.20.0） | 确认 DSH 原生 ConversationHeader 对空会话 `hideChrome=blank`；返回学习工作台时优先切到最新非 blank 会话，`await openSession` 后 `selectPanel(null)`，失败/无目标 fallback；仅保留 `conversation.header.leading` 常驻「学习工作台」按钮，不修改 DSH 源码。 |
| 滚动复位（v0.21.0） | 从作答/结果页点击「返回测验首页」时复位 `.dsl-main`、所有可滚动祖先、`scrollingElement` 与 `window`；Setup/Taking/Review 挂载都调用 `scrollPageTop`；`.dsl-shellbar` 增加 `position:sticky;top:0;z-index:var(--dsl-z-sticky)` 视觉保底；移动 `.dsl-mobile-top` 原 sticky 保留。 |
| 题库 | 题目内容（Markdown + `$LaTeX$` + 图片）、选项、答案/可接受答案、解析、题型、主题、标签、难度、知识点、来源会话/文件/AI 父题；AI 题型判定、查重、待确认状态；每道题的卡片与详情都明确标注来源身份「原题」或「AI 生成」（AI 变式、AI 提取/生成 vs 手动、导入、会话原题）；支持归档/恢复与永久删除（作答/测验引用阻断，子变题保留）；v0.12.0 起 file/share/text 来源原题 `ai_generated=0`，AI 相似子题以 `parentQuestionId` 关联原题；v0.14.0 起待确认页支持「AI 一键自动确认」（已校验题免 AI 批量确认 + 可选 AI 复核冲突题，结果 `ai_adjudicated` 显示「AI 复核确认」）。 |
| 错题库 | 不是题目副本，而是由作答证据派生的视图：答错自动进入，答对可恢复为「已攻克」；红色身份主题；支持待攻克/已攻克筛选与错题小测；v0.15.0 起错误定稿自动归类知识点并显示（见「错题知识点（v0.15.0）」）。 |
| 错题知识点（v0.15.0） | 错误定稿（客观 code、AI 批改、人工改判、练习）自动入队 `question_knowledge_runs`；后台 worker 用 AI `classifyWrongKnowledge` 提炼高置信知识点，节点/别名统一去重（同 space、NFKC），写 `question_nodes`（origin=ai）；高置信 primary 自动建/复用并关联；改判正确不写入并取消队列；`questions.backfillWrongKnowledge` 可回填；Bank/今日/报告/知识树自动可见。 |
| 测验 | 创建：选当前标签范围、**按题型填数量**（单选/多选/判断/填空/数值/简答/计算/论述，各 0–20、合计 1–60）、限时、基础/智能模式、错题优先。基础模式只出可自动判分的客观题；智能模式可用主观题，并按缺少的题型让 AI 生成相似变式补齐；题型不足时会明确提示，不偷偷改题型。支持自动保存草稿、断点继续、服务端截止时间、到点自动交卷；v0.13.0 起支持来源选择（原题 / AI / 混合，默认混合；原题模式禁 AI 补题、严格 quota），冲突/缺答案题不进入新卷、不送 AI，空答不计作答/错题/掌握度（报告带 `unansweredCount`）；v0.15.0 起逐题支持「详细解析」，并有返回顶部/导航滚动复位修复；v0.17.0 起新测验固定按题型顺序排列，答题卡按题型分组（全局题号不变；旧/进行中测验不重排）；v0.19.0 起多选答案按选项声明顺序显示（如 BAC → ABC，判分不变、历史 attempt 显示层归一）。 |
| 详细解析（v0.15.0） | 逐题「详细解析」：AI 生成结构化 `ExplanationDoc`（目标/已知/公式/步骤 what-why-math-result/验证/易错点/最终答案/`answerCheck`/知识点），步骤化、公式 `MathText` 渲染；Quiz 逐题、Bank/错题库详情、Import 预览共用 `ExplanationModal`（加载/错误/重试/重新生成二次确认、答案冲突/不可解警示）；按内容哈希缓存、`force`、并发单飞、失败不缓存；`contradicts`/`needs_review` 不自动入库知识点。 |
| 知识树 | Canvas 自动布局 + 缩放/平移/适应画面、搜索定位、会话筛选、节点/关系绘制、节点抽屉、附知识点分组、编辑/新增、关联关系、待确认节点确认或移除、掌握度证据链；导入统一跳转导入中心（不再在知识树内嵌分享链接导入）；v0.11.0 起支持节点/关系删除（影响模态、子节点上移、清测验快照引用、保留作答与审计）；v0.13.0 起待确认边可确认/编辑/拒绝/删除，节点范围可清除。 |
| 掌握度 | 贝叶斯式证据累加：答对/答错、题目难度、提示次数、作答信心、时间衰减；错题未清红色标记；颜色随证据由红→橙→黄绿→绿连续变化；讲解/作答可追溯。 |
| 今日学习 | 今日主行动、到期知识、薄弱知识、错题、最近测验、关键统计；从「孩子该练什么」直接进入题单；v0.13.0 起修正到期/预填/真实 quizCount/strongest 等口径。 |
| 学习报告 | 正确率/独立正确率/延迟保持率、掌握度分布、14 天趋势、薄弱知识、错因分布与下一步建议；v0.13.0 起平均掌握度仅已评估 confirmed（无则空态）、分布排除 pending、独立正确率带样本数/可为 null；归档不丢历史统计。 |
| 导入中心 | **唯一导入入口**：文件（DOCX / PDF / XLSX / CSV / Markdown / TXT，≤42MB；host RPC body 80MB 容纳 base64）、粘贴文本、DeepSeek 分享链接；旧 `knowledge.import` / `knowledge.generateQuestions` 已禁用。v0.10.0 起关键路径为**题目优先**：PDF / 图片 / Word / Excel 经页面渲染后由 AI 逐页/逐块只提取题目与材料已有答案；v0.24.0 起在被标记 `preview_ready` 前增加**质量后检**：从原始文档重新核对答案/选项/题型（Word 表格行列保留、集中答案区与章节/题号匹配、PDF 两栏阅读顺序），统一执行题型—答案契约校验，文本模式缺答案题做两次独立 AI 解答一致性校验；冲突或答案文本不一致一律进入待复核、不用于自动判分。全文转写、文档分类、知识点/关系抽取与相似题仍不在预览关键路径自动执行（后两者在提交后后台 AI 补全，见「AI 补全与来源（v0.12.0）」）。预览显示已分析 x/y 块、失败/阻断块与逐块错误；`partial` 必须显式二次确认（`allowPartial`）才能导入；历史支持真实总数、游标分页与加载更多。v0.10.1 起数学公式经规范化后用 KaTeX 渲染（历史批次无需迁移）。v0.11.0 起导入记录可永久删除（仅删记录保留内容 / 同时删内容，遵守引用阻断与文件清理警告）。v0.16.0 起可从上传原文修复缺题/残题（`imports.repairSource`、提交前自动探测；纯图片/无文本扫描件不保证）；v0.19.0 起预览 footer 可取消「同时生成 AI 相似题」（默认勾选；取消时仅跳过相似题，分类/缺答补全照常）。详见下方「导入中心（v0.10.0 起：题目优先；v0.24.0：解析质量与双端适配）」与「删除与归档（v0.11.0）」。 |
| 跨平台导入（v0.23.0） | PDF 用 `@hyzyla/pdfium` WASM + pngjs；Office 优先 `officeKit.convert` + PDFium（仅 macOS legacy LibreOfficeKit fallback）；HEIC/BMP/TIFF 纯 JS/WASM 转换，不依赖系统命令/原生模块；`imports.capabilities` + `sourceMode` auto/page/text（page 强制渲染、text 强制文本、auto 可降级并 warning）；MIME+扩展名规范化；engines 扩到 DSH 0.4.0-rc.1；新依赖 pdfium/pngjs/heic-decode/bmp-js/utif。 |
| 移动端/跨端兼容（v0.23.0；v0.24.0 加固） | 能力探测驱动 accept/模式选择；小文件 base64 兼容，**≥1MB 文件走两遍流式分块上传**（整文件不生成完整 base64；每块 CRC32、整文件 CRC32 校验，失败可取消并清理）；`saveBlobFile` 系统分享/下载回退（Settings 备份/Reports 导出/讲义下载）；剪贴板 fallback；作答图片单张 10MB + Canvas 压缩（最长边 2000/JPEG 0.85）；safe-area/dvh/color-mix fallback 与 `.dsl-page--quiz` 的 `:has` 回退；Android 真机与 Windows 真实宿主仍未在本轮验证。 |
| 导入解析质量与双端适配（v0.24.0） | 文件内容签名优先于错误扩展名/MIME（Android `.bin`/无后缀/通用 MIME、WPS MIME、Windows 编码），DOCX 表格按行列保留、PDF 两栏阅读顺序、XLSX 解析 v9 修正；统一答案契约 `src/shared/answer-contract.ts`，多选必须至少 2 个合法 key，题型/答案/answerText/解析矛盾不会进入 `active + ready`；答案解析支持跨行、集中答案区、章节/题号消歧，多选只给一个 key 保留证据并标冲突；题库写入、AI 变式、导入预览、提交前校验共用同一契约。 |
| AI 补全（v0.12.0） | 提交后自动在后台做三阶段补全（不阻塞提交）：题目分类字段（subject / 题型复核 / difficulty / tags / explanation）→ 缺答案双解与验证（一致 `ai_verified`、冲突 `ai_conflict`+draft、`unresolved`）→ 按原题生成相似子题（相似题数量 0–3、默认 1）。可手动 `imports.enrich` 重跑；进度、汇总与失败重试见「AI 补全与来源（v0.12.0）」。 |
| 知识库 | **已导入资料的浏览/检索/讲义/删除页**，不再提供独立导入入口；所有资料通过导入中心导入并一次保存资料正文+分块+标签+导入批次 id，作为模型参考资料（文本导入正文为完整原文；页面导入为明确标注的题目索引文本，非完整原文）。导师工具 `learn_search_knowledge` 按会话标签检索带出处的片段；支持永久删除资料（清理可确定答案出处引用，不影响题目/知识树/作答）；v0.13.0 起支持 Markdown 正文编辑回写（re-chunk/audit/清 answerRef）、字段级截断提示与 indexOnly 检索标记。 |
| 生成讲义 | 知识库中的「一键生成讲义」按当前标签汇总资料、知识树知识点和例题，生成带来源引用、可编辑下载 Markdown 的讲义，并保存回知识库；素材覆盖不完整或正文被截断时会明确提示；受后台任务记录约束，AI 调用仍计量（v0.16.0 起无每日次数上限）；v0.13.0 起同范围并发生成共享一次 AI 调用（单飞）、显式 tag、来源引用后验与节点范围约束；顺序重新生成仍可新建。 |
| 设置 | 外观（主题/动效/晨雾/高对比）、学习节奏、AI 自动化、后台模型、任务记录、JSON 备份导出；v0.13.0 起移除 autoCapture 开关、中文 job kind、版本从 bootstrap 读取；v0.16.0 起**移除每日 AI 次数上限控件（不显示/不保存 dailyAiLimit）**，改为显示「今日 AI 花费」人民币估算 + 今日调用次数 + 价格口径说明与刷新 ai.status；备份仅导出（无恢复，UI 明示不含恢复/附件）；v0.22.0 起新增「DSH 工作区」面板（状态/重新检测/自动创建/选择已有工作区/关联）。 |
| DSH 工作区绑定（v0.22.0） | 学习区关联 DSH 原生工作区：四态 `linked` / `unlinked` / `missing` / `registry_unavailable`；`spaces.workspaceStatus`、`spaces.workspaceOptions`、`spaces.attachWorkspace`；设置页「DSH 工作区」面板可查看状态、重新检测、自动创建、选择已有工作区并手动关联；只写 `spaces.workspace_id` + 审计，不改工作区文件/标题、不搬数据；`openChat` 无绑定时明确引导设置；适配 DSH 原生 Workspace 可能不提供 path。 |
| AI 花费（v0.16.0） | 移除每日 AI 次数上限与 `AI_BUDGET_EXCEEDED` 阻断（`dailyAiLimit=0` 不再关闭 AI；`budgetBlocked`/`budgetLimit` 仅 legacy 兼容、不再阻断）；`ai.budget` 返回今日调用次数 + 今日 token 用量 + `estimatedCost`（人民币估算，按模型/北京时间峰谷价，隐藏 token 仅内部估算用）。“今日 AI 花费”显示 `￥` 估算与调用次数，并标注“按当前模型价格估算，实际账单以服务商为准”。 |
| AI 导师 | 独立 `ds-learn-tutor` 预设：复制标准预设完整工具组合（含 todo、web、文档、子代理、工作流等）并加入 `learn_*` 工具；Computer Use 沿用 DSH CUA 默认机制（macOS/Windows 的 `cua_run_code`）。Learn 内不提供预设切换入口；v0.13.0 起 `learn_record_answer` 对不可自动判分题拒绝假成功、`learn_search_bank` 返回选项/状态/冲突/父题等并优先会话标签、`learn_add_knowledge` 正确 update、`learn_search_knowledge` 标注 indexOnly/inputMode。 |

## 安装

**推荐通过 DSH 的插件管理界面安装本地目录**：Plugins → Add plugin → 选择本目录。

或通过 profile 插件管理安装（会修改当前 profile，仅在你确认后执行）：

```bash
dsh plugin add /绝对路径/dsh-ds-learn
```

安装后刷新/重启 DSH 载入最新插件 bundle，在 DSH 原生左侧栏看到置顶的 **DS Learn** 入口（`sidebar.panellist`）；点击后 **DS Learn 作为 DSH 原生主区域页面** 打开，DSH 原生侧栏保持可见。首次进入会自动创建一个内部「我的学习区」学习库（不再是科目）。学习工作台顶部只有一个 **学习范围（标签）选择器** 和 **会话标签** 按钮，不再有「新建科目」；所有新导师会话都进入同一个学习工作区。想回 DSH 时点顶栏「返回 DSH」或直接点原生侧栏的其他入口；想再回 Learn 点原生侧栏的 DS Learn。

## 使用入门

1. **开始学习**：从顶栏「AI 导师」进入会话，DS Learn 会复用最近一次 `ds-learn-tutor` 会话；想另开新会话时点「新对话」，它会继承当前「学习范围」的标签（也可以之后在顶栏「会话标签」里改）。给两个会话都打上「数学」标签后，在顶栏选择「数学」，题库/错题/知识树/今日/报告都会聚合这两个会话的同一标签内容。会话直接使用 DSH 原生 conversation 与 DSH 原生侧栏；模型与思考等级仍在 DSH 原生输入栏中调节。**只有 DS Learn 导师会话**才会显示「学习工作台」返回按钮：有标题栏时位于 `conversation.session.header.actions`，空白新会话由 `conversation.hero.options` 覆盖；普通会话不会出现该按钮。
2. **让导师记录**：在学习会话中，导师可以调用 `learn_search_bank`、`learn_search_knowledge`、`learn_add_question`、`learn_add_knowledge`、`learn_link_knowledge`、`learn_record_answer`、`learn_study_overview`。你可以直接说「按我的数学资料讲解极限」「把刚才这道例题和答案收进题库，关联到函数单调性」「记录我刚才的答案：B，我是确定的」。`learn_search_knowledge` 默认检索当前会话标签（无标签则用顶栏标签）下的知识库片段并给出处。开启「自动整理」后，Host 会在每轮导师会话完成后提炼本轮知识点写入 **待确认** 节点；每日 AI 次数上限与后台任务记录同样生效。
3. **建题**：进入题库 → 新建题目；单选题、判断题、填空题、数值题可自动判分；简答/计算/论述需要智能批改或自评。
4. **做测验**：进入测验 → 在当前标签范围里为八种题型分别填数量（基础模式仅单选/多选/判断/填空/数值可用；简答/计算/论述需智能模式）→ 选限时 → 基础做题或智能做题。智能模式不够某题型时，AI 会按该题型生成相似变式补齐，仍不足会明确提示缺少的题型。交卷后生成报告，错答自动进错题库并更新知识点；AI 后台上限用尽时基础做题仍完全可用。
5. **看知识树**：进入知识树；点击节点查看掌握度、证据、笔记、附知识点与关联题目；可添加知识点/关系；导入统一跳转导入中心（v0.10.0 导入关键路径不再自动抽取知识点/关系，旧批次或手动添加的节点仍可查看与确认）。AI 整理的待确认节点会以虚线显示，确认后才进入正式掌握度统计。
6. **导入资料**：进入导入中心；拖入文件/粘贴文本/粘贴分享链接 → 后台题目优先任务（逐页/逐块只提取题目与材料已有答案）→ 预览（已分析 x/y 块、失败/阻断块与逐块错误）→ 选择要入库的题目 → 完整时确认；`partial` 需勾选「仅导入已完成部分」二次确认。可在进度面板或导入历史暂停/继续/取消/重试未完成块（重试只补未完成块），缺题/残题可从上传原文修复（见「原文修复（v0.16.0）」）；历史支持加载更多，进行中与需处理的记录排在前面。可在「最近导入」撤销未产生作答数据的批次。AI 不可用/服务异常时不会生成假题目，原文/页面保留可恢复后重试。全文转写、知识点/关系、答案区/知识库匹配不在预览关键路径自动执行；确认提交后 v0.12.0 会自动启动后台 AI 补全（题目字段分类、缺答案双解验证与相似题），详见下方「AI 补全与来源（v0.12.0）」。
7. **知识库与讲义**：知识库只管理已导入资料；要导入新材料请到导入中心（知识库页的「去导入中心」会跳转）。导入中心确认时同时保存知识库资料与所选题目（旧预览如含知识点/关系可一并保存）；文本导入的资料正文是原始文本，PDF/图片/Office 因无全文转写，正文为明确标注的「题目优先索引文本」（非完整原文）。之后可在知识库查看资料/标签/导入批次、下载文档，或点「一键生成讲义」汇总当前标签下的资料、知识树与例题生成讲义。
8. **返回 DSH**：顶栏的「返回 DSH」按钮调用 DSH 的原生面板切换；会话页本身就是 DSH 原生会话，原生侧栏始终可见。想再进学习工作台，点原生侧栏置顶的 DS Learn。

## 导入中心（v0.10.0 起：题目优先；v0.24.0：解析质量与双端适配）

> 当前事实（2026-12-29）：v0.10.0 已取得真实 provider 6/6 证据（B1 PDF，6/6 块、71 题，批次 `imp_9714…`）；v0.10.1 修复数学公式渲染；v0.11.0 新增导入内容/记录删除能力；v0.12.0 新增提交后自动 AI 补全并修正原题来源；v0.13.0 全模块稳定与测验来源选择；v0.14.0 待确认 AI 一键自动确认；v0.15.0 详细解析、错题知识点自动归类与 Q5 数据修正；v0.16.0 原文修复、取消每日次数上限与真实 AI 花费估算；v0.17.0 测验题型顺序与答题卡分组；v0.18.0 标签全局管理；v0.19.0 导入相似题开关与多选顺序；v0.20.0 导入内容硬删除相关作答/测验条目与顶栏/退出导航；v0.21.0 测验首页滚动复位；v0.22.0 DSH 工作区绑定；v0.23.0 跨平台导入引擎与移动端兼容（PDFium/officeKit/HEIC/BMP/TIFF 纯 WASM/JS，无系统命令；engines 支持 DSH 0.4.0-rc.1）；**v0.24.0 导入解析质量与 Android/Windows 适配**（见下节）。本轮未调用真实 AI、未写真实库。

### 导入解析质量与双端适配（v0.24.0）

- **统一答案契约**：`src/shared/answer-contract.ts` 成为解析器、AI 抽取、来源修复、题库写入/更新、导入提交的共同规则；多选必须至少 2 个合法且不重复的选项 key，单选必须恰好 1 个；`answerText` 由结构化答案统一生成；题型与答案冲突、旧答案文本不一致、解析最终选项与答案矛盾都会阻止 `active + ready`。
- **参考答案解析器 v2**：不再扫描整行 `A–H` 字母；支持 `AC`/`A、C`/`A,C`/`A/C`/`A和C`、跨行答案、答案与解析分离、章节/题号组合、重复题号隔离、文末集中答案区（含区间与表格）、Word 表格行 `题号 | 题干 | 选项A–D | 答案` 展开。显式“多选”但只有一个 key 时保留原答案并标冲突，不静默改成单选。
- **文档提取共用实现**：`src/host/document-text.ts` 提供 UTF-8/UTF-16/GB18030 解码、DOCX 表格行列保留（`a | b | c`）、PDF 保守两栏阅读顺序、XLSX 按 v9 API 读取；importer 与来源修复共用该实现，XLSX/CSV/HTML 也可回查答案。来源修复同时支持从 `.docx/.pdf/.xlsx/.csv/.md/.txt/.json/.html` 读取。
- **文件内容优先识别**：`sniffImportIdentity` 先看 PDF/图片/OOXML 文件头，再看扩展名/MIME；支持 Android `content://` 无扩展名、`.bin`/`.tmp`、`application/octet-stream`、WPS MIME，以及伪扩展名覆盖；服务端按内容统一保存为规范扩展名；客户端对歧义文件不再提前拒绝，由 Host 依据字节判定并给出明确错误。
- **质量后检成为默认**：`preview_ready` 之前执行原始文档核对、答案契约校验；文本模式缺答案题在预览前做两次独立 AI 解答一致性校验；页面模式跳过文本缺答双解，但保留来源核对与契约校验。`qualityMode:'quick'` 仅跳过原始文档核对与双解补答，**仍执行**契约校验，并在预览 warnings 中明确说明。
- **Android 分块上传**：`imports.uploadChunk` / `imports.cancelUpload` + 前端 ≥1MB 文件两遍流式读取（第一遍增量 CRC32，第二遍逐块上传）；默认 384KiB、3 字节对齐，严格 base64 长度/CRC/整文件大小校验，Host 分片落盘并 TTL 清理；小文件与原 base64 RPC 保持兼容；`index.js`/`client.js` 构建产物已更新。
- **UI 与状态**：预览对 `answerStatus='conflict'` 显示“题型/答案冲突”并保留 warning；快速模式/质量校验 warning 在预览可见；未完成的质量后检期间任务保持 `analyzing`，避免出现可被误操作的半成品 `preview_ready`。
- **验证边界**：本机 Node v24 离线全量测试、tsc、build、check 均需以本节末尾“验证”记录为准；**Android 真机与 Windows 真实宿主仍未在本轮运行**，Windows CI/ Node 测试不能替代真机/宿主验证；真实 AI 与真实库在本轮未调用/未写入。

### 关键路径（已启用）

- **PDF / 图片 / Word / Excel**：v0.23.0 起只做格式转换的页面渲染（PDFium / DSH `officeKit` / 纯 JS-WASM 图像解码；不做本地语义识别），页面图片直接交给支持视觉的 AI。每页 1 个窗口、每块 1 次 `analyzeImport({ stage: 'questions', reasoningEffort: 'off' })`；只返回题目（题干、题型、选项、材料已有答案、题号），输出上限与重试档位沿用原规则。**TXT/MD/CSV/JSON** 原文按 UTF-8/UTF-16/GB18030 解码后分块，逐块同样走 `stage: 'questions'`。
- **v0.24.0 质量后检**：所有块完成后、任务标记 `preview_ready` 前，先读取上传原文件做来源核对（Word 表格、PDF 两栏、集中答案区、章节/题号匹配；DOCX/PDF/XLSX/CSV/文本均支持），再对全部预览题执行统一答案契约校验；文本模式下真正缺答案的题会在预览前做两次独立 AI 解答一致性校验（一致才 `ai_verified`，不一致 `ai_conflict`），页面模式跳过预览前双解但仍执行来源核对与契约校验。任务在后检期间保持 `analyzing`，完成后再置为终态。
- 空题约束：`questions` 为空时必须带 1–200 字的 `noQuestionsReason` 且模型原始数组就是空，才算合法无题页/块；空数组无理由、或模型返回了题但全部未通过校验，都记块失败 `AI_EMPTY_QUESTIONS`，不伪装成功。
- 完成块立即写入 `import_chunks`；某块失败只标该块 `failed`，其他块继续，已成功页/块的结果保留（不会因为其他块失败而整批丢弃）。
- 状态：全部块 `done` 且质量后检完成后才 `preview_ready`；有成功也有失败/阻断/未完成是 `partial`；全部未成功且历史 `budgetBlocked` 标记为 `blocked`（v0.16.0 起不再产生新的额度阻断），否则 `failed`。块级失败带 code/message（`chunkFailures`），进度带已分析/失败/阻断块索引与每块错误。题级 `answerStatus='conflict'` / `status='needs_review'` 不阻止批次 `preview_ready`，但这些题不会进入自动判分。

### 数学公式（v0.10.1）

- 根因：真实批次 `imp_9714…`（v0.10.0 产出）的 71 题全部没有 `$` 包裹——49 个题干含线性/Unicode 数学（`lim(x→0)`、`∫₀¹`、`√`、`e^(2x)`、上下标等），17 个选项文本是裸 LaTeX（如 `\frac...`）；同时 Import 预览原先只对题干用 `MathText`，选项、答案、解析、证据走纯文本/`plainPreview`，即使有 `$...$` 也不渲染。
- 修复：`src/shared/math.ts` 新增确定性 `normalizeMathMarkdown`（识别/包裹线性与 Unicode 数学并转 TeX，处理 `^()`、根号、上下标、函数名、填空、分段括号；保留已有 `$...$` / `$$...$$` / `\(...\)` / `\[...\]`、inline code 与 Markdown 结构；幂等）。`MathText` 渲染前自动规范化（已存批次/旧预览无需数据迁移）；AI `questions` 提示词要求合法 `$LaTeX$`；提取落库时规范化 `content`、`option.text`、`answerText`、`explanation`（**不改结构化 `answer`**，判分不变）；Import 预览的选项、答案、解析、AI 推导与证据全部改用 `MathText`，并继承字号/行高。
- 边界：规范化是确定性启发式，不是任意手写数学的万能识别器。它会保护普通中英文正文、Markdown 表格、代码与已有 `$...$`；对裸 TeX 环境混合正文采取不破坏性降级（完整环境才包裹，混合正文保持原文）。对真实批次 71 题的只读离线规范化：132 个字段发生规范化、224 个数学片段、KaTeX 0 个错误、0 处明显残留、幂等 0 失败（非新真实调用）。v0.10.1 尚未重新做真实 provider 整批验收，真实整批待下一次实际导入。

### 不在关键路径自动执行（后置/未恢复）

- **全文转写、文档分类/目录/主题、知识点与关系抽取、AI 答案区语义匹配、知识库答案匹配**：仍未恢复自动执行，新导入预览不会产出这些结果。v0.24.0 的“来源核对”基于原文件的确定性解析（Word 表格/集中答案区/章节题号等），不是新的 AI 答案区匹配。**缺答案双解**：文本模式已在预览前执行（见 v0.24.0 质量后检）；页面模式及提交后的补全/分类/相似题仍由 v0.12.0 的**提交后后台 AI 补全**负责（先分类字段，再缺答案双解，再按原题生成相似子题）；详见「AI 补全与来源（v0.12.0）」。旧批次已保存的题目、知识点/关系与 `material_matched` / `knowledge_matched` / `ai_verified` 等来源标签仍保留；其他 AI 模块（智能组卷变式、智能批改、讲义生成、自动整理）保留各自既有能力。
- PDF/图片页面导入没有全文转写：`preview.transcript` 是明确标注的「题目优先索引文本」（由已提取题目、答案与无题说明拼成，**不是完整原文**）；页面导入的知识库正文保存这份索引文本，文本导入保存原始文本。依赖知识库正文的检索与讲义只能看到这份文本。

### partial 与提交

- 普通确认只对完整覆盖（全部块 `done`）开放。`partial`（含取消但已有 `done` 块的批次，读取层也按 `partial` 展示）必须显式二次确认：API `imports.commit` 传 `allowPartial: true`；界面需勾选「仅导入已完成部分」，按钮才可用，并只保存已完成内容。`failed` / `blocked` 即使有成功内容也不能直接提交，需先重试未完成块；没有成功内容则直接拒绝。
- 旧记录校正：历史 `preview_ready` 但 `analyzedChunks < totalChunks`、含 `failed`/`blocked` 块或 `budgetBlocked` 的批次，服务读取（`imports.job` / `imports.listPage`）与界面派生按 `partial` 展示（原 `error` 为空时附「旧记录状态校正」说明）；不重写库里的旧状态，旧数据与已存预览不丢。
- 确认时仍原子保存知识库资料与所选题目（旧预览如带知识点/关系也可一起提交），整批撤销一次回滚该批创建的题目、知识点/关系与知识库资料；已有作答/测验引用等按既有撤销规则阻止。

### 预算、上限、重试与历史

- **v0.16.0 起不再有每日 AI 次数上限**，`dailyAiLimit` 不生效、`dailyAiLimit=0` 不再关闭 AI；所有后台 AI 请求（成功/失败/运行中，`kind='status'` 探测除外）仍逐条写入 `ai_jobs`，带 batch/run/stage、finishKind、maxTokens、reasoningEffort 与 usage。界面「今日 AI 花费」条与 `ai.budget` 显示今日调用次数/估算人民币花费/重置时间（估算非账单）。
- 旧的每批调用 `budgetLimit` 与 `budgetBlocked` 仅保留 legacy 兼容，不再阻断新任务；旧的 `blocked` 状态仍可读取/重试，但不会再因额度/预算产生新阻断。`AI_BUDGET_EXCEEDED` 阻断与额度启动/重试校验已移除。
- 页面/图片模式**没有单独的页数或像素硬上限**（旧本地文本路径的 PDF 1000 页限制不适用于页面模式）；实际受 42MB 单文件上限约束。
- `pause` 在块间生效；`resume` 继续未完成块；`retry` 只把 `failed`/`blocked` 重置为 `pending`，`done` 不重跑；正常最多重试 2 轮（第 1 轮 24000、第 2 轮 32000 tokens），之后拒绝。运行中、暂停中、无原文/页面、已提交/撤销/取消等会被拒绝并给原因（不再检查每日额度）。`cancel` 在块间生效并保留已完成结果；已有 `done` 块的取消批次读取层按 `partial` 展示、可打开预览，但提交必须显式 `allowPartial`。刷新/重启后会尝试恢复当前学习区未暂停的 `queued`/`analyzing` 任务（best-effort）。
- 历史用 `imports.listPage` 的 `limit` + 不透明 `cursor`（seen-set）分页（默认 30、最大 100），返回真实 `total`、`hasMore`、`nextCursor`；游标携带已返回的 seen 集合，跨页期间状态变化不重复返回已见项，未读项按最新排序继续返回。排序：进行中（`queued`/`analyzing`/`answering`）优先 → `failed`/`partial`/`blocked`（及已有 `done` 块的 `cancelled`、旧 `preview_ready` 带失败/阻断/额度标记）→ `preview_ready` → 其他，再按 `created_at DESC`、`id DESC`。界面用真实 `total` 显示「已显示 x / 共 y 条」并支持「加载更多」；活跃任务与失败加载会自动轮询。

### 同步/后台边界（不是「立即返回」）

- 文件解码/保存、PDF/Office 页面渲染仍在 `imports.start` 返回前同步完成，之后逐页/逐块 AI 提取才在 Host 后台运行；长文档的 `imports.start` 可能等待渲染完成。`imports.preview` 是等待完成的同步兼容入口。任务启动后页面可关闭，AI 提取留在 Host；刷新页面可继续看进度。

## 删除与归档（v0.11.0）

> v0.11.0 补完“导入内容/导入记录可删除性”。**真实用户库只做了 v9 迁移与只读核对，没有执行任何真实删除；删除演练全部在数据库副本。** 详见本节末尾与 [docs/verification.md](docs/verification.md)。
>
> **v0.20.0 更新**：删除导入内容时不再保留相关作答/错题历史，改为硬删除并重算/删除受影响测验；见「删除导入内容与顶部导航（v0.20.0）」。旧“作答/测验引用阻断”描述已被取代。

### 导入记录删除（`imports.deleteImpact` / `imports.delete`）

- **归属账本（DB v9）**：新增 `import_batch_items`（记录 batch → question / node / edge / document 的 created 归属），回填来源为 `knowledge_docs.import_batch_id`、题目/节点的 `source.batchId`、`audit import.commit` 的 created 清单；修复 `createQuestion → resolveKnowledgeNodes` 隐式新建 concept 节点未记入 created 的问题，`commitImport` 现在记录本批 created 的全部内容。`ImportBatch.liveCounts`（当前仍存在的本批内容）与历史 `counts`（导入时数量）分开。
- **可删范围**：终态记录可删；`committed` 支持「仅删除记录，保留已导入内容」（清 `knowledge_docs.import_batch_id`、隐藏并脱敏该批 AI 任务，题库/知识树/作答不变）或「同时删除内容」（先跑引用预检）；`undone` 删除记录时会强制安全清理仍存在的残留内容；运行中/暂停中或仍有 job handle 时返回 `IMPORT_BUSY`。存在 `blockers`（题目有 `attempts` / `quiz_items` 引用、节点被外部题目关联或有外部子节点、外部边等）时内容清理整批零删除；`committed` 仍可仅删记录保留内容。
- **AI 任务与额度**：被删批次的 `ai_jobs` 不物理删除（继续计入每日额度），改为 `hidden_at` 隐藏并按白名单脱敏（清 `inputPreview`、`partialText`、`error` 等，保留用量/状态等安全字段）；`ai.jobs` 只列出未隐藏任务，`countAiJobsToday` 不变。
- **原文件清理**：只按安全 `batchId` 清理 `dataDir/imports/<batchId>`（校验字符集与范围、`lstat` 拒绝符号链接或非目录）；缺失目录按幂等处理；失败/跳过返回 `warnings` 并写 `import.file_cleanup` 审计，**不回滚数据库**；**目前没有单独的“重试清理”入口**。
- **界面**：导入历史在终态显示删除入口（运行中禁用）；确认 Modal 按“仅删记录 / 同时删内容”给出不同文案，并展示 blockers、影响数、AI 额度提示；成功后用 tombstone 防轮询把已删记录复活，更新 `total`/cursor；`warnings` / `clearedAnswerRefs` 持续提示；忙态/旧预览响应的竞态已修复。当前数量优先用 `liveCounts`，并保留“导入时 …”的历史 `counts` 展示。

### 单条永久删除与归档

- **题库**：新增「已归档」页签可恢复；卡片菜单与详情都可永久删除（确认 Modal 先加载 `questions.deleteImpact`，展示节点关联/子变题影响）。有 `attempts` 或 `quiz_items` 引用时阻断；否则删题，将子变题的 `parent_question_id` 置 NULL（子题保留）并写 `question.delete` 审计。
- **知识库**：`knowledge.deleteImpact` 展示分块数与 `answerRefs`；删除资料不影响题目/知识树/作答，只清理可确定的答案出处引用/evidence，并写 `knowledge.delete` 审计。
- **知识树**：`graph.deleteNodeImpact` 展示题目关联/边/子节点（删除后上移）/quizRefs；删除节点会清 `quiz_items.knowledge_node_ids` 与 `quiz_reports.byKnowledge` / `masteryDelta`，保留题目与作答，并写审计；关系删除也有 UI 入口、影响模态与审计。
- Bank / Knowledge / Graph 的删除均走正式确认 Modal（加载/失败/重试、旧响应丢弃、防重复提交；Knowledge 的提交锁在成功时立即释放）。

### 已知边界

- 旧 AI 任务没有 `batch_id`：v9 迁移按“唯一时间窗 + 文件名”回填 27/30；剩余 3 条无法唯一归属，保留为全局任务记录（仍计额度，删除旧批次不会隐藏它们）。
- 旧 `answerRef` 等弱引用清理逻辑只清理可确定字段，不猜测无法确定的关系。
- 数据库删除在事务中完成；文件清理在数据库提交后单独执行，失败不回滚 DB，只给 `warnings` + 审计，且当前没有单独重试入口。
- 真实用户库未执行任何删除；副本演练结果见 [docs/verification.md](docs/verification.md)。

## AI 补全与来源（v0.12.0）

> v0.12.0 的自动补全真实跑过：当前真实库批次 `imp_c33da686-3d06-47f6-97dc-fcb700ced537`（71 原题）首次自动补全 `partial`，手动补跑后 `done`；最终 142 题 = 71 原题 + 71 AI 相似子题。**17 个 `ai_conflict` 仍无答案（只有 `answerDraft`、`needs_review`），不是“全部答案已生成”。** 详见 [docs/verification.md](docs/verification.md)。

### 原题来源修复（v10 迁移）

- 迁移 v10 为 `import_batches` 增加 `enrichment` 字段，并把来源为 `file` / `share` / `text` 的原题 `ai_generated=1 → 0`；AI 变式（`source.kind='ai'`）/手动题不改；AI 题目提取出的原题现在记为 `aiGenerated=false`；Bank 原题详情、AI 生成筛选与父题 ID 文案同步修正。真实库最终 71 原题全部 `ai_generated=0`，71 道 AI 生成题均为相似子题。

### 自动补全流程（`imports.commit` 后自动，`imports.enrich` 手动补跑）

- `imports.commit` 成功后自动在后台启动（后台 handle，不阻塞提交返回）；`imports.enrich` 可手动重跑，`similarPerQuestion` 取 0–3（默认 1）。三阶段：
  1. **classification**：`subject`、题型复核/兼容修正（仅 missing、无 attempts、选项兼容时改 type）、`difficulty`、`tags`、`explanation`；10 题/批，`reasoningEffort:'off'`。
  2. **answers**：仅缺答案题；页面模式按 chunk 读取页面图片随 AI 发送，文本模式用 `source_text`；每题独立两遍 A/B；客观题归一比较、主观题 judge；一致 → `ai_verified`；冲突 → `ai_conflict` + `answerDraft` 不写入答案、`status=needs_review`；judge 失败/无解 → `unresolved`；已有 `material` 答案不覆盖。
  3. **similar**：按每道原题生成目标数量（0–3），4 seeds/批，同题型、答案/解析完整、去重、`parentQuestionId` = 原题、`source.kind='ai'`、`ai_generated=true`；不写入 `import_batch_items`，原题删除时子题按既有策略解绑保留。
- 所有新 AI 调用带 `batchId` / `runId` 进入 import jobs；删除记录时同样隐藏/脱敏（含新补全 jobs）。
- 界面：已提交但无 enrichment 的批次显示「AI 补全」按钮 + 确认弹窗（相似题 0/1/2/3）；`queued`/`running` 显示进度并继续轮询；`done`/`partial`/`failed` 显示汇总/警告/重试；busy/preview 时禁用，补全中禁用撤销/删除/重复触发。

### 并发、状态与边界

- 写回前 CAS：分类/补答/相似回写要求 `fresh.updatedAt` 未变、未归档、`answerSource` 仍为 `missing`（相似题要求父题存在/未归档/未改）；归档题不参与、不会复活；分类改 `type` 仅在 missing、无 attempts 且选项兼容时进行。
- 预算错误只标 `budgetBlocked`（`AI_UNAVAILABLE` 不算预算）；普通异常允许部分完成并保留已完成结果；仍有剩余项 → `partial`；无操作重跑按 DB 重算真实累计统计；重启遗留的 `queued`/`running` 标 `failed` 且可重试。
- v0.11 删除/归档能力保持兼容：enrichment 运行中撤销/删除被 `IMPORT_BUSY` 阻止，完成后正常。
- 已知边界：新补全方法不自动 repair 坏 JSON（分类批次失败后需重跑）；`callsUsed` 不统计内部 repair/仅逻辑调用（真实额度以 `ai_jobs` 为准）；17 个 `ai_conflict` 需人工复核或后续处理（当前没有自动兜底写入）。

## v0.13.0：全模块稳定与测验来源选择

> 当前真实库已迁移到 v11（`user_version=11`、`integrity_check=ok`）；**真实库仍没有 quizzes / attempts**。v0.13.0 的测验、判分、分析、工具等以 fake AI 与真实 142 题快照副本验证为主，**没有真实调用模型做测验组卷或批改**，不把副本结果写成真实模型质量。详见 [docs/verification.md](docs/verification.md)。

### 测验来源选择与判分安全

- `QuizConfig.questionOrigin: 'original' | 'ai' | 'mixed'`（默认 `mixed`）：原题 = `aiGenerated=false && source.kind!=='ai'`；AI = `aiGenerated || source.kind==='ai'`；原题模式禁止 AI 补题；各来源严格按 quota 组卷；count-only 预填不再五等分；`knowledgeNodeIds` 可透传与清除；三选一 UI，来源显示在摘要/历史/报告。
- **所有来源（原题 / AI / 混合）都排除 `answerSource='ai_conflict'` 与 `missing` 题**：不进入新卷；旧卷提交/旧 pending 同样隔离、不送 AI；空答不建 Attempt、不计错题/Stats/掌握度，`GradedBy='unanswered'`，报告带 `unansweredCount`；`questions.attempt` 禁止伪造 quizId/itemId。
- 冲突人工复核：Bank 详情展示两轮答案/推理/证据/置信度/judgeReason；`questions.adoptConflict` 采用候选（真正写答案、清 draft、写 audit、事务）；旧假确认采用被拦截；`imports.retryConflicts` 仅重试选中的冲突；Enrichment `done+conflicts` 状态改 warning。

### 判分、分析与 AI 变式

- `quizzes.analyze` 部分成功返回已批改 quiz + `analysisError`；支持缓存/`force`；`analyzed` 持久化；改判清空 AI analysis / status graded 并写审计事务；`submittedAt` 由 server 按 deadline / now 计算；10s 后台 sweeper + 宽限处理 unread/unref；v11 `quizzes.draft_meta` 保存 confidence/hints/duration 并支持迟到恢复；自动/退出交卷等待图片上传并有有限重试；归档后历史统计不消失。
- AI 变式：按 subject/difficulty 严格过滤并补额、strict type、统一指纹去重（含 seeds/原题）、忽略模型 parent、`answerSource=ai_generated`；`autoVariants=false` 时禁用并明确提示（不静默补题）。

### 工具、知识库、讲义与备份

- 工具：`learn_record_answer` 对不可自动判分题拒绝假成功、选择题严格解析；`learn_search_bank` 返回 options/status/conflict/parent 等，标签范围优先会话标签，显式 space 权限守卫；`learn_add_question` 校验；`learn_add_knowledge` 正确 update；`learn_search_knowledge` 标注 `indexOnly`/`inputMode`。
- 知识库/讲义：字段级截断提示；Markdown 正文编辑回写 re-chunk / audit / 清 answerRef；并发单飞（同范围共享一次 AI 调用）、来源引用后验、显式 tag；页面模式每块带非全文前缀与 search `indexOnly` 标记；chunks/meta 一致；知识库删除在 answerRef 无法清时给显式 warning；顺序重复生成讲义仍可新建。
- 备份导出补齐缺失表（含 jobs/audit/import chunks/ownership/settings/space），**仍仅导出、无恢复**，UI 明确标注不含恢复/附件。
- 设置/任务：移除 autoCapture 开关；设置页今日预算 + 刷新 `ai.status`、中文 job kind、版本从 bootstrap 读取。

### Today / Reports / 图谱与组织

- Today/Reports：`avgMastery` 仅已评估 confirmed（无则 null/空态）、报告分布排除 pending、`independentAccuracy` 为 null/带样本数、独立样本保留 import 无提示、到期间隔算法 + 60 上限、预填用 `quizBasicAvailable` / `quizSmartAvailable`（basic=49 / smart=97 为当前数学范围快照，真实库以现场为准）、标签先过滤再 limit、真实 quizCount、strongest 全量、headline/plan 统一。
- 图谱/组织：pending 边支持确认/编辑/拒绝（文案）/删除；自动整理重试 2 次、幂等去重审计、失败审计、隐式父节点计数、sessionTitle 优先 session_meta；手动 RPC `sessions.organize`（需显式 text；无 UI 按钮）；Graph 节点范围清除。

### 验证与边界

- 离线门禁（本机复跑）：`tsc --noEmit` exit 0；`node --test` **382/382**；build 成功；`check` 45/45。
- 真实 v10→v11 迁移副本无损（旧 19 张表旧列逐行一致、v11 加 `quizzes.draft_meta`）；真实 142 题快照副本：count-only 5 basic 成功、三种来源、冲突/missing 选中 0、空答 attempts 0 / unanswered 4；真实库只读 `user_version=11`、integrity ok、142 题 / 71 相似 / 17 冲突 / 1 资料 / **quizzes 0 / attempts 0** / jobs 101。**未真实调用模型做测验组卷/判分**，真实模型批改/分析质量未验证。
- 剩余边界：客观题无 errorTags（不伪造）；讲义顺序重复生成仍可新建（并发单飞已做）；backup 无恢复（UI 明示）；页面索引正文编辑后仍保守保留 indexOnly/前缀；`callsUsed` 可为逻辑计数；旧设置 autoCapture 字段遗留但 UI 已移除；`sessions.organize` 无历史正文读取须显式传 text、无 UI 按钮。

## 待确认 AI 一键自动确认（v0.14.0）

> v0.14.0 在真实库上执行过自动确认（**有 AI 调用并写入真实数据，不是只读**）：操作前本机 SQLite 备份 `/tmp/dslearn-v014-pre-autoconfirm-20261227-195831.sqlite`。最终仍有 1 道 `ai_conflict` 保留人工复核（`q_af5cda52…`），**没有把所有待确认题强行清零**。

### 入口与流程

- Bank 待确认 tab 顶部新增「AI 一键自动确认（待处理 N 题）」；N 是当前标签范围全部待确认题数，不受搜索/科目/题型筛选影响；为 0 不显示入口。弹窗两段：第 1 段批量确认已校验题（不扣 AI）；第 2 段是可关闭的「同时 AI 复核冲突题」（默认开启，会消耗每日额度）。执行中锁定按钮/选项防重复；失败/超时也刷新；无进度或仍有剩余时不显示绿色成功；结果 toast/警告并刷新待确认列表/计数/详情。
- 后端 `questions.autoConfirm`（RPC/API，`includeConflicts?`）：scope = 当前 space + activeTag 的 `needs_review`。
  - **阶段 A**：`ai_verified` + `answerStatus=ready` + `confidence>=0.85` + 有答案 → 批量 `active`，保留原 `answerSource`，不调用 AI。
  - **阶段 B（仅 includeConflicts）**：`ai_conflict` → `reviewConflictingAnswers`（独立解题，明确 A/B 都可能错、不盲从，`reasoningEffort:'off'`，`batchId`/`runId` 归属，`maxTokens` 自适应、无自动 repair）。仅 `resolved=true` + `confidence>=0.85` + 通过严格格式校验 → `answerSource='ai_adjudicated'`、`answerStatus=ready`、清 `answerDraft`、`status=active`，写 `question.conflict.adjudicate` 审计；低置信/未解决/失败保留旧 `ai_conflict`+draft，不强行确认。
  - 返回 `scanned`/`confirmed`/`adjudicated`/`remaining`/`failed` 与 id/messages；汇总/逐题审计；同步收敛 enrichment 统计与 `state`/`retryable`/`error`/`message`；冲突复核并发互斥：同参数共享 in-flight promise，不同 `includeConflicts` 模式返回 `AUTO_CONFIRM_BUSY`；与 `imports.enrich` / `imports.retryConflicts` 互斥，避免重复扣 AI。
- 新增 `answerSource='ai_adjudicated'`，Bank/Import 显示「AI 复核确认」；后续导入双解一致的主观题 `confidence>=0.85` 直接 `active`、`<0.85` 才 `needs_review`（客观题继续 `active`，冲突继续待复核）；`answers.filled` 统计含 `ai_verified`+`ai_adjudicated`，`conflicts` 只算剩余冲突。

### 真实运行（2026-12-27，真实库写入已发生）

- 运行前 28 个 `needs_review` = 14 个 `ai_verified`（计算题）+ 14 个 `ai_conflict`。第一次 `questions.autoConfirm`：scanned 28、confirmed 14、adjudicated 9、remaining 5、failed 5（一批 5 题模型输出不可解析 JSON，旧 draft 保留）；第二次对剩余 5 重试：adjudicated 4、remaining 1、failed 0。
- 最终真实库：142 题中 `active` 为 `ai_adjudicated` 13、`ai_verified` 41、`material` 13、`manual` 3、`ai_generated` 71；`needs_review` 仅 `ai_conflict` 1（`q_af5cda52…`，保留 draft，未强行确认）。enrichment 收敛为 `partial`/`retryable`（answers total 55 / filled 54 / conflicts 1 / unresolved 0）。
- AI jobs 105（done 85 / failed 20 / running 0；今日 105/500）；`question.conflict_review` 4（3 done / 1 failed）、`question.auto_confirm` 审计 3、`question.conflict.adjudicate` 审计 13。**最后 1 题仍无法可靠自动确定，需人工复核/采用候选/手动编辑/后续再试。**

### 验证与边界

- 离线：`tsc --noEmit` exit 0；`node --test` **407/407**；build 成功；`check` 45/45；独立后端/测试审查通过，UI 审查无 P0/P1；后端 P1 `includeConflicts` 并发已修并测试；版本/迁移无变化（仍 v11）。
- 边界：最后 1 道真实冲突仍需人工；AI 裁决可能失败，失败批保留原状；AI 复核不自动 repair JSON（失败需重试）；真实模型质量只在这 28 题上实际跑过，不等于普遍准确率保证。

## 详细解析、错题知识点与数据修正（v0.15.0）

> v0.15.0 真实库已迁至 v12，并在真实库上执行过 Q5 答案修正/改判、详细解析生成与错题知识点归类（**有真实 AI 调用与写入，不是只读**）。操作前本机备份：`/tmp/dslearn-v015-pre-20261227-205928.sqlite`（迁移前）与 `/tmp/dslearn-v015-pre-q5fix-20261227-210541.sqlite`（改 Q5 前）。详见 [docs/verification.md](docs/verification.md)。

### 导航与滚动

- 修复测验/页面切换后顶部导航“消失”的实际原因——滚动位置未复位：`LearnFrame` 在 view / space / activeTag 变化时立即复位 `.dsl-main` 的 `scrollTop=0`；shellbar / mobile-top 仍无条件渲染。**DSH 原生空会话的 `hideChrome` 是宿主行为，本插件未修改 DSH。** 新增 `test/client-navigation-reset.test.mjs`。

### 详细解析（v0.15.0）

- 新增 AI `explainQuestion` → 结构化 `ExplanationDoc`：`goal` / `given` / `formulas` / `steps`（what/why/math/result）/ `verification` / `commonMistakes` / `finalAnswer` / `answerCheck` / `knowledgePoints`；面向基础薄弱、禁跳步、独立推导；`answerCheck` 为 `agrees` / `contradicts`；不可解时 `solvable=false` 带限制说明。提示词强调 JSON 中 LaTeX 反斜杠双写（explain-v2）。
- `explanations.get` / `explanations.generate`：按内容哈希缓存、`force`、并发单飞、失败不缓存；跨 question / quiz_item / import 共享；目标权限校验；`needs_review` / `contradicts` 不自动入库知识点，缓存命中后补齐。
- 入口：Quiz 逐题、Bank/错题详情、Import 预览「详细解析」按钮 + 共享 `ExplanationModal`（加载/错误/重试/重新生成二次确认；答案冲突或不可解顶部警示；公式用 `MathText`；移动端/a11y；关闭后不取消生成）。
- 真实结果：Q1 详细解析 4 steps / 5 formulas / 2 verifications / 5 mistakes、`answerCheck=agrees`、`state=ready`；再次 get/generate `cached=true`、0s、AI job 不增加；Q5 修正后 6 steps / 3 formulas / 3 mistakes、`agrees`/`ready`；前面 2 次失败是缺少 JSON 转义提示所致，保留 failed logs；旧 Q5 的 `contradicts` 缓存文档保留历史哈希，但当前 target 不使用。

### 错题知识点自动归类（v0.15.0）

- v12 数据：`explanation_docs`、`question_knowledge_runs`、`nodes.aliases`、`questions.knowledge_mode`、`question_nodes` 新列（space_id / origin / role / confidence / weight / run_id / created_at）回填；旧数据无损。
- 错误定稿（客观题 code、AI 批改、人工改判、练习）入队 `question_knowledge_runs`；worker（10s timer + backfill kick，CAS/单飞，stale running 回收，兼容 manual/归档/预算）用 AI `classifyWrongKnowledge` 提炼高置信知识点；统一 ingest 节点/别名去重（同 space，NFKC），写 `question_nodes`（`origin=ai`）；高置信 primary 自动建/复用节点并关联；入队时捕获 `scopeTag`（如「数学」）；改判正确取消 queued/running，worker 返回再复查不写；成功后回填 `quiz_items` 空 knowledge 快照并重建 `quiz_reports`（保留 aiAnalysis）；`questions.backfillWrongKnowledge` 可回填。
- 实际结果：backfill 4 道错题 → 4 runs applied / 4 nodes / 4 links；Q5 改判自动归类后共 5 错题已归类；真实库 `nodes=10`、`question_nodes=10`（Q1 3 links、Q5 4 links、其余各 1）；节点全部 concept / confirmed / tags ["数学"] / `ai_generated=1`；`explanation_docs=3`（2 ready + 1 needs_review 旧 Q5 contradicts）；详细解析的高置信知识点也会入库（Q1/Q5 多节点），与 auto-classify 单主点不同。

### Q5 数据修正与改判（真实操作）

- 真实 Q5 `q_fe380917…`（lim... = 3/2）原 answer/rubric/answerText=0 错误，且学生填 0 被误判对。经 RPC 修正为 answer/rubric=3/2、`answerText=$\frac{3}{2}$`、`answerSource=manual`；同步该测验 `quiz_items` 快照；`quizzes.regrade` 该题 score 0；当前该测验 `report` = 0/5、correct 0 / wrong 5 / accuracy 0、`status=graded`（旧 `aiAnalysis` 已清空）。
- AI jobs 总计 122（`question.explain` 3 done / 2 failed、`question.knowledge_classify` 5 done），今日 122/500，running 0。

### 验证与边界

- 离线：`tsc --noEmit` exit 0；`node --test` **445/445**；build 成功；`check` 45/45；新增 `ai-explanation-knowledge`（5）、`client-explanation-modal`（15）、`client-navigation-reset`（5）、`v015-explain-knowledge`（13）及回归。独立审查：provider PASS、migration PASS、UI 3 P1、后端 P1/P2、测试复核 2 中风险均已修。
- 真实库 v12：142 题 / 1 quiz / 5 attempts / 1 report / 10 nodes / 10 question_nodes / 5 条 applied runs / 3 explanation_docs / 122 ai_jobs。
- 边界：DSH 原生顶栏 blank 会话 `hideChrome` 仍由 DSH 决定；解析生成失败/修复需额外调用、失败不缓存；旧 Q5 contradict 缓存仅保留历史哈希、当前 target 不用；Q5 旧 hash 解释不是当前展示；旧 `aiAnalysis` 因改判清空需重新分析；错题归类依赖 AI 高置信判断；Q5 修正/改判是真实操作（非只读）。

## 原文修复、取消限额与真实花费（v0.16.0）

> v0.16.0 已在真实库上多次运行原文修复并写入数据（非只读）：真实库 v12，最新批 241 题全 active，全局 pending 0 / missing 0 / conflict 0。操作前备份 `/tmp/dslearn-v016-pre-repair-20261227-215616.sqlite`。详见 [docs/verification.md](docs/verification.md)。

### 根因与原文修复（`imports.repairSource`）

- 根因：page 窗口切在题目中间（例：第 7 页 q2 只有 A/B，C/D/答案 C 在下一页开头被丢）；后续 AI 对残题重解产生 missing/conflict。官方原文完整，是 importer 丢了内容。
- 新增 `src/host/import-source-repair.ts`：自包含 DOCX（zip EOCD / central directory + zlib inflate + document.xml；不依赖 mammoth，修打包 `Dynamic require of url`）、PDF（unpdf）、TXT/MD 文本提取与 source parser；解析题号、单选/多选/判断/计算/简答、A–H 选项、正确答案/参考要点答案/课本要点答案/要点答案、多小问 `(1)(2)…` 拆分；截断标记仅匹配明确页截断文字（避免“截断误差”误伤）。
- `imports.repairSource` RPC；提交前自动从原文修复 preview；manual 答案不覆盖、完整题不改；恢复题干/选项/答案，置 `material`/`ready`/`active`、清 draft；多小问/主观题有处理；enrichment 统计持久化 `answerTargetIds`、重复 repair 幂等、`answers.total` 保持 54；修复后无缺失时 `state=done`/`retryable=false`。
- UI：Import 批次新增「从原文修复缺题」按钮（有 missing/conflict 且非 enrichment active；loading/防重复/inline 错误/成功 toast「从原文匹配 X 题，修复 Y 题，仍缺 Z 题」/await 刷新列表+花费+preview，保留选择）；旧 `budgetBlocked` 进度不再显示 `callsUsed/budgetLimit` 分数；全局 client 已无额度/预算可见文案；ExplanationModal/Bank 文案改“产生花费 / AI 服务受限”。
- 真实 repair 多次：首次 matched69/updated39/skipped31/remaining2；解析增强后 matched26/updated26/remaining0；统计修复后 matched24/updated24（true_false options 反复问题）；最终幂等 matched0/updated0/skipped0/remaining0。最终最新批次 241 题全 active：material 207 / ai_verified 32 / ai_adjudicated 1 / manual 1；全局 missing 0 / ai_conflict 0 / needs_review 0；enrichment done、answers 54/54/0/0、classification 241、similar created217/duplicates11。历史 7 missing + 2 conflict 已恢复。
- 例子：`q_2f3e6797` 原只有 A/B → 现 A–D + 答案 C；计算题 `q_d312` 从“题干在本页被截断”恢复为完整“（2）甲公司流动资本…年周转价值总额多少万元？”+ 原文要点答案；名词解释 `q_1e7f…` 用 `课本要点答案` 修复。
- 边界：纯图片/无文本扫描件不保证 source repair（仍回退既有 AI 路径）。

### 取消每日次数上限

- 移除 `ai.ts` / `service` 全部 `dailyAiLimit` / `remainingToday` / `AI_BUDGET_EXCEEDED` 阻断（callJson、导入分析/补齐、自动确认、解析、知识点 worker 等）；`dailyAiLimit=0` 不再关闭 AI；Settings 不显示/不保存该控件；`budgetBlocked` / `budgetLimit` 仅 legacy 兼容、不再阻断、新状态 false；旧 budgetBlocked 文案改“AI 服务异常”。v0.12/v0.14 历史章节中的预算阻断描述为当时行为。
- **取消的是每日调用次数上限，不是无限免费**：真实 AI 调用仍会计量并估算花费。

### 真实价格花费（估算）

- 新增 `src/shared/ai-pricing.ts`，口径对齐 `~/.dsh/profiles/desktop/tools/day-cost.js`：价格 元/百万 tokens；flash / v4-flash idle {hit 0.02 / miss 1 / out 4}、peak {0.04 / 2 / 8}；v4-pro idle {0.15 / 4.5 / 13.5}、peak {0.3 / 9 / 27}；北京时间工作日 9–12、14–18 为 peak，周末 idle；miss = input + cacheWrite、hit = cacheRead、out = output，除 1e6；provider 前缀/version 后缀按已知模型最长前缀匹配，未知回退 flash。
- `AiBudgetInfo` 新字段：`usedToday` / `runningToday` / `failedToday` / `resetAt` / `inputTokens` / `outputTokens` / `cacheReadTokens` / `cacheWriteTokens` / `totalTokens` / `estimatedCost`（无 `dailyLimit` / `remainingToday`）。Settings / Import 显示「今日 AI 花费」人民币估算（<1 四位、≥1 两位，如 ￥1.45）+ 今日调用次数 + “按当前模型价格估算，实际账单以服务商为准”；不再显示 token 花费/额度控件；隐藏 token 只用于内部估算。
- 当前真实 `ai.budget` 快照：`usedToday=456`、`estimatedCost=1.446095`（input 521085 / output 229947 / cacheRead 261120 / cacheWrite 0 / total 1012152；今日历史 runs 456；`resetAt=2026-12-27T16:00:00Z`）。**估算非账单。**
- 真实库最终只读核对：questions 600（312 原题 + 288 AI 子题）、quizzes 3、attempts 14、ai_jobs 456（done 429 / failed 27）、pending 0 / missing 0 / conflict 0；answer_source：material 219、ai_verified 73、ai_adjudicated 15、manual 5、ai_generated 288；最新批 done 54/54。

### 验证与边界

- 离线：`tsc --noEmit` exit 0；`node --test` **467/467**；build 成功；`check` 45/45。新增 `ai-pricing`（3）、`client-import-repair`（4）、`import-source-repair-bundle`（2）、`import-source-repair`（11）及回归；独立审查：后端 P1（宽泛“截断”误伤）/P2（版本后缀价格）已修；UI P1（旧限额文案/竞态/刷新时序/重复标题）已修；测试复核 PASS（低风险：`dailyAiLimit=0` 对 autoConfirm/explain/import enrich 无直测；docx 跨页主测试是 txt fixture；真实修复已验证）。
- 边界：纯图片/无文本扫描件不保证 source repair；真实修复已验证但未覆盖所有扫描排版；真实价格是估算、以服务商账单为准；真实 repair 写入了真实库（非只读）。

## 测验题型顺序与答题卡分组（v0.17.0）

- **新创建测验按题型排序**：共享固定顺序 `single → multiple → true_false → fill → numeric → short → calculation → essay`（未知题型末尾）；`selectQuizQuestions` 所有路径（普通随机、`wrongFirst`、`typeCounts`）最终都按题型稳定排序，组内保持相对顺序；`wrongFirst` 只在同题型组内错题优先，不再跨题型把错题提前；`typeCounts` 配额/数量不变；`createQuiz` 显式 `questionIds`（含 AI 变体补足）也按题型稳定排序。
- **旧测验不改顺序**：已有进行中/历史测验 `getQuiz` 仍按 `quiz_items.position` 原序读取，不迁移、不重排（回归测试覆盖）。只有新创建测验按题型顺序。
- **答题卡按题型分组**：桌面与移动答题卡按题型分组（只显示有题型的组，缺类自动跳过）；组头显示题型名 + `N 题 · 已答 x / 未答 y`；题号按钮仍按全局第 N 题，`is-current`/已答/标记状态不变，`aria-label` 含题型；移动端保留横向滚动并增加分组间距。
- **桌面长答题卡**：`.dsl-quiz-sheet-card` 增加 `max-height` + `overflow-y:auto`，60 题 / 8 题型时底部仍可达（独立 UI 审查 P1 已修）。
- **限制**：题目主区仍显示当前题 Badge + 全局第 N 题；题型顺序固定，缺类自动跳过；共享题型常量在 host/client 两份维护，已由双份测试保持一致（低风险）。
- **验证**：`tsc --noEmit` exit 0；`node --test` **474/474**；build 成功；`check` 45/45；新增 `test/quiz-type-order.test.mjs`（4）、`test/client-quiz-sheet-types.test.mjs`（3）并更新 `test/v013-backend.test.mjs` 旧 wrongFirst 断言。**真实库本轮未写入**（仍约 600 题 / 3 测验 / 14 attempts / 456 jobs；`ai.budget` 约 usedToday456 / estimatedCost1.446095；`app.bootstrap` runtime version 0.17.0）。

## 标签管理（v0.18.0）

> v0.18.0 解决“会话标签无法删除、改会话标签后内容不继承”：`session_meta.tags` 与内容标签独立，`tagSession` 只更新会话成员；`listAllTags` 还包含 docs / activeTag；没有全局 rename/delete/migrate API，题目/资料也没有 sessionId；新会话继承 activeTag，不会随会话标签自动更新。方案 A 将标签作为**当前学习区全局范围**管理。**本轮只读 probe 真实库，未写标签数据。**

### 后端与数据

- `listTagUsage(spaceId)`：按当前 space 的 `session_meta.tags` ∪ `knowledge_docs.tags` ∪ `activeTag` 汇总，返回每个标签的 sessions/questions/docs/nodes/quizzes 计数，中文排序。
- `renameTag(spaceId, from, to)`：事务内替换并去重 `session_meta.tags`、`questions.tags`、`knowledge_docs.tags`、`nodes.tags`、`quizzes.config.tag`、`settings.activeTag`；`to` 已存在则合并；审计 `tag.rename`。
- `deleteTag(spaceId, tag)`：事务内从上述所有引用移除（`quizzes.config.tag` 字段删除）；若 `activeTag` 等于被删标签则清空；审计 `tag.delete`。
- RPC：`tags.usage` / `tags.rename` / `tags.delete`。
- 同步迁移当前 space 所有 `import_batches.proposal` 的 questions/nodes/documentPlan/root tags、`import_batches.document_plan.tags` 与 `import_chunks.analysis` 中 tags，避免待提交/暂停预览提交或续跑时旧标签复活；非法 JSON 安全跳过；跨 space 隔离。
- `tagSession` 语义保持**只改成员**，不自动迁移内容。

### UI

- 顶栏「会话标签」Modal 新增「管理标签」入口；`TagManagerModal` 显示 usage（`N 会话 · N 题 · N 资料 · N 知识点 · N 测验`），支持 inline 重命名（空/同名禁用、目标已存在提示合并）、删除二次确认（不可恢复、内容保留仅解除关联）、loading/error/retry/防重；busy 时禁止关闭/返回/ESC；成功后 `refreshSpaces` + reload 会话草稿/usage。
- 会话标签 chip × 文案改「从该会话移出」；Modal 说明“重命名会迁移所有引用，删除会移除引用；这里只调整会话归属，已有内容用管理标签”。
- 保存会话标签后，若当前 activeTag 属于旧标签且被移除 → 自动切到新标签/清空；新对话继承最新 activeTag；`saveSessionTags` 同步 ref lock + 保存中禁用输入/加标签/建议/保存；新会话创建 `tagSession` 失败 toast、读取最新 activeTag。

### 真实 probe 与验证

- 只读真实库：activeTag=`数学`，tags=`[数学, 政治经济学]`；usage：数学 1 session / 114 questions / 1 doc / 10 nodes / 1 quiz；政治经济学 1 / 454 / 1 / 5 / 3 quizzes。当前库 600 题、4 quizzes（usage 1+3，可能含用户新做）、19 attempts、459 ai_jobs；**本轮未改真实数据**。
- 离线：`tsc --noEmit` exit 0；`node --test` **490/490**；build 成功；`check` 45/45。新增 `test/tag-management.test.mjs`（2：usage/rename/merge/delete/audit/跨 space；未提交 import proposals/chunks 迁移）、`test/client-tag-management.test.mjs`（14）及契约回归；后端复审 P1（未提交 import proposal/chunk 旧标签复活）已修并测试；UI 复审 P1（busy 关闭/保存竞态/新会话静默失败/文案）已修。
- 安装：v0.18.0 已安装（plugin manager 显示 restart-required，但 runtime probe version=0.18.0），页面刷新后生效。

### 边界

- 会话上移出标签只变更归属，不移动内容；内容改名/删除必须用全局「管理标签」；删除解除标签但保留内容；只对当前 space 操作；标签归属仍按内容 tags / quiz config，不是 sessionId 所有权。

## 导入相似题开关与多选顺序（v0.19.0）

> v0.19.0 新增提交前可选的 AI 相似题开关，并修正多选答案的显示顺序；**本轮未写真实数据、未提交任何真实导入**。详见 [docs/verification.md](docs/verification.md)。

### 导入时可选 AI 相似题

- `imports.commit` 新参 `generateAiSimilar?: boolean`（默认 `true` → 内部 `similarPerQuestion=1`；`false` → 0；非布尔 `BAD_REQUEST`）；shared/rpc 与 client api `commitImport` 第 5 参默认 true、仅 false 才传。
- Import 预览 footer checkbox「同时生成 AI 相似题」默认勾选、提交/控制中禁用；文案“每道原题最多生成 1 道…不勾选时只做分类与缺答案 AI 补全，不生成相似题”；确认提交传 `wantsAiSimilar`；打开预览（含从解析恢复/查看结果/继续核对）重置 true；成功也重置 true。成功 toast 在 `enrichmentStarted` 与无补全两个分支都标 `（未生成 AI 相似题）`。
- 后端 false 时 enrichment `perQuestion` / `requested=0`，状态 done 且不产生相似子题；分类与缺答案补全仍正常（per=0 仅跳过 similar phase）；已完成后手动 AI 补全 0–3 不变；默认 true 保持旧行为；旧数据/已有相似题不回溯。
- 独立 UI 审查 P1 已修：从其它入口打开预览重置 checkbox；无补全 toast 也显示未生成相似题。

### 多选显示按选项顺序

- 根因：`handleChoiceChange` 按点击顺序追加 choice（BAC），判分 `normalizeChoice` 排序+Set 仍正确，`YourAnswerView` 的 `ChoiceAnswerView` 按原数组顺序渲染。
- 新增 `orderChoiceKeys(keys, options)`：按选项 key 声明顺序（trim/大写/去重；未知键末尾稳定 `localeCompare`；无声明的选项按 A/B… fallback）；用于 `handleChoiceChange` 保存前与 `ChoiceAnswerView` 渲染（用户答案和正确答案共用）；历史 BAC 自动显示 ABC，无需数据迁移；判分逻辑不变。
- 测试 `client-quiz-sheet-types.test.mjs` 覆盖 BAC / lower / duplicate / unknown / custom option order + source wiring。

### 验证与边界

- 离线：`tsc --noEmit` exit 0；`node --test` **496/496**；build 成功；`check` 45/45。新增 `test/import-similar-choice.test.mjs`（3：false/per0/done/no similar child；默认 true=1、显式 false=0、非布尔 BAD_REQUEST）、`test/client-import-similar-option.test.mjs`（2）并更新 client quiz tests。
- 真实库（新一天只读 probe）：AI usedToday=0 / estimatedCost=0；未提交任何真实导入，未改历史答案/相似题；真实数据仍为 600 题 / 4 quizzes / 19 attempts / 459 ai_jobs；runtime probe 0.19.0。
- 边界：导入选项仅控制本次相似题，不影响分类/补答；AI 不可用/失败照旧失败；多选排序不改变判分；历史 attempt 展示修复但原始 stored click-order 不迁移（显示层归一）。

## 删除导入内容与顶部导航（v0.20.0）

> 用户澄清：之前说的“错题”是**题目本身错了**，不是用户答错；因此删除导入内容时不再保留相关错题/作答历史，改为**硬删除**（不可恢复，UI 二次确认）。本轮未执行真实删除，仅只读 impact。详见 [docs/verification.md](docs/verification.md)。

### 导入内容硬删除

- `importContentBlockers` 移除 attempts/quiz_items 阻断；`canDeleteContent` 不再因做题/测验引用受阻（仅保留 running 任务、共享节点外部引用等真实 blocker）。
- `getImportDeleteImpact` 新增 `history {attempts, wrongAttempts, quizItems, quizzes}`；`wrongAttempts` 排除 pending/unanswered，仅定稿 score<0.5；messages 明确“删除 X 条作答（其中 Y 错题）、Z 测验条目、M 场重算或删除空测验”。
- `deleteOwnedImportContentTx` 硬删除归属题目（FK cascade attempts/quiz_items）；受影响 quiz：无剩余 item→删 quiz/report；active→清理 draft_answers/draft_meta 中 deleted keys，total 剩余数；submitted/graded/analyzed→`rebuildQuizReport(invalidateAnalysis:true)` 重算 score/total/status/report；counts/historyCleaned 写 audit/warning；kids detach/edges/nodes/docs 清理保留；shared node blocker 仍阻断。
- UI：删除记录与内容选项说明“同时删除相关作答/测验条目，错题不保留”，新增 history note、blocker/禁用逻辑；record-only 仍可用。
- 真实只读 impact：高数批 `canDeleteContent=true`、`blockers=[]`、history attempts5/wrong5/quizItems5/quizzes1；政治经济学批 17/7/17/4；未真实执行删除。
- 审查：后端 PASS 无 P0/P1；P2 分析在途 stale aiAnalysis 已修（analyze 记 revision/校验，删除后丢弃旧分析 `QUIZ_STALE`）；UI P1 已修；错误题 pending 不计数已修。

### 顶栏与退出导航

- 确认 DSH 原生 ConversationHeader 对空会话 `hideChrome=blank`：native 标题/tabs 隐藏；本插件不修改 DSH 官方源码。
- `exitLearn`/`onExit` 修复：`pickNonBlankExitSessionId` 优先最新 `blank===false`，过滤当前 workspace/archived/subagent/side；`openNonBlankExitSession` async await `uiWorkspace.openSession`，成功后 `ctx.layout.selectPanel(null)`，失败/无目标 fallback。
- 移除旧重复入口 `conversation.session.header.actions` 与 hero 旧注册；仅保留 `conversation.header.leading` 常驻「学习工作台」按钮（blank 也显示）；`LearnFrame` root onExit/exitLearn 均用 helper。
- 边界：顶栏实际 UI 需刷新后验证（本轮未用 GUI）；DSH 原生 `hideChrome` 行为仍由 DSH 决定。

### 验证与真实快照

- 离线：`tsc --noEmit` exit 0；`node --test` **509/509**；build 成功；`check` 45/45。新增 `test/import-delete-history.test.mjs`（4）、`test/quiz-analyze-stale.test.mjs`（2）及更新 navigation/deletion/import-state 等。
- 真实库只读：600 题 / 5 quizzes / 24 attempts / 12 wrong attempts / 460 ai_jobs / pending 0；**本轮未删除任何真实导入**。
- 已知边界：`importContentBlockers` 仍可能因共享知识点外部引用阻止整批（当前两批次 nodes=0 无此 blocker）；删除有作答/测验引用的题会删除相关作答与错题，旧测验分数会重算/删除（不可恢复）；active quiz 去除被删题目并清 draft；不保留错题历史（用户明确）。

## 测验首页返回与滚动复位（v0.21.0）

> 用户澄清：是**作答/结果页点击「返回测验首页」**后，测验首页顶部菜单消失，不是返回 DSH。本轮修复滚动容器覆盖与 sticky 视觉保底；真实库本轮只读、未写真实内容。

### 根因与修复

- 路径：`ReviewView.onHome → resetToSetup → stage=setup → SetupView`；不调用 `exitLearn` / `selectPanel`，Learn shellbar 本来无条件渲染。之前两次只复位 `.dsl-main.scrollTop`，但实际滚动在 DSH 外层容器/window，`window` / `document.scrollingElement` / 外层祖先从未复位，且 `.dsl-shellbar` 非 sticky；返回较短测验首页时保留结果页滚动位置，顶栏看似消失。
- `Quiz.scrollPageTop` 与 `LearnFrame` `useLayoutEffect` 现在复位 main + 向上所有 scrollable ancestors（`parentElement` chain，guard 64）+ `ownerDocument.scrollingElement` + `window.scrollTo({top:0,left:0,behavior:'auto'})`（try / typeof window，兼容 SSR）。
- SetupView / TakingView / ReviewView mount 都调用 `scrollPageTop`（3 处）→ 返回测验首页时归零所有滚动。
- `.dsl-shellbar` 增加 `position:sticky; top:0; z-index:var(--dsl-z-sticky)` 防御；移动 `.dsl-mobile-top` 原 sticky。
- 不改 DSH 源码；v0.20 的 native 非空会话/leading 入口仍在（用于真正的返回 DSH 路径），不是这次根因。

### 验证与边界

- 离线：`tsc --noEmit` exit 0；`node --test` **512/512**；build 成功；`check` 45/45。新增 `test/client-viewport-scroll-reset.test.mjs`（3：`scrollPageTop` 与 `LearnFrame` effect 执行，main/outer/scrollingElement/window 全归零；shellbar sticky）并更新既有导航测试（`test/client-navigation-reset.test.mjs` 10）。
- 真实库只读：600 题 / 5 quizzes / 24 attempts / 12 wrong / 460 ai_jobs / pending 0；今日 AI 1 次、estimatedCost 0.001475（新一天探针）；**本轮未写真实内容**。
- 边界：需刷新页面/必要时重启 DSH 看 UI；若仍复现才查根组件/宿主异常；本次已覆盖实际滚动容器与 sticky 视觉保底；v0.20 历史修复保留。

## DSH 工作区绑定（v0.22.0）

> 用户诉求：新装插件不知道关联 DSH 工作区，工作台没有关联入口。v0.22.0 在 设置 → 学习区 增加「DSH 工作区」面板与状态/选择/关联 RPC；不改 DSH 源码、不搬数据。**本轮只读 RPC probe，未执行真实 attach/ensure 写操作，真实绑定未变。**

### 根因

1. `makeWorkspaceBridge` 在插件 apply 时一次性 `ctx.get('workspaceRegistry')`，拿不到就永久 undefined；2. `ensureSpaceWorkspace` try/catch 静默；bootstrap 只对默认学习区尝试一次；3. 没有工作区状态/选择已有/手动修复 API；4. `openChat` 只说“稍后重试”；5. Settings 学习区只编辑名称/标签/说明/颜色，没有“DSH 工作区”面板；6. “不再按科目新建工作区”容易误导没有工作区入口。

### 共享 / RPC 与后端

- `WorkspaceBindingState = 'linked' | 'unlinked' | 'missing' | 'registry_unavailable'`；`WorkspaceBindingInfo {state, linked, workspaceId?, title?, path?, message?}`；`WorkspaceOption {id, title, path?}`；RPC/API `spaces.workspaceStatus(spaceId)`、`spaces.workspaceOptions(spaceId)`、`spaces.attachWorkspace(spaceId, workspaceId)`（client api `getWorkspaceStatus` / `listWorkspaceOptions` / `attachWorkspace`）。
- `makeWorkspaceBridge` 导出；有 ctx 返回 bridge，ensure/list/find/rename 每次调用时懒查 `ctx.get('workspaceRegistry')`，不再 apply 时缓存；`WorkspaceBridge` 新增可选 `list?(): Promise<WorkspaceOption[]|null>`、`find?(workspaceId): Promise<WorkspaceOption|null>`。
- registry 缺失/无 create 等抛 `LearnError('WORKSPACE_UNAVAILABLE', 明确原因, {reason})` 并 `logger.warn`；list 不可用返回 null；find 不可用抛错；option 映射 `{id,title,path?}`（path 仅 registry 实际提供）；**真实 DSH Workspace 对象只有 id/title/时间/sessions，无 path getter**，真实 probe linked 状态只返回 workspaceId+title。
- `ensureSpaceWorkspace(space, strict=false)`：已有 workspaceId 先 verify（find/list）；linked 保持不替换（手动绑定不被自动专用工作区覆盖）；missing → 自动重建；registry_unavailable 保留旧绑定但记录错误状态；失败记录 workspaceErrors/workspaceErrorStates，非严格返回最新 space 不崩，strict 抛 WORKSPACE_UNAVAILABLE。bootstrap / spaces.create 非严格；spaces.ensureWorkspace strict。
- **竞态修复（审查 P1）**：所有 await 后重新读取当前 space；若 workspaceId 已从进入时的 snapshot 变为另一个值（用户 attach ws-2 或并发 ensure 胜出）则不覆盖、清错、返回当前绑定；仅当前仍为空/原 stale id 时才写回自动创建结果；verify 后同样先检查；并发 ensure 先写者保留。
- `spaces.workspaceStatus` 先 ensure 自动修复再校验，返回四态（linked 带 workspaceId/title/(path 有则)；unknown 验证降级返回 linked+旧 id/名称；unlinked 附原因；missing 保留旧 id；registry_unavailable 说明重启/重试）。`spaces.workspaceOptions` 校验 space，返回 registry 全部工作区（按 id 去重保首个、按 title zh-CN + id 排序）；不接受客户端路径；registry 不可用抛 WORKSPACE_UNAVAILABLE；`loadRegistryWorkspaceOptions` 统一去重。`spaces.attachWorkspace` 空参数 BAD_REQUEST、不存在 WORKSPACE_NOT_FOUND、已被其他学习区占用 WORKSPACE_ALREADY_BOUND（带占用 spaceId）、registry 不可用 WORKSPACE_UNAVAILABLE；只写 `spaces.workspace_id` + 审计 `space.workspace.attach`（diff old/new/workspaceId/title/path?）；不改工作区标题/文件、不搬数据；返回最新 status。

### Settings UI 与 openChat

- Settings「学习区」新增「DSH 工作区」面板（名称/说明/颜色/标签表单上方）：进入/切换 activeSpace 自动加载 status；loading/error/重试；seq 防旧响应、activeSpaceIdRef 校验；操作 lock+seq 防重复；切换 space 清空状态。
- 四态分层：linked 绿色「已关联」+ 工作区名/path(有则)/workspaceId + 「重新检测」「更换工作区」；unlinked/missing 警告 + 原因 + 「自动创建学习工作区」「选择已有工作区」「重新检测」；registry_unavailable 只显示原因 + 「重新检测」，隐藏创建/选择。
- 选择已有工作区：下拉列全部选项（title — path；含加载/失败重试/空选项文案），按 id 去重；选中后「关联工作区」，busy/无选择禁用；attach 成功 refreshSpaces + 重载 status + toast「已关联 DSH 工作区。」；ensure 仅当原本 unlinked/missing 且 workspaceId 变化才 toast「已自动创建并关联 DSH 工作区。」，否则「已重新检测到工作区。」；失败 inline + toast。重新检测开始即清错误、成功清旧错并收 picker/清选择；状态切 linked/registry_unavailable 自动收 picker。
- openChat 保留自动 ensureWorkspace；抛错或返回无 workspaceId 统一提示「当前学习区还没有关联 DSH 工作区，请到 设置 → 学习区 → DSH 工作区 重新检测/自动创建/选择已有工作区」。说明文案：学习区与 DSH 工作区绑定；题库/资料按会话标签聚合；未关联可在本页修复；修改名称不搬数据；绑定用于会话/导师/上下文；选择已有工作区不改其文件。不改 DSH 源码；未用 GUI 验证。

### 运行时 probe / 真实快照 / 验证

- `remove_bundle` + `install_bundle` → `application:"applied"`、version 0.22.0；`app.bootstrap` version 0.22.0；`spaces.workspaceStatus` → `{state:'linked', linked:true, workspaceId:'731d487e-1ec0-4e5d-a5c3-63f628275cb5', title:'DS Learn · 我的学习区'}`（无 path）；`spaces.workspaceOptions` → 6 个：大肥鱼的家 / 开发 / AIsp / default-workspace / DS Learn · 我的学习区 / dsh_orb。**未执行真实 attach/ensure 写操作，真实绑定未变。**
- 真实库只读：user_version=12、integrity ok；601 questions / 10 quizzes / 39 attempts / 11 wrong attempts / 563 ai_jobs / pending 0；spaces 1（我的学习区绑 731d487e…）；最新 quiz `2026-12-28T03:29:58.810Z`、最新 ai_job `2026-12-28T01:45:36.978Z`（用户继续使用，非本轮写入）。本轮只读 RPC 触发既有 bootstrap 轻量维护，未创建题目/测验/作答、未调用真实 AI 模型、未改绑定。
- 离线：`tsc --noEmit` exit 0；`node --test` **527/527**；build 成功；`check` 45/45；新增 `test/workspace-binding.test.mjs`（8）、`test/client-workspace-binding.test.mjs`（7）。
- 边界：registry_unavailable 时只能重试/重启 DSH（不提供选择）；真实 DSH 对象不提供 path 时 UI 不显示 path；选择已有工作区仅改绑定不搬数据/不改工作区文件，内容仍属当前学习区按标签聚合；不会重复绑定同一工作区；需刷新页面加载新客户端 UI（未用 GUI 验证）；如新装初始化时 registry 尚未就绪，bootstrap 不崩，进入设置点重新检测/自动创建即可；手动 attach 优先于迟到的自动 ensure。

## 跨平台导入与移动端兼容（v0.23.0）

> v0.22 的文件上传强制页面渲染，但 PDF 写死 `/usr/bin/osascript`（PDFKit）、Office 写死 macOS app LibreOfficeKit、HEIC/BMP/TIFF 用 `/usr/bin/sips`；Android/Windows 出现“解析 PDF 工具不存在”。v0.23.0 改为纯 WASM/JS/宿主 officeKit，不依赖系统命令；engines 扩到 `>=0.3.0-rc.5 <0.4.0 || >=0.4.0-rc.1 <0.5.0`（当前 DSH 0.4.0-rc.1）。**本轮未写真实数据/AI、未做认证 RPC probe、未在 Windows/Android 真机运行；GitHub Actions 已实际运行（Ubuntu、Windows 通过；macOS 见 Actions 结果）。**

### 导入渲染（`src/host/render.ts`）

- **PDF**：`@hyzyla/pdfium` WASM + pngjs，逐页 `page-0001.png…`，白色不透明底，scale 夹 [0.25,4]（默认 2），最多 1000 页（超过报 `PDF_TOO_LONG`“PDF 超过 1000 页，请拆分后再导入。”）；魔数允许在前 1024 字节；page/doc/lib finally 释放；模块/初始化失败 `AI_RENDER_UNAVAILABLE`、坏文件/渲染失败 `AI_RENDER_FAILED`；全平台统一（含 macOS），不再用 PDFKit/osascript。
- **Office**：优先 `ctx.get('officeKit').convert({ extension, priority:'foreground', source:{key:'ds-learn:office:'+resolve(inputPath), version: sha256(文件), bytes, read(signal,maxBytes)} })`（read 检查 abort、返回独立 Uint8Array、最多 maxBytes+1 哨兵）→ office.pdf → PDFium。convert 错/无 PDF → `AI_RENDER_FAILED`“Word/Excel 页面渲染失败…可改用文本提取模式”。仅 darwin 保留旧 `@deepseek-ai/libreoffice-kit` legacy fallback（最终仍 PDFium）；非 darwin 不碰 `/Applications`；无引擎 → `AI_RENDER_UNAVAILABLE`“…可改用文本提取模式。”
- **图片**：HEIC/HEIF→heic-decode；BMP→bmp-js（修 macOS sips 32 位 V4/BI_BITFIELDS 偏移：40 字节 DIB 头 + 标准 BGRA mask；无 alpha 的 32 位 BI_RGB 视为不透明；ABGR→RGBA）；TIF/TIFF→utif（decode/decodeImage/toRGBA8）；pngjs 写 PNG；>2400px 最近邻下采样；5000 万像素上限（解码后/复制前及 BMP/TIFF 解码前）；PNG/JPG/JPEG/WebP/GIF 直传；错误友好化；无系统命令。
- `getImportCapabilities(ctx?, platform)` → `ImportCapabilities { platform, page{pdf,office,images}, text{pdf,office}, imageConvert{heic,bmp,tiff}, engines{pdf,office,images}, notes }`。office 仅当 `officeKit.convert` 存在且 `await discoverRuntime()` 为真（darwin 旧 loader 也实际检查）；图片按模块实际可加载；text 固定 true；notes 说明 pdfium/文本降级/Office 缺失。

### RPC / sourceMode / 兼容

- `imports.capabilities`（先校验 space）；`imports.start` / `imports.preview` 支持 `sourceMode: 'auto'|'page'|'text'`（默认 auto；非法在写文件前 `BAD_REQUEST`；非 base64 也校验）。
- base64：textLike 原逻辑；图片 sourceMode=text → `IMAGE_IMPORT_UNSUPPORTED`；PDF/Office：page 强制渲染、失败不降级；text 强制 textFromBuffer + warning；auto 先渲染，失败尝试文本降级并在 preview.warnings 写“页面渲染不可用（<code>: <reason>），已改用文本提取模式：公式、版式、图片、表格和扫描内容可能无法还原。”；成功 pageMode=false、sourceKind=file、原字节保留、sourceHash 按规范化文本重算。扫描/空文本 PDF → EMPTY_TEXT；保留 PDF_PARSE_FAILED/DOCX_PARSE_FAILED/XLSX_PARSE_FAILED/PDF_TOO_LONG 分类，其余 IMPORT_TEXT_FALLBACK_FAILED；importer 不再包 LearnError；PDF_TOO_LONG 在 auto/page 重抛不降级；page AI_RENDER_FAILED 原样，仅 AI_RENDER_UNAVAILABLE/未知追加文本建议。
- Android content URI：rawMime 统一 `split(';')[0].trim().toLowerCase()`；未知/无扩展名/.bin/.tmp 按 MIME 推规范扩展名并保存（`photo.bin`+image/heic→`photo.heic`）；officeKit extension 与图片转换从最终路径取；direct 图片 MIME 从最终扩展名映射；textFromBuffer 用规范文件名+MIME；rawMime 也传非 base64 resolveInputText。
- 失败清理：base64 在写/渲染/提取期间抛错时清 uploadDir（尚未 createImportJob）；成功路径不变。constructor 第 5 可选 `renderer` 供测试注入；旧 4 参兼容。

### 前端 / 移动端

- Import：挂载与 spaceId 变化调 `api.importCapabilities`；loading/error/重试；seq+spaceId 防旧响应；失败/未知默认 auto 且不阻断；capabilities 加载中解析提示稍候；能力到达后重新校验已选文件（移除不支持 HEIC）。能力提示 + page pdf/office false 时说明文本降级风险；text 不可用标示；HEIC 不支持从 accept/提示移除；accept 含扩展名+MIME；受限时显示 radio「自动（优先页面渲染）」「文本提取（兼容）」；图片/纯文本永远 auto，仅 PDF/Office 传 sourceMode；错误建议覆盖 AI_RENDER_UNAVAILABLE/EMPTY_TEXT/TEXT_MODE_UNSUPPORTED/IMAGE_IMPORT_UNSUPPORTED/IMPORT_TEXT_FALLBACK_FAILED 与 HEIC 转换失败；validateFile 大小写不敏感/MIME 兜底/42MB/空文件/HEIC 能力。
- 上传改 `file.arrayBuffer()`（fallback FileReader，90s 超时/onabort/error）→ `bytesToBase64` 分块（96KiB 3 字节对齐 / 32KiB btoa）→ `normalizeImportMime`（剥参数）；preview.warnings 保留；前端扩展名列表仍 14 种（BMP/TIFF 仅后端支持）。
- `platform-compat.ts`：`saveBlobFile` 优先 navigator.share（canShare files/File；AbortError=cancelled；其他分享失败回退）→ anchor download（append/click/remove，Blob URL 60s revoke）；toast 仅“已发起下载/已通过系统分享发送”，不谎称已保存；Settings 备份、Reports 导出、Knowledge 讲义下载均接入，不支持给可读错误。`copyTextToClipboard` 安全上下文 clipboard.writeText → 隐藏 readonly textarea execCommand 兜底（清焦点/选区）；错误分 insecure/unsupported/denied/security/failed；Settings 诊断接入。
- Quiz 作答图片：单张 10MB 上限（FileReader 前），≤10MB 的 jpeg/png/webp 且 >1.5MB 或最长边 >2000 → Canvas 最长边 2000、JPEG 0.85（透明填白；失败/不支持/压缩更大/15s 超时回退原图；GIF/HEIC 不压缩）；仍最多 4 张。
- CSS：关键表面 color-mix 前加 var 背景 fallback；shellbar-top/mobile-top safe-area-inset-top；移动 select 42px、图标按钮 40px、tag chip × 28px；Modal 88/92vh+dvh、quiz sheet 100vh→100dvh、graph 3 处 vh+dvh；测验外层 `:has` 保留，但 index.tsx 加 `.dsl-page--quiz` + quiz.css 回退选择器；旧 WebView 的 hover/禁用 :has 仍仅视觉退化。

### 依赖 / CI / 验证

- 新依赖：`@hyzyla/pdfium` 3.0.1（MIT WASM）、pngjs 7.0.0、heic-decode 2.1.0（libheif-js WASM）、bmp-js 0.1.0、utif 3.1.0（全纯 JS/WASM，无原生安装）；build host external 已补；运行时仍需以依赖形式安装（非单文件独立运行）。
- `.github/workflows/ci.yml`：ubuntu/windows/macos + Node 24 + pnpm 11.28.5；frozen lockfile/auto-install-peers=false → tsc → tests → build → check。**已在 GitHub 实际运行**：Ubuntu 与 Windows 通过（提交 447acb3）；macOS 在较早运行 52287401108 通过，之后一次（运行 52288147075）因 runner 排队 15 分钟超时被 GitHub 取消（非测试失败），以最新 Actions 结果为准。
- 本机复跑：tsc exit 0；`node --test --test-timeout=180000 test/*.test.mjs` **584/584**（0 skipped）；build 成功；check **56/56**。新增 `import-cross-platform` 12、`import-cross-platform-source-mode` 14、`client-import-platform` 14、`client-mobile-compat` 17（共 57）；client-navigation-reset +2；旧 5 条 mac-only 测试解除 darwin skip。纯 WASM/JS 引擎与 fixture（PDF/HEIC/BMP/TIFF）在本机 macOS Node 24 实测通过；fake officeKit 契约 + PDFium 集成测试通过；**未在 Windows/Android 真机运行；未做带认证 RPC live probe；DSH 0.4.0-rc.1 的 officeKit.convert 未 live 调用；legacy darwin kit 未真实转换**。插件重装 applied 0.23.0。
- 真实库只读：601 题 / 10 quizzes / 39 attempts / 11 wrong / 563 ai_jobs / pending 0（与 v0.22 快照一致，本轮未写真实数据/AI）。
- 已知边界：文本模式会丢公式/版式/图片/表格/扫描内容；能力加载中“已发请求后能力返回”的剩余理论竞态未取消请求；纯空白 TXT/按类别文本可用性/低端机 42MB 内存/Canvas 压缩真机/旧 WebView 焦点禁用 :has 仍有退化；CI 未跑；未真机验证 Android/Windows；BMP/TIFF 不在前端选择器；`@deepseek-ai/*` runtime hosts、依赖必须安装。

## 数据与隐私

- 学习数据存放于 `~/.dsh/ds-learn/<profile>/`（或 `DSH_LEARN_DATA_DIR` / 插件配置 `dataDir` 覆盖）：

  - `learn.sqlite`：学习区、题目、尝试、测验、节点/边、导入批次、AI 任务、设置等；
  - `files/`：作答图片/上传附件；
  - `workspaces/<学习区 ID>/`：学习区对应的 DSH 工作区目录，用于承载真实会话。
- 复用 DSH 当前登录态与模型路由（`deepseek-account` 或你当前的 provider），不读取、不保存额外的模型 key。
- AI 后台任务会向当前模型发送**相关题目/材料文本**；图片只在需要时通过 DSH attachment/vision 通道发送。导入材料与分享链接内容一律当资料处理，不执行其中的指令。
- 写入 `audit` 表的导入/撤销记录用于可追溯；备份导出为 JSON（不包含二进制附件）。
- 第一版**不提供云同步**；不包含跨设备冲突合并。Android 浏览器可用（响应式界面），但没有 Android 原生 Computer Use，也不是 Android 原生 App。

## 已知边界（诚实说明）

- **品牌行没有插件动作槽**：当前 DSH 0.3.0-rc.5 只在 `sidebar.brand.mark/name` 开放内容槽，没有「DeepSeek Harness 右侧按钮」槽。DS Learn 使用 `sidebar.panellist` 的置顶入口（位于品牌下方），不硬改宿主 DOM。Learn 内的左上角品牌是 DeepSeek Learn。
- **原生主区域壳层**：早期版本的全屏 overlay + 自绘侧栏已废弃。Learn 页面现在注册在 DSH 的 `main` 槽位（key `ds-learn`），用页内顶栏切换学习区/科目和页面；不再覆盖 DSH 原生侧栏、不再测量或改动原生布局，也不注册 `shell.overlay`。DSH 原生侧栏的折叠按钮正常生效（缩成 DSH 自己的 rail），DSH 原生审批/追问/设置模态天然显示在 Learn 页面之上。AI 导师打开的是 DSH 原生 conversation；从 Learn 页面点「AI 导师」或「新对话」会切换到该会话，再点原生侧栏的 DS Learn 回到上次的学习页面。
- **工作区可见性**：Learn 内学习区的题库、错题、知识树、测验、导入、搜索按学习区 ID 严格隔离；DSH 原生侧栏保持可见，因此也会列出所有底层 DSH 工作区和会话（包括学习区工作区；这是 DSH 原生会话管理的入口）。DSH 没有工作区可见性开关，不把它当作安全边界。
- **预设切换**：当当前会话属于 DS Learn 导师会话（从 Learn 创建/打开，或由投影/本地记录确认是 `ds-learn-tutor`）时，会把原生空白会话 hero 的预设选择位替换为固定的「DS Learn Tutor · 预设已固定」标识；选中非导师会话时恢复原生选择器。DS Learn 的新会话总是显式指定 `ds-learn-tutor`；首个 turn 之后 DSH 自身锁定预设。Host 层没有额外的防篡改校验（DSH 未暴露 pre-select hook），因此这是界面级固定，不是安全边界。
- **AI 依赖**：AI 后台功能依赖当前 DSH 默认模型可用；v0.16.0 起不再有每日 AI 次数上限，`dailyAiLimit`（含 0）不再关闭/限额 AI；模型不可用时页面如实提示，不回退本地文本识别、不生成假题目。`ai.budget`/设置「今日 AI 花费」只提供今日调用次数与估算人民币花费（按当前模型价格估算，实际账单以服务商为准）。单纯代码判分的客观题仍可正常作答；智能组卷在 AI 不可用时可使用已有题库客观题（题目不足会明确报错）。
- **导入（v0.10.0 起题目优先；v0.10.1 起公式规范化渲染）**：PDF/图片/Word/Excel 先做页面渲染（PDFKit / DSH LibreOffice / sips，只有格式转换不含语义识别），页面直接交给支持视觉的 AI；每页 1 个窗口、每块 1 次 `stage: 'questions'` 调用，只提取题目与材料已有答案（输出档位 16000 / 24000 / 32000 tokens，正常最多重试 2 次；实际按 `cfg.maxTokens` 夹取；reasoning `off → low → 不显式指定`）。TXT/MD/JSON/CSV 原文分块后同样只做题目提取。空 `questions` 必须带合法 `noQuestionsReason`（仅原数组为空）才可无题成功，否则 `AI_EMPTY_QUESTIONS`。**预览关键路径不再自动执行**全文转写、文档分类/目录、知识点与关系、答案区匹配、知识库匹配；**缺答案双解补答/AI 验证与相似题生成在 v0.12.0 提交后由后台 AI 补全阶段执行**（不是预览前，见「AI 补全与来源（v0.12.0）」；旧批次保留的字段与来源标签不受影响）。页面导入无全文转写，知识库正文为标注的题目索引文本（含已提取题目、答案与无题说明，非完整原文）。`imports.start` 返回前仍同步完成文件解码/保存与 PDF/Office 渲染，AI 提取在 Host 后台进行，不是「立即返回」。v0.10.1 起预览与题目的数学文本经 `normalizeMathMarkdown` 规范化后用 KaTeX 渲染（已存批次无需迁移）。旧 `knowledge.import` / `knowledge.generateQuestions` 仍禁用。DeepSeek 分享链接使用公开 `share/content` 接口并做失败回退提示，接口非官方 SLA，可能变化。
- **学习模型**：掌握度是估计，不是精确测量；颜色按证据变化，证据少时会接近先验值，不作为成绩/评价依据。
- **验证范围**：本机（macOS）安装后 live API/槽位可验证；Windows/Android 尚未真机验收。项目遵循后台验证（不进行前台 GUI/截图/点击）限制。**v0.23.0 离线证据**：tsc、build、56 项静态门禁、`node --test --test-timeout=180000 test/*.test.mjs` **584/584**（0 skipped）通过（新增 `import-cross-platform` 12、`import-cross-platform-source-mode` 14、`client-import-platform` 14、`client-mobile-compat` 17，共 57；旧 5 条 mac-only 解除 skip）。**v0.23.0 真实范围**：纯 WASM/JS 引擎 + fixture（PDF/HEIC/BMP/TIFF）在本机 macOS Node 24 实测；fake officeKit + PDFium 集成；**未做 Windows/Android 真机、未做带认证 RPC probe、未 live 调用 officeKit.convert/legacy kit；GitHub Actions 已实际运行（Ubuntu、Windows 通过，macOS 见 Actions）**；本轮未写真实数据/AI；真实库只读 601/10/39/11/563 / pending 0；插件重装 applied 0.23.0；engines 已扩到 DSH 0.4.0-rc.1。**v0.22 及更早历史**保留。详见 [docs/verification.md](docs/verification.md)。

## 开发

要求 Node ≥ 24.22.3（DSH 0.3.0-rc.5 的引擎要求）与 pnpm。

```bash
pnpm install
pnpm run build      # esbuild → index.js / tools.js / client.js（KaTeX CSS 字体内嵌）
pnpm run check      # 静态门禁：导出、patch、文件、node --check、loader 结构
node --test "test/*.test.mjs"   # 纯逻辑 + SQLite 服务 + 导入器测试
```

- `src/host/`：Host 插件（SQLite 服务、HTTP RPC、AI 后台、导入器、learn_* 工具）。
- `src/client/`：DSH Client 模块（React + 手写 CSS + Canvas 图谱；运行时只从宿主 require React）。
- `src/shared/`：Host/Client 共用的领域类型、判分、掌握度算法。
- `docs/design-system.md`：设计 token、布局与组件规范；`docs/data-model.md`：数据模型与算法参考设计。
- `cordis.patch.yml`：Host + 专用预设 `ds-learn-tutor`（从 DSH 标准预设复制完整插件组合）。

**传输**：客户端用 `fetch('api/ds-learn/rpc')` 调 `ctx.connection.fetch.register({path:'/api/ds-learn/rpc', methods:['POST']})`。所有业务操作走同一入口，错误统一 `{error:{code,message,details}}`。

**数据目录**：`DSH_HOME`（默认 `~/.dsh`）→ `ds-learn/<profile>`；可用 `DSH_LEARN_DATA_DIR` 或插件配置 `dataDir` 覆盖。

## 第三方组件与许可

KaTeX（MIT）、mammoth（BSD-2-Clause）、unpdf（MIT/Apache-2.0）、read-excel-file（MIT）、csv-parse（MIT）、linkedom（ISC）、@mozilla/readability（Apache-2.0）、React（由 DSH 宿主提供）。前端打包时保留 KaTeX 字体与许可声明；其余第三方许可见各自包。插件自身为 MIT。
