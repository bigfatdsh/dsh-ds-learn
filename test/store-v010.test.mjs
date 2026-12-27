import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { LearnStore } from '../src/host/store.ts'

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-store-v010-'))
  const file = path.join(dir, 'learn.sqlite')
  const store = new LearnStore(file)
  return {
    store, dir, file,
    cleanup: () => {
      try { store.close() } catch { /* already closed */ }
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

function makePreview(spaceId, batchId, questions = [], transcript) {
  return {
    batchId, spaceId, sourceName: 'legacy.pdf', sourceKind: 'file', textPreview: '历史预览', summary: '历史导入',
    questions, nodes: [], edges: [], warnings: [], parsedAt: new Date().toISOString(), engine: 'ai',
    ...(transcript ? { transcript } : {}),
  }
}

function makeQuestion(spaceId, key) {
  return {
    key, spaceId, content: '1+1=?', type: 'numeric', answer: { type: 'numeric', value: 2 },
    knowledgeTitles: [], selected: true,
  }
}

function addBatch(store, spaceId, overrides = {}) {
  const id = overrides.id
  assert.ok(id, 'test batch id is required')
  const createdAt = overrides.createdAt ?? new Date().toISOString()
  const preview = overrides.preview ?? makePreview(spaceId, id, overrides.questions ?? [], overrides.transcript)
  const progress = overrides.progress === null
    ? null
    : overrides.progress ?? { totalChunks: 1, analyzedChunks: 1, failedChunks: [] }
  store.db.prepare(`
    INSERT INTO import_batches(
      id, space_id, source_name, source_kind, status, summary, text_preview, proposal, counts,
      created_at, source_text, progress, error, updated_at, input_mode, original_file
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, spaceId, 'legacy.pdf', 'file', overrides.status ?? 'preview_ready', overrides.summary ?? '历史导入',
    '历史预览', JSON.stringify(preview), JSON.stringify(overrides.counts ?? {}), createdAt,
    overrides.sourceText ?? null, progress === null ? null : JSON.stringify(progress), overrides.error ?? null,
    createdAt, overrides.inputMode ?? 'text', overrides.originalFile ?? null,
  )
  return id
}

function addChunk(store, batchId, index, status, overrides = {}) {
  store.db.prepare(`
    INSERT INTO import_chunks(
      id, batch_id, chunk_index, start_offset, end_offset, text_hash, status, analysis, error,
      updated_at, kind, attachments
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    `ic_${batchId}_${index}`, batchId, index, overrides.start ?? index * 10, overrides.end ?? index * 10 + 10,
    overrides.textHash ?? `hash-${index}`, status, overrides.analysis ?? null, overrides.error ?? null,
    new Date().toISOString(), overrides.kind ?? 'text', JSON.stringify(overrides.attachments ?? []),
  )
}

test('v8/v9/v10 migrations add job, ledger, pagination and enrichment structures without losing old data', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-migrate-v010-'))
  const file = path.join(dir, 'learn.sqlite')
  try {
    const old = new DatabaseSync(file)
    old.exec(`
      CREATE TABLE import_batches (id TEXT PRIMARY KEY, space_id TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE ai_jobs (
        id TEXT PRIMARY KEY, space_id TEXT, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
        summary TEXT NOT NULL DEFAULT '', params TEXT NOT NULL DEFAULT '{}', result TEXT, error TEXT,
        model TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, finished_at TEXT
      );
      CREATE TABLE knowledge_docs (id TEXT PRIMARY KEY, space_id TEXT, import_batch_id TEXT, created_at TEXT);
      CREATE TABLE questions (id TEXT PRIMARY KEY, space_id TEXT, source TEXT, ai_generated INTEGER NOT NULL DEFAULT 0, created_at TEXT);
      CREATE TABLE nodes (id TEXT PRIMARY KEY, space_id TEXT, source TEXT, created_at TEXT);
      CREATE TABLE audit (id TEXT PRIMARY KEY, space_id TEXT, at TEXT, kind TEXT, diff TEXT);
      INSERT INTO import_batches(id, space_id, created_at)
        VALUES ('imp_old', 'space_old', '2026-01-01T00:00:00.000Z');
      INSERT INTO ai_jobs(id, space_id, kind, status, summary, params, result, error, model, created_at, finished_at)
        VALUES ('job_old', 'space_old', 'legacy.call', 'done', '旧任务', '{"maxTokens":123}', '{"ok":true}',
                NULL, 'old/model', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z');
      PRAGMA user_version = 7;
    `)
    old.close()

    let store = new LearnStore(file)
    assert.equal(Number(store.db.prepare('PRAGMA user_version').get().user_version), 12)
    const columns = store.db.prepare('PRAGMA table_info(ai_jobs)').all().map(column => column.name)
    for (const name of ['batch_id', 'run_id', 'stage']) assert.ok(columns.includes(name), `missing ai_jobs.${name}`)
    for (const index of ['idx_ai_jobs_batch', 'idx_ai_jobs_run']) {
      assert.ok(store.db.prepare("PRAGMA index_list('ai_jobs')").all().some(row => row.name === index), `missing ${index}`)
    }
    const cursorIndex = store.db.prepare("PRAGMA index_list('import_batches')").all()
      .find(row => row.name === 'idx_import_batches_space_cursor')
    assert.ok(cursorIndex, 'missing import history cursor index')
    const cursorColumns = store.db.prepare("PRAGMA index_info('idx_import_batches_space_cursor')").all().map(row => row.name)
    assert.deepEqual(cursorColumns, ['space_id', 'created_at', 'id'])
    const indexSql = store.db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_import_batches_space_cursor'").get().sql
    assert.match(indexSql, /created_at DESC/)
    assert.match(indexSql, /id DESC/)
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM import_batches WHERE id=?').get('imp_old').n, 1)
    const oldJob = store.getAiJob('job_old')
    assert.equal(oldJob.summary, '旧任务')
    assert.equal(oldJob.model, 'old/model')
    assert.equal(oldJob.maxTokens, 123)
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM ai_jobs WHERE id=?').get('job_old').n, 1)
    store.close()

    store = new LearnStore(file)
    assert.equal(Number(store.db.prepare('PRAGMA user_version').get().user_version), 12)
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM ai_jobs').get().n, 1)
    store.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('import history page reports true total, stable cursor and priority order', () => {
  const { store, cleanup } = tempStore()
  try {
    assert.equal(Number(store.db.prepare('PRAGMA user_version').get().user_version), 12)
    const space = store.ensureDefaultSpace()
    const other = store.createSpace({ name: '另一个学习区' })
    const statuses = [
      'committed', 'preview_ready', 'analyzing', 'failed', 'paused', 'partial',
      'queued', 'blocked', 'undone', 'cancelled', 'preview', 'answering',
    ]
    const base = Date.parse('2026-12-27T06:00:00.000Z')
    const seeded = []
    for (let i = 0; i < 37; i++) {
      const progress = { totalChunks: 1, analyzedChunks: 1, failedChunks: [] }
      const item = {
        id: `imp_page_${String(i).padStart(2, '0')}`,
        status: statuses[i % statuses.length],
        createdAt: new Date(base - i * 60_000).toISOString(),
        progress,
      }
      addBatch(store, space.id, item)
      seeded.push(item)
    }
    const tieAt = new Date(base - 5 * 60_000).toISOString()
    seeded.push({ id: 'imp_tie_a', status: 'paused', createdAt: tieAt })
    seeded.push({ id: 'imp_tie_b', status: 'paused', createdAt: tieAt })
    for (const item of seeded.slice(-2)) addBatch(store, space.id, item)
    const legacyPriority = {
      id: 'imp_legacy_priority',
      status: 'preview_ready',
      createdAt: new Date(base - 20 * 60_000).toISOString(),
      progress: { totalChunks: 2, analyzedChunks: 1, failedChunks: [1], budgetBlocked: true },
    }
    addBatch(store, space.id, legacyPriority)
    seeded.push(legacyPriority)
    addBatch(store, other.id, {
      id: 'imp_other_space', status: 'failed', createdAt: new Date(base + 1000).toISOString(),
      progress: { totalChunks: 1, analyzedChunks: 0, failedChunks: [0] },
    })

    const rank = item => {
      if (['queued', 'analyzing', 'answering'].includes(item.status)) return 0
      if (['failed', 'partial', 'blocked'].includes(item.status)) return 1
      if (item.status === 'cancelled' && (item.progress?.analyzedChunks ?? 0) > 0) return 1
      if (item.status === 'preview_ready'
        && ((item.progress?.failedChunks?.length ?? 0) > 0
          || (item.progress?.blockedChunks?.length ?? 0) > 0
          || item.progress?.budgetBlocked)) return 1
      return ['preview_ready', 'preview'].includes(item.status) ? 2 : 3
    }
    const expected = seeded.slice().sort((a, b) =>
      rank(a) - rank(b)
      || b.createdAt.localeCompare(a.createdAt)
      || b.id.localeCompare(a.id))
    const collected = []
    let cursor
    let pages = 0
    do {
      const page = store.listImportBatchesPage(space.id, { limit: 7, ...(cursor ? { cursor } : {}) })
      assert.equal(page.total, 40)
      assert.ok(page.items.length <= 7)
      if (page.hasMore) {
        assert.equal(page.items.length, 7)
        assert.equal(typeof page.nextCursor, 'string')
      } else {
        assert.equal(page.nextCursor, undefined)
      }
      collected.push(...page.items)
      cursor = page.nextCursor
      pages += 1
    } while (cursor)
    assert.equal(pages, 6)
    assert.equal(collected.length, 40)
    assert.equal(new Set(collected.map(item => item.id)).size, 40)
    assert.deepEqual(collected.map(item => item.id), expected.map(item => item.id))

    const legacy = store.listImportBatches(space.id)
    assert.ok(Array.isArray(legacy))
    assert.equal(legacy.length, 30)
    assert.equal(store.listImportBatches(space.id, 2).length, 2)
    assert.ok(legacy.every(item => typeof item.retryable === 'boolean'))
    assert.throws(() => store.listImportBatchesPage(space.id, { cursor: 'not-a-cursor' }),
      error => error.code === 'BAD_REQUEST')
  } finally { cleanup() }
})

test('cancelled imports with completed chunks sort as attention while zero-success cancellations stay low', () => {
  const { store, cleanup } = tempStore()
  try {
    const space = store.ensureDefaultSpace()
    const base = Date.parse('2026-12-27T06:00:00.000Z')
    const rows = [
      { id: 'imp_c_analyzing', status: 'analyzing', minutesAgo: 5, analyzed: 0, failed: [] },
      { id: 'imp_c_failed', status: 'failed', minutesAgo: 4, analyzed: 0, failed: [0] },
      { id: 'imp_c_cancelled_done', status: 'cancelled', minutesAgo: 3, analyzed: 1, failed: [] },
      { id: 'imp_c_preview', status: 'preview_ready', minutesAgo: 1, analyzed: 1, failed: [] },
      { id: 'imp_c_cancelled_zero', status: 'cancelled', minutesAgo: 0, analyzed: 0, failed: [] },
      { id: 'imp_c_committed', status: 'committed', minutesAgo: 6, analyzed: 1, failed: [] },
    ]
    for (const row of rows) {
      addBatch(store, space.id, {
        id: row.id, status: row.status, createdAt: new Date(base - row.minutesAgo * 60_000).toISOString(),
        progress: { totalChunks: 1, analyzedChunks: row.analyzed, failedChunks: row.failed },
      })
    }
    const expected = [
      'imp_c_analyzing', 'imp_c_cancelled_done', 'imp_c_failed',
      'imp_c_preview', 'imp_c_cancelled_zero', 'imp_c_committed',
    ]
    const collected = []
    let cursor
    let pages = 0
    do {
      const page = store.listImportBatchesPage(space.id, { limit: 2, ...(cursor ? { cursor } : {}) })
      assert.equal(page.total, 6)
      collected.push(...page.items.map(item => item.id))
      cursor = page.nextCursor
      pages += 1
    } while (cursor)
    assert.deepEqual(collected, expected)
    assert.equal(pages, 3)
    assert.equal(new Set(collected).size, 6)
  } finally { cleanup() }
})

test('seen-set cursor survives status moves between pages without duplicates or gaps', () => {
  const { store, cleanup } = tempStore()
  try {
    const space = store.ensureDefaultSpace()
    const base = Date.parse('2026-12-27T06:00:00.000Z')
    const seeded = [
      ['imp_move_a1', 'analyzing'],
      ['imp_move_a2', 'queued'],
      ['imp_move_p1', 'preview_ready'],
      ['imp_move_f1', 'failed'],
      ['imp_move_f2', 'failed'],
      ['imp_move_p2', 'preview_ready'],
      ['imp_move_c1', 'committed'],
      ['imp_move_x1', 'cancelled'],
    ]
    for (const [index, [id, status]] of seeded.entries()) {
      addBatch(store, space.id, {
        id, status, createdAt: new Date(base - index * 60_000).toISOString(),
        progress: { totalChunks: 1, analyzedChunks: id === 'imp_move_x1' ? 0 : 1, failedChunks: [] },
      })
    }
    const decodeCursor = cursor => JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))

    const first = store.listImportBatchesPage(space.id, { limit: 3 })
    assert.deepEqual(first.items.map(item => item.id), ['imp_move_a1', 'imp_move_a2', 'imp_move_f1'])
    assert.equal(first.total, 8)
    assert.equal(first.hasMore, true)
    assert.equal(typeof first.nextCursor, 'string')
    assert.deepEqual(decodeCursor(first.nextCursor), { seen: ['imp_move_a1', 'imp_move_a2', 'imp_move_f1'] })

    // Unseen rows move into an earlier bucket; seen rows also change buckets.
    store.updateImportJob(space.id, 'imp_move_f2', { status: 'analyzing' })
    store.updateImportJob(space.id, 'imp_move_p1', { status: 'failed' })
    store.updateImportJob(space.id, 'imp_move_a1', { status: 'failed' })
    store.updateImportJob(space.id, 'imp_move_f1', { status: 'preview_ready' })

    const second = store.listImportBatchesPage(space.id, { limit: 3, cursor: first.nextCursor })
    assert.deepEqual(second.items.map(item => item.id), ['imp_move_f2', 'imp_move_p1', 'imp_move_p2'])
    assert.equal(second.total, 8)
    assert.equal(second.hasMore, true)
    assert.deepEqual(decodeCursor(second.nextCursor), {
      seen: ['imp_move_a1', 'imp_move_a2', 'imp_move_f1', 'imp_move_f2', 'imp_move_p1', 'imp_move_p2'],
    })

    store.updateImportJob(space.id, 'imp_move_p2', { status: 'failed' })
    store.updateImportJob(space.id, 'imp_move_c1', { status: 'blocked' })

    const third = store.listImportBatchesPage(space.id, { limit: 3, cursor: second.nextCursor })
    assert.deepEqual(third.items.map(item => item.id), ['imp_move_c1', 'imp_move_x1'])
    assert.equal(third.total, 8)
    assert.equal(third.hasMore, false)
    assert.equal(third.nextCursor, undefined)

    const collected = [...first.items, ...second.items, ...third.items].map(item => item.id)
    assert.equal(collected.length, 8)
    assert.equal(new Set(collected).size, 8)
    assert.deepEqual(new Set(collected), new Set(seeded.map(([id]) => id)))

    const allSeenCursor = Buffer.from(JSON.stringify({ seen: seeded.map(([id]) => id) })).toString('base64url')
    const exhausted = store.listImportBatchesPage(space.id, { limit: 3, cursor: allSeenCursor })
    assert.deepEqual(exhausted.items, [])
    assert.equal(exhausted.total, 8)
    assert.equal(exhausted.hasMore, false)
    assert.equal(exhausted.nextCursor, undefined)
  } finally { cleanup() }
})

test('AI job telemetry, batch counts, daily budget and stale job recovery', () => {
  const { store, cleanup } = tempStore()
  try {
    const space = store.ensureDefaultSpace()
    const batchA = 'imp_ai_a'
    const batchB = 'imp_ai_b'
    const first = store.createAiJob({
      spaceId: space.id, kind: 'import.analyze', summary: '第一次调用', model: 'provider/model-1',
      params: { maxTokens: 6000, reasoningEffort: 'low', finishKind: 'stop', partialChars: 3 },
      batchId: batchA, runId: 'run-1', stage: 'structured',
    })
    let job = store.getAiJob(first.id)
    assert.equal(job.model, 'provider/model-1')
    assert.equal(job.stage, 'structured')
    assert.equal(job.batchId, batchA)
    assert.equal(job.maxTokens, 6000)
    assert.equal(job.reasoningEffort, 'low')
    assert.equal(job.finishKind, 'stop')
    assert.equal(job.partialChars, 3)
    const rawJob = store.db.prepare('SELECT batch_id, run_id, stage FROM ai_jobs WHERE id=?').get(first.id)
    assert.deepEqual({ ...rawJob }, { batch_id: batchA, run_id: 'run-1', stage: 'structured' })

    job = store.updateAiJob(first.id, {
      status: 'running', stage: 'transcribe', model: 'provider/model-2', batchId: batchA,
      maxTokens: 7000, reasoningEffort: 'high', finishKind: 'max-tokens',
      usage: { inputTokens: 11, outputTokens: 22, totalTokens: 33, reasoningTokens: 7 },
      partialChars: 0, reasoningChars: 5,
      result: { ok: false, code: 'AI_OUTPUT_TRUNCATED', partialText: '不能泄露的正文' },
    })
    assert.equal(job.stage, 'transcribe')
    assert.equal(job.model, 'provider/model-2')
    assert.equal(job.maxTokens, 7000)
    assert.equal(job.reasoningEffort, 'high')
    assert.equal(job.finishKind, 'max-tokens')
    assert.deepEqual(job.usage, { inputTokens: 11, outputTokens: 22, totalTokens: 33, reasoningTokens: 7 })
    assert.equal(job.partialChars, 0)
    assert.equal(job.reasoningChars, 5)
    assert.equal(Object.hasOwn(job, 'result'), false)
    assert.equal(Object.hasOwn(job, 'params'), false)
    assert.equal(Object.hasOwn(job, 'partialText'), false)

    job = store.updateAiJob(first.id, { finishKind: 'stop', usage: { outputTokens: 25 } })
    assert.equal(job.finishKind, 'stop')
    assert.deepEqual(job.usage, { outputTokens: 25 })
    assert.equal(job.partialChars, 0, 'explicit zero survives a later telemetry update')
    const rawResult = JSON.parse(store.db.prepare('SELECT result FROM ai_jobs WHERE id=?').get(first.id).result)
    assert.equal(rawResult.ok, false)
    assert.equal(rawResult.partialText, '不能泄露的正文')
    assert.equal(rawResult.partialChars, 0)

    const second = store.createAiJob({ spaceId: space.id, kind: 'import.analyze', batchId: batchA })
    const empty = store.getAiJob(second.id)
    for (const field of ['maxTokens', 'usage', 'partialChars', 'reasoningChars', 'finishKind', 'reasoningEffort', 'stage', 'model']) {
      assert.equal(Object.hasOwn(empty, field), false, `${field} must be omitted when absent`)
    }
    store.updateAiJob(second.id, {
      usage: { inputTokens: 4, outputTokens: null, bogus: 99 }, maxTokens: null, partialChars: Number.NaN,
    })
    const sanitized = store.getAiJob(second.id)
    assert.deepEqual(sanitized.usage, { inputTokens: 4 })
    assert.equal(Object.hasOwn(sanitized, 'maxTokens'), false)
    assert.equal(Object.hasOwn(sanitized, 'partialChars'), false)

    const third = store.createAiJob({ spaceId: space.id, kind: 'import.analyze', batchId: batchB })
    store.updateAiJob(third.id, { status: 'failed', error: '测试失败' })
    assert.equal(store.countAiJobsByBatch(batchA), 2)
    assert.equal(store.countAiJobsByBatch(batchB), 1)
    assert.equal(store.countAiJobsByBatch('imp_missing'), 0)

    const usedToday = store.countAiJobsToday()
    assert.equal(usedToday, 3)
    const budget = store.getAiBudgetInfo()
    assert.equal(budget.usedToday, usedToday)
    assert.equal(budget.runningToday, 1)
    assert.equal(budget.failedToday, 1)
    const expectedReset = new Date()
    expectedReset.setHours(0, 0, 0, 0)
    expectedReset.setDate(expectedReset.getDate() + 1)
    assert.equal(budget.resetAt, expectedReset.toISOString())
    assert.equal(budget.inputTokens, 4)
    assert.equal(budget.outputTokens, 25)
    assert.equal(budget.cacheReadTokens, 0)
    assert.equal(budget.cacheWriteTokens, 0)
    assert.equal(budget.totalTokens, 29)
    assert.ok(budget.estimatedCost > 0)

    const fourth = store.createAiJob({ spaceId: space.id, kind: 'import.analyze', batchId: batchA })
    store.updateAiJob(fourth.id, { status: 'running' })
    const oldTime = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString()
    store.db.prepare('UPDATE ai_jobs SET created_at=? WHERE id IN (?, ?)').run(oldTime, second.id, fourth.id)
    const fresh = store.createAiJob({ spaceId: space.id, kind: 'import.analyze', batchId: batchA })
    const usedBefore = store.countAiJobsToday()
    const changed = store.markStaleAiJobs(2 * 60 * 60 * 1000)
    assert.equal(changed, 2)
    for (const id of [second.id, fourth.id]) {
      const stale = store.getAiJob(id)
      assert.equal(stale.status, 'failed')
      assert.match(stale.error, /中断/)
      assert.ok(stale.finishedAt)
    }
    assert.equal(store.getAiJob(fresh.id).status, 'queued')
    assert.equal(store.getAiJob(first.id).status, 'running')
    assert.equal(store.countAiJobsToday(), usedBefore, 'stale recovery must not reduce today used count')
    assert.equal(store.markStaleAiJobs(2 * 60 * 60 * 1000), 0)
    assert.equal(store.countAiJobsByBatch(batchA), 4)
  } finally { cleanup() }
})

test('partial and legacy mislabelled imports need explicit opt-in; failures surface with retry rules', () => {
  const { store, cleanup } = tempStore()
  try {
    const space = store.ensureDefaultSpace()
    const source = '足够长的原文，不是伪造的来源。'

    const legacyId = 'imp_legacy_partial'
    addBatch(store, space.id, {
      id: legacyId, status: 'preview_ready', questions: [makeQuestion(space.id, 'legacy-q1')], sourceText: source,
      progress: { totalChunks: 2, analyzedChunks: 1, failedChunks: [1] },
    })
    addChunk(store, legacyId, 0, 'done', { analysis: '{"ok":true}' })
    addChunk(store, legacyId, 1, 'failed', { error: 'AI_OUTPUT_TRUNCATED: 模型输出被截断' })
    const legacy = store.getImportBatch(space.id, legacyId)
    assert.equal(legacy.status, 'preview_ready', 'old row status is not rewritten')
    assert.equal(legacy.retryable, true)
    assert.deepEqual(legacy.progress.chunkFailures, [{ index: 1, code: 'AI_OUTPUT_TRUNCATED', message: '模型输出被截断' }])
    assert.equal(store.db.prepare('SELECT status FROM import_batches WHERE id=?').get(legacyId).status, 'preview_ready')
    assert.throws(() => store.commitImport(space.id, legacyId), error => error.code === 'IMPORT_INCOMPLETE')
    assert.equal(store.listQuestions(space.id).total, 0)
    const legacyCommit = store.commitImport(space.id, legacyId, { questions: ['legacy-q1'] }, { allowPartial: true })
    assert.equal(legacyCommit.created.questions.length, 1)
    assert.equal(legacyCommit.batch.status, 'committed')
    assert.equal(legacyCommit.batch.retryable, false)
    assert.match(legacyCommit.batch.retryReason, /已完成/)
    assert.equal(store.listQuestions(space.id).total, 1)
    store.undoImport(space.id, legacyId)
    assert.equal(store.listQuestions(space.id).total, 0)
    assert.equal(store.getImportBatch(space.id, legacyId).status, 'undone')

    const partialId = 'imp_partial'
    addBatch(store, space.id, {
      id: partialId, status: 'partial', questions: [makeQuestion(space.id, 'partial-q1')], sourceText: source,
      progress: { totalChunks: 2, analyzedChunks: 1, failedChunks: [1] },
    })
    addChunk(store, partialId, 0, 'done', { analysis: '{"ok":true}' })
    addChunk(store, partialId, 1, 'failed', { error: 'AI_FAILED: 模型调用没成功' })
    assert.equal(store.getImportBatch(space.id, partialId).retryable, true)
    assert.throws(() => store.commitImport(space.id, partialId), error => error.code === 'IMPORT_INCOMPLETE')
    const partialCommit = store.commitImport(space.id, partialId, { questions: ['partial-q1'] }, { allowPartial: true })
    assert.equal(partialCommit.created.questions.length, 1)
    assert.equal(partialCommit.batch.status, 'committed')
    store.undoImport(space.id, partialId)
    assert.equal(store.listQuestions(space.id).total, 0)

    for (const status of ['blocked', 'failed']) {
      const zeroId = `imp_${status}_zero`
      addBatch(store, space.id, {
        id: zeroId, status, sourceText: source,
        progress: { totalChunks: 1, analyzedChunks: 0, failedChunks: [0] },
      })
      addChunk(store, zeroId, 0, status, { error: 'AI_BUDGET_EXCEEDED: 今日额度已用完' })
      assert.equal(store.getImportBatch(space.id, zeroId).retryable, true)
      assert.throws(() => store.commitImport(space.id, zeroId, undefined, { allowPartial: true }),
        error => error.code === 'IMPORT_NO_SUCCESS')
    }

    const completeId = 'imp_complete'
    addBatch(store, space.id, {
      id: completeId, status: 'preview_ready', questions: [makeQuestion(space.id, 'complete-q1')], sourceText: source,
      progress: { totalChunks: 1, analyzedChunks: 1, failedChunks: [] },
    })
    addChunk(store, completeId, 0, 'done', { analysis: '{"ok":true}' })
    const complete = store.commitImport(space.id, completeId)
    assert.equal(complete.batch.status, 'committed')
    assert.equal(complete.created.questions.length, 1)
    store.undoImport(space.id, completeId)
    assert.equal(store.listQuestions(space.id).total, 0)

    const oldFailedId = 'imp_old_failed_no_source'
    addBatch(store, space.id, {
      id: oldFailedId, status: 'failed', progress: { totalChunks: 1, analyzedChunks: 0, failedChunks: [0] },
    })
    addChunk(store, oldFailedId, 0, 'failed', { error: 'AI_FAILED: 原文缺失' })
    const oldFailed = store.getImportBatch(space.id, oldFailedId)
    assert.equal(oldFailed.retryable, false)
    assert.match(oldFailed.retryReason, /缺少原始/)

    for (const [status, pattern] of [
      ['committed', /已完成/], ['undone', /撤销/], ['cancelled', /取消/], ['paused', /暂停/],
    ]) {
      const terminalId = `imp_terminal_${status}`
      addBatch(store, space.id, { id: terminalId, status })
      const terminal = store.getImportBatch(space.id, terminalId)
      assert.equal(terminal.retryable, false)
      assert.match(terminal.retryReason, pattern)
    }
    const completeNoRetryId = 'imp_complete_no_retry'
    addBatch(store, space.id, { id: completeNoRetryId, status: 'preview_ready', progress: { totalChunks: 1, analyzedChunks: 1, failedChunks: [] } })
    const completeNoRetry = store.getImportBatch(space.id, completeNoRetryId)
    assert.equal(completeNoRetry.retryable, false)
    assert.match(completeNoRetry.retryReason, /没有失败/)

    const resetId = 'imp_reset_failed_blocked'
    addBatch(store, space.id, {
      id: resetId, status: 'blocked', sourceText: source,
      progress: { totalChunks: 3, analyzedChunks: 1, failedChunks: [1], blockedChunks: [2] },
    })
    addChunk(store, resetId, 0, 'done', { analysis: '{"ok":true}' })
    addChunk(store, resetId, 1, 'failed', { error: 'AI_OUTPUT_TRUNCATED: 截断' })
    addChunk(store, resetId, 2, 'blocked', { error: 'AI_BUDGET_EXCEEDED: 额度' })
    store.resetFailedImportChunks(resetId)
    let resetChunks = store.listImportChunks(resetId)
    assert.deepEqual(resetChunks.map(chunk => chunk.status), ['done', 'pending', 'pending'])
    assert.equal(resetChunks[1].error, null)
    assert.equal(resetChunks[2].error, null)
    assert.equal(store.getImportBatch(space.id, resetId).retryable, false, 'stale progress does not make reset chunks retryable')

    const manyId = 'imp_many_failures'
    addBatch(store, space.id, {
      id: manyId, status: 'failed', sourceText: source,
      progress: { totalChunks: 25, analyzedChunks: 0, failedChunks: Array.from({ length: 25 }, (_, index) => index) },
    })
    for (let index = 0; index < 25; index++) {
      addChunk(store, manyId, index, 'failed', { error: `AI_FAILED: 第 ${index + 1} 块失败` })
    }
    const manyFailures = store.getImportBatch(space.id, manyId)
    assert.equal(manyFailures.progress.chunkFailures.length, 20)
    assert.equal(manyFailures.progress.chunkFailures[0].index, 0)
    assert.equal(manyFailures.progress.chunkFailures[19].index, 19)
    resetChunks = store.listImportChunks(legacyId)
    assert.equal(resetChunks[1].status, 'failed', 'unrelated batch chunks are untouched')
  } finally { cleanup() }
})
