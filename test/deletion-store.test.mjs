import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore } from '../src/host/store.ts'

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-deletion-'))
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

function makePreview(store, space, overrides = {}, sourceText) {
  return store.createImportPreview(space.id, {
    spaceId: space.id, sourceName: 'deletion.txt', sourceKind: 'file', textPreview: '预览文本',
    summary: '测试导入', engine: 'ai', warnings: [], questions: [], nodes: [], edges: [],
    ...overrides,
  }, sourceText)
}

function numericQuestion(space, key, content, extra = {}) {
  return {
    key, spaceId: space.id, content, type: 'numeric', answer: { type: 'numeric', value: 1 },
    selected: true, ...extra,
  }
}

function commitPreview(store, space, overrides = {}, sourceText) {
  const preview = makePreview(store, space, overrides, sourceText)
  const result = store.commitImport(space.id, preview.batchId)
  return { batchId: preview.batchId, ...result }
}

test('v9 migration backfills ownership from documents, entity sources and commit audits defensively', () => {
  const h = tempStore()
  let store = h.store
  try {
    const space = store.ensureDefaultSpace()
    const preview = store.createImportPreview(space.id, {
      spaceId: space.id, sourceName: 'legacy.txt', sourceKind: 'file', textPreview: '', summary: '',
      engine: 'local', warnings: [], questions: [], nodes: [], edges: [],
    })
    const batchId = preview.batchId
    store.db.exec('DROP TABLE import_batch_items; ALTER TABLE ai_jobs DROP COLUMN hidden_at; ALTER TABLE import_batches DROP COLUMN enrichment; PRAGMA user_version=8;')
    const legacySource = '旧批次唯一资料.pdf'
    store.db.prepare('UPDATE import_batches SET source_name=?, created_at=?, updated_at=? WHERE id=?')
      .run(legacySource, '2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z', batchId)
    const insertLegacyJob = store.db.prepare(
      'INSERT INTO ai_jobs(id, space_id, kind, status, summary, params, model, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
    )
    insertLegacyJob.run(
      'job_map_old', space.id, 'import.analyze', 'done', `识别导入文档「${legacySource}」`, '{}', 'model',
      '2026-01-01T00:30:00.000Z',
    )
    insertLegacyJob.run(
      'job_unmap_old', space.id, 'import.analyze', 'done', `识别导入文档「${legacySource}」`, '{}', 'model',
      '2026-01-01T02:30:00.000Z',
    )

    const docDirect = store.createKnowledgeDoc({
      spaceId: space.id, title: '导入资料', kind: 'text', tags: [], text: 'existing doc body', importBatchId: batchId,
    })
    const questionSource = store.createQuestion({
      spaceId: space.id, content: '来源题', type: 'short', answer: { type: 'short' },
      source: { kind: 'file', batchId },
    })
    const nodeSource = store.createNode({
      spaceId: space.id, title: '来源节点', kind: 'concept', source: { kind: 'file', batchId },
    })
    const questionAudit = store.createQuestion({
      spaceId: space.id, content: '审计题', type: 'short', answer: { type: 'short' },
    })
    const nodeAudit = store.createNode({ spaceId: space.id, title: '审计节点', kind: 'concept' })
    const nodeEnd = store.createNode({ spaceId: space.id, title: '审计边终点', kind: 'concept' })
    const edgeAudit = store.createEdge({ spaceId: space.id, from: nodeAudit.id, to: nodeEnd.id, relation: 'related' })
    const docAudit = store.createKnowledgeDoc({
      spaceId: space.id, title: '审计资料', kind: 'text', tags: [], text: 'audit doc body',
    })
    store.recordAudit(space.id, 'import.commit', '旧提交审计', {
      batchId,
      created: {
        questions: [questionAudit.id], nodes: [nodeAudit.id], edges: [edgeAudit.id], documents: [docAudit.id],
      },
    }, 'import', batchId)

    const badSourceQuestion = store.createQuestion({
      spaceId: space.id, content: '非法来源题', type: 'short', answer: { type: 'short' },
    })
    store.db.prepare("UPDATE questions SET source='not-json' WHERE id=?").run(badSourceQuestion.id)
    store.db.prepare('INSERT INTO audit(id,space_id,at,kind,entity,entity_id,summary,diff) VALUES(?,?,?,?,?,?,?,?)')
      .run('au_invalid_v9', space.id, new Date().toISOString(), 'import.commit', 'import', batchId, '坏审计', 'not-json')
    store.close()

    store = new LearnStore(h.file)
    assert.equal(Number(store.db.prepare('PRAGMA user_version').get().user_version), 12)
    assert.ok(store.db.prepare('PRAGMA table_info(ai_jobs)').all().some(row => row.name === 'hidden_at'))
    assert.ok(store.db.prepare("PRAGMA index_list('import_batch_items')").all()
      .some(row => row.name === 'idx_import_batch_items_entity'))
    const rows = store.db.prepare(
      'SELECT batch_id, entity_kind, entity_id, relation FROM import_batch_items WHERE batch_id=?',
    ).all(batchId)
    const keys = new Set(rows.map(row => `${row.entity_kind}:${row.entity_id}`))
    for (const key of [
      `document:${docDirect.id}`,
      `question:${questionSource.id}`,
      `node:${nodeSource.id}`,
      `question:${questionAudit.id}`,
      `node:${nodeAudit.id}`,
      `edge:${edgeAudit.id}`,
      `document:${docAudit.id}`,
    ]) assert.ok(keys.has(key), `missing backfilled ownership ${key}`)
    assert.equal(keys.has(`question:${badSourceQuestion.id}`), false)
    assert.equal(rows.length, 7)
    assert.ok(rows.every(row => row.batch_id === batchId && row.relation === 'created'))
    const owned = store.ownedImportItems(batchId)
    assert.deepEqual(new Set(owned.questions), new Set([questionSource.id, questionAudit.id]))
    assert.deepEqual(new Set(owned.nodes), new Set([nodeSource.id, nodeAudit.id]))
    assert.deepEqual(new Set(owned.edges), new Set([edgeAudit.id]))
    assert.deepEqual(new Set(owned.documents), new Set([docDirect.id, docAudit.id]))
    assert.equal(store.db.prepare('SELECT batch_id FROM ai_jobs WHERE id=?').get('job_map_old').batch_id, batchId)
    assert.equal(store.db.prepare('SELECT batch_id FROM ai_jobs WHERE id=?').get('job_unmap_old').batch_id, null)
    store.close()
  } finally {
    try { store.close() } catch { /* already closed */ }
    h.cleanup()
  }
})

test('commit records implicit concept nodes and undo cleans live owned content', () => {
  const h = tempStore()
  try {
    const { store } = h
    const space = store.ensureDefaultSpace()
    const committed = commitPreview(store, space, {
      sourceName: 'implicit.txt',
      questions: [numericQuestion(space, 'q1', '隐式节点题目', { knowledgeTitles: ['隐式知识点'] })],
      documentPlan: { title: '隐式资料', kind: 'file', tags: [], chunkCount: 1 },
    }, '隐式导入的完整原文内容')
    const batchId = committed.batchId
    assert.equal(committed.created.questions.length, 1)
    assert.equal(committed.created.nodes.length, 1)
    assert.equal(committed.created.documents.length, 1)
    const questionId = committed.created.questions[0]
    const nodeId = committed.created.nodes[0]
    const docId = committed.created.documents[0]
    assert.equal(store.getNode(space.id, nodeId).title, '隐式知识点')

    let owned = store.ownedImportItems(batchId)
    assert.deepEqual(owned.questions, [questionId])
    assert.deepEqual(owned.nodes, [nodeId])
    assert.deepEqual(owned.documents, [docId])
    let batch = store.getImportBatch(space.id, batchId)
    assert.deepEqual(batch.liveCounts, { questions: 1, nodes: 1, edges: 0, documents: 1 })
    assert.equal(batch.counts.questions, 1)
    assert.equal(batch.counts.nodes, 1)
    assert.equal(batch.counts.documents, 1)

    const questionDelete = store.deleteQuestion(space.id, questionId)
    assert.equal(questionDelete.ok, true)
    batch = store.getImportBatch(space.id, batchId)
    assert.deepEqual(batch.liveCounts, { questions: 0, nodes: 1, edges: 0, documents: 1 })
    assert.equal(batch.counts.questions, 1, 'counts remains the historical snapshot')

    store.deleteKnowledgeDoc(space.id, docId)
    batch = store.getImportBatch(space.id, batchId)
    assert.deepEqual(batch.liveCounts, { questions: 0, nodes: 1, edges: 0, documents: 0 })
    assert.equal(batch.counts.documents, 1)

    store.undoImport(space.id, batchId)
    assert.equal(store.listNodes(space.id).length, 0, 'the implicit concept node is removed by undo')
    batch = store.getImportBatch(space.id, batchId)
    assert.equal(batch.status, 'undone')
    assert.deepEqual(batch.liveCounts, { questions: 0, nodes: 0, edges: 0, documents: 0 })
    assert.equal(batch.counts.nodes, 1)
    assert.ok(store.listAudit(space.id, 20).some(audit => audit.kind === 'import.undo' && audit.entityId === batchId))
  } finally { h.cleanup() }
})

test('blockers leave every owned row intact; only a record-only committed deletion can proceed', () => {
  const h = tempStore()
  try {
    const { store } = h
    const space = store.ensureDefaultSpace()
    const committed = commitPreview(store, space, {
      sourceName: 'blocked.txt',
      nodes: [
        { key: 'n1', spaceId: space.id, title: '受保护节点', kind: 'concept', selected: true },
        { key: 'n2', spaceId: space.id, title: '第二节点', kind: 'concept', selected: true },
      ],
      edges: [{ key: 'e1', fromKey: 'n1', toKey: 'n2', relation: 'related', selected: true }],
      questions: [
        numericQuestion(space, 'q1', '受保护题一', { knowledgeTitles: ['受保护节点'] }),
        numericQuestion(space, 'q2', '受保护题二'),
      ],
      documentPlan: { title: '受保护资料', kind: 'file', tags: [], chunkCount: 1 },
    }, '严禁误删的来源正文')
    const batchId = committed.batchId
    const [q1, q2] = committed.created.questions
    const [n1, n2] = committed.created.nodes
    const [edgeOwned] = committed.created.edges
    const [docId] = committed.created.documents

    store.recordAttempt(space.id, { questionId: q1, answer: { text: '1' } })
    store.createQuiz(space.id, { count: 1, timeLimitSec: 300, mode: 'basic' }, { questionIds: [q1] })
    const questionExternal = store.createQuestion({
      spaceId: space.id, content: '外部关联题', type: 'short', answer: { type: 'short' }, knowledgeNodeIds: [n1],
    })
    const childExternal = store.createNode({ spaceId: space.id, title: '外部子节点', parentId: n1 })
    const nodeExternal = store.createNode({ spaceId: space.id, title: '外部边的另一个节点' })
    const edgeExternal = store.createEdge({ spaceId: space.id, from: n1, to: nodeExternal.id, relation: 'related' })
    const job = store.createAiJob({
      spaceId: space.id, kind: 'import.analyze', summary: '引用检查任务', batchId, runId: 'run-blocked',
      stage: 'structured', params: { inputPreview: '不能忘记的输入', maxTokens: 1000 },
    })

    const impact = store.getImportDeleteImpact(space.id, batchId, true)
    assert.deepEqual(impact.counts, { questions: 2, nodes: 2, edges: 1, documents: 1 })
    assert.equal(impact.fileExists, true)
    assert.equal(impact.answerRefs, 0)
    assert.equal(impact.aiJobs, 1)
    assert.equal(impact.canDeleteContent, false)
    assert.equal(impact.canUndo, false)
    assert.equal(impact.canDeleteRecord, true)
    assert.ok(impact.blockers.some(b => b.kind === 'question' && b.entityId === q1 && b.count === 1 && /作答/.test(b.message)))
    assert.ok(impact.blockers.some(b => b.kind === 'question' && b.entityId === q1 && /测验引用/.test(b.message)))
    assert.ok(impact.blockers.some(b => b.kind === 'node' && b.entityId === n1 && /其他题目关联/.test(b.message)))
    assert.ok(impact.blockers.some(b => b.kind === 'node' && b.entityId === n1 && /下级知识点/.test(b.message)))
    assert.ok(impact.blockers.some(b => b.kind === 'node' && b.entityId === n1 && /知识关系引用/.test(b.message)))
    assert.match(impact.messages.join('|'), /隐藏 1 条 AI 分析任务记录并脱敏/)
    assert.match(impact.messages.join('|'), /当日调用额度保持不变/)

    assert.throws(() => store.undoImport(space.id, batchId),
      error => error.code === 'IMPORT_DELETE_BLOCKED' && Array.isArray(error.details?.blockers) && error.details.blockers.length >= 5)
    assert.equal(store.getImportBatch(space.id, batchId).status, 'committed')
    assert.equal(store.getQuestion(space.id, q1).id, q1)
    assert.equal(store.getQuestion(space.id, q2).id, q2)
    assert.equal(store.getNode(space.id, n1).id, n1)
    assert.equal(store.getNode(space.id, n2).id, n2)
    assert.ok(store.listEdges(space.id).some(edge => edge.id === edgeOwned))
    assert.ok(store.listEdges(space.id).some(edge => edge.id === edgeExternal.id))
    assert.equal(store.getKnowledgeDoc(space.id, docId).id, docId)
    assert.equal(store.getQuestionDeleteImpact(space.id, q1).attempts, 1)
    assert.equal(store.getQuestionDeleteImpact(space.id, q1).quizItems, 1)
    assert.equal(store.getImportBatch(space.id, batchId).liveCounts.questions, 2)
    assert.equal(store.listAudit(space.id, 50).some(audit => audit.kind === 'import.undo'), false)

    assert.throws(() => store.deleteImportRecord(space.id, batchId, true),
      error => error.code === 'IMPORT_DELETE_BLOCKED')
    assert.equal(store.getImportBatch(space.id, batchId).id, batchId)
    assert.equal(store.listAiJobs(space.id).some(item => item.id === job.id), true)

    const recordOnly = store.deleteImportRecord(space.id, batchId, false)
    assert.deepEqual(recordOnly.deletedContent, { questions: 0, nodes: 0, edges: 0, documents: 0 })
    assert.equal(recordOnly.hiddenAiJobs, 1)
    assert.throws(() => store.getImportBatch(space.id, batchId), error => error.code === 'IMPORT_NOT_FOUND')
    assert.equal(store.getQuestion(space.id, q1).id, q1)
    assert.equal(store.getQuestion(space.id, q2).id, q2)
    assert.equal(store.getQuestion(space.id, questionExternal.id).id, questionExternal.id)
    assert.equal(store.getNode(space.id, n1).id, n1)
    assert.equal(store.getNode(space.id, n2).id, n2)
    assert.equal(store.getNode(space.id, childExternal.id).parentId, n1)
    assert.ok(store.listEdges(space.id).some(edge => edge.id === edgeExternal.id))
    assert.equal(store.getKnowledgeDoc(space.id, docId).id, docId)
    assert.equal(store.db.prepare('SELECT import_batch_id FROM knowledge_docs WHERE id=?').get(docId).import_batch_id, null)
    assert.equal(store.listAiJobs(space.id).some(item => item.id === job.id), false)
    assert.equal(store.getQuestionDeleteImpact(space.id, q1).attempts, 1)
    assert.equal(store.getQuestionDeleteImpact(space.id, q1).quizItems, 1)
  } finally { h.cleanup() }
})

test('content deletion clears answer refs, scrubs AI jobs and keeps quota accounting intact', () => {
  const h = tempStore()
  try {
    const { store } = h
    const space = store.ensureDefaultSpace()
    const committed = commitPreview(store, space, {
      sourceName: 'cleanup.txt',
      nodes: [
        { key: 'n1', spaceId: space.id, title: '清理节点', kind: 'concept', selected: true },
        { key: 'n2', spaceId: space.id, title: '清理节点二', kind: 'concept', selected: true },
      ],
      edges: [{ key: 'e1', fromKey: 'n1', toKey: 'n2', relation: 'related', selected: true }],
      questions: [numericQuestion(space, 'q1', '清理题目', { knowledgeTitles: ['清理节点'] })],
      documentPlan: { title: '清理资料', kind: 'file', tags: [], chunkCount: 1 },
    }, '绝不能出现在审计中的来源正文')
    const batchId = committed.batchId
    const questionId = committed.created.questions[0]
    const nodeIds = committed.created.nodes
    const edgeId = committed.created.edges[0]
    const docId = committed.created.documents[0]

    const referencing = store.createQuestion({
      spaceId: space.id, content: '引用资料的题目', type: 'short', answer: { type: 'short' },
      answerRef: JSON.stringify({ matchedFrom: 'knowledge_base', knowledgeDocId: docId, knowledgeDocTitle: '清理资料' }),
      answerEvidence: '原始出处证据',
    })
    const invalidRef = store.createQuestion({
      spaceId: space.id, content: '引用坏数据的题目', type: 'short', answer: { type: 'short' }, answerRef: 'not-json',
    })
    const childVariant = store.createQuestion({
      spaceId: space.id, content: '应保留的导入子题', type: 'short', answer: { type: 'short' }, parentQuestionId: questionId,
    })
    const reportQuestion = store.createQuestion({
      spaceId: space.id, content: '导入报告节点题', type: 'numeric', answer: { type: 'numeric', value: 1 },
    })
    const reportQuiz = store.createQuiz(space.id, { count: 1, timeLimitSec: 300, mode: 'basic' }, { questionIds: [reportQuestion.id] })
    store.db.prepare('UPDATE quiz_items SET knowledge_node_ids=? WHERE quiz_id=?').run(JSON.stringify(nodeIds), reportQuiz.id)
    const oldReportAt = '2026-01-01T00:00:00.000Z'
    const report = {
      score: 1, total: 1, accuracy: 1, durationMs: 50, correctCount: 1, wrongCount: 0, pendingCount: 0,
      byKnowledge: nodeIds.map(nodeId => ({ nodeId, title: '清理节点', correct: 1, total: 1, rate: 1 })),
      masteryDelta: nodeIds.map(nodeId => ({ nodeId, title: '清理节点', before: 0.2, after: 0.6, delta: 0.4 })),
      errorTags: [], headline: '导入清理后保留报告', aiAnalysis: '保留分析',
    }
    store.db.prepare('INSERT INTO quiz_reports(quiz_id,report,created_at,updated_at) VALUES(?,?,?,?)')
      .run(reportQuiz.id, JSON.stringify(report), oldReportAt, oldReportAt)
    const firstJob = store.createAiJob({
      spaceId: space.id, kind: 'import.analyze', summary: '包含机密摘要', batchId, runId: 'run-clean',
      stage: 'structured', params: {
        inputPreview: '机密输入片段', stage: 'structured', maxTokens: 6000, reasoningEffort: 'low',
        reasoningEffortRequested: 'requested', reasoningEffortFallback: 'fallback',
        batchId, runId: 'run-clean', unknownParam: '未知敏感参数',
      },
    })
    store.updateAiJob(firstJob.id, {
      status: 'failed',
      error: '机密错误原文及正文',
      result: {
        ok: false, code: 'AI_OUTPUT_TRUNCATED', partialText: '机密输出片段', finishKind: 'max-tokens',
        usage: { inputTokens: 10, outputTokens: 20, reasoningTokens: 3, hiddenToken: '机密嵌套用量' },
        maxTokens: 6000, reasoningEffort: 'low', reasoningEffortRequested: 'requested', reasoningEffortFallback: 'fallback',
        partialChars: 42, reasoningChars: 7, unknownSensitive: '未知结果敏感字段', batchId, runId: 'run-clean',
        inputPreview: '机密结果输入', error: '机密结果错误', reasoningText: '机密原始推理', secretToken: '机密额外字段',
      },
    })
    const secondJob = store.createAiJob({ spaceId: space.id, kind: 'import.analyze', summary: '第二个任务', batchId })
    const otherJob = store.createAiJob({ spaceId: space.id, kind: 'other', summary: '不相关任务' })
    const usedBefore = store.countAiJobsToday()

    const impact = store.getImportDeleteImpact(space.id, batchId)
    assert.deepEqual(impact.counts, { questions: 1, nodes: 2, edges: 1, documents: 1 })
    assert.equal(impact.answerRefs, 1)
    assert.equal(impact.aiJobs, 2)
    assert.ok(impact.messages.some(message => /隐藏 2 条 AI 分析任务/.test(message)))
    assert.ok(impact.messages.some(message => /1 条答案出处引用/.test(message)))
    assert.equal(impact.canDeleteContent, true)
    assert.equal(impact.canUndo, true)
    assert.equal(impact.canDeleteRecord, true)

    const result = store.deleteImportRecord(space.id, batchId, true)
    assert.deepEqual(result.deletedContent, { questions: 1, nodes: 2, edges: 1, documents: 1 })
    assert.equal(result.clearedAnswerRefs, 1)
    assert.equal(result.hiddenAiJobs, 2)
    assert.equal(store.countAiJobsToday(), usedBefore, 'hidden jobs still count toward the daily quota')
    assert.throws(() => store.getImportBatch(space.id, batchId), error => error.code === 'IMPORT_NOT_FOUND')

    assert.equal(store.listQuestions(space.id, { limit: 100 }).items.some(q => q.id === questionId), false)
    for (const nodeId of nodeIds) {
      assert.throws(() => store.getNode(space.id, nodeId), error => error.code === 'NODE_NOT_FOUND')
    }
    assert.equal(store.listEdges(space.id).some(edge => edge.id === edgeId), false)
    assert.throws(() => store.getKnowledgeDoc(space.id, docId), error => error.code === 'KNOWLEDGE_NOT_FOUND')
    const cleared = store.getQuestion(space.id, referencing.id)
    assert.equal(cleared.answerRef, undefined)
    assert.equal(cleared.answerEvidence, undefined)
    assert.equal(store.getQuestion(space.id, invalidRef.id).answerRef, 'not-json')
    assert.equal(store.getQuestion(space.id, childVariant.id).parentQuestionId, undefined)
    const reportSnapshot = JSON.parse(store.db.prepare('SELECT knowledge_node_ids FROM quiz_items WHERE quiz_id=?').get(reportQuiz.id).knowledge_node_ids)
    assert.deepEqual(reportSnapshot, [])
    const reportRow = store.db.prepare('SELECT report, updated_at FROM quiz_reports WHERE quiz_id=?').get(reportQuiz.id)
    const reportAfter = JSON.parse(reportRow.report)
    assert.deepEqual(reportAfter.byKnowledge, [])
    assert.deepEqual(reportAfter.masteryDelta, [])
    assert.equal(reportAfter.headline, report.headline)
    assert.equal(reportAfter.aiAnalysis, report.aiAnalysis)
    assert.notEqual(reportRow.updated_at, oldReportAt)

    assert.equal(store.countAiJobsByBatch(batchId), 0)
    assert.equal(store.listAiJobs(space.id).some(job => job.id === firstJob.id || job.id === secondJob.id), false)
    assert.equal(store.listAiJobs(space.id).some(job => job.id === otherJob.id), true)
    const raw = store.db.prepare('SELECT * FROM ai_jobs WHERE id=?').get(firstJob.id)
    assert.ok(raw.hidden_at)
    assert.equal(raw.batch_id, null)
    assert.equal(raw.run_id, null)
    assert.equal(raw.error, null)
    assert.equal(raw.summary, '导入分析任务（来源记录已删除）')
    for (const secret of [
      '包含机密摘要', '机密输入片段', '未知敏感参数', '机密错误原文及正文', '机密输出片段',
      '机密嵌套用量', '未知结果敏感字段', '机密结果输入', '机密结果错误', '机密原始推理', '机密额外字段',
    ]) assert.equal(JSON.stringify(raw).includes(secret), false, `scrubbed AI job row still contains ${secret}`)
    const savedParams = JSON.parse(raw.params)
    assert.deepEqual(Object.keys(savedParams).sort(), [
      'maxTokens', 'reasoningEffort', 'reasoningEffortFallback', 'reasoningEffortRequested', 'stage',
    ])
    assert.equal(savedParams.stage, 'structured')
    assert.equal(savedParams.maxTokens, 6000)
    assert.equal(savedParams.reasoningEffort, 'low')
    const savedResult = JSON.parse(raw.result)
    assert.deepEqual(Object.keys(savedResult).sort(), [
      'code', 'finishKind', 'maxTokens', 'ok', 'partialChars', 'reasoningChars', 'reasoningEffort',
      'reasoningEffortFallback', 'reasoningEffortRequested', 'usage',
    ])
    assert.deepEqual(savedResult.usage, { inputTokens: 10, outputTokens: 20, reasoningTokens: 3 })
    assert.equal(savedResult.finishKind, 'max-tokens')
    assert.equal(savedResult.partialChars, 42)
    assert.equal(savedResult.reasoningChars, 7)
    const hiddenView = store.getAiJob(firstJob.id)
    assert.equal(hiddenView.batchId, undefined)
    assert.equal(hiddenView.summary, raw.summary)
    assert.equal(hiddenView.usage.inputTokens, 10)

    const audit = store.listAudit(space.id, 20).find(item => item.kind === 'import.delete')
    assert.ok(audit)
    assert.equal(audit.entityId, batchId)
    const auditText = JSON.stringify(audit.diff)
    assert.match(auditText, /"removeContent":true/)
    assert.match(auditText, /"hiddenAiJobs":2/)
    assert.match(auditText, /"detachedChildren":1/)
    assert.equal(auditText.includes('绝不能出现在审计中的来源正文'), false)
    assert.equal(auditText.includes('机密'), false)
  } finally { h.cleanup() }
})

test('deleteImportRecord handles undone residuals, blocked residuals and active imports', () => {
  const h = tempStore()
  try {
    const { store } = h
    const space = store.ensureDefaultSpace()

    const first = commitPreview(store, space, {
      questions: [numericQuestion(space, 'q1', '已撤销残留内容题')],
    }, '残留来源')
    store.db.prepare("UPDATE import_batches SET status='undone' WHERE id=?").run(first.batchId)
    let impact = store.getImportDeleteImpact(space.id, first.batchId)
    assert.equal(impact.status, 'undone')
    assert.equal(impact.canDeleteRecord, true)
    assert.equal(impact.canDeleteContent, true)
    assert.equal(impact.canUndo, false)
    const cleaned = store.deleteImportRecord(space.id, first.batchId, false)
    assert.equal(cleaned.deletedContent.questions, 1)
    assert.equal(store.listQuestions(space.id, { limit: 100 }).items.length, 0)
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM import_batch_items WHERE batch_id=?').get(first.batchId).n, 0)

    const second = commitPreview(store, space, {
      questions: [numericQuestion(space, 'q2', '已撤销残留阻断题')],
    }, '被引用残留来源')
    store.db.prepare("UPDATE import_batches SET status='undone' WHERE id=?").run(second.batchId)
    const blockedQuestion = second.created.questions[0]
    store.recordAttempt(space.id, { questionId: blockedQuestion, answer: { text: '1' } })
    impact = store.getImportDeleteImpact(space.id, second.batchId)
    assert.equal(impact.status, 'undone')
    assert.equal(impact.canDeleteRecord, false)
    assert.equal(impact.canDeleteContent, false)
    assert.equal(impact.canUndo, false)
    assert.throws(() => store.deleteImportRecord(space.id, second.batchId, false),
      error => error.code === 'IMPORT_DELETE_BLOCKED')
    assert.equal(store.getImportBatch(space.id, second.batchId).id, second.batchId)
    assert.equal(store.getQuestion(space.id, blockedQuestion).id, blockedQuestion)
    store.db.prepare('DELETE FROM attempts WHERE question_id=?').run(blockedQuestion)
    const cleanedBlocked = store.deleteImportRecord(space.id, second.batchId, false)
    assert.equal(cleanedBlocked.deletedContent.questions, 1)
    assert.throws(() => store.getQuestion(space.id, blockedQuestion), error => error.code === 'QUESTION_NOT_FOUND')

    const failed = commitPreview(store, space, {
      questions: [numericQuestion(space, 'q3', '失败批次残留阻断题')],
    }, '失败批次残留来源')
    store.db.prepare("UPDATE import_batches SET status='failed' WHERE id=?").run(failed.batchId)
    const failedQuestion = failed.created.questions[0]
    store.recordAttempt(space.id, { questionId: failedQuestion, answer: { text: '1' } })
    impact = store.getImportDeleteImpact(space.id, failed.batchId)
    assert.equal(impact.status, 'failed')
    assert.equal(impact.canDeleteRecord, false)
    assert.equal(impact.canDeleteContent, false)
    assert.throws(() => store.deleteImportRecord(space.id, failed.batchId, false),
      error => error.code === 'IMPORT_DELETE_BLOCKED')
    assert.equal(store.getImportBatch(space.id, failed.batchId).id, failed.batchId)

    const activePreview = makePreview(store, space, { questions: [] })
    store.updateImportJob(space.id, activePreview.batchId, { status: 'paused' })
    impact = store.getImportDeleteImpact(space.id, activePreview.batchId)
    assert.equal(impact.status, 'paused')
    assert.equal(impact.canDeleteRecord, false)
    assert.equal(impact.canDeleteContent, false)
    assert.equal(impact.canUndo, false)
    assert.match(impact.messages.join('|'), /任务仍在运行或已暂停/)
    assert.throws(() => store.deleteImportRecord(space.id, activePreview.batchId, false),
      error => error.code === 'IMPORT_BUSY')
    assert.equal(store.getImportBatch(space.id, activePreview.batchId).status, 'paused')
  } finally { h.cleanup() }
})

test('question deletion detaches child variants and blocks attempts or quiz references', () => {
  const h = tempStore()
  try {
    const { store } = h
    const space = store.ensureDefaultSpace()
    const parent = store.createQuestion({
      spaceId: space.id, content: '待删除父题', type: 'short', answer: { type: 'short' }, knowledgeTitles: ['题目关联节点'],
    })
    const child = store.createQuestion({
      spaceId: space.id, content: '待保留子题', type: 'short', answer: { type: 'short' }, parentQuestionId: parent.id,
    })
    const parentImpact = store.getQuestionDeleteImpact(space.id, parent.id)
    assert.deepEqual({
      attempts: parentImpact.attempts, quizItems: parentImpact.quizItems, childQuestions: parentImpact.childQuestions,
      nodeLinks: parentImpact.nodeLinks, canDelete: parentImpact.canDelete,
    }, { attempts: 0, quizItems: 0, childQuestions: 1, nodeLinks: 1, canDelete: true })
    assert.deepEqual(parentImpact.blockers, [])
    const removed = store.deleteQuestion(space.id, parent.id)
    assert.deepEqual(removed, { ok: true, questionId: parent.id, detachedChildren: 1 })
    assert.throws(() => store.getQuestion(space.id, parent.id), error => error.code === 'QUESTION_NOT_FOUND')
    assert.equal(store.getQuestion(space.id, child.id).parentQuestionId, undefined)
    assert.equal(store.listNodes(space.id).length, 1)
    assert.ok(store.listAudit(space.id, 20).some(audit => audit.kind === 'question.delete' && audit.entityId === parent.id))

    const attempted = store.createQuestion({
      spaceId: space.id, content: '有作答的题目', type: 'numeric', answer: { type: 'numeric', value: 1 },
    })
    store.recordAttempt(space.id, { questionId: attempted.id, answer: { text: '1' } })
    const attemptImpact = store.getQuestionDeleteImpact(space.id, attempted.id)
    assert.equal(attemptImpact.attempts, 1)
    assert.equal(attemptImpact.canDelete, false)
    assert.ok(attemptImpact.blockers.some(message => /作答/.test(message)))
    assert.throws(() => store.deleteQuestion(space.id, attempted.id),
      error => error.code === 'QUESTION_IN_USE' && error.details?.impact?.attempts === 1)
    assert.equal(store.getQuestion(space.id, attempted.id).id, attempted.id)

    const quizzed = store.createQuestion({
      spaceId: space.id, content: '进入测验的题目', type: 'numeric', answer: { type: 'numeric', value: 1 },
    })
    store.createQuiz(space.id, { count: 1, timeLimitSec: 300, mode: 'basic' }, { questionIds: [quizzed.id] })
    const quizImpact = store.getQuestionDeleteImpact(space.id, quizzed.id)
    assert.equal(quizImpact.quizItems, 1)
    assert.equal(quizImpact.canDelete, false)
    assert.ok(quizImpact.blockers.some(message => /测验引用/.test(message)))
    assert.throws(() => store.deleteQuestion(space.id, quizzed.id),
      error => error.code === 'QUESTION_IN_USE' && error.details?.impact?.quizItems === 1)
    assert.equal(store.getQuestion(space.id, quizzed.id).id, quizzed.id)
  } finally { h.cleanup() }
})

test('knowledge doc deletion clears matching answer provenance and leaves invalid or unrelated refs alone', () => {
  const h = tempStore()
  try {
    const { store } = h
    const space = store.ensureDefaultSpace()
    const doc = store.createKnowledgeDoc({
      spaceId: space.id, title: '待删除资料', kind: 'text', tags: [], text: '资料正文。'.repeat(900),
    })
    const otherDoc = store.createKnowledgeDoc({
      spaceId: space.id, title: '应保留资料', kind: 'text', tags: [], text: '另一份资料正文',
    })
    const referencing = store.createQuestion({
      spaceId: space.id, content: '引用待删除资料', type: 'short', answer: { type: 'short' },
      answerRef: JSON.stringify({ matchedFrom: 'knowledge_base', knowledgeDocId: doc.id, knowledgeOrdinal: 2 }),
      answerEvidence: '匹配证据',
    })
    const otherReference = store.createQuestion({
      spaceId: space.id, content: '引用其他资料', type: 'short', answer: { type: 'short' },
      answerRef: JSON.stringify({ matchedFrom: 'knowledge_base', knowledgeDocId: otherDoc.id }),
      answerEvidence: '其他证据',
    })
    const invalidReference = store.createQuestion({
      spaceId: space.id, content: '引用坏 JSON', type: 'short', answer: { type: 'short' }, answerRef: 'not-json',
    })
    const impact = store.getKnowledgeDocDeleteImpact(space.id, doc.id)
    assert.equal(impact.docId, doc.id)
    assert.equal(impact.title, '待删除资料')
    assert.equal(impact.chunks, doc.chunkCount)
    assert.ok(impact.chunks > 1)
    assert.equal(impact.answerRefs, 1)
    assert.equal(impact.canDelete, true)
    assert.ok(impact.messages.some(message => /1 条答案出处引用/.test(message)))

    const result = store.deleteKnowledgeDoc(space.id, doc.id)
    assert.equal(result.ok, true)
    assert.equal(result.clearedAnswerRefs, 1)
    assert.equal(result.deletedChunks, impact.chunks)
    assert.throws(() => store.getKnowledgeDoc(space.id, doc.id), error => error.code === 'KNOWLEDGE_NOT_FOUND')
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM knowledge_chunks WHERE doc_id=?').get(doc.id).n, 0)
    const cleared = store.getQuestion(space.id, referencing.id)
    assert.equal(cleared.answerRef, undefined)
    assert.equal(cleared.answerEvidence, undefined)
    assert.equal(store.getQuestion(space.id, otherReference.id).answerRef, otherReference.answerRef)
    assert.equal(store.getQuestion(space.id, invalidReference.id).answerRef, 'not-json')
    assert.ok(store.listAudit(space.id, 20).some(audit => audit.kind === 'knowledge.delete' && audit.entityId === doc.id))
  } finally { h.cleanup() }
})

test('node deletion reparents children, clears quiz snapshots, and edge deletion reports titles and audits', () => {
  const h = tempStore()
  try {
    const { store } = h
    const space = store.ensureDefaultSpace()
    const parent = store.createNode({ spaceId: space.id, title: '父节点' })
    const target = store.createNode({ spaceId: space.id, title: '目标节点', parentId: parent.id })
    const child = store.createNode({ spaceId: space.id, title: '目标子节点', parentId: target.id })
    const other = store.createNode({ spaceId: space.id, title: '其他节点' })
    const edgeToParent = store.createEdge({ spaceId: space.id, from: target.id, to: parent.id, relation: 'related', label: '连父' })
    const edgeToOther = store.createEdge({ spaceId: space.id, from: target.id, to: other.id, relation: 'related', label: '连其他' })
    const question = store.createQuestion({
      spaceId: space.id, content: '节点关联题', type: 'numeric', answer: { type: 'numeric', value: 1 },
      knowledgeNodeIds: [target.id, other.id],
    })
    const quiz = store.createQuiz(space.id, { count: 1, timeLimitSec: 300, mode: 'basic' }, { questionIds: [question.id] })
    const snapshotBefore = JSON.parse(store.db.prepare('SELECT knowledge_node_ids FROM quiz_items WHERE quiz_id=?').get(quiz.id).knowledge_node_ids)
    assert.ok(snapshotBefore.includes(target.id))
    assert.ok(snapshotBefore.includes(other.id))
    const oldReportAt = '2026-01-01T00:00:00.000Z'
    const report = {
      score: 1, total: 1, accuracy: 1, durationMs: 100, correctCount: 1, wrongCount: 0, pendingCount: 0,
      byKnowledge: [
        { nodeId: target.id, title: '目标节点', correct: 1, total: 1, rate: 1 },
        { nodeId: other.id, title: '其他节点', correct: 1, total: 1, rate: 1 },
      ],
      masteryDelta: [
        { nodeId: target.id, title: '目标节点', before: 0.1, after: 0.5, delta: 0.4 },
        { nodeId: other.id, title: '其他节点', before: 0.2, after: 0.3, delta: 0.1 },
      ],
      errorTags: [{ tag: '粗心', count: 1 }], headline: '应保留的报告标题',
      nextAction: { label: '继续练习', view: 'practice' }, aiAnalysis: '应保留的 AI 分析',
    }
    store.db.prepare('INSERT INTO quiz_reports(quiz_id,report,created_at,updated_at) VALUES(?,?,?,?)')
      .run(quiz.id, JSON.stringify(report), oldReportAt, oldReportAt)

    const impact = store.getNodeDeleteImpact(space.id, target.id)
    assert.equal(impact.title, '目标节点')
    assert.equal(impact.questionLinks, 1)
    assert.equal(impact.edges, 2)
    assert.equal(impact.children, 1)
    assert.equal(impact.quizRefs, 1)
    assert.equal(impact.parentTitle, '父节点')
    assert.ok(impact.messages.some(message => /下级知识点/.test(message)))
    assert.ok(impact.messages.some(message => /测验快照/.test(message)))
    const removed = store.deleteNode(space.id, target.id)
    assert.deepEqual(removed, impact)
    assert.throws(() => store.getNode(space.id, target.id), error => error.code === 'NODE_NOT_FOUND')
    assert.equal(store.getNode(space.id, child.id).parentId, parent.id)
    assert.equal(store.listEdges(space.id).length, 0)
    assert.ok(!store.listEdges(space.id).some(edge => edge.id === edgeToParent.id || edge.id === edgeToOther.id))
    const remainingQuestion = store.getQuestion(space.id, question.id)
    assert.deepEqual(remainingQuestion.knowledgeNodeIds, [other.id])
    const snapshotAfter = JSON.parse(store.db.prepare('SELECT knowledge_node_ids FROM quiz_items WHERE quiz_id=?').get(quiz.id).knowledge_node_ids)
    assert.equal(snapshotAfter.includes(target.id), false)
    assert.equal(snapshotAfter.includes(other.id), true)
    const savedReportRow = store.db.prepare('SELECT report, updated_at FROM quiz_reports WHERE quiz_id=?').get(quiz.id)
    const savedReport = JSON.parse(savedReportRow.report)
    assert.deepEqual(savedReport.byKnowledge.map(item => item.nodeId), [other.id])
    assert.deepEqual(savedReport.masteryDelta.map(item => item.nodeId), [other.id])
    assert.equal(savedReport.headline, report.headline)
    assert.deepEqual(savedReport.errorTags, report.errorTags)
    assert.deepEqual(savedReport.nextAction, report.nextAction)
    assert.equal(savedReport.aiAnalysis, report.aiAnalysis)
    assert.notEqual(savedReportRow.updated_at, oldReportAt)
    assert.ok(store.listAudit(space.id, 20).some(audit => audit.kind === 'graph.node.delete' && audit.entityId === target.id))

    const edge = store.createEdge({
      spaceId: space.id, from: parent.id, to: other.id, relation: 'contrast', label: '对比关系',
    })
    const edgeImpact = store.getEdgeDeleteImpact(space.id, edge.id)
    assert.deepEqual(edgeImpact, {
      edgeId: edge.id, fromTitle: '父节点', toTitle: '其他节点', relation: 'contrast', label: '对比关系',
    })
    assert.deepEqual(store.deleteEdge(space.id, edge.id), edgeImpact)
    assert.equal(store.listEdges(space.id).some(item => item.id === edge.id), false)
    assert.ok(store.listAudit(space.id, 20).some(audit => audit.kind === 'graph.edge.delete' && audit.entityId === edge.id))
    assert.throws(() => store.getEdgeDeleteImpact(space.id, edge.id), error => error.code === 'EDGE_NOT_FOUND')
    assert.throws(() => store.deleteEdge(space.id, edge.id), error => error.code === 'EDGE_NOT_FOUND')
  } finally { h.cleanup() }
})
