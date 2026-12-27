import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientDir = path.join(here, '..', 'src', 'client')
const pagesDir = path.join(clientDir, 'pages')
const modalSource = fs.readFileSync(path.join(clientDir, 'ExplanationModal.tsx'), 'utf8')
const explanationCss = fs.readFileSync(path.join(clientDir, 'explanation.css'), 'utf8')
const quizSource = fs.readFileSync(path.join(pagesDir, 'Quiz.tsx'), 'utf8')
const bankSource = fs.readFileSync(path.join(pagesDir, 'Bank.tsx'), 'utf8')
const importSource = fs.readFileSync(path.join(pagesDir, 'Import.tsx'), 'utf8')
const quizCss = fs.readFileSync(path.join(pagesDir, 'quiz.css'), 'utf8')
const bankCss = fs.readFileSync(path.join(pagesDir, 'bank.css'), 'utf8')
const importCss = fs.readFileSync(path.join(pagesDir, 'import.css'), 'utf8')

const helperStart = modalSource.indexOf('// EXPLANATION_HELPERS_START')
const helperEnd = modalSource.indexOf('// EXPLANATION_HELPERS_END')
assert.ok(helperStart >= 0 && helperEnd > helperStart, 'explanation helper markers exist')
const helperSource = `${modalSource.slice(helperStart, helperEnd)}
export {
  explanationTypeLabel, classifyExplanationError, explanationAnswerWarnings,
  explanationStepNumber, explanationNeedsGeneration,
}
`
const helperJs = ts.transpileModule(helperSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
const helperExports = {}
new Function('exports', 'module', helperJs)(helperExports, { exports: helperExports })
const {
  explanationTargetKey, explanationTypeLabel, classifyExplanationError, explanationAnswerWarnings,
  explanationStepNumber, explanationNeedsGeneration,
} = helperExports

function slice(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start + startMarker.length)
  assert.ok(start >= 0 && end > start, `expected ${startMarker} before ${endMarker}`)
  return source.slice(start, end)
}

test('explanation targets and type labels are explicit and stable', () => {
  assert.equal(explanationTargetKey({ kind: 'question', id: 'q-1' }), 'question:q-1')
  assert.equal(explanationTargetKey({ kind: 'quiz_item', id: 'qi-1' }), 'quiz_item:qi-1')
  assert.equal(
    explanationTargetKey({ kind: 'import_question', batchId: 'batch-1', key: 'key-1' }),
    'import_question:batch-1:key-1',
  )
  assert.equal(explanationTypeLabel('single'), '单选题')
  assert.equal(explanationTypeLabel('multiple'), '多选题')
  assert.equal(explanationTypeLabel('essay'), '论述题')
  assert.equal(explanationTypeLabel(undefined), '未标注题型')
})

test('explanation error classifier distinguishes budget, unavailable, timeout, truncation and format failures', () => {
  const cases = [
    [{ code: 'AI_BUDGET_EXCEEDED', message: '今天的 AI 后台任务已达上限。' }, 'budget'],
    [{ code: 'AI_DISABLED', message: '每日上限为 0。' }, 'budget'],
    [{ code: 'AI_UNAVAILABLE', message: '当前 DSH 没有可用的模型服务。' }, 'unavailable'],
    [{ code: 'AI_NO_MODEL', message: '当前没有可用的默认模型，先在 DSH 里选择模型。' }, 'unavailable'],
    [{ code: 'AI_TIMEOUT', message: 'AI 后台任务超过 90 秒仍未完成。' }, 'timeout'],
    [{ code: 'AI_OUTPUT_TRUNCATED', message: '模型输出被截断。' }, 'truncated'],
    [{ code: 'AI_FAILED', message: '模型没有返回可解析的 JSON。' }, 'format'],
    [{ code: 'AI_FAILED', message: 'formulas 必须是数组。' }, 'format'],
    [{ code: 'EXPLANATION_FORMAT', message: '详细解析结构无效。' }, 'format'],
    [{ rpcError: { code: 'AI_TIMEOUT', message: '请求超时' } }, 'timeout'],
    [{}, 'failed'],
  ]
  for (const [error, category] of cases) {
    const info = classifyExplanationError(error)
    assert.equal(info.category, category, `${JSON.stringify(error)} => ${category}`)
    assert.ok(info.title.trim())
    assert.ok(info.message.trim())
  }
  assert.match(classifyExplanationError({ code: 'AI_BUDGET_EXCEEDED', message: '旧任务错误' }).title, /服务受限/)
  assert.doesNotMatch(classifyExplanationError({ code: 'AI_BUDGET_EXCEEDED', message: '旧任务错误' }).title, /额度|预算/)
  assert.match(classifyExplanationError({ code: 'AI_OUTPUT_TRUNCATED', message: '' }).title, /截断/)
})

test('top warnings cover contradictory/incomplete/incomparable references, unsolvable and limitation', () => {
  const contradiction = explanationAnswerWarnings({
    answerCheck: { status: 'contradicts', note: '独立核对发现不同。' }, solvable: true, limitation: '',
  })
  assert.equal(contradiction[0].tone, 'error')
  assert.match(contradiction[0].text, /独立推导与参考答案不一致，参考答案可能有问题，未改写标准答案/)
  assert.match(contradiction[0].text, /独立核对发现不同/)
  for (const status of ['reference_incomplete', 'not_comparable']) {
    const warnings = explanationAnswerWarnings({ answerCheck: { status, note: '说明' }, solvable: true, limitation: '' })
    assert.equal(warnings.length, 1)
    assert.equal(warnings[0].tone, 'warn')
    assert.match(warnings[0].text, /未改写标准答案/)
  }
  const limited = explanationAnswerWarnings({
    answerCheck: { status: 'agrees', note: '' }, solvable: false, limitation: '只依据给定条件。',
  })
  assert.ok(limited.some(item => /条件不足以确定唯一答案/.test(item.text)))
  assert.ok(limited.some(item => /解析限制：只依据给定条件/.test(item.text)))
  assert.deepEqual(explanationAnswerWarnings({ answerCheck: { status: 'agrees', note: '' }, solvable: true }), [])
})

test('step numbers and missing-generation decisions are normalized', () => {
  assert.equal(explanationStepNumber(3, 9), 3)
  assert.equal(explanationStepNumber('2', 9), 2)
  assert.equal(explanationStepNumber(0, 4), 4)
  assert.equal(explanationStepNumber('bad', 4), 4)
  assert.equal(explanationNeedsGeneration({ state: 'missing' }), true)
  assert.equal(explanationNeedsGeneration({ state: 'ready' }), false)
  assert.equal(explanationNeedsGeneration({ state: 'needs_review' }), false)
})

test('modal initial flow is get -> generate only when missing, with no eager generation', () => {
  const load = slice(modalSource, 'const loadInitial = async', 'React.useEffect(() => {')
  assert.match(load, /await api\.getExplanation\(requestSpaceId, target\)/)
  assert.match(load, /if \(explanationNeedsGeneration\(initial\)\) \{[\s\S]*?await api\.generateExplanation\(requestSpaceId, target, false\)/)
  assert.equal((load.match(/api\.generateExplanation/g) || []).length, 1)
  assert.match(modalSource, /const startedKeyRef = React\.useRef/)
  assert.match(modalSource, /if \(startedKeyRef\.current !== key\)/)
  assert.match(modalSource, /const generateDoc = async \(force: boolean\) => \{[\s\S]*?if \(busyRef\.current\) return/)
  assert.match(modalSource, /api\.generateExplanation\(requestSpaceId, target, force\)/)
  assert.doesNotMatch(modalSource, /AbortController|\.abort\(/)
  assert.match(modalSource, /return \(\) => \{ mountedRef\.current = false \}/)
  assert.match(modalSource, /const isCurrent = \(seq: number, requestSpaceId: string\) => \(/)
  assert.match(modalSource, /const isCurrent = \(seq: number, requestSpaceId: string\) => \([\s\S]*?mountedRef\.current && isCurrentRequest\(seq, requestSpaceId\)/)
})

test('late generation success notifies the parent after unmount without touching modal state', () => {
  assert.match(modalSource, /const onGeneratedRef = React\.useRef\(onGenerated\)[\s\S]*?onGeneratedRef\.current = onGenerated/)
  assert.match(modalSource, /const isCurrentRequest = \(seq: number, requestSpaceId: string\) => \(/)
  assert.match(modalSource, /seq === requestSeqRef\.current && spaceIdRef\.current === requestSpaceId/)
  const notify = slice(modalSource, 'const notifyGenerated = (generated: ExplanationResult) => {', 'const loadInitial = async')
  assert.match(notify, /onGeneratedRef\.current\?\.\(generated\)/)
  assert.doesNotMatch(notify, /setResult|setDoc|setError|setBusy/)
  const load = slice(modalSource, 'const loadInitial = async', 'React.useEffect(() => {')
  assert.match(
    load,
    /await api\.generateExplanation\(requestSpaceId, target, false\)[\s\S]*?if \(!isCurrentRequest\(seq, requestSpaceId\)\) return[\s\S]*?if \(mountedRef\.current\) \{[\s\S]*?setResult\(generated\)[\s\S]*?setDoc\(generated\.doc\)[\s\S]*?\}[\s\S]*?notifyGenerated\(generated\)/,
  )
  const generate = slice(modalSource, 'const generateDoc = async', 'const retry = () => {')
  assert.match(
    generate,
    /await api\.generateExplanation\(requestSpaceId, target, force\)[\s\S]*?if \(!isCurrentRequest\(seq, requestSpaceId\)\) return[\s\S]*?if \(mountedRef\.current\) \{[\s\S]*?setResult\(generated\)[\s\S]*?setDoc\(generated\.doc\)[\s\S]*?\}[\s\S]*?notifyGenerated\(generated\)/,
  )
  const catchBlock = slice(generate, '} catch (err) {', '} finally {')
  assert.match(catchBlock, /if \(!isCurrent\(seq, requestSpaceId\)\) return/)
  assert.doesNotMatch(catchBlock, /notifyGenerated/)
  assert.match(generate, /finally \{[\s\S]*?if \(isCurrent\(seq, requestSpaceId\)\) \{[\s\S]*?setBusy\(false\)/)
})

test('modal shows loading, categorised errors, retry and top structured warnings', () => {
  assert.match(modalSource, /<Modal[\s\S]*?open[\s\S]*?title="详细解析"[\s\S]*?size="xl"/)
  assert.match(modalSource, /aria-busy=\{busy \|\| undefined\}/)
  assert.match(modalSource, /role="status" aria-live="polite"/)
  assert.match(modalSource, /正在逐步拆解…/)
  assert.match(modalSource, /className="dsl-explain-error" role="alert"/)
  assert.match(modalSource, /error\.info\.title/)
  assert.match(modalSource, /onClick=\{retry\}/)
  assert.match(modalSource, /重新生成失败，以下仍是上一版/)
  assert.match(modalSource, /className="dsl-explain-alerts" role="alert"/)
  assert.match(modalSource, /explanationAnswerWarnings\(doc\)/)
  const view = slice(modalSource, 'function ExplanationDocView', 'export interface ExplanationModalProps')
  assert.ok(view.indexOf('explanationAnswerWarnings') < view.indexOf('要做什么'))
  assert.match(view, /role="alert"/)
  assert.match(view, /className="dsl-explain-prose"/)
  assert.match(view, /MathText/)
})

test('structured document uses ordered steps, formula cards, final answer, verification, mistakes and knowledge chips', () => {
  const view = slice(modalSource, 'function ExplanationDocView', 'export interface ExplanationModalProps')
  assert.match(view, /<ol className="dsl-explain-steps">/)
  assert.match(view, /<li key=\{[\s\S]*?className="dsl-explain-step"/)
  assert.match(view, /第 \{number\} 步/)
  assert.match(view, /title=\{summary \|\| undefined\}/)
  assert.match(view, /className="dsl-explain-formula"/)
  assert.match(view, /className="dsl-explain-why"/)
  assert.match(view, /<MathText text=\{title\}/)
  assert.match(view, /<MathText text=\{what\}/)
  assert.match(view, /<MathText text=\{why\}/)
  assert.match(view, /<MathText text=\{result\}/)
  assert.match(view, /<MathText text=\{check\}/)
  assert.match(view, /<MathText text=\{finalText\}/)
  assert.match(view, /<MathText text=\{method\}/)
  assert.match(view, /<MathText text=\{mistake\}/)
  assert.match(view, /<MathText text=\{fix\}/)
  assert.ok(view.indexOf('推导步骤') < view.indexOf('最终答案'))
  assert.ok(view.indexOf('最终答案') < view.indexOf('验算'))
  assert.ok(view.indexOf('验算') < view.indexOf('常见错误'))
  assert.ok(view.indexOf('常见错误') < view.indexOf('涉及知识点'))
  assert.match(view, /explanationList<ExplanationFormula>/)
  assert.match(view, /explanationList<ExplanationStep>/)
  assert.match(view, /explanationList<ExplanationKnowledgePoint>/)
  assert.doesNotMatch(view, /JSON\.stringify/)
})

test('regenerate requires a second confirmation, passes force, and keeps old content on failure', () => {
  assert.match(modalSource, /const \[confirmRegenerate, setConfirmRegenerate\] = React\.useState\(false\)/)
  assert.match(modalSource, /setConfirmRegenerate\(true\)/)
  assert.match(modalSource, /重新生成会再次调用 AI（产生花费），当前解析将被替换。确定继续？/)
  assert.match(modalSource, /id=\{confirmButtonId\}[\s\S]*?data-autofocus[\s\S]*?>\s*确认重新生成\s*<\/Button>/)
  assert.match(modalSource, /onClick=\{regenerate\}/)
  assert.match(modalSource, /const regenerate = \(\) => \{[\s\S]*?void generateDoc\(true\)/)
  assert.match(modalSource, /const generateDoc = async \(force: boolean\) =>[\s\S]*?api\.generateExplanation\(requestSpaceId, target, force\)/)
  assert.match(modalSource, /setError\(\{ info: classifyExplanationError\(err\), retryMode: force \? 'regenerate' : 'reload' \}\)/)
  const retry = slice(modalSource, 'const retry = () => {', 'const regenerate = () => {')
  assert.match(retry, /if \(error\?\.retryMode === 'regenerate'\) \{[\s\S]*?setConfirmRegenerate\(true\)[\s\S]*?return/)
  assert.doesNotMatch(retry, /generateDoc\(true\)/, 'retrying a failed force generation must not bypass the quota confirmation')
  assert.match(modalSource, /\{hasDocument \? \([\s\S]*?重新生成/)
})

test('focus returns to the opener when it is still connected, and closing never aborts the request', () => {
  assert.match(modalSource, /document\.activeElement instanceof HTMLElement/)
  assert.match(modalSource, /if \(opener && opener\.isConnected\)/)
  assert.match(modalSource, /opener\.focus\(\{ preventScroll: true \}\)/)
  const focusEffect = slice(modalSource, 'React.useEffect(() => {\n    if (confirmRegenerate) {', 'const restartReload = () => {')
  assert.match(focusEffect, /document\.getElementById\(confirmButtonId\)[\s\S]*?button\.focus\(\{ preventScroll: true \}\)/)
  assert.match(focusEffect, /document\.getElementById\(regenerateButtonId\)/)
  assert.match(modalSource, /<Button variant="secondary" onClick=\{onClose\}>关闭<\/Button>/)
  assert.match(modalSource, /onClose=\{onClose\}/)
})

test('Quiz result rows place the explanation button beside, not inside, the accordion button', () => {
  const row = slice(quizSource, 'function ReviewResultRow', 'function feedbackTitle')
  const headerClose = row.indexOf('</button>')
  const explainButton = row.indexOf('dsl-quiz-explain-btn')
  const firstBody = row.indexOf('{open && (')
  assert.ok(headerClose >= 0 && explainButton > headerClose && explainButton < firstBody, 'explain button is a sibling of the header button')
  assert.match(row, /aria-label=\{`查看第 \$\{index \+ 1\} 题详细解析`\}/)
  assert.match(row, /setExplainOpen\(true\)/)
  assert.match(row, /target=\{\{ kind: 'quiz_item', id: item\.itemId \}\}/)
  assert.match(row, /<ExplanationModal/)
  const review = slice(quizSource, 'function ReviewView', 'function ReviewResultRow')
  assert.match(review, /const refreshAfterExplanation = React\.useCallback/)
  assert.match(review, /refreshSeq !== explanationRefreshSeqRef\.current/)
  assert.match(review, /latestQuizRef\.current !== requestQuiz/)
  assert.match(review, /onExplanationGenerated=\{refreshAfterExplanation\}/)
  assert.match(quizCss, /\.dsl-quiz-result-head-row \{ display: flex;/)
  assert.match(quizCss, /\.dsl-quiz-result-head-row > \.dsl-quiz-explain-btn/)
})

test('Bank detail opens the explanation at page level, closes the drawer first and restores it on close', () => {
  assert.match(bankSource, /const openQuestionExplanation = \(question: Question\) => \{[\s\S]*?setDetail\(null\)[\s\S]*?kind: 'question', id: question\.id/)
  assert.match(bankSource, /const closeQuestionExplanation = \(\) => \{[\s\S]*?setExplanationRequest\(null\)[\s\S]*?setDetail\(resume\)/)
  assert.match(bankSource, /const closeQuestionExplanation = \(\) => \{[\s\S]*?reloadDetailQuestion\(resume\.id\)/)
  assert.match(bankSource, /<ExplanationModal[\s\S]*?target=\{explanationRequest\.target\}/)
  assert.match(bankSource, /onExplain=\{openQuestionExplanation\}/)
  assert.match(bankSource, /onGenerated=\{handleQuestionExplanationGenerated\}/)
  const detail = slice(bankSource, 'function QuestionDetailDrawer', 'function QuestionDeleteModal')
  assert.match(detail, /className="dsl-bank-detail-subheading-row"/)
  assert.match(detail, /onClick=\{\(\) => onExplain\(question\)\}[\s\S]*?>\s*查看详细解析\s*<\/Button>/)
  assert.match(bankSource, /const \[explanationRequest, setExplanationRequest\] = React\.useState/)
})

test('late explanation completion in Bank refreshes only the still-current page/space and current question detail', () => {
  const reload = slice(bankSource, 'const reloadDetailQuestion = (questionId: string) => {', 'const openQuestionExplanation = (question: Question) => {')
  assert.match(reload, /api\.getQuestion\(requestSpaceId, questionId\)/)
  assert.match(reload, /!bankMountedRef\.current \|\| spaceIdRef\.current !== requestSpaceId \|\| seq !== detailRefreshSeqRef\.current/)
  assert.match(reload, /setDetail\(prev => prev && prev\.id === fresh\.id \? fresh : prev\)/)
  const handler = slice(bankSource, 'const handleQuestionExplanationGenerated = () => {', 'const loadQuestionDeleteImpact = React\.useCallback')
  assert.match(handler, /if \(!bankMountedRef\.current \|\| explanationSpaceIdRef\.current !== spaceIdRef\.current\) return/)
  assert.match(handler, /invalidate\(\)/)
  assert.match(handler, /loadGraph\(\)/)
  assert.match(handler, /detailRef\.current\?\.id === questionId/)
  assert.match(handler, /reloadDetailQuestion\(questionId\)/)
  assert.match(bankSource, /const bankMountedRef = React\.useRef\(true\)[\s\S]*?return \(\) => \{ bankMountedRef\.current = false \}/)
  assert.match(bankSource, /const detailRefreshSeqRef = React\.useRef\(0\)/)
  assert.match(bankSource, /detailRef\.current = detail/)
})

test('Import preview exposes the button outside its label, sends the import target and restores the preview after closing', () => {
  const pick = slice(importSource, 'function QuestionPick', 'function NodePick')
  assert.match(pick, /<div className=\{cx\('dsl-import-pick', 'dsl-import-pick--with-action'/)
  assert.match(pick, /<input[\s\S]*?id=\{inputId\}[\s\S]*?aria-label=\{`选择题目 \$\{question\.key\}`\}/)
  assert.match(pick, /<label htmlFor=\{inputId\} className="dsl-import-pick-body">/)
  assert.ok(pick.indexOf('</label>') < pick.indexOf('dsl-import-pick-actions'))
  assert.match(pick, /<ExplanationModal|onClick=\{onExplain\}/)
  assert.match(pick, /<Button[\s\S]*?onClick=\{onExplain\}[\s\S]*?>\s*查看详细解析\s*<\/Button>/)
  assert.match(importSource, /kind: 'import_question', batchId: preview\.batchId, key: question\.key/)
  assert.match(importSource, /const explainPreviewQuestion = \(question: ImportProposalQuestion\) => \{[\s\S]*?setPreviewOpen\(false\)/)
  assert.match(importSource, /const closePreviewExplanation = \(\) => \{[\s\S]*?setPreviewOpen\(true\)/)
  assert.match(importSource, /<ExplanationModal[\s\S]*?target=\{explanationRequest\.target\}/)
  assert.match(importSource, /onExplainQuestion=\{explainPreviewQuestion\}/)
  assert.match(importCss, /\.dsl-import-pick-actions \{ display: flex;/)
  assert.match(importCss, /\.dsl-import-pick--with-action \{ flex-wrap: wrap; cursor: default; \}/)
})

test('explanation layout supports modal scrolling, long formulas and narrow screens without horizontal overflow', () => {
  assert.match(explanationCss, /\.dsl-explain \{[^}]*min-width: 0;[^}]*overflow-x: hidden;/)
  assert.match(explanationCss, /\.dsl-explain-prose \{[^}]*overflow-wrap: anywhere;[^}]*overflow-x: auto;/)
  assert.match(explanationCss, /\.dsl-explain-math-item \{[^}]*overflow-x: auto;/)
  assert.match(explanationCss, /@media \(max-width: 640px\)/)
  assert.match(explanationCss, /\.dsl-explain-confirm-copy \{[^}]*flex: 1 1 100%;/)
})
