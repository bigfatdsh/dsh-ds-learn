import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore } from '../src/host/store.ts'

function makeHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-delete-history-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const space = store.ensureDefaultSpace()
  return {
    dir, store, space,
    cleanup: () => { try { store.close() } catch { /* closed */ } fs.rmSync(dir, { recursive: true, force: true }) },
  }
}

function numericQuestion(space, key, content) {
  return { key, spaceId: space.id, content, type: 'numeric', answer: { type: 'numeric', value: 1 }, selected: true }
}

function commitImport(store, space, questions) {
  const preview = store.createImportPreview(space.id, {
    spaceId: space.id, sourceName: 'history-import.txt', sourceKind: 'file', textPreview: '历史数据导入',
    summary: '历史删除测试', engine: 'ai', warnings: [], questions, nodes: [], edges: [],
    documentPlan: { title: '历史数据资料', kind: 'file', tags: [], chunkCount: 1 },
  }, '历史数据导入正文')
  const committed = store.commitImport(space.id, preview.batchId)
  return { batchId: preview.batchId, ...committed }
}

function count(store, sql, ...args) {
  return Number(store.db.prepare(sql).get(...args)?.n ?? 0)
}

test('deleting an imported batch hard-deletes answered questions, wrong attempts, quiz items and an emptied quiz', () => {
  const h = makeHarness()
  try {
    const { store, space } = h
    const batch = commitImport(store, space, [
      numericQuestion(space, 'q1', '导入历史题一'),
      numericQuestion(space, 'q2', '导入历史题二'),
    ])
    const [q1, q2] = batch.created.questions
    store.recordAttempt(space.id, { questionId: q1, answer: { text: '2' } })
    const quiz = store.createQuiz(space.id, { count: 2, timeLimitSec: 0, mode: 'basic' }, { questionIds: [q1, q2] })
    const submitted = store.submitQuiz(space.id, quiz.id, { answers: { [q1]: { text: '2' }, [q2]: { text: '2' } } })
    assert.equal(submitted.status, 'graded')
    assert.equal(store.listQuestions(space.id, { view: 'wrong', limit: 100 }).total, 2)

    const impact = store.getImportDeleteImpact(space.id, batch.batchId)
    assert.deepEqual(impact.history, { attempts: 3, wrongAttempts: 3, quizItems: 2, quizzes: 1 })
    assert.equal(impact.canDeleteContent, true)
    assert.equal(impact.canDeleteRecord, true)
    assert.equal(impact.blockers.length, 0)
    assert.ok(impact.messages.includes('将删除 3 条作答记录（其中 3 条错题）、2 个测验题目条目；受影响的 1 场测验将重算，若没有剩余题目会删除该测验。'))

    const deleted = store.deleteImportRecord(space.id, batch.batchId, true)
    assert.deepEqual(deleted.historyCleaned, { attempts: 3, wrongAttempts: 3, quizItems: 2, deletedQuizzes: 1, rebuiltQuizzes: 0 })
    assert.ok(deleted.warnings.some(message => /已清理历史记录/.test(message) && /3 条作答记录/.test(message) && /1 场空测验/.test(message)))
    assert.throws(() => store.getImportBatch(space.id, batch.batchId), error => error.code === 'IMPORT_NOT_FOUND')
    assert.throws(() => store.getQuestion(space.id, q1), error => error.code === 'QUESTION_NOT_FOUND')
    assert.throws(() => store.getQuestion(space.id, q2), error => error.code === 'QUESTION_NOT_FOUND')
    assert.throws(() => store.getQuiz(space.id, quiz.id, { expire: false }), error => error.code === 'QUIZ_NOT_FOUND')
    assert.equal(count(store, 'SELECT COUNT(*) AS n FROM attempts WHERE space_id=?', space.id), 0)
    assert.equal(count(store, 'SELECT COUNT(*) AS n FROM quiz_items WHERE quiz_id=?', quiz.id), 0)
    assert.equal(count(store, 'SELECT COUNT(*) AS n FROM quizzes WHERE id=?', quiz.id), 0)
    assert.equal(store.listQuestions(space.id, { view: 'wrong', limit: 100 }).total, 0)
    const audit = store.db.prepare("SELECT diff FROM audit WHERE space_id=? AND kind='import.delete' ORDER BY at DESC LIMIT 1").get(space.id)
    assert.deepEqual(JSON.parse(audit.diff).historyCleaned, { attempts: 3, wrongAttempts: 3, quizItems: 2, deletedQuizzes: 1, rebuiltQuizzes: 0 })
    assert.throws(() => store.deleteImportRecord(space.id, batch.batchId, true), error => error.code === 'IMPORT_NOT_FOUND')
  } finally {
    h.cleanup()
  }
})

test('deleting imported questions from a mixed graded quiz keeps the normal question/attempt and invalidates analysis with rebuilt totals', () => {
  const h = makeHarness()
  try {
    const { store, space } = h
    const normal = store.createQuestion({
      spaceId: space.id, content: '普通题保留', type: 'numeric', answer: { type: 'numeric', value: 1 }, answerText: '1',
    })
    const batch = commitImport(store, space, [
      numericQuestion(space, 'q1', '混合导入题一'),
      numericQuestion(space, 'q2', '混合导入题二'),
    ])
    const [q1, q2] = batch.created.questions
    const quiz = store.createQuiz(space.id, { count: 3, timeLimitSec: 0, mode: 'basic' }, { questionIds: [q1, q2, normal.id] })
    const submitted = store.submitQuiz(space.id, quiz.id, {
      answers: { [q1]: { text: '2' }, [q2]: { text: '2' }, [normal.id]: { text: '1' } },
    })
    assert.equal(submitted.total, 3)
    assert.equal(submitted.score, 1)
    store.setQuizAnalysis(space.id, quiz.id, '旧 AI 分析应失效')
    assert.equal(store.getQuiz(space.id, quiz.id, { expire: false }).status, 'analyzed')

    const impact = store.getImportDeleteImpact(space.id, batch.batchId)
    assert.deepEqual(impact.history, { attempts: 2, wrongAttempts: 2, quizItems: 2, quizzes: 1 })
    const deleted = store.deleteImportRecord(space.id, batch.batchId, true)
    assert.deepEqual(deleted.historyCleaned, { attempts: 2, wrongAttempts: 2, quizItems: 2, deletedQuizzes: 0, rebuiltQuizzes: 1 })
    assert.throws(() => store.getQuestion(space.id, q1), error => error.code === 'QUESTION_NOT_FOUND')
    assert.throws(() => store.getQuestion(space.id, q2), error => error.code === 'QUESTION_NOT_FOUND')
    assert.equal(store.getQuestion(space.id, normal.id).id, normal.id)
    assert.equal(count(store, 'SELECT COUNT(*) AS n FROM attempts WHERE question_id=?', normal.id), 1)
    assert.equal(count(store, 'SELECT COUNT(*) AS n FROM attempts WHERE question_id IN (?, ?)', q1, q2), 0)
    const remaining = store.getQuiz(space.id, quiz.id, { expire: false })
    assert.equal(remaining.status, 'graded')
    assert.equal(remaining.total, 1)
    assert.equal(remaining.score, 1)
    assert.equal(remaining.results.length, 1)
    assert.equal(remaining.results[0].questionId, normal.id)
    assert.equal(remaining.report.total, 1)
    assert.equal(remaining.report.aiAnalysis, undefined)
    assert.equal(remaining.report.correctCount, 1)
    assert.equal(remaining.report.wrongCount, 0)
    assert.equal(count(store, 'SELECT COUNT(*) AS n FROM quiz_items WHERE quiz_id=?', quiz.id), 1)
  } finally {
    h.cleanup()
  }
})

test('deleting imported items from active quizzes cleans drafts/totals, deletes emptied quizzes, and leaves normal drafts intact', () => {
  const h = makeHarness()
  try {
    const { store, space } = h
    const normal = store.createQuestion({
      spaceId: space.id, content: '活跃测验保留题', type: 'numeric', answer: { type: 'numeric', value: 1 }, answerText: '1',
    })
    const batch = commitImport(store, space, [
      numericQuestion(space, 'q1', '活跃混合导入题'),
      numericQuestion(space, 'q2', '活跃单题导入题'),
    ])
    const [q1, q2] = batch.created.questions
    const mixed = store.createQuiz(space.id, { count: 2, timeLimitSec: 0, mode: 'basic' }, { questionIds: [q1, normal.id] })
    const emptied = store.createQuiz(space.id, { count: 1, timeLimitSec: 0, mode: 'basic' }, { questionIds: [q2] })
    store.saveQuizDraft(space.id, mixed.id, { [q1]: { text: '2' }, [normal.id]: { text: '1' } }, {
      confidence: { [q1]: 'sure', [normal.id]: 'unsure' },
      hintsUsed: { [q1]: 1, [normal.id]: 0 },
      durationMs: { [q1]: 1000, [normal.id]: 2000 },
    })
    store.saveQuizDraft(space.id, emptied.id, { [q2]: { text: '2' } }, {
      confidence: { [q2]: 'guess' }, hintsUsed: { [q2]: 2 }, durationMs: { [q2]: 500 },
    })
    const impact = store.getImportDeleteImpact(space.id, batch.batchId)
    assert.deepEqual(impact.history, { attempts: 0, wrongAttempts: 0, quizItems: 2, quizzes: 2 })
    const deleted = store.deleteImportRecord(space.id, batch.batchId, true)
    assert.deepEqual(deleted.historyCleaned, { attempts: 0, wrongAttempts: 0, quizItems: 2, deletedQuizzes: 1, rebuiltQuizzes: 1 })
    assert.throws(() => store.getQuiz(space.id, emptied.id, { expire: false }), error => error.code === 'QUIZ_NOT_FOUND')
    assert.equal(count(store, 'SELECT COUNT(*) AS n FROM quiz_items WHERE quiz_id=?', emptied.id), 0)

    const remaining = store.getQuiz(space.id, mixed.id, { expire: false })
    assert.equal(remaining.status, 'active')
    assert.equal(remaining.total, 1)
    assert.deepEqual(remaining.questions.map(item => item.id), [normal.id])
    assert.deepEqual(remaining.answers, { [normal.id]: { text: '1' } })
    const raw = store.db.prepare('SELECT draft_answers, draft_meta FROM quizzes WHERE id=?').get(mixed.id)
    const draftMeta = JSON.parse(raw.draft_meta)
    assert.deepEqual(JSON.parse(raw.draft_answers), { [normal.id]: { text: '1' } })
    assert.deepEqual(Object.keys(draftMeta.confidence), [normal.id])
    assert.deepEqual(Object.keys(draftMeta.hintsUsed), [normal.id])
    assert.deepEqual(Object.keys(draftMeta.durationMs), [normal.id])
    assert.equal(count(store, 'SELECT COUNT(*) AS n FROM quiz_items WHERE quiz_id=?', mixed.id), 1)
    assert.equal(store.listQuizzes(space.id).some(item => item.id === mixed.id), true)
    assert.equal(store.listQuizzes(space.id).some(item => item.id === emptied.id), false)
  } finally {
    h.cleanup()
  }
})

test('history.wrongAttempts counts finalized wrong answers only and excludes pending/unanswered attempts', () => {
  const h = makeHarness()
  try {
    const { store, space } = h
    const short = (key, content) => ({
      key, spaceId: space.id, content, type: 'short',
      answer: { type: 'short', reference: '参考答案' }, answerText: '参考答案', explanation: '主观解析',
      selected: true, status: 'active', answerSource: 'material', answerStatus: 'ready',
    })
    const batch = commitImport(store, space, [
      numericQuestion(space, 'q1', '有定稿错答的题'),
      short('s1', 'AI 待批改主观题'),
      short('s2', '未批改主观题'),
    ])
    const [qNum, qShort1, qShort2] = batch.created.questions
    const wrong = store.recordAttempt(space.id, { questionId: qNum, answer: { text: '2' } })
    assert.equal(wrong.gradedBy, 'code')
    const pending = store.recordAttempt(space.id, { questionId: qShort1, answer: { text: '待定稿答案' } })
    assert.equal(pending.gradedBy, 'pending')
    const unanswered = store.recordAttempt(space.id, { questionId: qShort2, answer: { text: '未批改答案' } })
    assert.equal(unanswered.gradedBy, 'pending')
    store.db.prepare("UPDATE attempts SET graded_by='unanswered' WHERE id=?").run(unanswered.id)
    const impact = store.getImportDeleteImpact(space.id, batch.batchId)
    assert.deepEqual(impact.history, { attempts: 3, wrongAttempts: 1, quizItems: 0, quizzes: 0 })
    assert.ok(impact.messages.some(message => /将删除 3 条作答记录（其中 1 条错题）/.test(message)))
    const deleted = store.deleteImportRecord(space.id, batch.batchId, true)
    assert.deepEqual(deleted.historyCleaned, { attempts: 3, wrongAttempts: 1, quizItems: 0, deletedQuizzes: 0, rebuiltQuizzes: 0 })
    assert.equal(count(store, 'SELECT COUNT(*) AS n FROM attempts WHERE space_id=?', space.id), 0)
  } finally {
    h.cleanup()
  }
})
