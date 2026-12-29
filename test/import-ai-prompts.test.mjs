import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { LearnAI } from '../src/host/ai.ts'

const source = fs.readFileSync(fileURLToPath(new URL('../src/host/ai.ts', import.meta.url)), 'utf8')

function methodBlock(startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  assert.notEqual(start, -1, `没有找到起始标记：${startMarker}`)
  const end = source.indexOf(endMarker, start + startMarker.length)
  assert.notEqual(end, -1, `没有找到结束标记：${endMarker}`)
  return source.slice(start, end)
}

function sourceConstant(name) {
  const match = source.match(new RegExp(`const ${name} = '([^']*)'`))
  assert.ok(match, `没有找到常量：${name}`)
  return match[1]
}

const normalize = (raw, opts = {}) => LearnAI.prototype.normalizeVariant.call({}, raw, {}, opts)
const choiceOptions = [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }, { key: 'C', text: '丙' }, { key: 'D', text: '丁' }]
const question = (extra) => ({ content: '关于本题，下列判断正确的是？', options: choiceOptions, ...extra })

test('analyzeImport 的提取 prompt/schema 要求先核对题型与答案数量并完整输出多选答案', () => {
  const analyzeImport = methodBlock('  async analyzeImport(input: {', '  async generateHandout(input: {')
  const rule = sourceConstant('IMPORT_ANSWER_RULE')
  const schemaNote = sourceConstant('MULTIPLE_ANSWER_SCHEMA_NOTE')

  for (const pattern of [
    /（多选）/, /多选题/, /答案区/, /选项数/, /再确定 type/,
    /multiple 的 answer\.choice 必须是数组/, /包含全部正确项/, /至少 2 项/, /不能只取第一个或漏项/,
    /不得改成 single/, /不得自行补全或编造/, /needs_review/, /答案区与题型\/选项数明显冲突/,
    /answerText 必须与 answer 结构一致/, /“、”连接全部正确项 key/, /不得只写一个/,
  ]) assert.match(rule, pattern, `IMPORT_ANSWER_RULE 缺少约束：${pattern}`)
  assert.match(rule, /当输出包含 explanation 时，解析只能引用并解释最终正确答案/)
  assert.match(rule, /不得出现与最终答案矛盾的选项/)
  assert.match(rule, /故选 C/)
  assert.match(rule, /解析与答案冲突时以答案区为准/)
  assert.match(rule, /若输出 answerKeys/)

  for (const name of ['baseSystem', 'structuredSystem', 'questionsSystem']) {
    assert.match(
      analyzeImport,
      new RegExp(`const ${name} = [^\\n]*\\+ IMPORT_ANSWER_RULE`),
      `${name} 必须带上题型/答案一致性规则`,
    )
  }
  assert.match(analyzeImport, /const questionsInputText = pageMode[\s\S]*\$\{questionsSchema\}/)
  assert.match(analyzeImport, /const questionsSchema = [^\n]*"type":"multiple"[^\n]*"choice":\["A","C"\][^\n]*MULTIPLE_ANSWER_SCHEMA_NOTE/)
  assert.match(analyzeImport, /const structuredSchema = [^\n]*MULTIPLE_ANSWER_SCHEMA_NOTE/)
  assert.match(analyzeImport, /const schema = [^\n]*MULTIPLE_ANSWER_SCHEMA_NOTE/)
  assert.match(
    analyzeImport,
    /schemaHint: stage === 'transcribe' \? transcribeSchema : stage === 'structured' \? structuredSchema : stage === 'questions' \? questionsSchema : schema/,
  )
  assert.match(analyzeImport, /材料原题缺少答案或关键作答信息，已标为待确认/)
  assert.match(analyzeImport, /已保留原始答案与题型证据待复核/)

  for (const pattern of [/至少 2 项/, /不能只取第一个或漏项/, /“、”连接全部 key/, /不要改成 single 或编造/, /needs_review/]) {
    assert.match(schemaNote, pattern, `MULTIPLE_ANSWER_SCHEMA_NOTE 缺少约束：${pattern}`)
  }
})

test('answerQuestions 的 prompt/schema 要求补全多选数组、不跨题猜测、冲突时说明且不猜', () => {
  const answerQuestions = methodBlock(
    '  async answerQuestions(input: {',
    '  /** Compare two independently produced subjective answers for semantic agreement. */',
  )
  const rule = sourceConstant('SOLVE_MULTIPLE_RULE')
  const hint = sourceConstant('ANSWER_FORMAT_HINT')

  for (const pattern of [
    /（多选）/, /multiple 的 answer\.choice 必须是包含全部正确项的数组且至少 2 项/,
    /不能只返回第一个或只给单项/, /无法确定全部正确项时返回 solvable=false/,
    /不参考、不猜测其他题目/, /不把其他题的答案当作本题依据/,
    /题型与题面明显冲突/, /不要自行改题型或猜答案/, /在 reason 中说明冲突/,
    /answerText 必须与 answer 一致/, /“、”连接全部正确项 key/,
    /explanation 只能引用并解释最终答案/, /故选 C/,
  ]) assert.match(rule, pattern, `SOLVE_MULTIPLE_RULE 缺少约束：${pattern}`)

  assert.match(answerQuestions, /const system = [^\n]*\+ SOLVE_MULTIPLE_RULE/)
  assert.match(answerQuestions, /const schema = [^\n]*"choice":\["A","C"\][^\n]*solvable=false/)
  assert.match(answerQuestions, /const formatHint = ANSWER_FORMAT_HINT/)
  assert.match(answerQuestions, /\$\{formatHint\}/)
  assert.match(hint, /multiple \{choice:\["A","C"\]\}（必须包含全部正确项，至少 2 项，不能只给 1 项）/)
  assert.match(hint, /answerText 必须与 answer 一致/)
  assert.match(hint, /“、”连接全部 key/)
})

test('normalizeVariant：多选单项答案在宽松模式标 needs_review，严格模式返回 null', () => {
  const singleChoiceArray = question({ type: 'multiple', answer: { choice: ['A'] }, answerText: 'A' })
  const loose = normalize(singleChoiceArray, { allowIncomplete: true })
  assert.ok(loose)
  assert.equal(loose.status, 'needs_review')
  assert.deepEqual(loose.answer.choice, ['A'], '保留原文已有的单项答案，但必须显式待确认')
  assert.equal(normalize(singleChoiceArray), null, '严格模式不能接受单项多选答案')

  const singleChoiceScalar = question({ type: 'multiple', answer: { choice: 'A' }, answerText: 'A' })
  assert.equal(normalize(singleChoiceScalar, { allowIncomplete: true }).status, 'needs_review')
  assert.equal(normalize(singleChoiceScalar), null)

  const complete = normalize(question({
    type: 'multiple', answer: { choice: ['A', 'C'] }, answerText: 'A、C',
  }))
  assert.ok(complete)
  assert.equal(complete.status, 'active')
  assert.deepEqual(complete.answer.choice, ['A', 'C'])
})

test('normalizeVariant：多选的 answerText 与结构化 choice 不一致时不静默接受', () => {
  const raw = question({ type: 'multiple', answer: { choice: ['A', 'C'] }, answerText: 'A' })
  const loose = normalize(raw, { allowIncomplete: true })
  assert.ok(loose)
  assert.equal(loose.status, 'needs_review')
  assert.deepEqual(loose.answer.choice, ['A', 'C'])
  assert.equal(normalize(raw), null)

  for (const answerText of ['A、C', 'A,C', 'AC']) {
    const ok = normalize(question({ type: 'multiple', answer: { choice: ['A', 'C'] }, answerText }))
    assert.ok(ok, `answerText=${answerText} 应视为一致`)
    assert.equal(ok.status, 'active')
  }
})

test('normalizeVariant：single 出现多项 choice 或明显多项 answerText 时不静默修复为单选', () => {
  const rawArray = question({ type: 'single', answer: { choice: ['A', 'C'] }, answerText: '' })
  const looseArray = normalize(rawArray, { allowIncomplete: true })
  assert.ok(looseArray)
  assert.equal(looseArray.status, 'needs_review')
  assert.equal(looseArray.answer.choice, 'A')
  assert.equal(normalize(rawArray), null)

  for (const answerText of ['A、C', 'AC', 'A,C']) {
    const raw = question({ type: 'single', answer: { choice: 'A' }, answerText })
    const loose = normalize(raw, { allowIncomplete: true })
    assert.ok(loose, `answerText=${answerText} 必须保留题目以便待确认`)
    assert.equal(loose.status, 'needs_review')
    assert.equal(normalize(raw), null, `answerText=${answerText} 在严格模式不能静默取 A`)
  }

  const single = normalize(question({ type: 'single', answer: { choice: 'A' }, answerText: 'A' }))
  assert.ok(single)
  assert.equal(single.status, 'active')
})

test('normalizeVariant：解析中明确的最终选项结论与答案矛盾时标 needs_review，严格模式拒绝', () => {
  const conflict = question({
    type: 'single', answer: { choice: 'A' }, answerText: 'A', explanation: '代入消元后得到唯一解，故选C。',
  })
  const loose = normalize(conflict, { allowIncomplete: true })
  assert.ok(loose)
  assert.equal(loose.status, 'needs_review')
  assert.equal(normalize(conflict), null)

  const consistent = normalize(question({
    type: 'single', answer: { choice: 'A' }, answerText: 'A', explanation: '代入消元后得到唯一解，故选A。',
  }))
  assert.ok(consistent)
  assert.equal(consistent.status, 'active')

  const multipleOk = normalize(question({
    type: 'multiple', answer: { choice: ['A', 'C'] }, answerText: 'A、C', explanation: '综上，故选AC。',
  }))
  assert.ok(multipleOk)
  assert.equal(multipleOk.status, 'active')

  const multipleUnits = normalize(question({
    type: 'multiple', answer: { choice: ['A', 'C'] }, answerText: 'A、C', explanation: '故选A项，故选C项。',
  }))
  assert.ok(multipleUnits)
  assert.equal(multipleUnits.status, 'active')

  const multipleConflict = question({
    type: 'multiple', answer: { choice: ['A', 'C'] }, answerText: 'A、C', explanation: '综上，故选A。',
  })
  const multipleLoose = normalize(multipleConflict, { allowIncomplete: true })
  assert.ok(multipleLoose)
  assert.equal(multipleLoose.status, 'needs_review')
  assert.equal(normalize(multipleConflict), null)
})

test('questions 分支传入 explanation、保留 sourceSection，并区分答案缺失与答案/题型冲突', () => {
  const analyzeImport = methodBlock('  async analyzeImport(input: {', '  async generateHandout(input: {')
  const start = analyzeImport.indexOf('            const slim = {')
  const end = analyzeImport.indexOf('          if (questions.length === 0) {')
  assert.ok(start >= 0 && end > start, '没有找到 questions 分支')
  const branch = analyzeImport.slice(start, end)

  assert.match(branch, /answerText: raw\.answerText, explanation: raw\.explanation, sourceNumber: raw\.sourceNumber/)
  assert.match(branch, /const rawAnswerGiven = hasSuppliedAnswer\(raw\.answer, raw\.answerText\)/)
  assert.match(branch, /const answerConflict = needsReview && rawAnswerGiven/)
  assert.match(branch, /q\.explanation = answerConflict \? String\(raw\.explanation \?\? ''\)\.trim\(\) : ''/)
  assert.match(branch, /q\.explanation = normalizeMathMarkdown\(q\.explanation\)/)
  assert.match(branch, /sourceSection: raw\.sourceSection \? String\(raw\.sourceSection\)\.slice\(0, 120\) : undefined/)

  assert.match(branch, /answerSource: answerConflict \? 'material' : needsReview \? 'missing' : 'material'/)
  assert.match(branch, /answerStatus: answerConflict \? 'conflict' : needsReview \? 'needs_review' : 'ready'/)
  assert.match(branch, /warning: answerConflict/)
  assert.match(branch, /已保留原始答案与题型证据待复核/)
  assert.match(branch, /材料原题缺少答案或关键作答信息，已标为待确认/)

  assert.match(source, /function hasSuppliedAnswer\(answer: unknown, answerText: unknown\): boolean/)
  assert.match(source, /String\(answerText \?\? ''\)\.trim\(\)/)
  assert.match(source, /for \(const key of \['choice', 'accepted', 'value', 'reference', 'rubric'\]\)/)

  assert.match(analyzeImport, /const answerConflict = needsReview && hasSuppliedAnswer\(raw\?\.answer, raw\?\.answerText\)/)
  assert.equal(
    (analyzeImport.match(/answerStatus: answerConflict \? 'conflict' : needsReview \? 'needs_review' : 'ready'/g) ?? []).length,
    2,
    'questions 分支与 full/structured 分支都必须区分冲突与答案缺失',
  )
})
