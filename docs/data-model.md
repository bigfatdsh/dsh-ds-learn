# DS Learn（DSH 原生学习插件）数据模型与核心算法（MVP）

> 适用：Node 24.22.3 Host 插件，`node:sqlite` 的 `DatabaseSync`；复杂内容放 JSON 字段。ID 用 UUIDv7 字符串，时间统一为服务端 Unix 毫秒整数，布尔用 `INTEGER 0/1`。插件库只存学习记录和来源指针；DSH 会话是原文真相，**不新增 DSH session event type**。

## 0. 不变量

- **学习区隔离**：除顶层 `spaces` 与全局 `schema_migrations` 外，每张表都有 `space_id`（`spaces.id` 即学习区）；查询由绑定 `spaceId` 的 `LearnService` 生成；跨表引用使用 `(space_id, id)` 复合外键，禁止跨学习区挂题、连边、组卷。
- **事实与派生分离**：`attempts` 是判分事实，`mastery_evidence` 是可重算证据，`mastery` 是关键指标缓存；错题库是 `attempts` 的视图，不复制题目。
- **可追溯**：学习内容修改、AI 变更、人工改判和导入都写 `audit_log`；审计只追加，不物理删除；学习区、题目、知识点、测验均带 `version`（乐观锁）。
- **可重算**：`algorithm_version` 同时写入 `mastery` 和 `mastery_evidence`；算法参数升级时从 Attempt 重建 attempt 类证据，人工证据保留并重新打版本。
- **答案保密**：题目/选项/答案在库内完整保存，但 `QuizForStudent` 和 `quiz.*` 学生端返回必须使用不含 `answerSpec`、`explanationMd`、`quality` 的安全投影。

## 1. SQLite 完整 DDL

打开连接时先执行：`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;`。`journal_mode` 会持久化，`foreign_keys` 是**每连接**开关，必须在每个连接执行；迁移用 `BEGIN IMMEDIATE`，一次迁移完成后写 `schema_migrations`。建议插件只开一个写连接，AI 网络请求不放在事务里。

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at INTEGER NOT NULL
);
CREATE TABLE spaces (
  id TEXT PRIMARY KEY, name TEXT NOT NULL CHECK(length(trim(name)) > 0), color TEXT NOT NULL DEFAULT '#2563EB',
  subject_tags_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(subject_tags_json)), workspace_id TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000), updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  archived_at INTEGER, version INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE settings (
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE, setting_key TEXT NOT NULL,
  value_json TEXT NOT NULL CHECK(json_valid(value_json)), updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_by TEXT NOT NULL, PRIMARY KEY(space_id, setting_key)
);
CREATE TABLE error_tags (
  id TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces(id), tag_key TEXT NOT NULL, label TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  UNIQUE(space_id, tag_key), UNIQUE(space_id, id)
);
CREATE TABLE ai_jobs (
  id TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces(id),
  kind TEXT NOT NULL CHECK(kind IN ('generate_questions','generate_variants','grade_attempts','extract_knowledge','parse_import')),
  status TEXT NOT NULL CHECK(status IN ('queued','running','succeeded','failed','cancelled')),
  params_json TEXT NOT NULL CHECK(json_valid(params_json)), result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
  error_json TEXT CHECK(error_json IS NULL OR json_valid(error_json)), model TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000), started_at INTEGER, finished_at INTEGER,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000), UNIQUE(space_id, id)
);
CREATE TABLE import_batches (
  id TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces(id),
  source_kind TEXT NOT NULL CHECK(source_kind IN ('file','link')), source_ref TEXT NOT NULL, content_sha256 TEXT,
  status TEXT NOT NULL CHECK(status IN ('parsing','preview','applied','failed','undone')),
  summary_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(summary_json)), error_json TEXT CHECK(error_json IS NULL OR json_valid(error_json)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000), parsed_at INTEGER, applied_at INTEGER, undone_at INTEGER,
  version INTEGER NOT NULL DEFAULT 1, UNIQUE(space_id, id)
);
CREATE TABLE import_items (
  id TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces(id), batch_id TEXT NOT NULL, ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
  locator_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(locator_json)), raw_excerpt TEXT,
  parse_status TEXT NOT NULL CHECK(parse_status IN ('pending','parsed','unsupported','error')), proposal_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(proposal_json)),
  fingerprint TEXT, existing_question_id TEXT, decision TEXT NOT NULL DEFAULT 'pending' CHECK(decision IN ('pending','create','merge','skip','error')),
  applied_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(applied_json)), error_json TEXT CHECK(error_json IS NULL OR json_valid(error_json)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000), updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  UNIQUE(space_id, batch_id, ordinal), UNIQUE(space_id, id),
  FOREIGN KEY(space_id, batch_id) REFERENCES import_batches(space_id, id) ON DELETE CASCADE,
  FOREIGN KEY(space_id, existing_question_id) REFERENCES questions(space_id, id)
);
CREATE TABLE knowledge_nodes (
  id TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces(id),
  kind TEXT NOT NULL CHECK(kind IN ('concept','skill','mistake','technique','formula','pitfall','example','link','other')),
  parent_id TEXT, content_markdown TEXT NOT NULL DEFAULT '', source_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(source_json)),
  ai_generated INTEGER NOT NULL DEFAULT 0 CHECK(ai_generated IN (0,1)), status TEXT NOT NULL CHECK(status IN ('pending','confirmed')),
  sort INTEGER NOT NULL DEFAULT 0, archived_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000), updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000), version INTEGER NOT NULL DEFAULT 1,
  UNIQUE(space_id, id), CHECK(kind IN ('concept','skill') OR parent_id IS NOT NULL), CHECK(parent_id IS NULL OR parent_id <> id),
  FOREIGN KEY(space_id, parent_id) REFERENCES knowledge_nodes(space_id, id)
);
CREATE TABLE knowledge_edges (
  id TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces(id), from_node_id TEXT NOT NULL, to_node_id TEXT NOT NULL,
  relation TEXT NOT NULL CHECK(relation IN ('prerequisite','contains','related','contrast','applies')),
  weight REAL NOT NULL DEFAULT 1 CHECK(weight >= 0 AND weight <= 1), confidence REAL NOT NULL DEFAULT 1 CHECK(confidence >= 0 AND confidence <= 1),
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000), updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000), version INTEGER NOT NULL DEFAULT 1,
  UNIQUE(space_id, id), UNIQUE(space_id, relation, from_node_id, to_node_id), CHECK(from_node_id <> to_node_id),
  FOREIGN KEY(space_id, from_node_id) REFERENCES knowledge_nodes(space_id, id) ON DELETE CASCADE,
  FOREIGN KEY(space_id, to_node_id) REFERENCES knowledge_nodes(space_id, id) ON DELETE CASCADE
);
CREATE TABLE questions (
  id TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces(id),
  type TEXT NOT NULL CHECK(type IN ('single','multiple','true_false','fill','numeric','short','essay','calculation')),
  content_json TEXT NOT NULL CHECK(json_valid(content_json)), options_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(options_json)),
  answer_spec_json TEXT NOT NULL CHECK(json_valid(answer_spec_json)), explanation_md TEXT NOT NULL DEFAULT '',
  quality_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(quality_json)), subject TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(tags_json)), difficulty REAL NOT NULL DEFAULT 0.5 CHECK(difficulty >= 0 AND difficulty <= 1),
  parent_question_id TEXT, ai_generated INTEGER NOT NULL DEFAULT 0 CHECK(ai_generated IN (0,1)),
  auto_gradable INTEGER NOT NULL CHECK(auto_gradable = (type IN ('single','multiple','true_false','fill','numeric'))),
  fingerprint TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('active','archived','needs_review')),
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000), updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  archived_at INTEGER, version INTEGER NOT NULL DEFAULT 1,
  UNIQUE(space_id, fingerprint), UNIQUE(space_id, id), CHECK(parent_question_id IS NULL OR parent_question_id <> id),
  FOREIGN KEY(space_id, parent_question_id) REFERENCES questions(space_id, id)
);
CREATE TABLE question_nodes (
  space_id TEXT NOT NULL REFERENCES spaces(id), question_id TEXT NOT NULL, node_id TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 1 CHECK(weight > 0 AND weight <= 1), created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  PRIMARY KEY(question_id, node_id), FOREIGN KEY(space_id, question_id) REFERENCES questions(space_id, id) ON DELETE CASCADE,
  FOREIGN KEY(space_id, node_id) REFERENCES knowledge_nodes(space_id, id)
);
CREATE TABLE question_sources (
  id TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces(id), question_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('conversation','file_page','quiz','ai_parent','manual','import')),
  session_id TEXT, turn_id TEXT, turn_seq INTEGER, event_seq INTEGER, file_path TEXT, page INTEGER,
  quiz_id TEXT, parent_question_id TEXT, import_item_id TEXT, note TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  UNIQUE(space_id, id), FOREIGN KEY(space_id, question_id) REFERENCES questions(space_id, id) ON DELETE CASCADE,
  FOREIGN KEY(space_id, quiz_id) REFERENCES quizzes(space_id, id),
  FOREIGN KEY(space_id, parent_question_id) REFERENCES questions(space_id, id),
  FOREIGN KEY(space_id, import_item_id) REFERENCES import_items(space_id, id)
);
CREATE TABLE quizzes (
  id TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces(id), title TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL CHECK(mode IN ('basic','smart')), config_json TEXT NOT NULL CHECK(json_valid(config_json)),
  status TEXT NOT NULL CHECK(status IN ('draft','active','submitted','graded')),
  started_at INTEGER, deadline_at INTEGER, last_activity_at INTEGER, submitted_at INTEGER, graded_at INTEGER,
  submit_reason TEXT CHECK(submit_reason IS NULL OR submit_reason IN ('manual','timeout')),
  report_json TEXT CHECK(report_json IS NULL OR json_valid(report_json)), created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000), version INTEGER NOT NULL DEFAULT 1, UNIQUE(space_id, id)
);
CREATE TABLE quiz_items (
  id TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces(id), quiz_id TEXT NOT NULL, question_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK(position >= 0), source_kind TEXT NOT NULL CHECK(source_kind IN ('bank','ai_variant')),
  ai_generated INTEGER NOT NULL DEFAULT 0 CHECK(ai_generated IN (0,1)), parent_question_id TEXT,
  points REAL NOT NULL DEFAULT 1 CHECK(points > 0), question_snapshot_json TEXT NOT NULL CHECK(json_valid(question_snapshot_json)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000), UNIQUE(space_id, quiz_id, id), UNIQUE(space_id, quiz_id, position),
  UNIQUE(space_id, quiz_id, question_id), FOREIGN KEY(space_id, quiz_id) REFERENCES quizzes(space_id, id) ON DELETE CASCADE,
  FOREIGN KEY(space_id, question_id) REFERENCES questions(space_id, id),
  FOREIGN KEY(space_id, parent_question_id) REFERENCES questions(space_id, id),
  CHECK(source_kind = 'bank' OR (ai_generated = 1 AND parent_question_id IS NOT NULL))
);
CREATE TABLE attempts (
  id TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces(id), question_id TEXT NOT NULL, question_version INTEGER NOT NULL,
  context_kind TEXT NOT NULL CHECK(context_kind IN ('practice','quiz','review','redo')), context_json TEXT NOT NULL CHECK(json_valid(context_json)),
  answer_json TEXT NOT NULL CHECK(json_valid(answer_json)), grading_snapshot_json TEXT NOT NULL CHECK(json_valid(grading_snapshot_json)),
  is_correct INTEGER NOT NULL CHECK(is_correct IN (0,1)), score REAL NOT NULL CHECK(score >= 0 AND score <= 1),
  confidence REAL CHECK(confidence IS NULL OR (confidence >= 1 AND confidence <= 5)),
  hints_used INTEGER NOT NULL DEFAULT 0 CHECK(hints_used >= 0), duration_ms INTEGER NOT NULL DEFAULT 0 CHECK(duration_ms >= 0),
  graded_by TEXT NOT NULL CHECK(graded_by IN ('code','ai','manual')), accepted INTEGER NOT NULL DEFAULT 1 CHECK(accepted IN (0,1)),
  grading_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(grading_json)), images_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(images_json)),
  client_token TEXT, quiz_id TEXT, quiz_item_id TEXT, answered_at INTEGER NOT NULL, graded_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000), UNIQUE(space_id, id), UNIQUE(space_id, client_token),
  CHECK((quiz_id IS NULL) = (quiz_item_id IS NULL)),
  CHECK((context_kind = 'quiz' AND quiz_id IS NOT NULL) OR (context_kind <> 'quiz' AND quiz_id IS NULL)),
  FOREIGN KEY(space_id, question_id) REFERENCES questions(space_id, id),
  FOREIGN KEY(space_id, quiz_id, quiz_item_id) REFERENCES quiz_items(space_id, quiz_id, id)
);
CREATE TABLE attempt_error_tags (
  space_id TEXT NOT NULL REFERENCES spaces(id), attempt_id TEXT NOT NULL, tag_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('manual','ai','rule')), confidence REAL CHECK(confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000), PRIMARY KEY(attempt_id, tag_id),
  FOREIGN KEY(space_id, attempt_id) REFERENCES attempts(space_id, id) ON DELETE CASCADE,
  FOREIGN KEY(space_id, tag_id) REFERENCES error_tags(space_id, id)
);
CREATE TABLE quiz_answers (
  id TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces(id), quiz_id TEXT NOT NULL, quiz_item_id TEXT NOT NULL,
  answer_json TEXT NOT NULL DEFAULT 'null' CHECK(json_valid(answer_json)), revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  saved_at INTEGER NOT NULL, submitted_at INTEGER, attempt_id TEXT, UNIQUE(space_id, quiz_item_id), UNIQUE(space_id, attempt_id),
  FOREIGN KEY(space_id, quiz_id, quiz_item_id) REFERENCES quiz_items(space_id, quiz_id, id) ON DELETE CASCADE,
  FOREIGN KEY(space_id, attempt_id) REFERENCES attempts(space_id, id)
);
CREATE TABLE mastery_evidence (
  id TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces(id), node_id TEXT NOT NULL, attempt_id TEXT,
  source TEXT NOT NULL CHECK(source IN ('attempt','manual')), weight REAL NOT NULL CHECK(weight > 0 AND weight <= 5),
  y_eff REAL NOT NULL CHECK(y_eff >= 0 AND y_eff <= 1), observed_at INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '', created_by TEXT,
  algorithm_version INTEGER NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  CHECK((source = 'manual' AND attempt_id IS NULL) OR (source = 'attempt' AND attempt_id IS NOT NULL)),
  CHECK(source <> 'manual' OR created_by IS NOT NULL),
  FOREIGN KEY(space_id, node_id) REFERENCES knowledge_nodes(space_id, id),
  FOREIGN KEY(space_id, attempt_id) REFERENCES attempts(space_id, id)
);
CREATE TABLE mastery (
  space_id TEXT NOT NULL REFERENCES spaces(id), node_id TEXT NOT NULL, algorithm_version INTEGER NOT NULL,
  score REAL NOT NULL CHECK(score >= 0 AND score <= 100), confidence REAL NOT NULL CHECK(confidence >= 0 AND confidence <= 100),
  alpha REAL NOT NULL CHECK(alpha > 0), beta REAL NOT NULL CHECK(beta > 0), evidence_count INTEGER NOT NULL CHECK(evidence_count >= 0),
  effective_n REAL NOT NULL CHECK(effective_n >= 0), unresolved_wrong INTEGER NOT NULL CHECK(unresolved_wrong >= 0),
  mastered INTEGER NOT NULL CHECK(mastered IN (0,1)), color TEXT NOT NULL CHECK(color IN ('red','orange','yellowgreen','green')),
  computed_at INTEGER NOT NULL, PRIMARY KEY(space_id, node_id),
  FOREIGN KEY(space_id, node_id) REFERENCES knowledge_nodes(space_id, id) ON DELETE CASCADE
);
CREATE TABLE audit_log (
  id TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces(id), actor_type TEXT NOT NULL CHECK(actor_type IN ('user','ai','system')),
  actor_id TEXT NOT NULL, action TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL,
  before_json TEXT CHECK(before_json IS NULL OR json_valid(before_json)), after_json TEXT CHECK(after_json IS NULL OR json_valid(after_json)),
  diff_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(diff_json)), ai_job_id TEXT, import_batch_id TEXT, reverts_audit_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000), UNIQUE(space_id, id),
  FOREIGN KEY(space_id, ai_job_id) REFERENCES ai_jobs(space_id, id),
  FOREIGN KEY(space_id, import_batch_id) REFERENCES import_batches(space_id, id),
  FOREIGN KEY(space_id, reverts_audit_id) REFERENCES audit_log(space_id, id),
  CHECK(actor_type <> 'ai' OR ai_job_id IS NOT NULL)
);

CREATE INDEX idx_spaces_workspace ON spaces(workspace_id, archived_at);
CREATE INDEX idx_error_tags_space ON error_tags(space_id, tag_key);
CREATE INDEX idx_ai_jobs_queue ON ai_jobs(space_id, status, created_at);
CREATE INDEX idx_import_items_fp ON import_items(space_id, fingerprint);
CREATE INDEX idx_knodes_tree ON knowledge_nodes(space_id, parent_id, sort);
CREATE INDEX idx_knodes_eligible ON knowledge_nodes(space_id, status, archived_at);
CREATE INDEX idx_kedge_from ON knowledge_edges(space_id, from_node_id, relation);
CREATE INDEX idx_kedge_to ON knowledge_edges(space_id, to_node_id, relation);
CREATE INDEX idx_questions_pick ON questions(space_id, status, auto_gradable, subject);
CREATE INDEX idx_questions_parent ON questions(space_id, parent_question_id);
CREATE INDEX idx_qnodes_node ON question_nodes(space_id, node_id);
CREATE INDEX idx_qsrc_question ON question_sources(space_id, question_id);
CREATE INDEX idx_qsrc_session ON question_sources(space_id, session_id, turn_seq, event_seq);
CREATE INDEX idx_qsrc_quiz ON question_sources(space_id, quiz_id);
CREATE INDEX idx_quizzes_due ON quizzes(space_id, status, deadline_at);
CREATE INDEX idx_quiz_answers_quiz ON quiz_answers(space_id, quiz_id);
CREATE INDEX idx_attempts_question ON attempts(space_id, question_id, answered_at);
CREATE INDEX idx_attempts_quiz ON attempts(space_id, quiz_id);
CREATE UNIQUE INDEX uq_attempt_quiz_item ON attempts(space_id, quiz_item_id) WHERE quiz_item_id IS NOT NULL;
CREATE INDEX idx_attempt_tags_tag ON attempt_error_tags(space_id, tag_id);
CREATE UNIQUE INDEX uq_evidence_attempt_node ON mastery_evidence(space_id, node_id, attempt_id) WHERE attempt_id IS NOT NULL;
CREATE INDEX idx_evidence_node_time ON mastery_evidence(space_id, node_id, observed_at);
CREATE INDEX idx_evidence_attempt ON mastery_evidence(space_id, attempt_id);
CREATE INDEX idx_audit_entity ON audit_log(space_id, entity_type, entity_id, created_at);
CREATE INDEX idx_audit_batch ON audit_log(space_id, import_batch_id);
CREATE INDEX idx_audit_job ON audit_log(space_id, ai_job_id);

CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_log BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;
CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_log BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

CREATE VIEW v_wrong_book AS
WITH wrongs AS (
  SELECT a.space_id, a.question_id, MAX(a.answered_at) AS last_wrong_at
  FROM attempts a JOIN questions q ON q.space_id = a.space_id AND q.id = a.question_id
  WHERE a.accepted = 1 AND a.is_correct = 0 AND q.status <> 'archived'
  GROUP BY a.space_id, a.question_id
),
flags AS (
  SELECT w.space_id, w.question_id, w.last_wrong_at,
    EXISTS (SELECT 1 FROM attempts r
      WHERE r.space_id = w.space_id AND r.question_id = w.question_id AND r.accepted = 1
        AND r.is_correct = 1 AND r.score >= 1 AND r.context_kind = 'redo'
        AND r.answered_at >= w.last_wrong_at + 28800000) OR
    EXISTS (SELECT 1 FROM attempts v JOIN questions cq ON cq.space_id = v.space_id AND cq.id = v.question_id
      WHERE v.space_id = w.space_id AND cq.parent_question_id = w.question_id AND v.accepted = 1
        AND v.is_correct = 1 AND v.score >= 1 AND v.answered_at > w.last_wrong_at) AS cleared
  FROM wrongs w
)
SELECT space_id, question_id, last_wrong_at, cleared,
       CASE cleared WHEN 1 THEN 'mastered' ELSE 'unresolved' END AS state
FROM flags;
```

**方向约定**：`prerequisite(from→to)` 表示 from 是先修；`contains(from→to)` 表示 from 包含 to；`applies(from→to)` 表示 from 的方法适用于 to；`related/contrast` 语义无向，服务层写入前按节点 id 排序成规范方向。`parent_id` 是展示/归属树；`contains` 边用于跨树语义关联，不自动等同于父子树。`prerequisite` 与 `contains` 的环由服务在事务内拒绝。`question_sources` 中 `conversation` 只存 `session_id/turn_id/turn_seq/event_seq` 指针；`file_page` 存文件路径和页码；`quiz` 存 `quiz_id`；`ai_parent` 存 `parent_question_id`。DSH 会话原文不复制进本库。

**附知识点合并方案（推荐）**：不建第二张附件表，也不在节点 JSON 里塞 `attachments`；`concept/skill` 与 `mistake/technique/formula/pitfall/example/link/other` 统一存 `knowledge_nodes`。附类节点强制 `parent_id` 非空，作为父节点下带 `kind` 的子节点，由 `sort` 排序，UI 在父节点下分组渲染；它们与主节点一样可挂题、连边，但同样必须 `status='confirmed'` 才参与组卷考点和掌握度。这样只维护一棵树，删除/归档/重建掌握度只有一套规则。

## 2. 核心 TypeScript 类型与载荷示例

```ts
export type Id = string; export type Millis = number;
export type ImageRef = { kind: 'dsh_artifact' | 'local' | 'url'; ref: string; alt?: string; sha256?: string };
export type ContentBlock = { type: 'markdown'; markdown: string } | { type: 'latex'; latex: string; display?: boolean } | { type: 'image'; image: ImageRef };
export type QuestionContent = { version: 1; stem: ContentBlock[]; assets?: ImageRef[] };
export type Option = { id: string; content: ContentBlock[] };
export type QuestionType = 'single' | 'multiple' | 'true_false' | 'fill' | 'numeric' | 'short' | 'essay' | 'calculation';
export type AnswerValue = { selectedOptionIds?: string[]; bool?: boolean; blanks?: Record<string, string>; number?: number; text?: string };
export type AnswerSpec =
  | { kind: 'single'; correctOptionIds: string[] }
  | { kind: 'multiple'; correctOptionIds: string[]; scoring: 'exact' | 'partial'; partialCredit?: number }
  | { kind: 'true_false'; correct: boolean }
  | { kind: 'fill'; blanks: { id: string; accepted: string[]; normalize?: { trim?: boolean; ignoreCase?: boolean; nfkc?: boolean } }[] }
  | { kind: 'numeric'; value: number; tolerance: { abs?: number; rel?: number }; unit?: string }
  | { kind: 'rubric'; referenceAnswer: ContentBlock[]; criteria: { id: string; description: string; points: number }[]; passScore: number };
export type SourceRef =
  | { kind: 'conversation'; sessionId: string; turnId?: string; turnSeq: number; eventSeq: number; note?: string }
  | { kind: 'file_page'; filePath: string; page: number; note?: string }
  | { kind: 'quiz'; quizId: Id; quizItemId?: Id; note?: string }
  | { kind: 'ai_parent'; parentQuestionId: Id; aiJobId?: Id }
  | { kind: 'import'; importBatchId: Id; importItemId: Id; locator?: Record<string, unknown> }
  | { kind: 'manual'; note?: string };
export type Question = {
  id: Id; spaceId: Id; type: QuestionType; content: QuestionContent; options: Option[]; answerSpec: AnswerSpec;
  explanationMd: string; quality: { aiConfidence?: number; warnings?: string[] }; subject: string; tags: string[];
  difficulty: number; parentQuestionId: Id | null; aiGenerated: boolean; autoGradable: boolean; fingerprint: string;
  status: 'active' | 'archived' | 'needs_review'; version: number; createdAt: Millis; updatedAt: Millis; provenance: SourceRef[];
};
export type AttemptInput = {
  questionId: Id; context: { kind: 'practice' | 'quiz' | 'review' | 'redo'; quizId?: Id; quizItemId?: Id; parentAttemptId?: Id; note?: string };
  answer: AnswerValue; confidence?: 1 | 2 | 3 | 4 | 5; hintsUsed?: number; durationMs: number; images?: ImageRef[]; errorTagIds?: Id[]; clientToken?: Id;
};
export type Attempt = {
  id: Id; spaceId: Id; questionId: Id; questionVersion: number; context: AttemptInput['context']; answer: AnswerValue;
  isCorrect: boolean; score: number; confidence: number | null; hintsUsed: number; durationMs: number; gradedBy: 'code' | 'ai' | 'manual';
  accepted: boolean; grading: { feedbackMd?: string; graderConfidence?: number; reviewRequired?: boolean; rubricScores?: Record<string, number> };
  errorTagIds: Id[]; images: ImageRef[]; quizId?: Id; quizItemId?: Id; answeredAt: Millis; gradedAt: Millis;
};
export type QuizMode = 'basic' | 'smart'; export type QuizStatus = 'draft' | 'active' | 'submitted' | 'graded';
export type QuizConfig = {
  subjects: string[]; count: number; timeLimitSec: number | null; nodeIds: Id[];
  wrongFirst: { enabled: boolean; ratio: number }; seed: number; smart?: { variantCount: number };
};
export type Quiz = {
  id: Id; spaceId: Id; title: string; mode: QuizMode; config: QuizConfig; status: QuizStatus; startedAt: Millis | null;
  deadlineAt: Millis | null; lastActivityAt: Millis | null; submittedAt: Millis | null; gradedAt: Millis | null; submitReason: 'manual' | 'timeout' | null; version: number; createdAt: Millis;
};
export type QuizPublicItem = {
  quizItemId: Id; questionId: Id; position: number; points: number; sourceKind: 'bank' | 'ai_variant'; aiGenerated: boolean;
  parentQuestionId: Id | null; content: QuestionContent; options: Option[]; // 学生端投影：没有 answerSpec / explanationMd / quality
};
export type QuizForStudent = { quiz: Quiz; items: QuizPublicItem[]; answers: { quizItemId: Id; answer: AnswerValue | null; revision: number }[]; remainingMs: number | null };
export type KnowledgeNodeKind = 'concept' | 'skill' | 'mistake' | 'technique' | 'formula' | 'pitfall' | 'example' | 'link' | 'other';
export type KnowledgeNode = {
  id: Id; spaceId: Id; kind: KnowledgeNodeKind; parentId: Id | null; contentMarkdown: string; source: SourceRef[];
  aiGenerated: boolean; status: 'pending' | 'confirmed'; sort: number; archivedAt: Millis | null; version: number;
};
export type KnowledgeEdge = {
  id: Id; spaceId: Id; fromNodeId: Id; toNodeId: Id; relation: 'prerequisite' | 'contains' | 'related' | 'contrast' | 'applies';
  weight: number; confidence: number; version: number;
};
export type MasteryColor = 'red' | 'orange' | 'yellowgreen' | 'green';
export type MasteryView = {
  spaceId: Id; nodeId: Id; score: number; confidence: number; alpha: number; beta: number; evidenceCount: number; effectiveN: number;
  unresolvedWrong: number; color: MasteryColor; mastered: boolean; algorithmVersion: number; computedAt: Millis;
};
export type QuizReport = {
  quizId: Id; status: 'submitted' | 'graded'; generatedAt: Millis;
  timing: { startedAt: Millis; deadlineAt: Millis | null; submittedAt: Millis; gradedAt: Millis | null; submitReason: 'manual' | 'timeout' };
  totals: { itemCount: number; answeredCount: number; correctCount: number; provisionalCount: number; earnedPoints: number; possiblePoints: number; scorePct: number; accuracyPct: number };
  bySubject: { subject: string; attempts: number; correct: number; avgScore: number }[];
  items: { position: number; quizItemId: Id; questionId: Id; sourceKind: 'bank' | 'ai_variant'; parentQuestionId: Id | null; aiGenerated: boolean;
    answer: AnswerValue | null; isCorrect: boolean | null; score: number | null; points: number; provisional: boolean; feedbackMd?: string }[];
  errorTags: { tagKey: string; label: string; count: number }[];
  mastery: { nodeId: Id; score: number; color: MasteryColor; evidenceCount: number }[];
};
export type LearningReport = {
  from: Millis; to: Millis; timeZone: string;
  totals: { attempts: number; correct: number; accuracyPct: number; durationMs: number; quizzes: number };
  byDay: { day: string; attempts: number; correct: number; durationMs: number }[];
  bySubject: { subject: string; attempts: number; correct: number; avgScore: number }[];
  errorTags: { tagKey: string; label: string; count: number }[];
  masteryDist: Record<MasteryColor, number>; wrongBook: { unresolved: number; mastered: number }; dueReview: number;
};
export type ReviewItem = { questionId: Id; dueAt: Millis; priority: number; masteryScore: number; lastScore: number; lastAttemptAt: Millis; unresolvedWrong: boolean };
export type ReviewQueue = { generatedAt: Millis; items: ReviewItem[] };
```

```ts
const content: QuestionContent = { version: 1, stem: [
  { type: 'markdown', markdown: '光合作用发生在哪一结构？' },
  { type: 'image', image: { kind: 'dsh_artifact', ref: 'artifact://bio-1', alt: '叶绿体示意图' } }
] };
const fillSpec: AnswerSpec = { kind: 'fill', blanks: [{ id: 'b1', accepted: ['叶绿体', '叶绿体基质'], normalize: { trim: true, ignoreCase: true, nfkc: true } }] };
const questionDraft = { type: 'fill', content, options: [], answerSpec: fillSpec } satisfies Pick<Question, 'type' | 'content' | 'options' | 'answerSpec'>;
const attemptInput: AttemptInput = { questionId: 'q-fill', context: { kind: 'quiz', quizId: 'qz-1', quizItemId: 'qi-1' },
  answer: { blanks: { b1: '叶绿体' } }, confidence: 4, hintsUsed: 1, durationMs: 42000, clientToken: 'c-001' };
const quizConfig: QuizConfig = { subjects: ['生物'], count: 10, timeLimitSec: 600, nodeIds: ['kn-photo'],
  wrongFirst: { enabled: true, ratio: 0.3 }, seed: 20261226, smart: { variantCount: 2 } };
const graph = {
  nodes: [{ id: 'kn-photo', spaceId: 'sp-1', kind: 'concept', parentId: null, contentMarkdown: '光合作用',
    source: [{ kind: 'file_page', filePath: 'biology.pdf', page: 12 }], aiGenerated: false, status: 'confirmed', sort: 1, archivedAt: null, version: 1 }],
  edges: [{ id: 'ke-1', spaceId: 'sp-1', fromNodeId: 'kn-atp', toNodeId: 'kn-photo', relation: 'prerequisite', weight: 0.8, confidence: 0.9, version: 1 }]
} satisfies { nodes: KnowledgeNode[]; edges: KnowledgeEdge[] };
const reportExample: QuizReport = { quizId: 'qz-1', status: 'graded', generatedAt: 1798200000000,
  timing: { startedAt: 1798199400000, deadlineAt: 1798200000000, submittedAt: 1798199700000, gradedAt: 1798199701000, submitReason: 'manual' },
  totals: { itemCount: 1, answeredCount: 1, correctCount: 1, provisionalCount: 0, earnedPoints: 1, possiblePoints: 1, scorePct: 100, accuracyPct: 100 },
  bySubject: [{ subject: '生物', attempts: 1, correct: 1, avgScore: 1 }],
  items: [{ position: 0, quizItemId: 'qi-1', questionId: 'q-fill', sourceKind: 'bank', parentQuestionId: null, aiGenerated: false,
    answer: { blanks: { b1: '叶绿体' } }, isCorrect: true, score: 1, points: 1, provisional: false }],
  errorTags: [], mastery: [{ nodeId: 'kn-photo', score: 71.4, color: 'yellowgreen', evidenceCount: 3 }] };
```

## 3. 掌握度、已攻克与复习队列

**参数（`algorithmVersion=1`）**：`PRIOR_ALPHA=2`、`PRIOR_BETA=2`（先验均值 0.5、先验强度 4、即样本量向 50% 收缩）；`HALF_LIFE_DAYS=60`；人工证据 `MANUAL_WEIGHT=2`、`MANUAL_HALF_LIFE_DAYS=180`；`AI_ACCEPT_MIN_CONFIDENCE=0.75`；`REDO_DELAY_MS=8h`；高掌握门槛 `GREEN_MIN_EVIDENCE=4`、`GREEN_MIN_EFFECTIVE_N=3.0`；颜色切点 `40/60/80`。难度 `d∈[0,1]`，越大越难，默认 0.5。

**证据生成**（仅对 `accepted=1` 且未归档题目、已确认未归档节点、`question_nodes.weight>0` 的题目-节点关联）：  
`dFactor = isCorrect ? 0.75+0.50*d : 1.25-0.50*d`；`cFactor = confidence==null ? 1 : 0.5+0.5*(confidence/5)`（1–5 分）；`hFactor = 1/(1+0.20*min(hintsUsed,5))`；`yEff = isCorrect ? score*hFactor : 0`；`weight = linkWeight*dFactor*cFactor`。`observedAt` 取 Attempt 的 `answered_at`，不取改判时间/入库时间。人工证据：`source='manual'`、`weight=2`、`yEff=1|0`、`observedAt=now`，只能落在已确认且未归档节点上。

**后验与颜色**：对每条证据 `w_i = baseWeight_i * 0.5^(ageDays_i / halfLifeDays)`（人工用 180 天，其余 60 天；`ageDays=max(0,now-observedAt)/86400000`）；`α=2+Σw_i*y_i`，`β=2+Σw_i*(1-y_i)`，`nEff=Σw_i`，`score=round(100*α/(α+β),1)`，`confidence=round(100*nEff/(nEff+4),1)`，`evidenceCount=证据行数`。等价于 `(4*0.5 + Σw_i*y_i)/(4+Σw_i)` 的 Beta 收缩。

```ts
const DAY = 86_400_000, HOUR = 3_600_000;
function evidenceOfAttempt(a: AttemptRow, linkWeight: number, snap: GradingSnapshot) {
  const d = snap.difficulty, f = a.isCorrect ? 0.75 + 0.5 * d : 1.25 - 0.5 * d;
  const c = a.confidence == null ? 1 : 0.5 + 0.5 * (a.confidence / 5), h = 1 / (1 + 0.20 * Math.min(a.hintsUsed, 5));
  return { weight: linkWeight * f * c, yEff: a.isCorrect ? a.score * h : 0 };
}
function colorOf(score: number, evidenceCount: number, nEff: number, unresolvedWrong: number) {
  let color: MasteryColor = score < 40 ? 'red' : score < 60 ? 'orange' : score < 80 ? 'yellowgreen' : 'green';
  if (unresolvedWrong > 0) color = 'red';
  if (color === 'green' && (evidenceCount < 4 || nEff < 3.0)) color = 'yellowgreen';
  return { color, mastered: color === 'green' && unresolvedWrong === 0 };
}
function recomputeNode(nodeId: Id, now = clock.now()): MasteryView | null {
  const n = mustNode(spaceId, nodeId); if (n.status !== 'confirmed' || n.archivedAt != null) { clearDerivedMastery(spaceId, nodeId); return null; }
  let alpha = 2, beta = 2, nEff = 0, count = 0;
  for (const e of evidenceRows(spaceId, nodeId)) {                    // attempt 证据 + 人工证据，均为 current version
    const hl = (e.source === 'manual' ? 180 : 60) * DAY;
    const w = e.weight * 0.5 ** (Math.max(0, now - e.observedAt) / hl);
    alpha += w * e.yEff; beta += w * (1 - e.yEff); nEff += w; count++;
  }
  const score = Math.round((100 * alpha / (alpha + beta)) * 10) / 10;
  const confidence = Math.round((100 * nEff / (nEff + 4)) * 10) / 10;
  const unresolvedWrong = countUnresolvedWrong(spaceId, nodeId);       // 下方查询，非 0 则强制 red
  const { color, mastered } = colorOf(score, count, nEff, unresolvedWrong);
  return upsertMastery({ spaceId, nodeId, algorithmVersion: 1, score, confidence, alpha, beta, evidenceCount: count,
    effectiveN: nEff, unresolvedWrong, color, mastered, computedAt: now });
}
// countUnresolvedWrong：JOIN v_wrong_book wb 与 question_nodes qn；wb.cleared=0、qn.node_id=nodeId，COUNT(DISTINCT wb.question_id)。
// materializeAttempt(a, now)（与 Attempt 写入/改判同一 BEGIN IMMEDIATE）：先 DELETE 该 attempt 的旧证据；
// 若 a.accepted=0 或题目 archived，则重算受影响节点并返回；否则对每个 confirmed+未归档节点 INSERT 证据（唯一部分索引防重），再重算节点。
// 改 question_nodes、节点 confirm/restore/archive、题目 archive/restore、人工证据增删都走 rebuildNodeEvidence(nodeId)：
// 删除该节点 attempt 类证据，遍历题目当前关联的 accepted Attempt 重新 INSERT，再重算；人工证据不动。
```

- **未确认 AI 节点**：`recomputeNode`、组卷、`question_nodes` 选节点、`prerequisite` 遍历都要带 `status='confirmed' AND archived_at IS NULL`。AI 生成的节点先 `pending`；确认时执行 `rebuildNodeEvidence`，已有 Attempt 会补记为证据；待确认期间绝不写 `mastery_evidence/mastery`。
- **已攻克（错题派生）**：`v_wrong_book` 先取每个未归档题最后一条 accepted 错误 Attempt 的时间 `lastWrongAt`，存在下列任一 accepted、全对（`is_correct=1 AND score>=1`）且晚于它的 Attempt 即 `cleared=1`：① 同题的 `context_kind='redo'` 且 `answered_at >= lastWrongAt + 8h`；② 任一子变式题（`questions.parent_question_id = 原题`）的作答；否则 `unresolved`。**可逆**：新错误 Attempt 把 `lastWrongAt` 推进后，旧的成功不再满足“晚于它”；改判/撤销审计同样重算视图。错题清理由掌握度分数之外单独判定，`cleared=0` 会把所有关联已确认节点强制标红；**已攻克不等于高掌握**，绿色仍需证据门槛。
- **自动颜色**：先按 `score` 分档：`<40 red`、`[40,60) orange`、`[60,80) yellowgreen`、`>=80 green`；有未清错题→`red`；本应 `green` 但 `evidenceCount<4` 或 `nEff<3.0`→降为 `yellowgreen`。`mastered` 仅在最终 `color==='green'` 且无未清错题时为 true。无证据时 `score=50, confidence=0, evidenceCount=0, nEff=0, color='orange', mastered=false`。
- **缓存与重算**：读 `mastery` 时若 `algorithm_version` 变化、缓存缺失或 `now-computed_at > 24h`（TTL），惰性 `recomputeNode`；每日/定时任务也可全量刷新，写操作同步重算受影响节点。算法升版时保留人工证据并重打版本，全部 attempt 类证据从 `attempts + question_nodes + grading_snapshot_json` 重建。人工证据还可由 `mastery.addManualEvidence` 添加，`removeManualEvidence` 删除（均审计）；它不会清除错题标记。
- **整卷准确率回写**：不回写“整卷 accuracy”为额外证据（会重复计权）。交卷时每个已答题生成一条 `Attempt`（`context_kind='quiz'`，带 `quiz_id/quiz_item_id`），用它的 `is_correct/score` 逐题生成节点证据；未作答不建 Attempt。`accuracyPct=correctCount/itemCount*100`（未作答计错），`scorePct=earnedPoints/possiblePoints*100`；报告中的 `provisionalCount` 单列。低置信 AI 的 `accepted=0` 不产生证据，人工确认/改判后补建。
- **今日/到期复习（派生，不新增调度表）**：间隔表 `REVIEW_INTERVALS_DAYS=[0,1,3,7,14,30,60]`。对至少有 1 条 accepted Attempt 的题按 `answered_at DESC`：最新不满足 `is_correct=1 && score>=1` 则 `streak=0`，否则从新到旧数连续满足该条件的条数为 `streak`（上限 6）；`dueAt=最新.answered_at+INTERVAL[streak]*DAY`。`mastery` 取该题关联 confirmed 节点的加权平均分（无关联取 50）；`overdueDays=max(0,now-dueAt)/DAY`；`wrong=该题在 v_wrong_book 为 unresolved`；`priority=45*(100-mastery)/100 + 25*min(overdueDays,14)/14 + 20*(1-最新.score) + 10*(wrong?1:0)`。返回 `dueAt <= 当地今日结束` 的题目按 priority 降序、dueAt 升序、`limit` 截断；`review.due` 用 `dueAt<=now`。当地日期按 `settings['review.timeZone']`（默认 `Asia/Shanghai`）在服务端换算成 UTC 毫秒边界。该规则完全由 Attempt 推导，改判/恢复会自动改变到期日。

## 4. API 清单与聚合查询

所有 RPC 由同一个按学习区绑定的 `LearnService` 实现；**host UI 与 `learn_*` 工具只做参数映射和展示，不各自写 SQL**。除 `learn.space.list/create` 外输入都带 `spaceId`（表中省略）；服务从绑定空间构造查询，并校验嵌套的 `questionId/quizId/nodeId` 均属于同一空间。写接口统一返回 `auditId`（表中省略），工具可用 `learn_space / learn_question / learn_quiz / learn_attempt / learn_knowledge / learn_review / learn_report / learn_import / learn_job` 暴露同一批方法。

| 域 | RPC 方法（参数 → 返回/副作用） |
|---|---|
| 学习区/设置 | `learn.space.list({workspaceId?,includeArchived?})→Space[]`；`learn.space.create({name,subjectTags,color,workspaceId})→Space`；`learn.space.update({patch,version})→Space`；`learn.space.archive({version})→Space`；`learn.settings.get({key})`、`learn.settings.set({key,value})`、`learn.settings.list()`、`learn.settings.reset({key})`（set/reset 写审计） |
| 题目 | `learn.question.list({status?,subject?,nodeId?,tag?,cursor?,limit?})→Page<QuestionSummary>`；`learn.question.get({id})→Question`；`learn.question.create({draft,provenance?})→Question`；`learn.question.update({id,patch,version})→Question`；`learn.question.linkNodes({id,links:[{nodeId,weight}],version})→{question,affectedNodeIds}`；`learn.question.confirm({id,version})→Question`；`learn.question.archive({id,version})→Question`；`learn.question.restore({id,version})→Question` |
| 作答/错题 | `learn.attempt.create(AttemptInput)→{attempt,provisional,mastery:MasteryView[]}`（仅 practice/review/redo；quiz 必须走交卷）；`learn.attempt.regrade({attemptId?,quizId?,quizItemId?,score,feedbackMd?,errorTagIds?})→{attempt,mastery}`（已有 attemptId 改判，或给无 Attempt 的待判/失败 quizItem 人工补判）；`learn.wrongBook.list({state?,subject?,nodeId?,limit?})→WrongBookRow[]` |
| 错因标签 | `learn.errorTag.list()→ErrorTag[]`；`learn.errorTag.upsert({tagKey,label,description?})→ErrorTag`（按 `space_id + tag_key` 唯一） |
| 掌握度 | `learn.mastery.get({nodeIds?,force?})→MasteryView[]`；`learn.mastery.recompute({nodeIds?,algorithmVersion?})→{nodeCount,evidenceCount}`；`learn.mastery.addManualEvidence({nodeId,mastered,note})→MasteryView`；`learn.mastery.removeManualEvidence({evidenceId})→MasteryView` |
| 测验管理 | `learn.quiz.list({status?})→QuizSummary[]`；`learn.quiz.create({title,mode,config})→{quiz,items,jobs:AIJob[]}`（smart 变式由 AIJob 异步生成，成功后写入草稿）；`learn.quiz.get({quizId})→QuizDetail`；`learn.quiz.start({quizId,version})→QuizForStudent`（校验无待生成 job、重取并冻结快照、服务端计时）；`learn.quiz.deleteDraft({quizId,version})→{deleted:true}`；`learn.quiz.sweepExpired({now?})→{submittedQuizIds}`（内部定时/启动扫描，所有 quiz 读接口也会惰性调用）；`learn.quiz.retryGrading({quizId})→AIJob` |
| 答题 | `learn.quiz.resume({quizId})→QuizForStudent`（过期先自动交卷并返回过期结果）；`learn.quiz.saveAnswer({quizId,quizItemId,answer,expectedRevision})→{revision,savedAt}`；`learn.quiz.submit({quizId,answers?})→QuizReport`；`learn.quiz.report({quizId})→QuizReport`（submitted 阶段 `pending` 项带空结果） |
| 知识树 | `learn.knowledge.tree({includePending?,rootId?,asOf?})→{nodes,edges}`；`learn.knowledge.node.create({kind,parentId?,contentMarkdown,source,aiGenerated?,status?,sort?})→KnowledgeNode`；`learn.knowledge.node.update({id,patch,version})→KnowledgeNode`；`learn.knowledge.node.confirm({id,version})→KnowledgeNode`；`learn.knowledge.node.archive({id,version})→KnowledgeNode`；`learn.knowledge.node.restore({id,version})→KnowledgeNode`；`learn.knowledge.node.reject({id})→{deleted:true}`（仅 pending 且无子节点/题目关联/证据）；`learn.knowledge.edge.create({fromNodeId,toNodeId,relation,weight,confidence})→KnowledgeEdge`；`learn.knowledge.edge.update({id,patch,version})`；`learn.knowledge.edge.delete({id,version})` |
| AI | `learn.ai.generateQuestions({source?,nodeIds?,count,prompt?})→AIJob`；`learn.ai.extractKnowledge({source,prompt?})→AIJob`；`learn.job.list({kind?,status?,limit?})→AIJob[]`；`learn.job.get({jobId})→AIJob`；`learn.job.retry({jobId})→AIJob`（仅 failed/cancelled，新建 job） |
| 导入 | `learn.import.create({sourceKind,sourceRef,contentSha256?,locator?})→{batch,job}`；`learn.import.get({batchId})→{batch,items}`；`learn.import.confirm({batchId,itemIds?})→{batch,created,merged,skipped,auditIds}`；`learn.import.undo({batchId})→{batch,removed,conflicts}`（conflicts 非空则整批不改） |
| 复习/报告/审计 | `learn.review.today({timeZone?,limit?})→ReviewQueue`；`learn.review.due({at?,limit?})→ReviewQueue`；`learn.report.overview({from,to,subject?,timeZone?})→LearningReport`；`learn.audit.list({entityType?,entityId?,batchId?,jobId?,cursor?,limit?})→Page<AuditEntry>` |

**学习报告聚合查询**（`from/to` 为毫秒；按科目/错因是 SQL，按日与掌握度分布用同一 `space_id` 的 `date` 桶在服务层按 `timeZone` 汇总；报告不读取跨区数据）：

```sql
SELECT q.subject, COUNT(*) AS attempts, SUM(a.is_correct) AS correct,
       ROUND(AVG(a.score), 3) AS avgScore, SUM(a.duration_ms) AS durationMs
FROM attempts a JOIN questions q ON q.space_id = a.space_id AND q.id = a.question_id
WHERE a.space_id = ? AND a.accepted = 1 AND a.answered_at >= ? AND a.answered_at < ?
GROUP BY q.subject;

SELECT t.tag_key, t.label, COUNT(*) AS n
FROM attempt_error_tags et
JOIN error_tags t ON t.space_id = et.space_id AND t.id = et.tag_id
JOIN attempts a ON a.space_id = et.space_id AND a.id = et.attempt_id
WHERE et.space_id = ? AND a.accepted = 1 AND a.answered_at >= ? AND a.answered_at < ?
  AND (et.source <> 'ai' OR et.confidence >= 0.7)
GROUP BY t.id ORDER BY n DESC LIMIT 10;
```

`quizzes.report_json` 是 `QuizReport` 的缓存；交卷、AI 判分完成、改判、变式补入时重算并在同一事务写入。`LearningReport` 的 `masteryDist` 取自 `mastery`（必要时先刷新 TTL），`wrongBook` 取自 `v_wrong_book`，`dueReview` 用第 3 节公式，`quizzes` 只计已提交测验。

## 5. 关键业务规则与边界

- **组卷/基础模式**：`mode='basic'` 只允许 `source_kind='bank'` 且题目 `status='active' AND auto_gradable=1`，绝不取 `needs_review`、归档题或 AI 变式；基础模式配置若含无效字段直接拒绝。过滤条件：同 space、`subjects`（空数组=不限）、`nodeIds`（非空时题目须关联其中至少一个 confirmed 节点）；先按 `wrongFirst.ratio` 从 `v_wrong_book.cleared=0` 的匹配题中取 `floor(count*ratio)` 道，再从其余池用 `seed` 可复现洗牌补齐；不足返回 `INSUFFICIENT_BANK`。smart 可从 active bank 取全题型，并把最多 `smart.variantCount` 道替换为 AI 变式：变式由父题复制已确认节点关联，写入 `needs_review + ai_generated=1 + parent_question_id`，在当次 quiz 中 `source_kind='ai_variant'`、`aiGenerated=1`、`parentQuestionId` 明示，仅通过结构校验且生成置信度≥0.85 才可入卷；低置信/失败回退 bank 补足，生成中的 job 未结束前 `start` 返回 `QUIZ_NOT_READY`。已确认的变式才可在以后作为 bank 题被其他测验选用。
- **答题/隐藏答案**：`quiz_items.question_snapshot_json` 草稿时先写当前题目快照，`start` 时校验 bank 题仍 active（basic 还要 `auto_gradable=1`），AI 变式允许 `needs_review` 但须校验通过，并重取冻结快照（含题目版本、内容、选项、答案规范、解析、难度），否则返回 `QUIZ_INVALID`；启动后改题、归档题都不影响该卷。`QuizForStudent`、`resume`、`saveAnswer` 只返回 `QuizPublicItem` 字段，不得序列化 `answerSpec/explanationMd/quality`；`quiz_items` 原行只在服务内部读取。`saveAnswer` 只允许 quiz `active` 且 `serverNow < deadlineAt`，用 `expectedRevision` CAS 自增；收到过期请求先 `sweepExpired` 再返回 `QUIZ_EXPIRED`。`resume` 若发现过期先自动交卷。提交后不再接受修改。
- **服务端计时/自动交卷/恢复**：`start` 设 `started_at=now`、`deadline_at=now+config.timeLimitSec*1000`（null=不限时）；时间一律服务器时钟，不信客户端。到期规则：启动时扫描、按最近 deadline 设 `setTimeout`、每个 quiz 读写接口惰性检查；均调用同一 `sweepExpired`。`sweepExpired` 在 `BEGIN IMMEDIATE` 中 CAS `active→submitted`，仅收 `saved_at <= deadline_at` 的已保存 `quiz_answers`；多实例/重复调用读到非 active 直接返回。超时自动交卷 `submitted_at=min(now,deadline_at)=deadline_at`、`submit_reason='timeout'`；客户端在到期后提交的 `answers` 一律忽略。重启后 `active` 卷保留，`last_activity_at` 仅用于展示，未保存的浏览器缓冲不保证找回。手动 `submit` 时若 `now<deadline`，可在同一事务 upsert 随请求提交的最终 `answers`；之后按已存答案生成 Attempt。无时间限制的 active 卷不自动交卷。
- **交卷判分与改判**：客观题（single/multiple/true_false/fill/numeric）在交卷事务内 code 判分，`isCorrect=(score==1)`；主观题（short/essay/calculation，`rubric`）建 `grade_attempts` AIJob，quiz 停在 `submitted`；全部待判主观项都有最终判分（AI 成功或人工改判）后按 `attempts` 汇总置 `graded`，AI job 失败保持 `submitted` 且可 `retryGrading`，或用 `attempt.regrade({quizId,quizItemId,...})` 人工补判。未作答项不建 Attempt、无证据，但计入 `itemCount` 与 0 分。重复 `submit` 由状态 CAS 返回既有报告，不产生第二份 Attempt；`uq_attempt_quiz_item` 兜底。`Attempt.grading_snapshot_json` 保存该次判分快照（type/answerSpec/passScore/difficulty）。**改判**只更新 score/isCorrect(根据快照的 `passScore` 或代码满分规则重算)/graded_by='manual'/accepted=1/feedback/error tags，绝不改 `answered_at` 和快照；然后删该 attempt 旧证据、按当前 confirmed 节点关联补建、重算受影响节点与该卷 `report_json`。题目后续修改不回写旧 Attempt；需要按新答案评分时由人工显式改判。错题 `v_wrong_book` 与 `review.due` 因查询/重算自动更新；审计撤销用补偿记录恢复。
- **AI 低置信/未确认**：AI 题目默认 `needs_review`，确认后才能进入 bank；AI 节点默认 `pending`，`pending` 节点既不显示在学生树、不参与组卷考点/先修推荐，也不产生任何掌握度证据，确认后才用历史 accepted Attempt 回填。AI 判分返回 `graderConfidence < 0.75` 时 Attempt 仍保存但 `accepted=0`、`reviewRequired=true`，不进证据、错题库、复习和学习报告汇总（测验报告保留 provisional 行）；人工确认/改判后置 `accepted=1` 并补证据。AI 错因标签 `confidence<0.7` 只留档不进聚合。AI 写操作一律 `actor_type='ai'`、带 `ai_job_id`、写 diff；网络调用不占 DB 事务，结果在短 `BEGIN IMMEDIATE` 中按 `job.status` CAS 落库；启动把遗留 `running` 标为 `failed`（`{code:'interrupted'}`），由 `retry` 新建 job，不重放未知副作用。AI 变式的节点关联只能复制已确认节点，不能自我确认 AI 节点。
- **fingerprint 去重归一化**：计算对象是 `{type, stem, options, answerSpec}`，**排除** explanation、quality、subject/tags、difficulty、provenance、aiGenerated、parentQuestionId、状态、时间和 ID。文本先 Unicode NFKC、CRLF→LF、逐行去尾空白、连续空行压成 1 行、首尾 trim（代码块保留内容，LaTeX 保留大小写与命令）；选项按展示顺序只取归一化内容（临时选项 id 不参与），single/multiple 的正确答案按选项所在**下标**表示；fill 按空位顺序、同义答案归一化后排序去重（带 normalize 标志）；numeric 用十进制规范串（去尾零、统一符号）并含 tolerance/unit；rubric 取参考答案与 criteria 的归一化文本/分值。对象键按字典序做 canonical JSON 后取 `sha256`，形如 `q1:<hex>`。归一化后相同即同题，即使来源/标签/难度不同。`UNIQUE(space_id,fingerprint)` 包含归档题：导入遇到同指纹复用或只挂新来源，不新建；AI 变式必须与父题及既有题指纹不同，否则丢弃重试。题目编辑导致指纹变化时若撞已有题，返回 `FINGERPRINT_CONFLICT` 与候选，不自动合并。
- **归档/删除**：学习区只能 `archive`（`archived_at` 置位），归档后只读且不能新建 Attempt/Quiz，历史报告仍可按显式归档查询；无 RPC 物理删除。题目归档前若被 `active` 卷引用则 409（草稿卷可先移除）；归档后不进入新组卷/错题库/复习，`rebuildNodeEvidence` 不再计其历史 Attempt，Attempt/QuizItem/来源保留，恢复时重建证据。已确认或已有引用的知识点只能归档（`archived_at`，确认/未确认状态不变），归档时清掉派生证据与缓存，恢复时按历史 Attempt 重建；只有 `pending`、无子节点、无边、无题目关联且无证据的 AI 节点可 `reject` 物理删除。`attempts`、`audit_log` 无删除接口；仅草稿 quiz 可删（级联 items/answers）。导入撤销的删除只走专门 preflight，不绕过上述约束。知识点边可带 version 删除（写审计，不保留孤儿边）；节点归档保留边以便恢复，但不参与学生端查询、组卷和推荐。
- **人工纠正证据**：`mastery.addManualEvidence` 仅对 confirmed 且未归档节点有效，写 `mastery_evidence(source='manual', weight=2, yEff=1|0, observedAt=now, created_by=actor)` 并重算；`removeManualEvidence` 反向删除并重算。它计入证据数/有效样本，但不直接清除错题未清标记，也不能绕过绿色证据门槛；所有增删记审计。人工改判 Attempt 是另一种纠正，作用于对应节点的 Attempt 证据。
- **导入批次/撤销**：`import.create` 仅存来源引用和 locator（原文件/链接不复制进库），解析由 `parse_import` job 生成预览项；`parsing/preview` 阶段不改题目、知识点、来源表。`confirm` 只对 `preview` 的批次执行，一个 `BEGIN IMMEDIATE` 内重新按指纹判重并写题目/节点/边/来源、`import_items.decision/applied_json`、`import_batches.status='applied'`、审计行；并发下以唯一指纹为准，后到项改为 merge，不产生重复。`undo` 只对 `applied` 执行，先全量 preflight：批次新建的实体必须仍存在且 `version` 等于 `applied_json.version`，无 Attempt、无 QuizItem、无证据、无子节点/边/被引用；合并项新增的来源/关联仍由本批次拥有。全部通过后逆拓扑删除新建实体和本批次新增关联，把批次置 `undone`；任一冲突返回 `conflicts` 且**整批不变**。重复 confirm/undo 按状态返回幂等结果或 `INVALID_STATE`；审计记录补偿行 `reverts_audit_id`，不删除原审计。
- **并发与版本**：所有多步写用 `BEGIN IMMEDIATE`，WAL 允许多读；单写连接避免锁竞争。可编辑聚合（spaces、questions、knowledge_nodes、knowledge_edges、quizzes、import_batches）用 `UPDATE ... WHERE id=? AND space_id=? AND version=?`，影响 0 行返回 `VERSION_CONFLICT`；quiz 状态、AIJob 状态、批次状态用 CAS。`client_token` 幂等防重复练习 Attempt，`expectedRevision` 防覆盖 quiz 草稿，`uq_attempt_quiz_item` 防同项重复判分。版本冲突与过期测试必须通过注入可推进的服务器时钟执行。
- **报告边界**：`report.overview`、`wrongBook.list`、`review.today` 默认按当前 `spaceId`；时间范围结束时间不含右端；跨日按空间时区的半开区间计算。quiz 报告在 `submitted` 时逐题结果可含 null 与待判项，`graded` 后若仍有 provisional 则 `provisionalCount>0` 并在逐题 `provisional=true`；quiz 自己的 `accuracyPct` 用当前逐题 `isCorrect`（provisional 计入并单列）；学习报告只用 accepted Attempt，`provisionalCount` 单列。

## 6. 种子与测试要点

**种子 fixture（`seed-v1`，全部经服务创建，不直接 INSERT 派生表）**：`sp-1`（生物，`workspaceId='ws-1'`，`subjectTags=['生物']`，`review.timeZone='Asia/Shanghai'`）；confirmed 节点 `kn-photo`（concept 光合作用）→ 子节点 `kn-chloro`（formula，附知识点，parent=`kn-photo`），`kn-atp`（concept，与 `kn-photo` 建 `prerequisite`）和 AI pending 节点 `kn-ai-pending`（关联同一道题，用来验证“不计入”）；题库 `q-fill`（fill，active，auto_gradable=1，关联 `kn-photo` weight=1、`kn-atp` weight=0.5）、`q-essay`（essay，rubric，passScore=0.6）、`q-num`（numeric）、`q-variant`（needs_review，parent=`q-fill`，AI 变式）；错题题 `q-red`（关联 `kn-photo`）；批改前：无 Attempt 时 `kn-photo` 为 50/orange/0 证据。另建 `sp-2` 同结构但不同 workspace，用于隔离与跨区拒绝测试。

**测试要点（全部断言 `spaceId + version + audit_log`）**：
- **迁移/连接**：空库迁移到最新版本可重入；每连接 `foreign_keys=ON`；`journal_mode=wal`；迁移失败不写版本；`audit_log` UPDATE/DELETE 被触发器拒绝。
- **隔离**：`sp-1` 查询拿不到 `sp-2` 的任何行；跨区 `question_nodes`、`quiz_items`、`mastery_evidence` 插入被复合外键拒绝；错区 id 的 RPC 返回 404/403 而非静默成功。
- **fingerprint**：CRLF/多余空行/全半角、不同选项 id、同义答案排序、不同 explanation/tags/provenance 得到同一指纹；增加/改一个空位答案、改正确选项下标、改数值容差得到不同指纹；撞指纹的 update 返回冲突；归档题仍在去重集中；AI 变式复制父题内容被拒绝。
- **掌握度/证据**：一次 Attempt 同时挂两个 confirmed 节点→两行证据、各按 linkWeight；同一 Attempt 重算不重复；未确认节点无 `mastery/mastery_evidence`，确认后有历史回填；提示 h=1 使 yEff 下降、难度让难题答对的 dFactor 变大；60 天后正/负证据权重各减半且分数趋近 50；人工证据权重 2、180 天半衰期，可撤销；证据数<4 或 `nEff<3` 时 80 分不显示绿；有未清错题强制 red；`score<40`/`<60` 的边界取整一致。
- **已攻克**：错误后 7h59m 重做对仍 `unresolved`，8h 整重做全对变 `mastered`；变式题（子题）全对也可清；清后再产生新错立即回 `unresolved`；改判原错为对或撤销改判后状态翻转；无未作答导致的假错题；归档题不出现在错题视图。
- **测验**：基础模式拒绝 essay/short/calculation、archived、needs_review、ai_variant；`student` 投影无 `answerSpec/explanationMd`；截止前 1ms 保存成功、到期后保存返回 `QUIZ_EXPIRED` 且自动提交；自动/手动提交重复调用只产生一份报告与一套 Attempt；未作答不建 Attempt，accuracy/score 分母正确；`started_at/deadline_at` 使用注入的服务器时钟；重启后 active 卷可 resume，过期卷被启动扫描提交；AI 低置信 attempt `accepted=0`、报告 provisional、无证据，人工 `regrade` 后 `accepted=1` 并生成证据；改判不改变 `answered_at`；同一 quiz 的整卷准确率不产生额外证据。
- **组卷/AI**：相同 seed 选出相同顺序；wrongFirst 只从 unresolved 错题池取配额且不超 count；smart 变式带 parent/aiGenerated，basic 绝不出现；pending AI 节点不可作为考点或被选；低置信变式不入卷并可回退 bank；AIJob queued→running→succeeded/failed 的 CAS、启动把 running 标 interrupted、retry 新建 job。
- **导入**：预览阶段题目/节点/边/来源均不新增；确认时重复指纹走 merge，不重复建题，新增来源可追溯；确认后再次确认幂等；干净批次 undo 删除新建实体并恢复来源；有 Attempt/QuizItem/证据/子节点/版本变化时 undo 返回 conflicts 且零修改；undo 后 audit 仍存在且追加补偿行。
- **复习/报告/性能**：最新全对 streak=1 间隔 1 天、streak=2 间隔 3 天，错误 due 立即；跨时区今日边界正确；priority 排序与 limit；报告按科目/错因汇总与 quiz report 一致；外键、复合索引 `EXPLAIN QUERY PLAN` 命中 `space_id` 前缀；大数据量下 `mastery` 读取走缓存，只对脏节点重算。
