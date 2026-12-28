import type {
  AiBudgetInfo, ImportBatch, ImportBatchStatus, ImportChunkFailure, ImportDeleteImpact, ImportDeleteResult,
  ImportEnrichment, ImportEnrichmentState, ImportPreview, ImportSourceRepairResult,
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
  blocked: { key: 'blocked', label: 'AI 服务异常 · 需处理', tone: 'error', icon: 'alert', attention: true },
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

export function isKnownEnrichmentState(state: unknown): state is ImportEnrichmentState {
  return state === 'queued' || state === 'running' || state === 'done' || state === 'partial' || state === 'failed'
}

export function isEnrichmentStateUnknown(enrichment?: ImportEnrichment | null): boolean {
  return Boolean(enrichment) && !isKnownEnrichmentState(enrichment!.state)
}

export function isEnrichmentActive(enrichment?: ImportEnrichment | null): boolean {
  return enrichment?.state === 'queued' || enrichment?.state === 'running'
}

/** Poll raw running jobs plus committed records whose post-commit AI enrichment is still active. */
export function isTrackedImportBatch(batch: ImportBatch): boolean {
  return isActiveImportStatus(batch.status) || isEnrichmentActive(batch.enrichment)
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

export function formatEstimatedCost(estimatedCost: number): string {
  const cost = Number.isFinite(estimatedCost) ? Math.max(0, estimatedCost) : 0
  return cost < 1 ? `￥${cost.toFixed(4)}` : `￥${cost.toFixed(2)}`
}

export function budgetSummary(info: AiBudgetInfo): string {
  return `${formatEstimatedCost(info.estimatedCost)} · 今日调用 ${safeCount(info.usedToday)} 次`
}

export function budgetGuidance(_info: AiBudgetInfo): string {
  return '按当前模型价格估算，实际账单以服务商为准。'
}

export function importSourceRepairAvailable(batch: ImportBatch): boolean {
  if (isEnrichmentActive(batch.enrichment)) return false
  const status = effectiveBatchStatus(batch)
  if (status !== 'committed' && status !== 'partial') return false
  const answers = batch.enrichment?.answers
  if (answers) {
    const total = safeCount(answers.total)
    const filled = safeCount(answers.filled)
    if (safeCount(answers.conflicts) + safeCount(answers.unresolved) > 0) return true
    if (total > 0) return filled < total
  }
  const progress = batch.progress
  return safeCount(progress?.unanswered) + safeCount(progress?.conflicts) > 0
}

export function importSourceRepairSummary(result: ImportSourceRepairResult): string {
  return `从原文匹配 ${safeCount(result.matched)} 题，修复 ${safeCount(result.updated)} 题，仍缺 ${safeCount(result.remaining)} 题`
}

export interface RetryEligibility {
  allowed: boolean
  reason: string
}

export function canRetry(batch: ImportBatch, _budget?: AiBudgetInfo | null): RetryEligibility {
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

const TERMINAL_IMPORT_DELETE_STATUSES: ReadonlySet<ImportBatchStatus> = new Set([
  'preview', 'preview_ready', 'partial', 'blocked', 'failed', 'cancelled', 'undone', 'committed',
])

export interface ImportDeleteAction {
  visible: boolean
  disabled: boolean
  terminal: boolean
  reason: string
}

export function importDeleteAction(batch: ImportBatch): ImportDeleteAction {
  const effective = effectiveBatchStatus(batch)
  const locked = isActiveImportStatus(batch.status) || effective === 'paused' || isActiveImportStatus(effective)
  if (locked) {
    return { visible: true, disabled: true, terminal: false, reason: '请先取消任务并等待收尾' }
  }
  if (isEnrichmentActive(batch.enrichment)) {
    return {
      visible: true,
      disabled: true,
      terminal: TERMINAL_IMPORT_DELETE_STATUSES.has(effective),
      reason: 'AI 补全进行中，请等待完成后再删除。',
    }
  }
  if (isEnrichmentStateUnknown(batch.enrichment)) {
    return {
      visible: true,
      disabled: true,
      terminal: TERMINAL_IMPORT_DELETE_STATUSES.has(effective),
      reason: 'AI 补全状态未知，请刷新导入列表后再删除。',
    }
  }
  return {
    visible: true,
    disabled: false,
    terminal: TERMINAL_IMPORT_DELETE_STATUSES.has(effective),
    reason: '',
  }
}

export interface ImportUndoAction {
  disabled: boolean
  reason: string
}

export function importUndoAction(batch: ImportBatch): ImportUndoAction {
  if (isEnrichmentActive(batch.enrichment)) {
    return { disabled: true, reason: 'AI 补全进行中，请等待完成后再撤销。' }
  }
  if (isEnrichmentStateUnknown(batch.enrichment)) {
    return { disabled: true, reason: 'AI 补全状态未知，请刷新导入列表后再撤销。' }
  }
  return { disabled: false, reason: '' }
}

export interface ImportCountValues {
  questions: number
  nodes: number
  edges: number
  documents: number
}

export function normalizeImportCounts(
  raw?: Partial<ImportCountValues> | null,
): ImportCountValues {
  return {
    questions: Math.max(0, Number(raw?.questions) || 0),
    nodes: Math.max(0, Number(raw?.nodes) || 0),
    edges: Math.max(0, Number(raw?.edges) || 0),
    documents: Math.max(0, Number(raw?.documents) || 0),
  }
}

/** Current counts for the card: liveCounts wins over the historical commit snapshot. */
export function importDisplayCounts(batch: ImportBatch): ImportCountValues {
  return normalizeImportCounts(batch.liveCounts ?? batch.counts)
}

export function importCountsTotal(raw?: Partial<ImportCountValues> | null): number {
  const counts = normalizeImportCounts(raw)
  return counts.questions + counts.nodes + counts.edges + counts.documents
}

/** True when live counts differ from the original import-time counts. */
export function importCountsHistoricalChanged(batch: ImportBatch): boolean {
  if (!batch.liveCounts || !batch.counts) return false
  const live = normalizeImportCounts(batch.liveCounts)
  const historical = normalizeImportCounts(batch.counts)
  return live.questions !== historical.questions
    || live.nodes !== historical.nodes
    || live.edges !== historical.edges
    || live.documents !== historical.documents
}

export type ImportDeleteMode = 'record' | 'content'

export interface ImportDeleteModePlan {
  mode: ImportDeleteMode
  removeContent: boolean
  cleanupResidual: boolean
  residualCount: number
  disabled: boolean
  reason: string
  buttonLabel: '永久删除记录' | '永久删除记录和内容'
}

function importDeleteIssue(impact: ImportDeleteImpact): string {
  for (const blocker of impact.blockers ?? []) {
    const message = String(blocker.message ?? '').trim()
    if (message) return message
  }
  for (const message of impact.messages ?? []) {
    const text = String(message ?? '').trim()
    if (text) return text
  }
  return ''
}

/**
 * Derive whether the selected deletion scope is allowed. Non-committed records
 * only delete the record; an undone record with live remnants is cleaned up
 * together when content deletion is allowed. Committed records can choose to
 * keep imported content (the recommended default) or remove it too.
 */
export function importDeleteModePlan(
  batch: ImportBatch,
  impact: ImportDeleteImpact,
  mode: ImportDeleteMode,
): ImportDeleteModePlan {
  const effective = effectiveBatchStatus(batch)
  const committed = effective === 'committed'
  const residualCount = importCountsTotal(impact.counts)
  const issue = importDeleteIssue(impact)

  if (!committed) {
    const cleanupResidual = effective === 'undone' && residualCount > 0
    const removeContent = cleanupResidual && impact.canDeleteContent
    let reason = ''
    if (mode !== 'record') {
      reason = '仅已导入记录可以选择同时删除导入内容。'
    } else if (!impact.canDeleteRecord) {
      reason = issue || '当前记录暂不能删除。'
    } else if (cleanupResidual && !impact.canDeleteContent) {
      reason = issue || '仍有残留内容，但受引用或任务收尾限制，暂不能一并清理。'
    }
    return {
      mode,
      removeContent,
      cleanupResidual,
      residualCount,
      disabled: Boolean(reason),
      reason,
      buttonLabel: removeContent ? '永久删除记录和内容' : '永久删除记录',
    }
  }

  if (mode === 'content') {
    let reason = ''
    if (!impact.canDeleteRecord) reason = issue || '当前记录暂不能删除。'
    else if (!impact.canDeleteContent) reason = issue || '存在引用或任务仍在收尾，不能同时删除导入内容。'
    return {
      mode,
      removeContent: true,
      cleanupResidual: false,
      residualCount,
      disabled: Boolean(reason),
      reason,
      buttonLabel: '永久删除记录和内容',
    }
  }

  return {
    mode: 'record',
    removeContent: false,
    cleanupResidual: false,
    residualCount,
    disabled: !impact.canDeleteRecord,
    reason: impact.canDeleteRecord ? '' : (issue || '当前记录暂不能删除。'),
    buttonLabel: '永久删除记录',
  }
}

export function filterTombstonedImports(
  items: ImportBatch[],
  tombstones: ReadonlySet<string>,
): ImportBatch[] {
  if (tombstones.size === 0) return items
  return items.filter(item => !tombstones.has(item.id))
}

/** Plan-specific impact text; generic server messages are deliberately not reused verbatim. */
export function importDeleteImpactNotes(
  batch: ImportBatch,
  impact: ImportDeleteImpact,
  mode: ImportDeleteMode,
): string[] {
  const plan = importDeleteModePlan(batch, impact, mode)
  const committed = effectiveBatchStatus(batch) === 'committed'
  const counts = normalizeImportCounts(impact.counts)
  const countText = `${counts.questions} 题、${counts.nodes} 个知识点、${counts.edges} 条关系、${counts.documents} 份资料`
  const notes: string[] = []
  if (committed) {
    if (plan.removeContent) {
      notes.push(`将同时删除本次导入现存内容（${countText}）并删除导入记录。`)
      if (impact.answerRefs > 0) notes.push(`${impact.answerRefs} 道题的答案出处引用将被清理（题目和答案正文保留）。`)
    } else {
      notes.push('仅删除导入记录：保留题目、知识点、关系、知识库资料及答案出处引用，不删除已导入内容。')
    }
  } else if (plan.cleanupResidual) {
    if (plan.removeContent) {
      notes.push(`将清理 ${plan.residualCount} 项残留内容并删除导入记录（${countText}）。`)
      if (impact.answerRefs > 0) notes.push(`${impact.answerRefs} 道题的答案出处引用将被清理（题目和答案正文保留）。`)
    } else {
      notes.push(`检测到 ${plan.residualCount} 项残留内容；需先解除引用阻断后才能一并清理并删除记录。`)
    }
  } else {
    notes.push('仅删除导入记录；未提交的解析结果不会保留到题库、知识树或知识库。')
    if (plan.residualCount > 0) notes.push(`本批次剩余的 ${plan.residualCount} 项内容将随记录一并清理。`)
  }
  if (plan.removeContent) {
    notes.push(importDeleteHistoryNote(impact.history))
    notes.push('删除后不可恢复；作答记录与错题不会保留。')
  }
  notes.push(`将隐藏 ${impact.aiJobs} 个 AI 任务记录；已产生的 AI 花费不会退回。`)
  if (impact.fileExists) notes.push('将同时清理原始导入文件。')
  return notes
}

export function importDeleteHistoryNote(history?: ImportDeleteImpact['history'] | null): string {
  const attempts = safeCount(history?.attempts)
  const wrongAttempts = safeCount(history?.wrongAttempts)
  const quizItems = safeCount(history?.quizItems)
  const quizzes = safeCount(history?.quizzes)
  if (attempts === 0 && quizItems === 0 && quizzes === 0) {
    return '不会删除作答记录或测验题目条目。'
  }
  return `将删除 ${attempts} 条作答记录（其中 ${wrongAttempts} 条答错）、${quizItems} 个测验题目条目；受影响的 ${quizzes} 场测验会重新计算，没有剩余题目的测验会被删除。`
}

export interface ImportDeleteResultNotice {
  warning: boolean
  title: string
  details: string[]
}

export function importDeleteResultNotice(
  result: Pick<ImportDeleteResult, 'warnings' | 'filesRemoved' | 'clearedAnswerRefs'>,
  options: { fileWasExpected?: boolean } = {},
): ImportDeleteResultNotice {
  const details: string[] = []
  const warnings = (result.warnings ?? [])
    .map(raw => String(raw ?? '').trim())
    .filter(Boolean)
  const fileWarning = options.fileWasExpected === true && result.filesRemoved === false
  if (fileWarning) details.push('记录已删除，但文件清理未完成或已跳过；原始导入文件可能仍保留。')
  for (const warning of warnings) {
    if (!details.includes(warning)) details.push(warning)
  }
  if (result.clearedAnswerRefs > 0) details.push(`已清理 ${result.clearedAnswerRefs} 条答案出处引用。`)
  const warning = fileWarning || warnings.length > 0
  return {
    warning,
    title: warning ? '导入记录已删除，但有清理警告' : '导入记录已删除',
    details,
  }
}

export function clampSimilarPerQuestion(value: unknown, fallback = 1): number {
  const parsed = typeof value === 'number'
    ? value
    : (typeof value === 'string' && value.trim() ? Number(value) : Number.NaN)
  const safe = Number.isFinite(parsed) ? parsed : fallback
  return Math.min(3, Math.max(0, Math.trunc(safe)))
}

export function defaultEnrichmentSimilarPerQuestion(enrichment?: ImportEnrichment | null): number {
  return clampSimilarPerQuestion(enrichment?.similar?.perQuestion, 1)
}

function safeCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0
}

export function enrichmentStageText(enrichment?: ImportEnrichment | null): string {
  if (!enrichment) return ''
  if (!isKnownEnrichmentState(enrichment.state)) return '状态未知'
  if (enrichment.state === 'queued') return '排队等待 AI 补全'
  if (enrichment.state === 'running') {
    if (enrichment.stage === 'classification') return '正在分类学科、题型并生成讲解'
    if (enrichment.stage === 'answers') return '正在两轮独立补答缺答案题'
    if (enrichment.stage === 'similar') return '正在生成相似题'
    return '正在补全答案、分类与相似题'
  }
  if (enrichment.state === 'done') return 'AI 补全完成'
  return 'AI 补全未全部完成'
}

export function enrichmentProgressSummary(enrichment?: ImportEnrichment | null): string {
  if (!enrichment) return ''
  if (!isKnownEnrichmentState(enrichment.state)) return '状态未知'
  const parts: string[] = []
  const classified = enrichment.classification && Number.isFinite(enrichment.classification.total)
    ? Math.min(
      safeCount(enrichment.classification.total),
      safeCount(enrichment.classification.updated) + safeCount(enrichment.classification.skipped),
    )
    : 0
  if (enrichment.answers && Number.isFinite(enrichment.answers.total)) {
    parts.push(`答案 ${safeCount(enrichment.answers.filled)}/${safeCount(enrichment.answers.total)}`)
  }
  if (enrichment.classification && Number.isFinite(enrichment.classification.total)) {
    parts.push(`分类 ${classified}/${safeCount(enrichment.classification.total)}`)
  }
  if (enrichment.similar && Number.isFinite(enrichment.similar.requested)) {
    parts.push(`相似题 ${safeCount(enrichment.similar.created)}/${safeCount(enrichment.similar.requested)}`)
  }
  if (enrichment.state === 'done') {
    return `补答 ${safeCount(enrichment.answers?.filled)} 题 · 分类 ${classified} 题 · 相似题 ${safeCount(enrichment.similar?.created)} 道`
  }
  if (parts.length > 0) return parts.join(' · ')
  return enrichmentStageText(enrichment)
}

export function enrichmentScopeSummary(similarPerQuestion: unknown): string {
  const similar = clampSimilarPerQuestion(similarPerQuestion, 1)
  return similar === 0
    ? '本次会对缺答案题进行两轮独立 AI 补答（两次一致才写入），并分类学科/题型、生成讲解与知识点；不生成相似题。'
    : `本次会对缺答案题进行两轮独立 AI 补答（两次一致才写入），并分类学科/题型、生成讲解与知识点；同时按每道原题生成 ${similar} 道相似题。`
}

export interface EnrichmentPresentation {
  state: ImportEnrichmentState | 'none' | 'unknown'
  active: boolean
  label: string
  tone: StatusTone
  icon: StatusIcon
  summary: string
  detail: string
}

export function enrichmentPresentation(enrichment?: ImportEnrichment | null): EnrichmentPresentation {
  if (!enrichment) {
    return { state: 'none', active: false, label: 'AI 补全', tone: 'neutral', icon: 'sparkles', summary: '', detail: '' }
  }
  if (!isKnownEnrichmentState(enrichment.state)) {
    return {
      state: 'unknown',
      active: false,
      label: '状态未知',
      tone: 'neutral',
      icon: 'info',
      summary: '状态未知，请刷新导入列表后查看。',
      detail: '',
    }
  }
  const active = isEnrichmentActive(enrichment)
  const budgetBlocked = Boolean(enrichment.budgetBlocked)
  let label = 'AI 补全中'
  let tone: StatusTone = 'ai'
  let icon: StatusIcon = 'sparkles'
  if (enrichment.state === 'done') {
    if (safeCount(enrichment.answers?.conflicts) > 0) {
      label = 'AI 补全完成 · 有答案冲突待复核'
      tone = 'warning'
      icon = 'alert'
    } else {
      label = 'AI 补全完成'
      tone = 'success'
      icon = 'check'
    }
  } else if (enrichment.state === 'partial') {
    label = budgetBlocked ? 'AI 补全服务异常' : 'AI 补全部分完成'
    tone = 'warning'
    icon = 'alert'
  } else if (enrichment.state === 'failed') {
    label = budgetBlocked ? 'AI 补全服务异常' : 'AI 补全失败'
    tone = 'error'
    icon = 'alert'
  }
  if (budgetBlocked) {
    label = 'AI 补全服务异常'
    if (enrichment.state === 'failed') {
      tone = 'error'
    } else if (!active) {
      tone = 'warning'
    }
    icon = 'alert'
  }
  const issues: string[] = []
  for (const raw of [
    enrichment.message, enrichment.error, enrichment.answers?.error,
    enrichment.classification?.error, enrichment.similar?.error,
  ]) {
    const text = String(raw ?? '').trim()
    if (text && !issues.includes(text)) issues.push(text)
  }
  let detail = ''
  if (budgetBlocked) {
    detail = 'AI 补全服务异常，请稍后重试 AI 补全。'
  } else if (enrichment.state === 'partial' || enrichment.state === 'failed') {
    detail = issues.join('；') || (enrichment.state === 'partial' ? '部分项目未完成，可重试补齐缺项。' : 'AI 补全失败，可稍后重试。')
  } else if (enrichment.state === 'done') {
    const extras: string[] = []
    if (safeCount(enrichment.answers?.conflicts) > 0) extras.push(`答案冲突 ${safeCount(enrichment.answers?.conflicts)} 题`)
    if (safeCount(enrichment.answers?.unresolved) > 0) extras.push(`未解决 ${safeCount(enrichment.answers?.unresolved)} 题`)
    extras.push(...issues)
    detail = extras.join('；')
  } else if (active) {
    detail = issues.join('；')
  }
  return {
    state: enrichment.state,
    active,
    label,
    tone,
    icon,
    summary: enrichmentProgressSummary(enrichment),
    detail,
  }
}

export interface EnrichmentTrigger {
  visible: boolean
  allowed: boolean
  label: string
  confirmLabel: string
  reason: string
}

export interface EnrichmentTriggerGuards {
  busy?: boolean
  previewBlocked?: boolean
}

export function enrichmentTrigger(
  batch: ImportBatch,
  _budget?: AiBudgetInfo | null,
  guards: EnrichmentTriggerGuards = {},
): EnrichmentTrigger {
  const committed = effectiveBatchStatus(batch) === 'committed'
  const liveQuestions = safeCount(batch.liveCounts?.questions)
  const enrichment = batch.enrichment
  const state = enrichment?.state
  const label = state === 'done' ? '重新 AI 补全' : (state === 'partial' || state === 'failed' ? '重试 AI 补全' : 'AI 补全')
  const confirmLabel = state === 'done'
    ? '重新 AI 补全'
    : (state === 'partial' || state === 'failed' ? '重试 AI 补全' : '开始 AI 补全')
  if (!committed) {
    return { visible: false, allowed: false, label, confirmLabel, reason: '仅已导入的记录可进行 AI 补全。' }
  }
  if (isEnrichmentActive(enrichment)) {
    return { visible: false, allowed: false, label: 'AI 补全中', confirmLabel: 'AI 补全中', reason: 'AI 补全正在进行中。' }
  }
  if (liveQuestions <= 0) {
    return { visible: false, allowed: false, label, confirmLabel, reason: '当前没有可进行 AI 补全的题目。' }
  }
  if (guards.busy) {
    return { visible: true, allowed: false, label, confirmLabel, reason: '当前导入任务进行中，完成后再补全' }
  }
  if (guards.previewBlocked) {
    return { visible: true, allowed: false, label, confirmLabel, reason: '请先完成或关闭识别预览，再开始 AI 补全' }
  }
  if (isEnrichmentStateUnknown(enrichment)) {
    return { visible: true, allowed: false, label, confirmLabel, reason: 'AI 补全状态未知，请刷新导入列表后再操作。' }
  }
  if ((state === 'partial' || state === 'failed') && enrichment?.retryable === false) {
    return {
      visible: true,
      allowed: false,
      label,
      confirmLabel,
      reason: enrichment.message || enrichment.error || '当前暂不能重试 AI 补全。',
    }
  }
  return { visible: true, allowed: true, label, confirmLabel, reason: '' }
}
