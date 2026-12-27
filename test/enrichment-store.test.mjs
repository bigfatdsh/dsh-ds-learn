import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore } from '../src/host/store.ts'

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-enrichment-'))
  const file = path.join(dir, 'learn.sqlite')
  const store = new LearnStore(file)
  return {
    dir, file, store,
    cleanup: () => {
      try { store.close() } catch { /* already closed */ }
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

function numericQuestion(space, key, content, extra = {}) {
  return {
    key, spaceId: space.id, content, type: 'numeric', answer: { type: 'numeric', value: 1 },
    selected: true, ...extra,
  }
}

function commitPreview(store, space, overrides = {}, sourceText) {
  const preview = store.createImportPreview(space.id, {
    spaceId: space.id, sourceName: 'enrichment.txt', sourceKind: 'file', textPreview: '预览',
    summary: '补全测试', engine: 'ai', warnings: [], questions: [], nodes: [], edges: [],
    ...overrides,
  }, sourceText)
  return { batchId: preview.batchId, ...store.commitImport(space.id, preview.batchId) }
}

function addAiQuestion(store, space, content, extra = {}) {
  return store.createQuestion({
    spaceId: space.id, content, type: 'short', answer: { type: 'short' }, aiGenerated: true,
    source: { kind: 'ai', note: 'AI 根据原题生成相似题 · 变式' }, ...extra,
  })
}

test('v10 migration corrects file/share/text provenance while preserving manual and AI variants', () => {
  const h = tempStore()
  let store = h.store
  try {
    const space = store.ensureDefaultSpace()
    const base = {
      spaceId: space.id, type: 'short', answer: { type: 'short' }, aiGenerated: true,
    }
    const qFile = store.createQuestion({ ...base, content: '文件来源原题', source: { kind: 'file', fileName: 'a.pdf' } })
    const qShare = store.createQuestion({ ...base, content: '分享来源原题', source: { kind: 'share', url: 'https://example.com/a' } })
    const qText = store.createQuestion({ ...base, content: '文本来源原题', source: { kind: 'text' } })
    const qManual = store.createQuestion({ ...base, content: '手动原题', aiGenerated: false, source: { kind: 'manual' } })
    const qManualMarkedAi = store.createQuestion({ ...base, content: '手动来源但标记 AI', source: { kind: 'manual' } })
    const qAiVariant = store.createQuestion({ ...base, content: 'AI 变式题', source: { kind: 'ai', note: 'AI 生成变式' } })
    const qBadJson = store.createQuestion({ ...base, content: '非法来源 JSON 题', source: { kind: 'ai', note: 'AI 生成变式' } })
    store.db.prepare("UPDATE questions SET source='not-json' WHERE id=?").run(qBadJson.id)

    store.db.exec('ALTER TABLE import_batches DROP COLUMN enrichment; PRAGMA user_version=9;')
    store.close()
    store = new LearnStore(h.file)

    assert.equal(Number(store.db.prepare('PRAGMA user_version').get().user_version), 10)
    assert.ok(store.db.prepare('PRAGMA table_info(import_batches)').all().some(row => row.name === 'enrichment'))
    for (const q of [qFile, qShare, qText]) {
      assert.equal(store.getQuestion(space.id, q.id).aiGenerated, false, `${q.content} should be a real original question`)
    }
    assert.equal(store.getQuestion(space.id, qManual.id).aiGenerated, false)
    assert.equal(store.getQuestion(space.id, qManualMarkedAi.id).aiGenerated, true, 'manual source is not rewritten')
    assert.equal(store.getQuestion(space.id, qAiVariant.id).aiGenerated, true, 'AI variants stay AI-generated')
    assert.equal(store.getQuestion(space.id, qBadJson.id).aiGenerated, true, 'invalid source JSON is handled defensively')
  } finally {
    try { store.close() } catch { /* already closed */ }
    h.cleanup()
  }
})

test('enrichment metadata round-trips through the batch projection and empty object maps to undefined', () => {
  const h = tempStore()
  try {
    const { store } = h
    const space = store.ensureDefaultSpace()
    const { batchId } = commitPreview(store, space)
    let batch = store.getImportBatch(space.id, batchId)
    assert.equal(batch.enrichment, undefined)
    assert.equal(Object.hasOwn(batch, 'enrichment'), false)

    const enrichment = {
      state: 'running',
      stage: 'answers',
      startedAt: '2026-12-27T10:00:00.000Z',
      updatedAt: '2026-12-27T10:01:00.000Z',
      callsUsed: 2,
      budgetBlocked: false,
      retryable: true,
      message: '正在补全答案',
      answers: { total: 3, filled: 1, conflicts: 1, unresolved: 1, error: '一次补全失败' },
      classification: { total: 3, updated: 2, failed: 0, skipped: 1 },
      similar: { perQuestion: 1, requested: 3, created: 2, duplicates: 0, failed: 1, error: '一次变式失败' },
      extension: { arbitrary: ['合法', 'JSON'] },
    }
    batch = store.setImportEnrichment(space.id, batchId, enrichment)
    assert.deepEqual(batch.enrichment, enrichment)
    const listed = store.listImportBatches(space.id).find(item => item.id === batchId)
    assert.deepEqual(listed.enrichment, enrichment)
    assert.deepEqual(JSON.parse(store.db.prepare('SELECT enrichment FROM import_batches WHERE id=?').get(batchId).enrichment), enrichment)

    batch = store.setImportEnrichment(space.id, batchId, {})
    assert.equal(batch.enrichment, undefined)
    assert.equal(Object.hasOwn(batch, 'enrichment'), false)
    assert.throws(() => store.setImportEnrichment(space.id, 'imp_missing', { state: 'done' }),
      error => error.code === 'IMPORT_NOT_FOUND')
  } finally { h.cleanup() }
})

test('listImportOwnedQuestions returns only live created originals from the selected batch', () => {
  const h = tempStore()
  try {
    const { store } = h
    const space = store.ensureDefaultSpace()
    const committed = commitPreview(store, space, {
      questions: [
        numericQuestion(space, 'q1', '本批原题一'),
        numericQuestion(space, 'q2', '本批原题二'),
      ],
    })
    const [q1, q2] = committed.created.questions
    const aiChild = addAiQuestion(store, space, '本批原题的 AI 相似题', { parentQuestionId: q1 })
    const manualChild = store.createQuestion({
      spaceId: space.id, content: '本批原题的手动子题', type: 'short', answer: { type: 'short' },
      parentQuestionId: q1,
    })
    const outside = store.createQuestion({
      spaceId: space.id, content: '不在本批的题', type: 'short', answer: { type: 'short' },
    })

    let owned = store.listImportOwnedQuestions(space.id, committed.batchId)
    assert.deepEqual(new Set(owned.map(q => q.id)), new Set([q1, q2]))
    assert.equal(owned.length, 2)
    assert.equal(owned.some(q => q.id === aiChild.id || q.id === manualChild.id || q.id === outside.id), false)
    assert.equal(owned.find(q => q.id === q1).content, '本批原题一')

    store.deleteQuestion(space.id, q1)
    owned = store.listImportOwnedQuestions(space.id, committed.batchId)
    assert.deepEqual(owned.map(q => q.id), [q2])
    assert.equal(store.getQuestion(space.id, aiChild.id).parentQuestionId, undefined)
  } finally { h.cleanup() }
})

test('countSimilarChildren counts only AI-source similar children of requested parents', () => {
  const h = tempStore()
  try {
    const { store } = h
    const space = store.ensureDefaultSpace()
    const p1 = store.createQuestion({ spaceId: space.id, content: '父题一', type: 'short', answer: { type: 'short' } })
    const p2 = store.createQuestion({ spaceId: space.id, content: '父题二', type: 'short', answer: { type: 'short' } })
    const p3 = store.createQuestion({ spaceId: space.id, content: '没有相似题', type: 'short', answer: { type: 'short' } })

    addAiQuestion(store, space, '父题一相似一', { parentQuestionId: p1.id })
    addAiQuestion(store, space, '父题一相似二', {
      parentQuestionId: p1.id, source: { kind: 'ai', note: 'AI 根据原题生成相似题 · 第二个变式' },
    })
    addAiQuestion(store, space, '父题一非相似变式', {
      parentQuestionId: p1.id, source: { kind: 'ai', note: 'AI 生成变式' },
    })
    addAiQuestion(store, space, '父题一文件来源子题', { parentQuestionId: p1.id, source: { kind: 'file', note: 'AI 根据原题生成相似题 · 文件伪装' } })
    addAiQuestion(store, space, '父题二相似一', { parentQuestionId: p2.id })
    const badJson = addAiQuestion(store, space, '父题二坏来源子题', { parentQuestionId: p2.id })
    store.db.prepare("UPDATE questions SET source='not-json' WHERE id=?").run(badJson.id)

    const counts = store.countSimilarChildren(space.id, [p1.id, p2.id, p3.id, p1.id])
    assert.deepEqual([...counts.entries()].sort(([a], [b]) => a.localeCompare(b)), [
      [p1.id, 2], [p2.id, 1], [p3.id, 0],
    ].sort(([a], [b]) => a.localeCompare(b)))
    assert.equal(counts.size, 3)
    assert.equal(store.countSimilarChildren(space.id, []).size, 0)
  } finally { h.cleanup() }
})

test('updateQuestion keeps explicit AI answer completion metadata on answer edits and type switches', () => {
  const h = tempStore()
  try {
    const { store } = h
    const space = store.ensureDefaultSpace()
    const verifiedAt = '2026-12-27T10:30:00.000Z'
    const q = store.createQuestion({
      spaceId: space.id, content: '等待 AI 补全答案的题', type: 'short', answer: { type: 'short' },
      answerSource: 'missing', status: 'needs_review',
    })
    const updated = store.updateQuestion(space.id, q.id, {
      type: 'numeric', answer: { type: 'numeric', value: 42 }, answerText: '42',
      answerSource: 'ai_verified', answerStatus: 'ready', answerConfidence: 0.93,
      answerVerifiedAt: verifiedAt, answerReasoning: '两次独立求解一致', answerDraft: '第一次作答草稿',
      answerEvidence: '步骤依据', answerRef: 'ai-verification-ref',
      status: 'active', subject: '数学', difficulty: 4, tags: ['AI 补全', '高等数学'], explanation: '补全后的解析',
    })
    assert.equal(updated.type, 'numeric')
    assert.equal(updated.answerText, '42')
    assert.equal(updated.answerSource, 'ai_verified')
    assert.equal(updated.answerStatus, 'ready')
    assert.equal(updated.answerConfidence, 0.93)
    assert.equal(updated.answerVerifiedAt, verifiedAt)
    assert.equal(updated.answerReasoning, '两次独立求解一致')
    assert.equal(updated.answerDraft, '第一次作答草稿')
    assert.equal(updated.answerEvidence, '步骤依据')
    assert.equal(updated.answerRef, 'ai-verification-ref')
    assert.equal(updated.status, 'active')
    assert.equal(updated.subject, '数学')
    assert.equal(updated.difficulty, 4)
    assert.deepEqual(updated.tags, ['AI 补全', '高等数学'])
    assert.equal(updated.explanation, '补全后的解析')

    const conflict = store.createQuestion({
      spaceId: space.id, content: '两次 AI 解答冲突的题', type: 'short', answer: { type: 'short' },
      answerSource: 'missing', status: 'needs_review',
    })
    const conflicted = store.updateQuestion(space.id, conflict.id, {
      answerText: '40 或 42', answerSource: 'ai_conflict', answerStatus: 'needs_review', answerConfidence: 0.5,
      answerVerifiedAt: verifiedAt, answerReasoning: '两次独立求解不一致', status: 'needs_review',
    })
    assert.equal(conflicted.answerSource, 'ai_conflict')
    assert.equal(conflicted.answerStatus, 'needs_review')
    assert.equal(conflicted.answerConfidence, 0.5)
    assert.equal(conflicted.answerReasoning, '两次独立求解不一致')
    assert.equal(conflicted.status, 'needs_review')
  } finally { h.cleanup() }
})
