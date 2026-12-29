import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore } from '../src/host/store.ts'
import { LearnAI } from '../src/host/ai.ts'
import { validateQuestionAnswer } from '../src/shared/answer-contract.ts'
import { sniffImportIdentity } from '../src/shared/import-file-identity.ts'
import { parseSourceQuestions, sourceQuestionType } from '../src/host/import-source-repair.ts'

const OPTIONS = [
  { key: 'A', text: '甲' }, { key: 'B', text: '乙' },
  { key: 'C', text: '丙' }, { key: 'D', text: '丁' },
]

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-answer-edge-'))
  const store = new LearnStore(path.join(dir, 'test.sqlite'))
  return { store, cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}

const normalize = (raw, opts = {}) => LearnAI.prototype.normalizeVariant.call({}, raw, {}, opts)

test('store create/update never keeps an invalid objective answer active+ready', () => {
  const { store, cleanup } = tempStore()
  try {
    const space = store.ensureDefaultSpace()
    const created = store.createQuestion({
      spaceId: space.id, content: '非法多选', type: 'multiple', options: OPTIONS,
      answer: { type: 'multiple', choice: ['A'] }, answerText: 'A', status: 'active',
    })
    assert.equal(created.status, 'needs_review')
    assert.equal(created.answerStatus, 'conflict')
    assert.equal(created.autoGradable, false)

    const valid = store.createQuestion({
      spaceId: space.id, content: '合法单选', type: 'single', options: OPTIONS,
      answer: { type: 'single', choice: 'A' }, answerText: 'A', status: 'active',
    })
    const edited = store.updateQuestion(space.id, valid.id, {
      type: 'multiple', answer: { type: 'multiple', choice: ['A'] }, answerText: 'A', status: 'active',
    })
    assert.equal(edited.status, 'needs_review')
    assert.equal(edited.answerStatus, 'conflict')
    assert.equal(edited.autoGradable, false)
    assert.deepEqual(edited.answer.choice, ['A'], 'invalid source choice stays as review evidence')
  } finally {
    cleanup()
  }
})

test('explanation contradiction detection handles punctuation, 本题, 正确选项 and non-letter keys', () => {
  for (const explanation of ['综上，应选C。', '因此，本题选C。', '故本题选C。', '正确选项为C。']) {
    const q = normalize({
      content: '单选题干', type: 'single', options: OPTIONS,
      answer: { choice: 'A' }, answerText: 'A', explanation,
    }, { allowIncomplete: true })
    assert.ok(q, explanation)
    assert.equal(q.status, 'needs_review', explanation)
  }
  const numeric = normalize({
    content: '数字选项', type: 'single',
    options: [{ key: '1', text: '一' }, { key: '2', text: '二' }],
    answer: { choice: '1' }, answerText: '1', explanation: '故选2。',
  }, { allowIncomplete: true })
  assert.equal(numeric.status, 'needs_review')
  const multiChar = normalize({
    content: '多字符选项', type: 'single',
    options: [{ key: 'A1', text: '甲' }, { key: 'B1', text: '乙' }],
    answer: { choice: 'A1' }, answerText: 'A1', explanation: '故选B1。',
  }, { allowIncomplete: true })
  assert.equal(multiChar.status, 'needs_review')
  const rejectedWrongOption = normalize({
    content: '排除干扰项', type: 'single', options: OPTIONS,
    answer: { choice: 'C' }, answerText: 'C', explanation: 'A项错误，故选C。',
  }, { allowIncomplete: true })
  assert.equal(rejectedWrongOption.status, 'active')
})

test('single structured choice vs answerText mismatch is rejected in strict mode and needs review when incomplete', () => {
  const raw = {
    content: '单选答案文本冲突', type: 'single', options: OPTIONS,
    answer: { choice: 'A' }, answerText: 'C', explanation: '解析不提最终选项。',
  }
  assert.equal(normalize(raw), null)
  const loose = normalize(raw, { allowIncomplete: true })
  assert.equal(loose.status, 'needs_review')
})

test('underscore option keys stay compatible with the Bank editor', () => {
  const result = validateQuestionAnswer('single', [
    { key: 'A_1', text: '甲' }, { key: 'A_2', text: '乙' },
  ], { choice: 'A_1' }, 'A_1')
  assert.equal(result.ok, true)
  assert.equal(result.answerText, 'A_1')
})

test('text mentioning %PDF- is not misclassified and no-BOM UTF-16 is accepted by identity sniff', () => {
  const note = Buffer.from('# 笔记\nPDF 文件头是 %PDF-1.7，不能当作 PDF。\n', 'utf8')
  const identity = sniffImportIdentity({ name: 'notes.md', mime: 'text/markdown', head: note })
  assert.equal(identity.format, 'markdown')
  assert.equal(identity.accept, true)

  const utf16 = Buffer.from('Question A\r\nAnswer B\r\n', 'utf16le')
  const sniffed = sniffImportIdentity({ name: 'notes.txt', mime: 'text/plain', head: new Uint8Array(utf16) })
  assert.equal(sniffed.format, 'txt')
  assert.equal(sniffed.accept, true)

  const truncatedUtf8 = Buffer.concat([Buffer.from('a'.repeat(65535)), Buffer.from('中文', 'utf8')]).subarray(0, 65536)
  const cut = sniffImportIdentity({ name: 'notes.txt', mime: 'text/plain', head: truncatedUtf8 })
  assert.equal(cut.accept, true, 'head truncated in the middle of a UTF-8 character must still be detected as text')
  assert.equal(cut.format, 'txt')
})

test('escaped table pipes and a dedicated type column survive source parsing', () => {
  const piped = [
    '题号 | 题干 | 选项A | 选项B | 正确答案',
    '1 | 在C++中，表达式 a\\|b 表示按位或 | 正确 | 错误 | 对',
  ].join('\n')
  const pipedQuestions = parseSourceQuestions(piped)
  assert.equal(pipedQuestions.length, 1)
  assert.match(pipedQuestions[0].stem, /a\|b/)
  assert.equal(pipedQuestions[0].trueFalseChoice, 'true')
  assert.deepEqual(pipedQuestions[0].options.map(o => o.key), ['A', 'B'])

  const typed = [
    '题号 | 题型 | 题干 | 选项A | 选项B | 选项C | 选项D | 答案',
    '1 | 多选题 | 下列属于偶数的是 | 2 | 3 | 4 | 5 | A',
  ].join('\n')
  const typedQuestions = parseSourceQuestions(typed)
  assert.equal(typedQuestions.length, 1)
  assert.equal(typedQuestions[0].typeHint, 'multiple')
  assert.equal(sourceQuestionType(typedQuestions[0], 'single'), 'multiple')
  assert.deepEqual(typedQuestions[0].answerLetters, ['A'])
})

test('lowercase/pipe-like starts in the stem are not mistaken for option A', () => {
  const questions = parseSourceQuestions([
    '1. a、b两数之和为10，则a的值可能是',
    'A. 3', 'B. 4', 'C. 5', 'D. 6', '正确答案：C',
    '2. A|B的取值运算为',
    'A. 甲', 'B. 乙', 'C. 丙', 'D. 丁', '正确答案：B',
  ].join('\n'))
  assert.equal(questions.length, 2)
  assert.match(questions[0].stem, /a、b两数之和/)
  assert.equal(questions[0].options.length, 4)
  assert.equal(new Set(questions[0].options.map(o => o.key)).size, 4)
  assert.match(questions[1].stem, /A\|B/)
})
