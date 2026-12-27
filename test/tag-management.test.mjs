import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore } from '../src/host/store.ts'
import { LearnService } from '../src/host/service.ts'

function makeHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-tags-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const space = store.ensureDefaultSpace()
  const service = new LearnService({ get: () => undefined }, store, dir)
  return {
    dir, store, space, service,
    cleanup: () => { try { store.close() } catch { /* closed */ } fs.rmSync(dir, { recursive: true, force: true }) },
  }
}

function makeQuestion(store, spaceId, content, tags) {
  return store.createQuestion({
    spaceId, content, type: 'single',
    options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }],
    answer: { type: 'single', choice: 'A' }, answerText: 'A', explanation: '解析',
    subject: '数学', tags, difficulty: 2,
  })
}

function makeSpaceTags(store, spaceId, suffix = '') {
  const session = store.tagSession(spaceId, `session-${spaceId}${suffix}`, ['数学', '重点'], `会话${suffix}`)
  const session2 = store.tagSession(spaceId, `session-${spaceId}${suffix}-2`, ['数学'], `会话${suffix}-2`)
  const q1 = makeQuestion(store, spaceId, `数学重点题${suffix}`, ['数学', '重点'])
  const q2 = makeQuestion(store, spaceId, `数学题${suffix}`, ['数学'])
  const q3 = makeQuestion(store, spaceId, `仅筛选题${suffix}`, ['仅筛选'])
  const doc1 = store.createKnowledgeDoc({
    spaceId, title: `数学资料${suffix}`, kind: 'text', tags: ['数学', '资料'], text: `数学资料正文${suffix}`,
  })
  const doc2 = store.createKnowledgeDoc({
    spaceId, title: `重点资料${suffix}`, kind: 'text', tags: ['重点'], text: `重点资料正文${suffix}`,
  })
  const node1 = store.createNode({ spaceId, title: `数学知识点${suffix}`, tags: ['数学', '重点'] })
  const node2 = store.createNode({ spaceId, title: `数学第二知识点${suffix}`, tags: ['数学'] })
  const quiz1 = store.createQuiz(spaceId, { count: 1, timeLimitSec: 0, mode: 'basic', tag: '数学', subject: '数学' }, { questionIds: [q1.id] })
  const quiz2 = store.createQuiz(spaceId, { count: 1, timeLimitSec: 0, mode: 'basic', tag: '重点', subject: '数学' }, { questionIds: [q2.id] })
  return { session, session2, q1, q2, q3, doc1, doc2, node1, node2, quiz1, quiz2 }
}

function rawConfig(store, quizId) {
  return JSON.parse(store.db.prepare('SELECT config FROM quizzes WHERE id=?').get(quizId).config)
}

test('tag usage counts current-space references, includes activeTag, and supports rename/merge/delete with audits and cross-space isolation', async () => {
  const h = makeHarness()
  try {
    const a = makeSpaceTags(h.store, h.space.id)
    const spaceB = h.store.createSpace({ name: '第二学习区', subjectTags: [], description: '', color: '#123456' })
    const b = makeSpaceTags(h.store, spaceB.id, '-b')
    h.store.setActiveTag('仅筛选')
    let usage = await h.service.dispatch('tags.usage', { spaceId: h.space.id })
    const filterOnly = usage.find(item => item.tag === '仅筛选')
    assert.equal(filterOnly?.questions, 1)
    assert.equal(filterOnly?.sessions, 0)
    assert.equal(filterOnly?.docs, 0)
    assert.equal(filterOnly?.nodes, 0)
    assert.equal(filterOnly?.quizzes, 0)
    h.store.setActiveTag('数学')
    usage = await h.service.dispatch('tags.usage', { spaceId: h.space.id })
    assert.deepEqual(usage.map(item => item.tag), usage.map(item => item.tag).sort((x, y) => x.localeCompare(y, 'zh-CN')))
    const mathUsage = usage.find(item => item.tag === '数学')
    assert.deepEqual(mathUsage, { tag: '数学', sessions: 2, questions: 2, docs: 1, nodes: 2, quizzes: 1 })
    const focusUsage = usage.find(item => item.tag === '重点')
    assert.deepEqual(focusUsage, { tag: '重点', sessions: 1, questions: 1, docs: 1, nodes: 1, quizzes: 1 })
    const docOnly = usage.find(item => item.tag === '资料')
    assert.deepEqual(docOnly, { tag: '资料', sessions: 0, questions: 0, docs: 1, nodes: 0, quizzes: 0 })
    assert.equal(usage.find(item => item.tag === '仅筛选'), undefined)

    const z1Before = rawConfig(h.store, a.quiz1.id)
    const renamed = await h.service.dispatch('tags.rename', { spaceId: h.space.id, from: '数学', to: '新标签' })
    assert.deepEqual(renamed, { ok: true, activeTag: '新标签', counts: { sessions: 2, questions: 2, docs: 1, nodes: 2, quizzes: 1 } })
    assert.equal(h.store.getActiveTag(), '新标签')
    assert.deepEqual(h.store.getSessionTags(h.space.id, a.session.sessionId), ['新标签', '重点'])
    assert.deepEqual(h.store.getQuestion(h.space.id, a.q1.id).tags, ['新标签', '重点'])
    assert.deepEqual(h.store.getQuestion(h.space.id, a.q2.id).tags, ['新标签'])
    assert.deepEqual(h.store.getQuestion(h.space.id, a.q3.id).tags, ['仅筛选'])
    assert.deepEqual(h.store.getKnowledgeDoc(h.space.id, a.doc1.id).tags, ['新标签', '资料'])
    assert.deepEqual(h.store.getNode(h.space.id, a.node1.id).tags, ['新标签', '重点'])
    assert.deepEqual(h.store.getNode(h.space.id, a.node2.id).tags, ['新标签'])
    const z1After = rawConfig(h.store, a.quiz1.id)
    assert.deepEqual(z1After, { ...z1Before, tag: '新标签' })
    assert.equal(rawConfig(h.store, a.quiz2.id).tag, '重点')
    assert.equal(rawConfig(h.store, b.quiz1.id).tag, '数学')
    usage = await h.service.dispatch('tags.usage', { spaceId: h.space.id })
    assert.equal(usage.find(item => item.tag === '数学'), undefined)
    assert.deepEqual(usage.find(item => item.tag === '新标签'), { tag: '新标签', sessions: 2, questions: 2, docs: 1, nodes: 2, quizzes: 1 })
    const renameAudit = h.store.db.prepare("SELECT diff FROM audit WHERE space_id=? AND kind='tag.rename' ORDER BY at DESC LIMIT 1").get(h.space.id)
    const renameDiff = JSON.parse(renameAudit.diff)
    assert.equal(renameDiff.old, '数学')
    assert.equal(renameDiff.new, '新标签')
    assert.deepEqual(renameDiff.counts, { sessions: 2, questions: 2, docs: 1, nodes: 2, quizzes: 1 })
    assert.deepEqual(h.store.listQuestions(h.space.id).items.map(q => q.id).sort(), [a.q1.id, a.q2.id].sort())
    assert.deepEqual(h.store.listNodes(h.space.id).map(n => n.id).sort(), [a.node1.id, a.node2.id].sort())
    assert.deepEqual(h.store.listKnowledgeDocs(h.space.id).map(d => d.id), [a.doc1.id])
    assert.deepEqual(h.store.listQuizzes(h.space.id).map(q => q.id), [a.quiz1.id])

    const merged = await h.service.dispatch('tags.rename', { spaceId: h.space.id, from: '重点', to: '新标签' })
    assert.deepEqual(merged, { ok: true, activeTag: '新标签', counts: { sessions: 1, questions: 1, docs: 1, nodes: 1, quizzes: 1 } })
    assert.deepEqual(h.store.getSessionTags(h.space.id, a.session.sessionId), ['新标签'])
    assert.deepEqual(h.store.getQuestion(h.space.id, a.q1.id).tags, ['新标签'])
    assert.deepEqual(h.store.getKnowledgeDoc(h.space.id, a.doc2.id).tags, ['新标签'])
    assert.deepEqual(h.store.getNode(h.space.id, a.node1.id).tags, ['新标签'])
    assert.deepEqual(h.store.getSessionTags(spaceB.id, b.session.sessionId), ['数学', '重点'])
    usage = await h.service.dispatch('tags.usage', { spaceId: h.space.id })
    assert.equal(usage.find(item => item.tag === '重点'), undefined)
    assert.deepEqual(usage.find(item => item.tag === '新标签'), { tag: '新标签', sessions: 2, questions: 2, docs: 2, nodes: 2, quizzes: 2 })

    const noop = await h.service.dispatch('tags.rename', { spaceId: h.space.id, from: '新标签', to: '新标签' })
    assert.deepEqual(noop, { ok: true, activeTag: '新标签', counts: { sessions: 0, questions: 0, docs: 0, nodes: 0, quizzes: 0 } })
    const unknown = await h.service.dispatch('tags.rename', { spaceId: h.space.id, from: '不存在', to: '另一个' })
    assert.deepEqual(unknown.counts, { sessions: 0, questions: 0, docs: 0, nodes: 0, quizzes: 0 })
    await assert.rejects(() => h.service.dispatch('tags.rename', { spaceId: h.space.id, from: '新标签', to: '   ' }), error => error.code === 'BAD_REQUEST')
    await assert.rejects(() => h.service.dispatch('tags.delete', { spaceId: h.space.id, tag: '' }), error => error.code === 'BAD_REQUEST')

    const z1BeforeDelete = rawConfig(h.store, a.quiz1.id)
    const z2BeforeDelete = rawConfig(h.store, a.quiz2.id)
    const deleted = await h.service.dispatch('tags.delete', { spaceId: h.space.id, tag: '新标签' })
    assert.deepEqual(deleted, { ok: true, activeTag: '', counts: { sessions: 2, questions: 2, docs: 2, nodes: 2, quizzes: 2 } })
    assert.equal(h.store.getActiveTag(), '')
    assert.deepEqual(h.store.getSessionTags(h.space.id, a.session.sessionId), [])
    assert.deepEqual(h.store.getQuestion(h.space.id, a.q1.id).tags, [])
    assert.deepEqual(h.store.getQuestion(h.space.id, a.q2.id).tags, [])
    assert.deepEqual(h.store.getQuestion(h.space.id, a.q3.id).tags, ['仅筛选'])
    assert.deepEqual(h.store.getKnowledgeDoc(h.space.id, a.doc1.id).tags, ['资料'])
    assert.deepEqual(h.store.getKnowledgeDoc(h.space.id, a.doc2.id).tags, [])
    assert.deepEqual(h.store.getNode(h.space.id, a.node1.id).tags, [])
    assert.deepEqual(h.store.getNode(h.space.id, a.node2.id).tags, [])
    const z1Expected = { ...z1BeforeDelete }
    delete z1Expected.tag
    assert.deepEqual(rawConfig(h.store, a.quiz1.id), z1Expected)
    assert.equal(Object.hasOwn(rawConfig(h.store, a.quiz1.id), 'tag'), false)
    assert.equal(Object.hasOwn(rawConfig(h.store, a.quiz2.id), 'tag'), false)
    assert.equal(rawConfig(h.store, a.quiz2.id).count, z2BeforeDelete.count)
    const deleteAudit = h.store.db.prepare("SELECT diff FROM audit WHERE space_id=? AND kind='tag.delete' ORDER BY at DESC LIMIT 1").get(h.space.id)
    assert.deepEqual(JSON.parse(deleteAudit.diff).counts, { sessions: 2, questions: 2, docs: 2, nodes: 2, quizzes: 2 })
    usage = await h.service.dispatch('tags.usage', { spaceId: h.space.id })
    assert.equal(usage.find(item => item.tag === '新标签'), undefined)
    assert.deepEqual(usage.find(item => item.tag === '资料'), { tag: '资料', sessions: 0, questions: 0, docs: 1, nodes: 0, quizzes: 0 })

    const allQuestions = h.store.listQuestions(h.space.id).items
    assert.equal(allQuestions.length, 3)
    assert.deepEqual(h.store.listNodes(h.space.id).map(n => n.id).sort(), [a.node1.id, a.node2.id].sort())
    assert.deepEqual(h.store.listKnowledgeDocs(h.space.id).map(d => d.id).sort(), [a.doc1.id, a.doc2.id].sort())
    const allQuizzes = h.store.listQuizzes(h.space.id)
    assert.deepEqual(allQuizzes.map(q => q.id).sort(), [a.quiz1.id, a.quiz2.id].sort())
    assert.equal(h.store.listQuizzes(h.space.id).every(q => !q.config?.tag), true)

    assert.deepEqual(h.store.getQuestion(spaceB.id, b.q1.id).tags, ['数学', '重点'])
    assert.equal(rawConfig(h.store, b.quiz1.id).tag, '数学')
    const usageB = await h.service.dispatch('tags.usage', { spaceId: spaceB.id })
    assert.deepEqual(usageB.find(item => item.tag === '数学'), { tag: '数学', sessions: 2, questions: 2, docs: 1, nodes: 2, quizzes: 1 })
  } finally {
    h.cleanup()
  }
})

function makeImportPreviewFixture(store, spaceId, batchId, tags) {
  const sourceText = '导入预览标签迁移材料。'
  const preview = {
    batchId, spaceId, sourceName: `${batchId}.txt`, sourceKind: 'text', textPreview: sourceText,
    summary: '预览标签迁移', engine: 'ai', warnings: [], answered: false,
    questions: [{
      key: 'q1', spaceId, content: `预览题-${batchId}`, type: 'single',
      options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }],
      answer: { type: 'single', choice: 'A' }, answerText: 'A', explanation: '预览解析',
      subject: '数学', tags: [...tags], selected: true, status: 'active',
      answerSource: 'material', answerStatus: 'ready',
    }],
    nodes: [{
      key: 'n1', spaceId, title: `预览知识点-${batchId}`, kind: 'concept', tags: [...tags], selected: true,
    }],
    edges: [],
    coverage: { totalChunks: 1, analyzedChunks: 1, failedChunks: [] },
    documentPlan: {
      title: `预览资料-${batchId}`, kind: 'text', tags: [...tags], chunkCount: 1,
      charCount: sourceText.length, inputMode: 'text',
    },
    parsedAt: new Date().toISOString(),
  }
  store.createImportPreview(spaceId, preview, sourceText)
  const analysis = {
    questions: [{ key: 'q1', tags: [...tags], content: `预览题-${batchId}` }],
    nodes: [{ key: 'n1', tags: [...tags], title: `预览知识点-${batchId}` }],
    edges: [],
  }
  store.db.prepare(
    'INSERT INTO import_chunks(id, batch_id, chunk_index, start_offset, end_offset, text_hash, status, analysis, updated_at) VALUES(?, ?, 0, 0, ?, ?, ?, ?, ?)',
  ).run(`ic_${batchId}`, batchId, sourceText.length, 'hash', 'done', JSON.stringify(analysis), new Date().toISOString())
  return preview
}

test('tag rename/delete also migrates uncommitted import preview proposals, documentPlan, nodes and chunk analysis so commit cannot revive old tags', async () => {
  const h = makeHarness()
  try {
    h.store.setActiveTag('待改标签')
    const renameBatch = 'imp_preview_tag_rename'
    makeImportPreviewFixture(h.store, h.space.id, renameBatch, ['待改标签', '保留'])
    const renamed = await h.service.dispatch('tags.rename', { spaceId: h.space.id, from: '待改标签', to: '新标签' })
    assert.equal(renamed.activeTag, '新标签')
    let preview = h.store.getImportPreview(h.space.id, renameBatch)
    assert.deepEqual(preview.questions[0].tags, ['新标签', '保留'])
    assert.deepEqual(preview.nodes[0].tags, ['新标签', '保留'])
    assert.deepEqual(preview.documentPlan.tags, ['新标签', '保留'])
    assert.equal(preview.questions[0].content, `预览题-${renameBatch}`)
    assert.equal(preview.documentPlan.title, `预览资料-${renameBatch}`)
    const chunk = h.store.db.prepare('SELECT analysis FROM import_chunks WHERE batch_id=?').get(renameBatch)
    assert.deepEqual(JSON.parse(chunk.analysis).questions[0].tags, ['新标签', '保留'])
    assert.deepEqual(JSON.parse(chunk.analysis).nodes[0].tags, ['新标签', '保留'])

    h.store.commitImport(h.space.id, renameBatch, undefined, { allowPartial: false })
    const committedQ = h.store.listImportOwnedQuestions(h.space.id, renameBatch)[0]
    assert.deepEqual(committedQ.tags, ['新标签', '保留'])
    const committedNode = h.store.listNodes(h.space.id, '').find(node => node.title === `预览知识点-${renameBatch}`)
    assert.deepEqual(committedNode.tags, ['新标签', '保留'])
    let docs = h.store.listKnowledgeDocs(h.space.id, '')
    assert.ok(docs.some(doc => doc.tags.includes('新标签') && doc.tags.includes('保留')))
    assert.equal(docs.some(doc => doc.tags.includes('待改标签')), false)

    h.store.setActiveTag('待删标签')
    const deleteBatch = 'imp_preview_tag_delete'
    makeImportPreviewFixture(h.store, h.space.id, deleteBatch, ['待删标签', '保留'])
    const deleted = await h.service.dispatch('tags.delete', { spaceId: h.space.id, tag: '待删标签' })
    assert.equal(deleted.activeTag, '')
    preview = h.store.getImportPreview(h.space.id, deleteBatch)
    assert.deepEqual(preview.questions[0].tags, ['保留'])
    assert.deepEqual(preview.nodes[0].tags, ['保留'])
    assert.deepEqual(preview.documentPlan.tags, ['保留'])
    assert.deepEqual(JSON.parse(h.store.db.prepare('SELECT analysis FROM import_chunks WHERE batch_id=?').get(deleteBatch).analysis).questions[0].tags, ['保留'])
    h.store.commitImport(h.space.id, deleteBatch, undefined, { allowPartial: false })
    const deletedQuestion = h.store.listImportOwnedQuestions(h.space.id, deleteBatch)[0]
    assert.deepEqual(deletedQuestion.tags, ['保留'])
    docs = h.store.listKnowledgeDocs(h.space.id, '')
    assert.equal(docs.some(doc => doc.tags.includes('待删标签')), false)

    // A committed batch's stale preview tags cannot change its already-created content on a later tag mutation.
    const committedBatch = 'imp_preview_committed_stale'
    makeImportPreviewFixture(h.store, h.space.id, committedBatch, ['内容标签'])
    h.store.commitImport(h.space.id, committedBatch, undefined, { allowPartial: false })
    const stale = h.store.getImportPreview(h.space.id, committedBatch)
    stale.questions[0].tags = ['旧预览标签']
    stale.documentPlan.tags = ['旧预览标签']
    h.store.updateImportJob(h.space.id, committedBatch, { proposal: stale })
    await h.service.dispatch('tags.rename', { spaceId: h.space.id, from: '旧预览标签', to: '新预览标签' })
    const unchanged = h.store.listImportOwnedQuestions(h.space.id, committedBatch)[0]
    assert.deepEqual(unchanged.tags, ['内容标签'])
    assert.deepEqual(h.store.getImportPreview(h.space.id, committedBatch).questions[0].tags, ['新预览标签'])

    // Invalid proposal/documentPlan/chunk JSON is ignored safely while other rows still migrate.
    const invalidBatch = 'imp_preview_invalid_json'
    makeImportPreviewFixture(h.store, h.space.id, invalidBatch, ['坏JSON标签'])
    h.store.db.prepare('UPDATE import_batches SET proposal=?, document_plan=? WHERE id=?').run('{bad json', 'also bad', invalidBatch)
    h.store.db.prepare('UPDATE import_chunks SET analysis=? WHERE batch_id=?').run('{bad chunk', invalidBatch)
    const safe = await h.service.dispatch('tags.rename', { spaceId: h.space.id, from: '坏JSON标签', to: '新值' })
    assert.equal(safe.ok, true)
    assert.equal(safe.counts.sessions + safe.counts.questions + safe.counts.docs + safe.counts.nodes + safe.counts.quizzes, 0)
  } finally {
    h.cleanup()
  }
})
