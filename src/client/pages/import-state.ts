import type {
  AiBudgetInfo, ImportBatch, ImportBatchStatus, ImportChunkFailure, ImportPreview,
} from '../../shared/types.ts'

export type StatusTone = 'neutral' | 'info' | 'warning' | 'error' | 'success' | 'ai'
export type StatusIcon = 'clock' | 'sparkles' | 'eye' | 'alert' | 'close' | 'check' | 'undo' | 'info'

export interface StatusPresentation {
  key: ImportBatchStatus
  label: string
  tone: StatusTone
  icon: StatusIcon
  attention: boolean
}

export const STATUS_META: Record<ImportBatchStatus, StatusPresentation> = {
  queued: { key: 'queued', label: '排队中', tone: 'info', icon: 'clock', attention: false },
  analyzing: { key: 'analyzing', label: 'AI 分析中', tone: 'ai', icon: 'sparkles', attention: false },
  answering: { key: 'answering', label: 'AI 补答校验中', tone: 'ai', icon: 'sparkles', attention: false },
  preview_ready: { key: 'preview_ready', label: '预览 · 待确认', tone: 'warning', icon: 'eye', attention: false },
  partial: { key: 'partial', label: '部分完成 · 需处理', tone: 'warning', icon: 'alert', attention: true },
  blocked: { key: 'blocked', label: '额度阻断 · 需处理', tone: 'error', icon: 'alert', attention: true },
  paused: { key: 'paused', label: '已暂停', tone: 'warning', icon: 'clock', attention: false },
  cancelled: { key: 'cancelled', label: '已取消', tone: 'neutral', icon: 'close', attention: false },
  preview: { key: 'preview', label: '预览 · 待确认', tone: 'warning', icon: 'eye', attention: false },
  committed: { key: 'committed', label: '已导入', tone: 'success', icon: 'check', attention: false },
  undone: { key: 'undone', label: '已撤销', tone: 'neutral', icon: 'undo', attention: false },
  failed: { key: 'failed', label: '解析失败 · 需处理', tone: 'error', icon: 'alert', attention: true },
}

export function statusMeta(status: ImportBatchStatus | ImportBatch): StatusPresentation {
  const key = typeof status === 'string' ? status : effectiveBatchStatus(status)
  return STATUS_META[key] ?? {
    key, label: String(key || '未知状态'), tone: 'neutral', icon: 'info', attention: false,
  }
}

export function isActiveImportStatus(status: ImportBatchStatus): boolean {
  return status === 'queued' || status === 'analyzing' || status === 'answering'
}

export function isActiveBatch(batch: ImportBatch): boolean {
  return isActiveImportStatus(batch.status)
}

export function hasActiveBatches(batches: ImportBatch[]): boolean {
  return batches.some(isActiveBatch)
}

/** Poll only raw running jobs, including ones whose pause request is still taking effect. */
export function isTrackedImportBatch(batch: ImportBatch): boolean {
  return isActiveImportStatus(batch.status)
}

export function nextBatchMutationVersion(current: number | undefined): number {
  return (current ?? 0) + 1
}

/** Guard for async batch reads such as getImportJob/preview opening. */
export function canApplyBatchAsyncResult(guard: {
  requestVersion: number; currentVersion: number
  requestSeq: number; currentSeq: number
  requestSpaceId: string; currentSpaceId: string
}): boolean {
  return guard.requestVersion === guard.currentVersion
    && guard.requestSeq === guard.currentSeq
    && guard.requestSpaceId === guard.currentSpaceId
}

/**
 * Older records can still say preview_ready even though their chunk progress is
 * incomplete. Treat those as partial/blocked everywhere in the UI.
 */
export function effectiveBatchStatus(batch: ImportBatch): ImportBatchStatus {
  if (batch.status === 'cancelled' && (batch.progress?.analyzedChunks ?? 0) > 0) return 'partial'
  if (batch.paused && isActiveImportStatus(batch.status)) return 'paused'
  if (batch.status !== 'preview_ready' && batch.status !== 'preview') return batch.status
  const progress = batch.progress
  if (!progress) return batch.status
  if (progress.budgetBlocked || progress.stage === 'blocked') return 'blocked'
  if (
    progress.stage === 'partial'
    || progressFailureCount(progress) > 0
    || (progress.totalChunks > 0 && progress.analyzedChunks < progress.totalChunks)
  ) return 'partial'
  return batch.status
}

export function isEffectivePartial(batch: ImportBatch): boolean {
  return effectiveBatchStatus(batch) === 'partial'
}

export interface PreviewCoverageView {
  total: number
  analyzed: number
  failed: number
  missing: number
  known: boolean
}

function progressFailureCount(progress: NonNullable<ImportBatch['progress']>): number {
  const indices = new Set<number>()
  for (const index of progress.failedChunks ?? []) indices.add(index)
  for (const index of progress.blockedChunks ?? []) indices.add(index)
  for (const failure of progress.chunkFailures ?? []) indices.add(failure.index)
  return indices.size
}

/** Prefer fresh job progress; fall back to the preview coverage stored on legacy records. */
export function previewCoverageInfo(preview: ImportPreview, batch?: ImportBatch | null): PreviewCoverageView {
  const progress = batch?.progress
  const useProgress = !!progress && (
    progress.totalChunks > 0 || progress.analyzedChunks > 0
    || (progress.failedChunks?.length ?? 0) > 0 || (progress.blockedChunks?.length ?? 0) > 0
    || (progress.chunkFailures?.length ?? 0) > 0
  )
  const total = Math.max(0, useProgress ? progress!.totalChunks : preview.coverage?.totalChunks ?? 0)
  const analyzedRaw = Math.max(0, useProgress ? progress!.analyzedChunks : preview.coverage?.analyzedChunks ?? 0)
  const analyzed = total > 0 ? Math.min(total, analyzedRaw) : analyzedRaw
  const failed = useProgress
    ? progressFailureCount(progress!)
    : new Set(preview.coverage?.failedChunks ?? []).size
  return { total, analyzed, failed, missing: Math.max(0, total - analyzed), known: total > 0 }
}

export function partialCoverageSummary(coverage: PreviewCoverageView): string {
  if (!coverage.known) return '缺少完整的资料块覆盖信息'
  const unfinished = Math.max(coverage.missing, coverage.failed)
  return unfinished > 0
    ? `已分析 ${coverage.analyzed}/${coverage.total} 块，仍有 ${unfinished} 块未完成`
    : `已分析 ${coverage.analyzed}/${coverage.total} 块，但该批次尚未完成最终确认`
}

export function isFullPreviewCoverage(preview: ImportPreview, batch?: ImportBatch | null): boolean {
  if (batch) {
    if (effectiveBatchStatus(batch) !== 'preview_ready' && effectiveBatchStatus(batch) !== 'preview') return false
  }
  const coverage = preview.coverage
  if (coverage) {
    if ((coverage.failedChunks?.length ?? 0) > 0) return false
    const total = Number.isFinite(coverage.totalChunks) ? coverage.totalChunks : undefined
    const analyzed = Number.isFinite(coverage.analyzedChunks) ? coverage.analyzedChunks : undefined
    if (total !== undefined && (analyzed === undefined || analyzed < total)) return false
  }
  const progress = batch?.progress
  if (progress) {
    if (progress.budgetBlocked || progress.stage === 'blocked' || progress.stage === 'partial') return false
    if (progressFailureCount(progress) > 0) return false
    const total = Number.isFinite(progress.totalChunks) ? progress.totalChunks : undefined
    const analyzed = Number.isFinite(progress.analyzedChunks) ? progress.analyzedChunks : undefined
    if (total !== undefined && (analyzed === undefined || analyzed < total)) return false
  }
  if (!batch) {
    // No batch/status to certify a legacy preview: require explicit full coverage when present.
    return !!coverage && !!coverage.totalChunks && coverage.totalChunks > 0
      && coverage.analyzedChunks === coverage.totalChunks && coverage.failedChunks.length === 0
  }
  // New records always carry progress/coverage and were checked above. A legacy
  // preview/preview_ready without either is accepted by store.importCommitState as complete.
  return true
}

/** Normal one-click confirmation matches store completeness rules (including legacy no-progress previews). */
export function canNormalConfirm(preview: ImportPreview, batch?: ImportBatch | null): boolean {
  return isFullPreviewCoverage(preview, batch)
}

/**
 * A partial commit is an explicit second-step choice for partial/legacy records
 * that still contain at least one completed chunk. failed/blocked never qualify.
 */
export function canPartialConfirm(preview: ImportPreview, batch?: ImportBatch | null): boolean {
  if (batch) {
    const effective = effectiveBatchStatus(batch)
    if (effective !== 'partial' && effective !== 'preview_ready' && effective !== 'preview') return false
  }
  if (isFullPreviewCoverage(preview, batch)) return false
  const hasContent = preview.questions.length + preview.nodes.length + preview.edges.length > 0
  if (!hasContent) return false
  const coverage = previewCoverageInfo(preview, batch)
  if (coverage.known) return coverage.analyzed > 0
  // Only a legacy preview/preview_ready without any evidence takes the normal path above.
  if (!batch) return false
  const effective = effectiveBatchStatus(batch)
  return effective === 'preview_ready' || effective === 'preview'
}

export function formatLocalReset(resetAt: string): string {
  const date = new Date(resetAt)
  if (Number.isNaN(date.getTime())) return '未知'
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${date.getMonth() + 1}月${date.getDate()}日 ${hh}:${mm}`
}

export function budgetSummary(info: AiBudgetInfo): string {
  const limit = Math.max(0, info.dailyLimit)
  const used = Math.max(0, info.usedToday)
  const remaining = Math.max(0, info.remainingToday)
  const reset = formatLocalReset(info.resetAt)
  if (limit <= 0) return `今日 AI 已关闭（每日上限 0），剩余 0；重置时间 ${reset}（本地时间）`
  return `今日 AI 已用 ${used}/${limit}，剩余 ${remaining}；重置时间 ${reset}（本地时间）`
}

export function budgetGuidance(info: AiBudgetInfo): string {
  if (info.remainingToday > 0 && info.dailyLimit > 0) return ''
  if (info.dailyLimit <= 0) return '今日 AI 已在设置中关闭，请去设置调整每日 AI 调用上限。'
  return '今日 AI 额度已用完，请等待额度重置，或去设置调整每日 AI 调用上限。'
}

export interface RetryEligibility {
  allowed: boolean
  reason: string
}

export function canRetry(batch: ImportBatch, budget: AiBudgetInfo | null): RetryEligibility {
  const effective = effectiveBatchStatus(batch)
  if (isActiveImportStatus(effective)) {
    return { allowed: false, reason: '任务正在进行中，请等待完成或先取消任务。' }
  }
  if (effective === 'paused') {
    return { allowed: false, reason: '任务已暂停，请先继续任务；暂停中的任务不能重试。' }
  }
  if (batch.retryable !== true) {
    return {
      allowed: false,
      reason: batch.retryReason?.trim() || '当前没有可重试的失败块，或缺少原始内容；请重新导入。',
    }
  }
  if (!budget) return { allowed: false, reason: '今日 AI 额度尚未获取，请刷新额度后再试。' }
  if (budget.dailyLimit <= 0 || budget.remainingToday <= 0) {
    return { allowed: false, reason: budgetGuidance(budget) || '今日 AI 额度已用完，请等待额度重置或去设置调整。' }
  }
  return { allowed: true, reason: '' }
}

/** Append/merge pages in order; an incoming item replaces any older value for the same id. */
export function mergeImportBatches(current: ImportBatch[], incoming: ImportBatch[]): ImportBatch[] {
  const incomingById = new Map(incoming.map(batch => [batch.id, batch]))
  const seen = new Set<string>()
  const result = current.map(batch => {
    seen.add(batch.id)
    return incomingById.get(batch.id) ?? batch
  })
  for (const batch of incoming) {
    if (seen.has(batch.id)) continue
    seen.add(batch.id)
    result.push(batch)
  }
  return result
}

export const MAX_EMPTY_IMPORT_PAGES = 5

/** Merge a cursor page and report how many previously unseen rows it added. */
export function mergeImportPage(
  current: ImportBatch[],
  incoming: ImportBatch[],
): { items: ImportBatch[]; added: number } {
  const items = mergeImportBatches(current, incoming)
  return { items, added: Math.max(0, items.length - current.length) }
}

export function shouldContinueImportPaging(added: number, hasMore: boolean, nextCursor?: string): boolean {
  return added === 0 && hasMore && Boolean(nextCursor)
}

/** Upsert a fresh job state: existing ids are replaced in place, new ids can be prepended. */
export function upsertImportBatch(current: ImportBatch[], batch: ImportBatch, prependNew = true): ImportBatch[] {
  if (current.some(item => item.id === batch.id)) {
    return current.map(item => (item.id === batch.id ? batch : item))
  }
  return prependNew ? [batch, ...current] : [...current, batch]
}

/** Refresh the first page without dropping older pages the user already loaded. */
export function mergeFirstPageBatches(current: ImportBatch[], firstPage: ImportBatch[]): ImportBatch[] {
  const firstIds = new Set(firstPage.map(batch => batch.id))
  return [...firstPage, ...current.filter(batch => !firstIds.has(batch.id))]
}

/**
 * Sort by chunk/page index and merge in failures known only from the legacy
 * failedChunks/blockedChunks index arrays.
 */
export function orderedChunkFailures(batch: ImportBatch): ImportChunkFailure[] {
  const progress = batch.progress
  if (!progress) return []
  const byIndex = new Map<number, ImportChunkFailure>()
  for (const failure of progress.chunkFailures ?? []) {
    if (!Number.isFinite(failure.index)) continue
    const message = String(failure.message ?? '').trim() || '未完成分析（无详细错误信息）'
    byIndex.set(failure.index, {
      index: failure.index,
      code: typeof failure.code === 'string' && failure.code.trim() ? failure.code.trim() : undefined,
      message,
    })
  }
  const indices = new Set<number>(byIndex.keys())
  for (const index of progress.failedChunks ?? []) if (Number.isFinite(index)) indices.add(index)
  for (const index of progress.blockedChunks ?? []) if (Number.isFinite(index)) indices.add(index)
  return [...indices].sort((a, b) => a - b).map(index => byIndex.get(index) ?? {
    index, message: '未完成分析（无详细错误信息）',
  })
}

export function chunkFailureLocation(batch: ImportBatch, index: number): string {
  const ordinal = Math.max(0, Math.floor(index)) + 1
  return batch.inputMode === 'pages' ? `第 ${ordinal} 页` : `第 ${ordinal} 块`
}
