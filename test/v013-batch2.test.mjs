import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore } from '../src/host/store.ts'
import { LearnService } from '../src/host/service.ts'

function makeHarness(file) {
  const dir = file ? path.dirname(file) : fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-v013b2-'))
  const dbFile = file ?? path.join(dir, 'learn.sqlite')
  const store = new LearnStore(dbFile)
  const space = store.ensureDefaultSpace()
  const service = new LearnService({ get: () => undefined }, store, dir)
  return {
    dir, dbFile, store, space, service,
    cleanup: () => { try { store.close() } catch { /* already closed */ } fs.rmSync(dir, { recursive: true, force: true }) },
  }
}

function makeFakeAI(overrides = {}) {
  const calls = { grades: [], analyses: [] }
  const ai = {
    gradeQuiz: async (spaceId, quizId, items, hooks) => {
      calls.grades.push({ spaceId, quizId, items: [...items] })
      if (overrides.grade) return overrides.grade(spaceId, quizId, items, hooks, calls.grades.length)
      const out = {}
      for (const item of items) {
        const grade = { score: 1, correct: true, feedback: 'AI 批改正确', errorTags: ['表达不完整'] }
        out[item.questionId] = grade
        await hooks?.onGrade?.(item.questionId, grade)
      }
      return out
    },
    analyzeQuiz: async (spaceId, quizId, quiz) => {
      calls.analyses.push({ spaceId, quizId })
      if (overrides.analyze) return overrides.analyze(spaceId, quizId, quiz, calls.analyses.length)
      return `AI 分析结果 ${calls.analyses.length}`
    },
  }
  return { ai, calls }
}

function makeQuestion(h, overrides = {}) {
  return h.store.createQuestion({
    spaceId: h.space.id, content: '测验题', type: 'short',
    answer: { type: 'short', reference: '参考答案', rubric: '评分要点' }, answerText: '参考答案',
    subject: '数学', tags: [],
    ...overrides,
  })
}

test('quizzes.analyze returns the graded quiz with analysisError when analysis fails', async () => {
  const h = makeHarness()
  try {
    const q = makeQuestion(h, { content: '分析失败但批改成功题' })
    const quiz = h.store.createQuiz(h.space.id, { count: 1, timeLimitSec: 0, mode: 'smart' }, { questionIds: [q.id] })
    h.store.submitQuiz(h.space.id, quiz.id, { answers: { [q.id]: { text: '我的作答' } } })
    const fake = makeFakeAI({ analyze: () => { throw new Error('analysis exploded') } })
    h.service.ai = fake.ai
    const graded = await h.service.dispatch('quizzes.analyze', { spaceId: h.space.id, id: quiz.id })
    assert.equal(graded.status, 'graded')
    assert.equal(graded.report.pendingCount, 0)
    assert.equal(graded.results[0].gradedBy, 'ai')
    assert.equal(graded.results[0].score, 1)
    assert.equal(graded.analysisError, 'analysis exploded')
    assert.equal(graded.report.aiAnalysis, undefined)
    assert.equal(fake.calls.grades.length, 1)
    assert.equal(fake.calls.analyses.length, 1)
    const persisted = h.store.getQuiz(h.space.id, quiz.id)
    assert.equal(persisted.status, 'graded')
    assert.equal(persisted.report.pendingCount, 0)
    assert.equal(persisted.report.aiAnalysis, undefined)
    assert.ok(h.store.listAudit(h.space.id, 30).some(a => a.kind === 'ai.warning' && /测验分析失败/.test(a.summary)))
  } finally {
    h.cleanup()
  }
})

test('quizzes.analyze retries pending grading, caches successful analysis, honors force, and persists analyzed status', async () => {
  const h = makeHarness()
  try {
    const q = makeQuestion(h, { content: '待批改重试题' })
    const quiz = h.store.createQuiz(h.space.id, { count: 1, timeLimitSec: 0, mode: 'smart' }, { questionIds: [q.id] })
    const fake = makeFakeAI({
      grade: (spaceId, quizId, items, hooks, callNo) => {
        if (callNo === 1) throw new Error('first grading attempt failed')
        const out = {}
        for (const item of items) out[item.questionId] = { score: 0.8, correct: true, feedback: '第二次批改成功', errorTags: [] }
        return out
      },
      analyze: (_spaceId, _quizId, _quiz, callNo) => `分析文本-${callNo}`,
    })
    h.service.ai = fake.ai
    const submitted = await h.service.dispatch('quizzes.submit', {
      spaceId: h.space.id, id: quiz.id, submission: { answers: { [q.id]: { text: '我的作答' } } },
    })
    assert.equal(submitted.status, 'submitted')
    assert.equal(submitted.report.pendingCount, 1)
    assert.equal(fake.calls.grades.length, 1)

    const analyzed = await h.service.dispatch('quizzes.analyze', { spaceId: h.space.id, id: quiz.id })
    assert.equal(analyzed.status, 'analyzed')
    assert.equal(analyzed.report.pendingCount, 0)
    assert.equal(analyzed.report.aiAnalysis, '分析文本-1')
    assert.equal(fake.calls.grades.length, 2)
    assert.equal(fake.calls.analyses.length, 1)

    const cached = await h.service.dispatch('quizzes.analyze', { spaceId: h.space.id, id: quiz.id })
    assert.equal(cached.status, 'analyzed')
    assert.equal(cached.report.aiAnalysis, '分析文本-1')
    assert.equal(fake.calls.analyses.length, 1, 'cached analysis must not call AI again')

    const forced = await h.service.dispatch('quizzes.analyze', { spaceId: h.space.id, id: quiz.id, force: true })
    assert.equal(forced.status, 'analyzed')
    assert.equal(forced.report.aiAnalysis, '分析文本-2')
    assert.equal(fake.calls.analyses.length, 2)

    const file = h.dbFile
    h.store.close()
    const reopened = new LearnStore(file)
    const persisted = reopened.getQuiz(h.space.id, quiz.id)
    assert.equal(persisted.status, 'analyzed')
    assert.equal(persisted.report.aiAnalysis, '分析文本-2')
    assert.equal(reopened.listQuizzes(h.space.id)[0].status, 'analyzed')
    reopened.close()
  } finally {
    h.cleanup()
  }
})

test('sweepExpiredQuizzes auto-submits objective quizzes at deadline and leaves pending grading to explicit analyze', async () => {
  const h = makeHarness()
  try {
    const fake = makeFakeAI()
    h.service.ai = fake.ai
    const numeric = h.store.createQuestion({
      spaceId: h.space.id, content: '自动交卷数值题', type: 'numeric', answer: { type: 'numeric', value: 5 },
      answerText: '5', subject: '数学',
    })
    const basic = h.store.createQuiz(h.space.id, { count: 1, timeLimitSec: 60, mode: 'basic' }, { questionIds: [numeric.id] })
    h.store.saveQuizDraft(h.space.id, basic.id, { [numeric.id]: { text: '5' } })
    assert.equal(h.service.sweepExpiredQuizzes(Date.parse(basic.deadlineAt) + 1000), 0, 'inside the 1.5s grace window')
    assert.equal(h.store.getQuiz(h.space.id, basic.id).status, 'active')
    assert.equal(h.service.sweepExpiredQuizzes(Date.parse(basic.deadlineAt) + 2000), 1)
    const swept = h.store.getQuiz(h.space.id, basic.id)
    assert.equal(swept.status, 'graded')
    assert.equal(swept.submittedAt, basic.deadlineAt)
    assert.ok(swept.gradedAt)
    assert.equal(swept.report.durationMs, 60_000)
    assert.equal(swept.durationMs, 60_000)
    assert.equal(swept.score, 1)
    assert.equal(fake.calls.grades.length, 0)

    const short = makeQuestion(h, { content: '到点未批改主观题' })
    const smart = h.store.createQuiz(h.space.id, { count: 1, timeLimitSec: 60, mode: 'smart' }, { questionIds: [short.id] })
    h.store.saveQuizDraft(h.space.id, smart.id, { [short.id]: { text: '已保存的主观草稿' } })
    assert.equal(h.service.sweepExpiredQuizzes(Date.parse(smart.deadlineAt) + 2000), 1)
    const pending = h.store.getQuiz(h.space.id, smart.id)
    assert.equal(pending.status, 'submitted')
    assert.equal(pending.submittedAt, smart.deadlineAt)
    assert.equal(pending.gradedAt, undefined)
    assert.equal(pending.report.pendingCount, 1)
    assert.equal(pending.report.durationMs, 60_000)
    assert.equal(pending.results[0].gradedBy, 'pending')
    assert.equal(fake.calls.grades.length, 0, 'sweeper must not trigger paid AI grading')
  } finally {
    h.cleanup()
  }
})

test('draft_meta migrates to v11, round-trips through getQuiz, and survives late auto-submit', async () => {
  const h = makeHarness()
  let reopened
  try {
    assert.equal(Number(h.store.db.prepare('PRAGMA user_version').get().user_version), 12)
    assert.ok(h.store.db.prepare('PRAGMA table_info(quizzes)').all().some(col => col.name === 'draft_meta'))
    const q = makeQuestion(h, { content: '草稿元数据主观题' })
    const quiz = h.store.createQuiz(h.space.id, { count: 1, timeLimitSec: 60, mode: 'smart' }, { questionIds: [q.id] })
    const saved = await h.service.dispatch('quizzes.saveDraft', {
      spaceId: h.space.id, id: quiz.id, answers: { [q.id]: { text: '草稿答案' } },
      meta: { confidence: { [q.id]: 'sure' }, hintsUsed: { [q.id]: 2 }, durationMs: { [q.id]: 3456 } },
    })
    assert.deepEqual(saved.draftMeta, {
      confidence: { [q.id]: 'sure' }, hintsUsed: { [q.id]: 2 }, durationMs: { [q.id]: 3456 },
    })
    const oldStyle = await h.service.dispatch('quizzes.saveDraft', {
      spaceId: h.space.id, id: quiz.id, answers: { [q.id]: { text: '草稿答案更新' } },
    })
    assert.equal(oldStyle.draftMeta.confidence[q.id], 'sure', 'old saveDraft calls without meta preserve existing metadata')

    const file = h.dbFile
    h.store.close()
    reopened = new LearnStore(file)
    const recovered = reopened.getQuiz(h.space.id, quiz.id)
    assert.equal(recovered.status, 'active')
    assert.equal(recovered.draftMeta.confidence[q.id], 'sure')
    assert.equal(recovered.answers[q.id].text, '草稿答案更新')
    const late = reopened.submitQuiz(h.space.id, quiz.id, {
      answers: { [q.id]: { text: '迟交时新传的答案' } },
      confidence: { [q.id]: 'guess' }, hintsUsed: { [q.id]: 9 }, durationMs: { [q.id]: 9999 }, autoSubmit: true,
    }, { nowMs: Date.parse(quiz.deadlineAt) + 2000 })
    assert.equal(late.submittedAt, quiz.deadlineAt)
    assert.equal(late.results[0].gradedBy, 'pending')
    assert.equal(late.results[0].yourAnswer.text, '草稿答案更新', 'late submit must use the saved draft answers')
    const attempt = reopened.listAttemptsByQuiz(h.space.id, quiz.id)[0]
    assert.equal(attempt.answer.text, '草稿答案更新')
    assert.equal(attempt.confidence, 'sure')
    assert.equal(attempt.hintsUsed, 2)
    assert.equal(attempt.durationMs, 3456)
  } finally {
    try { reopened?.close() } catch { /* already closed */ }
    h.cleanup()
  }
})

test('archiving a question preserves mastery, Today history, wrong evidence and reports while the default bank hides it', () => {
  const h = makeHarness()
  try {
    const q = makeQuestion(h, {
      content: '归档统计题', type: 'numeric', answer: { type: 'numeric', value: 5 },
      answerText: '5', subject: '数学', knowledgeTitles: ['归档统计知识点'],
    })
    const node = h.store.listNodes(h.space.id).find(n => n.title === '归档统计知识点')
    assert.ok(node)
    h.store.recordAttempt(h.space.id, { questionId: q.id, answer: { text: '4' } })
    const beforeSnap = h.store.masterySnapshot(h.space.id)
    const beforeValue = beforeSnap.views[node.id].value
    const beforeToday = h.store.getToday(h.space.id)
    const beforeReport = h.store.getReport(h.space.id)
    assert.equal(beforeToday.stats.attempts, 1)
    assert.equal(beforeToday.stats.wrong, 1)
    assert.equal(beforeReport.totalAttempts, 1)

    h.store.archiveQuestion(h.space.id, q.id)
    assert.equal(h.store.listQuestions(h.space.id).total, 0, 'default bank list still hides archived questions')
    assert.equal(h.store.listQuestions(h.space.id, { view: 'archived' }).total, 1)
    const afterSnap = h.store.masterySnapshot(h.space.id)
    assert.ok(afterSnap.questions.some(item => item.id === q.id && item.status === 'archived'))
    assert.equal(afterSnap.views[node.id].value, beforeValue)
    assert.equal(afterSnap.wrongStates[q.id].unresolved, true)
    const afterToday = h.store.getToday(h.space.id)
    assert.equal(afterToday.stats.attempts, 1)
    assert.equal(afterToday.stats.wrong, 1)
    assert.equal(afterToday.stats.questions, 0)
    assert.ok(afterToday.wrongQuestions.some(item => item.question.id === q.id))
    const afterReport = h.store.getReport(h.space.id)
    assert.equal(afterReport.totalAttempts, beforeReport.totalAttempts)
    assert.equal(afterReport.accuracy, beforeReport.accuracy)
    const graph = h.store.getGraphPayload(h.space.id)
    assert.equal(graph.mastery[node.id].value, beforeValue)
    assert.equal(graph.nodes.find(n => n.id === node.id).questionCount, 1)

    h.store.restoreQuestion(h.space.id, q.id)
    assert.equal(h.store.listQuestions(h.space.id).total, 1)
    assert.equal(h.store.masterySnapshot(h.space.id).views[node.id].value, beforeValue)
    assert.equal(h.store.getToday(h.space.id).stats.wrong, 1)
  } finally {
    h.cleanup()
  }
})

test('quizzes.regrade updates an existing item attempt, rebuilds report/stats, audits, and keeps completed analysis coherent', async () => {
  const h = makeHarness()
  try {
    const fake = makeFakeAI()
    h.service.ai = fake.ai
    const q = makeQuestion(h, {
      content: '人工改判题', type: 'numeric', answer: { type: 'numeric', value: 5 },
      answerText: '5', subject: '数学', knowledgeTitles: ['改判知识点'],
    })
    const quiz = h.store.createQuiz(h.space.id, { count: 1, timeLimitSec: 0, mode: 'basic' }, { questionIds: [q.id] })
    const submitted = await h.service.dispatch('quizzes.submit', {
      spaceId: h.space.id, id: quiz.id, submission: { answers: { [q.id]: { text: '4' } } },
    })
    assert.equal(submitted.score, 0)
    const analyzed = await h.service.dispatch('quizzes.analyze', { spaceId: h.space.id, id: quiz.id })
    assert.equal(analyzed.status, 'analyzed')
    const item = h.store.db.prepare('SELECT id FROM quiz_items WHERE quiz_id=?').get(quiz.id)
    const regraded = await h.service.dispatch('quizzes.regrade', {
      spaceId: h.space.id, quizId: quiz.id, itemId: item.id, score: 1, feedback: '人工确认正确', errorTags: ['审题偏差'],
    })
    assert.equal(regraded.status, 'graded')
    assert.equal(regraded.report.aiAnalysis, undefined, 'regrade must invalidate the old analysis')
    assert.equal(regraded.report.pendingCount, 0)
    assert.equal(regraded.report.score, 1)
    assert.equal(regraded.report.accuracy, 1)
    assert.equal(regraded.report.correctCount, 1)
    assert.equal(regraded.report.wrongCount, 0)
    assert.equal(regraded.results[0].gradedBy, 'manual')
    assert.equal(regraded.results[0].score, 1)
    assert.equal(regraded.results[0].correct, true)
    assert.equal(regraded.results[0].feedback, '人工确认正确')
    assert.deepEqual(regraded.results[0].errorTags, ['审题偏差'])
    const stats = h.store.getQuestion(h.space.id, q.id).stats
    assert.equal(stats.attempts, 1)
    assert.equal(stats.correct, 1)
    assert.equal(stats.wrong.unresolved, false)
    assert.ok(h.store.listAudit(h.space.id, 30).some(a => a.kind === 'quiz.regrade' && a.entityId === quiz.id))
    const reanalyzed = await h.service.dispatch('quizzes.analyze', { spaceId: h.space.id, id: quiz.id })
    assert.equal(reanalyzed.status, 'analyzed')
    assert.equal(reanalyzed.report.aiAnalysis, 'AI 分析结果 2')
    assert.equal(fake.calls.analyses.length, 2)
    await assert.rejects(() => h.service.dispatch('quizzes.regrade', {
      spaceId: h.space.id, quizId: quiz.id, itemId: item.id, score: 2,
    }), /0 到 1/)
  } finally {
    h.cleanup()
  }
})

test('legacy active quizzes treat missing/conflict questions as unanswered and gradePending drops stale pending attempts', async () => {
  const h = makeHarness()
  try {
    const fake = makeFakeAI()
    h.service.ai = fake.ai
    const conflictQ = makeQuestion(h, { content: '旧卷冲突题' })
    const missingQ = makeQuestion(h, { content: '旧卷缺答题' })
    const oldQuiz = h.store.createQuiz(h.space.id, { count: 2, timeLimitSec: 0, mode: 'smart' }, { questionIds: [conflictQ.id, missingQ.id] })
    await h.store.updateQuestion(h.space.id, conflictQ.id, {
      answerSource: 'ai_conflict', answerStatus: 'conflict', status: 'needs_review', answerDraft: JSON.stringify({ first: {}, second: {} }),
    })
    await h.store.updateQuestion(h.space.id, missingQ.id, { answerSource: 'missing' })
    const submitted = await h.service.dispatch('quizzes.submit', {
      spaceId: h.space.id, id: oldQuiz.id,
      submission: { answers: { [conflictQ.id]: { text: '作答冲突题' }, [missingQ.id]: { text: '作答缺答题' } } },
    })
    assert.equal(submitted.status, 'graded')
    assert.equal(submitted.report.pendingCount, 0)
    assert.equal(submitted.report.unansweredCount, 2)
    assert.equal(submitted.report.total, 2)
    assert.deepEqual(submitted.results.map(r => r.gradedBy), ['unanswered', 'unanswered'])
    assert.ok(submitted.results.every(r => r.feedback === '题目状态已变化，未判分'))
    assert.equal(h.store.listAttemptsByQuiz(h.space.id, oldQuiz.id).length, 0)
    assert.equal(fake.calls.grades.length, 0)

    const pendingQ = makeQuestion(h, { content: '旧卷待批改冲突题' })
    const pendingQuiz = h.store.createQuiz(h.space.id, { count: 1, timeLimitSec: 0, mode: 'smart' }, { questionIds: [pendingQ.id] })
    const pendingSubmitted = h.store.submitQuiz(h.space.id, pendingQuiz.id, { answers: { [pendingQ.id]: { text: '旧作答' } } })
    assert.equal(pendingSubmitted.report.pendingCount, 1)
    await h.store.updateQuestion(h.space.id, pendingQ.id, {
      answerSource: 'ai_conflict', answerStatus: 'conflict', status: 'needs_review', answerDraft: JSON.stringify({ first: {}, second: {} }),
    })
    const analyzed = await h.service.dispatch('quizzes.analyze', { spaceId: h.space.id, id: pendingQuiz.id })
    assert.equal(fake.calls.grades.length, 0, 'a question that became a conflict must never be sent to ai.gradeQuiz')
    assert.equal(fake.calls.analyses.length, 1)
    assert.equal(analyzed.status, 'analyzed')
    assert.equal(analyzed.report.pendingCount, 0)
    assert.equal(analyzed.report.unansweredCount, 1)
    assert.equal(analyzed.results[0].gradedBy, 'unanswered')
    assert.equal(analyzed.results[0].feedback, '题目状态已变化，未判分')
    assert.equal(h.store.listAttemptsByQuiz(h.space.id, pendingQuiz.id).length, 0, 'stale pending attempt was removed')
  } finally {
    h.cleanup()
  }
})

test('submittedAt is decided by server time, not client autoSubmit, for early, normal and late submissions', () => {
  const h = makeHarness()
  try {
    const q = h.store.createQuestion({
      spaceId: h.space.id, content: '服务端时间题', type: 'numeric', answer: { type: 'numeric', value: 5 },
      answerText: '5', subject: '数学',
    })
    const makeQuiz = () => h.store.createQuiz(h.space.id, { count: 1, timeLimitSec: 60, mode: 'basic' }, { questionIds: [q.id] })

    const earlyQuiz = makeQuiz()
    const before = Date.now()
    const early = h.store.submitQuiz(h.space.id, earlyQuiz.id, { answers: { [q.id]: { text: '5' } }, autoSubmit: true })
    const after = Date.now()
    assert.notEqual(early.submittedAt, earlyQuiz.deadlineAt)
    assert.ok(Date.parse(early.submittedAt) >= before - 1000 && Date.parse(early.submittedAt) <= after + 1000)
    assert.ok(early.durationMs < 5000)
    assert.equal(early.score, 1)

    const normalQuiz = makeQuiz()
    const normal = h.store.submitQuiz(h.space.id, normalQuiz.id, { answers: { [q.id]: { text: '5' } }, autoSubmit: false })
    assert.notEqual(normal.submittedAt, normalQuiz.deadlineAt)
    assert.ok(Math.abs(Date.parse(normal.submittedAt) - Date.now()) < 5000)
    assert.ok(normal.durationMs < 5000)

    const lateQuiz = makeQuiz()
    h.store.saveQuizDraft(h.space.id, lateQuiz.id, { [q.id]: { text: '5' } })
    const late = h.store.submitQuiz(h.space.id, lateQuiz.id, {
      answers: { [q.id]: { text: '4' } }, autoSubmit: false,
    }, { nowMs: Date.parse(lateQuiz.deadlineAt) + 2000 })
    assert.equal(late.submittedAt, lateQuiz.deadlineAt)
    assert.equal(late.score, 1)
    assert.equal(late.yourAnswer, undefined)
    assert.equal(late.results[0].yourAnswer.text, '5')
    assert.equal(late.durationMs, 60_000)
    assert.equal(late.report.durationMs, 60_000)
  } finally {
    h.cleanup()
  }
})

test('quizzes.create requires count to be an integer 1-60 when provided and defaults only when missing', async () => {
  const h = makeHarness()
  try {
    for (const count of [0, -1, 61, 2.9, '5', null]) {
      await assert.rejects(() => h.service.dispatch('quizzes.create', {
        spaceId: h.space.id, config: { count, timeLimitSec: 0, mode: 'smart' },
      }), error => error.code === 'BAD_REQUEST', `count=${String(count)}`)
    }
    await assert.rejects(() => h.service.dispatch('quizzes.create', {
      spaceId: h.space.id, config: { count: 0, timeLimitSec: 0, mode: 'smart', typeCounts: { single: 1 } },
    }), error => error.code === 'BAD_REQUEST')
    for (let i = 0; i < 5; i++) {
      h.store.createQuestion({
        spaceId: h.space.id, content: `默认题量题 ${i}`, type: 'numeric', answer: { type: 'numeric', value: i + 1 },
        answerText: String(i + 1), subject: '数学',
      })
    }
    const quiz = await h.service.dispatch('quizzes.create', {
      spaceId: h.space.id, config: { timeLimitSec: 0, mode: 'smart', subject: '数学' },
    })
    assert.equal(quiz.questionCount, 5)
    assert.equal(quiz.config.count, 5)
  } finally {
    h.cleanup()
  }
})

test('adoptConflict and regrade roll back both content and audit when audit recording fails', async () => {
  const h = makeHarness()
  try {
    const q = makeQuestion(h, {
      content: '审计回滚采用题', type: 'single', options: [{ key: 'A', text: 'A' }, { key: 'B', text: 'B' }],
      answer: { type: 'single', choice: 'B' }, answerText: 'B', answerSource: 'missing', answerStatus: 'needs_review',
    })
    const draft = {
      first: { answer: { type: 'single', choice: 'A' }, answerText: 'A', confidence: 0.8, evidence: '证据', reasoning: '推理' },
      second: { answer: { type: 'single', choice: 'B' }, answerText: 'B', confidence: 0.7, evidence: '证据2', reasoning: '推理2' },
    }
    h.store.updateQuestion(h.space.id, q.id, {
      answerSource: 'ai_conflict', answerStatus: 'conflict', status: 'needs_review', answerDraft: JSON.stringify(draft),
    })
    const originalAudit = h.store.recordAudit
    h.store.recordAudit = () => { throw new Error('audit storage failed') }
    await assert.rejects(() => h.service.dispatch('questions.adoptConflict', { spaceId: h.space.id, id: q.id, candidate: 'first' }), /audit storage failed/)
    h.store.recordAudit = originalAudit
    const unchanged = h.store.getQuestion(h.space.id, q.id)
    assert.equal(unchanged.answerSource, 'ai_conflict')
    assert.equal(unchanged.answerStatus, 'conflict')
    assert.equal(unchanged.answerDraft, JSON.stringify(draft))
    assert.equal(unchanged.answer.choice, 'B')

    const numeric = h.store.createQuestion({
      spaceId: h.space.id, content: '审计回滚改判题', type: 'numeric', answer: { type: 'numeric', value: 5 },
      answerText: '5', subject: '数学',
    })
    const quiz = h.store.createQuiz(h.space.id, { count: 1, timeLimitSec: 0, mode: 'basic' }, { questionIds: [numeric.id] })
    h.store.submitQuiz(h.space.id, quiz.id, { answers: { [numeric.id]: { text: '4' } } })
    const item = h.store.db.prepare('SELECT id FROM quiz_items WHERE quiz_id=?').get(quiz.id)
    const before = h.store.getQuiz(h.space.id, quiz.id)
    h.store.recordAudit = () => { throw new Error('audit storage failed') }
    await assert.rejects(() => h.service.dispatch('quizzes.regrade', {
      spaceId: h.space.id, quizId: quiz.id, itemId: item.id, score: 1, feedback: '回滚改判',
    }), /audit storage failed/)
    h.store.recordAudit = originalAudit
    const after = h.store.getQuiz(h.space.id, quiz.id)
    assert.equal(after.score, before.score)
    assert.equal(after.results[0].score, 0)
    assert.equal(after.results[0].gradedBy, 'code')
    assert.equal(after.report.correctCount, 0)
    const attempt = h.store.listAttemptsByQuiz(h.space.id, quiz.id)[0]
    assert.equal(attempt.score, 0)
    assert.notEqual(attempt.feedback, '回滚改判')
  } finally {
    h.cleanup()
  }
})

test('Today and Report expose active-tag-scoped quiz availability excluding archived/conflict/missing', () => {
  const h = makeHarness()
  try {
    const base = {
      spaceId: h.space.id, subject: '数学', answerText: 'A', tags: ['范围'],
      type: 'single', options: [{ key: 'A', text: 'A' }, { key: 'B', text: 'B' }], answer: { type: 'single', choice: 'A' },
    }
    h.store.createQuestion({ ...base, content: '可用单选 1', status: 'active' })
    h.store.createQuestion({ ...base, content: '可用单选待确认', status: 'needs_review' })
    h.store.createQuestion({
      ...base, content: '可用主观题', type: 'short', options: [], answer: { type: 'short', reference: '参考' },
      answerText: '参考', status: 'active',
    })
    h.store.createQuestion({
      ...base, content: '冲突单选', status: 'needs_review', answerSource: 'ai_conflict', answerStatus: 'conflict',
    })
    h.store.createQuestion({ ...base, content: '缺答单选', status: 'active', answerSource: 'missing' })
    const archived = h.store.createQuestion({ ...base, content: '归档单选', status: 'active' })
    h.store.archiveQuestion(h.space.id, archived.id)
    h.store.createQuestion({ ...base, content: '其他标签单选', status: 'active', tags: [] })
    h.store.setActiveTag('范围')

    const today = h.store.getToday(h.space.id)
    assert.equal(today.quizBasicAvailable, 2)
    assert.equal(today.quizSmartAvailable, 3)
    const report = h.store.getReport(h.space.id)
    assert.equal(report.quizBasicAvailable, 2)
    assert.equal(report.quizSmartAvailable, 3)
    const basic = h.store.selectQuizQuestions(h.space.id, { count: 60, timeLimitSec: 0, mode: 'basic' })
    const smart = h.store.selectQuizQuestions(h.space.id, { count: 60, timeLimitSec: 0, mode: 'smart' })
    assert.equal(basic.length, 2)
    assert.equal(smart.length, 3)
  } finally {
    h.cleanup()
  }
})
