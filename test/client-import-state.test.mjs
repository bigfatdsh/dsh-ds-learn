import test from 'node:test'
import assert from 'node:assert/strict'
import {
  budgetGuidance, budgetSummary, canApplyBatchAsyncResult, canNormalConfirm, canPartialConfirm, canRetry,
  chunkFailureLocation,
  effectiveBatchStatus, filterTombstonedImports, hasActiveBatches, importCountsHistoricalChanged,
  importCountsTotal, importDeleteAction, importDeleteImpactNotes, importDeleteModePlan,
  importDeleteResultNotice, importDisplayCounts, isEffectivePartial, isTrackedImportBatch,
  MAX_EMPTY_IMPORT_PAGES, mergeFirstPageBatches, mergeImportBatches, mergeImportPage, orderedChunkFailures,
  partialCoverageSummary, previewCoverageInfo, shouldContinueImportPaging, statusMeta,
  nextBatchMutationVersion, upsertImportBatch,
} from '../src/client/pages/import-state.ts'

function batch(overrides = {}) {
  return {
    id: 'b1',
    spaceId: 's1',
    sourceName: '高数.pdf',
    sourceKind: 'file',
    status: 'preview_ready',
    summary: '分析完成',
    createdAt: '2026-12-27T00:00:00.000Z',
    inputMode: 'pages',
    ...overrides,
  }
}

function preview(overrides = {}) {
  return {
    batchId: 'b1',
    spaceId: 's1',
    sourceName: '高数.pdf',
    sourceKind: 'file',
    textPreview: '题目',
    summary: '识别完成',
    questions: [{ key: 'q1', content: '1+1=?' }],
    nodes: [],
    edges: [],
    warnings: [],
    parsedAt: '2026-12-27T00:00:00.000Z',
    engine: 'ai',
    coverage: { totalChunks: 6, analyzedChunks: 6, failedChunks: [] },
    ...overrides,
  }
}

function budget(overrides = {}) {
  return {
    dailyLimit: 30,
    usedToday: 7,
    remainingToday: 23,
    runningToday: 0,
    failedToday: 0,
    resetAt: new Date(2026, 11, 28, 0, 5).toISOString(),
    ...overrides,
  }
}

test('statusMeta exposes honest partial/blocked labels and the old preview_ready mislabel is partial', () => {
  assert.equal(statusMeta('partial').attention, true)
  assert.match(statusMeta('partial').label, /部分完成.*需处理/)
  assert.equal(statusMeta('blocked').attention, true)
  assert.match(statusMeta('blocked').label, /阻断.*需处理/)
  assert.equal(statusMeta('preview_ready').attention, false)

  const oldFailed = batch({ progress: { totalChunks: 6, analyzedChunks: 1, failedChunks: [1, 2, 3, 4, 5] } })
  assert.equal(effectiveBatchStatus(oldFailed), 'partial')
  assert.equal(isEffectivePartial(oldFailed), true)
  assert.match(statusMeta(oldFailed).label, /部分完成/)

  const shortCoverage = batch({ progress: { totalChunks: 6, analyzedChunks: 5, failedChunks: [] } })
  assert.equal(effectiveBatchStatus(shortCoverage), 'partial')
  const budgetBlocked = batch({ progress: { totalChunks: 6, analyzedChunks: 0, failedChunks: [], budgetBlocked: true } })
  assert.equal(effectiveBatchStatus(budgetBlocked), 'blocked')
  assert.equal(isEffectivePartial(batch({ status: 'blocked' })), false)

  // A paused request can still say analyzing, while a cancelled batch with completed chunks is partial.
  const pausePending = batch({ status: 'analyzing', paused: true, progress: { totalChunks: 6, analyzedChunks: 1, failedChunks: [1] } })
  assert.equal(effectiveBatchStatus(pausePending), 'paused')
  assert.equal(statusMeta(pausePending).label, '已暂停')
  assert.equal(isTrackedImportBatch(pausePending), true)
  assert.equal(isTrackedImportBatch(batch({ status: 'analyzing' })), true)
  assert.equal(isTrackedImportBatch(batch({ status: 'paused' })), false)
  assert.equal(isTrackedImportBatch(batch({ status: 'blocked' })), false)
  assert.equal(hasActiveBatches([batch({ status: 'paused' })]), false)

  const cancelledWithDone = batch({ status: 'cancelled', progress: { totalChunks: 6, analyzedChunks: 1, failedChunks: [1, 2, 3, 4, 5] } })
  assert.equal(effectiveBatchStatus(cancelledWithDone), 'partial')
  assert.equal(isEffectivePartial(cancelledWithDone), true)
  assert.equal(isTrackedImportBatch(cancelledWithDone), false)
  assert.equal(effectiveBatchStatus(batch({ status: 'cancelled', progress: { totalChunks: 6, analyzedChunks: 0, failedChunks: [0] } })), 'cancelled')
})

test('previewCoverageInfo and confirmation gates keep partial explicit and block failed/blocked', () => {
  const full = preview()
  assert.equal(canNormalConfirm(full, batch()), true)
  assert.equal(canPartialConfirm(full, batch()), false)

  const incompletePreview = preview({ coverage: { totalChunks: 6, analyzedChunks: 1, failedChunks: [1, 2, 3, 4, 5] } })
  const partialBatch = batch({ status: 'partial', retryable: true, progress: { totalChunks: 6, analyzedChunks: 1, failedChunks: [1, 2, 3, 4, 5] } })
  const info = previewCoverageInfo(incompletePreview, partialBatch)
  assert.deepEqual(info, { total: 6, analyzed: 1, failed: 5, missing: 5, known: true })
  assert.match(partialCoverageSummary(info), /已分析 1\/6 块，仍有 5 块未完成/)
  assert.equal(canNormalConfirm(incompletePreview, partialBatch), false)
  assert.equal(canPartialConfirm(incompletePreview, partialBatch), true)
  assert.match(partialCoverageSummary({ total: 6, analyzed: 6, failed: 0, missing: 0, known: true }), /尚未完成最终确认/)
  assert.match(partialCoverageSummary({ total: 0, analyzed: 0, failed: 0, missing: 0, known: false }), /缺少完整/)

  // A mislabeled legacy record is also incomplete even if its preview claims full coverage.
  const mislabeled = batch({ progress: { totalChunks: 6, analyzedChunks: 1, failedChunks: [1] } })
  assert.equal(canNormalConfirm(full, mislabeled), false)

  for (const status of ['failed', 'blocked', 'committed', 'undone', 'analyzing', 'cancelled']) {
    const blocked = batch({ status })
    assert.equal(canNormalConfirm(incompletePreview, blocked), false, `${status} cannot normal-confirm`)
    assert.equal(canPartialConfirm(incompletePreview, blocked), false, `${status} cannot partial-confirm`)
  }

  const zeroAnalyzed = preview({ coverage: { totalChunks: 3, analyzedChunks: 0, failedChunks: [0, 1, 2] } })
  assert.equal(canPartialConfirm(zeroAnalyzed, batch({ status: 'partial' })), false)

  const legacy = preview({ coverage: undefined })
  const legacyBatch = batch({ status: 'preview' })
  assert.equal(canNormalConfirm(legacy, legacyBatch), true)
  assert.equal(canPartialConfirm(legacy, legacyBatch), false)
  assert.equal(canPartialConfirm(preview({ questions: [], nodes: [], edges: [], coverage: undefined }), legacyBatch), false)

  // Modern records with definitive evidence still reject incomplete coverage, even without progress.
  const legacyIncomplete = preview({ coverage: { totalChunks: 3, analyzedChunks: 1, failedChunks: [1, 2] } })
  assert.equal(canNormalConfirm(legacyIncomplete, batch({ status: 'preview_ready' })), false)
  assert.equal(canPartialConfirm(legacyIncomplete, batch({ status: 'preview_ready' })), true)
  assert.equal(canNormalConfirm(preview({ coverage: undefined }), batch({
    status: 'preview_ready',
    progress: { totalChunks: 3, analyzedChunks: 1, failedChunks: [] },
  })), false)
  assert.equal(canNormalConfirm(legacy, batch({ status: 'preview_ready' })), true)
  assert.equal(canNormalConfirm(preview({ coverage: undefined }), batch({
    status: 'preview_ready',
    progress: { totalChunks: 3, analyzedChunks: 3, failedChunks: [] },
  })), true)
})

test('cancelled batches with completed chunks get the explicit partial-import path', () => {
  const incompletePreview = preview({ coverage: { totalChunks: 6, analyzedChunks: 1, failedChunks: [1, 2, 3, 4, 5] } })
  const cancelled = batch({
    status: 'cancelled',
    progress: { totalChunks: 6, analyzedChunks: 1, failedChunks: [1, 2, 3, 4, 5] },
    retryable: false,
    retryReason: '任务已取消，不能重试。',
  })
  assert.equal(canNormalConfirm(incompletePreview, cancelled), false)
  assert.equal(canPartialConfirm(incompletePreview, cancelled), true)
  assert.equal(isEffectivePartial(cancelled), true)
  assert.equal(canNormalConfirm(preview(), cancelled), false)
  assert.equal(canPartialConfirm(preview(), cancelled), true)
  assert.equal(canPartialConfirm(incompletePreview, batch({
    status: 'cancelled',
    progress: { totalChunks: 6, analyzedChunks: 0, failedChunks: [0, 1, 2, 3, 4] },
  })), false)
})

test('chunkFailures only and preview coverage failure counts stay consistent', () => {
  const oldPartial = batch({
    progress: {
      totalChunks: 3,
      analyzedChunks: 1,
      failedChunks: [],
      blockedChunks: [],
      chunkFailures: [{ index: 1, code: 'AI_OUTPUT_TRUNCATED', message: '输出被截断' }],
    },
  })
  assert.equal(effectiveBatchStatus(oldPartial), 'partial')
  const view = previewCoverageInfo(preview({ coverage: { totalChunks: 3, analyzedChunks: 1, failedChunks: [] } }), oldPartial)
  assert.equal(view.failed, 1)
  assert.equal(orderedChunkFailures(oldPartial).length, 1)
})

test('canRetry requires server retryable, a non-active batch, and positive today budget', () => {
  const retryable = batch({ status: 'partial', retryable: true })
  assert.deepEqual(canRetry(retryable, budget()), { allowed: true, reason: '' })

  const exhausted = canRetry(retryable, budget({ usedToday: 30, remainingToday: 0 }))
  assert.equal(exhausted.allowed, false)
  assert.match(exhausted.reason, /额度已用完|等待额度重置/)

  const disabled = canRetry(batch({ status: 'failed', retryable: false, retryReason: '缺少原文，无法重试' }), budget())
  assert.equal(disabled.allowed, false)
  assert.equal(disabled.reason, '缺少原文，无法重试')

  const legacyUndefined = canRetry(batch({ status: 'failed' }), budget())
  assert.equal(legacyUndefined.allowed, false)

  const active = canRetry(batch({ status: 'analyzing', retryable: true }), budget())
  assert.equal(active.allowed, false)
  assert.match(active.reason, /正在进行/)

  assert.equal(canRetry(retryable, null).allowed, false)
  assert.equal(canRetry(retryable, budget({ dailyLimit: 0, usedToday: 0, remainingToday: 0 })).allowed, false)
})

test('budget summary shows used/limit, remaining and local reset time', () => {
  const info = budget()
  const summary = budgetSummary(info)
  assert.match(summary, /今日 AI 已用 7\/30，剩余 23/)
  assert.match(summary, /重置时间 12月28日 00:05/)
  assert.match(summary, /本地时间/)
  assert.equal(budgetGuidance(info), '')
  assert.match(budgetGuidance(budget({ remainingToday: 0, usedToday: 30 })), /额度重置.*去设置/)
  assert.match(budgetGuidance(budget({ dailyLimit: 0, remainingToday: 0, usedToday: 0 })), /设置中关闭.*去设置/)
  assert.match(budgetSummary(budget({ dailyLimit: 0, remainingToday: 0, usedToday: 0 })), /今日 AI 已关闭/)
})

test('pagination merge helpers dedupe and preserve server order', () => {
  const a = batch({ id: 'a' })
  const b = batch({ id: 'b' })
  const c = batch({ id: 'c' })
  const appended = mergeImportBatches([a, b], [b, c])
  assert.deepEqual(appended.map(item => item.id), ['a', 'b', 'c'])
  assert.equal(appended[1], b)

  const refreshedB = batch({ id: 'b', status: 'partial' })
  const mergedSameId = mergeImportBatches([a, b], [refreshedB, c])
  assert.equal(mergedSameId.find(item => item.id === 'b').status, 'partial')
  assert.equal(mergedSameId.length, 3)

  // A background refresh keeps already-loaded tail pages behind the newest first page.
  const newer = batch({ id: 'new' })
  const merged = mergeFirstPageBatches([a, b, c], [newer, b])
  assert.deepEqual(merged.map(item => item.id), ['new', 'b', 'a', 'c'])
  const refreshedFirst = batch({ id: 'b', status: 'blocked' })
  const mergedFirst = mergeFirstPageBatches([a, b, c], [a, refreshedFirst])
  assert.equal(mergedFirst.find(item => item.id === 'b').status, 'blocked')
  assert.deepEqual(mergedFirst.map(item => item.id), ['a', 'b', 'c'])
  assert.doesNotThrow(() => mergeImportBatches([a], [a, a]))
  assert.equal(mergeImportBatches([a], [a, a]).length, 1)

  const updatedA = batch({ id: 'a', status: 'paused' })
  assert.equal(upsertImportBatch([a, b], updatedA).find(item => item.id === 'a').status, 'paused')
  assert.deepEqual(upsertImportBatch([a], newer).map(item => item.id), ['new', 'a'])
  assert.deepEqual(upsertImportBatch([a], newer, false).map(item => item.id), ['a', 'new'])
})

test('empty cursor pages auto-continue via pure page-merge decision helpers', () => {
  const a = batch({ id: 'a' })
  const b = batch({ id: 'b' })
  const c = batch({ id: 'c' })
  const refreshedB = batch({ id: 'b', status: 'partial' })
  const duplicatePage = mergeImportPage([a, b], [b, refreshedB])
  assert.equal(duplicatePage.items.length, 2)
  assert.equal(duplicatePage.items.find(item => item.id === 'b').status, 'partial')
  assert.equal(duplicatePage.added, 0)

  const freshPage = mergeImportPage([a, b], [b, c])
  assert.equal(freshPage.added, 1)
  assert.deepEqual(freshPage.items.map(item => item.id), ['a', 'b', 'c'])

  assert.equal(shouldContinueImportPaging(0, true, 'cursor-2'), true)
  assert.equal(shouldContinueImportPaging(1, true, 'cursor-2'), false)
  assert.equal(shouldContinueImportPaging(0, false, 'cursor-2'), false)
  assert.equal(shouldContinueImportPaging(0, true, undefined), false)
  assert.ok(MAX_EMPTY_IMPORT_PAGES >= 1)
})

test('chunk failures are ordered by chunk/page and keep legacy fallback indices', () => {
  const record = batch({
    status: 'partial',
    inputMode: 'pages',
    progress: {
      totalChunks: 6,
      analyzedChunks: 2,
      failedChunks: [4, 1],
      blockedChunks: [3],
      chunkFailures: [
        { index: 4, code: 'AI_OUTPUT_TRUNCATED', message: '输出被截断' },
        { index: 1, code: 'AI_BUDGET_EXCEEDED', message: '额度耗尽' },
      ],
    },
  })
  const failures = orderedChunkFailures(record)
  assert.deepEqual(failures.map(item => item.index), [1, 3, 4])
  assert.equal(failures[0].code, 'AI_BUDGET_EXCEEDED')
  assert.equal(failures[2].code, 'AI_OUTPUT_TRUNCATED')
  assert.match(failures[1].message, /未完成分析/)
  assert.equal(chunkFailureLocation(record, 0), '第 1 页')
  assert.equal(chunkFailureLocation(batch({ inputMode: 'text' }), 2), '第 3 块')
})

test('active batch detection covers all running statuses only', () => {
  assert.equal(hasActiveBatches([batch({ status: 'queued' }), batch({ status: 'committed' })]), true)
  assert.equal(hasActiveBatches([batch({ status: 'paused' }), batch({ status: 'partial' })]), false)
})

test('async preview results are applied only when batch version, request seq and space all match', () => {
  const base = {
    requestVersion: 2, currentVersion: 2, requestSeq: 5, currentSeq: 5,
    requestSpaceId: 's1', currentSpaceId: 's1',
  }
  assert.equal(nextBatchMutationVersion(undefined), 1)
  assert.equal(nextBatchMutationVersion(2), 3)
  assert.equal(canApplyBatchAsyncResult(base), true)
  assert.equal(canApplyBatchAsyncResult({ ...base, currentVersion: 3 }), false)
  assert.equal(canApplyBatchAsyncResult({ ...base, currentSeq: 6 }), false)
  assert.equal(canApplyBatchAsyncResult({ ...base, currentSpaceId: 's2' }), false)
})

function deleteImpact(overrides = {}) {
  return {
    batchId: 'b1',
    status: 'committed',
    sourceName: '高数.pdf',
    counts: { questions: 2, nodes: 1, edges: 1, documents: 1 },
    answerRefs: 0,
    aiJobs: 3,
    fileExists: true,
    canDeleteRecord: true,
    canDeleteContent: true,
    canUndo: false,
    blockers: [],
    messages: [],
    ...overrides,
  }
}

test('delete action shows for terminal rows and is disabled for active/paused rows', () => {
  for (const status of ['preview', 'preview_ready', 'partial', 'blocked', 'failed', 'cancelled', 'undone', 'committed']) {
    const action = importDeleteAction(batch({ status }))
    assert.equal(action.visible, true, status)
    assert.equal(action.disabled, false, status)
    assert.equal(action.terminal, true, status)
  }
  for (const status of ['queued', 'analyzing', 'answering', 'paused']) {
    const action = importDeleteAction(batch({ status }))
    assert.equal(action.visible, true, status)
    assert.equal(action.disabled, true, status)
    assert.match(action.reason, /请先取消任务并等待收尾/)
  }
  const pausePending = importDeleteAction(batch({ status: 'analyzing', paused: true }))
  assert.equal(pausePending.disabled, true)
  const cancelledDone = importDeleteAction(batch({
    status: 'cancelled',
    progress: { totalChunks: 3, analyzedChunks: 1, failedChunks: [1, 2] },
  }))
  assert.equal(cancelledDone.disabled, false)
  assert.equal(cancelledDone.terminal, true)
})

test('liveCounts wins over historical counts and snapshots remain available for 导入时', () => {
  const historical = { questions: 4, nodes: 2, edges: 1, documents: 1 }
  const live = { questions: 0, nodes: 0, edges: 0, documents: 0 }
  const withLive = batch({ counts: historical, liveCounts: live })
  assert.deepEqual(importDisplayCounts(withLive), live)
  assert.equal(importCountsHistoricalChanged(withLive), true)
  assert.equal(importCountsTotal(live), 0)

  const onlyHistorical = batch({ counts: historical })
  assert.deepEqual(importDisplayCounts(onlyHistorical), historical)
  assert.equal(importCountsHistoricalChanged(onlyHistorical), false)
  assert.equal(importCountsTotal(historical), 8)

  const same = batch({ counts: historical, liveCounts: { ...historical } })
  assert.equal(importCountsHistoricalChanged(same), false)
  assert.deepEqual(importDisplayCounts(batch({})), { questions: 0, nodes: 0, edges: 0, documents: 0 })
  const onlyLive = batch({ liveCounts: { questions: 1, nodes: 2, edges: 3 } })
  assert.deepEqual(importDisplayCounts(onlyLive), { questions: 1, nodes: 2, edges: 3, documents: 0 })
})

test('committed delete offers record-only by default and disables content removal when blocked', () => {
  const committed = batch({ status: 'committed' })
  const impact = deleteImpact()
  const record = importDeleteModePlan(committed, impact, 'record')
  assert.equal(record.disabled, false)
  assert.equal(record.removeContent, false)
  assert.equal(record.buttonLabel, '永久删除记录')
  const content = importDeleteModePlan(committed, impact, 'content')
  assert.equal(content.disabled, false)
  assert.equal(content.removeContent, true)
  assert.equal(content.buttonLabel, '永久删除记录和内容')

  const blocked = deleteImpact({
    canDeleteContent: false,
    blockers: [{ kind: 'question', entityId: 'q1', label: '第 1 题', count: 1, message: '该题已有作答记录' }],
  })
  const blockedRecord = importDeleteModePlan(committed, blocked, 'record')
  assert.equal(blockedRecord.disabled, false)
  const blockedContent = importDeleteModePlan(committed, blocked, 'content')
  assert.equal(blockedContent.disabled, true)
  assert.match(blockedContent.reason, /已有作答记录/)
  assert.equal(importDeleteModePlan(committed, deleteImpact({ canDeleteRecord: false }), 'record').disabled, true)
})

test('non-committed records only delete the record and undone residual cleanup follows canDeleteContent', () => {
  const partial = batch({ status: 'partial' })
  const partialPlan = importDeleteModePlan(partial, deleteImpact({ status: 'partial' }), 'record')
  assert.equal(partialPlan.removeContent, false)
  assert.equal(partialPlan.disabled, false)
  assert.equal(importDeleteModePlan(partial, deleteImpact({ status: 'partial' }), 'content').disabled, true)

  const undone = batch({ status: 'undone' })
  const withResidual = deleteImpact({ status: 'undone', counts: { questions: 2, nodes: 1, edges: 1, documents: 0 }, canDeleteContent: true })
  const cleanup = importDeleteModePlan(undone, withResidual, 'record')
  assert.equal(cleanup.cleanupResidual, true)
  assert.equal(cleanup.residualCount, 4)
  assert.equal(cleanup.removeContent, true)
  assert.equal(cleanup.disabled, false)
  assert.equal(cleanup.buttonLabel, '永久删除记录和内容')

  const blockedResidual = deleteImpact({
    status: 'undone',
    counts: { questions: 2, nodes: 0, edges: 0, documents: 0 },
    canDeleteContent: false,
    blockers: [{ kind: 'question', entityId: 'q1', label: '第 1 题', count: 1, message: '该题已有作答记录' }],
  })
  const blockedCleanup = importDeleteModePlan(undone, blockedResidual, 'record')
  assert.equal(blockedCleanup.cleanupResidual, true)
  assert.equal(blockedCleanup.removeContent, false)
  assert.equal(blockedCleanup.disabled, true)
  assert.match(blockedCleanup.reason, /已有作答记录/)

  const noResidual = importDeleteModePlan(undone, deleteImpact({
    status: 'undone', counts: { questions: 0, nodes: 0, edges: 0, documents: 0 },
  }), 'record')
  assert.equal(noResidual.cleanupResidual, false)
  assert.equal(noResidual.removeContent, false)
  assert.equal(noResidual.disabled, false)
})

test('tombstone filtering hides deleted records from merged pages', () => {
  const a = batch({ id: 'a' })
  const b = batch({ id: 'b' })
  const c = batch({ id: 'c' })
  const tombstones = new Set(['b'])
  assert.deepEqual(filterTombstonedImports([a, b, c], tombstones).map(item => item.id), ['a', 'c'])
  assert.deepEqual(filterTombstonedImports([a, b], new Set()).map(item => item.id), ['a', 'b'])
  assert.deepEqual(filterTombstonedImports([a, c], tombstones).map(item => item.id), ['a', 'c'])
})

test('delete impact notes follow the actual record-only/content/undone-cleanup plan', () => {
  const committed = batch({ status: 'committed' })
  const impact = deleteImpact({ answerRefs: 4, aiJobs: 3, fileExists: true })
  const recordOnly = importDeleteImpactNotes(committed, impact, 'record').join('\n')
  assert.match(recordOnly, /仅删除导入记录/)
  assert.match(recordOnly, /保留.*答案出处引用/)
  assert.doesNotMatch(recordOnly, /答案出处引用将被清理/)
  assert.match(recordOnly, /将隐藏 3 个 AI 任务记录；已用额度不退回/)
  assert.match(recordOnly, /将同时清理原始导入文件/)

  const content = importDeleteImpactNotes(committed, impact, 'content').join('\n')
  assert.match(content, /将同时删除本次导入现存内容/)
  assert.match(content, /4 道题的答案出处引用将被清理/)
  assert.match(content, /将隐藏 3 个 AI 任务记录；已用额度不退回/)
  assert.match(content, /将同时清理原始导入文件/)

  const noFile = importDeleteImpactNotes(committed, deleteImpact({ ...impact, fileExists: false }), 'record').join('\n')
  assert.doesNotMatch(noFile, /原始导入文件/)

  const undone = batch({ status: 'undone' })
  const residual = deleteImpact({ status: 'undone', counts: { questions: 2, nodes: 1, edges: 1, documents: 0 }, answerRefs: 2, fileExists: true })
  const cleanup = importDeleteImpactNotes(undone, residual, 'record').join('\n')
  assert.match(cleanup, /将清理 4 项残留内容并删除导入记录/)
  assert.doesNotMatch(cleanup, /仅删除导入记录/)
  assert.match(cleanup, /2 道题的答案出处引用将被清理/)
  assert.match(cleanup, /将同时清理原始导入文件/)

  const blockedResidual = deleteImpact({
    status: 'undone',
    counts: { questions: 2, nodes: 1, edges: 1, documents: 0 },
    canDeleteContent: false,
    blockers: [{ kind: 'question', entityId: 'q1', label: '第 1 题', count: 1, message: '该题已有作答记录' }],
  })
  const blockedCleanup = importDeleteImpactNotes(undone, blockedResidual, 'record').join('\n')
  assert.match(blockedCleanup, /需先解除引用阻断/)
  assert.doesNotMatch(blockedCleanup, /将清理 4 项残留内容并删除导入记录/)

  const partialNotes = importDeleteImpactNotes(batch({ status: 'partial' }), deleteImpact({
    status: 'partial', counts: { questions: 0, nodes: 0, edges: 0, documents: 0 }, aiJobs: 0, fileExists: false,
  }), 'record').join('\n')
  assert.match(partialNotes, /仅删除导入记录/)
  assert.match(partialNotes, /将隐藏 0 个 AI 任务记录；已用额度不退回/)
})

test('delete result notice surfaces warnings, missing file removal and cleared answer references', () => {
  const base = {
    deletedContent: { questions: 0, nodes: 0, edges: 0, documents: 0 },
    clearedAnswerRefs: 0,
    hiddenAiJobs: 2,
    filesRemoved: true,
    warnings: [],
  }
  const clean = importDeleteResultNotice(base, { fileWasExpected: true })
  assert.equal(clean.warning, false)
  assert.equal(clean.title, '导入记录已删除')
  assert.deepEqual(clean.details, [])

  const failedFile = importDeleteResultNotice({ ...base, filesRemoved: false }, { fileWasExpected: true })
  assert.equal(failedFile.warning, true)
  assert.match(failedFile.title, /清理警告/)
  assert.match(failedFile.details[0], /记录已删除，但文件清理未完成或已跳过/)
  assert.match(failedFile.details[0], /原始导入文件可能仍保留/)

  const unexpectedMissingFile = importDeleteResultNotice({ ...base, filesRemoved: false }, { fileWasExpected: false })
  assert.equal(unexpectedMissingFile.warning, false)
  assert.deepEqual(unexpectedMissingFile.details, [])

  const warningOnly = importDeleteResultNotice({ ...base, warnings: ['记录已删除但文件清理被跳过'] }, { fileWasExpected: true })
  assert.equal(warningOnly.warning, true)
  assert.match(warningOnly.details.join('\n'), /文件清理被跳过/)

  const withWarningsAndRefs = importDeleteResultNotice({
    ...base,
    warnings: ['清理导入文件失败：EACCES', '清理导入文件失败：EACCES', '  '],
    filesRemoved: false,
    clearedAnswerRefs: 3,
  }, { fileWasExpected: true })
  assert.equal(withWarningsAndRefs.warning, true)
  assert.equal(withWarningsAndRefs.details.filter(line => line === '清理导入文件失败：EACCES').length, 1)
  assert.match(withWarningsAndRefs.details.join('\n'), /已清理 3 条答案出处引用/)

  const refsOnly = importDeleteResultNotice({ ...base, clearedAnswerRefs: 2 })
  assert.equal(refsOnly.warning, false)
  assert.deepEqual(refsOnly.details, ['已清理 2 条答案出处引用。'])
})
