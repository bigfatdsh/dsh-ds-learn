import React from 'react'
import { MAX_IMPORT_FILE_BYTES } from '../../shared/types.ts'
import {
  DEFAULT_IMPORT_UPLOAD_CHUNK_BYTES, createCrc32, createImportUploadSessionFromSummary, encodeImportUploadChunk,
} from '../../shared/import-upload.ts'
import type {
  AiBudgetInfo, ExplanationTarget, ImportBatch, ImportCapabilities, ImportCommitResult, ImportDeleteImpact, ImportJobState, ImportPreview,
  ImportProposalEdge, ImportProposalNode, ImportProposalQuestion,
  ImportSourceMode,
} from '../../shared/types.ts'
import { api } from '../api.ts'
import { useDsl } from '../app.tsx'
import { ExplanationModal, explanationTargetKey } from '../ExplanationModal.tsx'
import { Icon, type IconName } from '../icons.tsx'
import { MathText, plainPreview } from '../math.tsx'
import {
  Badge, Button, Card, EmptyState, IconButton, InlineNotice, Modal, PageHeader, SectionHeader, Spinner, cx,
} from '../ui.tsx'
import importCss from './import.css'
import {
  budgetGuidance, budgetSummary, canApplyBatchAsyncResult, canNormalConfirm, canPartialConfirm, canRetry,
  chunkFailureLocation, effectiveBatchStatus, isActiveBatch, isActiveImportStatus, isTrackedImportBatch,
  clampSimilarPerQuestion, defaultEnrichmentSimilarPerQuestion, enrichmentPresentation,
  enrichmentScopeSummary, enrichmentTrigger,
  filterTombstonedImports, importCountsHistoricalChanged, importCountsTotal, importDeleteAction,
  importDeleteImpactNotes, importDeleteModePlan, importDeleteResultNotice, importDisplayCounts,
  importSourceRepairAvailable, importSourceRepairSummary,
  importUndoAction, isEnrichmentActive, type ImportDeleteMode, type ImportDeleteResultNotice, mergeFirstPageBatches,
  MAX_EMPTY_IMPORT_PAGES, mergeImportBatches, mergeImportPage, nextBatchMutationVersion,
  orderedChunkFailures, partialCoverageSummary, previewCoverageInfo, shouldContinueImportPaging,
  statusMeta, upsertImportBatch,
  bytesToBase64, importAcceptValue, importCapabilityView, importFailureAdvice, importFileHint, normalizeImportMime,
  importSourceModeForFile, validateImportFileFormat,
} from './import-state.ts'

type ImportTab = 'file' | 'text' | 'link'
type BadgeTone = NonNullable<React.ComponentProps<typeof Badge>['tone']>

interface PreviewSelection {
  questions: Set<string>
  nodes: Set<string>
  edges: Set<string>
}

const MAX_FILE_BYTES = MAX_IMPORT_FILE_BYTES
/** Large files use chunked RPC uploads so Android WebViews never hold a full base64 copy. */
const CHUNK_UPLOAD_THRESHOLD_BYTES = 1024 * 1024

const TEXT_PLACEHOLDER = [
  '1. 题干……',
  'A. 选项一',
  'B. 选项二',
  'C. 选项三',
  'D. 选项四',
  '答案：B',
  '解析：……',
  '',
  '2. 下一题……',
].join('\n')

const IMPORT_TABS: Array<{ id: ImportTab; label: string; hint: string; icon: IconName }> = [
  { id: 'file', label: '文件', hint: 'Word、PDF、Excel、CSV、Markdown、TXT、JSON', icon: 'file' },
  { id: 'text', label: '文本', hint: '粘贴题目、答案与解析', icon: 'edit' },
  { id: 'link', label: '链接', hint: 'DeepSeek 分享链接', icon: 'link' },
]

const QUESTION_TYPE_LABEL: Record<string, string> = {
  single: '单选', multiple: '多选', true_false: '判断', fill: '填空',
  numeric: '数值', short: '简答', calculation: '计算', essay: '论述',
}

const NODE_KIND_LABEL: Record<string, string> = {
  concept: '概念', mistake: '错因', technique: '方法', formula: '公式',
  pitfall: '易错点', example: '例题', link: '关联', other: '其他',
}

const RELATION_LABEL: Record<string, string> = {
  prerequisite: '前置', contains: '包含', related: '相关', contrast: '对比', applies: '应用',
}

const SOURCE_KIND_META: Record<string, { label: string; icon: IconName }> = {
  file: { label: '文件', icon: 'file' },
  share: { label: '分享链接', icon: 'link' },
  text: { label: '粘贴文本', icon: 'edit' },
}

type BatchControlAction = 'pause' | 'resume' | 'retry' | 'cancel'
type LoadBatchesMode = 'initial' | 'manual' | 'poll'
const IMPORT_PAGE_SIZE = 20

function errorText(error: unknown, fallback: string): string {
  const message = (error as { message?: unknown } | null | undefined)?.message
  return typeof message === 'string' && message.trim() ? message : fallback
}

function importControlErrorText(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown } | null | undefined)?.code
  if (code === 'IMPORT_BUSY') return '上一轮任务仍在收尾，请稍后重试；已刷新任务状态。'
  return importFailureAdvice(error, fallback).message
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function formatDateTime(iso?: string): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

function validateFile(file: File, capabilities?: ImportCapabilities | null): string | null {
  const formatProblem = validateImportFileFormat(file, capabilities)
  if (formatProblem) return formatProblem
  if (file.size > MAX_FILE_BYTES) {
    return `文件大小 ${formatBytes(file.size)}，超过 42 MB 上限，请拆分后再导入。`
  }
  if (file.size === 0) return '这个文件是空的，请换一个文件。'
  return null
}

const FILE_READ_TIMEOUT_MS = 90_000

function readFileAsArrayBuffer(file: Blob): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    let settled = false
    let reader: FileReader | undefined
    const done = (fn: (value: ArrayBuffer) => void, value: ArrayBuffer): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    const fail = (message: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new Error(message))
    }
    const timer = setTimeout(() => {
      fail('读取本地文件超时，请重试或换一个更小的文件。')
      try { reader?.abort() } catch { /* ignore */ }
    }, FILE_READ_TIMEOUT_MS)
    if (typeof file.arrayBuffer === 'function') {
      file.arrayBuffer().then(
        buffer => done(resolve, buffer),
        () => fail('读取本地文件失败，请重试。'),
      )
      return
    }
    try { reader = new FileReader() } catch { fail('当前环境无法读取本地文件，请更换浏览器或宿主。'); return }
    reader.onerror = () => fail('读取本地文件失败，请重试。')
    reader.onabort = () => fail('读取本地文件中止，请重试。')
    reader.onload = () => {
      if (reader?.result instanceof ArrayBuffer) done(resolve, reader.result)
      else fail('读取本地文件失败，请重试。')
    }
    try { reader.readAsArrayBuffer(file) } catch { fail('读取本地文件失败，请重试。') }
  })
}

async function readFileAsBase64(file: File): Promise<string> {
  try {
    return bytesToBase64(new Uint8Array(await readFileAsArrayBuffer(file)))
  } catch (error) {
    throw error instanceof Error ? error : new Error('读取本地文件失败，请重试。')
  }
}

function safeChunkUploadName(fileName: string): string {
  let base = String(fileName || 'upload')
    .replace(/^.*[\\/]/, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim()
    .replace(/[. ]+$/g, '')
  if (!base) base = 'upload'
  const dot = base.lastIndexOf('.')
  let stem = dot > 0 ? base.slice(0, dot) : base
  let extension = dot > 0 ? base.slice(dot) : ''
  if (extension.length > 16) { stem = base; extension = '' }
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem)) stem = `_${stem}`
  return `${stem.slice(0, Math.max(1, 160 - extension.length))}${extension}`
}

async function startImportWithChunks(
  spaceId: string,
  file: File,
  options: {
    fileName: string; mime: string; sourceMode: ImportSourceMode
    onProgress?: (sent: number, total: number) => void
    isStale?: () => boolean
  },
): Promise<ImportJobState> {
  const chunkSize = DEFAULT_IMPORT_UPLOAD_CHUNK_BYTES
  const crc = createCrc32()
  for (let offset = 0; offset < file.size; offset += chunkSize) {
    if (options.isStale?.()) throw new Error('上传已取消。')
    const bytes = new Uint8Array(await readFileAsArrayBuffer(file.slice(offset, Math.min(offset + chunkSize, file.size))))
    crc.update(bytes)
  }
  const session = createImportUploadSessionFromSummary(
    { size: file.size, checksum: crc.hex() },
    { fileName: options.fileName, mime: options.mime, sourceMode: options.sourceMode, chunkSize },
  )
  let sent = 0
  try {
    for (let index = 0; index < session.chunkCount; index += 1) {
      if (options.isStale?.()) throw new Error('上传已取消。')
      const offset = index * session.chunkSize
      const length = Math.min(session.chunkSize, session.size - offset)
      const bytes = new Uint8Array(await readFileAsArrayBuffer(file.slice(offset, offset + length)))
      const encoded = encodeImportUploadChunk(bytes, 0, bytes.length)
      const payload = {
        uploadId: session.uploadId,
        index,
        base64: encoded.base64,
        checksum: encoded.checksum,
        ...(index === 0 ? {
          fileName: session.fileName, mime: session.mime, size: session.size,
          chunkSize: session.chunkSize, chunkCount: session.chunkCount, sourceMode: options.sourceMode,
        } : {}),
      }
      let lastError: unknown
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          await api.uploadImportChunk(spaceId, payload)
          lastError = undefined
          break
        } catch (error) {
          lastError = error
          if (attempt >= 3 || options.isStale?.()) break
          await new Promise(resolve => setTimeout(resolve, 250 * attempt))
        }
      }
      if (lastError) throw lastError
      sent += 1
      options.onProgress?.(sent, session.chunkCount)
    }
    if (options.isStale?.()) throw new Error('上传已取消。')
    return await api.startImport(spaceId, {
      uploadId: session.uploadId, uploadChecksum: session.checksum, qualityMode: 'quality',
    })
  } catch (error) {
    void api.cancelImportUpload(spaceId, session.uploadId).catch(() => {})
    throw error
  }
}

function sourceKindMeta(kind: string): { label: string; icon: IconName } {
  return SOURCE_KIND_META[kind] ?? { label: kind || '未知来源', icon: 'file' }
}

function engineMeta(engine: ImportPreview['engine']): { label: string; tone: BadgeTone; icon: IconName; title: string } {
  if (engine === 'ai') {
    return { label: 'AI 解析', tone: 'ai', icon: 'sparkles', title: '题目、答案、题型与知识点全部由 AI 解析生成，Host 只做格式校验与保存。' }
  }
  if (engine === 'pending') {
    return { label: '等待 AI 解析', tone: 'warning', icon: 'clock', title: 'AI 当前不可用或解析失败；原文已保留，没有使用本地规则替代。' }
  }
  if (engine === 'mixed') {
    return { label: '旧版导入数据', tone: 'info', icon: 'file', title: '这是旧版本地解析与 AI 混合生成的预览数据。' }
  }
  return { label: '旧版本地规则数据', tone: 'info', icon: 'file', title: '旧版本导入留下的本地规则解析数据；新导入不再使用本地语义解析。' }
}

function answerSourceMeta(
  source: ImportProposalQuestion['answerSource'],
  status?: ImportProposalQuestion['answerStatus'],
): { label: string; tone: BadgeTone; icon: IconName; title: string } | null {
  if (status === 'conflict' && source !== 'ai_conflict') {
    return { label: '题型/答案冲突', tone: 'error', icon: 'alert', title: '题型、答案与选项集合不一致；原始标注已保留，不用于自动判分，请人工确认。' }
  }
  if (source === 'ai_verified') return { label: 'AI 补答 · 已校验', tone: 'success', icon: 'check', title: '答案缺失，由 AI 在相同原文上下文下两次独立解答，结果一致且通过题型校验。' }
  if (source === 'ai_adjudicated') return { label: 'AI 复核确认', tone: 'success', icon: 'sparkles', title: 'AI 复核裁决高置信确认，已通过校验并写入答案；可人工编辑。' }
  if (source === 'ai_conflict') return { label: 'AI 补答 · 冲突', tone: 'error', icon: 'alert', title: '两次独立 AI 解答不一致；没有写入答案，不用于自动判分，请人工复核。' }
  if (source === 'material_matched') return { label: '文件答案区 · 已匹配', tone: 'success', icon: 'link', title: '按题号/章节自动匹配同一份文件答案区的条目，并已通过题型格式校验。' }
  if (source === 'knowledge_matched') return { label: '知识库匹配', tone: 'success', icon: 'book', title: '从已有知识库检索并确认是同一道题的答案，附原文出处。' }
  if (source === 'missing') return { label: '缺答案', tone: 'warning', icon: 'edit', title: '材料没有提供答案。提交后会由 AI 两轮独立解答并校验；也可人工补充。' }
  if (source === 'material') return { label: '材料答案', tone: 'neutral', icon: 'file', title: '答案来自导入材料原文，AI 不会覆盖它。' }
  if (source === 'manual') return { label: '人工答案', tone: 'neutral', icon: 'edit', title: '答案由人工编辑填写。' }
  return null
}

function answerRefSummary(ref: string | undefined): string {
  if (!ref) return ''
  try {
    const r = JSON.parse(ref)
    if (r.matchedFrom === 'knowledge_base') return `《${r.knowledgeDocTitle || '知识库资料'}》${typeof r.knowledgeOrdinal === 'number' ? ` · 第 ${r.knowledgeOrdinal + 1} 段` : ''}${r.recallScore ? ` · 相关度 ${r.recallScore}` : ''}`
    if (r.matchedFrom === 'file_answer_key') return `${r.keySection ? `${r.keySection} · ` : ''}答案区第 ${r.keyLabel || '?'} 题${typeof r.sourceChunkIndex === 'number' ? ` · 原第 ${r.sourceChunkIndex + 1} 块` : ''}`
  } catch { /* ignore malformed provenance */ }
  return ''
}

function emptySelection(): PreviewSelection {
  return { questions: new Set<string>(), nodes: new Set<string>(), edges: new Set<string>() }
}

function selectionFromPreview(preview: ImportPreview): PreviewSelection {
  return {
    questions: new Set(preview.questions.filter(item => item.selected !== false).map(item => item.key)),
    nodes: new Set(preview.nodes.filter(item => item.selected !== false).map(item => item.key)),
    edges: new Set(preview.edges.filter(item => item.selected !== false).map(item => item.key)),
  }
}

function effectiveSelectionFromPreview(preview: ImportPreview, selection: PreviewSelection): {
  questionKeys: string[]; nodeKeys: string[]; edgeKeys: string[]
} {
  const questionKeys = preview.questions.filter(item => selection.questions.has(item.key)).map(item => item.key)
  const nodeKeys = preview.nodes.filter(item => selection.nodes.has(item.key)).map(item => item.key)
  const selectedNodeKeys = new Set(nodeKeys)
  const edgeKeys = preview.edges
    .filter(item => selection.edges.has(item.key) && selectedNodeKeys.has(item.fromKey) && selectedNodeKeys.has(item.toKey))
    .map(item => item.key)
  return { questionKeys, nodeKeys, edgeKeys }
}

function SelectAllCheck({ total, selected, label, onChange }: {
  total: number; selected: number; label: string; onChange: (next: boolean) => void
}) {
  const ref = React.useRef<HTMLInputElement>(null)
  const all = total > 0 && selected >= total
  const some = selected > 0 && selected < total
  React.useEffect(() => {
    if (ref.current) ref.current.indeterminate = some
  }, [some])
  return (
    <label className="dsl-check dsl-import-allcheck">
      <input
        ref={ref}
        type="checkbox"
        checked={all}
        disabled={total === 0}
        onChange={event => onChange(event.target.checked)}
        aria-label={all ? `取消全选${label}` : `全选${label}`}
      />
      <span>{all ? '取消全选' : '全选'}</span>
    </label>
  )
}

function PrefixBadge({ children, tone = 'info' }: { children: React.ReactNode; tone?: BadgeTone }) {
  return <Badge tone={tone}>{children}</Badge>
}

function PreviewBody({ preview, selection, onChange, batch, onExplainQuestion, explainDisabled = false }: {
  preview: ImportPreview
  selection: PreviewSelection
  onChange: (next: PreviewSelection) => void
  batch?: ImportBatch | null
  onExplainQuestion: (question: ImportProposalQuestion) => void
  explainDisabled?: boolean
}) {
  const engine = engineMeta(preview.engine)
  const kind = sourceKindMeta(preview.sourceKind)
  const qTotal = preview.questions.length
  const nTotal = preview.nodes.length
  const eTotal = preview.edges.length
  const effectiveStatus = batch ? effectiveBatchStatus(batch) : null
  const stateMeta = effectiveStatus ? statusMeta(effectiveStatus) : null
  const coverage = previewCoverageInfo(preview, batch)
  const normalConfirm = canNormalConfirm(preview, batch)
  const blockedOrFailed = effectiveStatus === 'failed' || effectiveStatus === 'blocked'
  const noAnalyzedChunks = coverage.known && coverage.analyzed === 0
  const nodeTitles = new Map<string, string>(preview.nodes.map(node => [node.key, node.title || node.key] as [string, string]))
  // Text fallback imports may only provide the transcript; keep the excerpt visible either way.
  const previewExcerpt = preview.textPreview || (preview.transcript ?? '').slice(0, 1800)

  const withGroup = (group: keyof PreviewSelection, value: Set<string>): PreviewSelection => {
    if (group === 'questions') return { ...selection, questions: value }
    if (group === 'nodes') return { ...selection, nodes: value }
    return { ...selection, edges: value }
  }
  const toggleOne = (group: keyof PreviewSelection, key: string, checked: boolean) => {
    const next = new Set(selection[group])
    if (checked) next.add(key)
    else next.delete(key)
    onChange(withGroup(group, next))
  }
  const setAll = (group: keyof PreviewSelection, keys: string[], checked: boolean) => {
    onChange(withGroup(group, new Set(checked ? keys : [])))
  }

  return (
    <div className="dsl-import-preview">
      <div className="dsl-import-preview-summary">
        <div className="dsl-import-preview-badges">
          <Badge tone="info" icon={kind.icon}>{kind.label}</Badge>
          {stateMeta ? <Badge tone={stateMeta.tone} icon={stateMeta.icon}>{stateMeta.label}</Badge> : null}
          <Badge tone={engine.tone} icon={engine.icon} title={engine.title}>{engine.label}</Badge>
          {coverage.known ? (
            <Badge tone={coverage.failed > 0 ? 'warning' : 'ai'} icon="layers"
              title="整份材料被分成多块后逐块交给 AI 分析；未分析块不会用本地规则猜测。">
              已分析 {coverage.analyzed}/{coverage.total} 块{coverage.failed > 0 ? ` · 未完成 ${coverage.failed} 块` : ''}
            </Badge>
          ) : null}
        </div>
        {preview.documentPlan ? (
          <div className="dsl-import-docplan">
            <Icon name="book" size={16} />
            <span>
              提交时同时保存到知识库：<strong>{preview.documentPlan.title}</strong>
              <span className="dsl-import-docplan-meta">
                {preview.documentPlan.kind === 'file' ? '文件' : preview.documentPlan.kind === 'share' ? 'DeepSeek 会话' : '粘贴文本'} · {preview.documentPlan.chunkCount} 块
                {preview.documentPlan.charCount ? ` · ${preview.documentPlan.charCount.toLocaleString('zh-CN')} 字` : ''}
                {preview.documentPlan.tags.length > 0 ? ` · 标签：${preview.documentPlan.tags.join('、')}` : ''}
              </span>
            </span>
          </div>
        ) : null}
        <p className="dsl-import-preview-summary-text">
          {preview.summary || `识别 ${qTotal} 道题、${nTotal} 个知识点、${eTotal} 条关系。`}
        </p>
        <p className="dsl-import-preview-tip">
          {blockedOrFailed
            ? '当前批次未完整完成，不能确认导入。请先重试失败块或重新导入资料。'
            : noAnalyzedChunks
              ? '当前没有已完成的分析块，不能确认导入。请关闭后重试失败块或重新导入资料。'
              : normalConfirm
                ? '核对下面的识别结果，取消勾选不想导入的条目。确认前不会写入题库或知识库；确认时会原子保存完整资料、所选题目、知识点和关系；关闭弹窗后可用页面上的「继续核对」回来。'
                : coverage.known
                  ? `当前预览不完整：${partialCoverageSummary(coverage)}。默认不能直接确认；如确需保留已完成内容，请在底部勾选“仅导入已完成部分”。未完成部分不会导入，也不会用本地规则补全。`
                  : '当前旧记录缺少完整的资料块覆盖信息，默认不能直接确认；如确需保留现有内容，请在底部勾选“仅导入已完成部分”。'}
        </p>
      </div>

      {blockedOrFailed ? (
        <InlineNotice tone="error" icon="alert">
          <strong>{effectiveStatus === 'blocked' ? 'AI 服务异常：' : '解析失败或未完成：'}</strong>
          {coverage.known ? `已分析 ${coverage.analyzed}/${coverage.total} 块，未完成 ${coverage.failed} 块。` : ''}
          当前结果不能确认导入；请查看最近导入卡片中的失败原因，并重试或重新导入。
        </InlineNotice>
      ) : noAnalyzedChunks ? (
        <InlineNotice tone="error" icon="alert">
          <strong>没有可导入内容：</strong>
          {`已分析 ${coverage.analyzed}/${coverage.total} 块${coverage.failed > 0 ? `，未完成 ${coverage.failed} 块。` : '。'}`}
          {coverage.failed > 0 ? '请重试失败块，待 AI 完成分析后再确认导入。' : '请关闭后重新导入资料。'}
        </InlineNotice>
      ) : !normalConfirm ? (
        <InlineNotice tone="warn" icon="alert">
          <strong>当前识别结果不完整：</strong>
          {coverage.known
            ? `${partialCoverageSummary(coverage)}。当前预览仅包含已完成内容；未完成部分不会导入，也不会用本地规则补全。`
            : '这条旧记录没有提供完整的资料块覆盖信息。当前预览只能作为部分结果核对，未完成部分不会导入，也不会用本地规则补全。'}
        </InlineNotice>
      ) : null}

      {preview.warnings.length > 0 ? (
        <InlineNotice tone="warn">
          <ul className="dsl-import-warn-list">
            {preview.warnings.map((warning, index) => <li key={index}>{warning}</li>)}
          </ul>
        </InlineNotice>
      ) : null}

      {previewExcerpt ? (
        <details className="dsl-import-origin">
          <summary>查看原文片段<span className="dsl-import-origin-meta">前 {previewExcerpt.length} 个字符</span></summary>
          <pre className="dsl-import-origin-pre">{previewExcerpt}</pre>
        </details>
      ) : null}

      <section className="dsl-import-pick-section" aria-labelledby="dsl-import-pick-q-title">
        <div className="dsl-import-pick-head">
          <div className="dsl-import-pick-heading">
            <h3 id="dsl-import-pick-q-title" className="dsl-import-pick-title">题目<span className="dsl-import-pick-total">{qTotal}</span></h3>
            <span className="dsl-import-pick-count">已选 {selection.questions.size} / {qTotal}</span>
          </div>
          {qTotal > 0 ? (
            <SelectAllCheck
              total={qTotal}
              selected={selection.questions.size}
              label="题目"
              onChange={checked => setAll('questions', preview.questions.map(item => item.key), checked)}
            />
          ) : null}
        </div>
        {qTotal === 0 ? (
          <p className="dsl-import-pick-empty">AI 尚未从这份资料中解析出题目。若警告提示模型不可用或解析失败，请稍后重试；不会用本地规则代替。</p>
        ) : (
          <div className="dsl-import-picks">
            {preview.questions.map((question, index) => (
              <QuestionPick
                key={`${question.key}-${index}`}
                question={question}
                checked={selection.questions.has(question.key)}
                onToggle={checked => toggleOne('questions', question.key, checked)}
                onExplain={() => onExplainQuestion(question)}
                explainDisabled={explainDisabled}
              />
            ))}
          </div>
        )}
      </section>

      <section className="dsl-import-pick-section" aria-labelledby="dsl-import-pick-n-title">
        <div className="dsl-import-pick-head">
          <div className="dsl-import-pick-heading">
            <h3 id="dsl-import-pick-n-title" className="dsl-import-pick-title">知识点<span className="dsl-import-pick-total">{nTotal}</span></h3>
            <span className="dsl-import-pick-count">已选 {selection.nodes.size} / {nTotal}</span>
          </div>
          {nTotal > 0 ? (
            <SelectAllCheck
              total={nTotal}
              selected={selection.nodes.size}
              label="知识点"
              onChange={checked => setAll('nodes', preview.nodes.map(item => item.key), checked)}
            />
          ) : null}
        </div>
        {nTotal === 0 ? (
          <p className="dsl-import-pick-empty">AI 尚未从这份资料中解析出知识点。题目仍可单独导入；若模型解析失败请稍后重试。</p>
        ) : (
          <div className="dsl-import-picks">
            {preview.nodes.map((node, index) => (
              <NodePick
                key={`${node.key}-${index}`}
                node={node}
                checked={selection.nodes.has(node.key)}
                onToggle={checked => toggleOne('nodes', node.key, checked)}
              />
            ))}
          </div>
        )}
      </section>

      <section className="dsl-import-pick-section" aria-labelledby="dsl-import-pick-e-title">
        <div className="dsl-import-pick-head">
          <div className="dsl-import-pick-heading">
            <h3 id="dsl-import-pick-e-title" className="dsl-import-pick-title">关系<span className="dsl-import-pick-total">{eTotal}</span></h3>
            <span className="dsl-import-pick-count">已选 {selection.edges.size} / {eTotal}</span>
          </div>
          {eTotal > 0 ? (
            <SelectAllCheck
              total={eTotal}
              selected={selection.edges.size}
              label="关系"
              onChange={checked => setAll('edges', preview.edges.map(item => item.key), checked)}
            />
          ) : null}
        </div>
        {eTotal > 0 ? <p className="dsl-import-pick-note">关系需要两端知识点都被勾选才会写入知识树；取消其中一端，关系会自动跳过。</p> : null}
        {eTotal === 0 ? (
          <p className="dsl-import-pick-empty">没有识别到知识点之间的关系。</p>
        ) : (
          <div className="dsl-import-picks">
            {preview.edges.map((edge, index) => (
              <EdgePick
                key={`${edge.key}-${index}`}
                edge={edge}
                fromTitle={nodeTitles.get(edge.fromKey) ?? edge.fromKey}
                toTitle={nodeTitles.get(edge.toKey) ?? edge.toKey}
                checked={selection.edges.has(edge.key)}
                onToggle={checked => toggleOne('edges', edge.key, checked)}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  )
}

function QuestionPick({ question, checked, onToggle, onExplain, explainDisabled }: {
  question: ImportProposalQuestion; checked: boolean; onToggle: (checked: boolean) => void
  onExplain: () => void
  explainDisabled: boolean
}) {
  const typeLabel = QUESTION_TYPE_LABEL[String(question.type ?? '')] ?? '题目'
  const answerMeta = answerSourceMeta(question.answerSource, question.answerStatus)
  const inputId = React.useId()
  return (
    <div className={cx('dsl-import-pick', 'dsl-import-pick--with-action', checked && 'is-checked')}>
      <input
        id={inputId}
        type="checkbox"
        className="dsl-import-pick-check"
        checked={checked}
        onChange={event => onToggle(event.target.checked)}
        aria-label={`选择题目 ${question.key}`}
      />
      <label htmlFor={inputId} className="dsl-import-pick-body">
        <div className="dsl-import-pick-meta">
          <span className="dsl-import-key dsl-mono">{question.key}</span>
          <Badge tone="info">{typeLabel}</Badge>
          {answerMeta ? <Badge tone={answerMeta.tone} icon={answerMeta.icon} title={answerMeta.title}>{answerMeta.label}</Badge> : null}
          {typeof question.confidence === 'number' ? (
            <span className={cx('dsl-import-confidence', question.confidence < 0.6 && 'is-low')}>
              置信度 {Math.round(question.confidence * 100)}%
            </span>
          ) : null}
          {question.warning ? <Badge tone="warning" icon="alert">待检查</Badge> : null}
        </div>
        <div className="dsl-import-q-stem">
          <MathText text={question.content || '（题干为空）'} />
        </div>
        {question.options && question.options.length > 0 ? (
          <ul className="dsl-import-options" aria-label="选项">
            {question.options.map(option => (
              <li key={option.key} className="dsl-import-option">
                <span className="dsl-import-option-key dsl-mono">{option.key}</span>
                <div className="dsl-import-option-text"><MathText text={option.text} /></div>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="dsl-import-answers">
          <div className={cx('dsl-import-answer-row', !question.answerText && 'is-missing')}>
            <span className="dsl-import-answer-label">答案</span>
            <div className="dsl-import-answer-value">
              {question.answerText ? <MathText text={question.answerText} /> : '未识别到明确答案'}
            </div>
          </div>
          {question.explanation ? (
            <div className="dsl-import-answer-row">
              <span className="dsl-import-answer-label">解析</span>
              <div className="dsl-import-answer-value"><MathText text={question.explanation} /></div>
            </div>
          ) : null}
          {question.answerSource === 'ai_verified' && question.answerReasoning ? (
            <div className="dsl-import-answer-row">
              <span className="dsl-import-answer-label">AI 推导</span>
              <div className="dsl-import-answer-value"><MathText text={question.answerReasoning} /></div>
            </div>
          ) : null}
          {(question.answerSource === 'material_matched' || question.answerSource === 'knowledge_matched') && question.answerEvidence ? (
            <div className="dsl-import-answer-row">
              <span className="dsl-import-answer-label">答案依据</span>
              <div className="dsl-import-answer-value"><MathText text={question.answerEvidence} /></div>
            </div>
          ) : null}
          {(question.answerSource === 'material_matched' || question.answerSource === 'knowledge_matched') && answerRefSummary(question.answerRef) ? (
            <div className="dsl-import-answer-row">
              <span className="dsl-import-answer-label">匹配来源</span>
              <span className="dsl-import-answer-value">{answerRefSummary(question.answerRef)}</span>
            </div>
          ) : null}
        </div>
        {question.warning ? (
          <div className="dsl-import-pick-warning">
            <Icon name="alert" size={13} />
            <span>{question.warning}</span>
          </div>
        ) : null}
      </label>
      <div className="dsl-import-pick-actions">
        <Button
          variant="secondary"
          size="sm"
          icon="sparkles"
          className="dsl-import-explain-btn"
          disabled={explainDisabled}
          onClick={onExplain}
          aria-label={`查看详细解析：${question.key}`}
        >
          查看详细解析
        </Button>
      </div>
    </div>
  )
}

function NodePick({ node, checked, onToggle }: {
  node: ImportProposalNode; checked: boolean; onToggle: (checked: boolean) => void
}) {
  const kindLabel = NODE_KIND_LABEL[String(node.kind ?? '')] ?? '知识点'
  return (
    <label className={cx('dsl-import-pick', checked && 'is-checked')}>
      <input
        type="checkbox"
        className="dsl-import-pick-check"
        checked={checked}
        onChange={event => onToggle(event.target.checked)}
        aria-label={`选择知识点 ${node.title || node.key}`}
      />
      <div className="dsl-import-pick-body">
        <div className="dsl-import-pick-meta">
          <span className="dsl-import-key dsl-mono">{node.key}</span>
          <Badge tone="accent">{kindLabel}</Badge>
          {typeof node.confidence === 'number' ? (
            <span className={cx('dsl-import-confidence', node.confidence < 0.6 && 'is-low')}>
              置信度 {Math.round(node.confidence * 100)}%
            </span>
          ) : null}
        </div>
        <div className="dsl-import-node-title">{node.title || '（未命名知识点）'}</div>
        {node.summary ? <div className="dsl-import-node-summary">{plainPreview(node.summary, 180)}</div> : null}
      </div>
    </label>
  )
}

function EdgePick({ edge, fromTitle, toTitle, checked, onToggle }: {
  edge: ImportProposalEdge; fromTitle: string; toTitle: string; checked: boolean; onToggle: (checked: boolean) => void
}) {
  const relationLabel = RELATION_LABEL[String(edge.relation ?? '')] ?? String(edge.relation || '关联')
  return (
    <label className={cx('dsl-import-pick', checked && 'is-checked')}>
      <input
        type="checkbox"
        className="dsl-import-pick-check"
        checked={checked}
        onChange={event => onToggle(event.target.checked)}
        aria-label={`选择关系 ${edge.key}`}
      />
      <div className="dsl-import-pick-body">
        <div className="dsl-import-edge-line">
          <span className="dsl-import-key dsl-mono">{edge.key}</span>
          <span className="dsl-import-edge-node" title={`知识点 key：${edge.fromKey}`}>{fromTitle}</span>
          <span className="dsl-import-edge-arrow" aria-hidden="true"><Icon name="arrowRight" size={14} /></span>
          <span className="dsl-import-edge-node" title={`知识点 key：${edge.toKey}`}>{toTitle}</span>
          <Badge tone="info">{relationLabel}</Badge>
        </div>
      </div>
    </label>
  )
}

function BatchRow({
  batch, budget, onUndo, onDelete, onEnrich, onOpenReady, onControl, onRepairSource,
  repairingSource, repairSourceError, controlAction, busy, previewBusy, previewOpenForBatch,
}: {
  batch: ImportBatch; budget: AiBudgetInfo | null; onUndo: (batch: ImportBatch) => void
  onDelete: (batch: ImportBatch) => void
  onEnrich: (batch: ImportBatch) => void
  onOpenReady?: (batch: ImportBatch) => void
  onControl?: (batch: ImportBatch, action: BatchControlAction) => void
  onRepairSource?: (batch: ImportBatch) => void
  repairingSource?: boolean
  repairSourceError?: string | null
  controlAction?: BatchControlAction | null
  busy: boolean
  previewBusy: boolean
  previewOpenForBatch: boolean
}) {
  const kind = sourceKindMeta(batch.sourceKind)
  const effectiveStatus = effectiveBatchStatus(batch)
  const status = statusMeta(effectiveStatus)
  const displayCounts = importDisplayCounts(batch)
  const hasCounts = batch.liveCounts !== undefined || batch.counts !== undefined
  const historicalChanged = importCountsHistoricalChanged(batch)
  const deleteAction = importDeleteAction(batch)
  const undoAction = importUndoAction(batch)
  const enrichmentView = batch.enrichment ? enrichmentPresentation(batch.enrichment) : null
  const enrichmentAction = enrichmentTrigger(batch, budget, {
    busy,
    previewBlocked: previewBusy || previewOpenForBatch,
  })
  const showEnrichment = effectiveStatus === 'committed' && (enrichmentView !== null || enrichmentAction.visible)
  const controlling = controlAction !== undefined && controlAction !== null
  const deleteBlockReason = deleteAction.disabled
    ? deleteAction.reason
    : busy
      ? '当前导入任务进行中，完成或点“后台运行”后再删除。'
      : previewBusy
        ? '正在读取识别预览，请稍后再删除。'
        : previewOpenForBatch
          ? '请先关闭当前识别预览，再删除导入记录。'
          : controlling
            ? '当前操作进行中，请稍后。'
            : ''
  const progress = batch.progress
  const failures = orderedChunkFailures(batch)
  const analyzedChunks = progress?.analyzedChunks ?? 0
  const totalChunks = progress?.totalChunks ?? 0
  const isFailed = effectiveStatus === 'failed'
  const isBlocked = effectiveStatus === 'blocked'
  const isPartial = effectiveStatus === 'partial'
  const isAttention = status.attention
  const isRunning = isActiveImportStatus(effectiveStatus)
  const isPaused = effectiveStatus === 'paused'
  const retry = canRetry(batch, budget)
  const showRepairSource = onRepairSource !== undefined
    && !isEnrichmentActive(batch.enrichment)
    && importSourceRepairAvailable(batch)
  const showRetryButton = onControl !== undefined && (isAttention ? batch.retryable === true : isRunning)
  const summaryText = batch.summary?.trim()
  const error = batch.error?.trim()
  const attentionTitle = isFailed
    ? '需要处理：解析失败'
    : isBlocked
      ? '需要处理：AI 服务异常'
      : '需要处理：部分完成'
  const attentionMessage = isFailed
    ? 'AI 未能完成资料分析，当前没有可确认的导入结果。请查看原因后重试可重试的失败块，或重新导入。'
    : isBlocked
      ? `AI 服务调用失败或中止，分析尚未完成。${progress?.callsUsed != null ? `本次已调用 ${progress.callsUsed} 次 AI。` : ''}${totalChunks > 0 ? `已分析 ${analyzedChunks}/${totalChunks} 块。` : ''}`
      : totalChunks > 0
        ? Math.max(0, totalChunks - analyzedChunks) > 0
          ? `已分析 ${analyzedChunks}/${totalChunks} 块，仍有 ${Math.max(0, totalChunks - analyzedChunks)} 块未完成。当前仅保留已完成内容，未完成部分不会自动补全。`
          : `已分析 ${analyzedChunks}/${totalChunks} 块，但该批次尚未完成最终确认，当前仅保留已完成内容。`
        : '当前识别结果不完整，部分资料未完成分析；未完成部分不会自动补全。'
  return (
    <article className={cx('dsl-import-batch', `is-${effectiveStatus}`)}>
      <span className="dsl-import-batch-icon" aria-hidden="true"><Icon name={kind.icon} size={18} /></span>
      <div className="dsl-import-batch-main">
        <div className="dsl-import-batch-titleline">
          <h3 className="dsl-import-batch-name" title={batch.sourceName}>{batch.sourceName || '未命名资料'}</h3>
          <PrefixBadge>{kind.label}</PrefixBadge>
          <Badge tone={status.tone} icon={status.icon}>{status.label}</Badge>
        </div>
        {isAttention ? (
          <div className={cx('dsl-import-batch-attention', `is-${effectiveStatus}`)} role="alert">
            <Icon name="alert" size={15} />
            <div className="dsl-import-batch-attention-body">
              <strong>{attentionTitle}</strong>
              <p>{attentionMessage}</p>
              {error ? <p className="dsl-import-batch-failure-summary">{error}</p> : null}
              {failures.length > 0 ? (
                <details className="dsl-import-batch-failures">
                  <summary>查看 {failures.length} 个未完成块的错误详情</summary>
                  <ul>
                    {failures.map(failure => (
                      <li key={failure.index}>
                        <span className="dsl-import-failure-location">{chunkFailureLocation(batch, failure.index)}</span>
                        {failure.code ? <code className="dsl-import-failure-code">{failure.code}</code> : null}
                        <span className="dsl-import-failure-message">{failure.message}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </div>
          </div>
        ) : (
          <p className="dsl-import-batch-summary">{summaryText || '（没有摘要）'}</p>
        )}
        {progress && (!hasCounts || isAttention || isRunning) ? (
          <div className="dsl-import-batch-progress">
            {progress.message && !isAttention ? <span>{progress.message}</span> : null}
            <span>已分析 {analyzedChunks}/{totalChunks} 块</span>
            {failures.length > 0 ? (
              <span className={isAttention ? 'dsl-import-batch-progress-failed' : undefined}>未完成 {failures.length} 块</span>
            ) : null}
            {progress.budgetBlocked && progress.callsUsed != null ? (
              <span>本次已调用 {progress.callsUsed} 次 AI</span>
            ) : null}
            {progress.retryCount ? <span>已重试 {progress.retryCount} 次</span> : null}
            {progress.matchedFile ? <span>文件答案区匹配 {progress.matchedFile} 题</span> : null}
            {progress.matchedKnowledge ? <span>知识库匹配 {progress.matchedKnowledge} 题</span> : null}
            {progress.answered ? <span>AI 补答 {progress.answered} 题</span> : null}
          </div>
        ) : null}
        <div className="dsl-import-batch-meta">
          <span className="dsl-import-batch-date"><Icon name="clock" size={13} /> {formatDateTime(batch.createdAt) || '时间未知'}</span>
          {hasCounts ? (
            <span className="dsl-import-counts">
              <span><b>{displayCounts.questions}</b> 题</span>
              <span><b>{displayCounts.nodes}</b> 个知识点</span>
              <span><b>{displayCounts.edges}</b> 条关系</span>
              {displayCounts.documents ? <span><b>{displayCounts.documents}</b> 份资料</span> : null}
            </span>
          ) : (
            <span>尚未入库</span>
          )}
          {historicalChanged && batch.counts ? (
            <span className="dsl-import-counts-snapshot">
              导入时：{batch.counts.questions} 题 · {batch.counts.nodes} 个知识点 · {batch.counts.edges} 条关系{batch.counts.documents ? ` · ${batch.counts.documents} 份资料` : ''}
            </span>
          ) : null}
        </div>
        {showEnrichment ? (
          <div
            id={`dsl-import-enrichment-${batch.id}`}
            tabIndex={-1}
            className={cx('dsl-import-enrichment', enrichmentView && `is-${enrichmentView.state}`)}
          >
            <div className="dsl-import-enrichment-main">
              {enrichmentView ? (
                <Badge tone={enrichmentView.tone} icon={enrichmentView.icon}>{enrichmentView.label}</Badge>
              ) : null}
              <span className="dsl-import-enrichment-summary">
                {enrichmentView ? enrichmentView.summary : '可补全缺答案题、分类并生成相似题。'}
              </span>
              {enrichmentView?.detail ? <span className="dsl-import-enrichment-detail">{enrichmentView.detail}</span> : null}
              {enrichmentAction.visible && !enrichmentAction.allowed && enrichmentAction.reason ? (
                <span className="dsl-import-enrichment-detail dsl-import-enrichment-reason">{enrichmentAction.reason}</span>
              ) : null}
            </div>
            {enrichmentAction.visible ? (
              <Button
                variant="secondary"
                size="sm"
                icon="sparkles"
                className="dsl-import-enrichment-btn"
                disabled={!enrichmentAction.allowed || controlling || previewBusy || previewOpenForBatch}
                title={!enrichmentAction.allowed
                  ? enrichmentAction.reason
                  : previewBusy || previewOpenForBatch ? '请先完成或关闭识别预览，再开始 AI 补全。' : undefined}
                onClick={() => onEnrich(batch)}
              >
                {enrichmentAction.label}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="dsl-import-batch-action">
        {onControl && isRunning ? (
          <Button variant="ghost" size="sm" icon="pause" loading={controlAction === 'pause'} disabled={controlling && controlAction !== 'pause'} onClick={() => onControl(batch, 'pause')}>暂停</Button>
        ) : null}
        {onControl && isPaused ? (
          <Button variant="ghost" size="sm" icon="play" loading={controlAction === 'resume'} disabled={controlling && controlAction !== 'resume'} onClick={() => onControl(batch, 'resume')}>继续</Button>
        ) : null}
        {onOpenReady && (effectiveStatus === 'preview_ready' || effectiveStatus === 'preview' || isAttention) ? (
          <Button variant="secondary" size="sm" icon="eye" disabled={controlling} onClick={() => onOpenReady(batch)}>{isAttention ? '查看结果' : '查看预览'}</Button>
        ) : null}
        {showRetryButton ? (
          <Button
            variant={retry.allowed ? 'primary' : 'secondary'}
            size="sm"
            icon="refresh"
            loading={controlAction === 'retry'}
            disabled={!retry.allowed || (controlling && controlAction !== 'retry')}
            title={!retry.allowed ? retry.reason : undefined}
            onClick={() => onControl?.(batch, 'retry')}
          >
            重试失败块
          </Button>
        ) : null}
        {showRepairSource ? (
          <Button
            variant="secondary"
            size="sm"
            icon="refresh"
            loading={repairingSource}
            disabled={repairingSource || controlling}
            title={repairingSource ? '正在从原文修复缺题…' : undefined}
            onClick={() => onRepairSource?.(batch)}
          >
            从原文修复缺题
          </Button>
        ) : null}
        {effectiveStatus === 'committed' ? (
          <Button
            variant="secondary"
            size="sm"
            icon="undo"
            disabled={undoAction.disabled || controlling}
            title={undoAction.disabled ? undoAction.reason : undefined}
            onClick={() => onUndo(batch)}
          >
            撤销
          </Button>
        ) : null}
        {onControl && (isRunning || isPaused) ? (
          <Button
            variant="ghost"
            size="sm"
            icon="close"
            loading={controlAction === 'cancel'}
            disabled={controlling && controlAction !== 'cancel'}
            onClick={() => onControl(batch, 'cancel')}
          >
            取消
          </Button>
        ) : null}
        {deleteAction.visible ? (
          <Button
            variant="secondary"
            size="sm"
            icon="trash"
            className="dsl-import-batch-delete"
            disabled={Boolean(deleteBlockReason)}
            title={deleteBlockReason || '删除这条导入记录'}
            onClick={() => onDelete(batch)}
          >
            删除
          </Button>
        ) : null}
        {(isAttention || isRunning) && !retry.allowed ? (
          <p className="dsl-import-batch-reason">{retry.reason}</p>
        ) : null}
        {repairSourceError ? (
          <p className="dsl-import-batch-reason dsl-import-repair-error" role="alert">{repairSourceError}</p>
        ) : null}
        {deleteBlockReason ? (
          <p className="dsl-import-batch-reason dsl-import-batch-delete-hint">{deleteBlockReason}</p>
        ) : null}
        {effectiveStatus === 'committed' && undoAction.disabled ? (
          <p className="dsl-import-batch-reason dsl-import-batch-undo-hint">{undoAction.reason}</p>
        ) : null}
      </div>
    </article>
  )
}

export function ImportPage() {
  const dsl = useDsl()
  const { activeSpace, refreshKey, invalidate, toast, navigate } = dsl

  const [tab, setTab] = React.useState<ImportTab>('file')
  const [file, setFile] = React.useState<File | null>(null)
  const [dragOver, setDragOver] = React.useState(false)
  const [text, setText] = React.useState('')
  const [link, setLink] = React.useState('')
  const [entryError, setEntryError] = React.useState<string | null>(null)
  const [entryNotice, setEntryNotice] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState<ImportTab | null>(null)
  const [busyLabel, setBusyLabel] = React.useState('')
  const [jobState, setJobState] = React.useState<ImportJobState | null>(null)
  const [capabilities, setCapabilities] = React.useState<ImportCapabilities | null>(null)
  const [capabilitiesLoading, setCapabilitiesLoading] = React.useState(true)
  const [capabilitiesError, setCapabilitiesError] = React.useState<string | null>(null)
  const [sourceMode, setSourceMode] = React.useState<ImportSourceMode>('auto')
  const [modeSuggestion, setModeSuggestion] = React.useState<ImportSourceMode | null>(null)

  const [preview, setPreview] = React.useState<ImportPreview | null>(null)
  const [previewBatch, setPreviewBatch] = React.useState<ImportBatch | null>(null)
  const [previewOpen, setPreviewOpen] = React.useState(false)
  const [explanationRequest, setExplanationRequest] = React.useState<{
    target: ExplanationTarget
    questionType?: ImportProposalQuestion['type']
    subject?: string
    restorePreviewBatchId?: string
  } | null>(null)
  const [selection, setSelection] = React.useState<PreviewSelection>(() => emptySelection())
  const [allowPartialImport, setAllowPartialImport] = React.useState(false)
  const [generateAiSimilar, setGenerateAiSimilar] = React.useState(true)
  const [committing, setCommitting] = React.useState(false)
  const [commitError, setCommitError] = React.useState<string | null>(null)

  const [batches, setBatches] = React.useState<ImportBatch[]>([])
  const [batchesTotal, setBatchesTotal] = React.useState(0)
  const [hasMoreBatches, setHasMoreBatches] = React.useState(false)
  const [nextCursor, setNextCursor] = React.useState<string | undefined>(undefined)
  const [batchesLoading, setBatchesLoading] = React.useState(true)
  const [batchesRefreshing, setBatchesRefreshing] = React.useState(false)
  const [loadingMore, setLoadingMore] = React.useState(false)
  const [batchesError, setBatchesError] = React.useState<string | null>(null)
  const [loadMoreError, setLoadMoreError] = React.useState<string | null>(null)
  const [pollTick, setPollTick] = React.useState(0)
  const [pollFailures, setPollFailures] = React.useState(0)
  const [batchControlBusy, setBatchControlBusy] = React.useState<Record<string, BatchControlAction>>({})

  const [budget, setBudget] = React.useState<AiBudgetInfo | null>(null)
  const [budgetLoading, setBudgetLoading] = React.useState(true)
  const [budgetError, setBudgetError] = React.useState<string | null>(null)

  const [undoTarget, setUndoTarget] = React.useState<ImportBatch | null>(null)
  const [undoError, setUndoError] = React.useState<string | null>(null)
  const [undoing, setUndoing] = React.useState(false)

  const [deleteTarget, setDeleteTarget] = React.useState<ImportBatch | null>(null)
  const [deleteImpact, setDeleteImpact] = React.useState<ImportDeleteImpact | null>(null)
  const [deleteImpactLoading, setDeleteImpactLoading] = React.useState(false)
  const [deleteImpactError, setDeleteImpactError] = React.useState<string | null>(null)
  const [deleteMode, setDeleteMode] = React.useState<ImportDeleteMode>('record')
  const [deleting, setDeleting] = React.useState(false)
  const [deleteError, setDeleteError] = React.useState<string | null>(null)
  const [deleteNotice, setDeleteNotice] = React.useState<(ImportDeleteResultNotice & { sourceName: string }) | null>(null)
  const [openingPreviewIds, setOpeningPreviewIds] = React.useState<Set<string>>(new Set())
  const [enrichTarget, setEnrichTarget] = React.useState<ImportBatch | null>(null)
  const [enrichSimilar, setEnrichSimilar] = React.useState(1)
  const [enrichSubmitting, setEnrichSubmitting] = React.useState(false)
  const [enrichError, setEnrichError] = React.useState<string | null>(null)
  const [enrichFocusId, setEnrichFocusId] = React.useState<string | null>(null)

  const [lastResult, setLastResult] = React.useState<ImportCommitResult | null>(null)
  const [repairSourceBusy, setRepairSourceBusy] = React.useState<Record<string, boolean>>({})
  const [repairSourceErrors, setRepairSourceErrors] = React.useState<Record<string, string>>({})
  const uiMutationBusy = busy !== null || Object.keys(batchControlBusy).length > 0

  const fileInputRef = React.useRef<HTMLInputElement>(null)
  const dropzoneRef = React.useRef<HTMLDivElement>(null)
  const resultRef = React.useRef<HTMLDivElement>(null)
  const spaceIdRef = React.useRef(activeSpace.id)
  const previewSeqRef = React.useRef(0)
  const capabilitiesSeqRef = React.useRef(0)
  const listSeqRef = React.useRef(0)
  const moreSeqRef = React.useRef(0)
  const budgetSeqRef = React.useRef(0)
  const controlLocksRef = React.useRef<Set<string>>(new Set())
  const previewLoadLocksRef = React.useRef<Set<string>>(new Set())
  const jobsPollSeqRef = React.useRef(0)
  const pollRunningRef = React.useRef(false)
  const batchMutationVersionRef = React.useRef<Map<string, number>>(new Map())
  const deleteImpactSeqRef = React.useRef(0)
  const deletedBatchIdsRef = React.useRef<Set<string>>(new Set())
  const enrichSubmitLockRef = React.useRef<string | null>(null)
  const repairSourceLocksRef = React.useRef<Set<string>>(new Set())
  const batchesRef = React.useRef<ImportBatch[]>(batches)
  const hasMoreBatchesRef = React.useRef(hasMoreBatches)
  const nextCursorRef = React.useRef<string | undefined>(nextCursor)
  const previewRef = React.useRef<ImportPreview | null>(preview)
  const previewOpenRef = React.useRef(previewOpen)
  spaceIdRef.current = activeSpace.id
  batchesRef.current = batches
  hasMoreBatchesRef.current = hasMoreBatches
  nextCursorRef.current = nextCursor
  previewRef.current = preview
  previewOpenRef.current = previewOpen

  // Switching learning space: drop every transient UI state so nothing from the previous space leaks in.
  React.useEffect(() => {
    previewSeqRef.current += 1
    listSeqRef.current += 1
    moreSeqRef.current += 1
    budgetSeqRef.current += 1
    controlLocksRef.current.clear()
    previewLoadLocksRef.current.clear()
    jobsPollSeqRef.current += 1
    batchMutationVersionRef.current.clear()
    deleteImpactSeqRef.current += 1
    deletedBatchIdsRef.current.clear()
    enrichSubmitLockRef.current = null
    repairSourceLocksRef.current.clear()
    setDragOver(false)
    setEntryError(null)
    setEntryNotice(null)
    setFile(null)
    setText('')
    setLink('')
    setBusy(null)
    setBusyLabel('')
    setJobState(null)
    setPreview(null)
    setPreviewBatch(null)
    setPreviewOpen(false)
    setExplanationRequest(null)
    setRepairSourceBusy({})
    setRepairSourceErrors({})
    setSelection(emptySelection())
    setAllowPartialImport(false)
    setCommitError(null)
    setCommitting(false)
    setBatchControlBusy({})
    setUndoTarget(null)
    setUndoError(null)
    setUndoing(false)
    setDeleteTarget(null)
    setDeleteImpact(null)
    setDeleteImpactLoading(false)
    setDeleteImpactError(null)
    setDeleteMode('record')
    setDeleting(false)
    setDeleteError(null)
    setDeleteNotice(null)
    setOpeningPreviewIds(new Set())
    setEnrichTarget(null)
    setEnrichSimilar(1)
    setEnrichSubmitting(false)
    setEnrichError(null)
    setEnrichFocusId(null)
    setLastResult(null)
    setBatches([])
    setBatchesTotal(0)
    setHasMoreBatches(false)
    setNextCursor(undefined)
    setBatchesError(null)
    setLoadMoreError(null)
    setBatchesLoading(true)
    setBatchesRefreshing(false)
    setLoadingMore(false)
    setPollFailures(0)
    setPollTick(0)
    setBudget(null)
    setBudgetError(null)
    setBudgetLoading(true)
  }, [activeSpace.id])

  const loadBudget = React.useCallback(async (quiet = false) => {
    const seq = ++budgetSeqRef.current
    if (!quiet) setBudgetLoading(true)
    if (!quiet) setBudgetError(null)
    try {
      const next = await api.getAiBudget()
      if (seq !== budgetSeqRef.current) return
      setBudget(next)
      setBudgetError(null)
    } catch (error) {
      if (seq !== budgetSeqRef.current) return
      setBudget(null)
      setBudgetError(errorText(error, '读取今日 AI 花费失败，请稍后重试。'))
    } finally {
      if (seq === budgetSeqRef.current) setBudgetLoading(false)
    }
  }, [])

  const loadCapabilities = React.useCallback(async () => {
    const requestSpaceId = spaceIdRef.current
    const seq = ++capabilitiesSeqRef.current
    setCapabilitiesLoading(true)
    setCapabilitiesError(null)
    try {
      const next = await api.importCapabilities(requestSpaceId)
      if (seq !== capabilitiesSeqRef.current || spaceIdRef.current !== requestSpaceId) return
      setCapabilities(next)
      setCapabilitiesError(null)
    } catch (error) {
      if (seq !== capabilitiesSeqRef.current || spaceIdRef.current !== requestSpaceId) return
      setCapabilities(null)
      setCapabilitiesError(errorText(error, '读取当前设备的解析能力失败，请重试。'))
      setSourceMode('auto')
      setModeSuggestion(null)
    } finally {
      if (seq === capabilitiesSeqRef.current && spaceIdRef.current === requestSpaceId) setCapabilitiesLoading(false)
    }
  }, [])

  // Capability preflight: reset on space change, ignore stale responses, and never block the
  // import flow — without an answer the UI stays on `auto` and lets the backend decide.
  React.useEffect(() => {
    capabilitiesSeqRef.current += 1
    setCapabilities(null)
    setCapabilitiesError(null)
    setCapabilitiesLoading(true)
    setSourceMode('auto')
    setModeSuggestion(null)
    void loadCapabilities()
    return () => { capabilitiesSeqRef.current += 1 }
  }, [activeSpace.id, loadCapabilities])

  // If capabilities arrive after a file was picked (e.g. an unsupported HEIC), drop it and
  // explain why instead of letting the picker look valid until submission.
  React.useEffect(() => {
    if (!capabilities || !file) return
    const problem = validateFile(file, capabilities)
    if (!problem) return
    setFile(null)
    setEntryError(problem)
  }, [capabilities, file])

  React.useEffect(() => {
    if (!capabilities) return
    if (importCapabilityView(capabilities).textModeAvailable) return
    setSourceMode(previous => (previous === 'text' ? 'auto' : previous))
  }, [capabilities])

  const batchVersion = (batchId: string): number => batchMutationVersionRef.current.get(batchId) ?? 0

  const bumpBatchVersion = (batchId: string): number => {
    const next = nextBatchMutationVersion(batchVersion(batchId))
    batchMutationVersionRef.current.set(batchId, next)
    return next
  }

  const applyLocalBatchUpdate = (batch: ImportBatch, prependNew = true) => {
    if (batch.spaceId !== spaceIdRef.current) return
    if (deletedBatchIdsRef.current.has(batch.id)) return
    bumpBatchVersion(batch.id)
    jobsPollSeqRef.current += 1
    const current = filterTombstonedImports(batchesRef.current, deletedBatchIdsRef.current)
    const existed = current.some(item => item.id === batch.id)
    const next = upsertImportBatch(current, batch, prependNew)
    batchesRef.current = next
    setBatches(next)
    if (!existed) setBatchesTotal(total => total + 1)
  }

  const loadBatches = React.useCallback(async (mode: LoadBatchesMode = 'manual') => {
    const requestSpaceId = activeSpace.id
    const seq = ++listSeqRef.current
    if (mode !== 'poll') {
      moreSeqRef.current += 1
      setLoadingMore(false)
      setLoadMoreError(null)
    }
    if (mode === 'initial') setBatchesLoading(true)
    setBatchesRefreshing(true)
    if (mode !== 'poll') setBatchesError(null)
    try {
      const page = await api.listImportsPage(requestSpaceId, { limit: IMPORT_PAGE_SIZE })
      if (seq !== listSeqRef.current || spaceIdRef.current !== requestSpaceId) return
      const incoming = filterTombstonedImports(Array.isArray(page.items) ? page.items : [], deletedBatchIdsRef.current)
      const total = Number.isFinite(page.total) ? Math.max(0, page.total) : incoming.length
      const previous = filterTombstonedImports(batchesRef.current, deletedBatchIdsRef.current)
      const preserveExisting = mode === 'poll' && previous.length > 0
      const incomingIds = new Set(incoming.map(batch => batch.id))
      const preservedTracked = mode === 'poll'
        ? []
        : previous.filter(batch => isTrackedImportBatch(batch) && !incomingIds.has(batch.id))
      const mergedRaw = preserveExisting
        ? mergeFirstPageBatches(previous, incoming)
        : [...incoming, ...preservedTracked]
      const merged = filterTombstonedImports(mergedRaw, deletedBatchIdsRef.current)

      setBatches(merged)
      batchesRef.current = merged
      setBatchesTotal(Math.max(total, merged.length))
      if (preserveExisting) {
        const complete = merged.length >= total
        const oldCursor = nextCursorRef.current
        const hadMore = hasMoreBatchesRef.current && Boolean(oldCursor)
        const canMore = !complete && (hadMore || Boolean(page.hasMore && page.nextCursor))
        const cursor = hadMore && oldCursor ? oldCursor : page.nextCursor
        setHasMoreBatches(canMore)
        setNextCursor(canMore ? cursor : undefined)
        hasMoreBatchesRef.current = canMore
        nextCursorRef.current = canMore ? cursor : undefined
      } else {
        const canMore = Boolean(page.hasMore && page.nextCursor)
        setHasMoreBatches(canMore)
        setNextCursor(page.nextCursor)
        hasMoreBatchesRef.current = canMore
        nextCursorRef.current = page.nextCursor
      }
      setBatchesError(null)
      setPollFailures(0)
    } catch (error) {
      if (seq !== listSeqRef.current || spaceIdRef.current !== requestSpaceId) return
      setBatchesError(errorText(error, '加载导入记录失败，请重试。'))
      setPollFailures(count => count + 1)
    } finally {
      if (seq === listSeqRef.current && spaceIdRef.current === requestSpaceId) {
        setBatchesLoading(false)
        setBatchesRefreshing(false)
      }
    }
  }, [activeSpace.id])

  const repairImportSource = async (batch: ImportBatch) => {
    const batchId = batch.id
    if (repairSourceLocksRef.current.has(batchId)) return
    const latestBatch = batchesRef.current.find(item => item.id === batchId) ?? batch
    if (isEnrichmentActive(latestBatch.enrichment)) return
    repairSourceLocksRef.current.add(batchId)
    const requestSpaceId = spaceIdRef.current
    setRepairSourceBusy(prev => ({ ...prev, [batchId]: true }))
    setRepairSourceErrors(prev => {
      if (!(batchId in prev)) return prev
      const next = { ...prev }
      delete next[batchId]
      return next
    })
    try {
      const result = await api.repairImportSource(requestSpaceId, batchId)
      if (spaceIdRef.current !== requestSpaceId) return
      toast(importSourceRepairSummary(result), 'success')
      // Keep the owning lock through list/budget and detail refresh so a
      // stale row cannot submit a second repair while refresh is in flight.
      await Promise.all([loadBatches('manual'), loadBudget(true)])
      if (spaceIdRef.current !== requestSpaceId) return
      // Refresh the currently held preview/detail without resetting selection
      // or allowPartial state; the list refresh above updates the batch card.
      try {
        const state = await api.getImportJob(requestSpaceId, batchId)
        if (spaceIdRef.current !== requestSpaceId) return
        if (previewRef.current?.batchId === batchId && state.preview) {
          setPreview(state.preview)
          setPreviewBatch(state.job)
        }
        setLastResult(prev => prev && prev.batch.id === batchId ? { ...prev, batch: state.job } : prev)
      } catch (error) {
        if (spaceIdRef.current !== requestSpaceId) return
        const message = errorText(error, '刷新修复后的题目详情失败，请重试。')
        setRepairSourceErrors(prev => ({ ...prev, [batchId]: message }))
        toast(message, 'error')
      }
    } catch (error) {
      if (spaceIdRef.current !== requestSpaceId) return
      const message = errorText(error, '从原文修复缺题失败，请重试。')
      setRepairSourceErrors(prev => ({ ...prev, [batchId]: message }))
      toast(message, 'error')
    } finally {
      if (spaceIdRef.current === requestSpaceId) {
        repairSourceLocksRef.current.delete(batchId)
        setRepairSourceBusy(prev => {
          if (!(batchId in prev)) return prev
          const next = { ...prev }
          delete next[batchId]
          return next
        })
      }
    }
  }

  const refreshTrackedBatches = async (requestSpaceId: string, seq: number): Promise<void> => {
    const targets = batchesRef.current.filter(isTrackedImportBatch)
    if (targets.length === 0) return
    const results = await Promise.allSettled(targets.map(async batch => ({
      batchId: batch.id,
      state: await api.getImportJob(requestSpaceId, batch.id),
    })))
    if (spaceIdRef.current !== requestSpaceId || seq !== jobsPollSeqRef.current) return
    const updates: ImportBatch[] = []
    for (const result of results) {
      if (result.status !== 'fulfilled') continue
      const { batchId, state } = result.value
      if (
        state.job?.id === batchId
        && state.job.spaceId === requestSpaceId
        && !deletedBatchIdsRef.current.has(state.job.id)
      ) updates.push(state.job)
    }
    if (updates.length === 0) return
    for (const update of updates) bumpBatchVersion(update.id)
    const merged = mergeImportBatches(batchesRef.current, updates)
    batchesRef.current = merged
    setBatches(merged)
  }

  const pollBatches = async (): Promise<void> => {
    const requestSpaceId = spaceIdRef.current
    const seqAtStart = listSeqRef.current
    const jobsSeq = ++jobsPollSeqRef.current
    await refreshTrackedBatches(requestSpaceId, jobsSeq)
    if (spaceIdRef.current !== requestSpaceId) return
    // A manual refresh or control-triggered list load took over while job polling was in flight.
    if (listSeqRef.current !== seqAtStart) return
    await loadBatches('poll')
    if (spaceIdRef.current === requestSpaceId) void loadBudget(true)
  }

  const loadMoreBatches = async () => {
    if (loadingMore || batchesLoading || !nextCursor || !hasMoreBatches) return
    const requestSpaceId = spaceIdRef.current
    let cursor: string | undefined = nextCursor
    let emptyPages = 0
    const seq = ++moreSeqRef.current
    setLoadingMore(true)
    setLoadMoreError(null)
    try {
      while (cursor) {
        const page = await api.listImportsPage(requestSpaceId, { limit: IMPORT_PAGE_SIZE, cursor })
        if (seq !== moreSeqRef.current || spaceIdRef.current !== requestSpaceId) return
        const current = filterTombstonedImports(batchesRef.current, deletedBatchIdsRef.current)
        const incoming = filterTombstonedImports(Array.isArray(page.items) ? page.items : [], deletedBatchIdsRef.current)
        const { items: merged, added } = mergeImportPage(current, incoming)
        batchesRef.current = merged
        setBatches(merged)
        setBatchesTotal(Number.isFinite(page.total) ? Math.max(0, page.total) : batchesTotal)
        const next = page.nextCursor
        const canMore = Boolean(page.hasMore && next)
        setNextCursor(next)
        setHasMoreBatches(canMore)
        nextCursorRef.current = next
        hasMoreBatchesRef.current = canMore
        if (!shouldContinueImportPaging(added, canMore, next)) break
        emptyPages += 1
        if (emptyPages >= MAX_EMPTY_IMPORT_PAGES) break
        cursor = next
      }
    } catch (error) {
      if (seq === moreSeqRef.current && spaceIdRef.current === requestSpaceId) {
        setLoadMoreError(errorText(error, '加载更多导入记录失败，请重试。'))
      }
    } finally {
      if (seq === moreSeqRef.current && spaceIdRef.current === requestSpaceId) setLoadingMore(false)
    }
  }

  React.useEffect(() => { void loadBatches('initial') }, [loadBatches, refreshKey])
  React.useEffect(() => { void loadBudget() }, [loadBudget, refreshKey, activeSpace.id])

  const pollingRequired = batches.some(isTrackedImportBatch) || batchesError !== null
  const hasRunningImports = batches.some(batch => (
    (isActiveImportStatus(batch.status) && !batch.paused) || isEnrichmentActive(batch.enrichment)
  ))
  const pollDelay = batchesError
    ? Math.min(15000, 1500 * 2 ** Math.min(pollFailures, 3))
    : hasRunningImports ? 1500 : 3000

  React.useEffect(() => {
    if (!pollingRequired || batchesLoading || batchesRefreshing || loadingMore || pollRunningRef.current) return
    const timer = window.setTimeout(() => {
      if (pollRunningRef.current) return
      pollRunningRef.current = true
      void pollBatches().finally(() => {
        pollRunningRef.current = false
        setPollTick(value => value + 1)
      })
    }, pollDelay)
    return () => window.clearTimeout(timer)
  }, [pollingRequired, pollDelay, batchesLoading, batchesRefreshing, loadingMore, pollTick, loadBatches, loadBudget])

  React.useEffect(() => {
    if (lastResult) resultRef.current?.focus({ preventScroll: true })
  }, [lastResult])

  React.useEffect(() => {
    if (!enrichFocusId) return
    const strip = document.getElementById(`dsl-import-enrichment-${enrichFocusId}`)
    if (!strip) return
    strip.focus({ preventScroll: true })
    setEnrichFocusId(null)
  }, [enrichFocusId, batches])

  const openPreviewFrom = (next: ImportPreview, sourceBatch: ImportBatch | null) => {
    setPreview(next)
    setPreviewBatch(sourceBatch)
    setSelection(selectionFromPreview(next))
    setAllowPartialImport(false)
    setGenerateAiSimilar(true)
    setCommitError(null)
    setModeSuggestion(null)
    setPreviewOpen(true)
  }

  const setOpeningPreview = (batchId: string, opening: boolean) => {
    setOpeningPreviewIds(previous => {
      const next = new Set(previous)
      if (opening) next.add(batchId)
      else next.delete(batchId)
      return next
    })
  }

  const openReadyBatch = async (batch: ImportBatch) => {
    if (busy) {
      toast('当前导入任务仍在处理，请等待完成，或先点“后台运行”。', 'info')
      return
    }
    if (deleteTarget || enrichTarget) return
    if (deletedBatchIdsRef.current.has(batch.id)) return
    if (previewLoadLocksRef.current.has(batch.id) || controlLocksRef.current.has(batch.id)) return
    const requestSpaceId = spaceIdRef.current
    const seq = ++previewSeqRef.current
    const versionAtRequest = batchVersion(batch.id)
    previewLoadLocksRef.current.add(batch.id)
    setOpeningPreview(batch.id, true)
    try {
      const state = await api.getImportJob(requestSpaceId, batch.id)
      if (!canApplyBatchAsyncResult({
        requestVersion: versionAtRequest, currentVersion: batchVersion(batch.id),
        requestSeq: seq, currentSeq: previewSeqRef.current,
        requestSpaceId, currentSpaceId: spaceIdRef.current,
      }) || deletedBatchIdsRef.current.has(batch.id)) return
      applyLocalBatchUpdate(state.job, true)
      if (state.preview) openPreviewFrom(state.preview, state.job)
      else if (isActiveBatch(state.job) || state.job.paused || effectiveBatchStatus(state.job) === 'paused') toast('任务仍在进行，请稍后刷新。', 'info')
      else toast('这份记录没有可查看的识别结果；请重试可重试的失败块，或重新导入。', 'info')
    } catch (error) {
      if (!deletedBatchIdsRef.current.has(batch.id) && canApplyBatchAsyncResult({
        requestVersion: versionAtRequest, currentVersion: batchVersion(batch.id),
        requestSeq: seq, currentSeq: previewSeqRef.current,
        requestSpaceId, currentSpaceId: spaceIdRef.current,
      })) toast(errorText(error, '读取导入预览失败。'), 'error')
    } finally {
      previewLoadLocksRef.current.delete(batch.id)
      setOpeningPreview(batch.id, false)
    }
  }

  const lockBatchControl = async (batchId: string, action: BatchControlAction, task: () => Promise<void>): Promise<void> => {
    if (controlLocksRef.current.has(batchId)) return
    controlLocksRef.current.add(batchId)
    setBatchControlBusy(previous => ({ ...previous, [batchId]: action }))
    try {
      await task()
    } finally {
      controlLocksRef.current.delete(batchId)
      setBatchControlBusy(previous => {
        const next = { ...previous }
        if (next[batchId] === action) delete next[batchId]
        return next
      })
    }
  }

  const closePreviewAfterRetry = () => {
    setPreviewOpen(false)
    setPreview(null)
    setPreviewBatch(null)
    setSelection(emptySelection())
    setAllowPartialImport(false)
    setCommitError(null)
  }

  const controlBatchFromHistory = async (batch: ImportBatch, action: BatchControlAction) => {
    if (controlLocksRef.current.has(batch.id)) return
    const requestSpaceId = spaceIdRef.current
    await lockBatchControl(batch.id, action, async () => {
      if (action === 'retry') setLastResult(null)
      try {
        const next = await api.controlImportJob(requestSpaceId, batch.id, action)
        if (spaceIdRef.current !== requestSpaceId) return
        applyLocalBatchUpdate(next.job, false)
        if (action === 'retry') {
          if (!isActiveBatch(next.job)) {
            toast(next.job.retryReason || next.job.error || '任务未接受重试，可能仍在收尾或当前不可重试。', 'info')
          } else {
            if (previewRef.current?.batchId === batch.id) closePreviewAfterRetry()
            toast('已接受重试，正在重新分析资料。', 'info')
          }
        }
        await loadBatches('poll')
        void loadBudget(true)
      } catch (error) {
        if (spaceIdRef.current !== requestSpaceId) return
        const fallback = action === 'retry' ? '重试失败块失败，请稍后再试。' : '操作导入任务失败。'
        toast(importControlErrorText(error, fallback), 'error')
        await loadBatches('poll')
        void loadBudget(true)
      }
    })
  }

  const retryPreviewBatch = async () => {
    if (!preview || controlLocksRef.current.has(preview.batchId)) return
    const requestSpaceId = spaceIdRef.current
    const batchId = preview.batchId
    setCommitError(null)
    await lockBatchControl(batchId, 'retry', async () => {
      setLastResult(null)
      try {
        const next = await api.controlImportJob(requestSpaceId, batchId, 'retry')
        if (spaceIdRef.current !== requestSpaceId) return
        applyLocalBatchUpdate(next.job, false)
        const latestPreviewMatches = previewRef.current?.batchId === batchId
        if (!isActiveBatch(next.job)) {
          const message = next.job.retryReason || next.job.error || '任务未接受重试，可能仍在收尾或当前不可重试。'
          if (latestPreviewMatches) setCommitError(message)
          else toast(message, 'info')
          await loadBatches('poll')
          void loadBudget(true)
          return
        }
        if (latestPreviewMatches) closePreviewAfterRetry()
        toast('已接受重试，正在重新分析资料。', 'info')
        await loadBatches('poll')
        void loadBudget(true)
      } catch (error) {
        if (spaceIdRef.current !== requestSpaceId) return
        const message = importControlErrorText(error, '重试失败块失败，请稍后再试。')
        if (previewOpenRef.current && previewRef.current?.batchId === batchId) setCommitError(message)
        else toast(message, 'error')
        await loadBatches('poll')
        void loadBudget(true)
      }
    })
  }

  const changeTab = (next: ImportTab) => {
    if (busy && next !== tab) return
    setTab(next)
    setEntryError(null)
    setEntryNotice(null)
    setDragOver(false)
  }

  const onTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (busy) return
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % IMPORT_TABS.length
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + IMPORT_TABS.length) % IMPORT_TABS.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = IMPORT_TABS.length - 1
    if (nextIndex === null) return
    event.preventDefault()
    const next = IMPORT_TABS[nextIndex]!
    changeTab(next.id)
    window.requestAnimationFrame(() => document.getElementById(`dsl-import-tab-${next.id}`)?.focus())
  }

  // ── file entry ────────────────────────────────────────────────────────────
  const openFilePicker = () => {
    if (busy) return
    fileInputRef.current?.click()
  }

  const acceptPickedFile = (picked: File, count: number) => {
    setEntryError(null)
    setEntryNotice(null)
    const problem = validateFile(picked, capabilities)
    if (problem) {
      setFile(null)
      setEntryError(problem)
      return
    }
    setFile(picked)
    if (count > 1) setEntryNotice(`一次只处理一个文件，已选择「${picked.name}」。其余 ${count - 1} 个文件请分批导入。`)
  }

  const onPickFile = (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files
    const picked = files && files.length > 0 ? files[0]! : null
    const count = files ? files.length : 0
    event.target.value = ''
    if (picked) acceptPickedFile(picked, count)
  }

  const onDropzoneKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    openFilePicker()
  }

  const onDropzoneDragEnter = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    if (!busy) setDragOver(true)
  }

  const onDropzoneDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    if (busy) return
    event.dataTransfer.dropEffect = 'copy'
    if (!dragOver) setDragOver(true)
  }

  const onDropzoneDragLeave = (event: React.DragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
    setDragOver(false)
  }

  const onDropzoneDrop = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDragOver(false)
    if (busy) return
    const files = event.dataTransfer.files
    if (!files || files.length === 0) return
    acceptPickedFile(files[0]!, files.length)
  }

  const applyJobState = (state: ImportJobState) => {
    setJobState(state)
    applyLocalBatchUpdate(state.job, true)
    const p = state.job.progress
    const fallback = state.job.paused || state.job.status === 'paused' ? '导入已暂停，可继续'
      : state.job.status === 'analyzing' ? 'AI 正在分析资料块…'
      : state.job.status === 'answering' ? 'AI 正在处理导入任务…'
      : state.job.status === 'partial' ? '部分资料块未完成分析'
      : state.job.status === 'blocked' ? 'AI 服务异常，本次导入已中止'
      : state.job.status === 'failed' ? '导入任务失败'
      : state.job.status === 'queued' ? '正在排队…' : '正在处理导入任务…'
    setBusyLabel(p?.message || fallback)
  }

  const waitForImportJob = async (requestSpaceId: string, started: ImportJobState, seq: number): Promise<ImportJobState | null> => {
    let current = started
    applyJobState(current)
    let failures = 0
    while (true) {
      if (seq !== previewSeqRef.current || spaceIdRef.current !== requestSpaceId) return null
      const status = current.job.status
      if (current.job.paused || status === 'paused') return current
      if (status === 'preview_ready' || status === 'preview' || status === 'partial' || status === 'blocked') return current
      if (status === 'failed' || status === 'cancelled') {
        throw new Error(current.job.error || current.job.retryReason || (status === 'cancelled' ? '导入已取消。' : '导入任务失败，请重试。'))
      }
      await new Promise(resolve => window.setTimeout(resolve, 700))
      try {
        const next = await api.getImportJob(requestSpaceId, current.job.id)
        if (seq !== previewSeqRef.current || spaceIdRef.current !== requestSpaceId) return null
        current = next
        applyJobState(current)
        failures = 0
      } catch (error) {
        failures += 1
        if (failures >= 3) throw error
      }
    }
  }

  const controlImportJob = async (action: BatchControlAction) => {
    if (!jobState || controlLocksRef.current.has(jobState.job.id)) return
    const requestSpaceId = spaceIdRef.current
    const jobId = jobState.job.id
    await lockBatchControl(jobId, action, async () => {
      try {
        const next = await api.controlImportJob(requestSpaceId, jobId, action)
        if (spaceIdRef.current !== requestSpaceId) return
        applyJobState(next)
        void loadBudget(true)
      } catch (error) {
        if (spaceIdRef.current === requestSpaceId) setEntryError(importControlErrorText(error, '操作导入任务失败。'))
      } finally {
        if (spaceIdRef.current === requestSpaceId) void loadBudget(true)
      }
    })
  }

  const startFilePreview = async () => {
    if (busy) return
    setJobState(null)
    if (!file) {
      setEntryError('请先选择要导入的文件。')
      return
    }
    const problem = validateFile(file, capabilities)
    if (problem) {
      setEntryError(problem)
      setEntryNotice(null)
      return
    }
    if (capabilitiesLoading) {
      setEntryError('正在检测当前设备的解析能力，请稍候再试。')
      setEntryNotice(null)
      return
    }
    const current = file
    const effectiveSourceMode = importSourceModeForFile(sourceMode, current.name, current.type, capabilities)
    const seq = ++previewSeqRef.current
    const requestSpaceId = spaceIdRef.current
    setEntryError(null)
    setEntryNotice(null)
    setLastResult(null)
    setBusy('file')
    setBusyLabel('正在读取文件…')
    let base64 = ''
    let chunkStarted: ImportJobState | null = null
    try {
      if (current.size >= CHUNK_UPLOAD_THRESHOLD_BYTES) {
        setBusyLabel('正在校验文件完整性…')
        chunkStarted = await startImportWithChunks(requestSpaceId, current, {
          fileName: safeChunkUploadName(current.name),
          mime: normalizeImportMime(current.type),
          sourceMode: effectiveSourceMode,
          isStale: () => seq !== previewSeqRef.current || spaceIdRef.current !== requestSpaceId,
          onProgress: (sent, total) => {
            if (seq === previewSeqRef.current && spaceIdRef.current === requestSpaceId) {
              setBusyLabel(`正在分块上传 ${sent}/${total}…`)
            }
          },
        })
      } else {
        base64 = await readFileAsBase64(current)
      }
    } catch (error) {
      if (seq === previewSeqRef.current && spaceIdRef.current === requestSpaceId) {
        setEntryError(importFailureAdvice(error, '读取本地文件失败，请重试。', {
          sourceMode: effectiveSourceMode, capabilities,
        }).message)
        setBusy(null)
        setBusyLabel('')
      }
      return
    }
    if (seq !== previewSeqRef.current || spaceIdRef.current !== requestSpaceId) return
    setBusyLabel('正在解析文档…')
    try {
      const started = chunkStarted ?? await api.startImport(requestSpaceId, {
        fileName: safeChunkUploadName(current.name),
        mime: normalizeImportMime(current.type),
        base64,
        sourceMode: effectiveSourceMode,
        qualityMode: 'quality',
      })
      if (seq !== previewSeqRef.current || spaceIdRef.current !== requestSpaceId) return
      const finished = await waitForImportJob(requestSpaceId, started, seq)
      if (!finished) return
      if (finished.job.paused || finished.job.status === 'paused') {
        setEntryNotice('导入已暂停，可在“最近导入”继续任务，完成后查看结果。')
        toast('导入已暂停，可在“最近导入”继续任务。', 'info')
        return
      }
      if (!finished.preview) {
        throw new Error(finished.job.error || finished.job.retryReason || (finished.job.status === 'blocked' ? 'AI 服务异常，没有可查看的预览。' : '导入任务没有返回预览结果。'))
      }
      openPreviewFrom(finished.preview, finished.job)
    } catch (error) {
      if (seq === previewSeqRef.current && spaceIdRef.current === requestSpaceId) {
        setLastResult(null)
        const advice = importFailureAdvice(error, '文档解析失败，请重试。', { sourceMode: effectiveSourceMode, capabilities })
        setEntryError(advice.message)
        if (advice.suggestedMode) setModeSuggestion(advice.suggestedMode)
      }
    } finally {
      if (seq === previewSeqRef.current) {
        setBusy(null)
        setBusyLabel('')
        setJobState(null)
        void loadBatches('poll')
        void loadBudget(true)
      }
    }
  }

  // ── text / link entries ───────────────────────────────────────────────────
  const requestPreview = async (
    kind: 'text' | 'link',
    label: string,
    start: (spaceId: string) => Promise<ImportJobState>,
  ): Promise<void> => {
    const seq = ++previewSeqRef.current
    const requestSpaceId = spaceIdRef.current
    setEntryError(null)
    setEntryNotice(null)
    setLastResult(null)
    setBusy(kind)
    setBusyLabel(label)
    setJobState(null)
    try {
      const started = await start(requestSpaceId)
      if (seq !== previewSeqRef.current || spaceIdRef.current !== requestSpaceId) return
      const finished = await waitForImportJob(requestSpaceId, started, seq)
      if (!finished) return
      if (finished.job.paused || finished.job.status === 'paused') {
        setEntryNotice('导入已暂停，可在“最近导入”继续任务，完成后查看结果。')
        toast('导入已暂停，可在“最近导入”继续任务。', 'info')
        return
      }
      if (!finished.preview) {
        throw new Error(finished.job.error || finished.job.retryReason || (finished.job.status === 'blocked' ? 'AI 服务异常，没有可查看的预览。' : '导入任务没有返回预览结果。'))
      }
      openPreviewFrom(finished.preview, finished.job)
    } catch (error) {
      if (seq === previewSeqRef.current && spaceIdRef.current === requestSpaceId) {
        setLastResult(null)
        setEntryError(importFailureAdvice(error, kind === 'link' ? '分享链接分析失败，请重试或改用粘贴正文。' : '解析失败，请重试。').message)
      }
    } finally {
      if (seq === previewSeqRef.current) {
        setBusy(null)
        setBusyLabel('')
        setJobState(null)
        void loadBatches('poll')
        void loadBudget(true)
      }
    }
  }

  const startTextPreview = async () => {
    if (busy) return
    const value = text.trim()
    if (!value) {
      setEntryError('请先粘贴要解析的题目或笔记。')
      return
    }
    await requestPreview('text', '正在创建导入任务…', spaceId => api.startImport(spaceId, { text: value, fileName: '粘贴的文本' }))
  }

  const startLinkPreview = async () => {
    if (busy) return
    const value = link.trim()
    if (!value) {
      setEntryError('请先输入分享链接。')
      return
    }
    let valid = false
    try { valid = new URL(value).protocol === 'https:' } catch { valid = false }
    if (!valid) {
      setEntryError('请输入以 https:// 开头的完整分享链接，例如 https://chat.deepseek.com/share/…。')
      return
    }
    await requestPreview('link', '正在创建导入任务并抓取分享…', spaceId => api.startImport(spaceId, { url: value }))
  }

  // ── preview modal actions ─────────────────────────────────────────────────
  const closePreview = () => {
    if (committing || (preview && batchControlBusy[preview.batchId])) return
    setPreviewOpen(false)
    setAllowPartialImport(false)
    setCommitError(null)
  }

  const explainPreviewQuestion = (question: ImportProposalQuestion) => {
    if (!preview || committing || batchControlBusy[preview.batchId]) return
    // Close the preview dialog first: explanation uses its own focus-trapping
    // modal at page level, so the two dialogs never overlap.
    setExplanationRequest({
      target: { kind: 'import_question', batchId: preview.batchId, key: question.key },
      questionType: question.type,
      subject: question.subject,
      restorePreviewBatchId: preview.batchId,
    })
    setPreviewOpen(false)
  }

  const closePreviewExplanation = () => {
    const request = explanationRequest
    setExplanationRequest(null)
    const currentPreview = previewRef.current
    if (!request?.restorePreviewBatchId || !currentPreview || currentPreview.batchId !== request.restorePreviewBatchId) return
    if (committing || batchControlBusy[currentPreview.batchId]) return
    setGenerateAiSimilar(true)
    setPreviewOpen(true)
  }

  const confirmImport = async () => {
    if (!preview || committing || batchControlBusy[preview.batchId]) return
    const normalConfirm = canNormalConfirm(preview, previewBatch)
    const partialConfirm = canPartialConfirm(preview, previewBatch)
    if (!normalConfirm && !partialConfirm) {
      const reason = previewBatch?.retryReason?.trim() || previewBatch?.error?.trim()
        || '当前批次不完整或不可确认，请关闭后重试可重试的失败块或重新导入。'
      setCommitError(`不能确认导入：${reason}`)
      return
    }
    if (partialConfirm && !allowPartialImport) {
      setCommitError('当前识别结果不完整，请勾选“仅导入已完成部分”后再确认。')
      return
    }
    const effective = effectiveSelectionFromPreview(preview, selection)
    if (effective.questionKeys.length + effective.nodeKeys.length + effective.edgeKeys.length === 0) {
      setCommitError('至少选择 1 项可导入内容（关系还需两端知识点都选中）后才能确认。')
      return
    }
    const requestSpaceId = spaceIdRef.current
    const sourceKind = preview.sourceKind
    const batchId = preview.batchId
    const wantsAiSimilar = generateAiSimilar
    setCommitting(true)
    setCommitError(null)
    try {
      const result = await api.commitImport(requestSpaceId, batchId, {
        questions: effective.questionKeys,
        nodes: effective.nodeKeys,
        edges: effective.edgeKeys,
      }, partialConfirm, wantsAiSimilar)
      if (spaceIdRef.current !== requestSpaceId) return
      bumpBatchVersion(batchId)
      const created = result.created ?? { questions: [], nodes: [], edges: [], duplicates: 0 }
      const duplicateText = created.duplicates > 0 ? `跳过 ${created.duplicates} 项重复` : '没有重复项'
      setPreviewOpen(false)
      setPreview(null)
      setPreviewBatch(null)
      setSelection(emptySelection())
      setAllowPartialImport(false)
      setGenerateAiSimilar(true)
      setLastResult(result)
      if (sourceKind === 'file') setFile(null)
      else if (sourceKind === 'share') setLink('')
      else setText('')
      const enrichmentStarted = isEnrichmentActive(result.batch.enrichment)
      const similarNote = wantsAiSimilar ? '' : '（未生成 AI 相似题）'
      toast(
        enrichmentStarted
          ? `导入成功：新增 ${created.questions.length} 题、${created.nodes.length} 个知识点、${created.edges.length} 条关系、${created.documents?.length ?? 0} 份知识库资料，${duplicateText}；AI 自动补全已开始${similarNote}，正在后台进行，可在列表查看进度。`
          : `已导入：新增 ${created.questions.length} 题、${created.nodes.length} 个知识点、${created.edges.length} 条关系、${created.documents?.length ?? 0} 份知识库资料，${duplicateText}${similarNote}。`,
        'success',
      )
      applyLocalBatchUpdate(result.batch, true)
      invalidate()
      void loadBudget(true)
    } catch (error) {
      if (spaceIdRef.current === requestSpaceId) {
        setCommitError(errorText(error, '确认导入失败，请重试。'))
      }
    } finally {
      if (spaceIdRef.current === requestSpaceId) setCommitting(false)
    }
  }

  // ── undo ──────────────────────────────────────────────────────────────────
  const requestUndo = (batch: ImportBatch) => {
    const action = importUndoAction(batch)
    if (action.disabled) {
      toast(action.reason, 'info')
      return
    }
    setUndoTarget(batch)
    setUndoError(null)
  }

  const closeUndo = () => {
    if (undoing) return
    setUndoTarget(null)
    setUndoError(null)
  }

  const confirmUndo = async () => {
    if (!undoTarget || undoing) return
    const target = undoTarget
    const requestSpaceId = spaceIdRef.current
    setUndoing(true)
    setUndoError(null)
    try {
      await api.undoImport(requestSpaceId, target.id)
      if (spaceIdRef.current !== requestSpaceId) return
      bumpBatchVersion(target.id)
      setUndoTarget(null)
      setUndoError(null)
      setLastResult(prev => (prev && prev.batch.id === target.id ? null : prev))
      setBatches(prev => prev.map(item => (item.id === target.id ? { ...item, status: 'undone' as const } : item)))
      toast('已撤销本次导入内容；导入记录仍保留在历史中。', 'success')
      invalidate()
    } catch (error) {
      if (spaceIdRef.current === requestSpaceId) {
        setUndoError(errorText(error, '撤销失败，请重试。'))
      }
    } finally {
      if (spaceIdRef.current === requestSpaceId) setUndoing(false)
    }
  }

  const requestDeleteImport = (batch: ImportBatch) => {
    if (enrichTarget) return
    if (uiMutationBusy) {
      toast('当前导入任务仍在处理，请等待完成或先点“后台运行”。', 'info')
      return
    }
    if (previewOpenRef.current) {
      toast('请先关闭当前识别预览，再删除导入记录。', 'info')
      return
    }
    if (previewLoadLocksRef.current.has(batch.id)) {
      toast('正在读取识别预览，请稍后再删除。', 'info')
      return
    }
    const action = importDeleteAction(batch)
    if (action.disabled) return
    bumpBatchVersion(batch.id)
    if (previewRef.current?.batchId === batch.id) closePreviewAfterRetry()
    const requestSpaceId = spaceIdRef.current
    const seq = ++deleteImpactSeqRef.current
    setDeleteTarget(batch)
    setDeleteImpact(null)
    setDeleteImpactLoading(true)
    setDeleteImpactError(null)
    setDeleteError(null)
    setDeleteMode('record')
    void (async () => {
      try {
        const impact = await api.getImportDeleteImpact(requestSpaceId, batch.id)
        if (
          seq !== deleteImpactSeqRef.current
          || spaceIdRef.current !== requestSpaceId
          || deletedBatchIdsRef.current.has(batch.id)
        ) return
        setDeleteImpact(impact)
        if (effectiveBatchStatus(batch) === 'committed' && !impact.canDeleteRecord && impact.canDeleteContent) {
          setDeleteMode('content')
        }
      } catch (error) {
        if (seq === deleteImpactSeqRef.current && spaceIdRef.current === requestSpaceId) {
          setDeleteImpactError(errorText(error, '读取删除影响失败，请重试。'))
        }
      } finally {
        if (seq === deleteImpactSeqRef.current && spaceIdRef.current === requestSpaceId) setDeleteImpactLoading(false)
      }
    })()
  }

  const retryDeleteImpact = () => {
    if (!deleteTarget || deleteImpactLoading || deleting) return
    requestDeleteImport(batchesRef.current.find(item => item.id === deleteTarget.id) ?? deleteTarget)
  }

  const closeDeleteModal = () => {
    if (deleting) return
    deleteImpactSeqRef.current += 1
    setDeleteTarget(null)
    setDeleteImpact(null)
    setDeleteImpactLoading(false)
    setDeleteImpactError(null)
    setDeleteError(null)
    setDeleteMode('record')
  }

  const confirmDeleteImport = async () => {
    if (!deleteTarget || !deleteImpact || deleting) return
    const target = deleteTarget
    const impact = deleteImpact
    const plan = importDeleteModePlan(target, impact, deleteMode)
    if (plan.disabled) {
      setDeleteError(plan.reason || '当前记录暂不能删除。')
      return
    }
    const requestSpaceId = spaceIdRef.current
    setDeleting(true)
    setDeleteError(null)
    try {
      const result = await api.deleteImport(requestSpaceId, target.id, plan.removeContent)
      if (spaceIdRef.current !== requestSpaceId) return
      deleteImpactSeqRef.current += 1
      deletedBatchIdsRef.current.add(target.id)
      bumpBatchVersion(target.id)
      jobsPollSeqRef.current += 1
      const existed = batchesRef.current.some(item => item.id === target.id)
      const remaining = filterTombstonedImports(batchesRef.current, deletedBatchIdsRef.current)
      batchesRef.current = remaining
      setBatches(remaining)
      if (existed) setBatchesTotal(total => Math.max(0, total - 1))
      setHasMoreBatches(false)
      setNextCursor(undefined)
      hasMoreBatchesRef.current = false
      nextCursorRef.current = undefined
      setLoadMoreError(null)
      if (previewRef.current?.batchId === target.id) closePreviewAfterRetry()
      setUndoTarget(previous => (previous && previous.id === target.id ? null : previous))
      setLastResult(previous => (previous && previous.batch.id === target.id ? null : previous))
      setDeleteTarget(null)
      setDeleteImpact(null)
      setDeleteImpactLoading(false)
      setDeleteImpactError(null)
      setDeleteError(null)
      setDeleteMode('record')
      const removedContent = importCountsTotal(result.deletedContent)
      const resultNotice = importDeleteResultNotice(result, { fileWasExpected: impact.fileExists })
      if (resultNotice.warning || resultNotice.details.length > 0) {
        setDeleteNotice({ ...resultNotice, sourceName: target.sourceName })
      }
      const successText = plan.removeContent
        ? `已永久删除导入记录和 ${removedContent} 项导入内容。`
        : '已永久删除导入记录。'
      if (resultNotice.warning) {
        toast('导入记录已删除，但有清理警告；请查看页面提示。', 'info')
      } else if (resultNotice.details.length > 0) {
        toast(`${successText} ${resultNotice.details.join(' ')}`, 'success')
      } else {
        toast(successText, 'success')
      }
      void loadBatches('manual')
      void loadBudget(true)
    } catch (error) {
      if (spaceIdRef.current === requestSpaceId) {
        setDeleteError(errorText(error, '删除导入记录失败，请稍后重试。'))
      }
    } finally {
      if (spaceIdRef.current === requestSpaceId) setDeleting(false)
    }
  }

  const requestEnrichImport = (batch: ImportBatch) => {
    if (deleteTarget || undoTarget) return
    const previewBlocked = previewOpenRef.current || previewLoadLocksRef.current.size > 0 || openingPreviewIds.size > 0
    const trigger = enrichmentTrigger(batch, budget, { busy: uiMutationBusy, previewBlocked })
    if (!trigger.visible) return
    if (!trigger.allowed) {
      if (trigger.reason) toast(trigger.reason, 'info')
      return
    }
    setEnrichTarget(batch)
    setEnrichSimilar(defaultEnrichmentSimilarPerQuestion(batch.enrichment))
    setEnrichError(null)
    setEnrichSubmitting(false)
  }

  const closeEnrichModal = () => {
    if (enrichSubmitting) return
    setEnrichTarget(null)
    setEnrichError(null)
    setEnrichSubmitting(false)
    setEnrichSimilar(1)
  }

  const confirmEnrichImport = async () => {
    if (!enrichTarget || enrichSubmitting || enrichSubmitLockRef.current) return
    const current = batchesRef.current.find(item => item.id === enrichTarget.id) ?? enrichTarget
    const previewBlocked = previewOpenRef.current || previewLoadLocksRef.current.size > 0 || openingPreviewIds.size > 0
    const trigger = enrichmentTrigger(current, budget, { busy: uiMutationBusy, previewBlocked })
    if (!trigger.visible || !trigger.allowed) {
      setEnrichError(trigger.reason || '当前不能开始 AI 补全。')
      return
    }
    const requestSpaceId = spaceIdRef.current
    const targetId = enrichTarget.id
    const token = `${requestSpaceId}:${targetId}`
    const similar = clampSimilarPerQuestion(enrichSimilar, 1)
    enrichSubmitLockRef.current = token
    setEnrichSubmitting(true)
    setEnrichError(null)
    try {
      const next = await api.enrichImport(requestSpaceId, targetId, similar)
      if (spaceIdRef.current !== requestSpaceId) return
      const existing = batchesRef.current.find(item => item.id === next.id) ?? current
      const merged: ImportBatch = {
        ...existing,
        ...next,
        liveCounts: next.liveCounts ?? existing.liveCounts,
        counts: next.counts ?? existing.counts,
      }
      applyLocalBatchUpdate(merged, false)
      setEnrichFocusId(targetId)
      setEnrichTarget(null)
      setEnrichError(null)
      setEnrichSimilar(1)
      toast(
        isEnrichmentActive(merged.enrichment)
          ? 'AI 补全已开始，可在列表查看进度。'
          : 'AI 补全状态已更新，可在列表查看结果。',
        'info',
      )
      void loadBatches('poll')
      void loadBudget(true)
    } catch (error) {
      if (spaceIdRef.current === requestSpaceId) {
        setEnrichError(errorText(error, '启动 AI 补全失败，请稍后重试。'))
      }
      void loadBudget(true)
    } finally {
      if (enrichSubmitLockRef.current === token) enrichSubmitLockRef.current = null
      if (spaceIdRef.current === requestSpaceId) setEnrichSubmitting(false)
    }
  }

  const focusDropzone = () => {
    changeTab('file')
    window.setTimeout(() => dropzoneRef.current?.focus(), 0)
  }

  const pendingPreview = preview && !previewOpen ? preview : null
  const pendingCoverage = pendingPreview ? previewCoverageInfo(pendingPreview, previewBatch) : null
  const pendingNormalConfirm = pendingPreview ? canNormalConfirm(pendingPreview, previewBatch) : false
  const pendingPartialConfirm = pendingPreview ? canPartialConfirm(pendingPreview, previewBatch) : false
  const pendingPreviewBlocked = pendingPreview !== null && !pendingNormalConfirm && !pendingPartialConfirm
  const pendingRetry = previewBatch ? canRetry(previewBatch, budget) : null
  const pendingShowRetry = !!pendingPreview && previewBatch?.retryable === true

  const previewCoverageNow = preview ? previewCoverageInfo(preview, previewBatch) : null
  const previewNormalConfirm = preview ? canNormalConfirm(preview, previewBatch) : false
  const previewPartialConfirm = preview ? canPartialConfirm(preview, previewBatch) : false
  const previewBlocked = preview !== null && !previewNormalConfirm && !previewPartialConfirm
  const previewEffectiveStatus = previewBatch ? effectiveBatchStatus(previewBatch) : null
  const previewStatusMeta = previewEffectiveStatus ? statusMeta(previewEffectiveStatus) : null
  const previewRetry = previewBatch ? canRetry(previewBatch, budget) : null
  const previewShowRetry = !!previewBatch && !!previewRetry && previewBatch.retryable === true
    && (previewEffectiveStatus === 'partial' || previewEffectiveStatus === 'blocked' || previewEffectiveStatus === 'failed')
  const previewControlAction = preview ? batchControlBusy[preview.batchId] ?? null : null
  const previewControlBusy = previewControlAction !== null
  const previewRetryBusy = previewControlAction === 'retry'
  const jobControlAction = jobState ? batchControlBusy[jobState.job.id] ?? null : null
  const jobActionBusy = jobControlAction !== null
  const jobFailureCount = jobState ? orderedChunkFailures(jobState.job).length : 0
  const effectiveSelection = preview ? effectiveSelectionFromPreview(preview, selection) : {
    questionKeys: [] as string[], nodeKeys: [] as string[], edgeKeys: [] as string[],
  }
  const selectedTotal = effectiveSelection.questionKeys.length + effectiveSelection.nodeKeys.length + effectiveSelection.edgeKeys.length
  const liveText = busy
    ? busyLabel
    : preview && previewOpen
      ? previewEffectiveStatus === 'blocked' || previewEffectiveStatus === 'failed'
        ? '当前批次未完整完成，不能确认导入。请关闭后按卡片提示重试或重新导入。'
        : previewNormalConfirm
          ? `识别完成，共 ${preview.questions.length} 道题、${preview.nodes.length} 个知识点、${preview.edges.length} 条关系。请在弹窗中核对。`
          : previewPartialConfirm
            ? `当前识别结果不完整，已分析 ${previewCoverageNow?.analyzed ?? 0}/${previewCoverageNow?.total ?? 0} 块。默认不能直接确认，请在弹窗中勾选“仅导入已完成部分”或重试失败块。`
            : '当前识别结果不能确认导入，请关闭后重试失败块或重新导入。'
      : pendingPreviewBlocked
        ? '当前识别结果不能确认导入，请查看结果原因并重试或重新导入。'
        : pendingPreview
          ? pendingPartialConfirm
            ? '还有一份不完整的识别结果等待核对，不能直接确认导入。'
            : '还有一份识别结果等待确认。'
          : ''

  const previewEngine = preview ? engineMeta(preview.engine) : null
  const deleteTargetStatus = deleteTarget ? effectiveBatchStatus(deleteTarget) : null
  const deleteTargetMeta = deleteTargetStatus ? statusMeta(deleteTargetStatus) : null
  const deleteTargetCommitted = deleteTargetStatus === 'committed'
  const deletePlan = deleteTarget && deleteImpact
    ? importDeleteModePlan(deleteTarget, deleteImpact, deleteMode)
    : null
  const deleteRecordPlan = deleteTarget && deleteImpact
    ? importDeleteModePlan(deleteTarget, deleteImpact, 'record')
    : null
  const deleteContentPlan = deleteTarget && deleteImpact
    ? importDeleteModePlan(deleteTarget, deleteImpact, 'content')
    : null
  const deleteHistoricalChanged = deleteTarget && deleteImpact
    ? importCountsHistoricalChanged({ ...deleteTarget, liveCounts: deleteImpact.counts })
    : false
  const deleteNotes = deleteTarget && deleteImpact
    ? importDeleteImpactNotes(deleteTarget, deleteImpact, deleteMode)
    : []
  const enrichTargetCurrent = enrichTarget
    ? batches.find(item => item.id === enrichTarget.id) ?? enrichTarget
    : null
  const enrichTargetTrigger = enrichTargetCurrent
    ? enrichmentTrigger(enrichTargetCurrent, budget, {
      busy: uiMutationBusy,
      previewBlocked: previewOpen || openingPreviewIds.size > 0,
    })
    : null
  const capabilityView = importCapabilityView(capabilities)
  // Computed per render: HEIC drops out of both the picker and the hint when unsupported.
  const FILE_ACCEPT = importAcceptValue(capabilities)
  const FILE_HINT = importFileHint(capabilities)
  const showSourceModeControl = capabilityView.showModeControl || modeSuggestion !== null

  return (
    <>
      <style>{importCss}</style>
      <div className="dsl-import-page">
        <PageHeader
          eyebrow="IMPORT"
          title="导入中心"
          description="支持文字版/扫描版 PDF、图片、Word、Excel、CSV、Markdown、TXT、粘贴文本与 DeepSeek 分享链接。导入时优先把 PDF/图片/Office 渲染成页面图片交给视觉 AI；当前宿主不支持页面渲染时，PDF/Word/Excel 会自动改用文本提取（公式、图片、版式可能丢失），也可在文件导入区手动选择导入方式。先预览、再入库，导入后仍可撤销；资料只进入当前学习区。"
          actions={(
            <IconButton
              icon="refresh"
              label="刷新"
              loading={batchesLoading || batchesRefreshing}
              onClick={() => { void loadBatches('manual'); void loadBudget() }}
            />
          )}
        />

        <div className="dsl-import-sr" role="status" aria-live="polite">{liveText}</div>

        <div className="dsl-import-content">
          <div className="dsl-import-budget" role="status" aria-live="polite">
            <div className="dsl-import-budget-main">
              <span className="dsl-import-budget-icon" aria-hidden="true"><Icon name="sparkles" size={16} /></span>
              <div className="dsl-import-budget-copy">
                <strong>今日 AI 花费</strong>
                {budget ? (
                  <>
                    <span>{budgetSummary(budget)}</span>
                    <span className="dsl-import-budget-note">{budgetGuidance(budget)}</span>
                  </>
                ) : budgetError ? (
                  <span>读取失败：{budgetError}</span>
                ) : (
                  <span>{budgetLoading ? '正在读取今日 AI 花费…' : '暂无今日 AI 花费信息'}</span>
                )}
              </div>
            </div>
            {budgetError ? (
              <div className="dsl-import-budget-actions">
                <Button variant="secondary" size="sm" icon="refresh" loading={budgetLoading} onClick={() => void loadBudget()}>重试查询</Button>
              </div>
            ) : null}
          </div>

          {deleteNotice ? (
            <div className="dsl-import-delete-outcome" role="status" aria-live="polite">
              <InlineNotice
                tone={deleteNotice.warning ? 'warn' : 'info'}
                icon={deleteNotice.warning ? 'alert' : 'info'}
                action={<IconButton icon="close" label="关闭删除提示" size="sm" onClick={() => setDeleteNotice(null)} />}
              >
                <b>{deleteNotice.title}：</b>「{deleteNotice.sourceName}」
                <ul className="dsl-import-delete-list">
                  {deleteNotice.details.map((detail, index) => <li key={index}>{detail}</li>)}
                </ul>
              </InlineNotice>
            </div>
          ) : null}

          {lastResult && lastResult.batch.spaceId === activeSpace.id ? (
            <div ref={resultRef} className="dsl-import-result" tabIndex={-1} aria-live="polite">
              <InlineNotice
                tone="success"
                icon="check"
                action={(
                  <div className="dsl-import-result-actions">
                    <Button size="sm" variant="secondary" onClick={() => navigate('bank')}>去题库</Button>
                    <Button size="sm" variant="secondary" onClick={() => navigate('graph')}>看知识树</Button>
                    <IconButton icon="close" label="关闭导入结果提示" size="sm" onClick={() => setLastResult(null)} />
                  </div>
                )}
              >
                <b>导入完成。</b>新增 {lastResult.created.questions.length} 题、{lastResult.created.nodes.length} 个知识点、{lastResult.created.edges.length} 条关系、{lastResult.created.documents?.length ?? 0} 份知识库资料；
                {lastResult.created.duplicates > 0 ? `跳过 ${lastResult.created.duplicates} 项重复。` : '没有重复项。'}
              </InlineNotice>
            </div>
          ) : null}

          {pendingPreview ? (
            <div className="dsl-import-pending">
              {pendingPreviewBlocked ? (
                <InlineNotice
                  tone="error"
                  icon="alert"
                  action={(
                    <div className="dsl-import-pending-actions">
                    <Button size="sm" variant="secondary" icon="eye" disabled={busy !== null || previewControlBusy} onClick={() => { setGenerateAiSimilar(true); setPreviewOpen(true) }}>查看结果</Button>
                      {pendingShowRetry && pendingRetry ? (
                        <Button
                          size="sm"
                          variant={pendingRetry.allowed ? 'primary' : 'secondary'}
                          icon="refresh"
                          loading={previewRetryBusy}
                          disabled={busy !== null || !pendingRetry.allowed || (previewControlBusy && !previewRetryBusy)}
                          title={!pendingRetry.allowed ? pendingRetry.reason : undefined}
                          onClick={() => void retryPreviewBatch()}
                        >
                          重试失败块
                        </Button>
                      ) : null}
                    </div>
                  )}
                >
                  <b>这份识别结果不能直接确认：</b>「{pendingPreview.sourceName}」{previewStatusMeta ? ` · ${previewStatusMeta.label}` : ''}
                  {pendingCoverage?.known
                    ? `；已分析 ${pendingCoverage.analyzed}/${pendingCoverage.total} 块${pendingCoverage.failed > 0 ? `，未完成 ${pendingCoverage.failed} 块` : ''}。`
                    : '；缺少完整的资料块覆盖信息。'}
                  {pendingRetry && !pendingRetry.allowed ? <> <b>重试状态：</b>{pendingRetry.reason}</> : null}
                </InlineNotice>
              ) : (
                <InlineNotice
                  tone={pendingPartialConfirm ? 'warn' : 'info'}
                  icon={pendingPartialConfirm ? 'alert' : 'file'}
                  action={<Button size="sm" variant="primary" icon="eye" disabled={busy !== null} onClick={() => { setGenerateAiSimilar(true); setPreviewOpen(true) }}>继续核对</Button>}
                >
                  <b>{pendingPartialConfirm ? '还有一份不完整的识别结果等你核对：' : '还有一份识别结果等你确认：'}</b>「{pendingPreview.sourceName}」· {pendingPreview.questions.length} 题 · {pendingPreview.nodes.length} 个知识点 · {pendingPreview.edges.length} 条关系。
                  未确认前不会写入题库；该批次会以「{previewStatusMeta?.label ?? '预览 · 待确认'}」保留在“最近导入”里。
                  {pendingPartialConfirm ? (
                    <>
                      <br />
                      <b>当前结果不完整：</b>
                      {pendingCoverage?.known
                        ? `${partialCoverageSummary(pendingCoverage)}；`
                        : '这条旧记录缺少完整的资料块覆盖信息；'}
                      不能直接确认，请在预览底部勾选“仅导入已完成部分”，或重试失败块。
                    </>
                  ) : null}
                </InlineNotice>
              )}
            </div>
          ) : null}

          <section className="dsl-import-entry" aria-label="导入方式">
            <div className="dsl-import-methods" role="tablist" aria-label="导入方式">
              {IMPORT_TABS.map((item, index) => {
                const active = tab === item.id
                return (
                  <button
                    key={item.id}
                    id={`dsl-import-tab-${item.id}`}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    aria-controls="dsl-import-panel"
                    tabIndex={active ? 0 : -1}
                    disabled={busy !== null && !active}
                    className={cx('dsl-import-method', active && 'is-active')}
                    onClick={() => changeTab(item.id)}
                    onKeyDown={event => onTabKeyDown(event, index)}
                  >
                    <span className="dsl-import-method-icon" aria-hidden="true"><Icon name={item.icon} size={19} /></span>
                    <span className="dsl-import-method-text">
                      <span className="dsl-import-method-title">{item.label}</span>
                      <span className="dsl-import-method-hint">{item.hint}</span>
                    </span>
                  </button>
                )
              })}
            </div>

            <Card className="dsl-import-panel" role="tabpanel" id="dsl-import-panel" aria-labelledby={`dsl-import-tab-${tab}`}>
              {tab === 'file' ? (
                <>
                  <div className="dsl-import-capability" aria-live="polite">
                    {capabilitiesLoading ? (
                      <div className="dsl-import-capability-loading" role="status">
                        <span className="dsl-spinner" aria-hidden="true" />
                        <span>正在检测当前宿主的文件解析能力…</span>
                      </div>
                    ) : capabilitiesError ? (
                      <InlineNotice
                        tone="warn"
                        icon="alert"
                        action={(
                          <Button variant="secondary" size="sm" icon="refresh" onClick={() => void loadCapabilities()}>
                            重试检测
                          </Button>
                        )}
                      >
                        <span>无法读取当前宿主的解析能力：{capabilitiesError}</span>
                        <span className="dsl-import-capability-fallback">文件导入将按「自动（优先页面渲染）」处理，页面渲染不可用时会尝试文本提取降级。</span>
                      </InlineNotice>
                    ) : capabilityView.warning ? (
                      <InlineNotice tone="warn" icon="alert">
                        <div className="dsl-import-capability-warn">
                          <strong>当前宿主的部分解析能力受限：</strong>
                          <ul className="dsl-import-capability-list">
                            {capabilityView.warnings.map((warning, index) => <li key={index}>{warning}</li>)}
                          </ul>
                        </div>
                      </InlineNotice>
                    ) : capabilityView.summary ? (
                      <p className="dsl-import-capability-ok">
                        <Icon name="check" size={14} aria-hidden="true" />
                        <span>{capabilityView.summary}</span>
                      </p>
                    ) : null}
                  </div>
                  {showSourceModeControl ? (
                    <div className="dsl-import-mode" role="radiogroup" aria-labelledby="dsl-import-mode-title">
                      <div className="dsl-import-mode-head">
                        <span id="dsl-import-mode-title" className="dsl-import-mode-title">导入方式</span>
                        <span className="dsl-import-mode-scope">仅作用于 PDF / Word / Excel：图片始终页面识别，纯文本按原文导入。</span>
                      </div>
                      <div className="dsl-import-mode-options">
                        <label className={cx('dsl-import-mode-option', sourceMode === 'auto' && 'is-active', busy !== null && 'is-disabled')}>
                          <input
                            type="radio"
                            name="dsl-import-source-mode"
                            value="auto"
                            checked={sourceMode === 'auto'}
                            disabled={busy !== null}
                            onChange={() => setSourceMode('auto')}
                          />
                          <span className="dsl-import-mode-body">
                            <span className="dsl-import-mode-option-title">自动（优先页面渲染）</span>
                            <span className="dsl-import-mode-option-hint">优先页面视觉识别；当前宿主不支持时由后台尝试文本提取。</span>
                          </span>
                        </label>
                        <label className={cx(
                          'dsl-import-mode-option',
                          sourceMode === 'text' && 'is-active',
                          (busy !== null || !capabilityView.textModeAvailable) && 'is-disabled',
                        )}>
                          <input
                            type="radio"
                            name="dsl-import-source-mode"
                            value="text"
                            checked={sourceMode === 'text'}
                            disabled={busy !== null || !capabilityView.textModeAvailable}
                            onChange={() => setSourceMode('text')}
                          />
                          <span className="dsl-import-mode-body">
                            <span className="dsl-import-mode-option-title">文本提取（兼容）</span>
                            <span className="dsl-import-mode-option-hint">直接抽取文字，可能丢失公式、图片、扫描内容与版式。</span>
                            {!capabilityView.textModeAvailable ? (
                              <span className="dsl-import-mode-option-hint is-warning">当前宿主不支持文本提取，暂不可选。</span>
                            ) : null}
                          </span>
                        </label>
                      </div>
                      {sourceMode === 'text' ? (
                        <p className="dsl-import-mode-warning" role="note">
                          当前使用文本提取：只对当前宿主支持文本提取的 PDF / Word / Excel 生效；图片与纯文本仍按自动模式处理，扫描件可能提取不到文字。
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                  <div
                    ref={dropzoneRef}
                    className={cx('dsl-import-dropzone', dragOver && 'is-dragover', busy === 'file' && 'is-busy')}
                    role="button"
                    tabIndex={0}
                    aria-label="选择要导入的文件"
                    aria-disabled={busy !== null}
                    onClick={openFilePicker}
                    onKeyDown={onDropzoneKeyDown}
                    onDragEnter={onDropzoneDragEnter}
                    onDragOver={onDropzoneDragOver}
                    onDragLeave={onDropzoneDragLeave}
                    onDrop={onDropzoneDrop}
                  >
                    <span className="dsl-import-dropzone-icon" aria-hidden="true">
                      <Icon name={dragOver ? 'download' : 'upload'} size={23} />
                    </span>
                    <span className="dsl-import-dropzone-title">{dragOver ? '松手导入' : '把资料拖到这里'}</span>
                    <span className="dsl-import-dropzone-desc">
                      {dragOver ? '把文件放在这里，马上开始解析。' : `支持 ${FILE_HINT} · 一次一个文件，单文件 ≤ 42 MB`}
                    </span>
                    <span className="dsl-btn dsl-btn--primary dsl-btn--md dsl-import-dropzone-cta" aria-hidden="true">
                      <Icon name="file" size={17} />
                      <span className="dsl-btn-label">选择文件</span>
                    </span>
                  </div>
                  <input
                    ref={fileInputRef}
                    className="dsl-import-file-input"
                    type="file"
                    accept={FILE_ACCEPT}
                    onChange={onPickFile}
                    tabIndex={-1}
                    aria-label="选择文件"
                  />
                  {file ? (
                    <div className="dsl-import-filecard">
                      <span className="dsl-import-filecard-icon" aria-hidden="true"><Icon name="file" size={19} /></span>
                      <div className="dsl-import-filecard-info">
                        <div className="dsl-import-filecard-name" title={file.name}>{file.name}</div>
                        <div className="dsl-import-filecard-meta">{formatBytes(file.size)} · 已就绪，尚未解析</div>
                      </div>
                      <div className="dsl-import-filecard-actions">
                        <IconButton
                          icon="trash"
                          label="移除已选文件"
                          size="md"
                          disabled={busy !== null}
                          onClick={() => { setFile(null); setEntryError(null); setEntryNotice(null) }}
                        />
                        <Button
                          variant="primary"
                          icon="eye"
                          loading={busy === 'file'}
                          disabled={busy !== null}
                          onClick={() => void startFilePreview()}
                        >
                          解析并预览
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </>
              ) : null}

              {tab === 'text' ? (
                <>
                  <div className="dsl-import-fieldwrap">
                    <label className="dsl-field-label" htmlFor="dsl-import-text">粘贴题目、答案与解析</label>
                    <textarea
                      id="dsl-import-text"
                      className="dsl-textarea dsl-import-textarea"
                      rows={9}
                      value={text}
                      disabled={busy !== null}
                      spellCheck={false}
                      placeholder={TEXT_PLACEHOLDER}
                      onChange={event => { setText(event.target.value); if (entryError) setEntryError(null) }}
                      aria-describedby="dsl-import-text-hint"
                    />
                    <div id="dsl-import-text-hint" className="dsl-field-hint">
                      AI 会通读整份内容块并判断题目、答案、题型与知识点；不需要本地规则，也不会用正则猜题型。
                    </div>
                  </div>
                  <div className="dsl-import-submit-row">
                    <span className="dsl-import-counter">{text.trim() ? `已输入 ${text.length} 个字符` : '支持直接粘贴题目、解析或课堂笔记'}</span>
                    <Button
                      variant="primary"
                      icon="eye"
                      loading={busy === 'text'}
                      disabled={busy !== null || !text.trim()}
                      onClick={() => void startTextPreview()}
                    >
                      解析文本
                    </Button>
                  </div>
                </>
              ) : null}

              {tab === 'link' ? (
                <form
                  className="dsl-import-linkform"
                  noValidate
                  onSubmit={event => { event.preventDefault(); void startLinkPreview() }}
                >
                  <div className="dsl-import-fieldwrap">
                    <label className="dsl-field-label" htmlFor="dsl-import-link">DeepSeek 分享链接</label>
                    <div className="dsl-import-linkrow">
                      <span className="dsl-input-icon">
                        <Icon name="link" size={16} />
                        <input
                          id="dsl-import-link"
                          className="dsl-input"
                          type="url"
                          inputMode="url"
                          autoComplete="off"
                          spellCheck={false}
                          placeholder="https://chat.deepseek.com/share/…"
                          value={link}
                          disabled={busy !== null}
                          onChange={event => { setLink(event.target.value); if (entryError) setEntryError(null) }}
                          aria-describedby="dsl-import-link-hint"
                        />
                      </span>
                      <Button
                        type="submit"
                        variant="primary"
                        icon="eye"
                        loading={busy === 'link'}
                        disabled={busy !== null || !link.trim()}
                      >
                        分析分享链接
                      </Button>
                    </div>
                    <div id="dsl-import-link-hint" className="dsl-field-hint">
                      粘贴公开分享链接（以 https:// 开头）。分析可能需要几秒；若链接失效或需要登录，可改用「文本」粘贴正文。
                    </div>
                  </div>
                </form>
              ) : null}

              {busy ? (
                <div className="dsl-import-progress">
                  <Spinner label={busyLabel || '正在处理…'} />
                  {jobState ? (
                    <div className="dsl-import-jobpanel">
                      <div className="dsl-import-jobmets">
                        <span>已分析 {jobState.job.progress?.analyzedChunks ?? 0}/{jobState.job.progress?.totalChunks ?? 0} 块</span>
                        {jobFailureCount > 0 ? <span>未完成 {jobFailureCount} 块</span> : null}
                        {jobState.job.progress?.matchedFile ? <span>文件答案区匹配 {jobState.job.progress.matchedFile} 题</span> : null}
                        {jobState.job.progress?.matchedKnowledge ? <span>知识库匹配 {jobState.job.progress.matchedKnowledge} 题</span> : null}
                        {jobState.job.progress?.answered ? <span>AI 补答 {jobState.job.progress.answered} 题</span> : null}
                        {jobState.job.progress?.conflicts ? <span>冲突 {jobState.job.progress.conflicts} 题</span> : null}
                        {jobState.job.docType ? <span>文档类型 {jobState.job.docType}</span> : null}
                      </div>
                      <div className="dsl-import-jobactions">
                        {jobState.job.paused || jobState.job.status === 'paused' ? (
                          <Button size="sm" icon="play" loading={jobControlAction === 'resume'} disabled={jobActionBusy && jobControlAction !== 'resume'} onClick={() => void controlImportJob('resume')}>继续</Button>
                        ) : (
                          <Button size="sm" icon="pause" loading={jobControlAction === 'pause'} disabled={jobActionBusy && jobControlAction !== 'pause'} onClick={() => void controlImportJob('pause')}>暂停</Button>
                        )}
                        <Button
                          size="sm"
                          variant="ghost"
                          icon="close"
                          loading={jobControlAction === 'cancel'}
                          disabled={jobActionBusy && jobControlAction !== 'cancel'}
                          onClick={() => void controlImportJob('cancel')}
                        >取消</Button>
                        <Button size="sm" variant="ghost" disabled={jobActionBusy} onClick={() => {
                          previewSeqRef.current += 1
                          setBusy(null); setJobState(null); setBusyLabel('')
                          setEntryNotice('导入任务已放到后台继续运行；可在下方导入历史查看进度，完成后点「查看结果」。')
                          void loadBatches('poll')
                          void loadBudget(true)
                        }}>后台运行</Button>
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {tab === 'file' && entryNotice ? <InlineNotice tone="info">{entryNotice}</InlineNotice> : null}

              {entryError ? (
                <InlineNotice
                  tone="error"
                  action={tab === 'link' ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        changeTab('text')
                        window.setTimeout(() => document.getElementById('dsl-import-text')?.focus(), 0)
                      }}
                    >
                      改用粘贴正文
                    </Button>
                  ) : undefined}
                >
                  {entryError}
                </InlineNotice>
              ) : null}
            </Card>
          </section>

          <section className="dsl-import-recent" aria-label="最近导入">
            <SectionHeader
              icon="clock"
              title="最近导入"
              description="确认后的批次才会写入当前学习区；导入后可在这里撤销。"
              action={batches.length > 0 || batchesTotal > 0 ? <span className="dsl-import-recent-count" aria-live="polite">已显示 {batches.length} / 共 {batchesTotal} 条</span> : undefined}
            />
            {batchesError ? (
              <div className="dsl-import-recent-error">
                <InlineNotice tone="error" action={<Button size="sm" variant="secondary" loading={batchesRefreshing} onClick={() => void loadBatches('manual')}>重试</Button>}>
                  {batchesError} 将自动重试。
                </InlineNotice>
              </div>
            ) : null}
            {batchesLoading && batches.length === 0 ? (
              <Card className="dsl-import-recent-loading"><Spinner label="正在加载导入记录…" /></Card>
            ) : null}
            {!batchesLoading && !batchesError && batches.length === 0 ? (
              <EmptyState
                icon="upload"
                title="还没有导入记录"
                description="从上方选择文件、粘贴文本或分析分享链接。识别结果会先进入预览，确认后才会写入当前学习区。"
                actionLabel="导入第一份资料"
                onAction={focusDropzone}
              />
            ) : null}
            {batches.length > 0 ? (
              <div className="dsl-import-batches" aria-busy={batchesLoading}>
                {batches.map(batch => (
                  <BatchRow
                    key={batch.id}
                    batch={batch}
                    budget={budget}
                    onUndo={requestUndo}
                    onDelete={requestDeleteImport}
                    onEnrich={requestEnrichImport}
                    onOpenReady={batch => void openReadyBatch(batch)}
                    onControl={(b, action) => void controlBatchFromHistory(b, action)}
                    onRepairSource={batch => void repairImportSource(batch)}
                    repairingSource={Boolean(repairSourceBusy[batch.id])}
                    repairSourceError={repairSourceErrors[batch.id] ?? null}
                    controlAction={batchControlBusy[batch.id] ?? null}
                    busy={uiMutationBusy}
                    previewBusy={openingPreviewIds.size > 0}
                    previewOpenForBatch={previewOpen && preview?.batchId === batch.id}
                  />
                ))}
              </div>
            ) : null}
            {loadMoreError ? (
              <div className="dsl-import-recent-error">
                <InlineNotice tone="error" action={<Button size="sm" variant="secondary" loading={loadingMore} onClick={() => void loadMoreBatches()}>重试加载</Button>}>
                  {loadMoreError}
                </InlineNotice>
              </div>
            ) : null}
            {(hasMoreBatches || (batches.length > 0 && batches.length >= batchesTotal)) ? (
              <div className="dsl-import-recent-more">
                {hasMoreBatches ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    icon="chevronDown"
                    loading={loadingMore}
                    disabled={loadingMore || !nextCursor}
                    onClick={() => void loadMoreBatches()}
                  >
                    加载更多
                  </Button>
                ) : (
                  <span className="dsl-import-recent-done">已显示全部记录</span>
                )}
              </div>
            ) : null}
          </section>
        </div>

        <Modal
          open={previewOpen && preview !== null}
          onClose={closePreview}
          title="核对识别结果"
          description={preview ? `${preview.sourceName} · ${formatDateTime(preview.parsedAt) || '刚刚解析'}` : undefined}
          icon="eye"
          size="xl"
          footer={preview ? (
            <div className="dsl-import-preview-foot">
              {commitError ? <InlineNotice tone="error">{commitError}</InlineNotice> : null}
              <label className="dsl-import-partial-consent dsl-import-preview-ai-similar">
                <input
                  type="checkbox"
                  checked={generateAiSimilar}
                  disabled={committing || previewControlBusy}
                  onChange={event => setGenerateAiSimilar(event.target.checked)}
                />
                <span>
                  <strong>同时生成 AI 相似题：</strong>
                  每道原题最多生成 1 道 AI 相似题；不勾选时只做分类与缺答案 AI 补全，不生成相似题。
                </span>
              </label>
              {previewPartialConfirm ? (
                <label className="dsl-import-partial-consent">
                  <input
                    type="checkbox"
                    checked={allowPartialImport}
                    disabled={committing || previewControlBusy}
                    onChange={event => setAllowPartialImport(event.target.checked)}
                  />
                  <span>
                    <strong>仅导入已完成部分：</strong>
                    {previewCoverageNow?.known
                      ? `${partialCoverageSummary(previewCoverageNow)}。`
                      : '这条旧记录缺少完整的资料块覆盖信息。'}
                    勾选后只保存当前已完成结果，未完成内容不会导入，也不会自动补全。
                  </span>
                </label>
              ) : null}
              {previewRetry && !previewRetry.allowed && (previewBlocked || previewShowRetry) ? (
                <p className="dsl-import-preview-footreason">{previewRetry.reason}</p>
              ) : null}
              <div className="dsl-import-preview-footrow">
                <span className="dsl-import-preview-footinfo" aria-live="polite">
                  {previewNormalConfirm
                    ? selectedTotal > 0
                      ? `已选 ${effectiveSelection.questionKeys.length} 题 · ${effectiveSelection.nodeKeys.length} 个知识点 · ${effectiveSelection.edgeKeys.length} 条关系${previewEngine ? ` · ${previewEngine.label}` : ''}`
                      : '至少选择 1 项才能导入'
                    : previewPartialConfirm
                      ? previewCoverageNow?.known
                        ? `当前结果不完整：${partialCoverageSummary(previewCoverageNow)}。${selectedTotal > 0 ? `有效选择 ${selectedTotal} 项。` : '请至少选择 1 项有效内容。'}`
                        : `这条旧记录缺少完整的分块覆盖信息。${selectedTotal > 0 ? `有效选择 ${selectedTotal} 项。` : '请至少选择 1 项有效内容。'}`
                      : '当前批次不能确认导入；请关闭后按卡片提示处理，或重新导入。'
                  }
                </span>
                <Button variant="secondary" disabled={committing || previewControlBusy} onClick={closePreview}>
                  {previewNormalConfirm || previewPartialConfirm ? '稍后确认' : '关闭'}
                </Button>
                {previewShowRetry && previewRetry ? (
                  <Button
                    variant={previewBlocked ? 'primary' : 'secondary'}
                    icon="refresh"
                    loading={previewRetryBusy}
                    disabled={!previewRetry.allowed || committing || (previewControlBusy && !previewRetryBusy)}
                    title={!previewRetry.allowed ? previewRetry.reason : undefined}
                    onClick={() => void retryPreviewBatch()}
                  >
                    重试失败块
                  </Button>
                ) : null}
                {previewNormalConfirm ? (
                  <Button
                    variant="primary"
                    icon="check"
                    loading={committing}
                    disabled={committing || selectedTotal === 0 || previewControlBusy}
                    onClick={() => void confirmImport()}
                  >
                    确认导入
                  </Button>
                ) : previewPartialConfirm ? (
                  <Button
                    variant="primary"
                    icon="check"
                    loading={committing}
                    disabled={committing || !allowPartialImport || selectedTotal === 0 || previewControlBusy}
                    onClick={() => void confirmImport()}
                  >
                    仅导入已完成部分
                  </Button>
                ) : null}
              </div>
            </div>
          ) : undefined}
        >
          {preview ? (
            <PreviewBody
              preview={preview}
              selection={selection}
              onChange={setSelection}
              batch={previewBatch}
              onExplainQuestion={explainPreviewQuestion}
              explainDisabled={committing || previewControlBusy}
            />
          ) : null}
        </Modal>

        {explanationRequest ? (
          <ExplanationModal
            key={explanationTargetKey(explanationRequest.target)}
            spaceId={activeSpace.id}
            target={explanationRequest.target}
            questionType={explanationRequest.questionType}
            subject={explanationRequest.subject}
            onClose={closePreviewExplanation}
          />
        ) : null}

        <Modal
          open={undoTarget !== null}
          onClose={closeUndo}
          title="撤销这次导入？"
          description={undoTarget ? `「${undoTarget.sourceName}」` : undefined}
          icon="undo"
          size="md"
          footer={(
            <>
              <Button variant="secondary" data-autofocus disabled={undoing} onClick={closeUndo}>保留</Button>
              <Button variant="danger" loading={undoing} onClick={() => void confirmUndo()}>撤销导入</Button>
            </>
          )}
        >
          {undoError ? <div className="dsl-import-undo-error"><InlineNotice tone="error">{undoError}</InlineNotice></div> : null}
          <p className="dsl-import-undo-text">
            将移除这次导入新增的题目、知识点和关系。如果其中已有作答记录或其他学习证据，系统会拒绝整批撤销并保留数据。
          </p>
        </Modal>

        <Modal
          open={deleteTarget !== null}
          onClose={closeDeleteModal}
          title="删除导入记录"
          description={deleteTarget ? `「${deleteTarget.sourceName}」` : undefined}
          icon="trash"
          size="md"
          footer={deleteTarget ? (
            <div className="dsl-import-delete-foot">
              {deletePlan?.disabled && deleteImpact ? (
                <p className="dsl-import-delete-footreason">{deletePlan.reason}</p>
              ) : null}
              <div className="dsl-import-delete-footrow">
                <Button variant="secondary" data-autofocus disabled={deleting} onClick={closeDeleteModal}>取消</Button>
                <Button
                  variant="danger"
                  icon="trash"
                  loading={deleting}
                  disabled={!deletePlan || deletePlan.disabled || deleteImpactLoading || !deleteImpact}
                  onClick={() => void confirmDeleteImport()}
                >
                  {deletePlan ? deletePlan.buttonLabel : '永久删除记录'}
                </Button>
              </div>
            </div>
          ) : undefined}
        >
          {deleteTarget ? (
            <div className="dsl-import-delete">
              <div className="dsl-import-delete-summary">
                <div className="dsl-import-delete-headline">
                  <strong>{deleteTarget.sourceName || '未命名资料'}</strong>
                  {deleteTargetMeta ? <Badge tone={deleteTargetMeta.tone} icon={deleteTargetMeta.icon}>{deleteTargetMeta.label}</Badge> : null}
                </div>
                <p className="dsl-import-delete-note">此操作不可撤销。删除前会核对现存内容与引用关系。</p>
              </div>

              {deleteImpactLoading ? (
                <div className="dsl-import-delete-loading"><Spinner label="正在检查删除影响…" /></div>
              ) : deleteImpactError ? (
                <InlineNotice
                  tone="error"
                  action={<Button size="sm" variant="secondary" loading={deleteImpactLoading} onClick={retryDeleteImpact}>重试</Button>}
                >
                  {deleteImpactError}
                </InlineNotice>
              ) : deleteImpact ? (
                <>
                  <div className="dsl-import-delete-impact">
                    <div className="dsl-import-delete-section">
                      <h3 className="dsl-import-delete-heading">现存内容</h3>
                      <div className="dsl-import-delete-counts">
                        <span><b>{deleteImpact.counts.questions}</b> 题</span>
                        <span><b>{deleteImpact.counts.nodes}</b> 个知识点</span>
                        <span><b>{deleteImpact.counts.edges}</b> 条关系</span>
                        <span><b>{deleteImpact.counts.documents}</b> 份资料</span>
                      </div>
                      {deleteHistoricalChanged && deleteTarget.counts ? (
                        <span className="dsl-import-delete-counts-snapshot">
                          导入时：{deleteTarget.counts.questions} 题 · {deleteTarget.counts.nodes} 个知识点 · {deleteTarget.counts.edges} 条关系{deleteTarget.counts.documents ? ` · ${deleteTarget.counts.documents} 份资料` : ''}
                        </span>
                      ) : null}
                    </div>
                  </div>

                  {(!deleteImpact.canDeleteRecord || !deleteImpact.canDeleteContent) && deleteImpact.blockers.length > 0 ? (
                    <InlineNotice tone="warn" icon="alert">
                      <strong>部分内容暂不能删除：</strong>
                      <ul className="dsl-import-delete-list">
                        {deleteImpact.blockers.map((blocker, index) => (
                          <li key={`${blocker.kind}-${blocker.entityId}-${index}`}>
                            <b>{blocker.count}</b> 项{blocker.label ? `（${blocker.label}）` : ''}：{blocker.message}
                          </li>
                        ))}
                      </ul>
                    </InlineNotice>
                  ) : null}
                  {deleteTargetCommitted ? (
                    <div className="dsl-import-delete-modes" role="radiogroup" aria-label="删除方式">
                      <label className={cx('dsl-import-delete-option', deleteMode === 'record' && 'is-selected', deleteRecordPlan?.disabled && 'is-disabled')}>
                        <input
                          type="radio"
                          name="dsl-import-delete-mode"
                          value="record"
                          checked={deleteMode === 'record'}
                          disabled={deleting || !deleteRecordPlan || deleteRecordPlan.disabled}
                          onChange={() => { setDeleteMode('record'); setDeleteError(null) }}
                        />
                        <span className="dsl-import-delete-option-body">
                          <span className="dsl-import-delete-option-head">
                            <strong>仅删除记录，保留已导入内容</strong>
                            <Badge tone="success">推荐</Badge>
                          </span>
                          <span className="dsl-import-delete-option-desc">删除这条导入历史，不删除题库、知识树和知识库中的现有内容。</span>
                          {deleteRecordPlan?.disabled ? <span className="dsl-import-delete-option-reason">{deleteRecordPlan.reason}</span> : null}
                        </span>
                      </label>
                      <label className={cx('dsl-import-delete-option', deleteMode === 'content' && 'is-selected', deleteContentPlan?.disabled && 'is-disabled')}>
                        <input
                          type="radio"
                          name="dsl-import-delete-mode"
                          value="content"
                          checked={deleteMode === 'content'}
                          disabled={deleting || !deleteContentPlan || deleteContentPlan.disabled}
                          onChange={() => { setDeleteMode('content'); setDeleteError(null) }}
                        />
                        <span className="dsl-import-delete-option-body">
                          <span className="dsl-import-delete-option-head">
                            <strong>删除记录与内容</strong>
                          </span>
                          <span className="dsl-import-delete-option-desc">删除记录与内容（同时删除这些题相关的作答记录和测验题目条目）；删除后不可恢复，错题不保留。</span>
                          {deleteContentPlan?.disabled ? <span className="dsl-import-delete-option-reason">{deleteContentPlan.reason}</span> : null}
                        </span>
                      </label>
                    </div>
                  ) : (
                    <div className="dsl-import-delete-recordonly">
                      <p>此记录不支持选择保留已导入内容，具体清理范围见下方方案。</p>
                      {deletePlan?.disabled ? (
                        <InlineNotice tone="warn" icon="alert">{deletePlan.reason}</InlineNotice>
                      ) : null}
                    </div>
                  )}
                  <InlineNotice tone="info" icon="info">
                    <strong>本次删除方案：</strong>
                    <ul className="dsl-import-delete-list">
                      {deleteNotes.map((note, index) => <li key={index}>{note}</li>)}
                    </ul>
                  </InlineNotice>
                </>
              ) : (
                <InlineNotice tone="error" action={<Button size="sm" variant="secondary" onClick={retryDeleteImpact}>重试</Button>}>
                  未能读取删除影响，请重试。
                </InlineNotice>
              )}

              {deleteError ? <InlineNotice tone="error">{deleteError}</InlineNotice> : null}
            </div>
          ) : null}
        </Modal>

        <Modal
          open={enrichTarget !== null}
          onClose={closeEnrichModal}
          title="AI 补全导入内容？"
          description={enrichTarget ? `「${enrichTarget.sourceName}」· 现存题目 ${enrichTarget.liveCounts?.questions ?? 0} 道` : undefined}
          icon="sparkles"
          size="md"
          footer={enrichTarget ? (
            <div className="dsl-import-enrich-foot">
              <div className="dsl-import-enrich-footrow">
                <Button variant="secondary" data-autofocus disabled={enrichSubmitting} onClick={closeEnrichModal}>取消</Button>
                <Button
                  variant="primary"
                  icon="sparkles"
                  loading={enrichSubmitting}
                  disabled={enrichSubmitting || !enrichTargetTrigger || !enrichTargetTrigger.allowed}
                  onClick={() => void confirmEnrichImport()}
                >
                  {enrichTargetTrigger?.confirmLabel ?? '开始 AI 补全'}
                </Button>
              </div>
            </div>
          ) : undefined}
        >
          {enrichTarget ? (
            <div className="dsl-import-enrich">
              <div className="dsl-import-enrich-scope">
                <p>{enrichmentScopeSummary(enrichSimilar)}</p>
                <p>补全在后台运行，会再次调用 AI（产生花费）并计入后台任务；可在导入列表中查看进度。</p>
              </div>
              {enrichTargetTrigger && !enrichTargetTrigger.allowed ? (
                <InlineNotice tone="warn" icon="alert">{enrichTargetTrigger.reason}</InlineNotice>
              ) : null}
              <fieldset className="dsl-import-enrich-fieldset">
                <legend className="dsl-import-enrich-legend">每道原题生成相似题</legend>
                <div className="dsl-import-enrich-options">
                  {[0, 1, 2, 3].map(count => (
                    <label key={count} className={cx('dsl-import-enrich-option', enrichSimilar === count && 'is-selected')}>
                      <input
                        type="radio"
                        name="dsl-import-enrich-similar"
                        value={count}
                        checked={enrichSimilar === count}
                        disabled={enrichSubmitting}
                        onChange={() => { setEnrichSimilar(count); setEnrichError(null) }}
                      />
                      <span>{count === 0 ? '0 道（仅补答/分类）' : `${count} 道`}</span>
                    </label>
                  ))}
                </div>
                <p className="dsl-import-enrich-hint">
                  {enrichSimilar === 0
                    ? '不生成相似题；仅补答缺答案题并进行分类、讲解。'
                    : `每道现存原题最多生成 ${enrichSimilar} 道相似题；已有相似题不会重复添加。`}
                </p>
              </fieldset>
              {enrichError ? <InlineNotice tone="error">{enrichError}</InlineNotice> : null}
            </div>
          ) : null}
        </Modal>
      </div>
    </>
  )
}
