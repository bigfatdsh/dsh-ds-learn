import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore } from '../src/host/store.ts'

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-store-answer-contract-'))
  const store = new LearnStore(path.join(dir, 'test.sqlite'))
  return { store, dir, cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}

const OPTIONS = [
  { key: 'A', text: '甲' },
  { key: 'B', text: '乙' },
  { key: 'C', text: '丙' },
  { key: 'D', text: '丁' },
]

function makeQuestion(store, spaceId, input, seq = 1) {
  return store.createQuestion({
    spaceId, content: `答案契约测试题 ${seq}`, type: 'single', options: OPTIONS, ...input,
  })
}

test('multiple: 解析片段里的 B 不会被误收，结构里的 A、C 才是唯一答案', () => {
  const { store, cleanup } = tmpStore()
  try {
    const space = store.ensureDefaultSpace()
    const q = makeQuestion(store, space.id, {
      type: 'multiple',
      answer: { type: 'multiple', choice: 'A、C' },
      answerText: 'A、C。解析：B项错误',
    })
    assert.deepEqual(q.answer.choice, ['A', 'C'])
    assert.equal(q.answerText, 'A、C')
    assert.equal(q.autoGradable, true)

    // 结构为空时也只做严格解析：混入解释文字的整段文本不产生任何 key，更不会扫描出 B。
    const proseOnly = makeQuestion(store, space.id, {
      type: 'multiple', answer: {}, answerText: 'A、C（解析：B项错误）',
    }, 2)
    assert.deepEqual(proseOnly.answer.choice, [])
    assert.equal(proseOnly.answerText, '')
    assert.equal(proseOnly.autoGradable, false)

    const explanationOnly = makeQuestion(store, space.id, {
      type: 'multiple', answer: {}, answerText: '解析：B项错误',
    }, 3)
    assert.deepEqual(explanationOnly.answer.choice, [])
    assert.equal(explanationOnly.answerText, '')
    assert.equal(explanationOnly.autoGradable, false)
  } finally { cleanup() }
})

test('choice keys are deduped and ordered by the option list', () => {
  const { store, cleanup } = tmpStore()
  try {
    const space = store.ensureDefaultSpace()
    const fromArray = makeQuestion(store, space.id, {
      type: 'multiple', answer: { type: 'multiple', choice: ['C', 'A', 'C'] },
    })
    assert.deepEqual(fromArray.answer.choice, ['A', 'C'])
    assert.equal(fromArray.answerText, 'A、C')
    assert.equal(fromArray.autoGradable, true)

    const fromText = makeQuestion(store, space.id, {
      type: 'multiple', answer: {}, answerText: '答案：C、A、C',
    }, 2)
    assert.deepEqual(fromText.answer.choice, ['A', 'C'])
    assert.equal(fromText.answerText, 'A、C')
    assert.equal(fromText.autoGradable, true)

    const unorderedOptions = makeQuestion(store, space.id, {
      type: 'multiple',
      options: [{ key: 'D', text: '丁' }, { key: 'B', text: '乙' }, { key: 'A', text: '甲' }, { key: 'C', text: '丙' }],
      answer: { type: 'multiple', choice: ['D', 'B', 'D'] },
    }, 3)
    assert.deepEqual(unorderedOptions.answer.choice, ['B', 'D'])
    assert.equal(unorderedOptions.answerText, 'B、D')
  } finally { cleanup() }
})

test('single: structured choice wins, answerText "A（对）" is parsed strictly to A', () => {
  const { store, cleanup } = tmpStore()
  try {
    const space = store.ensureDefaultSpace()
    const fromText = makeQuestion(store, space.id, {
      type: 'single', answer: {}, answerText: 'A（对）',
    })
    assert.equal(fromText.answer.choice, 'A')
    assert.equal(fromText.answerText, 'A')
    assert.equal(fromText.autoGradable, true)

    const structuredWins = makeQuestion(store, space.id, {
      type: 'single', answer: { type: 'single', choice: 'B' }, answerText: 'A（对）',
    }, 2)
    assert.equal(structuredWins.answer.choice, 'B')
    assert.equal(structuredWins.answerText, 'B', 'stale raw text is regenerated from the structured choice')

    const trailingProse = makeQuestion(store, space.id, {
      type: 'single', answer: {}, answerText: 'A（对）解析',
    }, 3)
    assert.equal(trailingProse.answer.choice ?? '', '')
    assert.equal(trailingProse.answerText, '')
    assert.equal(trailingProse.autoGradable, false)
  } finally { cleanup() }
})

test('multiple with one key keeps that key and is not turned into single or padded', () => {
  const { store, cleanup } = tmpStore()
  try {
    const space = store.ensureDefaultSpace()
    const structured = makeQuestion(store, space.id, {
      type: 'multiple', answer: { type: 'multiple', choice: ['A'] }, answerText: 'A',
    })
    assert.equal(structured.type, 'multiple')
    assert.deepEqual(structured.answer.choice, ['A'])
    assert.equal(structured.answerText, 'A')
    assert.equal(structured.autoGradable, false)

    const fromText = makeQuestion(store, space.id, {
      type: 'multiple', answer: {}, answerText: 'A',
    }, 2)
    assert.equal(fromText.type, 'multiple')
    assert.deepEqual(fromText.answer.choice, ['A'])
    assert.equal(fromText.answerText, 'A')
    assert.equal(fromText.autoGradable, false)
  } finally { cleanup() }
})

test('answerText is regenerated from the normalized spec for every objective type', () => {
  const { store, cleanup } = tmpStore()
  try {
    const space = store.ensureDefaultSpace()
    const single = makeQuestion(store, space.id, {
      type: 'single', answer: { type: 'single', choice: 'C' }, answerText: 'A',
    })
    assert.equal(single.answer.choice, 'C')
    assert.equal(single.answerText, 'C')

    const multiple = makeQuestion(store, space.id, {
      type: 'multiple', answer: { type: 'multiple', choice: ['C', 'A'] }, answerText: 'B项错误',
    }, 2)
    assert.deepEqual(multiple.answer.choice, ['A', 'C'])
    assert.equal(multiple.answerText, 'A、C')

    const trueFalse = makeQuestion(store, space.id, {
      type: 'true_false', answer: { type: 'true_false', choice: 'true' }, answerText: '正确',
    }, 3)
    assert.equal(trueFalse.answer.choice, 'true')
    assert.equal(trueFalse.answerText, '对')
    assert.equal(trueFalse.autoGradable, true)

    const fill = makeQuestion(store, space.id, {
      type: 'fill', options: [], answer: { type: 'fill', accepted: ['甲', '乙', '甲'] }, answerText: '乙或甲',
    }, 4)
    assert.deepEqual(fill.answer.accepted, ['甲', '乙'])
    assert.equal(fill.answerText, '甲')
    assert.equal(fill.autoGradable, true)

    const numeric = makeQuestion(store, space.id, {
      type: 'numeric', options: [], answer: { type: 'numeric', value: 5, unit: 'cm' }, answerText: '5 cm',
    }, 5)
    assert.equal(numeric.answer.value, 5)
    assert.equal(numeric.answerText, '5')
    assert.equal(numeric.autoGradable, true)
  } finally { cleanup() }
})

test('empty answers and invalid keys save without throwing and never look auto-gradable', () => {
  const { store, cleanup } = tmpStore()
  try {
    const space = store.ensureDefaultSpace()
    const emptySingle = makeQuestion(store, space.id, { type: 'single', answer: {}, answerText: '' })
    assert.equal(emptySingle.answer.type, 'single')
    assert.equal(emptySingle.answer.choice ?? '', '')
    assert.equal(emptySingle.answerText, '')
    assert.equal(emptySingle.autoGradable, false)

    const badSingle = makeQuestion(store, space.id, {
      type: 'single', answer: { type: 'single', choice: 'Z' }, answerText: 'Z',
    }, 2)
    assert.equal(badSingle.answer.type, 'single')
    assert.equal(badSingle.answer.choice ?? '', '')
    assert.equal(badSingle.answerText, '')
    assert.equal(badSingle.autoGradable, false)

    const partlyBadMultiple = makeQuestion(store, space.id, {
      type: 'multiple', answer: { type: 'multiple', choice: ['A', 'Z'] }, answerText: '',
    }, 3)
    assert.deepEqual(partlyBadMultiple.answer.choice, ['A'])
    assert.equal(partlyBadMultiple.answerText, 'A')
    assert.equal(partlyBadMultiple.autoGradable, false)

    const emptyMultiple = makeQuestion(store, space.id, {
      type: 'multiple', answer: { type: 'multiple', choice: [] }, answerText: '',
    }, 4)
    assert.deepEqual(emptyMultiple.answer.choice, [])
    assert.equal(emptyMultiple.answerText, '')
    assert.equal(emptyMultiple.autoGradable, false)

    const badNumeric = makeQuestion(store, space.id, {
      type: 'numeric', options: [], answer: { type: 'numeric', value: 'abc' }, answerText: 'abc',
    }, 5)
    assert.equal(badNumeric.answer.value, undefined)
    assert.equal(badNumeric.answerText, '')
    assert.equal(badNumeric.autoGradable, false)

    const emptyTrueFalse = makeQuestion(store, space.id, {
      type: 'true_false', options: [], answer: {}, answerText: '',
    }, 6)
    assert.equal(emptyTrueFalse.answer.choice ?? '', '')
    assert.equal(emptyTrueFalse.answerText, '')
    assert.equal(emptyTrueFalse.autoGradable, false)
  } finally { cleanup() }
})

test('updateQuestion regenerates answerText from the merged structured answer', () => {
  const { store, cleanup } = tmpStore()
  try {
    const space = store.ensureDefaultSpace()
    const q = makeQuestion(store, space.id, {
      type: 'single', answer: { type: 'single', choice: 'A' }, answerText: 'A',
    })
    const updated = store.updateQuestion(space.id, q.id, { answer: { type: 'single', choice: 'C' } })
    assert.equal(updated.answer.choice, 'C')
    assert.equal(updated.answerText, 'C', 'stale merged answerText must not survive an answer edit')
    assert.equal(updated.autoGradable, true)
  } finally { cleanup() }
})
