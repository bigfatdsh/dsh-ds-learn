import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { LearnStore, LearnError } from '../src/host/store.ts'
import { LearnService } from '../src/host/service.ts'

function makeHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-v015-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const space = store.ensureDefaultSpace()
  const service = new LearnService({ get: () => undefined }, store, dir)
  return {
    dir, store, space, service,
    cleanup: () => { try { store.close() } catch { /* closed */ } fs.rmSync(dir, { recursive: true, force: true }) },
  }
}

function explanationDoc(overrides = {}) {
  return {
    schemaVersion: 1, solvable: true, goal: '求解并验证', given: ['已知条件'], formulas: [], steps: [],
    verification: [], commonMistakes: [], finalAnswer: { text: 'A' },
    answerCheck: { status: 'agrees', note: '与参考答案一致' }, knowledgePoints: [],
    ...overrides,
  }
}

function makeFakeAI(overrides = {}) {
  const calls = { explain: [], classify: [] }
  const ai = {
    explainQuestion: async (input) => {
      calls.explain.push(input)
      if (overrides.explain) return overrides.explain(input, calls.explain.length)
      return { jobId: `ex-${calls.explain.length}`, data: explanationDoc() }
    },
    classifyWrongKnowledge: async (input) => {
      calls.classify.push(input)
      if (overrides.classify) return overrides.classify(input, calls.classify.length)
      return { jobId: `wk-${calls.classify.length}`, data: input.items.map(item => ({ id: item.id, points: [] })) }
    },
  }
  return { ai, calls }
}

function makeSingle(store, spaceId, content, overrides = {}) {
  return store.createQuestion({
    spaceId, content, type: 'single',
    options: [{ key: 'A', text: '选项 A' }, { key: 'B', text: '选项 B' }],
    answer: { type: 'single', choice: 'A' }, answerText: 'A', explanation: '原有解析',
    subject: '数学', tags: ['数学'], difficulty: 3, ...overrides,
  })
}

function quizItemId(store, quizId) {
  return store.db.prepare('SELECT id FROM quiz_items WHERE quiz_id=? ORDER BY rowid LIMIT 1').get(quizId).id
}

test('v12 migration adds explanation/knowledge tables, backfills legacy link metadata and keeps old data', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-v015-migrate-'))
  const file = path.join(dir, 'learn.sqlite')
  try {
    let store = new LearnStore(file)
    const space = store.ensureDefaultSpace()
    const question = makeSingle(store, space.id, '迁移前的旧题', { knowledgeTitles: ['迁移知识点'] })
    store.close()
    const db = new DatabaseSync(file)
    db.exec(`
      DROP TABLE explanation_docs;
      DROP TABLE question_knowledge_runs;
      DROP INDEX idx_question_nodes_space;
      DROP INDEX idx_question_nodes_run;
      ALTER TABLE nodes DROP COLUMN aliases;
      ALTER TABLE questions DROP COLUMN knowledge_mode;
      ALTER TABLE question_nodes DROP COLUMN space_id;
      ALTER TABLE question_nodes DROP COLUMN origin;
      ALTER TABLE question_nodes DROP COLUMN role;
      ALTER TABLE question_nodes DROP COLUMN confidence;
      ALTER TABLE question_nodes DROP COLUMN weight;
      ALTER TABLE question_nodes DROP COLUMN run_id;
      ALTER TABLE question_nodes DROP COLUMN created_at;
      PRAGMA user_version = 11;
    `)
    db.close()
    store = new LearnStore(file)
    assert.equal(Number(store.db.prepare('PRAGMA user_version').get().user_version), 12)
    const tables = new Set(store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name))
    assert.ok(tables.has('explanation_docs'))
    assert.ok(tables.has('question_knowledge_runs'))
    const q = store.getQuestion(space.id, question.id)
    assert.equal(q.content, '迁移前的旧题')
    assert.equal(q.knowledgeMode, 'auto')
    const node = store.listNodes(space.id)[0]
    assert.deepEqual(node.aliases, [])
    const link = store.db.prepare('SELECT space_id, created_at, origin, role, weight FROM question_nodes WHERE question_id=?').get(question.id)
    assert.equal(link.space_id, space.id)
    assert.equal(link.created_at, q.createdAt)
    assert.equal(link.origin, 'legacy')
    assert.equal(link.role, 'primary')
    assert.equal(link.weight, 1)
    const docCols = new Set(store.db.prepare('PRAGMA table_info(explanation_docs)').all().map(row => row.name))
    assert.ok(docCols.has('cache_key'))
    assert.ok(docCols.has('is_active'))
    store.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('explanations.get/generate share cache across question and quiz snapshot, force rotates active doc, and missing never calls AI', async () => {
  const h = makeHarness()
  try {
    const q = makeSingle(h.store, h.space.id, '求函数的导数')
    const quiz = h.store.createQuiz(h.space.id, { count: 1, timeLimitSec: 0, mode: 'basic' }, { questionIds: [q.id] })
    const itemId = quizItemId(h.store, quiz.id)
    const fake = makeFakeAI()
    h.service.ai = fake.ai
    const questionTarget = { kind: 'question', id: q.id }
    const quizTarget = { kind: 'quiz_item', id: itemId }

    const missing = await h.service.dispatch('explanations.get', { spaceId: h.space.id, target: questionTarget })
    assert.equal(missing.state, 'missing')
    assert.equal(fake.calls.explain.length, 0)

    const generated = await h.service.dispatch('explanations.generate', { spaceId: h.space.id, target: questionTarget })
    assert.equal(generated.state, 'ready')
    assert.equal(generated.cached, false)
    assert.ok(generated.explanationId)
    assert.equal(generated.doc.goal, '求解并验证')
    assert.equal(fake.calls.explain.length, 1)

    const cached = await h.service.dispatch('explanations.generate', { spaceId: h.space.id, target: questionTarget })
    assert.equal(cached.cached, true)
    assert.equal(cached.explanationId, generated.explanationId)
    assert.equal(fake.calls.explain.length, 1)

    const fromQuiz = await h.service.dispatch('explanations.get', { spaceId: h.space.id, target: quizTarget })
    assert.equal(fromQuiz.cacheKey, generated.cacheKey)
    assert.equal(fromQuiz.state, 'ready')
    assert.equal(fromQuiz.cached, true)
    assert.equal(fromQuiz.explanationId, generated.explanationId)
    assert.equal(fake.calls.explain.length, 1)

    const forced = await h.service.dispatch('explanations.generate', { spaceId: h.space.id, target: questionTarget, force: true })
    assert.equal(forced.cached, false)
    assert.notEqual(forced.explanationId, generated.explanationId)
    assert.equal(fake.calls.explain.length, 2)
    const rows = h.store.db.prepare('SELECT id, is_active FROM explanation_docs WHERE space_id=? AND cache_key=? ORDER BY created_at, rowid').all(h.space.id, generated.cacheKey)
    assert.equal(rows.length, 2)
    assert.equal(Number(rows.find(row => row.id === generated.explanationId).is_active), 0)
    assert.equal(Number(rows.find(row => row.id === forced.explanationId).is_active), 1)
    assert.ok(h.store.db.prepare("SELECT id FROM audit WHERE space_id=? AND kind='ai.explain'").get(h.space.id))
  } finally {
    h.cleanup()
  }
})

test('explanation generation shares in-flight work, does not cache failure, and marks answer contradictions needs_review without changing answer', async () => {
  const h = makeHarness()
  try {
    const q = makeSingle(h.store, h.space.id, '需要并发生成的解析题')
    let release = () => {}
    let reachedResolve
    const reached = new Promise(resolve => { reachedResolve = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const fake = makeFakeAI({
      explain: async (input) => {
        if (input.question.content.includes('并发')) {
          reachedResolve()
          await gate
          return { jobId: 'ex-concurrent', data: explanationDoc() }
        }
        if (input.question.content.includes('矛盾')) {
          return { jobId: 'ex-contradicts', data: explanationDoc({ answerCheck: { status: 'contradicts', note: '与标准答案矛盾' }, finalAnswer: { text: 'B' } }) }
        }
        throw new LearnError('AI_BUDGET_EXCEEDED', '今日额度不足')
      },
    })
    h.service.ai = fake.ai
    const target = { kind: 'question', id: q.id }
    const first = h.service.dispatch('explanations.generate', { spaceId: h.space.id, target })
    const second = h.service.dispatch('explanations.generate', { spaceId: h.space.id, target })
    await reached
    assert.equal(fake.calls.explain.length, 1)
    assert.equal(h.service.explanationTasks.size, 1)
    release()
    const [a, b] = await Promise.all([first, second])
    assert.equal(a.explanationId, b.explanationId)
    assert.equal(fake.calls.explain.length, 1)
    assert.equal(h.service.explanationTasks.size, 0)

    const contradiction = makeSingle(h.store, h.space.id, '答案存在矛盾')
    const contradicted = await h.service.dispatch('explanations.generate', { spaceId: h.space.id, target: { kind: 'question', id: contradiction.id } })
    assert.equal(contradicted.state, 'needs_review')
    const unchanged = h.store.getQuestion(h.space.id, contradiction.id)
    assert.equal(unchanged.answer.choice, 'A')
    assert.equal(unchanged.answerText, 'A')

    const failing = makeSingle(h.store, h.space.id, '生成失败的题')
    const failingTarget = { kind: 'question', id: failing.id }
    await assert.rejects(
      () => h.service.dispatch('explanations.generate', { spaceId: h.space.id, target: failingTarget }),
      error => error.code === 'AI_BUDGET_EXCEEDED',
    )
    const afterFailure = await h.service.dispatch('explanations.get', { spaceId: h.space.id, target: failingTarget })
    assert.equal(afterFailure.state, 'missing')
    const activeRows = h.store.db.prepare('SELECT COUNT(*) AS n FROM explanation_docs WHERE space_id=? AND cache_key=? AND is_active=1').get(h.space.id, afterFailure.cacheKey)
    assert.equal(Number(activeRows.n), 0)
    assert.equal(h.service.explanationTasks.size, 0)
  } finally {
    h.cleanup()
  }
})

test('wrong-knowledge runs enqueue for code/AI/regrade/practice only, skip duplicates/manual/pending/correct, and capture scope', async () => {
  const h = makeHarness()
  try {
    h.store.setActiveTag('数学')
    const runsFor = questionId => h.store.db.prepare('SELECT * FROM question_knowledge_runs WHERE question_id=? ORDER BY created_at, rowid').all(questionId)
    const qWrong = makeSingle(h.store, h.space.id, '练习错题入队')
    h.store.recordAttempt(h.space.id, { questionId: qWrong.id, answer: { choice: 'B' } })
    h.store.recordAttempt(h.space.id, { questionId: qWrong.id, answer: { choice: 'B' } })
    let runs = runsFor(qWrong.id)
    assert.equal(runs.length, 1)
    assert.equal(runs[0].trigger, 'practice')
    assert.equal(runs[0].status, 'queued')
    assert.equal(runs[0].scope_tag, '数学')

    const qCorrect = makeSingle(h.store, h.space.id, '练习正确不入队')
    h.store.recordAttempt(h.space.id, { questionId: qCorrect.id, answer: { choice: 'A' } })
    assert.equal(runsFor(qCorrect.id).length, 0)

    const qPending = h.store.createQuestion({
      spaceId: h.space.id, content: '等待 AI 批改的主观题', type: 'short', answerText: '参考答案',
      explanation: '解析', subject: '数学', tags: ['数学'],
    })
    h.store.recordAttempt(h.space.id, { questionId: qPending.id, answer: { text: '我的答案' } })
    assert.equal(runsFor(qPending.id).length, 0)

    const qManual = makeSingle(h.store, h.space.id, '手动知识点模式题')
    const manual = h.store.updateQuestion(h.space.id, qManual.id, { knowledgeTitles: ['手动知识点'] })
    assert.equal(manual.knowledgeMode, 'manual')
    h.store.recordAttempt(h.space.id, { questionId: qManual.id, answer: { choice: 'B' } })
    assert.equal(runsFor(qManual.id).length, 0)
    const manualLink = h.store.db.prepare('SELECT origin FROM question_nodes WHERE question_id=?').get(qManual.id)
    assert.equal(manualLink.origin, 'manual')

    const qQuiz = makeSingle(h.store, h.space.id, '客观题测验判错入队')
    const quiz = h.store.createQuiz(h.space.id, { count: 1, timeLimitSec: 0, mode: 'basic', tag: '数学' }, { questionIds: [qQuiz.id] })
    h.store.submitQuiz(h.space.id, quiz.id, { answers: { [qQuiz.id]: { choice: 'B' } } })
    runs = runsFor(qQuiz.id)
    assert.equal(runs.length, 1)
    assert.equal(runs[0].trigger, 'quiz.code')
    assert.equal(runs[0].quiz_id, quiz.id)
    assert.ok(runs[0].attempt_id)
    assert.equal(runs[0].scope_tag, '数学')

    const qAi = h.store.createQuestion({
      spaceId: h.space.id, content: 'AI 批改判错入队', type: 'short', answerText: '参考答案',
      explanation: '解析', subject: '数学', tags: ['数学'],
    })
    const aiQuiz = h.store.createQuiz(h.space.id, { count: 1, timeLimitSec: 0, mode: 'smart', tag: '数学' }, { questionIds: [qAi.id] })
    h.store.submitQuiz(h.space.id, aiQuiz.id, { answers: { [qAi.id]: { text: '错误作答' } } })
    assert.equal(runsFor(qAi.id).length, 0)
    h.store.applyAiGrades(h.space.id, aiQuiz.id, { [qAi.id]: { score: 0.2, feedback: '错误' } })
    runs = runsFor(qAi.id)
    assert.equal(runs.length, 1)
    assert.equal(runs[0].trigger, 'quiz.ai')
    assert.equal(runs[0].scope_tag, '数学')

    const qRegrade = makeSingle(h.store, h.space.id, '改判流程入队')
    const regradeQuiz = h.store.createQuiz(h.space.id, { count: 1, timeLimitSec: 0, mode: 'basic', tag: '数学' }, { questionIds: [qRegrade.id] })
    h.store.submitQuiz(h.space.id, regradeQuiz.id, { answers: { [qRegrade.id]: { choice: 'B' } } })
    const firstAttempt = h.store.db.prepare('SELECT id FROM attempts WHERE quiz_id=? AND question_id=?').get(regradeQuiz.id, qRegrade.id)
    assert.equal(runsFor(qRegrade.id).filter(run => run.status === 'queued').length, 1)
    h.store.regradeAttempt(h.space.id, firstAttempt.id, 1, '改判正确')
    assert.equal(runsFor(qRegrade.id).filter(run => run.status === 'queued').length, 0)
    assert.equal(runsFor(qRegrade.id).filter(run => run.status === 'skipped').length, 1)
    h.store.regradeAttempt(h.space.id, firstAttempt.id, 0, '再次改判错误')
    runs = runsFor(qRegrade.id)
    assert.equal(runs.filter(run => run.status === 'queued' && run.trigger === 'quiz.regrade').length, 1)

    const qArchived = makeSingle(h.store, h.space.id, '归档题不入队')
    h.store.archiveQuestion(h.space.id, qArchived.id)
    h.store.recordAttempt(h.space.id, { questionId: qArchived.id, answer: { choice: 'B' } })
    assert.equal(runsFor(qArchived.id).length, 0)
  } finally {
    h.cleanup()
  }
})

test('wrong-knowledge worker ingests high-confidence primary points, dedupes aliases by space, links questions, and refreshes quiz snapshots/reports', async () => {
  const h = makeHarness()
  try {
    h.store.setActiveTag('数学')
    const qA = makeSingle(h.store, h.space.id, '勾股定理测验错题')
    const qB = makeSingle(h.store, h.space.id, '勾股定理练习错题')
    const quiz = h.store.createQuiz(h.space.id, { count: 1, timeLimitSec: 0, mode: 'basic', tag: '数学' }, { questionIds: [qA.id] })
    h.store.submitQuiz(h.space.id, quiz.id, { answers: { [qA.id]: { choice: 'B' } } })
    h.store.recordAttempt(h.space.id, { questionId: qB.id, answer: { choice: 'B' } })
    let report = h.store.getQuiz(h.space.id, quiz.id).report
    assertOkReport(report)
    assert.equal(report.byKnowledge.length, 0)
    h.store.setQuizAnalysis(h.space.id, quiz.id, '已有 AI 分析，不应丢失')
    const fake = makeFakeAI({
      classify: async (input) => {
        const item = input.items[0]
        if (item.id === qA.id) {
          return {
            jobId: 'wk-a',
            data: [{
              id: item.id, points: [
                {
                  title: '  Pythagorean   Theorem  ', summary: '直角三角形三边关系',
                  aliases: ['勾股定理', 'pythagorean theorem', '勾股定理'], role: 'primary', confidence: 0.92, evidence: '题干',
                },
                { title: '辅助线技巧', summary: '辅助线', aliases: ['辅助线'], role: 'secondary', confidence: 0.95 },
                { title: '低置信点', summary: '低置信', role: 'primary', confidence: 0.5 },
              ],
            }],
          }
        }
        return {
          jobId: 'wk-b',
          data: [{ id: item.id, points: [
            { title: '勾股定理', summary: '别名命中已有节点', role: 'primary', confidence: 0.9, aliases: ['勾股定理'] },
            { title: '另一低置信点', role: 'secondary', confidence: 0.7 },
          ] }],
        }
      },
    })
    h.service.ai = fake.ai

    const result = await h.service.processWrongKnowledgeQueue(h.space.id)
    assert.deepEqual(result, { processed: 2, applied: 2, failed: 0, skipped: 0 })
    assert.equal(fake.calls.classify.length, 2)
    for (const call of fake.calls.classify) {
      assert.equal(call.items.length, 1)
      assert.ok(call.runId)
      assert.ok(call.items[0].studentAnswer)
    }

    const nodes = h.store.listNodes(h.space.id, '数学')
    assert.equal(nodes.length, 1)
    const node = nodes[0]
    assert.equal(node.kind, 'concept')
    assert.equal(node.title, 'pythagorean theorem')
    assert.equal(node.summary, '直角三角形三边关系')
    assert.equal(node.status, 'confirmed')
    assert.equal(node.aiGenerated, true)
    assert.ok(node.tags.includes('数学'))
    assert.ok(node.aliases.includes('勾股定理'))
    assert.equal(new Set(node.aliases).size, node.aliases.length)

    const links = h.store.db.prepare('SELECT question_id, node_id, origin, role, confidence, weight, run_id FROM question_nodes WHERE node_id=?').all(node.id)
    assert.equal(links.length, 2)
    for (const link of links) {
      assert.equal(link.origin, 'ai')
      assert.equal(link.role, 'primary')
      assert.equal(link.weight, 1)
      assert.ok(Number(link.confidence) >= 0.85)
      assert.ok(link.run_id)
    }
    assert.ok(h.store.getQuestion(h.space.id, qA.id).knowledgeNodeIds.includes(node.id))
    assert.ok(h.store.getQuestion(h.space.id, qB.id).knowledgeNodeIds.includes(node.id))

    const runA = h.store.db.prepare('SELECT * FROM question_knowledge_runs WHERE question_id=? ORDER BY created_at LIMIT 1').get(qA.id)
    assert.equal(runA.status, 'applied')
    const runResult = JSON.parse(runA.result_json)
    assert.equal(runResult.primary.length, 1)
    assert.equal(runResult.suggestions.length, 2)
    assert.deepEqual(runResult.nodeIds, [node.id])
    assert.equal(JSON.parse(h.store.db.prepare('SELECT result_json FROM question_knowledge_runs WHERE question_id=?').get(qB.id).result_json).primary[0].nodeId, node.id)

    const quizItem = h.store.db.prepare('SELECT knowledge_node_ids FROM quiz_items WHERE quiz_id=?').all(quiz.id)[0]
    assert.deepEqual(JSON.parse(quizItem.knowledge_node_ids), [node.id])
    report = h.store.getQuiz(h.space.id, quiz.id).report
    assert.equal(report.aiAnalysis, '已有 AI 分析，不应丢失')
    assert.ok(report.byKnowledge.some(entry => entry.nodeId === node.id && entry.total === 1 && entry.correct === 0))
    const audits = h.store.db.prepare("SELECT kind FROM audit WHERE space_id=? AND kind IN ('knowledge.classify.applied','knowledge.classify.failed','knowledge.classify.skipped')").all(h.space.id)
    assert.equal(audits.filter(audit => audit.kind === 'knowledge.classify.applied').length, 2)
  } finally {
    h.cleanup()
  }
})

function assertOkReport(report) {
  assert.ok(report)
  assert.ok(Array.isArray(report.byKnowledge))
}

test('knowledge worker failure is retryable via backfill and manual-mode runs are skipped without AI calls', async () => {
  const h = makeHarness()
  try {
    h.store.setActiveTag('数学')
    const q = makeSingle(h.store, h.space.id, '知识点归类失败后重试题')
    h.store.recordAttempt(h.space.id, { questionId: q.id, answer: { choice: 'B' } })
    const failing = makeFakeAI({
      classify: async () => { throw new LearnError('AI_BUDGET_EXCEEDED', '今日额度不足') },
    })
    h.service.ai = failing.ai
    const first = await h.service.processWrongKnowledgeQueue(h.space.id)
    assert.deepEqual(first, { processed: 1, applied: 0, failed: 1, skipped: 0 })
    let run = h.store.db.prepare('SELECT * FROM question_knowledge_runs WHERE question_id=?').get(q.id)
    assert.equal(run.status, 'failed')
    assert.equal(run.attempt_count, 1)
    assert.match(run.error, /额度不足/)
    assert.equal(h.store.getQuestion(h.space.id, q.id).knowledgeNodeIds.length, 0)

    const fake = makeFakeAI({
      classify: async (input) => ({
        jobId: 'wk-retry',
        data: [{ id: input.items[0].id, points: [
          { title: '可重试知识点', summary: '重试成功', role: 'primary', confidence: 0.91 },
        ] }],
      }),
    })
    h.service.ai = fake.ai
    const backfill = await h.service.dispatch('questions.backfillWrongKnowledge', { spaceId: h.space.id })
    assert.deepEqual(backfill, { queued: 1, skipped: 0, remaining: 0 })
    await h.service.processWrongKnowledgeQueue(h.space.id)
    const runs = h.store.db.prepare('SELECT * FROM question_knowledge_runs WHERE question_id=? ORDER BY created_at, rowid').all(q.id)
    assert.equal(runs.length, 2)
    assert.equal(runs[0].status, 'failed')
    assert.equal(runs[1].status, 'applied', JSON.stringify(runs[1]))
    assert.equal(h.store.getQuestion(h.space.id, q.id).knowledgeNodeIds.length, 1)

    const qManual = makeSingle(h.store, h.space.id, '入队后改手动模式题')
    h.store.recordAttempt(h.space.id, { questionId: qManual.id, answer: { choice: 'B' } })
    h.store.updateQuestion(h.space.id, qManual.id, { knowledgeTitles: ['改为手动维护'] })
    const callsBefore = fake.calls.classify.length
    const skipped = await h.service.processWrongKnowledgeQueue(h.space.id)
    assert.deepEqual(skipped, { processed: 1, applied: 0, failed: 0, skipped: 1 })
    assert.equal(fake.calls.classify.length, callsBefore)
    const manualRun = h.store.db.prepare('SELECT * FROM question_knowledge_runs WHERE question_id=?').get(qManual.id)
    assert.equal(manualRun.status, 'skipped')
    assert.equal(h.store.getQuestion(h.space.id, qManual.id).knowledgeNodeIds.length, 1)
  } finally {
    h.cleanup()
  }
})

test('explanation knowledge points auto-link only high-confidence primaries, respect manual knowledge mode, and isolate same titles by space', async () => {
  const h = makeHarness()
  try {
    h.store.setActiveTag('数学')
    const q = makeSingle(h.store, h.space.id, '导数详细解析题')
    let generation = 0
    const fake = makeFakeAI({
      explain: async () => {
        generation += 1
        return {
          jobId: `ex-plan-${generation}`,
          data: explanationDoc({
            knowledgePoints: generation === 1
              ? [
                  { key: 'k1', title: ' 导数定义 ', kind: 'concept', summary: '极限定义', aliases: ['derivative', '导数定义'], confidence: 0.9 },
                  { key: 'k2', title: '低置信点', kind: 'concept', summary: '不采纳', confidence: 0.5 },
                ]
              : [
                  { key: 'k3', title: '新知识点', kind: 'concept', summary: '手动模式不应采纳', confidence: 0.95 },
                ],
          }),
        }
      },
    })
    h.service.ai = fake.ai
    const target = { kind: 'question', id: q.id }
    const first = await h.service.dispatch('explanations.generate', { spaceId: h.space.id, target })
    const afterFirst = h.store.getQuestion(h.space.id, q.id)
    assert.equal(afterFirst.knowledgeNodeIds.length, 1)
    const node = h.store.getNode(h.space.id, afterFirst.knowledgeNodeIds[0])
    assert.equal(node.title, '导数定义')
    assert.equal(node.aiGenerated, true)
    assert.ok(node.tags.includes('数学'))
    assert.ok(node.aliases.includes('derivative'))
    const link = h.store.db.prepare('SELECT origin, role, run_id, weight FROM question_nodes WHERE question_id=? AND node_id=?').get(q.id, node.id)
    assert.equal(link.origin, 'ai')
    assert.equal(link.role, 'primary')
    assert.equal(link.weight, 1)
    assert.equal(link.run_id, first.explanationId)
    assert.equal(h.store.listNodes(h.space.id, '数学').length, 1)

    const manual = h.store.updateQuestion(h.space.id, q.id, { knowledgeNodeIds: afterFirst.knowledgeNodeIds })
    assert.equal(manual.knowledgeMode, 'manual')
    assert.equal(h.store.db.prepare('SELECT origin FROM question_nodes WHERE question_id=?').get(q.id).origin, 'manual')
    const forced = await h.service.dispatch('explanations.generate', { spaceId: h.space.id, target, force: true })
    assert.notEqual(forced.explanationId, first.explanationId)
    assert.equal(h.store.getQuestion(h.space.id, q.id).knowledgeNodeIds.length, 1)
    assert.equal(h.store.listNodes(h.space.id, '数学').length, 1)
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM question_nodes WHERE question_id=?').get(q.id).n, 1)

    const other = h.store.createSpace({ name: '第二空间', subjectTags: ['数学'], description: '', color: '#123456' })
    const q2 = makeSingle(h.store, other.id, '第二空间的同标题题')
    const ingested = h.store.ingestKnowledgePoints({
      spaceId: other.id, questionId: q2.id, scopeTag: '数学', origin: 'ai',
      points: [{ title: '导数定义', summary: '另一空间独立节点', role: 'primary', confidence: 0.9 }],
    })
    assert.equal(ingested.nodeIds.length, 1)
    assert.notEqual(ingested.nodeIds[0], node.id)
    const otherNode = h.store.getNode(other.id, ingested.nodeIds[0])
    assert.equal(otherNode.title, '导数定义')
    assert.equal(otherNode.summary, '另一空间独立节点')
  } finally {
    h.cleanup()
  }
})

test('import question explanation targets read server-side preview content, share content cache, and do not link unknown questions', async () => {
  const h = makeHarness()
  try {
    const q = makeSingle(h.store, h.space.id, '导入解析共享题')
    const fake = makeFakeAI()
    h.service.ai = fake.ai
    const generated = await h.service.dispatch('explanations.generate', { spaceId: h.space.id, target: { kind: 'question', id: q.id } })
    const importQuestion = {
      key: 'k1', spaceId: h.space.id, content: q.content, type: q.type, options: q.options, answer: q.answer,
      answerText: q.answerText, explanation: q.explanation, subject: q.subject, tags: q.tags, difficulty: q.difficulty,
      selected: true, status: 'needs_review', answerSource: 'material', answerStatus: 'ready',
    }
    const sourceText = '导入解析测试材料。'
    h.store.createImportPreview(h.space.id, {
      batchId: 'imp_explain_share', sourceName: '导入材料.pdf', sourceKind: 'text', textPreview: sourceText,
      summary: '解析导入', engine: 'ai', warnings: [], questions: [importQuestion], nodes: [], edges: [],
      coverage: { totalChunks: 1, analyzedChunks: 1, failedChunks: [] },
      documentPlan: { title: '解析导入', kind: 'text', tags: [], chunkCount: 1, charCount: sourceText.length, inputMode: 'text' },
      parsedAt: new Date().toISOString(),
    }, sourceText)
    const fromImport = await h.service.dispatch('explanations.get', {
      spaceId: h.space.id, target: { kind: 'import_question', batchId: 'imp_explain_share', key: 'k1' },
    })
    assert.equal(fromImport.cacheKey, generated.cacheKey)
    assert.equal(fromImport.state, 'ready')
    assert.equal(fromImport.cached, true)
    assert.equal(fake.calls.explain.length, 1)
    const row = h.store.db.prepare('SELECT source_kind, source_id FROM explanation_docs WHERE id=?').get(generated.explanationId)
    assert.equal(row.source_kind, 'question')
    assert.equal(row.source_id, q.id)
    assert.equal(h.store.listNodes(h.space.id).length, 0)
  } finally {
    h.cleanup()
  }
})

test('cached ready explanation backfills knowledge when an import target later has a question target, idempotently and without overriding manual mode', async () => {
  const h = makeHarness()
  try {
    h.store.setActiveTag('数学')
    const snapshot = {
      content: '导入生成后提交的解析题', type: 'single',
      options: [{ key: 'A', text: '选项 A' }, { key: 'B', text: '选项 B' }],
      answer: { type: 'single', choice: 'A' }, answerText: 'A', explanation: '导入解析',
      subject: '数学', tags: ['数学'], difficulty: 3, selected: true, status: 'needs_review',
      answerSource: 'material', answerStatus: 'ready',
    }
    const sourceText = '导入生成解析的材料。'
    h.store.createImportPreview(h.space.id, {
      batchId: 'imp_cached_ingest', sourceName: '导入解析材料.pdf', sourceKind: 'text', textPreview: sourceText,
      summary: '缓存补链', engine: 'ai', warnings: [], questions: [{ ...snapshot, key: 'k1' }], nodes: [], edges: [],
      coverage: { totalChunks: 1, analyzedChunks: 1, failedChunks: [] },
      documentPlan: { title: '缓存补链', kind: 'text', tags: [], chunkCount: 1, charCount: sourceText.length, inputMode: 'text' },
      parsedAt: new Date().toISOString(),
    }, sourceText)
    const fake = makeFakeAI({
      explain: async () => ({
        jobId: 'ex-cached-ingest',
        data: explanationDoc({
          knowledgePoints: [
            { key: 'k1', title: '缓存补链点', kind: 'concept', summary: '缓存命中后补入', confidence: 0.9 },
          ],
        }),
      }),
    })
    h.service.ai = fake.ai
    const importResult = await h.service.dispatch('explanations.generate', {
      spaceId: h.space.id, target: { kind: 'import_question', batchId: 'imp_cached_ingest', key: 'k1' },
    })
    assert.equal(importResult.state, 'ready')
    assert.equal(importResult.cached, false)
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM nodes').get().n, 0)
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM question_nodes').get().n, 0)

    const question = h.store.createQuestion({
      spaceId: h.space.id, content: snapshot.content, type: snapshot.type, options: snapshot.options,
      answer: snapshot.answer, answerText: snapshot.answerText, explanation: snapshot.explanation,
      subject: snapshot.subject, tags: snapshot.tags, difficulty: snapshot.difficulty,
      source: { kind: 'file', fileName: '导入解析材料.pdf' },
    })
    assert.equal(h.store.getQuestion(h.space.id, question.id).knowledgeNodeIds.length, 0)
    const cached = await h.service.dispatch('explanations.get', {
      spaceId: h.space.id, target: { kind: 'question', id: question.id },
    })
    assert.equal(cached.cacheKey, importResult.cacheKey)
    assert.equal(cached.state, 'ready')
    assert.equal(cached.cached, true)
    assert.equal(fake.calls.explain.length, 1)
    let nodes = h.store.listNodes(h.space.id, '数学')
    assert.equal(nodes.length, 1)
    assert.equal(nodes[0].title, '缓存补链点')
    let links = h.store.db.prepare('SELECT * FROM question_nodes WHERE question_id=?').all(question.id)
    assert.equal(links.length, 1)
    assert.equal(links[0].origin, 'ai')

    await h.service.dispatch('explanations.get', { spaceId: h.space.id, target: { kind: 'question', id: question.id } })
    assert.equal(h.store.listNodes(h.space.id, '数学').length, 1)
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM question_nodes WHERE question_id=?').get(question.id).n, 1)

    h.store.updateQuestion(h.space.id, question.id, { knowledgeNodeIds: [] })
    assert.equal(h.store.getQuestion(h.space.id, question.id).knowledgeMode, 'manual')
    await h.service.dispatch('explanations.get', { spaceId: h.space.id, target: { kind: 'question', id: question.id } })
    assert.equal(h.store.listNodes(h.space.id, '数学').length, 1)
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM question_nodes WHERE question_id=?').get(question.id).n, 0)
    assert.equal(h.store.getQuestion(h.space.id, question.id).knowledgeNodeIds.length, 0)
  } finally {
    h.cleanup()
  }
})

test('needs_review explanations never auto-create or link knowledge points, while a later ready regeneration does', async () => {
  const h = makeHarness()
  try {
    h.store.setActiveTag('数学')
    const question = makeSingle(h.store, h.space.id, '解析答案校验状态题')
    const fake = makeFakeAI({
      explain: async (_input, count) => {
        if (count === 1) {
          return {
            jobId: 'ex-contradict-points',
            data: explanationDoc({
              answerCheck: { status: 'contradicts', note: '与参考答案矛盾' },
              knowledgePoints: [{ key: 'bad', title: '矛盾解析点', kind: 'concept', summary: '不应入库', confidence: 0.99 }],
            }),
          }
        }
        if (count === 2) {
          return {
            jobId: 'ex-incomplete-points',
            data: explanationDoc({
              answerCheck: { status: 'reference_incomplete', note: '参考答案不完整' },
              knowledgePoints: [{ key: 'incomplete', title: '参考不全点', kind: 'concept', summary: '不应入库', confidence: 0.97 }],
            }),
          }
        }
        return {
          jobId: 'ex-ready-points',
          data: explanationDoc({
            knowledgePoints: [{ key: 'good', title: '重新生成的正确点', kind: 'concept', summary: '可以入库', confidence: 0.91 }],
          }),
        }
      },
    })
    h.service.ai = fake.ai
    const target = { kind: 'question', id: question.id }
    const contradicted = await h.service.dispatch('explanations.generate', { spaceId: h.space.id, target })
    assert.equal(contradicted.state, 'needs_review')
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM nodes').get().n, 0)
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM question_nodes').get().n, 0)
    const cachedNeedsReview = await h.service.dispatch('explanations.get', { spaceId: h.space.id, target })
    assert.equal(cachedNeedsReview.state, 'needs_review')
    assert.equal(cachedNeedsReview.cached, true)
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM nodes').get().n, 0)
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM question_nodes').get().n, 0)

    const incomplete = await h.service.dispatch('explanations.generate', { spaceId: h.space.id, target, force: true })
    assert.equal(incomplete.state, 'needs_review')
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM nodes').get().n, 0)
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM question_nodes').get().n, 0)

    const ready = await h.service.dispatch('explanations.generate', { spaceId: h.space.id, target, force: true })
    assert.equal(ready.state, 'ready')
    const nodes = h.store.listNodes(h.space.id, '数学')
    assert.equal(nodes.length, 1)
    assert.equal(nodes[0].title, '重新生成的正确点')
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM question_nodes WHERE question_id=?').get(question.id).n, 1)
    assert.ok(h.store.getQuestion(h.space.id, question.id).knowledgeNodeIds.includes(nodes[0].id))
    assert.equal(fake.calls.explain.length, 3)
  } finally {
    h.cleanup()
  }
})

test('regrading to correct while worker AI is running prevents ingestion and audits a skipped run', async () => {
  const h = makeHarness()
  try {
    h.store.setActiveTag('数学')
    const q = makeSingle(h.store, h.space.id, '改判正确在飞任务题')
    const quiz = h.store.createQuiz(h.space.id, { count: 1, timeLimitSec: 0, mode: 'basic', tag: '数学' }, { questionIds: [q.id] })
    h.store.submitQuiz(h.space.id, quiz.id, { answers: { [q.id]: { choice: 'B' } } })
    const attempt = h.store.db.prepare('SELECT id FROM attempts WHERE quiz_id=? AND question_id=?').get(quiz.id, q.id)
    let release = () => {}
    let reachedResolve
    const reached = new Promise(resolve => { reachedResolve = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const fake = makeFakeAI({
      classify: async (input) => {
        reachedResolve()
        await gate
        return {
          jobId: 'wk-inflight-corrected',
          data: [{ id: input.items[0].id, points: [
            { title: '不应入库的已改判点', role: 'primary', confidence: 0.96 },
          ] }],
        }
      },
    })
    h.service.ai = fake.ai
    const worker = h.service.processWrongKnowledgeQueue(h.space.id)
    await reached
    let run = h.store.db.prepare('SELECT * FROM question_knowledge_runs WHERE question_id=?').get(q.id)
    assert.equal(run.status, 'running')
    h.store.regradeAttempt(h.space.id, attempt.id, 1, '运行中改判正确')
    run = h.store.db.prepare('SELECT * FROM question_knowledge_runs WHERE question_id=?').get(q.id)
    assert.equal(run.status, 'skipped')
    release()
    const result = await worker
    assert.deepEqual(result, { processed: 1, applied: 0, failed: 0, skipped: 1 })
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM nodes').get().n, 0)
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM question_nodes').get().n, 0)
    assert.equal(h.store.getQuestion(h.space.id, q.id).knowledgeNodeIds.length, 0)
    run = h.store.db.prepare('SELECT * FROM question_knowledge_runs WHERE question_id=?').get(q.id)
    assert.equal(run.status, 'skipped')
    assert.match(run.error, /改判|取消/)
    const audit = h.store.db.prepare("SELECT diff FROM audit WHERE space_id=? AND kind='knowledge.classify.skipped' ORDER BY at DESC LIMIT 1").get(h.space.id)
    assert.ok(audit)
    assert.equal(JSON.parse(audit.diff).runId, run.id)
    assert.equal(h.store.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE space_id=? AND kind='knowledge.classify.applied'").get(h.space.id).n, 0)

    h.store.regradeAttempt(h.space.id, attempt.id, 0, '再次改判错误')
    const runs = h.store.db.prepare('SELECT * FROM question_knowledge_runs WHERE question_id=? ORDER BY created_at, rowid').all(q.id)
    assert.equal(runs.filter(item => item.status === 'queued' && item.trigger === 'quiz.regrade').length, 1)
  } finally {
    h.cleanup()
  }
})

test('stale running knowledge runs are recovered for processing while fresh running runs remain untouched', async () => {
  const h = makeHarness()
  try {
    h.store.setActiveTag('数学')
    const qStale = makeSingle(h.store, h.space.id, '陈旧 running 题')
    const qFresh = makeSingle(h.store, h.space.id, '刚 running 题')
    h.store.recordAttempt(h.space.id, { questionId: qStale.id, answer: { choice: 'B' } })
    h.store.recordAttempt(h.space.id, { questionId: qFresh.id, answer: { choice: 'B' } })
    const staleRun = h.store.db.prepare('SELECT * FROM question_knowledge_runs WHERE question_id=?').get(qStale.id)
    const freshRun = h.store.db.prepare('SELECT * FROM question_knowledge_runs WHERE question_id=?').get(qFresh.id)
    h.store.db.prepare("UPDATE question_knowledge_runs SET status='running', started_at=?, attempt_count=1 WHERE id=?").run('2020-01-01T00:00:00.000Z', staleRun.id)
    const freshStartedAt = new Date().toISOString()
    h.store.db.prepare("UPDATE question_knowledge_runs SET status='running', started_at=?, attempt_count=1 WHERE id=?").run(freshStartedAt, freshRun.id)
    const fake = makeFakeAI({
      classify: async (input) => ({
        jobId: 'wk-stale-recovered',
        data: [{ id: input.items[0].id, points: [{ title: '陈旧任务恢复点', role: 'primary', confidence: 0.9 }] }],
      }),
    })
    h.service.ai = fake.ai
    const result = await h.service.processWrongKnowledgeQueue(h.space.id)
    assert.deepEqual(result, { processed: 1, applied: 1, failed: 0, skipped: 0 })
    assert.equal(fake.calls.classify.length, 1)
    assert.equal(h.store.db.prepare('SELECT status FROM question_knowledge_runs WHERE id=?').get(staleRun.id).status, 'applied')
    const freshAfter = h.store.db.prepare('SELECT status, started_at, attempt_count FROM question_knowledge_runs WHERE id=?').get(freshRun.id)
    assert.equal(freshAfter.status, 'running')
    assert.equal(freshAfter.started_at, freshStartedAt)
    assert.equal(freshAfter.attempt_count, 1)
    assert.equal(h.store.getQuestion(h.space.id, qStale.id).knowledgeNodeIds.length, 1)
    assert.equal(h.store.getQuestion(h.space.id, qFresh.id).knowledgeNodeIds.length, 0)

    const qBackfill = makeSingle(h.store, h.space.id, 'backfill 回收陈旧任务题')
    h.store.recordAttempt(h.space.id, { questionId: qBackfill.id, answer: { choice: 'B' } })
    const backfillRun = h.store.db.prepare('SELECT * FROM question_knowledge_runs WHERE question_id=?').get(qBackfill.id)
    h.store.db.prepare("UPDATE question_knowledge_runs SET status='running', started_at=?, attempt_count=1 WHERE id=?").run('2020-01-01T00:00:00.000Z', backfillRun.id)
    const backfill = await h.service.dispatch('questions.backfillWrongKnowledge', { spaceId: h.space.id })
    await h.service.processWrongKnowledgeQueue(h.space.id)
    assert.equal(backfill.queued, 1)
    assert.equal(h.store.db.prepare('SELECT status FROM question_knowledge_runs WHERE id=?').get(backfillRun.id).status, 'applied')
    assert.equal(h.store.getQuestion(h.space.id, qBackfill.id).knowledgeNodeIds.length, 1)
  } finally {
    h.cleanup()
  }
})

test('conflict and answer-missing questions are needs_review and never auto-ingest knowledge, including cached ready explanations', async () => {
  const h = makeHarness()
  try {
    h.store.setActiveTag('数学')
    const conflict = makeSingle(h.store, h.space.id, '冲突题解释', {
      answerSource: 'ai_conflict', answerStatus: 'conflict', answerConfidence: 0.6, status: 'needs_review',
    })
    const missing = makeSingle(h.store, h.space.id, '无答案题解释', {
      answer: { type: 'single' }, answerText: '', answerSource: 'missing', status: 'needs_review',
    })
    const normal = makeSingle(h.store, h.space.id, '正常题解释')
    const fake = makeFakeAI({
      explain: async (input) => ({
        jobId: `ex-review-${input.question.content}`,
        data: explanationDoc({
          answerCheck: { status: 'not_comparable', note: '无法自动比对' },
          knowledgePoints: [{ key: 'p', title: `解析点-${input.question.content}`, kind: 'concept', summary: '测试', confidence: 0.95 }],
        }),
      }),
    })
    h.service.ai = fake.ai

    const snapshot = {
      content: conflict.content, type: conflict.type, options: conflict.options, answer: conflict.answer,
      answerText: conflict.answerText, explanation: conflict.explanation, subject: conflict.subject,
      tags: conflict.tags, difficulty: conflict.difficulty, selected: true, status: 'needs_review',
      answerSource: 'material', answerStatus: 'ready',
    }
    const sourceText = '冲突题导入文本。'
    h.store.createImportPreview(h.space.id, {
      batchId: 'imp_conflict_review', sourceName: '冲突导入.pdf', sourceKind: 'text', textPreview: sourceText,
      summary: '', engine: 'ai', warnings: [], questions: [{ ...snapshot, key: 'k1' }], nodes: [], edges: [],
      coverage: { totalChunks: 1, analyzedChunks: 1, failedChunks: [] },
      documentPlan: { title: '冲突', kind: 'text', tags: [], chunkCount: 1, charCount: sourceText.length, inputMode: 'text' },
      parsedAt: new Date().toISOString(),
    }, sourceText)
    const importReady = await h.service.dispatch('explanations.generate', {
      spaceId: h.space.id, target: { kind: 'import_question', batchId: 'imp_conflict_review', key: 'k1' },
    })
    assert.equal(importReady.state, 'ready')
    const cachedConflict = await h.service.dispatch('explanations.get', {
      spaceId: h.space.id, target: { kind: 'question', id: conflict.id },
    })
    assert.equal(cachedConflict.cacheKey, importReady.cacheKey)
    assert.equal(cachedConflict.cached, true)
    assert.equal(cachedConflict.state, 'needs_review')
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM nodes').get().n, 0)
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM question_nodes').get().n, 0)

    const regeneratedConflict = await h.service.dispatch('explanations.generate', {
      spaceId: h.space.id, target: { kind: 'question', id: conflict.id }, force: true,
    })
    assert.equal(regeneratedConflict.state, 'needs_review')
    const conflictDoc = h.store.db.prepare('SELECT status FROM explanation_docs WHERE id=?').get(regeneratedConflict.explanationId)
    assert.equal(conflictDoc.status, 'needs_review')
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM nodes').get().n, 0)
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM question_nodes').get().n, 0)

    const missingExplanation = await h.service.dispatch('explanations.generate', {
      spaceId: h.space.id, target: { kind: 'question', id: missing.id },
    })
    assert.equal(missingExplanation.state, 'needs_review')
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM nodes').get().n, 0)
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM question_nodes').get().n, 0)

    const normalExplanation = await h.service.dispatch('explanations.generate', {
      spaceId: h.space.id, target: { kind: 'question', id: normal.id },
    })
    assert.equal(normalExplanation.state, 'ready')
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM nodes').get().n, 1)
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM question_nodes WHERE question_id=?').get(normal.id).n, 1)
  } finally {
    h.cleanup()
  }
})
