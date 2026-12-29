import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyAnswerKeySection,
  matchSourceQuestion,
  parseAnswerKeyLines,
  parseSourceQuestions,
  sourceHasAnswer,
  sourceQuestionType,
} from '../src/host/import-source-repair.ts'

function parseOne(lines) {
  const sources = parseSourceQuestions(Array.isArray(lines) ? lines.join('\n') : lines)
  assert.equal(sources.length, 1)
  return sources[0]
}

test('keeps only the answer prefix when a choice answer and explanation share a line', () => {
  const source = parseOne([
    '1.（单选）价值是什么',
    'A. 使用价值',
    'B. 价格',
    'C. 价值',
    'D. 交换价值',
    '正确答案：C。解析：A项是使用价值，B项是价格，D项错误。',
  ])
  assert.equal(source.typeHint, 'single')
  assert.deepEqual(source.options.map(option => [option.key, option.text]), [
    ['A', '使用价值'], ['B', '价格'], ['C', '价值'], ['D', '交换价值'],
  ])
  assert.deepEqual(source.answerLetters, ['C'])
  assert.equal(source.answerText, 'C')
  assert.match(source.explanation, /A项是使用价值/)
  assert.doesNotMatch(source.explanation, /正确答案/)
  assert.equal(sourceQuestionType(source, 'short'), 'single')
  assert.equal(sourceHasAnswer(source), true)
})

test('supports multi-select answer spellings, dedupe and option-order sorting', () => {
  const formats = [
    ['AC', ['A', 'C']],
    ['A、C', ['A', 'C']],
    ['A,C', ['A', 'C']],
    ['A C', ['A', 'C']],
    ['A/C', ['A', 'C']],
    ['A和C', ['A', 'C']],
    ['C、A、C', ['A', 'C']],
    ['Ａ、Ｃ', ['A', 'C']],
  ]
  const lines = []
  formats.forEach(([answer], index) => {
    const number = index + 1
    lines.push(
      `${number}.（多选）多选题${number}`,
      'A. 甲', 'B. 乙', 'C. 丙', 'D. 丁',
      `正确答案：${answer}`,
    )
  })
  const sources = parseSourceQuestions(lines.join('\n'))
  assert.equal(sources.length, formats.length)
  sources.forEach((source, index) => {
    assert.equal(source.typeHint, 'multiple')
    assert.deepEqual(source.answerLetters, formats[index][1])
    assert.equal(sourceQuestionType(source, 'single'), 'multiple')
    assert.equal(sourceHasAnswer(source), true)
  })
})

test('does not treat explanation letters or invalid option keys as answers', () => {
  const [explanationLetters, invalidKey, proseAnswer] = parseSourceQuestions([
    '1.（单选）解释里的字母不是答案',
    'A. 甲', 'B. 乙', 'C. 丙', 'D. 丁',
    '正确答案：A；解析：B项、C项、D项错误。',
    '2.（多选）包含选项之外的字母',
    'A. 甲', 'B. 乙', 'C. 丙', 'D. 丁',
    '正确答案：A、E',
    '3.（单选）答案区是说明文字',
    'A. 甲', 'B. 乙', 'C. 丙', 'D. 丁',
    '正确答案：B项错误',
  ].join('\n'))
  assert.deepEqual(explanationLetters.answerLetters, ['A'])
  assert.equal(explanationLetters.answerText, 'A')
  assert.match(explanationLetters.explanation, /B项、C项、D项错误/)
  assert.deepEqual(invalidKey.answerLetters, [])
  assert.equal(sourceHasAnswer(invalidKey), false)
  assert.deepEqual(proseAnswer.answerLetters, [])
  assert.equal(sourceHasAnswer(proseAnswer), false)
})

test('supports answers on following lines, bracketed labels and trailing prose separation', () => {
  const sources = parseSourceQuestions([
    '1.（多选）跨行答案',
    'A. 甲', 'B. 乙', 'C. 丙', 'D. 丁',
    '正确答案：',
    'A、C',
    '解析：B项错误，D项未选。',
    '2.（多选）折行答案',
    'A. 甲', 'B. 乙', 'C. 丙', 'D. 丁',
    '正确答案：',
    'A、',
    'C',
    '3.（单选）答案与说明同一行但不带解析标签',
    'A. 甲', 'B. 乙', 'C. 丙', 'D. 丁',
    '正确答案：B。C项错误',
    '4.（单选）方括号标签',
    'A. 甲', 'B. 乙', 'C. 丙', 'D. 丁',
    '【答案】D',
    '【解析】A项错误。',
  ].join('\n'))
  assert.equal(sources.length, 4)
  assert.deepEqual(sources[0].answerLetters, ['A', 'C'])
  assert.equal(sources[0].answerText, 'A、C')
  assert.match(sources[0].explanation, /B项错误，D项未选/)
  assert.doesNotMatch(sources[0].answerText, /解析/)
  assert.deepEqual(sources[1].answerLetters, ['A', 'C'])
  assert.match(sources[1].answerText, /A、/)
  assert.match(sources[1].answerText, /C/)
  assert.equal(sources[1].explanation, '')
  assert.deepEqual(sources[2].answerLetters, ['B'])
  assert.equal(sources[2].answerText, 'B')
  assert.equal(sources[2].explanation, 'C项错误')
  assert.deepEqual(sources[3].answerLetters, ['D'])
  assert.equal(sources[3].answerText, 'D')
  assert.equal(sources[3].explanation, 'A项错误。')
})

test('keeps single-key multiple answers as multiple and makes single/multi conflicts visible', () => {
  const [multiOneKey, singleMultiKeys, untypedSingle, untypedMulti] = parseSourceQuestions([
    '1.（多选）多选只给一个字母',
    'A. 甲', 'B. 乙', 'C. 丙', 'D. 丁',
    '正确答案：A',
    '2.（单选）单选给了多个字母',
    'A. 甲', 'B. 乙', 'C. 丙', 'D. 丁',
    '正确答案：A、C',
    '3. 无类型提示单字母',
    'A. 甲', 'B. 乙', 'C. 丙', 'D. 丁',
    '正确答案：B',
    '4. 无类型提示多字母',
    'A. 甲', 'B. 乙', 'C. 丙', 'D. 丁',
    '正确答案：A、C',
  ].join('\n'))
  assert.equal(multiOneKey.typeHint, 'multiple')
  assert.equal(multiOneKey.rawTypeHint, '多选')
  assert.deepEqual(multiOneKey.answerLetters, ['A'])
  assert.equal(multiOneKey.answerText, 'A')
  assert.equal(sourceQuestionType(multiOneKey, 'single'), 'multiple')
  assert.equal(singleMultiKeys.typeHint, 'single')
  assert.deepEqual(singleMultiKeys.answerLetters, ['A', 'C'])
  assert.equal(sourceQuestionType(singleMultiKeys, 'single'), 'multiple')
  assert.equal(untypedSingle.typeHint, undefined)
  assert.equal(sourceQuestionType(untypedSingle, 'short'), 'single')
  assert.equal(untypedMulti.typeHint, undefined)
  assert.equal(sourceQuestionType(untypedMulti, 'short'), 'multiple')

  const sectionTypedMultiple = parseOne([
    '二、多项选择题',
    '1. 章节标明多选但答案只有一个字母',
    'A. 甲', 'B. 乙', 'C. 丙', 'D. 丁',
    '正确答案：A',
  ])
  assert.equal(sectionTypedMultiple.typeHint, 'multiple')
  assert.deepEqual(sectionTypedMultiple.answerLetters, ['A'])
  assert.equal(sectionTypedMultiple.answerText, 'A')
  assert.equal(sourceQuestionType(sectionTypedMultiple, 'single'), 'multiple')
})

test('repeated question numbers in different sections never cross-match answers', () => {
  const local = parseSourceQuestions([
    '一、单项选择题',
    '1. 第一章的题目',
    'A. 甲', 'B. 乙', 'C. 丙', 'D. 丁',
    '正确答案：A',
    '二、单项选择题',
    '1. 第二章的题目',
    'A. 子', 'B. 丑', 'C. 寅', 'D. 卯',
    '正确答案：B',
  ].join('\n'))
  assert.equal(local.length, 2)
  assert.deepEqual(local.map(source => source.number), ['1', '1'])
  assert.deepEqual(local.map(source => source.stem), ['第一章的题目', '第二章的题目'])
  assert.deepEqual(local.map(source => source.answerLetters), [['A'], ['B']])
  assert.deepEqual(matchSourceQuestion({ content: '第二章的题目', sourceNumber: '1' }, local)?.answerLetters, ['B'])

  const central = parseSourceQuestions([
    '一、选择题',
    '1. 甲题',
    'A. 甲', 'B. 乙', 'C. 丙', 'D. 丁',
    '二、选择题',
    '1. 乙题',
    'A. 甲', 'B. 乙', 'C. 丙', 'D. 丁',
    '一、选择题答案 1.B',
    '二、选择题答案 1.D',
  ].join('\n'))
  assert.equal(central.length, 2)
  assert.deepEqual(central.map(source => source.answerLetters), [['B'], ['D']])
  assert.equal(central[0].stem, '甲题')
  assert.equal(central[1].stem, '乙题')

  const ambiguous = parseSourceQuestions([
    '一、选择题',
    '1. 甲题',
    'A. 甲', 'B. 乙', 'C. 丙', 'D. 丁',
    '二、选择题',
    '1. 乙题',
    'A. 甲', 'B. 乙', 'C. 丙', 'D. 丁',
    '参考答案：1.A',
  ].join('\n'))
  assert.equal(ambiguous.length, 2)
  assert.deepEqual(ambiguous.map(source => source.answerLetters), [[], []])
  assert.deepEqual(ambiguous.map(source => source.answerText), ['', ''])
})

test('maps centralized answer keys and exposes parseAnswerKeyLines/applyAnswerKeySection', () => {
  const parsed = parseSourceQuestions([
    '1.（单选）第一题',
    'A. 甲', 'B. 乙', 'C. 丙', 'D. 丁',
    '2.（多选）第二题',
    'A. 甲', 'B. 乙', 'C. 丙', 'D. 丁',
    '3.（判断）第三题',
    '参考答案：1.B 2.A、C 3.错',
  ].join('\n'))
  assert.equal(parsed.length, 3)
  assert.deepEqual(parsed.map(source => source.answerLetters), [['B'], ['A', 'C'], []])
  assert.equal(parsed[0].answerText, 'B')
  assert.equal(parsed[1].answerText, 'A、C')
  assert.equal(parsed[2].answerText, '错')
  assert.equal(parsed[2].trueFalseChoice, 'false')
  assert.equal(parsed[2].stem, '第三题')
  assert.equal(sourceQuestionType(parsed[2], 'short'), 'true_false')

  const sections = parseAnswerKeyLines([
    '一、选择题答案',
    '1.B 2.C',
    '二、判断题答案：1.对',
  ].join('\n'))
  assert.equal(sections.length, 2)
  assert.equal(sections[0].section, '一、选择题')
  assert.deepEqual(sections[0].entries.map(entry => [entry.number, entry.answerText, entry.answerLetters]), [
    ['1', 'B', ['B']],
    ['2', 'C', ['C']],
  ])
  assert.equal(sections[1].section, '二、判断题')
  assert.equal(sections[1].entries[0].trueFalseChoice, 'true')
  assert.deepEqual(sections[1].entries[0].answerLetters, [])

  const questions = parseSourceQuestions([
    '1.（单选）一',
    'A. 甲', 'B. 乙', 'C. 丙',
    '2.（多选）二',
    'A. 甲', 'B. 乙', 'C. 丙',
    '3.（单选）三',
    'A. 甲', 'B. 乙', 'C. 丙',
  ].join('\n'))
  assert.ok(questions.every(source => source.answerLetters.length === 0))
  const headerless = parseAnswerKeyLines('1.A 2.AC\n3.B')
  assert.equal(headerless.length, 1)
  assert.deepEqual(headerless[0].entries.map(entry => entry.answerText), ['A', 'AC', 'B'])
  const applied = applyAnswerKeySection(questions, headerless)
  assert.deepEqual(applied.map(source => source.answerLetters), [['A'], ['A', 'C'], ['B']])
  assert.ok(questions.every(source => source.answerLetters.length === 0))
  assert.deepEqual(parseAnswerKeyLines('1-3 ACB')[0].entries.map(entry => entry.answerText), ['A', 'C', 'B'])
})

test('parses pipe-delimited table option rows, answer rows and table answer keys', () => {
  const sources = parseSourceQuestions([
    '1.（多选）表格题',
    '| A | 使用价值 |',
    '| B | 价值 |',
    '| C | 价格 |',
    '| D | 交换价值 |',
    '| 正确答案 | A、B |',
    '2.（判断）表格判断题',
    '| 正确答案 | 对 |',
    '3.（单选）带表头的选项表格题',
    '| 选项 | 内容 |',
    '| A | 甲 |',
    '| B | 乙 |',
    '| C | 丙 |',
    '| 正确答案 | C |',
  ].join('\n'))
  assert.equal(sources.length, 3)
  assert.deepEqual(sources[0].options, [
    { key: 'A', text: '使用价值' },
    { key: 'B', text: '价值' },
    { key: 'C', text: '价格' },
    { key: 'D', text: '交换价值' },
  ])
  assert.deepEqual(sources[0].answerLetters, ['A', 'B'])
  assert.equal(sources[0].answerText, 'A、B')
  assert.equal(sources[1].trueFalseChoice, 'true')
  assert.equal(sources[1].answerText, '对')
  assert.equal(sources[2].stem, '带表头的选项表格题')
  assert.deepEqual(sources[2].options.map(option => option.text), ['甲', '乙', '丙'])
  assert.deepEqual(sources[2].answerLetters, ['C'])

  const tableKeys = parseAnswerKeyLines([
    '参考答案',
    '| 题号 | 答案 |',
    '| 1 | B |',
    '| 2 | A、C |',
  ].join('\n'))
  assert.equal(tableKeys.length, 1)
  assert.deepEqual(tableKeys[0].entries.map(entry => [entry.number, entry.answerText]), [
    ['1', 'B'],
    ['2', 'A、C'],
  ])
})

test('parses judgement choices, explanation-only blocks and sources without answers', () => {
  const sources = parseSourceQuestions([
    '1.（判断）地球围绕太阳运动。',
    'A. 对', 'B. 错',
    '正确答案：对',
    '2.（判断）太阳围绕地球运动。',
    '正确答案：错',
    '3.（判断）没有答案的判断题。',
    '4.（单选）原文没有答案',
    'A. 甲', 'B. 乙', 'C. 丙', 'D. 丁',
    '5.（多选）原文只有解析',
    'A. 甲', 'B. 乙', 'C. 丙', 'D. 丁',
    '解析：A项错误，C项正确。',
  ].join('\n'))
  assert.equal(sources.length, 5)
  assert.equal(sources[0].typeHint, 'true_false')
  assert.equal(sources[0].trueFalseChoice, 'true')
  assert.deepEqual(sources[0].answerLetters, [])
  assert.equal(sources[0].answerText, '对')
  assert.equal(sources[1].trueFalseChoice, 'false')
  assert.equal(sources[1].answerText, '错')
  assert.equal(sources[2].trueFalseChoice, undefined)
  assert.equal(sources[2].answerText, '')
  assert.equal(sourceHasAnswer(sources[2]), false)
  assert.equal(sourceQuestionType(sources[2], 'short'), 'true_false')
  assert.equal(sources[3].answerText, '')
  assert.deepEqual(sources[3].answerLetters, [])
  assert.equal(sources[3].trueFalseChoice, undefined)
  assert.equal(sourceHasAnswer(sources[3]), false)
  assert.equal(sourceQuestionType(sources[3], 'short'), 'single')
  assert.equal(sources[4].answerText, '')
  assert.deepEqual(sources[4].answerLetters, [])
  assert.equal(sourceHasAnswer(sources[4]), false)
  assert.equal(sources[4].stem, '原文只有解析')
  assert.deepEqual(sources[4].options.map(option => option.text), ['甲', '乙', '丙', '丁'])
  assert.match(sources[4].explanation, /A项错误，C项正确/)
})
