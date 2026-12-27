import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export type Db = DatabaseSync

const MIGRATIONS: string[] = [
  `
  CREATE TABLE IF NOT EXISTS spaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    subject_tags TEXT NOT NULL DEFAULT '[]',
    color TEXT NOT NULL DEFAULT '#2F9476',
    icon TEXT NOT NULL DEFAULT 'book',
    workspace_id TEXT,
    description TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_spaces_workspace ON spaces(workspace_id) WHERE workspace_id IS NOT NULL;

  CREATE TABLE IF NOT EXISTS nodes (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    kind TEXT NOT NULL DEFAULT 'concept',
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    content_markdown TEXT NOT NULL DEFAULT '',
    parent_id TEXT REFERENCES nodes(id) ON DELETE SET NULL,
    tags TEXT NOT NULL DEFAULT '[]',
    source TEXT,
    session_ids TEXT NOT NULL DEFAULT '[]',
    ai_generated INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'confirmed',
    position_x REAL,
    position_y REAL,
    pinned INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_nodes_space ON nodes(space_id);
  CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent_id);

  CREATE TABLE IF NOT EXISTS edges (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    from_node TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    to_node TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    relation TEXT NOT NULL DEFAULT 'related',
    label TEXT NOT NULL DEFAULT '',
    weight REAL NOT NULL DEFAULT 1,
    ai_generated INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'confirmed',
    created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_edges_unique ON edges(space_id, from_node, to_node, relation);
  CREATE INDEX IF NOT EXISTS idx_edges_space ON edges(space_id);

  CREATE TABLE IF NOT EXISTS questions (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'single',
    options TEXT NOT NULL DEFAULT '[]',
    answer TEXT NOT NULL DEFAULT '{}',
    answer_text TEXT NOT NULL DEFAULT '',
    explanation TEXT NOT NULL DEFAULT '',
    subject TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '[]',
    difficulty REAL NOT NULL DEFAULT 3,
    source TEXT NOT NULL DEFAULT '{"kind":"manual"}',
    ai_generated INTEGER NOT NULL DEFAULT 0,
    parent_question_id TEXT,
    fingerprint TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    auto_gradable INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX IF NOT EXISTS idx_questions_space ON questions(space_id, status);
  CREATE INDEX IF NOT EXISTS idx_questions_fp ON questions(space_id, fingerprint);
  CREATE INDEX IF NOT EXISTS idx_questions_subject ON questions(space_id, subject);

  CREATE TABLE IF NOT EXISTS question_nodes (
    question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    PRIMARY KEY (question_id, node_id)
  );
  CREATE INDEX IF NOT EXISTS idx_question_nodes_node ON question_nodes(node_id);

  CREATE TABLE IF NOT EXISTS attempts (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
    quiz_id TEXT,
    quiz_item_id TEXT,
    context TEXT NOT NULL DEFAULT 'practice',
    answer TEXT NOT NULL DEFAULT '{}',
    score REAL NOT NULL DEFAULT 0,
    correct INTEGER NOT NULL DEFAULT 0,
    confidence TEXT,
    hints_used INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    graded_by TEXT NOT NULL DEFAULT 'code',
    feedback TEXT NOT NULL DEFAULT '',
    error_tags TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_attempts_space_q ON attempts(space_id, question_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_attempts_quiz ON attempts(quiz_id);

  CREATE TABLE IF NOT EXISTS quizzes (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'basic',
    status TEXT NOT NULL DEFAULT 'active',
    config TEXT NOT NULL DEFAULT '{}',
    draft_answers TEXT NOT NULL DEFAULT '{}',
    started_at TEXT NOT NULL,
    deadline_at TEXT NOT NULL,
    submitted_at TEXT,
    graded_at TEXT,
    score REAL,
    total REAL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_quizzes_space ON quizzes(space_id, status, created_at);

  CREATE TABLE IF NOT EXISTS quiz_items (
    id TEXT PRIMARY KEY,
    quiz_id TEXT NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
    question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    points REAL NOT NULL DEFAULT 1,
    content TEXT NOT NULL,
    type TEXT NOT NULL,
    options TEXT NOT NULL DEFAULT '[]',
    answer TEXT NOT NULL DEFAULT '{}',
    answer_text TEXT NOT NULL DEFAULT '',
    explanation TEXT NOT NULL DEFAULT '',
    knowledge_node_ids TEXT NOT NULL DEFAULT '[]',
    difficulty REAL NOT NULL DEFAULT 3,
    source TEXT NOT NULL DEFAULT '{"kind":"manual"}',
    ai_generated INTEGER NOT NULL DEFAULT 0,
    auto_gradable INTEGER NOT NULL DEFAULT 0,
    UNIQUE(quiz_id, position)
  );
  CREATE INDEX IF NOT EXISTS idx_quiz_items_quiz ON quiz_items(quiz_id, position);

  CREATE TABLE IF NOT EXISTS quiz_reports (
    quiz_id TEXT PRIMARY KEY REFERENCES quizzes(id) ON DELETE CASCADE,
    report TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS import_batches (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    source_name TEXT NOT NULL,
    source_kind TEXT NOT NULL DEFAULT 'file',
    status TEXT NOT NULL DEFAULT 'preview',
    summary TEXT NOT NULL DEFAULT '',
    text_preview TEXT NOT NULL DEFAULT '',
    proposal TEXT NOT NULL DEFAULT '{}',
    counts TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    committed_at TEXT
  );

  CREATE TABLE IF NOT EXISTS ai_jobs (
    id TEXT PRIMARY KEY,
    space_id TEXT,
    kind TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    summary TEXT NOT NULL DEFAULT '',
    params TEXT NOT NULL DEFAULT '{}',
    result TEXT,
    error TEXT,
    model TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_ai_jobs_created ON ai_jobs(created_at);

  CREATE TABLE IF NOT EXISTS files (
    id TEXT PRIMARY KEY,
    space_id TEXT,
    name TEXT NOT NULL,
    mime TEXT NOT NULL DEFAULT 'application/octet-stream',
    size INTEGER NOT NULL DEFAULT 0,
    path TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'attachment',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS audit (
    id TEXT PRIMARY KEY,
    space_id TEXT,
    at TEXT NOT NULL,
    kind TEXT NOT NULL,
    entity TEXT NOT NULL DEFAULT '',
    entity_id TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    diff TEXT NOT NULL DEFAULT '{}',
    undone INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_audit_space ON audit(space_id, at);
  `,
  `
  -- v2: conversation-first learning library (session tags + knowledge base)
  ALTER TABLE questions ADD COLUMN session_id TEXT;
  CREATE INDEX IF NOT EXISTS idx_questions_session ON questions(session_id);

  CREATE TABLE IF NOT EXISTS session_meta (
    session_id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    title TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_session_meta_space ON session_meta(space_id);

  CREATE TABLE IF NOT EXISTS knowledge_docs (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'text',
    tags TEXT NOT NULL DEFAULT '[]',
    source TEXT NOT NULL DEFAULT '{}',
    text TEXT NOT NULL DEFAULT '',
    meta TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_knowledge_docs_space ON knowledge_docs(space_id);

  CREATE TABLE IF NOT EXISTS knowledge_chunks (
    id TEXT PRIMARY KEY,
    doc_id TEXT NOT NULL REFERENCES knowledge_docs(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    heading TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_doc ON knowledge_chunks(doc_id, ordinal);
  `,
  `
  -- v3: answer provenance and AI-answer verification state
  ALTER TABLE questions ADD COLUMN answer_source TEXT;
  ALTER TABLE questions ADD COLUMN answer_status TEXT;
  ALTER TABLE questions ADD COLUMN answer_confidence REAL;
  ALTER TABLE questions ADD COLUMN answer_verified_at TEXT;
  ALTER TABLE questions ADD COLUMN answer_reasoning TEXT;
  ALTER TABLE questions ADD COLUMN answer_draft TEXT;
  `,
  `
  -- v4: unified import center — full source draft + document link
  ALTER TABLE import_batches ADD COLUMN source_text TEXT;
  ALTER TABLE knowledge_docs ADD COLUMN import_batch_id TEXT;
  CREATE INDEX IF NOT EXISTS idx_knowledge_docs_batch ON knowledge_docs(import_batch_id);
  `,
  `
  -- v5: resumable background import jobs with per-chunk persistence/cache
  ALTER TABLE import_batches ADD COLUMN source_hash TEXT;
  ALTER TABLE import_batches ADD COLUMN document_plan TEXT;
  ALTER TABLE import_batches ADD COLUMN stage TEXT;
  ALTER TABLE import_batches ADD COLUMN progress TEXT;
  ALTER TABLE import_batches ADD COLUMN error TEXT;
  ALTER TABLE import_batches ADD COLUMN paused INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE import_batches ADD COLUMN updated_at TEXT;
  ALTER TABLE import_batches ADD COLUMN doc_type TEXT;
  ALTER TABLE import_batches ADD COLUMN outline TEXT;
  CREATE TABLE IF NOT EXISTS import_chunks (
    id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL REFERENCES import_batches(id) ON DELETE CASCADE,
    chunk_index INTEGER NOT NULL,
    start_offset INTEGER NOT NULL DEFAULT 0,
    end_offset INTEGER NOT NULL DEFAULT 0,
    text_hash TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    analysis TEXT,
    error TEXT,
    updated_at TEXT NOT NULL,
    UNIQUE(batch_id, chunk_index)
  );
  CREATE INDEX IF NOT EXISTS idx_import_chunks_hash ON import_chunks(text_hash, status);
  `,
  `
  -- v6: answer-key / knowledge-base matching provenance
  ALTER TABLE questions ADD COLUMN answer_evidence TEXT;
  ALTER TABLE questions ADD COLUMN answer_ref TEXT;
  `,
  `
  -- v7: AI-native page/file import (no local semantic text extraction)
  ALTER TABLE import_batches ADD COLUMN input_mode TEXT NOT NULL DEFAULT 'text';
  ALTER TABLE import_batches ADD COLUMN original_file TEXT;
  ALTER TABLE import_chunks ADD COLUMN kind TEXT NOT NULL DEFAULT 'text';
  ALTER TABLE import_chunks ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]';
  `,
  `
  -- v8: import-scoped AI job telemetry and stable import history paging
  ALTER TABLE ai_jobs ADD COLUMN batch_id TEXT;
  ALTER TABLE ai_jobs ADD COLUMN run_id TEXT;
  ALTER TABLE ai_jobs ADD COLUMN stage TEXT;
  CREATE INDEX IF NOT EXISTS idx_ai_jobs_batch ON ai_jobs(batch_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_ai_jobs_run ON ai_jobs(run_id);
  CREATE INDEX IF NOT EXISTS idx_import_batches_space_cursor ON import_batches(space_id, created_at DESC, id DESC);
  `,
  `
  -- v9: explicit import ownership ledger and hidden/de-identified deleted import jobs
  CREATE TABLE IF NOT EXISTS import_batch_items (
    batch_id TEXT NOT NULL REFERENCES import_batches(id) ON DELETE CASCADE,
    entity_kind TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    relation TEXT NOT NULL DEFAULT 'created',
    created_at TEXT NOT NULL,
    PRIMARY KEY(batch_id, entity_kind, entity_id)
  );
  CREATE INDEX IF NOT EXISTS idx_import_batch_items_entity ON import_batch_items(entity_kind, entity_id);
  ALTER TABLE ai_jobs ADD COLUMN hidden_at TEXT;

  INSERT OR IGNORE INTO import_batch_items(batch_id, entity_kind, entity_id, relation, created_at)
  SELECT d.import_batch_id, 'document', d.id, 'created', d.created_at
  FROM knowledge_docs d
  JOIN import_batches b ON b.id = d.import_batch_id
  WHERE d.import_batch_id IS NOT NULL AND TRIM(d.import_batch_id) <> '';

  INSERT OR IGNORE INTO import_batch_items(batch_id, entity_kind, entity_id, relation, created_at)
  SELECT b.id, 'question', q.id, 'created', q.created_at
  FROM questions q
  JOIN import_batches b ON b.id = CASE WHEN json_valid(q.source) = 1
    THEN json_extract(q.source, '$.batchId') ELSE NULL END
  WHERE json_valid(q.source) = 1
    AND CASE WHEN json_valid(q.source) = 1 THEN json_type(q.source, '$.batchId') ELSE NULL END = 'text'
    AND TRIM(CAST(CASE WHEN json_valid(q.source) = 1 THEN json_extract(q.source, '$.batchId') ELSE NULL END AS TEXT)) <> '';

  INSERT OR IGNORE INTO import_batch_items(batch_id, entity_kind, entity_id, relation, created_at)
  SELECT b.id, 'node', n.id, 'created', n.created_at
  FROM nodes n
  JOIN import_batches b ON b.id = CASE WHEN json_valid(n.source) = 1
    THEN json_extract(n.source, '$.batchId') ELSE NULL END
  WHERE json_valid(n.source) = 1
    AND CASE WHEN json_valid(n.source) = 1 THEN json_type(n.source, '$.batchId') ELSE NULL END = 'text'
    AND TRIM(CAST(CASE WHEN json_valid(n.source) = 1 THEN json_extract(n.source, '$.batchId') ELSE NULL END AS TEXT)) <> '';

  INSERT OR IGNORE INTO import_batch_items(batch_id, entity_kind, entity_id, relation, created_at)
  SELECT b.id, 'question', CAST(j.value AS TEXT), 'created', a.at
  FROM audit a
  JOIN import_batches b ON b.id = CASE WHEN json_valid(a.diff) = 1
    THEN json_extract(a.diff, '$.batchId') ELSE NULL END
  JOIN json_each(CASE
    WHEN json_valid(a.diff) = 1 THEN
      CASE WHEN json_type(a.diff, '$.created') = 'object'
        AND json_type(a.diff, '$.created.questions') = 'array'
        THEN json_extract(a.diff, '$.created.questions') ELSE '[]' END
    ELSE '[]' END) j
  WHERE a.kind = 'import.commit'
    AND json_valid(a.diff) = 1
    AND CASE WHEN json_valid(a.diff) = 1 THEN json_type(a.diff, '$.batchId') ELSE NULL END = 'text'
    AND TRIM(CAST(CASE WHEN json_valid(a.diff) = 1 THEN json_extract(a.diff, '$.batchId') ELSE NULL END AS TEXT)) <> ''
    AND j.type = 'text' AND TRIM(CAST(j.value AS TEXT)) <> '';

  INSERT OR IGNORE INTO import_batch_items(batch_id, entity_kind, entity_id, relation, created_at)
  SELECT b.id, 'node', CAST(j.value AS TEXT), 'created', a.at
  FROM audit a
  JOIN import_batches b ON b.id = CASE WHEN json_valid(a.diff) = 1
    THEN json_extract(a.diff, '$.batchId') ELSE NULL END
  JOIN json_each(CASE
    WHEN json_valid(a.diff) = 1 THEN
      CASE WHEN json_type(a.diff, '$.created') = 'object'
        AND json_type(a.diff, '$.created.nodes') = 'array'
        THEN json_extract(a.diff, '$.created.nodes') ELSE '[]' END
    ELSE '[]' END) j
  WHERE a.kind = 'import.commit'
    AND json_valid(a.diff) = 1
    AND CASE WHEN json_valid(a.diff) = 1 THEN json_type(a.diff, '$.batchId') ELSE NULL END = 'text'
    AND TRIM(CAST(CASE WHEN json_valid(a.diff) = 1 THEN json_extract(a.diff, '$.batchId') ELSE NULL END AS TEXT)) <> ''
    AND j.type = 'text' AND TRIM(CAST(j.value AS TEXT)) <> '';

  INSERT OR IGNORE INTO import_batch_items(batch_id, entity_kind, entity_id, relation, created_at)
  SELECT b.id, 'edge', CAST(j.value AS TEXT), 'created', a.at
  FROM audit a
  JOIN import_batches b ON b.id = CASE WHEN json_valid(a.diff) = 1
    THEN json_extract(a.diff, '$.batchId') ELSE NULL END
  JOIN json_each(CASE
    WHEN json_valid(a.diff) = 1 THEN
      CASE WHEN json_type(a.diff, '$.created') = 'object'
        AND json_type(a.diff, '$.created.edges') = 'array'
        THEN json_extract(a.diff, '$.created.edges') ELSE '[]' END
    ELSE '[]' END) j
  WHERE a.kind = 'import.commit'
    AND json_valid(a.diff) = 1
    AND CASE WHEN json_valid(a.diff) = 1 THEN json_type(a.diff, '$.batchId') ELSE NULL END = 'text'
    AND TRIM(CAST(CASE WHEN json_valid(a.diff) = 1 THEN json_extract(a.diff, '$.batchId') ELSE NULL END AS TEXT)) <> ''
    AND j.type = 'text' AND TRIM(CAST(j.value AS TEXT)) <> '';

  INSERT OR IGNORE INTO import_batch_items(batch_id, entity_kind, entity_id, relation, created_at)
  SELECT b.id, 'document', CAST(j.value AS TEXT), 'created', a.at
  FROM audit a
  JOIN import_batches b ON b.id = CASE WHEN json_valid(a.diff) = 1
    THEN json_extract(a.diff, '$.batchId') ELSE NULL END
  JOIN json_each(CASE
    WHEN json_valid(a.diff) = 1 THEN
      CASE WHEN json_type(a.diff, '$.created') = 'object'
        AND json_type(a.diff, '$.created.documents') = 'array'
        THEN json_extract(a.diff, '$.created.documents') ELSE '[]' END
    ELSE '[]' END) j
  WHERE a.kind = 'import.commit'
    AND json_valid(a.diff) = 1
    AND CASE WHEN json_valid(a.diff) = 1 THEN json_type(a.diff, '$.batchId') ELSE NULL END = 'text'
    AND TRIM(CAST(CASE WHEN json_valid(a.diff) = 1 THEN json_extract(a.diff, '$.batchId') ELSE NULL END AS TEXT)) <> ''
    AND j.type = 'text' AND TRIM(CAST(j.value AS TEXT)) <> '';
  `,
  `
  -- v10: post-commit AI enrichment metadata and truthful original-question provenance
  ALTER TABLE import_batches ADD COLUMN enrichment TEXT NOT NULL DEFAULT '{}';
  UPDATE questions SET ai_generated=0
  WHERE ai_generated=1
    AND json_valid(source)=1
    AND CASE WHEN json_valid(source)=1 THEN json_extract(source, '$.kind') ELSE NULL END IN ('file', 'share', 'text');
  `,
  `
  -- v11: preserve draft confidence/hints/duration through late auto-submit
  ALTER TABLE quizzes ADD COLUMN draft_meta TEXT NOT NULL DEFAULT '{}';
  `,
  `-- v12: explanations, knowledge classification runs and richer knowledge links`,
]

const V9_LEGACY_IMPORT_JOB_BATCH_BACKFILL = `
  UPDATE ai_jobs
  SET batch_id = (
    SELECT b.id FROM import_batches b
    WHERE b.space_id = ai_jobs.space_id
      AND b.updated_at IS NOT NULL
      AND TRIM(COALESCE(b.source_name, '')) <> ''
      AND TRIM(COALESCE(ai_jobs.summary, '')) <> ''
      AND ai_jobs.created_at >= b.created_at
      AND ai_jobs.created_at <= b.updated_at
      AND ai_jobs.summary LIKE '%' || b.source_name || '%'
    ORDER BY b.created_at DESC, b.id DESC
    LIMIT 1
  )
  WHERE ai_jobs.batch_id IS NULL
    AND ai_jobs.kind LIKE 'import.%'
    AND (
      SELECT COUNT(*) FROM import_batches b
      WHERE b.space_id = ai_jobs.space_id
        AND b.updated_at IS NOT NULL
        AND TRIM(COALESCE(b.source_name, '')) <> ''
        AND TRIM(COALESCE(ai_jobs.summary, '')) <> ''
        AND ai_jobs.created_at >= b.created_at
        AND ai_jobs.created_at <= b.updated_at
        AND ai_jobs.summary LIKE '%' || b.source_name || '%'
    ) = 1
`

function tableHasColumn(db: Db, table: string, column: string): boolean {
  if (!/^[a-z_]+$/.test(table)) return false
  const sql = `PRAGMA table_info(${table})`
  const columns = db.prepare(sql).all() as Array<{ name?: string }>
  return columns.some(item => item.name === column)
}

function tableExists(db: Db, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
}

function migrateV12(db: Db): void {
  const addColumn = (table: string, column: string, definition: string): void => {
    if (tableExists(db, table) && !tableHasColumn(db, table, column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`)
    }
  }
  addColumn('nodes', 'aliases', "aliases TEXT NOT NULL DEFAULT '[]'")
  addColumn('questions', 'knowledge_mode', "knowledge_mode TEXT NOT NULL DEFAULT 'auto'")
  if (tableExists(db, 'question_nodes')) {
    addColumn('question_nodes', 'space_id', 'space_id TEXT')
    addColumn('question_nodes', 'origin', "origin TEXT NOT NULL DEFAULT 'legacy'")
    addColumn('question_nodes', 'role', "role TEXT NOT NULL DEFAULT 'primary'")
    addColumn('question_nodes', 'confidence', 'confidence REAL')
    addColumn('question_nodes', 'weight', 'weight REAL NOT NULL DEFAULT 1')
    addColumn('question_nodes', 'run_id', 'run_id TEXT')
    addColumn('question_nodes', 'created_at', 'created_at TEXT')
    if (tableExists(db, 'questions')) {
      db.exec(`UPDATE question_nodes SET space_id = (SELECT q.space_id FROM questions q WHERE q.id = question_nodes.question_id) WHERE space_id IS NULL`)
      db.exec(`UPDATE question_nodes SET created_at = (SELECT q.created_at FROM questions q WHERE q.id = question_nodes.question_id) WHERE created_at IS NULL`)
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_question_nodes_space ON question_nodes(space_id)')
    db.exec('CREATE INDEX IF NOT EXISTS idx_question_nodes_run ON question_nodes(run_id)')
  }
  if (tableExists(db, 'spaces') && tableExists(db, 'questions')) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS explanation_docs (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
        cache_key TEXT NOT NULL,
        prompt_version TEXT NOT NULL DEFAULT 'explain-v1',
        schema_version INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'ready',
        doc_json TEXT NOT NULL DEFAULT '{}',
        question_type TEXT,
        subject TEXT,
        reference_check TEXT,
        source_kind TEXT NOT NULL DEFAULT 'question',
        source_id TEXT,
        ai_job_id TEXT,
        model TEXT,
        usage_json TEXT NOT NULL DEFAULT '{}',
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_explanation_docs_active
        ON explanation_docs(space_id, cache_key) WHERE is_active = 1;
      CREATE INDEX IF NOT EXISTS idx_explanation_docs_history
        ON explanation_docs(space_id, cache_key, created_at);

      CREATE TABLE IF NOT EXISTS question_knowledge_runs (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
        question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
        "trigger" TEXT NOT NULL,
        quiz_id TEXT,
        attempt_id TEXT,
        scope_tag TEXT NOT NULL DEFAULT '',
        input_hash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        error TEXT,
        result_json TEXT NOT NULL DEFAULT '{}',
        ai_job_id TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_question_knowledge_runs_question
        ON question_knowledge_runs(question_id, status);
      CREATE INDEX IF NOT EXISTS idx_question_knowledge_runs_space_status
        ON question_knowledge_runs(space_id, status);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_question_knowledge_runs_inflight
        ON question_knowledge_runs(question_id, input_hash) WHERE status IN ('queued', 'running');
    `)
  }
}

function backfillLegacyImportAiJobBatches(db: Db): void {
  const required: Array<['ai_jobs' | 'import_batches', string]> = [
    ['ai_jobs', 'batch_id'], ['ai_jobs', 'space_id'], ['ai_jobs', 'kind'],
    ['ai_jobs', 'summary'], ['ai_jobs', 'created_at'],
    ['import_batches', 'id'], ['import_batches', 'space_id'], ['import_batches', 'source_name'],
    ['import_batches', 'created_at'], ['import_batches', 'updated_at'],
  ]
  if (!required.every(([table, column]) => tableHasColumn(db, table, column))) return
  db.exec(V9_LEGACY_IMPORT_JOB_BATCH_BACKFILL)
}

export function openDatabase(file: string): Db {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;')
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
  const current = Number(row?.user_version ?? 0)
  for (let i = current; i < MIGRATIONS.length; i++) {
      db.exec('BEGIN')
      try {
        if (i === 10) {
          const hasQuizTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='quizzes'").get())
          if (hasQuizTable && !tableHasColumn(db, 'quizzes', 'draft_meta')) db.exec(MIGRATIONS[i]!)
        } else if (i === 11) {
          migrateV12(db)
        } else {
          db.exec(MIGRATIONS[i]!)
        }
        if (i === 8) backfillLegacyImportAiJobBatches(db)
        db.exec(`PRAGMA user_version = ${i + 1}`)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  return db
}

export function inTransaction<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function json<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string') return (value as T) ?? fallback
  try { return JSON.parse(value) as T } catch { return fallback }
}

export function bool(value: unknown): boolean {
  return value === 1 || value === true || value === '1'
}
