import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore } from '../src/host/store.ts'
import { LearnService } from '../src/host/service.ts'

function makeHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-kn13-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const space = store.ensureDefaultSpace()
  const service = new LearnService({ get: () => undefined }, store, dir)
  return {
    dir, store, space, service,
    cleanup() { try { store.close() } catch {} fs.rmSync(dir, { recursive: true, force: true }) },
  }
}

function fakeHandout(markdownFactory = () => '# 测试讲义\n\n' + '正文内容。'.repeat(70)) {
  const calls = []
  return {
    calls,
    ai: {
      generateHandout: async (input) => {
        calls.push(input)
        return { jobId: `handout-job-${calls.length}`, data: { title: '测试讲义', markdown: markdownFactory(input, calls.length) } }
      },
    },
  }
}

test('handout reports field-level clipping of an included node and question without reducing coverage counts', async () => {
  const h = makeHarness()
  try {
    h.store.setActiveTag('A')
    h.store.createNode({
      spaceId: h.space.id, title: '长摘要知识点', kind: 'concept', tags: ['A'],
      summary: 'NODE_START' + 'n'.repeat(500) + 'NODE_END',
    })
    h.store.createQuestion({
      spaceId: h.space.id, tags: ['A'], type: 'essay',
      content: 'STEM_START' + 'q'.repeat(800) + 'STEM_END',
      answer: { type: 'essay', reference: 'ANSWER_START' + 'a'.repeat(500) + 'ANSWER_END' },
      answerText: 'ANSWER_START' + 'a'.repeat(500) + 'ANSWER_END',
    })
    const fake = fakeHandout()
    h.service.ai = fake.ai
    const doc = await h.service.dispatch('knowledge.generateHandout', { spaceId: h.space.id, tag: 'A' })

    const corpus = fake.calls[0].corpus
    assert.equal(corpus.includes('NODE_START'), true)
    assert.equal(corpus.includes('NODE_END'), false)
    assert.equal(corpus.includes('STEM_START'), true)
    assert.equal(corpus.includes('STEM_END'), false)
    assert.equal(corpus.includes('ANSWER_START'), true)
    assert.equal(corpus.includes('ANSWER_END'), false)

    assert.equal(doc.meta.truncated, true)
    assert.equal(doc.meta.coverage.nodes.total, 1)
    assert.equal(doc.meta.coverage.nodes.included, 1)
    assert.equal(doc.meta.coverage.questions.total, 1)
    assert.equal(doc.meta.coverage.questions.included, 1)
    assert.deepEqual(doc.meta.fieldTruncations, {
      nodeSummary: { count: 1, limit: 220 },
      questionStem: { count: 1, limit: 500 },
      questionAnswer: { count: 1, limit: 300 },
    })
    assert.deepEqual(doc.meta.coverage.fieldTruncations, doc.meta.fieldTruncations)
    assert.ok(doc.meta.warnings.some(warning => warning.includes('部分字段被截断')))
    assert.match(String(doc.source.warnings), /部分字段被截断/)
    assert.match(String(doc.source.note), /覆盖不完整/)
    assert.match(doc.text, /^> \*\*覆盖提示\*\*/)
    assert.match(doc.text, /部分字段被截断/)
  } finally { h.cleanup() }
})

test('handout deterministically appends actual included sources only when the model omitted citations', async () => {
  const h = makeHarness()
  try {
    h.store.setActiveTag('A')
    h.store.createKnowledgeDoc({ spaceId: h.space.id, title: '真实资料标题', kind: 'text', tags: ['A'], text: '真实资料内容。' })
    h.store.createNode({ spaceId: h.space.id, title: '真实节点标题', kind: 'concept', tags: ['A'], summary: '节点摘要。' })
    h.service.ai = fakeHandout().ai
    const unquoted = await h.service.dispatch('knowledge.generateHandout', { spaceId: h.space.id, tag: 'A' })

    assert.equal(unquoted.meta.citationAppended, true)
    assert.match(unquoted.text, /\n## 参考来源\n/)
    assert.match(unquoted.text, /- 真实资料标题/)
    assert.match(unquoted.text, /- 真实节点标题/)

    const h2 = makeHarness()
    try {
      h2.store.setActiveTag('A')
      h2.store.createKnowledgeDoc({ spaceId: h2.space.id, title: '模型会引用的资料', kind: 'text', tags: ['A'], text: '资料内容。' })
      const modelText = '# 有引用讲义\n\n' + '这是模型自己的正文，含正常引用 [来源：模型会引用的资料]。'.repeat(12)
      h2.service.ai = fakeHandout(() => modelText).ai
      const quoted = await h2.service.dispatch('knowledge.generateHandout', { spaceId: h2.space.id, tag: 'A' })
      assert.equal(quoted.meta.citationAppended, false)
      assert.equal(quoted.text.includes('## 参考来源'), false)
      assert.match(quoted.text, /\[来源：模型会引用的资料\]/)
    } finally { h2.cleanup() }
  } finally { h.cleanup() }
})

test('knowledge.update edits text, rebuilds chunks, updates meta, audits and invalidates stale answer references', async () => {
  const h = makeHarness()
  try {
    h.store.setActiveTag('A')
    h.store.createKnowledgeDoc({ spaceId: h.space.id, title: '可编辑来源', kind: 'text', tags: ['A'], text: '原始正文。' })
    h.service.ai = fakeHandout().ai
    const handout = await h.service.dispatch('knowledge.generateHandout', { spaceId: h.space.id, tag: 'A' })
    const beforeChunks = h.store.knowledgeChunks(h.space.id, '').find(x => x.doc.id === handout.id).chunks
    assert.ok(beforeChunks.length >= 1)

    const question = h.store.createQuestion({
      spaceId: h.space.id, tags: ['A'], type: 'essay', content: '引用讲义的题',
      answer: { type: 'essay', reference: '保留答案' }, answerText: '保留答案',
    })
    h.store.db.prepare('UPDATE questions SET answer_ref=?, answer_evidence=? WHERE id=?').run(
      JSON.stringify({ knowledgeDocId: handout.id, matchedFrom: 'knowledge_base' }), '旧分块依据', question.id,
    )

    const newText = '# 编辑后的讲义\n\n' + '第一部分。'.repeat(450) + '\n\n## 第二节\n\n' + '第二部分。'.repeat(200)
    const updated = await h.service.dispatch('knowledge.update', {
      spaceId: h.space.id, id: handout.id, patch: { text: newText },
    })
    assert.equal(updated.id, handout.id)
    assert.equal(updated.text, newText)
    assert.equal(updated.kind, 'handout')
    assert.equal(updated.title, handout.title)
    assert.deepEqual(updated.tags, handout.tags)
    assert.ok(updated.chunkCount >= 2)
    assert.equal(updated.meta.chunkCount, updated.chunkCount)

    const rebuilt = h.store.knowledgeChunks(h.space.id, '').find(x => x.doc.id === handout.id).chunks
    assert.equal(rebuilt.length, updated.chunkCount)
    assert.deepEqual(rebuilt.map(c => c.ordinal), Array.from({ length: rebuilt.length }, (_, i) => i))
    assert.equal(rebuilt.map(c => c.text).join('\n\n').includes('原始正文'), false)

    const afterQuestion = h.store.getQuestion(h.space.id, question.id)
    assert.equal(afterQuestion.answerText, '保留答案')
    assert.equal(afterQuestion.answerRef, undefined)
    assert.equal(afterQuestion.answerEvidence, undefined)
    const audit = h.store.listAudit(h.space.id, 50).find(item => item.kind === 'knowledge.update' && item.entityId === handout.id)
    assert.ok(audit)
    assert.equal(audit.diff.textChanged, true)
    assert.equal(audit.diff.clearedAnswerRefs, 1)
    assert.equal(audit.diff.chunksAfter, rebuilt.length)

    await assert.rejects(
      () => h.service.dispatch('knowledge.update', { spaceId: h.space.id, id: handout.id, patch: { text: '   ' } }),
      error => error.code === 'EMPTY_TEXT',
    )
  } finally { h.cleanup() }
})

test('knowledge.delete returns an explicit warning when answer provenance is retained', async () => {
  const h = makeHarness()
  try {
    const doc = h.store.createKnowledgeDoc({ spaceId: h.space.id, title: '待删资料', kind: 'text', tags: ['A'], text: '资料正文。' })
    const question = h.store.createQuestion({
      spaceId: h.space.id, tags: ['A'], type: 'essay', content: '引用待删资料的题',
      answer: { type: 'essay', reference: '答案保留' }, answerText: '答案保留',
    })
    h.store.db.prepare('UPDATE questions SET answer_ref=?, answer_evidence=?, answer_source=?, answer_status=? WHERE id=?').run(
      JSON.stringify({ knowledgeDocId: doc.id }), '依据', 'knowledge_matched', 'ready', question.id,
    )
    const impact = await h.service.dispatch('knowledge.deleteImpact', { spaceId: h.space.id, id: doc.id })
    assert.equal(impact.answerRefs, 1)
    const result = await h.service.dispatch('knowledge.delete', { spaceId: h.space.id, id: doc.id })
    assert.equal(result.clearedAnswerRefs, 1)
    assert.ok(result.warnings.some(warning => /来源标记保留/.test(warning)))
    const retained = h.store.getQuestion(h.space.id, question.id)
    assert.equal(retained.answerText, '答案保留')
    assert.equal(retained.answerRef, undefined)
  } finally { h.cleanup() }
})

test('concurrent same-scope handout calls share one AI call; retry after failure and later sequential calls work', async () => {
  const h = makeHarness()
  try {
    h.store.setActiveTag('A')
    h.store.createKnowledgeDoc({ spaceId: h.space.id, title: 'A资料', kind: 'text', tags: ['A'], text: 'A素材。' })
    let calls = 0
    let failuresLeft = 0
    h.service.ai = {
      generateHandout: async () => {
        calls += 1
        await new Promise(resolve => setTimeout(resolve, 30))
        if (failuresLeft > 0) {
          failuresLeft -= 1
          throw new Error('模拟 AI 失败')
        }
        return { jobId: `j-${calls}`, data: { title: '并发讲义', markdown: '# 并发讲义\n\n' + '正文。'.repeat(100) + '\n\n[来源：A资料]' } }
      },
    }
    const [a, b] = await Promise.all([
      h.service.dispatch('knowledge.generateHandout', { spaceId: h.space.id, tag: 'A' }),
      h.service.dispatch('knowledge.generateHandout', { spaceId: h.space.id, tag: 'A' }),
    ])
    assert.equal(calls, 1)
    assert.equal(a.id, b.id)
    assert.equal(h.store.listKnowledgeDocs(h.space.id, 'A').filter(d => d.kind === 'handout').length, 1)

    const later = await h.service.dispatch('knowledge.generateHandout', { spaceId: h.space.id, tag: 'A' })
    assert.notEqual(later.id, a.id)
    assert.equal(calls, 2)
    assert.equal(h.store.listKnowledgeDocs(h.space.id, 'A').filter(d => d.kind === 'handout').length, 2)

    const h2 = makeHarness()
    try {
      h2.store.setActiveTag('A')
      h2.store.createKnowledgeDoc({ spaceId: h2.space.id, title: '失败后重试资料', kind: 'text', tags: ['A'], text: '重试素材。' })
      let attempts = 0
      h2.service.ai = {
        generateHandout: async () => {
          attempts += 1
          await Promise.resolve()
          if (attempts === 1) throw new Error('首次失败')
          return { jobId: 'retry-job', data: { title: '重试成功', markdown: '# 重试成功\n\n' + '正文。'.repeat(100) + '\n\n[来源：失败后重试资料]' } }
        },
      }
      await assert.rejects(() => h2.service.dispatch('knowledge.generateHandout', { spaceId: h2.space.id, tag: 'A' }), /首次失败/)
      const retried = await h2.service.dispatch('knowledge.generateHandout', { spaceId: h2.space.id, tag: 'A' })
      assert.equal(attempts, 2)
      assert.equal(retried.kind, 'handout')
      assert.equal(h2.store.listKnowledgeDocs(h2.space.id, 'A').filter(d => d.kind === 'handout').length, 1)
    } finally { h2.cleanup() }
  } finally { h.cleanup() }
})

test('explicit tag overrides global activeTag for docs, nodes and questions, and rejects unknown tags', async () => {
  const h = makeHarness()
  try {
    h.store.setActiveTag('B')
    h.store.createKnowledgeDoc({ spaceId: h.space.id, title: 'A资料', kind: 'text', tags: ['A'], text: 'MATERIAL_A_ONLY' })
    h.store.createKnowledgeDoc({ spaceId: h.space.id, title: 'B资料', kind: 'text', tags: ['B'], text: 'MATERIAL_B_ONLY' })
    h.store.createQuestion({ spaceId: h.space.id, tags: ['A'], type: 'essay', content: 'QUESTION_A_ONLY', answer: { type: 'essay', reference: 'a' } })
    h.store.createQuestion({ spaceId: h.space.id, tags: ['B'], type: 'essay', content: 'QUESTION_B_ONLY', answer: { type: 'essay', reference: 'b' } })
    h.store.createNode({ spaceId: h.space.id, title: 'A节点', kind: 'concept', tags: ['A'], summary: 'NODE_A_ONLY' })
    h.store.createNode({ spaceId: h.space.id, title: 'B节点', kind: 'concept', tags: ['B'], summary: 'NODE_B_ONLY' })
    const fake = fakeHandout()
    h.service.ai = fake.ai
    const doc = await h.service.dispatch('knowledge.generateHandout', { spaceId: h.space.id, tag: 'A' })
    const call = fake.calls[0]
    assert.equal(call.tag, 'A')
    assert.equal(call.title, 'A整合讲义')
    assert.equal(call.corpus.includes('MATERIAL_A_ONLY'), true)
    assert.equal(call.corpus.includes('MATERIAL_B_ONLY'), false)
    assert.equal(call.corpus.includes('QUESTION_A_ONLY'), true)
    assert.equal(call.corpus.includes('QUESTION_B_ONLY'), false)
    assert.equal(call.corpus.includes('NODE_A_ONLY'), true)
    assert.equal(call.corpus.includes('NODE_B_ONLY'), false)
    assert.deepEqual(doc.tags, ['A'])
    assert.equal(doc.meta.tag, 'A')

    const before = fake.calls.length
    await assert.rejects(
      () => h.service.dispatch('knowledge.generateHandout', { spaceId: h.space.id, tag: '不存在的标签' }),
      error => error.code === 'TAG_NOT_FOUND',
    )
    assert.equal(fake.calls.length, before)
  } finally { h.cleanup() }
})

test('ancestor nodes outside the active tag do not leak into a handout', async () => {
  const h = makeHarness()
  try {
    h.store.setActiveTag('A')
    const parent = h.store.createNode({ spaceId: h.space.id, title: 'B父节点', kind: 'concept', tags: ['B'], summary: 'SECRET_PARENT_B' })
    h.store.createNode({ spaceId: h.space.id, title: 'A子节点', kind: 'concept', tags: ['A'], summary: 'PUBLIC_CHILD_A', parentId: parent.id })
    const fake = fakeHandout()
    h.service.ai = fake.ai
    const doc = await h.service.dispatch('knowledge.generateHandout', { spaceId: h.space.id, tag: 'A' })
    assert.equal(fake.calls[0].corpus.includes('SECRET_PARENT_B'), false)
    assert.equal(fake.calls[0].corpus.includes('PUBLIC_CHILD_A'), true)
    assert.equal(doc.meta.coverage.nodes.total, 1)
    assert.equal(doc.meta.coverage.nodes.included, 1)
    assert.match(String(doc.source.note), /1\/1 个知识点/)
  } finally { h.cleanup() }
})

test('page-mode chunks carry a non-full-text marker and search hits expose indexOnly/inputMode for legacy chunks', async () => {
  const h = makeHarness()
  try {
    h.store.setActiveTag('A')
    const header = '【题目优先索引：关键路径未做全文转写；以下仅为已提取题目、答案与无题说明，不代表完整原文】'
    const text = `${header}\n\n第 1 页 · ${'甲'.repeat(1500)}\n\n第 2 页 · OLD_DOC_BACK_MARKER`
    const doc = h.store.createKnowledgeDoc({
      spaceId: h.space.id, title: '页面资料.pdf', kind: 'file', tags: ['A'], text,
      source: { kind: 'file', inputMode: 'pages' },
      meta: { inputMode: 'pages', chunkCount: 6 },
    })
    const chunks = h.store.knowledgeChunks(h.space.id, '').find(x => x.doc.id === doc.id).chunks
    assert.ok(chunks.length >= 2)
    assert.ok(chunks.every(c => c.text.startsWith('【题目索引｜非全文】')))
    assert.match(chunks[0].text, /不代表完整原文/)
    assert.equal(doc.chunkCount, chunks.length)
    assert.equal(doc.meta.chunkCount, chunks.length)

    const target = chunks.find(c => c.text.includes('OLD_DOC_BACK_MARKER'))
    assert.ok(target)
    // Simulate a chunk written before per-chunk prefixes existed (the live v12 shape).
    h.store.db.prepare('UPDATE knowledge_chunks SET text=? WHERE doc_id=? AND ordinal=?').run(
      '第 2 页 · OLD_DOC_BACK_MARKER', doc.id, target.ordinal,
    )
    const hits = await h.service.dispatch('knowledge.search', { spaceId: h.space.id, query: 'OLD_DOC_BACK_MARKER', tag: 'A' })
    assert.equal(hits.length, 1)
    assert.equal(hits[0].indexOnly, true)
    assert.equal(hits[0].inputMode, 'pages')
    assert.equal(hits[0].ordinal, target.ordinal)
    assert.equal(hits[0].text.includes('非全文'), false)
  } finally { h.cleanup() }
})

test('backup export includes jobs, audits, import chunks/ownership, settings and the exported space', async () => {
  const h = makeHarness()
  try {
    const other = h.store.createSpace({ name: '其他学习区', subjectTags: [] })
    h.store.updateSettings({ dailyAiLimit: 17 })
    const job = h.store.createAiJob({ spaceId: h.space.id, kind: 'handout.generate', summary: '目标学习区任务' })
    const otherJob = h.store.createAiJob({ spaceId: other.id, kind: 'handout.generate', summary: '其他学习区任务' })
    const auditId = h.store.recordAudit(h.space.id, 'knowledge.update', '测试审计', { ok: true }, 'knowledge', 'doc-1')
    h.store.recordAudit(other.id, 'knowledge.update', '其他审计', { ok: true }, 'knowledge', 'doc-2')

    const insertBatch = h.store.db.prepare(
      'INSERT INTO import_batches(id, space_id, source_name, status, created_at) VALUES(?, ?, ?, ?, ?)',
    )
    insertBatch.run('batch-target', h.space.id, 'target.txt', 'preview', new Date().toISOString())
    insertBatch.run('batch-other', other.id, 'other.txt', 'preview', new Date().toISOString())
    const insertChunk = h.store.db.prepare(
      'INSERT INTO import_chunks(id, batch_id, chunk_index, updated_at) VALUES(?, ?, ?, ?)',
    )
    insertChunk.run('chunk-target', 'batch-target', 0, new Date().toISOString())
    insertChunk.run('chunk-other', 'batch-other', 0, new Date().toISOString())
    const insertItem = h.store.db.prepare(
      'INSERT INTO import_batch_items(batch_id, entity_kind, entity_id, relation, created_at) VALUES(?, ?, ?, ?, ?)',
    )
    insertItem.run('batch-target', 'document', 'doc-target', 'created', new Date().toISOString())
    insertItem.run('batch-other', 'document', 'doc-other', 'created', new Date().toISOString())

    const backup = await h.service.dispatch('backup.export', { spaceId: h.space.id })
    assert.equal(backup.format, 'ds-learn-backup')
    assert.deepEqual(backup.tables.spaces.map(row => row.id), [h.space.id])
    assert.ok(backup.tables.settings.some(row => row.key === 'dailyAiLimit'))
    assert.ok(backup.tables.ai_jobs.some(row => row.id === job.id))
    assert.equal(backup.tables.ai_jobs.some(row => row.id === otherJob.id), false)
    assert.deepEqual(backup.tables.audit.map(row => row.id), [auditId])
    assert.deepEqual(backup.tables.import_chunks.map(row => row.id), ['chunk-target'])
    assert.deepEqual(backup.tables.import_batch_items.map(row => row.entity_id), ['doc-target'])
    assert.deepEqual(backup.tables.import_batches.map(row => row.id), ['batch-target'])
  } finally { h.cleanup() }
})
