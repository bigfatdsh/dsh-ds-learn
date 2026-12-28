import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientDir = path.join(here, '..', 'src', 'client')
const settings = fs.readFileSync(path.join(clientDir, 'pages', 'Settings.tsx'), 'utf8')
const settingsCss = fs.readFileSync(path.join(clientDir, 'pages', 'settings.css'), 'utf8')

function jobKindLabels() {
  const match = /const JOB_KIND_LABEL: Record<string, string> = (\{[\s\S]*?\n\})/.exec(settings)
  assert.ok(match, 'JOB_KIND_LABEL exists')
  return new Function(`"use strict"; return (${match[1]});`)()
}

test('Settings removes the inert autoCapture switch and keeps the remaining automation switches', () => {
  assert.doesNotMatch(settings, /\bautoCapture\b/)
  assert.doesNotMatch(settings, /dsl-settings-auto-capture/)
  assert.match(settings, /id="dsl-settings-auto-analyze"/)
  assert.match(settings, /id="dsl-settings-auto-variants"/)
  assert.doesNotMatch(settings, /id="dsl-settings-ai-limit"/)
  assert.doesNotMatch(settings, /每日后台 AI 调用上限|dailyAiLimit/)
})

test('Settings shows today’s estimated AI spend and refreshes it after saving the background model', () => {
  assert.match(settings, /import \{ formatEstimatedCost \} from '\.\/import-state\.ts'/)
  assert.match(settings, /api\.getAiBudget\(\)/)
  assert.match(settings, /const \[budget, setBudget\] = React\.useState<AiBudgetInfo \| null>\(null\)/)
  assert.match(settings, /setBudgetLoading\(true\)/)
  assert.match(settings, /setBudgetError\(/)
  assert.match(settings, />今日 AI 花费</)
  assert.match(settings, /formatEstimatedCost\(budget\.estimatedCost\)/)
  assert.match(settings, /今日调用 \{budget\.usedToday\} 次/)
  assert.match(settings, /按当前模型价格估算，实际账单以服务商为准。/)
  assert.match(settings, /正在读取今日 AI 花费…/)
  assert.match(settings, /读取今日 AI 花费失败/)
  assert.match(settingsCss, /\.dsl-settings-ai-budget\s*\{/)
  assert.match(settingsCss, /\.dsl-settings-ai-cost-value\s*\{/)
  assert.doesNotMatch(settings, /今日 AI 预算|今日 AI 额度|剩余额度|每日 AI 上限|每日后台 AI 调用上限|dailyAiLimit/)

  assert.match(settings, /const recheckAi = React\.useCallback\(\(\) => \{[^}]*void loadAiStatus\(\)[^}]*void loadBudget\(\)/s)
  assert.match(settings, /onClick=\{recheckAi\}>重新检测</)
  assert.match(settings, /await updateSettings\(\{ backgroundModel \}\)/)
  assert.doesNotMatch(settings, /dailyAiLimit/)
  assert.match(settings, /await Promise\.all\(\[loadAiStatus\(\), loadBudget\(\)\]\)/)
})

test('Settings AI availability follows the background model, not today spend or old limits', () => {
  assert.match(settings, /const aiStatusText = modelOk \? '可用' : '不可用'/)
  assert.match(settings, /const aiReason = modelOk[\s\S]*?'后台模型可用。'/)
  assert.match(settings, /AI 状态 · \{aiStatusText\}/)
  assert.match(settings, /tone=\{aiStatusText === '可用' \? 'success' : 'warning'\}/)
  assert.match(settings, /后台 AI 模型可用/)
  assert.match(settings, /AI 调用会按当前模型价格计入今日花费/)
  assert.match(settings, /后台 AI 当前不可用/)
  assert.doesNotMatch(settings, /aiLimitOff|budgetExhausted|dailyAiLimit|今日 AI 额度|每日 AI 额度|额度已用完/)
  assert.doesNotMatch(settings, /AI 状态 · \{aiOk/)
})

test('job kind labels cover import, enrichment, quiz, handout and session jobs with Chinese labels', () => {
  const labels = jobKindLabels()
  const required = [
    'import.analyze', 'import.classify', 'import.enrich.classify', 'import.similar',
    'import.answer', 'import.answer.verify', 'import.answer.key_match', 'import.answer.knowledge_match',
    'quiz.variants', 'quiz.grade', 'quiz.analysis', 'quiz.analyze',
    'handout.generate', 'session.organize',
  ]
  for (const kind of required) {
    assert.equal(typeof labels[kind], 'string', `${kind} has a label`)
    assert.match(labels[kind], /[\u4e00-\u9fff]/, `${kind} label is Chinese`)
    assert.notEqual(labels[kind], kind)
  }
  assert.match(settings, /JOB_KIND_LABEL\[job\.kind\] \?\? job\.kind \?\? '后台任务'/)
  assert.match(settings, /仅显示最近 8 条/)
  assert.match(settings, /list\.slice\(0, 8\)/)
})

test('Settings gets its version from bootstrap instead of a hard-coded semver', () => {
  assert.doesNotMatch(settings, /APP_VERSION/)
  assert.doesNotMatch(settings, /0\.9\.0|0\.12\.0|0\.13\.0/)
  assert.match(settings, /api\.bootstrap\(\)/)
  assert.match(settings, /const version = typeof data\?\.version === 'string' \? data\.version\.trim\(\) : ''/)
  assert.match(settings, /const versionLabel = appVersion \|\| '未知'/)
  assert.match(settings, /<dd className="dsl-mono">\{versionLabel\}<\/dd>/)
  assert.match(settings, /DS Learn \{versionLabel\} · 设计主题/)
  assert.match(settings, /`DS Learn \$\{versionLabel\}`/)
})

test('data area is presented as archive export without recovery, and the old single-subject copy is gone', () => {
  assert.match(settings, /title="数据与导出"/)
  assert.match(settings, /导出数据留档（仅导出，不含恢复）/)
  assert.match(settings, /仅导出，不含恢复/)
  assert.match(settings, /附件二进制与导入原文件可能不包含，恢复需另行处理/)
  assert.match(settings, /附件二进制、导入原文件及部分运行数据可能不包含，恢复需另行处理/)
  assert.match(settings, /api\.exportBackup\(activeSpace\.id\)/)
  assert.match(settings, /saveBlobFile\(\{ filename, blob, mime: 'application\/json' \}\)/)
  assert.doesNotMatch(settings, /createObjectURL|revokeObjectURL/)
  assert.doesNotMatch(settings, /备份/)
  assert.doesNotMatch(settings, /一键恢复/)
  assert.match(settings, /所有会话\/题库\/知识树共用一个学习库，按标签范围聚合/)
  assert.doesNotMatch(settings, /一个学习区就是一个科目/)
})
