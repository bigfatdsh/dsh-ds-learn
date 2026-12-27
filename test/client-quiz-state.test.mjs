import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const here = path.dirname(fileURLToPath(import.meta.url))
const quizPath = path.join(here, '..', 'src', 'client', 'pages', 'Quiz.tsx')
const source = fs.readFileSync(quizPath, 'utf8')

function loadQuizHelpers() {
  const boundary = source.indexOf('function useNow(')
  assert.ok(boundary > 0, 'Quiz pure helper boundary exists')
  const prefix = source.slice(0, boundary).replace(/^import[\s\S]*?from\s+['"][^'"]+['"]\s*;?$/gm, '')
  const js = ts.transpileModule(prefix, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText
  return new Function(`${js}\nreturn { makeDefaultForm, applyPrefill, emptyTypeCounts, readTypeCounts, resolveIncludeAiVariants, includeVariantsHint, quizOriginMeta, resultStatus, resultStatusMeta, normalizeQuizDraftMeta, mergeQuizDraftMeta, composeQuizDraftMeta, autoSubmitRetryPlan, canRegradeResult, parseRegradeScore, parseRegradeErrorTags, clearStaleRegradeAnalysis, hasPendingUploads };`)()
}

const helpers = loadQuizHelpers()
const settings = (overrides = {}) => ({
  defaultQuestionCount: 7,
  defaultTimeLimitSec: 600,
  autoVariants: true,
  ...overrides,
})

test('default quiz form uses total-only count instead of inventing five type quotas', () => {
  const form = helpers.makeDefaultForm({ id: 'space-1' }, settings(), true)
  assert.equal(form.countMode, 'any')
  assert.equal(form.totalCount, '7')
  assert.deepEqual(form.typeCounts, helpers.emptyTypeCounts())
  assert.equal(Object.values(form.typeCounts).every(value => value === ''), true)
  assert.equal(form.questionOrigin, 'mixed')
  assert.equal(form.includeAiVariants, true)
  assert.deepEqual(form.knowledgeNodeIds, [])
})

test('count-only prefill keeps one total and clears fabricated type quotas', () => {
  const previous = helpers.applyPrefill(
    helpers.makeDefaultForm({ id: 'space-1' }, settings(), true),
    { typeCounts: { single: 3 }, count: 3 },
    true,
    true,
  )
  assert.equal(previous.countMode, 'byType')
  const form = helpers.applyPrefill(previous, {
    count: 12,
    subject: '数学',
    difficulty: 'hard',
    mode: 'smart',
    wrongFirst: false,
    includeAiVariants: true,
    questionOrigin: 'ai',
    knowledgeNodeIds: ['node-1', 'node-2'],
    tag: '力学',
    label: '节点练习',
    timeLimitSec: 900,
  }, true, true)
  assert.equal(form.countMode, 'any')
  assert.equal(form.totalCount, '12')
  assert.deepEqual(form.typeCounts, helpers.emptyTypeCounts())
  assert.equal(form.subject, '数学')
  assert.equal(form.difficulty, 'hard')
  assert.equal(form.mode, 'smart')
  assert.equal(form.wrongFirst, false)
  assert.equal(form.timeText, '15')
  assert.equal(form.includeAiVariants, true)
  assert.equal(form.questionOrigin, 'ai')
  assert.deepEqual(form.knowledgeNodeIds, ['node-1', 'node-2'])
  assert.equal(form.tag, '力学')
  assert.equal(form.label, '节点练习')
})

test('knowledgeNodeIds prefill is preserved and stale node scope is dropped on a fresh prefill', () => {
  const previous = helpers.makeDefaultForm({ id: 'space-1' }, settings(), true)
  const graph = helpers.applyPrefill(previous, {
    knowledgeNodeIds: ['node-1', ' node-2 ', 'node-1', ''],
    count: 6,
    mode: 'basic',
  }, true, true)
  assert.deepEqual(graph.knowledgeNodeIds, ['node-1', 'node-2'])
  const fresh = helpers.applyPrefill(graph, { count: 4, mode: 'smart' }, true, true)
  assert.deepEqual(fresh.knowledgeNodeIds, [])
  assert.equal(fresh.totalCount, '4')
})

test('explicit typeCounts switches to per-type quotas and basic mode clears subjective quotas', () => {
  const previous = helpers.makeDefaultForm({ id: 'space-1' }, settings(), true)
  const typed = helpers.applyPrefill(previous, {
    count: 3,
    typeCounts: { single: 2, fill: 1 },
    mode: 'smart',
  }, true, true)
  assert.equal(typed.countMode, 'byType')
  assert.equal(typed.typeCounts.single, '2')
  assert.equal(typed.typeCounts.fill, '1')
  assert.equal(typed.typeCounts.multiple, '')
  assert.equal(typed.totalCount, '3')
  const parsed = helpers.readTypeCounts(typed.typeCounts)
  assert.equal(parsed.total, 3)
  assert.equal(parsed.error, null)

  const basic = helpers.applyPrefill(previous, {
    typeCounts: { single: 2, calculation: 1 },
    mode: 'basic',
  }, true, true)
  assert.equal(basic.typeCounts.single, '2')
  assert.equal(basic.typeCounts.calculation, '')
  assert.equal(helpers.readTypeCounts(basic.typeCounts).total, 2)
})

test('question origin original disables AI variants while ai/mixed can use them', () => {
  const available = { aiAvailable: true, autoVariants: true }
  assert.equal(helpers.resolveIncludeAiVariants('original', available.aiAvailable, available.autoVariants, true), false)
  assert.equal(helpers.resolveIncludeAiVariants('ai', available.aiAvailable, available.autoVariants, true), true)
  assert.equal(helpers.resolveIncludeAiVariants('mixed', available.aiAvailable, available.autoVariants, true), true)
  assert.match(helpers.includeVariantsHint('original', true, true), /仅原题不会生成 AI 补题/)

  const previous = helpers.makeDefaultForm({ id: 'space-1' }, settings(), true)
  const original = helpers.applyPrefill(previous, {
    count: 5,
    questionOrigin: 'original',
    includeAiVariants: true,
  }, true, true)
  assert.equal(original.questionOrigin, 'original')
  assert.equal(original.includeAiVariants, false)
})

test('autoVariants=false disables the variants checkbox state and explains the global switch', () => {
  const defaults = helpers.makeDefaultForm({ id: 'space-1' }, settings({ autoVariants: false }), true)
  assert.equal(defaults.includeAiVariants, false)
  const prefilled = helpers.applyPrefill(defaults, {
    count: 5,
    questionOrigin: 'mixed',
    includeAiVariants: true,
  }, true, false)
  assert.equal(prefilled.includeAiVariants, false)
  assert.equal(helpers.resolveIncludeAiVariants('mixed', true, false, true), false)
  assert.match(helpers.includeVariantsHint('mixed', true, false), /设置中已关闭自动生成变式/)
  assert.equal(helpers.resolveIncludeAiVariants('mixed', true, true, true), true)
})

test('question origin metadata labels source scope for setup, history and reports', () => {
  assert.equal(helpers.quizOriginMeta(undefined).label, '混合')
  assert.equal(helpers.quizOriginMeta('original').label, '原题')
  assert.equal(helpers.quizOriginMeta('original').tone, 'neutral')
  assert.equal(helpers.quizOriginMeta('ai').label, 'AI 生成')
  assert.equal(helpers.quizOriginMeta('ai').tone, 'ai')
  assert.equal(helpers.quizOriginMeta('mixed').label, '混合')
})

test('unanswered results are a distinct neutral status, not pending grading', () => {
  const unanswered = { itemId: 'qi_unanswered', gradedBy: 'unanswered', correct: false, score: 0 }
  assert.equal(helpers.resultStatus(unanswered), 'unanswered')
  const meta = helpers.resultStatusMeta('unanswered')
  assert.equal(meta.label, '未作答')
  assert.equal(meta.tone, 'neutral')
  assert.notEqual(meta.label, '待批改')
  assert.equal(helpers.resultStatus({ itemId: 'qi_pending', gradedBy: 'pending', correct: false, score: 0 }), 'pending')
  assert.equal(helpers.resultStatus({ itemId: 'qi_correct', gradedBy: 'code', correct: true, score: 1 }), 'correct')
  assert.equal(helpers.resultStatus({ itemId: 'qi_wrong', gradedBy: 'code', correct: false, score: 0 }), 'wrong')
})

test('start payload passes origin and node scope, and sends typeCounts only in by-type mode', () => {
  assert.match(source, /questionOrigin:\s*form\.questionOrigin/)
  assert.match(source, /const submittedTypeCounts = byTypeMode/)
  assert.match(source, /\.\.\.\(submittedTypeCounts \? \{ typeCounts: submittedTypeCounts \} : \{\}\)/)
  assert.match(source, /\.\.\.\(form\.knowledgeNodeIds\.length > 0 \? \{ knowledgeNodeIds: \[\.\.\.form\.knowledgeNodeIds\] \} : \{\}\)/)
  assert.match(source, /function setQuestionOrigin\(origin: QuestionOrigin\)/)
  assert.match(source, /includeAiVariants: origin === 'original' \? false : previous\.includeAiVariants/)
  assert.match(source, /includeAiVariants: form\.mode === 'smart' \|\| form\.questionOrigin === 'original' \? effectiveIncludeVariants : undefined/)
  assert.match(source, /disabled=\{includeVariantsBlocked \|\| creating\}/)
  assert.match(source, /questionOrigin: form\.questionOrigin/)
})

test('history cards, setup summary and report show the origin scope; unanswered feedback is suppressed', () => {
  assert.match(source, /<div className="dsl-quiz-summary-row"><span>来源<\/span><strong>\{originMeta\.label\}<\/strong><\/div>/)
  assert.match(source, /const originMeta = quizOriginMeta\(item\.config\.questionOrigin\)/)
  assert.match(source, /<Badge tone=\{originMeta\.tone\}>\{originMeta\.label\}<\/Badge>/)
  assert.match(source, /const unansweredCount = Math\.max\(/)
  assert.match(source, /report\.unansweredCount \?\? results\.filter\(item => item\.gradedBy === 'unanswered'\)\.length/)
  assert.match(source, /const gradedCount = Math\.max\(0, report\.total - pendingCount - unansweredCount\)/)
  assert.match(source, /\{unansweredCount > 0 && <span className="is-unanswered">未作答 \{unansweredCount\} 题<\/span>\}/)
  assert.match(source, /status !== 'pending' && status !== 'unanswered' && item\.feedback/)
  assert.match(source, /if \(item\.gradedBy === 'unanswered'\) return 'unanswered'/)
})

test('draft metadata helpers clone, compose and let newer confidence override older values', () => {
  const stored = helpers.normalizeQuizDraftMeta({
    confidence: { q1: 'sure' },
    hintsUsed: { q1: 2 },
    durationMs: { q1: 1200 },
  })
  assert.deepEqual(stored, {
    confidence: { q1: 'sure' },
    hintsUsed: { q1: 2 },
    durationMs: { q1: 1200 },
  })
  assert.notEqual(stored.confidence, undefined)
  const merged = helpers.mergeQuizDraftMeta(
    { confidence: { q1: 'sure', q2: 'guess' }, hintsUsed: { q1: 1 }, durationMs: { q1: 100 } },
    { confidence: { q1: 'unsure', q3: 'sure' }, hintsUsed: { q2: 3 }, durationMs: { q2: 500 } },
  )
  assert.deepEqual(merged, {
    confidence: { q1: 'unsure', q2: 'guess', q3: 'sure' },
    hintsUsed: { q1: 1, q2: 3 },
    durationMs: { q1: 100, q2: 500 },
  })
  const confidence = { q1: 'sure' }
  const hintsUsed = { q1: 1 }
  const durationMs = { q1: 800 }
  const composed = helpers.composeQuizDraftMeta(confidence, hintsUsed, durationMs)
  confidence.q1 = 'guess'
  hintsUsed.q1 = 9
  durationMs.q1 = 1600
  assert.deepEqual(composed, {
    confidence: { q1: 'sure' },
    hintsUsed: { q1: 1 },
    durationMs: { q1: 800 },
  })
})

test('active quiz restores draftMeta and draft saves/submits carry the complete meta snapshot', () => {
  assert.match(source, /const initialDraftMeta = React\.useMemo\(/)
  assert.match(source, /mergeQuizDraftMeta\(undefined, normalizeQuizDraftMeta\(quiz\.draftMeta\)\)/)
  assert.match(source, /initialDraftMeta\.confidence \?\? \{\}/)
  assert.match(source, /initialDraftMeta\.hintsUsed \?\? \{\}/)
  assert.match(source, /initialDraftMeta\.durationMs \?\? \{\}/)
  assert.match(source, /const currentDraftMeta = React\.useCallback\(\(\): QuizDraftMeta => \(/)
  assert.match(source, /composeQuizDraftMeta\(confidenceRef\.current, hintsUsedRef\.current, durationRef\.current\)/)
  assert.match(source, /api\.saveDraft\(spaceId, quiz\.id, snapshot, meta\)/)
  assert.match(source, /api\.saveDraft\(spaceId, quiz\.id, answersRef\.current, currentDraftMeta\(\)\)/)
  assert.match(source, /draftWriteRef\.current = request\.then\(\(\) => undefined, \(\) => undefined\)/)
  assert.match(source, /scheduleDraft\(answersRef\.current\)/)
  assert.match(source, /const flushed = await flushDraft\(true\)/)
  assert.match(source, /confidence: meta\.confidence \?\? \{\},[\s\S]*?hintsUsed: meta\.hintsUsed \?\? \{\},[\s\S]*?durationMs: meta\.durationMs \?\? \{\}/)
})

test('analysis errors are non-blocking warnings, partial quiz updates are kept and force reanalysis is wired', () => {
  assert.match(source, /const runAnalyze = React\.useCallback\(async \(force = false\)/)
  assert.match(source, /api\.analyzeQuiz\(spaceId, quiz\.id, force\)/)
  assert.match(source, /onUpdate\(updated\)[\s\S]{0,240}updated\.analysisError/)
  assert.match(source, /const warning = updated\.analysisError\?\.trim\(\)/)
  assert.match(source, /const analysisWarning = analyzing \? '' : \(quiz\.analysisError \?\? ''\)\.trim\(\)/)
  assert.match(source, /AI 学情分析未完成：\{analysisWarning\}。批改结果已保留，可稍后重新分析。/)
  assert.match(source, /onClick=\{\(\) => void runAnalyze\(true\)\}/)
  assert.match(source, /analysisWarning && !analyzeError/)
  assert.match(source, /\{analyzeError && \(/)
})

test('pending copy says N questions need grading and can continue AI grading, never claims background grading', () => {
  assert.doesNotMatch(source, /AI 正在批改中|AI 正在后台批改/)
  assert.match(source, /已交卷，有 \$\{pending\} 题待批改，可继续 AI 批改。/)
  assert.match(source, /有 \$\{pendingCount\} 题待批改，可继续 AI 批改。/)
  assert.match(source, /const primaryLabel = pendingCount > 0/)
  assert.match(source, /继续 AI 批改/)
  assert.match(source, /if \(pendingCount > 0\) \{\s*if \(aiAvailable\) void runAnalyze\(\)/)
})

test('regrade helpers validate score/tags and exclude unanswered items', () => {
  assert.equal(helpers.canRegradeResult({ itemId: 'qi_1', gradedBy: 'unanswered', yourAnswer: { text: 'x' } }), false)
  assert.equal(helpers.canRegradeResult({ itemId: 'qi_2', gradedBy: 'manual', yourAnswer: {} }), false)
  assert.equal(helpers.canRegradeResult({ itemId: 'qi_3', gradedBy: 'pending', yourAnswer: { text: '步骤' } }), true)
  assert.equal(helpers.canRegradeResult({ itemId: 'qi_4', gradedBy: 'ai', yourAnswer: { choice: 'A' } }), true)
  assert.equal(helpers.parseRegradeScore('0'), 0)
  assert.equal(helpers.parseRegradeScore('0.75'), 0.75)
  assert.equal(helpers.parseRegradeScore('1'), 1)
  assert.equal(helpers.parseRegradeScore('0.333'), 0.33)
  assert.equal(helpers.parseRegradeScore('-0.1'), null)
  assert.equal(helpers.parseRegradeScore('1.1'), null)
  assert.equal(helpers.parseRegradeScore(''), null)
  assert.equal(helpers.parseRegradeScore('abc'), null)
  assert.deepEqual(helpers.parseRegradeErrorTags('计算错误，粗心, 计算错误\n单位'), ['计算错误', '粗心', '单位'])
  assert.deepEqual(helpers.parseRegradeErrorTags('  '), [])
})

test('regrade UI calls regradeQuiz, updates the quiz and report through onUpdate, and guards submission', () => {
  assert.match(source, /const canRegrade = canRegradeResult\(item\)/)
  assert.match(source, /\{canRegrade && \(/)
  assert.match(source, /const itemId = item\.itemId/)
  assert.doesNotMatch(source, /regradeItemId|item\.questionId,\s*score/)
  assert.match(source, /api\.regradeQuiz\([\s\S]{0,140}spaceId,[\s\S]{0,60}quizId,[\s\S]{0,80}itemId,[\s\S]{0,60}score,[\s\S]{0,80}regradeFeedback\.trim\(\),[\s\S]{0,40}errorTagList,/)
  assert.match(source, /const next = clearStaleRegradeAnalysis\(updated, analysisBefore\)/)
  assert.match(source, /onUpdate\(next\)/)
  assert.match(source, /onAnalysisInvalidated\(\)/)
  assert.match(source, /toast\('成绩已更新；AI 分析已失效，可重新分析。', 'success'\)/)
  assert.match(source, /regradeLockRef\.current = true/)
  assert.match(source, /setRegradeError\(errorMessage\(error, '改判失败，请稍后重试。'\)\)/)
  assert.match(source, /onClose=\{closeRegrade\}/)
  assert.match(source, /disabled=\{regradeSubmitting\}/)
  assert.match(source, /修改得分、反馈与错因|调整本题得分、反馈与错因/)
})

test('auto-submit retry plans are bounded, back off, and tell the user to submit manually after exhaustion', () => {
  const first = helpers.autoSubmitRetryPlan(true, 0)
  assert.equal(first.retry, true)
  assert.equal(first.attempt, 1)
  assert.equal(first.delayMs, 1000)
  assert.match(first.announcement, /1\/2/)
  const second = helpers.autoSubmitRetryPlan(true, 1)
  assert.equal(second.retry, true)
  assert.equal(second.attempt, 2)
  assert.equal(second.delayMs, 2000)
  const exhausted = helpers.autoSubmitRetryPlan(true, 2)
  assert.equal(exhausted.retry, false)
  assert.equal(exhausted.delayMs, 0)
  assert.match(exhausted.announcement, /已重试 2 次/)
  assert.match(exhausted.announcement, /手动交卷/)
  assert.equal(helpers.autoSubmitRetryPlan(false, 0).retry, false)
})

test('auto-submit retry is wired without duplicate submissions and stops on success', () => {
  assert.match(source, /const scheduleAutoSubmitRetry = React\.useCallback/)
  assert.match(source, /void submitQuizRef\.current\(true\)/)
  assert.match(source, /const plan = auto \? scheduleAutoSubmitRetry\(true\) : null/)
  assert.match(source, /const plan = scheduleAutoSubmitRetry\(true\)/)
  assert.match(source, /if \(!mountedRef\.current \|\| submittedRef\.current \|\| submittingRef\.current\) return/)
  assert.match(source, /clearAutoRetryTimer\(\)[\s\S]{0,120}autoRetryCountRef\.current = 0/)
  assert.match(source, /if \(submittingRef\.current \|\| submittedRef\.current\) return/)
})

test('node-scoped quiz prefill can be cleared in place and updates summary/payload', () => {
  assert.match(source, /清除知识点范围（改为不限知识点）/)
  assert.match(source, /onClick=\{\(\) => update\('knowledgeNodeIds', \[\]\)\}/)
  assert.match(source, /<div className="dsl-quiz-summary-row"><span>知识点范围<\/span><strong>\{form\.knowledgeNodeIds\.length\} 个节点（已限定）<\/strong><\/div>/)
  assert.match(source, /\.\.\.\(form\.knowledgeNodeIds\.length > 0 \? \{ knowledgeNodeIds: \[\.\.\.form\.knowledgeNodeIds\] \} : \{\}\)/)
  assert.match(source, /已限定为所选知识点范围（\{form\.knowledgeNodeIds\.length\} 个知识点），该范围会随测验提交。/)
})

test('upload helper detects pending uploads and auto/exit paths drain before submit/flush', () => {
  assert.equal(helpers.hasPendingUploads({}), false)
  assert.equal(helpers.hasPendingUploads({ q1: false }), false)
  assert.equal(helpers.hasPendingUploads({ q1: true }), true)
  assert.match(source, /const uploadTasksRef = React\.useRef<Set<Promise<void>>>\(new Set\(\)\)/)
  assert.match(source, /const waitForPendingUploads = React\.useCallback\(async \(\): Promise<void> => \{/)
  assert.match(source, /uploadTasksRef\.current\.add\(task\)/)
  assert.match(source, /void task\.finally\(\(\) => \{ uploadTasksRef\.current\.delete\(task\) \}\)/)
  assert.doesNotMatch(source, /submittedRef\.current \|\| submittingRef\.current\) break/)
  assert.match(source, /if \(auto && hasPendingUploads\(uploadingRef\.current\)\) \{/)
  assert.match(source, /submitPreparingRef\.current = true/)
  assert.match(source, /setTimeAnnouncement\('正在等待图片上传完成，完成后自动交卷…'\)/)
  assert.match(source, /await waitForPendingUploads\(\)[\s\S]{0,1200}const flushed = await flushDraft\(true\)/)
  assert.match(source, /const handleExitConfirm = async \(\) => \{[\s\S]{0,500}if \(hasPendingUploads\(uploadingRef\.current\)\) \{[\s\S]{0,220}await waitForPendingUploads\(\)[\s\S]{0,300}const ok = await flushDraft\(\)/)
  assert.match(source, /window\.addEventListener\('beforeunload', onBeforeUnload\)/)
  assert.match(source, /event\.preventDefault\(\)[\s\S]{0,80}event\.returnValue = ''/)
  assert.doesNotMatch(source, /if \(!auto && Object\.keys\(uploadingRef\.current\)\.length > 0\)/)
  assert.match(source, /图片还在上传，请等上传完成后再交卷。/)
})

test('pending/unanswered copy matches v0.13 scoring and removes stale auto-update promises', () => {
  assert.doesNotMatch(source, /未答题会按错误计入结果/)
  assert.doesNotMatch(source, /稍后回到本页即可查看更新/)
  assert.doesNotMatch(source, /AI 可能仍在批改/)
  assert.match(source, /未作答题会单列，不计入错题\/正确率；得分只来自已作答题，满分仍按全部题目计。/)
  assert.match(source, /未作答 \{unansweredCount\} 题单列，不计入错题\/正确率；得分只来自已作答题，满分仍按全部题目计。/)
  assert.match(source, /unansweredCount > 0 \? <small>按已作答题<\/small> : null/)
  assert.match(source, /恢复 AI 服务后可继续 AI 批改/)
  assert.match(source, /有 \$\{pendingCount\} 题待批改，可继续 AI 批改。/)
})

test('stale analysis is removed after a successful regrade and reanalysis stays available', () => {
  const staleAnalyzed = helpers.clearStaleRegradeAnalysis(
    { status: 'analyzed', report: { aiAnalysis: '旧分析' } },
    '旧分析',
  )
  assert.equal(staleAnalyzed.status, 'graded')
  assert.equal(staleAnalyzed.report.aiAnalysis, undefined)
  const staleGraded = helpers.clearStaleRegradeAnalysis(
    { status: 'graded', report: { aiAnalysis: '旧分析' } },
    '',
  )
  assert.equal(staleGraded.report.aiAnalysis, undefined)
  const fresh = helpers.clearStaleRegradeAnalysis(
    { status: 'analyzed', report: { aiAnalysis: '新分析' } },
    '旧分析',
  )
  assert.equal(fresh.report.aiAnalysis, '新分析')
  const noReport = helpers.clearStaleRegradeAnalysis({ status: 'graded', report: null }, '旧分析')
  assert.equal(noReport.report, null)
  assert.match(source, /const next = clearStaleRegradeAnalysis\(updated, analysisBefore\)/)
  assert.match(source, /onAnalysisInvalidated\(\)/)
  assert.match(source, /analysisInvalidated \? '重新分析' : '让 AI 分析这次测验'/)
  assert.match(source, /onClick=\{\(\) => void runAnalyze\(analysisInvalidated\)\}/)
  assert.match(source, /<Badge tone=\{statusTone\(quiz\.status\)\}>/)
})
