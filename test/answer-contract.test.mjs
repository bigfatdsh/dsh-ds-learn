import test from 'node:test'
import assert from 'node:assert/strict'
import {
  answerSpecHasContent,
  answerTextFromSpec,
  canonicalOptionKeys,
  parseChoiceKeys,
  validateQuestionAnswer,
} from '../src/shared/answer-contract.ts'

const KEYS_ABCD = ['A', 'B', 'C', 'D']
const OPTIONS = KEYS_ABCD.map(key => ({ key, text: `选项 ${key}` }))
const NO_TABLE = Symbol('no option table')

function issueCodes(result) {
  return result.issues.map(issue => issue.code)
}

function hasIssue(result, code) {
  return result.issues.some(issue => issue.code === code)
}

/** 所有 validateQuestionAnswer 结果都必须满足的契约不变量。 */
function assertValidationInvariants(result) {
  assert.equal(typeof result.ok, 'boolean')
  assert.equal(typeof result.conflict, 'boolean')
  assert.equal(typeof result.hasAnswer, 'boolean')
  assert.equal(result.hasAnswer, result.answer === null ? false : answerSpecHasContent(result.answer))
  assert.equal(result.answerText, result.answer === null ? '' : answerTextFromSpec(result.answer))
  for (const issue of result.issues) {
    assert.equal(typeof issue.code, 'string')
    assert.equal(typeof issue.message, 'string')
    assert.ok(issue.message.length > 0)
    assert.match(issue.message, /[\u4e00-\u9fff]/u)
  }
  if (result.conflict) {
    assert.equal(result.ok, false)
    assert.equal(result.hasAnswer, true)
  }
  if (result.issues.length > 0) assert.equal(result.ok, false)
  assert.equal(result.ok, result.hasAnswer && !result.conflict && result.issues.length === 0)
  return result
}

function runValidate(...args) {
  return assertValidationInvariants(validateQuestionAnswer(...args))
}

function assertRejectedChoice(input, optionKeys = KEYS_ABCD) {
  const result = optionKeys === NO_TABLE ? parseChoiceKeys(input) : parseChoiceKeys(input, optionKeys)
  assert.deepEqual(result.keys, [], `应拒绝：${JSON.stringify(input)}`)
  assert.equal(typeof result.issue, 'string', `应给出 issue：${JSON.stringify(input)}`)
  assert.ok(result.issue.length > 0)
  return result
}

/* -------------------------------------------------------------------------- */
/* canonicalOptionKeys                                                         */
/* -------------------------------------------------------------------------- */

test('canonicalOptionKeys 规范化为大写、去重保序，并拒绝空 key / 非法 key', () => {
  assert.deepEqual(
    canonicalOptionKeys([{ key: ' b ' }, { key: 'Ａ' }, { key: 'b' }, { key: 'C' }, { key: 'c' }]),
    ['B', 'A', 'C'],
  )
  assert.deepEqual(canonicalOptionKeys(['a', 'B', 'a']), ['A', 'B'])
  assert.deepEqual(canonicalOptionKeys([{ key: ' a1 ' }, { key: 'B2' }]), ['A1', 'B2'])
  assert.deepEqual(canonicalOptionKeys([]), [])

  assert.throws(() => canonicalOptionKeys([{ key: 'A' }, { key: '  ' }]), /第 2 个选项.*不能为空/u)
  assert.throws(() => canonicalOptionKeys([{ text: '缺少 key' }]), /第 1 个选项.*不能为空/u)
  assert.throws(() => canonicalOptionKeys([{ key: 'ABCDE' }]), /格式无效/u)
  assert.throws(() => canonicalOptionKeys([{ key: 'A-' }]), /格式无效/u)
  assert.throws(() => canonicalOptionKeys([{ key: 'A B' }]), /格式无效/u)
  assert.throws(() => canonicalOptionKeys([{ key: '甲' }]), /格式无效/u)
  assert.throws(() => canonicalOptionKeys(null), /选项必须是数组/u)
  assert.throws(() => canonicalOptionKeys([{ key: '' }]), /不能为空/u)

  // 默认去重保序；显式 rejectDuplicates 才拒绝重复的选项定义 key
  assert.deepEqual(canonicalOptionKeys([{ key: 'A' }, { key: 'a' }]), ['A'])
  assert.throws(
    () => canonicalOptionKeys([{ key: 'A' }, { key: 'a' }], { rejectDuplicates: true }),
    /选项 key 重复：A/u,
  )
  assert.deepEqual(
    canonicalOptionKeys([{ key: 'A' }, { key: 'B' }], { rejectDuplicates: true }),
    ['A', 'B'],
  )
})

/* -------------------------------------------------------------------------- */
/* parseChoiceKeys                                                             */
/* -------------------------------------------------------------------------- */

test('parseChoiceKeys 支持单字母、紧凑串、数组、全角与选项顺序排序', () => {
  assert.deepEqual(parseChoiceKeys('A', KEYS_ABCD), { keys: ['A'] })
  assert.deepEqual(parseChoiceKeys('AC', KEYS_ABCD), { keys: ['A', 'C'] })
  assert.deepEqual(parseChoiceKeys('CA', KEYS_ABCD), { keys: ['A', 'C'] })
  assert.deepEqual(parseChoiceKeys('ACA', KEYS_ABCD), { keys: ['A', 'C'] })
  assert.deepEqual(parseChoiceKeys('ABD', KEYS_ABCD), { keys: ['A', 'B', 'D'] })
  assert.deepEqual(parseChoiceKeys(['A', 'C'], KEYS_ABCD), { keys: ['A', 'C'] })
  assert.deepEqual(parseChoiceKeys(['C', 'A', 'A'], KEYS_ABCD), { keys: ['A', 'C'] })
  assert.deepEqual(parseChoiceKeys(['A、C'], KEYS_ABCD), { keys: ['A', 'C'] })
  assert.deepEqual(parseChoiceKeys(['A', 'c'], KEYS_ABCD), { keys: ['A', 'C'] })

  // 全角：NFKC 折叠全角字母/数字/标点
  assert.deepEqual(parseChoiceKeys('ＡＣ', KEYS_ABCD), { keys: ['A', 'C'] })
  assert.deepEqual(parseChoiceKeys('Ａ、Ｃ', KEYS_ABCD), { keys: ['A', 'C'] })
  assert.deepEqual(parseChoiceKeys('Ａ，Ｃ', KEYS_ABCD), { keys: ['A', 'C'] })
  assert.deepEqual(parseChoiceKeys('ａ', KEYS_ABCD), { keys: ['A'] })
  // 全角小写紧凑串经 NFKC 后仍是小写，按保守规则拒绝，见下方大小写规则测试
  const fullWidthLowerCompact = parseChoiceKeys('ａｃ')
  assert.deepEqual(fullWidthLowerCompact, parseChoiceKeys('ac'))
  assert.deepEqual(fullWidthLowerCompact.keys, [])
  assert.ok(fullWidthLowerCompact.issue)

  // 不提供选项表：单字母 / 全大写紧凑串可用，结果按字典序
  assert.deepEqual(parseChoiceKeys('A'), { keys: ['A'] })
  assert.deepEqual(parseChoiceKeys('CA'), { keys: ['A', 'C'] })
  assert.deepEqual(parseChoiceKeys(['B', 'A', 'B']), { keys: ['A', 'B'] })

  // 按选项表顺序排序，而不是输入顺序或字母序
  assert.deepEqual(parseChoiceKeys('AB', ['C', 'B', 'A']), { keys: ['B', 'A'] })
  assert.deepEqual(parseChoiceKeys('CA', ['C', 'B', 'A']), { keys: ['C', 'A'] })
  assert.deepEqual(parseChoiceKeys('CA', ['A', 'B', 'C']), { keys: ['A', 'C'] })

  // 重复答案 key 去重
  assert.deepEqual(parseChoiceKeys('A,A', KEYS_ABCD), { keys: ['A'] })
  assert.deepEqual(parseChoiceKeys('AAA', KEYS_ABCD), { keys: ['A'] })
  assert.deepEqual(parseChoiceKeys(['C', 'A', 'C'], KEYS_ABCD), { keys: ['A', 'C'] })
  assert.deepEqual(parseChoiceKeys('AB', ['A', 'B', 'A', 'B']), { keys: ['A', 'B'] })
})

test('parseChoiceKeys 支持多分隔符与空白分隔', () => {
  const separated = [
    'A,C', 'A、C', 'A C', 'A  C', 'A\nC', 'A/C', 'A;C', 'A; C',
    'A和C', 'A与C', 'A及C', 'A&C', 'A+C',
    'A，C', 'A；C', 'A／C', 'A和 C', 'A 和 C', ' A 、 C ',
  ]
  for (const input of separated) {
    assert.deepEqual(parseChoiceKeys(input, ['A', 'B', 'C']), { keys: ['A', 'C'] }, JSON.stringify(input))
  }
  assert.deepEqual(parseChoiceKeys('C和A', ['A', 'B', 'C']), { keys: ['A', 'C'] })
  assert.deepEqual(parseChoiceKeys('B/A/C', ['A', 'B', 'C']), { keys: ['A', 'B', 'C'] })
})

test('parseChoiceKeys 接受明确答案前缀与尾部肯定性判断标注', () => {
  const accepted = [
    ['答案：AC', ['A', 'C']],
    ['答案:AC', ['A', 'C']],
    ['正确答案为 A、C', ['A', 'C']],
    ['正确答案是：A', ['A']],
    ['参考答案: B', ['B']],
    ['故选：B', ['B']],
    ['应选C', ['C']],
    ['选 A', ['A']],
    ['选项：D', ['D']],
    ['【答案】D', ['D']],
    ['（A、C）', ['A', 'C']],
    ['A、C。', ['A', 'C']],
    ['  AC.  ', ['A', 'C']],
    // 尾部肯定性标注：只存在于成对括号中，且只含肯定词
    ['A（对）', ['A']],
    ['A(正确)', ['A']],
    ['A（√）', ['A']],
    ['AC（对）', ['A', 'C']],
    ['答案：A（对）。', ['A']],
    ['A（对）（正确）', ['A']],
  ]
  for (const [input, keys] of accepted) {
    assert.deepEqual(parseChoiceKeys(input, KEYS_ABCD), { keys }, JSON.stringify(input))
  }
})

test('parseChoiceKeys 不扫描解释文字：否定/混合文本一律拒绝且不误收字母', () => {
  const rejected = [
    'B项错误',
    '答案：B项错误',
    'A项正确',
    'A项错误',
    'A、C项错误',
    'A、B项错误',
    'A（错）',
    'A(错误)',
    'A（解析）',
    'A（对）解析',
    'A（对）B',
    'A项正确（对）',
    '（对）',
    'The answer is A',
    'answer: A',
    '答案：A 解析：B项错误',
    '答案：A，故选C',
    'A\n解析：B项错误',
    'A（对',
    'A错（对）',
  ]
  for (const input of rejected) {
    const result = assertRejectedChoice(input)
    assert.equal(result.keys.includes('B'), false, `不得从解释文本扫描出 B：${JSON.stringify(input)}`)
  }
  // 数组元素混入解释文本时整段拒绝
  assertRejectedChoice(['A', 'B项错误'])
  assertRejectedChoice(['A（错）'])
  assertRejectedChoice({ choice: 'A' })
  assertRejectedChoice(true)
})

test('parseChoiceKeys 对大小写紧凑串、多字符 key 采取保守规则', () => {
  // 小写多字符紧凑串不会被拆分：有选项表时按未知 key 处理，无选项表时报格式错误
  const lowerWithTable = assertRejectedChoice('ac', KEYS_ABCD)
  assert.match(lowerWithTable.issue, /AC/u)
  const lowerWithoutTable = assertRejectedChoice('ac', NO_TABLE)
  assert.match(lowerWithoutTable.issue, /小写多字符/u)
  assertRejectedChoice('ac', ['A', 'B', 'C', 'D'])

  // 多字符 key 必须通过选项表精确确认；整体精确匹配优先于紧凑拆分
  assert.deepEqual(parseChoiceKeys('AB', ['AB', 'CD']), { keys: ['AB'] })
  assert.deepEqual(parseChoiceKeys('AB、CD', ['AB', 'CD']), { keys: ['AB', 'CD'] })
  assert.deepEqual(parseChoiceKeys(['AB', 'CD'], ['AB', 'CD']), { keys: ['AB', 'CD'] })
  assert.deepEqual(parseChoiceKeys('AB', ['AB', 'A', 'B']), { keys: ['AB'] })
  assert.deepEqual(parseChoiceKeys('ab', ['AB', 'CD']), { keys: ['AB'] })
  assert.deepEqual(parseChoiceKeys('AB', ['A', 'B', 'C']), { keys: ['A', 'B'] })
  // 未提供选项表时：纯字母 token 按紧凑串拆分；含数字的大写 token 按单个多字符 key 处理
  assert.deepEqual(parseChoiceKeys('A1B2'), { keys: ['A1B2'] })
  // 未提供选项表时：分隔符列表中的多字符 key 无法确认，不直接放行
  assertRejectedChoice('AB,CD', NO_TABLE)
  assertRejectedChoice('A1,B2', NO_TABLE)
})

test('parseChoiceKeys 处理错误选项字母、空输入与 allowSingle', () => {
  const unknown = assertRejectedChoice('E', KEYS_ABCD)
  assert.match(unknown.issue, /E/u)
  assert.match(unknown.issue, /不存在/u)
  assert.match(unknown.issue, /可选：A、B、C、D/u)

  const mixed = assertRejectedChoice('AE', KEYS_ABCD)
  assert.match(mixed.issue, /E/u)

  for (const emptyInput of [undefined, null, '', '   ', [], ['', '  '], '答案：']) {
    const result = parseChoiceKeys(emptyInput, KEYS_ABCD)
    assert.deepEqual(result.keys, [])
    assert.match(result.issue, /答案为空/u, JSON.stringify(emptyInput))
  }

  assert.deepEqual(parseChoiceKeys('A', KEYS_ABCD, { allowSingle: true }), { keys: ['A'] })
  assert.deepEqual(parseChoiceKeys('A', KEYS_ABCD), { keys: ['A'] })
  const singleDisallowed = parseChoiceKeys('A', KEYS_ABCD, { allowSingle: false })
  assert.deepEqual(singleDisallowed.keys, [])
  assert.match(singleDisallowed.issue, /至少需要 2 个/u)
  assert.ok(parseChoiceKeys('AA', KEYS_ABCD, { allowSingle: false }).issue)
  assert.ok(parseChoiceKeys('AAA', KEYS_ABCD, { allowSingle: false }).issue)
  assert.deepEqual(parseChoiceKeys('AC', KEYS_ABCD, { allowSingle: false }), { keys: ['A', 'C'] })

  // 非法选项表本身要明确报错
  const badTable = parseChoiceKeys('A', ['A', ''])
  assert.deepEqual(badTable.keys, [])
  assert.match(badTable.issue, /选项表第 2 项无效/u)
})

/* -------------------------------------------------------------------------- */
/* validateQuestionAnswer：单选题                                              */
/* -------------------------------------------------------------------------- */

test('validateQuestionAnswer 单选题：合法答案、全角与前缀规范化', () => {
  const valid = runValidate('single', OPTIONS, { type: 'single', choice: ' Ｃ ' }, 'C')
  assert.equal(valid.ok, true)
  assert.equal(valid.conflict, false)
  assert.equal(valid.hasAnswer, true)
  assert.deepEqual(valid.answer, { type: 'single', choice: 'C' })
  assert.equal(valid.answerText, 'C')
  assert.deepEqual(valid.issues, [])

  const annotated = runValidate('single', OPTIONS, 'A（对）', 'A（对）')
  assert.equal(annotated.ok, true)
  assert.deepEqual(annotated.answer, { type: 'single', choice: 'A' })
  assert.equal(annotated.answerText, 'A')
  assert.deepEqual(annotated.issues, [])

  const fromArray = runValidate('single', OPTIONS, { choice: ['a'] }, 'A')
  assert.equal(fromArray.ok, true)
  assert.deepEqual(fromArray.answer, { type: 'single', choice: 'A' })
})

test('validateQuestionAnswer 单选题：缺失答案不是冲突，allowIncomplete 返回空结构', () => {
  const missing = runValidate('single', OPTIONS, { type: 'single' }, 'A')
  assert.equal(missing.ok, false)
  assert.equal(missing.conflict, false)
  assert.equal(missing.hasAnswer, false)
  assert.equal(missing.answer, null)
  assert.equal(missing.answerText, '')
  assert.deepEqual(issueCodes(missing), ['ANSWER_MISSING'])

  // rawAnswerText 不能替代缺失的结构化答案，也不能被保留下来
  const blank = runValidate('single', OPTIONS, undefined)
  assert.deepEqual(issueCodes(blank), ['ANSWER_MISSING'])
  assert.equal(blank.answer, null)
  assert.equal(blank.answerText, '')

  const partialMissing = runValidate('single', OPTIONS, {}, 'A', { allowIncomplete: true })
  assert.equal(partialMissing.ok, false)
  assert.equal(partialMissing.conflict, false)
  assert.equal(partialMissing.hasAnswer, false)
  assert.deepEqual(partialMissing.answer, { type: 'single', choice: '' })
  assert.equal(partialMissing.answerText, '')
  assert.deepEqual(issueCodes(partialMissing), ['ANSWER_MISSING'])
})

test('validateQuestionAnswer 单选题：多个答案 → conflict + SINGLE_MULTI_CHOICE', () => {
  const conflict = runValidate('single', OPTIONS, { type: 'single', choice: 'AC' }, 'A、C')
  assert.equal(conflict.ok, false)
  assert.equal(conflict.conflict, true)
  assert.equal(conflict.hasAnswer, true)
  assert.deepEqual(conflict.answer, { type: 'single', choice: ['A', 'C'] })
  assert.equal(conflict.answerText, 'A、C')
  assert.deepEqual(issueCodes(conflict), ['SINGLE_MULTI_CHOICE'])

  const prefixedConflict = runValidate('single', OPTIONS, { type: 'single', choice: '答案：AC' }, 'A、C')
  assert.equal(prefixedConflict.ok, false)
  assert.equal(prefixedConflict.conflict, true)
  assert.deepEqual(prefixedConflict.answer, { type: 'single', choice: ['A', 'C'] })
  assert.equal(prefixedConflict.answerText, 'A、C')
  assert.deepEqual(issueCodes(prefixedConflict), ['SINGLE_MULTI_CHOICE'])

  const directArray = runValidate('single', OPTIONS, ['C', 'A'])
  assert.equal(directArray.conflict, true)
  assert.equal(directArray.ok, false)
  assert.deepEqual(directArray.answer, { type: 'single', choice: ['A', 'C'] })
  assert.equal(directArray.answerText, 'A、C')
  assert.deepEqual(issueCodes(directArray), ['SINGLE_MULTI_CHOICE'])

  // 混入解释文本按拒绝处理，不误报为单选多答案冲突
  const malformedConflict = runValidate('single', OPTIONS, { type: 'single', choice: 'A、C项错误' }, 'A、C项错误')
  assert.equal(malformedConflict.conflict, false)
  assert.equal(malformedConflict.hasAnswer, false)
  assert.equal(malformedConflict.ok, false)
  assert.deepEqual(issueCodes(malformedConflict), ['ANSWER_UNPARSEABLE'])
})

test('validateQuestionAnswer 单选题：错误选项字母、混入解释文本、嵌入题型不一致', () => {
  const unknownKey = runValidate('single', OPTIONS, { type: 'single', choice: 'E' })
  assert.equal(unknownKey.ok, false)
  assert.equal(unknownKey.conflict, false)
  assert.equal(unknownKey.hasAnswer, false)
  assert.equal(unknownKey.answer, null)
  assert.equal(unknownKey.answerText, '')
  assert.deepEqual(issueCodes(unknownKey), ['ANSWER_KEY_NOT_FOUND'])

  const unknownAllow = runValidate('single', OPTIONS, { type: 'single', choice: 'E' }, undefined, { allowIncomplete: true })
  assert.deepEqual(unknownAllow.answer, { type: 'single', choice: '' })
  assert.equal(unknownAllow.hasAnswer, false)
  assert.equal(unknownAllow.conflict, false)
  assert.deepEqual(unknownAllow.issues.map(issue => issue.code), ['ANSWER_KEY_NOT_FOUND'])

  // 一个合法 key + 一个选项表外 key：保留合法 key 供复核，但 ok=false 且不误报冲突
  const mixedKey = runValidate('single', OPTIONS, { type: 'single', choice: 'AE' })
  assert.equal(mixedKey.ok, false)
  assert.equal(mixedKey.conflict, false)
  assert.equal(mixedKey.hasAnswer, true)
  assert.deepEqual(mixedKey.answer, { type: 'single', choice: 'A' })
  assert.equal(mixedKey.answerText, 'A')
  assert.deepEqual(issueCodes(mixedKey), ['ANSWER_KEY_NOT_FOUND'])

  // “B项错误”不是答案 B，也不能解析出任何 key
  const malformed = runValidate('single', OPTIONS, { type: 'single', choice: 'B项错误' }, 'B项错误')
  assert.equal(malformed.ok, false)
  assert.equal(malformed.hasAnswer, false)
  assert.equal(malformed.conflict, false)
  assert.equal(malformed.answer, null)
  assert.equal(malformed.answerText, '')
  assert.deepEqual(issueCodes(malformed), ['ANSWER_UNPARSEABLE'])

  const malformedAllow = runValidate('single', OPTIONS, { type: 'single', choice: 'B项错误' }, undefined, { allowIncomplete: true })
  assert.equal(malformedAllow.ok, false)
  assert.equal(malformedAllow.hasAnswer, false)
  assert.equal(malformedAllow.conflict, false)
  assert.deepEqual(malformedAllow.answer, { type: 'single', choice: '' })
  assert.equal(malformedAllow.answerText, '')

  const badShape = runValidate('single', OPTIONS, { type: 'single', choice: { key: 'A' } })
  assert.equal(badShape.ok, false)
  assert.equal(badShape.hasAnswer, false)
  assert.equal(badShape.conflict, false)
  assert.deepEqual(issueCodes(badShape), ['ANSWER_UNPARSEABLE'])

  const embeddedMismatch = runValidate('single', OPTIONS, { type: 'multiple', choice: 'A' })
  assert.equal(embeddedMismatch.ok, false)
  assert.equal(embeddedMismatch.conflict, false)
  assert.equal(embeddedMismatch.hasAnswer, true)
  assert.deepEqual(embeddedMismatch.answer, { type: 'single', choice: 'A' })
  assert.equal(embeddedMismatch.answerText, 'A')
  assert.deepEqual(issueCodes(embeddedMismatch), ['ANSWER_TYPE_MISMATCH'])
})

/* -------------------------------------------------------------------------- */
/* validateQuestionAnswer：多选题                                              */
/* -------------------------------------------------------------------------- */

test('validateQuestionAnswer 多选题：合法多答案、分隔符、选项顺序', () => {
  const valid = runValidate('multiple', OPTIONS, { type: 'multiple', choice: 'CA' }, 'AC')
  assert.equal(valid.ok, true)
  assert.equal(valid.conflict, false)
  assert.equal(valid.hasAnswer, true)
  assert.deepEqual(valid.answer, { type: 'multiple', choice: ['A', 'C'] })
  assert.equal(valid.answerText, 'A、C')
  assert.deepEqual(valid.issues, [])

  const directArray = runValidate('multiple', OPTIONS, ['C', 'A'], 'A、C')
  assert.equal(directArray.ok, true)
  assert.deepEqual(directArray.answer, { type: 'multiple', choice: ['A', 'C'] })
  assert.equal(directArray.answerText, 'A、C')

  const fullWidth = runValidate('multiple', OPTIONS, { type: 'multiple', choice: 'Ａ、Ｃ' }, 'A、C')
  assert.equal(fullWidth.ok, true)
  assert.deepEqual(fullWidth.answer, { type: 'multiple', choice: ['A', 'C'] })

  // answerText 顺序、结构顺序都服从选项表顺序（即使旧文本顺序不同，只要集合相同就不算 mismatch）
  const customOptions = [{ key: 'C', text: '丙' }, { key: 'B', text: '乙' }, { key: 'A', text: '甲' }]
  const ordered = runValidate('multiple', customOptions, { type: 'multiple', choice: 'AB' }, 'A、B')
  assert.equal(ordered.ok, true)
  assert.deepEqual(ordered.answer, { type: 'multiple', choice: ['B', 'A'] })
  assert.equal(ordered.answerText, 'B、A')
  assert.deepEqual(ordered.issues, [])

  const duplicates = runValidate('multiple', OPTIONS, { type: 'multiple', choice: 'A,A,C' }, 'A、C')
  assert.equal(duplicates.ok, true)
  assert.deepEqual(duplicates.answer, { type: 'multiple', choice: ['A', 'C'] })
})

test('validateQuestionAnswer 多选题：单答案或去重后仅一个答案 → conflict + MULTIPLE_SINGLE_CHOICE', () => {
  const conflict = runValidate('multiple', OPTIONS, { type: 'multiple', choice: 'A' }, 'A')
  assert.equal(conflict.ok, false)
  assert.equal(conflict.conflict, true)
  assert.equal(conflict.hasAnswer, true)
  assert.deepEqual(conflict.answer, { type: 'multiple', choice: ['A'] })
  assert.equal(conflict.answerText, 'A')
  assert.deepEqual(issueCodes(conflict), ['MULTIPLE_SINGLE_CHOICE'])

  const duplicatedSingle = runValidate('multiple', OPTIONS, { type: 'multiple', choice: 'A,A' }, 'A,A')
  assert.equal(duplicatedSingle.ok, false)
  assert.equal(duplicatedSingle.conflict, true)
  assert.deepEqual(duplicatedSingle.answer, { type: 'multiple', choice: ['A'] })
  assert.equal(duplicatedSingle.answerText, 'A')
  assert.deepEqual(issueCodes(duplicatedSingle), ['MULTIPLE_SINGLE_CHOICE'])
})

test('validateQuestionAnswer 多选题：缺失、选项表外 key、解释文本混入', () => {
  const missing = runValidate('multiple', OPTIONS, { type: 'multiple' }, 'A、C')
  assert.equal(missing.ok, false)
  assert.equal(missing.conflict, false)
  assert.equal(missing.hasAnswer, false)
  assert.equal(missing.answer, null)
  assert.equal(missing.answerText, '')
  assert.deepEqual(issueCodes(missing), ['ANSWER_MISSING'])

  const partialMissing = runValidate('multiple', OPTIONS, { type: 'multiple' }, undefined, { allowIncomplete: true })
  assert.equal(partialMissing.ok, false)
  assert.equal(partialMissing.conflict, false)
  assert.equal(partialMissing.hasAnswer, false)
  assert.deepEqual(partialMissing.answer, { type: 'multiple', choice: [] })
  assert.equal(partialMissing.answerText, '')

  // 有效 key 只有 1 个 + 选项表外 key：规范化后仍是“单答案多选”，同时记录 key 不存在
  const unknownKey = runValidate('multiple', OPTIONS, { type: 'multiple', choice: 'A,E' })
  assert.equal(unknownKey.ok, false)
  assert.equal(unknownKey.conflict, true)
  assert.equal(unknownKey.hasAnswer, true)
  assert.deepEqual(unknownKey.answer, { type: 'multiple', choice: ['A'] })
  assert.equal(unknownKey.answerText, 'A')
  assert.deepEqual(issueCodes(unknownKey), ['ANSWER_KEY_NOT_FOUND', 'MULTIPLE_SINGLE_CHOICE'])

  const malformed = runValidate('multiple', OPTIONS, { type: 'multiple', choice: 'A、B项错误' }, 'A、B项错误')
  assert.equal(malformed.ok, false)
  assert.equal(malformed.conflict, false)
  assert.equal(malformed.hasAnswer, false)
  assert.equal(malformed.answer, null)
  assert.equal(malformed.answerText, '')
  assert.deepEqual(issueCodes(malformed), ['ANSWER_UNPARSEABLE'])
})

/* -------------------------------------------------------------------------- */
/* validateQuestionAnswer：判断题                                              */
/* -------------------------------------------------------------------------- */

test('validateQuestionAnswer 判断题：多格式真/假值规范化', () => {
  const trueInputs = [
    true, 'true', 'TRUE', '对', '正确', '√', 't', 'T', 'yes', 'YES', 'y', '是',
    1, '1', '１', '答案：对', ' 正确。', '（√）',
  ]
  for (const input of trueInputs) {
    const result = runValidate('true_false', [], { type: 'true_false', choice: input })
    assert.equal(result.ok, true, `真值格式应通过：${JSON.stringify(input)}`)
    assert.equal(result.conflict, false)
    assert.equal(result.hasAnswer, true)
    assert.deepEqual(result.answer, { type: 'true_false', choice: 'true' })
    assert.equal(result.answerText, '对')
    assert.deepEqual(result.issues, [])
  }

  const falseInputs = [
    false, 'false', 'FALSE', '错', '错误', '×', 'f', 'F', 'no', 'NO', 'n', '否',
    0, '0', '０', '答案：错', ' 错误。', '（×）',
  ]
  for (const input of falseInputs) {
    const result = runValidate('true_false', [], { type: 'true_false', choice: input })
    assert.equal(result.ok, true, `假值格式应通过：${JSON.stringify(input)}`)
    assert.equal(result.conflict, false)
    assert.equal(result.hasAnswer, true)
    assert.deepEqual(result.answer, { type: 'true_false', choice: 'false' })
    assert.equal(result.answerText, '错')
    assert.deepEqual(result.issues, [])
  }

  // 直接传布尔/字符串/数字，以及旧版 value:boolean 兼容
  assert.equal(runValidate('true_false', [], true).answerText, '对')
  assert.equal(runValidate('true_false', [], '×').answerText, '错')
  assert.equal(runValidate('true_false', [], 0).answerText, '错')
  assert.equal(runValidate('true_false', [], 1).answerText, '对')
  const legacyValue = runValidate('true_false', [], { type: 'true_false', value: true })
  assert.equal(legacyValue.ok, true)
  assert.deepEqual(legacyValue.answer, { type: 'true_false', choice: 'true' })
  assert.equal(legacyValue.answerText, '对')
})

test('validateQuestionAnswer 判断题：非法值、缺失、展示文本一致性', () => {
  for (const input of ['maybe', 'A', 2, '对错', '正确（对）', ['对']]) {
    const result = runValidate('true_false', [], { type: 'true_false', choice: input })
    assert.equal(result.ok, false, JSON.stringify(input))
    assert.equal(result.conflict, false)
    assert.equal(result.hasAnswer, false)
    assert.equal(result.answer, null)
    assert.equal(result.answerText, '')
    assert.deepEqual(issueCodes(result), ['ANSWER_UNPARSEABLE'])
  }

  for (const raw of [undefined, {}, { type: 'true_false' }, { type: 'true_false', choice: '' }, '   ', '答案：']) {
    const result = runValidate('true_false', [], raw)
    assert.equal(result.ok, false)
    assert.equal(result.conflict, false)
    assert.equal(result.hasAnswer, false)
    assert.equal(result.answer, null)
    assert.equal(result.answerText, '')
    assert.deepEqual(issueCodes(result), ['ANSWER_MISSING'])
  }

  const incomplete = runValidate('true_false', [], undefined, undefined, { allowIncomplete: true })
  assert.equal(incomplete.ok, false)
  assert.equal(incomplete.conflict, false)
  assert.equal(incomplete.hasAnswer, false)
  assert.deepEqual(incomplete.answer, { type: 'true_false', choice: '' })
  assert.equal(incomplete.answerText, '')
  assert.deepEqual(issueCodes(incomplete), ['ANSWER_MISSING'])

  const mismatch = runValidate('true_false', [], { type: 'true_false', choice: 'true' }, '错')
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.conflict, false)
  assert.equal(mismatch.hasAnswer, true)
  assert.deepEqual(mismatch.answer, { type: 'true_false', choice: 'true' })
  assert.equal(mismatch.answerText, '对')
  assert.deepEqual(issueCodes(mismatch), ['ANSWER_TEXT_MISMATCH'])

  const mismatchIncomplete = runValidate('true_false', [], { type: 'true_false', choice: 'false' }, '对', { allowIncomplete: true })
  assert.equal(mismatchIncomplete.ok, false)
  assert.equal(mismatchIncomplete.conflict, false)
  assert.equal(mismatchIncomplete.hasAnswer, true)
  assert.equal(mismatchIncomplete.answerText, '错')
  assert.deepEqual(issueCodes(mismatchIncomplete), ['ANSWER_TEXT_MISMATCH'])

  const sameMeaning = runValidate('true_false', [], { type: 'true_false', choice: 'true' }, '√')
  assert.equal(sameMeaning.ok, true)
  assert.deepEqual(sameMeaning.issues, [])
  assert.equal(sameMeaning.answerText, '对')
})

/* -------------------------------------------------------------------------- */
/* validateQuestionAnswer：填空题                                              */
/* -------------------------------------------------------------------------- */

test('validateQuestionAnswer 填空题：去空去重、首选文本、大小写与数字项', () => {
  const fill = runValidate('fill', [], { type: 'fill', accepted: [' x ', '', 'x', 'y', '   '] }, 'x')
  assert.equal(fill.ok, true)
  assert.equal(fill.conflict, false)
  assert.equal(fill.hasAnswer, true)
  assert.deepEqual(fill.answer, { type: 'fill', accepted: ['x', 'y'] })
  assert.equal(fill.answerText, 'x')
  assert.deepEqual(fill.issues, [])

  // caseSensitive=true 时保留大小写不同的备选；去重按 trim 后的精确文本
  const caseSensitive = runValidate('fill', [], { type: 'fill', accepted: ['X', 'x', ' X ', '  '], caseSensitive: true })
  assert.equal(caseSensitive.ok, true)
  assert.deepEqual(caseSensitive.answer, { type: 'fill', accepted: ['X', 'x'], caseSensitive: true })
  assert.equal(caseSensitive.answerText, 'X')

  const numericItems = runValidate('fill', [], { type: 'fill', accepted: ['2', 2, '2.0', 0] })
  assert.equal(numericItems.ok, true)
  assert.deepEqual(numericItems.answer, { type: 'fill', accepted: ['2', '2.0', '0'] })
  assert.equal(numericItems.answerText, '2')

  const directArray = runValidate('fill', [], ['b', 'a', 'b'])
  assert.equal(directArray.ok, true)
  assert.deepEqual(directArray.answer, { type: 'fill', accepted: ['b', 'a'] })
  assert.equal(directArray.answerText, 'b')

  // 旧展示文本不参与填空等价比较，但会被规范化后的首选值覆盖
  const textIgnored = runValidate('fill', [], { type: 'fill', accepted: ['x', 'y'], caseSensitive: false }, 'y')
  assert.equal(textIgnored.ok, true)
  assert.deepEqual(textIgnored.issues, [])
  assert.equal(textIgnored.answerText, 'x')
})

test('validateQuestionAnswer 填空题：缺失答案与非法 accepted 项', () => {
  for (const raw of [undefined, { type: 'fill' }, { type: 'fill', accepted: [] }, { type: 'fill', accepted: ['', '  '] }]) {
    const result = runValidate('fill', [], raw)
    assert.equal(result.ok, false)
    assert.equal(result.conflict, false)
    assert.equal(result.hasAnswer, false)
    assert.equal(result.answer, null)
    assert.equal(result.answerText, '')
    assert.deepEqual(issueCodes(result), ['ANSWER_MISSING'])
  }

  const incomplete = runValidate('fill', [], { type: 'fill', accepted: [] }, undefined, { allowIncomplete: true })
  assert.equal(incomplete.ok, false)
  assert.equal(incomplete.conflict, false)
  assert.equal(incomplete.hasAnswer, false)
  assert.deepEqual(incomplete.answer, { type: 'fill', accepted: [] })
  assert.equal(incomplete.answerText, '')
  assert.deepEqual(issueCodes(incomplete), ['ANSWER_MISSING'])

  const invalid = runValidate('fill', [], { type: 'fill', accepted: ['ok', { bad: true }, true] })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.conflict, false)
  assert.equal(invalid.hasAnswer, true)
  assert.deepEqual(invalid.answer, { type: 'fill', accepted: ['ok'] })
  assert.equal(invalid.answerText, 'ok')
  assert.equal(invalid.issues.filter(issue => issue.code === 'INVALID_ANSWER_FIELD').length, 2)
})

/* -------------------------------------------------------------------------- */
/* validateQuestionAnswer：数值题                                              */
/* -------------------------------------------------------------------------- */

test('validateQuestionAnswer 数值题：有限数字、字符串数字、容差与单位', () => {
  const numeric = runValidate('numeric', [], { type: 'numeric', value: 3.14 })
  assert.equal(numeric.ok, true)
  assert.equal(numeric.conflict, false)
  assert.equal(numeric.hasAnswer, true)
  assert.deepEqual(numeric.answer, { type: 'numeric', value: 3.14 })
  assert.equal(numeric.answerText, '3.14')
  assert.deepEqual(numeric.issues, [])

  const zero = runValidate('numeric', [], { type: 'numeric', value: 0 })
  assert.equal(zero.ok, true)
  assert.equal(zero.hasAnswer, true)
  assert.deepEqual(zero.answer, { type: 'numeric', value: 0 })
  assert.equal(zero.answerText, '0')

  const negZero = runValidate('numeric', [], { type: 'numeric', value: -0 })
  assert.deepEqual(negZero.answer, { type: 'numeric', value: 0 })
  assert.equal(negZero.answerText, '0')

  const fromString = runValidate('numeric', [], { type: 'numeric', value: ' １２３ ' })
  assert.equal(fromString.ok, true)
  assert.deepEqual(fromString.answer, { type: 'numeric', value: 123 })
  assert.equal(fromString.answerText, '123')

  const scientific = runValidate('numeric', [], '1e3')
  assert.equal(scientific.ok, true)
  assert.deepEqual(scientific.answer, { type: 'numeric', value: 1000 })
  assert.equal(scientific.answerText, '1000')

  const direct = runValidate('numeric', [], 2.5)
  assert.equal(direct.ok, true)
  assert.deepEqual(direct.answer, { type: 'numeric', value: 2.5 })

  // unit 保留在结构中，但不拼入 answerText；tolerance 保留
  const meta = runValidate('numeric', [], { type: 'numeric', value: 3.5, tolerance: 0.1, unit: ' cm ' })
  assert.equal(meta.ok, true)
  assert.deepEqual(meta.answer, { type: 'numeric', value: 3.5, tolerance: 0.1, unit: 'cm' })
  assert.equal(meta.answerText, '3.5')
  assert.deepEqual(meta.issues, [])

  const zeroTolerance = runValidate('numeric', [], { type: 'numeric', value: 3.5, tolerance: 0, unit: '  ' })
  assert.equal(zeroTolerance.ok, true)
  assert.deepEqual(zeroTolerance.answer, { type: 'numeric', value: 3.5, tolerance: 0 })
})

test('validateQuestionAnswer 数值题：非法数字/容差/单位、缺失与展示文本一致性', () => {
  for (const raw of [
    { type: 'numeric', value: 'abc' },
    { type: 'numeric', value: Number.NaN },
    { type: 'numeric', value: Infinity },
    { type: 'numeric', value: 'Infinity' },
    { type: 'numeric', value: '3 cm' },
    { type: 'numeric', value: '0x10' },
    { type: 'numeric', value: true },
  ]) {
    const result = runValidate('numeric', [], raw)
    assert.equal(result.ok, false, JSON.stringify(raw))
    assert.equal(result.conflict, false)
    assert.equal(result.hasAnswer, false)
    assert.equal(result.answer, null)
    assert.equal(result.answerText, '')
    assert.deepEqual(issueCodes(result), ['NUMERIC_INVALID'])
  }

  const invalidIncomplete = runValidate('numeric', [], { type: 'numeric', value: 'abc' }, undefined, { allowIncomplete: true })
  assert.equal(invalidIncomplete.ok, false)
  assert.equal(invalidIncomplete.hasAnswer, false)
  assert.equal(invalidIncomplete.conflict, false)
  assert.deepEqual(invalidIncomplete.answer, { type: 'numeric' })
  assert.equal(invalidIncomplete.answerText, '')
  assert.deepEqual(issueCodes(invalidIncomplete), ['NUMERIC_INVALID'])

  const badTolerance = runValidate('numeric', [], { type: 'numeric', value: 3, tolerance: -1 })
  assert.equal(badTolerance.ok, false)
  assert.equal(badTolerance.hasAnswer, true)
  assert.equal(badTolerance.conflict, false)
  assert.deepEqual(badTolerance.answer, { type: 'numeric', value: 3 })
  assert.equal(badTolerance.answerText, '3')
  assert.deepEqual(issueCodes(badTolerance), ['NUMERIC_INVALID'])

  const badUnit = runValidate('numeric', [], { type: 'numeric', value: 3, unit: 5 })
  assert.equal(badUnit.ok, false)
  assert.equal(badUnit.hasAnswer, true)
  assert.equal(badUnit.conflict, false)
  assert.deepEqual(badUnit.answer, { type: 'numeric', value: 3 })
  assert.equal(badUnit.answerText, '3')
  assert.deepEqual(issueCodes(badUnit), ['INVALID_ANSWER_FIELD'])

  for (const raw of [undefined, { type: 'numeric' }, { type: 'numeric', value: null }, { type: 'numeric', value: '   ' }]) {
    const result = runValidate('numeric', [], raw)
    assert.equal(result.ok, false)
    assert.equal(result.conflict, false)
    assert.equal(result.hasAnswer, false)
    assert.equal(result.answer, null)
    assert.equal(result.answerText, '')
    assert.deepEqual(issueCodes(result), ['ANSWER_MISSING'])
  }

  const missingIncomplete = runValidate('numeric', [], { type: 'numeric' }, undefined, { allowIncomplete: true })
  assert.equal(missingIncomplete.ok, false)
  assert.equal(missingIncomplete.hasAnswer, false)
  assert.equal(missingIncomplete.conflict, false)
  assert.deepEqual(missingIncomplete.answer, { type: 'numeric' })
  assert.equal(missingIncomplete.answerText, '')
  assert.deepEqual(issueCodes(missingIncomplete), ['ANSWER_MISSING'])

  const mismatch = runValidate('numeric', [], { type: 'numeric', value: 3.14 }, '3.5')
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.conflict, false)
  assert.equal(mismatch.hasAnswer, true)
  assert.deepEqual(mismatch.answer, { type: 'numeric', value: 3.14 })
  assert.equal(mismatch.answerText, '3.14')
  assert.deepEqual(issueCodes(mismatch), ['ANSWER_TEXT_MISMATCH'])

  const mismatchIncomplete = runValidate('numeric', [], { type: 'numeric', value: 3.14 }, '3.5', { allowIncomplete: true })
  assert.equal(mismatchIncomplete.ok, false)
  assert.equal(mismatchIncomplete.conflict, false)
  assert.equal(mismatchIncomplete.hasAnswer, true)
  assert.equal(mismatchIncomplete.answerText, '3.14')
  assert.deepEqual(issueCodes(mismatchIncomplete), ['ANSWER_TEXT_MISMATCH'])

  const sameNumber = runValidate('numeric', [], { type: 'numeric', value: 3.14 }, '3.140')
  assert.equal(sameNumber.ok, true)
  assert.deepEqual(sameNumber.issues, [])
  assert.equal(sameNumber.answerText, '3.14')

  // 带单位/非纯数字的旧文本无法严格解析为数值，按契约跳过文本比对
  const unitText = runValidate('numeric', [], { type: 'numeric', value: 3.14, unit: 'cm' }, '3.14 cm')
  assert.equal(unitText.ok, true)
  assert.deepEqual(unitText.issues, [])
  assert.equal(unitText.answerText, '3.14')
})

/* -------------------------------------------------------------------------- */
/* validateQuestionAnswer：主观题                                              */
/* -------------------------------------------------------------------------- */

test('validateQuestionAnswer 主观题：reference / rubric、rubric-only 与直接文本', () => {
  for (const type of ['short', 'calculation', 'essay']) {
    const result = runValidate(type, [], { type, reference: ' x = 2 ', rubric: ' 步骤 ' }, '旧文本')
    assert.equal(result.ok, true, type)
    assert.equal(result.conflict, false)
    assert.equal(result.hasAnswer, true)
    assert.deepEqual(result.answer, { type, reference: 'x = 2', rubric: '步骤' })
    assert.equal(result.answerText, 'x = 2')
    assert.deepEqual(result.issues, [])
  }

  const direct = runValidate('short', [], '  证明略  ')
  assert.equal(direct.ok, true)
  assert.deepEqual(direct.answer, { type: 'short', reference: '证明略', rubric: '' })
  assert.equal(direct.answerText, '证明略')

  const numericReference = runValidate('calculation', [], 42)
  assert.equal(numericReference.ok, true)
  assert.deepEqual(numericReference.answer, { type: 'calculation', reference: '42', rubric: '' })
  assert.equal(numericReference.answerText, '42')

  // 仅 rubric 也算有内容（hasAnswer=true、ok=true），但 answerText 只取 reference
  const rubricOnly = runValidate('essay', [], { type: 'essay', reference: '   ', rubric: ' 论点清晰 ' })
  assert.equal(rubricOnly.ok, true)
  assert.equal(rubricOnly.conflict, false)
  assert.equal(rubricOnly.hasAnswer, true)
  assert.deepEqual(rubricOnly.answer, { type: 'essay', reference: '', rubric: '论点清晰' })
  assert.equal(rubricOnly.answerText, '')
  assert.deepEqual(rubricOnly.issues, [])

  // 主观题的旧展示文本不参与等价比较，也不会保留
  const textIgnored = runValidate('short', [], { type: 'short', reference: 'x = 2' }, 'x = 3')
  assert.equal(textIgnored.ok, true)
  assert.deepEqual(textIgnored.issues, [])
  assert.equal(textIgnored.answerText, 'x = 2')
})

test('validateQuestionAnswer 主观题：缺失与非法字段', () => {
  for (const [type, raw] of [
    ['short', undefined],
    ['calculation', { type: 'calculation', reference: '', rubric: '  ' }],
    ['essay', { type: 'essay' }],
  ]) {
    const result = runValidate(type, [], raw)
    assert.equal(result.ok, false, type)
    assert.equal(result.conflict, false)
    assert.equal(result.hasAnswer, false)
    assert.equal(result.answer, null)
    assert.equal(result.answerText, '')
    assert.deepEqual(issueCodes(result), ['ANSWER_MISSING'])
  }

  const incomplete = runValidate('essay', [], {}, undefined, { allowIncomplete: true })
  assert.equal(incomplete.ok, false)
  assert.equal(incomplete.conflict, false)
  assert.equal(incomplete.hasAnswer, false)
  assert.deepEqual(incomplete.answer, { type: 'essay', reference: '', rubric: '' })
  assert.equal(incomplete.answerText, '')
  assert.deepEqual(issueCodes(incomplete), ['ANSWER_MISSING'])

  const badReference = runValidate('short', [], { type: 'short', reference: 123 })
  assert.equal(badReference.ok, false)
  assert.equal(badReference.conflict, false)
  assert.equal(badReference.hasAnswer, false)
  assert.equal(badReference.answer, null)
  assert.equal(badReference.answerText, '')
  assert.deepEqual(issueCodes(badReference), ['INVALID_ANSWER_FIELD'])
  assert.match(badReference.issues[0].message, /reference/u)

  const badRubric = runValidate('essay', [], { type: 'essay', rubric: { text: 'x' } })
  assert.equal(badRubric.ok, false)
  assert.equal(badRubric.hasAnswer, false)
  assert.equal(badRubric.conflict, false)
  assert.deepEqual(issueCodes(badRubric), ['INVALID_ANSWER_FIELD'])

  const badAllow = runValidate('short', [], { type: 'short', reference: 123 }, undefined, { allowIncomplete: true })
  assert.equal(badAllow.ok, false)
  assert.equal(badAllow.hasAnswer, false)
  assert.equal(badAllow.conflict, false)
  assert.deepEqual(badAllow.answer, { type: 'short', reference: '', rubric: '' })
  assert.equal(badAllow.answerText, '')
  assert.deepEqual(issueCodes(badAllow), ['INVALID_ANSWER_FIELD'])
})

/* -------------------------------------------------------------------------- */
/* 选项表与题型契约                                                            */
/* -------------------------------------------------------------------------- */

test('validateQuestionAnswer 选项约束：少于 2 个、重复 key、非法 key 与选项表顺序', () => {
  const tooFew = runValidate('single', [{ key: 'A' }], { type: 'single', choice: 'A' }, 'A')
  assert.equal(tooFew.ok, false)
  assert.equal(tooFew.conflict, false)
  assert.equal(tooFew.hasAnswer, true)
  assert.deepEqual(tooFew.answer, { type: 'single', choice: 'A' })
  assert.equal(tooFew.answerText, 'A')
  assert.deepEqual(issueCodes(tooFew), ['TOO_FEW_OPTIONS'])

  const noOptionsMissing = runValidate('single', [], undefined)
  assert.deepEqual(issueCodes(noOptionsMissing), ['TOO_FEW_OPTIONS', 'ANSWER_MISSING'])
  assert.equal(noOptionsMissing.ok, false)
  assert.equal(noOptionsMissing.conflict, false)
  assert.equal(noOptionsMissing.hasAnswer, false)
  assert.equal(noOptionsMissing.answer, null)

  const noOptionsKey = runValidate('single', [], { type: 'single', choice: 'A' })
  assert.deepEqual(issueCodes(noOptionsKey), ['TOO_FEW_OPTIONS', 'ANSWER_KEY_NOT_FOUND'])
  assert.equal(noOptionsKey.ok, false)
  assert.equal(noOptionsKey.conflict, false)
  assert.equal(noOptionsKey.hasAnswer, false)
  assert.equal(noOptionsKey.answer, null)

  const badOptionShape = runValidate('single', 'ABCD', { type: 'single', choice: 'A' })
  assert.deepEqual(issueCodes(badOptionShape), ['INVALID_OPTIONS', 'TOO_FEW_OPTIONS', 'ANSWER_KEY_NOT_FOUND'])
  assert.equal(badOptionShape.ok, false)
  assert.equal(badOptionShape.conflict, false)
  assert.equal(badOptionShape.hasAnswer, false)

  const duplicate = runValidate(
    'single',
    [{ key: 'A' }, { key: 'A' }, { key: 'B' }],
    { type: 'single', choice: 'A' },
    'A',
  )
  assert.deepEqual(issueCodes(duplicate), ['DUPLICATE_OPTION_KEY'])
  assert.equal(duplicate.ok, false)
  assert.equal(duplicate.conflict, false)
  assert.equal(duplicate.hasAnswer, true)
  assert.deepEqual(duplicate.answer, { type: 'single', choice: 'A' })
  assert.equal(duplicate.answerText, 'A')

  // 两个选项规范化后变成同一个 key：既重复又不足 2 个
  const duplicateTooFew = runValidate('single', [{ key: 'A' }, { key: 'a' }], { type: 'single', choice: 'A' }, 'A')
  assert.deepEqual(issueCodes(duplicateTooFew), ['DUPLICATE_OPTION_KEY', 'TOO_FEW_OPTIONS'])
  assert.equal(duplicateTooFew.ok, false)
  assert.equal(duplicateTooFew.conflict, false)
  assert.equal(duplicateTooFew.hasAnswer, true)

  const invalidOption = runValidate(
    'single',
    [{ key: 'A' }, { key: 'B-' }, { key: 'C' }],
    { type: 'single', choice: 'A' },
    'A',
  )
  assert.deepEqual(issueCodes(invalidOption), ['INVALID_OPTION_KEY'])
  assert.equal(invalidOption.ok, false)
  assert.equal(invalidOption.conflict, false)
  assert.equal(invalidOption.hasAnswer, true)
  assert.deepEqual(invalidOption.answer, { type: 'single', choice: 'A' })

  // 选项 key 字符串数组也可用
  const stringOptions = runValidate('single', ['A', 'B'], { choice: 'B' })
  assert.equal(stringOptions.ok, true)
  assert.deepEqual(stringOptions.answer, { type: 'single', choice: 'B' })

  // 选项表顺序决定多选题答案与 answerText 的顺序
  const orderedOptions = [{ key: 'C' }, { key: 'B' }, { key: 'A' }]
  const ordered = runValidate('multiple', orderedOptions, { type: 'multiple', choice: ['A', 'B'] }, 'A、B')
  assert.equal(ordered.ok, true)
  assert.deepEqual(ordered.answer, { type: 'multiple', choice: ['B', 'A'] })
  assert.equal(ordered.answerText, 'B、A')
  assert.deepEqual(ordered.issues, [])
})

test('validateQuestionAnswer 未知题型与题型规范化', () => {
  const unknown = runValidate('judge', OPTIONS, { type: 'judge', choice: 'A' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.conflict, false)
  assert.equal(unknown.hasAnswer, false)
  assert.equal(unknown.answer, null)
  assert.equal(unknown.answerText, '')
  assert.deepEqual(issueCodes(unknown), ['INVALID_QUESTION_TYPE'])

  const upper = runValidate('Single', OPTIONS, { choice: 'A' })
  assert.equal(upper.ok, true)
  assert.deepEqual(upper.answer, { type: 'single', choice: 'A' })
  assert.equal(upper.answerText, 'A')

  const wrongDeclared = runValidate('numeric', [], { type: 'fill', value: 3 })
  assert.equal(wrongDeclared.ok, false)
  assert.equal(wrongDeclared.conflict, false)
  assert.equal(wrongDeclared.hasAnswer, true)
  assert.deepEqual(wrongDeclared.answer, { type: 'numeric', value: 3 })
  assert.equal(wrongDeclared.answerText, '3')
  assert.deepEqual(issueCodes(wrongDeclared), ['ANSWER_TYPE_MISMATCH'])
})

/* -------------------------------------------------------------------------- */
/* answerText 与结构化答案不一致                                               */
/* -------------------------------------------------------------------------- */

test('选择题 answerText 与结构不一致：ANSWER_TEXT_MISMATCH、conflict=false、ok=false', () => {
  const mismatch = runValidate('single', OPTIONS, { type: 'single', choice: 'A' }, 'B')
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.conflict, false)
  assert.equal(mismatch.hasAnswer, true)
  assert.deepEqual(mismatch.answer, { type: 'single', choice: 'A' })
  assert.equal(mismatch.answerText, 'A')
  assert.deepEqual(issueCodes(mismatch), ['ANSWER_TEXT_MISMATCH'])

  const prefixed = runValidate('single', OPTIONS, { type: 'single', choice: 'A' }, '答案：B。')
  assert.deepEqual(issueCodes(prefixed), ['ANSWER_TEXT_MISMATCH'])
  assert.equal(prefixed.answerText, 'A')
  assert.equal(prefixed.ok, false)
  assert.equal(prefixed.conflict, false)

  // allowIncomplete 不会豁免展示不一致
  const incomplete = runValidate('single', OPTIONS, { type: 'single', choice: 'A' }, 'B', { allowIncomplete: true })
  assert.equal(incomplete.ok, false)
  assert.equal(incomplete.conflict, false)
  assert.equal(incomplete.hasAnswer, true)
  assert.deepEqual(incomplete.answer, { type: 'single', choice: 'A' })
  assert.equal(incomplete.answerText, 'A')
  assert.deepEqual(issueCodes(incomplete), ['ANSWER_TEXT_MISMATCH'])

  const multipleMismatch = runValidate('multiple', OPTIONS, { type: 'multiple', choice: 'AC' }, 'A')
  assert.equal(multipleMismatch.ok, false)
  assert.equal(multipleMismatch.conflict, false)
  assert.equal(multipleMismatch.hasAnswer, true)
  assert.deepEqual(multipleMismatch.answer, { type: 'multiple', choice: ['A', 'C'] })
  assert.equal(multipleMismatch.answerText, 'A、C')
  assert.deepEqual(issueCodes(multipleMismatch), ['ANSWER_TEXT_MISMATCH'])
})

test('answerText 核对按 key 集合比较：顺序/重复不误报，无法解析的旧文本不扫描字母', () => {
  const reordered = runValidate('multiple', OPTIONS, { type: 'multiple', choice: 'AC' }, 'C、A')
  assert.equal(reordered.ok, true)
  assert.deepEqual(reordered.issues, [])
  assert.equal(reordered.answerText, 'A、C')

  const duplicated = runValidate('single', OPTIONS, { type: 'single', choice: 'A' }, 'A,A')
  assert.equal(duplicated.ok, true)
  assert.deepEqual(duplicated.issues, [])
  assert.equal(duplicated.answerText, 'A')

  const annotated = runValidate('single', OPTIONS, { type: 'single', choice: 'A' }, 'A（对）')
  assert.equal(annotated.ok, true)
  assert.deepEqual(annotated.issues, [])
  assert.equal(annotated.answerText, 'A')

  // “B项错误”不能严格解析为 key 集合：不比对、不扫描字母，旧文本被规范化文本覆盖
  const explanatory = runValidate('single', OPTIONS, { type: 'single', choice: 'A' }, 'B项错误')
  assert.equal(explanatory.ok, true)
  assert.deepEqual(explanatory.issues, [])
  assert.equal(explanatory.answerText, 'A')

  // 缺失结构化答案时，旧展示文本既不充当答案，也不额外制造 mismatch
  const missingWithText = runValidate('single', OPTIONS, {}, 'A')
  assert.equal(missingWithText.ok, false)
  assert.equal(missingWithText.hasAnswer, false)
  assert.equal(missingWithText.conflict, false)
  assert.equal(missingWithText.answer, null)
  assert.equal(missingWithText.answerText, '')
  assert.deepEqual(issueCodes(missingWithText), ['ANSWER_MISSING'])
})

/* -------------------------------------------------------------------------- */
/* allowIncomplete 全题型                                                      */
/* -------------------------------------------------------------------------- */

test('allowIncomplete=true：八种题型缺答案都返回带 type 的空规范结构，且不产生冲突', () => {
  const cases = [
    ['single', OPTIONS, { type: 'single', choice: '' }],
    ['multiple', OPTIONS, { type: 'multiple', choice: [] }],
    ['true_false', [], { type: 'true_false', choice: '' }],
    ['fill', [], { type: 'fill', accepted: [] }],
    ['numeric', [], { type: 'numeric' }],
    ['short', [], { type: 'short', reference: '', rubric: '' }],
    ['calculation', [], { type: 'calculation', reference: '', rubric: '' }],
    ['essay', [], { type: 'essay', reference: '', rubric: '' }],
  ]
  for (const [type, options, expectedAnswer] of cases) {
    const strict = runValidate(type, options, undefined)
    const open = runValidate(type, options, undefined, undefined, { allowIncomplete: true })
    for (const result of [strict, open]) {
      assert.equal(result.ok, false, type)
      assert.equal(result.conflict, false, type)
      assert.equal(result.hasAnswer, false, type)
      assert.equal(result.answerText, '', type)
      assert.ok(hasIssue(result, 'ANSWER_MISSING'), type)
    }
    assert.equal(strict.answer, null, type)
    assert.deepEqual(open.answer, expectedAnswer, type)
    assert.equal(answerSpecHasContent(open.answer), false, type)
    assert.equal(answerTextFromSpec(open.answer), '', type)
  }
})

/* -------------------------------------------------------------------------- */
/* answerSpecHasContent / answerTextFromSpec                                   */
/* -------------------------------------------------------------------------- */

test('answerSpecHasContent 判断各种答案结构是否含有实质内容', () => {
  const truthy = [
    'A', ' x ', 0, 1, true, false, ['A'],
    { type: 'single', choice: 'A' },
    { choice: ['A', ''] },
    { choice: false },
    { type: 'multiple', choice: ['A', 'C'] },
    { type: 'fill', accepted: ['x'] },
    { type: 'fill', accepted: 'x' },
    { type: 'numeric', value: 0 },
    { type: 'numeric', value: -2.5 },
    { type: 'true_false', choice: 'false' },
    { type: 'short', reference: 'x=2' },
    { type: 'essay', rubric: '论点' },
    { reference: 'r' },
    { rubric: 'r' },
    { value: 3 },
    { accepted: [0] },
  ]
  for (const value of truthy) {
    assert.equal(answerSpecHasContent(value), true, JSON.stringify(value))
  }

  const falsy = [
    null, undefined, '', '   ', [], ['', '  '], {},
    { type: 'single', choice: '' },
    { type: 'single', choice: [] },
    { type: 'single' },
    { type: 'fill', accepted: ['', ' '] },
    { type: 'fill', accepted: [] },
    { type: 'numeric', value: Number.NaN },
    { type: 'numeric', value: Infinity },
    { type: 'numeric' },
    { type: 'short', reference: '   ', rubric: '' },
    { type: 'essay', rubric: '  ' },
    { choice: [] },
    { choice: '   ' },
    { accepted: [] },
    { reference: '' },
    { rubric: '  ' },
  ]
  for (const value of falsy) {
    assert.equal(answerSpecHasContent(value), false, JSON.stringify(value))
  }
})

test('answerTextFromSpec 统一生成展示文本并兼容旧形态', () => {
  const cases = [
    [null, ''],
    [undefined, ''],
    ['  A  ', 'A'],
    [3.5, '3.5'],
    [true, '对'],
    [false, '错'],
    [Number.NaN, ''],
    [['A', 'C'], 'A、C'],
    [{ type: 'single', choice: ' A ' }, 'A'],
    [{ type: 'single', choice: ['A', 'C'] }, 'A、C'],
    [{ type: 'single', choice: '' }, ''],
    [{ type: 'multiple', choice: ['A', 'C'] }, 'A、C'],
    [{ type: 'multiple', choice: [] }, ''],
    [{ type: 'true_false', choice: 'true' }, '对'],
    [{ type: 'true_false', choice: 'false' }, '错'],
    [{ type: 'true_false', choice: '√' }, '对'],
    [{ type: 'true_false', choice: '×' }, '错'],
    [{ type: 'true_false', choice: '错误' }, '错'],
    [{ type: 'true_false', value: true }, '对'],
    [{ type: 'true_false' }, ''],
    [{ type: 'fill', accepted: ['', ' 2 ', '2.0'] }, '2'],
    [{ type: 'fill', accepted: ['x', 'y'] }, 'x'],
    [{ type: 'numeric', value: 3.5, unit: 'cm' }, '3.5'],
    [{ type: 'numeric', value: 0, tolerance: 0.1 }, '0'],
    [{ type: 'short', reference: ' x = 2 ', rubric: '步骤' }, 'x = 2'],
    [{ type: 'calculation', reference: '42' }, '42'],
    [{ type: 'essay', reference: '  ', rubric: '论点清晰' }, ''],
    // 无 type 的旧形态：按 choice → accepted → reference → value 顺序兼容
    [{ choice: 'B' }, 'B'],
    [{ choice: ['C', 'A'] }, 'C、A'],
    [{ accepted: ['a', 'b'] }, 'a'],
    [{ value: 2.5 }, '2.5'],
    [{ reference: ' 参考答案 ' }, '参考答案'],
    [{ rubric: 'only rubric' }, ''],
  ]
  for (const [input, expected] of cases) {
    assert.equal(answerTextFromSpec(input), expected, JSON.stringify(input))
  }

  // 对同一份规范化答案，validateQuestionAnswer.answerText 与 answerTextFromSpec 始终一致
  const samples = [
    runValidate('single', OPTIONS, { type: 'single', choice: 'AC' }),
    runValidate('multiple', OPTIONS, { type: 'multiple', choice: 'CA' }),
    runValidate('true_false', [], { type: 'true_false', choice: '√' }),
    runValidate('fill', [], { type: 'fill', accepted: [' x ', 'x', 'y'] }),
    runValidate('numeric', [], { type: 'numeric', value: 3.5, unit: 'cm' }),
    runValidate('essay', [], { type: 'essay', reference: '论证过程', rubric: '要点' }),
  ]
  for (const sample of samples) {
    assert.equal(sample.answerText, answerTextFromSpec(sample.answer))
  }
})
