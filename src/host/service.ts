import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type {
  AttemptAnswer, AutoConfirmResult, BootstrapPayload, ExplanationDoc, ExplanationResult, ExplanationTarget, FileInfo,
  ImportPreview, ImportCommitResult, KnowledgeEdgeInput,
  KnowledgeNodeInput, QuestionInput, Quiz, QuizConfig, QuizDraftMeta, QuizResultItem, QuizSubmission, Space, TodayPayload,
  QuestionType, Question, SessionMeta, KnowledgeDoc, KnowledgeDocSummary, KnowledgeImportResult, KnowledgeSearchHit,
  ImportProposalNode, ImportProposalEdge, ImportProposalQuestion,
  ImportBatch, ImportJobState, ImportJobProgress, ImportAnswerKey,
  ImportDeleteImpact, ImportDeleteResult, ImportEnrichment, WrongKnowledgeBackfillResult, ImportSourceRepairResult,
  WorkspaceBindingInfo, WorkspaceOption,
} from '../shared/types.ts'
import type { LearnRpc, RpcMethod, SessionOrganizeResult } from '../shared/rpc.ts'
import { MAX_IMPORT_FILE_BYTES } from '../shared/types.ts'
import { renderPdfPages, renderOfficePages, convertImageToPng, getImportCapabilities, type ImportRenderer } from './render.ts'
import { clamp, normalizeTags, nowIso, pickSubjectColor } from '../shared/util.ts'
import { LearnError, LearnStore } from './store.ts'
import { LearnAI } from './ai.ts'
import { resolveInputText, textFromBuffer } from './importer.ts'
import { ImportUploadStore } from './import-upload-host.ts'
import { decodeTextBuffer } from './document-text.ts'
import { sniffImportIdentity } from '../shared/import-file-identity.ts'
import { validateQuestionAnswer } from '../shared/answer-contract.ts'
import { chunkSourceText, type TextChunk } from './chunking.ts'
import {
  extractImportSourceText, matchSourceQuestion, normalizeSourceStem, parseSourceQuestions,
  sourceHasAnswer, sourceQuestionType, type ParsedSourceQuestion,
} from './import-source-repair.ts'

export interface WorkspaceBridge {
  ensure(space: Space): Promise<string | null>
  list?(): Promise<WorkspaceOption[] | null>
  find?(workspaceId: string): Promise<WorkspaceOption | null>
  rename?(space: Space): Promise<void>
}

export interface OrganizeSessionInput {
  spaceId: string
  text: string
  sessionId?: string
  sessionTitle?: string
  turn?: number
  source?: 'auto' | 'manual'
}

export const APP_VERSION = '0.24.0'
/** Canonical extensions for MIME-typed uploads whose file name has no usable extension. */
const IMPORT_MIME_EXTENSIONS: Record<string, string> = {
  'application/pdf': '.pdf',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/heic': '.heic',
  'image/heif': '.heic',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'text/csv': '.csv',
  'application/csv': '.csv',
  'text/markdown': '.md',
  'text/x-markdown': '.md',
  'text/plain': '.txt',
  'application/json': '.json',
  'text/json': '.json',
}
const IMPORT_KNOWN_EXTENSIONS = new Set([
  '.pdf', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.heic', '.heif', '.bmp', '.tif', '.tiff',
  '.docx', '.xlsx', '.csv', '.txt', '.md', '.markdown', '.json',
])
const QUIZ_TYPES: QuestionType[] = ['single', 'multiple', 'true_false', 'fill', 'numeric', 'short', 'calculation', 'essay']
const OBJECTIVE_QUIZ_TYPES: QuestionType[] = ['single', 'multiple', 'true_false', 'fill', 'numeric']
const SUBJECTIVE_QUESTION_TYPES: QuestionType[] = ['short', 'calculation', 'essay']
const ANSWER_BATCH_SIZE = 30
const MIN_STRUCTURED_SPLIT_CHARS = 600
const AUTO_CONFIRM_CONFIDENCE = 0.85
const CONFLICT_REVIEW_BATCH_SIZE = 5
const EXPLANATION_PROMPT_VERSION = 'explain-v2'
const EXPLANATION_SCHEMA_VERSION = 1
const STALE_WRONG_KNOWLEDGE_RUN_MS = 10 * 60 * 1000
function explanationStableJson(value: unknown): string {
  const normalize = (input: unknown): any => {
    if (Array.isArray(input)) return input.map(normalize)
    if (input && typeof input === 'object') {
      const out: Record<string, any> = {}
      for (const key of Object.keys(input as Record<string, unknown>).sort()) {
        out[key] = normalize((input as Record<string, unknown>)[key])
      }
      return out
    }
    return input
  }
  return JSON.stringify(normalize(value))
}
interface ExplanationSnapshot {
  content: string
  type: QuestionType
  options: Array<{ key: string; text: string }>
  answerText: string
  explanation: string
  subject: string
  difficulty: number
  tags: string[]
  reference: unknown
}
interface ResolvedExplanationTarget {
  cacheKey: string
  sourceKind: string
  sourceId: string
  sourceName: string
  batchId?: string
  questionId?: string
  questionType: QuestionType
  subject: string
  requiresReview: boolean
  snapshot: ExplanationSnapshot
}
interface SourceRepairTarget {
  content?: string
  type?: QuestionType
  options?: Array<{ key: string; text: string }>
  answer?: any
  answerText?: string
  explanation?: string
  answerSource?: string
  answerStatus?: string
  status?: string
  sourceNumber?: string
}
function typeLabel(t: QuestionType): string {
  return ({ single: '单选', multiple: '多选', true_false: '判断', fill: '填空', numeric: '数值', short: '简答', calculation: '计算', essay: '论述' } as Record<QuestionType, string>)[t]
}

function answerSpecHasContent(answer: unknown): boolean {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return false
  const spec: any = answer
  if (Array.isArray(spec.choice)) {
    if (spec.choice.some((value: unknown) => String(value).trim() !== '')) return true
  } else if (typeof spec.choice === 'string' && spec.choice.trim() !== '') {
    return true
  }
  if (Array.isArray(spec.accepted) && spec.accepted.some((value: unknown) => String(value).trim() !== '')) return true
  if (typeof spec.reference === 'string' && spec.reference.trim() !== '') return true
  return typeof spec.value === 'number' && Number.isFinite(spec.value)
}

function explanationTargetNeedsReview(value: {
  answerSource?: unknown
  answerStatus?: unknown
  answerText?: unknown
  answer?: unknown
}): boolean {
  const source = String(value.answerSource ?? '')
  const status = String(value.answerStatus ?? '')
  const noAnswer = !String(value.answerText ?? '').trim() && !answerSpecHasContent(value.answer)
  return source === 'ai_conflict' || status === 'conflict' || source === 'missing' || status === 'missing' || noAnswer
}

function answerSpecDisplayText(answer: unknown): string {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return ''
  const spec: any = answer
  if (Array.isArray(spec.choice)) return spec.choice.join('、')
  if (spec.choice !== undefined && spec.choice !== null) return String(spec.choice)
  if (Array.isArray(spec.accepted) && spec.accepted.length > 0) return spec.accepted.join('、')
  if (typeof spec.reference === 'string' && spec.reference.trim()) return spec.reference.trim()
  if (spec.value !== undefined && spec.value !== null) return `${spec.value}${spec.unit ? ` ${spec.unit}` : ''}`
  return ''
}

function isVerifiedAutoConfirmCandidate(question: Question): boolean {
  if (question.status !== 'needs_review') return false
  if (question.answerSource !== 'ai_verified' || question.answerStatus !== 'ready') return false
  const confidence = Number(question.answerConfidence)
  if (!Number.isFinite(confidence) || confidence < AUTO_CONFIRM_CONFIDENCE) return false
  return Boolean(String(question.answerText ?? '').trim()) || answerSpecHasContent(question.answer)
}

function importErrorMessage(error: unknown): string {
  const err = error as any
  const message = String(err?.message ?? error ?? '')
  const code = typeof err?.code === 'string' ? err.code : ''
  return (code && !message.includes(code) ? `${code}: ${message}` : message).slice(0, 600)
}

function splitTextForStructuredRetry(text: string): [string, string] | null {
  if (text.length <= 1) return null
  const mid = Math.floor(text.length / 2)
  const candidates: number[] = []
  const before = text.lastIndexOf('\n', mid)
  const after = text.indexOf('\n', mid)
  if (before > 0 && before < text.length - 1) candidates.push(before)
  if (after > 0 && after < text.length - 1) candidates.push(after)
  candidates.sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid))
  for (const cut of candidates) {
    const left = text.slice(0, cut)
    const right = text.slice(cut)
    if (left.trim() && right.trim() && left.length < text.length && right.length < text.length) return [left, right]
  }
  let cut = mid
  // Never split a UTF-16 surrogate pair in half.
  const prev = text.charCodeAt(cut - 1)
  if (prev >= 0xd800 && prev <= 0xdbff && cut < text.length) cut += 1
  const left = text.slice(0, cut)
  const right = text.slice(cut)
  if (!left.trim() || !right.trim() || cut <= 0 || cut >= text.length) return null
  return [left, right]
}

interface StructuredImportPart {
  summary?: string
  nodes?: ImportProposalNode[]
  edges?: ImportProposalEdge[]
  questions?: ImportProposalQuestion[]
  answerKeys?: ImportAnswerKey[]
}

/** Concatenate per-shard AI results, re-keying nodes/edges so shards cannot collide. */
function mergeStructuredImportParts(parts: StructuredImportPart[]): {
  summary: string; nodes: ImportProposalNode[]; edges: ImportProposalEdge[]
  questions: ImportProposalQuestion[]; answerKeys: ImportAnswerKey[]
} {
  const nodes: ImportProposalNode[] = []
  const edges: ImportProposalEdge[] = []
  const questions: ImportProposalQuestion[] = []
  const answerKeys: ImportAnswerKey[] = []
  const summaries: string[] = []
  let nodeSeq = 0
  let edgeSeq = 0
  for (const part of parts) {
    const summary = String(part?.summary ?? '').trim()
    if (summary) summaries.push(summary)
    const keyMap = new Map<string, string>()
    const nodeStart = nodes.length
    for (const node of Array.isArray(part?.nodes) ? part.nodes : []) {
      if (!node) continue
      const oldKey = String((node as any).key ?? '')
      const newKey = `n${++nodeSeq}`
      if (oldKey) keyMap.set(oldKey, newKey)
      nodes.push({ ...node, key: newKey })
    }
    for (let i = nodeStart; i < nodes.length; i++) {
      const parent = nodes[i]!.parentId
      if (!parent) continue
      const mapped = keyMap.get(String(parent))
      nodes[i] = { ...nodes[i]!, parentId: mapped && mapped !== nodes[i]!.key ? mapped : undefined }
    }
    for (const edge of Array.isArray(part?.edges) ? part.edges : []) {
      if (!edge) continue
      const fromKey = keyMap.get(String(edge.fromKey))
      const toKey = keyMap.get(String(edge.toKey))
      if (!fromKey || !toKey || fromKey === toKey) continue
      edges.push({ ...edge, key: `e${++edgeSeq}`, fromKey, toKey, relation: edge.relation, selected: true })
    }
    for (const q of Array.isArray(part?.questions) ? part.questions : []) {
      if (q) questions.push({ ...q })
    }
    for (const ak of Array.isArray(part?.answerKeys) ? part.answerKeys : []) {
      if (ak) answerKeys.push({ ...ak })
    }
  }
  return { summary: summaries.join(' '), nodes, edges, questions, answerKeys }
}

/** Deterministic search/index text for the minimal extraction path. It never claims to be a full transcript. */
function buildQuestionIndexTranscript(
  questions: ImportProposalQuestion[],
  done: Array<{ index: number; data: any }>,
  pageMode: boolean,
): string {
  const blocks: string[] = []
  let questionNumber = 0
  for (const chunk of done.slice().sort((a, b) => a.index - b.index)) {
    const chunkQuestions = questions.filter(q => Number(q.source?.chunkIndex) === chunk.index)
    if (chunkQuestions.length > 0) {
      for (const q of chunkQuestions) {
        questionNumber += 1
        const lines: string[] = []
        const page = Number.isFinite(Number(q.sourcePage)) && Number(q.sourcePage) > 0 ? `第 ${Number(q.sourcePage)} 页 · ` : ''
        lines.push(`${page}题目 ${questionNumber}：${String(q.content ?? '').trim() || '（无题干）'}`)
        const options = Array.isArray(q.options) ? q.options : []
        if (options.length > 0) lines.push(`选项：${options.map(o => `${String(o.key ?? '')}. ${String(o.text ?? '')}`.trim()).join('；')}`)
        const explicitAnswer = String(q.answerText ?? '').trim()
        const rawAnswer: unknown = (q as any).answer
        const structuredAnswer = typeof rawAnswer === 'string'
          ? rawAnswer.trim()
          : rawAnswer && typeof rawAnswer === 'object' && Object.keys(rawAnswer as any).length > 0 ? JSON.stringify(rawAnswer) : ''
        const answer = explicitAnswer || structuredAnswer
        if (answer) lines.push(`答案：${answer}`)
        blocks.push(lines.join('\n'))
      }
      continue
    }
    const rawQuestions = Array.isArray(chunk.data?.questions) ? chunk.data.questions : []
    const prefix = pageMode ? `第 ${chunk.index + 1} 页` : `第 ${chunk.index + 1} 块`
    if (rawQuestions.length > 0) {
      blocks.push(`${prefix} · 本块的题目与已有题目重复，已合并到上方题目索引。`)
      continue
    }
    const summary = String(chunk.data?.summary ?? '').trim()
    const reason = String(chunk.data?.noQuestionsReason ?? '').trim()
    let note = ''
    if (/^本页未发现题目[：:]/.test(summary)) note = summary
    else if (summary) note = `本页未发现题目：${summary}`
    else if (reason) note = `本页未发现题目：${reason}`
    else note = '本页未发现题目：模型未返回题目或原因。'
    blocks.push(`${prefix} · ${note}`)
  }
  return `【题目优先索引：关键路径未做全文转写；以下仅为已提取题目、答案与无题说明，不代表完整原文】\n\n${blocks.join('\n\n')}`
}

/** Warnings produced by a previous import run; never carry them across a new snapshot. */
function isTransientImportWarning(value: unknown): boolean {
  const text = String(value ?? '').trim()
  return /^(?:有 \d+\/\d+ 块未完成模型分析|有 \d+\/\d+ 块因调用额度\/预算被阻断|AI 分析未成功：|AI 尚未完成解析|AI 当前不可用或全部分块分析失败|AI 未能完成任何分块分析|题目优先模式仅完成 \d+\/\d+ 块|当前为题目优先关键路径：|快速模式：|原始文档核对：|AI 补答校验|答案一致性校验：\d+ 道题|未生成全文转写|AI 没有返回页面转写|页面(?:导入|模式)采用分阶段|文档类型自动识别未完成|\d+ 道缺答案题)/.test(text)
}

function normalizeSimilarPerQuestion(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return 1
  return Math.max(0, Math.min(3, Math.trunc(parsed)))
}

function hasExplicitTruncationMarker(content: unknown): boolean {
  const text = String(content ?? '')
  return /本页被截断|AI\s*最小提取[^\n]{0,80}截断/.test(text)
}

function isExplicitlyTruncatedQuestion(content: unknown): boolean {
  return hasExplicitTruncationMarker(content)
}

function isAiStopError(error: unknown): boolean {
  const err = error as any
  const code = String(err?.code ?? '')
  if (code === 'AI_UNAVAILABLE' || code === 'AI_NO_MODEL') return true
  return /\b(?:AI_UNAVAILABLE|AI_NO_MODEL)\b/.test(String(err?.message ?? ''))
}

export class LearnService {
  readonly store: LearnStore
  readonly ai: LearnAI
  readonly dataDir: string
  private readonly importRenderer: ImportRenderer
  private readonly importUploadStore: ImportUploadStore
  readonly workspaceErrors = new Map<string, string>()
  private workspaceErrorStates = new Map<string, 'registry_unavailable' | 'unlinked'>()
  private bridge?: WorkspaceBridge
  private ctx: any
  private gradingTasks = new Map<string, Promise<Quiz>>()
  private analyzingTasks = new Map<string, Promise<Quiz>>()
  private handoutTasks = new Map<string, Promise<KnowledgeDoc>>()
  private importJobHandles = new Map<string, { promise: Promise<void>; pauseRequested: boolean; cancelRequested: boolean }>()
  private importEnrichmentHandles = new Map<string, Promise<void>>()
  private questionAutoConfirmHandles = new Map<string, { includeConflicts: boolean; promise: Promise<AutoConfirmResult> }>()
  private explanationTasks = new Map<string, Promise<ExplanationResult>>()
  private wrongKnowledgeWorkers = new Map<string, Promise<{ processed: number; applied: number; failed: number; skipped: number }>>()
  private sessionOrganizeTasks = new Map<string, Promise<SessionOrganizeResult>>()

  constructor(ctx: any, store: LearnStore, dataDir: string, bridge?: WorkspaceBridge, renderer?: Partial<ImportRenderer>) {
    this.ctx = ctx
    this.store = store
    this.dataDir = dataDir
    this.ai = new LearnAI(ctx, store, dataDir)
    this.bridge = bridge
    this.importRenderer = { renderPdfPages, renderOfficePages, convertImageToPng, getImportCapabilities, ...(renderer ?? {}) }
    this.importUploadStore = new ImportUploadStore(dataDir)
  }

  setBridge(bridge: WorkspaceBridge): void {
    this.bridge = bridge
  }

  private workspaceErrorMessage(error: unknown, fallback = 'DSH 工作区服务暂时不可用。'): string {
    const message = String((error as any)?.message ?? error ?? '').trim()
    return message || fallback
  }

  private clearWorkspaceError(spaceId: string): void {
    this.workspaceErrors.delete(spaceId)
    this.workspaceErrorStates.delete(spaceId)
  }

  private recordWorkspaceError(spaceId: string, message: string, state: 'registry_unavailable' | 'unlinked'): void {
    this.workspaceErrors.set(spaceId, message)
    this.workspaceErrorStates.set(spaceId, state)
    try { this.ctx?.logger?.warn?.(`[ds-learn] workspace ${state} for ${spaceId}: ${message.slice(0, 200)}`) } catch { /* logging is optional */ }
  }

  private normalizeWorkspaceOption(value: unknown): WorkspaceOption | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const raw = value as Record<string, unknown>
    const id = String(raw.id ?? raw.workspaceId ?? '').trim()
    if (!id) return null
    const title = String(raw.title ?? raw.name ?? id).trim() || id
    const path = String(raw.path ?? raw.cwd ?? raw.rootPath ?? raw.root ?? '').trim()
    return { id, title, ...(path ? { path } : {}) }
  }

  private async loadRegistryWorkspaceOptions(): Promise<WorkspaceOption[]> {
    if (!this.bridge) {
      throw new LearnError('WORKSPACE_UNAVAILABLE', 'DSH 工作区服务未就绪：当前插件没有工作区桥接，请重启 DSH 后重试。')
    }
    if (typeof this.bridge.list !== 'function') {
      throw new LearnError('WORKSPACE_UNAVAILABLE', 'DSH 工作区服务未提供工作区列表，请重启 DSH 或升级工作区服务。')
    }
    let raw: WorkspaceOption[] | null
    try {
      raw = await this.bridge.list()
    } catch (error: any) {
      if (String(error?.code ?? '') === 'WORKSPACE_UNAVAILABLE') throw error
      throw new LearnError('WORKSPACE_UNAVAILABLE', `读取 DSH 工作区列表失败：${this.workspaceErrorMessage(error)}`)
    }
    if (raw === null || raw === undefined) {
      throw new LearnError('WORKSPACE_UNAVAILABLE', 'DSH 工作区服务未就绪，请重启 DSH 或在设置中选择已有工作区。')
    }
    if (!Array.isArray(raw)) {
      throw new LearnError('WORKSPACE_UNAVAILABLE', 'DSH 工作区服务返回了无效的工作区列表。')
    }
    const seen = new Set<string>()
    const options: WorkspaceOption[] = []
    for (const item of raw) {
      const option = this.normalizeWorkspaceOption(item)
      if (!option || seen.has(option.id)) continue
      seen.add(option.id)
      options.push(option)
    }
    return options.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN') || a.id.localeCompare(b.id))
  }

  private async verifyWorkspaceBinding(workspaceId: string): Promise<{
    state: 'linked' | 'missing' | 'registry_unavailable' | 'unknown'
    option?: WorkspaceOption
    message?: string
  }> {
    const bridge = this.bridge
    if (!bridge) {
      return { state: 'registry_unavailable', message: 'DSH 工作区服务未就绪：当前插件没有工作区桥接，请重启 DSH 后重试。' }
    }
    if (typeof bridge.find === 'function') {
      try {
        const found = await bridge.find(workspaceId)
        if (!found) return { state: 'missing' }
        const option = this.normalizeWorkspaceOption(found)
        return option ? { state: 'linked', option } : { state: 'missing' }
      } catch (error: any) {
        return { state: 'registry_unavailable', message: this.workspaceErrorMessage(error) }
      }
    }
    if (typeof bridge.list === 'function') {
      try {
        const options = await this.loadRegistryWorkspaceOptions()
        const option = options.find(item => item.id === workspaceId)
        return option ? { state: 'linked', option } : { state: 'missing' }
      } catch (error: any) {
        return { state: 'registry_unavailable', message: this.workspaceErrorMessage(error) }
      }
    }
    return { state: 'unknown' }
  }

  private async findWorkspaceOption(workspaceId: string): Promise<WorkspaceOption | null> {
    const bridge = this.bridge
    if (!bridge) {
      throw new LearnError('WORKSPACE_UNAVAILABLE', 'DSH 工作区服务未就绪：当前插件没有工作区桥接，请重启 DSH 后重试。')
    }
    if (typeof bridge.find === 'function') {
      try {
        const found = await bridge.find(workspaceId)
        return found ? this.normalizeWorkspaceOption(found) : null
      } catch (error: any) {
        if (String(error?.code ?? '') === 'WORKSPACE_UNAVAILABLE') throw error
        throw new LearnError('WORKSPACE_UNAVAILABLE', `查询 DSH 工作区失败：${this.workspaceErrorMessage(error)}`)
      }
    }
    const options = await this.loadRegistryWorkspaceOptions()
    return options.find(item => item.id === workspaceId) ?? null
  }

  private async ensureSpaceWorkspace(space: Space, strict = false): Promise<Space> {
    const latestSpace = (): Space => this.store.getSpace(space.id)
    const manualBindingWon = (current: Space): boolean => Boolean(current.workspaceId && current.workspaceId !== space.workspaceId)
    const preferCurrentBinding = (): Space | undefined => {
      const current = latestSpace()
      if (!manualBindingWon(current)) return undefined
      this.clearWorkspaceError(space.id)
      return current
    }
    const fail = (message: string, state: 'registry_unavailable' | 'unlinked'): Space => {
      const changed = preferCurrentBinding()
      if (changed) return changed
      this.recordWorkspaceError(space.id, message, state)
      if (strict) throw new LearnError('WORKSPACE_UNAVAILABLE', message, { spaceId: space.id, state })
      return latestSpace()
    }
    if (!this.bridge) {
      return fail('DSH 工作区服务未就绪：当前插件无法访问工作区注册表，请重启 DSH 或在设置中选择已有工作区。', 'registry_unavailable')
    }
    if (space.workspaceId) {
      const verified = await this.verifyWorkspaceBinding(space.workspaceId)
      const changed = preferCurrentBinding()
      if (changed) return changed
      if (verified.state === 'linked') {
        this.clearWorkspaceError(space.id)
        return latestSpace()
      }
      if (verified.state === 'registry_unavailable') {
        return fail(verified.message || 'DSH 工作区服务未就绪，请重启 DSH 或稍后重试。', 'registry_unavailable')
      }
      if (verified.state === 'unknown') {
        this.clearWorkspaceError(space.id)
        return latestSpace()
      }
    }
    try {
      const wsId = await this.bridge.ensure(space)
      if (wsId) {
        const current = latestSpace()
        if (current.workspaceId === wsId) {
          this.clearWorkspaceError(space.id)
          return current
        }
        if (current.workspaceId === space.workspaceId) {
          const updated = this.store.updateSpace(space.id, { workspaceId: wsId })
          this.clearWorkspaceError(space.id)
          return updated
        }
        // Another binding won while ensure was in flight (normally a manual attachWorkspace).
        this.clearWorkspaceError(space.id)
        return current
      }
      return fail('DSH 工作区服务未就绪或未能创建学习区工作区，请重启 DSH 或在设置中选择已有工作区。', 'unlinked')
    } catch (error: any) {
      const state = String(error?.details?.reason ?? '') === 'registry_unavailable' ? 'registry_unavailable' : 'unlinked'
      const raw = String(error?.message ?? error ?? '').trim()
      const message = error?.code === 'WORKSPACE_UNAVAILABLE' && raw
        ? raw
        : `DSH 工作区创建或解析失败：${raw || '未知错误'}，请重启 DSH 或在设置中选择已有工作区。`
      return fail(message, state)
    }
  }

  private async workspaceStatus(spaceId: string): Promise<WorkspaceBindingInfo> {
    const original = this.store.getSpace(spaceId)
    const space = await this.ensureSpaceWorkspace(original, false)
    const lastError = this.workspaceErrors.get(space.id)
    if (space.workspaceId) {
      const verified = await this.verifyWorkspaceBinding(space.workspaceId)
      if (verified.state === 'linked' && verified.option) {
        return {
          state: 'linked', linked: true, workspaceId: verified.option.id, title: verified.option.title,
          ...(verified.option.path ? { path: verified.option.path } : {}),
        }
      }
      if (verified.state === 'registry_unavailable') {
        return {
          state: 'registry_unavailable', linked: false, workspaceId: space.workspaceId,
          message: verified.message || lastError || 'DSH 工作区服务未就绪，请重启 DSH 或稍后重试。',
        }
      }
      if (verified.state === 'unknown') {
        return { state: 'linked', linked: true, workspaceId: space.workspaceId, title: space.name }
      }
      return {
        state: 'missing', linked: false, workspaceId: space.workspaceId,
        message: lastError || '绑定的 DSH 工作区不存在，请重新选择或重启 DSH 自动修复。',
      }
    }
    if (this.bridge && typeof this.bridge.list === 'function') {
      try { await this.loadRegistryWorkspaceOptions() } catch (error: any) {
        return {
          state: 'registry_unavailable', linked: false,
          message: this.workspaceErrorMessage(error, lastError || 'DSH 工作区服务未就绪，请重启 DSH 或稍后重试。'),
        }
      }
    } else if (this.workspaceErrorStates.get(space.id) === 'registry_unavailable') {
      return {
        state: 'registry_unavailable', linked: false,
        message: lastError || 'DSH 工作区服务未就绪，请重启 DSH 或稍后重试。',
      }
    }
    return {
      state: 'unlinked', linked: false,
      message: lastError || '尚未绑定 DSH 工作区，请选择已有工作区或重启 DSH 自动创建。',
    }
  }

  private async workspaceOptions(spaceId: string): Promise<WorkspaceOption[]> {
    this.store.getSpace(spaceId)
    return this.loadRegistryWorkspaceOptions()
  }

  private async attachWorkspace(spaceId: string, workspaceId: string): Promise<WorkspaceBindingInfo> {
    const space = this.store.getSpace(spaceId)
    const id = String(workspaceId ?? '').trim()
    if (!id) throw new LearnError('BAD_REQUEST', '请选择要绑定的 DSH 工作区。')
    if (!this.bridge) {
      throw new LearnError('WORKSPACE_UNAVAILABLE', 'DSH 工作区服务未就绪：当前插件没有工作区桥接，请重启 DSH 后重试。')
    }
    let option: WorkspaceOption | null
    try {
      option = await this.findWorkspaceOption(id)
    } catch (error: any) {
      if (String(error?.code ?? '') === 'WORKSPACE_UNAVAILABLE') throw error
      throw new LearnError('WORKSPACE_UNAVAILABLE', `无法确认 DSH 工作区：${this.workspaceErrorMessage(error)}`)
    }
    if (!option) throw new LearnError('WORKSPACE_NOT_FOUND', '选择的 DSH 工作区不存在或已不可用。')
    const other = this.store.listSpaces().find(item => item.id !== space.id && item.workspaceId === id)
    if (other) {
      throw new LearnError('WORKSPACE_ALREADY_BOUND', `该 DSH 工作区已绑定到学习区「${other.name}」。`, {
        spaceId: other.id, workspaceId: id,
      })
    }
    if (space.workspaceId !== id) {
      this.store.updateSpace(space.id, { workspaceId: id })
      this.clearWorkspaceError(space.id)
      this.store.recordAudit(spaceId, 'space.workspace.attach', `绑定 DSH 工作区「${option.title}」`, {
        old: space.workspaceId ?? '', new: id, workspaceId: id, title: option.title,
        ...(option.path ? { path: option.path } : {}),
      }, 'space', spaceId)
    } else {
      this.clearWorkspaceError(space.id)
    }
    return this.workspaceStatus(spaceId)
  }

  async bootstrap(): Promise<BootstrapPayload> {
    let defaultSpace = this.store.consolidateSingleLibrary()
    defaultSpace = await this.ensureSpaceWorkspace(defaultSpace)
    const settings = this.store.getSettings()
    if (settings.activeSpaceId && !this.store.listSpaces().some(s => s.id === settings.activeSpaceId)) {
      this.store.updateSettings({ activeSpaceId: defaultSpace.id })
    }
    const spaces = this.store.listSpaces()
    const activeId = this.store.getSettings().activeSpaceId ?? spaces[0]?.id ?? defaultSpace.id
    const space = spaces.find(s => s.id === activeId) ?? spaces[0] ?? defaultSpace
    let today: TodayPayload | null = null
    try { today = this.store.getToday(space.id) } catch { today = null }
    const ai = await this.ai.status()
    try { this.store.markStaleAiJobs() } catch { /* stale AI job cleanup is best-effort; never refunds budget */ }
    try { this.resumeOrphanImportJobs(space.id) } catch { /* background import recovery is best-effort */ }
    try { this.recoverInterruptedImportEnrichments(spaces) } catch { /* enrichment recovery is best-effort */ }
    return {
      version: APP_VERSION, spaces, settings: this.store.getSettings(), aiAvailable: ai.available,
      today, serverTime: nowIso(), activeTag: this.store.getActiveTag(), tags: this.store.listAllTags(space.id),
    }
  }

  sweepExpiredQuizzes(nowMs = Date.now()): number {
    return this.store.sweepExpiredQuizzes(nowMs)
  }

  async organizeSession(input: OrganizeSessionInput): Promise<SessionOrganizeResult> {
    const spaceId = String(input?.spaceId ?? '').trim()
    this.store.getSpace(spaceId)
    const text = String(input?.text ?? '').trim()
    if (!text) {
      throw new LearnError('MISSING_SESSION_TEXT', '当前没有可读取的历史会话文本；请通过 text 参数提供要整理的会话内容。')
    }
    let turn: number | undefined
    if (input.turn !== undefined && input.turn !== null) {
      const parsedTurn = Number(input.turn)
      if (!Number.isInteger(parsedTurn) || parsedTurn < 0) {
        throw new LearnError('BAD_REQUEST', 'turn 必须是非负整数。')
      }
      turn = parsedTurn
    }
    const rawSessionId = String(input.sessionId ?? '').trim().slice(0, 200)
    const textHash = createHash('sha256').update(text).digest('hex').slice(0, 16)
    const sessionId = rawSessionId || `manual_${textHash}`
    const sessionTitle = this.sessionTitleFor(spaceId, sessionId, input.sessionTitle)
    const dedupeKey = rawSessionId && turn !== undefined
      ? `space:${spaceId}:session:${rawSessionId}:turn:${turn}`
      : `space:${spaceId}:text:${sessionId}:${textHash}${turn !== undefined ? `:turn:${turn}` : ''}`
    const running = this.sessionOrganizeTasks.get(dedupeKey)
    if (running) return running

    let task!: Promise<SessionOrganizeResult>
    task = (async (): Promise<SessionOrganizeResult> => {
      const previous = this.store.findOrganizeAudit(spaceId, dedupeKey)
      if (previous) {
        return {
          spaceId, sessionId, sessionTitle, ...(turn !== undefined ? { turn } : {}),
          created: 0, createdNodes: [], skipped: true, skippedReason: 'already-organized', auditId: previous.id,
        }
      }
      const result = await this.ai.analyzeTurn({
        spaceId, sessionId, sessionTitle, text, ...(turn !== undefined ? { turn } : {}),
      })
      const source = { kind: 'session' as const, sessionId, sessionTitle, ...(turn !== undefined ? { turn } : {}) }
      const allowedKinds = new Set(['concept', 'mistake', 'technique', 'formula', 'pitfall', 'example', 'link', 'other'])
      const outcome = this.store.withTransaction(() => {
        const createdNodes: SessionOrganizeResult['createdNodes'] = []
        for (const n of result.data.nodes.slice(0, 4)) {
          const kind = allowedKinds.has(n.kind) ? n.kind : 'concept'
          const existing = this.store.findNodeByTitle(spaceId, n.title, kind as any)
          if (existing) {
            const sessions = [...new Set([...existing.sessionIds, sessionId])]
            if (sessions.length !== existing.sessionIds.length) this.store.updateNode(spaceId, existing.id, { sessionIds: sessions })
            continue
          }
          if (n.parentTitle) {
            const parentTitle = String(n.parentTitle).trim()
            const sameAsChild = parentTitle.toLowerCase() === String(n.title).trim().toLowerCase()
            if (parentTitle && !sameAsChild && !this.store.findNodeByTitle(spaceId, parentTitle, 'concept')) {
              try {
                const parent = this.store.createNode({
                  spaceId, kind: 'concept', title: parentTitle, summary: '', contentMarkdown: '',
                  source, sessionIds: [sessionId], aiGenerated: true, status: 'pending', tags: [],
                })
                createdNodes.push({ id: parent.id, title: parent.title, implicit: true })
              } catch { /* duplicate or malformed implicit parent */ }
            }
          }
          try {
            const node = this.store.createNode({
              spaceId, kind: kind as any, title: n.title, summary: n.summary, contentMarkdown: n.contentMarkdown,
              source, sessionIds: [sessionId], aiGenerated: true, status: 'pending', tags: [],
            })
            createdNodes.push({ id: node.id, title: node.title, ...(n.parentTitle ? { parentTitle: n.parentTitle } : {}) })
          } catch { /* skip malformed node */ }
        }
        for (const c of createdNodes) {
          if (!c.parentTitle) continue
          const parent = this.store.findNodeByTitle(spaceId, c.parentTitle, 'concept')
          if (parent && parent.id !== c.id) {
            try { this.store.updateNode(spaceId, c.id, { parentId: parent.id }) } catch { /* ignore */ }
          }
        }
        for (const e of result.data.edges.slice(0, 6)) {
          const from = this.store.findNodeByTitle(spaceId, e.fromTitle)
          const to = this.store.findNodeByTitle(spaceId, e.toTitle)
          if (!from || !to || from.id === to.id) continue
          try { this.store.createEdge({ spaceId, from: from.id, to: to.id, relation: e.relation as any, aiGenerated: true, status: 'pending' }) } catch { /* ignore */ }
        }
        const created = createdNodes.length
        const summary = created > 0
          ? `AI 从会话整理了 ${created} 个待确认知识点`
          : 'AI 整理会话：没有新增待确认知识点'
        const auditId = this.store.recordAudit(spaceId, 'ai.organize', summary, {
          sessionId, sessionTitle, turn, source: input.source ?? 'manual', dedupeKey,
          created, nodes: createdNodes.map(n => n.title),
          implicitParents: createdNodes.filter(n => n.implicit).map(n => n.title),
        }, 'session', sessionId)
        return { createdNodes, auditId }
      })
      return {
        spaceId, sessionId, sessionTitle, ...(turn !== undefined ? { turn } : {}),
        created: outcome.createdNodes.length, createdNodes: outcome.createdNodes,
        skipped: false, auditId: outcome.auditId, jobId: result.jobId,
        ...(result.warnings?.length ? { warnings: result.warnings } : {}),
      }
    })().finally(() => {
      if (this.sessionOrganizeTasks.get(dedupeKey) === task) this.sessionOrganizeTasks.delete(dedupeKey)
    })
    this.sessionOrganizeTasks.set(dedupeKey, task)
    return task
  }

  private sessionTitleFor(spaceId: string, sessionId: string, explicit?: string): string {
    const given = String(explicit ?? '').trim()
    if (given) return given.slice(0, 200)
    return this.store.getSessionMeta(spaceId, sessionId)?.title?.trim().slice(0, 200) || '学习会话'
  }

  private getSpaceId(params: any): string {
    const id = String(params?.spaceId ?? '')
    if (!id) throw new LearnError('MISSING_SPACE', '缺少学习区。')
    this.store.getSpace(id)
    return id
  }

  private noteAiWarning(spaceId: string, kind: string, summary: string, diff: Record<string, unknown> = {}, entity = '', entityId = ''): void {
    try {
      this.store.recordAudit(spaceId, 'ai.warning', summary.replace(/\s+/g, ' ').slice(0, 400), diff, entity, entityId)
    } catch { /* a diagnostic warning must not replace the original success or failure */ }
  }

  private autoConfirmQuestions(spaceId: string, includeConflicts: boolean): Promise<AutoConfirmResult> {
    const running = this.questionAutoConfirmHandles.get(spaceId)
    if (running) {
      if (running.includeConflicts === includeConflicts) return running.promise
      throw new LearnError('AUTO_CONFIRM_BUSY', 'AI 自动确认正在以不同选项运行，请等待完成。')
    }
    const pendingBatchIds = new Set<string>()
    for (const question of this.store.listQuestions(spaceId, { view: 'needs_review', limit: 100000 } as any).items) {
      const batchId = (question.source as any)?.batchId
      if (typeof batchId === 'string' && batchId.trim()) pendingBatchIds.add(batchId.trim())
    }
    for (const batchId of pendingBatchIds) {
      if (this.importEnrichmentHandles.has(batchId)) {
        throw new LearnError('IMPORT_BUSY', '导入 AI 补全正在后台进行，请等待完成后再自动确认。')
      }
    }
    const task = this.autoConfirmQuestionsInner(spaceId, includeConflicts).finally(() => {
      if (this.questionAutoConfirmHandles.get(spaceId)?.promise === task) this.questionAutoConfirmHandles.delete(spaceId)
    })
    this.questionAutoConfirmHandles.set(spaceId, { includeConflicts, promise: task })
    return task
  }

  private async autoConfirmQuestionsInner(spaceId: string, includeConflicts: boolean): Promise<AutoConfirmResult> {
    const messages: string[] = []
    let failed = 0
    let confirmedIds: string[] = []
    const adjudicatedIds: string[] = []
    const scannedQuestions = this.store.listQuestions(spaceId, { view: 'needs_review', limit: 100000 } as any).items
    const scanned = scannedQuestions.length
    const verifiedCandidates = scannedQuestions.filter(isVerifiedAutoConfirmCandidate)
    if (verifiedCandidates.length > 0) {
      try {
        this.store.withTransaction(() => {
          const ids: string[] = []
          for (const candidate of verifiedCandidates) {
            let fresh: Question
            try { fresh = this.store.getQuestion(spaceId, candidate.id) } catch { continue }
            if (!isVerifiedAutoConfirmCandidate(fresh)) continue
            this.store.updateQuestion(spaceId, fresh.id, { status: 'active' })
            ids.push(fresh.id)
          }
          this.store.recordAudit(
            spaceId, 'question.auto_confirm', `自动确认 ${ids.length} 道高置信 AI 验证题`,
            { phase: 'verified', confirmedIds: ids, scanned }, 'question', '',
          )
          confirmedIds = ids
        })
      } catch (error: any) {
        confirmedIds = []
        failed += verifiedCandidates.length
        messages.push(`高置信已验证题自动确认失败：${String(error?.message ?? error).slice(0, 160)}`)
      }
    }

    if (includeConflicts) {
      const conflictQuestions = scannedQuestions.filter(q => q.status === 'needs_review' && q.answerSource === 'ai_conflict')
      const prepared: Array<{ question: Question; draft: any; batchId: string }> = []
      let invalidDrafts = 0
      for (const question of conflictQuestions) {
        let draft: any = null
        try { draft = JSON.parse(question.answerDraft ?? '') } catch { draft = null }
        if (!draft || typeof draft !== 'object' || Array.isArray(draft)) { invalidDrafts += 1; failed += 1; continue }
        const rawBatchId = (question.source as any)?.batchId
        const batchId = typeof rawBatchId === 'string' ? rawBatchId.trim() : ''
        prepared.push({ question, draft, batchId })
      }
      if (invalidDrafts > 0) messages.push(`有 ${invalidDrafts} 道冲突题缺少可解析的冲突草稿，未执行 AI 复核。`)
      const groups = new Map<string, typeof prepared>()
      for (const entry of prepared) {
        const group = groups.get(entry.batchId) ?? []
        group.push(entry)
        groups.set(entry.batchId, group)
      }
      const runId = `auto_confirm_${randomUUID()}`
      outer: for (const [batchId, entries] of groups) {
        let sourceName = String((entries[0]?.question.source as any)?.fileName ?? '').trim() || '待确认复核'
        if (batchId) {
          try { sourceName = this.store.getImportBatch(spaceId, batchId).sourceName || sourceName } catch { /* use fallback */ }
        }
        for (let offset = 0; offset < entries.length; offset += CONFLICT_REVIEW_BATCH_SIZE) {
          const chunk = entries.slice(offset, offset + CONFLICT_REVIEW_BATCH_SIZE)
          const items = chunk.map(({ question, draft }) => ({
            id: question.id, content: question.content, type: question.type, options: question.options,
            subject: question.subject || undefined, first: draft.first, second: draft.second,
            judgeReason: typeof draft.judgeReason === 'string' ? draft.judgeReason : undefined,
          }))
          let resolutions: any[] = []
          try {
            const response = await this.ai.reviewConflictingAnswers({
              spaceId, items, ...(batchId ? { batchId } : {}), runId, sourceName,
            })
            resolutions = Array.isArray(response?.data) ? response.data : []
          } catch (error: any) {
            failed += chunk.length
            messages.push(`AI 复核 ${chunk.length} 道冲突题失败：${importErrorMessage(error).slice(0, 160)}`)
            if (isAiStopError(error)) break outer
            continue
          }
          const byId = new Map(resolutions.map((item: any) => [String(item?.id ?? ''), item]))
          for (const { question } of chunk) {
            const resolution: any = byId.get(question.id)
            if (!resolution || resolution.resolved !== true) continue
            const confidence = Number(resolution.confidence)
            if (!Number.isFinite(confidence) || confidence < AUTO_CONFIRM_CONFIDENCE) continue
            if (!answerSpecHasContent(resolution.answer)) continue
            const answerText = String(resolution.answerText ?? '').trim() || answerSpecDisplayText(resolution.answer)
            if (!answerText) continue
            let fresh: Question
            try { fresh = this.store.getQuestion(spaceId, question.id) } catch { continue }
            if (fresh.status === 'archived' || fresh.status !== 'needs_review' || fresh.updatedAt !== question.updatedAt
              || fresh.answerSource !== 'ai_conflict') continue
            try {
              this.store.withTransaction(() => {
                this.store.updateQuestion(spaceId, fresh.id, {
                  answer: resolution.answer,
                  answerText,
                  explanation: fresh.explanation?.trim()
                    ? fresh.explanation
                    : (String(resolution.explanation ?? '').trim() || String(resolution.reason ?? '').trim()),
                  answerSource: 'ai_adjudicated',
                  answerStatus: 'ready',
                  answerConfidence: Math.round(confidence * 100) / 100,
                  answerVerifiedAt: nowIso(),
                  answerReasoning: String(resolution.reason ?? '').trim() || String(resolution.explanation ?? '').trim(),
                  answerDraft: '',
                  status: 'active',
                })
                this.store.recordAudit(
                  spaceId, 'question.conflict.adjudicate', `AI 复核采纳冲突题答案：${fresh.content.replace(/\s+/g, ' ').slice(0, 80)}`,
                  {
                    questionId: fresh.id, batchId: batchId || undefined, confidence: Math.round(confidence * 100) / 100,
                    reason: String(resolution.reason ?? '').slice(0, 300),
                  },
                  'question', fresh.id,
                )
              })
              adjudicatedIds.push(fresh.id)
            } catch (error: any) {
              failed += 1
              messages.push(`采纳冲突题 ${fresh.id} 的复核答案失败：${String(error?.message ?? error).slice(0, 160)}`)
            }
          }
        }
      }
    }

    const involvedBatchIds = new Set<string>()
    for (const questionId of [...confirmedIds, ...adjudicatedIds]) {
      try {
        const question = this.store.getQuestion(spaceId, questionId)
        const batchId = (question.source as any)?.batchId
        if (typeof batchId === 'string' && batchId.trim()) involvedBatchIds.add(batchId.trim())
      } catch { /* question disappeared after confirmation */ }
    }
    for (const batchId of involvedBatchIds) {
      try {
        const batch = this.store.getImportBatch(spaceId, batchId)
        if (!batch.enrichment) continue
        const recomputed = this.recomputeImportEnrichmentStats(spaceId, batchId, batch.enrichment)
        const enrichment = recomputed.enrichment
        const activeOwned = this.store.listImportOwnedQuestions(spaceId, batchId).filter(q => q.status !== 'archived')
        const remainingConflicts = activeOwned.filter(q => q.answerSource === 'ai_conflict').length
        const remainingTotal = recomputed.remainingClassification + recomputed.remainingAnswers
          + remainingConflicts + recomputed.remainingSimilar
        const syncedAt = nowIso()
        enrichment.updatedAt = syncedAt
        enrichment.finishedAt = syncedAt
        enrichment.stage = 'done'
        enrichment.budgetBlocked = false
        if (remainingTotal === 0) {
          enrichment.state = 'done'
          enrichment.retryable = false
          enrichment.error = undefined
          if (enrichment.classification) enrichment.classification.error = undefined
          if (enrichment.answers) enrichment.answers.error = undefined
          if (enrichment.similar) enrichment.similar.error = undefined
          enrichment.message = '自动确认后所有补全项已完成。'
        } else {
          enrichment.state = 'partial'
          enrichment.retryable = true
          enrichment.error = undefined
          enrichment.message = `自动确认后仍有 ${remainingTotal} 项待处理（分类缺项 ${recomputed.remainingClassification}、缺答案 ${recomputed.remainingAnswers}、冲突 ${remainingConflicts}、相似题缺口 ${recomputed.remainingSimilar}），可稍后重试。`
        }
        this.store.setImportEnrichment(spaceId, batchId, enrichment)
      } catch (error: any) {
        if (String(error?.code ?? '') === 'IMPORT_NOT_FOUND') continue
        messages.push(`刷新导入补全统计失败（${batchId}）：${String(error?.message ?? error).slice(0, 160)}`)
      }
    }

    let remainingIds: string[] = []
    try {
      remainingIds = this.store.listQuestions(spaceId, { view: 'needs_review', limit: 100000 } as any).items.map(q => q.id)
    } catch (error: any) {
      messages.push(`重新读取待确认题失败：${String(error?.message ?? error).slice(0, 160)}`)
    }
    const confirmed = confirmedIds.length
    const adjudicated = adjudicatedIds.length
    const remaining = remainingIds.length
    const summary = `自动确认完成：扫描 ${scanned} 道，确认 ${confirmed} 道，复核采纳 ${adjudicated} 道，仍待确认 ${remaining} 道。`
    messages.push(summary)
    try {
      this.store.recordAudit(spaceId, 'question.auto_confirm', summary, {
        confirmed, adjudicated, failed, remaining, scanned, includeConflicts,
        confirmedIds: [...confirmedIds], adjudicatedIds: [...adjudicatedIds], remainingIds: [...remainingIds],
      }, 'question', '')
    } catch (error: any) {
      messages.push(`自动确认汇总审计写入失败：${String(error?.message ?? error).slice(0, 160)}`)
    }
    return {
      scanned, confirmed, adjudicated, remaining, failed,
      confirmedIds: [...confirmedIds], remainingIds: [...remainingIds], messages,
    }
  }

  private async createQuiz(spaceId: string, config: QuizConfig): Promise<Quiz> {
    const rawCount = (config as any).count
    let count = 5
    if (rawCount !== undefined) {
      if (typeof rawCount !== 'number' || !Number.isInteger(rawCount) || rawCount < 1 || rawCount > 60) {
        throw new LearnError('BAD_REQUEST', '题目数量 count 必须是 1–60 的整数。')
      }
      count = rawCount
    }
    const timeLimitSec = clamp(Math.trunc(Number(config.timeLimitSec) || 0), 0, 7200)
    const activeTag = this.store.getActiveTag()
    const rawOrigin = (config as any).questionOrigin
    if (rawOrigin !== undefined && rawOrigin !== null && rawOrigin !== 'original' && rawOrigin !== 'ai' && rawOrigin !== 'mixed') {
      throw new LearnError('BAD_REQUEST', '题目来源范围无效，只能是 original、ai 或 mixed。')
    }
    const questionOrigin: NonNullable<QuizConfig['questionOrigin']> = rawOrigin === 'original' ? 'original' : rawOrigin === 'ai' ? 'ai' : 'mixed'
    let typeCounts: Partial<Record<QuestionType, number>> | undefined
    if (config.typeCounts !== undefined && config.typeCounts !== null) {
      if (typeof config.typeCounts !== 'object' || Array.isArray(config.typeCounts)) {
        throw new LearnError('BAD_REQUEST', '题型数量配置格式无效。')
      }
      const cleaned: Partial<Record<QuestionType, number>> = {}
      let total = 0
      for (const [key, raw] of Object.entries(config.typeCounts as Record<string, unknown>)) {
        if (!QUIZ_TYPES.includes(key as QuestionType)) {
          throw new LearnError('BAD_REQUEST', `未知题型：${key}`)
        }
        if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 20) {
          throw new LearnError('BAD_REQUEST', `题型 ${key} 的数量必须是 0–20 的整数。`)
        }
        if (raw > 0) cleaned[key as QuestionType] = raw
        total += raw
      }
      if (total < 1) throw new LearnError('BAD_REQUEST', '请至少为一个题型选择数量。')
      if (total > 60) throw new LearnError('BAD_REQUEST', '总题量不能超过 60 道。')
      typeCounts = cleaned
      count = total
    }
    const full: QuizConfig = { ...config, count, timeLimitSec, typeCounts, tag: activeTag || config.tag, questionOrigin }
    const mode = full.mode === 'smart' ? 'smart' : 'basic'
    full.mode = mode
    if (mode === 'basic' && typeCounts) {
      const subjective = QUIZ_TYPES.filter(t => !OBJECTIVE_QUIZ_TYPES.includes(t) && (typeCounts[t] ?? 0) > 0)
      if (subjective.length > 0) {
        throw new LearnError('SUBJECTIVE_NEEDS_SMART', '基础做题只支持单选、多选、判断、填空、数值。请把简答/计算/论述设为 0，或切换到智能做题。')
      }
    }
    const picked = this.store.selectQuizQuestions(spaceId, full)
    const haveByType: Partial<Record<QuestionType, number>> = {}
    for (const q of picked) haveByType[q.type] = (haveByType[q.type] ?? 0) + 1
    const shortage = (): Partial<Record<QuestionType, number>> => {
      if (!typeCounts) return {}
      const out: Partial<Record<QuestionType, number>> = {}
      for (const type of QUIZ_TYPES) {
        const need = (typeCounts[type] ?? 0) - (haveByType[type] ?? 0)
        if (need > 0) out[type] = need
      }
      return out
    }
    const shortageLabel = () => {
      const out = shortage()
      return QUIZ_TYPES.filter(t => (out[t] ?? 0) > 0).map(t => `${typeLabel(t)} ${out[t]} 道`).join('、')
    }
    const originalOnly = questionOrigin === 'original'
    const matchesOrigin = (q: Question): boolean => questionOrigin === 'original'
      ? (!q.aiGenerated && q.source?.kind !== 'ai')
      : questionOrigin === 'ai' ? (q.aiGenerated || q.source?.kind === 'ai') : true
    if (mode === 'basic') {
      if (picked.length < count) {
        const missing = typeCounts ? `缺少：${shortageLabel()}。` : ''
        const message = originalOnly
          ? `原题范围里只有 ${picked.length} 道可自动判分的题，不够 ${count} 道。${missing}可切换混合或 AI 生成，或补充原题；基础做题也可以减少题量。`
          : `这个范围里只有 ${picked.length} 道可自动判分的题，不够 ${count} 道。${missing}可以减少题量、补充题库，或改用智能做题。`
        throw new LearnError('NOT_ENOUGH_QUESTIONS', message, { requested: count, available: picked.length, shortage: shortage(), questionOrigin })
      }
      return this.store.createQuiz(spaceId, full, { questionIds: picked.map(q => q.id) })
    }
    const ids = picked.map(q => q.id)
    let aiWarning: string | undefined
    let variants: QuestionInput[] = []
    let aiJobId = ''
    let seedParent: string | undefined
    let seeds: Question[] = []
    let requestedVariants = count - ids.length
    if (ids.length < count && !originalOnly && full.includeAiVariants === true && !this.store.getSettings().autoVariants) {
      throw new LearnError('AI_DISABLED', '自动生成变式已在设置中关闭，请到设置中开启，或关闭 AI 补题后重试。')
    }
    if (ids.length < count && !originalOnly && full.includeAiVariants !== false && this.store.getSettings().autoVariants) {
      try {
        const nodes = this.store.listNodes(spaceId)
        const titleOf = (id: string) => nodes.find(n => n.id === id)?.title
        seeds = picked.slice(0, 6)
        if (seeds.length === 0) seeds = this.store.listQuestions(spaceId, { view: 'wrong', limit: 6, subject: full.subject }).items
        seedParent = seeds[0]?.id
        const seedsPayload = seeds.map(q => ({ content: q.content, subject: q.subject, tags: q.tags, knowledgeTitles: q.knowledgeNodeIds.map(titleOf).filter(Boolean) as string[] }))
        const plan = shortage()
        const planList = QUIZ_TYPES.filter(t => (plan[t] ?? 0) > 0).map(t => ({ type: t, count: plan[t]! }))
        const need = typeCounts ? planList.reduce((s, p) => s + p.count, 0) : count - ids.length
        requestedVariants = need
        const gen = await this.ai.generateQuizVariants({
          spaceId, config: full, need, seeds: seedsPayload,
          typePlan: typeCounts ? planList : undefined,
          subject: full.subject, difficulty: full.difficulty, seedParent,
        })
        variants = gen.data.slice(0, need)
        aiJobId = gen.jobId
        const batchWarnings = (gen.warnings ?? []).map(w => String(w).slice(0, 180))
        if (variants.length < need) {
          aiWarning = `AI 只生成了 ${variants.length} 道可用变式，还需要 ${need - variants.length} 道${batchWarnings.length > 0 ? `（${batchWarnings.join('；')}）` : ''}`
        } else if (batchWarnings.length > 0) {
          aiWarning = batchWarnings.join('；')
        }
      } catch (error: any) {
        aiWarning = error?.message ?? 'AI 补题失败'
      }
      if (aiWarning) {
        this.noteAiWarning(spaceId, 'quiz.variants', `AI 补题警告：${aiWarning}`, {
          requested: requestedVariants,
          generated: variants.length, jobId: aiJobId,
        })
      }
    }
    if (variants.length > 0) {
      // Variant creation and quiz creation share one transaction: if duplicates or malformed
      // variants leave us short, no partial AI questions stay behind in the bank.
      return this.store.withTransaction(() => {
        for (const qi of variants) {
          if (ids.length >= count) break
          const qt = qi.type as QuestionType | undefined
          if (!qt) continue
          if (typeCounts && (haveByType[qt] ?? 0) >= (typeCounts[qt] ?? 0)) continue
          try {
            const variantSessionId = qi.sessionId ?? seeds[0]?.sessionId
            const created = this.store.createQuestion({
              ...qi, spaceId, aiGenerated: true, source: { kind: 'ai', note: `AI 变式 · ${aiJobId}` },
              sessionId: variantSessionId,
              tags: [...new Set([...(qi.tags ?? []), ...(activeTag ? [activeTag] : [])])],
              parentQuestionId: qi.parentQuestionId ?? seedParent, status: 'active',
            })
            if (matchesOrigin(created) && !created.duplicate && !ids.includes(created.id)) {
              ids.push(created.id)
              haveByType[created.type] = (haveByType[created.type] ?? 0) + 1
            }
          } catch { /* skip malformed variant */ }
        }
        if (ids.length < count) {
          const missing = typeCounts ? `缺少：${shortageLabel()}。` : ''
          const warningSuffix = aiWarning ? `；AI 补题警告：${aiWarning}` : ''
          throw new LearnError('NOT_ENOUGH_QUESTIONS', `AI 变式没有补齐所需题型（可用 ${ids.length}/${count} 道${typeCounts ? `，${missing}` : ''}）${warningSuffix}。请重试或调整题型数量。`, { requested: count, available: ids.length, shortage: shortage(), ai: aiWarning, questionOrigin })
        }
        return this.store.createQuiz(spaceId, full, { questionIds: ids })
      })
    }
    if (ids.length < count) {
      const suffix = aiWarning ? `；AI 补题未成功：${aiWarning}` : ''
      const missing = typeCounts ? `缺少：${shortageLabel()}。` : ''
      const message = originalOnly
        ? `原题范围里只有 ${picked.length} 道可用题，不够 ${count} 道。${missing}${suffix}。可切换混合或 AI 生成，或补充原题。`
        : `题库里符合范围的题只有 ${picked.length} 道，不够 ${count} 道。${missing}${suffix}。可以补充题库，或进行基础做题/减少题量。`
      throw new LearnError('NOT_ENOUGH_QUESTIONS', message, { requested: count, available: ids.length, ai: aiWarning, shortage: shortage(), questionOrigin })
    }
    return this.store.createQuiz(spaceId, full, { questionIds: ids })
  }

  private async gradePendingQuiz(spaceId: string, quizId: string): Promise<Quiz> {
    const key = `${spaceId}:${quizId}`
    const running = this.gradingTasks.get(key)
    if (running) return running
    const task = this.gradePendingQuizInner(spaceId, quizId).finally(() => {
      if (this.gradingTasks.get(key) === task) this.gradingTasks.delete(key)
    })
    this.gradingTasks.set(key, task)
    return task
  }

  private async gradePendingQuizInner(spaceId: string, quizId: string): Promise<Quiz> {
    let quiz = this.store.getQuiz(spaceId, quizId, { expire: false })
    if (quiz.status === 'active') return quiz
    const dropped = this.store.dropIneligiblePendingQuizAttempts(spaceId, quizId)
    if (dropped > 0) quiz = this.store.getQuiz(spaceId, quizId, { expire: false })
    const pending = (quiz.results ?? []).filter(r => r.gradedBy === 'pending')
    if (pending.length === 0) return quiz
    const warnings: string[] = []
    let failedItems = 0
    const hooks = {
      // Persist each completed grade immediately: a later fatal error must not discard it.
      onGrade: async (questionId: string, grade: { score: number; feedback: string; errorTags?: string[]; correct?: boolean }) => {
        quiz = this.store.applyAiGrades(spaceId, quizId, { [questionId]: grade })
      },
      onItemFailure: (item: QuizResultItem, error: any) => {
        failedItems += 1
        if (warnings.length < 4) {
          warnings.push(`第 ${Number(item?.order ?? 0) + 1} 题 AI 批改失败：${String(error?.message ?? error).slice(0, 160)}`)
        }
      },
    }
    try {
      const grades = await this.ai.gradeQuiz(spaceId, quizId, pending, hooks)
      if (grades && Object.keys(grades).length > 0) quiz = this.store.applyAiGrades(spaceId, quizId, grades)
    } catch (error: any) {
      // onGrade already saved earlier items; refresh to return those partial results.
      quiz = this.store.getQuiz(spaceId, quizId, { expire: false })
      warnings.push(`AI 批改中断：${String(error?.message ?? error).slice(0, 180)}`)
    }
    const remainingPending = quiz.report?.pendingCount ?? 0
    if (warnings.length === 0 && remainingPending > 0) warnings.push(`${remainingPending} 道题未返回批改结果。`)
    if (warnings.length > 0) {
      const limit = failedItems > 4 ? `；共 ${failedItems} 道题批改失败` : ''
      const detail = `${[...new Set(warnings)].slice(0, 3).join('；')}${limit}`
      const summary = `${remainingPending > 0 ? `仍有 ${remainingPending} 道待批改；` : ''}${detail}`
      quiz = this.annotateQuizGradingWarning(spaceId, quizId, summary)
      this.noteAiWarning(spaceId, 'quiz.grade', `测验批改警告：${summary}`, {
        quizId, warnings, failedItems, pendingBefore: pending.length, pendingAfter: quiz.report?.pendingCount ?? remainingPending,
      }, 'quiz', quizId)
    }
    return quiz
  }

  /** Persist a bounded grading warning in the existing report headline so it stays visible after refresh. */
  private annotateQuizGradingWarning(spaceId: string, quizId: string, warning: string): Quiz {
    const message = String(warning ?? '').replace(/\s+/g, ' ').trim().slice(0, 220)
    let quiz = this.store.getQuiz(spaceId, quizId, { expire: false })
    if (!message || !quiz.report) return quiz
    const base = String(quiz.report.headline ?? '').replace(/；?批改提示：[\s\S]*$/, '')
    const report = { ...quiz.report, headline: `${base}；批改提示：${message}` }
    try {
      this.store.db.prepare('UPDATE quiz_reports SET report=?, updated_at=? WHERE quiz_id=?')
        .run(JSON.stringify(report), nowIso(), quizId)
      quiz = this.store.getQuiz(spaceId, quizId, { expire: false })
    } catch {
      quiz.report = report
    }
    return quiz
  }

  private async analyzeQuiz(spaceId: string, quizId: string, force = false): Promise<Quiz> {
    const key = `${spaceId}:${quizId}:analysis`
    const running = this.analyzingTasks.get(key)
    if (running) return running
    const task = this.analyzeQuizInner(spaceId, quizId, force).finally(() => {
      if (this.analyzingTasks.get(key) === task) this.analyzingTasks.delete(key)
    })
    this.analyzingTasks.set(key, task)
    return task
  }

  private async analyzeQuizInner(spaceId: string, quizId: string, force = false): Promise<Quiz> {
    let quiz = await this.gradePendingQuiz(spaceId, quizId)
    if (quiz.status === 'active') throw new LearnError('QUIZ_ACTIVE', '先交卷，再让 AI 分析。')
    const pendingCount = (quiz.results ?? []).filter(result => result.gradedBy === 'pending').length
    if (pendingCount > 0) {
      return { ...quiz, analysisError: `仍有 ${pendingCount} 道题待批改，请先完成批改后再分析。` }
    }
    if (!force && quiz.report?.aiAnalysis) return quiz
    const revision = this.quizAnalysisRevision(quiz)
    let analysis: string
    try {
      analysis = await this.ai.analyzeQuiz(spaceId, quizId, quiz)
    } catch (error: any) {
      const message = String(error?.message ?? error).slice(0, 300) || 'AI 分析失败'
      this.noteAiWarning(spaceId, 'quiz.analyze', `测验分析失败：${message}`, { quizId }, 'quiz', quizId)
      try {
        quiz = this.store.getQuiz(spaceId, quizId, { expire: false })
      } catch (error2: any) {
        if (String(error2?.code ?? '') === 'QUIZ_NOT_FOUND') {
          throw new LearnError('QUIZ_STALE', '测验已被删除，AI 分析结果已丢弃。')
        }
        throw error2
      }
      return { ...quiz, analysisError: message }
    }
    let current: Quiz | null = null
    try {
      current = this.store.getQuiz(spaceId, quizId, { expire: false })
    } catch (error: any) {
      if (String(error?.code ?? '') !== 'QUIZ_NOT_FOUND') throw error
    }
    if (!current) throw new LearnError('QUIZ_STALE', '测验已被删除，AI 分析结果已丢弃。')
    if (this.quizAnalysisRevision(current) !== revision) {
      return { ...current, analysisError: '测验内容或状态已变化，已丢弃旧的 AI 分析。' }
    }
    return this.store.setQuizAnalysis(spaceId, quizId, analysis)
  }

  private quizAnalysisRevision(quiz: Quiz): string {
    const items = (quiz.results ?? quiz.questions ?? [])
      .map(item => String((item as any).itemId ?? (item as any).id ?? (item as any).order ?? ''))
      .sort()
    return JSON.stringify({
      status: quiz.status, updatedAt: quiz.updatedAt, total: quiz.total, score: quiz.score, items,
    })
  }

  private resolveExplanationTarget(spaceId: string, target: ExplanationTarget): ResolvedExplanationTarget {
    if (!target || typeof target !== 'object') throw new LearnError('BAD_REQUEST', '缺少解析目标。')
    let questionType: QuestionType
    let subject = ''
    let snapshot: ExplanationSnapshot
    let sourceKind = ''
    let sourceId = ''
    let sourceName = ''
    let batchId: string | undefined
    let questionId: string | undefined
    let requiresReview = false
    if (target.kind === 'question') {
      const question = this.store.getQuestion(spaceId, String(target.id ?? ''))
      questionId = question.id
      questionType = question.type
      subject = question.subject
      sourceKind = 'question'
      sourceId = question.id
      sourceName = question.source.fileName || question.source.sessionTitle || '题目详细解析'
      batchId = question.source.batchId
      requiresReview = explanationTargetNeedsReview(question)
      snapshot = {
        content: question.content, type: question.type, options: question.options, answerText: question.answerText,
        explanation: question.explanation, subject: question.subject, difficulty: question.difficulty,
        tags: question.tags, reference: question.answer,
      }
    } else if (target.kind === 'quiz_item') {
      const item = this.store.getQuizItemExplanationSource(spaceId, String(target.id ?? ''))
      questionId = item.questionId
      questionType = item.type
      subject = item.subject
      sourceKind = 'quiz_item'
      sourceId = item.itemId
      sourceName = item.source.fileName || item.source.sessionTitle || '测验题目解析'
      batchId = item.source.batchId
      let sourceQuestion: Question | undefined
      try { if (questionId) sourceQuestion = this.store.getQuestion(spaceId, questionId) } catch { /* snapshot only */ }
      requiresReview = explanationTargetNeedsReview(item) || Boolean(sourceQuestion && explanationTargetNeedsReview(sourceQuestion))
      snapshot = {
        content: item.content, type: item.type, options: item.options, answerText: item.answerText,
        explanation: item.explanation, subject: item.subject, difficulty: item.difficulty,
        tags: item.tags, reference: item.answer,
      }
    } else if (target.kind === 'import_question') {
      const importBatchId = String(target.batchId ?? '').trim()
      const key = String(target.key ?? '').trim()
      if (!importBatchId || !key) throw new LearnError('BAD_REQUEST', '导入题目目标缺少批次或题目标识。')
      const preview = this.store.getImportPreview(spaceId, importBatchId)
      const question = preview.questions.find(item => item.key === key)
      if (!question) throw new LearnError('IMPORT_QUESTION_NOT_FOUND', '导入预览中找不到这道题。')
      questionType = (question.type ?? 'short') as QuestionType
      subject = String(question.subject ?? '')
      sourceKind = 'import_question'
      sourceId = `${importBatchId}:${key}`
      sourceName = preview.sourceName
      batchId = importBatchId
      requiresReview = explanationTargetNeedsReview(question)
      snapshot = {
        content: String(question.content ?? ''), type: questionType, options: question.options ?? [],
        answerText: String(question.answerText ?? ''), explanation: String(question.explanation ?? ''),
        subject, difficulty: Number(question.difficulty ?? 3), tags: question.tags ?? [],
        reference: question.answer ?? null,
      }
    } else {
      throw new LearnError('BAD_REQUEST', '不支持的解析目标。')
    }
    const normalized: ExplanationSnapshot = {
      content: snapshot.content.trim(),
      type: snapshot.type,
      options: snapshot.options.map(option => ({ key: String(option.key ?? '').trim(), text: String(option.text ?? '').trim() })),
      answerText: snapshot.answerText.trim(),
      explanation: snapshot.explanation.trim(),
      subject: snapshot.subject.trim(),
      difficulty: Number(snapshot.difficulty) || 0,
      tags: [...new Set(snapshot.tags.map(tag => String(tag).trim()).filter(Boolean))].sort(),
      reference: snapshot.reference ?? null,
    }
    const cacheKey = createHash('sha256').update(explanationStableJson({
      promptVersion: EXPLANATION_PROMPT_VERSION, schemaVersion: EXPLANATION_SCHEMA_VERSION, ...normalized,
    })).digest('hex')
    return {
      cacheKey, sourceKind, sourceId, sourceName, batchId, questionId,
      questionType, subject: normalized.subject, requiresReview, snapshot: normalized,
    }
  }

  private explanationResult(
    record: NonNullable<ReturnType<LearnStore['getActiveExplanation']>>, cached: boolean, requiresReview = false,
  ): ExplanationResult {
    return {
      state: requiresReview ? 'needs_review' : record.status, cacheKey: record.cacheKey, explanationId: record.id, doc: record.doc,
      questionType: record.questionType, subject: record.subject, generatedAt: record.createdAt, cached,
    }
  }

  private ingestExplanationKnowledge(
    spaceId: string,
    resolved: ResolvedExplanationTarget,
    record: NonNullable<ReturnType<LearnStore['getActiveExplanation']>>,
  ): void {
    if (resolved.requiresReview || !resolved.questionId || record.status !== 'ready') return
    const doc = record.doc
    if (!doc || doc.solvable !== true) return
    const answerCheck = doc.answerCheck?.status
    if (answerCheck === 'contradicts' || answerCheck === 'reference_incomplete') return
    try {
      const question = this.store.getQuestion(spaceId, resolved.questionId)
      const points = (doc.knowledgePoints ?? []).map(point => ({
        title: point.title, summary: point.summary, aliases: point.aliases,
        confidence: typeof point.confidence === 'number' ? point.confidence : 0, role: 'primary',
        evidence: `详细解析知识点（${point.kind}）`,
      }))
      this.store.ingestKnowledgePoints({
        spaceId, questionId: question.id, points, origin: 'ai', runId: record.id,
        scopeTag: this.store.getActiveTag() || question.tags.find(tag => String(tag).trim()) || '',
      })
    } catch (error: any) {
      this.noteAiWarning(spaceId, 'explain.knowledge', `详细解析知识点入库失败：${String(error?.message ?? error).slice(0, 160)}`, {
        explanationId: record.id, questionId: resolved.questionId,
      }, 'question', resolved.questionId)
    }
  }

  private getExplanation(spaceId: string, target: ExplanationTarget): ExplanationResult {
    const resolved = this.resolveExplanationTarget(spaceId, target)
    const record = this.store.getActiveExplanation(spaceId, resolved.cacheKey)
    if (!record) {
      return {
        state: 'missing', cacheKey: resolved.cacheKey, questionType: resolved.questionType, subject: resolved.subject,
      }
    }
    this.ingestExplanationKnowledge(spaceId, resolved, record)
    return this.explanationResult(record, true, resolved.requiresReview)
  }

  private generateExplanation(spaceId: string, target: ExplanationTarget, force = false): Promise<ExplanationResult> {
    const resolved = this.resolveExplanationTarget(spaceId, target)
    const cached = this.store.getActiveExplanation(spaceId, resolved.cacheKey)
    if (!force && cached) {
      this.ingestExplanationKnowledge(spaceId, resolved, cached)
      return Promise.resolve(this.explanationResult(cached, true, resolved.requiresReview))
    }
    const key = `${spaceId}:${resolved.cacheKey}`
    const running = this.explanationTasks.get(key)
    if (running) return running
    const task = this.generateExplanationInner(spaceId, resolved, force).finally(() => {
      if (this.explanationTasks.get(key) === task) this.explanationTasks.delete(key)
    })
    this.explanationTasks.set(key, task)
    return task
  }

  private async generateExplanationInner(spaceId: string, resolved: ResolvedExplanationTarget, force: boolean): Promise<ExplanationResult> {
    if (!force) {
      const cached = this.store.getActiveExplanation(spaceId, resolved.cacheKey)
      if (cached) {
        this.ingestExplanationKnowledge(spaceId, resolved, cached)
        return this.explanationResult(cached, true, resolved.requiresReview)
      }
    }
    const runId = `explain_${randomUUID()}`
    const response = await this.ai.explainQuestion({
      spaceId, sourceName: resolved.sourceName,
      question: {
        content: resolved.snapshot.content, type: resolved.snapshot.type, options: resolved.snapshot.options,
        answerText: resolved.snapshot.answerText, explanation: resolved.snapshot.explanation,
        subject: resolved.snapshot.subject || undefined, difficulty: resolved.snapshot.difficulty,
        tags: resolved.snapshot.tags, reference: resolved.snapshot.reference,
      },
      ...(resolved.batchId ? { batchId: resolved.batchId } : {}), runId,
    })
    const doc = response.data
    const answerCheckStatus = doc.answerCheck?.status
    const status: 'ready' | 'needs_review' = (resolved.requiresReview || !doc.solvable
      || answerCheckStatus === 'contradicts' || answerCheckStatus === 'reference_incomplete') ? 'needs_review' : 'ready'
    let model: string | undefined
    let usage: Record<string, unknown> | undefined
    try {
      const job = this.store.getAiJob(response.jobId)
      model = job.model
      usage = job.usage as Record<string, unknown> | undefined
    } catch { /* optional job metadata */ }
    const record = this.store.saveExplanationDoc({
      spaceId, cacheKey: resolved.cacheKey, promptVersion: EXPLANATION_PROMPT_VERSION,
      schemaVersion: EXPLANATION_SCHEMA_VERSION, status, doc, questionType: resolved.questionType,
      subject: resolved.subject, referenceCheck: answerCheckStatus, sourceKind: resolved.sourceKind,
      sourceId: resolved.sourceId, aiJobId: response.jobId, model, usage,
    })
    this.ingestExplanationKnowledge(spaceId, resolved, record)
    try {
      this.store.recordAudit(spaceId, 'ai.explain', `生成详细解析：${resolved.snapshot.content.replace(/\s+/g, ' ').slice(0, 80)}`, {
        cacheKey: resolved.cacheKey, explanationId: record.id, targetKind: resolved.sourceKind,
        sourceId: resolved.sourceId, questionType: resolved.questionType, subject: resolved.subject,
        status, solvable: doc.solvable, answerCheck: answerCheckStatus, aiJobId: response.jobId, model,
      }, 'explanation', record.id)
    } catch { /* audit is best-effort for explanation generation */ }
    return this.explanationResult(record, false, resolved.requiresReview)
  }

  processWrongKnowledgeQueue(spaceId?: string): Promise<{ processed: number; applied: number; failed: number; skipped: number }> {
    const key = spaceId ?? '*'
    const running = this.wrongKnowledgeWorkers.get(key)
    if (running) return running
    const task = this.processWrongKnowledgeQueueInner(spaceId).finally(() => {
      if (this.wrongKnowledgeWorkers.get(key) === task) this.wrongKnowledgeWorkers.delete(key)
    })
    this.wrongKnowledgeWorkers.set(key, task)
    return task
  }

  private async processWrongKnowledgeQueueInner(spaceId?: string): Promise<{ processed: number; applied: number; failed: number; skipped: number }> {
    let processed = 0
    let applied = 0
    let failed = 0
    let skipped = 0
    const audit = (auditSpaceId: string, kind: string, summary: string, diff: Record<string, unknown>, questionId?: string): void => {
      try { this.store.recordAudit(auditSpaceId, kind, summary, diff, 'question', questionId ?? '') } catch { /* best-effort audit */ }
    }
    this.store.recoverStaleKnowledgeRuns(new Date(Date.now() - STALE_WRONG_KNOWLEDGE_RUN_MS).toISOString(), spaceId)
    while (true) {
      const run = this.store.claimNextWrongKnowledgeRun(spaceId)
      if (!run) break
      processed += 1
      try {
        const question = this.store.getQuestion(run.spaceId, run.questionId)
        if (question.status === 'archived' || (question.knowledgeMode ?? 'auto') === 'manual') {
          const reason = question.status === 'archived' ? '题目已归档' : '题目知识点为手动维护模式'
          this.store.skipWrongKnowledgeRun(run.id, reason)
          skipped += 1
          audit(run.spaceId, 'knowledge.classify.skipped', `跳过错题知识点归类：${reason}`, {
            runId: run.id, questionId: question.id, reason,
          }, question.id)
          continue
        }
        const attempt = run.attemptId ? this.store.getAttempt(run.spaceId, run.attemptId) : undefined
        if (!attempt) throw new Error('错题归类缺少对应作答记录。')
        const batchId = typeof (question.source as any)?.batchId === 'string' && (question.source as any).batchId.trim()
          ? String((question.source as any).batchId).trim() : undefined
        const response = await this.ai.classifyWrongKnowledge({
          spaceId: run.spaceId,
          items: [{
            id: question.id, content: question.content, type: question.type, options: question.options,
            answerText: question.answerText, explanation: question.explanation, reference: question.answer,
            rubric: (question.answer as any)?.rubric, studentAnswer: attempt.answer, feedback: attempt.feedback,
            subject: question.subject, tags: question.tags,
          }],
          ...(batchId ? { batchId } : {}), runId: run.id,
        })
        const result: any = (response.data ?? []).find((item: any) => String(item?.id ?? '') === question.id) ?? response.data?.[0]
        if (!this.store.isWrongKnowledgeRunApplicable(run.id)) {
          const reason = '运行期间改判为正确，题目或作答状态已变化，取消本次归类'
          this.store.skipWrongKnowledgeRun(run.id, reason)
          skipped += 1
          audit(run.spaceId, 'knowledge.classify.skipped', `跳过错题知识点归类：${reason}`, {
            runId: run.id, questionId: question.id, reason,
          }, question.id)
          continue
        }
        const points = Array.isArray(result?.points) ? result.points : []
        if (points.length === 0) throw new Error('AI 未返回可用的知识点。')
        const ingested = this.store.ingestKnowledgePoints({
          spaceId: run.spaceId, questionId: question.id, points,
          scopeTag: run.scopeTag, origin: 'ai', runId: run.id,
        })
        if (ingested.skipped) {
          const reason = `跳过知识点入库：${ingested.skipped}`
          this.store.skipWrongKnowledgeRun(run.id, reason)
          skipped += 1
          audit(run.spaceId, 'knowledge.classify.skipped', `跳过错题知识点归类：${reason}`, {
            runId: run.id, questionId: question.id, reason,
          }, question.id)
          continue
        }
        const snapshots = this.store.applyKnowledgeLinksToQuizSnapshots(run.spaceId, question.id)
        this.store.completeWrongKnowledgeRun(run.id, {
          primary: ingested.primary, suggestions: ingested.suggestions, nodeIds: ingested.nodeIds,
          snapshotBackfilled: snapshots,
        }, response.jobId)
        applied += 1
        audit(run.spaceId, 'knowledge.classify.applied', `错题知识点归类完成：${ingested.nodeIds.length} 个知识点`, {
          runId: run.id, questionId: question.id, nodeIds: ingested.nodeIds,
          primaryCount: ingested.primary.length, suggestions: ingested.suggestions.length,
          snapshotBackfilled: snapshots, aiJobId: response.jobId,
        }, question.id)
      } catch (error: any) {
        failed += 1
        const message = String(error?.message ?? error).slice(0, 500)
        this.store.failWrongKnowledgeRun(run.id, message, { retryable: true, error: message })
        audit(run.spaceId, 'knowledge.classify.failed', `错题知识点归类失败：${message.slice(0, 180)}`, {
          runId: run.id, questionId: run.questionId, error: message,
        }, run.questionId)
        if (isAiStopError(error)) break
      }
    }
    return { processed, applied, failed, skipped }
  }

  private async backfillWrongKnowledge(spaceId: string, limit?: number): Promise<WrongKnowledgeBackfillResult> {
    const recovered = this.store.recoverStaleKnowledgeRuns(new Date(Date.now() - STALE_WRONG_KNOWLEDGE_RUN_MS).toISOString(), spaceId)
    const result = this.store.backfillWrongKnowledge(spaceId, limit)
    if (recovered > 0) {
      result.queued += recovered
      result.skipped = Math.max(0, result.skipped - recovered)
    }
    void this.processWrongKnowledgeQueue(spaceId).catch(error => {
      this.noteAiWarning(spaceId, 'knowledge.backfill', `错题知识点后台归类未能完成：${String(error?.message ?? error).slice(0, 160)}`, {
        queued: result.queued,
      })
    })
    return result
  }

  private answerTextKey(value: unknown): string {
    return String(value ?? '').replace(/\s+/g, '').toLowerCase()
  }

  private objectiveAnswersAgree(type: QuestionType, first: QuestionInput, second: QuestionInput): boolean {
    const a: any = first.answer ?? {}
    const b: any = second.answer ?? {}
    if (type === 'single' || type === 'true_false') {
      const x = String(a.choice ?? '').trim().toLowerCase()
      return Boolean(x) && x === String(b.choice ?? '').trim().toLowerCase()
    }
    if (type === 'multiple') {
      const x = [...new Set((Array.isArray(a.choice) ? a.choice : []).map((v: any) => String(v).toUpperCase()))].sort()
      const y = [...new Set((Array.isArray(b.choice) ? b.choice : []).map((v: any) => String(v).toUpperCase()))].sort()
      return x.length >= 2 && x.length === y.length && x.every((v, i) => v === y[i])
    }
    if (type === 'fill') {
      const x = new Set((Array.isArray(a.accepted) ? a.accepted : []).map((v: any) => this.answerTextKey(v)).filter(Boolean))
      const y = new Set((Array.isArray(b.accepted) ? b.accepted : []).map((v: any) => this.answerTextKey(v)).filter(Boolean))
      return x.size > 0 && [...x].some(v => y.has(v))
    }
    if (type === 'numeric') {
      const x = Number(a.value)
      const y = Number(b.value)
      if (!Number.isFinite(x) || !Number.isFinite(y)) return false
      const tolA = Number.isFinite(Number(a.tolerance)) ? Math.abs(Number(a.tolerance)) : 0.01
      const tolB = Number.isFinite(Number(b.tolerance)) ? Math.abs(Number(b.tolerance)) : 0.01
      const tolerance = Math.max(1e-9, Math.min(tolA, tolB))
      return Math.abs(x - y) <= tolerance + 1e-12
    }
    return false
  }

  /**
   * Fill answers missing from source material using TWO independent AI solves.
   * Official/material answers are never touched. Only agreement passes become ai_verified;
   * disagreement is kept as ai_conflict with no answer written; unsolved stays missing.
   */
  private async fillMissingAnswers(input: {
    spaceId: string; sourceName: string; questions: ImportProposalQuestion[]; chunks: TextChunk[]; fullText: string
    shouldStop?: () => boolean
    checkpoint?: () => void | Promise<void>
  }): Promise<{ filled: number; conflicts: number; unresolved: number; lastError: string; stopped: boolean }> {
    const candidates = input.questions.filter(q =>
      (q.answerSource === 'missing' || (!q.answerSource && q.status === 'needs_review')) && Boolean(q.type)
      && q.answerStatus !== 'conflict'
      && !isExplicitlyTruncatedQuestion(q.content))
    let filled = 0
    let conflicts = 0
    let unresolved = 0
    let lastError = ''
    if (candidates.length === 0) return { filled, conflicts, unresolved, lastError, stopped: false }
    const groups = new Map<number, ImportProposalQuestion[]>()
    for (const q of candidates) {
      const rawIndex = q.source?.chunkIndex
      const index = typeof rawIndex === 'number' && rawIndex >= 0 && rawIndex < input.chunks.length ? rawIndex : -1
      const arr = groups.get(index)
      if (arr) arr.push(q); else groups.set(index, [q])
    }
    let aborted = false
    let stopped = false
    const processAnswerBatch = async (batch: ImportProposalQuestion[], context: string): Promise<'continue' | 'stop'> => {
      if (aborted) { unresolved += batch.length; return 'continue' }
      if (input.shouldStop?.()) { stopped = true; return 'stop' }
      const items = batch.map(q => ({
        id: q.key, content: q.content, type: q.type as QuestionType,
        options: (q.options ?? []).map(o => ({ key: o.key, text: o.text })), subject: q.subject || undefined,
      }))
      let passA: Awaited<ReturnType<LearnAI['answerQuestions']>>
      let passB: Awaited<ReturnType<LearnAI['answerQuestions']>>
      try {
        passA = await this.ai.answerQuestions({ spaceId: input.spaceId, sourceName: input.sourceName, context, items, passLabel: '独立解 A' })
        passB = await this.ai.answerQuestions({ spaceId: input.spaceId, sourceName: input.sourceName, context, items, passLabel: '独立解 B' })
      } catch (error: any) {
        if (String(error?.code ?? '') === 'AI_OUTPUT_TRUNCATED' && batch.length > 1) {
          // One oversized answer batch: split in half and retry each half recursively.
          const mid = Math.ceil(batch.length / 2)
          const firstResult = await processAnswerBatch(batch.slice(0, mid), context)
          if (firstResult === 'stop') return 'stop'
          return await processAnswerBatch(batch.slice(mid), context)
        }
        lastError = importErrorMessage(error).slice(0, 240)
        unresolved += batch.length
        if (/AI_UNAVAILABLE|AI_TIMEOUT/i.test(lastError)) aborted = true
        return 'continue'
      }
      const mapA = new Map(passA.data.map(a => [a.id, a]))
      const mapB = new Map(passB.data.map(a => [a.id, a]))
      for (const q of batch) {
        const first = mapA.get(q.key)
        const second = mapB.get(q.key)
        if (!first?.solvable || !second?.solvable || !first.answer || !second.answer) { unresolved += 1; continue }
        const subjective = SUBJECTIVE_QUESTION_TYPES.includes(q.type as QuestionType)
        let agree = false
        let judgeReason = ''
        if (subjective) {
          const textA = first.answer.answerText || String((first.answer.answer as any)?.reference ?? '') || first.reasoning || ''
          const textB = second.answer.answerText || String((second.answer.answer as any)?.reference ?? '') || second.reasoning || ''
          if (textA.trim() && textB.trim()) {
            try {
              const judged = await this.ai.judgeAnswerAgreement({ spaceId: input.spaceId, content: q.content, type: q.type as QuestionType, first: textA, second: textB })
              agree = judged.data.agree
              judgeReason = judged.data.reason
            } catch (error: any) {
              lastError = importErrorMessage(error).slice(0, 240)
              unresolved += 1
              continue
            }
          }
        } else {
          agree = this.objectiveAnswersAgree(q.type as QuestionType, first.answer, second.answer)
        }
        const confidence = Math.round(Math.max(0, Math.min(first.confidence, second.confidence)) * 100) / 100
        if (agree) {
          q.answer = first.answer.answer
          q.answerText = first.answer.answerText || first.reasoning?.slice(0, 200) || ''
          q.explanation = q.explanation?.trim() ? q.explanation : (first.answer.explanation || first.reasoning || '')
          const lowConfidenceSubjective = subjective && confidence < 0.85
          q.status = lowConfidenceSubjective ? 'needs_review' : 'active'
          q.answerSource = 'ai_verified'
          q.answerStatus = 'ready'
          q.answerConfidence = confidence
          q.answerVerifiedAt = nowIso()
          q.answerReasoning = first.reasoning || first.answer.explanation || ''
          delete q.answerDraft
          q.warning = lowConfidenceSubjective
            ? `答案由 AI 两次独立解答一致后补齐（AI 参考答案，置信度 ${Math.round(confidence * 100)}%）；建议人工复核。`
            : undefined
          filled += 1
        } else {
          q.status = 'needs_review'
          q.answerSource = 'ai_conflict'
          q.answerStatus = 'conflict'
          q.answerConfidence = confidence
          q.answerVerifiedAt = nowIso()
          q.warning = `两次独立 AI 解答不一致，已进入待复核；不用于自动判分。${judgeReason ? ` 复核意见：${judgeReason}` : ''}`
          q.answerDraft = JSON.stringify({
            first: { answer: first.answer.answer, answerText: first.answer.answerText, confidence: first.confidence, evidence: first.evidence, reasoning: first.reasoning },
            second: { answer: second.answer.answer, answerText: second.answer.answerText, confidence: second.confidence, evidence: second.evidence, reasoning: second.reasoning },
            judgeReason: judgeReason || undefined,
          }).slice(0, 6000)
          conflicts += 1
        }
      }
      if (input.checkpoint) await input.checkpoint()
      return 'continue'
    }
    outer: for (const [chunkIndex, group] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
      const context = chunkIndex >= 0 ? input.chunks[chunkIndex]!.text : input.fullText.slice(0, 8000)
      for (let offset = 0; offset < group.length; offset += ANSWER_BATCH_SIZE) {
        if (aborted) { unresolved += Math.min(ANSWER_BATCH_SIZE, group.length - offset); continue }
        if (input.shouldStop?.()) { stopped = true; break outer }
        const batch = group.slice(offset, offset + ANSWER_BATCH_SIZE)
        const result = await processAnswerBatch(batch, context)
        if (result === 'stop') break outer
      }
    }
    return { filled, conflicts, unresolved, lastError, stopped }
  }

  /** Structured stage for one pure-text shard; recursively halves the text on output truncation. */
  private async analyzeStructuredImportShard(input: {
    spaceId: string; sourceName: string; sourceKind: 'file' | 'share' | 'text'
    chunkIndex: number; chunkTotal: number; text: string
  }): Promise<StructuredImportPart> {
    try {
      const res = await this.ai.analyzeImport({
        spaceId: input.spaceId, sourceName: input.sourceName, sourceKind: input.sourceKind,
        text: input.text, chunk: { index: input.chunkIndex, total: input.chunkTotal },
        stage: 'structured',
      })
      const data: any = res.data ?? {}
      return {
        summary: String(data.summary ?? '').trim(),
        nodes: Array.isArray(data.nodes) ? data.nodes : [],
        edges: Array.isArray(data.edges) ? data.edges : [],
        questions: Array.isArray(data.questions) ? data.questions : [],
        answerKeys: Array.isArray(data.answerKeys) ? data.answerKeys : [],
      }
    } catch (error: any) {
      if (String(error?.code ?? '') !== 'AI_OUTPUT_TRUNCATED') throw error
      if (input.text.length <= MIN_STRUCTURED_SPLIT_CHARS) throw error
      const parts = splitTextForStructuredRetry(input.text)
      if (!parts) throw error
      const first = await this.analyzeStructuredImportShard({ ...input, text: parts[0] })
      const second = await this.analyzeStructuredImportShard({ ...input, text: parts[1] })
      return mergeStructuredImportParts([first, second])
    }
  }

  /** Page pipeline: one page image → AI transcription → pure-text sharding → AI structured extraction. */
  private async analyzePageImportChunk(input: {
    spaceId: string; sourceName: string; sourceKind: 'file' | 'share' | 'text'
    chunkIndex: number; chunkTotal: number
    pages: Array<{ data: Buffer; mediaType: string; name: string; pageNumber: number }>
  }): Promise<{
    summary: string; transcript: string; nodes: ImportProposalNode[]; edges: ImportProposalEdge[]
    questions: ImportProposalQuestion[]; answerKeys: ImportAnswerKey[]; warnings: string[]
  }> {
    const transcribed = await this.ai.analyzeImport({
      spaceId: input.spaceId, sourceName: input.sourceName, sourceKind: input.sourceKind, text: '',
      chunk: { index: input.chunkIndex, total: input.chunkTotal }, pages: input.pages,
      window: { index: input.chunkIndex, total: input.chunkTotal }, stage: 'transcribe',
    })
    const transcript = String(transcribed.data?.transcript ?? '')
    const warnings: string[] = []
    if (!transcript.trim()) {
      warnings.push(`AI 没有返回第 ${input.chunkIndex + 1} 页的页面转写：可能当前模型不支持图片视觉输入，或页面为空、无法读取。请检查页面，或切换支持视觉输入的模型后重试。`)
    }
    const parts: StructuredImportPart[] = []
    if (transcript.trim()) {
      for (const shard of chunkSourceText(transcript)) {
        parts.push(await this.analyzeStructuredImportShard({
          spaceId: input.spaceId, sourceName: input.sourceName, sourceKind: input.sourceKind,
          chunkIndex: input.chunkIndex, chunkTotal: input.chunkTotal, text: shard.text,
        }))
      }
    }
    const merged = mergeStructuredImportParts(parts)
    const summaryBits: string[] = []
    const transcribedSummary = String(transcribed.data?.summary ?? '').trim()
    if (transcribedSummary) summaryBits.push(transcribedSummary)
    if (merged.summary) summaryBits.push(merged.summary)
    const summary = summaryBits.join(' ') || (transcript.trim() ? '' : 'AI 页面转写为空，未进行结构化提取。')
    return {
      summary, transcript, nodes: merged.nodes, edges: merged.edges,
      questions: merged.questions, answerKeys: merged.answerKeys, warnings,
    }
  }

  private async analyzeImportText(input: { spaceId: string; name: string; kind: 'file' | 'share' | 'text'; text: string }): Promise<{
    summary: string; nodes: ImportProposalNode[]; edges: ImportProposalEdge[]; questions: ImportProposalQuestion[]
    coverage: { totalChunks: number; analyzedChunks: number; failedChunks: number[] }; warnings: string[]
  }> {
    const chunks = chunkSourceText(input.text)
    const coverage = { totalChunks: chunks.length, analyzedChunks: 0, failedChunks: [] as number[] }
    const warnings: string[] = []
    const nodes: ImportProposalNode[] = []
    const nodesByTitle = new Map<string, ImportProposalNode>()
    const edges: ImportProposalEdge[] = []
    const edgeSeen = new Set<string>()
    let edgeSeq = 0
    const questions: ImportProposalQuestion[] = []
    const qSeen = new Set<string>()
    let qSeq = 0
    const summaries: string[] = []
    if (chunks.length === 0) throw new LearnError('EMPTY_TEXT', '没有可解析的文本内容。')
    let aiAvailable = false
    try { aiAvailable = (await this.ai.status()).available } catch { aiAvailable = false }
    if (!aiAvailable) {
      coverage.failedChunks = chunks.map(chunk => chunk.index)
      warnings.push('AI 当前不可用：资料原文已完整保留，尚未进行语义解析，也没有使用本地规则代替。恢复模型后请重试。')
      return { summary: 'AI 尚未解析', nodes, edges, questions, coverage, warnings }
    }
    let lastError = ''
    for (const chunk of chunks) {
      try {
        const res = await this.ai.analyzeImport({
          spaceId: input.spaceId, sourceName: input.name, sourceKind: input.kind, text: chunk.text,
          chunk: { index: chunk.index, total: chunks.length },
        })
        const ai = res.data
        coverage.analyzedChunks += 1
        const keyMap = new Map<string, string>()
        for (const an of ai.nodes) {
          const norm = an.title.trim().toLowerCase()
          let target = nodesByTitle.get(norm)
          if (!target) {
            target = { ...an, key: `n${chunk.index + 1}_${nodes.length + 1}`, spaceId: input.spaceId, selected: true }
            nodes.push(target)
            nodesByTitle.set(norm, target)
          }
          keyMap.set(an.key, target.key)
        }
        for (const an of ai.nodes) {
          if (!an.parentId) continue
          const selfKey = keyMap.get(an.key)
          const parentKey = keyMap.get(String(an.parentId))
          if (!selfKey || !parentKey || selfKey === parentKey) continue
          const node = nodes.find(n => n.key === selfKey)
          if (node) node.parentId = parentKey
        }
        for (const ae of ai.edges) {
          const fromKey = keyMap.get(ae.fromKey)
          const toKey = keyMap.get(ae.toKey)
          if (!fromKey || !toKey || fromKey === toKey) continue
          const sig = `${fromKey}|${toKey}|${ae.relation}`
          if (edgeSeen.has(sig)) continue
          edgeSeen.add(sig)
          edges.push({ key: `e${++edgeSeq}`, fromKey, toKey, relation: ae.relation, selected: true })
        }
        for (const aq of ai.questions) {
          const sig = aq.content.replace(/\s+/g, '').toLowerCase()
          if (!sig || qSeen.has(sig)) continue
          qSeen.add(sig)
          questions.push({ ...aq, key: `q${++qSeq}`, spaceId: input.spaceId, selected: true })
        }
        if (ai.summary) summaries.push(ai.summary.trim())
      } catch (error: any) {
        coverage.failedChunks.push(chunk.index)
        const message = String(error?.message ?? error).slice(0, 200)
        if (!lastError) lastError = message
      }
    }
    if (coverage.failedChunks.length > 0) {
      warnings.push(`有 ${coverage.failedChunks.length}/${chunks.length} 块未完成模型分析（第 ${coverage.failedChunks.map(i => i + 1).join('、')} 块）；未解析部分没有用本地规则替代，可重新导入或在模型恢复后重试。${lastError ? ` 最后错误：${lastError}` : ''}`)
    }
    if (coverage.analyzedChunks === 0) warnings.push('AI 分析未成功：原文已保留，但尚未生成题目或知识点。')
    let summary = coverage.analyzedChunks > 0
      ? `AI 已分析 ${coverage.analyzedChunks}/${chunks.length} 块。${summaries.join(' ').slice(0, 700)}`
      : 'AI 尚未完成解析。'
    if (questions.some(q => q.answerSource === 'missing')) {
      const fill = await this.fillMissingAnswers({
        spaceId: input.spaceId, sourceName: input.name, questions, chunks,
        fullText: chunks.map(chunk => chunk.text).join('\n\n'),
      })
      if (fill.filled > 0) summary += ` AI 已补答 ${fill.filled} 道缺答案题（两次独立解答一致）。`
      if (fill.conflicts > 0) warnings.push(`${fill.conflicts} 道缺答案题两次独立 AI 解答不一致，已标记待复核，未写入答案。`)
      if (fill.unresolved > 0) warnings.push(`${fill.unresolved} 道缺答案题 AI 未能可靠补答，保持待确认，可人工补充。${fill.lastError ? ` 最后错误：${fill.lastError}` : ''}`)
    }
    return { summary, nodes, edges, questions, coverage, warnings }
  }

  private importSourceHash(text: string): string {
    return createHash('sha256').update(text).digest('hex')
  }

  private countImportAnswerStates(questions: ImportProposalQuestion[]): { answered: number; conflicts: number; unanswered: number; matchedFile: number; matchedKnowledge: number } {
    return {
      answered: questions.filter(q => q.answerSource === 'ai_verified' || q.answerSource === 'ai_adjudicated').length,
      conflicts: questions.filter(q => q.answerSource === 'ai_conflict' || q.answerStatus === 'conflict').length,
      unanswered: questions.filter(q => q.answerSource === 'missing').length,
      matchedFile: questions.filter(q => q.answerSource === 'material_matched').length,
      matchedKnowledge: questions.filter(q => q.answerSource === 'knowledge_matched').length,
    }
  }

  private preserveAnsweredImportQuestions(prior: ImportPreview, next: ImportPreview): void {
    const sig = (q: ImportProposalQuestion) => `${q.type ?? ''}|${String(q.content ?? '').replace(/\s+/g, '').toLowerCase()}`
    const old = new Map<string, ImportProposalQuestion>()
    for (const q of prior.questions ?? []) {
      if (['ai_verified', 'ai_adjudicated', 'ai_conflict', 'material_matched', 'knowledge_matched'].includes(String(q.answerSource))) old.set(sig(q), q)
    }
    for (const q of next.questions) {
      const prev = old.get(sig(q))
      if (!prev) continue
      q.answer = prev.answer
      q.answerText = prev.answerText
      q.explanation = prev.explanation
      q.status = prev.status
      q.answerSource = prev.answerSource
      q.answerStatus = prev.answerStatus
      q.answerConfidence = prev.answerConfidence
      q.answerVerifiedAt = prev.answerVerifiedAt
      q.answerReasoning = prev.answerReasoning
      q.answerDraft = prev.answerDraft
      q.answerEvidence = prev.answerEvidence
      q.answerRef = prev.answerRef
      q.warning = prev.warning
    }
  }

  private mergeImportChunkAnalyses(input: {
    spaceId: string; sourceName: string; totalChunks: number; sourceKind?: string; pageMode?: boolean
    done: Array<{ index: number; data: any }>; failed: number[]; blocked?: number[]
  }): { summary: string; nodes: ImportProposalNode[]; edges: ImportProposalEdge[]; questions: ImportProposalQuestion[]; answerKeys: ImportAnswerKey[]; transcript: string; coverage: { totalChunks: number; analyzedChunks: number; failedChunks: number[] }; warnings: string[] } {
    const nodes: ImportProposalNode[] = []
    const answerKeys: ImportAnswerKey[] = []
    const transcriptParts: string[] = []
    const nodesByTitle = new Map<string, ImportProposalNode>()
    const edges: ImportProposalEdge[] = []
    const edgeSeen = new Set<string>()
    let edgeSeq = 0
    const questions: ImportProposalQuestion[] = []
    const qSeen = new Set<string>()
    let qSeq = 0
    const summaries: string[] = []
    const chunkWarnings: string[] = []
    for (const { index, data } of input.done.slice().sort((a, b) => a.index - b.index)) {
      const keyMap = new Map<string, string>()
      for (const an of (data?.nodes ?? []) as ImportProposalNode[]) {
        const norm = String(an.title ?? '').trim().toLowerCase()
        if (!norm) continue
        let target = nodesByTitle.get(norm)
        if (!target) {
          target = { ...an, key: `n${index + 1}_${nodes.length + 1}`, spaceId: input.spaceId, selected: true }
          nodes.push(target); nodesByTitle.set(norm, target)
        }
        keyMap.set(String(an.key), target.key)
      }
      for (const an of (data?.nodes ?? []) as ImportProposalNode[]) {
        if (!an.parentId) continue
        const self = nodes.find(n => n.key === keyMap.get(String(an.key)))
        const parentKey = keyMap.get(String(an.parentId))
        if (self && parentKey && self.key !== parentKey) self.parentId = parentKey
      }
      for (const ae of (data?.edges ?? []) as ImportProposalEdge[]) {
        const fromKey = keyMap.get(String(ae.fromKey))
        const toKey = keyMap.get(String(ae.toKey))
        if (!fromKey || !toKey || fromKey === toKey) continue
        const sig = `${fromKey}|${toKey}|${ae.relation}`
        if (edgeSeen.has(sig)) continue
        edgeSeen.add(sig)
        edges.push({ key: `e${++edgeSeq}`, fromKey, toKey, relation: ae.relation, selected: true })
      }
      for (const aq of (data?.questions ?? []) as ImportProposalQuestion[]) {
        const sig = String(aq.content ?? '').replace(/\s+/g, '').toLowerCase()
        if (!sig || qSeen.has(sig)) continue
        qSeen.add(sig)
        const safePage = Number.isFinite(Number(aq.sourcePage)) && Number(aq.sourcePage) > 0 ? Number(aq.sourcePage) : (input.pageMode ? index + 1 : undefined)
        questions.push({
          ...aq, key: `q${++qSeq}`, spaceId: input.spaceId, selected: true,
          ...(safePage !== undefined ? { sourcePage: safePage } : {}),
          source: { ...(aq.source ?? {}), kind: (input.sourceKind ?? aq.source?.kind ?? 'file') as any, fileName: input.sourceName, chunkIndex: index, ...(safePage !== undefined ? { page: safePage } : {}) },
        })
      }
      for (const [i, ak] of (Array.isArray(data?.answerKeys) ? data.answerKeys : []).entries()) {
        const keyText = String(ak?.answerText ?? ak?.evidence ?? '').trim()
        if (!keyText && !ak?.answer) continue
        const keyPage = Number.isFinite(Number(ak?.sourcePage)) && Number(ak?.sourcePage) > 0 ? Number(ak?.sourcePage) : (input.pageMode ? index + 1 : undefined)
        answerKeys.push({
          ...ak, key: `k${index + 1}_${i + 1}`, sourceChunkIndex: index, ...(keyPage !== undefined ? { sourcePage: keyPage } : {}),
        })
      }
      if (data?.summary) summaries.push(String(data.summary).trim())
      if (data?.transcript) transcriptParts.push(String(data.transcript).trim())
      if (Array.isArray(data?.warnings)) {
        for (const warning of data.warnings) {
          const text = String(warning ?? '').trim()
          if (text) chunkWarnings.push(text)
        }
      }
    }
    const warnings: string[] = [...new Set(chunkWarnings)]
    if (input.failed.length > 0) warnings.push(`有 ${input.failed.length}/${input.totalChunks} 块未完成模型分析（第 ${input.failed.map(i => i + 1).join('、')} 块）；未解析部分没有用本地规则替代，可重试失败块。`)
    if ((input.blocked?.length ?? 0) > 0) warnings.push(`有 ${input.blocked!.length}/${input.totalChunks} 块尚未完成模型分析；已成功结果已保留，可重试未完成块。`)
    if (input.done.length === 0) warnings.push('AI 分析未成功：原文已保留，但尚未生成题目或知识点。')
    const summary = input.done.length > 0
      ? `AI 已分析 ${input.done.length}/${input.totalChunks} 块。${summaries.join(' ').slice(0, 700)}`
      : 'AI 尚未完成解析。'
    return { summary, transcript: transcriptParts.join('\n\n---\n\n').slice(0, 500_000), nodes, edges, questions, answerKeys, coverage: { totalChunks: input.totalChunks, analyzedChunks: input.done.length, failedChunks: input.failed }, warnings }
  }

  private importStatusView(job: ImportBatch): ImportBatch {
    if (['queued', 'analyzing', 'answering'].includes(job.status) && job.paused && !this.importJobHandles.has(job.id)) {
      return { ...job, status: 'paused' }
    }
    if (!['preview_ready', 'preview', 'cancelled'].includes(job.status)) return job
    let rows: ReturnType<LearnStore['listImportChunks']> | null = null
    try { rows = this.store.listImportChunks(job.id) } catch { rows = null }
    let progress = job.progress
    const needsBackfill = !progress
      || typeof progress.totalChunks !== 'number'
      || typeof progress.analyzedChunks !== 'number'
      || !Array.isArray(progress.failedChunks)
    if (needsBackfill) {
      const coverage = this.getImportPreviewIfReady(job.spaceId, job.id)?.coverage
      if (coverage) {
        const total = Number(coverage.totalChunks)
        const analyzed = Number(coverage.analyzedChunks)
        progress = {
          ...(progress ?? {}),
          totalChunks: Number.isFinite(total) ? total : 0,
          analyzedChunks: Number.isFinite(analyzed) ? analyzed : 0,
          failedChunks: Array.isArray(coverage.failedChunks) ? coverage.failedChunks.map(Number).filter(Number.isFinite) : [],
        }
      }
    }
    const based = progress && progress !== job.progress ? { ...job, progress } : job
    const currentProgress = based.progress
    const progressFailed = currentProgress?.failedChunks?.length ?? 0
    const progressBlocked = currentProgress?.blockedChunks?.length ?? 0
    const progressDone = currentProgress?.analyzedChunks ?? 0
    const progressTotal = currentProgress?.totalChunks ?? 0
    const chunkDone = rows ? rows.filter(c => c.status === 'done').length : progressDone
    const chunkTotal = rows ? rows.length : progressTotal
    const chunkIncomplete = rows ? rows.some(c => c.status !== 'done') : false
    if (job.status === 'cancelled') {
      if (chunkDone > 0) {
        return {
          ...based,
          status: 'partial',
          error: `导入已取消；已保留 ${chunkDone}/${chunkTotal || chunkDone} 块结果，可打开预览并显式确认部分导入。`,
        }
      }
      return based
    }
    const progressIncomplete = progressTotal > 0 && progressDone < progressTotal
    if (progressFailed > 0 || progressBlocked > 0 || progressIncomplete || chunkIncomplete) {
      const done = rows && rows.length > 0 ? chunkDone : progressDone
      const total = Math.max(chunkTotal, progressTotal)
      return {
        ...based,
        status: 'partial',
        error: job.error || `旧记录状态校正：题目优先模式仅完成 ${done}/${total} 块（失败 ${progressFailed}、未完成 ${progressBlocked}），尚未就绪；已完成结果可查看。`,
      }
    }
    return based
  }

  private sourceRepairHasAnswer(question: SourceRepairTarget): boolean {
    return Boolean(String(question.answerText ?? '').trim()) || answerSpecHasContent(question.answer)
  }

  private sourceRepairBasicProblem(question: SourceRepairTarget): boolean {
    return question.answerSource === 'missing' || question.answerSource === 'ai_conflict'
      || question.answerStatus === 'conflict' || question.status === 'needs_review'
      || question.answerStatus === 'missing' || !this.sourceRepairHasAnswer(question)
  }

  private sourceRepairNeeded(question: SourceRepairTarget, source: ParsedSourceQuestion | null): boolean {
    if (this.sourceRepairBasicProblem(question)) return true
    const current = validateQuestionAnswer(
      String(question.type ?? 'short'), question.options ?? [], question.answer ?? {},
      String(question.answerText ?? ''), { allowIncomplete: true },
    )
    if (!current.ok && current.hasAnswer) return true
    if (!source) return false
    const content = String(question.content ?? '')
    const normalizedContent = normalizeSourceStem(content)
    const normalizedSource = normalizeSourceStem(source.stem)
    const truncated = hasExplicitTruncationMarker(content)
      || (normalizedContent.length >= 6 && normalizedSource.startsWith(normalizedContent) && normalizedSource.length > normalizedContent.length)
    const currentOptions = Array.isArray(question.options) ? question.options : []
    const choiceLike = question.type === 'single' || question.type === 'multiple'
    const optionsShort = choiceLike && source.options.length > currentOptions.length && source.options.length > 0
    return truncated || optionsShort
  }

  private buildSourceRepairPatch(question: SourceRepairTarget, source: ParsedSourceQuestion): Partial<QuestionInput> & { warning?: string } | null {
    if (!sourceHasAnswer(source)) return null
    const fallbackType = (question.type ?? 'short') as QuestionType
    let type = sourceQuestionType(source, fallbackType)
    const letters = [...new Set(source.answerLetters.map(letter => String(letter).toUpperCase()).filter(Boolean))]
    if (type === 'single' && letters.length > 1) type = 'multiple'
    const baseAnswer: any = question.answer && typeof question.answer === 'object' ? question.answer : {}
    let answer: any
    let answerText: string
    if (type === 'single') {
      if (letters.length === 0) return null
      answer = { type, choice: letters[0]!, ...(baseAnswer.rubric ? { rubric: baseAnswer.rubric } : {}) }
      answerText = letters[0]!
    } else if (type === 'multiple') {
      if (letters.length === 0) return null
      answer = { type, choice: letters, ...(baseAnswer.rubric ? { rubric: baseAnswer.rubric } : {}) }
      answerText = letters.join('、')
    } else if (type === 'true_false') {
      if (!source.trueFalseChoice) return null
      answer = { type, choice: source.trueFalseChoice, ...(baseAnswer.rubric ? { rubric: baseAnswer.rubric } : {}) }
      answerText = source.trueFalseChoice === 'true' ? '对' : '错'
    } else if (type === 'fill') {
      const reference = source.answerText.trim()
      if (!reference) return null
      const accepted = reference.split(/\s*[|｜；;\n]+\s*/u).map(item => item.trim()).filter(Boolean)
      answer = { type, accepted: accepted.length > 0 ? accepted : [reference], ...(baseAnswer.rubric ? { rubric: baseAnswer.rubric } : {}) }
      answerText = (accepted[0] ?? reference)
    } else if (type === 'numeric') {
      const reference = source.answerText.trim()
      if (!reference) return null
      const numeric = /[-+]?\d+(?:\.\d+)?/.exec(reference)
      const value = numeric ? Number(numeric[0]) : Number.NaN
      answer = Number.isFinite(value)
        ? { type, value, ...(baseAnswer.tolerance !== undefined ? { tolerance: baseAnswer.tolerance } : {}) }
        : { type }
      answerText = Number.isFinite(value) ? String(value) : reference
    } else {
      const reference = source.answerText.trim()
      if (!reference) return null
      answer = { type, reference, ...(baseAnswer.rubric ? { rubric: baseAnswer.rubric } : {}) }
      answerText = reference
    }
    const options = source.options.length > 0
      ? source.options.map(option => ({ key: String(option.key).toUpperCase(), text: String(option.text).trim() }))
      : (Array.isArray(question.options) ? question.options : [])
    const patch: Partial<QuestionInput> = {
      content: source.stem.trim() || String(question.content ?? ''),
      type,
      options,
      answer,
      answerText,
      answerSource: 'material',
      answerStatus: 'ready',
      answerConfidence: 1,
      answerVerifiedAt: nowIso(),
      answerDraft: '',
      status: 'active',
    }
    if (!String(question.explanation ?? '').trim()) {
      const explanation = source.explanation.trim()
        || (['short', 'calculation', 'essay'].includes(type) ? source.answerText.trim() : '')
      if (explanation) patch.explanation = explanation
    }
    const validation = validateQuestionAnswer(type, options, answer, answerText, { allowIncomplete: true })
    if (!validation.ok) {
      const conflict = validation.conflict || validation.hasAnswer
      return {
        ...patch,
        ...(validation.answer ? { answer: validation.answer as any } : {}),
        ...(validation.answerText ? { answerText: validation.answerText } : {}),
        answerSource: 'material',
        answerStatus: conflict ? 'conflict' : 'needs_review',
        answerConfidence: 0.4,
        answerDraft: JSON.stringify({
          rawAnswerText: source.answerText,
          codes: validation.issues.map(issue => issue.code),
          evidence: source.raw.slice(0, 500),
          detectedAt: nowIso(),
        }).slice(0, 2000),
        status: 'needs_review',
        warning: `答案一致性校验：${validation.issues.map(issue => issue.message).join('；')}。来源标注与题型/选项冲突，未自动判分。`,
      }
    }
    patch.answer = validation.answer as any
    patch.answerText = validation.answerText
    return patch
  }

  private async loadSourceRepairQuestions(spaceId: string, batchId: string): Promise<{
    sources: ParsedSourceQuestion[]; originalFile: string; message?: string
  }> {
    const raw = this.store.db.prepare(
      'SELECT original_file FROM import_batches WHERE id=? AND space_id=?',
    ).get(batchId, spaceId) as any
    if (!raw) throw new LearnError('IMPORT_NOT_FOUND', '导入批次不存在。')
    const originalFile = String(raw.original_file ?? '').trim()
    if (!originalFile) return { sources: [], originalFile, message: '该批次没有可读取的原始文档路径。' }
    const text = await extractImportSourceText(originalFile)
    if (text === null) return { sources: [], originalFile, message: '无法读取原始文档（文件缺失或格式不支持）。' }
    const sources = parseSourceQuestions(text).filter(source => source.stem.trim())
    if (sources.length === 0) return { sources: [], originalFile, message: '原始文档中未识别到带编号的题目。' }
    return { sources, originalFile }
  }

  private countSourceRepairProblems(questions: SourceRepairTarget[]): number {
    return questions.filter(question => this.sourceRepairBasicProblem(question)).length
  }

  /**
   * One write-side contract for every imported question, regardless of whether it came
   * from AI extraction, a material answer key or the post-import repair pass. Valid answers
   * are normalized; type/answer conflicts and text mismatches never remain "ready".
   */
  private applyAnswerContractToImportQuestion(question: ImportProposalQuestion): boolean {
    if (!question || question.answerSource === 'manual' || question.answerSource === 'ai_conflict') return false
    const before = JSON.stringify([
      question.type, question.answer, question.answerText, question.answerSource,
      question.answerStatus, question.status, question.warning, question.answerDraft,
    ])
    const questionType = String(question.type ?? 'short')
    const optionList = question.options ?? []
    const rawAnswerSnapshot = JSON.stringify(question.answer ?? null)
    const rawAnswerTextSnapshot = String(question.answerText ?? '')
    let v = validateQuestionAnswer(
      questionType, optionList, question.answer ?? {}, rawAnswerTextSnapshot, { allowIncomplete: true },
    )
    // Some models leave structured answer empty and keep the extracted material answer in
    // answerText. Accept it only if the shared contract can prove it is a valid answer.
    if (!v.hasAnswer && rawAnswerTextSnapshot.trim()) {
      const text = rawAnswerTextSnapshot.trim()
      const textSpec = questionType === 'single' || questionType === 'multiple' || questionType === 'true_false'
        ? { choice: text }
        : questionType === 'fill' ? { accepted: [text] }
          : questionType === 'numeric' ? { value: Number(text) } : { reference: text }
      const fromText = validateQuestionAnswer(questionType, optionList, textSpec, undefined, { allowIncomplete: true })
      if (fromText.ok) v = fromText
    }
    const hadOwnValidationWarning = String(question.warning ?? '').startsWith('答案一致性校验：')
    if (v.ok) {
      question.answer = v.answer as any
      question.answerText = v.answerText
      if (hadOwnValidationWarning && !String(question.answerDraft ?? '').trim()) {
        question.warning = undefined
        if (question.answerStatus === 'conflict') question.answerStatus = 'ready'
        if (question.status === 'needs_review') question.status = 'active'
      }
    } else if (v.hasAnswer) {
      if (v.answer) question.answer = v.answer as any
      question.answerText = v.answerText || String(question.answerText ?? '')
      if (!question.answerDraft) {
        question.answerDraft = JSON.stringify({
          rawAnswerText: rawAnswerTextSnapshot,
          rawAnswer: rawAnswerSnapshot,
          codes: v.issues.map(issue => issue.code),
          detectedAt: nowIso(),
        }).slice(0, 2000)
      }
      question.status = 'needs_review'
      question.answerStatus = 'conflict'
      if (question.answerConfidence === undefined || Number(question.answerConfidence) > 0.4) question.answerConfidence = 0.4
      question.warning = `答案一致性校验：${v.issues.map(issue => issue.message).join('；')}。该题不会用于自动判分。`
    } else if (answerSpecHasContent(question.answer) || rawAnswerTextSnapshot.trim()) {
      // Raw answer content exists but cannot be normalized (e.g. a key outside the option list).
      // Keep it as conflict evidence instead of pretending the question has no answer.
      if (!question.answerDraft) {
        question.answerDraft = JSON.stringify({
          rawAnswerText: rawAnswerTextSnapshot,
          rawAnswer: rawAnswerSnapshot,
          codes: v.issues.map(issue => issue.code),
          detectedAt: nowIso(),
        }).slice(0, 2000)
      }
      if (!question.answerSource || question.answerSource === 'missing') question.answerSource = 'material'
      question.status = 'needs_review'
      question.answerStatus = 'conflict'
      question.answerConfidence = 0.4
      question.warning = `答案一致性校验：${v.issues.map(issue => issue.message).join('；')}。原始答案已保留，需人工确认，且不会用于自动判分。`
    } else {
      question.answer = (v.answer ?? question.answer) as any
      question.answerText = ''
      if (question.answerSource !== 'missing') question.answerSource = 'missing'
      question.status = 'needs_review'
      question.answerStatus = 'needs_review'
      question.warning = `答案一致性校验：${v.issues.map(issue => issue.message).join('；') || '缺少答案'}。`
    }
    return before !== JSON.stringify([
      question.type, question.answer, question.answerText, question.answerSource,
      question.answerStatus, question.status, question.warning, question.answerDraft,
    ])
  }

  private enforceImportPreviewAnswerContracts(preview: ImportPreview): { changed: number; unresolved: number } {
    let changed = 0
    let unresolved = 0
    for (const question of preview.questions) {
      if (this.applyAnswerContractToImportQuestion(question)) changed += 1
      if (question.status === 'needs_review' && question.answerStatus === 'conflict') unresolved += 1
    }
    if (unresolved > 0 && changed > 0) {
      const warning = `答案一致性校验：${unresolved} 道题存在题型/答案冲突或答案文本不一致，已标记待复核，不用于自动判分。`
      preview.warnings = [...new Set([...(preview.warnings ?? []).filter(item => !/^答案一致性校验：\d+ 道题/.test(item)), warning])]
    }
    return { changed, unresolved }
  }

  /**
   * Quality-first post-pass: repair from the original document, enforce the shared
   * answer contract, then independently fill only genuinely missing answers from text.
   * Page-only sessions intentionally skip the two-solve pass: their answer context is
   * the image chunks, which are not available to this text-context helper.
   */
  private async finalizeImportQuality(spaceId: string, batchId: string, pageMode: boolean, shouldStop?: () => boolean): Promise<void> {
    if (shouldStop?.()) return
    let preview = this.getImportPreviewIfReady(spaceId, batchId)
    if (!preview) return
    const notes: string[] = []
    try {
      const repaired = await this.repairPreviewQuestionsFromSource(spaceId, batchId, true)
      if (repaired.updated > 0) notes.push(`原始文档核对：修复 ${repaired.updated} 道题。`)
    } catch (error: any) {
      notes.push(`答案一致性校验：原始文档核对未完成（${String(error?.message ?? error).slice(0, 120)}）。`)
    }
    preview = this.getImportPreviewIfReady(spaceId, batchId)
    if (!preview) return
    let { changed } = this.enforceImportPreviewAnswerContracts(preview)
    if (!pageMode) {
      const row = this.store.db.prepare('SELECT source_text FROM import_batches WHERE id=? AND space_id=?').get(batchId, spaceId) as any
      const fullText = String(row?.source_text ?? '')
      const candidates = preview.questions.filter(q =>
        q.answerSource === 'missing' && q.answerStatus !== 'conflict' && q.status !== 'archived' && Boolean(q.type),
      )
      if (fullText.trim() && candidates.length > 0 && typeof (this.ai as any).answerQuestions === 'function') {
        try {
          const chunks = chunkSourceText(fullText)
          if (chunks.length > 0) {
            const fill = await this.fillMissingAnswers({
              spaceId, sourceName: preview.sourceName, questions: preview.questions, chunks, fullText,
              shouldStop,
            })
            if (fill.filled > 0) notes.push(`AI 补答校验：两次独立解答一致并补齐 ${fill.filled} 道题。`)
            if (fill.conflicts > 0) notes.push(`AI 补答校验：${fill.conflicts} 道题两次独立解答不一致，已标记待复核。`)
            if (fill.unresolved > 0) notes.push(`AI 补答校验：${fill.unresolved} 道题未能可靠补答，保持待确认。`)
            if (fill.lastError && fill.filled === 0 && fill.conflicts === 0) {
              notes.push(`AI 补答校验未完成：${fill.lastError.slice(0, 120)}`)
            }
          }
        } catch (error: any) {
          notes.push(`AI 补答校验未完成：${String(error?.message ?? error).slice(0, 120)}`)
        }
        const second = this.enforceImportPreviewAnswerContracts(preview)
        changed += second.changed
      }
    }
    const persistent = [...new Set([
      ...(preview.warnings ?? []).filter(item => !/^(?:原始文档核对：|AI 补答校验|答案一致性校验：原始文档核对未完成)/.test(item)),
      ...notes,
    ])]
    preview.warnings = persistent
    if (changed > 0 || notes.length > 0) {
      this.store.updateImportJob(spaceId, batchId, { proposal: preview })
    }
  }

  private async repairPreviewQuestionsFromSource(spaceId: string, batchId: string, audit = false): Promise<ImportSourceRepairResult> {
    const preview = this.getImportPreviewIfReady(spaceId, batchId)
    if (!preview) {
      return { matched: 0, updated: 0, skipped: 0, remaining: 0, messages: ['该批次没有可修复的导入预览。'] }
    }
    const { sources, originalFile, message } = await this.loadSourceRepairQuestions(spaceId, batchId)
    let matched = 0
    let updated = 0
    let skipped = 0
    const messages: string[] = []
    if (message) messages.push(message)
    const changedIds: string[] = []
    for (const question of preview.questions as SourceRepairTarget[]) {
      const source = matchSourceQuestion(question, sources)
      const needs = this.sourceRepairNeeded(question, source)
      if (question.answerSource === 'manual') {
        if (needs) skipped += 1
        continue
      }
      if (!needs) continue
      if (!source) { skipped += 1; continue }
      matched += 1
      const patch = this.buildSourceRepairPatch(question, source)
      if (!patch) { skipped += 1; continue }
      Object.assign(question, patch)
      updated += 1
      changedIds.push(String((question as any).key ?? ''))
    }
    const remaining = this.countSourceRepairProblems(preview.questions as SourceRepairTarget[])
    if (updated > 0) {
      this.store.withTransaction(() => {
        this.store.updateImportJob(spaceId, batchId, { proposal: preview })
        if (audit) {
          this.store.recordAudit(spaceId, 'import.source_repair',
            `从原始文档修复导入预览 ${updated} 道题`, {
              batchId, originalFile, matched, updated, skipped, remaining, changedIds,
            }, 'import', batchId)
        }
      })
      messages.push(`从原始文档修复 ${updated} 道题。`)
    } else if (audit) {
      this.store.recordAudit(spaceId, 'import.source_repair', '尝试从原始文档修复导入预览', {
        batchId, originalFile, matched, updated, skipped, remaining, messages,
      }, 'import', batchId)
    }
    return { matched, updated, skipped, remaining, messages }
  }

  private async repairCommittedQuestionsFromSource(spaceId: string, batchId: string): Promise<ImportSourceRepairResult> {
    const batch = this.store.getImportBatch(spaceId, batchId)
    const { sources, originalFile, message } = await this.loadSourceRepairQuestions(spaceId, batchId)
    const before = this.store.listImportOwnedQuestions(spaceId, batchId).filter(question => question.status !== 'archived')
    const previousAnswerTotal = batch.enrichment?.answers?.total
    let matched = 0
    let updated = 0
    let skipped = 0
    const messages: string[] = []
    if (message) messages.push(message)
    const changedIds: string[] = []
    this.store.withTransaction(() => {
      for (const original of before) {
        let question: Question
        try { question = this.store.getQuestion(spaceId, original.id) } catch { skipped += 1; continue }
        if (question.status === 'archived') continue
        const source = matchSourceQuestion(question, sources)
        const needs = this.sourceRepairNeeded(question, source)
        if (question.answerSource === 'manual') {
          if (needs) skipped += 1
          continue
        }
        if (!needs) continue
        if (!source) { skipped += 1; continue }
        matched += 1
        if (!sourceHasAnswer(source)) { skipped += 1; continue }
        const patch = this.buildSourceRepairPatch(question, source)
        if (!patch) { skipped += 1; continue }
        try {
          this.store.updateQuestion(spaceId, question.id, patch)
          updated += 1
          changedIds.push(question.id)
        } catch (error: any) {
          skipped += 1
          messages.push(`题目 ${question.id} 修复失败：${String(error?.message ?? error).slice(0, 120)}`)
        }
      }
      if (batch.enrichment) {
        const afterTargets = this.store.listImportOwnedQuestions(spaceId, batchId).filter(question => question.status !== 'archived')
        const targetIds = new Set<string>()
        const storedTargets = new Set(batch.enrichment.answerTargetIds ?? [])
        for (const question of afterTargets) if (storedTargets.has(question.id)) targetIds.add(question.id)
        const targetTotal = previousAnswerTotal !== undefined && previousAnswerTotal > 0
          ? previousAnswerTotal : Math.max(targetIds.size, 1)
        const addUntilTotal = (question: Question): void => {
          if (targetIds.size < targetTotal) targetIds.add(question.id)
        }
        // These answer states were the original enrichment targets and must always count.
        for (const question of afterTargets) {
          if (['missing', 'ai_conflict', 'ai_verified', 'ai_adjudicated'].includes(String(question.answerSource ?? ''))) {
            targetIds.add(question.id)
          }
        }
        // Previously source-repaired material questions are identified by the verification timestamp
        // written by this repair path; only add them up to the original answers.total capacity.
        for (const question of afterTargets) {
          if (question.answerSource === 'material' && question.answerVerifiedAt) addUntilTotal(question)
        }
        for (const question of afterTargets) {
          if (question.answerSource === 'manual') addUntilTotal(question)
        }
        const recomputed = this.recomputeImportEnrichmentStats(spaceId, batchId, batch.enrichment, {
          ids: targetIds, total: targetTotal,
        })
        const next = recomputed.enrichment
        next.answerTargetIds = [...targetIds]
        const remainingTotal = recomputed.remainingClassification + recomputed.remainingAnswers + recomputed.remainingSimilar
        const at = nowIso()
        next.stage = 'done'
        next.updatedAt = at
        next.finishedAt = at
        next.budgetBlocked = false
        next.error = undefined
        if (remainingTotal === 0) {
          next.state = 'done'
          next.retryable = false
          if (next.classification) next.classification.error = undefined
          if (next.answers) next.answers.error = undefined
          if (next.similar) next.similar.error = undefined
          next.message = '原始文档修复后补全项已完成。'
        } else {
          next.state = 'partial'
          next.retryable = true
          next.message = `原始文档修复后仍有 ${remainingTotal} 项待补全（分类 ${recomputed.remainingClassification}、答案 ${recomputed.remainingAnswers}、冲突 ${next.answers?.conflicts ?? 0}、相似题 ${recomputed.remainingSimilar}）。`
        }
        this.store.setImportEnrichment(spaceId, batchId, next)
      }
      const after = this.store.listImportOwnedQuestions(spaceId, batchId).filter(question => question.status !== 'archived')
      const remaining = this.countSourceRepairProblems(after as SourceRepairTarget[])
      this.store.recordAudit(spaceId, 'import.source_repair',
        `从原始文档修复导入批次 ${updated} 道题`, {
          batchId, originalFile, matched, updated, skipped, remaining, changedIds, messages,
        }, 'import', batchId)
    })
    if (updated > 0) messages.push(`从原始文档修复 ${updated} 道题。`)
    const after = this.store.listImportOwnedQuestions(spaceId, batchId).filter(question => question.status !== 'archived')
    return { matched, updated, skipped, remaining: this.countSourceRepairProblems(after as SourceRepairTarget[]), messages }
  }

  private async repairImportSource(spaceId: string, batchId: string): Promise<ImportSourceRepairResult> {
    const batch = this.store.getImportBatch(spaceId, batchId)
    if (batch.status === 'committed') return this.repairCommittedQuestionsFromSource(spaceId, batchId)
    return this.repairPreviewQuestionsFromSource(spaceId, batchId, true)
  }

  private importProgressSnapshot(batchId: string, job: ImportBatch, patch: Partial<ImportJobProgress> = {}): ImportJobProgress {
    const rows = this.store.listImportChunks(batchId)
    const failedRows = rows.filter(c => c.status === 'failed')
    const blockedRows = rows.filter(c => c.status === 'blocked')
    const old = job.progress
    const storedLimit = Number(old?.budgetLimit)
    const budgetLimit = Number.isFinite(storedLimit) && storedLimit > 0 ? storedLimit : Math.max(3, rows.length * 3)
    const retryCount = Number(old?.retryCount)
    return {
      ...(old ?? {}),
      totalChunks: rows.length,
      analyzedChunks: rows.filter(c => c.status === 'done').length,
      failedChunks: failedRows.map(c => c.index),
      blockedChunks: blockedRows.map(c => c.index),
      chunkFailures: [...failedRows, ...blockedRows].map(c => {
        const message = String(c.error ?? '').trim() || (c.status === 'blocked' ? '尚未完成模型分析。' : '模型分析失败（无错误信息）。')
        const match = message.match(/^([A-Z][A-Z0-9_]+):\s*/)
        return { index: c.index, ...(match ? { code: match[1] } : {}), message }
      }),
      budgetLimit,
      callsUsed: Math.max(this.store.countAiJobsByBatch(batchId), Number(old?.callsUsed) || 0),
      retryCount: Number.isFinite(retryCount) && retryCount >= 0 ? retryCount : 0,
      budgetBlocked: false,
      ...patch,
    }
  }

  private importRetryBlocker(spaceId: string, job: ImportBatch): {
    code: 'IMPORT_BUSY' | 'IMPORT_NOT_RETRYABLE'; message: string
  } | null {
    if (['committed', 'undone', 'preview'].includes(job.status)) return { code: 'IMPORT_NOT_RETRYABLE', message: '该批次已完成或已撤销，不能重试。' }
    if (job.status === 'paused' || job.paused) return { code: 'IMPORT_NOT_RETRYABLE', message: '任务已暂停，请继续任务。' }
    if (['queued', 'analyzing', 'answering'].includes(job.status)) {
      if (this.importJobHandles.has(job.id)) return { code: 'IMPORT_BUSY', message: '任务仍在运行，请等待当前分块结束或先取消。' }
      return { code: 'IMPORT_NOT_RETRYABLE', message: '任务仍在运行，尚未可重试。' }
    }
    if (job.status === 'cancelled') return { code: 'IMPORT_NOT_RETRYABLE', message: '任务已取消，不能重试。' }
    const view = this.importStatusView(job)
    if (view.status === 'preview_ready') return { code: 'IMPORT_NOT_RETRYABLE', message: '全部资料块已完成，没有需要重试的内容。' }
    if (!['failed', 'partial', 'blocked'].includes(view.status)) {
      return { code: 'IMPORT_NOT_RETRYABLE', message: '当前状态没有可重试的失败或阻断分块。' }
    }
    const rows = this.store.listImportChunks(job.id)
    if (rows.length === 0) return { code: 'IMPORT_NOT_RETRYABLE', message: '缺少分块记录，无法重试。' }
    const unfinished = rows.filter(c => c.status !== 'done')
    if (unfinished.length === 0 && !(job.progress?.failedChunks?.length || job.progress?.blockedChunks?.length)) {
      return { code: 'IMPORT_NOT_RETRYABLE', message: '没有可重试的失败或阻断分块。' }
    }
    const source = this.store.db.prepare('SELECT source_text, input_mode FROM import_batches WHERE id=? AND space_id=?').get(job.id, spaceId) as any
    const pageMode = source?.input_mode === 'pages' || job.inputMode === 'pages'
    const pageRows = unfinished.filter(c => pageMode || c.kind === 'pages')
    if (pageRows.some(c => !c.attachments?.length)) return { code: 'IMPORT_NOT_RETRYABLE', message: '缺少页面附件，无法重试。' }
    if (pageRows.some(c => c.attachments.some(image => !fs.existsSync(image)))) {
      return { code: 'IMPORT_NOT_RETRYABLE', message: '页面图片文件缺失，无法重试；请重新导入资料。' }
    }
    const textRows = unfinished.filter(c => !pageMode && c.kind !== 'pages')
    if (textRows.length > 0 && !String(source?.source_text ?? '').trim()) {
      return { code: 'IMPORT_NOT_RETRYABLE', message: '缺少原文，无法继续重试；请重新导入资料。' }
    }
    return null
  }

  private importJobView(spaceId: string, job: ImportBatch): ImportBatch {
    const view = this.importStatusView(job)
    const blocker = this.importRetryBlocker(spaceId, job)
    return {
      ...view,
      retryable: !blocker,
      ...(blocker ? { retryReason: blocker.message } : {}),
    }
  }

  private markPendingChunksBlocked(batchId: string, message: string): void {
    for (const chunk of this.store.listImportChunks(batchId)) {
      if (['done', 'failed', 'blocked'].includes(chunk.status)) continue
      this.store.updateImportChunk(batchId, chunk.index, { status: 'blocked', error: message })
    }
  }

  /** Start a background import job: decode → save full source/chunks → 题目优先逐块提取 → preview. */
  private acceptImportUploadChunk(p: any): { uploadId: string; index: number; received: number; chunkCount: number; complete: boolean } {
    this.getSpaceId(p)
    try {
      return this.importUploadStore.acceptChunk({
        uploadId: String(p.uploadId ?? '').trim(),
        index: Number(p.index),
        base64: String(p.base64 ?? ''),
        ...(p.checksum !== undefined ? { checksum: String(p.checksum) } : {}),
        ...(p.fileName !== undefined ? { fileName: String(p.fileName) } : {}),
        ...(p.mime !== undefined ? { mime: String(p.mime) } : {}),
        ...(p.size !== undefined ? { size: Number(p.size) } : {}),
        ...(p.chunkSize !== undefined ? { chunkSize: Number(p.chunkSize) } : {}),
        ...(p.chunkCount !== undefined ? { chunkCount: Number(p.chunkCount) } : {}),
        ...(p.sourceMode !== undefined ? { sourceMode: p.sourceMode } : {}),
      })
    } catch (error: any) {
      throw new LearnError('IMPORT_UPLOAD_INVALID', String(error?.message ?? '上传分块无效，请重新上传。'))
    }
  }

  private cancelImportUpload(p: any): { ok: boolean } {
    this.getSpaceId(p)
    try { return { ok: this.importUploadStore.cancel(String(p.uploadId ?? '').trim()) } }
    catch (error: any) { throw new LearnError('BAD_REQUEST', String(error?.message ?? '上传会话 ID 非法。')) }
  }

  private async startImportJob(spaceId: string, p: any): Promise<ImportJobState> {
    // Low-memory mobile uploads are fully assembled and CRC-checked before any AI or renderer runs.
    let uploadBuffer: Buffer | null = null
    let importUploadId: string | null = null
    if (p.uploadId) {
      try {
        importUploadId = String(p.uploadId)
        const consumed = this.importUploadStore.consume(
          importUploadId, p.uploadChecksum ? String(p.uploadChecksum) : undefined,
        )
        p = { ...p, fileName: consumed.fileName, mime: consumed.mime, sourceMode: consumed.sourceMode }
        uploadBuffer = consumed.buffer
      } catch (error: any) {
        throw new LearnError('IMPORT_UPLOAD_INVALID', String(error?.message ?? '上传文件校验失败，请重新上传。'))
      }
    }
    const batchId = `imp_${randomUUID()}`
    const activeTag = this.store.getActiveTag()
    const tags = [...new Set([...normalizeTags(Array.isArray(p.tags) ? p.tags : []), ...(activeTag ? [activeTag] : [])])]
    let sourceName = String(p.fileName || '粘贴的文本')
    let sourceKind: 'file' | 'share' | 'text' = p.url ? 'share' : (p.base64 || uploadBuffer) ? 'file' : 'text'
    let sourceText = ''
    let sourceHash = ''
    let warnings: string[] = []
    let pageMode = false
    let pageFiles: string[] = []
    let originalFile: string | null = null
    const rawExt = path.extname(sourceName).toLowerCase()
    let rawMime = String(p.mime || '').split(';')[0]!.trim().toLowerCase()
    // Android content URIs may omit the extension or use a placeholder (.bin/.tmp)
    // while keeping a useful MIME type. Only trust known extensions.
    const mimeExt = IMPORT_MIME_EXTENSIONS[rawMime] || ''
    let effectiveExt = IMPORT_KNOWN_EXTENSIONS.has(rawExt) ? rawExt : (mimeExt || rawExt)
    const rawSourceMode = p.sourceMode === undefined || p.sourceMode === null || p.sourceMode === '' ? 'auto' : p.sourceMode
    if (rawSourceMode !== 'auto' && rawSourceMode !== 'page' && rawSourceMode !== 'text') {
      throw new LearnError('BAD_REQUEST', 'sourceMode 必须是 auto、page 或 text。')
    }
    const sourceMode: 'auto' | 'page' | 'text' = rawSourceMode
    if (p.base64 || uploadBuffer) {
      // Save original bytes; page rendering is preferred, with explicit/local text extraction as compatibility fallback.
      const buffer = uploadBuffer ?? Buffer.from(String(p.base64).replace(/^data:[^,]*,/, ''), 'base64')
      if (buffer.length > MAX_IMPORT_FILE_BYTES) throw new LearnError('FILE_TOO_LARGE', '文件超过 42MB，请拆分后再导入。')
      if (buffer.length === 0) throw new LearnError('EMPTY_FILE', '文件为空。')
      // Android content:// providers often hide the real extension behind .bin/octet-stream,
      // and Windows files may carry misleading MIME. The bytes are the source of truth.
      const identity = sniffImportIdentity({
        name: sourceName, mime: rawMime, head: buffer.subarray(0, 65536),
      })
      if (!identity.accept || !identity.extension) {
        throw new LearnError('UNSUPPORTED_FILE', `无法识别或不支持该文件：${identity.reason}`)
      }
      effectiveExt = `.${identity.extension}`
      if (identity.format === 'pdf') rawMime = 'application/pdf'
      const uploadDir = path.join(this.dataDir, 'imports', batchId)
      const pagesDir = path.join(uploadDir, 'pages')
      fs.mkdirSync(uploadDir, { recursive: true })
      try {
      const baseName = path.basename(sourceName).replace(/[\\/:*?"<>|]/g, '_') || 'upload'
      let safeName = baseName.slice(0, 160)
      if (identity.extension) {
        const stem = rawExt && baseName.toLowerCase().endsWith(rawExt)
          ? (baseName.slice(0, -rawExt.length) || 'upload')
          : baseName
        const suffix = `.${identity.extension}`
        safeName = `${stem.slice(0, Math.max(1, 160 - suffix.length))}${suffix}`
      }
      originalFile = path.join(uploadDir, safeName)
      fs.writeFileSync(originalFile, buffer)
      sourceHash = createHash('sha256').update(buffer).digest('hex')
      const pdfLike = effectiveExt === '.pdf' || rawMime === 'application/pdf'
      const officeLike = ['.docx', '.xlsx'].includes(effectiveExt) ||
        rawMime.includes('wordprocessingml.document') || rawMime.includes('spreadsheetml.sheet')
      const imageExts = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.heic', '.heif', '.bmp', '.tif', '.tiff']
      const imageLike = rawMime.startsWith('image/') || imageExts.includes(effectiveExt)
      const textLikeExts = ['.csv', '.tsv', '.txt', '.md', '.markdown', '.json', '.html', '.htm']
      const extractTextFile = async (pageError?: unknown): Promise<void> => {
        const pageDetail = pageError ? importErrorMessage(pageError).replace(/[。.\s]+$/, '') : ''
        try {
          const extracted = await textFromBuffer(safeName, rawMime, buffer)
          const text = String(extracted.text ?? '')
          const meaningful = text.replace(/第\s*\d+\s*页/g, '').trim()
          if (!meaningful) throw new LearnError('EMPTY_TEXT', '未从文件中提取到可用文字，可能是扫描件、图片或特殊版式。')
          sourceText = text
          const modeWarning = pageDetail
            ? `页面渲染不可用（${pageDetail}），已改用文本提取模式：公式、版式、图片、表格和扫描内容可能无法还原。`
            : '已使用文本提取模式：公式、版式、图片、表格和扫描内容可能无法还原。'
          warnings = [...warnings, ...extracted.warnings, modeWarning]
          pageMode = false
          pageFiles = []
        } catch (error:any) {
          if (error instanceof LearnError && error.code === 'PDF_TOO_LONG') throw error
          if (sourceMode === 'text') {
            if (error instanceof LearnError && error.code === 'EMPTY_TEXT') throw error
            const passthrough = error instanceof LearnError && ['PDF_PARSE_FAILED', 'DOCX_PARSE_FAILED', 'XLSX_PARSE_FAILED', 'PDF_TOO_LONG'].includes(error.code)
            throw new LearnError(passthrough ? error.code : 'IMPORT_TEXT_FALLBACK_FAILED', `文本提取失败：${importErrorMessage(error)}`)
          }
          const pageMessage = pageDetail ? `页面渲染不可用（${pageDetail}）；` : ''
          if (error instanceof LearnError && error.code === 'EMPTY_TEXT') {
            throw new LearnError('EMPTY_TEXT', `${pageMessage}文本提取也未获得可用文字，可能是扫描件或格式不支持。`)
          }
          throw new LearnError('IMPORT_TEXT_FALLBACK_FAILED', `${pageMessage}文本提取也失败：${importErrorMessage(error)}`)
        }
      }
      if (pdfLike || officeLike) {
        const kind = pdfLike ? 'PDF' : 'Word/Excel'
        if (sourceMode === 'text') {
          await extractTextFile()
        } else {
          try {
            pageFiles = pdfLike
              ? await this.importRenderer.renderPdfPages(originalFile, pagesDir, 2, this.ctx)
              : await this.importRenderer.renderOfficePages(originalFile, pagesDir, this.ctx)
            pageMode = true
          } catch (error:any) {
            if (error instanceof LearnError && error.code === 'PDF_TOO_LONG') throw error
            if (sourceMode === 'page') {
              if (error instanceof LearnError && error.code === 'AI_RENDER_FAILED') throw error
              const code = error instanceof LearnError ? error.code : 'AI_RENDER_FAILED'
              const detail = importErrorMessage(error).replace(/[。.\s]+$/, '')
              const hint = code === 'AI_RENDER_UNAVAILABLE' || !(error instanceof LearnError) ? '。请改用“文本提取模式”' : ''
              throw new LearnError(code, `当前宿主无法将 ${kind} 渲染为页面：${detail}${hint}。`)
            }
            await extractTextFile(error)
          }
        }
      } else if (imageLike) {
        if (sourceMode === 'text') {
          throw new LearnError('IMAGE_IMPORT_UNSUPPORTED', '图片文件没有可提取文本，不能使用文本提取模式；请改用页面模式或导入 PDF/Word/文本。')
        }
        pageMode = true
        const imageMimeByExt: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }
        const directMime = imageMimeByExt[effectiveExt] || ''
        if (directMime) pageFiles = [originalFile]
        else {
          const converted = path.join(pagesDir, 'page-0001.png')
          pageFiles = [await this.importRenderer.convertImageToPng(originalFile, converted)]
        }
      } else if (textLikeExts.includes(effectiveExt) || rawMime.startsWith('text/')) {
        // Container is already plain text: hand the original text to AI untouched (no CSV/Markdown parsing).
        sourceText = effectiveExt === '.html' || effectiveExt === '.htm'
          ? (await textFromBuffer(safeName, rawMime, buffer)).text
          : decodeTextBuffer(buffer).text
        if (!sourceText.trim()) throw new LearnError('EMPTY_TEXT', '没有可解析的文本内容。')
        sourceHash = this.importSourceHash(sourceText)
      } else {
        throw new LearnError('UNSUPPORTED_FILE', '暂不支持这种文件。支持 PDF、图片、DOCX、XLSX、CSV、Markdown、TXT、JSON。')
      }
      } catch (error) {
        // The import job has not been created yet; do not leave an orphan upload/pages tree behind.
        try { fs.rmSync(uploadDir, { recursive: true, force: true }) } catch { /* ignore cleanup failure */ }
        throw error
      }
    } else {
      const src = await resolveInputText({ text: p.text, url: p.url, fileName: p.fileName, mime: rawMime })
      sourceName = src.name
      sourceKind = src.kind
      sourceText = src.text
      warnings = [...src.warnings]
      sourceHash = this.importSourceHash(sourceText)
    }
    if (!pageMode) {
      sourceText = sourceText.replace(/\r\n?/g, '\n')
      sourceHash = this.importSourceHash(sourceText)
    }
    const title = String(p.title ?? '').trim() || sourceName || '导入资料'
    let chunks: Array<{ index: number; start: number; end: number; textHash: string; kind?: string; attachments?: string[] }>
    if (pageMode) {
      chunks = []
      const windowSize = 1
      for (let i = 0; i < pageFiles.length; i += windowSize) {
        const attachments = pageFiles.slice(i, i + windowSize)
        const hashes = attachments.map(f => createHash('sha1').update(fs.readFileSync(f)).digest('hex'))
        chunks.push({
          index: chunks.length, start: 0, end: 0, kind: 'pages', attachments,
          textHash: createHash('sha1').update(`import-pages-v2\n${hashes.join('\n')}`).digest('hex'),
        })
      }
      if (chunks.length === 0) throw new LearnError('EMPTY_FILE', '没有可交给 AI 的页面。')
    } else {
      chunks = chunkSourceText(sourceText).map(c => ({
        ...c, kind: 'text', textHash: createHash('sha1').update('import-text-v2\n' + c.text).digest('hex'),
      }))
    }
    const qualityMode: 'quality' | 'quick' = p.qualityMode === 'quick' ? 'quick' : 'quality'
    const docPlan = {
      title, kind: sourceKind, tags, chunkCount: chunks.length, charCount: pageMode ? 0 : sourceText.length,
      inputMode: pageMode ? 'pages' as const : 'text' as const, pageCount: pageMode ? pageFiles.length : undefined,
      qualityMode,
    }
    const waiting = pageMode ? `等待 AI 按题目优先模式提取 ${pageFiles.length} 页…` : '等待 AI 按题目优先模式提取题目…'
    const initialProposal: ImportPreview = {
      batchId, spaceId, sourceName, sourceKind, summary: waiting,
      textPreview: pageMode ? waiting : sourceText.replace(/\r/g, '').slice(0, 1800),
      questions: [], nodes: [], edges: [], warnings,
      parsedAt: nowIso(), engine: 'pending', coverage: { totalChunks: chunks.length, analyzedChunks: 0, failedChunks: [] }, documentPlan: docPlan,
    }
    this.store.createImportJob({
      batchId, spaceId, sourceName, sourceKind, textPreview: initialProposal.textPreview,
      sourceText: pageMode ? '' : sourceText, sourceHash, documentPlan: docPlan, chunks,
      initialProposal, summary: initialProposal.summary, inputMode: pageMode ? 'pages' : 'text', originalFile,
    })
    if (importUploadId) {
      try { this.importUploadStore.remove(importUploadId) } catch { /* stale cleanup will retry */ }
    }
    const created = this.store.getImportBatch(spaceId, batchId)
    const budgetLimit = Math.max(3, chunks.length * 3)
    this.store.updateImportJob(spaceId, batchId, {
      stage: 'analyzing',
      progress: {
        ...(created.progress ?? { totalChunks: chunks.length, analyzedChunks: 0, failedChunks: [] }),
        totalChunks: chunks.length, analyzedChunks: 0, failedChunks: [], blockedChunks: [],
        budgetLimit, callsUsed: 0, retryCount: 0, budgetBlocked: false, chunkFailures: [],
        stage: 'analyzing', message: waiting,
      },
    })
    this.ensureImportJobRunning(spaceId, batchId)
    return this.getImportJob(spaceId, batchId)
  }

  private getImportPreviewIfReady(spaceId: string, batchId: string): ImportPreview | undefined {
    try { return this.store.getImportPreview(spaceId, batchId) } catch { return undefined }
  }

  private getImportJob(spaceId: string, jobId: string): ImportJobState {
    const job = this.importJobView(spaceId, this.store.getImportBatch(spaceId, jobId))
    const state: ImportJobState = { job }
    if (['preview_ready', 'preview', 'committed', 'undone', 'failed', 'partial', 'blocked', 'paused', 'cancelled'].includes(job.status)) {
      const preview = this.getImportPreviewIfReady(spaceId, jobId)
      if (preview) state.preview = preview
    }
    return state
  }

  private ensureImportJobRunning(spaceId: string, jobId: string): void {
    if (this.importJobHandles.has(jobId)) return
    const handle = { pauseRequested: false, cancelRequested: false, promise: Promise.resolve() }
    this.importJobHandles.set(jobId, handle)
    handle.promise = this.runImportJob(spaceId, jobId, handle).catch(async (error: any) => {
      try {
        const current = this.store.getImportBatch(spaceId, jobId)
        const rows = this.store.listImportChunks(jobId)
        const done = rows.filter(c => c.status === 'done').length
        const status: ImportJobState['job']['status'] = done > 0 ? 'partial' : rows.some(c => c.status === 'blocked') ? 'blocked' : 'failed'
        this.store.updateImportJob(spaceId, jobId, {
          status, stage: status, paused: false, error: importErrorMessage(error),
          progress: this.importProgressSnapshot(jobId, current, {
            stage: status === 'partial' ? 'partial' : status === 'blocked' ? 'blocked' : 'analyzing',
            message: status === 'partial' ? '导入任务异常终止，已完成块已保留，可重试未完成块。' : '导入任务失败',
            budgetBlocked: false,
          }),
        })
      } catch { /* ignore */ }
    }).finally(() => { this.importJobHandles.delete(jobId) })
  }

  private resumeOrphanImportJobs(spaceId: string): void {
    const rows = this.store.db.prepare(
      "SELECT id FROM import_batches WHERE space_id=? AND paused=0 AND status IN ('queued','analyzing','answering') ORDER BY created_at DESC, id DESC",
    ).all(spaceId) as Array<{ id: string }>
    if (rows.length === 0) return
    const [latest, ...older] = rows
    for (const row of older) {
      const id = String(row.id)
      try {
        const job = this.store.getImportBatch(spaceId, id)
        this.store.updateImportJob(spaceId, id, {
          status: 'paused', stage: 'paused', paused: true, error: null,
          progress: this.importProgressSnapshot(id, job, {
            message: '检测到多个未完成任务竞争额度；此旧任务已暂停，请手动继续。',
          }),
        })
      } catch { /* pause bookkeeping is best-effort; keep the newest orphan resumable */ }
    }
    this.ensureImportJobRunning(spaceId, String(latest!.id))
  }

  private recoverInterruptedImportEnrichments(spaces: Space[]): void {
    for (const space of spaces) {
      const rows = this.store.db.prepare(
        "SELECT id FROM import_batches WHERE space_id=? AND status='committed'",
      ).all(space.id) as Array<{ id: string }>
      for (const row of rows) {
        const batchId = String(row.id)
        if (this.importEnrichmentHandles.has(batchId)) continue
        let batch: ImportBatch
        try { batch = this.store.getImportBatch(space.id, batchId) } catch { continue }
        const enrichment = batch.enrichment
        if (!enrichment || (enrichment.state !== 'queued' && enrichment.state !== 'running')) continue
        const progressed = (enrichment.classification?.updated ?? 0) + (enrichment.answers?.filled ?? 0)
          + (enrichment.answers?.conflicts ?? 0) + (enrichment.similar?.created ?? 0) > 0
        const now = nowIso()
        try {
          this.store.setImportEnrichment(space.id, batchId, {
            ...enrichment,
            state: progressed ? 'partial' : 'failed',
            updatedAt: now,
            finishedAt: now,
            retryable: true,
            message: '服务重启，AI 补全已中断，可重新开始',
            error: enrichment.error || '服务重启，AI 补全已中断。',
          })
        } catch { /* batch may have been removed; ignore recovery failure */ }
      }
    }
  }

  private async waitForImportJob(spaceId: string, jobId: string): Promise<void> {
    const handle = this.importJobHandles.get(jobId)
    if (handle) await handle.promise
    for (let i = 0; i < 1200; i++) {
      const job = this.store.getImportBatch(spaceId, jobId)
      if (!['queued', 'analyzing', 'answering'].includes(job.status)) return
      if (!this.importJobHandles.has(jobId) && i > 5) return
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }

  private async previewImport(spaceId: string, p: any): Promise<ImportPreview> {
    // Synchronous compatibility wrapper: returns the persisted preview for both complete and partial outcomes.
    const started = await this.startImportJob(spaceId, p)
    await this.waitForImportJob(spaceId, started.job.id)
    const job = this.store.getImportBatch(spaceId, started.job.id)
    const preview = this.getImportPreviewIfReady(spaceId, job.id)
    if (preview) {
      if (job.status === 'cancelled' && (job.progress?.analyzedChunks ?? preview.coverage?.analyzedChunks ?? 0) === 0) {
        throw new LearnError('IMPORT_FAILED', job.error || '导入已取消，尚未产生可查看结果。', { jobId: job.id })
      }
      return preview
    }
    if (job.status === 'failed' || job.status === 'blocked' || job.status === 'cancelled') {
      throw new LearnError('IMPORT_FAILED', job.error || '导入解析失败，请重试。', { jobId: job.id })
    }
    return this.store.getImportPreview(spaceId, job.id)
  }

  private async controlImportJob(spaceId: string, jobId: string, action: string): Promise<ImportJobState> {
    const job = this.store.getImportBatch(spaceId, jobId)
    if (action === 'pause') {
      if (['preview_ready', 'preview', 'partial', 'blocked', 'failed', 'cancelled', 'paused', 'committed', 'undone'].includes(job.status)) {
        return this.getImportJob(spaceId, jobId)
      }
      const handle = this.importJobHandles.get(jobId)
      if (handle) {
        handle.pauseRequested = true
        this.store.updateImportJob(spaceId, jobId, { paused: true })
      } else {
        this.store.updateImportJob(spaceId, jobId, {
          status: 'paused', stage: 'paused', paused: true, error: null,
          progress: this.importProgressSnapshot(jobId, job, { message: '已暂停，可继续。' }),
        })
      }
    } else if (action === 'resume') {
      if (['committed', 'undone', 'preview', 'preview_ready', 'partial', 'failed', 'cancelled'].includes(job.status)) {
        return this.getImportJob(spaceId, jobId)
      }
      const handle = this.importJobHandles.get(jobId)
      const resumeRows = this.store.listImportChunks(jobId)
      if (!handle && resumeRows.length > 0 && resumeRows.every(c => c.status === 'done')) {
        this.store.updateImportJob(spaceId, jobId, {
          status: 'preview_ready', stage: 'ready', paused: false, error: null,
          progress: this.importProgressSnapshot(jobId, job, {
            budgetBlocked: false, stage: 'ready', message: '题目优先模式已完成，可预览确认。',
          }),
        })
        return this.getImportJob(spaceId, jobId)
      }
      if (handle) handle.pauseRequested = false
      if (job.status === 'blocked') this.store.resetFailedImportChunks(jobId)
      const fresh = this.store.getImportBatch(spaceId, jobId)
      this.store.updateImportJob(spaceId, jobId, {
        paused: false, error: null, status: 'analyzing', stage: 'analyzing',
        progress: this.importProgressSnapshot(jobId, fresh, {
          budgetBlocked: false, stage: 'analyzing', message: '继续题目优先提取未完成分块…',
        }),
      })
      this.ensureImportJobRunning(spaceId, jobId)
    } else if (action === 'retry') {
      let current = job
      const staleHandle = this.importJobHandles.get(jobId)
      if (staleHandle && !['queued', 'analyzing', 'answering'].includes(job.status)) {
        try { await staleHandle.promise } catch { /* the run already persisted its terminal state */ }
        current = this.store.getImportBatch(spaceId, jobId)
      }
      const blocker = this.importRetryBlocker(spaceId, current)
      if (blocker) throw new LearnError(blocker.code, blocker.message, { jobId })
      this.store.resetFailedImportChunks(jobId)
      const fresh = this.store.getImportBatch(spaceId, jobId)
      this.store.updateImportJob(spaceId, jobId, {
        status: 'analyzing', stage: 'analyzing', paused: false, error: null,
        progress: this.importProgressSnapshot(jobId, fresh, {
          stage: 'analyzing', message: '题目优先重试：仅重跑未完成块，本轮提高输出上限。',
          budgetBlocked: false, retryCount: (Number(current.progress?.retryCount) || 0) + 1,
        }),
      })
      this.ensureImportJobRunning(spaceId, jobId)
    } else if (action === 'cancel') {
      if (['committed', 'undone', 'cancelled', 'preview_ready', 'preview', 'partial', 'blocked', 'failed'].includes(job.status)) {
        return this.getImportJob(spaceId, jobId)
      }
      const handle = this.importJobHandles.get(jobId)
      if (handle) {
        handle.cancelRequested = true
      } else if (['queued', 'analyzing', 'answering', 'paused'].includes(job.status)) {
        const rows = this.store.listImportChunks(jobId)
        const done = rows.filter(c => c.status === 'done').length
        this.store.updateImportJob(spaceId, jobId, {
          status: 'cancelled', stage: 'cancelled', paused: false,
          error: done > 0 ? `导入已取消；已完成 ${done}/${rows.length} 块并保留，可打开预览显式确认部分导入。` : '导入已取消',
          progress: this.importProgressSnapshot(jobId, job, { message: '已取消，已完成结果已保留。' }),
        })
      }
    } else {
      throw new LearnError('BAD_REQUEST', '未知的导入控制操作。')
    }
    return this.getImportJob(spaceId, jobId)
  }

  private normalizeAnswerLabel(value: unknown): string {
    return String(value ?? '').trim().toLowerCase()
      .replace(/[第题\s.．、,:：()（）\[\]【】]/g, '')
      .replace(/^0+(?=\d)/, '')
  }

  private normalizeAnswerSection(value: unknown): string {
    return String(value ?? '').trim().toLowerCase().replace(/\s+/g, '')
      .replace(/^[一二三四五六七八九十]+[、.．:：)）]?/, '')
      .replace(/[（(].*?[)）]/g, '')
  }

  private answerTypeCompatible(typeHint: unknown, target: QuestionType | undefined): boolean {
    const hint = String(typeHint ?? '').trim().toLowerCase()
    if (!hint || !target) return true
    const known = ['single', 'multiple', 'true_false', 'fill', 'numeric', 'short', 'calculation', 'essay']
    if (!known.includes(hint)) return true
    return hint === target
  }

  private applyMatchedAnswer(
    q: ImportProposalQuestion, rawAnswer: any, answerText: string | undefined, explanation: string | undefined,
    opts: { source: 'material_matched' | 'knowledge_matched'; confidence: number; evidence?: string; ref: Record<string, unknown>; reasoning?: string },
  ): boolean {
    const normalizer = (this.ai as any).normalizeMatchedAnswer
    if (typeof normalizer !== 'function' || !q.type) return false
    const normalized: QuestionInput | null = normalizer.call(this.ai, {
      content: q.content, type: q.type, options: q.options ?? [], answer: rawAnswer, answerText: answerText ?? '',
      explanation: explanation ?? '', subject: q.subject ?? '',
    })
    if (!normalized) return false
    const confidence = Math.round(Math.max(0, Math.min(1, opts.confidence)) * 100) / 100
    q.answer = normalized.answer
    q.answerText = normalized.answerText || answerText || ''
    q.explanation = q.explanation?.trim() ? q.explanation : (normalized.explanation || explanation || '')
    const subjective = SUBJECTIVE_QUESTION_TYPES.includes(q.type as QuestionType)
    q.status = subjective ? 'needs_review' : 'active'
    q.answerSource = opts.source
    q.answerStatus = 'ready'
    q.answerConfidence = confidence
    q.answerVerifiedAt = nowIso()
    q.answerReasoning = opts.reasoning || explanation || (opts.source === 'material_matched' ? '答案来自文件答案区' : '答案来自知识库同题匹配')
    q.answerEvidence = opts.evidence ? String(opts.evidence).slice(0, 300) : undefined
    q.answerRef = JSON.stringify({ ...opts.ref, confidence })
    q.warning = subjective
      ? (opts.source === 'material_matched' ? '答案来自文件答案区匹配；主观题仍建议人工复核。' : '答案来自知识库同题资料匹配；主观题仍建议人工复核。')
      : undefined
    delete q.answerDraft
    return true
  }

  /**
   * Match missing source questions against answer-key entries extracted from the same file.
   * Deterministic label/section matching runs first; leftover ambiguous cases are closed by a
   * strict model selection (which can only pick an existing key, never generate an answer).
   */
  private async matchFileAnswerKeys(input: {
    spaceId: string; sourceName: string; questions: ImportProposalQuestion[]; answerKeys: ImportAnswerKey[]
    shouldStop?: () => boolean; checkpoint?: () => void | Promise<void>
  }): Promise<{ matched: number; warnings: string[]; stopped: boolean }> {
    const warnings: string[] = []
    let matched = 0
    const keys = input.answerKeys.filter(k => (k.answerText && k.answerText.trim()) || k.answer !== undefined && k.answer !== null && k.answer !== '')
    const usedKeys = new Set<number>()
    const entries = keys.map((key, index) => ({ key, index }))
    if (entries.length === 0) return { matched, warnings, stopped: false }
    // 1) deterministic: explicit number + compatible section + compatible type + unique key
    for (const q of input.questions) {
      if (q.answerSource !== 'missing') continue
      const label = this.normalizeAnswerLabel(q.sourceNumber)
      if (!label) continue
      const qSection = this.normalizeAnswerSection(q.sourceSection)
      const candidates = entries.filter(({ key, index }) => {
        if (usedKeys.has(index) || !this.answerTypeCompatible(key.typeHint, q.type as QuestionType)) return false
        if (this.normalizeAnswerLabel(key.label) !== label) return false
        const kSection = this.normalizeAnswerSection(key.section)
        if (qSection && kSection && qSection !== kSection && !qSection.includes(kSection) && !kSection.includes(qSection)) return false
        return true
      })
      if (candidates.length !== 1) continue
      const { key, index } = candidates[0]!
      if (this.applyMatchedAnswer(q, key.answer, key.answerText, key.explanation, {
        source: 'material_matched', confidence: 0.98, evidence: key.evidence,
        ref: { matchedFrom: 'file_answer_key', keyId: key.key, keyLabel: key.label, keySection: key.section, sourceChunkIndex: key.sourceChunkIndex, sourcePage: key.sourcePage, matchedBy: 'deterministic' },
        reasoning: '按题号/章节唯一匹配文件答案区',
      })) { matched += 1; usedKeys.add(index) }
    }
    if (input.checkpoint) await input.checkpoint()
    if (input.shouldStop?.()) return { matched, warnings, stopped: true }
    // 2) model verification for leftovers (select an existing key only)
    const ask = (this.ai as any).matchAnswerKeys
    if (typeof ask !== 'function') return { matched, warnings, stopped: false }
    const remaining = input.questions.filter(q => q.answerSource === 'missing' && !isExplicitlyTruncatedQuestion(q.content))
    const availableEntries = entries.filter(({ index }) => !usedKeys.has(index))
    if (remaining.length === 0 || availableEntries.length === 0) return { matched, warnings, stopped: false }
    for (let offset = 0; offset < remaining.length; offset += 30) {
      if (input.shouldStop?.()) return { matched, warnings, stopped: true }
      const batch = remaining.slice(offset, offset + 30).filter(q => q.answerSource === 'missing')
      if (batch.length === 0) continue
      const currentEntries = entries.filter(({ index }) => !usedKeys.has(index))
      if (currentEntries.length === 0) break
      const availableKeys = currentEntries.map(({ key }) => key)
      const items = batch.map(q => ({
        id: q.key, content: q.content, type: q.type as QuestionType,
        options: (q.options ?? []).map(o => ({ key: o.key, text: o.text })), subject: q.subject || undefined,
      }))
      let matches: any[] = []
      try {
        const result = await ask.call(this.ai, { spaceId: input.spaceId, sourceName: input.sourceName, questions: items, keys: availableKeys })
        matches = Array.isArray(result?.data) ? result.data : []
      } catch (error: any) {
        warnings.push(`文件答案区语义匹配未完成：${String(error?.message ?? error).slice(0, 180)}`)
        break
      }
      const counts = new Map<number, number>()
      for (const m of matches) if (m.keyIndex >= 0 && m.keyIndex < availableKeys.length) counts.set(m.keyIndex, (counts.get(m.keyIndex) ?? 0) + 1)
      const accepted = matches
        .filter(m => m.keyIndex >= 0 && m.keyIndex < availableKeys.length && m.confidence >= 0.8 && counts.get(m.keyIndex) === 1)
        .sort((a, b) => b.confidence - a.confidence)
      const usedInBatch = new Set<number>()
      for (const m of accepted) {
        if (usedInBatch.has(m.keyIndex)) continue
        const q = batch.find(x => x.key === m.questionId)
        if (!q || q.answerSource !== 'missing') continue
        const keyEntry = currentEntries[m.keyIndex]!
        const key = keyEntry.key
        if (!this.answerTypeCompatible(key.typeHint, q.type as QuestionType)) continue
        if (this.applyMatchedAnswer(q, key.answer, key.answerText, key.explanation, {
          source: 'material_matched', confidence: m.confidence, evidence: key.evidence,
          ref: { matchedFrom: 'file_answer_key', keyId: key.key, keyLabel: key.label, keySection: key.section, sourceChunkIndex: key.sourceChunkIndex, sourcePage: key.sourcePage, matchedBy: 'model' },
          reasoning: m.reason || '模型复核为同一题的答案区条目',
        })) { matched += 1; usedInBatch.add(m.keyIndex); usedKeys.add(keyEntry.index) }
      }
      if (input.checkpoint) await input.checkpoint()
    }
    return { matched, warnings, stopped: Boolean(input.shouldStop?.()) }
  }

  private knowledgeTokens(text: string): string[] {
    const s = String(text ?? '').toLowerCase().replace(/\s+/g, ' ')
    const out = new Set<string>()
    for (const run of s.match(/[\u4e00-\u9fff]+/g) ?? []) {
      if (run.length === 1) continue
      for (let i = 0; i < run.length - 1; i++) out.add(run.slice(i, i + 2))
    }
    for (const w of s.match(/[a-z][a-z0-9]{1,}|[0-9]+(?:\.[0-9]+)?/g) ?? []) out.add(w)
    return [...out].slice(0, 140)
  }

  /**
   * For still-missing questions, retrieve same-space knowledge chunks (same-tag docs preferred),
   * then let a strict model judge whether an exact same-question answer is present. Matched
   * answers are cited; uncertain/conflicting candidates are left for the AI double-solve stage.
   */
  private async matchKnowledgeBaseAnswers(input: {
    spaceId: string; questions: ImportProposalQuestion[]; preferredTags: string[]; excludeBatchId: string
    shouldStop?: () => boolean; checkpoint?: () => void | Promise<void>
  }): Promise<{ matched: number; warnings: string[]; stopped: boolean }> {
    const warnings: string[] = []
    let matched = 0
    const ask = (this.ai as any).matchKnowledgeAnswers
    if (typeof ask !== 'function') return { matched, warnings, stopped: false }
    const missing = input.questions.filter(q => q.answerSource === 'missing' && !isExplicitlyTruncatedQuestion(q.content))
    if (missing.length === 0) return { matched, warnings, stopped: false }
    const corpus = this.store.knowledgeChunks(input.spaceId, '').flatMap(({ doc, chunks }) => chunks.map(c => ({
      docId: doc.id, docTitle: doc.title, ordinal: c.ordinal,
      text: `${c.heading ? `${c.heading}\n` : ''}${c.text}`,
      tokens: new Set(this.knowledgeTokens(`${doc.title}\n${c.heading ?? ''}\n${c.text}`)),
      scoreBoost: input.preferredTags.some(t => doc.tags.includes(t)) ? 1.25 : 1,
      exclude: doc.importBatchId === input.excludeBatchId,
    })))
    const usable = corpus.filter(c => !c.exclude)
    if (usable.length === 0) return { matched, warnings, stopped: false }
    for (let offset = 0; offset < missing.length; offset += 6) {
      if (input.shouldStop?.()) return { matched, warnings, stopped: true }
      const batch = missing.slice(offset, offset + 6)
      const items: Array<{ id: string; question: any; candidates: any[] }> = []
      const candidateMap = new Map<string, any[]>()
      for (const q of batch) {
        if (q.answerSource !== 'missing') continue
        const qTokens = this.knowledgeTokens(`${q.content}\n${(q.options ?? []).map(o => o.text).join('\n')}\n${q.subject ?? ''}`)
        if (qTokens.length === 0) continue
        const scored = usable.map(c => {
          let overlap = 0
          for (const t of qTokens) if (c.tokens.has(t)) overlap += t.length >= 3 ? 2 : 1
          return { ...c, score: overlap * c.scoreBoost }
        }).filter(c => c.score > 0).sort((a, b) => b.score - a.score).slice(0, 5)
        if (scored.length === 0) continue
        const candidates = scored.map(c => ({ docId: c.docId, docTitle: c.docTitle, ordinal: c.ordinal, text: c.text, score: Math.round(c.score * 100) / 100 }))
        candidateMap.set(q.key, candidates)
        items.push({
          id: q.key,
          question: { id: q.key, content: q.content, type: q.type as QuestionType, options: (q.options ?? []).map(o => ({ key: o.key, text: o.text })), subject: q.subject || undefined },
          candidates,
        })
      }
      if (items.length === 0) continue
      let matches: any[] = []
      try {
        const result = await ask.call(this.ai, { spaceId: input.spaceId, items })
        matches = Array.isArray(result?.data) ? result.data : []
      } catch (error: any) {
        warnings.push(`知识库答案匹配未完成：${String(error?.message ?? error).slice(0, 180)}`)
        break
      }
      for (const m of matches) {
        if (!m.found || m.confidence < 0.85) continue
        const q = batch.find(x => x.key === m.id)
        if (!q || q.answerSource !== 'missing') continue
        const candidates = candidateMap.get(q.key) ?? []
        const candidate = Number.isInteger(m.candidateIndex) ? candidates[m.candidateIndex] : undefined
        if (!candidate) continue
        if (this.applyMatchedAnswer(q, m.answer, m.answerText, m.explanation, {
          source: 'knowledge_matched', confidence: m.confidence, evidence: m.evidence,
          ref: {
            matchedFrom: 'knowledge_base', knowledgeDocId: candidate.docId, knowledgeDocTitle: candidate.docTitle,
            knowledgeOrdinal: candidate.ordinal, candidateIndex: m.candidateIndex, recallScore: candidate.score,
          },
          reasoning: m.reason || '知识库同题答案匹配',
        })) matched += 1
      }
      if (input.checkpoint) await input.checkpoint()
    }
    return { matched, warnings, stopped: Boolean(input.shouldStop?.()) }
  }

  private async runImportJob(spaceId: string, batchId: string, handle: { pauseRequested: boolean; cancelRequested: boolean }): Promise<void> {
    const job = this.store.getImportBatch(spaceId, batchId)
    if (!['queued', 'analyzing', 'answering'].includes(job.status)) return
    if (job.paused) return
    const row = this.store.db.prepare('SELECT source_text, source_name, source_kind, document_plan, input_mode, original_file FROM import_batches WHERE id=? AND space_id=?').get(batchId, spaceId) as any
    const pageMode = row?.input_mode === 'pages' || job.inputMode === 'pages'
    const sourceText = String(row?.source_text ?? '')
    const initialPreview = this.store.getImportPreview(spaceId, batchId)
    const plan = initialPreview.documentPlan ?? { title: job.sourceName, kind: job.sourceKind as any, tags: [], chunkCount: 0, qualityMode: 'quality' as const }
    const scopeTags = normalizeTags(Array.isArray(plan.tags) ? plan.tags : [])
    const chunkRows0 = this.store.listImportChunks(batchId)
    const totalChunks = chunkRows0.length
    const textByChunk = new Map(chunkRows0.map(c => [c.index, sourceText.slice(c.start, c.end)]))
    const retryCount = Number(job.progress?.retryCount ?? 0) || 0
    const maxTokens = retryCount <= 0 ? 16000 : retryCount === 1 ? 24000 : 32000
    let callsObserved = Math.max(this.store.countAiJobsByBatch(batchId), Number(job.progress?.callsUsed) || 0)
    const currentCallsUsed = (): number => Math.max(this.store.countAiJobsByBatch(batchId), callsObserved)

    const summaryForRows = (rows: ReturnType<LearnStore['listImportChunks']>, questionCount: number): string => {
      const done = rows.filter(c => c.status === 'done').length
      const scope = rows.length > 0 && done === rows.length ? `已完成 ${done}/${rows.length} 块` : `仅完成 ${done}/${rows.length} 块`
      const extracted = questionCount > 0 ? `提取到 ${questionCount} 道题` : '未提取到题目（0 题，已保留无题说明/内容索引）'
      return `题目优先模式：${scope}，${extracted}。关键路径只提取题目与资料已有答案；未执行全文转写、知识点/关系抽取、答案区/知识库匹配或双解补答。`
    }
    const deriveOutcome = (rows: ReturnType<LearnStore['listImportChunks']>): ImportBatch['status'] => {
      const done = rows.filter(c => c.status === 'done').length
      if (rows.length > 0 && done === rows.length) return 'preview_ready'
      if (done > 0) return 'partial'
      if (rows.some(c => c.status === 'blocked')) return 'blocked'
      return 'failed'
    }
    const saveSnapshot = (
      rows: ReturnType<LearnStore['listImportChunks']>, status: ImportBatch['status'], stage: string,
      error: string | null, message: string,
    ): ImportPreview => {
      const done: Array<{ index: number; data: any }> = []
      for (const c of rows) {
        if (c.status !== 'done' || !c.analysis) continue
        try { done.push({ index: c.index, data: JSON.parse(c.analysis) }) } catch { /* ignore corrupt cache row */ }
      }
      const failed = rows.filter(c => c.status === 'failed').map(c => c.index)
      const blocked = rows.filter(c => c.status === 'blocked').map(c => c.index)
      const pending = rows.filter(c => !['done', 'failed', 'blocked'].includes(c.status)).length
      const merged = this.mergeImportChunkAnalyses({
        spaceId, sourceName: row.source_name, sourceKind: row.source_kind, pageMode, totalChunks: rows.length, done, failed, blocked,
      })
      if (scopeTags.length > 0) {
        for (const q of merged.questions) q.tags = [...new Set([...normalizeTags(Array.isArray(q.tags) ? q.tags : []), ...scopeTags])]
        for (const n of merged.nodes) n.tags = [...new Set([...normalizeTags(Array.isArray(n.tags) ? n.tags : []), ...scopeTags])]
      }
      const transcript = merged.transcript.trim()
      const indexText = !transcript && done.length > 0 ? buildQuestionIndexTranscript(merged.questions, done, pageMode) : ''
      const baselineWarnings = (initialPreview.warnings ?? []).filter(warning => !isTransientImportWarning(warning))
      const warnings = [...new Set([...baselineWarnings, ...merged.warnings])]
      if (done.length < rows.length) {
        warnings.push(`题目优先模式仅完成 ${done.length}/${rows.length} 块（失败 ${failed.length}、未完成 ${blocked.length}、待处理 ${pending}）；已完成结果已保留，可重试未完成块。`)
      }
      if (done.length > 0 && merged.questions.length === 0) {
        warnings.push(`已完成 ${done.length}/${rows.length} 块的题目优先分析，但提取到 0 道题${transcript ? '' : '；将保存逐块无题说明索引（非全文转写）'}，不代表资料没有内容。`)
      }
      warnings.push(plan.qualityMode === 'quick'
        ? '当前为题目优先关键路径：未自动执行全文转写、文档分类、知识点/关系抽取、AI 答案区/知识库匹配或双解补答；需要时请另行处理。'
        : '当前为题目优先关键路径：未自动执行全文转写、文档分类、知识点/关系抽取、AI 答案区/知识库匹配；质量后检将核对原始文档并执行答案契约（文本模式补做缺答双解）。')
      if (plan.qualityMode === 'quick') {
        warnings.push('快速模式：跳过原始文档核对与双解补答，仍执行题型/答案一致性校验。')
      }
      if (!transcript && indexText) warnings.push('未生成全文转写；知识库正文将保存由题目、答案与无题说明拼成的索引文本（非完整原文）。')
      if (!transcript && !indexText) warnings.push('未生成全文转写或题目；资料原文/页面图片已保留，可稍后重试。')
      const summary = summaryForRows(rows, merged.questions.length)
      const preview: ImportPreview = {
        ...merged,
        summary,
        transcript: transcript || indexText,
        batchId, spaceId, sourceName: job.sourceName, sourceKind: job.sourceKind as any, parsedAt: nowIso(),
        textPreview: String(transcript || indexText || initialPreview.textPreview || '').slice(0, 1800),
        warnings: [...new Set(warnings)],
        engine: done.length > 0 ? 'ai' : 'pending',
        coverage: { totalChunks: rows.length, analyzedChunks: done.length, failedChunks: failed },
        documentPlan: {
          ...plan, docType: job.docType, outline: job.outline, inputMode: pageMode ? 'pages' : 'text',
          pageCount: pageMode ? rows.reduce((n, c) => n + (c.attachments?.length ?? 0), 0) : undefined,
        },
      }
      const prior = this.getImportPreviewIfReady(spaceId, batchId)
      if (prior) this.preserveAnsweredImportQuestions(prior, preview)
      const progressStage: ImportJobProgress['stage'] = status === 'preview_ready' ? 'ready' : status === 'partial' ? 'partial' : status === 'blocked' ? 'blocked' : 'analyzing'
      this.store.updateImportJob(spaceId, batchId, {
        status, stage, paused: status === 'paused', error, proposal: preview, summary,
        progress: this.importProgressSnapshot(batchId, job, { stage: progressStage, message, budgetBlocked: false, callsUsed: currentCallsUsed() }),
      })
      return preview
    }
    const saveProgress = (message: string): void => {
      this.store.updateImportJob(spaceId, batchId, {
        progress: this.importProgressSnapshot(batchId, job, { stage: 'analyzing', message, budgetBlocked: false, callsUsed: currentCallsUsed() }),
      })
    }
    const stopCheck = (): boolean => {
      if (handle.cancelRequested) {
        const rows = this.store.listImportChunks(batchId)
        const done = rows.filter(c => c.status === 'done').length
        saveSnapshot(rows, 'cancelled', 'cancelled',
          done > 0 ? `导入已取消；已完成 ${done}/${rows.length} 块并保留，可打开预览显式确认部分导入。` : '导入已取消',
          `已取消，已完成 ${done}/${rows.length} 块，结果已保留。`)
        return true
      }
      if (handle.pauseRequested) {
        const rows = this.store.listImportChunks(batchId)
        const done = rows.filter(c => c.status === 'done').length
        saveSnapshot(rows, 'paused', 'paused', null, `已暂停，已完成 ${done}/${rows.length} 块，可继续。`)
        return true
      }
      return false
    }
    if (totalChunks === 0) {
      saveSnapshot(chunkRows0, 'failed', 'failed', '没有可分析的分块，无法继续导入。', '题目优先提取失败：没有分块。')
      return
    }
    if (!pageMode && !sourceText.trim()) {
      saveSnapshot(chunkRows0, 'failed', 'failed', '导入原文缺失，无法继续分析。', '题目优先提取失败：原文缺失。')
      return
    }
    this.store.updateImportJob(spaceId, batchId, {
      status: 'analyzing', stage: 'analyzing', paused: false, error: null,
      progress: this.importProgressSnapshot(batchId, job, {
        stage: 'analyzing', message: retryCount > 0 ? '题目优先重试：仅提取未完成分块，并提高输出上限。' : '题目优先模式：逐块提取题目与资料已有答案…',
        budgetBlocked: false, callsUsed: currentCallsUsed(),
      }),
    })
    if (stopCheck()) return

    for (const chunkRow of chunkRows0) {
      if (stopCheck()) return
      const fresh = this.store.listImportChunks(batchId).find(c => c.index === chunkRow.index)
      if (!fresh || fresh.status === 'done') continue
      const pageChunk = pageMode || fresh.kind === 'pages'
      try {
        let pages: Array<{ data: Buffer; mediaType: string; name: string; pageNumber: number }> | undefined
        if (pageChunk) {
          pages = (fresh.attachments ?? []).map((imagePath, idx) => {
            const match = /page-(\d+)\.png$/.exec(imagePath)
            return {
              data: fs.readFileSync(imagePath), name: path.basename(imagePath),
              mediaType: (() => { const ext = path.extname(imagePath).toLowerCase(); return ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/png' })(),
              pageNumber: match ? Number(match[1]) : fresh.index + idx + 1,
            }
          })
          if (pages.length === 0) throw new LearnError('AI_RENDER_FAILED', '该分块缺少页面图片。')
        }
        callsObserved = currentCallsUsed() + 1
        const result = await this.ai.analyzeImport({
          spaceId, sourceName: row.source_name, sourceKind: row.source_kind,
          text: pageChunk ? '' : (textByChunk.get(fresh.index) ?? ''),
          chunk: { index: fresh.index, total: totalChunks },
          ...(pageChunk ? { pages } : {}),
          stage: 'questions', batchId, runId: batchId, reasoningEffort: 'off', maxTokens,
        })
        const data: any = result?.data ?? {}
        if (scopeTags.length > 0) {
          for (const q of Array.isArray(data.questions) ? data.questions : []) {
            if (q && typeof q === 'object') q.tags = [...new Set([...normalizeTags(Array.isArray(q.tags) ? q.tags : []), ...scopeTags])]
          }
          for (const n of Array.isArray(data.nodes) ? data.nodes : []) {
            if (n && typeof n === 'object') n.tags = [...new Set([...normalizeTags(Array.isArray(n.tags) ? n.tags : []), ...scopeTags])]
          }
        }
        this.store.updateImportChunk(batchId, fresh.index, { status: 'done', analysis: JSON.stringify(data), error: null })
        saveProgress(`题目优先模式：已完成 ${fresh.index + 1}/${totalChunks} 块。`)
      } catch (error: any) {
        this.store.updateImportChunk(batchId, fresh.index, { status: 'failed', analysis: null, error: importErrorMessage(error) })
        saveProgress(`题目优先模式：第 ${fresh.index + 1}/${totalChunks} 块未完成，继续处理其他分块。`)
      }
      if (stopCheck()) return
    }

    const rows = this.store.listImportChunks(batchId)
    const outcome = deriveOutcome(rows)
    const done = rows.filter(c => c.status === 'done').length
    const failedRows = rows.filter(c => c.status === 'failed')
    const blocked = rows.filter(c => c.status === 'blocked').length
    const pending = rows.filter(c => !['done', 'failed', 'blocked'].includes(c.status)).length
    let error: string | null = null
    let message = '题目优先模式完成，可预览确认。'
    if (outcome === 'partial') {
      error = `题目优先模式仅完成 ${done}/${rows.length} 块（失败 ${failedRows.length}、未完成 ${blocked}、待处理 ${pending}），尚未就绪；已完成结果已保留，可重试未完成块。`
      message = '题目优先模式部分完成，未完成块可重试。'
    } else if (outcome === 'blocked') {
      error = `题目优先模式 0/${rows.length} 块成功（未完成 ${blocked}、失败 ${failedRows.length}）；可重试未完成块。`
      message = '未完成模型分析，可重试。'
    } else if (outcome === 'failed') {
      const firstError = String(failedRows[0]?.error ?? '').slice(0, 240)
      error = `题目优先模式 0/${rows.length} 块成功（失败 ${failedRows.length} 块）${firstError ? `；首个错误：${firstError}` : ''}。资料原文/页面已保留，可重试。`
      message = '题目优先模式提取失败。'
    }
    saveSnapshot(rows, outcome, outcome === 'preview_ready' ? 'ready' : outcome, error, message)
    if (done > 0 && (outcome === 'preview_ready' || outcome === 'partial')) {
      if (plan.qualityMode !== 'quick') {
        // Keep the job non-terminal while the quality pass runs so waiters never mutate a
        // "preview_ready" job that is still being repaired/validated.
        this.store.updateImportJob(spaceId, batchId, { status: 'analyzing', stage: 'analyzing', paused: false })
        try {
          // Pause is deferred until the quality pass finishes (a resume must never publish a
          // half-validated preview); cancel stops remaining answer-fill calls immediately.
          await this.finalizeImportQuality(spaceId, batchId, pageMode, () => handle.cancelRequested)
        } catch (qualityError: any) {
          this.noteAiWarning(spaceId, 'import.quality', `导入质量后检未完成：${importErrorMessage(qualityError).slice(0, 200)}`, { batchId }, 'import', batchId)
        } finally {
          if (handle.cancelRequested) {
            const doneRows = this.store.listImportChunks(batchId).filter(c => c.status === 'done').length
            const cancelledStatus = doneRows > 0 ? 'partial' : 'cancelled'
            this.store.updateImportJob(spaceId, batchId, {
              status: cancelledStatus, stage: 'cancelled', paused: false,
              error: doneRows > 0
                ? `导入已取消；已完成 ${doneRows}/${rows.length} 块并保留，可打开预览显式确认部分导入。`
                : '导入已取消',
            })
          } else if (handle.pauseRequested) {
            this.store.updateImportJob(spaceId, batchId, {
              status: 'paused', stage: 'paused', paused: true, error: null,
              progress: this.importProgressSnapshot(batchId, this.store.getImportBatch(spaceId, batchId), {
                budgetBlocked: false, stage: 'paused', message: '已暂停，可继续。',
              }),
            })
          } else {
            this.store.updateImportJob(spaceId, batchId, {
              status: outcome, stage: outcome === 'preview_ready' ? 'ready' : outcome, paused: false, error,
            })
          }
        }
      } else {
        const preview = this.getImportPreviewIfReady(spaceId, batchId)
        if (preview && this.enforceImportPreviewAnswerContracts(preview).changed > 0) {
          this.store.updateImportJob(spaceId, batchId, { proposal: preview })
        }
      }
    }
  }

  private async uploadFile(spaceId: string, params: any): Promise<FileInfo> {
    this.store.getSpace(spaceId)
    const name = String(params.name ?? 'file').slice(0, 160)
    const mime = String(params.mime ?? 'application/octet-stream')
    const raw = String(params.base64 ?? '').replace(/^data:[^;]+;base64,/, '')
    let buffer: Buffer
    try { buffer = Buffer.from(raw, 'base64') } catch { throw new LearnError('INVALID_FILE', '文件内容损坏。') }
    if (buffer.length === 0) throw new LearnError('EMPTY_FILE', '文件为空。')
    if (buffer.length > 15 * 1024 * 1024) throw new LearnError('FILE_TOO_LARGE', '图片或附件不能超过 15MB。')
    const allowed: Record<string, string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' }
    const safeExt = allowed[mime]
    if (!safeExt) throw new LearnError('UNSUPPORTED_FILE', '这里只支持上传 PNG / JPEG / WebP / GIF 图片。')
    const magicOk = safeExt === '.png' ? buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
      : safeExt === '.jpg' ? buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff
        : safeExt === '.gif' ? buffer.subarray(0, 4).toString('ascii') === 'GIF8'
          : buffer.length > 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    if (!magicOk) throw new LearnError('INVALID_FILE', '图片内容与格式不一致，无法保存。')
    const id = `f_${randomUUID()}`
    const dir = path.join(this.dataDir, 'files')
    fs.mkdirSync(dir, { recursive: true })
    const filePath = path.join(dir, id + safeExt)
    fs.writeFileSync(filePath, buffer)
    const rec = this.store.saveFileRecord({ id, spaceId, name, mime, size: buffer.length, path: filePath, kind: String(params.kind ?? 'attachment') })
    return { id: rec.id, spaceId: rec.spaceId, name: rec.name, mime: rec.mime, size: rec.size, kind: rec.kind, createdAt: rec.createdAt }
  }

  private backup(spaceId: string): unknown {
    const space = this.store.getSpace(spaceId)
    const tables = [
      'spaces', 'settings', 'session_meta', 'knowledge_docs', 'knowledge_chunks', 'nodes', 'edges', 'questions',
      'question_nodes', 'attempts', 'quizzes', 'quiz_items', 'quiz_reports', 'import_batches', 'import_chunks',
      'import_batch_items', 'ai_jobs', 'audit', 'files', 'explanation_docs', 'question_knowledge_runs',
    ]
    const data: Record<string, unknown[]> = {}
    for (const t of tables) {
      if (t === 'spaces') {
        data[t] = this.store.db.prepare('SELECT * FROM spaces WHERE id=?').all(spaceId)
      } else if (t === 'settings') {
        data[t] = this.store.db.prepare('SELECT key, value FROM settings ORDER BY key').all()
      } else if (t === 'import_chunks') {
        data[t] = this.store.db.prepare(
          'SELECT ic.* FROM import_chunks ic JOIN import_batches b ON b.id=ic.batch_id WHERE b.space_id=? ORDER BY ic.batch_id, ic.chunk_index',
        ).all(spaceId)
      } else if (t === 'import_batch_items') {
        data[t] = this.store.db.prepare(
          'SELECT ibi.* FROM import_batch_items ibi JOIN import_batches b ON b.id=ibi.batch_id WHERE b.space_id=? ORDER BY ibi.batch_id, ibi.entity_kind, ibi.entity_id',
        ).all(spaceId)
      } else if (t === 'ai_jobs') {
        data[t] = this.store.db.prepare(
          'SELECT * FROM ai_jobs WHERE space_id=? OR batch_id IN (SELECT id FROM import_batches WHERE space_id=?) ORDER BY created_at, id',
        ).all(spaceId, spaceId)
      } else if (t === 'audit') {
        data[t] = this.store.db.prepare('SELECT * FROM audit WHERE space_id=? ORDER BY at, id').all(spaceId)
      } else if (t === 'question_nodes') {
        data[t] = this.store.db.prepare('SELECT qn.* FROM question_nodes qn JOIN questions q ON q.id=qn.question_id WHERE q.space_id=?').all(spaceId)
      } else if (t === 'knowledge_chunks') {
        data[t] = this.store.db.prepare('SELECT kc.* FROM knowledge_chunks kc JOIN knowledge_docs d ON d.id=kc.doc_id WHERE d.space_id=?').all(spaceId)
      } else if (t === 'quiz_items') {
        data[t] = this.store.db.prepare('SELECT qi.* FROM quiz_items qi JOIN quizzes q ON q.id=qi.quiz_id WHERE q.space_id=?').all(spaceId)
      } else if (t === 'quiz_reports') {
        data[t] = this.store.db.prepare('SELECT qr.* FROM quiz_reports qr JOIN quizzes q ON q.id=qr.quiz_id WHERE q.space_id=?').all(spaceId)
      } else if (t === 'files') {
        // Never export host filesystem paths in a user-facing backup.
        data[t] = this.store.db.prepare('SELECT id, space_id, name, mime, size, kind, created_at FROM files WHERE space_id=?').all(spaceId)
      } else {
        data[t] = this.store.db.prepare(`SELECT * FROM ${t} WHERE space_id=?`).all(spaceId)
      }
    }
    return { format: 'ds-learn-backup', version: 1, exportedAt: nowIso(), space, tables: data }
  }

  // ── knowledge base (model reference corpus) ──────────────────────────────

  private async generateKnowledgeQuestions(spaceId: string, doc: KnowledgeDoc): Promise<{ questions: number; nodes: number; warnings: string[] }> {
    if (doc.text.trim().length < 60) return { questions: 0, nodes: 0, warnings: ['资料内容过短，未自动生成题目或知识点。'] }
    const warnings: string[] = []
    try {
      const analysis = await this.analyzeImportText({
        spaceId, name: doc.title, text: doc.text,
        kind: doc.kind === 'share' ? 'share' : doc.kind === 'file' ? 'file' : 'text',
      })
      warnings.push(...analysis.warnings)
      const keyToId = new Map<string, string>()
      let nodesCreated = 0
      for (const an of analysis.nodes) {
        try {
          const existing = this.store.findNodeByTitle(spaceId, an.title, (an.kind || 'concept') as any)
          if (existing) { keyToId.set(an.key, existing.id); continue }
          const created = this.store.createNode({
            ...an, spaceId, status: 'pending',
            tags: [...new Set([...(an.tags ?? []), ...doc.tags])],
            source: an.source ?? { kind: 'ai', fileName: doc.title, note: 'AI 从知识库资料解析' },
          })
          keyToId.set(an.key, created.id)
          nodesCreated += 1
        } catch { warnings.push('部分 AI 解析知识点格式不完整，已跳过。') }
      }
      for (const ae of analysis.edges) {
        const from = keyToId.get(ae.fromKey)
        const to = keyToId.get(ae.toKey)
        if (!from || !to || from === to) continue
        try {
          this.store.createEdge({ spaceId, from, to, relation: ae.relation as any, aiGenerated: true, status: 'pending' })
        } catch { /* duplicate or malformed edge */ }
      }
      let questionsCreated = 0
      for (const aq of analysis.questions) {
        try {
          const created = this.store.createQuestion({
            ...aq, spaceId, status: 'needs_review', aiGenerated: true, parentQuestionId: undefined,
            tags: [...new Set([...(aq.tags ?? []), ...doc.tags])],
            source: { ...(aq.source ?? {}), kind: aq.source?.kind ?? 'ai', fileName: doc.title },
          }, { allowDuplicate: false })
          if (!created.duplicate) questionsCreated += 1
        } catch { warnings.push('部分 AI 解析题目格式不完整，已跳过。') }
      }
      return { questions: questionsCreated, nodes: nodesCreated, warnings: [...new Set(warnings)] }
    } catch (error: any) {
      return { questions: 0, nodes: 0, warnings: [`AI 自动分类/相似题生成未完成：${error?.message ?? '模型不可用'}。资料已保存，可稍后重试。`] }
    }
  }

  private async importKnowledge(spaceId: string, p: any): Promise<KnowledgeImportResult> {
    const src = await resolveInputText({ text: p.text, url: p.url, fileName: p.fileName, mime: p.mime, base64: p.base64 })
    const activeTag = this.store.getActiveTag()
    const tags = [...new Set([...normalizeTags(Array.isArray(p.tags) ? p.tags : []), ...(activeTag ? [activeTag] : [])])]
    const title = String(p.title ?? '').trim() || src.name || '导入资料'
    const doc = this.store.createKnowledgeDoc({
      spaceId, title, kind: src.kind, tags, text: src.text,
      source: { kind: src.kind, url: p.url ?? undefined, fileName: src.name },
      meta: { warnings: src.warnings },
    })
    const gen = await this.generateKnowledgeQuestions(spaceId, doc)
    return {
      document: this.store.getKnowledgeDoc(spaceId, doc.id),
      generatedQuestions: gen.questions, generatedNodes: gen.nodes,
      warnings: [...src.warnings, ...gen.warnings],
    }
  }

  private resolveHandoutTag(spaceId: string, p: any): string {
    const explicit = p?.tag !== undefined && p?.tag !== null
    if (explicit && typeof p.tag !== 'string') throw new LearnError('BAD_REQUEST', '标签格式不合法。')
    const tag = (explicit ? p.tag : this.store.getActiveTag()).trim()
    if (!tag) return ''
    const known = this.store.listAllTags(spaceId).includes(tag)
      || this.store.listNodes(spaceId, '', false).some(n => n.tags.includes(tag))
      || this.store.listQuestions(spaceId, { tag, limit: 1, includeArchived: true }, '').total > 0
    if (!known) throw new LearnError('TAG_NOT_FOUND', `标签「${tag}」不存在。`)
    return tag
  }

  /** Same space, tag and material snapshot share one in-flight generation. */
  private handoutScopeFingerprint(spaceId: string, tag: string): string {
    const docs = this.store.listKnowledgeDocs(spaceId, tag)
      .filter(d => d.kind !== 'handout')
      .map(d => [d.id, d.updatedAt, d.chunkCount])
    const nodes = this.store.listNodes(spaceId, tag, false).map(n => [n.id, n.updatedAt, n.tags])
    const listed = this.store.listQuestions(spaceId, { limit: 8 }, tag)
    const questions = listed.items.map(q => [q.id, q.updatedAt, q.version])
    return createHash('sha1').update(JSON.stringify({ docs, nodes, questions, total: listed.total })).digest('hex')
  }

  private handoutHasSourceCitation(markdown: string): boolean {
    return /\[来源\s*[：:]\s*[^\]]+\]/.test(markdown)
      || /(?:^|\r?\n)[ \t]{0,3}#{1,6}[ \t]*参考来源[ \t]*(?:\r?\n|$)/.test(markdown)
      || /(?:^|\r?\n)[ \t]*参考来源[ \t]*[：:]/.test(markdown)
  }

  private handoutReferenceSection(titles: string[]): string {
    const unique = [...new Set(titles.map(title => String(title ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean))]
    const lines = unique.length > 0
      ? unique.map(title => `- ${title}`)
      : ['- 本次生成仅使用了题库例题，未引用知识库资料或知识点。']
    return `\n\n## 参考来源\n\n${lines.join('\n')}\n`
  }

  private async generateHandout(spaceId: string, p: any): Promise<KnowledgeDoc> {
    const tag = this.resolveHandoutTag(spaceId, p)
    const key = `${spaceId}\u0000${tag}\u0000${this.handoutScopeFingerprint(spaceId, tag)}`
    const inFlight = this.handoutTasks.get(key)
    if (inFlight) return inFlight
    const task = this.generateHandoutNow(spaceId, p, tag)
    this.handoutTasks.set(key, task)
    try {
      return await task
    } finally {
      if (this.handoutTasks.get(key) === task) this.handoutTasks.delete(key)
    }
  }

  private async generateHandoutNow(spaceId: string, p: any, activeTag: string): Promise<KnowledgeDoc> {
    const docs = this.store.listKnowledgeDocs(spaceId, activeTag).filter(d => d.kind !== 'handout')
    const nodes = this.store.listNodes(spaceId, activeTag, false)
    const questionList = this.store.listQuestions(spaceId, { limit: 8 }, activeTag)
    const questions = questionList.items
    const totalQuestions = Number(questionList.total ?? questions.length)
    const PER_DOC_CHARS = 9000
    const MATERIAL_CORPUS_CHARS = 30_000
    const DOC_GAP = '\n[…节选…]\n'
    const clipBody = (text: string, max: number): { text: string; omittedChars: number } => {
      if (text.length <= max) return { text, omittedChars: 0 }
      if (max <= 0) return { text: '', omittedChars: text.length }
      if (max <= DOC_GAP.length + 240) return { text: text.slice(0, max), omittedChars: text.length - max }
      const available = max - DOC_GAP.length
      const tail = Math.min(400, Math.floor(available / 3))
      const head = available - tail
      return {
        text: text.slice(0, head) + DOC_GAP + (tail > 0 ? text.slice(-tail) : ''),
        omittedChars: Math.max(0, text.length - head - tail),
      }
    }
    const warnings: string[] = []
    const includedDocs: Array<{ id: string; title: string; originalChars: number; includedChars: number; truncated: boolean; omittedChars: number }> = []
    const omittedSources: Array<{ id: string; title: string; reason: string; chars: number }> = []
    let corpus = ''
    for (const summary of docs) {
      const doc = this.store.getKnowledgeDoc(spaceId, summary.id)
      const header = `\n\n### 资料《${doc.title}》（标签：${doc.tags.join('、') || '无'}）\n`
      const available = MATERIAL_CORPUS_CHARS - corpus.length - header.length
      if (available < 0) {
        omittedSources.push({ id: doc.id, title: doc.title, reason: `资料总长度超过 ${MATERIAL_CORPUS_CHARS} 字上限，未纳入本次讲义`, chars: doc.text.length })
        continue
      }
      const maxBody = Math.min(PER_DOC_CHARS, available)
      const body = clipBody(doc.text ?? '', maxBody)
      if ((doc.text ?? '').trim().length > 0 && body.text.length === 0) {
        omittedSources.push({ id: doc.id, title: doc.title, reason: `资料总长度超过 ${MATERIAL_CORPUS_CHARS} 字上限，未纳入本次讲义`, chars: doc.text.length })
        continue
      }
      corpus += header + body.text
      includedDocs.push({
        id: doc.id, title: doc.title, originalChars: doc.text.length, includedChars: body.text.length,
        truncated: body.omittedChars > 0, omittedChars: body.omittedChars,
      })
    }
    const truncatedDocs = includedDocs.filter(d => d.truncated)
    if (truncatedDocs.length > 0) {
      warnings.push(`${truncatedDocs.length} 份资料因单份 ${PER_DOC_CHARS} 字或总长度上限仅保留节选：${truncatedDocs.slice(0, 3).map(d => `《${d.title}》`).join('、')}${truncatedDocs.length > 3 ? ' 等' : ''}`)
    }
    if (omittedSources.length > 0) {
      warnings.push(`${omittedSources.length} 份资料未纳入讲义（总长度超过 ${MATERIAL_CORPUS_CHARS} 字）：${omittedSources.slice(0, 3).map(d => `《${d.title}》`).join('、')}${omittedSources.length > 3 ? ' 等' : ''}`)
    }
    let truncated = truncatedDocs.length > 0 || omittedSources.length > 0
    // Keep the entire prompt corpus within the same 30k limit, including the knowledge-tree
    // and example sections. Counts below reflect what was actually included.
    const NODE_SUMMARY_CHARS = 220
    const QUESTION_STEM_CHARS = 500
    const QUESTION_ANSWER_CHARS = 300
    let includedNodeCount = 0
    const includedNodeTitles: string[] = []
    let nodeSummaryTruncatedCount = 0
    if (nodes.length > 0) {
      const lines = nodes.slice(0, 60).map(n => {
        const summary = String(n.summary ?? '')
        return {
          title: n.title,
          line: `- ${n.title}（${n.kind}）：${summary.slice(0, NODE_SUMMARY_CHARS)}`,
          summaryTruncated: summary.length > NODE_SUMMARY_CHARS,
        }
      })
      let section = '\n\n### 知识树知识点\n'
      for (const item of lines) {
        const piece = (includedNodeCount === 0 ? '' : '\n') + item.line
        if (corpus.length + section.length + piece.length > MATERIAL_CORPUS_CHARS) break
        section += piece
        includedNodeCount += 1
        includedNodeTitles.push(item.title)
        if (item.summaryTruncated) nodeSummaryTruncatedCount += 1
      }
      if (includedNodeCount > 0) corpus += section
    }
    let includedQuestionCount = 0
    let questionStemTruncatedCount = 0
    let questionAnswerTruncatedCount = 0
    if (questions.length > 0) {
      const lines = questions.slice(0, 8).map((q, i) => {
        const stem = String(q.content ?? '')
        const answer = String(q.answerText || '') || JSON.stringify(q.answer ?? '')
        return {
          line: `${i + 1}. [${typeLabel(q.type)}] ${stem.slice(0, QUESTION_STEM_CHARS)}\n答案：${answer.slice(0, QUESTION_ANSWER_CHARS)}`,
          stemTruncated: stem.length > QUESTION_STEM_CHARS,
          answerTruncated: answer.length > QUESTION_ANSWER_CHARS,
        }
      })
      let section = '\n\n### 例题与参考答案\n'
      for (const item of lines) {
        const piece = (includedQuestionCount === 0 ? '' : '\n') + item.line
        if (corpus.length + section.length + piece.length > MATERIAL_CORPUS_CHARS) break
        section += piece
        includedQuestionCount += 1
        if (item.stemTruncated) questionStemTruncatedCount += 1
        if (item.answerTruncated) questionAnswerTruncatedCount += 1
      }
      if (includedQuestionCount > 0) corpus += section
    }
    if (nodes.length > includedNodeCount) {
      truncated = true
      warnings.push(`知识树共 ${nodes.length} 个知识点，仅纳入前 ${includedNodeCount} 个`)
    }
    if (totalQuestions > includedQuestionCount) {
      truncated = true
      warnings.push(`共 ${totalQuestions} 道例题，仅纳入前 ${includedQuestionCount} 道`)
    }
    const fieldTruncations = {
      nodeSummary: { count: nodeSummaryTruncatedCount, limit: NODE_SUMMARY_CHARS },
      questionStem: { count: questionStemTruncatedCount, limit: QUESTION_STEM_CHARS },
      questionAnswer: { count: questionAnswerTruncatedCount, limit: QUESTION_ANSWER_CHARS },
    }
    if (nodeSummaryTruncatedCount + questionStemTruncatedCount + questionAnswerTruncatedCount > 0) {
      truncated = true
      const parts: string[] = []
      if (nodeSummaryTruncatedCount > 0) parts.push(`${nodeSummaryTruncatedCount} 个知识点摘要仅保留前 ${NODE_SUMMARY_CHARS} 字`)
      if (questionStemTruncatedCount > 0) parts.push(`${questionStemTruncatedCount} 道例题题干仅保留前 ${QUESTION_STEM_CHARS} 字`)
      if (questionAnswerTruncatedCount > 0) parts.push(`${questionAnswerTruncatedCount} 道例题答案仅保留前 ${QUESTION_ANSWER_CHARS} 字`)
      warnings.push(`部分字段被截断：${parts.join('；')}`)
    }
    if (!corpus.trim()) throw new LearnError('NO_MATERIAL', activeTag ? `标签「${activeTag}」下还没有可用于生成讲义的资料或知识点。` : '还没有可用于生成讲义的资料或知识点。')
    const title = String(p.title ?? '').trim() || `${activeTag || '综合'}整合讲义`
    const coverage = {
      truncated, totalDocs: docs.length, includedDocs: includedDocs.length,
      omittedTitles: omittedSources.map(d => d.title), warnings: warnings.slice(0, 6),
    }
    const res = await this.ai.generateHandout({ spaceId, title, tag: activeTag, corpus, coverage })
    const coverageNotice = truncated && warnings.length > 0
      ? `> **覆盖提示**：${warnings.join('；')}。以上限制会影响讲义完整性，请以原始资料为准。\n\n`
      : ''
    const citationAppended = !this.handoutHasSourceCitation(res.data.markdown)
    const referenceSection = citationAppended
      ? this.handoutReferenceSection([...includedDocs.map(d => d.title), ...includedNodeTitles])
      : ''
    const markdown = coverageNotice + res.data.markdown + referenceSection
    const sourceParts: string[] = []
    if (docs.length > 0) {
      sourceParts.push(truncatedDocs.length > 0 || omittedSources.length > 0 ? `参考 ${includedDocs.length}/${docs.length} 份资料` : `汇总 ${docs.length} 份资料`)
    }
    if (nodes.length > 0) sourceParts.push(`${includedNodeCount}/${nodes.length} 个知识点`)
    if (totalQuestions > 0) sourceParts.push(`${includedQuestionCount}/${totalQuestions} 道例题`)
    const sourceNote = `${sourceParts.join('、') || '未引用知识库素材'}${truncated ? '（覆盖不完整，详见讲义提示）' : ''}`
    const doc = this.store.createKnowledgeDoc({
      spaceId, title: res.data.title || title, kind: 'handout', tags: activeTag ? [activeTag] : [],
      source: {
        kind: 'ai', note: sourceNote, at: nowIso(), truncated,
        includedDocIds: includedDocs.map(d => d.id), omittedSources, warnings, fieldTruncations, citationAppended,
      },
      text: markdown,
      meta: {
        tag: activeTag, generatedAt: nowIso(), jobId: res.jobId,
        sourceDocs: includedDocs.map(d => ({ id: d.id, title: d.title, truncated: d.truncated })),
        nodeCount: nodes.length, questionCount: totalQuestions,
        includedNodeCount, includedQuestionCount,
        truncated, includedDocIds: includedDocs.map(d => d.id), omittedSources, partialSources: truncatedDocs, warnings,
        fieldTruncations, citationAppended,
        coverage: {
          limits: { perDocChars: PER_DOC_CHARS, materialCorpusChars: MATERIAL_CORPUS_CHARS },
          docs: { total: docs.length, included: includedDocs.length, partial: truncatedDocs.length, omitted: omittedSources.length },
          nodes: { total: nodes.length, included: includedNodeCount },
          questions: { total: totalQuestions, included: includedQuestionCount },
          fieldTruncations,
        },
      },
    })
    return doc
  }

  private async commitImportJob(
    spaceId: string, batchId: string, selected?: { questions?: string[]; nodes?: string[]; edges?: string[] }, allowPartial = false,
  ): Promise<ImportCommitResult> {
    const previewBeforeCommit = this.getImportPreviewIfReady(spaceId, batchId)
    if (previewBeforeCommit?.documentPlan?.qualityMode !== 'quick') {
      try {
        await this.repairPreviewQuestionsFromSource(spaceId, batchId, true)
      } catch (error: any) {
        this.noteAiWarning(spaceId, 'import.source_repair', `提交前原始文档修复失败，继续使用当前预览：${importErrorMessage(error).slice(0, 160)}`, {
          batchId,
        }, 'import', batchId)
      }
    }
    const job = this.store.getImportBatch(spaceId, batchId)
    const preview = this.getImportPreviewIfReady(spaceId, batchId)
    if (preview) {
      const contract = this.enforceImportPreviewAnswerContracts(preview)
      if (contract.changed > 0) this.store.updateImportJob(spaceId, batchId, { proposal: preview })
      const questionKeys = new Set(preview.questions.map(q => q.key))
      const nodeKeys = new Set(preview.nodes.map(n => n.key))
      const edgeKeys = new Set(preview.edges.map(e => e.key))
      const selectedQuestions = selected?.questions
        ? selected.questions.filter(key => questionKeys.has(key)).length
        : preview.questions.filter(q => q.selected !== false).length
      const selectedNodes = selected?.nodes
        ? selected.nodes.filter(key => nodeKeys.has(key)).length
        : preview.nodes.filter(n => n.selected !== false).length
      const selectedEdges = selected?.edges
        ? selected.edges.filter(key => edgeKeys.has(key)).length
        : preview.edges.filter(e => e.selected !== false).length
      const raw = this.store.db.prepare('SELECT source_text FROM import_batches WHERE id=? AND space_id=?').get(batchId, spaceId) as any
      const docText = String(raw?.source_text ?? '').trim() || String(preview.transcript ?? '').trim()
      const willSaveDoc = Boolean(docText && preview.documentPlan)
      if (selectedQuestions + selectedNodes + selectedEdges === 0 && !willSaveDoc) {
        throw new LearnError('IMPORT_EMPTY', '该批次没有可导入的题目、知识点或正文，不能提交空批次。')
      }
    }
    if (job.status !== 'cancelled') return this.store.commitImport(spaceId, batchId, selected, { allowPartial })
    const doneChunks = this.store.listImportChunks(batchId).filter(c => c.status === 'done').length
    if (doneChunks === 0) return this.store.commitImport(spaceId, batchId, selected, { allowPartial })
    if (!allowPartial) {
      throw new LearnError('IMPORT_INCOMPLETE', '该批次已取消，但已有成功结果；如需导入，请明确确认仅导入已完成内容。')
    }
    const raw = this.store.db.prepare('SELECT stage, error FROM import_batches WHERE id=? AND space_id=?').get(batchId, spaceId) as any
    this.store.updateImportJob(spaceId, batchId, { status: 'partial', stage: 'partial', paused: false, error: null })
    try {
      return this.store.commitImport(spaceId, batchId, selected, { allowPartial: true })
    } catch (error) {
      try {
        const current = this.store.getImportBatch(spaceId, batchId)
        if (current.status === 'partial') {
          this.store.updateImportJob(spaceId, batchId, {
            status: 'cancelled', stage: String(raw?.stage ?? 'cancelled'), paused: Boolean(job.paused),
            error: raw?.error ?? job.error ?? null,
          })
        }
      } catch { /* best-effort restore of the cancelled state */ }
      throw error
    }
  }

  private maybeStartImportEnrichment(spaceId: string, batchId: string, similarPerQuestion = 1, manual = false): ImportBatch {
    const batch = this.store.getImportBatch(spaceId, batchId)
    const per = normalizeSimilarPerQuestion(similarPerQuestion)
    if (batch.status !== 'committed') {
      if (manual) throw new LearnError('IMPORT_NOT_COMMITTED', '只有已提交的导入批次才能进行 AI 补全。')
      return batch
    }
    if (this.importEnrichmentHandles.has(batchId)) {
      if (manual) throw new LearnError('IMPORT_BUSY', 'AI 补全正在后台进行…', { batchId })
      return batch
    }
    if (this.questionAutoConfirmHandles.has(spaceId)) {
      if (manual) throw new LearnError('IMPORT_BUSY', 'AI 自动确认正在后台进行，请等待完成后再补全。', { batchId })
      return batch
    }
    const originals = this.store.listImportOwnedQuestions(spaceId, batchId).filter(q => q.status !== 'archived')
    if (originals.length === 0 && !batch.enrichment) return batch
    const previous = batch.enrichment
    const existingSimilar = this.store.countSimilarChildren(spaceId, originals.map(q => q.id))
    const missingAnswers = originals.filter(q => q.answerSource === 'missing' && !isExplicitlyTruncatedQuestion(q.content))
    const classificationCandidates = originals.filter(q => !String(q.subject ?? '').trim() || !String(q.explanation ?? '').trim()).length
    let requestedSimilar = 0
    for (const q of originals) requestedSimilar += Math.max(0, per - (Number(existingSimilar.get(q.id)) || 0))
    const now = nowIso()
    const state: ImportEnrichment = {
      state: 'queued',
      stage: 'classification',
      startedAt: now,
      updatedAt: now,
      callsUsed: previous?.callsUsed ?? 0,
      retryable: true,
      message: 'AI 自动补全已排队。',
      classification: { total: originals.length, updated: 0, failed: 0, skipped: 0 },
      answers: { total: missingAnswers.length, filled: 0, conflicts: 0, unresolved: 0 },
      similar: { perQuestion: per, requested: requestedSimilar, created: 0, duplicates: previous?.similar?.duplicates ?? 0, failed: 0 },
    }
    if (classificationCandidates === 0 && missingAnswers.length === 0 && requestedSimilar === 0) {
      const doneAt = nowIso()
      const base: ImportEnrichment = {
        ...state,
        startedAt: previous?.startedAt ?? state.startedAt,
        budgetBlocked: false,
        error: undefined,
      }
      const recomputed = this.recomputeImportEnrichmentStats(spaceId, batchId, base).enrichment
      recomputed.state = 'done'
      recomputed.stage = 'done'
      recomputed.updatedAt = doneAt
      recomputed.finishedAt = doneAt
      recomputed.retryable = false
      recomputed.message = '所有可补全项均已具备，无需调用 AI。'
      return this.store.setImportEnrichment(spaceId, batchId, recomputed)
    }
    this.store.setImportEnrichment(spaceId, batchId, state)
    let task!: Promise<void>
    task = Promise.resolve().then(() => this.runImportEnrichment(spaceId, batchId))
      .catch(async (error: any) => {
        if (String(error?.code ?? '') === 'IMPORT_NOT_FOUND') return
        await this.failImportEnrichmentQuietly(spaceId, batchId, error)
      })
      .finally(() => {
        if (this.importEnrichmentHandles.get(batchId) === task) this.importEnrichmentHandles.delete(batchId)
      })
    this.importEnrichmentHandles.set(batchId, task)
    return this.store.getImportBatch(spaceId, batchId)
  }

  private startImportConflictRetry(spaceId: string, batchId: string, questionIds?: unknown): ImportBatch {
    const batch = this.store.getImportBatch(spaceId, batchId)
    if (batch.status !== 'committed') {
      throw new LearnError('IMPORT_NOT_COMMITTED', '只有已提交的导入批次才能重试冲突题。')
    }
    if (this.importJobHandles.has(batchId)) {
      throw new LearnError('IMPORT_BUSY', '任务仍在运行，请先取消并等待收尾……', { batchId })
    }
    if (this.importEnrichmentHandles.has(batchId)) {
      throw new LearnError('IMPORT_BUSY', 'AI 补全正在后台进行…', { batchId })
    }
    if (this.questionAutoConfirmHandles.has(spaceId)) {
      throw new LearnError('IMPORT_BUSY', 'AI 自动确认正在后台进行，请等待完成后再重试冲突。', { batchId })
    }
    let selectedIds: string[] | undefined
    if (questionIds !== undefined) {
      if (!Array.isArray(questionIds) || questionIds.some(id => typeof id !== 'string' || !id.trim())) {
        throw new LearnError('BAD_REQUEST', 'questionIds 必须是题目 ID 数组。')
      }
      selectedIds = [...new Set(questionIds.map(id => String(id).trim()))]
      if (selectedIds.length === 0) throw new LearnError('BAD_REQUEST', '请至少选择一道冲突题。')
    }
    const active = this.store.listImportOwnedQuestions(spaceId, batchId).filter(q => q.status !== 'archived')
    const selected = active.filter(q => q.answerSource === 'ai_conflict' && (!selectedIds || selectedIds.includes(q.id)))
    if (selected.length === 0) {
      throw new LearnError('BAD_REQUEST', '当前批次没有可重试的 AI 冲突题。')
    }
    const now = nowIso()
    const previous = batch.enrichment
    const per = previous?.similar?.perQuestion ?? 1
    const base: ImportEnrichment = {
      state: 'queued',
      stage: 'answers',
      startedAt: previous?.startedAt ?? now,
      updatedAt: now,
      callsUsed: previous?.callsUsed ?? 0,
      budgetBlocked: false,
      retryable: true,
      message: '正在重试冲突题答案…',
      classification: previous?.classification ?? { total: 0, updated: 0, failed: 0, skipped: 0 },
      answers: previous?.answers ? { ...previous.answers, error: undefined } : { total: 0, filled: 0, conflicts: 0, unresolved: 0 },
      similar: {
        ...(previous?.similar ?? { perQuestion: per, requested: 0, created: 0, duplicates: 0, failed: 0 }),
        perQuestion: per, duplicates: previous?.similar?.duplicates ?? 0, error: undefined,
      },
    }
    const state = this.recomputeImportEnrichmentStats(spaceId, batchId, base).enrichment
    state.state = 'queued'
    state.stage = 'answers'
    state.updatedAt = now
    state.finishedAt = undefined
    state.budgetBlocked = false
    state.retryable = true
    state.message = '正在重试冲突题答案…'
    this.store.setImportEnrichment(spaceId, batchId, state)
    const targetIds = selected.map(q => q.id)
    try {
      this.store.recordAudit(
        spaceId, 'import.enrich.retry.start', `开始重试 ${targetIds.length} 道冲突题`,
        { batchId, questionIds: targetIds }, 'import', batchId,
      )
    } catch { /* audit is best-effort for retry launch */ }
    let task!: Promise<void>
    task = Promise.resolve().then(() => this.runImportConflictRetry(spaceId, batchId, targetIds))
      .catch(async (error: any) => {
        if (String(error?.code ?? '') === 'IMPORT_NOT_FOUND') return
        await this.failImportEnrichmentQuietly(spaceId, batchId, error)
      })
      .finally(() => {
        if (this.importEnrichmentHandles.get(batchId) === task) this.importEnrichmentHandles.delete(batchId)
      })
    this.importEnrichmentHandles.set(batchId, task)
    return this.store.getImportBatch(spaceId, batchId)
  }

  private recomputeImportEnrichmentStats(
    spaceId: string, batchId: string, state: ImportEnrichment,
    answerTarget?: { ids: Set<string>; total?: number },
  ): {
    enrichment: ImportEnrichment
    remainingClassification: number
    remainingAnswers: number
    remainingSimilar: number
  } {
    const fresh = this.store.listImportOwnedQuestions(spaceId, batchId).filter(q => q.status !== 'archived')
    const total = fresh.length
    const completedClassification = fresh.filter(q =>
      Boolean(String(q.subject ?? '').trim()) && Boolean(String(q.explanation ?? '').trim())).length
    const classification: NonNullable<ImportEnrichment['classification']> = {
      ...(state.classification ?? { total: 0, updated: 0, failed: 0, skipped: 0 }),
      total,
      updated: completedClassification,
      failed: Math.max(0, total - completedClassification),
      skipped: 0,
    }
    if (classification.failed === 0) classification.error = undefined
    let filled: number
    let conflicts: number
    let unresolved: number
    let answerTotal: number
    if (answerTarget) {
      const targeted = fresh.filter(q => answerTarget.ids.has(q.id))
      const batchAllAnswered = fresh.length > 0 && fresh.every(q =>
        q.status === 'active'
        && q.answerSource !== 'missing' && q.answerSource !== 'ai_conflict'
        && q.answerStatus !== 'conflict' && this.sourceRepairHasAnswer(q))
      const requestedTotal = Math.max(0, Math.trunc(Number(answerTarget.total) || 0))
      answerTotal = requestedTotal || targeted.length
      if (batchAllAnswered) {
        filled = answerTotal
        conflicts = 0
        unresolved = 0
      } else {
        const targetFilled = targeted.filter(q => ['material', 'manual', 'ai_verified', 'ai_adjudicated'].includes(String(q.answerSource ?? ''))).length
        filled = Math.min(targetFilled, answerTotal)
        conflicts = Math.min(targeted.filter(q => q.answerSource === 'ai_conflict').length, Math.max(0, answerTotal - filled))
        unresolved = Math.min(targeted.filter(q => q.answerSource === 'missing').length, Math.max(0, answerTotal - filled - conflicts))
      }
    } else {
      const aiFilled = fresh.filter(q => q.answerSource === 'ai_verified' || q.answerSource === 'ai_adjudicated').length
      conflicts = fresh.filter(q => q.answerSource === 'ai_conflict').length
      unresolved = fresh.filter(q => q.answerSource === 'missing' && !isExplicitlyTruncatedQuestion(q.content)).length
      const previousTotal = Math.max(0, Math.trunc(Number(state.answers?.total) || 0))
      const baseTotal = aiFilled + conflicts + unresolved
      const materialFilled = fresh.filter(q => q.answerSource === 'material').length
      const materialAdded = Math.min(materialFilled, Math.max(0, previousTotal - baseTotal))
      answerTotal = baseTotal + materialAdded
      filled = aiFilled + materialAdded
    }
    const answers = {
      ...(state.answers ?? { total: 0, filled: 0, conflicts: 0, unresolved: 0 }),
      total: answerTotal,
      filled,
      conflicts,
      unresolved,
    }
    const per = state.similar?.perQuestion ?? 0
    const counts = this.store.countSimilarChildren(spaceId, fresh.map(q => q.id))
    let created = 0
    let remainingSimilar = 0
    for (const q of fresh) {
      const count = Number(counts.get(q.id)) || 0
      created += count
      if (per > 0) remainingSimilar += Math.max(0, per - count)
    }
    const requested = per * total
    const duplicates = state.similar?.duplicates ?? 0
    const similar = {
      ...(state.similar ?? { perQuestion: per, requested: 0, created: 0, duplicates: 0, failed: 0 }),
      perQuestion: per,
      requested,
      created,
      duplicates,
      failed: Math.max(0, requested - created - duplicates),
    }
    return {
      enrichment: { ...state, budgetBlocked: false, classification, answers, similar },
      remainingClassification: classification.failed,
      remainingAnswers: unresolved,
      remainingSimilar,
    }
  }

  private async failImportEnrichmentQuietly(spaceId: string, batchId: string, error: unknown): Promise<void> {
    try {
      const batch = this.store.getImportBatch(spaceId, batchId)
      const existing = batch.enrichment
      if (!existing) return
      const now = nowIso()
      this.store.setImportEnrichment(spaceId, batchId, {
        ...existing,
        state: 'failed',
        updatedAt: now,
        finishedAt: now,
        retryable: true,
        message: 'AI 补全异常终止，可重新开始。',
        error: existing.error || importErrorMessage(error).slice(0, 240),
      })
    } catch { /* the import batch may have been deleted concurrently */ }
  }

  private async runImportEnrichment(spaceId: string, batchId: string): Promise<void> {
    let state: ImportEnrichment | null = null
    let finalized = false
    try {
      const initialBatch = this.store.getImportBatch(spaceId, batchId)
      state = initialBatch.enrichment ?? null
      if (!state) { finalized = true; return }
      const sourceName = initialBatch.sourceName
      const sourceRow = this.store.db.prepare('SELECT source_text FROM import_batches WHERE id=? AND space_id=?').get(batchId, spaceId) as any
      const answerContext = String(sourceRow?.source_text ?? '').slice(0, 8000)
      const pageMode = initialBatch.inputMode === 'pages'
      const pageChunks = pageMode ? this.store.listImportChunks(batchId) : []
      const pageCache = new Map<number, Array<{ data: Buffer; mediaType: string; name: string }>>()
      const readChunkPages = (chunkIndex: number): Array<{ data: Buffer; mediaType: string; name: string }> => {
        if (!pageMode || chunkIndex < 0) return []
        const cached = pageCache.get(chunkIndex)
        if (cached) return cached
        const chunk = pageChunks.find(item => item.index === chunkIndex)
        const pages: Array<{ data: Buffer; mediaType: string; name: string }> = []
        for (const imagePath of chunk?.attachments ?? []) {
          try {
            const data = fs.readFileSync(imagePath)
            const ext = path.extname(imagePath).toLowerCase()
            const mediaType = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
              : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/png'
            pages.push({ data, mediaType, name: path.basename(imagePath) })
          } catch { /* unreadable page images are skipped; the remaining context still works */ }
        }
        pageCache.set(chunkIndex, pages)
        return pages
      }
      let stopped = false
      const runAt = nowIso()
      state = {
        ...state,
        state: 'running',
        stage: 'classification',
        startedAt: state.startedAt ?? runAt,
        updatedAt: runAt,
        callsUsed: state.callsUsed ?? 0,
        budgetBlocked: false,
        classification: state.classification ?? { total: 0, updated: 0, failed: 0, skipped: 0 },
        answers: state.answers ?? { total: 0, filled: 0, conflicts: 0, unresolved: 0 },
        similar: state.similar ?? { perQuestion: 0, requested: 0, created: 0, duplicates: 0, failed: 0 },
      }
      const persist = (): void => {
        state!.updatedAt = nowIso()
        this.store.setImportEnrichment(spaceId, batchId, state!)
      }
      const addCalls = (): void => { state!.callsUsed = (state!.callsUsed ?? 0) + 1 }
      const recordError = (bucket: { error?: string }, error: unknown): void => {
        const message = importErrorMessage(error).slice(0, 240)
        if (!bucket.error) bucket.error = message
        if (!state!.error) state!.error = message
        if (isAiStopError(error)) stopped = true
      }
      persist()

      let originals = this.store.listImportOwnedQuestions(spaceId, batchId).filter(q => q.status !== 'archived')
      const classificationCandidates = originals.filter(q => !String(q.subject ?? '').trim() || !String(q.explanation ?? '').trim())
      for (let offset = 0; offset < classificationCandidates.length; offset += 10) {
        if (stopped) break
        const batchQuestions = classificationCandidates.slice(offset, offset + 10)
        const items = batchQuestions.map(q => ({
          id: q.id, content: q.content, type: q.type, options: q.options,
          subject: q.subject, explanation: q.explanation, difficulty: q.difficulty, tags: q.tags,
        }))
        let results: any[] = []
        addCalls()
        try {
          const result = await this.ai.classifyQuestions({ spaceId, sourceName, items, batchId })
          results = Array.isArray(result?.data) ? result.data : []
        } catch (error: any) {
          recordError(state.classification!, error)
          state.classification!.failed = (state.classification!.failed ?? 0) + batchQuestions.length
          persist()
          continue
        }
        const byId = new Map(results.map(item => [String(item?.id ?? ''), item]))
        let changed = 0
        let failed = 0
        for (const q of batchQuestions) {
          let fresh: Question
          try { fresh = this.store.getQuestion(spaceId, q.id) } catch { continue }
          if (fresh.status === 'archived' || fresh.updatedAt !== q.updatedAt) continue
          const result: any = byId.get(q.id)
          if (!result) {
            failed += 1
            if (!state.classification!.error) state.classification!.error = '分类结果缺少部分题目。'
            if (!state.error) state.error = state.classification!.error
            continue
          }
          const patch: Record<string, any> = {}
          const subject = String(result.subject ?? '').trim()
          if (!String(fresh.subject ?? '').trim() && subject && subject !== fresh.subject) patch.subject = subject
          const explanation = String(result.explanation ?? '').trim()
          if (!String(fresh.explanation ?? '').trim() && explanation && explanation !== fresh.explanation) patch.explanation = explanation
          const tags = normalizeTags([...(fresh.tags ?? []), ...(Array.isArray(result.tags) ? result.tags : [])]).slice(0, 6)
          if (JSON.stringify(tags) !== JSON.stringify(fresh.tags ?? [])) patch.tags = tags
          const rawDifficulty = Number(result.difficulty)
          if (Number.isFinite(rawDifficulty) && fresh.difficulty === q.difficulty) {
            const difficulty = Math.max(1, Math.min(5, Math.round(rawDifficulty)))
            if (difficulty !== fresh.difficulty) patch.difficulty = difficulty
          }
          const nextType = String(result.type ?? '')
          const needsOptions = nextType === 'single' || nextType === 'multiple'
          if (nextType && nextType !== fresh.type && QUIZ_TYPES.includes(nextType as QuestionType)
            && fresh.type === q.type && fresh.answerSource === 'missing' && !fresh.stats?.attempts
            && (!needsOptions || (fresh.options?.length ?? 0) >= 2)) {
            patch.type = nextType
          }
          if (Object.keys(patch).length === 0) continue
          try {
            this.store.updateQuestion(spaceId, q.id, patch)
            changed += 1
          } catch (error: any) {
            failed += 1
            const message = importErrorMessage(error).slice(0, 240)
            if (!state.classification!.error) state.classification!.error = message
            if (!state.error) state.error = message
          }
        }
        state.classification!.updated = (state.classification!.updated ?? 0) + changed
        state.classification!.failed = (state.classification!.failed ?? 0) + failed
        persist()
      }
      state.classification!.skipped = Math.max(0, state.classification!.total - state.classification!.updated - state.classification!.failed)
      persist()

      if (!stopped) {
        state.stage = 'answers'
        persist()
        originals = this.store.listImportOwnedQuestions(spaceId, batchId).filter(q => q.status !== 'archived')
        const answerCandidates = originals.filter(q => q.answerSource === 'missing' && !isExplicitlyTruncatedQuestion(q.content))
        state.answers!.total = answerCandidates.length
        await this.runImportEnrichmentAnswerBatches({
          spaceId, batchId, sourceName, answerContext, pageMode, readChunkPages, state: state!,
          candidates: answerCandidates, candidateSource: 'missing', addCalls, recordError, persist,
          isStopped: () => stopped,
        })
      }

      if (!stopped) {
        state.stage = 'similar'
        persist()
        originals = this.store.listImportOwnedQuestions(spaceId, batchId).filter(q => q.status !== 'archived')
        const per = state.similar?.perQuestion ?? 0
        const existing = this.store.countSimilarChildren(spaceId, originals.map(q => q.id))
        const needs = new Map<string, number>()
        for (const q of originals) {
          const need = Math.max(0, per - (Number(existing.get(q.id)) || 0))
          if (need > 0) needs.set(q.id, need)
        }
        const seedCandidates = originals.filter(q => needs.has(q.id))
        for (let offset = 0; offset < seedCandidates.length; offset += 4) {
          if (stopped) break
          const seeds = seedCandidates.slice(offset, offset + 4)
          const batchNeeds = new Map(seeds.map(seed => [seed.id, needs.get(seed.id) ?? 0]))
          const seedSnapshots = new Map(seeds.map(seed => [seed.id, seed]))
          let generated: any[] = []
          addCalls()
          try {
            const result = await this.ai.generateSimilarQuestions({ spaceId, sourceName, seeds, perSeed: per, batchId })
            generated = Array.isArray(result?.data) ? result.data : []
          } catch (error: any) {
            recordError(state.similar!, error)
            state.similar!.failed = (state.similar!.failed ?? 0) + seeds.length
            persist()
            continue
          }
          for (const item of generated) {
            const parentId = String(item?.parentQuestionId ?? '')
            const remaining = batchNeeds.get(parentId)
            if (!item || !parentId || remaining === undefined) {
              state.similar!.failed = (state.similar!.failed ?? 0) + 1
              if (!state.similar!.error) state.similar!.error = 'AI 返回了无法归属到本批原题的相似题。'
              if (!state.error) state.error = state.similar!.error
              continue
            }
            if (remaining <= 0) continue
            const seed = seedSnapshots.get(parentId)
            let freshParent: Question
            try { freshParent = this.store.getQuestion(spaceId, parentId) } catch {
              state.similar!.failed = (state.similar!.failed ?? 0) + 1
              continue
            }
            if (!seed || freshParent.status === 'archived' || freshParent.updatedAt !== seed.updatedAt) {
              state.similar!.failed = (state.similar!.failed ?? 0) + 1
              continue
            }
            try {
              const created = this.store.createQuestion({ ...item, spaceId })
              if (created.duplicate) {
                state.similar!.duplicates = (state.similar!.duplicates ?? 0) + 1
              } else {
                state.similar!.created = (state.similar!.created ?? 0) + 1
                batchNeeds.set(parentId, remaining - 1)
                needs.set(parentId, remaining - 1)
              }
            } catch (error: any) {
              recordError(state.similar!, error)
              state.similar!.failed = (state.similar!.failed ?? 0) + 1
            }
          }
          persist()
        }
      }

      const recomputed = this.recomputeImportEnrichmentStats(spaceId, batchId, state!)
      state = recomputed.enrichment
      const remainingClassification = recomputed.remainingClassification
      const remainingAnswers = recomputed.remainingAnswers
      const remainingSimilar = recomputed.remainingSimilar
      const hasBlockingIssue = stopped
      const needsRetry = (remainingClassification + remainingAnswers + remainingSimilar) > 0
      const finishedAt = nowIso()
      const finalState = hasBlockingIssue || needsRetry ? 'partial' : 'done'
      if (finalState === 'done') state.error = undefined
      state.state = finalState
      state.stage = 'done'
      state.updatedAt = finishedAt
      state.finishedAt = finishedAt
      state.retryable = needsRetry
      state.message = needsRetry
        ? (state.error ? `部分补全项未完成，可重试补齐：${state.error}` : '部分补全项未完成，可重试补齐')
        : (finalState === 'partial' ? `AI 自动补全部分完成：${state.error ?? '存在未完成的调用'}` : 'AI 自动补全已完成。')
      persist()
      finalized = true
    } catch (error: any) {
      if (String(error?.code ?? '') === 'IMPORT_NOT_FOUND') { finalized = true; return }
      finalized = true
      await this.failImportEnrichmentQuietly(spaceId, batchId, error)
    } finally {
      if (!finalized && state) await this.failImportEnrichmentQuietly(spaceId, batchId, new Error('AI 补全异常终止'))
    }
  }

  private async runImportConflictRetry(spaceId: string, batchId: string, targetIds: string[]): Promise<void> {
    let state: ImportEnrichment | null = null
    let finalized = false
    try {
      const initialBatch = this.store.getImportBatch(spaceId, batchId)
      state = initialBatch.enrichment ?? null
      if (!state) { finalized = true; return }
      const sourceName = initialBatch.sourceName
      const sourceRow = this.store.db.prepare('SELECT source_text FROM import_batches WHERE id=? AND space_id=?').get(batchId, spaceId) as any
      const answerContext = String(sourceRow?.source_text ?? '').slice(0, 8000)
      const pageMode = initialBatch.inputMode === 'pages'
      const pageChunks = pageMode ? this.store.listImportChunks(batchId) : []
      const pageCache = new Map<number, Array<{ data: Buffer; mediaType: string; name: string }>>()
      const readChunkPages = (chunkIndex: number): Array<{ data: Buffer; mediaType: string; name: string }> => {
        if (!pageMode || chunkIndex < 0) return []
        const cached = pageCache.get(chunkIndex)
        if (cached) return cached
        const chunk = pageChunks.find(item => item.index === chunkIndex)
        const pages: Array<{ data: Buffer; mediaType: string; name: string }> = []
        for (const imagePath of chunk?.attachments ?? []) {
          try {
            const data = fs.readFileSync(imagePath)
            const ext = path.extname(imagePath).toLowerCase()
            const mediaType = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
              : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/png'
            pages.push({ data, mediaType, name: path.basename(imagePath) })
          } catch { /* unreadable page images are skipped */ }
        }
        pageCache.set(chunkIndex, pages)
        return pages
      }
      let stopped = false
      const runAt = nowIso()
      state = {
        ...state,
        state: 'running',
        stage: 'answers',
        startedAt: state.startedAt ?? runAt,
        updatedAt: runAt,
        budgetBlocked: false,
      }
      const persist = (): void => {
        state!.updatedAt = nowIso()
        this.store.setImportEnrichment(spaceId, batchId, state!)
      }
      const addCalls = (): void => { state!.callsUsed = (state!.callsUsed ?? 0) + 1 }
      const recordError = (bucket: { error?: string }, error: unknown): void => {
        const message = importErrorMessage(error).slice(0, 240)
        if (!bucket.error) bucket.error = message
        if (!state!.error) state!.error = message
        if (isAiStopError(error)) stopped = true
      }
      persist()
      const targetSet = new Set(targetIds)
      const candidates = this.store.listImportOwnedQuestions(spaceId, batchId)
        .filter(q => q.status !== 'archived' && q.answerSource === 'ai_conflict' && targetSet.has(q.id))
      await this.runImportEnrichmentAnswerBatches({
        spaceId, batchId, sourceName, answerContext, pageMode, readChunkPages, state: state!,
        candidates, candidateSource: 'ai_conflict', addCalls, recordError, persist,
        isStopped: () => stopped,
      })
      const recomputed = this.recomputeImportEnrichmentStats(spaceId, batchId, state!)
      state = recomputed.enrichment
      const fresh = this.store.listImportOwnedQuestions(spaceId, batchId).filter(q => q.status !== 'archived')
      const remainingTargets = fresh.filter(q => targetSet.has(q.id) && q.answerSource === 'ai_conflict').length
      const hasBlockingIssue = stopped
      const hasError = Boolean(state.error)
      const needsRetry = recomputed.remainingClassification + recomputed.remainingAnswers + recomputed.remainingSimilar > 0
        || remainingTargets > 0 || hasBlockingIssue || hasError
      const finishedAt = nowIso()
      state.state = needsRetry ? 'partial' : 'done'
      state.stage = 'done'
      state.updatedAt = finishedAt
      state.finishedAt = finishedAt
      state.retryable = needsRetry
      if (!needsRetry) state.error = undefined
      state.message = needsRetry
        ? (state.error
            ? `部分冲突题重试未完成，可稍后重试：${state.error}`
            : (remainingTargets > 0
                ? `冲突题重试完成，仍有 ${remainingTargets} 道冲突待人工采用或再次重试。`
                : '部分补全项未完成，可重试补齐'))
        : '冲突题重试完成。'
      try {
        this.store.recordAudit(
          spaceId, 'import.enrich.retry.done', `冲突题重试结束：${state.state}`,
          {
            batchId, questionIds: targetIds, state: state.state,
            resolved: Math.max(0, targetIds.length - remainingTargets), remainingTargets,
            budgetBlocked: false, callsUsed: state.callsUsed ?? 0,
          },
          'import', batchId,
        )
      } catch { /* audit is best-effort for retry completion */ }
      persist()
      finalized = true
    } catch (error: any) {
      if (String(error?.code ?? '') === 'IMPORT_NOT_FOUND') { finalized = true; return }
      finalized = true
      await this.failImportEnrichmentQuietly(spaceId, batchId, error)
      try {
        this.store.recordAudit(
          spaceId, 'import.enrich.retry.failed', `冲突题重试失败：${importErrorMessage(error).slice(0, 160)}`,
          { batchId, questionIds: targetIds, error: importErrorMessage(error).slice(0, 240) },
          'import', batchId,
        )
      } catch { /* audit is best-effort for retry failure */ }
    } finally {
      if (!finalized && state) {
        await this.failImportEnrichmentQuietly(spaceId, batchId, new Error('冲突题重试异常终止'))
        try {
          this.store.recordAudit(
            spaceId, 'import.enrich.retry.failed', '冲突题重试异常终止',
            { batchId, questionIds: targetIds }, 'import', batchId,
          )
        } catch { /* audit is best-effort for retry failure */ }
      }
    }
  }

  private async runImportEnrichmentAnswerBatches(input: {
    spaceId: string
    batchId: string
    sourceName: string
    answerContext: string
    pageMode: boolean
    readChunkPages: (chunkIndex: number) => Array<{ data: Buffer; mediaType: string; name: string }>
    state: ImportEnrichment
    candidates: Question[]
    candidateSource: 'missing' | 'ai_conflict'
    addCalls: () => void
    recordError: (bucket: { error?: string }, error: unknown) => void
    persist: () => void
    isStopped: () => boolean
  }): Promise<void> {
    const { spaceId, batchId, sourceName, answerContext, pageMode, readChunkPages, state, candidates } = input
    const groups = new Map<number, Question[]>()
    for (const q of candidates) {
      const rawIndex = (q.source as any)?.chunkIndex
      const chunkIndex = typeof rawIndex === 'number' && Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : -1
      const group = groups.get(chunkIndex) ?? []
      group.push(q)
      groups.set(chunkIndex, group)
    }
    const batches: Array<{ chunkIndex: number; batchQuestions: Question[] }> = []
    for (const [chunkIndex, group] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
      for (let offset = 0; offset < group.length; offset += 30) {
        batches.push({ chunkIndex, batchQuestions: group.slice(offset, offset + 30) })
      }
    }
    for (const { chunkIndex, batchQuestions } of batches) {
      if (input.isStopped()) break
      const items = batchQuestions.map(q => ({
        id: q.id, content: q.content, type: q.type as QuestionType,
        options: (q.options ?? []).map(o => ({ key: o.key, text: o.text })), subject: q.subject || undefined,
      }))
      const pages = pageMode ? readChunkPages(chunkIndex) : undefined
      const request: any = { spaceId, sourceName, context: pageMode ? '' : answerContext, items, batchId }
      if (pageMode) request.pages = pages
      let passA: any
      let passB: any
      try {
        input.addCalls()
        passA = await this.ai.answerQuestions({ ...request, passLabel: '独立解 A' })
        input.addCalls()
        passB = await this.ai.answerQuestions({ ...request, passLabel: '独立解 B' })
      } catch (error: any) {
        input.recordError(state.answers!, error)
        state.answers!.unresolved = Math.max(0, state.answers!.total - state.answers!.filled - state.answers!.conflicts)
        input.persist()
        continue
      }
      const mapA = new Map((passA?.data ?? []).map((item: any) => [String(item.id), item]))
      const mapB = new Map((passB?.data ?? []).map((item: any) => [String(item.id), item]))
      let stopAnswers = false
      for (const q of batchQuestions) {
        if (input.isStopped()) { stopAnswers = true; break }
        const first: any = mapA.get(q.id)
        const second: any = mapB.get(q.id)
        if (!first?.solvable || !second?.solvable || !first.answer || !second.answer) continue
        const subjective = SUBJECTIVE_QUESTION_TYPES.includes(q.type as QuestionType)
        let agree = false
        let judgeReason = ''
        if (subjective) {
          const textA = first.answer.answerText || String((first.answer.answer as any)?.reference ?? '') || first.reasoning || JSON.stringify(first.answer.answer ?? {})
          const textB = second.answer.answerText || String((second.answer.answer as any)?.reference ?? '') || second.reasoning || JSON.stringify(second.answer.answer ?? {})
          input.addCalls()
          try {
            const judged = await this.ai.judgeAnswerAgreement({
              spaceId, content: q.content, type: q.type as QuestionType, first: textA, second: textB, batchId,
            })
            agree = Boolean(judged?.data?.agree)
            judgeReason = String(judged?.data?.reason ?? '')
          } catch (error: any) {
            input.recordError(state.answers!, error)
            if (isAiStopError(error)) { stopAnswers = true; break }
            continue
          }
        } else {
          agree = this.objectiveAnswersAgree(q.type as QuestionType, first.answer, second.answer)
        }
        const confidence = Math.round(Math.max(0, Math.min(Number(first.confidence) || 0, Number(second.confidence) || 0)) * 100) / 100
        let fresh: Question
        try { fresh = this.store.getQuestion(spaceId, q.id) } catch { continue }
        if (fresh.status === 'archived' || fresh.updatedAt !== q.updatedAt) continue
        if (fresh.answerSource !== input.candidateSource) continue
        try {
          if (agree) {
            this.store.updateQuestion(spaceId, q.id, {
              answer: first.answer.answer,
              answerText: first.answer.answerText || first.reasoning?.slice(0, 200) || '',
              explanation: q.explanation?.trim() ? q.explanation : (first.answer.explanation || first.reasoning || ''),
              answerSource: 'ai_verified',
              answerStatus: 'ready',
              answerConfidence: confidence,
              answerVerifiedAt: nowIso(),
              answerReasoning: first.reasoning || first.answer.explanation || '',
              status: subjective && confidence < 0.85 ? 'needs_review' : 'active',
            })
            state.answers!.filled = (state.answers!.filled ?? 0) + 1
          } else {
            this.store.updateQuestion(spaceId, q.id, {
              answerSource: 'ai_conflict',
              answerStatus: 'conflict',
              answerConfidence: confidence,
              answerVerifiedAt: nowIso(),
              answerDraft: JSON.stringify({
                first: { answer: first.answer.answer, answerText: first.answer.answerText, confidence: first.confidence, evidence: first.evidence, reasoning: first.reasoning },
                second: { answer: second.answer.answer, answerText: second.answer.answerText, confidence: second.confidence, evidence: second.evidence, reasoning: second.reasoning },
                judgeReason: judgeReason || undefined,
              }).slice(0, 6000),
              status: 'needs_review',
            })
            state.answers!.conflicts = (state.answers!.conflicts ?? 0) + 1
          }
        } catch (error: any) {
          input.recordError(state.answers!, error)
        }
      }
      state.answers!.unresolved = Math.max(0, state.answers!.total - state.answers!.filled - state.answers!.conflicts)
      input.persist()
      if (stopAnswers || input.isStopped()) break
    }
    state.answers!.unresolved = Math.max(0, state.answers!.total - state.answers!.filled - state.answers!.conflicts)
    input.persist()
  }

  private importDirectoryState(batchId: string): { exists: boolean; target: string; warning?: string } {
    const root = path.resolve(this.dataDir, 'imports')
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(batchId)) {
      return { exists: false, target: '', warning: '批次标识包含不安全字符，未清理导入文件。' }
    }
    const target = path.resolve(root, batchId)
    const relative = path.relative(root, target)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      return { exists: false, target: '', warning: '导入目录不在安全范围内，未清理导入文件。' }
    }
    let rootStat: fs.Stats
    try {
      rootStat = fs.lstatSync(root)
    } catch (error: any) {
      if (error?.code === 'ENOENT') return { exists: false, target }
      return { exists: false, target, warning: `无法检查导入目录：${String(error?.message ?? error).slice(0, 160)}` }
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return { exists: false, target, warning: '导入根目录不是普通目录，已跳过清理。' }
    }
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(target)
    } catch (error: any) {
      if (error?.code === 'ENOENT') return { exists: false, target }
      return { exists: false, target, warning: `无法检查导入目录：${String(error?.message ?? error).slice(0, 160)}` }
    }
    if (stat.isSymbolicLink()) return { exists: false, target, warning: '导入目录是符号链接，已跳过清理。' }
    if (!stat.isDirectory()) return { exists: false, target, warning: '导入路径不是目录，已跳过清理。' }
    return { exists: true, target }
  }

  private removeImportDirectoryForDeletion(batchId: string): { filesRemoved: boolean; warnings: string[] } {
    const state = this.importDirectoryState(batchId)
    const warnings = state.warning ? [state.warning] : []
    if (!state.exists || !state.target) return { filesRemoved: false, warnings }
    try {
      fs.rmSync(state.target, { recursive: true, force: true })
      return { filesRemoved: true, warnings }
    } catch (error: any) {
      warnings.push(`清理导入文件失败：${String(error?.message ?? error).slice(0, 160)}`)
      return { filesRemoved: false, warnings }
    }
  }

  private assertImportNotBusy(batchId: string): void {
    if (this.importJobHandles.has(batchId)) {
      throw new LearnError('IMPORT_BUSY', '任务仍在运行，请先取消并等待收尾……', { batchId })
    }
    if (this.importEnrichmentHandles.has(batchId)) {
      throw new LearnError('IMPORT_BUSY', 'AI 自动补全正在后台进行，请等待完成后再试……', { batchId })
    }
  }

  private getImportDeletionImpact(spaceId: string, batchId: string): ImportDeleteImpact {
    const batch = this.store.getImportBatch(spaceId, batchId)
    const files = this.importDirectoryState(batchId)
    const impact = this.store.getImportDeleteImpact(spaceId, batchId, files.exists)
    if (files.warning && !impact.messages.includes(files.warning)) impact.messages.push(files.warning)
    const extractionBusy = this.importJobHandles.has(batchId) || ['queued', 'analyzing', 'answering', 'paused'].includes(batch.status)
    const enrichmentBusy = this.importEnrichmentHandles.has(batchId)
    const busy = extractionBusy || enrichmentBusy
    if (busy) {
      impact.canDeleteRecord = false
      impact.canDeleteContent = false
      impact.canUndo = false
      const message = extractionBusy
        ? '任务仍在运行/暂停中，请先取消并等待收尾。'
        : 'AI 自动补全正在后台进行，请等待完成后再删除或撤销。'
      if (!impact.messages.includes(message)) impact.messages.push(message)
    }
    return impact
  }

  private deleteImportRecord(spaceId: string, batchId: string, removeContent: boolean): ImportDeleteResult {
    const batch = this.store.getImportBatch(spaceId, batchId)
    this.assertImportNotBusy(batchId)
    if (['queued', 'analyzing', 'answering', 'paused'].includes(batch.status)) {
      throw new LearnError('IMPORT_BUSY', '任务仍在运行/暂停中，请先取消并等待收尾……', { batchId })
    }
    const base: any = this.store.deleteImportRecord(spaceId, batchId, removeContent === true)
    const cleanup = this.removeImportDirectoryForDeletion(batchId)
    const warnings = [...new Set([...(Array.isArray(base?.warnings) ? base.warnings : []), ...cleanup.warnings])]
    if (cleanup.warnings.length > 0) {
      try {
        this.store.recordAudit(
          spaceId, 'import.file_cleanup', `导入记录已删除，但导入文件清理未完成：${batch.sourceName}`,
          { batchId, warnings: cleanup.warnings }, 'import', batchId,
        )
      } catch (error: any) {
        console.warn(`[ds-learn] import file cleanup audit failed: ${String(error?.message ?? error).slice(0, 200)}`)
      }
    }
    return {
      ...base,
      ok: true,
      batchId,
      filesRemoved: cleanup.filesRemoved,
      warnings,
    }
  }

  async dispatch(method: string, rawParams: unknown): Promise<any> {
    const p: any = rawParams && typeof rawParams === 'object' ? rawParams : {}
    const requireObject = (key: string): void => {
      if (!p[key] || typeof p[key] !== 'object' || Array.isArray(p[key])) {
        throw new LearnError('BAD_REQUEST', `参数 ${key} 格式不正确。`)
      }
    }
    if (method === 'quizzes.submit') requireObject('submission')
    else if (method === 'quizzes.create') requireObject('config')
    else if (method === 'questions.create' || method === 'graph.createNode') requireObject('input')
    else if (method === 'questions.update' || method === 'graph.updateNode' || method === 'settings.update' || method === 'spaces.update') requireObject('patch')
    else if (method === 'graph.createEdge') requireObject('input')
    else if (method === 'knowledge.update') requireObject('patch')
    else if (method === 'graph.updateEdge') requireObject('patch')
    switch (method) {
      case 'app.bootstrap': return this.bootstrap()
      case 'tags.select': return { activeTag: this.store.setActiveTag(String(p.tag ?? '')) }
      case 'tags.usage': return this.store.listTagUsage(this.getSpaceId(p))
      case 'tags.rename': return this.store.renameTag(this.getSpaceId(p), p.from, p.to)
      case 'tags.delete': return this.store.deleteTag(this.getSpaceId(p), p.tag)
      case 'sessions.meta': return this.store.listSessionMeta(this.getSpaceId(p))
      case 'sessions.tag': return this.store.tagSession(this.getSpaceId(p), String(p.sessionId ?? ''), p.tags ?? [], p.title)
      case 'sessions.organize': return this.organizeSession({
        spaceId: this.getSpaceId(p), text: p.text, sessionId: p.sessionId,
        sessionTitle: p.title ?? p.sessionTitle, turn: p.turn, source: 'manual',
      })
      case 'knowledge.list': {
        const spaceId = this.getSpaceId(p)
        return this.store.listKnowledgeDocs(spaceId)
      }
      case 'knowledge.get': return this.store.getKnowledgeDoc(this.getSpaceId(p), String(p.id ?? ''))
      case 'knowledge.import': throw new LearnError('IMPORT_CENTER_ONLY', '知识库导入已统一到导入中心：请从导入中心导入资料、题目和知识点。')
      case 'knowledge.update': return this.store.updateKnowledgeDoc(this.getSpaceId(p), String(p.id ?? ''), p.patch ?? {})
      case 'knowledge.deleteImpact': return this.store.getKnowledgeDocDeleteImpact(this.getSpaceId(p), String(p.id ?? ''))
      case 'knowledge.delete': {
        const result: any = this.store.deleteKnowledgeDoc(this.getSpaceId(p), String(p.id ?? ''))
        return result && typeof result === 'object' ? { ...result, ok: true } : { ok: true }
      }
      case 'knowledge.generateQuestions': throw new LearnError('IMPORT_CENTER_ONLY', '知识库题目生成已统一到导入中心：请从导入中心重新导入资料，在预览中确认题目和知识点后再提交。')
      case 'knowledge.generateHandout': return this.generateHandout(this.getSpaceId(p), p)
      case 'knowledge.search': {
        const spaceId = this.getSpaceId(p)
        const tag = String(p.tag ?? '').trim() || this.store.getActiveTag()
        return this.store.searchKnowledge(spaceId, String(p.query ?? ''), tag ? [tag] : undefined, Number(p.limit) || 5)
      }

      case 'spaces.create': {
        const space = this.store.createSpace({ name: p.name, subjectTags: p.subjectTags, description: p.description, color: p.color })
        return this.ensureSpaceWorkspace(space)
      }
      case 'spaces.update': {
        const space = this.store.updateSpace(String(p.id ?? ''), p.patch ?? {})
        if (space.workspaceId) { try { await this.bridge?.rename?.(space) } catch { /* ignore DSH title conflict */ } }
        return space
      }
      case 'spaces.delete': {
        this.store.deleteSpace(String(p.id ?? ''))
        return { ok: true }
      }
      case 'spaces.select': {
        this.store.getSpace(String(p.id ?? ''))
        return this.store.setActiveSpace(String(p.id))
      }
      case 'spaces.ensureWorkspace': {
        return this.ensureSpaceWorkspace(this.store.getSpace(String(p.id ?? '')), true)
      }
      case 'spaces.workspaceStatus': {
        return this.workspaceStatus(this.getSpaceId(p))
      }
      case 'spaces.workspaceOptions': {
        return this.workspaceOptions(this.getSpaceId(p))
      }
      case 'spaces.attachWorkspace': {
        return this.attachWorkspace(this.getSpaceId(p), String(p.workspaceId ?? ''))
      }

      case 'questions.list': {
        const spaceId = this.getSpaceId(p)
        return this.store.listQuestions(spaceId, p.filters ?? {})
      }
      case 'questions.get': {
        const spaceId = this.getSpaceId(p)
        return this.store.getQuestion(spaceId, String(p.id ?? ''))
      }
      case 'questions.create': {
        const spaceId = this.getSpaceId(p)
        const activeTag = this.store.getActiveTag()
        const input: QuestionInput = { ...(p.input ?? {}), spaceId }
        if (activeTag && !input.sessionId) input.tags = [...new Set([...normalizeTags(input.tags ?? []), activeTag])]
        return this.store.createQuestion(input)
      }
      case 'questions.update': {
        const spaceId = this.getSpaceId(p)
        return this.store.updateQuestion(spaceId, String(p.id ?? ''), p.patch ?? {})
      }
      case 'questions.archive': return this.store.archiveQuestion(this.getSpaceId(p), String(p.id ?? ''))
      case 'questions.restore': return this.store.restoreQuestion(this.getSpaceId(p), String(p.id ?? ''))
      case 'questions.deleteImpact': return this.store.getQuestionDeleteImpact(this.getSpaceId(p), String(p.id ?? ''))
      case 'questions.delete': {
        const result: any = this.store.deleteQuestion(this.getSpaceId(p), String(p.id ?? ''))
        return result && typeof result === 'object' ? { ...result, ok: true } : { ok: true }
      }
      case 'questions.adoptConflict': {
        const spaceId = this.getSpaceId(p)
        const candidate = String(p.candidate ?? '')
        if (candidate !== 'first' && candidate !== 'second') {
          throw new LearnError('BAD_REQUEST', '候选答案只能是 first 或 second。')
        }
        return this.store.adoptConflictAnswer(spaceId, String(p.id ?? ''), candidate)
      }
      case 'questions.autoConfirm': {
        const spaceId = this.getSpaceId(p)
        return this.autoConfirmQuestions(spaceId, p.includeConflicts !== false)
      }
      case 'questions.backfillWrongKnowledge': {
        const spaceId = this.getSpaceId(p)
        const limit = p.limit === undefined ? undefined : Number(p.limit)
        return this.backfillWrongKnowledge(spaceId, limit)
      }
      case 'explanations.get': {
        const spaceId = this.getSpaceId(p)
        return this.getExplanation(spaceId, p.target as ExplanationTarget)
      }
      case 'explanations.generate': {
        const spaceId = this.getSpaceId(p)
        return this.generateExplanation(spaceId, p.target as ExplanationTarget, p.force === true)
      }
      case 'questions.attempt': {
        const spaceId = this.getSpaceId(p)
        return this.store.recordAttempt(spaceId, p.input)
      }

      case 'quizzes.create': {
        const spaceId = this.getSpaceId(p)
        return this.createQuiz(spaceId, p.config as QuizConfig)
      }
      case 'quizzes.get': return this.store.getQuiz(this.getSpaceId(p), String(p.id ?? ''))
      case 'quizzes.list': return this.store.listQuizzes(this.getSpaceId(p))
      case 'quizzes.saveDraft': return this.store.saveQuizDraft(
        this.getSpaceId(p), String(p.id ?? ''), p.answers ?? {}, p.meta as QuizDraftMeta | undefined,
      )
      case 'quizzes.submit': {
        const spaceId = this.getSpaceId(p)
        const quizId = String(p.id ?? '')
        let quiz = this.store.submitQuiz(spaceId, quizId, p.submission as QuizSubmission)
        if (quiz.mode === 'smart' && (quiz.report?.pendingCount ?? 0) > 0) {
          try {
            quiz = await this.gradePendingQuiz(spaceId, quizId)
          } catch (error: any) {
            // Unexpected failures must still return any grades persisted through onGrade.
            quiz = this.store.getQuiz(spaceId, quizId, { expire: false })
            const warning = `AI 批改中断：${String(error?.message ?? error).slice(0, 180)}`
            quiz = this.annotateQuizGradingWarning(spaceId, quizId, `${quiz.report?.pendingCount ?? 0} 道题仍待批改；${warning}`)
            this.noteAiWarning(spaceId, 'quiz.grade', `测验批改警告：${warning}`, { quizId }, 'quiz', quizId)
          }
        }
        return quiz
      }
      case 'quizzes.analyze': return this.analyzeQuiz(this.getSpaceId(p), String(p.id ?? ''), p.force === true)
      case 'quizzes.regrade': {
        const spaceId = this.getSpaceId(p)
        return this.store.regradeQuizItem(
          spaceId, String(p.quizId ?? ''), String(p.itemId ?? ''), Number(p.score),
          String(p.feedback ?? ''), Array.isArray(p.errorTags) ? p.errorTags.map(String) : undefined,
        )
      }

      case 'graph.get': return this.store.getGraphPayload(this.getSpaceId(p), { sessionId: p.sessionId ? String(p.sessionId) : undefined, includePending: Boolean(p.includePending) })
      case 'graph.node': return this.store.getNodeDetail(this.getSpaceId(p), String(p.nodeId ?? ''))
      case 'graph.createNode': {
        const spaceId = this.getSpaceId(p)
        const activeTag = this.store.getActiveTag()
        const input: any = { ...(p.input ?? {}), spaceId }
        if (activeTag) input.tags = [...new Set([...normalizeTags(input.tags ?? []), activeTag])]
        return this.store.createNode(input)
      }
      case 'graph.updateNode': return this.store.updateNode(this.getSpaceId(p), String(p.nodeId ?? ''), p.patch ?? {})
      case 'graph.deleteNodeImpact': return this.store.getNodeDeleteImpact(this.getSpaceId(p), String(p.nodeId ?? ''))
      case 'graph.deleteNode': {
        const result: any = this.store.deleteNode(this.getSpaceId(p), String(p.nodeId ?? ''))
        return result && typeof result === 'object' ? { ...result, ok: true } : { ok: true }
      }
      case 'graph.createEdge': return this.store.createEdge({ ...(p.input ?? {}), spaceId: this.getSpaceId(p) })
      case 'graph.updateEdge': return this.store.updateEdge(this.getSpaceId(p), String(p.edgeId ?? ''), p.patch ?? {})
      case 'graph.deleteEdgeImpact': return this.store.getEdgeDeleteImpact(this.getSpaceId(p), String(p.edgeId ?? ''))
      case 'graph.deleteEdge': {
        const result: any = this.store.deleteEdge(this.getSpaceId(p), String(p.edgeId ?? ''))
        return result && typeof result === 'object' ? { ...result, ok: true } : { ok: true }
      }

      case 'today.get': return this.store.getToday(this.getSpaceId(p))
      case 'report.get': return this.store.getReport(this.getSpaceId(p))
      case 'settings.update': return this.store.updateSettings(p.patch ?? {})

      case 'imports.list': {
        const spaceId = this.getSpaceId(p)
        return this.store.listImportBatches(spaceId).map(job => this.importJobView(spaceId, job))
      }
      case 'imports.listPage': {
        const spaceId = this.getSpaceId(p)
        const page = this.store.listImportBatchesPage(spaceId, { limit: p.limit, cursor: p.cursor })
        return { ...page, items: page.items.map(job => this.importJobView(spaceId, job)) }
      }
      case 'imports.capabilities': {
        this.getSpaceId(p)
        return this.importRenderer.getImportCapabilities(this.ctx)
      }
      case 'imports.uploadChunk': return this.acceptImportUploadChunk(p)
      case 'imports.cancelUpload': return this.cancelImportUpload(p)
      case 'imports.start': return this.startImportJob(this.getSpaceId(p), p)
      case 'imports.job': return this.getImportJob(this.getSpaceId(p), String(p.jobId ?? ''))
      case 'imports.control': return this.controlImportJob(this.getSpaceId(p), String(p.jobId ?? ''), String(p.action ?? ''))
      case 'imports.preview': {
        const spaceId = this.getSpaceId(p)
        return this.previewImport(spaceId, p)
      }
      case 'imports.commit': {
        const spaceId = this.getSpaceId(p)
        const batchId = String(p.batchId ?? '')
        if (p.generateAiSimilar !== undefined && typeof p.generateAiSimilar !== 'boolean') {
          throw new LearnError('BAD_REQUEST', 'generateAiSimilar 必须是布尔值。')
        }
        const result = await this.commitImportJob(spaceId, batchId, p.selected, Boolean(p.allowPartial))
        if (result.batch.status === 'committed') {
          try {
            result.batch = this.maybeStartImportEnrichment(spaceId, batchId, p.generateAiSimilar === false ? 0 : 1, false)
          } catch (error: any) {
            this.noteAiWarning(spaceId, 'import.enrich', `导入已提交，但 AI 补全启动失败：${importErrorMessage(error).slice(0, 200)}`, { batchId }, 'import', batchId)
          }
        }
        return result
      }
      case 'imports.repairSource': {
        const spaceId = this.getSpaceId(p)
        const batchId = String(p.batchId ?? '')
        return this.repairImportSource(spaceId, batchId)
      }
      case 'imports.enrich': {
        const spaceId = this.getSpaceId(p)
        const batchId = String(p.batchId ?? '').trim()
        if (!batchId) throw new LearnError('BAD_REQUEST', '缺少导入批次。')
        let per = 1
        if (p.similarPerQuestion !== undefined && p.similarPerQuestion !== null) {
          if (typeof p.similarPerQuestion !== 'number' || !Number.isFinite(p.similarPerQuestion) || !Number.isInteger(p.similarPerQuestion)) {
            throw new LearnError('BAD_REQUEST', 'similarPerQuestion 必须是 0–3 的整数。')
          }
          per = Math.max(0, Math.min(3, p.similarPerQuestion))
        }
        return this.maybeStartImportEnrichment(spaceId, batchId, per, true)
      }
      case 'imports.retryConflicts': {
        const spaceId = this.getSpaceId(p)
        const batchId = String(p.batchId ?? '').trim()
        if (!batchId) throw new LearnError('BAD_REQUEST', '缺少导入批次。')
        return this.startImportConflictRetry(spaceId, batchId, p.questionIds)
      }
      case 'imports.deleteImpact': return this.getImportDeletionImpact(this.getSpaceId(p), String(p.batchId ?? ''))
      case 'imports.delete': return this.deleteImportRecord(this.getSpaceId(p), String(p.batchId ?? ''), p.removeContent === true)
      case 'imports.undo': {
        const spaceId = this.getSpaceId(p)
        const batchId = String(p.batchId ?? '')
        this.store.getImportBatch(spaceId, batchId)
        this.assertImportNotBusy(batchId)
        this.store.undoImport(spaceId, batchId)
        return { ok: true }
      }

      case 'files.upload': return this.uploadFile(p.spaceId, p)

      case 'ai.status': return this.ai.status()
      case 'ai.budget': return this.store.getAiBudgetInfo()
      case 'ai.jobs': return this.store.listAiJobs(this.getSpaceId(p))
      case 'backup.export': return this.backup(this.getSpaceId(p))
      default:
        throw new LearnError('UNKNOWN_METHOD', `未知操作：${method}`)
    }
  }
}
