# DS Learn 转接任务流程（给下个 AI）

> **历史快照（已由 v0.23.0 取代）**：以下 G0–G6 门禁与“user approval pending”等描述是 v0.9.0 时的历史记录，不是当前任务状态。v0.10.0 真实 6/6；v0.10.1 公式；v0.11.0 删除；v0.12.0 自动 AI 补全；v0.13.0 全模块稳定与测验来源；v0.14.0 自动确认；v0.15.0 详细解析/错题知识点；v0.16.0 原文跨页修复/取消限额/价格花费；v0.17.0 测验按题型排序；v0.18.0 全局标签管理；v0.19.0 导入相似题选项+多选顺序；v0.20.0 导入硬清理+顶栏；v0.21.0 测验首页外层滚动复位；v0.22.0 工作区绑定状态/手动修复入口；v0.23.0 跨平台导入（584/584、56 门禁、已重装 0.23.0）。当前状态见 [verification.md](./verification.md)。

主文档：[HANDOFF.md](./HANDOFF.md)（证据、根因、环境、限制都在里面，先读）。

## 状态

- v0.9.0 已加载但真实 PDF 目标未通过：6 页仅 1 页成功。
- 现在 **user approval pending**：尚未批准新的修复方向/预算；不要直接改代码或真实调用模型。
- 今天 AI 额度 30/30 已耗尽；不要重复点重试。

## 流程（按顺序，每步有门禁）

### G0 — 只读接手确认
- [ ] 读 `HANDOFF.md`；核对 `git log -1` = `6b85207`、最新 DB 批次 `imp_0076…`、AI jobs 30/30。
- [ ] 向用户汇报：当前未修复、真实失败根因、不要再重试/重装、需要新方案确认。
- [ ] 只读检查工作树（`docs/HANDOFF*.md` 是本轮转接新增未跟踪文件）。

### G1 — 用户决策（向用户确认，不能擅自决定）
- [ ] 是否采用 **最小提取优先**：每页一次只出题目+答案，转写/知识点/关系/答案区匹配/补答/分类后置或可选。
- [ ] 数字版 PDF 是否允许恢复本地文本路径（与“全部 AI/不要代码识别”旧要求冲突，需用户明确）。
- [ ] 是否增加授权 AI 验证额度/等次日额度重置；是否允许降低/关闭辅助调用 reasoningEffort 做测量。
- [ ] 确定新版本号与真实验收标准（例：B1 PDF 6/6 页、0 次 max-tokens）。

### G2 — 预算/usage 测量（P0）
- [ ] `callJson` 记录并持久化 usage（input/output/reasoning tokens）、stage、split depth/shard、finishKind、maxTokens；暴露到 AI job/API。
- [ ] 对提取辅助调用关/降 reasoning；验证 deepseek-account/deepseek-flash 行为；不要依赖 backgroundModel 默认。
- [ ] 先只测一页/最小范围，确认预算来源；记录真实结果。

### G3 — 最小关键路径（P0）
- [ ] 新关键路径：每页/每块一次 AI 调用 → 只返回 `{questions:[{content,type,options,answer,answerText?}]}`（可选先 Markdown 文本兜底解析；不做语义规则）。
- [ ] 从关键路径移除 transcribe 全文、nodes/edges、answerKeys、分类、答案匹配、双解补答、相似题；这些结果展示后再异步/可选。
- [ ] 每页/子片成功立即持久化；一半失败不丢一半（保存 transcript/子分析/部分题目）。
- [ ] 状态拆出 `partial/incomplete`；1/6 不能叫 preview_ready；不完整不能默认整批确认。
- [ ] 去掉盲目递归重试/提高预算单点依赖；重试必须改变策略（更小片段、关 reasoning、重切图或提高预算）。
- [ ] 预算熔断：每次导入/每页硬上限；启动前/失败时显示今日额度；失败/子调用/旧 running job 计数透明；不要一次导入耗尽 30 次。

### G4 — UI/历史（P0/P1）
- [ ] 置顶“需要处理/失败/额度不足”；失败卡显示人话+主操作+技术详情；块级错误从后端返回 UI。
- [ ] 历史真实总数与 cursor/limit 分页/“加载更多”；默认 30 条不再隐藏旧失败；查明用户“只显示三条”是否只是首屏视口/缓存（后台验证，不用 GUI）。
- [ ] 预算耗尽时禁用“重试失败块”并引导设置/等重置，不要启动必然失败任务。
- [ ] 加取消动作；修复旧 0/3 preview_ready 误标；修复 lastResult 残留；修复轮询异常后永久停在 analyzing；处理 retry handle race。
- [ ] 旧失败无原文/无分块记录不要显示无效重试。

### G5 — 测试与真实验收
- [ ] 保留 76 个逻辑回归；新增真实密集 B1 页 fixture（不是 1×1 PNG/300×200 PDF）。
- [ ] 增加真实 provider（opt-in）或真实事件回放：记录每请求 model/effort/maxTokens/usage/finishKind/partialText；走真实 LearnAI+service（不只 fake service）。
- [ ] 验收目标：高数 B1 6/6 页有题、0 次 AI_OUTPUT_TRUNCATED、无丢页；有失败必须失败；不以“状态 failed”当通过。
- [ ] 连续多次真实成功后才可宣称修复；无额度/无凭证只能写“待验收”。

### G6 — 发布
- [ ] tsc --noEmit；node --test；build；check；真实 E2E 证据。
- [ ] 更新 CHANGELOG/README/verification；不要保留矛盾/过度声明（“立即返回”“完整讲义”等）。
- [ ] 用 plugin_manager 安装；提醒用户刷新；用 GitHub API 发布并校验 remote refs/tag。
- [ ] 给用户三态汇报：已验证 / 仅实现待验收 / 已知失败，不能再拿 fake 测试数当修复证明。

## 绝对不要
- 现在重试/重导（额度已满）。
- 只把 6000 调更大就宣称修复（v0.8 的 12000 也失败；reasoning 未计）。
- 丢失成功子片/让 1/6 显示 ready/静默丢页。
- 在未获用户确认时恢复本地 PDF 文本抽取（与用户旧要求冲突）、改每日额度或用户模型配置。
- 用 CUA/前台 GUI/截图；泄露 token；动 DSH 官方源码；未经验证报“修复完成”。
