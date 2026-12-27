import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore } from '../src/host/store.ts'

const TYPE_ORDER = ['single', 'multiple', 'true_false', 'fill', 'numeric', 'short', 'calculation', 'essay']

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-quiz-type-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  return { store, cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}

function makeQuestion(store, spaceId, type, label) {
  const base = { spaceId, content: `${label} 题`, type, subject: '数学', answerText: 'A' }
  if (type === 'single') {
    return store.createQuestion({
      ...base, type,
      options: [{ key: 'A', text: '正确' }, { key: 'B', text: '错误' }],
      answer: { type: 'single', choice: 'A' },
    })
  }
  if (type === 'multiple') {
    return store.createQuestion({
      ...base, type,
      options: [{ key: 'A', text: '正确 1' }, { key: 'B', text: '正确 2' }, { key: 'C', text: '错误' }],
      answer: { type: 'multiple', choice: ['A', 'B'] }, answerText: 'AB',
    })
  }
  if (type === 'true_false') {
    return store.createQuestion({
      ...base, type, options: [{ key: 'A', text: '对' }, { key: 'B', text: '错' }],
      answer: { type: 'true_false', choice: 'true' }, answerText: '对',
    })
  }
  if (type === 'fill') {
    return store.createQuestion({ ...base, type, answer: { type: 'fill', accepted: ['答案'] }, answerText: '答案' })
  }
  if (type === 'numeric') {
    return store.createQuestion({ ...base, type, answer: { type: 'numeric', value: 1, tolerance: 0.01 }, answerText: '1' })
  }
  return store.createQuestion({ ...base, type, answer: { type, reference: '参考要点' }, answerText: '参考要点' })
}

test('quiz questions are delivered in canonical type order for every sampling path', () => {
  const { store, cleanup } = tmpStore()
  try {
    const space = store.ensureDefaultSpace()
    const inserted = ['essay', 'single', 'calculation', 'multiple', 'true_false', 'fill', 'numeric', 'short']
    for (const type of inserted) makeQuestion(store, space.id, type, `${type}-order`)
    const picked = store.selectQuizQuestions(space.id, { count: 8, timeLimitSec: 0, mode: 'smart' })
    assert.deepEqual(picked.map(q => q.type), TYPE_ORDER)

    const quota = store.selectQuizQuestions(space.id, {
      count: 3, timeLimitSec: 0, mode: 'smart', typeCounts: { single: 1, multiple: 1, short: 1 },
    })
    assert.deepEqual(quota.map(q => q.type), ['single', 'multiple', 'short'])
  } finally { cleanup() }
})

test('wrongFirst stays inside each type and does not interleave type groups', () => {
  const { store, cleanup } = tmpStore()
  try {
    const space = store.ensureDefaultSpace()
    const singleWrong = makeQuestion(store, space.id, 'single', 'single-wrong')
    const singleRight = makeQuestion(store, space.id, 'single', 'single-right')
    const multipleWrong = makeQuestion(store, space.id, 'multiple', 'multiple-wrong')
    const multipleRight = makeQuestion(store, space.id, 'multiple', 'multiple-right')
    const short = makeQuestion(store, space.id, 'short', 'short')
    const numeric = makeQuestion(store, space.id, 'numeric', 'numeric')
    store.recordAttempt(space.id, { questionId: singleWrong.id, answer: { choice: 'B' }, confidence: 'sure' })
    store.recordAttempt(space.id, { questionId: multipleWrong.id, answer: { choice: ['C'] }, confidence: 'sure' })
    const picked = store.selectQuizQuestions(space.id, {
      count: 6, timeLimitSec: 0, mode: 'smart', wrongFirst: true,
    })
    assert.deepEqual(picked.map(q => q.type), ['single', 'single', 'multiple', 'multiple', 'numeric', 'short'])
    assert.deepEqual(
      picked.filter(q => q.type === 'single').map(q => q.id),
      [singleWrong.id, singleRight.id],
    )
    assert.deepEqual(
      picked.filter(q => q.type === 'multiple').map(q => q.id),
      [multipleWrong.id, multipleRight.id],
    )
    assert.equal(short.stats?.wrong?.unresolved ?? false, false)
    assert.equal(numeric.stats?.wrong?.unresolved ?? false, false)
  } finally { cleanup() }
})

test('explicit questionIds are sorted by type while preserving order inside a type', () => {
  const { store, cleanup } = tmpStore()
  try {
    const space = store.ensureDefaultSpace()
    const singleFirst = makeQuestion(store, space.id, 'single', 'single-first')
    const multiple = makeQuestion(store, space.id, 'multiple', 'multiple')
    const singleSecond = makeQuestion(store, space.id, 'single', 'single-second')
    const numeric = makeQuestion(store, space.id, 'numeric', 'numeric')
    const quiz = store.createQuiz(
      space.id,
      { count: 4, timeLimitSec: 0, mode: 'smart' },
      { questionIds: [numeric.id, multiple.id, singleSecond.id, singleFirst.id] },
    )
    assert.deepEqual(quiz.questions?.map(q => q.id), [singleSecond.id, singleFirst.id, multiple.id, numeric.id])
    assert.deepEqual(quiz.questions?.map(q => q.type), ['single', 'single', 'multiple', 'numeric'])
  } finally { cleanup() }
})

test('existing quiz item positions are read as stored and are never re-sorted on open', () => {
  const { store, cleanup } = tmpStore()
  try {
    const space = store.ensureDefaultSpace()
    const q1 = makeQuestion(store, space.id, 'single', 'old-single')
    const q2 = makeQuestion(store, space.id, 'multiple', 'old-multiple')
    const q3 = makeQuestion(store, space.id, 'short', 'old-short')
    const quiz = store.createQuiz(
      space.id,
      { count: 3, timeLimitSec: 0, mode: 'smart' },
      { questionIds: [q3.id, q2.id, q1.id] },
    )
    const original = quiz.questions.map(q => q.id)
    const reversed = [...original].reverse()
    const update = store.db.prepare('UPDATE quiz_items SET position=? WHERE quiz_id=? AND question_id=?')
    // Positions are unique; move through a temporary range before reordering.
    reversed.forEach((id, position) => update.run(100 + position, quiz.id, id))
    reversed.forEach((id, position) => update.run(position, quiz.id, id))
    const reopened = store.getQuiz(space.id, quiz.id)
    assert.deepEqual(reopened.questions.map(q => q.id), reversed, 'historical quiz order comes from quiz_items.position')
    assert.deepEqual(reopened.questions.map(q => q.order), [0, 1, 2])
  } finally { cleanup() }
})
