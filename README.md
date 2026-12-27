# DeepSeek Learn（DS Learn · dsl）

> DSH 原生学习工作台：让 AI 导师不只回答问题，还把例题、错题、知识点、掌握度与复习串成一个真正能用的学习闭环。

- **适用**：DeepSeek Harness 0.3.0-rc.5（`engines.dsh` 约束 `<0.4.0`）
- **形态**：DSH 插件（一个 Host 入口 + 一个 Client 界面 + 一个专用 Agent 预设），不是独立 App、不是套壳网页、不接管 DSH 账号。
- **视觉语言**：晨光书房 × 学习仪表。暖纸白 / 深墨绿双主题，玉青为行动色、朱砂为错误色，系统浅/深色 + 减少动效 + 高对比。

## 它有什么

| 模块 | 能力 |
|---|---|
| 学习区 | 一个学习区就是一个科目（数学、英语…），对应一个 DSH 工作区（独立目录）。题库、错题、知识树、测验、导入、搜索全部按学习区隔离；不再使用二级科目标签。 |
| 题库 | 题目内容（Markdown + `$LaTeX$` + 图片）、选项、答案/可接受答案、解析、题型、主题、标签、难度、知识点、来源会话/文件/AI 父题；自动分类、查重、待确认状态；每道题的卡片与详情都明确标注来源身份「原题」或「AI 生成」（AI 变式、AI 提取/生成 vs 手动、导入、会话原题）。 |
| 错题库 | 不是题目副本，而是由作答证据派生的视图：答错自动进入，答对可恢复为「已攻克」；红色身份主题；支持待攻克/已攻克筛选与错题小测。 |
| 测验 | 创建：选科目、题量、限时、基础/智能模式、错题优先。基础模式只出可自动判分的客观题；智能模式结合题库与 AI 错题变式、支持主观题/图片 AI 批改、AI 学情分析。支持自动保存草稿、断点继续、服务端截止时间、到点自动交卷。 |
| 知识树 | Canvas 自动布局 + 缩放/平移/适应画面、搜索定位、会话筛选、节点/关系绘制、节点抽屉、附知识点分组、编辑/新增、关联关系、待确认节点确认或移除、掌握度证据链、分享链接分析。 |
| 掌握度 | 贝叶斯式证据累加：答对/答错、题目难度、提示次数、作答信心、时间衰减；错题未清红色标记；颜色随证据由红→橙→黄绿→绿连续变化；讲解/作答可追溯。 |
| 今日学习 | 今日主行动、到期知识、薄弱知识、错题、最近测验、关键统计；从「孩子该练什么」直接进入题单。 |
| 学习报告 | 正确率/独立正确率/延迟保持率、掌握度分布、14 天趋势、薄弱知识、错因分布与下一步建议。 |
| 导入中心 | 文件（DOCX / PDF / XLSX / CSV / Markdown / TXT，≤20MB）、粘贴文本、DeepSeek 分享链接；解析→可勾选预览→确认入库→按批次撤销；扫描 PDF 等无文字材料会诚实提示。 |
| 设置 | 外观（主题/动效/晨雾/高对比）、学习区名称/说明、学习节奏、AI 自动化与每日上限、后台模型、任务记录、JSON 备份导出。 |
| AI 导师 | 独立 `ds-learn-tutor` 预设：复制标准预设完整工具组合（含 todo、web、文档、子代理、工作流等）并加入 `learn_*` 工具；Computer Use 沿用 DSH CUA 默认机制（macOS/Windows 的 `cua_run_code`）。Learn 内不提供预设切换入口。 |

## 安装

**推荐通过 DSH 的插件管理界面安装本地目录**：Plugins → Add plugin → 选择本目录。

或通过 profile 插件管理安装（会修改当前 profile，仅在你确认后执行）：

```bash
dsh plugin add /绝对路径/dsh-ds-learn
```

安装后刷新/重启 DSH 载入最新插件 bundle，在 DSH 原生左侧栏看到置顶的 **DS Learn** 入口（`sidebar.panellist`）；点击后 **DS Learn 作为 DSH 原生主区域页面** 打开，DSH 原生侧栏保持可见。首次进入会自动创建名为「我的学习区」的学习区。学习工作台顶部只有一个显眼的 **学习区（科目）切换器** 与 **新建科目** 按钮；一个学习区就是一个科目。想回 DSH 时点顶栏「返回 DSH」或直接点原生侧栏的其他入口；想再回 Learn 点原生侧栏的 DS Learn。

## 使用入门

1. **开始学习**：从顶栏「AI 导师」进入会话，DS Learn 会复用最近一次 `ds-learn-tutor` 会话，没有可复用时才在当前学习区对应的 DSH 工作区中新建一个。想另开新会话时点「新对话」。会话直接使用 DSH 原生 conversation 与 DSH 原生侧栏（不再叠加自绘侧栏）；模型与思考等级仍在 DSH 原生输入栏中调节，账户就是当前 DSH 账户。**只有 DS Learn 导师会话**（`ds-learn-tutor` 或由 Learn 创建/记录的会话）会显示「学习工作台」返回按钮：普通会话有标题栏时位于标题旁的 `conversation.session.header.actions`，空白新会话标题栏被 DSH 隐藏时则位于 hero 的 `conversation.hero.options`；普通工作区/普通预设会话不会出现该按钮。原生侧栏置顶的 DS Learn 入口始终可用。切换、重命名、归档/删除会话都在 DSH 原生侧栏的会话菜单里完成；学习数据不会受归档影响。
2. **让导师记录**：在学习会话中，导师可以调用 `learn_search_bank`、`learn_add_question`、`learn_add_knowledge`、`learn_link_knowledge`、`learn_record_answer`、`learn_study_overview`。你可以直接说「把刚才这道例题和答案收进题库，关联到函数单调性」「记录我刚才的答案：B，我是确定的」。此外，开启「自动整理」后，Host 会在每轮导师会话完成后调用同一 DSH 模型提炼本轮知识点，写入知识树为**待确认**节点（同名复用，不覆盖你编辑过的内容，可在知识树中确认采用或移除）；每日 AI 次数上限与后台任务记录对它同样生效。
3. **建题**：进入题库 → 新建题目；单选题、判断题、填空题、数值题可自动判分；简答/计算/论述需要智能批改或自评。
4. **做测验**：进入测验 → 选科目/题量/限时 → 基础做题或智能做题。交卷后生成报告，错答自动进错题库并更新知识点。智能模式需要 DSH 有可用默认模型；AI 后台调用达到每日上限时，基础做题仍完全可用。
5. **看知识树**：进入知识树；点击节点查看掌握度、证据、笔记、附知识点与关联题目；可添加知识点/关系、导入文件、分析 DeepSeek 分享链接。AI 整理的待确认节点会以虚线显示，确认后才进入正式掌握度统计（导入提交时默认确认所选节点）。
6. **导入资料**：进入导入中心；拖入文件/粘贴文本/粘贴分享链接 → 预览 → 选择要入库的题目/知识点/关系 → 确认导入。可在「最近导入」撤销未产生作答数据的批次。
7. **返回 DSH**：顶栏的「返回 DSH」按钮调用 DSH 的原生面板切换；会话页本身就是 DSH 原生会话，原生侧栏始终可见。想再进学习工作台，点原生侧栏置顶的 DS Learn。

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
- **AI 依赖**：AI 后台功能依赖当前 DSH 默认模型可用且 `dailyAiLimit > 0`（默认 30 次/日）；不可用时页面会如实提示并回退到本地解析/纯代码判分。智能模式在 AI 不可用时仍可出题库客观题（如数量不足会报错，不会伪造题目）。
- **导入**：DOCX 仅提取文本（`mammoth`）；PDF 用 `unpdf` 抽取文本，扫描件/纯图片页不会本地 OCR，会提示改用导师视觉识别；XLSX 用 `read-excel-file`；CSV 用 `csv-parse`；公式 OMML→LaTeX 不在首版自动转换（需手工/导师补充）。DeepSeek 分享链接使用公开 `share/content` 接口并做失败回退提示，接口非官方 SLA，可能变化。
- **学习模型**：掌握度是估计，不是精确测量；颜色按证据变化，证据少时会接近先验值，不作为成绩/评价依据。
- **验证范围**：本机（macOS）安装后 live API/槽位可验证；Windows/Android 尚未真机验收。项目遵循后台验证（不进行前台 GUI/截图/点击）限制。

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
