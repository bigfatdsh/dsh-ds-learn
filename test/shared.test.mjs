import test from 'node:test'
import assert from 'node:assert/strict'
import { gradeObjective, deriveWrongState, normalizeAnswerText } from '../src/shared/grading.ts'
import { computeMastery, masteryColor, buildMasteryEvidence } from '../src/shared/mastery.ts'
import { fingerprint } from '../src/shared/util.ts'

const base = { options: [], difficulty: 3, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }

function question(id, type, answer, knowledgeNodeIds = ['n1'], difficulty = 3) {
  return { ...base, id, spaceId: 's1', content: `题目 ${id}`, type, answer: { type, ...answer }, answerText: '', explanation: '', subject: '数学', tags: [], knowledgeNodeIds, source: { kind: 'manual' }, aiGenerated: false, fingerprint: id, status: 'active', autoGradable: true, version: 1, difficulty }
}
function attempt(id, questionId, score, extra = {}) {
  return { id, spaceId: 's1', questionId, context: 'quiz', answer: {}, score, correct: score >= 0.5, hintsUsed: 0, durationMs: 1000, gradedBy: 'code', feedback: '', errorTags: [], createdAt: '2026-01-01T00:00:00.000Z', ...extra }
}
function node(id = 'n1') {
  return { id, spaceId: 's1', kind: 'concept', title: id, summary: '', contentMarkdown: '', parentId: null, tags: [], sessionIds: [], aiGenerated: false, status: 'confirmed', positionX: null, positionY: null, pinned: false, createdAt: base.createdAt, updatedAt: base.updatedAt }
}

test('fill and numeric grading', () => {
  const q = question('q1', 'fill', { accepted: ['牛顿', 'Newton'] })
  assert.equal(gradeObjective(q, { text: ' 牛顿 ' }).correct, true)
  assert.equal(gradeObjective(q, { text: '' }).correct, false)
  const n = question('q2', 'numeric', { value: 3.14, tolerance: 0.01 })
  assert.equal(gradeObjective(n, { text: '3.145' }).correct, true)
  assert.equal(gradeObjective(n, { text: '3.2' }).correct, false)
  assert.equal(gradeObjective(n, { text: 'x' }).correct, false)
})

test('single, multiple, true/false grading', () => {
  assert.equal(gradeObjective(question('q', 'single', { choice: 'B' }), { choice: 'b' }).correct, true)
  assert.equal(gradeObjective(question('q', 'multiple', { choice: ['A', 'C'] }), { choice: ['c', 'a'] }).correct, true)
  assert.equal(gradeObjective(question('q', 'multiple', { choice: ['A', 'C'] }), { choice: ['A'] }).correct, false)
  assert.equal(gradeObjective(question('q', 'true_false', { choice: 'false' }), { boolean: false }).correct, true)
  assert.equal(gradeObjective(question('q', 'essay', {}), { text: '证明略' }).graded, false)
  assert.equal(normalizeAnswerText('ＡＢＣ'), 'abc')
})

test('wrong state resets only after a later correct attempt', () => {
  const wrong = deriveWrongState([{ correct: false, score: 0, createdAt: '2026-01-02', gradedBy: 'code' }])
  assert.equal(wrong.unresolved, true)
  const recovered = deriveWrongState([
    { correct: false, score: 0, createdAt: '2026-01-01', gradedBy: 'code' },
    { correct: true, score: 1, createdAt: '2026-01-02', gradedBy: 'code' },
    { correct: false, score: 0, createdAt: '2026-01-03', gradedBy: 'code' },
  ])
  assert.equal(recovered.unresolved, true)
  assert.equal(recovered.wrongCount, 2)
  assert.equal(recovered.correctAfterWrong, 1)
  const pending = deriveWrongState([{ correct: false, score: 0, createdAt: '2026-01-01', gradedBy: 'pending' }])
  assert.equal(pending.everWrong, false)
})

test('mastery moves from wrong/red to correct/green and respects evidence', () => {
  const q = question('q1', 'single', { choice: 'A' })
  const wrong = attempt('a1', 'q1', 0, { confidence: 'sure', createdAt: '2026-01-01T00:00:00.000Z' })
  const wrongView = computeMastery({ nodes: [node()], questions: [q], attempts: [wrong], now: '2026-01-02T00:00:00.000Z' })
  assert.ok(wrongView.n1.value < 45)
  assert.equal(wrongView.n1.band, 'red')
  assert.equal(wrongView.n1.redFlag, true)
  const many = Array.from({ length: 8 }, (_, i) => attempt('c' + i, 'q1', 1, { createdAt: new Date(Date.UTC(2026, 0, 3 + i)).toISOString() }))
  const goodView = computeMastery({ nodes: [node()], questions: [q], attempts: many, now: '2026-01-12T00:00:00.000Z' })
  assert.ok(goodView.n1.value >= 80)
  assert.equal(goodView.n1.band, 'green')
  assert.equal(goodView.n1.redFlag, false)
  assert.ok(goodView.n1.confidence > wrongView.n1.confidence)
})

test('hint usage weakens evidence and recency decays', () => {
  const q = question('q1', 'single', { choice: 'A' })
  const plain = attempt('a', 'q1', 1, { createdAt: '2026-01-10T00:00:00Z' })
  const hinted = attempt('b', 'q1', 1, { hintsUsed: 3, createdAt: '2026-01-10T00:00:00Z' })
  const v1 = computeMastery({ nodes: [node()], questions: [q], attempts: [plain], now: '2026-01-11T00:00:00Z' })
  const v2 = computeMastery({ nodes: [node()], questions: [q], attempts: [hinted], now: '2026-01-11T00:00:00Z' })
  assert.ok(v1.n1.value > v2.n1.value)
  const old = computeMastery({ nodes: [node()], questions: [q], attempts: [plain], now: '2026-06-10T00:00:00Z' })
  assert.ok(v1.n1.value > old.n1.value)
})

test('mastery color is continuous and banded', () => {
  assert.equal(masteryColor(20).band, 'red')
  assert.equal(masteryColor(55).band, 'orange')
  assert.equal(masteryColor(70).band, 'lime')
  assert.equal(masteryColor(90).band, 'green')
  assert.notEqual(masteryColor(20).color, masteryColor(70).color)
  assert.notEqual(masteryColor(70).color, masteryColor(90).color)
})

test('multi-node evidence and explanation', () => {
  const q = question('q1', 'single', { choice: 'A' }, ['n1', 'n2'])
  const nodes = [node('n1'), node('n2')]
  const attempts = [attempt('a1', 'q1', 0), attempt('a2', 'q1', 1, { createdAt: '2026-01-03T00:00:00Z' })]
  const out = computeMastery({ nodes, questions: [q], attempts, now: '2026-01-04T00:00:00Z' })
  assert.ok(out.n1 && out.n2)
  assert.equal(out.n1.value, out.n2.value)
  const ev = buildMasteryEvidence({ nodes, questions: [q], attempts, now: '2026-01-04T00:00:00Z' }, 'n1')
  assert.equal(ev.length, 2)
  assert.ok(ev.some(e => e.correct))
})

test('fingerprint keeps mathematically meaningful punctuation and field boundaries', () => {
  assert.notEqual(fingerprint(['short', '求比值 2:3 是多少']), fingerprint(['short', '求比值 23 是多少']))
  assert.equal(fingerprint(['short', ' 求 比值 2:3 是多少。 ']), fingerprint(['short', '求比值 2:3 是多少']))
  assert.notEqual(fingerprint(['ab', 'c']), fingerprint(['a', 'bc']))
})
