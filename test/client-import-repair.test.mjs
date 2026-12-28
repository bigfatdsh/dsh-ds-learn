import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.join(here, '..')
const clientDir = path.join(repo, 'src', 'client')
const importSource = fs.readFileSync(path.join(clientDir, 'pages', 'Import.tsx'), 'utf8')
const importState = fs.readFileSync(path.join(clientDir, 'pages', 'import-state.ts'), 'utf8')
const importCss = fs.readFileSync(path.join(clientDir, 'pages', 'import.css'), 'utf8')

function slice(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start + startMarker.length)
  assert.ok(start >= 0 && end > start, `expected ${startMarker} before ${endMarker}`)
  return source.slice(start, end)
}

test('Import batch action shows a secondary source-repair button with loading, guard, inline error and toast', () => {
  const row = slice(importSource, 'function BatchRow', 'export function ImportPage() {')
  assert.match(row, /importSourceRepairAvailable\(batch\)/)
  assert.match(row, /const showRepairSource = onRepairSource !== undefined\s*&& !isEnrichmentActive\(batch\.enrichment\)\s*&& importSourceRepairAvailable\(batch\)/)
  assert.match(row, /onClick=\{\(\) => onRepairSource\?\.\(batch\)\}/)
  assert.match(row, /variant="secondary"[\s\S]*?icon="refresh"[\s\S]*?loading=\{repairingSource\}[\s\S]*?disabled=\{repairingSource \|\| controlling\}[\s\S]*?>\s*从原文修复缺题\s*<\/Button>/)
  assert.match(row, /repairSourceError \? \(\s*<p className="dsl-import-batch-reason dsl-import-repair-error" role="alert">\{repairSourceError\}<\/p>/)
  assert.match(importSource, /onRepairSource=\{batch => void repairImportSource\(batch\)\}/)
  assert.match(importSource, /repairingSource=\{Boolean\(repairSourceBusy\[batch\.id\]\)\}/)
  assert.match(importSource, /repairSourceError=\{repairSourceErrors\[batch\.id\] \?\? null\}/)
  assert.match(importCss, /\.dsl-import-batch-reason/)
})

test('source repair calls the API with spaceId and batchId, dedupes, reports summary, failure inline/toast and refreshes batch/detail', () => {
  const handler = slice(importSource, 'const repairImportSource = async (batch: ImportBatch) => {', 'const refreshTrackedBatches = async')
  assert.match(handler, /if \(repairSourceLocksRef\.current\.has\(batchId\)\) return/)
  assert.match(handler, /const latestBatch = batchesRef\.current\.find\(item => item\.id === batchId\) \?\? batch/)
  assert.match(handler, /if \(isEnrichmentActive\(latestBatch\.enrichment\)\) return/)
  assert.match(handler, /repairSourceLocksRef\.current\.add\(batchId\)/)
  assert.match(handler, /const requestSpaceId = spaceIdRef\.current/)
  assert.match(handler, /await api\.repairImportSource\(requestSpaceId, batchId\)/)
  assert.match(handler, /toast\(importSourceRepairSummary\(result\), 'success'\)/)
  assert.match(handler, /await Promise\.all\(\[loadBatches\('manual'\), loadBudget\(true\)\]\)/)
  assert.match(handler, /const state = await api\.getImportJob\(requestSpaceId, batchId\)/)
  assert.match(handler, /if \(previewRef\.current\?\.batchId === batchId && state\.preview\) \{[\s\S]*?setPreview\(state\.preview\)[\s\S]*?setPreviewBatch\(state\.job\)/)
  assert.match(handler, /setLastResult\(prev => prev && prev\.batch\.id === batchId \? \{ \.\.\.prev, batch: state\.job \} : prev\)/)
  assert.match(handler, /catch \(error\) \{[\s\S]*?刷新修复后的题目详情失败，请重试。[\s\S]*?setRepairSourceErrors\(prev => \(\{ \.\.\.prev, \[batchId\]: message \}\)\)[\s\S]*?toast\(message, 'error'\)/)
  assert.doesNotMatch(handler, /setAllowPartialImport|setSelection|openPreviewFrom|setPreviewOpen|setCommitError/, 'repair refresh preserves selection/allowPartial/commit state')
  assert.match(handler, /catch \(error\) \{[\s\S]*?if \(spaceIdRef\.current !== requestSpaceId\) return[\s\S]*?setRepairSourceErrors\(prev => \(\{ \.\.\.prev, \[batchId\]: message \}\)\)[\s\S]*?toast\(message, 'error'\)/)
  assert.match(handler, /finally \{[\s\S]*?if \(spaceIdRef\.current === requestSpaceId\) \{[\s\S]*?repairSourceLocksRef\.current\.delete\(batchId\)[\s\S]*?setRepairSourceBusy\(prev => \{/)
  assert.match(importSource, /const repairSourceLocksRef = React\.useRef<Set<string>>\(new Set\(\)\)/)
  assert.match(importSource, /repairSourceLocksRef\.current\.clear\(\)/)
  assert.match(importSource, /setRepairSourceBusy\(\{\}\)[\s\S]*?setRepairSourceErrors\(\{\}\)/)
})

test('ordinary retry/partial flow remains separate and no long-running quota/budget copy remains in Import', () => {
  const row = slice(importSource, 'function BatchRow', 'export function ImportPage() {')
  assert.match(row, /const retry = canRetry\(batch, budget\)/)
  assert.match(row, /重试失败块/)
  assert.match(row, /showRepairSource \? \([\s\S]*?从原文修复缺题/)
  assert.match(importSource, />今日 AI 花费</)
  assert.match(importSource, /budgetSummary\(budget\)/)
  assert.match(importSource, /budgetGuidance\(budget\)/)
  assert.doesNotMatch(importSource, /callsUsed\}\/\{progress\.budgetLimit|本次 AI \{progress\.callsUsed\}/)
  assert.match(importSource, /本次已调用 \{progress\.callsUsed\} 次 AI/)
  assert.doesNotMatch(importSource, /额度|预算|等待额度重置|remainingToday|dailyLimit|newImportBlocked|budgetHint|onOpenSettings/)
  assert.doesNotMatch(importState, /额度已用完|额度受限|额度阻断|remainingToday|dailyLimit/)
})

test('client source has no visible quota/budget wording or old daily-limit controls', () => {
  const files = []
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.(ts|tsx|css)$/.test(entry.name)) files.push(full)
    }
  }
  walk(clientDir)
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8')
    assert.doesNotMatch(source, /额度|预算/, `${path.relative(repo, file)} must not contain visible quota wording`)
  }
  const settings = fs.readFileSync(path.join(clientDir, 'pages', 'Settings.tsx'), 'utf8')
  assert.doesNotMatch(settings, /dailyAiLimit|dsl-settings-ai-limit|每日后台 AI 调用上限|每日 AI 上限/)
  assert.match(settings, /今日 AI 花费/)
  assert.match(settings, /formatEstimatedCost\(budget\.estimatedCost\)/)
  assert.match(settings, /今日调用 \{budget\.usedToday\} 次/)
  assert.match(settings, /按当前模型价格估算|budgetGuidance\(budget\)/)
})

test('import delete modal allows content deletion with learning history and explains irreversible history removal', () => {
  assert.match(importSource, /<strong>删除记录与内容<\/strong>/)
  assert.match(importSource, /删除记录与内容（同时删除这些题相关的作答记录和测验题目条目）；删除后不可恢复，错题不保留。/)
  assert.doesNotMatch(importSource, /若内容被作答、测验或其他内容引用占用，此选项会被禁用并列出原因/)
  assert.match(importSource, /disabled=\{deleting \|\| !deleteContentPlan \|\| deleteContentPlan\.disabled\}/)
  assert.match(importSource, /\(!deleteImpact\.canDeleteRecord \|\| !deleteImpact\.canDeleteContent\) && deleteImpact\.blockers\.length > 0/)
  assert.match(importSource, /\{deleteNotes\.map\(\(note, index\) => <li key=\{index\}>\{note\}<\/li>\)\}/)
  assert.match(importState, /将隐藏 \$\{impact\.aiJobs\} 个 AI 任务记录/)
})
