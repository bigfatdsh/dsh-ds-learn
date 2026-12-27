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
const importPage = fs.readFileSync(path.join(pagesDir, 'Import.tsx'), 'utf8')

// Execute the pure auto-confirm helpers directly from Bank.tsx.
const helperStart = bank.indexOf('// AUTO_CONFIRM_HELPERS_START')
const helperEnd = bank.indexOf('// AUTO_CONFIRM_HELPERS_END')
assert.ok(helperStart >= 0 && helperEnd > helperStart, 'auto-confirm helper markers exist')
const helperSource = `${bank.slice(helperStart, helperEnd)}
export {
  autoConfirmButtonLabel, autoConfirmReady, autoConfirmSummary, autoConfirmWarnings,
  autoConfirmNoProgress, isAutoConfirmResult,
}
`
const helperJs = ts.transpileModule(helperSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
const helperExports = {}
new Function('exports', 'module', helperJs)(helperExports, { exports: helperExports })
const {
  autoConfirmButtonLabel, autoConfirmReady, autoConfirmSummary, autoConfirmWarnings,
  autoConfirmNoProgress, isAutoConfirmResult,
} = helperExports

function sliceBetween(startMarker, endMarker) {
  const start = bank.indexOf(startMarker)
  const end = bank.indexOf(endMarker, start + startMarker.length)
  assert.ok(start >= 0 && end > start, `expected ${startMarker} before ${endMarker}`)
  return bank.slice(start, end)
}

test('auto-confirm button label and scan count include the current pending total', () => {
  assert.equal(autoConfirmButtonLabel(28), 'AI 一键自动确认（待处理 28 题）')
  assert.equal(autoConfirmButtonLabel(1), 'AI 一键自动确认（待处理 1 题）')
  assert.equal(autoConfirmButtonLabel(0), 'AI 一键自动确认（待处理 0 题）')
  assert.equal(autoConfirmButtonLabel(null), 'AI 一键自动确认')
  assert.equal(autoConfirmButtonLabel(-3), 'AI 一键自动确认（待处理 0 题）')
})

test('auto-confirm only runs with a loaded, positive pending count', () => {
  assert.equal(autoConfirmReady(28, false), true)
  assert.equal(autoConfirmReady(1, false), true)
  assert.equal(autoConfirmReady(null, false), false)
  assert.equal(autoConfirmReady(null, true), false)
  assert.equal(autoConfirmReady(28, true), false)
  assert.equal(autoConfirmReady(0, false), false)
  assert.equal(autoConfirmReady(Number.NaN, false), false)
  assert.equal(autoConfirmReady(-1, false), false)
})

test('auto-confirm summary and warnings use the returned backend fields', () => {
  assert.equal(
    autoConfirmSummary({ confirmed: 14, adjudicated: 3, remaining: 11 }),
    '已自动确认 14 题，AI 裁决解决 3 题，仍待确认 11 题',
  )
  assert.equal(autoConfirmSummary({ confirmed: 0, adjudicated: 0, remaining: 0 }), '已自动确认 0 题，AI 裁决解决 0 题，仍待确认 0 题')
  assert.deepEqual(
    autoConfirmWarnings({ failed: 2, messages: ['冲突题复核额度已用完', '冲突题复核额度已用完', '  ', '部分题目保留待确认', '自动确认完成：扫描 28 道，确认 14 道，复核采纳 3 道，仍待确认 11 道。'] }),
    ['有 2 题处理失败，可稍后重试。', '冲突题复核额度已用完', '部分题目保留待确认'],
  )
  assert.deepEqual(autoConfirmWarnings({ failed: 0, messages: [] }), [])
  assert.deepEqual(autoConfirmWarnings({ failed: 1, messages: [] }), ['有 1 题处理失败，可稍后重试。'])
  assert.deepEqual(
    autoConfirmWarnings({ failed: 0, messages: ['自动确认完成：扫描 28 道，确认 14 道，复核采纳 3 道，仍待确认 11 道。'] }),
    [],
  )
})

test('no-progress results are explicitly called out and are not treated as a green success', () => {
  assert.equal(autoConfirmNoProgress({ confirmed: 0, adjudicated: 0, remaining: 14 }), true)
  assert.equal(autoConfirmNoProgress({ confirmed: 1, adjudicated: 0, remaining: 14 }), false)
  assert.equal(autoConfirmNoProgress({ confirmed: 0, adjudicated: 2, remaining: 14 }), false)
  assert.equal(autoConfirmNoProgress({ confirmed: 0, adjudicated: 0, remaining: 0 }), false)
})

test('auto-confirm result validation rejects broken responses', () => {
  const valid = {
    scanned: 28, confirmed: 14, adjudicated: 3, remaining: 11, failed: 0,
    confirmedIds: ['q1'], remainingIds: ['q2'], messages: [],
  }
  assert.equal(isAutoConfirmResult(valid), true)
  assert.equal(isAutoConfirmResult(null), false)
  assert.equal(isAutoConfirmResult({ ...valid, confirmed: '14' }), false)
  assert.equal(isAutoConfirmResult({ ...valid, confirmedIds: [1] }), false)
  assert.equal(isAutoConfirmResult({ ...valid, remainingIds: undefined }), false)
})

test('pending count entry is tab-scoped, filter-independent and hidden at zero', () => {
  const effect = sliceBetween('React.useEffect(() => {\n    const seq = ++pendingCountSeqRef.current', '  const loadGraph')
  assert.match(effect, /api\.listQuestions\(spaceId, \{ view: 'needs_review', limit: 1 \}\)/)
  assert.match(effect, /setPendingTotal\(Number\.isFinite\(result\.total\) \? result\.total : result\.items\.length\)/)
  assert.match(effect, /\[spaceId, refreshKey, wrongMode\]/)
  assert.match(bank, /const showAutoConfirmEntry = !wrongMode && bankTab === 'needs_review' && pendingTotal !== null && pendingTotal > 0/)
  assert.match(bank, /const autoConfirmWarningList = autoConfirmResult \? autoConfirmWarnings\(autoConfirmResult\) : \[\]/)
  assert.match(bank, /\{showAutoConfirmEntry \? \(/)
  assert.match(bank, /\{autoConfirmButtonLabel\(pendingTotal\)\}/)
  assert.match(bank, /disabled=\{!autoConfirmReady\(pendingTotal, pendingCountLoading\)\}/)
  assert.match(bank, /不受下方搜索、科目、题型筛选影响/)
  assert.match(bank, /待确认统计暂不可用：\{pendingCountError\}/)
  assert.match(bank, /onClick=\{\(\) => invalidate\(\)\}>重试<\/Button>/)
})

test('auto-confirm dialog explains both stages, conflict cost and the default-on checkbox', () => {
  assert.match(bank, /title="AI 一键自动确认"/)
  assert.match(bank, /只处理当前标签下全部待确认题，不受搜索、科目、题型筛选影响。/)
  assert.match(bank, /已通过 AI 双解校验的题/)
  assert.match(bank, /直接确认并转正，不再额外调用 AI，也不消耗每日 AI 额度/)
  assert.match(bank, /冲突题（AI 复核裁决）/)
  assert.match(bank, /AI 复核会消耗每日 AI 额度；只有高置信且通过校验才会写入答案并自动确认，其余继续保留待确认/)
  assert.match(bank, /const \[autoConfirmIncludeConflicts, setAutoConfirmIncludeConflicts\] = React\.useState\(true\)/)
  assert.match(bank, /<strong>同时 AI 复核冲突题<\/strong>/)
  assert.match(bank, /checked=\{autoConfirmIncludeConflicts\}/)
  assert.match(bank, /disabled=\{autoConfirmBusy\}/)
  assert.match(bank, /关闭后仅确认已校验题，冲突题保持原样且不调用 AI/)
  assert.match(bank, /当前标签下待确认：/)
  assert.match(bank, /执行可能需要一点时间，请勿重复点击；处理期间按钮与关闭操作会被禁用/)
  assert.match(bank, /setAutoConfirmIncludeConflicts\(true\)/)
})

test('auto-confirm submission uses includeConflicts, locks duplicate clicks and reports failures inline', () => {
  const start = bank.indexOf('const runAutoConfirm = async () => {')
  const end = bank.indexOf('const loadQuestionDeleteImpact', start)
  assert.ok(start >= 0 && end > start)
  const block = bank.slice(start, end)
  assert.match(block, /if \(autoConfirmLockRef\.current \|\| autoConfirmBusy \|\| !autoConfirmReady\(pendingTotal, pendingCountLoading\)\) return/)
  assert.match(block, /const includeConflicts = autoConfirmIncludeConflicts/)
  assert.match(block, /api\.autoConfirmQuestions\(requestSpaceId, includeConflicts\)/)
  assert.match(block, /autoConfirmLockRef\.current = true[\s\S]*?setAutoConfirmBusy\(true\)/)
  assert.match(block, /if \(!isAutoConfirmResult\(result\)\) throw new Error\('自动确认返回结果异常，请重试。'\)/)
  assert.match(block, /setAutoConfirmError\(message\)/)
  assert.match(block, /catch \(err: any\) \{[\s\S]*?setAutoConfirmError\(message\)[\s\S]*?invalidate\(\)/)
  assert.match(bank, /const openAutoConfirm = \(\) => \{[\s\S]*?!autoConfirmReady\(pendingTotal, pendingCountLoading\)/)
  assert.match(block, /if \(seq === autoConfirmSeqRef\.current && spaceIdRef\.current === requestSpaceId\)[\s\S]*?autoConfirmLockRef\.current = false[\s\S]*?setAutoConfirmBusy\(false\)/)
  assert.doesNotMatch(block, /setAutoConfirmOpen\(false\)/)
  const closeStart = bank.indexOf('const closeAutoConfirm = () => {')
  const closeEnd = bank.indexOf('const runAutoConfirm', closeStart)
  assert.ok(closeStart >= 0 && closeEnd > closeStart)
  assert.match(bank.slice(closeStart, closeEnd), /if \(autoConfirmBusy \|\| autoConfirmLockRef\.current\) return/)
  assert.match(bank, /loading=\{autoConfirmBusy\}[\s\S]*?disabled=\{autoConfirmBusy \|\| !autoConfirmReady\(pendingTotal, pendingCountLoading\)\}[\s\S]*?onClick=\{\(\) => void runAutoConfirm\(\)\}/)
  assert.match(bank, /\{autoConfirmError \? '重试自动确认' : \(autoConfirmIncludeConflicts \? '开始自动确认' : '仅确认已校验题'\)\}/)
  assert.match(bank, /onClose=\{closeAutoConfirm\}/)
  assert.match(bank, /<Button variant="secondary" onClick=\{closeAutoConfirm\} disabled=\{autoConfirmBusy\}>取消<\/Button>/)
})

test('auto-confirm success enables result panel, summary toast, warnings and refresh', () => {
  const start = bank.indexOf('const runAutoConfirm = async () => {')
  const end = bank.indexOf('const loadQuestionDeleteImpact', start)
  const block = bank.slice(start, end)
  assert.match(block, /setAutoConfirmResult\(result\)/)
  assert.match(block, /const summary = autoConfirmSummary\(result\)/)
  assert.match(block, /const warnings = autoConfirmWarnings\(result\)/)
  assert.match(block, /const noProgress = autoConfirmNoProgress\(result\)/)
  assert.match(block, /toast\(summary, warnings\.length > 0 \|\| noProgress \? 'info' : 'success'\)/)
  assert.match(block, /toast\(`自动确认警告：\$\{warnings\.slice\(0, 2\)\.join\('；'\)\}\$\{more\}`, 'error'\)/)
  assert.match(block, /invalidate\(\)/)
  assert.match(block, /api\.getQuestion\(requestSpaceId, detailId\)/)
  assert.match(block, /setDetail\(prev => prev && prev\.id === fresh\.id \? fresh : prev\)/)
  assert.match(bank, /autoConfirmWarningList\.length > 0 \? \(/)
  assert.match(bank, /className="dsl-bank-auto-warnings"/)
  assert.match(bank, /正在刷新当前标签下的待确认列表与计数；仍待确认的题目可逐个打开查看。/)
  assert.match(bank, /\{autoConfirmNoProgressResult \? '本次未自动确认题目；' : ''\}\{autoConfirmSummary\(autoConfirmResult\)\}/)
  assert.match(bank, /tone=\{autoConfirmWarningList\.length > 0 \? 'warn' : autoConfirmNoProgressResult \? 'info' : 'success'\}/)
  assert.match(bank, /icon=\{autoConfirmWarningList\.length > 0 \? 'alert' : autoConfirmNoProgressResult \? 'info' : 'check'\}/)
  assert.match(bank, /\{autoConfirmError \? <InlineNotice tone="error" icon="alert">\{autoConfirmError\}<\/InlineNotice> : null\}/)
})

test('new answerSource is shown as AI review confirmation, not as an original-source or conflict error', () => {
  assert.match(bank, /question\.answerSource === 'ai_adjudicated' \? <Badge tone="success" icon="sparkles" title="AI 复核裁决高置信确认，可人工编辑">AI 复核确认<\/Badge> : null/)
  assert.equal((bank.match(/"AI 复核裁决高置信确认，可人工编辑"/g) || []).length, 2)
  assert.match(importPage, /source === 'ai_adjudicated'\) return \{ label: 'AI 复核确认', tone: 'success', icon: 'sparkles'/)
  assert.match(bank, /questionOrigin\(question: Pick<Question, 'aiGenerated' \| 'source'>\)/)
  assert.match(bank, /const isConflict = question\.answerSource === 'ai_conflict'/)
  assert.match(bank, /api\.adoptConflictAnswer\(spaceId, question\.id, candidate\)/)
  assert.match(bank, /api\.autoConfirmQuestions/)
})

test('auto-confirm CSS and markup keep the entry/dialog readable and responsive', () => {
  assert.match(bankCss, /\.dsl-bank-auto-entry \{[^}]*display: flex[^}]*flex-wrap: wrap/)
  assert.match(bankCss, /\.dsl-bank-auto-entry-copy \{[^}]*overflow-wrap: anywhere/)
  assert.match(bankCss, /\.dsl-bank-auto-option \{[^}]*align-items: flex-start/)
  assert.match(bankCss, /\.dsl-bank-auto-warnings \{[^}]*overflow-wrap: anywhere/)
  assert.match(bankCss, /@media \(max-width: 640px\)[\s\S]*?\.dsl-bank-auto-entry \{ align-items: flex-start; \}/)
  assert.match(bank, /aria-labelledby="dsl-bank-auto-entry-title"/)
  assert.match(bank, /role="alert"/)
  assert.doesNotMatch(bank, /dangerouslySetInnerHTML/)
})
