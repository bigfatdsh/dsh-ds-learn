import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore } from '../src/host/store.ts'
import { LearnService } from '../src/host/service.ts'

function makeHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-analysis-stale-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const space = store.ensureDefaultSpace()
  const service = new LearnService({ get: () => undefined }, store, dir)
  return {
    dir, store, space, service,
    cleanup: () => { try { store.close() } catch { /* closed */ } fs.rmSync(dir, { recursive: true, force: true }) },
  }
}

function numeric(space, key, content) {
  return { key, spaceId: space.id, content, type: 'numeric', answer: { type: 'numeric', value: 1 }, selected: true }
}

function commitImport(store, space, questions) {
  const preview = store.createImportPreview(space.id, {
    spaceId: space.id, sourceName: 'analysis-stale.txt', sourceKind: 'file', textPreview: '分析并发材料',
    summary: '分析并发测试', engine: 'ai', warnings: [], questions, nodes: [], edges: [],
    documentPlan: { title: '分析并发资料', kind: 'file', tags: [], chunkCount: 1 },
  }, '分析并发正文')
  return { batchId: preview.batchId, ...store.commitImport(space.id, preview.batchId) }
}

function gate() {
  let release = () => {}
  let reachedResolve
  const reached = new Promise(resolve => { reachedResolve = resolve })
  const wait = new Promise(resolve => { release = resolve })
  return { reached, wait, release, resolveReached: () => reachedResolve() }
}

test('stale quiz analysis is discarded when an imported question is deleted during the AI call', async () => {
  const h = makeHarness()
  try {
    const normal = h.store.createQuestion({
      spaceId: h.space.id, content: '分析并发保留题', type: 'numeric',
      answer: { type: 'numeric', value: 1 }, answerText: '1',
    })
    const batch = commitImport(h.store, h.space, [numeric(h.space, 'q1', '分析并发导入题')])
    const imported = batch.created.questions[0]
    const quiz = h.store.createQuiz(h.space.id, { count: 2, timeLimitSec: 0, mode: 'basic' }, { questionIds: [imported, normal.id] })
    h.store.submitQuiz(h.space.id, quiz.id, { answers: { [imported]: { text: '1' }, [normal.id]: { text: '1' } } })
    const g = gate()
    h.service.ai = {
      analyzeQuiz: async () => {
        g.resolveReached()
        await g.wait
        return '这段旧 AI 分析不应落库'
      },
    }
    const analyzePromise = h.service.dispatch('quizzes.analyze', { spaceId: h.space.id, id: quiz.id })
    await g.reached
    h.store.deleteImportRecord(h.space.id, batch.batchId, true)
    g.release()
    const result = await analyzePromise
    assert.match(String(result.analysisError), /变化|丢弃/)
    assert.equal(result.status, 'graded')
    assert.equal(result.total, 1)
    assert.equal(result.report.aiAnalysis, undefined)
    const current = h.store.getQuiz(h.space.id, quiz.id, { expire: false })
    assert.equal(current.status, 'graded')
    assert.equal(current.total, 1)
    assert.equal(current.report.aiAnalysis, undefined)
    const rawReport = h.store.db.prepare('SELECT report FROM quiz_reports WHERE quiz_id=?').get(quiz.id).report
    assert.equal(JSON.parse(rawReport).aiAnalysis, undefined)
    assert.equal(Number(h.store.db.prepare('SELECT COUNT(*) AS n FROM attempts WHERE question_id=?').get(imported).n), 0)
    assert.equal(Number(h.store.db.prepare('SELECT COUNT(*) AS n FROM attempts WHERE question_id=?').get(normal.id).n), 1)
  } finally {
    h.cleanup()
  }
})

test('analysis completion throws QUIZ_STALE when the quiz is deleted during the AI call', async () => {
  const h = makeHarness()
  try {
    const batch = commitImport(h.store, h.space, [numeric(h.space, 'q1', '分析中删除整场的导入题')])
    const imported = batch.created.questions[0]
    const quiz = h.store.createQuiz(h.space.id, { count: 1, timeLimitSec: 0, mode: 'basic' }, { questionIds: [imported] })
    h.store.submitQuiz(h.space.id, quiz.id, { answers: { [imported]: { text: '1' } } })
    const g = gate()
    h.service.ai = {
      analyzeQuiz: async () => {
        g.resolveReached()
        await g.wait
        return '整场测验已删除的旧分析'
      },
    }
    const analyzePromise = h.service.dispatch('quizzes.analyze', { spaceId: h.space.id, id: quiz.id })
    await g.reached
    h.store.deleteImportRecord(h.space.id, batch.batchId, true)
    assert.throws(() => h.store.getQuiz(h.space.id, quiz.id, { expire: false }), error => error.code === 'QUIZ_NOT_FOUND')
    g.release()
    await assert.rejects(analyzePromise, error => error.code === 'QUIZ_STALE' && /删除/.test(error.message))
    assert.equal(Number(h.store.db.prepare('SELECT COUNT(*) AS n FROM quiz_reports WHERE quiz_id=?').get(quiz.id).n), 0)
    assert.equal(Number(h.store.db.prepare('SELECT COUNT(*) AS n FROM quizzes WHERE id=?').get(quiz.id).n), 0)
  } finally {
    h.cleanup()
  }
})
