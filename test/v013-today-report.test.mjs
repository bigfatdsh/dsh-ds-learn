import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore } from '../src/host/store.ts'
import {
  basicQuizUnavailableCopy,
  buildReportPrefill,
  buildTodayReviewPrefill,
} from '../src/client/pages/today-report-state.ts'

const DAY_MS = 86_400_000

function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-v013-today-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const space = store.ensureDefaultSpace()
  return {
    dir, store, space,
    cleanup: () => { try { store.close() } catch { /* closed */ } fs.rmSync(dir, { recursive: true, force: true }) },
  }
}

function numeric(store, spaceId, content, title, extra = {}) {
  return store.createQuestion({
    spaceId, content, type: 'numeric', answer: { type: 'numeric', value: 1 },
    knowledgeTitles: [title], ...extra,
  })
}

function ageAttempts(store, spaceId, questionId, days) {
  store.db.prepare('UPDATE attempts SET created_at=? WHERE space_id=? AND question_id=?')
    .run(new Date(Date.now() - days * DAY_MS).toISOString(), spaceId, questionId)
}

test('no evidence yields null mastery/independent data instead of fake zeros', () => {
  const h = harness()
  try {
    const today = h.store.getToday(h.space.id)
    const report = h.store.getReport(h.space.id)
    assert.equal(today.stats.avgMastery, null)
    assert.equal(today.stats.nodes, 0)
    assert.equal(today.dueTotal, 0)
    assert.equal(report.strongest, null)
    assert.equal(report.independentCount, 0)
    assert.equal(report.independentAccuracy, null)
    assert.equal(report.retention, null)
    assert.equal(report.activeQuestionCount, 0)
  } finally { h.cleanup() }
})

test('average mastery only averages evaluated confirmed concepts', () => {
  const h = harness()
  try {
    const qa = numeric(h.store, h.space.id, '已测', 'A')
    numeric(h.store, h.space.id, '未测', 'B')
    h.store.recordAttempt(h.space.id, { questionId: qa.id, answer: { text: '1' } })
    const snap = h.store.masterySnapshot(h.space.id)
    const values = snap.nodes.filter(n => n.status === 'confirmed').map(n => snap.views[n.id])
    const evaluated = values.find(v => v.evidenceCount > 0)
    const untouched = values.find(v => v.evidenceCount === 0)
    assert.ok(evaluated)
    assert.ok(untouched)
    const today = h.store.getToday(h.space.id)
    assert.equal(today.stats.nodes, 2)
    assert.equal(today.stats.avgMastery, Math.round(evaluated.value * 10) / 10)
    assert.equal(untouched.value, 50)
    assert.notEqual(today.stats.avgMastery, 50)
    assert.equal(today.stats.attempts, 1)
  } finally { h.cleanup() }
})

test('pending concepts are excluded from report distribution, radar and strongest; confirmed counts match Today', () => {
  const h = harness()
  try {
    h.store.createNode({ spaceId: h.space.id, kind: 'concept', title: '待确认', status: 'pending' })
    const qa = numeric(h.store, h.space.id, '已确认题', '已确认')
    h.store.recordAttempt(h.space.id, { questionId: qa.id, answer: { text: '1' } })
    const report = h.store.getReport(h.space.id)
    const today = h.store.getToday(h.space.id)
    assert.equal(today.stats.nodes, 1)
    assert.equal(report.masteryDistribution.reduce((n, x) => n + x.count, 0), 1)
    assert.deepEqual(report.radar.map(x => x.title), ['已确认'])
    assert.equal(report.strongest.title, '已确认')
  } finally { h.cleanup() }
})

test('strongest is selected from all confirmed evaluated concepts, not the end of the weakest-10 radar', () => {
  const h = harness()
  try {
    const qs = []
    for (let i = 0; i < 12; i++) {
      const q = numeric(h.store, h.space.id, `题 ${i}`, `概念${i}`)
      qs.push(q)
      for (let k = 0; k < 2; k++) h.store.recordAttempt(h.space.id, { questionId: q.id, answer: { text: '1' } })
    }
    for (let i = 0; i < 2; i++) h.store.recordAttempt(h.space.id, { questionId: qs[i].id, answer: { text: '1' } })
    const snap = h.store.masterySnapshot(h.space.id)
    const all = Object.values(snap.views).filter(v => v.evidenceCount > 0)
    const trueMax = Math.max(...all.map(v => v.value))
    const report = h.store.getReport(h.space.id)
    assert.equal(report.radar.length, 10)
    assert.ok(report.strongest)
    assert.equal(report.strongest.value, Math.round(trueMax * 10) / 10)
    assert.ok(report.strongest.value > Math.max(...report.radar.map(x => x.value)))
  } finally { h.cleanup() }
})

test('independent accuracy returns null without samples, counts samples, and keeps no-hint import attempts', () => {
  const h = harness()
  try {
    const q = numeric(h.store, h.space.id, '1+1', '加法')
    h.store.recordAttempt(h.space.id, { questionId: q.id, answer: { text: '1' }, hintsUsed: 1 })
    let report = h.store.getReport(h.space.id)
    assert.equal(report.totalAttempts, 1)
    assert.equal(report.independentCount, 0)
    assert.equal(report.independentAccuracy, null)
    h.store.recordAttempt(h.space.id, { questionId: q.id, answer: { text: '1' }, hintsUsed: 0, context: 'import' })
    report = h.store.getReport(h.space.id)
    assert.equal(report.totalAttempts, 2)
    assert.equal(report.independentCount, 1)
    assert.equal(report.independentAccuracy, 1)
  } finally { h.cleanup() }
})

test('due review waits for a mastery-based interval; fresh correct answers are not called due', () => {
  const h = harness()
  try {
    const q = numeric(h.store, h.space.id, '间隔题', '间隔概念')
    for (let i = 0; i < 2; i++) h.store.recordAttempt(h.space.id, { questionId: q.id, answer: { text: '1' } })
    let today = h.store.getToday(h.space.id)
    assert.equal(today.dueTotal, 0)
    assert.equal(today.due.length, 0)
    ageAttempts(h.store, h.space.id, q.id, 9)
    today = h.store.getToday(h.space.id)
    assert.equal(today.dueTotal, 1)
    assert.equal(today.due.length, 1)
    assert.equal(today.due[0].reason, '间隔复习到期')
    assert.ok(today.due[0].value >= 62)
  } finally { h.cleanup() }
})

test('unresolved wrong concepts are due immediately and Daily review limit 60 is honored', () => {
  const h = harness()
  try {
    const wrongQ = numeric(h.store, h.space.id, '错题', '错题概念')
    h.store.recordAttempt(h.space.id, { questionId: wrongQ.id, answer: { text: '0' } })
    let today = h.store.getToday(h.space.id)
    assert.equal(today.dueTotal, 1)
    assert.equal(today.due[0].reason, '还有 1 道错题未清')
    assert.equal(h.store.getSettings().dailyReviewLimit, 12)

    h.store.updateSettings({ dailyReviewLimit: 60 })
    for (let i = 0; i < 30; i++) {
      const q = numeric(h.store, h.space.id, `复习 ${i}`, `复习概念${i}`)
      for (let k = 0; k < 2; k++) h.store.recordAttempt(h.space.id, { questionId: q.id, answer: { text: '1' } })
    }
    h.store.db.prepare('UPDATE attempts SET created_at=? WHERE space_id=?')
      .run(new Date(Date.now() - 9 * DAY_MS).toISOString(), h.space.id)
    today = h.store.getToday(h.space.id)
    assert.equal(h.store.getSettings().dailyReviewLimit, 60)
    assert.equal(today.dueTotal, 31)
    assert.equal(today.due.length, 31)
  } finally { h.cleanup() }
})

test('Today plan and headline both prioritize unresolved wrong answers over due review', () => {
  const h = harness()
  try {
    const dueQ = numeric(h.store, h.space.id, '到期题', '到期概念')
    h.store.recordAttempt(h.space.id, { questionId: dueQ.id, answer: { text: '1' } })
    ageAttempts(h.store, h.space.id, dueQ.id, 9)
    const wrongQ = numeric(h.store, h.space.id, '错题', '错题概念')
    h.store.recordAttempt(h.space.id, { questionId: wrongQ.id, answer: { text: '0' } })
    const today = h.store.getToday(h.space.id)
    assert.ok(today.dueTotal >= 1)
    assert.ok(today.stats.wrong >= 1)
    assert.equal(today.plan.action, 'review')
    assert.match(today.plan.label, /错题/)
    assert.match(today.headline, /错题/)
    assert.doesNotMatch(today.headline, /到期/)
  } finally { h.cleanup() }
})

test('quiz tag filtering happens before LIMIT, and quizCount is not capped at 100', () => {
  const h = harness()
  try {
    const q = numeric(h.store, h.space.id, '题', '概念')
    const ids = []
    for (let i = 0; i < 3; i++) {
      const z = h.store.createQuiz(h.space.id, { count: 1, timeLimitSec: 0, mode: 'basic', tag: 'A' }, { questionIds: [q.id], title: `A-${i}` })
      ids.push(z.id)
      h.store.db.prepare('UPDATE quizzes SET created_at=? WHERE id=?').run(new Date(1700000000000 + i * 1000).toISOString(), z.id)
    }
    for (let i = 0; i < 5; i++) {
      const z = h.store.createQuiz(h.space.id, { count: 1, timeLimitSec: 0, mode: 'basic', tag: 'B' }, { questionIds: [q.id], title: `B-${i}` })
      h.store.db.prepare('UPDATE quizzes SET created_at=? WHERE id=?').run(new Date(1700000100000 + i * 1000).toISOString(), z.id)
    }
    h.store.setActiveTag('A')
    assert.deepEqual(h.store.listQuizzes(h.space.id, 5).map(x => x.title).sort(), ['A-0', 'A-1', 'A-2'])
    assert.equal(h.store.getToday(h.space.id).recentQuizzes.length, 3)
    assert.equal(h.store.getReport(h.space.id).quizCount, 3)
    h.store.setActiveTag('')
    for (let i = 0; i < 102; i++) {
      h.store.createQuiz(h.space.id, { count: 1, timeLimitSec: 0, mode: 'basic' }, { questionIds: [q.id], title: `X-${i}` })
    }
    const dbCount = Number(h.store.db.prepare('SELECT COUNT(*) AS n FROM quizzes WHERE space_id=?').get(h.space.id).n)
    assert.equal(dbCount, 110)
    assert.equal(h.store.countQuizzes(h.space.id), 110)
    assert.equal(h.store.listQuizzes(h.space.id, 1000).length, 100)
    assert.equal(h.store.getReport(h.space.id).quizCount, 110)
  } finally { h.cleanup() }
})

test('prefill helpers respect settings, available questions and untruncated Today counts', () => {
  const settings = { defaultQuestionCount: 5, defaultTimeLimitSec: 600 }
  assert.equal(buildTodayReviewPrefill({ dueTotal: 1, quizBasicAvailable: 10, quizSmartAvailable: 10, stats: { questions: 8, wrong: 1 } }, settings).count, 2)
  assert.equal(buildTodayReviewPrefill({ dueTotal: 30, quizBasicAvailable: 10, quizSmartAvailable: 10, stats: { questions: 10, wrong: 30 } }, settings).count, 5)
  assert.equal(buildTodayReviewPrefill({ dueTotal: 30, quizBasicAvailable: 2, quizSmartAvailable: 30, stats: { questions: 100, wrong: 30 } }, settings).count, 2)
  assert.equal(buildTodayReviewPrefill({ dueTotal: 30, quizBasicAvailable: 10, quizSmartAvailable: 3, stats: { questions: 100, wrong: 30 } }, settings, 'smart').count, 3)
  assert.equal(buildTodayReviewPrefill({ dueTotal: 30, quizBasicAvailable: 10, quizSmartAvailable: 10, stats: { questions: 10, wrong: 30 } }, { ...settings, defaultQuestionCount: 1 }).count, 1)
  assert.equal(buildTodayReviewPrefill({ dueTotal: 0, quizBasicAvailable: 0, quizSmartAvailable: 0, stats: { questions: 0, wrong: 0 } }, settings).count, 1)
  assert.equal(buildReportPrefill(settings, 5, true, 2).count, 2)
  assert.equal(buildReportPrefill({ ...settings, defaultQuestionCount: 1 }, 5, false, 9).count, 1)
  assert.equal(buildReportPrefill(settings, 1, true, 0).count, 1)
  assert.equal(buildReportPrefill(settings, 5, true, 9).wrongFirst, true)
  assert.equal(buildReportPrefill(settings, 5, true, 3, 'smart').mode, 'smart')
  assert.equal(buildReportPrefill(settings, 5, true, 3, 'smart').count, 3)
})

test('real snapshot fixture exposes quizBasicAvailable=49 and quizSmartAvailable=97', () => {
  const h = harness()
  try {
    for (let i = 0; i < 49; i++) {
      h.store.createQuestion({
        spaceId: h.space.id, content: `基础题 ${i}`, type: 'single', tags: ['范围'], subject: '数学',
        options: [{ key: 'A', text: '正确' }, { key: 'B', text: '错误' }],
        answer: { type: 'single', choice: 'A' }, answerText: 'A', status: 'active',
      })
    }
    for (let i = 0; i < 48; i++) {
      h.store.createQuestion({
        spaceId: h.space.id, content: `主观题 ${i}`, type: 'short', tags: ['范围'], subject: '数学',
        options: [], answer: { type: 'short', reference: '参考' }, answerText: '参考', status: 'active',
      })
    }
    h.store.setActiveTag('范围')
    const today = h.store.getToday(h.space.id)
    const report = h.store.getReport(h.space.id)
    assert.equal(today.quizBasicAvailable, 49)
    assert.equal(today.quizSmartAvailable, 97)
    assert.equal(report.quizBasicAvailable, 49)
    assert.equal(report.quizSmartAvailable, 97)
    assert.equal(today.stats.questions, 97)
    assert.equal(buildReportPrefill({ defaultQuestionCount: 30, defaultTimeLimitSec: 600 }, 30, false, report.quizBasicAvailable).count, 30)
    assert.equal(buildReportPrefill({ defaultQuestionCount: 30, defaultTimeLimitSec: 600 }, 30, false, report.quizSmartAvailable, 'smart').count, 30)
  } finally { h.cleanup() }
})

test('zero basic availability offers smart mode only when smart questions exist', () => {
  assert.equal(
    basicQuizUnavailableCopy(3),
    '当前范围没有可用于基础测验的题，可改用智能模式或补充答案。',
  )
  assert.doesNotMatch(basicQuizUnavailableCopy(0), /智能模式/)
  const h = harness()
  try {
    for (let i = 0; i < 3; i++) {
      h.store.createQuestion({
        spaceId: h.space.id, content: `主观 ${i}`, type: 'short', tags: ['范围'], subject: '数学',
        options: [], answer: { type: 'short', reference: '参考' }, answerText: '参考', status: 'active',
      })
    }
    h.store.setActiveTag('范围')
    const today = h.store.getToday(h.space.id)
    const report = h.store.getReport(h.space.id)
    assert.equal(today.quizBasicAvailable, 0)
    assert.equal(today.quizSmartAvailable, 3)
    assert.equal(report.quizBasicAvailable, 0)
    assert.equal(report.quizSmartAvailable, 3)
    const settings = { defaultQuestionCount: 5, defaultTimeLimitSec: 600 }
    const base = { ...today, dueTotal: 5, stats: { ...today.stats, wrong: 5 } }
    assert.equal(buildTodayReviewPrefill(base, settings).count, 1)
    assert.equal(buildTodayReviewPrefill(base, settings, 'smart').count, 3)
    assert.equal(buildTodayReviewPrefill(base, settings, 'smart').mode, 'smart')
    assert.equal(buildReportPrefill(settings, 5, false, report.quizSmartAvailable, 'smart').count, 3)
  } finally { h.cleanup() }
})

test('archiving keeps historical report evidence while activeQuestionCount only counts active questions', () => {
  const h = harness()
  try {
    const q = numeric(h.store, h.space.id, '归档题', '归档概念')
    h.store.recordAttempt(h.space.id, { questionId: q.id, answer: { text: '1' } })
    const before = h.store.getReport(h.space.id)
    h.store.archiveQuestion(h.space.id, q.id)
    const after = h.store.getReport(h.space.id)
    assert.equal(after.totalAttempts, before.totalAttempts)
    assert.equal(after.accuracy, before.accuracy)
    assert.equal(after.independentCount, before.independentCount)
    assert.equal(after.activeQuestionCount, 0)
    assert.equal(after.strongest.title, '归档概念')
    assert.equal(after.masteryDistribution.reduce((n, x) => n + x.count, 0), 1)
  } finally { h.cleanup() }
})

test('Today/Reports empty, insufficient-data, strongest and due copy are wired', () => {
  const todaySrc = fs.readFileSync(new URL('../src/client/pages/Today.tsx', import.meta.url), 'utf8')
  const reportsSrc = fs.readFileSync(new URL('../src/client/pages/Reports.tsx', import.meta.url), 'utf8')
  assert.match(todaySrc, /尚未形成评估/)
  assert.match(todaySrc, /错题优先，按到期紧迫度排序/)
  assert.doesNotMatch(todaySrc, /按遗忘风险排序/)
  assert.doesNotMatch(todaySrc, /Math\.max\(3/)
  assert.match(reportsSrc, /数据不足/)
  assert.match(reportsSrc, /report\.independentCount > 0/)
  assert.match(reportsSrc, /const strongest = report\.strongest/)
  assert.match(reportsSrc, /最稳「/)
  assert.doesNotMatch(reportsSrc, /Math\.max\(3/)
  assert.match(todaySrc, /quizBasicAvailable/)
  assert.match(todaySrc, /quizSmartAvailable/)
  assert.match(todaySrc, /disabled=\{planIsQuiz && basicQuizBlocked\}/)
  assert.match(todaySrc, /basicQuizUnavailableCopy/)
  assert.match(todaySrc, /smartPrefill/)
  assert.match(reportsSrc, /report\.quizBasicAvailable/)
  assert.match(reportsSrc, /report\.quizSmartAvailable/)
  assert.match(reportsSrc, /disabled=\{next\.disabled\}/)
  assert.match(reportsSrc, /basicQuizUnavailableCopy/)
})
