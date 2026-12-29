import { createHash, randomUUID } from 'node:crypto'
import type {
  AIJob, AiBudgetInfo, AiTokenUsage, AnswerSpec, Attempt, AttemptAnswer, AttemptContext, AttemptInput, BootstrapPayload, Confidence,
  EdgeRelation, GraphPayload, ImportBatch, ImportEnrichment, ImportPreview, KnowledgeDelta, KnowledgeEdge, KnowledgeEdgeInput,
  ImportBatchPage, ImportChunkFailure,
  GraphEdgeDeleteImpact, GraphNodeDeleteImpact, ImportDeleteBlocker, ImportDeleteImpact,
  KnowledgeDeleteImpact, KnowledgeDeleteResult, QuestionDeleteImpact, QuestionDeleteResult,
  KnowledgeNode, KnowledgeNodeInput, MasteryEvidence, MasteryView, NodeDetail, NodeKind, Question, QuestionInput,
  ExplanationDoc, ExplanationResult, QuestionOption, QuestionStats, QuestionType, Quiz, QuizConfig, QuizDraftMeta,
  QuizMode, QuizQuestionView, QuizReport, WrongKnowledgeBackfillResult,
  TagMutationCounts, TagMutationResult, TagUsage,
  QuizResultItem, QuizSubmission, QuizStatus, ReportPayload, Settings, SourceRef, Space, TodayPayload, WrongState,
  SessionMeta, KnowledgeDoc, KnowledgeDocSummary, KnowledgeChunk, KnowledgeSearchHit,
} from '../shared/types.ts'
import { coerceSettings, SETTINGS_KEYS } from '../shared/defaults.ts'
import { deriveWrongState, gradeObjective, parseBoolean } from '../shared/grading.ts'
import { answerSpecHasContent, answerTextFromSpec, parseChoiceKeys, validateQuestionAnswer } from '../shared/answer-contract.ts'
import type { AnswerValidation } from '../shared/answer-contract.ts'
import { buildMasteryEvidence, computeMastery, wrongStatesByQuestion } from '../shared/mastery.ts'
import { calculateAiCost, roundAiCost } from '../shared/ai-pricing.ts'
import {
  clamp, dayKey, fingerprint, normalizeQuestionType, normalizeStemAndOptions,
  normalizeTags, nowIso, pickSubjectColor, shortDate,
} from '../shared/util.ts'
import { bool, inTransaction, json, openDatabase, type Db } from './db.ts'

export class LearnError extends Error {
  code: string
  details?: unknown

  constructor(code: string, message: string, details?: unknown) {
    super(message)
    this.name = 'LearnError'
    this.code = code
    this.details = details
  }
}

type Row = Record<string, any>
const IMPORT_ACTIVE_STATUSES = new Set(['queued', 'analyzing', 'answering', 'paused'])

interface ImportOwnedItems {
  questions: string[]
  nodes: string[]
  edges: string[]
  documents: string[]
}

type ImportLiveCounts = { questions: number; nodes: number; edges: number; documents: number }

interface ImportDeleteContentResult {
  counts: ImportLiveCounts
  clearedAnswerRefs: number
  detachedChildren: number
  historyCleaned: {
    attempts: number
    wrongAttempts: number
    quizItems: number
    deletedQuizzes: number
    rebuiltQuizzes: number
  }
}

const QUESTION_TYPE_ORDER: QuestionType[] = ['single', 'multiple', 'true_false', 'fill', 'numeric', 'short', 'calculation', 'essay']
const QUESTION_TYPE_RANK = new Map(QUESTION_TYPE_ORDER.map((type, index) => [type, index]))

/** Stable type grouping for quiz delivery. Unknown legacy types stay last. */
function sortQuizQuestionsByType(questions: Question[]): Question[] {
  return questions
    .map((question, index) => ({ question, index }))
    .sort((a, b) => {
      const rankA = QUESTION_TYPE_RANK.get(a.question.type) ?? QUESTION_TYPE_ORDER.length
      const rankB = QUESTION_TYPE_RANK.get(b.question.type) ?? QUESTION_TYPE_ORDER.length
      return rankA - rankB || a.index - b.index
    })
    .map(entry => entry.question)
}
const MAX_IMPORT_CHUNK_FAILURES = 20
const DAY_MS = 86_400_000

/** Review spacing grows with mastery; halfLifeDays scales the whole schedule. */
function reviewIntervalDays(value: number, halfLifeDays: number): number {
  const factor = value >= 80 ? 1 : value >= 62 ? 0.25 : value >= 45 ? 0.1 : 0.03
  return Math.max(1, Math.round(Math.max(1, halfLifeDays) * factor))
}
const IMPORT_BATCH_PRIORITY_SQL = `CASE
  WHEN status IN ('queued', 'analyzing', 'answering') THEN 0
  WHEN status IN ('failed', 'partial', 'blocked') THEN 1
  WHEN status = 'cancelled' AND json_valid(progress) = 1
    AND COALESCE(json_extract(progress, '$.analyzedChunks'), 0) > 0 THEN 1
  WHEN status = 'preview_ready' AND json_valid(progress) = 1 AND (
    (json_type(progress, '$.failedChunks') = 'array' AND json_array_length(progress, '$.failedChunks') > 0)
    OR (json_type(progress, '$.blockedChunks') = 'array' AND json_array_length(progress, '$.blockedChunks') > 0)
    OR json_extract(progress, '$.budgetBlocked') = 1
    OR json_extract(progress, '$.budgetBlocked') = 'true'
  ) THEN 1
  WHEN status IN ('preview_ready', 'preview') THEN 2
  ELSE 3 END`

interface LightImportChunk {
  index: number
  status: string
  error: string | null
  attachments: string[]
}

interface ImportBatchRuntime {
  totalChunks: number
  doneChunks: number
  failedChunks: number
  blockedChunks: number
  pendingChunks: number
  failures: ImportChunkFailure[]
  retryAttachments: boolean
}

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasAttemptAnswer(answer: AttemptAnswer | null | undefined): boolean {
  if (!answer || typeof answer !== 'object') return false
  if (Array.isArray(answer.choice)) {
    if (answer.choice.some(item => String(item).trim() !== '')) return true
  } else if (typeof answer.choice === 'string' && answer.choice.trim() !== '') {
    return true
  }
  if (typeof answer.boolean === 'boolean') return true
  if (typeof answer.text === 'string' && answer.text.trim() !== '') return true
  return Array.isArray(answer.images) && answer.images.length > 0
}

function quizQuestionBlocked(answerSource: unknown, answerStatus: unknown): boolean {
  return answerSource === 'missing' || answerSource === 'ai_conflict' || answerStatus === 'conflict'
}

function adoptableConflictAnswer(answer: unknown): answer is AnswerSpec {
  if (!isRecord(answer)) return false
  if (Array.isArray(answer.choice)) {
    if (answer.choice.some((item: unknown) => String(item).trim() !== '')) return true
  } else if (typeof answer.choice === 'string' && answer.choice.trim() !== '') {
    return true
  }
  if (Array.isArray(answer.accepted) && answer.accepted.some((item: unknown) => String(item).trim() !== '')) return true
  if (typeof answer.reference === 'string' && answer.reference.trim() !== '') return true
  return typeof answer.value === 'number' && Number.isFinite(answer.value)
}

function conflictAnswerDisplayText(answer: AnswerSpec): string {
  if (Array.isArray(answer.choice)) return answer.choice.join('、')
  if (answer.choice !== undefined && answer.choice !== null) return String(answer.choice)
  if (Array.isArray(answer.accepted) && answer.accepted.length > 0) return answer.accepted.join('、')
  if (answer.reference?.trim()) return answer.reference.trim()
  if (answer.value !== undefined) return `${answer.value}${answer.unit ? ` ${answer.unit}` : ''}`
  return ''
}

function normalizeQuizDraftMeta(meta: QuizDraftMeta | undefined): QuizDraftMeta {
  const out: QuizDraftMeta = {}
  if (!isRecord(meta)) return out
  if (isRecord(meta.confidence)) {
    const confidence: Record<string, Confidence> = {}
    for (const [qid, value] of Object.entries(meta.confidence)) {
      if (value === 'sure' || value === 'unsure' || value === 'guess') confidence[qid] = value
    }
    out.confidence = confidence
  }
  if (isRecord(meta.hintsUsed)) {
    const hintsUsed: Record<string, number> = {}
    for (const [qid, value] of Object.entries(meta.hintsUsed)) {
      const number = Number(value)
      if (Number.isFinite(number) && number >= 0) hintsUsed[qid] = Math.trunc(number)
    }
    out.hintsUsed = hintsUsed
  }
  if (isRecord(meta.durationMs)) {
    const durationMs: Record<string, number> = {}
    for (const [qid, value] of Object.entries(meta.durationMs)) {
      const number = Number(value)
      if (Number.isFinite(number) && number >= 0) durationMs[qid] = Math.round(number)
    }
    out.durationMs = durationMs
  }
  return out
}

function stableJsonValue(value: unknown): any {
  if (Array.isArray(value)) return value.map(stableJsonValue)
  if (isRecord(value)) {
    const out: Record<string, any> = {}
    for (const key of Object.keys(value).sort()) out[key] = stableJsonValue(value[key])
    return out
  }
  return value
}

function stableJson(value: unknown): string {
  return JSON.stringify(stableJsonValue(value))
}

function normalizeKnowledgeName(value: unknown): string {
  return String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
}

function normalizeKnowledgeAliases(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  return [...new Set(values.map(normalizeKnowledgeName).filter(Boolean))]
}

function knowledgeInputHash(question: Question): string {
  const snapshot = {
    content: question.content,
    type: question.type,
    options: question.options,
    answer: question.answer,
    answerText: question.answerText,
    explanation: question.explanation,
    subject: question.subject,
    tags: [...new Set(question.tags.map(tag => String(tag).trim()).filter(Boolean))].sort(),
  }
  return createHash('sha256').update(stableJson(snapshot)).digest('hex')
}

function replaceTagInList(value: unknown, from: string, to: string): { tags: string[]; changed: boolean } {
  const tags = normalizeTags(value)
  if (!tags.includes(from)) return { tags, changed: false }
  return { tags: normalizeTags(tags.map(tag => tag === from ? to : tag)), changed: true }
}

function removeTagFromList(value: unknown, tag: string): { tags: string[]; changed: boolean } {
  const tags = normalizeTags(value)
  if (!tags.includes(tag)) return { tags, changed: false }
  return { tags: normalizeTags(tags.filter(item => item !== tag)), changed: true }
}

function normalizeTagInput(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') return ''
  return normalizeTags([value])[0] ?? ''
}

function migrateProposalTags(value: unknown, mode: 'rename' | 'delete', from: string, to = ''): {
  value: any
  changed: boolean
} {
  if (!isRecord(value)) return { value, changed: false }
  const target: any = value
  let changed = false
  const apply = (tags: unknown): string[] | undefined => {
    const next = mode === 'rename' ? replaceTagInList(tags, from, to) : removeTagFromList(tags, from)
    if (!next.changed) return undefined
    changed = true
    return next.tags
  }
  for (const field of ['questions', 'nodes'] as const) {
    const list = target[field]
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (!isRecord(item)) continue
      const next = apply(item.tags)
      if (next !== undefined) item.tags = next
    }
  }
  for (const holder of [target, target.documentPlan]) {
    if (!isRecord(holder) || !Object.hasOwn(holder, 'tags')) continue
    const next = apply(holder.tags)
    if (next !== undefined) holder.tags = next
  }
  return { value: target, changed }
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function nonNegativeNumber(value: unknown): number | undefined {
  const number = finiteNumber(value)
  return number !== undefined && number >= 0 ? number : undefined
}

function cleanString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text ? text : undefined
}

function compactLabel(value: unknown, max = 60): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function numberArray(value: unknown): number[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((item): item is number => typeof item === 'number' && Number.isInteger(item) && item >= 0))]
}

function normalizeTokenUsage(value: unknown): AiTokenUsage | undefined {
  if (!isRecord(value)) return undefined
  const usage: AiTokenUsage = {}
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const) {
    const number = nonNegativeNumber(value[key])
    if (number !== undefined) usage[key] = number
  }
  return Object.keys(usage).length > 0 ? usage : undefined
}

function emptyImportRuntime(): ImportBatchRuntime {
  return { totalChunks: 0, doneChunks: 0, failedChunks: 0, blockedChunks: 0, pendingChunks: 0, failures: [], retryAttachments: false }
}

function parseImportChunkFailure(index: number, error: string | null): ImportChunkFailure {
  const raw = String(error ?? '').trim()
  if (!raw) return { index, message: '分析失败（无错误信息）' }
  const match = /^([A-Z][A-Z0-9_]*):\s*([\s\S]+)$/.exec(raw)
  if (match) return { index, code: match[1]!, message: match[2]!.slice(0, 600) }
  return { index, message: raw.slice(0, 600) }
}

function summarizeImportChunks(chunks: LightImportChunk[]): ImportBatchRuntime {
  const runtime = emptyImportRuntime()
  for (const chunk of chunks) {
    runtime.totalChunks += 1
    if (chunk.status === 'done') runtime.doneChunks += 1
    else if (chunk.status === 'failed') runtime.failedChunks += 1
    else if (chunk.status === 'blocked') runtime.blockedChunks += 1
    else runtime.pendingChunks += 1
    if ((chunk.status === 'failed' || chunk.status === 'blocked')
      && chunk.attachments.some(item => item.trim().length > 0)) runtime.retryAttachments = true
    if ((chunk.status === 'failed' || chunk.status === 'blocked') && runtime.failures.length < MAX_IMPORT_CHUNK_FAILURES) {
      runtime.failures.push(parseImportChunkFailure(chunk.index, chunk.error))
    }
  }
  return runtime
}

function previewHasContent(preview?: ImportPreview | null): boolean {
  if (!preview || typeof preview !== 'object') return false
  if ([preview.questions, preview.nodes, preview.edges, preview.answerKeys].some(items => Array.isArray(items) && items.length > 0)) return true
  return typeof preview.transcript === 'string' && preview.transcript.trim().length > 0
}

/** Split reference documents into paragraph-aligned chunks for retrieval and handout context. */
function chunkKnowledgeText(text: string, maxChars = 1400): Array<{ heading: string; text: string }> {
  const paragraphs = String(text ?? '').replace(/\r\n/g, '\n').split(/\n{2,}/).map(p => p.trim()).filter(Boolean)
  const out: Array<{ heading: string; text: string }> = []
  let buf: string[] = []
  let size = 0
  let heading = ''
  const flush = () => {
    if (buf.length === 0) return
    out.push({ heading, text: buf.join('\n\n') })
    buf = []; size = 0
  }
  for (const para of paragraphs) {
    const m = /^#{1,6}\s+(.+)$/.exec(para.split('\n')[0] ?? '')
    if (m) {
      flush()
      heading = m[1]!.replace(/^#+\s*/, '').trim().slice(0, 120)
    }
    if (para.length > maxChars) {
      flush()
      for (let i = 0; i < para.length; i += maxChars) out.push({ heading, text: para.slice(i, i + maxChars) })
      continue
    }
    if (size + para.length > maxChars) flush()
    buf.push(para); size += para.length + 2
  }
  flush()
  return out.length > 0 ? out : [{ heading: '', text: String(text ?? '').slice(0, maxChars) }]
}

const PAGE_INDEX_CHUNK_PREFIX = '【题目索引｜非全文】'

/** A legacy page import may only carry its marker at the very start of the document. */
function knowledgeSourceIsIndexOnly(source: unknown, text?: string): boolean {
  if (isRecord(source) && source.inputMode === 'pages') return true
  return typeof text === 'string' && text.trimStart().startsWith('【题目优先索引：')
}

function knowledgeChunksForText(text: string, indexOnly: boolean): Array<{ heading: string; text: string }> {
  const chunks = chunkKnowledgeText(text)
  if (!indexOnly) return chunks
  return chunks.map(chunk => ({ ...chunk, text: `${PAGE_INDEX_CHUNK_PREFIX}\n${chunk.text}` }))
}
/** Shared by saveDraft/getQuiz/listQuizzes/expiry/submit so a late write can never slip between different grace windows. */
const QUIZ_GRACE_MS = 1500

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String).filter(Boolean) : []
}

function clampDifficulty(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? clamp(Math.round(n * 10) / 10, 1, 5) : 3
}

function normalizeOptions(raw: unknown): QuestionOption[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: QuestionOption[] = []
  for (const item of raw) {
    const key = String((item as any)?.key ?? '').trim().toUpperCase()
    const text = String((item as any)?.text ?? '').trim()
    if (!key || !text || seen.has(key)) continue
    seen.add(key)
    out.push({ key, text })
  }
  return out.sort((a, b) => a.key.localeCompare(b.key))
}

/** Only an absent/blank choice counts as empty; malformed values stay structured so validation can reject them. */
function isChoiceStructureEmpty(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (typeof value === 'string') return value.trim() === ''
  if (Array.isArray(value)) {
    return value.every(item => item === undefined || item === null || (typeof item === 'string' && item.trim() === ''))
  }
  return false
}

function inferType(raw: any, options: QuestionOption[]): QuestionType {
  if (raw?.type) return normalizeQuestionType(raw.type)
  const a = raw?.answer ?? {}
  if (options.length >= 2) return 'single'
  if (a.accepted) return 'fill'
  if (a.value !== undefined && a.value !== null && a.value !== '') return 'numeric'
  if (parseBoolean(a.choice ?? raw?.answerText) !== null) return 'true_false'
  return 'short'
}

interface NormalizedQuestion {
  content: string
  type: QuestionType
  options: QuestionOption[]
  answer: AnswerSpec
  answerText: string
  autoGradable: boolean
}

/**
 * An objective question that cannot be normalized may be kept for editing/review, but it must
 * never stay `active + ready` or claim to be auto-gradable (manual edits, adopt/confirm, AI).
 */
function enforceObjectiveAnswerState(
  n: NormalizedQuestion,
  status: Question['status'],
  answerStatus: Question['answerStatus'] | null | undefined,
): { status: Question['status']; answerStatus: Question['answerStatus'] | null | undefined } {
  if (answerStatus === 'conflict' && status === 'active') status = 'needs_review'
  if (!['single', 'multiple', 'true_false', 'fill', 'numeric'].includes(n.type) || n.autoGradable) {
    return { status, answerStatus }
  }
  const hasAnswer = answerSpecHasContent(n.answer) || Boolean(n.answerText)
  // Preserve an explicit conflict state (e.g. AI two-answer conflict with an empty answer field).
  return { status: 'needs_review', answerStatus: answerStatus === 'conflict' || hasAnswer ? 'conflict' : 'needs_review' }
}

/**
 * Validate a normalized spec with the shared answer contract. The stored answerText is always
 * regenerated from the spec, so a stale rawAnswerText mismatch is already repaired; re-validate
 * against the normalized text so only structural/option defects keep autoGradable false.
 */
function validateNormalizedSpec(
  type: QuestionType,
  options: QuestionOption[],
  rawSpec: Record<string, unknown>,
  rawText: string,
): AnswerValidation {
  let validation = validateQuestionAnswer(type, options, rawSpec, rawText, { allowIncomplete: true })
  if (
    !validation.ok && validation.hasAnswer && !validation.conflict
    && validation.issues.length > 0
    && validation.issues.every(issue => issue.code === 'ANSWER_TEXT_MISMATCH')
  ) {
    validation = validateQuestionAnswer(type, options, rawSpec, validation.answerText, { allowIncomplete: true })
  }
  return validation
}

function normalizeQuestionCore(input: Partial<QuestionInput> & { content?: string; answer?: any; answerText?: string; options?: any; type?: any }): NormalizedQuestion {
  let content = String(input.content ?? '').trim()
  if (!content) throw new LearnError('EMPTY_CONTENT', '题目内容不能为空。')
  let options = normalizeOptions(input.options)
  let type = inferType(input, options)
  if ((type === 'single' || type === 'multiple') && options.length === 0) {
    const parsed = normalizeStemAndOptions(content)
    if (parsed.options.length >= 2) {
      content = parsed.content
      options = normalizeOptions(parsed.options)
    }
  }
  if (type !== 'single' && type !== 'multiple') options = []
  const rawAnswer = input.answer && typeof input.answer === 'object' ? input.answer : {}
  const rawText = String(input.answerText ?? rawAnswer.reference ?? '').trim()
  let spec: AnswerSpec
  let autoGradable = false
  if (type === 'single' || type === 'multiple') {
    const optionKeys = options.map(option => option.key)
    // Structured choice is authoritative. Only a genuinely empty structure falls back to
    // strict parsing of answerText (never a letter scan over explanatory prose).
    let rawChoice: unknown = rawAnswer.choice
    if (isChoiceStructureEmpty(rawChoice) && rawText) {
      const parsed = parseChoiceKeys(rawText, optionKeys)
      if (parsed.keys.length > 0) {
        rawChoice = type === 'single' && parsed.keys.length === 1 ? parsed.keys[0] : parsed.keys
      }
    }
    const validation = validateNormalizedSpec(type, options, { type, choice: rawChoice }, rawText)
    spec = (validation.answer ?? { type }) as AnswerSpec
    autoGradable = validation.ok
  } else if (type === 'true_false') {
    const choice = rawAnswer.choice ?? rawAnswer.boolean ?? rawText
    const validation = validateNormalizedSpec(type, [], { type, choice }, rawText)
    spec = (validation.answer ?? { type }) as AnswerSpec
    autoGradable = validation.ok
  } else if (type === 'fill') {
    const rawAccepted: unknown[] = Array.isArray(rawAnswer.accepted) ? rawAnswer.accepted : []
    const hasUsableAccepted = rawAccepted.some(item =>
      typeof item === 'string' ? item.trim() !== '' : (typeof item === 'number' && Number.isFinite(item)))
    const accepted = !hasUsableAccepted && rawText ? [...rawAccepted, rawText] : rawAccepted
    const validation = validateNormalizedSpec(type, [], {
      type,
      accepted,
      ...(rawAnswer.caseSensitive === true ? { caseSensitive: true } : {}),
    }, rawText)
    spec = (validation.answer ?? { type }) as AnswerSpec
    autoGradable = validation.ok
  } else if (type === 'numeric') {
    const rawValue = rawAnswer.value ?? rawText
    const value = Number(String(rawValue ?? '').normalize('NFKC').replace(/[,，\s]/g, ''))
    const numericSpec: Record<string, unknown> = { type }
    if (Number.isFinite(value) && String(rawValue ?? '').trim() !== '') numericSpec.value = value
    const tolerance = Number(rawAnswer.tolerance)
    if (Number.isFinite(tolerance) && tolerance >= 0) numericSpec.tolerance = tolerance
    if (rawAnswer.unit) numericSpec.unit = String(rawAnswer.unit)
    const validation = validateNormalizedSpec(type, [], numericSpec, rawText)
    spec = (validation.answer ?? { type }) as AnswerSpec
    autoGradable = validation.ok
  } else {
    const subjectiveSpec: Record<string, unknown> = { type }
    if (rawAnswer.reference) subjectiveSpec.reference = String(rawAnswer.reference)
    if (rawAnswer.rubric) subjectiveSpec.rubric = String(rawAnswer.rubric)
    if (subjectiveSpec.reference === undefined && rawText) subjectiveSpec.reference = rawText
    const validation = validateQuestionAnswer(type, [], subjectiveSpec, undefined, { allowIncomplete: true })
    const normalized = (validation.answer ?? {}) as Record<string, unknown>
    spec = { type }
    if (typeof normalized.reference === 'string' && normalized.reference.trim()) spec.reference = normalized.reference.trim()
    if (typeof normalized.rubric === 'string' && normalized.rubric.trim()) spec.rubric = normalized.rubric.trim()
    autoGradable = false
  }
  const answerText = answerTextFromSpec(spec)
  return { content, type, options, answer: spec, answerText, autoGradable }
}

function questionFingerprint(n: Pick<NormalizedQuestion, 'content' | 'type' | 'options'>): string {
  return fingerprint([n.type, n.content, ...n.options.map(o => `${o.key}:${o.text}`)])
}

function relationLabel(relation: EdgeRelation): string {
  switch (relation) {
    case 'prerequisite': return '前置'
    case 'related': return '相关'
    case 'contrast': return '易混'
    case 'applies': return '应用'
    default: return '包含'
  }
}

export interface QuestionListFilters {
  view?: 'all' | 'wrong' | 'archived' | 'needs_review' | 'ai'
  includeArchived?: boolean
  search?: string
  subject?: string
  tag?: string
  type?: string
  sourceKind?: string
  includeRecovered?: boolean
  sort?: 'recent' | 'created' | 'difficulty' | 'wrong'
  limit?: number
  offset?: number
}

export interface ExplanationRecord {
  id: string
  spaceId: string
  cacheKey: string
  promptVersion: string
  schemaVersion: number
  status: 'ready' | 'needs_review'
  doc: ExplanationDoc
  questionType?: QuestionType
  subject?: string
  referenceCheck?: string
  sourceKind: string
  sourceId?: string
  aiJobId?: string
  model?: string
  usage?: Record<string, any>
  createdAt: string
}

export interface KnowledgePointInput {
  title: string
  summary?: string
  aliases?: string[]
  role?: string
  confidence?: number
  evidence?: string
}

export interface KnowledgeRunRecord {
  id: string
  spaceId: string
  questionId: string
  trigger: string
  quizId?: string
  attemptId?: string
  scopeTag: string
  inputHash: string
  status: string
  error?: string
  resultJson: string
  aiJobId?: string
  createdAt: string
  startedAt?: string
  finishedAt?: string
  attemptCount: number
}

export class LearnStore {
  readonly db: Db
  readonly dbFile: string
  private txDepth = 0

  constructor(file: string) {
    this.dbFile = file
    this.db = openDatabase(file)
  }

  close(): void {
    try { this.db.close() } catch { /* already closed */ }
  }

  private all<T = Row>(sql: string, ...params: any[]): T[] {
    return this.db.prepare(sql).all(...params) as unknown as T[]
  }

  private one<T = Row>(sql: string, ...params: any[]): T | undefined {
    return this.db.prepare(sql).get(...params) as unknown as T | undefined
  }

  private run(sql: string, ...params: any[]): number {
    const r = this.db.prepare(sql).run(...params) as { changes?: number | bigint }
    return Number(r.changes ?? 0)
  }

  private tx<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      const depth = this.txDepth
      const name = `dsl_sp_${depth}`
      this.db.exec(`SAVEPOINT ${name}`)
      this.txDepth += 1
      try {
        const result = fn()
        this.db.exec(`RELEASE ${name}`)
        return result
      } catch (error) {
        try { this.db.exec(`ROLLBACK TO ${name}`) } finally { this.db.exec(`RELEASE ${name}`) }
        throw error
      } finally {
        this.txDepth = depth
      }
    }
    this.db.exec('BEGIN IMMEDIATE')
    this.txDepth = 1
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* preserve original error */ }
      throw error
    } finally {
      this.txDepth = 0
    }
  }

  /** Run several store calls atomically (nested calls use savepoints). */
  withTransaction<T>(fn: () => T): T {
    return this.tx(fn)
  }

  // ── settings ─────────────────────────────────────────────────────────────

  getSettings(): Settings {
    const nodes = this.all<{ key: string; value: string }>('SELECT key, value FROM settings')
    const raw: Record<string, unknown> = {}
    for (const row of nodes) raw[row.key] = json(row.value, null)
    return coerceSettings(raw)
  }

  updateSettings(patch: Record<string, unknown>): Settings {
    const allowed = new Set<string>(SETTINGS_KEYS as string[])
    const current = this.getSettings()
    const merged: Record<string, unknown> = { ...current }
    for (const [key, value] of Object.entries(patch)) if (allowed.has(key)) merged[key] = value
    const next = coerceSettings(merged, current)
    this.tx(() => {
      for (const [key, value] of Object.entries(patch)) {
        if (!allowed.has(key)) continue
        this.run(
          'INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
          key, JSON.stringify((next as any)[key]),
        )
      }
    })
    return next
  }

  // ── active tag & session metadata (conversation-first library) ───────────

  getActiveTag(): string {
    const row = this.one<Row>('SELECT value FROM settings WHERE key=?', 'activeTag')
    return row ? String(json(row.value, '') ?? '') : ''
  }

  setActiveTag(tag: string): string {
    const clean = normalizeTags([tag])[0] ?? ''
    this.run("INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", 'activeTag', JSON.stringify(clean))
    return clean
  }

  /** One-off maintenance queue for obsolete session logs (not user data; consumed by host startup). */
  pendingLegacySessionCleanup(): string[] {
    const row = this.one<Row>('SELECT value FROM settings WHERE key=?', 'pendingLegacySessionCleanup')
    const ids = row ? json<string[]>(row.value, []) : []
    return Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && id.startsWith('session-')) : []
  }

  setPendingLegacySessionCleanup(ids: string[]): void {
    const clean = [...new Set(ids.filter(id => typeof id === 'string' && id.startsWith('session-')))]
    if (clean.length === 0) this.run('DELETE FROM settings WHERE key=?', 'pendingLegacySessionCleanup')
    else this.run("INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", 'pendingLegacySessionCleanup', JSON.stringify(clean))
  }

  listAllTags(spaceId: string): string[] {
    const out = new Set<string>()
    for (const r of this.all<Row>('SELECT tags FROM session_meta WHERE space_id=?', spaceId)) for (const t of json<string[]>(r.tags, [])) out.add(t)
    for (const r of this.all<Row>('SELECT tags FROM knowledge_docs WHERE space_id=?', spaceId)) for (const t of json<string[]>(r.tags, [])) out.add(t)
    const active = this.getActiveTag()
    if (active) out.add(active)
    return [...out].sort((a, b) => a.localeCompare(b, 'zh-CN'))
  }

  listTagUsage(spaceId: string): TagUsage[] {
    this.getSpace(spaceId)
    const sessionRows = this.all<Row>('SELECT tags FROM session_meta WHERE space_id=?', spaceId)
      .map(row => normalizeTags(json<string[]>(row.tags, [])))
    const questionRows = this.all<Row>('SELECT tags FROM questions WHERE space_id=?', spaceId)
      .map(row => normalizeTags(json<string[]>(row.tags, [])))
    const docRows = this.all<Row>('SELECT tags FROM knowledge_docs WHERE space_id=?', spaceId)
      .map(row => normalizeTags(json<string[]>(row.tags, [])))
    const nodeRows = this.all<Row>('SELECT tags FROM nodes WHERE space_id=?', spaceId)
      .map(row => normalizeTags(json<string[]>(row.tags, [])))
    const quizTags = this.all<Row>('SELECT config FROM quizzes WHERE space_id=?', spaceId)
      .map(row => {
        const config = json<Record<string, unknown>>(row.config, {})
        return typeof config?.tag === 'string' ? normalizeTags([config.tag])[0] ?? '' : ''
      })
      .filter(Boolean)
    const sourceTags = new Set<string>()
    for (const tags of sessionRows) for (const tag of tags) sourceTags.add(tag)
    for (const tags of docRows) for (const tag of tags) sourceTags.add(tag)
    const activeTag = this.getActiveTag()
    if (activeTag) sourceTags.add(activeTag)
    return [...sourceTags]
      .sort((a, b) => a.localeCompare(b, 'zh-CN'))
      .map(tag => ({
        tag,
        sessions: sessionRows.filter(tags => tags.includes(tag)).length,
        questions: questionRows.filter(tags => tags.includes(tag)).length,
        docs: docRows.filter(tags => tags.includes(tag)).length,
        nodes: nodeRows.filter(tags => tags.includes(tag)).length,
        quizzes: quizTags.filter(item => item === tag).length,
      }))
  }

  renameTag(spaceId: string, from: unknown, to: unknown): TagMutationResult {
    this.getSpace(spaceId)
    const fromTag = normalizeTagInput(from)
    const toTag = normalizeTagInput(to)
    if (!fromTag) throw new LearnError('BAD_REQUEST', '要重命名的标签不能为空。')
    if (!toTag) throw new LearnError('BAD_REQUEST', '新标签不能为空。')
    const emptyCounts = (): TagMutationCounts => ({ sessions: 0, questions: 0, docs: 0, nodes: 0, quizzes: 0 })
    if (fromTag === toTag) {
      return { ok: true, activeTag: this.getActiveTag(), counts: emptyCounts() }
    }
    const counts = emptyCounts()
    this.tx(() => {
      const tables: Array<[string, string, keyof TagMutationCounts]> = [
        ['session_meta', 'session_id', 'sessions'],
        ['questions', 'id', 'questions'],
        ['knowledge_docs', 'id', 'docs'],
        ['nodes', 'id', 'nodes'],
      ]
      for (const [table, key, field] of tables) {
        const rows = this.all<Row>(`SELECT ${key} AS row_id, tags FROM ${table} WHERE space_id=?`, spaceId)
        for (const row of rows) {
          const next = replaceTagInList(json(row.tags, []), fromTag, toTag)
          if (!next.changed) continue
          this.run(`UPDATE ${table} SET tags=? WHERE ${key}=? AND space_id=?`, JSON.stringify(next.tags), row.row_id, spaceId)
          counts[field] += 1
        }
      }
      for (const row of this.all<Row>('SELECT id, config FROM quizzes WHERE space_id=?', spaceId)) {
        const config = json<Record<string, unknown> | null>(row.config, null)
        if (!config || typeof config !== 'object' || Array.isArray(config)) continue
        if (String(config.tag ?? '').trim() !== fromTag) continue
        config.tag = toTag
        this.run('UPDATE quizzes SET config=? WHERE id=? AND space_id=?', JSON.stringify(config), row.id, spaceId)
        counts.quizzes += 1
      }
      if (this.getActiveTag() === fromTag) this.setActiveTag(toTag)
      this.migrateImportTagReferences(spaceId, 'rename', fromTag, toTag)
      this.recordAudit(spaceId, 'tag.rename', `重命名标签「${fromTag}」→「${toTag}」`, {
        old: fromTag, new: toTag, counts,
      }, 'tag', toTag)
    })
    return { ok: true, counts, activeTag: this.getActiveTag() }
  }

  deleteTag(spaceId: string, tag: unknown): TagMutationResult {
    this.getSpace(spaceId)
    const target = normalizeTagInput(tag)
    if (!target) throw new LearnError('BAD_REQUEST', '要删除的标签不能为空。')
    const counts: TagMutationCounts = { sessions: 0, questions: 0, docs: 0, nodes: 0, quizzes: 0 }
    this.tx(() => {
      const tables: Array<[string, string, keyof TagMutationCounts]> = [
        ['session_meta', 'session_id', 'sessions'],
        ['questions', 'id', 'questions'],
        ['knowledge_docs', 'id', 'docs'],
        ['nodes', 'id', 'nodes'],
      ]
      for (const [table, key, field] of tables) {
        const rows = this.all<Row>(`SELECT ${key} AS row_id, tags FROM ${table} WHERE space_id=?`, spaceId)
        for (const row of rows) {
          const next = removeTagFromList(json(row.tags, []), target)
          if (!next.changed) continue
          this.run(`UPDATE ${table} SET tags=? WHERE ${key}=? AND space_id=?`, JSON.stringify(next.tags), row.row_id, spaceId)
          counts[field] += 1
        }
      }
      for (const row of this.all<Row>('SELECT id, config FROM quizzes WHERE space_id=?', spaceId)) {
        const config = json<Record<string, unknown> | null>(row.config, null)
        if (!config || typeof config !== 'object' || Array.isArray(config)) continue
        if (String(config.tag ?? '').trim() !== target) continue
        delete config.tag
        this.run('UPDATE quizzes SET config=? WHERE id=? AND space_id=?', JSON.stringify(config), row.id, spaceId)
        counts.quizzes += 1
      }
      if (this.getActiveTag() === target) this.setActiveTag('')
      this.migrateImportTagReferences(spaceId, 'delete', target)
      this.recordAudit(spaceId, 'tag.delete', `删除标签「${target}」`, { tag: target, counts }, 'tag', target)
    })
    return { ok: true, counts, activeTag: this.getActiveTag() }
  }

  private migrateImportTagReferences(spaceId: string, mode: 'rename' | 'delete', from: string, to = ''): void {
    const batchColumns = ['proposal', 'document_plan'] as const
    for (const row of this.all<Row>('SELECT id, proposal, document_plan FROM import_batches WHERE space_id=?', spaceId)) {
      for (const column of batchColumns) {
        const parsed = json<Record<string, unknown> | null>(row[column], null)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
        const migrated = migrateProposalTags(parsed, mode, from, to)
        if (!migrated.changed) continue
        this.run(`UPDATE import_batches SET ${column}=? WHERE id=? AND space_id=?`, JSON.stringify(migrated.value), row.id, spaceId)
      }
    }
    const chunks = this.all<Row>(
      `SELECT c.id, c.analysis FROM import_chunks c
       JOIN import_batches b ON b.id=c.batch_id WHERE b.space_id=?`,
      spaceId,
    )
    for (const row of chunks) {
      const parsed = json<Record<string, unknown> | null>(row.analysis, null)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const migrated = migrateProposalTags(parsed, mode, from, to)
      if (!migrated.changed) continue
      this.run('UPDATE import_chunks SET analysis=? WHERE id=?', JSON.stringify(migrated.value), row.id)
    }
  }

  sessionIdsForTag(spaceId: string, tag: string): Set<string> {
    const out = new Set<string>()
    if (!tag) return out
    for (const r of this.all<Row>('SELECT session_id, tags FROM session_meta WHERE space_id=?', spaceId)) {
      if (json<string[]>(r.tags, []).includes(tag)) out.add(String(r.session_id))
    }
    return out
  }

  getSessionTags(spaceId: string, sessionId: string): string[] {
    const r = this.one<Row>('SELECT tags FROM session_meta WHERE space_id=? AND session_id=?', spaceId, sessionId)
    return r ? json<string[]>(r.tags, []) : []
  }

  listSessionMeta(spaceId: string): SessionMeta[] {
    this.getSpace(spaceId)
    return this.all<Row>('SELECT * FROM session_meta WHERE space_id=? ORDER BY updated_at DESC', spaceId).map(r => this.sessionMetaFromRow(r))
  }

  getSessionMeta(spaceId: string, sessionId: string): SessionMeta | undefined {
    this.getSpace(spaceId)
    const id = String(sessionId ?? '').trim()
    if (!id) return undefined
    const row = this.one<Row>('SELECT * FROM session_meta WHERE space_id=? AND session_id=?', spaceId, id)
    return row ? this.sessionMetaFromRow(row) : undefined
  }

  private sessionMetaFromRow(r: Row): SessionMeta {
    return { sessionId: r.session_id, spaceId: r.space_id, title: r.title, tags: json<string[]>(r.tags, []), createdAt: r.created_at, updatedAt: r.updated_at }
  }

  tagSession(spaceId: string, sessionId: string, tags: unknown, title?: string): SessionMeta {
    this.getSpace(spaceId)
    const id = String(sessionId ?? '').trim()
    if (!id) throw new LearnError('BAD_REQUEST', '缺少会话 id。')
    const now = nowIso()
    const existing = this.one<Row>('SELECT * FROM session_meta WHERE session_id=?', id)
    const clean = normalizeTags(tags).slice(0, 24)
    const nextTitle = String(title ?? existing?.title ?? '').trim() || '学习会话'
    if (existing) {
      this.run('UPDATE session_meta SET title=?, tags=?, space_id=?, updated_at=? WHERE session_id=?', nextTitle, JSON.stringify(clean), spaceId, now, id)
    } else {
      this.run('INSERT INTO session_meta(session_id, space_id, title, tags, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?)', id, spaceId, nextTitle, JSON.stringify(clean), now, now)
    }
    return this.sessionMetaFromRow(this.one<Row>('SELECT * FROM session_meta WHERE session_id=?', id)!)
  }

  // ── knowledge base documents (model reference corpus) ────────────────────

  private knowledgeSummaryFromRow(r: Row, chunkCount: number): KnowledgeDocSummary {
    const summary: KnowledgeDocSummary = {
      id: r.id, spaceId: r.space_id, title: r.title, kind: r.kind, tags: json<string[]>(r.tags, []),
      source: json<Record<string, unknown>>(r.source, {}), chunkCount, createdAt: r.created_at, updatedAt: r.updated_at,
    }
    if (r.import_batch_id) summary.importBatchId = r.import_batch_id
    return summary
  }

  listKnowledgeDocs(spaceId: string, tagOverride?: string): KnowledgeDocSummary[] {
    this.getSpace(spaceId)
    const active = tagOverride !== undefined ? tagOverride : this.getActiveTag()
    const rows = this.all<Row>('SELECT d.*, (SELECT COUNT(*) FROM knowledge_chunks c WHERE c.doc_id=d.id) AS chunk_count FROM knowledge_docs d WHERE d.space_id=? ORDER BY d.updated_at DESC', spaceId)
    const docs = rows.map(r => this.knowledgeSummaryFromRow(r, Number(r.chunk_count) || 0))
    return active ? docs.filter(d => d.tags.includes(active)) : docs
  }

  getKnowledgeDoc(spaceId: string, id: string): KnowledgeDoc {
    const r = this.one<Row>('SELECT d.*, (SELECT COUNT(*) FROM knowledge_chunks c WHERE c.doc_id=d.id) AS chunk_count FROM knowledge_docs d WHERE d.id=? AND d.space_id=?', id, spaceId)
    if (!r) throw new LearnError('KNOWLEDGE_NOT_FOUND', '资料不存在。')
    const chunkCount = Number(r.chunk_count) || 0
    const meta = { ...json<Record<string, unknown>>(r.meta, {}), chunkCount }
    return { ...this.knowledgeSummaryFromRow(r, chunkCount), text: r.text, meta }
  }

  createKnowledgeDoc(input: { spaceId: string; title: string; kind: KnowledgeDoc['kind']; tags?: unknown; source?: unknown; text: string; meta?: unknown; importBatchId?: string }): KnowledgeDoc {
    this.getSpace(input.spaceId)
    const title = String(input.title ?? '').trim() || '未命名资料'
    const text = String(input.text ?? '')
    if (!text.trim()) throw new LearnError('EMPTY_TEXT', '资料内容为空。')
    const id = `kn_${randomUUID()}`
    const now = nowIso()
    const chunks = knowledgeChunksForText(text, knowledgeSourceIsIndexOnly(input.source, text))
    const meta = { ...(isRecord(input.meta) ? input.meta : {}), chunkCount: chunks.length }
    this.tx(() => {
      this.run(
        `INSERT INTO knowledge_docs(id, space_id, title, kind, tags, source, text, meta, import_batch_id, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, input.spaceId, title, input.kind, JSON.stringify(normalizeTags(input.tags)), JSON.stringify(input.source ?? {}), text, JSON.stringify(meta), input.importBatchId ?? null, now, now,
      )
      chunks.forEach((c, i) => this.run('INSERT INTO knowledge_chunks(id, doc_id, ordinal, heading, text) VALUES(?, ?, ?, ?, ?)', `kc_${randomUUID()}`, id, i, c.heading, c.text))
    })
    return this.getKnowledgeDoc(input.spaceId, id)
  }

  updateKnowledgeDoc(spaceId: string, id: string, patch: { title?: string; tags?: unknown; text?: unknown }): KnowledgeDoc {
    const existing = this.getKnowledgeDoc(spaceId, id)
    const title = patch.title !== undefined ? (String(patch.title).trim() || existing.title) : existing.title
    const tags = patch.tags !== undefined ? normalizeTags(patch.tags) : existing.tags
    if (patch.text !== undefined && typeof patch.text !== 'string') throw new LearnError('BAD_REQUEST', '资料正文必须是文本。')
    const text = patch.text !== undefined ? String(patch.text ?? '') : existing.text
    if (!text.trim()) throw new LearnError('EMPTY_TEXT', '资料内容为空。')
    const textChanged = text !== existing.text
    const chunks = textChanged ? knowledgeChunksForText(text, knowledgeSourceIsIndexOnly(existing.source, text)) : []
    const nextChunkCount = textChanged ? chunks.length : existing.chunkCount
    const meta = { ...(existing.meta ?? {}), chunkCount: nextChunkCount }
    let clearedAnswerRefs = 0
    this.tx(() => {
      if (textChanged) {
        this.run('DELETE FROM knowledge_chunks WHERE doc_id=?', id)
        chunks.forEach((c, i) => this.run('INSERT INTO knowledge_chunks(id, doc_id, ordinal, heading, text) VALUES(?, ?, ?, ?, ?)', `kc_${randomUUID()}`, id, i, c.heading, c.text))
        // Answer evidence points at a chunk ordinal, so a text edit invalidates it too.
        clearedAnswerRefs = this.clearAnswerRefsForDocs(spaceId, [id])
      }
      this.run(
        'UPDATE knowledge_docs SET title=?, tags=?, text=?, meta=?, updated_at=? WHERE id=? AND space_id=?',
        title, JSON.stringify(tags), text, JSON.stringify(meta), nowIso(), id, spaceId,
      )
      this.recordAudit(
        spaceId, 'knowledge.update', `更新资料「${compactLabel(title, 80)}」`,
        {
          docId: id, textChanged, titleChanged: title !== existing.title, tagsChanged: JSON.stringify(tags) !== JSON.stringify(existing.tags),
          charsBefore: existing.text.length, charsAfter: text.length, chunksBefore: existing.chunkCount, chunksAfter: nextChunkCount,
          clearedAnswerRefs,
        },
        'knowledge', id,
      )
    })
    return this.getKnowledgeDoc(spaceId, id)
  }

  private questionIdsReferencingDocs(spaceId: string, docIds: string[]): string[] {
    const wanted = new Set(docIds.filter(Boolean))
    if (wanted.size === 0) return []
    const rows = this.all<{ id: string; answer_ref: string | null }>(
      'SELECT id, answer_ref FROM questions WHERE space_id=? AND answer_ref IS NOT NULL', spaceId,
    )
    const ids: string[] = []
    for (const row of rows) {
      const ref = json<unknown>(row.answer_ref, undefined)
      if (isRecord(ref) && typeof ref.knowledgeDocId === 'string' && wanted.has(ref.knowledgeDocId)) ids.push(row.id)
    }
    return ids
  }

  private clearAnswerRefsForDocs(spaceId: string, docIds: string[]): number {
    const questionIds = this.questionIdsReferencingDocs(spaceId, docIds)
    if (questionIds.length === 0) return 0
    const placeholders = questionIds.map(() => '?').join(', ')
    this.run(
      `UPDATE questions SET answer_ref=NULL, answer_evidence=NULL, updated_at=? WHERE space_id=? AND id IN (${placeholders})`,
      nowIso(), spaceId, ...questionIds,
    )
    return questionIds.length
  }

  getKnowledgeDocDeleteImpact(spaceId: string, id: string): KnowledgeDeleteImpact {
    const doc = this.getKnowledgeDoc(spaceId, id)
    const chunks = Number(this.one<{ n: number }>('SELECT COUNT(*) AS n FROM knowledge_chunks WHERE doc_id=?', id)?.n ?? 0)
    const answerRefs = this.questionIdsReferencingDocs(spaceId, [id]).length
    const messages = [`将删除资料「${compactLabel(doc.title, 80)}」的 ${chunks} 个知识分块。`]
    messages.push(answerRefs > 0
      ? `将清理 ${answerRefs} 条答案出处引用（题目和答案正文保留）。`
      : '当前没有题目的答案出处引用该资料。')
    return { docId: id, title: doc.title, chunks, answerRefs, canDelete: true, messages }
  }

  deleteKnowledgeDoc(spaceId: string, id: string): KnowledgeDeleteResult {
    const doc = this.getKnowledgeDoc(spaceId, id)
    return this.tx(() => {
      const deletedChunks = Number(this.one<{ n: number }>('SELECT COUNT(*) AS n FROM knowledge_chunks WHERE doc_id=?', id)?.n ?? 0)
      const clearedAnswerRefs = this.clearAnswerRefsForDocs(spaceId, [id])
      this.run('DELETE FROM knowledge_docs WHERE id=? AND space_id=?', id, spaceId)
      this.recordAudit(
        spaceId, 'knowledge.delete', `删除资料「${compactLabel(doc.title, 80)}」`,
        { docId: id, clearedAnswerRefs, deletedChunks }, 'knowledge', id,
      )
      const result: KnowledgeDeleteResult = { ok: true as const, clearedAnswerRefs, deletedChunks }
      if (clearedAnswerRefs > 0) {
        result.warnings = [`已清理 ${clearedAnswerRefs} 条答案出处引用；答案正文与既有来源标记保留，可按需人工核对。`]
      }
      return result
    })
  }

  knowledgeChunks(spaceId: string, tagOverride?: string): Array<{ doc: KnowledgeDocSummary; chunks: KnowledgeChunk[] }> {
    const docs = this.listKnowledgeDocs(spaceId, tagOverride)
    return docs.map(d => ({
      doc: d,
      chunks: this.all<Row>('SELECT * FROM knowledge_chunks WHERE doc_id=? ORDER BY ordinal ASC', d.id).map(c => ({
        id: c.id, docId: c.doc_id, ordinal: Number(c.ordinal), heading: c.heading || undefined, text: c.text,
      })),
    }))
  }

  searchKnowledge(spaceId: string, query: string, tags?: string[], limit = 5): KnowledgeSearchHit[] {
    const terms = String(query ?? '').toLowerCase().split(/\s+/).map(s => s.trim()).filter(Boolean).slice(0, 8)
    if (terms.length === 0) return []
    const docs = this.listKnowledgeDocs(spaceId, '')
    const allowedDocs = tags && tags.length > 0 ? docs.filter(d => d.tags.some(t => tags.includes(t))) : docs
    const hits: KnowledgeSearchHit[] = []
    for (const d of allowedDocs) {
      const indexOnly = knowledgeSourceIsIndexOnly(d.source)
      const inputMode = isRecord(d.source) && typeof d.source.inputMode === 'string'
        ? d.source.inputMode
        : (indexOnly ? 'pages' : undefined)
      for (const c of this.all<Row>('SELECT * FROM knowledge_chunks WHERE doc_id=? ORDER BY ordinal ASC', d.id)) {
        const hay = `${d.title}\n${c.heading ?? ''}\n${c.text}`.toLowerCase()
        let score = 0
        for (const term of terms) {
          const occurrences = hay.split(term).length - 1
          if (occurrences > 0) score += occurrences * (term.length >= 2 ? 2 : 1)
        }
        if (score > 0) hits.push({
          docId: d.id, title: d.title, tags: d.tags, ordinal: Number(c.ordinal), heading: c.heading || undefined,
          text: String(c.text), score, indexOnly, ...(inputMode ? { inputMode } : {}),
        })
      }
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, clamp(limit, 1, 20))
  }

  // ── spaces ────────────────────────────────────────────────────────────────

  listSpaces(): Space[] {
    const rows = this.all<Row>('SELECT * FROM spaces ORDER BY created_at ASC')
    return rows.map(row => this.spaceFromRow(row))
  }

  /** Conversation-first model: one internal library space. Re-home any legacy per-subject spaces' data. */
  consolidateSingleLibrary(): Space {
    let spaces = this.listSpaces()
    if (spaces.length === 0) spaces = [this.ensureDefaultSpace()]
    const preferredId = this.getSettings().activeSpaceId
    const root = spaces.find(s => s.id === preferredId) ?? spaces[0]!
    if (spaces.length > 1) {
      this.tx(() => {
        for (const table of ['questions', 'nodes', 'edges', 'attempts', 'quizzes', 'import_batches', 'ai_jobs', 'files', 'knowledge_docs', 'session_meta', 'audit']) {
          this.run(`UPDATE ${table} SET space_id=? WHERE space_id<>?`, root.id, root.id)
        }
        for (const extra of spaces.filter(s => s.id !== root.id)) this.run('DELETE FROM spaces WHERE id=?', extra.id)
        this.updateSettings({ activeSpaceId: root.id })
      })
    } else if (this.getSettings().activeSpaceId !== root.id) {
      this.updateSettings({ activeSpaceId: root.id })
    }
    return this.getSpace(root.id)
  }

  private spaceFromRow(row: Row): Space {
    const counts = {
      questions: Number((this.one<{ n: number }>('SELECT COUNT(*) AS n FROM questions WHERE space_id=? AND status != ?', row.id, 'archived')?.n ?? 0)),
      wrong: 0,
      nodes: Number((this.one<{ n: number }>('SELECT COUNT(*) AS n FROM nodes WHERE space_id=?', row.id)?.n ?? 0)),
      quizzes: Number((this.one<{ n: number }>('SELECT COUNT(*) AS n FROM quizzes WHERE space_id=?', row.id)?.n ?? 0)),
    }
    const attempts = this.all<Row>('SELECT question_id, correct, score, graded_by, created_at FROM attempts WHERE space_id=?', row.id)
    const byQ = new Map<string, Row[]>()
    for (const a of attempts) { const arr = byQ.get(a.question_id); if (arr) arr.push(a); else byQ.set(a.question_id, [a]) }
    for (const list of byQ.values()) {
      if (deriveWrongState(list.map(a => ({ correct: bool(a.correct), score: Number(a.score), createdAt: a.created_at, gradedBy: a.graded_by }))).unresolved) counts.wrong += 1
    }
    return {
      id: row.id, name: row.name, subjectTags: json<string[]>(row.subject_tags, []), color: row.color, icon: row.icon,
      workspaceId: row.workspace_id ?? undefined, description: row.description,
      createdAt: row.created_at, updatedAt: row.updated_at, counts,
    }
  }

  getSpace(id: string): Space {
    const row = this.one<Row>('SELECT * FROM spaces WHERE id=?', id)
    if (!row) throw new LearnError('SPACE_NOT_FOUND', '学习区不存在。')
    return this.spaceFromRow(row)
  }

  ensureDefaultSpace(): Space {
    const existing = this.listSpaces()
    if (existing.length > 0) return existing[0]!
    return this.createSpace({ name: '我的学习区', subjectTags: [], description: '' })
  }

  createSpace(input: { name?: string; subjectTags?: unknown; color?: string; icon?: string; description?: string; workspaceId?: string }): Space {
    const name = String(input.name ?? '').trim() || '新学习区'
    const count = Number(this.one<{ n: number }>('SELECT COUNT(*) AS n FROM spaces')?.n ?? 0)
    const id = `sp_${randomUUID()}`
    const now = nowIso()
    const color = input.color && /^#[0-9a-fA-F]{6}$/.test(input.color) ? input.color : pickSubjectColor(count)
    this.run(
      `INSERT INTO spaces(id, name, subject_tags, color, icon, workspace_id, description, created_at, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, name, JSON.stringify(normalizeTags(input.subjectTags)), color, input.icon || 'book',
      input.workspaceId ?? null, String(input.description ?? ''), now, now,
    )
    this.updateSettings({ activeSpaceId: id })
    return this.getSpace(id)
  }

  updateSpace(id: string, patch: Record<string, unknown>): Space {
    const existing = this.getSpace(id)
    const sets: string[] = []
    const params: any[] = []
    const assign = (col: string, value: any) => { sets.push(`${col}=?`); params.push(value) }
    if (patch.name !== undefined) {
      const name = String(patch.name).trim()
      if (!name) throw new LearnError('INVALID_NAME', '学习区名称不能为空。')
      assign('name', name)
    }
    if (patch.subjectTags !== undefined) assign('subject_tags', JSON.stringify(normalizeTags(patch.subjectTags)))
    if (patch.color !== undefined && /^#[0-9a-fA-F]{6}$/.test(String(patch.color))) assign('color', patch.color)
    if (patch.icon !== undefined) assign('icon', String(patch.icon) || existing.icon)
    if (patch.description !== undefined) assign('description', String(patch.description))
    if (patch.workspaceId !== undefined) assign('workspace_id', patch.workspaceId ? String(patch.workspaceId) : null)
    if (sets.length > 0) {
      assign('updated_at', nowIso())
      this.run(`UPDATE spaces SET ${sets.join(', ')} WHERE id=?`, ...params, id)
    }
    return this.getSpace(id)
  }

  setActiveSpace(id: string): Settings {
    this.getSpace(id)
    return this.updateSettings({ activeSpaceId: id })
  }

  deleteSpace(id: string): void {
    this.getSpace(id)
    this.run('DELETE FROM spaces WHERE id=?', id)
    const settings = this.getSettings()
    if (settings.activeSpaceId === id) {
      const next = this.one<{ id: string }>('SELECT id FROM spaces ORDER BY created_at ASC LIMIT 1')
      this.updateSettings({ activeSpaceId: next?.id })
    }
  }

  // ── questions ─────────────────────────────────────────────────────────────

  private allQuestionNodeLinks(spaceId: string): Map<string, string[]> {
    const rows = this.all<{ question_id: string; node_id: string }>(
      `SELECT qn.question_id, qn.node_id FROM question_nodes qn
       JOIN questions q ON q.id=qn.question_id WHERE q.space_id=?`, spaceId,
    )
    const out = new Map<string, string[]>()
    for (const r of rows) {
      const arr = out.get(r.question_id)
      if (arr) arr.push(r.node_id)
      else out.set(r.question_id, [r.node_id])
    }
    return out
  }

  private allAttempts(spaceId: string): Attempt[] {
    return this.all<Row>('SELECT * FROM attempts WHERE space_id=? ORDER BY created_at ASC', spaceId).map(row => this.attemptFromRow(row))
  }

  private attemptFromRow(row: Row): Attempt {
    const attempt: Attempt = {
      id: row.id, spaceId: row.space_id, questionId: row.question_id, context: row.context as AttemptContext,
      answer: json<AttemptAnswer>(row.answer, {}), score: Number(row.score),
      correct: row.graded_by === 'pending' ? bool(row.correct) : Number(row.score) >= 0.5,
      hintsUsed: Number(row.hints_used), durationMs: Number(row.duration_ms), gradedBy: row.graded_by,
      feedback: row.feedback, errorTags: json<string[]>(row.error_tags, []), createdAt: row.created_at,
    }
    if (row.quiz_id) attempt.quizId = row.quiz_id
    if (row.quiz_item_id) attempt.quizItemId = row.quiz_item_id
    if (row.confidence) attempt.confidence = row.confidence
    return attempt
  }

  private statsFromAttempts(list: Attempt[]): QuestionStats {
    const sorted = [...list].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    const graded = sorted.filter(a => a.gradedBy !== 'pending')
    const correct = graded.filter(a => a.score >= 0.5)
    let streak = 0
    for (let i = graded.length - 1; i >= 0; i--) {
      if (graded[i]!.score >= 0.5) streak += 1
      else break
    }
    const last = graded[graded.length - 1]
    const ws = deriveWrongState(graded)
    const stats: QuestionStats = {
      attempts: graded.length, correct: correct.length, lastCorrect: last ? last.score >= 0.5 : null,
      lastAttemptAt: last?.createdAt, streak, wrong: ws,
    }
    const pendingAttempts = sorted.length - graded.length
    if (pendingAttempts > 0) stats.pendingAttempts = pendingAttempts
    return stats
  }

  private questionFromRow(row: Row, nodeIds: string[], stats?: QuestionStats): Question {
    const type = row.type as QuestionType
    const q: Question = {
      id: row.id, spaceId: row.space_id, content: row.content, type,
      options: json<QuestionOption[]>(row.options, []),
      answer: { ...json<AnswerSpec>(row.answer, { type }), type },
      answerText: row.answer_text, explanation: row.explanation, subject: row.subject,
      tags: json<string[]>(row.tags, []), difficulty: Number(row.difficulty),
      knowledgeNodeIds: nodeIds, source: json<SourceRef>(row.source, { kind: 'manual' }),
      aiGenerated: bool(row.ai_generated), fingerprint: row.fingerprint, status: row.status,
      autoGradable: bool(row.auto_gradable), createdAt: row.created_at, updatedAt: row.updated_at,
      version: Number(row.version),
    }
    if (row.session_id) q.sessionId = row.session_id
    if (row.parent_question_id) q.parentQuestionId = row.parent_question_id
    if (row.answer_source) q.answerSource = row.answer_source
    if (row.answer_status) q.answerStatus = row.answer_status
    if (row.answer_confidence !== null && row.answer_confidence !== undefined) q.answerConfidence = Number(row.answer_confidence)
    if (row.answer_verified_at) q.answerVerifiedAt = row.answer_verified_at
    if (row.answer_reasoning) q.answerReasoning = row.answer_reasoning
    if (row.answer_draft) q.answerDraft = row.answer_draft
    if (row.answer_evidence) q.answerEvidence = row.answer_evidence
    if (row.answer_ref) q.answerRef = row.answer_ref
    if (row.knowledge_mode) q.knowledgeMode = row.knowledge_mode === 'manual' ? 'manual' : 'auto'
    if (stats) q.stats = stats
    return q
  }

  getQuestion(spaceId: string, id: string): Question {
    const row = this.one<Row>('SELECT * FROM questions WHERE id=? AND space_id=?', id, spaceId)
    if (!row) throw new LearnError('QUESTION_NOT_FOUND', '题目不存在。')
    const nodeIds = this.all<{ node_id: string }>('SELECT node_id FROM question_nodes WHERE question_id=?', id).map(r => r.node_id)
    const attempts = this.all<Row>('SELECT * FROM attempts WHERE question_id=? ORDER BY created_at ASC', id).map(r => this.attemptFromRow(r))
    return this.questionFromRow(row, nodeIds, this.statsFromAttempts(attempts))
  }

  listQuestions(spaceId: string, filters: QuestionListFilters = {}, tagOverride?: string): { items: Question[]; total: number } {
    this.getSpace(spaceId)
    const links = this.allQuestionNodeLinks(spaceId)
    const attempts = this.allAttempts(spaceId)
    const byQ = new Map<string, Attempt[]>()
    for (const a of attempts) { const arr = byQ.get(a.questionId); if (arr) arr.push(a); else byQ.set(a.questionId, [a]) }
    let rows = this.all<Row>('SELECT * FROM questions WHERE space_id=?', spaceId)
    let questions = rows.map(row => this.questionFromRow(
      row, links.get(row.id) ?? [], this.statsFromAttempts(byQ.get(row.id) ?? []),
    ))
    const view = filters.view ?? 'all'
    if (view === 'archived') questions = questions.filter(q => q.status === 'archived')
    else {
      if (!filters.includeArchived) questions = questions.filter(q => q.status !== 'archived')
      if (view === 'wrong') questions = questions.filter(q => filters.includeRecovered ? q.stats?.wrong.everWrong : q.stats?.wrong.unresolved)
      else if (view === 'needs_review') questions = questions.filter(q => q.status === 'needs_review')
      else if (view === 'ai') questions = questions.filter(q => q.aiGenerated)
    }
    if (filters.subject) questions = questions.filter(q => q.subject === filters.subject || q.tags.includes(filters.subject!))
    if (filters.tag) questions = questions.filter(q => q.tags.includes(filters.tag!))
    if (filters.type) questions = questions.filter(q => q.type === filters.type)
    if (filters.sourceKind) questions = questions.filter(q => q.source.kind === filters.sourceKind)
    const activeTag = tagOverride !== undefined ? tagOverride : this.getActiveTag()
    if (activeTag) {
      const allowedSessions = this.sessionIdsForTag(spaceId, activeTag)
      questions = questions.filter(q => q.tags.includes(activeTag) || Boolean(q.sessionId && allowedSessions.has(q.sessionId)))
    }
    if (filters.search?.trim()) {
      const needle = filters.search.trim().toLowerCase()
      questions = questions.filter(q => [q.content, q.answerText, q.explanation, q.subject, ...q.tags, q.source.sessionTitle ?? '', q.source.fileName ?? '']
        .join('\n').toLowerCase().includes(needle))
    }
    const sort = filters.sort ?? 'recent'
    questions.sort((a, b) => {
      if (sort === 'created') return b.createdAt.localeCompare(a.createdAt)
      if (sort === 'difficulty') return b.difficulty - a.difficulty
      if (sort === 'wrong') {
        const aw = (a.stats?.wrong.unresolved ? 1 : 0) * 1000 + (a.stats?.wrong.wrongCount ?? 0)
        const bw = (b.stats?.wrong.unresolved ? 1 : 0) * 1000 + (b.stats?.wrong.wrongCount ?? 0)
        return bw - aw || b.updatedAt.localeCompare(a.updatedAt)
      }
      return b.updatedAt.localeCompare(a.updatedAt)
    })
    const total = questions.length
    const limit = clamp(Math.trunc(Number(filters.limit) || 80), 1, 100_000)
    const offset = Math.max(0, Math.trunc(Number(filters.offset) || 0))
    return { items: questions.slice(offset, offset + limit), total }
  }

  private resolveKnowledgeNodes(spaceId: string, ids: unknown, titles: unknown, source: SourceRef, aiGenerated: boolean, createdNodeIds?: Set<string>): string[] {
    const out = new Set<string>()
    for (const id of asStringArray(ids)) {
      const row = this.one<{ id: string }>('SELECT id FROM nodes WHERE id=? AND space_id=?', id, spaceId)
      if (row) out.add(row.id)
    }
    for (const rawTitle of asStringArray(titles)) {
      const title = rawTitle.trim()
      if (!title) continue
      let row = this.one<{ id: string }>('SELECT id FROM nodes WHERE space_id=? AND kind=? AND lower(trim(title))=lower(?)', spaceId, 'concept', title)
      if (!row) {
        const created = this.createNode({
          spaceId, kind: 'concept', title, summary: '', contentMarkdown: '',
          source, sessionIds: source.sessionId ? [source.sessionId] : [], aiGenerated, status: 'confirmed',
        })
        row = { id: created.id }
        createdNodeIds?.add(created.id)
      } else {
        const existing = this.one<Row>('SELECT session_ids FROM nodes WHERE id=?', row.id)
        const ids2 = new Set(json<string[]>(existing?.session_ids, []))
        if (source.sessionId) ids2.add(source.sessionId)
        if (ids2.size) this.run('UPDATE nodes SET session_ids=?, updated_at=? WHERE id=?', JSON.stringify([...ids2]), nowIso(), row.id)
      }
      out.add(row.id)
    }
    return [...out]
  }

  createQuestion(input: QuestionInput, opts: { allowDuplicate?: boolean; createdNodeIds?: Set<string> } = {}): Question {
    this.getSpace(input.spaceId)
    const n = normalizeQuestionCore(input)
    const now = nowIso()
    const fp = questionFingerprint(n)
    const defaultStatus: Question['status'] = n.autoGradable || ['short', 'essay', 'calculation'].includes(n.type) ? 'active' : 'needs_review'
    const enforced = enforceObjectiveAnswerState(n, input.status ?? defaultStatus, input.answerStatus ?? null)
    const autoGradable = n.autoGradable && enforced.answerStatus !== 'conflict' && enforced.answerStatus !== 'needs_review'
    if (!opts.allowDuplicate) {
      const dup = this.one<Row>('SELECT * FROM questions WHERE space_id=? AND fingerprint=? AND status != ? ORDER BY created_at ASC LIMIT 1', input.spaceId, fp, 'archived')
      if (dup) {
        const got = this.getQuestion(input.spaceId, dup.id)
        got.duplicate = true
        return got
      }
    }
    const id = `q_${randomUUID()}`
    const source: SourceRef = { kind: 'manual', at: now, ...(input.source ?? {}) }
    const aiGenerated = input.aiGenerated === true
    const subject = String(input.subject ?? '').trim()
    const tags = normalizeTags(input.tags)
    const difficulty = clampDifficulty(input.difficulty)
    this.tx(() => {
      this.run(
        `INSERT INTO questions(id, space_id, session_id, content, type, options, answer, answer_text, explanation, subject, tags,
           difficulty, source, ai_generated, parent_question_id, fingerprint, status, auto_gradable,
           answer_source, answer_status, answer_confidence, answer_verified_at, answer_reasoning, answer_draft, answer_evidence, answer_ref,
           created_at, updated_at, version)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        id, input.spaceId, input.sessionId ?? null, n.content, n.type, JSON.stringify(n.options), JSON.stringify(n.answer), n.answerText,
        String(input.explanation ?? '').trim(), subject, JSON.stringify(tags), difficulty, JSON.stringify(source),
        aiGenerated ? 1 : 0, input.parentQuestionId ?? null, fp,
        enforced.status,
        autoGradable ? 1 : 0,
        input.answerSource ?? null, enforced.answerStatus ?? null, input.answerConfidence ?? null, input.answerVerifiedAt ?? null,
        input.answerReasoning ?? null, input.answerDraft ?? null, input.answerEvidence ?? null, input.answerRef ?? null,
        now, now,
      )
      const nodeSource: SourceRef = input.sessionId && !source.sessionId ? { ...source, sessionId: input.sessionId } : source
      const nodeIds = this.resolveKnowledgeNodes(input.spaceId, input.knowledgeNodeIds, input.knowledgeTitles, nodeSource, aiGenerated, opts.createdNodeIds)
      const linkOrigin = source.kind === 'manual' ? 'manual' : source.kind === 'ai' ? 'ai'
        : ['file', 'share', 'text'].includes(source.kind) ? 'import' : 'legacy'
      for (const nodeId of nodeIds) {
        this.run(
          `INSERT OR IGNORE INTO question_nodes(question_id, node_id, space_id, origin, role, weight, created_at)
           VALUES(?, ?, ?, ?, 'primary', 1, ?)`,
          id, nodeId, input.spaceId, linkOrigin, now,
        )
      }
    })
    return this.getQuestion(input.spaceId, id)
  }

  updateQuestion(spaceId: string, id: string, patch: Partial<QuestionInput> & { status?: Question['status']; archived?: boolean }): Question {
    const existing = this.getQuestion(spaceId, id)
    if (patch.archived === true) return this.archiveQuestion(spaceId, id)
    const mergedInput: any = {
      content: patch.content ?? existing.content,
      type: patch.type ?? existing.type,
      options: patch.options ?? existing.options,
      answer: patch.answer ?? existing.answer,
      answerText: patch.answerText ?? existing.answerText,
      explanation: patch.explanation ?? existing.explanation,
      subject: patch.subject ?? existing.subject,
      tags: patch.tags ?? existing.tags,
      difficulty: patch.difficulty ?? existing.difficulty,
      knowledgeNodeIds: patch.knowledgeNodeIds ?? existing.knowledgeNodeIds,
      knowledgeTitles: patch.knowledgeTitles,
      source: patch.source ?? existing.source,
      aiGenerated: patch.aiGenerated ?? existing.aiGenerated,
      parentQuestionId: patch.parentQuestionId ?? existing.parentQuestionId,
      sessionId: patch.sessionId ?? existing.sessionId,
      status: patch.status ?? existing.status,
    }
    const answerEdited = patch.answer !== undefined || patch.answerText !== undefined
    const knowledgeEdited = patch.knowledgeNodeIds !== undefined || patch.knowledgeTitles !== undefined
    mergedInput.knowledgeMode = patch.knowledgeMode ?? (knowledgeEdited ? 'manual' : (existing.knowledgeMode ?? 'auto'))
    mergedInput.answerSource = patch.answerSource ?? (answerEdited ? 'manual' : existing.answerSource) ?? null
    mergedInput.answerStatus = patch.answerStatus ?? (answerEdited ? 'ready' : existing.answerStatus) ?? null
    mergedInput.answerConfidence = patch.answerConfidence ?? (answerEdited ? undefined : existing.answerConfidence) ?? null
    mergedInput.answerVerifiedAt = patch.answerVerifiedAt ?? (answerEdited ? undefined : existing.answerVerifiedAt) ?? null
    mergedInput.answerReasoning = patch.answerReasoning ?? (answerEdited ? undefined : existing.answerReasoning) ?? null
    mergedInput.answerDraft = patch.answerDraft ?? (answerEdited ? undefined : existing.answerDraft) ?? null
    mergedInput.answerEvidence = patch.answerEvidence ?? (answerEdited ? undefined : existing.answerEvidence) ?? null
    mergedInput.answerRef = patch.answerRef ?? (answerEdited ? undefined : existing.answerRef) ?? null
    const n = normalizeQuestionCore(mergedInput)
    const enforced = enforceObjectiveAnswerState(n, mergedInput.status, mergedInput.answerStatus)
    mergedInput.status = enforced.status
    mergedInput.answerStatus = enforced.answerStatus
    const autoGradable = n.autoGradable && enforced.answerStatus !== 'conflict' && enforced.answerStatus !== 'needs_review'
    const fp = questionFingerprint(n)
    const now = nowIso()
    this.tx(() => {
      this.run(
        `UPDATE questions SET content=?, type=?, options=?, answer=?, answer_text=?, explanation=?, subject=?, tags=?, session_id=?,
           difficulty=?, source=?, ai_generated=?, parent_question_id=?, fingerprint=?, status=?, auto_gradable=?,
           answer_source=?, answer_status=?, answer_confidence=?, answer_verified_at=?, answer_reasoning=?, answer_draft=?, answer_evidence=?, answer_ref=?,
           knowledge_mode=?, updated_at=?, version=version+1 WHERE id=? AND space_id=?`,
        n.content, n.type, JSON.stringify(n.options), JSON.stringify(n.answer), n.answerText,
        String(mergedInput.explanation ?? '').trim(), String(mergedInput.subject ?? '').trim(),
        JSON.stringify(normalizeTags(mergedInput.tags)), mergedInput.sessionId ?? null, clampDifficulty(mergedInput.difficulty),
        JSON.stringify(mergedInput.source ?? { kind: 'manual' }), mergedInput.aiGenerated ? 1 : 0,
        mergedInput.parentQuestionId ?? null, fp, mergedInput.status, autoGradable ? 1 : 0,
        mergedInput.answerSource ?? null, mergedInput.answerStatus ?? null, mergedInput.answerConfidence ?? null,
        mergedInput.answerVerifiedAt ?? null, mergedInput.answerReasoning ?? null, mergedInput.answerDraft ?? null,
        mergedInput.answerEvidence ?? null, mergedInput.answerRef ?? null,
        mergedInput.knowledgeMode, now, id, spaceId,
      )
      if (patch.knowledgeNodeIds !== undefined || patch.knowledgeTitles !== undefined) {
        this.run('DELETE FROM question_nodes WHERE question_id=?', id)
        const nodeSource = mergedInput.sessionId && !mergedInput.source?.sessionId ? { ...(mergedInput.source ?? { kind: 'manual' }), sessionId: mergedInput.sessionId } : mergedInput.source
        const nodeIds = this.resolveKnowledgeNodes(spaceId, mergedInput.knowledgeNodeIds, mergedInput.knowledgeTitles, nodeSource, Boolean(mergedInput.aiGenerated))
        for (const nodeId of nodeIds) {
          this.run(
            `INSERT OR IGNORE INTO question_nodes(question_id, node_id, space_id, origin, role, weight, created_at)
             VALUES(?, ?, ?, 'manual', 'primary', 1, ?)`,
            id, nodeId, spaceId, now,
          )
        }
      }
    })
    return this.getQuestion(spaceId, id)
  }

  adoptConflictAnswer(spaceId: string, id: string, candidate: 'first' | 'second'): Question {
    const q = this.getQuestion(spaceId, id)
    if (candidate !== 'first' && candidate !== 'second') {
      throw new LearnError('BAD_REQUEST', '候选答案只能是 first 或 second。')
    }
    if (q.answerSource !== 'ai_conflict') {
      throw new LearnError('BAD_REQUEST', '当前题目不是待复核的 AI 冲突题，不能采用冲突候选答案。')
    }
    let draft: unknown
    try { draft = JSON.parse(q.answerDraft ?? '') } catch { draft = null }
    if (!isRecord(draft)) {
      throw new LearnError('BAD_REQUEST', '该冲突题缺少可解析的冲突草稿，请重新补答或手动编辑答案。')
    }
    const picked = draft[candidate]
    if (!isRecord(picked) || !adoptableConflictAnswer(picked.answer)) {
      throw new LearnError('BAD_REQUEST', '该候选没有可采用的答案，请选择另一候选或手动编辑。')
    }
    const answer = { ...picked.answer, type: q.type } as AnswerSpec
    const candidateText = typeof picked.answerText === 'string' ? picked.answerText.trim() : ''
    const answerText = candidateText || conflictAnswerDisplayText(answer)
    const confidence = typeof picked.confidence === 'number' && Number.isFinite(picked.confidence)
      ? clamp(picked.confidence, 0, 1)
      : q.answerConfidence
    return this.tx(() => {
      const updated = this.updateQuestion(spaceId, id, {
        answer,
        answerText,
        answerSource: 'manual',
        answerStatus: 'ready',
        answerConfidence: confidence,
        answerVerifiedAt: nowIso(),
        answerReasoning: typeof picked.reasoning === 'string' ? picked.reasoning : '',
        answerEvidence: typeof picked.evidence === 'string' ? picked.evidence : '',
        answerDraft: '',
        status: 'active',
      })
      this.recordAudit(
        spaceId, 'question.conflict.adopt',
        `采用${candidate === 'first' ? '第一' : '第二'}候选答案：${q.content.replace(/\s+/g, ' ').slice(0, 80)}`,
        { questionId: id, candidate, answerSource: 'manual', previousAnswerConfidence: q.answerConfidence },
        'question', id,
      )
      return updated
    })
  }

  archiveQuestion(spaceId: string, id: string): Question {
    this.getQuestion(spaceId, id)
    this.run('UPDATE questions SET status=?, updated_at=? WHERE id=? AND space_id=?', 'archived', nowIso(), id, spaceId)
    return this.getQuestion(spaceId, id)
  }

  restoreQuestion(spaceId: string, id: string): Question {
    const q = this.getQuestion(spaceId, id)
    this.run('UPDATE questions SET status=?, updated_at=? WHERE id=? AND space_id=?', q.autoGradable ? 'active' : 'needs_review', nowIso(), id, spaceId)
    return this.getQuestion(spaceId, id)
  }

  getQuestionDeleteImpact(spaceId: string, id: string): QuestionDeleteImpact {
    this.getQuestion(spaceId, id)
    const attempts = Number(this.one<{ n: number }>('SELECT COUNT(*) AS n FROM attempts WHERE question_id=?', id)?.n ?? 0)
    const quizItems = Number(this.one<{ n: number }>('SELECT COUNT(*) AS n FROM quiz_items WHERE question_id=?', id)?.n ?? 0)
    const childQuestions = Number(this.one<{ n: number }>('SELECT COUNT(*) AS n FROM questions WHERE parent_question_id=? AND space_id=?', id, spaceId)?.n ?? 0)
    const nodeLinks = Number(this.one<{ n: number }>('SELECT COUNT(*) AS n FROM question_nodes WHERE question_id=?', id)?.n ?? 0)
    const blockers: string[] = []
    if (attempts > 0) blockers.push(`该题目已有 ${attempts} 条作答记录，不能删除。`)
    if (quizItems > 0) blockers.push(`该题目已被 ${quizItems} 个测验引用，不能删除。`)
    return { questionId: id, attempts, quizItems, childQuestions, nodeLinks, canDelete: blockers.length === 0, blockers }
  }

  deleteQuestion(spaceId: string, id: string): QuestionDeleteResult {
    const affected = this.getQuestionDeleteImpact(spaceId, id)
    if (!affected.canDelete) {
      const reason = [affected.attempts > 0 ? `${affected.attempts} 条作答记录` : '', affected.quizItems > 0 ? `${affected.quizItems} 个测验引用` : '']
        .filter(Boolean).join('、')
      throw new LearnError('QUESTION_IN_USE', `题目已被使用（${reason}），不能删除；可以改为归档。`, { impact: affected })
    }
    return this.tx(() => {
      const detachedChildren = this.run(
        'UPDATE questions SET parent_question_id=NULL, updated_at=? WHERE parent_question_id=? AND space_id=?',
        nowIso(), id, spaceId,
      )
      this.run('DELETE FROM questions WHERE id=? AND space_id=?', id, spaceId)
      this.recordAudit(
        spaceId, 'question.delete', '删除题目', { questionId: id, detachedChildren }, 'question', id,
      )
      return { ok: true as const, questionId: id, detachedChildren }
    })
  }

  linkQuestionNode(spaceId: string, questionId: string, nodeId: string): void {
    this.getQuestion(spaceId, questionId)
    const n = this.one<{ id: string }>('SELECT id FROM nodes WHERE id=? AND space_id=?', nodeId, spaceId)
    if (!n) throw new LearnError('NODE_NOT_FOUND', '知识点不存在。')
    this.run(
      `INSERT OR IGNORE INTO question_nodes(question_id, node_id, space_id, origin, role, weight, created_at)
       VALUES(?, ?, ?, 'manual', 'primary', 1, ?)`,
      questionId, nodeId, spaceId, nowIso(),
    )
  }

  ingestKnowledgePoints(input: {
    spaceId: string
    questionId?: string
    points: KnowledgePointInput[]
    origin?: string
    runId?: string
    scopeTag?: string
  }): { nodeIds: string[]; primary: Array<Record<string, unknown>>; suggestions: Array<Record<string, unknown>>; skipped?: string } {
    const normalized = (input.points ?? []).map(point => {
      const title = String(point?.title ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ')
      const confidence = Number(point?.confidence)
      return {
        title,
        titleKey: normalizeKnowledgeName(title),
        summary: String(point?.summary ?? '').trim(),
        aliases: normalizeKnowledgeAliases(point?.aliases),
        role: String(point?.role ?? 'primary'),
        confidence: Number.isFinite(confidence) ? confidence : 0,
        numericConfidence: confidence,
        evidence: String(point?.evidence ?? '').trim(),
      }
    }).filter(point => point.titleKey)
    const suggestions = normalized.filter(point => !(
      point.role === 'primary' && Number.isFinite(point.numericConfidence) && point.confidence >= 0.85
    )).map(point => ({
      title: point.title, summary: point.summary, aliases: point.aliases, role: point.role,
      confidence: point.confidence, evidence: point.evidence,
    }))
    if (!input.questionId) return { nodeIds: [], primary: [], suggestions, skipped: 'no_question' }
    let question: Question
    try { question = this.getQuestion(input.spaceId, input.questionId) } catch {
      return { nodeIds: [], primary: [], suggestions, skipped: 'question_not_found' }
    }
    if (question.status === 'archived') return { nodeIds: [], primary: [], suggestions, skipped: 'archived' }
    if ((question.knowledgeMode ?? 'auto') === 'manual') {
      return { nodeIds: [], primary: [], suggestions, skipped: 'manual' }
    }
    const tag = String(input.scopeTag ?? '').trim() || question.tags.find(item => String(item).trim()) || ''
    const origin = String(input.origin ?? 'ai')
    const linked: string[] = []
    const primary: Array<Record<string, unknown>> = []
    return this.tx(() => {
      const nodes = this.all<Row>("SELECT * FROM nodes WHERE space_id=? AND kind='concept'", input.spaceId).map(row => this.nodeFromRow(row))
      for (const point of normalized) {
        if (!(point.role === 'primary' && Number.isFinite(point.numericConfidence) && point.confidence >= 0.85)) continue
        const candidateKeys = new Set([point.titleKey, ...point.aliases])
        let node = nodes.find(item => normalizeKnowledgeName(item.title) === point.titleKey)
        if (!node) {
          node = nodes.find(item => {
            if (candidateKeys.has(normalizeKnowledgeName(item.title))) return true
            return (item.aliases ?? []).some(alias => candidateKeys.has(normalizeKnowledgeName(alias)))
          })
        }
        if (!node) {
          node = this.createNode({
            spaceId: input.spaceId, kind: 'concept', title: point.titleKey, summary: point.summary,
            aliases: point.aliases.filter(alias => alias !== point.titleKey), tags: tag ? [tag] : [],
            source: { kind: 'ai', note: origin }, aiGenerated: true, status: 'confirmed',
          })
          nodes.push(node)
        } else {
          const existingTitleKey = normalizeKnowledgeName(node.title)
          const mergedAliases = [...new Set([
            ...normalizeKnowledgeAliases(node.aliases ?? []),
            ...point.aliases,
            ...(existingTitleKey !== point.titleKey ? [point.titleKey] : []),
          ])].filter(alias => alias !== existingTitleKey)
          const mergedTags = tag && !node.tags.includes(tag) ? [...node.tags, tag] : node.tags
          const patch: Partial<KnowledgeNodeInput> = {}
          if (!node.summary && point.summary) patch.summary = point.summary
          if (mergedTags.length !== node.tags.length) patch.tags = mergedTags
          if (JSON.stringify(mergedAliases) !== JSON.stringify(node.aliases ?? [])) patch.aliases = mergedAliases
          if (Object.keys(patch).length > 0) {
            node = this.updateNode(input.spaceId, node.id, patch)
            const index = nodes.findIndex(item => item.id === node!.id)
            if (index >= 0) nodes[index] = node
          }
        }
        const now = nowIso()
        this.run(
          `INSERT OR IGNORE INTO question_nodes(question_id, node_id, space_id, origin, role, confidence, weight, run_id, created_at)
           VALUES(?, ?, ?, ?, 'primary', ?, 1, ?, ?)`,
          question.id, node.id, input.spaceId, origin, point.confidence, input.runId ?? null, now,
        )
        if (!linked.includes(node.id)) linked.push(node.id)
        primary.push({
          title: point.title, summary: point.summary, aliases: point.aliases, nodeId: node.id,
          confidence: point.confidence, evidence: point.evidence, role: 'primary',
        })
      }
      return { nodeIds: linked, primary, suggestions }
    })
  }

  private knowledgeRunFromRow(row: Row): KnowledgeRunRecord {
    const run: KnowledgeRunRecord = {
      id: row.id, spaceId: row.space_id, questionId: row.question_id, trigger: row.trigger,
      scopeTag: String(row.scope_tag ?? ''), inputHash: row.input_hash, status: row.status,
      resultJson: String(row.result_json ?? '{}'), createdAt: row.created_at, attemptCount: Number(row.attempt_count ?? 0),
    }
    if (row.quiz_id) run.quizId = row.quiz_id
    if (row.attempt_id) run.attemptId = row.attempt_id
    if (row.error) run.error = row.error
    if (row.ai_job_id) run.aiJobId = row.ai_job_id
    if (row.started_at) run.startedAt = row.started_at
    if (row.finished_at) run.finishedAt = row.finished_at
    return run
  }

  private hasKnowledgeRun(questionId: string, inputHash: string): boolean {
    const row = this.one<{ id: string }>(
      `SELECT id FROM question_knowledge_runs
       WHERE question_id=? AND input_hash=? AND (status='applied' OR status IN ('queued','running')) LIMIT 1`,
      questionId, inputHash,
    )
    return Boolean(row)
  }

  enqueueWrongKnowledgeRun(input: {
    spaceId: string
    questionId: string
    trigger: string
    quizId?: string
    attemptId?: string
    scopeTag?: string
  }): string | undefined {
    let question: Question
    try { question = this.getQuestion(input.spaceId, input.questionId) } catch { return undefined }
    if (question.status === 'archived' || (question.knowledgeMode ?? 'auto') === 'manual') return undefined
    const hash = knowledgeInputHash(question)
    if (this.hasKnowledgeRun(question.id, hash)) return undefined
    const id = `qkr_${randomUUID()}`
    const now = nowIso()
    const scopeTag = String(input.scopeTag ?? '').trim() || question.tags.find(tag => String(tag).trim()) || this.getActiveTag() || ''
    this.run(
      `INSERT INTO question_knowledge_runs(id, space_id, question_id, "trigger", quiz_id, attempt_id, scope_tag, input_hash,
         status, result_json, created_at, attempt_count)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'queued', '{}', ?, 0)`,
      id, input.spaceId, question.id, input.trigger, input.quizId ?? null, input.attemptId ?? null,
      scopeTag, hash, now,
    )
    return id
  }

  private cancelQueuedKnowledgeRunsForAttempt(attemptId: string): void {
    this.run(
      `UPDATE question_knowledge_runs SET status='skipped', error='改判为正确，取消归类', finished_at=?
       WHERE attempt_id=? AND status IN ('queued', 'running')`,
      nowIso(), attemptId,
    )
  }

  recoverStaleKnowledgeRuns(cutoffIso: string, spaceId?: string): number {
    return this.tx(() => {
      const rows = spaceId
        ? this.all<Row>(
            "SELECT * FROM question_knowledge_runs WHERE status='running' AND (started_at IS NULL OR started_at <= ?) AND space_id=?",
            cutoffIso, spaceId,
          )
        : this.all<Row>(
            "SELECT * FROM question_knowledge_runs WHERE status='running' AND (started_at IS NULL OR started_at <= ?)",
            cutoffIso,
          )
      let recovered = 0
      for (const row of rows) {
        const conflicting = this.one<{ id: string }>(
          "SELECT id FROM question_knowledge_runs WHERE question_id=? AND input_hash=? AND status IN ('queued', 'running') AND id<>? LIMIT 1",
          row.question_id, row.input_hash, row.id,
        )
        if (conflicting) {
          this.run(
            "UPDATE question_knowledge_runs SET status='failed', error=?, result_json=?, finished_at=? WHERE id=? AND status='running'",
            '运行超时，已有新的同类任务', JSON.stringify({ retryable: false, timeout: true }), nowIso(), row.id,
          )
        } else {
          this.run(
            "UPDATE question_knowledge_runs SET status='queued', error=?, result_json=?, started_at=NULL WHERE id=? AND status='running'",
            '运行超时，已重新排队', JSON.stringify({ retryable: true, timeout: true }), row.id,
          )
          recovered += 1
        }
      }
      return recovered
    })
  }

  isWrongKnowledgeRunApplicable(runId: string): boolean {
    const run = this.one<Row>('SELECT * FROM question_knowledge_runs WHERE id=?', runId)
    if (!run || run.status !== 'running') return false
    const questionRow = this.one<Row>('SELECT * FROM questions WHERE id=? AND space_id=?', run.question_id, run.space_id)
    if (!questionRow || questionRow.status === 'archived') return false
    const question = this.getQuestion(run.space_id, run.question_id)
    if ((question.knowledgeMode ?? 'auto') === 'manual') return false
    if (knowledgeInputHash(question) !== run.input_hash) return false
    if (!run.attempt_id) return false
    const attempt = this.one<Row>('SELECT * FROM attempts WHERE id=? AND space_id=? AND question_id=?', run.attempt_id, run.space_id, run.question_id)
    if (!attempt || Number(attempt.score) >= 0.5 || String(attempt.graded_by) === 'pending') return false
    const latest = this.one<Row>(
      "SELECT id, score, graded_by FROM attempts WHERE space_id=? AND question_id=? AND graded_by<>'pending' ORDER BY created_at DESC, rowid DESC LIMIT 1",
      run.space_id, run.question_id,
    )
    return Boolean(latest && Number(latest.score) < 0.5)
  }

  claimNextWrongKnowledgeRun(spaceId?: string): KnowledgeRunRecord | null {
    return this.tx(() => {
      const row = spaceId
        ? this.one<Row>("SELECT * FROM question_knowledge_runs WHERE status='queued' AND space_id=? ORDER BY created_at ASC, id ASC LIMIT 1", spaceId)
        : this.one<Row>("SELECT * FROM question_knowledge_runs WHERE status='queued' ORDER BY created_at ASC, id ASC LIMIT 1")
      if (!row) return null
      const changed = this.run(
        "UPDATE question_knowledge_runs SET status='running', started_at=COALESCE(started_at, ?), attempt_count=attempt_count+1 WHERE id=? AND status='queued'",
        nowIso(), row.id,
      )
      if (changed !== 1) return null
      return this.knowledgeRunFromRow(this.one<Row>('SELECT * FROM question_knowledge_runs WHERE id=?', row.id)!)
    })
  }

  completeWrongKnowledgeRun(runId: string, result: Record<string, unknown>, aiJobId?: string): void {
    this.run(
      `UPDATE question_knowledge_runs SET status='applied', error=NULL, result_json=?, ai_job_id=COALESCE(?, ai_job_id), finished_at=?
       WHERE id=?`,
      JSON.stringify(result), aiJobId ?? null, nowIso(), runId,
    )
  }

  failWrongKnowledgeRun(runId: string, error: string, result?: Record<string, unknown>): void {
    this.run(
      `UPDATE question_knowledge_runs SET status='failed', error=?, result_json=COALESCE(?, result_json), finished_at=?
       WHERE id=?`,
      String(error).slice(0, 500), result ? JSON.stringify(result) : null, nowIso(), runId,
    )
  }

  skipWrongKnowledgeRun(runId: string, reason: string): void {
    this.run(
      "UPDATE question_knowledge_runs SET status='skipped', error=?, finished_at=? WHERE id=?",
      String(reason).slice(0, 500), nowIso(), runId,
    )
  }

  backfillWrongKnowledge(spaceId: string, limit?: number): WrongKnowledgeBackfillResult {
    const questions = this.listQuestions(spaceId, { view: 'wrong', limit: 100000 }).items
    let skipped = 0
    const eligible: Question[] = []
    for (const question of questions) {
      if ((question.knowledgeMode ?? 'auto') === 'manual') { skipped += 1; continue }
      const hash = knowledgeInputHash(question)
      if (this.hasKnowledgeRun(question.id, hash)) { skipped += 1; continue }
      eligible.push(question)
    }
    const max = limit === undefined || limit === null
      ? eligible.length
      : Math.max(1, Math.min(100, Math.trunc(Number(limit) || 1)))
    let queued = 0
    let remaining = 0
    for (let i = 0; i < eligible.length; i++) {
      if (i >= max) { remaining += 1; continue }
      const question = eligible[i]!
      const attempt = this.one<{ id: string }>(
        "SELECT id FROM attempts WHERE space_id=? AND question_id=? AND score<0.5 AND graded_by<>'pending' ORDER BY created_at DESC, rowid DESC LIMIT 1",
        spaceId, question.id,
      )
      if (!attempt) { skipped += 1; continue }
      const id = this.enqueueWrongKnowledgeRun({
        spaceId, questionId: question.id, trigger: 'backfill', attemptId: attempt.id,
        scopeTag: this.getActiveTag() || question.tags.find(tag => String(tag).trim()) || '',
      })
      if (id) queued += 1
      else skipped += 1
    }
    return { queued, skipped, remaining }
  }

  applyKnowledgeLinksToQuizSnapshots(spaceId: string, questionId: string): number {
    const question = this.getQuestion(spaceId, questionId)
    if (question.knowledgeNodeIds.length === 0) return 0
    const rows = this.all<{ id: string; quiz_id: string }>(
      `SELECT qi.id, qi.quiz_id FROM quiz_items qi JOIN quizzes z ON z.id=qi.quiz_id
       WHERE qi.question_id=? AND z.space_id=?
         AND (qi.knowledge_node_ids IS NULL OR TRIM(qi.knowledge_node_ids) IN ('', '[]'))`,
      questionId, spaceId,
    )
    if (rows.length === 0) return 0
    const nodeIds = JSON.stringify(question.knowledgeNodeIds)
    this.tx(() => {
      for (const row of rows) this.run('UPDATE quiz_items SET knowledge_node_ids=? WHERE id=?', nodeIds, row.id)
      for (const quizId of new Set(rows.map(row => row.quiz_id))) this.rebuildQuizReport(spaceId, quizId)
    })
    return rows.length
  }

  /** Re-grade an existing attempt (manual correction) and keep its quiz report coherent. */
  regradeAttempt(spaceId: string, attemptId: string, score: number, feedback = '', errorTags?: string[]): Attempt {
    const row = this.one<Row>('SELECT * FROM attempts WHERE id=? AND space_id=?', attemptId, spaceId)
    if (!row) throw new LearnError('ATTEMPT_NOT_FOUND', '作答记录不存在。')
    const s = clamp(Number(score), 0, 1)
    return this.tx(() => {
      this.run(
        'UPDATE attempts SET score=?, correct=?, graded_by=?, feedback=?, error_tags=? WHERE id=?',
        s, s >= 0.5 ? 1 : 0, 'manual', feedback, JSON.stringify(errorTags ?? json<string[]>(row.error_tags, [])), attemptId,
      )
      const updated = this.attemptFromRow(this.one<Row>('SELECT * FROM attempts WHERE id=?', attemptId)!)
      if (s < 0.5) {
        let scopeTag = this.getActiveTag()
        if (row.quiz_id) {
          const quizRow = this.one<Row>('SELECT config FROM quizzes WHERE id=?', row.quiz_id)
          const config = json<QuizConfig>(quizRow?.config, { count: 0, timeLimitSec: 0, mode: 'basic' })
          scopeTag = String(config.tag || scopeTag || '')
        }
        this.enqueueWrongKnowledgeRun({
          spaceId, questionId: row.question_id, trigger: row.quiz_id ? 'quiz.regrade' : 'regrade',
          quizId: row.quiz_id ?? undefined, attemptId, scopeTag,
        })
      } else {
        this.cancelQueuedKnowledgeRunsForAttempt(attemptId)
      }
      if (row.quiz_id) this.rebuildQuizReport(spaceId, row.quiz_id, undefined, { invalidateAnalysis: true })
      return updated
    })
  }

  regradeQuizItem(spaceId: string, quizId: string, itemId: string, score: number, feedback = '', errorTags?: string[]): Quiz {
    const quizRow = this.one<Row>('SELECT id FROM quizzes WHERE id=? AND space_id=?', quizId, spaceId)
    if (!quizRow) throw new LearnError('QUIZ_NOT_FOUND', '测验不存在。')
    const itemRow = this.one<Row>('SELECT * FROM quiz_items WHERE id=? AND quiz_id=?', itemId, quizId)
    if (!itemRow) throw new LearnError('BAD_REQUEST', '测验题目不存在。')
    const s = Number(score)
    if (!Number.isFinite(s) || s < 0 || s > 1) throw new LearnError('BAD_REQUEST', '改判分数必须在 0 到 1 之间。')
    if (errorTags !== undefined && (!Array.isArray(errorTags) || errorTags.some(tag => typeof tag !== 'string'))) {
      throw new LearnError('BAD_REQUEST', '错因标签必须是字符串数组。')
    }
    const attemptRow = this.one<Row>(
      'SELECT * FROM attempts WHERE space_id=? AND quiz_id=? AND quiz_item_id=? ORDER BY created_at DESC LIMIT 1',
      spaceId, quizId, itemId,
    )
    if (!attemptRow) throw new LearnError('ATTEMPT_NOT_FOUND', '该题没有可改判的作答记录。')
    const previous = this.attemptFromRow(attemptRow)
    return this.tx(() => {
      this.regradeAttempt(spaceId, previous.id, s, String(feedback ?? ''), errorTags === undefined ? undefined : normalizeTags(errorTags))
      this.recordAudit(
        spaceId, 'quiz.regrade', `人工改判测验题目：${String(itemRow.content ?? '').replace(/\s+/g, ' ').slice(0, 80)}`,
        {
          quizId, itemId, attemptId: previous.id, score: s, feedback: String(feedback ?? ''),
          previousScore: previous.score, previousCorrect: previous.correct, previousGradedBy: previous.gradedBy,
        },
        'quiz', quizId,
      )
      return this.getQuiz(spaceId, quizId, { expire: false })
    })
  }

  // ── knowledge graph ──────────────────────────────────────────────────────

  private nodeFromRow(row: Row): KnowledgeNode {
    const node: KnowledgeNode = {
      id: row.id, spaceId: row.space_id, kind: row.kind as NodeKind, title: row.title, summary: row.summary,
      contentMarkdown: row.content_markdown, parentId: row.parent_id ?? null, tags: json<string[]>(row.tags, []),
      aliases: json<string[]>(row.aliases, []),
      sessionIds: json<string[]>(row.session_ids, []), aiGenerated: bool(row.ai_generated), status: row.status,
      positionX: row.position_x === null || row.position_x === undefined ? null : Number(row.position_x),
      positionY: row.position_y === null || row.position_y === undefined ? null : Number(row.position_y),
      pinned: bool(row.pinned), createdAt: row.created_at, updatedAt: row.updated_at,
    }
    if (row.source) node.source = json<SourceRef>(row.source, { kind: 'manual' })
    return node
  }

  listNodes(spaceId: string, tagOverride?: string, includeAncestors = true): KnowledgeNode[] {
    this.getSpace(spaceId)
    const nodes = this.all<Row>('SELECT * FROM nodes WHERE space_id=? ORDER BY created_at ASC', spaceId).map(r => this.nodeFromRow(r))
    const activeTag = tagOverride !== undefined ? tagOverride : this.getActiveTag()
    if (!activeTag) return nodes
    const allowedSessions = this.sessionIdsForTag(spaceId, activeTag)
    const byId = new Map(nodes.map(n => [n.id, n]))
    const keep = new Set<string>()
    for (const n of nodes) {
      if (n.tags.includes(activeTag) || n.sessionIds.some(id => allowedSessions.has(id))) keep.add(n.id)
    }
    // Keep ancestors so parent links of in-scope nodes still resolve in the graph.
    if (includeAncestors) {
      for (const id of [...keep]) {
        let cur = byId.get(id)?.parentId
        let guard = 0
        while (cur && guard++ < 64) { keep.add(cur); cur = byId.get(cur)?.parentId }
      }
    }
    return nodes.filter(n => keep.has(n.id))
  }

  getNode(spaceId: string, nodeId: string): KnowledgeNode {
    const row = this.one<Row>('SELECT * FROM nodes WHERE id=? AND space_id=?', nodeId, spaceId)
    if (!row) throw new LearnError('NODE_NOT_FOUND', '知识点不存在。')
    return this.nodeFromRow(row)
  }

  findNodeByTitle(spaceId: string, title: string, kind?: NodeKind): KnowledgeNode | undefined {
    const t = title.trim().toLowerCase()
    if (!t) return undefined
    const rows = this.all<Row>('SELECT * FROM nodes WHERE space_id=?', spaceId)
    const row = rows.find(r => (!kind || r.kind === kind) && String(r.title).trim().toLowerCase() === t)
    return row ? this.nodeFromRow(row) : undefined
  }

  createNode(input: KnowledgeNodeInput): KnowledgeNode {
    this.getSpace(input.spaceId)
    const title = String(input.title ?? '').trim()
    if (!title) throw new LearnError('EMPTY_TITLE', '知识点标题不能为空。')
    const kind: NodeKind = (input.kind ?? 'concept') as NodeKind
    if (kind === 'concept') {
      const existing = this.findNodeByTitle(input.spaceId, title, 'concept')
      if (existing) return this.mergeNode(existing.id, input)
    }
    if (input.parentId) {
      const p = this.one<{ id: string }>('SELECT id FROM nodes WHERE id=? AND space_id=?', input.parentId, input.spaceId)
      if (!p) throw new LearnError('PARENT_NOT_FOUND', '上级知识点不存在。')
    }
    const id = `n_${randomUUID()}`
    const now = nowIso()
    const source = input.source ? { ...input.source, at: input.source.at ?? now } : undefined
    const sessionIds = [...new Set(asStringArray(input.sessionIds).concat(input.source?.sessionId ? [input.source.sessionId] : []))]
    this.run(
      `INSERT INTO nodes(id, space_id, kind, title, summary, content_markdown, parent_id, tags, source, session_ids,
         ai_generated, status, position_x, position_y, pinned, aliases, created_at, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, input.spaceId, kind, title, String(input.summary ?? '').trim(), String(input.contentMarkdown ?? '').trim(),
      input.parentId ?? null, JSON.stringify(normalizeTags(input.tags)), source ? JSON.stringify(source) : null,
      JSON.stringify(sessionIds), input.aiGenerated ? 1 : 0, input.status ?? 'confirmed',
      input.positionX ?? null, input.positionY ?? null, input.pinned ? 1 : 0,
      JSON.stringify(normalizeKnowledgeAliases(input.aliases)), now, now,
    )
    return this.getNode(input.spaceId, id)
  }

  private mergeNode(nodeId: string, patch: Partial<KnowledgeNodeInput>): KnowledgeNode {
    const existing = this.getNode(patch.spaceId ?? '', nodeId)
    const sessionIds = [...new Set([...existing.sessionIds, ...asStringArray(patch.sessionIds), ...(patch.source?.sessionId ? [patch.source.sessionId] : [])])]
    const tags = normalizeTags([...existing.tags, ...(patch.tags ?? [])])
    const aliases = [...new Set([...(existing.aliases ?? []), ...normalizeKnowledgeAliases(patch.aliases)])]
    let content = existing.contentMarkdown
    if (patch.contentMarkdown && patch.contentMarkdown.trim() && !content.includes(patch.contentMarkdown.trim())) {
      content = content ? `${content}\n\n${patch.contentMarkdown.trim()}` : patch.contentMarkdown.trim()
    }
    let summary = existing.summary
    if (!summary && patch.summary) summary = patch.summary.trim()
    this.run(
      'UPDATE nodes SET content_markdown=?, summary=?, tags=?, session_ids=?, aliases=?, updated_at=? WHERE id=?',
      content, summary, JSON.stringify(tags), JSON.stringify(sessionIds), JSON.stringify(aliases), nowIso(), nodeId,
    )
    return this.getNode(existing.spaceId, nodeId)
  }

  updateNode(spaceId: string, nodeId: string, patch: Partial<KnowledgeNodeInput> & { status?: 'confirmed' | 'pending'; pinned?: boolean }): KnowledgeNode {
    const existing = this.getNode(spaceId, nodeId)
    const sets: string[] = []
    const params: any[] = []
    const assign = (col: string, value: any) => { sets.push(`${col}=?`); params.push(value) }
    if (patch.title !== undefined) {
      const title = String(patch.title).trim()
      if (!title) throw new LearnError('EMPTY_TITLE', '知识点标题不能为空。')
      assign('title', title)
    }
    if (patch.kind !== undefined) assign('kind', patch.kind)
    if (patch.summary !== undefined) assign('summary', String(patch.summary))
    if (patch.contentMarkdown !== undefined) assign('content_markdown', String(patch.contentMarkdown))
    if (patch.parentId !== undefined) {
      if (patch.parentId === nodeId) throw new LearnError('INVALID_PARENT', '知识点不能成为自己的上级。')
      if (patch.parentId) {
        const p = this.one<{ id: string }>('SELECT id FROM nodes WHERE id=? AND space_id=?', patch.parentId, spaceId)
        if (!p) throw new LearnError('PARENT_NOT_FOUND', '上级知识点不存在。')
        // Prevent cycles.
        let cur: string | null = patch.parentId
        while (cur) {
          if (cur === nodeId) throw new LearnError('INVALID_PARENT', '不能把知识点移动到自己的下级。')
          const row: { parent_id: string | null } | undefined = this.one('SELECT parent_id FROM nodes WHERE id=?', cur)
          cur = row?.parent_id ?? null
        }
      }
      assign('parent_id', patch.parentId || null)
    }
    if (patch.tags !== undefined) assign('tags', JSON.stringify(normalizeTags(patch.tags)))
    if (patch.aliases !== undefined) assign('aliases', JSON.stringify(normalizeKnowledgeAliases(patch.aliases)))
    if (patch.source !== undefined) assign('source', patch.source ? JSON.stringify(patch.source) : null)
    if (patch.sessionIds !== undefined) assign('session_ids', JSON.stringify(asStringArray(patch.sessionIds)))
    if (patch.status !== undefined) assign('status', patch.status)
    if (patch.aiGenerated !== undefined) assign('ai_generated', patch.aiGenerated ? 1 : 0)
    if (patch.positionX !== undefined) assign('position_x', patch.positionX)
    if (patch.positionY !== undefined) assign('position_y', patch.positionY)
    if (patch.pinned !== undefined) assign('pinned', patch.pinned ? 1 : 0)
    if (sets.length > 0) {
      assign('updated_at', nowIso())
      this.run(`UPDATE nodes SET ${sets.join(', ')} WHERE id=? AND space_id=?`, ...params, nodeId, spaceId)
    }
    return this.getNode(spaceId, nodeId)
  }

  private quizSnapshotsForSpace(spaceId: string): Array<{ id: string; knowledge_node_ids: string }> {
    return this.all<{ id: string; knowledge_node_ids: string }>(
      `SELECT qi.id, qi.knowledge_node_ids FROM quiz_items qi
       JOIN quizzes z ON z.id=qi.quiz_id WHERE z.space_id=?`, spaceId,
    )
  }

  private countQuizRefsForNodes(spaceId: string, nodeIds: string[]): number {
    const wanted = new Set(nodeIds.filter(Boolean))
    if (wanted.size === 0) return 0
    let count = 0
    for (const row of this.quizSnapshotsForSpace(spaceId)) {
      const parsed = json<unknown>(row.knowledge_node_ids, undefined)
      if (Array.isArray(parsed) && parsed.some(id => typeof id === 'string' && wanted.has(id))) count += 1
    }
    return count
  }

  private removeNodeIdsFromQuizSnapshots(spaceId: string, nodeIds: string[]): number {
    const wanted = new Set(nodeIds.filter(Boolean))
    if (wanted.size === 0) return 0
    let changed = 0
    const now = nowIso()
    for (const row of this.quizSnapshotsForSpace(spaceId)) {
      const parsed = json<unknown>(row.knowledge_node_ids, undefined)
      if (!Array.isArray(parsed)) continue
      const next = parsed.filter(id => !(typeof id === 'string' && wanted.has(id)))
      if (next.length === parsed.length) continue
      this.run('UPDATE quiz_items SET knowledge_node_ids=? WHERE id=?', JSON.stringify(next), row.id)
      changed += 1
    }
    const reports = this.all<{ quiz_id: string; report: string }>(
      `SELECT r.quiz_id, r.report FROM quiz_reports r
       JOIN quizzes z ON z.id=r.quiz_id WHERE z.space_id=?`, spaceId,
    )
    for (const row of reports) {
      const parsed = json<unknown>(row.report, undefined)
      if (!isRecord(parsed)) continue
      const nextReport: Record<string, unknown> = { ...parsed }
      let reportChanged = false
      if (Array.isArray(parsed.byKnowledge)) {
        const next = parsed.byKnowledge.filter(item =>
          !(isRecord(item) && typeof item.nodeId === 'string' && wanted.has(item.nodeId)))
        if (next.length !== parsed.byKnowledge.length) {
          nextReport.byKnowledge = next
          reportChanged = true
        }
      }
      if (Array.isArray(parsed.masteryDelta)) {
        const next = parsed.masteryDelta.filter(item =>
          !(isRecord(item) && typeof item.nodeId === 'string' && wanted.has(item.nodeId)))
        if (next.length !== parsed.masteryDelta.length) {
          nextReport.masteryDelta = next
          reportChanged = true
        }
      }
      if (!reportChanged) continue
      this.run(
        'UPDATE quiz_reports SET report=?, updated_at=? WHERE quiz_id=?',
        JSON.stringify(nextReport), now, row.quiz_id,
      )
      changed += 1
    }
    return changed
  }

  getNodeDeleteImpact(spaceId: string, nodeId: string): GraphNodeDeleteImpact {
    const node = this.getNode(spaceId, nodeId)
    const questionLinks = Number(this.one<{ n: number }>(
      `SELECT COUNT(*) AS n FROM question_nodes qn
       JOIN questions q ON q.id=qn.question_id WHERE qn.node_id=? AND q.space_id=?`,
      nodeId, spaceId,
    )?.n ?? 0)
    const edges = Number(this.one<{ n: number }>(
      'SELECT COUNT(*) AS n FROM edges WHERE space_id=? AND (from_node=? OR to_node=?)',
      spaceId, nodeId, nodeId,
    )?.n ?? 0)
    const children = Number(this.one<{ n: number }>(
      'SELECT COUNT(*) AS n FROM nodes WHERE space_id=? AND parent_id=?', spaceId, nodeId,
    )?.n ?? 0)
    const quizRefs = this.countQuizRefsForNodes(spaceId, [nodeId])
    const parent = node.parentId
      ? this.one<{ title: string }>('SELECT title FROM nodes WHERE id=? AND space_id=?', node.parentId, spaceId)
      : undefined
    const messages = [
      children > 0
        ? `删除后 ${children} 个下级知识点会改为挂到${parent?.title ? `「${compactLabel(parent.title)}」` : '顶层'}。`
        : '没有下级知识点需要重新挂载。',
      questionLinks > 0 ? `将解除 ${questionLinks} 道题与该知识点的关联（题目保留）。` : '没有题目关联该知识点。',
      edges > 0 ? `将同时删除 ${edges} 条相连知识关系。` : '没有相连的知识关系。',
      quizRefs > 0 ? `将从 ${quizRefs} 个测验快照中移除该知识点引用。` : '没有测验快照引用该知识点。',
    ]
    const impact: GraphNodeDeleteImpact = { nodeId, title: node.title, questionLinks, edges, children, quizRefs, messages }
    if (parent?.title) impact.parentTitle = parent.title
    return impact
  }

  deleteNode(spaceId: string, nodeId: string): GraphNodeDeleteImpact {
    const existing = this.getNode(spaceId, nodeId)
    return this.tx(() => {
      const impact = this.getNodeDeleteImpact(spaceId, nodeId)
      this.run('UPDATE nodes SET parent_id=?, updated_at=? WHERE parent_id=? AND space_id=?', existing.parentId ?? null, nowIso(), nodeId, spaceId)
      this.removeNodeIdsFromQuizSnapshots(spaceId, [nodeId])
      this.run('DELETE FROM nodes WHERE id=? AND space_id=?', nodeId, spaceId)
      this.recordAudit(
        spaceId, 'graph.node.delete', `删除知识点「${compactLabel(existing.title, 80)}」`,
        { ...impact }, 'node', nodeId,
      )
      return impact
    })
  }

  listEdges(spaceId: string): KnowledgeEdge[] {
    return this.all<Row>('SELECT * FROM edges WHERE space_id=? ORDER BY created_at ASC', spaceId).map(r => ({
      id: r.id, spaceId: r.space_id, from: r.from_node, to: r.to_node, relation: r.relation as EdgeRelation,
      label: r.label, weight: Number(r.weight), aiGenerated: bool(r.ai_generated), status: r.status, createdAt: r.created_at,
    }))
  }

  createEdge(input: KnowledgeEdgeInput): KnowledgeEdge {
    const from = this.getNode(input.spaceId, input.from)
    const to = this.getNode(input.spaceId, input.to)
    if (from.id === to.id) throw new LearnError('SELF_EDGE', '知识点不能连接到自身。')
    const relation: EdgeRelation = input.relation ?? 'related'
    const existing = this.one<Row>(
      'SELECT * FROM edges WHERE space_id=? AND from_node=? AND to_node=? AND relation=?',
      input.spaceId, from.id, to.id, relation,
    )
    if (existing) return this.listEdges(input.spaceId).find(e => e.id === existing.id)!
    const id = `e_${randomUUID()}`
    const label = String(input.label ?? '').trim() || relationLabel(relation)
    this.run(
      `INSERT INTO edges(id, space_id, from_node, to_node, relation, label, weight, ai_generated, status, created_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, input.spaceId, from.id, to.id, relation, label, clamp(Number(input.weight ?? 1) || 1, 0.1, 5),
      input.aiGenerated ? 1 : 0, input.status ?? 'confirmed', nowIso(),
    )
    return this.listEdges(input.spaceId).find(e => e.id === id)!
  }

  updateEdge(spaceId: string, edgeId: string, patch: Partial<KnowledgeEdgeInput> & { status?: 'confirmed' | 'pending' }): KnowledgeEdge {
    const existing = this.listEdges(spaceId).find(e => e.id === edgeId)
    if (!existing) throw new LearnError('EDGE_NOT_FOUND', '知识关系不存在。')
    const relation = patch.relation ?? existing.relation
    const label = patch.label ?? existing.label
    const weight = patch.weight !== undefined ? clamp(Number(patch.weight) || 1, 0.1, 5) : existing.weight
    this.run('UPDATE edges SET relation=?, label=?, weight=?, status=? WHERE id=? AND space_id=?',
      relation, label || relationLabel(relation), weight, patch.status ?? existing.status, edgeId, spaceId)
    return this.listEdges(spaceId).find(e => e.id === edgeId)!
  }

  getEdgeDeleteImpact(spaceId: string, edgeId: string): GraphEdgeDeleteImpact {
    const row = this.one<Row>('SELECT * FROM edges WHERE id=? AND space_id=?', edgeId, spaceId)
    if (!row) throw new LearnError('EDGE_NOT_FOUND', '知识关系不存在。')
    const from = this.one<{ title: string }>('SELECT title FROM nodes WHERE id=?', row.from_node)
    const to = this.one<{ title: string }>('SELECT title FROM nodes WHERE id=?', row.to_node)
    const impact: GraphEdgeDeleteImpact = {
      edgeId, fromTitle: from?.title ?? '', toTitle: to?.title ?? '', relation: String(row.relation),
    }
    if (row.label) impact.label = String(row.label)
    return impact
  }

  deleteEdge(spaceId: string, edgeId: string): GraphEdgeDeleteImpact {
    const impact = this.getEdgeDeleteImpact(spaceId, edgeId)
    this.tx(() => {
      this.run('DELETE FROM edges WHERE id=? AND space_id=?', edgeId, spaceId)
      this.recordAudit(
        spaceId, 'graph.edge.delete', `删除知识关系：${compactLabel(impact.fromTitle, 40)} → ${compactLabel(impact.toTitle, 40)}`,
        { ...impact }, 'edge', edgeId,
      )
    })
    return impact
  }

  /** Nodes, questions, attempts, derived wrong states and mastery in one snapshot. */
  masterySnapshot(spaceId: string): {
    nodes: KnowledgeNode[]; questions: Question[]; attempts: Attempt[]
    views: Record<string, MasteryView>; wrongStates: Record<string, WrongState>
  } {
    const nodes = this.listNodes(spaceId)
    const questions = this.listQuestions(spaceId, { limit: 100000, includeArchived: true } as QuestionListFilters).items
    const qids = new Set(questions.map(q => q.id))
    const attempts = this.allAttempts(spaceId).filter(a => qids.has(a.questionId))
    const wrongStates = wrongStatesByQuestion(attempts)
    const settings = this.getSettings()
    const views = computeMastery({
      nodes, questions, attempts, wrongStates,
      params: { halfLifeDays: settings.halfLifeDays },
    })
    return { nodes, questions, attempts, views, wrongStates }
  }

  getGraphPayload(spaceId: string, opts: { sessionId?: string; includePending?: boolean } = {}): GraphPayload {
    const snap = this.masterySnapshot(spaceId)
    const linksByQ = new Map<string, Question[]>()
    for (const q of snap.questions) {
      for (const nodeId of q.knowledgeNodeIds) {
        const arr = linksByQ.get(nodeId)
        if (arr) arr.push(q)
        else linksByQ.set(nodeId, [q])
      }
    }
    let nodes = snap.nodes.map(node => {
      const qs = linksByQ.get(node.id) ?? []
      return {
        ...node,
        mastery: snap.views[node.id] ?? (node.kind !== 'concept' && node.parentId ? snap.views[node.parentId] : undefined),
        questionCount: qs.length,
        wrongCount: qs.filter(q => snap.wrongStates[q.id]?.unresolved).length,
      } as KnowledgeNode
    })
    let edges = this.listEdges(spaceId)
    if (opts.sessionId) {
      const sessionId = opts.sessionId
      const keep = new Set<string>()
      for (const node of nodes) {
        const linkedSessionQ = (linksByQ.get(node.id) ?? []).some(q => q.source.sessionId === sessionId)
        if (node.sessionIds.includes(sessionId) || linkedSessionQ) keep.add(node.id)
      }
      // Include attachment children of kept concepts and the ancestors of every kept node.
      for (const node of nodes) if (node.parentId && keep.has(node.parentId)) keep.add(node.id)
      for (const id of [...keep]) {
        let cur = nodes.find(n => n.id === id)?.parentId
        while (cur) { keep.add(cur); cur = nodes.find(n => n.id === cur)?.parentId }
      }
      // A session filter with no matches must yield an empty session view, never the whole graph.
      nodes = nodes.filter(n => keep.has(n.id))
      edges = edges.filter(e => keep.has(e.from) && keep.has(e.to))
    }
    if (!opts.includePending) {
      // Pending proposals are shown in the editor, not silently mixed into the confirmed graph.
    }
    const visibleNodeIds = new Set(nodes.map(n => n.id))
    edges = edges.filter(e => visibleNodeIds.has(e.from) && visibleNodeIds.has(e.to))
    const sessionsMap = new Map<string, { id: string; title: string; updatedAt?: string; source: 'dsh' | 'deepseek' | 'learn' }>()
    for (const n of nodes) for (const sid of n.sessionIds) if (!sessionsMap.has(sid)) sessionsMap.set(sid, { id: sid, title: `会话 ${sid.slice(0, 8)}`, source: 'dsh' })
    for (const q of snap.questions) if (q.source.sessionId) sessionsMap.set(q.source.sessionId, { id: q.source.sessionId, title: q.source.sessionTitle ?? `会话 ${q.source.sessionId.slice(0, 8)}`, updatedAt: q.source.at, source: 'dsh' })
    return { spaceId, nodes, edges, mastery: snap.views, sessions: [...sessionsMap.values()], generatedAt: nowIso() }
  }

  getNodeDetail(spaceId: string, nodeId: string): NodeDetail {
    const snap = this.masterySnapshot(spaceId)
    const base = snap.nodes.find(n => n.id === nodeId)
    if (!base) throw new LearnError('NODE_NOT_FOUND', '知识点不存在。')
    const questions = snap.questions.filter(q => q.knowledgeNodeIds.includes(nodeId))
    const mastery = snap.views[nodeId] ?? (base.parentId ? snap.views[base.parentId] : undefined)
    const node: KnowledgeNode = {
      ...base, mastery, questionCount: questions.length,
      wrongCount: questions.filter(q => snap.wrongStates[q.id]?.unresolved).length,
    }
    const evidence = base.kind === 'concept'
      ? buildMasteryEvidence({ nodes: snap.nodes, questions: snap.questions, attempts: snap.attempts, wrongStates: snap.wrongStates, params: { halfLifeDays: this.getSettings().halfLifeDays } }, nodeId)
      : []
    return {
      node, mastery: node.mastery, evidence, questions,
      children: snap.nodes.filter(n => n.parentId === nodeId),
      edges: this.listEdges(spaceId).filter(e => e.from === nodeId || e.to === nodeId),
    }
  }

  /** Resolve or create a concept by title; used by the tutor tools and imports. */
  upsertConceptByTitle(spaceId: string, title: string, input: Partial<KnowledgeNodeInput> = {}): KnowledgeNode {
    const existing = this.findNodeByTitle(spaceId, title, 'concept')
    if (existing) {
      // Merge only metadata, never silently replace the learner's edited content.
      return this.mergeNode(existing.id, { ...input, spaceId })
    }
    return this.createNode({ ...input, spaceId, kind: 'concept', title })
  }

  // ── attempts & quizzes ────────────────────────────────────────────────────

  private insertAttempt(spaceId: string, question: Question, input: AttemptInput, graded: {
    score: number; correct: boolean; gradedBy: Attempt['gradedBy']; feedback: string; errorTags?: string[]
  }): Attempt {
    const id = `a_${randomUUID()}`
    const now = input.quizId ? (nowIso()) : nowIso()
    this.run(
      `INSERT INTO attempts(id, space_id, question_id, quiz_id, quiz_item_id, context, answer, score, correct, confidence,
         hints_used, duration_ms, graded_by, feedback, error_tags, created_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, spaceId, question.id, input.quizId ?? null, input.quizItemId ?? null, input.context ?? 'practice',
      JSON.stringify(input.answer ?? {}), clamp(graded.score, 0, 1), graded.correct ? 1 : 0,
      input.confidence ?? null, Math.max(0, Math.trunc(input.hintsUsed ?? 0)), Math.max(0, Math.round(input.durationMs ?? 0)),
      graded.gradedBy, graded.feedback, JSON.stringify(normalizeTags(graded.errorTags)), now,
    )
    return this.attemptFromRow(this.one<Row>('SELECT * FROM attempts WHERE id=?', id)!)
  }

  /** Record a standalone practice / tutor / review attempt. */
  recordAttempt(spaceId: string, input: AttemptInput): Attempt {
    if (input.quizId !== undefined || input.quizItemId !== undefined) {
      throw new LearnError('BAD_REQUEST', '独立练习不能写入测验作答，请通过 quizzes.submit 交卷。')
    }
    const q = this.getQuestion(spaceId, input.questionId)
    let graded: { score: number; correct: boolean; gradedBy: Attempt['gradedBy']; feedback: string; errorTags?: string[] }
    if (q.autoGradable) {
      const g = gradeObjective(q, input.answer ?? {})
      graded = { score: g.score, correct: g.correct, gradedBy: 'code', feedback: g.feedback }
    } else if (typeof input.selfScore === 'number' && Number.isFinite(input.selfScore)) {
      const s = clamp(input.selfScore, 0, 1)
      graded = { score: s, correct: s >= 0.5, gradedBy: 'manual', feedback: input.feedback ?? '自评' }
    } else {
      graded = { score: 0, correct: false, gradedBy: 'pending', feedback: input.feedback ?? '等待 AI 批改' }
    }
    return this.tx(() => {
      const attempt = this.insertAttempt(spaceId, q, { ...input, context: input.context ?? 'practice' }, graded)
      if (graded.gradedBy !== 'pending' && graded.score < 0.5) {
        this.enqueueWrongKnowledgeRun({
          spaceId, questionId: q.id, trigger: 'practice', attemptId: attempt.id,
          scopeTag: this.getActiveTag() || q.tags.find(tag => String(tag).trim()) || '',
        })
      }
      return attempt
    })
  }

  selectQuizQuestions(spaceId: string, config: QuizConfig, excludeIds: string[] = []): Question[] {
    this.getSpace(spaceId)
    let pool = this.listQuestions(spaceId, { limit: 100000 } as QuestionListFilters).items
      .filter(q => q.status === 'active' || q.status === 'needs_review')
      .filter(q => q.answerSource !== 'ai_conflict' && q.answerStatus !== 'conflict' && q.answerSource !== 'missing')
    if (config.questionOrigin === 'original') {
      pool = pool.filter(q => !q.aiGenerated && q.source?.kind !== 'ai')
    } else if (config.questionOrigin === 'ai') {
      pool = pool.filter(q => q.aiGenerated || q.source?.kind === 'ai')
    }
    if (config.mode === 'basic') pool = pool.filter(q => q.autoGradable)
    if (config.subject) {
      const subject = config.subject.trim()
      pool = pool.filter(q => q.subject === subject || q.tags.includes(subject))
    }
    if (config.knowledgeNodeIds && config.knowledgeNodeIds.length > 0) {
      const set = new Set(config.knowledgeNodeIds)
      pool = pool.filter(q => q.knowledgeNodeIds.some(id => set.has(id)))
    }
    if (config.difficulty === 'easy') pool = pool.filter(q => q.difficulty <= 2.5)
    else if (config.difficulty === 'medium') pool = pool.filter(q => q.difficulty > 2.5 && q.difficulty < 4)
    else if (config.difficulty === 'hard') pool = pool.filter(q => q.difficulty >= 4)
    const excluded = new Set(excludeIds)
    pool = pool.filter(q => !excluded.has(q.id))
    const count = clamp(Math.trunc(Number(config.count) || 5), 1, 60)
    const shuffle = (arr: Question[]) => {
      const a = [...arr]
      for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1))
        ;[a[i], a[j]] = [a[j]!, a[i]!]
      }
      return a
    }
    if (config.typeCounts !== undefined && config.typeCounts !== null) {
      if (typeof config.typeCounts !== 'object' || Array.isArray(config.typeCounts)) {
        throw new LearnError('BAD_REQUEST', '题型数量配置格式无效。')
      }
      let total = 0
      for (const [key, raw] of Object.entries(config.typeCounts as Record<string, unknown>)) {
        if (!QUESTION_TYPE_ORDER.includes(key as QuestionType)) {
          throw new LearnError('BAD_REQUEST', `未知题型：${key}`)
        }
        if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 20) {
          throw new LearnError('BAD_REQUEST', `题型 ${key} 的数量必须是 0–20 的整数。`)
        }
        total += raw
      }
      if (total < 1) throw new LearnError('BAD_REQUEST', '请至少为一个题型选择数量。')
      if (total > 60) throw new LearnError('BAD_REQUEST', '总题量不能超过 60 道。')
      const chosen: Question[] = []
      for (const type of QUESTION_TYPE_ORDER) {
        const quota = Math.max(0, Math.min(30, Math.trunc(Number(config.typeCounts[type]) || 0)))
        if (quota <= 0) continue
        const typePool = pool.filter(q => q.type === type && !excluded.has(q.id))
        const ordered = config.wrongFirst
          ? [...shuffle(typePool.filter(q => q.stats?.wrong.unresolved)), ...shuffle(typePool.filter(q => !q.stats?.wrong.unresolved))]
          : shuffle(typePool)
        const typeChosen = ordered.slice(0, quota)
        chosen.push(...typeChosen)
      }
      return sortQuizQuestionsByType(chosen).slice(0, count)
    }
    if (config.wrongFirst) {
      const wrong = shuffle(pool.filter(q => q.stats?.wrong.unresolved))
      const rest = shuffle(pool.filter(q => !q.stats?.wrong.unresolved))
      return sortQuizQuestionsByType([...wrong, ...rest].slice(0, count))
    }
    return sortQuizQuestionsByType(shuffle(pool).slice(0, count))
  }

  createQuiz(spaceId: string, config: QuizConfig, opts: { questionIds?: string[]; title?: string } = {}): Quiz {
    this.getSpace(spaceId)
    const count = clamp(Math.trunc(Number(config.count) || 5), 1, 60)
    let questions: Question[]
    if (opts.questionIds && opts.questionIds.length > 0) {
      const uniqueIds = [...new Set(opts.questionIds)]
      questions = uniqueIds.map(id => this.getQuestion(spaceId, id))
      if (questions.length < count) {
        throw new LearnError('NOT_ENOUGH_QUESTIONS', `可用题目不足：需要 ${count} 道，目前只有 ${questions.length} 道。`, { requested: count, available: questions.length })
      }
      questions = questions.slice(0, count)
      questions = sortQuizQuestionsByType(questions)
    } else {
      questions = this.selectQuizQuestions(spaceId, config)
      if (questions.length < count) {
        throw new LearnError('NOT_ENOUGH_QUESTIONS', `可用题目不足：需要 ${count} 道，目前只有 ${questions.length} 道。`, { requested: count, available: questions.length })
      }
    }
    if (config.mode === 'basic') {
      const bad = questions.find(q => !q.autoGradable)
      if (bad) throw new LearnError('NOT_AUTO_GRADABLE', '基础做题只支持可自动判分的客观题。')
    }
    const id = `qz_${randomUUID()}`
    const now = nowIso()
    const timeLimitSec = Math.max(0, Math.trunc(Number(config.timeLimitSec) || 0))
    const started = new Date()
    const deadline = new Date(started.getTime() + (timeLimitSec > 0 ? timeLimitSec * 1000 : 1000 * 60 * 60 * 24 * 365 * 10))
    const title = (opts.title ?? '').trim() || `${config.subject?.trim() || '综合'} · ${questions.length} 题 · ${shortDate(now)}`
    const fullConfig: QuizConfig = { ...config, count: questions.length, timeLimitSec }
    this.tx(() => {
      this.run(
        `INSERT INTO quizzes(id, space_id, title, mode, status, config, draft_answers, started_at, deadline_at, created_at, updated_at)
         VALUES(?, ?, ?, ?, 'active', ?, '{}', ?, ?, ?, ?)`,
        id, spaceId, title, config.mode === 'smart' ? 'smart' : 'basic', JSON.stringify(fullConfig),
        started.toISOString(), deadline.toISOString(), now, now,
      )
      questions.forEach((q, i) => {
        const itemId = `qi_${randomUUID()}`
        this.run(
          `INSERT INTO quiz_items(id, quiz_id, question_id, position, points, content, type, options, answer, answer_text,
             explanation, knowledge_node_ids, difficulty, source, ai_generated, auto_gradable)
           VALUES(?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          itemId, id, q.id, i, q.content, q.type, JSON.stringify(q.options), JSON.stringify(q.answer), q.answerText,
          q.explanation, JSON.stringify(q.knowledgeNodeIds), q.difficulty, JSON.stringify(q.source), q.aiGenerated ? 1 : 0, q.autoGradable ? 1 : 0,
        )
      })
    })
    return this.getQuiz(spaceId, id)
  }

  private quizFromRow(row: Row, questions?: QuizQuestionView[]): Quiz {
    const quiz: Quiz = {
      id: row.id, spaceId: row.space_id, title: row.title, mode: row.mode as QuizMode,
      status: row.status as QuizStatus, config: json<QuizConfig>(row.config, { count: 0, timeLimitSec: 0, mode: 'basic' }),
      questionCount: Number(this.one<{ n: number }>('SELECT COUNT(*) AS n FROM quiz_items WHERE quiz_id=?', row.id)?.n ?? 0),
      startedAt: row.started_at, deadlineAt: row.deadline_at, createdAt: row.created_at, updatedAt: row.updated_at,
      score: row.score === null || row.score === undefined ? null : Number(row.score),
      total: row.total === null || row.total === undefined ? null : Number(row.total),
    }
    if (row.submitted_at) quiz.submittedAt = row.submitted_at
    if (row.graded_at) quiz.gradedAt = row.graded_at
    if (questions) quiz.questions = questions
    if (row.status === 'active') {
      quiz.answers = json<Record<string, AttemptAnswer>>(row.draft_answers, {})
      const draftMeta = json<QuizDraftMeta>(row.draft_meta, {})
      if (isRecord(draftMeta) && Object.keys(draftMeta).length > 0) quiz.draftMeta = draftMeta
    }
    return quiz
  }

  private loadQuizItems(quizId: string): Row[] {
    return this.all<Row>('SELECT * FROM quiz_items WHERE quiz_id=? ORDER BY position ASC', quizId)
  }

  private quizQuestionsView(items: Row[]): QuizQuestionView[] {
    return items.map(it => ({
      id: it.question_id, order: Number(it.position), content: it.content, type: it.type as QuestionType,
      options: json<QuestionOption[]>(it.options, []), difficulty: Number(it.difficulty),
      tags: [], knowledgeNodeIds: json<string[]>(it.knowledge_node_ids, []),
      source: json<SourceRef>(it.source, { kind: 'manual' }), aiGenerated: bool(it.ai_generated),
      autoGradable: bool(it.auto_gradable),
    }))
  }

  private quizResults(spaceId: string, quizId: string, items: Row[]): QuizResultItem[] {
    const attempts = this.all<Row>('SELECT * FROM attempts WHERE quiz_id=? ORDER BY created_at ASC', quizId).map(r => this.attemptFromRow(r))
    const byItem = new Map<string, Attempt>()
    for (const a of attempts) {
      if (a.quizItemId) byItem.set(a.quizItemId, a)
    }
    const currentQuestions = new Map(this.all<Row>(
      'SELECT id, answer_source, answer_status FROM questions WHERE space_id=?', spaceId,
    ).map(row => [String(row.id), row]))
    return items.map(it => {
      const current = currentQuestions.get(String(it.question_id))
      const blocked = !current || quizQuestionBlocked(current.answer_source, current.answer_status)
      const a = blocked ? undefined : byItem.get(it.id)
      const answer: AttemptAnswer = a?.answer ?? {}
      return {
        itemId: String(it.id), questionId: it.question_id, order: Number(it.position), content: it.content, type: it.type as QuestionType,
        options: json<QuestionOption[]>(it.options, []), yourAnswer: answer,
        answer: { ...json<AnswerSpec>(it.answer, { type: it.type as QuestionType }), type: it.type as QuestionType },
        answerText: it.answer_text, explanation: it.explanation, correct: a?.correct ?? false, score: a?.score ?? 0,
        gradedBy: a?.gradedBy ?? 'unanswered',
        feedback: a?.feedback ?? (blocked ? '题目状态已变化，未判分' : '未作答'),
        errorTags: a?.errorTags ?? [],
        knowledgeNodeIds: json<string[]>(it.knowledge_node_ids, []), aiGenerated: bool(it.ai_generated),
        source: json<SourceRef>(it.source, { kind: 'manual' }),
      } as QuizResultItem & { errorTags: string[] }
    })
  }

  private makeReport(spaceId: string, quizRow: Row, items: Row[], before: ReturnType<LearnStore['masterySnapshot']>, after: ReturnType<LearnStore['masterySnapshot']>, results: QuizResultItem[]): QuizReport {
    const unansweredCount = results.filter(r => r.gradedBy === 'unanswered').length
    const graded = results.filter(r => r.gradedBy !== 'pending' && r.gradedBy !== 'unanswered')
    const correctCount = graded.filter(r => r.score >= 0.5).length
    const wrongCount = graded.filter(r => r.score < 0.5).length
    const pendingCount = results.filter(r => r.gradedBy === 'pending').length
    const accuracy = graded.length > 0 ? correctCount / graded.length : 0
    const byK = new Map<string, { nodeId: string; title: string; correct: number; total: number; rate: number }>()
    for (const r of results) {
      if (r.gradedBy === 'pending' || r.gradedBy === 'unanswered') continue
      for (const nodeId of r.knowledgeNodeIds) {
        const node = after.nodes.find(n => n.id === nodeId)
        if (!node || node.kind !== 'concept') continue
        const cur = byK.get(nodeId) ?? { nodeId, title: node.title, correct: 0, total: 0, rate: 0 }
        cur.total += 1
        if (r.score >= 0.5) cur.correct += 1
        cur.rate = cur.total > 0 ? cur.correct / cur.total : 0
        byK.set(nodeId, cur)
      }
    }
    const masteryDelta: KnowledgeDelta[] = []
    for (const node of after.nodes) {
      if (node.kind !== 'concept') continue
      const b = before.views[node.id]?.value ?? 50
      const a = after.views[node.id]?.value ?? 50
      if (Math.abs(a - b) >= 0.05) masteryDelta.push({
        nodeId: node.id, title: node.title, before: Math.round(b * 10) / 10, after: Math.round(a * 10) / 10,
        delta: Math.round((a - b) * 10) / 10,
      })
    }
    masteryDelta.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
    const tagCounts = new Map<string, number>()
    for (const r of results) for (const t of ((r as any).errorTags ?? [])) tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1)
    const errorTags = [...tagCounts.entries()].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count)
    let headline = '这一轮做完了，先看一眼错在哪。'
    if (pendingCount > 0) headline = `已交卷，还有 ${pendingCount} 道题等待 AI 批改。`
    else if (unansweredCount > 0) headline = `还有 ${unansweredCount} 道题未作答，成绩按已作答题目统计。`
    else if (accuracy >= 0.8) headline = '状态很稳，挑一组变式把手感固化下来。'
    else if (wrongCount > 0 && wrongCount <= 2) headline = '只差一两个细节，先把这两道错题弄清楚。'
    else if (wrongCount > 2) headline = '错题已经替你收好，今天先补最薄的一处。'
    const nextAction = pendingCount > 0
      ? { label: '稍后查看批改', view: 'report' }
      : wrongCount > 0
        ? { label: '现在重做错题', view: 'wrong' }
        : accuracy >= 0.8
          ? { label: '做一组变式巩固', view: 'quiz' }
          : { label: '回看知识树', view: 'graph' }
    return {
      score: Math.round(results.reduce((s, r) => s + r.score, 0) * 100) / 100, total: results.length,
      accuracy: Math.round(accuracy * 1000) / 1000, correctCount, wrongCount, pendingCount, unansweredCount,
      durationMs: Math.max(0, (quizRow.submitted_at ? Date.parse(quizRow.submitted_at) : Date.now()) - Date.parse(quizRow.started_at)),
      byKnowledge: [...byK.values()].sort((a, b) => a.rate - b.rate),
      masteryDelta, errorTags, headline, nextAction,
    }
  }

  saveQuizDraft(spaceId: string, quizId: string, answers: Record<string, AttemptAnswer>, meta?: QuizDraftMeta): Quiz {
    const row = this.one<Row>('SELECT * FROM quizzes WHERE id=? AND space_id=?', quizId, spaceId)
    if (!row) throw new LearnError('QUIZ_NOT_FOUND', '测验不存在。')
    if (row.status !== 'active') return this.getQuiz(spaceId, quizId, { expire: false })
    if (Date.now() > Date.parse(row.deadline_at) + QUIZ_GRACE_MS) return this.getQuiz(spaceId, quizId)
    const draftMeta = meta === undefined ? row.draft_meta : JSON.stringify(normalizeQuizDraftMeta(meta))
    this.run('UPDATE quizzes SET draft_answers=?, draft_meta=?, updated_at=? WHERE id=?', JSON.stringify(answers ?? {}), draftMeta, nowIso(), quizId)
    return this.getQuiz(spaceId, quizId, { expire: false })
  }

  getQuiz(spaceId: string, quizId: string, opts: { expire?: boolean } = {}): Quiz {
    let row = this.one<Row>('SELECT * FROM quizzes WHERE id=? AND space_id=?', quizId, spaceId)
    if (!row) throw new LearnError('QUIZ_NOT_FOUND', '测验不存在。')
    if (row.status === 'active' && opts.expire !== false && Date.now() > Date.parse(row.deadline_at) + QUIZ_GRACE_MS) {
      this.submitQuiz(spaceId, quizId, { answers: json<Record<string, AttemptAnswer>>(row.draft_answers, {}), autoSubmit: true })
      row = this.one<Row>('SELECT * FROM quizzes WHERE id=? AND space_id=?', quizId, spaceId)!
    }
    const items = this.loadQuizItems(quizId)
    if (row.status === 'active') {
      return this.quizFromRow(row, this.quizQuestionsView(items))
    }
    const quiz = this.quizFromRow(row)
    quiz.results = this.quizResults(spaceId, quizId, items)
    const reportRow = this.one<Row>('SELECT * FROM quiz_reports WHERE quiz_id=?', quizId)
    if (reportRow) quiz.report = json<QuizReport>(reportRow.report, null as any)
    if (row.submitted_at) quiz.durationMs = Math.max(0, Date.parse(row.submitted_at) - Date.parse(row.started_at))
    return quiz
  }

  submitQuiz(spaceId: string, quizId: string, submission: QuizSubmission, opts: { nowMs?: number } = {}): Quiz {
    let row = this.one<Row>('SELECT * FROM quizzes WHERE id=? AND space_id=?', quizId, spaceId)
    if (!row) throw new LearnError('QUIZ_NOT_FOUND', '测验不存在。')
    if (row.status !== 'active') return this.getQuiz(spaceId, quizId, { expire: false })
    const items = this.loadQuizItems(quizId)
    // A submission arriving after the server deadline may only use the answers that were
    // already saved as a draft before time ran out. Never trust newly supplied answers or
    // client-provided AI grades.
    const evaluationNow = opts.nowMs ?? Date.now()
    const late = evaluationNow > Date.parse(row.deadline_at) + QUIZ_GRACE_MS
    const effectiveAnswers = late ? json<Record<string, AttemptAnswer>>(row.draft_answers, {}) : (submission.answers ?? {})
    const draftMeta = json<QuizDraftMeta>(row.draft_meta, {})
    const meta: QuizSubmission = late
      ? { ...draftMeta, answers: effectiveAnswers }
      : {
          ...submission,
          confidence: { ...(draftMeta.confidence ?? {}), ...(submission.confidence ?? {}) },
          hintsUsed: { ...(draftMeta.hintsUsed ?? {}), ...(submission.hintsUsed ?? {}) },
          durationMs: { ...(draftMeta.durationMs ?? {}), ...(submission.durationMs ?? {}) },
        }
    const quizConfig = json<QuizConfig>(row.config, { count: 0, timeLimitSec: 0, mode: 'basic' })
    const knowledgeScopeTag = String(quizConfig.tag || this.getActiveTag() || '')
    const before = this.masterySnapshot(spaceId)
    const now = nowIso()
    let pendingCount = 0
    let score = 0
    this.tx(() => {
      for (const it of items) {
        const qid = it.question_id
        const current = this.one<Row>('SELECT answer_source, answer_status FROM questions WHERE id=? AND space_id=?', qid, spaceId)
        if (!current || quizQuestionBlocked(current.answer_source, current.answer_status)) continue
        const answer: AttemptAnswer = effectiveAnswers?.[qid] ?? {}
        if (!hasAttemptAnswer(answer)) continue
        const itemQ: any = {
          type: it.type, options: json(it.options, []), answer: { type: it.type, ...json(it.answer, {}) },
        }
        let graded: { score: number; correct: boolean; gradedBy: Attempt['gradedBy']; feedback: string; errorTags?: string[] }
        if (bool(it.auto_gradable)) {
          const g = gradeObjective(itemQ, answer)
          graded = { score: g.score, correct: g.correct, gradedBy: 'code', feedback: g.feedback }
        } else {
          pendingCount += 1
          graded = { score: 0, correct: false, gradedBy: 'pending', feedback: '等待批改' }
        }
        score += graded.gradedBy === 'pending' ? 0 : graded.score
        const attemptId = `a_${randomUUID()}`
        const confidence: Confidence | undefined = meta.confidence?.[qid]
        const hintsUsed = Math.max(0, Math.trunc(Number(meta.hintsUsed?.[qid] ?? 0)))
        const durationMs = Math.max(0, Math.round(Number(meta.durationMs?.[qid] ?? 0)))
        this.run(
          `INSERT INTO attempts(id, space_id, question_id, quiz_id, quiz_item_id, context, answer, score, correct, confidence,
             hints_used, duration_ms, graded_by, feedback, error_tags, created_at)
           VALUES(?, ?, ?, ?, ?, 'quiz', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          attemptId, spaceId, qid, quizId, it.id, JSON.stringify(answer), graded.score, graded.correct ? 1 : 0,
          confidence ?? null, hintsUsed, durationMs, graded.gradedBy, graded.feedback, JSON.stringify(graded.errorTags ?? []), now,
        )
        if (graded.gradedBy !== 'pending' && graded.gradedBy !== 'unanswered' && graded.score < 0.5) {
          this.enqueueWrongKnowledgeRun({
            spaceId, questionId: qid, trigger: 'quiz.code', quizId, attemptId, scopeTag: knowledgeScopeTag,
          })
        }
      }
      const status: QuizStatus = pendingCount > 0 ? 'submitted' : 'graded'
      const submittedAt = late ? row.deadline_at : now
      this.run(
        `UPDATE quizzes SET status=?, submitted_at=?, graded_at=?, score=?, total=?, draft_answers='{}', draft_meta='{}', updated_at=? WHERE id=?`,
        status, submittedAt, pendingCount > 0 ? null : now, Math.round(score * 100) / 100, items.length, now, quizId,
      )
    })
    this.rebuildQuizReport(spaceId, quizId, before)
    return this.getQuiz(spaceId, quizId, { expire: false })
  }

  private rebuildQuizReport(
    spaceId: string, quizId: string, beforeOverride?: ReturnType<LearnStore['masterySnapshot']>,
    opts: { invalidateAnalysis?: boolean } = {},
  ): void {
    const row = this.one<Row>('SELECT * FROM quizzes WHERE id=? AND space_id=?', quizId, spaceId)
    if (!row) return
    const items = this.loadQuizItems(quizId)
    const results = this.quizResults(spaceId, quizId, items)
    const attempts = this.allAttempts(spaceId)
    const quizAttempts = this.all<Row>('SELECT * FROM attempts WHERE quiz_id=?', quizId).map(r => this.attemptFromRow(r))
    const previousReportRow = this.one<Row>('SELECT report FROM quiz_reports WHERE quiz_id=?', quizId)
    const previousAnalysis = !opts.invalidateAnalysis && previousReportRow
      ? json<QuizReport>(previousReportRow.report, null as any)?.aiAnalysis
      : undefined
    let before = beforeOverride
    if (!before) {
      const snap = this.masterySnapshot(spaceId)
      const removed = new Set(quizAttempts.map(a => a.id))
      const beforeAttempts = snap.attempts.filter(a => !removed.has(a.id))
      const wrongBefore = wrongStatesByQuestion(beforeAttempts)
      const views = computeMastery({ nodes: snap.nodes, questions: snap.questions, attempts: beforeAttempts, wrongStates: wrongBefore, params: { halfLifeDays: this.getSettings().halfLifeDays } })
      before = { ...snap, attempts: beforeAttempts, views, wrongStates: wrongBefore }
    }
    const after = this.masterySnapshot(spaceId)
    const report = this.makeReport(spaceId, row, items, before, after, results)
    if (previousAnalysis) report.aiAnalysis = previousAnalysis
    const now = nowIso()
    this.run(
      `INSERT INTO quiz_reports(quiz_id, report, created_at, updated_at) VALUES(?, ?, ?, ?)
       ON CONFLICT(quiz_id) DO UPDATE SET report=excluded.report, updated_at=excluded.updated_at`,
      quizId, JSON.stringify(report), now, now,
    )
    const pendingCount = results.filter(r => r.gradedBy === 'pending').length
    const status: QuizStatus = pendingCount > 0 ? 'submitted' : (report.aiAnalysis ? 'analyzed' : 'graded')
    const score = Math.round(results.reduce((s, r) => s + (r.gradedBy === 'pending' ? 0 : r.score), 0) * 100) / 100
    this.run('UPDATE quizzes SET score=?, total=?, status=?, graded_at=?, updated_at=? WHERE id=?',
      score, results.length, status, pendingCount > 0 ? null : (row.graded_at ?? now), now, quizId)
    // Keep attempt rows for the page; attempts table stays the evidence source.
    void attempts
  }

  /** Drop legacy pending attempts whose source question has since become unanswerable. */
  dropIneligiblePendingQuizAttempts(spaceId: string, quizId: string): number {
    const rows = this.all<{ id: string }>(
      `SELECT a.id FROM attempts a
       JOIN quiz_items qi ON qi.id=a.quiz_item_id AND qi.quiz_id=a.quiz_id
       LEFT JOIN questions q ON q.id=qi.question_id AND q.space_id=a.space_id
       WHERE a.space_id=? AND a.quiz_id=? AND a.graded_by='pending'
         AND (q.id IS NULL OR q.answer_source IN ('missing','ai_conflict') OR q.answer_status='conflict')`,
      spaceId, quizId,
    )
    if (rows.length === 0) return 0
    this.tx(() => {
      for (const row of rows) this.run('DELETE FROM attempts WHERE id=? AND space_id=?', row.id, spaceId)
    })
    this.rebuildQuizReport(spaceId, quizId)
    return rows.length
  }

  applyAiGrades(spaceId: string, quizId: string, grades: Record<string, { score: number; feedback?: string; errorTags?: string[]; correct?: boolean }>): Quiz {
    const rows = this.all<Row>("SELECT * FROM attempts WHERE quiz_id=? AND graded_by='pending'", quizId)
    const quizRow = this.one<Row>('SELECT config FROM quizzes WHERE id=? AND space_id=?', quizId, spaceId)
    const config = json<QuizConfig>(quizRow?.config, { count: 0, timeLimitSec: 0, mode: 'basic' })
    const scopeTag = String(config.tag || this.getActiveTag() || '')
    this.tx(() => {
      for (const r of rows) {
        const g = grades[r.question_id]
        if (!g) continue
        const s = clamp(Number(g.score) || 0, 0, 1)
        this.run(
          'UPDATE attempts SET score=?, correct=?, graded_by=?, feedback=?, error_tags=? WHERE id=?',
          s, s >= 0.5 ? 1 : 0, 'ai', String(g.feedback ?? ''), JSON.stringify(g.errorTags ?? []), r.id,
        )
        if (s < 0.5) {
          this.enqueueWrongKnowledgeRun({
            spaceId, questionId: r.question_id, trigger: 'quiz.ai', quizId, attemptId: r.id, scopeTag,
          })
        }
      }
    })
    this.rebuildQuizReport(spaceId, quizId)
    return this.getQuiz(spaceId, quizId, { expire: false })
  }

  countQuizzes(spaceId: string): number {
    this.getSpace(spaceId)
    const activeTag = this.getActiveTag()
    const row = activeTag
      ? this.one<{ n: number }>(
          `SELECT COUNT(*) AS n FROM quizzes
           WHERE space_id=? AND CASE WHEN json_valid(config)=1 THEN json_extract(config, '$.tag') END = ?`,
          spaceId, activeTag,
        )
      : this.one<{ n: number }>('SELECT COUNT(*) AS n FROM quizzes WHERE space_id=?', spaceId)
    return Number(row?.n ?? 0)
  }

  listQuizzes(spaceId: string, limit = 20): Quiz[] {
    this.getSpace(spaceId)
    const activeTag = this.getActiveTag()
    const tagClause = activeTag
      ? " AND CASE WHEN json_valid(config)=1 THEN json_extract(config, '$.tag') END = ?"
      : ''
    const params: any[] = activeTag ? [spaceId, activeTag] : [spaceId]
    const selectRows = () => this.all<Row>(
      `SELECT * FROM quizzes WHERE space_id=?${tagClause} ORDER BY created_at DESC LIMIT ?`,
      ...params, clamp(limit, 1, 100),
    )
    let rows = selectRows()
    let finalized = false
    for (const r of rows) {
      if (r.status === 'active' && Date.now() > Date.parse(r.deadline_at) + QUIZ_GRACE_MS) {
        this.getQuiz(spaceId, r.id)
        finalized = true
      }
    }
    if (finalized) rows = selectRows()
    const quizzes = rows.map(r => this.quizFromRow(r))
    return quizzes.slice(0, limit)
  }

  listAttemptsByQuiz(spaceId: string, quizId: string): Attempt[] {
    return this.all<Row>('SELECT * FROM attempts WHERE space_id=? AND quiz_id=? ORDER BY created_at ASC', spaceId, quizId)
      .map(r => this.attemptFromRow(r))
  }

  getAttempt(spaceId: string, attemptId: string): Attempt | undefined {
    const row = this.one<Row>('SELECT * FROM attempts WHERE id=? AND space_id=?', attemptId, spaceId)
    return row ? this.attemptFromRow(row) : undefined
  }

  getQuizItemExplanationSource(spaceId: string, itemId: string): {
    quizId: string; itemId: string; questionId: string; content: string; type: QuestionType
    options: QuestionOption[]; answer: AnswerSpec; answerText: string; explanation: string
    difficulty: number; subject: string; tags: string[]; source: SourceRef
  } {
    const row = this.one<Row>(
      `SELECT qi.*, z.space_id AS quiz_space_id, q.subject AS question_subject, q.tags AS question_tags,
              q.source AS question_source
       FROM quiz_items qi JOIN quizzes z ON z.id=qi.quiz_id
       LEFT JOIN questions q ON q.id=qi.question_id AND q.space_id=z.space_id
       WHERE qi.id=? AND z.space_id=?`,
      itemId, spaceId,
    )
    if (!row) throw new LearnError('QUIZ_ITEM_NOT_FOUND', '测验题目不存在。')
    const itemSource = json<SourceRef>(row.source, { kind: 'manual' })
    const questionSource = row.question_source ? json<SourceRef>(row.question_source, itemSource) : itemSource
    const source: SourceRef = { ...questionSource, ...itemSource }
    return {
      quizId: String(row.quiz_id), itemId: String(row.id), questionId: String(row.question_id),
      content: String(row.content ?? ''), type: row.type as QuestionType,
      options: json<QuestionOption[]>(row.options, []),
      answer: { ...json<AnswerSpec>(row.answer, { type: row.type as QuestionType }), type: row.type as QuestionType },
      answerText: String(row.answer_text ?? ''), explanation: String(row.explanation ?? ''),
      difficulty: Number(row.difficulty) || 3,
      subject: String(row.question_subject ?? ''), tags: json<string[]>(row.question_tags, []), source,
    }
  }

  private explanationFromRow(row: Row): ExplanationRecord {
    const record: ExplanationRecord = {
      id: row.id, spaceId: row.space_id, cacheKey: row.cache_key,
      promptVersion: String(row.prompt_version ?? 'explain-v1'), schemaVersion: Number(row.schema_version ?? 1),
      status: row.status === 'needs_review' ? 'needs_review' : 'ready',
      doc: json<ExplanationDoc>(row.doc_json, null as any),
      sourceKind: String(row.source_kind ?? 'question'), createdAt: row.created_at,
    }
    if (row.question_type) record.questionType = row.question_type as QuestionType
    if (row.subject) record.subject = row.subject
    if (row.reference_check) record.referenceCheck = row.reference_check
    if (row.source_id) record.sourceId = row.source_id
    if (row.ai_job_id) record.aiJobId = row.ai_job_id
    if (row.model) record.model = row.model
    if (row.usage_json) record.usage = json<Record<string, any>>(row.usage_json, {})
    return record
  }

  getActiveExplanation(spaceId: string, cacheKey: string): ExplanationRecord | undefined {
    const row = this.one<Row>(
      'SELECT * FROM explanation_docs WHERE space_id=? AND cache_key=? AND is_active=1 ORDER BY created_at DESC LIMIT 1',
      spaceId, cacheKey,
    )
    if (!row) return undefined
    const record = this.explanationFromRow(row)
    return record.doc && typeof record.doc === 'object' ? record : undefined
  }

  saveExplanationDoc(input: {
    spaceId: string; cacheKey: string; promptVersion: string; schemaVersion: number
    status: 'ready' | 'needs_review'; doc: ExplanationDoc; questionType?: QuestionType; subject?: string
    referenceCheck?: string; sourceKind: string; sourceId?: string; aiJobId?: string; model?: string
    usage?: Record<string, unknown>
  }): ExplanationRecord {
    const id = `exp_${randomUUID()}`
    const now = nowIso()
    this.tx(() => {
      this.run('UPDATE explanation_docs SET is_active=0 WHERE space_id=? AND cache_key=? AND is_active=1', input.spaceId, input.cacheKey)
      this.run(
        `INSERT INTO explanation_docs(id, space_id, cache_key, prompt_version, schema_version, status, doc_json,
           question_type, subject, reference_check, source_kind, source_id, ai_job_id, model, usage_json, is_active, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        id, input.spaceId, input.cacheKey, input.promptVersion, input.schemaVersion, input.status,
        JSON.stringify(input.doc), input.questionType ?? null, input.subject ?? null, input.referenceCheck ?? null,
        input.sourceKind, input.sourceId ?? null, input.aiJobId ?? null, input.model ?? null,
        JSON.stringify(input.usage ?? {}), now,
      )
    })
    return this.explanationFromRow(this.one<Row>('SELECT * FROM explanation_docs WHERE id=?', id)!)
  }

  setQuizAnalysis(spaceId: string, quizId: string, analysis: string): Quiz {
    const row = this.one<Row>('SELECT * FROM quiz_reports WHERE quiz_id=?', quizId)
    if (!row) throw new LearnError('QUIZ_NOT_GRADED', '测验尚未生成报告。')
    const report = json<QuizReport>(row.report, null as any)
    if (!report) throw new LearnError('QUIZ_REPORT_INVALID', '测验报告损坏。')
    report.aiAnalysis = analysis
    const now = nowIso()
    this.tx(() => {
      this.run('UPDATE quiz_reports SET report=?, updated_at=? WHERE quiz_id=?', JSON.stringify(report), now, quizId)
      this.run("UPDATE quizzes SET status='analyzed', updated_at=? WHERE id=? AND space_id=?", now, quizId, spaceId)
    })
    return this.getQuiz(spaceId, quizId, { expire: false })
  }

  saveFileRecord(input: { id?: string; spaceId?: string; name: string; mime: string; size: number; path: string; kind?: string }): {
    id: string; spaceId?: string; name: string; mime: string; size: number; path: string; kind: string; createdAt: string
  } {
    const id = input.id ?? `f_${randomUUID()}`
    const now = nowIso()
    this.run('INSERT INTO files(id, space_id, name, mime, size, path, kind, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
      id, input.spaceId ?? null, input.name, input.mime, input.size, input.path, input.kind ?? 'attachment', now)
    return { id, spaceId: input.spaceId, name: input.name, mime: input.mime, size: input.size, path: input.path, kind: input.kind ?? 'attachment', createdAt: now }
  }

  getFileRecord(id: string, spaceId?: string): { id: string; spaceId?: string; name: string; mime: string; size: number; path: string; kind: string; createdAt: string } {
    const r = spaceId
      ? this.one<Row>('SELECT * FROM files WHERE id=? AND space_id=?', id, spaceId)
      : this.one<Row>('SELECT * FROM files WHERE id=?', id)
    if (!r) throw new LearnError('FILE_NOT_FOUND', '文件不存在。')
    return { id: r.id, spaceId: r.space_id ?? undefined, name: r.name, mime: r.mime, size: Number(r.size), path: r.path, kind: r.kind, createdAt: r.created_at }
  }

  // ── today / report ────────────────────────────────────────────────────────

  /** Finalize every active quiz past its deadline + grace window. Returns how many were submitted. */
  sweepExpiredQuizzes(nowMs = Date.now()): number {
    const rows = this.all<Row>("SELECT id, space_id, deadline_at, draft_answers FROM quizzes WHERE status='active'")
    let swept = 0
    for (const row of rows) {
      if (nowMs <= Date.parse(row.deadline_at) + QUIZ_GRACE_MS) continue
      try {
        this.submitQuiz(row.space_id, row.id, { answers: json<Record<string, AttemptAnswer>>(row.draft_answers, {}), autoSubmit: true }, { nowMs })
        swept += 1
      } catch { /* a broken quiz must not block the rest of the sweep */ }
    }
    return swept
  }

  /** Finalize expired active quizzes before taking any snapshot used by Today/Report. */
  private expireDueQuizzes(spaceId: string): void {
    const rows = this.all<{ id: string; deadline_at: string }>("SELECT id, deadline_at FROM quizzes WHERE space_id=? AND status='active'", spaceId)
    for (const row of rows) {
      if (Date.now() > Date.parse(row.deadline_at) + QUIZ_GRACE_MS) {
        try { this.getQuiz(spaceId, row.id) } catch { /* a broken quiz must not block reporting */ }
      }
    }
  }

  private quizAvailabilityCounts(spaceId: string): { quizBasicAvailable: number; quizSmartAvailable: number } {
    const usable = this.listQuestions(spaceId, { limit: 100000 } as QuestionListFilters).items.filter(q =>
      (q.status === 'active' || q.status === 'needs_review')
      && q.answerSource !== 'missing' && q.answerSource !== 'ai_conflict' && q.answerStatus !== 'conflict')
    return {
      quizBasicAvailable: usable.filter(q => q.autoGradable).length,
      quizSmartAvailable: usable.length,
    }
  }

  getToday(spaceId: string): TodayPayload {
    const space = this.getSpace(spaceId)
    const settings = this.getSettings()
    this.expireDueQuizzes(spaceId)
    const snap = this.masterySnapshot(spaceId)
    const activeQuestions = snap.questions.filter(q => q.status !== 'archived')
    const concepts = snap.nodes.filter(n => n.kind === 'concept' && n.status === 'confirmed')
    const withMastery = concepts.map(n => ({ node: n, m: snap.views[n.id] })).filter(x => x.m)
    const nowMs = Date.now()
    const dueCandidates = withMastery
      .filter(x => x.m!.evidenceCount > 0)
      .map(x => {
        const intervalDays = reviewIntervalDays(x.m!.value, settings.halfLifeDays)
        const lastMs = x.m!.lastEvidenceAt ? Date.parse(x.m!.lastEvidenceAt) : Number.NaN
        const overdueMs = Number.isFinite(lastMs) ? nowMs - lastMs : Number.POSITIVE_INFINITY
        const due = x.m!.redFlag || overdueMs >= intervalDays * DAY_MS
        return {
          ...x,
          intervalDays,
          urgency: x.m!.redFlag ? Number.POSITIVE_INFINITY : overdueMs / (intervalDays * DAY_MS),
          due,
        }
      })
      .filter(x => x.due)
      .sort((a, b) => {
        if (a.m!.redFlag !== b.m!.redFlag) return a.m!.redFlag ? -1 : 1
        if (a.urgency !== b.urgency) return b.urgency - a.urgency
        return a.m!.value - b.m!.value || (a.m!.lastEvidenceAt ?? '').localeCompare(b.m!.lastEvidenceAt ?? '')
      })
    const dueTotal = dueCandidates.length
    const due = dueCandidates
      .slice(0, clamp(settings.dailyReviewLimit, 3, 60))
      .map(x => ({
        nodeId: x.node.id, title: x.node.title, value: x.m!.value, band: x.m!.band,
        reason: x.m!.redFlag ? `还有 ${x.m!.wrongCount} 道错题未清` : x.m!.value < 62 ? '掌握度偏低，需要再次回忆' : '间隔复习到期',
      }))
    const weakNodes = withMastery
      .filter(x => x.m!.evidenceCount > 0 && (x.m!.redFlag || x.m!.value < 62))
      .sort((a, b) => a.m!.value - b.m!.value)
      .slice(0, 5)
      .map(x => ({ nodeId: x.node.id, title: x.node.title, value: x.m!.value, band: x.m!.band }))
    const wrongList = this.listQuestions(spaceId, { view: 'wrong', sort: 'wrong', limit: 8, includeArchived: true })
    const wrongQuestions = wrongList.items.map(q => ({ question: q, wrong: q.stats!.wrong }))
    const recentQuizzes = this.listQuizzes(spaceId, 5).map(q => ({
      id: q.id, title: q.title, score: q.score, total: q.total, mode: q.mode, submittedAt: q.submittedAt, status: q.status,
    }))
    const graded = snap.attempts.filter(a => a.gradedBy !== 'pending')
    const mastered = withMastery.filter(x => x.m!.band === 'green').length
    const evaluatedMastery = withMastery.filter(x => x.m!.evidenceCount > 0)
    const avgMastery = evaluatedMastery.length ? evaluatedMastery.reduce((s, x) => s + x.m!.value, 0) / evaluatedMastery.length : null
    const sessionIds = new Set<string>()
    for (const n of snap.nodes) for (const sid of n.sessionIds) sessionIds.add(sid)
    for (const q of snap.questions) if (q.source.sessionId) sessionIds.add(q.source.sessionId)
    const stats = {
      questions: activeQuestions.length,
      wrong: Object.values(snap.wrongStates).filter(state => state.unresolved).length,
      nodes: concepts.length,
      mastered,
      avgMastery: avgMastery === null ? null : Math.round(avgMastery * 10) / 10,
      attempts: graded.length,
      correct: graded.filter(a => a.score >= 0.5).length,
      sessions: sessionIds.size,
    }
    let plan: TodayPayload['plan']
    if (stats.questions === 0) {
      plan = { label: '添加第一道题', detail: '可以从一条会话、一张照片或一段文本开始。', action: 'bank' }
    } else if (stats.wrong > 0) {
      plan = { label: '清掉待攻克错题', detail: `${stats.wrong} 道错题，先弄懂一道再走。`, action: 'review' }
    } else if (due.length > 0) {
      plan = { label: '开始今日复习', detail: `${due.length} 个知识点到期，约 ${Math.max(3, due.length * 2)} 分钟。`, action: 'quiz' }
    } else if (stats.nodes === 0) {
      plan = { label: '建起你的知识树', detail: '让 AI 把最近学过的内容整理成知识网络。', action: 'graph' }
    } else {
      plan = { label: '和 AI 导师聊十分钟', detail: '把最近卡住的内容讲出来，或者请导师考你一道。', action: 'chat' }
    }
    const headline = stats.attempts === 0
      ? `${space.name}，从第一小步开始。`
      : stats.wrong > 0
        ? '错题还在这里，今天挑一道弄懂。'
        : due.length > 0
          ? '今天先把到期的回忆做完。'
          : '状态在长，今天往前学一小步。'
    const quizAvailability = this.quizAvailabilityCounts(spaceId)
    return {
      spaceId, headline, dueTotal, due, weakNodes, wrongQuestions, recentQuizzes, stats, plan,
      quizBasicAvailable: quizAvailability.quizBasicAvailable,
      quizSmartAvailable: quizAvailability.quizSmartAvailable,
    }
  }

  getReport(spaceId: string): ReportPayload {
    this.getSpace(spaceId)
    this.expireDueQuizzes(spaceId)
    const snap = this.masterySnapshot(spaceId)
    const activeQuestions = snap.questions.filter(q => q.status !== 'archived')
    const attempts = snap.attempts.filter(a => a.gradedBy !== 'pending').sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    const totalAttempts = attempts.length
    const accuracy = totalAttempts ? attempts.filter(a => a.score >= 0.5).length / totalAttempts : 0
    const independent = attempts.filter(a => a.hintsUsed === 0)
    const independentCount = independent.length
    const independentAccuracy = independentCount ? independent.filter(a => a.score >= 0.5).length / independentCount : null

    // Retention: accuracy on attempts made at least 24h after an earlier attempt of the same question.
    const byQ = new Map<string, Attempt[]>()
    for (const a of attempts) { const arr = byQ.get(a.questionId); if (arr) arr.push(a); else byQ.set(a.questionId, [a]) }
    let delayed = 0
    let delayedCorrect = 0
    for (const list of byQ.values()) {
      for (let i = 1; i < list.length; i++) {
        const first = Date.parse(list[i - 1]!.createdAt)
        const cur = Date.parse(list[i]!.createdAt)
        if (cur - first >= 86_400_000) {
          delayed += 1
          if (list[i]!.score >= 0.5) delayedCorrect += 1
        }
      }
    }
    const retention = delayed > 0 ? delayedCorrect / delayed : null

    const today = new Date()
    const trend: ReportPayload['trend'] = []
    for (let i = 13; i >= 0; i--) {
      const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i)
      const key = dayKey(d)
      const list = attempts.filter(a => dayKey(a.createdAt) === key)
      trend.push({
        date: key, attempts: list.length, correct: list.filter(a => a.score >= 0.5).length,
        accuracy: list.length ? Math.round((list.filter(a => a.score >= 0.5).length / list.length) * 1000) / 1000 : 0,
      })
    }
    const concepts = snap.nodes.filter(n => n.kind === 'concept' && n.status === 'confirmed')
    const dist: Record<string, number> = { none: 0, red: 0, orange: 0, lime: 0, green: 0 }
    for (const n of concepts) dist[snap.views[n.id]?.band ?? 'none'] += 1
    const withM = concepts.map(n => ({ node: n, m: snap.views[n.id] })).filter(x => x.m && x.m.evidenceCount > 0)
      .sort((a, b) => a.m!.value - b.m!.value)
    const radar = withM.slice(0, 10).map(x => ({ nodeId: x.node.id, title: x.node.title, value: x.m!.value, band: x.m!.band }))
    const strongestNode = withM[withM.length - 1]
    const strongest = strongestNode
      ? { nodeId: strongestNode.node.id, title: strongestNode.node.title, value: strongestNode.m!.value, band: strongestNode.m!.band }
      : null
    const tagCounts = new Map<string, number>()
    for (const a of attempts) for (const t of a.errorTags) tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1)
    const errorTags = [...tagCounts.entries()].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count)
    const studyDays = new Set(attempts.map(a => dayKey(a.createdAt))).size
    return {
      spaceId,
      masteryDistribution: (['none', 'red', 'orange', 'lime', 'green'] as const).map(band => ({ band, count: dist[band] ?? 0 })),
      radar, strongest, activeQuestionCount: activeQuestions.length, trend, errorTags, totalAttempts,
      ...this.quizAvailabilityCounts(spaceId),
      accuracy: Math.round(accuracy * 1000) / 1000,
      independentAccuracy: independentAccuracy === null ? null : Math.round(independentAccuracy * 1000) / 1000,
      independentCount,
      retention: retention === null ? null : Math.round(retention * 1000) / 1000,
      quizCount: this.countQuizzes(spaceId), studyDays, generatedAt: nowIso(),
    }
  }

  // ── imports ───────────────────────────────────────────────────────────────

  createImportPreview(spaceId: string, preview: Omit<ImportPreview, 'parsedAt' | 'batchId'> & { batchId?: string; parsedAt?: string }, sourceText?: string): ImportPreview {
    this.getSpace(spaceId)
    const batchId = preview.batchId ?? `imp_${randomUUID()}`
    const parsedAt = preview.parsedAt ?? nowIso()
    const full: ImportPreview = { ...preview, spaceId, batchId, parsedAt }
    this.run(
      `INSERT INTO import_batches(id, space_id, source_name, source_kind, status, summary, text_preview, proposal, counts, source_text, created_at)
       VALUES(?, ?, ?, ?, 'preview', ?, ?, ?, '{}', ?, ?)`,
      batchId, spaceId, preview.sourceName, preview.sourceKind, preview.summary,
      preview.textPreview.slice(0, 3000), JSON.stringify(full), sourceText ?? null, parsedAt,
    )
    return full
  }

  getImportPreview(spaceId: string, batchId: string): ImportPreview {
    const row = this.one<Row>('SELECT * FROM import_batches WHERE id=? AND space_id=?', batchId, spaceId)
    if (!row) throw new LearnError('IMPORT_NOT_FOUND', '导入批次不存在。')
    return json<ImportPreview>(row.proposal, null as any)
  }

  private existingOwnedIds(batchId: string, kind: 'question' | 'node' | 'edge' | 'document'): string[] {
    const table = { question: 'questions', node: 'nodes', edge: 'edges', document: 'knowledge_docs' }[kind]
    return this.all<{ id: string }>(
      `SELECT i.entity_id AS id FROM import_batch_items i
       JOIN import_batches b ON b.id=i.batch_id
       JOIN ${table} e ON e.id=i.entity_id AND e.space_id=b.space_id
       WHERE i.batch_id=? AND i.entity_kind=? AND i.relation='created'
       ORDER BY e.created_at ASC, e.id ASC`,
      batchId, kind,
    ).map(row => String(row.id))
  }

  ownedImportItems(batchId: string): ImportOwnedItems {
    return {
      questions: this.existingOwnedIds(batchId, 'question'),
      nodes: this.existingOwnedIds(batchId, 'node'),
      edges: this.existingOwnedIds(batchId, 'edge'),
      documents: this.existingOwnedIds(batchId, 'document'),
    }
  }

  importLiveCounts(batchId: string): ImportLiveCounts {
    const owned = this.ownedImportItems(batchId)
    return {
      questions: owned.questions.length,
      nodes: owned.nodes.length,
      edges: owned.edges.length,
      documents: owned.documents.length,
    }
  }

  listImportOwnedQuestions(spaceId: string, batchId: string): Question[] {
    this.getSpace(spaceId)
    const rows = this.all<{ id: string }>(
      `SELECT i.entity_id AS id FROM import_batch_items i
       JOIN import_batches b ON b.id=i.batch_id AND b.space_id=?
       JOIN questions q ON q.id=i.entity_id AND q.space_id=b.space_id
       WHERE i.batch_id=? AND i.entity_kind='question' AND i.relation='created'
       ORDER BY q.created_at ASC, q.id ASC`,
      spaceId, batchId,
    )
    return rows.map(row => this.getQuestion(spaceId, String(row.id)))
  }

  countSimilarChildren(spaceId: string, parentIds: string[]): Map<string, number> {
    const ids = [...new Set(parentIds.filter(Boolean))]
    const counts = new Map<string, number>()
    for (const id of ids) counts.set(id, 0)
    if (ids.length === 0) return counts
    const placeholders = ids.map(() => '?').join(', ')
    const rows = this.all<{ parent_id: string; n: number }>(
      `SELECT q.parent_question_id AS parent_id, COUNT(*) AS n FROM questions q
       WHERE q.space_id=? AND q.ai_generated=1 AND q.parent_question_id IN (${placeholders})
         AND json_valid(q.source)=1
         AND CASE WHEN json_valid(q.source)=1 THEN json_extract(q.source, '$.kind') END = 'ai'
         AND CASE WHEN json_valid(q.source)=1 THEN json_extract(q.source, '$.note') END LIKE ?
       GROUP BY q.parent_question_id`,
      spaceId, ...ids, 'AI 根据原题生成相似题%',
    )
    for (const row of rows) {
      const parentId = String(row.parent_id)
      if (counts.has(parentId)) counts.set(parentId, Number(row.n))
    }
    return counts
  }

  private importLiveCountsMap(batchIds: string[]): Map<string, ImportLiveCounts> {
    const ids = [...new Set(batchIds.filter(Boolean))]
    const counts = new Map<string, ImportLiveCounts>()
    for (const id of ids) counts.set(id, { questions: 0, nodes: 0, edges: 0, documents: 0 })
    if (ids.length === 0) return counts
    const placeholders = ids.map(() => '?').join(', ')
    for (const [kind, table, key] of [
      ['question', 'questions', 'questions'],
      ['node', 'nodes', 'nodes'],
      ['edge', 'edges', 'edges'],
      ['document', 'knowledge_docs', 'documents'],
    ] as const) {
      const rows = this.all<{ batch_id: string; n: number }>(
        `SELECT i.batch_id AS batch_id, COUNT(*) AS n FROM import_batch_items i
         JOIN import_batches b ON b.id=i.batch_id
         JOIN ${table} e ON e.id=i.entity_id AND e.space_id=b.space_id
         WHERE i.batch_id IN (${placeholders}) AND i.entity_kind=? AND i.relation='created'
         GROUP BY i.batch_id`,
        ...ids, kind,
      )
      for (const row of rows) {
        const entry = counts.get(String(row.batch_id))
        if (entry) entry[key] = Number(row.n)
      }
    }
    return counts
  }

  private recordImportOwnership(batchId: string, created: {
    questions: string[]; nodes: string[]; edges: string[]; documents?: string[]
  }): void {
    const now = nowIso()
    const add = (kind: string, ids: string[] | undefined) => {
      for (const id of ids ?? []) {
        if (!id) continue
        this.run(
          `INSERT OR IGNORE INTO import_batch_items(batch_id, entity_kind, entity_id, relation, created_at)
           VALUES(?, ?, ?, 'created', ?)`, batchId, kind, id, now,
        )
      }
    }
    add('question', created.questions)
    add('node', created.nodes)
    add('edge', created.edges)
    add('document', created.documents)
  }

  private importContentBlockers(spaceId: string, owned: ImportOwnedItems): ImportDeleteBlocker[] {
    const blockers: ImportDeleteBlocker[] = []
    const ownedQuestions = new Set(owned.questions)
    const ownedNodes = new Set(owned.nodes)
    const ownedEdges = new Set(owned.edges)
    for (const nodeId of owned.nodes) {
      const node = this.one<{ title: string }>('SELECT title FROM nodes WHERE id=? AND space_id=?', nodeId, spaceId)
      if (!node) continue
      const label = compactLabel(node.title) || nodeId
      const links = this.all<{ question_id: string }>('SELECT question_id FROM question_nodes WHERE node_id=?', nodeId)
        .filter(link => !ownedQuestions.has(String(link.question_id))).length
      if (links > 0) {
        blockers.push({
          kind: 'node', entityId: nodeId, label, count: links,
          message: `知识点「${label}」仍被其他题目关联（${links} 条），不能清理本批次内容。`,
        })
      }
      const children = this.all<{ id: string }>('SELECT id FROM nodes WHERE space_id=? AND parent_id=?', spaceId, nodeId)
        .filter(child => !ownedNodes.has(String(child.id))).length
      if (children > 0) {
        blockers.push({
          kind: 'node', entityId: nodeId, label, count: children,
          message: `知识点「${label}」仍有 ${children} 个外部下级知识点，不能清理本批次内容。`,
        })
      }
      const edges = this.all<{ id: string }>(
        'SELECT id FROM edges WHERE space_id=? AND (from_node=? OR to_node=?)', spaceId, nodeId, nodeId,
      ).filter(edge => !ownedEdges.has(String(edge.id))).length
      if (edges > 0) {
        blockers.push({
          kind: 'node', entityId: nodeId, label, count: edges,
          message: `知识点「${label}」仍被 ${edges} 条外部知识关系引用，不能清理本批次内容。`,
        })
      }
    }
    return blockers
  }

  getImportDeleteImpact(spaceId: string, batchId: string, fileExists = false): ImportDeleteImpact {
    const row = this.one<Row>('SELECT * FROM import_batches WHERE id=? AND space_id=?', batchId, spaceId)
    if (!row) throw new LearnError('IMPORT_NOT_FOUND', '导入批次不存在。')
    const status = String(row.status) as ImportBatch['status']
    const owned = this.ownedImportItems(batchId)
    const counts: ImportLiveCounts = {
      questions: owned.questions.length,
      nodes: owned.nodes.length,
      edges: owned.edges.length,
      documents: owned.documents.length,
    }
    const answerRefs = this.questionIdsReferencingDocs(spaceId, owned.documents).length
    const aiJobs = Number(this.one<{ n: number }>('SELECT COUNT(*) AS n FROM ai_jobs WHERE batch_id=?', batchId)?.n ?? 0)
    const history = { attempts: 0, wrongAttempts: 0, quizItems: 0, quizzes: 0 }
    if (owned.questions.length > 0) {
      const placeholders = owned.questions.map(() => '?').join(', ')
      const attemptRow = this.one<{ total?: number | null; wrong?: number | null }>(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN score < 0.5 AND graded_by NOT IN ('pending', 'unanswered') THEN 1 ELSE 0 END), 0) AS wrong
         FROM attempts WHERE question_id IN (${placeholders})`,
        ...owned.questions,
      )
      const quizRow = this.one<{ items?: number | null; quizzes?: number | null }>(
        `SELECT COUNT(*) AS items, COUNT(DISTINCT quiz_id) AS quizzes
         FROM quiz_items WHERE question_id IN (${placeholders})`,
        ...owned.questions,
      )
      history.attempts = Number(attemptRow?.total ?? 0)
      history.wrongAttempts = Number(attemptRow?.wrong ?? 0)
      history.quizItems = Number(quizRow?.items ?? 0)
      history.quizzes = Number(quizRow?.quizzes ?? 0)
    }
    const blockers = this.importContentBlockers(spaceId, owned)
    const active = IMPORT_ACTIVE_STATUSES.has(status)
    const canDeleteContent = !active && blockers.length === 0
    const canUndo = status === 'committed' && blockers.length === 0
    const canDeleteRecord = active ? false : status === 'committed' ? true : blockers.length === 0
    const messages: string[] = []
    const contentTotal = counts.questions + counts.nodes + counts.edges + counts.documents
    messages.push(contentTotal > 0
      ? `将清理本批次创建且仍存在的内容：${counts.questions} 道题、${counts.nodes} 个知识点、${counts.edges} 条知识关系、${counts.documents} 份资料。`
      : '本批次当前没有仍存在的已导入内容。')
    if (answerRefs > 0) messages.push(`将清理 ${answerRefs} 条答案出处引用（题目和答案正文保留）。`)
    if (history.attempts > 0 || history.quizItems > 0 || history.quizzes > 0) {
      messages.push(`将删除 ${history.attempts} 条作答记录（其中 ${history.wrongAttempts} 条错题）、${history.quizItems} 个测验题目条目；受影响的 ${history.quizzes} 场测验将重算，若没有剩余题目会删除该测验。`)
    }
    if (aiJobs > 0) messages.push(`将隐藏 ${aiJobs} 条 AI 分析任务记录并脱敏；当日调用额度保持不变。`)
    if (fileExists) messages.push('原始导入文件仍存在，删除记录时会一并清理。')
    if (blockers.length > 0) messages.push('存在外部引用阻断，当前不能清理本批次内容。')
    if (active) messages.push('任务仍在运行或已暂停，请先取消并等待收尾。')
    else if (status === 'committed' && blockers.length > 0) messages.push('仍可仅删除导入记录并保留已导入内容。')
    else if (status === 'undone' && blockers.length > 0) messages.push('已撤销批次仍有残留内容被引用，需要先处理引用才能删除记录。')
    return {
      batchId, status, sourceName: String(row.source_name), counts, answerRefs, aiJobs,
      fileExists: Boolean(fileExists), canDeleteRecord, canDeleteContent, canUndo, blockers, messages, history,
    }
  }

  listImportBatches(spaceId: string, limit = 30): ImportBatch[] {
    this.getSpace(spaceId)
    const rows = this.all<Row>('SELECT * FROM import_batches WHERE space_id=? ORDER BY created_at DESC LIMIT ?', spaceId, limit)
    return this.importBatchesFromRows(rows)
  }

  private encodeImportCursor(seen: string[]): string {
    return Buffer.from(JSON.stringify({ seen })).toString('base64url')
  }

  private decodeImportCursor(cursor: string): Set<string> {
    try {
      const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
      if (!isRecord(value) || !Array.isArray(value.seen)
        || value.seen.some(item => typeof item !== 'string' || !item)) throw new Error('invalid cursor')
      return new Set(value.seen)
    } catch {
      throw new LearnError('BAD_REQUEST', '分页游标无效。')
    }
  }

  private importBatchRuntimes(rows: Row[]): Map<string, ImportBatchRuntime> {
    const ids = [...new Set(rows.map(row => String(row.id)).filter(Boolean))]
    const runtimes = new Map<string, ImportBatchRuntime>()
    for (const id of ids) runtimes.set(id, emptyImportRuntime())
    if (ids.length === 0) return runtimes
    const placeholders = ids.map(() => '?').join(', ')
    const chunkRows = this.all<Row>(
      `SELECT batch_id, chunk_index, status, error, attachments FROM import_chunks
       WHERE batch_id IN (${placeholders}) ORDER BY batch_id, chunk_index ASC`,
      ...ids,
    )
    const grouped = new Map<string, LightImportChunk[]>()
    for (const chunk of chunkRows) {
      const batchId = String(chunk.batch_id)
      const parsedAttachments = json<unknown>(chunk.attachments, [])
      const attachments = Array.isArray(parsedAttachments) ? parsedAttachments.filter((item): item is string => typeof item === 'string') : []
      const list = grouped.get(batchId) ?? []
      list.push({
        index: Number(chunk.chunk_index),
        status: String(chunk.status || 'pending'),
        error: chunk.error == null ? null : String(chunk.error),
        attachments,
      })
      grouped.set(batchId, list)
    }
    for (const id of ids) runtimes.set(id, summarizeImportChunks(grouped.get(id) ?? []))
    return runtimes
  }

  private importBatchesFromRows(rows: Row[]): ImportBatch[] {
    const runtimes = this.importBatchRuntimes(rows)
    const liveCounts = this.importLiveCountsMap(rows.map(row => String(row.id)))
    return rows.map(row => this.importBatchFromRow(
      row,
      runtimes.get(String(row.id)) ?? emptyImportRuntime(),
      liveCounts.get(String(row.id)),
    ))
  }

  listImportBatchesPage(spaceId: string, options: { limit?: number; cursor?: string } = {}): ImportBatchPage {
    this.getSpace(spaceId)
    const requestedLimit = Number(options.limit ?? 30)
    const limit = Math.min(100, Math.max(1, Number.isFinite(requestedLimit) ? Math.trunc(requestedLimit) : 30))
    const total = Number(this.one<{ n: number }>('SELECT COUNT(*) AS n FROM import_batches WHERE space_id=?', spaceId)?.n ?? 0)
    const seen = options.cursor ? this.decodeImportCursor(options.cursor) : new Set<string>()
    const rows = this.all<Row>(
      `SELECT * FROM import_batches WHERE space_id=?
       ORDER BY (${IMPORT_BATCH_PRIORITY_SQL}) ASC, created_at DESC, id DESC`,
      spaceId,
    )
    const remaining = rows.filter(row => !seen.has(String(row.id)))
    const hasMore = remaining.length > limit
    const pageRows = remaining.slice(0, limit)
    const items = this.importBatchesFromRows(pageRows)
    const page: ImportBatchPage = { items, total, hasMore }
    if (hasMore && pageRows.length > 0) {
      const nextSeen = new Set(seen)
      for (const row of pageRows) nextSeen.add(String(row.id))
      page.nextCursor = this.encodeImportCursor([...nextSeen])
    }
    return page
  }

  private importRetryInfo(row: Row, runtime: ImportBatchRuntime, progress?: Record<string, any>): { retryable: boolean; retryReason?: string } {
    const status = String(row.status)
    if (status === 'committed') return { retryable: false, retryReason: '导入已完成，无需重试。' }
    if (status === 'undone') return { retryable: false, retryReason: '导入已撤销，不能重试。' }
    if (status === 'cancelled') return { retryable: false, retryReason: '任务已取消，不能重试。' }
    if (status === 'paused') return { retryable: false, retryReason: '任务已暂停，请继续任务。' }
    if (['queued', 'analyzing', 'answering'].includes(status)) return { retryable: false, retryReason: '任务仍在进行中，请等待完成。' }
    if (status === 'preview') return { retryable: false, retryReason: '旧版同步预览不支持重试，请重新导入。' }
    if (!['failed', 'partial', 'blocked', 'preview_ready'].includes(status)) return { retryable: false, retryReason: '当前状态不可重试。' }
    const progressFailedCount = progress
      ? numberArray(progress.failedChunks).length + numberArray(progress.blockedChunks).length
      : 0
    const hasRetryBlocks = runtime.totalChunks > 0
      ? runtime.failedChunks + runtime.blockedChunks > 0
      : progressFailedCount > 0
    if (!hasRetryBlocks) {
      return {
        retryable: false,
        retryReason: status === 'preview_ready' ? '没有失败或阻塞的资料块，无需重试。' : '没有可重试的失败或阻塞资料块。',
      }
    }
    const sourceText = typeof row.source_text === 'string' ? row.source_text.trim() : ''
    if (!sourceText && !runtime.retryAttachments) {
      return { retryable: false, retryReason: '缺少原始文本或页面附件，无法重试。' }
    }
    return { retryable: true }
  }

  private importBatchFromRow(r: Row, runtime: ImportBatchRuntime = emptyImportRuntime(), liveCounts?: ImportLiveCounts): ImportBatch {
    const b: ImportBatch = {
      id: r.id, spaceId: r.space_id, sourceName: r.source_name, sourceKind: r.source_kind,
      status: r.status, summary: r.summary, createdAt: r.created_at, counts: json(r.counts, undefined),
    }
    b.liveCounts = liveCounts ?? this.importLiveCounts(String(r.id))
    if (r.committed_at) b.committedAt = r.committed_at
    const progressRaw = json<unknown>(r.progress, undefined)
    const progress = isRecord(progressRaw) ? { ...progressRaw } : undefined
    if (progress) {
      if (runtime.failures.length > 0) progress.chunkFailures = runtime.failures
      else delete progress.chunkFailures
      b.progress = progress as NonNullable<ImportBatch['progress']>
    }
    if (bool(r.paused)) b.paused = true
    if (r.error) b.error = r.error
    if (r.source_hash) b.sourceHash = r.source_hash
    if (r.doc_type) b.docType = r.doc_type
    b.inputMode = r.input_mode === 'pages' ? 'pages' : 'text'
    const outline = json<any>(r.outline, undefined)
    if (Array.isArray(outline)) b.outline = outline.map(String)
    const enrichment = json<unknown>(r.enrichment, undefined)
    if (isRecord(enrichment) && Object.keys(enrichment).length > 0) {
      b.enrichment = enrichment as unknown as ImportEnrichment
    }
    const retry = this.importRetryInfo(r, runtime, progress)
    b.retryable = retry.retryable
    if (retry.retryReason) b.retryReason = retry.retryReason
    return b
  }

  getImportBatch(spaceId: string, id: string): ImportBatch {
    const r = this.one<Row>('SELECT * FROM import_batches WHERE id=? AND space_id=?', id, spaceId)
    if (!r) throw new LearnError('IMPORT_NOT_FOUND', '导入批次不存在。')
    return this.importBatchFromRow(
      r,
      this.importBatchRuntimes([r]).get(String(r.id)) ?? emptyImportRuntime(),
      this.importLiveCountsMap([String(r.id)]).get(String(r.id)),
    )
  }

  setImportEnrichment(spaceId: string, batchId: string, enrichment: ImportEnrichment): ImportBatch {
    this.getImportBatch(spaceId, batchId)
    const encoded = JSON.stringify(enrichment ?? {}) ?? '{}'
    this.run('UPDATE import_batches SET enrichment=? WHERE id=? AND space_id=?', encoded, batchId, spaceId)
    return this.getImportBatch(spaceId, batchId)
  }

  /** Create a resumable import job: full source + document plan + chunk rows (all pending). */
  createImportJob(input: {
    batchId: string; spaceId: string; sourceName: string; sourceKind: string; textPreview: string; sourceText: string
    sourceHash: string; documentPlan: unknown
    chunks: Array<{ index: number; start: number; end: number; textHash: string; kind?: string; attachments?: string[] }>
    initialProposal: ImportPreview; summary?: string; inputMode?: 'text' | 'pages'; originalFile?: string | null
  }): ImportBatch {
    this.getSpace(input.spaceId)
    const now = nowIso()
    const progress = {
      totalChunks: input.chunks.length, analyzedChunks: 0, failedChunks: [] as number[],
      answered: 0, conflicts: 0, unanswered: 0, stage: 'classify' as const, message: '等待开始',
    }
    this.tx(() => {
      this.run(
        `INSERT INTO import_batches(id, space_id, source_name, source_kind, status, summary, text_preview, proposal, counts,
           source_text, source_hash, document_plan, stage, progress, error, paused, doc_type, outline, input_mode, original_file, created_at, updated_at)
         VALUES(?, ?, ?, ?, 'queued', ?, ?, ?, '{}', ?, ?, ?, 'queued', ?, NULL, 0, NULL, '[]', ?, ?, ?, ?)`,
        input.batchId, input.spaceId, input.sourceName, input.sourceKind, input.summary ?? '等待 AI 解析…',
        input.textPreview.slice(0, 3000), JSON.stringify(input.initialProposal), input.sourceText, input.sourceHash,
        JSON.stringify(input.documentPlan), JSON.stringify(progress), input.inputMode ?? 'text', input.originalFile ?? null, now, now,
      )
      for (const c of input.chunks) {
        this.run(
          `INSERT INTO import_chunks(id, batch_id, chunk_index, start_offset, end_offset, text_hash, status, analysis, error, kind, attachments, updated_at)
           VALUES(?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?, ?)`,
          `ic_${randomUUID()}`, input.batchId, c.index, c.start, c.end, c.textHash, c.kind ?? 'text', JSON.stringify(c.attachments ?? []), now,
        )
      }
    })
    return this.getImportBatch(input.spaceId, input.batchId)
  }

  listImportChunks(batchId: string): Array<{ index: number; start: number; end: number; textHash: string; status: string; analysis: string | null; error: string | null; kind: string; attachments: string[] }> {
    return this.all<Row>('SELECT * FROM import_chunks WHERE batch_id=? ORDER BY chunk_index ASC', batchId).map(r => ({
      index: Number(r.chunk_index), start: Number(r.start_offset), end: Number(r.end_offset), textHash: r.text_hash,
      status: r.status, analysis: r.analysis ?? null, error: r.error ?? null,
      kind: r.kind || 'text', attachments: json<string[]>(r.attachments, []),
    }))
  }

  updateImportChunk(batchId: string, index: number, patch: { status?: string; analysis?: string | null; error?: string | null }): void {
    const sets: string[] = []; const args: any[] = []
    if (patch.status !== undefined) { sets.push('status=?'); args.push(patch.status) }
    if (patch.analysis !== undefined) { sets.push('analysis=?'); args.push(patch.analysis) }
    if (patch.error !== undefined) { sets.push('error=?'); args.push(patch.error) }
    if (sets.length === 0) return
    sets.push('updated_at=?'); args.push(nowIso(), batchId, index)
    this.run(`UPDATE import_chunks SET ${sets.join(', ')} WHERE batch_id=? AND chunk_index=?`, ...args)
  }

  /** Reuse a previously analyzed chunk from any import job (same text hash). */
  findCachedChunkAnalysis(textHash: string, excludeBatchId: string): string | null {
    if (!textHash) return null
    const r = this.one<Row>("SELECT analysis FROM import_chunks WHERE text_hash=? AND status='done' AND analysis IS NOT NULL AND batch_id<>? ORDER BY updated_at DESC LIMIT 1", textHash, excludeBatchId)
    return r?.analysis ? String(r.analysis) : null
  }

  updateImportJob(spaceId: string, batchId: string, patch: {
    status?: string; summary?: string; proposal?: ImportPreview; counts?: unknown; committedAt?: string
    stage?: string; progress?: unknown; error?: string | null; paused?: boolean; docType?: string | null; outline?: string[]
  }): void {
    const sets: string[] = []; const args: any[] = []
    const assign = (col: string, value: any) => { sets.push(`${col}=?`); args.push(value) }
    if (patch.status !== undefined) assign('status', patch.status)
    if (patch.summary !== undefined) assign('summary', patch.summary)
    if (patch.proposal !== undefined) assign('proposal', JSON.stringify(patch.proposal))
    if (patch.counts !== undefined) assign('counts', JSON.stringify(patch.counts))
    if (patch.committedAt !== undefined) assign('committed_at', patch.committedAt)
    if (patch.stage !== undefined) assign('stage', patch.stage)
    if (patch.progress !== undefined) assign('progress', JSON.stringify(patch.progress))
    if (patch.error !== undefined) assign('error', patch.error)
    if (patch.paused !== undefined) assign('paused', patch.paused ? 1 : 0)
    if (patch.docType !== undefined) assign('doc_type', patch.docType)
    if (patch.outline !== undefined) assign('outline', JSON.stringify(patch.outline))
    if (sets.length === 0) return
    assign('updated_at', nowIso())
    args.push(batchId, spaceId)
    this.run(`UPDATE import_batches SET ${sets.join(', ')} WHERE id=? AND space_id=?`, ...args)
  }

  resetFailedImportChunks(batchId: string): void {
    this.run("UPDATE import_chunks SET status='pending', error=NULL, updated_at=? WHERE batch_id=? AND status IN ('failed', 'blocked')", nowIso(), batchId)
  }

  private importCommitState(row: Row, preview: ImportPreview | null | undefined, runtime: ImportBatchRuntime): { complete: boolean; hasSuccess: boolean } {
    const progressRaw = json<unknown>(row.progress, undefined)
    const progress = isRecord(progressRaw) ? progressRaw : undefined
    const coverage = preview && isRecord(preview.coverage) ? preview.coverage : undefined
    const progressTotal = progress ? finiteNumber(progress.totalChunks) : undefined
    const progressAnalyzed = progress ? finiteNumber(progress.analyzedChunks) : undefined
    const coverageTotal = coverage ? finiteNumber(coverage.totalChunks) : undefined
    const coverageAnalyzed = coverage ? finiteNumber(coverage.analyzedChunks) : undefined
    const progressIncomplete = progressTotal !== undefined && (progressAnalyzed === undefined || progressAnalyzed < progressTotal)
    const coverageIncomplete = coverageTotal !== undefined && (coverageAnalyzed === undefined || coverageAnalyzed < coverageTotal)
    const runtimeIncomplete = runtime.totalChunks > 0 && runtime.doneChunks < runtime.totalChunks
    const progressFailed = progress
      ? numberArray(progress.failedChunks).length > 0 || numberArray(progress.blockedChunks).length > 0
      : false
    const coverageFailed = coverage ? numberArray(coverage.failedChunks).length > 0 : false
    const failedEvidence = progressFailed || coverageFailed || runtime.failedChunks > 0 || runtime.blockedChunks > 0
    const complete = !(progressIncomplete || coverageIncomplete || runtimeIncomplete || failedEvidence)
    const hasSuccess = runtime.doneChunks > 0
      || (progressAnalyzed !== undefined && progressAnalyzed > 0)
      || (coverageAnalyzed !== undefined && coverageAnalyzed > 0)
      || previewHasContent(preview)
    return { complete, hasSuccess }
  }

  commitImport(spaceId: string, batchId: string, selected?: { questions?: string[]; nodes?: string[]; edges?: string[] }, opts?: { allowPartial?: boolean }): { batch: ImportBatch; created: { questions: string[]; nodes: string[]; edges: string[]; documents?: string[]; duplicates: number } } {
    const row = this.one<Row>('SELECT * FROM import_batches WHERE id=? AND space_id=?', batchId, spaceId)
    if (!row) throw new LearnError('IMPORT_NOT_FOUND', '导入批次不存在。')
    const status = String(row.status)
    if (!['preview', 'preview_ready', 'partial', 'blocked', 'failed'].includes(status)) {
      throw new LearnError('IMPORT_NOT_PREVIEW', '该导入批次已经处理过。')
    }
    const preview = json<ImportPreview>(row.proposal, null as any)
    const runtime = this.importBatchRuntimes([row]).get(String(row.id)) ?? emptyImportRuntime()
    const state = this.importCommitState(row, preview, runtime)
    if (status === 'blocked' || status === 'failed') {
      if (!state.hasSuccess) throw new LearnError('IMPORT_NO_SUCCESS', '该批次没有可导入的成功结果，无法提交。')
      throw new LearnError('IMPORT_INCOMPLETE', '该批次尚未完成，不能确认导入；请先重试失败块。')
    }
    if (!preview) throw new LearnError('IMPORT_INVALID', '导入预览数据损坏。')
    if (status === 'partial') {
      if (!opts?.allowPartial) throw new LearnError('IMPORT_INCOMPLETE', '该批次仅部分完成，需要明确确认后才能导入已完成内容。')
      if (!state.hasSuccess) throw new LearnError('IMPORT_NO_SUCCESS', '该批次没有可导入的成功结果，无法提交。')
    } else if (!state.complete) {
      if (!opts?.allowPartial) throw new LearnError('IMPORT_INCOMPLETE', '该批次仍有资料块未完成，不能直接确认导入；请仅导入已完成内容或先重试失败块。')
      if (!state.hasSuccess) throw new LearnError('IMPORT_NO_SUCCESS', '该批次没有可导入的成功结果，无法提交。')
    }
    const qSel = selected?.questions ? new Set(selected.questions) : new Set(preview.questions.filter(q => q.selected !== false).map(q => q.key))
    const nSel = selected?.nodes ? new Set(selected.nodes) : new Set(preview.nodes.filter(n => n.selected !== false).map(n => n.key))
    const eSel = selected?.edges ? new Set(selected.edges) : new Set(preview.edges.filter(e => e.selected !== false).map(e => e.key))
    const created = { questions: [] as string[], nodes: [] as string[], edges: [] as string[], documents: [] as string[], duplicates: 0 }
    const keyToNode = new Map<string, string>()
    this.tx(() => {
      const pendingParents: Array<{ nodeId: string; parentRef: string }> = []
      const implicitNodeIds = new Set<string>()
      for (const pn of preview.nodes) {
        if (!nSel.has(pn.key)) continue
        const { parentId: parentRef, ...pnRest } = pn
        // A selected concept with the same title may already exist. Reuse it and never
        // record it as "created", otherwise undoing this batch would delete prior learner data.
        const existing = (pn.kind ?? 'concept') === 'concept' ? this.findNodeByTitle(spaceId, pn.title, 'concept') : undefined
        if (existing) {
          keyToNode.set(pn.key, existing.id)
          continue
        }
        const node = this.createNode({ ...pnRest, spaceId, source: pn.source ?? { kind: 'file', batchId, fileName: preview.sourceName }, status: 'confirmed', parentId: undefined })
        keyToNode.set(pn.key, node.id)
        created.nodes.push(node.id)
        if (parentRef) pendingParents.push({ nodeId: node.id, parentRef: String(parentRef) })
      }
      for (const { nodeId, parentRef } of pendingParents) {
        const mapped = keyToNode.get(parentRef) ?? parentRef
        try { this.updateNode(spaceId, nodeId, { parentId: mapped }) } catch { /* a parent outside this batch was skipped */ }
      }
      for (const pe of preview.edges) {
        if (!eSel.has(pe.key)) continue
        const from = keyToNode.get(pe.fromKey)
        const to = keyToNode.get(pe.toKey)
        if (!from || !to) continue
        const existed = this.listEdges(spaceId).some(e => e.from === from && e.to === to && e.relation === pe.relation)
        const edge = this.createEdge({ spaceId, from, to, relation: pe.relation, aiGenerated: true, status: 'confirmed' })
        if (!existed) created.edges.push(edge.id)
      }
      for (const pq of preview.questions) {
        if (!qSel.has(pq.key)) continue
        const nodeIds = (pq.knowledgeNodeIds ?? []).map(k => keyToNode.get(k)).filter(Boolean) as string[]
        const titles = [...(pq.knowledgeTitles ?? [])]
        for (const [key, id] of keyToNode) {
          if ((pq.knowledgeNodeIds ?? []).includes(key)) {
            const n = this.one<{ title: string }>('SELECT title FROM nodes WHERE id=?', id)
            if (n && !titles.includes(n.title)) titles.push(n.title)
          }
        }
        const pqSource: any = pq.source ?? {}
        const page = typeof pqSource.page === 'number' ? pqSource.page : (typeof (pq as any).sourcePage === 'number' ? (pq as any).sourcePage : undefined)
        const input: QuestionInput = {
          ...pq, spaceId, knowledgeNodeIds: nodeIds, knowledgeTitles: titles,
          source: { ...pqSource, kind: pqSource.kind ?? 'file', batchId, fileName: preview.sourceName, ...(page !== undefined ? { page } : {}) },
        }
        const q = this.createQuestion(input, { createdNodeIds: implicitNodeIds })
        if (q.duplicate) created.duplicates += 1
        else created.questions.push(q.id)
      }
      for (const nodeId of implicitNodeIds) {
        if (!created.nodes.includes(nodeId)) created.nodes.push(nodeId)
      }
      // The unified import center saves the FULL source as a knowledge-base document
      // in the same transaction as the selected questions/nodes/edges.
      const docText = String(row.source_text ?? '').trim() || String(preview.transcript ?? '').trim()
      if (docText && preview.documentPlan) {
        const already = this.one<Row>('SELECT id FROM knowledge_docs WHERE import_batch_id=? AND space_id=?', batchId, spaceId)
        if (!already) {
          const plan = preview.documentPlan
          const doc = this.createKnowledgeDoc({
            spaceId, title: plan.title || preview.sourceName, kind: plan.kind, tags: plan.tags,
            text: docText, importBatchId: batchId,
            source: { kind: preview.sourceKind, fileName: preview.sourceName, importBatchId: batchId, batchId, inputMode: plan.inputMode, pageCount: plan.pageCount },
            meta: { importBatchId: batchId, sourceName: preview.sourceName, chunkCount: plan.chunkCount, inputMode: plan.inputMode, pageCount: plan.pageCount },
          })
          created.documents.push(doc.id)
        }
      }
      this.recordImportOwnership(batchId, created)
      const counts = { questions: created.questions.length, nodes: created.nodes.length, edges: created.edges.length, documents: created.documents.length, duplicates: created.duplicates }
      this.run('UPDATE import_batches SET status=?, summary=?, counts=?, committed_at=? WHERE id=?',
        'committed', preview.summary, JSON.stringify(counts), nowIso(), batchId)
      this.recordAudit(spaceId, 'import.commit', `导入「${preview.sourceName}」`, { created, batchId }, 'import', batchId)
    })
    return {
      batch: this.getImportBatch(spaceId, batchId),
      created,
    }
  }

  deleteOwnedImportContentTx(spaceId: string, batchId: string): ImportDeleteContentResult {
    return this.tx(() => {
      const row = this.one<{ id: string; status: string }>('SELECT id, status FROM import_batches WHERE id=? AND space_id=?', batchId, spaceId)
      if (!row) throw new LearnError('IMPORT_NOT_FOUND', '导入批次不存在。')
      if (IMPORT_ACTIVE_STATUSES.has(row.status)) {
        throw new LearnError('IMPORT_BUSY', '任务仍在运行或已暂停，请先取消后再清理内容。', { batchId })
      }
      const impact = this.getImportDeleteImpact(spaceId, batchId)
      if (impact.blockers.length > 0) {
        const reason = impact.blockers.map(blocker => blocker.message).join('；')
        throw new LearnError(
          'IMPORT_DELETE_BLOCKED', `本批次创建的仍存在内容仍被引用，无法清理：${reason.slice(0, 600)}`,
          { blockers: impact.blockers, impact },
        )
      }
      const owned = this.ownedImportItems(batchId)
      const counts: ImportLiveCounts = {
        questions: owned.questions.length,
        nodes: owned.nodes.length,
        edges: owned.edges.length,
        documents: owned.documents.length,
      }
      const historyCleaned = {
        attempts: impact.history.attempts,
        wrongAttempts: impact.history.wrongAttempts,
        quizItems: impact.history.quizItems,
        deletedQuizzes: 0,
        rebuiltQuizzes: 0,
      }
      const affectedQuizIds = new Set<string>()
      if (owned.questions.length > 0) {
        const placeholders = owned.questions.map(() => '?').join(', ')
        for (const row of this.all<{ quiz_id: string }>(
          `SELECT DISTINCT quiz_id FROM quiz_items WHERE question_id IN (${placeholders})`,
          ...owned.questions,
        )) if (row.quiz_id) affectedQuizIds.add(String(row.quiz_id))
        for (const row of this.all<{ quiz_id: string }>(
          `SELECT DISTINCT quiz_id FROM attempts WHERE quiz_id IS NOT NULL AND question_id IN (${placeholders})`,
          ...owned.questions,
        )) if (row.quiz_id) affectedQuizIds.add(String(row.quiz_id))
      }
      const originalQuizStatuses = new Map<string, string>()
      for (const quizId of affectedQuizIds) {
        const quizRow = this.one<{ status?: string | null }>('SELECT status FROM quizzes WHERE id=? AND space_id=?', quizId, spaceId)
        if (quizRow?.status) originalQuizStatuses.set(quizId, String(quizRow.status))
      }
      const clearedAnswerRefs = this.clearAnswerRefsForDocs(spaceId, owned.documents)
      let detachedChildren = 0
      if (owned.questions.length > 0) {
        const placeholders = owned.questions.map(() => '?').join(', ')
        const ownedQuestions = new Set(owned.questions)
        const children = this.all<{ id: string }>(
          `SELECT id FROM questions WHERE space_id=? AND parent_question_id IN (${placeholders})`,
          spaceId, ...owned.questions,
        )
        detachedChildren = children.filter(child => !ownedQuestions.has(String(child.id))).length
        this.run(
          `UPDATE questions SET parent_question_id=NULL, updated_at=? WHERE space_id=? AND parent_question_id IN (${placeholders})`,
          nowIso(), spaceId, ...owned.questions,
        )
      }
      this.removeNodeIdsFromQuizSnapshots(spaceId, owned.nodes)
      const deleteOwned = (table: 'edges' | 'questions' | 'nodes' | 'knowledge_docs', ids: string[]) => {
        if (ids.length === 0) return
        const placeholders = ids.map(() => '?').join(', ')
      this.run(`DELETE FROM ${table} WHERE space_id=? AND id IN (${placeholders})`, spaceId, ...ids)
      }
      deleteOwned('edges', owned.edges)
      deleteOwned('questions', owned.questions)
      deleteOwned('nodes', owned.nodes)
      deleteOwned('knowledge_docs', owned.documents)
      const ownedQuestionIds = new Set(owned.questions)
      for (const quizId of affectedQuizIds) {
        const quiz = this.one<Row>('SELECT * FROM quizzes WHERE id=? AND space_id=?', quizId, spaceId)
        if (!quiz) continue
        const remainingItems = this.loadQuizItems(quizId)
        if (remainingItems.length === 0) {
          this.run('DELETE FROM quizzes WHERE id=? AND space_id=?', quizId, spaceId)
          historyCleaned.deletedQuizzes += 1
          continue
        }
        const status = originalQuizStatuses.get(quizId) ?? String(quiz.status)
        if (status === 'active') {
          const draftAnswers = json<Record<string, unknown>>(quiz.draft_answers, {})
          if (isRecord(draftAnswers)) {
            for (const questionId of ownedQuestionIds) delete draftAnswers[questionId]
          }
          const draftMeta = json<Record<string, any>>(quiz.draft_meta, {})
          if (isRecord(draftMeta)) {
            for (const key of ['confidence', 'hintsUsed', 'durationMs'] as const) {
              const bucket = draftMeta[key]
              if (!isRecord(bucket)) continue
              for (const questionId of ownedQuestionIds) delete bucket[questionId]
            }
          }
          this.run(
            "UPDATE quizzes SET draft_answers=?, draft_meta=?, total=?, status='active', updated_at=? WHERE id=? AND space_id=?",
            JSON.stringify(isRecord(draftAnswers) ? draftAnswers : {}),
            JSON.stringify(isRecord(draftMeta) ? draftMeta : {}),
            remainingItems.length, nowIso(), quizId, spaceId,
          )
          historyCleaned.rebuiltQuizzes += 1
        } else if (status === 'submitted' || status === 'graded' || status === 'analyzed') {
          this.rebuildQuizReport(spaceId, quizId, undefined, { invalidateAnalysis: true })
          historyCleaned.rebuiltQuizzes += 1
        } else {
          this.run(
            'UPDATE quizzes SET total=?, updated_at=? WHERE id=? AND space_id=?',
            remainingItems.length, nowIso(), quizId, spaceId,
          )
        }
      }
      return { counts, clearedAnswerRefs, detachedChildren, historyCleaned }
    })
  }

  private hideImportAiJobs(batchId: string): number {
    const rows = this.all<Row>('SELECT id, params, result FROM ai_jobs WHERE batch_id=?', batchId)
    if (rows.length === 0) return 0
    const hiddenAt = nowIso()
    const paramTextFields = ['stage', 'reasoningEffort', 'reasoningEffortRequested', 'reasoningEffortFallback'] as const
    const resultTextFields = ['code', 'finishKind', 'reasoningEffort', 'reasoningEffortRequested', 'reasoningEffortFallback'] as const
    const resultNumberFields = ['maxTokens', 'partialChars', 'reasoningChars'] as const
    for (const row of rows) {
      const params: Record<string, unknown> = {}
      const paramsRaw = json<unknown>(row.params, undefined)
      if (isRecord(paramsRaw)) {
        for (const key of paramTextFields) {
          const value = cleanString(paramsRaw[key])
          if (value !== undefined) params[key] = value
        }
        const maxTokens = nonNegativeNumber(paramsRaw.maxTokens)
        if (maxTokens !== undefined) params.maxTokens = maxTokens
      }
      const result: Record<string, unknown> = {}
      const resultRaw = row.result == null ? null : json<unknown>(row.result, undefined)
      if (isRecord(resultRaw)) {
        if (typeof resultRaw.ok === 'boolean') result.ok = resultRaw.ok
        for (const key of resultTextFields) {
          const value = cleanString(resultRaw[key])
          if (value !== undefined) result[key] = value
        }
        for (const key of resultNumberFields) {
          const value = nonNegativeNumber(resultRaw[key])
          if (value !== undefined) result[key] = value
        }
        const usage = normalizeTokenUsage(resultRaw.usage)
        if (usage) result.usage = usage
      }
      this.run(
        `UPDATE ai_jobs SET hidden_at=?, batch_id=NULL, run_id=NULL, error=NULL, params=?, result=?, summary=? WHERE id=?`,
        hiddenAt, JSON.stringify(params), isRecord(resultRaw) ? JSON.stringify(result) : null,
        '导入分析任务（来源记录已删除）', row.id,
      )
    }
    return rows.length
  }

  undoImport(spaceId: string, batchId: string): void {
    const row = this.one<Row>('SELECT * FROM import_batches WHERE id=? AND space_id=?', batchId, spaceId)
    if (!row) throw new LearnError('IMPORT_NOT_FOUND', '导入批次不存在。')
    if (row.status !== 'committed') throw new LearnError('IMPORT_NOT_COMMITTED', '该批次没有可撤销的导入。')
    this.tx(() => {
      const result = this.deleteOwnedImportContentTx(spaceId, batchId)
      this.run("UPDATE import_batches SET status='undone' WHERE id=? AND space_id=?", batchId, spaceId)
      const audit = this.one<{ id: string }>(
        "SELECT id FROM audit WHERE space_id=? AND kind='import.commit' AND entity_id=? ORDER BY at DESC LIMIT 1",
        spaceId, batchId,
      )
      if (audit?.id) this.run('UPDATE audit SET undone=1 WHERE id=?', audit.id)
      this.recordAudit(spaceId, 'import.undo', `撤销导入批次 ${batchId}`, {
        batchId, deletedContent: result.counts, clearedAnswerRefs: result.clearedAnswerRefs,
        detachedChildren: result.detachedChildren, historyCleaned: result.historyCleaned,
      }, 'import', batchId)
    })
  }

  deleteImportRecord(spaceId: string, batchId: string, removeContent: boolean): {
    deletedContent: ImportLiveCounts; clearedAnswerRefs: number; hiddenAiJobs: number; warnings: string[]; historyCleaned: ImportDeleteContentResult['historyCleaned']
  } {
    return this.tx(() => {
      const row = this.one<Row>('SELECT * FROM import_batches WHERE id=? AND space_id=?', batchId, spaceId)
      if (!row) throw new LearnError('IMPORT_NOT_FOUND', '导入批次不存在。')
      const status = String(row.status)
      if (IMPORT_ACTIVE_STATUSES.has(status)) {
        throw new LearnError('IMPORT_BUSY', '任务仍在运行或已暂停，请先取消后再删除记录。', { batchId })
      }
      let deleted: ImportDeleteContentResult = {
        counts: { questions: 0, nodes: 0, edges: 0, documents: 0 },
        clearedAnswerRefs: 0,
        detachedChildren: 0,
        historyCleaned: { attempts: 0, wrongAttempts: 0, quizItems: 0, deletedQuizzes: 0, rebuiltQuizzes: 0 },
      }
      const shouldCleanup = status === 'committed' ? removeContent === true : true
      if (shouldCleanup) deleted = this.deleteOwnedImportContentTx(spaceId, batchId)
      this.run('UPDATE knowledge_docs SET import_batch_id=NULL WHERE import_batch_id=? AND space_id=?', batchId, spaceId)
      const hiddenAiJobs = this.hideImportAiJobs(batchId)
      const warnings: string[] = []
      const cleaned = deleted.historyCleaned
      if (cleaned.attempts > 0 || cleaned.wrongAttempts > 0 || cleaned.quizItems > 0 || cleaned.deletedQuizzes > 0 || cleaned.rebuiltQuizzes > 0) {
        warnings.push(`已清理历史记录：删除 ${cleaned.attempts} 条作答记录（其中 ${cleaned.wrongAttempts} 条错题）、${cleaned.quizItems} 个测验题目条目；删除 ${cleaned.deletedQuizzes} 场空测验，重算或更新 ${cleaned.rebuiltQuizzes} 场受影响测验。`)
      }
      this.run('DELETE FROM import_batches WHERE id=? AND space_id=?', batchId, spaceId)
      this.recordAudit(spaceId, 'import.delete', `删除导入记录「${compactLabel(row.source_name, 80)}」`, {
        batchId, removeContent: Boolean(removeContent), deletedContent: deleted.counts,
        clearedAnswerRefs: deleted.clearedAnswerRefs, detachedChildren: deleted.detachedChildren, hiddenAiJobs,
        historyCleaned: cleaned,
      }, 'import', batchId)
      return {
        deletedContent: deleted.counts,
        clearedAnswerRefs: deleted.clearedAnswerRefs,
        hiddenAiJobs,
        warnings,
        historyCleaned: cleaned,
      }
    })
  }

  // ── audit, jobs, files ─────────────────────────────────────────────────────

  recordAudit(spaceId: string | null, kind: string, summary: string, diff: unknown = {}, entity = '', entityId = ''): string {
    const id = `au_${randomUUID()}`
    this.run('INSERT INTO audit(id, space_id, at, kind, entity, entity_id, summary, diff) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
      id, spaceId, nowIso(), kind, entity, entityId, summary, JSON.stringify(diff))
    return id
  }

  listAudit(spaceId: string, limit = 30): Array<{ id: string; at: string; kind: string; entity: string; entityId: string; summary: string; diff: unknown; undone: boolean }> {
    return this.all<Row>('SELECT * FROM audit WHERE space_id=? ORDER BY at DESC LIMIT ?', spaceId, limit).map(r => ({
      id: r.id, at: r.at, kind: r.kind, entity: r.entity, entityId: r.entity_id, summary: r.summary,
      diff: json(r.diff, {}), undone: bool(r.undone),
    }))
  }

  findOrganizeAudit(spaceId: string, dedupeKey: string): { id: string; at: string; summary: string; diff: Record<string, any> } | undefined {
    const key = String(dedupeKey ?? '').trim()
    if (!key) return undefined
    const r = this.one<Row>(
      `SELECT id, at, summary, diff FROM audit
       WHERE space_id=? AND kind='ai.organize' AND undone=0
         AND json_valid(diff)=1 AND json_extract(diff, '$.dedupeKey')=?
       ORDER BY at DESC LIMIT 1`,
      spaceId, key,
    )
    if (!r) return undefined
    return { id: r.id, at: r.at, summary: r.summary, diff: json<Record<string, any>>(r.diff, {}) }
  }

  createAiJob(input: {
    spaceId?: string; kind: string; summary?: string; params?: unknown; model?: string
    batchId?: string; runId?: string; stage?: string
  }): AIJob {
    const id = `job_${randomUUID()}`
    const now = nowIso()
    this.run(
      `INSERT INTO ai_jobs(id, space_id, kind, status, summary, params, model, batch_id, run_id, stage, created_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, input.spaceId ?? null, input.kind, 'queued', input.summary ?? '', JSON.stringify(input.params ?? {}),
      input.model ?? '', cleanString(input.batchId) ?? null, cleanString(input.runId) ?? null,
      cleanString(input.stage) ?? null, now,
    )
    return this.getAiJob(id)
  }

  getAiJob(id: string): AIJob {
    const r = this.one<Row>('SELECT * FROM ai_jobs WHERE id=?', id)
    if (!r) throw new LearnError('JOB_NOT_FOUND', 'AI 任务不存在。')
    const paramsRaw = json<unknown>(r.params, {})
    const resultRaw = json<unknown>(r.result, undefined)
    const params = isRecord(paramsRaw) ? paramsRaw : {}
    const result = isRecord(resultRaw) ? resultRaw : {}
    const job: AIJob = {
      id: r.id, spaceId: r.space_id ?? undefined, kind: r.kind, status: r.status, summary: r.summary, createdAt: r.created_at,
    }
    if (r.error) job.error = r.error
    if (r.finished_at) job.finishedAt = r.finished_at
    const model = cleanString(result.model) ?? cleanString(r.model) ?? cleanString(params.model)
    if (model) job.model = model
    const stage = cleanString(result.stage) ?? cleanString(r.stage) ?? cleanString(params.stage)
    if (stage) job.stage = stage
    const batchId = cleanString(result.batchId) ?? cleanString(r.batch_id) ?? cleanString(params.batchId)
    if (batchId) job.batchId = batchId
    const maxTokens = nonNegativeNumber(result.maxTokens) ?? nonNegativeNumber(params.maxTokens)
    if (maxTokens !== undefined) job.maxTokens = maxTokens
    const reasoningEffort = cleanString(result.reasoningEffort) ?? cleanString(params.reasoningEffort)
    if (reasoningEffort) job.reasoningEffort = reasoningEffort
    const finishKind = cleanString(result.finishKind) ?? cleanString(params.finishKind)
    if (finishKind) job.finishKind = finishKind
    const usage = normalizeTokenUsage(result.usage) ?? normalizeTokenUsage(params.usage)
    if (usage) job.usage = usage
    const partialChars = nonNegativeNumber(result.partialChars) ?? nonNegativeNumber(params.partialChars)
    if (partialChars !== undefined) job.partialChars = partialChars
    const reasoningChars = nonNegativeNumber(result.reasoningChars) ?? nonNegativeNumber(params.reasoningChars)
    if (reasoningChars !== undefined) job.reasoningChars = reasoningChars
    return job
  }

  updateAiJob(id: string, patch: {
    status?: AIJob['status']; summary?: string; result?: unknown; error?: string
    model?: string; stage?: string; batchId?: string; runId?: string
    maxTokens?: number; reasoningEffort?: string; finishKind?: string; usage?: AiTokenUsage
    partialChars?: number; reasoningChars?: number
  }): AIJob {
    const existing = this.one<Row>('SELECT result FROM ai_jobs WHERE id=?', id)
    if (!existing) throw new LearnError('JOB_NOT_FOUND', 'AI 任务不存在。')
    const sets: string[] = []
    const params: any[] = []
    const telemetry: Record<string, unknown> = {}
    if (patch.status !== undefined) { sets.push('status=?'); params.push(patch.status) }
    if (patch.summary !== undefined) { sets.push('summary=?'); params.push(patch.summary) }
    if (patch.error !== undefined) { sets.push('error=?'); params.push(patch.error) }
    const model = cleanString(patch.model)
    if (model !== undefined) { sets.push('model=?'); params.push(model); telemetry.model = model }
    const stage = cleanString(patch.stage)
    if (stage !== undefined) { sets.push('stage=?'); params.push(stage); telemetry.stage = stage }
    const batchId = cleanString(patch.batchId)
    if (batchId !== undefined) { sets.push('batch_id=?'); params.push(batchId); telemetry.batchId = batchId }
    const runId = cleanString(patch.runId)
    if (runId !== undefined) { sets.push('run_id=?'); params.push(runId); telemetry.runId = runId }
    const reasoningEffort = cleanString(patch.reasoningEffort)
    if (reasoningEffort !== undefined) telemetry.reasoningEffort = reasoningEffort
    const finishKind = cleanString(patch.finishKind)
    if (finishKind !== undefined) telemetry.finishKind = finishKind
    const maxTokens = nonNegativeNumber(patch.maxTokens)
    if (maxTokens !== undefined) telemetry.maxTokens = maxTokens
    const partialChars = nonNegativeNumber(patch.partialChars)
    if (partialChars !== undefined) telemetry.partialChars = partialChars
    const reasoningChars = nonNegativeNumber(patch.reasoningChars)
    if (reasoningChars !== undefined) telemetry.reasoningChars = reasoningChars
    const usage = normalizeTokenUsage(patch.usage)
    if (usage) telemetry.usage = usage
    const hasResultPatch = Object.prototype.hasOwnProperty.call(patch, 'result') && patch.result !== undefined
    if (hasResultPatch || Object.keys(telemetry).length > 0) {
      const previousRaw = json<unknown>(existing.result, undefined)
      const previous = isRecord(previousRaw) ? previousRaw : {}
      const nextResult = hasResultPatch && !isRecord(patch.result)
        ? (Object.keys(telemetry).length > 0 ? { ...telemetry } : patch.result)
        : { ...previous, ...(isRecord(patch.result) ? patch.result : {}), ...telemetry }
      sets.push('result=?'); params.push(JSON.stringify(nextResult))
    }
    if (patch.status === 'done' || patch.status === 'failed' || patch.status === 'cancelled') { sets.push('finished_at=?'); params.push(nowIso()) }
    if (sets.length) this.run(`UPDATE ai_jobs SET ${sets.join(', ')} WHERE id=?`, ...params, id)
    return this.getAiJob(id)
  }

  countAiJobsByBatch(batchId: string): number {
    return Number(this.one<{ n: number }>('SELECT COUNT(*) AS n FROM ai_jobs WHERE batch_id=?', batchId)?.n ?? 0)
  }

  listAiJobs(spaceId: string, limit = 20): AIJob[] {
    return this.all<Row>(
      'SELECT * FROM ai_jobs WHERE hidden_at IS NULL AND (space_id=? OR space_id IS NULL) ORDER BY created_at DESC LIMIT ?',
      spaceId, limit,
    ).map(r => this.getAiJob(r.id))
  }

  countAiJobsToday(): number {
    const start = new Date(); start.setHours(0, 0, 0, 0)
    return Number(this.one<{ n: number }>("SELECT COUNT(*) AS n FROM ai_jobs WHERE created_at >= ? AND kind != 'status'", start.toISOString())?.n ?? 0)
  }

  getAiBudgetInfo(): AiBudgetInfo {
    const start = new Date(); start.setHours(0, 0, 0, 0)
    const reset = new Date(start); reset.setDate(reset.getDate() + 1)
    const today = this.one<{ running?: number | null; failed?: number | null }>(
      `SELECT COALESCE(SUM(CASE WHEN status='running' THEN 1 ELSE 0 END), 0) AS running,
              COALESCE(SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END), 0) AS failed
       FROM ai_jobs WHERE created_at >= ? AND kind != 'status'`,
      start.toISOString(),
    )
    const usedToday = this.countAiJobsToday()
    const rows = this.all<Row>(
      "SELECT model, created_at, result FROM ai_jobs WHERE created_at >= ? AND kind != 'status'",
      start.toISOString(),
    )
    let inputTokens = 0
    let outputTokens = 0
    let cacheReadTokens = 0
    let cacheWriteTokens = 0
    let totalTokens = 0
    let rawCost = 0
    for (const row of rows) {
      const result = json<Record<string, any>>(row.result, {})
      const usage = result && result.usage && typeof result.usage === 'object' ? result.usage : undefined
      const input = nonNegativeNumber(usage?.inputTokens) ?? 0
      const output = nonNegativeNumber(usage?.outputTokens) ?? 0
      const cacheRead = nonNegativeNumber(usage?.cacheReadTokens) ?? 0
      const cacheWrite = nonNegativeNumber(usage?.cacheWriteTokens) ?? 0
      const total = nonNegativeNumber(usage?.totalTokens) ?? (input + output)
      inputTokens += input
      outputTokens += output
      cacheReadTokens += cacheRead
      cacheWriteTokens += cacheWrite
      totalTokens += total
      const model = String(row.model || result?.model || '').trim()
      rawCost += calculateAiCost(model, row.created_at, usage)
    }
    return {
      usedToday,
      runningToday: Number(today?.running ?? 0),
      failedToday: Number(today?.failed ?? 0),
      resetAt: reset.toISOString(),
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
      estimatedCost: roundAiCost(rawCost, 6),
    }
  }

  markStaleAiJobs(maxAgeMs = 2 * 60 * 60 * 1000): number {
    const maxAge = nonNegativeNumber(maxAgeMs) ?? 2 * 60 * 60 * 1000
    const cutoff = new Date(Date.now() - maxAge).toISOString()
    return this.run(
      "UPDATE ai_jobs SET status='failed', error=?, finished_at=? WHERE status IN ('queued', 'running') AND created_at < ?",
      'AI 任务已中断：超时未完成，系统已标记为失败。', nowIso(), cutoff,
    )
  }
}
