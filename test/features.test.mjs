import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore } from '../src/host/store.ts'
import { LearnService } from '../src/host/service.ts'

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-features-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  return { store, dir, cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}

function numeric(spaceId, content, sessionId) {
  return {
    spaceId, sessionId, content, type: 'numeric', answer: { type: 'numeric', value: 1 },
    subject: '数学', difficulty: 2, tags: [],
  }
}

function makeService() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-service-features-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const service = new LearnService({ get: () => undefined }, store, dir)
  return { service, store, dir, cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}

test('session tags aggregate two math sessions in bank and graph, while other tags stay isolated', () => {
  const { store, cleanup } = tmpStore()
  try {
    const space = store.ensureDefaultSpace()
    store.tagSession(space.id, 'sess-math-a', ['数学'])
    store.tagSession(space.id, 'sess-math-b', ['数学', '高数'])
    store.tagSession(space.id, 'sess-physics', ['物理'])
    const qa = store.createQuestion({ ...numeric(space.id, '数学会话 A 的题', 'sess-math-a'), knowledgeTitles: ['极限'] })
    const qb = store.createQuestion({ ...numeric(space.id, '数学会话 B 的题', 'sess-math-b'), knowledgeTitles: ['极限'] })
    const qp = store.createQuestion({ ...numeric(space.id, '物理会话的题', 'sess-physics'), knowledgeTitles: ['牛顿第二定律'] })

    store.setActiveTag('数学')
    let listed = store.listQuestions(space.id, { limit: 100000 })
    assert.deepEqual(new Set(listed.items.map(q => q.id)), new Set([qa.id, qb.id]))
    let graph = store.getGraphPayload(space.id)
    assert.ok(graph.nodes.some(n => n.title === '极限'))
    assert.ok(!graph.nodes.some(n => n.title === '牛顿第二定律'))

    store.setActiveTag('物理')
    listed = store.listQuestions(space.id, { limit: 100000 })
    assert.deepEqual(listed.items.map(q => q.id), [qp.id])

    store.setActiveTag('')
    listed = store.listQuestions(space.id, { limit: 100000 })
    assert.equal(listed.items.length, 3)
    assert.ok(store.listAllTags(space.id).includes('数学'))
    assert.ok(store.listAllTags(space.id).includes('物理'))
    store.setActiveTag('不存在的标签')
    assert.equal(store.listQuestions(space.id, { limit: 100000 }).total, 0)
  } finally { cleanup() }
})

test('legacy spaces are merged into a single library without losing questions', () => {
  const { store, cleanup } = tmpStore()
  try {
    const first = store.ensureDefaultSpace()
    const second = store.createSpace({ name: '数学', subjectTags: ['数学'] })
    const q1 = store.createQuestion(numeric(first.id, '来自旧学习区一', 's1'))
    const q2 = store.createQuestion(numeric(second.id, '来自旧学习区二', 's2'))
    const preferredId = store.getSettings().activeSpaceId
    const root = store.consolidateSingleLibrary()
    assert.equal(store.listSpaces().length, 1)
    assert.equal(root.id, preferredId ?? first.id)
    const all = store.listQuestions(root.id, { limit: 100000 }).items
    assert.deepEqual(new Set(all.map(q => q.id)), new Set([q1.id, q2.id]))
    assert.equal(q1.sessionId, 's1')
    assert.equal(q2.sessionId, 's2')
    assert.equal(store.getSettings().activeSpaceId, root.id)
  } finally { cleanup() }
})

test('type quotas select exact per-type counts and reject invalid/subjective basic requests', async () => {
  const { store, cleanup } = tmpStore()
  try {
    const space = store.ensureDefaultSpace()
    const single = (i) => store.createQuestion({
      spaceId: space.id, content: `单选 ${i}：选出正确答案`, type: 'single',
      options: [{ key: 'A', text: '正确' }, { key: 'B', text: '错误' }, { key: 'C', text: '错误 2' }, { key: 'D', text: '错误 3' }],
      answer: { type: 'single', choice: 'A' }, answerText: 'A', subject: '数学',
    })
    store.createQuestion({
      spaceId: space.id, content: '多选：选出所有正确项', type: 'multiple',
      options: [{ key: 'A', text: '正确 1' }, { key: 'B', text: '错误' }, { key: 'C', text: '正确 2' }],
      answer: { type: 'multiple', choice: ['A', 'C'] }, answerText: 'A、C', subject: '数学',
    })
    store.createQuestion({ spaceId: space.id, content: '简答：说明极限的定义', type: 'short', answer: { type: 'short', reference: 'ε-δ 定义' }, answerText: 'ε-δ 定义', subject: '数学' })
    single(1); single(2)
    const picked = store.selectQuizQuestions(space.id, {
      count: 3, timeLimitSec: 0, mode: 'smart', typeCounts: { single: 1, multiple: 1, short: 1 },
    })
    assert.deepEqual(picked.map(q => q.type).sort(), ['multiple', 'short', 'single'])
    assert.ok(picked.every(q => q.status === 'active'))
  } finally { cleanup() }

  const { service, store: storeB, cleanup: cleanupB } = makeService()
  try {
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    await assert.rejects(() => service.dispatch('quizzes.create', {
      spaceId, config: { count: 2, typeCounts: { single: 1, short: 1 }, timeLimitSec: 0, mode: 'basic' },
    }), /基础做题只支持|SUBJECTIVE_NEEDS_SMART/)
    storeB.createQuestion(numeric(spaceId, '题库中只有一道单选', 's1'))
    await assert.rejects(() => service.dispatch('quizzes.create', {
      spaceId, config: { count: 3, typeCounts: { single: 1, fill: 2 }, timeLimitSec: 0, mode: 'basic' },
    }), /缺少/)
  } finally { cleanupB() }
})

test('knowledge import stores a reference doc, auto-classifies and generates similar questions with a mock model', async () => {
  const { service, cleanup } = makeService()
  try {
    const fakeAi = {
      status: async () => ({ available: true }),
      analyzeImport: async (input) => ({
        jobId: 'job-import', data: {
          summary: '极限章节', edges: [],
          nodes: [{
            key: 'n1', title: '极限', kind: 'concept', summary: '函数趋近于某点时的趋势', contentMarkdown: '极限描述函数趋近过程。',
            tags: ['微积分'], selected: true, aiGenerated: true, source: { kind: 'ai' },
          }],
          questions: [{
            key: 'qAI1', spaceId: input.spaceId, content: '极限的定义中，ε 表示什么？', type: 'single',
            options: [{ key: 'A', text: '任意小的正数' }, { key: 'B', text: '固定的大数' }],
            answer: { type: 'single', choice: 'A' }, answerText: 'A', explanation: 'ε 是任意给定的正数。',
            aiGenerated: true, knowledgeTitles: ['极限'], knowledgeNodeIds: [], selected: true, status: 'needs_review',
            source: { kind: 'share', fileName: '高数第一章', note: 'AI 从材料中提取' },
          }],
        },
      }),
      generateHandout: async () => ({
        jobId: 'job-handout', data: { title: '数学整合讲义', markdown: '# 数学整合讲义\n\n## 极限\n\n' + '极限是微积分的基础。'.repeat(60) },
      }),
    }
    service.ai = fakeAi
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    assert.equal((await service.dispatch('tags.select', { tag: '数学' })).activeTag, '数学')
    const preview = await service.dispatch('imports.preview', {
      spaceId, title: '高数第一章', text: '这是一份关于极限的讲义。函数趋近于某点时的趋势称为极限。'.repeat(8),
    })
    const imported = await service.dispatch('imports.commit', { spaceId, batchId: preview.batchId })
    assert.equal(imported.created.documents.length, 1)
    const importedDocs = await service.dispatch('knowledge.list', { spaceId })
    assert.equal(importedDocs.length, 1)
    assert.equal(importedDocs[0].kind, 'text')
    assert.ok(importedDocs[0].tags.includes('数学'))
    assert.equal(imported.created.questions.length, 1)
    assert.equal(imported.created.nodes.length, 1)

    const listed = await service.dispatch('questions.list', { spaceId, filters: { limit: 100 } })
    assert.equal(listed.total, 1)
    assert.equal(listed.items[0].type, 'single')
    assert.equal(listed.items[0].status, 'needs_review')
    assert.ok(listed.items[0].tags.includes('数学'))
    const graph = await service.dispatch('graph.get', { spaceId })
    assert.ok(graph.nodes.some(n => n.title === '极限'))
    const hits = await service.dispatch('knowledge.search', { spaceId, query: '极限' })
    assert.ok(hits.length > 0)

    const handout = await service.dispatch('knowledge.generateHandout', { spaceId })
    assert.equal(handout.kind, 'handout')
    assert.ok(handout.tags.includes('数学'))
    assert.match(handout.text, /数学整合讲义/)
    const docs = await service.dispatch('knowledge.list', { spaceId })
    assert.ok(docs.some(d => d.kind === 'handout'))
    assert.ok(docs.every(d => d.tags.includes('数学')))
  } finally { cleanup() }
})
