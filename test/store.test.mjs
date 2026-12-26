import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore } from '../src/host/store.ts'

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-store-'))
  const store = new LearnStore(path.join(dir, 'test.sqlite'))
  return { store, dir, cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}

test('space, question, dedupe and isolation', () => {
  const { store, cleanup } = tmpStore()
  try {
    const space = store.ensureDefaultSpace()
    assert.equal(space.name, '我的学习区')
    const q1 = store.createQuestion({
      spaceId: space.id, content: '下列哪个是质数？\nA. 4\nB. 6\nC. 7\nD. 9', type: 'single',
      answer: { type: 'single', choice: 'C' }, subject: '数学', tags: ['质数'], difficulty: 2, knowledgeTitles: ['质数'],
    })
    assert.equal(q1.options.length, 4)
    assert.equal(q1.autoGradable, true)
    assert.equal(q1.knowledgeNodeIds.length, 1)
    const dup = store.createQuestion({ spaceId: space.id, content: q1.content, type: 'single', options: q1.options, answer: q1.answer })
    assert.equal(dup.id, q1.id)
    assert.equal(dup.duplicate, true)
    assert.equal(store.listQuestions(space.id).total, 1)

    const second = store.createSpace({ name: '物理', subjectTags: ['物理'] })
    assert.equal(store.listQuestions(second.id).total, 0)
    assert.equal(store.listSpaces().length, 2)
    assert.equal(store.getSettings().activeSpaceId, second.id)
    // Editing must not leak between spaces.
    store.updateSpace(space.id, { name: '高一数学' })
    assert.equal(store.getSpace(space.id).name, '高一数学')
    assert.equal(store.getSpace(second.id).name, '物理')
  } finally { cleanup() }
})

test('attempts, wrong book, mastery color and recovery', () => {
  const { store, cleanup } = tmpStore()
  try {
    const space = store.ensureDefaultSpace()
    const q = store.createQuestion({
      spaceId: space.id, content: '2 + 3 = ?', type: 'numeric', answer: { type: 'numeric', value: 5, tolerance: 0.01 },
      subject: '数学', knowledgeTitles: ['加法'],
    })
    const node = store.listNodes(space.id).find(n => n.title === '加法')
    assert.ok(node)
    const a1 = store.recordAttempt(space.id, { questionId: q.id, answer: { text: '4' }, confidence: 'sure' })
    assert.equal(a1.correct, false)
    let wrong = store.listQuestions(space.id, { view: 'wrong' })
    assert.equal(wrong.total, 1)
    assert.equal(wrong.items[0].stats.wrong.unresolved, true)
    let graph = store.getGraphPayload(space.id)
    assert.equal(graph.mastery[node.id].redFlag, true)
    assert.ok(graph.mastery[node.id].value < 50)
    assert.equal(graph.mastery[node.id].band, 'red')

    const quiz = store.createQuiz(space.id, { count: 1, timeLimitSec: 60, mode: 'basic', subject: '数学' })
    assert.equal(quiz.status, 'active')
    assert.equal(quiz.questions.length, 1)
    assert.equal('answer' in quiz.questions[0], false)
    assert.equal('answerText' in quiz.questions[0], false)
    store.saveQuizDraft(space.id, quiz.id, { [q.id]: { text: '5' } })
    const done = store.submitQuiz(space.id, quiz.id, {
      answers: { [q.id]: { text: '5' } }, confidence: { [q.id]: 'sure' }, durationMs: { [q.id]: 2000 },
    })
    assert.equal(done.status, 'graded')
    assert.equal(done.score, 1)
    assert.ok(done.report)
    assert.equal(done.report.correctCount, 1)
    assert.equal(done.results[0].gradedBy, 'code')
    wrong = store.listQuestions(space.id, { view: 'wrong', includeRecovered: true })
    assert.equal(wrong.items[0].stats.wrong.unresolved, false)
    graph = store.getGraphPayload(space.id)
    assert.equal(graph.mastery[node.id].redFlag, false)
    assert.ok(graph.mastery[node.id].value > 35)
    assert.equal(graph.mastery[node.id].evidenceCount, 2)
    // Submitting again is idempotent.
    const again = store.submitQuiz(space.id, quiz.id, { answers: {} })
    assert.equal(again.results.length, 1)
    assert.equal(again.score, 1)
    // Regrading updates report and mastery inputs.
    const attempt = done.results[0]
    assert.ok(attempt)
    const retry = store.regradeAttempt(space.id, (store.db.prepare('SELECT id FROM attempts WHERE quiz_id=?').get(quiz.id)).id, 0, '改判', ['计算失误'])
    assert.equal(retry.correct, false)
    const report = store.getQuiz(space.id, quiz.id)
    assert.equal(report.report.wrongCount, 1)
    assert.equal(report.results[0].correct, false)
  } finally { cleanup() }
})

test('quiz hides answers, saves drafts, rejects insufficient questions', () => {
  const { store, cleanup } = tmpStore()
  try {
    const space = store.ensureDefaultSpace()
    assert.throws(() => store.createQuiz(space.id, { count: 2, timeLimitSec: 0, mode: 'basic' }), /可用题目不足/)
    store.createQuestion({ spaceId: space.id, content: '1+1', type: 'numeric', answer: { type: 'numeric', value: 2 } })
    const q2 = store.createQuestion({ spaceId: space.id, content: '请简述牛顿第一定律', type: 'short', answer: { type: 'short', reference: '惯性定律' } })
    store.createQuestion({ spaceId: space.id, content: '2+2', type: 'numeric', answer: { type: 'numeric', value: 4 } })
    assert.throws(() => store.createQuiz(space.id, { count: 3, timeLimitSec: 0, mode: 'basic' }), /可用题目不足/)
    const smart = store.createQuiz(space.id, { count: 3, timeLimitSec: 0, mode: 'smart' })
    assert.ok(smart.questions.some(q => q.id === q2.id))
    const raw = JSON.stringify(smart)
    assert.equal(raw.includes('惯性定律'), false)
    const submitted = store.submitQuiz(space.id, smart.id, { answers: { [q2.id]: { text: '物体不受外力时保持静止或匀速直线运动' } } })
    assert.equal(submitted.status, 'submitted')
    assert.equal(submitted.report.pendingCount, 1)
    const afterAi = store.applyAiGrades(space.id, smart.id, { [q2.id]: { score: 0.8, feedback: '抓住了惯性要点', errorTags: ['表述不完整'] } })
    assert.equal(afterAi.status, 'graded')
    assert.equal(afterAi.report.pendingCount, 0)
    assert.ok(afterAi.results.find(r => r.questionId === q2.id).score === 0.8)
  } finally { cleanup() }
})

test('graph edit, edges, session filter and import commit/undo', () => {
  const { store, cleanup } = tmpStore()
  try {
    const space = store.ensureDefaultSpace()
    const root = store.createNode({ spaceId: space.id, title: '函数', summary: '映射关系', contentMarkdown: '$f(x)=x^2$' })
    const child = store.createNode({ spaceId: space.id, title: '定义域', parentId: root.id })
    const pitfall = store.createNode({ spaceId: space.id, title: '分母不能为零', kind: 'pitfall', parentId: child.id })
    const edge = store.createEdge({ spaceId: space.id, from: root.id, to: child.id, relation: 'contains' })
    assert.equal(edge.relation, 'contains')
    const updated = store.updateNode(space.id, root.id, { title: '函数与映射', tags: ['代数'], sessionIds: ['s1'] })
    assert.equal(updated.title, '函数与映射')
    assert.equal(store.findNodeByTitle(space.id, '函数与映射').id, root.id)
    const graph = store.getGraphPayload(space.id, { sessionId: 's1' })
    assert.ok(graph.nodes.some(n => n.id === child.id), 'descendants of session node are included')
    assert.ok(graph.nodes.some(n => n.id === pitfall.id))
    store.linkQuestionNode(space.id, store.createQuestion({ spaceId: space.id, content: 'x 的定义域？', type: 'short', answer: { type: 'short' } }).id, child.id)
    const detail = store.getNodeDetail(space.id, child.id)
    assert.equal(detail.questions.length, 1)
    assert.equal(detail.children.length, 1)

    const preview = store.createImportPreview(space.id, {
      spaceId: space.id, sourceName: '错题.docx', sourceKind: 'file', textPreview: '...', summary: '预览摘要', engine: 'local', warnings: [],
      questions: [{ key: 'q1', spaceId: space.id, content: '3×4=?', type: 'numeric', answer: { type: 'numeric', value: 12 }, knowledgeTitles: ['乘法'], selected: true }],
      nodes: [{ key: 'n1', spaceId: space.id, title: '乘法', selected: true }],
      edges: [],
    })
    const commit = store.commitImport(space.id, preview.batchId)
    assert.equal(commit.created.questions.length, 1)
    assert.equal(store.listQuestions(space.id, { view: 'all', search: '3×4' }).total, 1)
    store.undoImport(space.id, preview.batchId)
    assert.equal(store.listQuestions(space.id, { view: 'all', search: '3×4' }).total, 0)
    assert.equal(store.listImportBatches(space.id)[0].status, 'undone')
  } finally { cleanup() }
})

test('today, report, settings and auto-expire restart recovery', async () => {
  const { store, cleanup } = tmpStore()
  try {
    const space = store.ensureDefaultSpace()
    const q = store.createQuestion({
      spaceId: space.id, content: '3+4', type: 'numeric', answer: { type: 'numeric', value: 7 }, knowledgeTitles: ['加法'], subject: '数学',
    })
    store.recordAttempt(space.id, { questionId: q.id, answer: { text: '7' } })
    const today = store.getToday(space.id)
    assert.equal(today.stats.questions, 1)
    assert.equal(today.stats.attempts, 1)
    assert.equal(today.stats.correct, 1)
    assert.ok(today.plan.label.length > 0)
    const report = store.getReport(space.id)
    assert.equal(report.totalAttempts, 1)
    assert.equal(report.accuracy, 1)
    assert.equal(report.masteryDistribution.length, 5)
    assert.equal(report.trend.length, 14)

    const settings = store.updateSettings({ theme: 'dark', defaultQuestionCount: 8, dailyAiLimit: 15 })
    assert.equal(settings.theme, 'dark')
    assert.equal(store.updateSettings({ theme: 'nonsense' }).theme, 'dark')

    const quiz = store.createQuiz(space.id, { count: 1, timeLimitSec: 1, mode: 'basic' })
    store.saveQuizDraft(space.id, quiz.id, { [q.id]: { text: '7' } })
    await new Promise(r => setTimeout(r, 2700))
    const expired = store.getQuiz(space.id, quiz.id)
    assert.equal(expired.status, 'graded')
    assert.equal(expired.score, 1)
    assert.equal(store.listQuizzes(space.id)[0].status, 'graded')
  } finally { cleanup() }
})
