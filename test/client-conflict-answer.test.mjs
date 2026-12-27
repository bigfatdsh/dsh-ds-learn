import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const here = path.dirname(fileURLToPath(import.meta.url))
const pagesDir = path.join(here, '..', 'src', 'client', 'pages')
const bank = fs.readFileSync(path.join(pagesDir, 'Bank.tsx'), 'utf8')
const bankCss = fs.readFileSync(path.join(pagesDir, 'bank.css'), 'utf8')

// Execute the pure conflict helpers straight from Bank.tsx, keeping the production
// module free of a DOM/JSX dependency just for testing.
const helperStart = bank.indexOf('// CONFLICT_HELPERS_START')
const helperEnd = bank.indexOf('// CONFLICT_HELPERS_END')
assert.ok(helperStart >= 0 && helperEnd > helperStart, 'conflict helper markers exist')
const helperSource = `${bank.slice(helperStart, helperEnd)}
export { parseConflictDraft, conflictAnswerText, conflictConfidenceText }
`
const helperJs = ts.transpileModule(helperSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
const helperExports = {}
new Function('exports', 'module', helperJs)(helperExports, { exports: helperExports })
const { parseConflictDraft, conflictAnswerText, conflictConfidenceText } = helperExports

test('missing or malformed answerDraft degrades safely to an explanatory error', () => {
  for (const raw of [undefined, null, '', '   ', '{bad json', '[]', '"a string"', 42]) {
    const view = parseConflictDraft(raw)
    assert.equal(view.parsed, false, `should not parse: ${String(raw)}`)
    assert.ok(view.error, 'a readable error is returned')
    assert.equal(view.candidates.length, 2)
    assert.ok(view.candidates.every(item => item.hasAnswer === false && item.answerText === ''))
    assert.equal(view.judgeReason, '')
  }
})

test('answerDraft exposes both candidates, judgeReason and candidate metadata', () => {
  const view = parseConflictDraft(JSON.stringify({
    first: {
      answerText: '  x = 2  ',
      answer: { reference: 'x = 2' },
      reasoning: '移项后求解',
      evidence: '代入验证成立',
      confidence: 0.834,
    },
    second: {
      answer: { choice: ['B', 'C'] },
      explanation: '第二种解法',
      confidence: 1.2,
    },
    judgeReason: '两轮结果不同，需人工采用一轮。',
  }))
  assert.equal(view.parsed, true)
  assert.equal(view.error, null)
  assert.equal(view.judgeReason, '两轮结果不同，需人工采用一轮。')
  assert.equal(view.candidates.length, 2)
  assert.deepEqual(
    view.candidates.map(item => [item.key, item.label, item.answerText, item.reasoning, item.evidence, item.confidence, item.hasAnswer]),
    [
      ['first', '第一轮候选', 'x = 2', '移项后求解', '代入验证成立', 0.834, true],
      ['second', '第二轮候选', 'B、C', '第二种解法', '', null, true],
    ],
  )
  assert.equal(conflictConfidenceText(view.candidates[0].confidence), '83%')
  assert.equal(conflictConfidenceText(view.candidates[1].confidence), '未提供')
  assert.deepEqual(view.candidates.map(item => item.adoptable), [true, true])
})

test('candidate answer normalization covers readable AnswerSpec shapes and empty values', () => {
  assert.equal(conflictAnswerText('  A  '), 'A')
  assert.equal(conflictAnswerText({ choice: 'D' }), 'D')
  assert.equal(conflictAnswerText({ choice: ['A', 'C'] }), 'A、C')
  assert.equal(conflictAnswerText({ accepted: ['2', '2.0'] }), '2、2.0')
  assert.equal(conflictAnswerText({ value: 0 }), '0')
  assert.equal(conflictAnswerText({ value: 42, unit: 'kg' }), '42 kg')
  assert.equal(conflictAnswerText({ reference: '参考答案' }), '参考答案')
  assert.equal(conflictAnswerText({ rubric: '评分要点' }), '评分要点')
  assert.equal(conflictAnswerText({ text: '纯文本答案' }), '纯文本答案')
  assert.equal(conflictAnswerText(['A', 'B']), 'A、B')
  assert.equal(conflictAnswerText({}), '')
  assert.equal(conflictAnswerText(null), '')
  assert.equal(conflictAnswerText(undefined), '')
})

test('valid draft with an empty candidate marks only that candidate unusable', () => {
  const view = parseConflictDraft(JSON.stringify({
    first: { answerText: '', answer: {}, reasoning: '只有推理没有答案' },
    second: {},
    judgeReason: '',
  }))
  assert.equal(view.parsed, true)
  assert.equal(view.error, null)
  assert.deepEqual(view.candidates.map(item => item.hasAnswer), [false, false])
  assert.equal(view.candidates[0].reasoning, '只有推理没有答案')
  assert.deepEqual(view.candidates.map(item => item.adoptable), [false, false])
  for (const value of [null, -0.2, 1.5, Number.NaN]) assert.equal(conflictConfidenceText(value), '未提供')
  for (const value of [0, 0.5, 1]) assert.equal(conflictConfidenceText(value), `${Math.round(value * 100)}%`)
})

test('candidate adoptability mirrors the server and rejects text without an AnswerSpec', () => {
  const view = parseConflictDraft(JSON.stringify({
    first: { answerText: '只有答案文本', answer: { type: 'fill' } },
    second: { answerText: 'B', answer: { choice: 'B', type: 'single' } },
  }))
  assert.equal(view.candidates[0].hasAnswer, true)
  assert.equal(view.candidates[0].adoptable, false)
  assert.equal(view.candidates[1].adoptable, true)
  const referenceOnly = parseConflictDraft(JSON.stringify({
    first: { answer: { reference: '参考答案', type: 'essay' } },
    second: { answer: { value: 0, type: 'numeric' } },
  }))
  assert.deepEqual(referenceOnly.candidates.map(item => [item.answerText, item.adoptable]), [['参考答案', true], ['0', true]])
})

test('conflict candidates render with MathText, focusable scroll regions and disabled empty buttons', () => {
  const panelStart = bank.indexOf('function ConflictAnswerPanel(')
  const panelEnd = bank.indexOf('function QuestionDetailDrawer(', panelStart)
  assert.ok(panelStart >= 0 && panelEnd > panelStart)
  const panel = bank.slice(panelStart, panelEnd)
  assert.match(panel, /答案存在冲突，当前没有确定答案/)
  assert.match(panel, /不会自动判分/)
  assert.match(panel, /parseConflictDraft\(question\.answerDraft\)/)
  assert.match(panel, /原始冲突草稿（仅文本，可能已截断）/)
  assert.match(panel, /<pre[\s\S]*?tabIndex=\{0\}[\s\S]*?aria-label="原始冲突草稿"[\s\S]*?\{rawDraftText\}/)
  assert.match(panel, /<MathText text=\{candidate\.answerText\}/)
  assert.match(panel, /<MathText text=\{candidate\.reasoning\}/)
  assert.match(panel, /<MathText text=\{candidate\.evidence\}/)
  assert.match(panel, /<MathText text=\{draft\.judgeReason\}/)
  assert.match(panel, /const disabled = busy \|\| adopting !== null \|\| !candidate\.adoptable/)
  assert.match(panel, /候选答案为空，无法采用/)
  assert.match(panel, /缺少可写入的规范答案结构，无法采用/)
  assert.match(panel, />\s*采用此答案\s*</)
  assert.match(panel, /onClick=\{\(\) => onAdopt\(question, candidate\.key\)\}/)
  assert.match(panel, /tabIndex=\{0\}[\s\S]*role="region"/)
  assert.doesNotMatch(bank, /dangerouslySetInnerHTML/)
  assert.match(bankCss, /\.dsl-bank-conflict-answer \{[^}]*max-height:[^}]*overflow:\s*auto/)
  assert.match(bankCss, /\.dsl-bank-conflict-text \{[^}]*max-height:[^}]*overflow:\s*auto/)
  assert.match(bankCss, /\.dsl-bank-conflict-raw \{[^}]*white-space:\s*pre-wrap/)
  assert.match(bankCss, /\.dsl-bank-conflict-answer:focus-visible/)
  assert.match(bankCss, /@media \(max-width: 520px\)[\s\S]*\.dsl-bank-conflict-candidate/)
})

test('a conflicted question no longer uses the status-only confirm path', () => {
  const start = bank.indexOf('const confirmFromDetail = React.useCallback')
  const end = bank.indexOf('const adoptConflictAnswer = React.useCallback', start)
  assert.ok(start >= 0 && end > start)
  const block = bank.slice(start, end)
  assert.match(block, /if \(question\.answerSource === 'ai_conflict'\)[\s\S]*?return/)
  assert.ok(block.indexOf("question.answerSource === 'ai_conflict'") < block.indexOf('api.updateQuestion('))
  assert.match(block, /const hasAnswer = primaryAnswerText\(question\)\.trim\(\)\.length > 0/)
  assert.match(block, /当前仍缺少确定答案/)
  assert.match(bank, /question\.status === 'needs_review' && question\.answerSource !== 'ai_conflict' \? \(\s*<Button[\s\S]*?确认采用/)
})

test('adopting a conflict candidate calls the dedicated API and updates detail plus list', () => {
  const start = bank.indexOf('const adoptConflictAnswer = React.useCallback')
  const end = bank.indexOf('const loadQuestionDeleteImpact', start)
  assert.ok(start >= 0 && end > start)
  const block = bank.slice(start, end)
  assert.match(block, /api\.adoptConflictAnswer\(spaceId, question\.id, candidate\)/)
  assert.match(block, /if \(detailBusy \|\| conflictAdoptLockRef\.current\) return/)
  assert.match(block, /setConflictAdopting\(\{ questionId: question\.id, candidate \}\)/)
  assert.match(block, /setDetail\(prev => prev && prev\.id === updated\.id \? updated : prev\)/)
  assert.match(block, /setItems\(prev => prev\.map\(item => item\.id === updated\.id \? updated : item\)\)/)
  assert.match(block, /invalidate\(\)/)
  assert.match(block, /toast\(`已采用\$\{candidate === 'first' \? '第一轮' : '第二轮'\}候选答案，冲突已解决。`/)
  assert.match(block, /window\.setTimeout\([\s\S]*?dsl-bank-detail-answer-\$\{question\.id\}[\s\S]*?focus\(\{ preventScroll: true \}\)/)
  assert.match(block, /setDetailError\(errorMessage\(err, '采用候选答案失败，请重试。'\)\)/)
  assert.match(block, /if \(conflictAdoptLockRef\.current === token\) conflictAdoptLockRef\.current = null/)
  assert.match(bank, /onAdoptConflict=\{adoptConflictAnswer\}/)
  assert.match(bank, /id=\{`dsl-bank-detail-answer-\$\{question\.id\}`\}[\s\S]*?tabIndex=\{-1\}/)
})
