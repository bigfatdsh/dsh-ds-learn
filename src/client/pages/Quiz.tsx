import React from 'react'
import type {
  AttemptAnswer, Confidence, KnowledgeDelta, QuestionOption, QuestionType, Quiz, QuizConfig, QuizMode,
  QuizDraftMeta, QuizResultItem, QuizStatus, Space, Settings,
} from '../../shared/types.ts'
import { api } from '../api.ts'
import { useDsl } from '../app.tsx'
import { ExplanationModal } from '../ExplanationModal.tsx'
import { Badge, Button, Card, Field, IconButton, InlineNotice, Modal, PageHeader, SectionHeader, Segmented, cx } from '../ui.tsx'
import { Icon, type IconName } from '../icons.tsx'
import { MathText, plainPreview } from '../math.tsx'
import { formatMs } from '../../shared/util.ts'
import quizCss from './quiz.css'
import { groupQuestionsByType, orderChoiceKeys } from './quiz-sheet.ts'
import { ANSWER_IMAGE_MAX_MB, answerImageSizeError } from '../platform-compat.ts'

type Difficulty = NonNullable<QuizConfig['difficulty']>
type QuestionOrigin = NonNullable<QuizConfig['questionOrigin']>
type CountMode = 'any' | 'byType'
type BadgeTone = NonNullable<React.ComponentProps<typeof Badge>['tone']>
type ConfidenceChoice = Confidence | ''
type DraftStatus = 'idle' | 'dirty' | 'saving' | 'saved' | 'error'
type ResultStatus = 'pending' | 'correct' | 'wrong' | 'unanswered'

interface SetupForm {
  subject: string
  countMode: CountMode
  totalCount: string
  typeCounts: Record<QuestionType, string>
  timeText: string
  mode: QuizMode
  wrongFirst: boolean
  includeAiVariants: boolean
  questionOrigin: QuestionOrigin
  difficulty: Difficulty
  knowledgeNodeIds: string[]
  tag?: string
  label?: string
}

const ALL_SUBJECTS_LABEL = '综合（全部）'
const MAX_QUIZ_COUNT = 30
const MAX_TOTAL_COUNT = 60
const MAX_TIME_MIN = 120
const MAX_PER_TYPE = 20
const MAX_IMAGES = 4
const DRAFT_DELAY_MS = 900
const MAX_AUTO_SUBMIT_RETRIES = 2
const ANSWER_IMAGE_COMPRESS_THRESHOLD_BYTES = 1.5 * 1024 * 1024
const ANSWER_IMAGE_MAX_EDGE = 2000
const ANSWER_IMAGE_JPEG_QUALITY = 0.85
const ANSWER_IMAGE_DECODE_TIMEOUT_MS = 15_000
const ANSWER_IMAGE_COMPRESSIBLE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp'])

function canCompressAnswerImage(file: File): boolean {
  return ANSWER_IMAGE_COMPRESSIBLE_TYPES.has(file.type)
    && typeof URL !== 'undefined'
    && typeof URL.createObjectURL === 'function'
    && typeof URL.revokeObjectURL === 'function'
    && typeof File !== 'undefined'
    && typeof document !== 'undefined'
}

function loadAnswerImage(objectUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = document.createElement('img')
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      image.onload = null
      image.onerror = null
      reject(new Error('图片解码超时'))
    }, ANSWER_IMAGE_DECODE_TIMEOUT_MS)
    const finish = (callback: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      callback()
    }
    image.decoding = 'async'
    image.onload = () => finish(() => resolve(image))
    image.onerror = () => finish(() => reject(new Error('图片解码失败')))
    image.src = objectUrl
  })
}

async function prepareAnswerImage(file: File): Promise<File> {
  if (!canCompressAnswerImage(file)) return file
  let objectUrl = ''
  try {
    objectUrl = URL.createObjectURL(file)
    const image = await loadAnswerImage(objectUrl)
    const width = image.naturalWidth || image.width
    const height = image.naturalHeight || image.height
    if (!width || !height) return file
    const longestSide = Math.max(width, height)
    if (file.size <= ANSWER_IMAGE_COMPRESS_THRESHOLD_BYTES && longestSide <= ANSWER_IMAGE_MAX_EDGE) return file
    const scale = Math.min(1, ANSWER_IMAGE_MAX_EDGE / longestSide)
    const targetWidth = Math.max(1, Math.round(width * scale))
    const targetHeight = Math.max(1, Math.round(height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = targetWidth
    canvas.height = targetHeight
    if (typeof canvas.toBlob !== 'function') return file
    const context = canvas.getContext('2d')
    if (!context) return file
    // JPEG has no alpha channel: fill white so transparent PNG answer images
    // do not turn black after conversion.
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, targetWidth, targetHeight)
    context.imageSmoothingEnabled = true
    context.imageSmoothingQuality = 'high'
    context.drawImage(image, 0, 0, targetWidth, targetHeight)
    const compressed = await new Promise<Blob | null>(resolve => {
      try {
        canvas.toBlob(resolve, 'image/jpeg', ANSWER_IMAGE_JPEG_QUALITY)
      } catch {
        resolve(null)
      }
    })
    if (!compressed || compressed.size >= file.size) return file
    const baseName = file.name.replace(/\.[^./\\]+$/, '') || 'answer'
    return new File([compressed], `${baseName}.jpg`, { type: 'image/jpeg', lastModified: Date.now() })
  } catch {
    // Compression is best-effort. A decodable image within the size limit
    // still uploads in its original format if canvas conversion is unavailable.
    return file
  } finally {
    if (objectUrl) {
      try {
        URL.revokeObjectURL(objectUrl)
      } catch {
        // Best-effort cleanup only.
      }
    }
  }
}

const TYPE_LABEL: Record<QuestionType, string> = {
  single: '单选题', multiple: '多选题', true_false: '判断题', fill: '填空题', numeric: '数值题',
  short: '简答题', calculation: '计算题', essay: '论述题',
}
const QUIZ_TYPE_META: Array<{ type: QuestionType; label: string; objective: boolean; hint: string }> = [
  { type: 'single', label: '单选题', objective: true, hint: '4 选 1' },
  { type: 'multiple', label: '多选题', objective: true, hint: '至少 2 个正确项' },
  { type: 'true_false', label: '判断题', objective: true, hint: '对 / 错' },
  { type: 'fill', label: '填空题', objective: true, hint: '文本答案' },
  { type: 'numeric', label: '数值题', objective: true, hint: '带容差数值' },
  { type: 'short', label: '简答题', objective: false, hint: 'AI 批改' },
  { type: 'calculation', label: '计算题', objective: false, hint: 'AI 批改' },
  { type: 'essay', label: '论述题', objective: false, hint: 'AI 批改' },
]
const OBJECTIVE_TYPES: QuestionType[] = ['single', 'multiple', 'true_false', 'fill', 'numeric']
const QUESTION_ORIGIN_META: Record<QuestionOrigin, { label: string; tone: BadgeTone; description: string }> = {
  original: {
    label: '原题',
    tone: 'neutral',
    description: '手动录入、导入资料或会话中的原始题目',
  },
  ai: {
    label: 'AI 生成',
    tone: 'ai',
    description: 'AI 生成的相似子题或变式（不是原始题目）',
  },
  mixed: {
    label: '混合',
    tone: 'info',
    description: '原题与 AI 生成题都可进入（默认）',
  },
}

function normalizeQuestionOrigin(value: unknown): QuestionOrigin {
  return value === 'original' || value === 'ai' || value === 'mixed' ? value : 'mixed'
}

function quizOriginMeta(origin?: QuizConfig['questionOrigin']): { value: QuestionOrigin; label: string; tone: BadgeTone } {
  const value = normalizeQuestionOrigin(origin)
  return { value, label: QUESTION_ORIGIN_META[value].label, tone: QUESTION_ORIGIN_META[value].tone }
}

function emptyTypeCounts(): Record<QuestionType, string> {
  return { single: '', multiple: '', true_false: '', fill: '', numeric: '', short: '', calculation: '', essay: '' }
}

function readTypeCounts(raw: Record<QuestionType, string>): { counts: Partial<Record<QuestionType, number>>; total: number; error: string | null } {
  const counts: Partial<Record<QuestionType, number>> = {}
  let total = 0
  for (const meta of QUIZ_TYPE_META) {
    const text = String(raw[meta.type] ?? '').trim()
    const n = text === '' ? 0 : Number(text)
    if (!Number.isInteger(n) || n < 0 || n > MAX_PER_TYPE) {
      return { counts: {}, total: 0, error: `${meta.label}数量需为 0–${MAX_PER_TYPE} 的整数。` }
    }
    if (n > 0) counts[meta.type] = n
    total += n
  }
  if (total < 1) return { counts, total, error: '至少为一个题型选择 1 道题。' }
  if (total > MAX_TOTAL_COUNT) return { counts, total, error: `总题量不能超过 ${MAX_TOTAL_COUNT} 道。` }
  return { counts, total, error: null }
}

const DIFFICULTY_OPTIONS: Array<{ value: Difficulty; label: string }> = [
  { value: 'mixed', label: '难度混合' },
  { value: 'easy', label: '简单' },
  { value: 'medium', label: '中等' },
  { value: 'hard', label: '困难' },
]

const TIME_PRESETS = [
  { value: 10, label: '10 分钟' },
  { value: 20, label: '20 分钟' },
  { value: 45, label: '45 分钟' },
  { value: 0, label: '不限时' },
]

const CONFIDENCE_OPTIONS: Array<{ value: ConfidenceChoice; label: string }> = [
  { value: 'sure', label: '确定' },
  { value: 'unsure', label: '犹豫' },
  { value: 'guess', label: '蒙的' },
]

const STATUS_LABEL: Record<QuizStatus, string> = {
  active: '进行中', submitted: '待批改', graded: '已批改', analyzed: '已分析', cancelled: '已取消',
}

function modeLabel(mode: QuizMode): string {
  return mode === 'smart' ? '智能模式' : '基础模式'
}

function modeCardLabel(mode: QuizMode): string {
  return mode === 'smart' ? '智能做题' : '基础做题'
}

function statusTone(status: QuizStatus): BadgeTone {
  if (status === 'active') return 'accent'
  if (status === 'submitted') return 'warning'
  if (status === 'graded' || status === 'analyzed') return 'success'
  return 'neutral'
}

function difficultyLabel(value: number): string {
  if (!Number.isFinite(value)) return '未标注'
  const level = Math.round(value)
  if (level <= 1) return '入门'
  if (level === 2) return '基础'
  if (level === 3) return '进阶'
  if (level === 4) return '挑战'
  return '压轴'
}

function errorMessage(error: unknown, fallback: string): string {
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string' && message.trim()) return message
  }
  return fallback
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(value)))
}

function parseCount(text: string): number | null {
  const raw = text.trim()
  if (!raw) return null
  const n = Number(raw)
  return Number.isInteger(n) && n >= 1 && n <= MAX_TOTAL_COUNT ? n : null
}

function parseMinutes(text: string): number | null {
  const raw = text.trim()
  if (!raw) return null
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 && n <= MAX_TIME_MIN ? n : null
}

function makeDefaultForm(space: Space, settings: Settings, aiAvailable: boolean): SetupForm {
  const count = clampInt(Number(settings.defaultQuestionCount), 1, MAX_QUIZ_COUNT, 5)
  const seconds = Math.max(0, Number(settings.defaultTimeLimitSec) || 0)
  const minutes = clampInt(Math.round(seconds / 60), 0, MAX_TIME_MIN, 0)
  return {
    subject: '',
    countMode: 'any',
    totalCount: String(count),
    typeCounts: emptyTypeCounts(),
    timeText: String(minutes),
    mode: 'basic',
    wrongFirst: true,
    includeAiVariants: settings.autoVariants !== false && aiAvailable,
    questionOrigin: 'mixed',
    difficulty: 'mixed',
    knowledgeNodeIds: [],
  }
}

function applyPrefill(
  previous: SetupForm,
  prefill: Partial<QuizConfig> & { label?: string },
  aiAvailable: boolean,
  autoVariantsEnabled = true,
): SetupForm {
  const next: SetupForm = { ...previous, typeCounts: { ...previous.typeCounts }, knowledgeNodeIds: [] }
  if (typeof prefill.subject === 'string') next.subject = prefill.subject.trim()
  next.questionOrigin = normalizeQuestionOrigin(prefill.questionOrigin)
  const rawTypeCounts = prefill.typeCounts
  const hasExplicitTypeCounts = !!rawTypeCounts && typeof rawTypeCounts === 'object'
    && Object.values(rawTypeCounts as Record<string, unknown>).some(value => Number(value) > 0)
  if (hasExplicitTypeCounts) {
    next.countMode = 'byType'
    next.typeCounts = emptyTypeCounts()
    for (const meta of QUIZ_TYPE_META) {
      const raw = (prefill.typeCounts as any)[meta.type]
      if (raw !== undefined) next.typeCounts[meta.type] = String(clampInt(Number(raw) || 0, 0, MAX_PER_TYPE, 0))
    }
  } else if (typeof prefill.count === 'number' && Number.isFinite(prefill.count)) {
    next.countMode = 'any'
    next.totalCount = String(clampInt(prefill.count, 1, MAX_TOTAL_COUNT, 5))
    next.typeCounts = emptyTypeCounts()
  }
  if (typeof prefill.timeLimitSec === 'number' && Number.isFinite(prefill.timeLimitSec)) {
    next.timeText = String(clampInt(Math.round(prefill.timeLimitSec / 60), 0, MAX_TIME_MIN, parseMinutes(previous.timeText) ?? 0))
  }
  if (prefill.mode === 'basic' || prefill.mode === 'smart') next.mode = prefill.mode
  if (next.mode === 'basic') for (const meta of QUIZ_TYPE_META) if (!meta.objective) next.typeCounts[meta.type] = ''
  if (next.countMode === 'byType') {
    const sum = QUIZ_TYPE_META.reduce((total, meta) => total + (Number(next.typeCounts[meta.type]) || 0), 0)
    if (sum >= 1) next.totalCount = String(Math.min(MAX_TOTAL_COUNT, sum))
  }
  next.knowledgeNodeIds = Array.isArray(prefill.knowledgeNodeIds)
    ? [...new Set(prefill.knowledgeNodeIds.map(id => String(id).trim()).filter(Boolean))]
    : []
  next.tag = typeof prefill.tag === 'string' && prefill.tag.trim() ? prefill.tag.trim() : undefined
  const extraLabel = (prefill as { label?: unknown }).label
  next.label = typeof extraLabel === 'string' && extraLabel.trim() ? extraLabel.trim() : undefined
  if (typeof prefill.wrongFirst === 'boolean') next.wrongFirst = prefill.wrongFirst
  if (typeof prefill.includeAiVariants === 'boolean') {
    next.includeAiVariants = resolveIncludeAiVariants(
      next.questionOrigin,
      aiAvailable,
      autoVariantsEnabled,
      prefill.includeAiVariants,
    )
  }
  if (prefill.difficulty === 'mixed' || prefill.difficulty === 'easy' || prefill.difficulty === 'medium' || prefill.difficulty === 'hard') {
    next.difficulty = prefill.difficulty
  }
  if (next.questionOrigin === 'original' || !autoVariantsEnabled) next.includeAiVariants = false
  return next
}

function resolveIncludeAiVariants(
  origin: QuestionOrigin,
  aiAvailable: boolean,
  autoVariantsEnabled: boolean,
  requested: boolean,
): boolean {
  return aiAvailable && autoVariantsEnabled && origin !== 'original' && requested
}

function includeVariantsHint(origin: QuestionOrigin, aiAvailable: boolean, autoVariantsEnabled: boolean): string {
  const parts: string[] = []
  if (origin === 'original') parts.push('仅原题不会生成 AI 补题')
  if (!autoVariantsEnabled) parts.push('设置中已关闭自动生成变式')
  if (!aiAvailable) parts.push('AI 当前不可用')
  return parts.length > 0 ? `${parts.join('；')}，仅从题库组卷。` : '题库不够时，用相近题目补齐题量。'
}

function normalizeQuizDraftMeta(meta?: QuizDraftMeta | null): QuizDraftMeta {
  const out: QuizDraftMeta = {}
  if (meta?.confidence && typeof meta.confidence === 'object') out.confidence = { ...meta.confidence }
  if (meta?.hintsUsed && typeof meta.hintsUsed === 'object') out.hintsUsed = { ...meta.hintsUsed }
  if (meta?.durationMs && typeof meta.durationMs === 'object') out.durationMs = { ...meta.durationMs }
  return out
}

function mergeQuizDraftMeta(base?: QuizDraftMeta | null, incoming?: QuizDraftMeta | null): QuizDraftMeta {
  return {
    confidence: { ...(base?.confidence ?? {}), ...(incoming?.confidence ?? {}) },
    hintsUsed: { ...(base?.hintsUsed ?? {}), ...(incoming?.hintsUsed ?? {}) },
    durationMs: { ...(base?.durationMs ?? {}), ...(incoming?.durationMs ?? {}) },
  }
}

function composeQuizDraftMeta(
  confidence: Record<string, Confidence>,
  hintsUsed: Record<string, number>,
  durationMs: Record<string, number>,
): QuizDraftMeta {
  return {
    confidence: { ...confidence },
    hintsUsed: { ...hintsUsed },
    durationMs: { ...durationMs },
  }
}

interface AutoSubmitRetryPlan {
  retry: boolean
  attempt: number
  delayMs: number
  announcement: string
}

function autoSubmitRetryPlan(auto: boolean, retriesUsed: number): AutoSubmitRetryPlan {
  if (!auto) return { retry: false, attempt: 0, delayMs: 0, announcement: '' }
  if (retriesUsed >= MAX_AUTO_SUBMIT_RETRIES) {
    return {
      retry: false,
      attempt: retriesUsed,
      delayMs: 0,
      announcement: `自动交卷失败，已重试 ${MAX_AUTO_SUBMIT_RETRIES} 次，请检查网络后手动交卷。`,
    }
  }
  const attempt = retriesUsed + 1
  return {
    retry: true,
    attempt,
    delayMs: 1000 * attempt,
    announcement: `自动交卷没有成功，正在自动重试（${attempt}/${MAX_AUTO_SUBMIT_RETRIES}）…`,
  }
}

function mergeSubjects(...lists: Array<Iterable<string> | undefined>): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const list of lists) {
    if (!list) continue
    for (const raw of list) {
      const value = String(raw ?? '').trim()
      if (!value || value === ALL_SUBJECTS_LABEL || seen.has(value)) continue
      seen.add(value)
      result.push(value)
    }
  }
  return result
}

function hasAnswer(answer: AttemptAnswer | null | undefined): boolean {
  if (!answer) return false
  if (Array.isArray(answer.choice)) {
    if (answer.choice.some(item => String(item).trim() !== '')) return true
  } else if (typeof answer.choice === 'string' && answer.choice.trim() !== '') return true
  if (typeof answer.boolean === 'boolean') return true
  if (typeof answer.text === 'string' && answer.text.trim() !== '') return true
  return Array.isArray(answer.images) && answer.images.length > 0
}

function canRegradeResult(item: Pick<QuizResultItem, 'gradedBy' | 'yourAnswer'>): boolean {
  return item.gradedBy !== 'unanswered' && hasAnswer(item.yourAnswer)
}

function parseRegradeScore(raw: string): number | null {
  const text = raw.trim()
  if (!text) return null
  const value = Number(text)
  if (!Number.isFinite(value) || value < 0 || value > 1) return null
  return Math.round(value * 100) / 100
}

function parseRegradeErrorTags(raw: string): string[] {
  const result: string[] = []
  for (const part of raw.split(/[,，、;；\n]+/)) {
    const tag = part.trim()
    if (tag && !result.includes(tag)) result.push(tag)
  }
  return result
}

function clearStaleRegradeAnalysis(updated: Quiz, previousAnalysis?: string): Quiz {
  const report = updated.report
  const text = report?.aiAnalysis?.trim()
  if (!report || !text) return updated
  const previous = previousAnalysis?.trim()
  const stale = updated.status === 'graded' || Boolean(previous && previous === text)
  if (!stale) return updated
  return {
    ...updated,
    status: updated.status === 'analyzed' ? 'graded' : updated.status,
    report: { ...report, aiAnalysis: undefined },
  }
}

function hasPendingUploads(uploading: Record<string, boolean>): boolean {
  return Object.keys(uploading).some(qid => Boolean(uploading[qid]))
}

function cleanAnswer(answer: AttemptAnswer): AttemptAnswer | null {
  const next: AttemptAnswer = {}
  if (typeof answer.boolean === 'boolean') next.boolean = answer.boolean
  if (Array.isArray(answer.choice)) {
    if (answer.choice.length > 0) next.choice = [...answer.choice]
  } else if (typeof answer.choice === 'string' && answer.choice.length > 0) {
    next.choice = answer.choice
  }
  if (typeof answer.text === 'string' && answer.text.length > 0) next.text = answer.text
  if (Array.isArray(answer.images) && answer.images.length > 0) next.images = [...answer.images]
  return Object.keys(next).length > 0 ? next : null
}

function cloneAnswers(source: Record<string, AttemptAnswer> | undefined): Record<string, AttemptAnswer> {
  const result: Record<string, AttemptAnswer> = {}
  for (const [qid, value] of Object.entries(source ?? {})) {
    const cleaned = cleanAnswer(value ?? {})
    if (cleaned) result[qid] = cleaned
  }
  return result
}

function onlyAnswered(answers: Record<string, AttemptAnswer>): Record<string, AttemptAnswer> {
  const result: Record<string, AttemptAnswer> = {}
  for (const [qid, value] of Object.entries(answers)) {
    if (hasAnswer(value)) result[qid] = value
  }
  return result
}

function choiceKeys(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(item => choiceKeys(item))
  if (typeof value === 'number') return [String(value)]
  if (typeof value !== 'string') return []
  return value.split(/[,，、;；\s]+/).map(item => item.trim()).filter(Boolean)
}

function firstChoice(value: unknown): string {
  return choiceKeys(value)[0] ?? ''
}

function keyEquals(a: unknown, b: unknown): boolean {
  return String(a ?? '').trim().toUpperCase() === String(b ?? '').trim().toUpperCase()
}

function optionKey(option: QuestionOption, index: number): string {
  const explicit = String(option?.key ?? '').trim()
  return explicit || String.fromCharCode(65 + Math.min(index, 25))
}

function parseBool(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value === 0 ? false : value === 1 ? true : null
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (['true', '1', 't', 'yes', 'y', '对', '正确'].includes(normalized)) return true
    if (['false', '0', 'f', 'no', 'n', '错', '错误'].includes(normalized)) return false
  }
  return null
}

function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

function formatScore(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—'
  const n = Math.round(Number(value) * 10) / 10
  return Number.isInteger(n) ? String(n) : n.toFixed(1)
}

function formatDateTime(value: string | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${hh}:${mm}`
}

function resultStatus(item: QuizResultItem): ResultStatus {
  if (item.gradedBy === 'unanswered') return 'unanswered'
  if (item.gradedBy === 'pending') return 'pending'
  return item.correct || item.score >= 0.5 ? 'correct' : 'wrong'
}

function resultStatusMeta(status: ResultStatus): { label: string; tone: BadgeTone; icon: IconName } {
  if (status === 'pending') return { label: '待批改', tone: 'warning', icon: 'clock' }
  if (status === 'unanswered') return { label: '未作答', tone: 'neutral', icon: 'info' }
  if (status === 'correct') return { label: '正确', tone: 'success', icon: 'check' }
  return { label: '错误', tone: 'error', icon: 'close' }
}

function referenceText(item: QuizResultItem): string {
  const spec = item.answer ?? { type: item.type }
  if (item.answerText && item.answerText.trim()) return item.answerText
  if (spec.reference && spec.reference.trim()) return spec.reference
  const accepted = (spec.accepted ?? []).find(value => String(value ?? '').trim())
  if (accepted) return accepted
  if (spec.value !== undefined && spec.value !== null) return `${spec.value}${spec.unit ? ` ${spec.unit}` : ''}`
  return ''
}

function useNow(enabled: boolean, intervalMs = 1000): number {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    if (!enabled) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs)
    return () => window.clearInterval(timer)
  }, [enabled, intervalMs])
  return now
}

function scrollPageTop(root: HTMLElement | null): void {
  const scroller = root?.closest('.dsl-main')
  if (scroller) scroller.scrollTop = 0
  let node = root?.parentElement ?? null
  let guard = 0
  while (node && guard++ < 64) {
    if (node.scrollTop) node.scrollTop = 0
    node = node.parentElement
  }
  const scrolling = root?.ownerDocument?.scrollingElement
  if (scrolling) scrolling.scrollTop = 0
  try {
    if (typeof window !== 'undefined') window.scrollTo({ top: 0, left: 0, behavior: 'auto' })
  } catch { /* non-browser environment */ }
}

export function QuizPage() {
  const { activeSpace, settings, aiAvailable, intent, refreshKey, navigate, toast, reducedMotion } = useDsl()
  const space = activeSpace
  const spaceId = space.id
  const spaceIdRef = React.useRef(spaceId)
  spaceIdRef.current = spaceId
  const mountedRef = React.useRef(true)
  const historyReqRef = React.useRef(0)
  const intentSeqRef = React.useRef(0)
  const createSeqRef = React.useRef(0)
  const openSeqRef = React.useRef(0)
  const creatingRef = React.useRef(false)

  const [stage, setStage] = React.useState<'setup' | 'taking' | 'review'>('setup')
  const [quiz, setQuiz] = React.useState<Quiz | null>(null)
  const [form, setForm] = React.useState<SetupForm>(() => makeDefaultForm(space, settings, aiAvailable))
  const [subjects, setSubjects] = React.useState<string[]>([])
  const [questionTotal, setQuestionTotal] = React.useState<number | null>(null)
  const [history, setHistory] = React.useState<Quiz[]>([])
  const [historyLoading, setHistoryLoading] = React.useState(true)
  const [historyError, setHistoryError] = React.useState<string | null>(null)
  const [creating, setCreating] = React.useState(false)
  const [createError, setCreateError] = React.useState<string | null>(null)
  const [openingId, setOpeningId] = React.useState<string | null>(null)
  const [intentLoading, setIntentLoading] = React.useState<boolean>(() => Boolean(intent.quizId))

  React.useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const loadHistory = React.useCallback(async (sid: string) => {
    const seq = ++historyReqRef.current
    if (mountedRef.current) {
      setHistoryLoading(true)
      setHistoryError(null)
    }
    try {
      const list = await api.listQuizzes(sid)
      if (seq === historyReqRef.current && spaceIdRef.current === sid && mountedRef.current) setHistory(list)
    } catch (error) {
      if (seq === historyReqRef.current && spaceIdRef.current === sid && mountedRef.current) {
        setHistoryError(errorMessage(error, '历史测验加载失败，请重试。'))
      }
    } finally {
      if (seq === historyReqRef.current && spaceIdRef.current === sid && mountedRef.current) setHistoryLoading(false)
    }
  }, [])

  const upsertHistory = React.useCallback((entry: Quiz) => {
    setHistory(previous => {
      const rest = previous.filter(item => item.id !== entry.id)
      return [entry, ...rest].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    })
  }, [])

  React.useEffect(() => {
    createSeqRef.current += 1
    openSeqRef.current += 1
    creatingRef.current = false
    setQuiz(null)
    setStage('setup')
    setOpeningId(null)
    setCreating(false)
    setCreateError(null)
    setIntentLoading(false)
    setForm(makeDefaultForm(space, settings, aiAvailable))
    setSubjects([])
    setQuestionTotal(null)
    setHistory([])
    setHistoryError(null)
    setHistoryLoading(true)
  }, [spaceId])

  React.useEffect(() => {
    let cancelled = false
    const sid = spaceId
    const requestedQuizId = intent.quizId
    const prefill = intent.quizPrefill
    if (requestedQuizId || prefill) navigate('quiz', {})
    if (prefill) setForm(previous => applyPrefill(previous, prefill, aiAvailable, settings.autoVariants !== false))
    void loadHistory(sid)
    api.listQuestions(sid, { limit: 300 }).then(result => {
      if (cancelled || spaceIdRef.current !== sid || !mountedRef.current) return
      setQuestionTotal(Number.isFinite(result.total) ? result.total : result.items.length)
      setSubjects(mergeSubjects(result.items.map(item => item.subject)))
    }).catch(() => {
      if (cancelled || spaceIdRef.current !== sid || !mountedRef.current) return
      setSubjects(previous => previous)
    })
    if (requestedQuizId) {
      const seq = ++intentSeqRef.current
      setIntentLoading(true)
      api.getQuiz(sid, requestedQuizId).then(result => {
        if (cancelled || seq !== intentSeqRef.current || spaceIdRef.current !== sid || !mountedRef.current) return
        setQuiz(result)
        setStage(result.status === 'active' ? 'taking' : 'review')
        setCreateError(null)
      }).catch(error => {
        if (cancelled || seq !== intentSeqRef.current || spaceIdRef.current !== sid || !mountedRef.current) return
        setQuiz(null)
        setStage('setup')
        toast(`无法打开测验：${errorMessage(error, '请稍后重试。')}`, 'error')
      }).finally(() => {
        if (!cancelled && seq === intentSeqRef.current && spaceIdRef.current === sid && mountedRef.current) setIntentLoading(false)
      })
    } else {
      setIntentLoading(false)
    }
    return () => { cancelled = true }
    // Intentionally keyed by space and refresh; intent is consumed once per entry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spaceId, refreshKey])

  const reloadHistory = React.useCallback(() => { void loadHistory(spaceId) }, [loadHistory, spaceId])

  const startQuiz = React.useCallback(async (config: QuizConfig) => {
    if (creatingRef.current) return
    const seq = ++createSeqRef.current
    const sid = spaceId
    creatingRef.current = true
    setCreating(true)
    setCreateError(null)
    try {
      const result = await api.createQuiz(sid, config)
      if (seq !== createSeqRef.current || spaceIdRef.current !== sid || !mountedRef.current) return
      upsertHistory(result)
      setQuiz(result)
      setStage(result.status === 'active' ? 'taking' : 'review')
    } catch (error) {
      if (seq !== createSeqRef.current || spaceIdRef.current !== sid || !mountedRef.current) return
      setCreateError(errorMessage(error, '组卷失败，请重试。'))
    } finally {
      if (seq === createSeqRef.current) {
        creatingRef.current = false
        if (mountedRef.current) setCreating(false)
      }
    }
  }, [spaceId, upsertHistory])

  const openQuiz = React.useCallback(async (id: string) => {
    const seq = ++openSeqRef.current
    const sid = spaceId
    setOpeningId(id)
    try {
      const result = await api.getQuiz(sid, id)
      if (seq !== openSeqRef.current || spaceIdRef.current !== sid || !mountedRef.current) return
      setQuiz(result)
      setStage(result.status === 'active' ? 'taking' : 'review')
      setCreateError(null)
    } catch (error) {
      if (seq !== openSeqRef.current || spaceIdRef.current !== sid || !mountedRef.current) return
      toast(`无法打开测验：${errorMessage(error, '请稍后重试。')}`, 'error')
    } finally {
      if (seq === openSeqRef.current && spaceIdRef.current === sid && mountedRef.current) setOpeningId(null)
    }
  }, [spaceId, toast])

  const handleSubmitted = React.useCallback((result: Quiz) => {
    upsertHistory(result)
    setQuiz(result)
    setStage(result.status === 'active' ? 'taking' : 'review')
    const pending = result.report?.pendingCount ?? 0
    const unanswered = result.report?.unansweredCount
      ?? (result.results ?? []).filter(item => item.gradedBy === 'unanswered').length
    if (pending > 0) {
      toast(
        aiAvailable
          ? `已交卷，有 ${pending} 题待批改，可继续 AI 批改。`
          : `已交卷，有 ${pending} 题待批改；AI 当前不可用，恢复后可继续 AI 批改。`,
        'info',
      )
    }
    else if (unanswered > 0) toast(`已交卷，${unanswered} 题未作答，成绩已生成。`, 'success')
    else toast('已交卷，成绩已生成。', 'success')
  }, [aiAvailable, toast, upsertHistory])

  const handleUpdated = React.useCallback((result: Quiz) => {
    upsertHistory(result)
    setQuiz(result)
  }, [upsertHistory])

  const resetToSetup = React.useCallback((subjectOverride?: string) => {
    openSeqRef.current += 1
    createSeqRef.current += 1
    creatingRef.current = false
    setQuiz(null)
    setStage('setup')
    setCreating(false)
    setOpeningId(null)
    setIntentLoading(false)
    setCreateError(null)
    navigate('quiz', {})
    setForm(() => ({
      ...makeDefaultForm(space, settings, aiAvailable),
      subject: subjectOverride !== undefined ? subjectOverride.trim() : '',
    }))
    if (subjectOverride) setSubjects(previous => mergeSubjects(previous, [subjectOverride]))
    void loadHistory(spaceId)
  }, [aiAvailable, loadHistory, navigate, settings, space, spaceId])

  const exitToSetup = React.useCallback(() => {
    openSeqRef.current += 1
    setQuiz(null)
    setStage('setup')
    setCreateError(null)
    navigate('quiz', {})
    void loadHistory(spaceId)
  }, [loadHistory, navigate, spaceId])

  const restartWithSubject = React.useCallback((subject?: string) => resetToSetup(subject ?? ''), [resetToSetup])
  const goHome = React.useCallback(() => resetToSetup(), [resetToSetup])

  const activeQuiz = React.useMemo(() => {
    return [...history].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).find(item => item.status === 'active') ?? null
  }, [history])

  const currentQuiz = quiz && quiz.spaceId === spaceId ? quiz : null

  let content: React.ReactNode
  if (intentLoading && !currentQuiz) {
    content = <QuizLoadingView />
  } else if (stage === 'taking' && currentQuiz) {
    content = (
      <TakingView
        key={`${spaceId}:${currentQuiz.id}`}
        quiz={currentQuiz}
        spaceId={spaceId}
        reducedMotion={reducedMotion}
        onSubmitted={handleSubmitted}
        onExit={exitToSetup}
      />
    )
  } else if (stage === 'review' && currentQuiz) {
    content = (
      <ReviewView
        key={`${spaceId}:${currentQuiz.id}`}
        quiz={currentQuiz}
        spaceId={spaceId}
        aiAvailable={aiAvailable}
        onUpdate={handleUpdated}
        onRestart={restartWithSubject}
        onHome={goHome}
      />
    )
  } else {
    content = (
      <SetupView
        space={space}
        aiAvailable={aiAvailable}
        autoVariants={settings.autoVariants !== false}
        subjects={subjects}
        questionTotal={questionTotal}
        history={history}
        historyLoading={historyLoading}
        historyError={historyError}
        form={form}
        setForm={setForm}
        creating={creating}
        createError={createError}
        activeQuiz={activeQuiz}
        openingId={openingId}
        onReloadHistory={reloadHistory}
        onStart={startQuiz}
        onOpenQuiz={openQuiz}
      />
    )
  }

  return (
    <>
      <style>{quizCss}</style>
      {content}
    </>
  )
}

function QuizLoadingView() {
  return (
    <div className="dsl-page dsl-quiz-page">
      <div className="dsl-quiz-loading-card" role="status" aria-live="polite">
        <span className="dsl-quiz-spinner" aria-hidden="true" />
        <div>
          <strong>正在打开测验…</strong>
          <p>读取题目与作答进度。</p>
        </div>
      </div>
    </div>
  )
}

interface SetupViewProps {
  space: Space
  aiAvailable: boolean
  autoVariants: boolean
  subjects: string[]
  questionTotal: number | null
  history: Quiz[]
  historyLoading: boolean
  historyError: string | null
  form: SetupForm
  setForm: React.Dispatch<React.SetStateAction<SetupForm>>
  creating: boolean
  createError: string | null
  activeQuiz: Quiz | null
  openingId: string | null
  onReloadHistory: () => void
  onStart: (config: QuizConfig) => void
  onOpenQuiz: (id: string) => void
}

function SetupView({
  space, aiAvailable, autoVariants, subjects, questionTotal, history, historyLoading, historyError, form, setForm,
  creating, createError, activeQuiz, openingId, onReloadHistory, onStart, onOpenQuiz,
}: SetupViewProps) {
  const { navigate, reducedMotion } = useDsl()
  const rootRef = React.useRef<HTMLDivElement>(null)
  const errorRef = React.useRef<HTMLDivElement>(null)
  const parsedTypes = readTypeCounts(form.typeCounts)
  const byTypeMode = form.countMode === 'byType'
  const countOnly = parseCount(form.totalCount)
  const count = byTypeMode ? (parsedTypes.error ? null : parsedTypes.total) : countOnly
  const hasSubjectiveInBasic = byTypeMode && form.mode === 'basic' && QUIZ_TYPE_META.some(meta => !meta.objective && (parsedTypes.counts[meta.type] ?? 0) > 0)
  const countError = byTypeMode
    ? (parsedTypes.error ?? (hasSubjectiveInBasic ? '基础做题只支持单选、多选、判断、填空、数值；请把简答/计算/论述设为 0，或切换到智能做题。' : null))
    : (countOnly === null ? '请输入 1–60 的整数总题数。' : null)
  const countHint = byTypeMode
    ? `每个题型 0–${MAX_PER_TYPE} 题，合计 1–${MAX_TOTAL_COUNT} 题；在下方逐类选择题型数量。`
    : `总题数 1–${MAX_TOTAL_COUNT} 题；系统会按当前科目、来源、难度与模式从题库智能抽取，不限定题型。`
  const minutes = parseMinutes(form.timeText)
  const valid = count !== null && minutes !== null && !countError
  const subjectOptions = React.useMemo(
    () => mergeSubjects(subjects, form.subject ? [form.subject] : []),
    [subjects, form.subject],
  )
  const activeLimited = Boolean(activeQuiz && activeQuiz.config.timeLimitSec > 0)
  const now = useNow(activeLimited, 1000)
  const activeDeadline = activeQuiz ? Date.parse(activeQuiz.deadlineAt) : NaN
  const activeRemaining = activeLimited && Number.isFinite(activeDeadline) ? Math.max(0, activeDeadline - now) : null
  const activeAnswered = activeQuiz ? Object.values(activeQuiz.answers ?? {}).filter(hasAnswer).length : 0
  const activeOriginMeta = activeQuiz ? quizOriginMeta(activeQuiz.config.questionOrigin) : null
  const effectiveIncludeVariants = resolveIncludeAiVariants(form.questionOrigin, aiAvailable, autoVariants, form.includeAiVariants)
  const variantsHint = includeVariantsHint(form.questionOrigin, aiAvailable, autoVariants)
  const originMeta = quizOriginMeta(form.questionOrigin)
  const recent = React.useMemo(
    () => [...history].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, 8),
    [history],
  )

  React.useEffect(() => {
    scrollPageTop(rootRef.current)
  }, [])

  React.useEffect(() => {
    if (!createError) return
    const target = errorRef.current
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'center', behavior: reducedMotion ? 'auto' : 'smooth' })
    }
  }, [createError, reducedMotion])

  function update<K extends keyof SetupForm>(key: K, value: SetupForm[K]): void {
    setForm(previous => ({ ...previous, [key]: value }))
  }

  function setMode(mode: QuizMode): void {
    setForm(previous => {
      const typeCounts = { ...previous.typeCounts }
      if (mode === 'basic') for (const meta of QUIZ_TYPE_META) if (!meta.objective) typeCounts[meta.type] = ''
      return { ...previous, mode, typeCounts }
    })
  }

  function setQuestionOrigin(origin: QuestionOrigin): void {
    setForm(previous => ({
      ...previous,
      questionOrigin: origin,
      includeAiVariants: origin === 'original' ? false : previous.includeAiVariants,
    }))
  }

  function handleStart(): void {
    if (!valid || creating) return
    const submittedTypeCounts = byTypeMode
      ? (form.mode === 'basic'
        ? Object.fromEntries(Object.entries(parsedTypes.counts).filter(([type]) => OBJECTIVE_TYPES.includes(type as QuestionType))) as Partial<Record<QuestionType, number>>
        : parsedTypes.counts)
      : undefined
    const config: QuizConfig & { label?: string } = {
      subject: form.subject.trim() || undefined,
      count: count!,
      ...(submittedTypeCounts ? { typeCounts: submittedTypeCounts } : {}),
      timeLimitSec: minutes! * 60,
      mode: form.mode,
      wrongFirst: form.wrongFirst,
      includeAiVariants: form.mode === 'smart' || form.questionOrigin === 'original' ? effectiveIncludeVariants : undefined,
      questionOrigin: form.questionOrigin,
      difficulty: form.difficulty,
      ...(form.knowledgeNodeIds.length > 0 ? { knowledgeNodeIds: [...form.knowledgeNodeIds] } : {}),
      ...(form.tag ? { tag: form.tag } : {}),
      ...(form.label ? { label: form.label } : {}),
    }
    onStart(config)
  }

  const timeError = minutes === null ? (form.timeText.trim() ? `限时需为 0–${MAX_TIME_MIN} 的整数分钟。` : '请输入限时分钟数，0 表示不限时。') : null
  const summarySubject = form.subject.trim() || ALL_SUBJECTS_LABEL
  const summaryTime = minutes === null ? '待确认' : minutes === 0 ? '不限时' : `${minutes} 分钟`
  const summaryCount = count === null ? '—' : `${count} 题`
  const difficultyText = DIFFICULTY_OPTIONS.find(item => item.value === form.difficulty)?.label ?? '难度混合'
  const summaryDescription = form.mode === 'basic'
    ? '代码自动判分，只出题库中可自动判分的客观题，不调用 AI。交卷后立即得到分数与逐题解析。'
    : form.questionOrigin === 'original'
      ? (aiAvailable
        ? '仅从原题中组卷，不生成 AI 变式；主观题与图片作答可在交卷后由 AI 批改。'
        : '仅从原题中组卷，不生成 AI 变式；AI 当前不可用，主观题会先保留为待批改。')
      : !autoVariants
        ? '设置中已关闭自动生成变式：仅从题库组卷，不额外补题。'
        : aiAvailable
          ? '题库为主，必要时由 AI 补齐同错题变式；主观题与图片作答可在交卷后由 AI 批改。'
          : 'AI 当前不可用：仍可创建，但只从题库组卷，不生成变式；主观题会先保留为待批改。'
  const includeVariantsBlocked = !aiAvailable || !autoVariants || form.questionOrigin === 'original'

  return (
    <div ref={rootRef} className="dsl-page dsl-quiz-page">
      <PageHeader
        eyebrow="DS Learn · 练习"
        title="测验"
        description="选好范围和节奏，开始一场专注的练习。答完可以看逐题解析与知识点表现。"
      />

      {createError && (
        <div ref={errorRef} className="dsl-quiz-create-error">
          <InlineNotice
            tone="error"
            icon="alert"
            action={<Button variant="secondary" size="sm" icon="bank" onClick={() => navigate('bank')}>补充题库</Button>}
          >
            <div className="dsl-quiz-notice-copy">
              <strong>组卷没有成功</strong>
              <p>{createError}</p>
            </div>
          </InlineNotice>
        </div>
      )}

      {activeQuiz && (
        <Card className="dsl-quiz-continue-card" tone="mist">
          <div className="dsl-quiz-continue-main">
            <div className="dsl-quiz-continue-eyebrow">
              <span className="dsl-quiz-eyebrow">继续上次测验</span>
              <Badge tone={activeQuiz.mode === 'smart' ? 'ai' : 'neutral'}>{modeLabel(activeQuiz.mode)}</Badge>
              {activeOriginMeta && <Badge tone={activeOriginMeta.tone}>{activeOriginMeta.label}</Badge>}
            </div>
            <h2 className="dsl-quiz-continue-title">{activeQuiz.title || '未命名测验'}</h2>
            <p className="dsl-quiz-continue-desc">
              {activeQuiz.config.subject || ALL_SUBJECTS_LABEL} · 已答 {activeAnswered} / {activeQuiz.questionCount || '—'} 题
              {activeQuiz.config.timeLimitSec > 0 ? ` · 限时 ${Math.round(activeQuiz.config.timeLimitSec / 60)} 分钟` : ' · 不限时'}
            </p>
          </div>
          <div className="dsl-quiz-continue-side">
            <div className={cx('dsl-quiz-continue-time', activeLimited && activeRemaining !== null && activeRemaining <= 60000 && 'is-warning')}>
              <Icon name="clock" size={16} />
              <span>
                {activeLimited
                  ? activeRemaining === 0 ? '已到时间，点击后查看结算' : `剩余 ${formatClock(activeRemaining ?? 0)}`
                  : '不限时'}
              </span>
            </div>
            <Button
              variant="primary"
              icon="play"
              loading={openingId === activeQuiz.id}
              disabled={openingId !== null && openingId !== activeQuiz.id}
              onClick={() => onOpenQuiz(activeQuiz.id)}
            >
              继续作答
            </Button>
          </div>
        </Card>
      )}

      {questionTotal === 0 && (
        <div className="dsl-quiz-bank-hint">
          <InlineNotice
            tone="info"
            icon="book"
            action={<Button variant="secondary" size="sm" icon="bank" onClick={() => navigate('bank')}>去题库</Button>}
          >
            当前学习区还没有题目。先到题库添加或导入题目，再回来组卷。
          </InlineNotice>
        </div>
      )}

      <div className="dsl-quiz-setup-grid">
        <Card className="dsl-quiz-setup-card">
          <SectionHeader
            icon="quiz"
            title="配置本次测验"
            description="按自己的节奏选范围和题量，题目会在开始后呈现。"
          />
          <div className="dsl-quiz-form">
            <div className="dsl-quiz-form-row">
              <Field label="题目主题" htmlFor="dsl-quiz-subject" hint="选项来自当前题目里标注的主题（学习区本身已经是一个科目）。">
                <select
                  id="dsl-quiz-subject"
                  className="dsl-input dsl-select dsl-quiz-select"
                  value={form.subject}
                  onChange={event => update('subject', event.target.value)}
                  disabled={creating}
                >
                  <option value="">{ALL_SUBJECTS_LABEL}</option>
                  {subjectOptions.map(subject => <option key={subject} value={subject}>{subject}</option>)}
                </select>
              </Field>
              <Field label="题目难度" htmlFor="dsl-quiz-difficulty" hint="按难度筛选，混合会包含各档题。">
                <select
                  id="dsl-quiz-difficulty"
                  className="dsl-input dsl-select dsl-quiz-select"
                  value={form.difficulty}
                  onChange={event => update('difficulty', event.target.value as Difficulty)}
                  disabled={creating}
                >
                  {DIFFICULTY_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              </Field>
            </div>

            <Field label="题目来源" hint="来源筛选只决定本次抽题范围，不会改变题目原有的来源身份。">
              <div className="dsl-quiz-origin-grid" role="radiogroup" aria-label="题目来源">
                {(Object.keys(QUESTION_ORIGIN_META) as QuestionOrigin[]).map(value => {
                  const meta = QUESTION_ORIGIN_META[value]
                  const selected = form.questionOrigin === value
                  return (
                    <button
                      key={value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={cx('dsl-quiz-origin-option', selected && 'is-selected')}
                      onClick={() => setQuestionOrigin(value)}
                      disabled={creating}
                    >
                      <span className="dsl-quiz-origin-top">
                        <span className="dsl-quiz-origin-label">{meta.label}</span>
                        {value === 'mixed' && <span className="dsl-quiz-origin-default">默认</span>}
                      </span>
                      <span className="dsl-quiz-origin-desc">{meta.description}</span>
                    </button>
                  )
                })}
              </div>
              {form.questionOrigin === 'original' && (
                <p className="dsl-quiz-origin-note">仅原题不会生成 AI 补题；不会混入 AI 相似题或变式。</p>
              )}
            </Field>

            {form.knowledgeNodeIds.length > 0 && (
              <InlineNotice
                tone="info"
                icon="graph"
                action={(
                  <Button variant="ghost" size="sm" icon="close" disabled={creating} onClick={() => update('knowledgeNodeIds', [])}>
                    清除知识点范围（改为不限知识点）
                  </Button>
                )}
              >
                已限定为所选知识点范围（{form.knowledgeNodeIds.length} 个知识点），该范围会随测验提交。
              </InlineNotice>
            )}

            <Field
              label="题量"
              htmlFor={form.countMode === 'any' ? 'dsl-quiz-total-count' : undefined}
              hint={countHint}
              error={countError}
              className="dsl-quiz-type-field"
            >
              <div className="dsl-quiz-count-mode" role="radiogroup" aria-label="题量分配方式">
                {([
                  { value: 'any' as CountMode, label: '按总题数', detail: '系统按题库现有题型智能抽取' },
                  { value: 'byType' as CountMode, label: '按题型分配', detail: '逐类填写 0–20 道' },
                ]).map(option => {
                  const selected = form.countMode === option.value
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={cx('dsl-quiz-count-mode-btn', selected && 'is-selected')}
                      onClick={() => update('countMode', option.value)}
                      disabled={creating}
                    >
                      <strong>{option.label}</strong>
                      <small>{option.detail}</small>
                    </button>
                  )
                })}
              </div>
              {form.countMode === 'any' ? (
                <div className="dsl-quiz-total-count">
                  <input
                    id="dsl-quiz-total-count"
                    className="dsl-input dsl-quiz-answer-input dsl-quiz-total-input"
                    type="number"
                    min={1}
                    max={MAX_TOTAL_COUNT}
                    step={1}
                    inputMode="numeric"
                    value={form.totalCount}
                    onChange={event => update('totalCount', event.target.value)}
                    disabled={creating}
                    aria-invalid={countError ? true : undefined}
                  />
                  <span className="dsl-quiz-total-unit">题</span>
                  <span className="dsl-quiz-total-hint">不限定题型；只从当前条件下存在的题目中抽取</span>
                </div>
              ) : (
                <>
                  <div className="dsl-quiz-type-grid" role="group" aria-label="按题型选择题量">
                    {QUIZ_TYPE_META.map(meta => {
                      const locked = form.mode === 'basic' && !meta.objective
                      return (
                        <label key={meta.type} className={cx('dsl-quiz-type-cell', (creating || locked) && 'is-disabled', locked && 'is-locked')} title={locked ? '主观题需要切换到智能做题' : meta.hint}>
                          <span className="dsl-quiz-type-copy">
                            <span className="dsl-quiz-type-name">{meta.label}</span>
                            <small>{meta.hint}{locked ? ' · 仅智能' : ''}</small>
                          </span>
                          <input
                            className="dsl-input dsl-quiz-type-input"
                            type="number"
                            min={0}
                            max={MAX_PER_TYPE}
                            step={1}
                            inputMode="numeric"
                            value={form.typeCounts[meta.type]}
                            placeholder="0"
                            aria-label={`${meta.label}数量`}
                            disabled={creating || locked}
                            onChange={event => setForm(prev => ({ ...prev, typeCounts: { ...prev.typeCounts, [meta.type]: event.target.value } }))}
                          />
                        </label>
                      )
                    })}
                  </div>
                  <div className="dsl-quiz-type-total">合计 <strong>{count ?? 0}</strong> 题{form.mode === 'basic' ? ' · 基础模式只支持客观题' : ' · 智能模式可用主观题'}</div>
                </>
              )}
            </Field>
            <div className="dsl-quiz-form-row">
              <Field label="限时" htmlFor="dsl-quiz-time" hint="0 表示不限时；到时系统会自动交卷。" error={timeError}>
                <div className="dsl-quiz-time-wrap">
                  <input
                    id="dsl-quiz-time"
                    className={cx('dsl-input dsl-quiz-answer-input dsl-quiz-time-input', timeError && 'has-error')}
                    type="number"
                    min={0}
                    max={MAX_TIME_MIN}
                    step={1}
                    inputMode="numeric"
                    value={form.timeText}
                    onChange={event => update('timeText', event.target.value)}
                    disabled={creating}
                    aria-invalid={timeError ? true : undefined}
                  />
                  <span className="dsl-quiz-time-unit">分钟</span>
                </div>
                <div className="dsl-quiz-quick-row" role="group" aria-label="限时快捷选项">
                  {TIME_PRESETS.map(preset => {
                    const selected = minutes === preset.value
                    return (
                      <button
                        key={preset.value}
                        type="button"
                        className={cx('dsl-quiz-quick-btn', selected && 'is-active')}
                        aria-pressed={selected}
                        onClick={() => update('timeText', String(preset.value))}
                        disabled={creating}
                      >
                        {preset.label}
                      </button>
                    )
                  })}
                </div>
              </Field>
            </div>

            <div className="dsl-quiz-field-block">
              <div className="dsl-quiz-field-label">作答模式</div>
              <div className="dsl-quiz-mode-grid" role="radiogroup" aria-label="作答模式">
                <button
                  type="button"
                  role="radio"
                  aria-checked={form.mode === 'basic'}
                  className={cx('dsl-quiz-mode-card', form.mode === 'basic' && 'is-selected')}
                  onClick={() => setMode('basic')}
                  disabled={creating}
                >
                  <span className="dsl-quiz-mode-top">
                    <span className="dsl-quiz-mode-icon" aria-hidden="true"><Icon name="check" size={17} /></span>
                    <span className="dsl-quiz-mode-title">基础做题</span>
                    <span className="dsl-quiz-mode-check" aria-hidden="true">{form.mode === 'basic' ? <Icon name="check" size={13} strokeWidth={3} /> : null}</span>
                  </span>
                  <span className="dsl-quiz-mode-desc">代码自动判分，只出题库中可自动判分的客观题，不调用 AI。</span>
                  <span className="dsl-quiz-mode-note">即时出分 · 适合快速自测</span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={form.mode === 'smart'}
                  className={cx('dsl-quiz-mode-card', form.mode === 'smart' && 'is-selected')}
                  onClick={() => setMode('smart')}
                  disabled={creating}
                >
                  <span className="dsl-quiz-mode-top">
                    <span className="dsl-quiz-mode-icon dsl-quiz-mode-icon--ai" aria-hidden="true"><Icon name="sparkles" size={17} /></span>
                    <span className="dsl-quiz-mode-title">智能做题</span>
                    <span className="dsl-quiz-mode-check" aria-hidden="true">{form.mode === 'smart' ? <Icon name="check" size={13} strokeWidth={3} /> : null}</span>
                  </span>
                  <span className="dsl-quiz-mode-desc">题库为主，必要时补充同错题 AI 变式；主观题与图片作答由 AI 批改。</span>
                  <span className="dsl-quiz-mode-note">{aiAvailable ? 'AI 可用 · 支持主观题批改' : 'AI 暂不可用 · 仅题库'}</span>
                </button>
              </div>
            </div>

            {form.mode === 'smart' && !aiAvailable && (
              <InlineNotice
                tone="warn"
                icon="alert"
                action={<Button variant="ghost" size="sm" onClick={() => setMode('basic')}>改用基础做题</Button>}
              >
                AI 当前不可用。仍可创建智能测验，但只会从题库抽题，不会生成变式；主观题会先标记为待批改，恢复 AI 服务后可继续 AI 批改。
              </InlineNotice>
            )}

            <div className="dsl-quiz-optional-block">
              <div className="dsl-quiz-optional-title">附加选项</div>
              <div className="dsl-quiz-check-list">
                <label className={cx('dsl-quiz-check-row', form.wrongFirst && 'is-checked')}>
                  <input
                    className="dsl-sr dsl-quiz-check-input"
                    type="checkbox"
                    checked={form.wrongFirst}
                    onChange={event => update('wrongFirst', event.target.checked)}
                    disabled={creating}
                  />
                  <span className="dsl-quiz-checkbox-ui" aria-hidden="true">{form.wrongFirst ? <Icon name="check" size={12} strokeWidth={3} /> : null}</span>
                  <span className="dsl-quiz-check-copy"><strong>错题优先</strong><small>优先抽取还没攻克的错题。</small></span>
                </label>
                {form.mode === 'smart' && (
                  <label className={cx('dsl-quiz-check-row', effectiveIncludeVariants && 'is-checked', includeVariantsBlocked && 'is-disabled')} title={variantsHint}>
                    <input
                      className="dsl-sr dsl-quiz-check-input"
                      type="checkbox"
                      checked={effectiveIncludeVariants}
                      onChange={event => update('includeAiVariants', event.target.checked)}
                      disabled={includeVariantsBlocked || creating}
                    />
                    <span className="dsl-quiz-checkbox-ui" aria-hidden="true">{effectiveIncludeVariants ? <Icon name="check" size={12} strokeWidth={3} /> : null}</span>
                    <span className="dsl-quiz-check-copy">
                      <strong>允许 AI 生成变式</strong>
                      <small>{variantsHint}</small>
                    </span>
                  </label>
                )}
              </div>
            </div>
          </div>
        </Card>

        <aside className="dsl-quiz-setup-aside">
          <Card className="dsl-quiz-summary-card">
            <div className="dsl-quiz-summary-head">
              <span className="dsl-quiz-eyebrow">本次测验</span>
              <h2 className="dsl-quiz-summary-space">{space.name}</h2>
              <p className="dsl-quiz-summary-subject">范围：{summarySubject}</p>
            </div>
            <div className="dsl-quiz-summary-rows">
              <div className="dsl-quiz-summary-row"><span>题量</span><strong>{summaryCount}</strong></div>
              <div className="dsl-quiz-summary-row"><span>来源</span><strong>{originMeta.label}</strong></div>
              {form.knowledgeNodeIds.length > 0 && (
                <div className="dsl-quiz-summary-row"><span>知识点范围</span><strong>{form.knowledgeNodeIds.length} 个节点（已限定）</strong></div>
              )}
              <div className="dsl-quiz-summary-row"><span>限时</span><strong>{summaryTime}</strong></div>
              <div className="dsl-quiz-summary-row"><span>模式</span><strong>{modeCardLabel(form.mode)}</strong></div>
              <div className="dsl-quiz-summary-row"><span>难度</span><strong>{difficultyText}</strong></div>
            </div>
            <p className={cx('dsl-quiz-summary-desc', form.mode === 'smart' && !aiAvailable && 'is-warning')}>{summaryDescription}</p>
            <Button
              className="dsl-quiz-start-btn"
              variant={activeQuiz ? 'secondary' : 'primary'}
              size="lg"
              icon="play"
              loading={creating}
              disabled={!valid || creating}
              onClick={handleStart}
            >
              {creating ? '正在组卷…' : '开始测验'}
            </Button>
            <p className="dsl-quiz-summary-foot">答错会自动收进错题库，答完后可查看逐题解析与知识点表现。</p>
          </Card>
        </aside>
      </div>

      <section className="dsl-quiz-history" aria-label="最近测验">
        <SectionHeader
          icon="clock"
          title="最近测验"
          description="最近 8 次作答；未完成的测验可以随时继续。"
          action={
            <IconButton
              icon="refresh"
              label="刷新测验记录"
              variant="ghost"
              size="sm"
              loading={historyLoading}
              onClick={onReloadHistory}
            />
          }
        />
        <Card className="dsl-quiz-history-card">
          {historyError && (
            <div className="dsl-quiz-history-error">
              <InlineNotice
                tone="error"
                icon="alert"
                action={<Button variant="secondary" size="sm" onClick={onReloadHistory}>重试</Button>}
              >
                历史测验加载失败：{historyError}
              </InlineNotice>
            </div>
          )}
          {historyLoading && history.length === 0 ? (
            <div className="dsl-quiz-history-skeleton" aria-hidden="true">
              {[0, 1, 2].map(index => (
                <div key={index} className="dsl-quiz-history-skeleton-row">
                  <span className="dsl-quiz-skeleton-line dsl-quiz-skeleton-line--title" />
                  <span className="dsl-quiz-skeleton-line dsl-quiz-skeleton-line--meta" />
                </div>
              ))}
            </div>
          ) : recent.length === 0 ? (
            !historyError ? (
              <div className="dsl-quiz-empty">
                <span className="dsl-quiz-empty-icon" aria-hidden="true"><Icon name="quiz" size={22} /></span>
                <div>
                  <strong>还没有测验记录</strong>
                  <p>选好科目和题量，完成第一组后，报告会出现在这里。</p>
                </div>
              </div>
            ) : null
          ) : (
            <div className="dsl-quiz-history-list">
              {recent.map(item => {
                const canOpen = item.status === 'active' || item.status === 'submitted' || item.status === 'graded' || item.status === 'analyzed'
                const actionLabel = item.status === 'active' ? '继续作答' : item.status === 'submitted' ? '查看批改' : '查看报告'
                const originMeta = quizOriginMeta(item.config.questionOrigin)
                const dateText = item.submittedAt ? `${formatDateTime(item.submittedAt)} 完成` : `创建于 ${formatDateTime(item.createdAt)}`
                const outcome = item.status === 'active'
                  ? `已答 ${Object.values(item.answers ?? {}).filter(hasAnswer).length} / ${item.questionCount || '—'} 题`
                  : item.status === 'submitted'
                    ? '待批改'
                    : item.status === 'graded' || item.status === 'analyzed'
                      ? `${formatScore(item.score)} / ${item.total ?? item.questionCount} 分`
                      : '—'
                return (
                  <div key={item.id} className={cx('dsl-quiz-history-row', item.status === 'active' && 'is-active')}>
                    <button
                      type="button"
                      className="dsl-quiz-history-main"
                      disabled={!canOpen || openingId !== null}
                      onClick={() => { if (canOpen) onOpenQuiz(item.id) }}
                    >
                      <span className="dsl-quiz-history-title">{item.title || '未命名测验'}</span>
                      <span className="dsl-quiz-history-meta">
                        <span className="dsl-quiz-history-date">{dateText}</span>
                        <Badge tone={item.mode === 'smart' ? 'ai' : 'neutral'} icon={item.mode === 'smart' ? 'sparkles' : undefined}>{modeLabel(item.mode)}</Badge>
                        <Badge tone={originMeta.tone}>{originMeta.label}</Badge>
                        <Badge tone={statusTone(item.status)}>{STATUS_LABEL[item.status] ?? item.status}</Badge>
                      </span>
                    </button>
                    <div className="dsl-quiz-history-side">
                      <span className={cx('dsl-quiz-history-score', item.status === 'active' && 'is-muted')}>{outcome}</span>
                      {canOpen && (
                        <Button
                          variant={item.status === 'active' ? 'soft' : 'secondary'}
                          size="sm"
                          icon={item.status === 'active' ? 'play' : 'report'}
                          loading={openingId === item.id}
                          disabled={openingId !== null && openingId !== item.id}
                          onClick={() => onOpenQuiz(item.id)}
                        >
                          {actionLabel}
                        </Button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </Card>
      </section>
    </div>
  )
}

interface TakingViewProps {
  quiz: Quiz
  spaceId: string
  reducedMotion: boolean
  onSubmitted: (quiz: Quiz) => void
  onExit: () => void
}

function TakingView({ quiz, spaceId, reducedMotion, onSubmitted, onExit }: TakingViewProps) {
  const { toast } = useDsl()
  const rootRef = React.useRef<HTMLDivElement>(null)
  const cardRef = React.useRef<HTMLDivElement>(null)
  const fileInputRef = React.useRef<HTMLInputElement>(null)
  const mobileSheetRef = React.useRef<HTMLDivElement>(null)
  const stemId = React.useId()
  const questions = React.useMemo(() => quiz.questions ?? [], [quiz.questions])
  const initialAnswers = React.useMemo(() => cloneAnswers(quiz.answers), [quiz.answers])
  const initialDraftMeta = React.useMemo(
    () => mergeQuizDraftMeta(undefined, normalizeQuizDraftMeta(quiz.draftMeta)),
    [quiz.draftMeta],
  )
  const firstUnanswered = questions.findIndex(item => !hasAnswer(initialAnswers[item.id]))

  const [answers, setAnswers] = React.useState<Record<string, AttemptAnswer>>(initialAnswers)
  const answersRef = React.useRef(answers)
  const [confidenceRecord, setConfidenceRecord] = React.useState<Record<string, Confidence>>(initialDraftMeta.confidence ?? {})
  const confidenceRef = React.useRef(confidenceRecord)
  const hintsUsedRef = React.useRef<Record<string, number>>(initialDraftMeta.hintsUsed ?? {})
  const durationRef = React.useRef<Record<string, number>>(initialDraftMeta.durationMs ?? {})
  const [currentIndex, setCurrentIndex] = React.useState(firstUnanswered >= 0 ? firstUnanswered : 0)
  const [flagged, setFlagged] = React.useState<Record<string, boolean>>({})
  const [mobileSheetOpen, setMobileSheetOpen] = React.useState(true)
  const [now, setNow] = React.useState(() => Date.now())
  const [fileNames, setFileNames] = React.useState<Record<string, string>>({})
  const [uploadingByQ, setUploadingByQ] = React.useState<Record<string, boolean>>({})
  const uploadingRef = React.useRef<Record<string, boolean>>({})
  const uploadTasksRef = React.useRef<Set<Promise<void>>>(new Set())

  const [submitting, setSubmitting] = React.useState(false)
  const submittingRef = React.useRef(false)
  const submitPreparingRef = React.useRef(false)
  const submittedRef = React.useRef(false)
  const [submitError, setSubmitError] = React.useState<string | null>(null)
  const [confirmOpen, setConfirmOpen] = React.useState(false)
  const [exitOpen, setExitOpen] = React.useState(false)
  const [leaving, setLeaving] = React.useState(false)
  const leavingRef = React.useRef(false)
  const [timeUp, setTimeUp] = React.useState(false)
  const [timeAnnouncement, setTimeAnnouncement] = React.useState('')
  const autoTriggeredRef = React.useRef(false)
  const autoRetryCountRef = React.useRef(0)
  const autoRetryTimerRef = React.useRef<number | null>(null)
  const submitQuizRef = React.useRef<(auto: boolean) => Promise<void>>(async () => {})
  const prevRemainingRef = React.useRef<number | null>(null)
  const mountedRef = React.useRef(true)

  const [draftStatus, setDraftStatus] = React.useState<DraftStatus>(
    () => (
      Object.values(initialAnswers).some(hasAnswer)
      || Boolean(initialDraftMeta.confidence && Object.keys(initialDraftMeta.confidence).length > 0)
      || Boolean(initialDraftMeta.hintsUsed && Object.keys(initialDraftMeta.hintsUsed).length > 0)
      || Boolean(initialDraftMeta.durationMs && Object.keys(initialDraftMeta.durationMs).length > 0)
        ? 'saved'
        : 'idle'
    ),
  )
  const dirtyRef = React.useRef(false)
  const draftSeqRef = React.useRef(0)
  const draftTimerRef = React.useRef<number | null>(null)
  const draftErrorToastedRef = React.useRef(false)
  const draftWriteRef = React.useRef<Promise<void>>(Promise.resolve())

  const startMs = React.useMemo(() => {
    const parsed = Date.parse(quiz.startedAt)
    return Number.isFinite(parsed) ? parsed : Date.now()
  }, [quiz.startedAt])
  const deadlineMs = React.useMemo(() => Date.parse(quiz.deadlineAt), [quiz.deadlineAt])
  const limited = Number(quiz.config.timeLimitSec) > 0 && Number.isFinite(deadlineMs)
  const elapsedMs = Math.max(0, now - startMs)
  const remainingMs = limited ? Math.max(0, deadlineMs - now) : 0
  const timerWarning = limited && remainingMs <= 60000 && !timeUp
  const locked = timeUp || submitting
  const question = questions[currentIndex]
  const currentAnswer = question ? answers[question.id] ?? {} : {}
  const answeredCount = questions.reduce((count, item) => count + (hasAnswer(answers[item.id]) ? 1 : 0), 0)
  const unansweredCount = questions.length - answeredCount
  const isLast = currentIndex >= questions.length - 1
  const currentFlagged = Boolean(question && flagged[question.id])
  const currentImages = currentAnswer.images ?? []
  const currentUploading = Boolean(question && uploadingByQ[question.id])
  const hasUploadingAny = hasPendingUploads(uploadingByQ)

  const clearDraftTimer = React.useCallback(() => {
    if (draftTimerRef.current !== null) {
      window.clearTimeout(draftTimerRef.current)
      draftTimerRef.current = null
    }
  }, [])

  const waitForPendingUploads = React.useCallback(async (): Promise<void> => {
    while (uploadTasksRef.current.size > 0) {
      await Promise.allSettled(Array.from(uploadTasksRef.current))
    }
  }, [])

  const currentDraftMeta = React.useCallback((): QuizDraftMeta => (
    composeQuizDraftMeta(confidenceRef.current, hintsUsedRef.current, durationRef.current)
  ), [])

  const clearAutoRetryTimer = React.useCallback(() => {
    if (autoRetryTimerRef.current !== null) {
      window.clearTimeout(autoRetryTimerRef.current)
      autoRetryTimerRef.current = null
    }
  }, [])

  const scheduleAutoSubmitRetry = React.useCallback((auto: boolean): AutoSubmitRetryPlan => {
    const plan = autoSubmitRetryPlan(auto, autoRetryCountRef.current)
    if (!plan.retry) {
      if (auto) setTimeAnnouncement(plan.announcement)
      return plan
    }
    autoRetryCountRef.current = plan.attempt
    setTimeAnnouncement(plan.announcement)
    clearAutoRetryTimer()
    autoRetryTimerRef.current = window.setTimeout(() => {
      autoRetryTimerRef.current = null
      if (!mountedRef.current || submittedRef.current || submittingRef.current) return
      void submitQuizRef.current(true)
    }, plan.delayMs)
    return plan
  }, [clearAutoRetryTimer])

  const persistDraft = React.useCallback(async (snapshot: Record<string, AttemptAnswer>, seq: number) => {
    if (submittedRef.current || submittingRef.current) return
    if (mountedRef.current) setDraftStatus('saving')
    const meta = currentDraftMeta()
    const request = draftWriteRef.current.then(() => api.saveDraft(spaceId, quiz.id, snapshot, meta))
    draftWriteRef.current = request.then(() => undefined, () => undefined)
    try {
      await request
      if (!mountedRef.current) return
      if (seq === draftSeqRef.current && !submittedRef.current && !submittingRef.current) {
        dirtyRef.current = false
        draftErrorToastedRef.current = false
        setDraftStatus('saved')
      }
    } catch (error) {
      if (!mountedRef.current || seq !== draftSeqRef.current || submittedRef.current || submittingRef.current) return
      setDraftStatus('error')
      if (!draftErrorToastedRef.current) {
        draftErrorToastedRef.current = true
        toast(`草稿保存失败：${errorMessage(error, '请检查连接。')}`, 'error')
      }
    }
  }, [currentDraftMeta, quiz.id, spaceId, toast])

  const scheduleDraft = React.useCallback((snapshot: Record<string, AttemptAnswer>) => {
    if (submittedRef.current || submittingRef.current) return
    dirtyRef.current = true
    const seq = ++draftSeqRef.current
    setDraftStatus('dirty')
    clearDraftTimer()
    draftTimerRef.current = window.setTimeout(() => {
      draftTimerRef.current = null
      if (seq !== draftSeqRef.current) return
      void persistDraft(snapshot, seq)
    }, DRAFT_DELAY_MS)
  }, [clearDraftTimer, persistDraft])

  const flushDraft = React.useCallback(async (force = false): Promise<boolean> => {
    if (submittedRef.current) return true
    if (!force && submittingRef.current) return true
    if (!dirtyRef.current) return true
    clearDraftTimer()
    const seq = ++draftSeqRef.current
    const snapshot = answersRef.current
    const meta = currentDraftMeta()
    if (mountedRef.current) setDraftStatus('saving')
    const request = draftWriteRef.current.then(() => api.saveDraft(spaceId, quiz.id, snapshot, meta))
    draftWriteRef.current = request.then(() => undefined, () => undefined)
    try {
      await request
      if (seq === draftSeqRef.current && !submittedRef.current) {
        dirtyRef.current = false
        draftErrorToastedRef.current = false
        if (mountedRef.current) setDraftStatus('saved')
      }
      return true
    } catch {
      if (seq === draftSeqRef.current && mountedRef.current && !submittedRef.current) setDraftStatus('error')
      return false
    }
  }, [clearDraftTimer, currentDraftMeta, quiz.id, spaceId])

  const commitAnswer = React.useCallback((qid: string, next: AttemptAnswer | null) => {
    if (!mountedRef.current) return
    const updated = { ...answersRef.current }
    const cleaned = next ? cleanAnswer(next) : null
    if (cleaned) updated[qid] = cleaned
    else delete updated[qid]
    answersRef.current = updated
    setAnswers(updated)
    scheduleDraft(updated)
  }, [scheduleDraft])

  const setConfidenceFor = React.useCallback((qid: string, value?: Confidence) => {
    const next = { ...confidenceRef.current }
    if (value) next[qid] = value
    else delete next[qid]
    confidenceRef.current = next
    setConfidenceRecord(next)
    scheduleDraft(answersRef.current)
  }, [scheduleDraft])

  const setUploadingFor = React.useCallback((qid: string, active: boolean) => {
    const next = { ...uploadingRef.current }
    if (active) next[qid] = true
    else delete next[qid]
    uploadingRef.current = next
    if (mountedRef.current) setUploadingByQ(next)
  }, [])

  const submitQuiz = React.useCallback(async (auto: boolean) => {
    if (submittingRef.current || submittedRef.current || submitPreparingRef.current) return
    if (!auto && hasPendingUploads(uploadingRef.current)) {
      toast('图片还在上传，请等上传完成后再交卷。', 'error')
      return
    }
    if (auto && hasPendingUploads(uploadingRef.current)) {
      submitPreparingRef.current = true
      setSubmitting(true)
      setSubmitError(null)
      clearAutoRetryTimer()
      setConfirmOpen(false)
      setExitOpen(false)
      setTimeAnnouncement('正在等待图片上传完成，完成后自动交卷…')
      try {
        await waitForPendingUploads()
      } finally {
        submitPreparingRef.current = false
      }
      if (!mountedRef.current) return
    }
    submittingRef.current = true
    setSubmitting(true)
    setSubmitError(null)
    clearAutoRetryTimer()
    if (auto) {
      setConfirmOpen(false)
      setExitOpen(false)
    }
    clearDraftTimer()
    draftSeqRef.current += 1
    try {
      if (dirtyRef.current) {
        const flushed = await flushDraft(true)
        if (!flushed && auto) {
          throw new Error('草稿尚未保存，自动交卷已暂停，请检查网络后手动交卷。')
        }
      }
      const meta = currentDraftMeta()
      const result = await api.submitQuiz(spaceId, quiz.id, {
        answers: onlyAnswered(answersRef.current),
        confidence: meta.confidence ?? {},
        hintsUsed: meta.hintsUsed ?? {},
        durationMs: meta.durationMs ?? {},
        autoSubmit: auto,
      })
      if (!mountedRef.current) return
      if (result.status === 'active') {
        submittingRef.current = false
        setSubmitting(false)
        const plan = auto ? scheduleAutoSubmitRetry(true) : null
        setSubmitError(plan ? plan.announcement : '交卷尚未完成，请重试。')
        return
      }
      submittedRef.current = true
      dirtyRef.current = false
      clearDraftTimer()
      clearAutoRetryTimer()
      autoRetryCountRef.current = 0
      setTimeAnnouncement('')
      onSubmitted(result)
    } catch (error) {
      if (!mountedRef.current) return
      submittingRef.current = false
      setSubmitting(false)
      setConfirmOpen(false)
      const message = errorMessage(error, '交卷失败，请重试。')
      if (auto) {
        const plan = scheduleAutoSubmitRetry(true)
        setSubmitError(plan.announcement || message)
        toast(
          plan.retry
            ? `自动交卷失败：${message}，将自动重试。`
            : `自动交卷失败：${message}。${plan.announcement}`,
          'error',
        )
      } else {
        setSubmitError(message)
        toast(`交卷失败：${message}`, 'error')
      }
      if (dirtyRef.current) void flushDraft()
    }
  }, [clearAutoRetryTimer, clearDraftTimer, currentDraftMeta, flushDraft, onSubmitted, quiz.id, scheduleAutoSubmitRetry, spaceId, toast, waitForPendingUploads])
  submitQuizRef.current = submitQuiz

  const closeConfirm = React.useCallback(() => {
    if (!submittingRef.current) setConfirmOpen(false)
  }, [])

  const closeExit = React.useCallback(() => {
    if (!leavingRef.current) setExitOpen(false)
  }, [])

  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearDraftTimer()
      clearAutoRetryTimer()
      if (dirtyRef.current && !submittedRef.current && !submittingRef.current) {
        void api.saveDraft(spaceId, quiz.id, answersRef.current, currentDraftMeta()).catch(() => undefined)
      }
    }
  }, [clearAutoRetryTimer, clearDraftTimer, currentDraftMeta, quiz.id, spaceId])

  React.useEffect(() => {
    const tick = () => {
      const currentNow = Date.now()
      setNow(currentNow)
      if (!limited) return
      const remaining = deadlineMs - currentNow
      const previous = prevRemainingRef.current
      prevRemainingRef.current = remaining
      if (previous !== null && previous > 300000 && remaining <= 300000 && remaining > 60000) {
        setTimeAnnouncement('还剩 5 分钟。')
      } else if (previous !== null && previous > 60000 && remaining <= 60000 && remaining > 0) {
        setTimeAnnouncement('还剩 1 分钟。')
      }
      if (remaining <= 0 && !autoTriggeredRef.current) {
        if (submittingRef.current || submittedRef.current) return
        autoTriggeredRef.current = true
        setTimeUp(true)
        setTimeAnnouncement('时间到，正在交卷。')
        void submitQuiz(true)
      }
    }
    tick()
    const timer = window.setInterval(tick, 500)
    return () => window.clearInterval(timer)
  }, [deadlineMs, limited, submitQuiz])

  React.useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') void flushDraft()
    }
    const onPageHide = () => { void flushDraft() }
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (submittedRef.current || !hasPendingUploads(uploadingRef.current)) return
      event.preventDefault()
      event.returnValue = ''
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('beforeunload', onBeforeUnload)
    }
  }, [flushDraft])

  React.useEffect(() => {
    scrollPageTop(rootRef.current)
  }, [])

  React.useEffect(() => {
    if (!mobileSheetOpen) return
    const holder = mobileSheetRef.current
    if (!holder) return
    const target = holder.querySelector<HTMLElement>(`[data-quiz-index="${currentIndex}"]`)
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'nearest', inline: 'center' })
    }
  }, [mobileSheetOpen, currentIndex])

  const goToQuestion = (index: number) => {
    if (index < 0 || index >= questions.length) return
    setCurrentIndex(index)
    setMobileSheetOpen(false)
    const target = cardRef.current
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'start', behavior: reducedMotion ? 'auto' : 'smooth' })
    }
  }

  const handleChoiceChange = (qid: string, type: QuestionType, key: string) => {
    const current = answersRef.current[qid] ?? {}
    if (type === 'single') {
      commitAnswer(qid, { ...current, choice: key })
      return
    }
    const existing = Array.isArray(current.choice) ? current.choice : (typeof current.choice === 'string' && current.choice ? [current.choice] : [])
    const next = existing.some(item => keyEquals(item, key))
      ? existing.filter(item => !keyEquals(item, key))
      : [...existing, key]
    const question = questions.find(item => item.id === qid)
    commitAnswer(qid, { ...current, choice: orderChoiceKeys(next, question?.options ?? []) })
  }

  const handleUploadFiles = React.useCallback((qid: string, inputFiles: File[]) => {
    if (inputFiles.length === 0) return
    const existing = answersRef.current[qid]?.images ?? []
    const remaining = MAX_IMAGES - existing.length
    if (remaining <= 0) {
      toast(`每题最多上传 ${MAX_IMAGES} 张图片。`, 'info')
      return
    }
    const selected = inputFiles.slice(0, remaining)
    if (inputFiles.length > remaining) {
      toast(`每题最多上传 ${MAX_IMAGES} 张图片，已选取前 ${remaining} 张。`, 'info')
    }
    setUploadingFor(qid, true)
    const task = (async () => {
      try {
        for (const file of selected) {
          if (!mountedRef.current || submittedRef.current) break
          const isImage = file.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|heic|heif|bmp)$/i.test(file.name)
          if (!isImage) {
            toast(`“${file.name}”不是支持的图片格式。`, 'error')
            continue
          }
          const sizeError = answerImageSizeError(file)
          if (sizeError) {
            toast(sizeError, 'error')
            continue
          }
          try {
            const prepared = await prepareAnswerImage(file)
            if (!mountedRef.current || submittedRef.current) break
            const info = await api.uploadFile(spaceId, prepared, 'answer')
            if (!mountedRef.current || submittedRef.current) break
            setFileNames(previous => ({ ...previous, [info.id]: info.name || prepared.name }))
            const current = answersRef.current[qid] ?? {}
            const images = current.images ?? []
            if (images.includes(info.id)) continue
            commitAnswer(qid, { ...current, images: [...images, info.id] })
          } catch (error) {
            if (mountedRef.current) toast(`图片上传失败：${errorMessage(error, '请重试。')}`, 'error')
          }
        }
      } finally {
        setUploadingFor(qid, false)
      }
    })()
    uploadTasksRef.current.add(task)
    void task.finally(() => { uploadTasksRef.current.delete(task) })
    return task
  }, [commitAnswer, setUploadingFor, spaceId, toast])

  const removeImage = (qid: string, imageId: string) => {
    const current = answersRef.current[qid]
    if (!current) return
    commitAnswer(qid, { ...current, images: (current.images ?? []).filter(item => item !== imageId) })
  }

  const toggleFlag = (qid: string) => {
    setFlagged(previous => ({ ...previous, [qid]: !previous[qid] }))
  }

  const openSubmitConfirm = () => {
    if (submittingRef.current || submittedRef.current || submitPreparingRef.current || timeUp) return
    if (hasPendingUploads(uploadingRef.current)) {
      toast('图片还在上传，请等上传完成后再交卷。', 'error')
      return
    }
    setSubmitError(null)
    setConfirmOpen(true)
  }

  const openExitConfirm = () => {
    if (submittingRef.current || submittedRef.current || submitPreparingRef.current || timeUp || leavingRef.current) return
    setExitOpen(true)
  }

  const handleExitConfirm = async () => {
    if (leavingRef.current) return
    if (submittingRef.current || submittedRef.current || submitPreparingRef.current) return
    leavingRef.current = true
    setLeaving(true)
    if (hasPendingUploads(uploadingRef.current)) {
      toast('图片仍在上传，正在等待上传完成后再保存退出。', 'info')
      await waitForPendingUploads()
      if (!mountedRef.current) return
    }
    const ok = await flushDraft()
    if (!mountedRef.current) return
    if (submittedRef.current || submittingRef.current) {
      leavingRef.current = false
      setLeaving(false)
      return
    }
    leavingRef.current = false
    setLeaving(false)
    if (!ok) {
      toast('草稿没有保存成功，请检查连接后再试。', 'error')
      return
    }
    setExitOpen(false)
    onExit()
  }

  const draftLabel = draftStatus === 'saving'
    ? '正在自动保存…'
    : draftStatus === 'saved'
      ? '已自动保存'
      : draftStatus === 'dirty'
        ? '等待自动保存…'
        : draftStatus === 'error'
          ? '自动保存失败'
          : ''
  const draftTone = draftStatus === 'error' ? 'error' : draftStatus === 'saved' ? 'saved' : draftStatus === 'saving' ? 'saving' : 'idle'
  const modeText = modeLabel(quiz.mode)
  const timerText = limited ? formatClock(remainingMs) : formatClock(elapsedMs)
  const timerAria = limited
    ? `剩余时间 ${Math.floor(remainingMs / 60000)} 分 ${Math.floor((remainingMs % 60000) / 1000)} 秒`
    : `已用时间 ${formatClock(elapsedMs)}，不限时`
  const confidenceValue = question ? confidenceRecord[question.id] ?? '' : ''
  const tfValue = question ? (parseBool(currentAnswer.boolean) ?? parseBool(currentAnswer.choice) ?? parseBool(currentAnswer.text)) : null
  const answerHint = question ? getAnswerHint(question.type, quiz.mode) : ''
  const placeholder = question ? getAnswerPlaceholder(question.type) : ''
  const currentResultHint = answerHint
  const uploadedCount = currentImages.length

  const sheetGroups = React.useMemo(() => groupQuestionsByType(questions), [questions])
  const sheetContent = (
    <>
      <div className="dsl-quiz-sheet-head">
        <div>
          <h2 className="dsl-quiz-sheet-title">答题卡</h2>
          <p className="dsl-quiz-sheet-count">已答 {answeredCount} · 未答 {unansweredCount}</p>
        </div>
        <span className="dsl-quiz-sheet-legend"><i className="dsl-quiz-legend-dot is-answered" aria-hidden="true" />已答</span>
      </div>
      <div className="dsl-quiz-sheet-sections" role="group" aria-label="按题型分类的题号导航">
        {sheetGroups.map(group => {
          const groupAnswered = group.rows.filter(row => hasAnswer(answers[row.item.id])).length
          const groupUnanswered = group.rows.length - groupAnswered
          return (
            <section key={group.type} className="dsl-quiz-sheet-section" aria-label={`${group.label}题号`}>
              <div className="dsl-quiz-sheet-section-head">
                <h3 className="dsl-quiz-sheet-section-title">{group.label}</h3>
                <span className="dsl-quiz-sheet-section-count">
                  {group.rows.length} 题 · 已答 {groupAnswered} / 未答 {groupUnanswered}
                </span>
              </div>
              <div className="dsl-quiz-sheet-grid" role="group" aria-label={`${group.label}题号导航`}>
                {group.rows.map(row => {
                  const { item, index } = row
                  const answered = hasAnswer(answers[item.id])
                  const isCurrent = index === currentIndex
                  const isFlagged = Boolean(flagged[item.id])
                  return (
                    <button
                      key={item.id}
                      type="button"
                      data-quiz-index={index}
                      className={cx('dsl-quiz-sheet-cell', answered && 'is-answered', isCurrent && 'is-current', isFlagged && 'is-flagged')}
                      aria-label={`${group.label} 第 ${index + 1} 题，${answered ? '已答' : '未答'}${isFlagged ? '，已标记' : ''}`}
                      aria-current={isCurrent ? 'step' : undefined}
                      onClick={() => goToQuestion(index)}
                    >
                      <span className="dsl-quiz-sheet-cell-num">{index + 1}</span>
                      {isFlagged && <span className="dsl-quiz-sheet-cell-flag" aria-hidden="true"><Icon name="flag" size={10} strokeWidth={2.5} /></span>}
                      {answered && !isCurrent && <span className="dsl-quiz-sheet-cell-check" aria-hidden="true"><Icon name="check" size={10} strokeWidth={3} /></span>}
                    </button>
                  )
                })}
              </div>
            </section>
          )
        })}
      </div>
      <div className="dsl-quiz-sheet-foot">
        <span className="dsl-quiz-sheet-tip">题号可点击跳转</span>
        <Button variant="secondary" size="sm" onClick={openSubmitConfirm} disabled={locked}>提前交卷</Button>
      </div>
    </>
  )

  return (
    <div ref={rootRef} className="dsl-page dsl-quiz-page dsl-quiz-page--taking">
      <header className="dsl-quiz-topbar">
        <div className="dsl-quiz-topbar-lead">
          <IconButton
            icon="arrowLeft"
            label="退出"
            variant="ghost"
            size="md"
            className="dsl-quiz-topbar-exit"
            onClick={openExitConfirm}
            disabled={locked || leaving}
          />
          <div className="dsl-quiz-topbar-title">
            <span className="dsl-quiz-topbar-eyebrow">正在作答</span>
            <h1 title={quiz.title || '本次测验'}>{quiz.title || '本次测验'}</h1>
            <Badge tone={quiz.mode === 'smart' ? 'ai' : 'neutral'} icon={quiz.mode === 'smart' ? 'sparkles' : undefined}>{modeText}</Badge>
          </div>
        </div>
        <div className="dsl-quiz-topbar-progress">
          <div className="dsl-quiz-topbar-progress-label">
            <span>第 <strong>{currentIndex + 1}</strong> / {questions.length || '—'} 题</span>
            <span className="dsl-quiz-topbar-answered">已答 {answeredCount} 题</span>
          </div>
          <div
            className="dsl-progressbar dsl-quiz-topbar-bar"
            role="progressbar"
            aria-label="题目进度"
            aria-valuemin={1}
            aria-valuemax={Math.max(questions.length, 1)}
            aria-valuenow={Math.min(currentIndex + 1, Math.max(questions.length, 1))}
          >
            <i style={{ width: `${questions.length > 0 ? ((currentIndex + 1) / questions.length) * 100 : 0}%` }} />
          </div>
        </div>
        <div className="dsl-quiz-topbar-end">
          <div
            className={cx('dsl-quiz-timer', limited ? (timeUp ? 'is-danger' : timerWarning ? 'is-warning' : 'is-limited') : 'is-neutral')}
            role="timer"
            aria-live="off"
            aria-label={timerAria}
          >
            <Icon name="clock" size={16} />
            <span className="dsl-quiz-timer-label">{limited ? '剩余' : '已用'}</span>
            <strong className="dsl-quiz-timer-value">{timerText}</strong>
            {!limited && <span className="dsl-quiz-timer-note">不限时</span>}
          </div>
        </div>
      </header>
      <span className="dsl-sr" role="status" aria-live="polite">{timeAnnouncement}</span>

      {timeUp && (
        <div className="dsl-quiz-timeup">
          <InlineNotice
            tone={submitError ? 'error' : 'warn'}
            icon="clock"
            action={submitError
              ? <Button variant="secondary" size="sm" onClick={() => void submitQuiz(true)} loading={submitting}>重试交卷</Button>
              : submitting
                ? <span className="dsl-quiz-inline-loading"><span className="dsl-quiz-spinner dsl-quiz-spinner--sm" aria-hidden="true" />正在交卷…</span>
                : undefined}
          >
            {submitError ? `时间到，自动交卷没有成功：${submitError}` : '时间到，正在交卷…'}
          </InlineNotice>
        </div>
      )}
      {!timeUp && submitError && (
        <div className="dsl-quiz-error-notice">
          <InlineNotice
            tone="error"
            icon="alert"
            action={<Button variant="secondary" size="sm" onClick={() => void submitQuiz(false)}>重试交卷</Button>}
          >
            交卷失败：{submitError}
          </InlineNotice>
        </div>
      )}

      <div className="dsl-quiz-taking-grid">
        <main className="dsl-quiz-question-col">
          <div ref={mobileSheetRef} className="dsl-quiz-mobile-sheet">
            <button
              type="button"
              className="dsl-quiz-mobile-sheet-toggle"
              aria-expanded={mobileSheetOpen}
              aria-controls="dsl-quiz-mobile-sheet-body"
              onClick={() => setMobileSheetOpen(open => !open)}
            >
              <span className="dsl-quiz-mobile-sheet-toggle-copy">
                <strong>答题卡</strong>
                <span>已答 {answeredCount} · 未答 {unansweredCount}</span>
              </span>
              <span className="dsl-quiz-mobile-sheet-toggle-action">
                {mobileSheetOpen ? '收起' : '展开'}
                <Icon name={mobileSheetOpen ? 'chevronUp' : 'chevronDown'} size={16} />
              </span>
            </button>
            {mobileSheetOpen && <div id="dsl-quiz-mobile-sheet-body" className="dsl-quiz-mobile-sheet-body">{sheetContent}</div>}
          </div>

          <div ref={cardRef} className="dsl-quiz-question-anchor">
            {question ? (
              <Card className="dsl-quiz-question-card">
                <div className="dsl-quiz-question-meta">
                  <span className="dsl-quiz-question-no">第 {currentIndex + 1} 题</span>
                  <Badge tone="neutral">{TYPE_LABEL[question.type] ?? question.type}</Badge>
                  {question.aiGenerated && <Badge tone="ai" icon="sparkles">AI 生成</Badge>}
                  <Badge tone="neutral">难度 {difficultyLabel(question.difficulty)}</Badge>
                  {currentFlagged && <Badge tone="warning" icon="flag">已标记</Badge>}
                  {draftLabel && (
                    <span className={cx('dsl-quiz-save-state', `dsl-quiz-save-state--${draftTone}`)}>
                      {draftStatus === 'saved' && <Icon name="check" size={13} />}
                      {draftLabel}
                    </span>
                  )}
                </div>
                <div id={stemId} className="dsl-quiz-stem">
                  <MathText text={question.content} />
                </div>
                {currentResultHint && <p className="dsl-quiz-answer-hint">{currentResultHint}</p>}

                {question.type === 'single' || question.type === 'multiple' ? (
                  <div
                    className={cx('dsl-quiz-options', question.type === 'multiple' && 'dsl-quiz-options--multiple')}
                    role={question.type === 'single' ? 'radiogroup' : 'group'}
                    aria-labelledby={stemId}
                  >
                    {question.options.map((option, index) => {
                      const key = optionKey(option, index)
                      const selected = question.type === 'single'
                        ? keyEquals(currentAnswer.choice, key)
                        : (Array.isArray(currentAnswer.choice) ? currentAnswer.choice.some(item => keyEquals(item, key)) : false)
                      return (
                        <label key={`${key}-${index}`} className={cx('dsl-quiz-option', selected && 'is-selected', question.type === 'multiple' && 'dsl-quiz-option--multiple')}>
                          <input
                            className="dsl-sr dsl-quiz-option-input"
                            type={question.type === 'single' ? 'radio' : 'checkbox'}
                            name={`dsl-quiz-${quiz.id}-${question.id}`}
                            checked={selected}
                            disabled={locked}
                            onChange={() => handleChoiceChange(question.id, question.type, key)}
                          />
                          <span className="dsl-quiz-option-control" aria-hidden="true">{selected ? <Icon name="check" size={13} strokeWidth={3} /> : null}</span>
                          <span className="dsl-quiz-option-key" aria-hidden="true">{key}</span>
                          <span className="dsl-quiz-option-text"><MathText text={option.text} /></span>
                        </label>
                      )
                    })}
                  </div>
                ) : null}

                {question.type === 'true_false' ? (
                  <div className="dsl-quiz-tf-grid" role="group" aria-labelledby={stemId}>
                    {[
                      { value: true, label: '对', sub: '正确', icon: 'check' as IconName },
                      { value: false, label: '错', sub: '错误', icon: 'close' as IconName },
                    ].map(item => {
                      const selected = tfValue === item.value
                      return (
                        <button
                          key={item.label}
                          type="button"
                          className={cx('dsl-quiz-tf-btn', selected && 'is-selected')}
                          aria-pressed={selected}
                          disabled={locked}
                          onClick={() => commitAnswer(question.id, { ...currentAnswer, choice: item.value ? 'true' : 'false', boolean: item.value })}
                        >
                          <span className="dsl-quiz-tf-icon" aria-hidden="true"><Icon name={item.icon} size={18} strokeWidth={2.5} /></span>
                          <span className="dsl-quiz-tf-copy"><strong>{item.label}</strong><small>{item.sub}</small></span>
                        </button>
                      )
                    })}
                  </div>
                ) : null}

                {question.type === 'fill' || question.type === 'numeric' ? (
                  <input
                    id={`dsl-quiz-answer-${question.id}`}
                    className="dsl-input dsl-quiz-answer-input dsl-quiz-single-input"
                    type="text"
                    inputMode={question.type === 'numeric' ? 'decimal' : 'text'}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={placeholder}
                    value={currentAnswer.text ?? ''}
                    disabled={locked}
                    aria-labelledby={stemId}
                    onChange={event => commitAnswer(question.id, { ...currentAnswer, text: event.target.value })}
                  />
                ) : null}

                {question.type === 'short' || question.type === 'calculation' || question.type === 'essay' ? (
                  <textarea
                    id={`dsl-quiz-answer-${question.id}`}
                    className="dsl-textarea dsl-quiz-textarea"
                    rows={question.type === 'essay' ? 5 : 4}
                    placeholder={placeholder}
                    value={currentAnswer.text ?? ''}
                    disabled={locked}
                    aria-labelledby={stemId}
                    onChange={event => commitAnswer(question.id, { ...currentAnswer, text: event.target.value })}
                  />
                ) : null}

                <div className="dsl-quiz-confidence">
                  <div className="dsl-quiz-confidence-head">
                    <span className="dsl-quiz-confidence-label">作答信心 <span>选填</span></span>
                    <span className="dsl-quiz-confidence-hint">帮助后续了解你对这道题的把握程度。</span>
                  </div>
                  <Segmented<ConfidenceChoice>
                    size="sm"
                    value={confidenceValue}
                    options={CONFIDENCE_OPTIONS}
                    ariaLabel="作答信心"
                    className="dsl-quiz-confidence-control"
                    onChange={value => {
                      if (!value) return
                      setConfidenceFor(question.id, confidenceRef.current[question.id] === value ? undefined : value)
                    }}
                  />
                </div>

                {quiz.mode === 'smart' && (
                  <div className="dsl-quiz-upload">
                    <div className="dsl-quiz-upload-head">
                      <div>
                        <div className="dsl-quiz-upload-title">作答图片</div>
                        <p className="dsl-quiz-upload-hint">可上传解题过程或草稿，单张不超过 {ANSWER_IMAGE_MAX_MB} MB，最多 {MAX_IMAGES} 张；图片会随作答一起保存。</p>
                      </div>
                      <span className="dsl-quiz-upload-count">已上传 {uploadedCount} / {MAX_IMAGES} 张</span>
                    </div>
                    <input
                      ref={fileInputRef}
                      className="dsl-sr"
                      type="file"
                      accept="image/*"
                      multiple
                      tabIndex={-1}
                      aria-hidden="true"
                      onChange={event => {
                        const files = event.target.files ? Array.from(event.target.files) : []
                        event.currentTarget.value = ''
                        void handleUploadFiles(question.id, files)
                      }}
                    />
                    <div className="dsl-quiz-upload-actions">
                      <Button
                        variant="secondary"
                        size="sm"
                        icon="upload"
                        loading={currentUploading}
                        disabled={locked || currentUploading || uploadedCount >= MAX_IMAGES}
                        onClick={() => fileInputRef.current?.click()}
                      >
                        上传作答图片
                      </Button>
                      <span className="dsl-quiz-upload-tip">支持拍照或从相册选择</span>
                    </div>
                    {uploadedCount > 0 && (
                      <div className="dsl-quiz-upload-list" aria-label="已上传的作答图片">
                        {currentImages.map((imageId, index) => {
                          const name = fileNames[imageId] ?? `作答图片 ${index + 1}`
                          return (
                            <div key={imageId} className="dsl-quiz-upload-item">
                              <span className="dsl-quiz-upload-item-icon" aria-hidden="true"><Icon name="image" size={16} /></span>
                              <span className="dsl-quiz-upload-name" title={name}>{name}</span>
                              <button
                                type="button"
                                className="dsl-quiz-upload-remove"
                                disabled={locked || currentUploading}
                                aria-label={`移除 ${name}`}
                                onClick={() => removeImage(question.id, imageId)}
                              >
                                移除
                              </button>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )}
              </Card>
            ) : (
              <Card className="dsl-quiz-question-card dsl-quiz-missing">
                <InlineNotice tone="error" icon="alert">这道测验没有可作答的题目。请退出后重新创建测验。</InlineNotice>
              </Card>
            )}
          </div>

          <nav className="dsl-quiz-footer" aria-label="作答导航">
            <Button
              variant="secondary"
              icon="arrowLeft"
              onClick={() => goToQuestion(currentIndex - 1)}
              disabled={currentIndex <= 0 || locked}
            >
              上一题
            </Button>
            {question && (
              <Button
                variant={currentFlagged ? 'soft' : 'ghost'}
                icon="flag"
                className={cx('dsl-quiz-flag-btn', currentFlagged && 'is-active')}
                aria-pressed={currentFlagged}
                onClick={() => toggleFlag(question.id)}
                disabled={locked}
              >
                {currentFlagged ? '已标记' : '标记本题'}
              </Button>
            )}
            {isLast ? (
              <Button
                variant="primary"
                icon="check"
                onClick={openSubmitConfirm}
                disabled={locked || !question}
              >
                交卷
              </Button>
            ) : (
              <Button
                variant="primary"
                iconRight="arrowRight"
                onClick={() => goToQuestion(currentIndex + 1)}
                disabled={locked || !question}
              >
                下一题
              </Button>
            )}
          </nav>
        </main>

        <aside className="dsl-quiz-aside">
          <Card className="dsl-quiz-sheet-card">
            {sheetContent}
          </Card>
        </aside>
      </div>

      <Modal
        open={confirmOpen}
        onClose={closeConfirm}
        title={unansweredCount > 0 ? `还有 ${unansweredCount} 题未答` : '确认交卷？'}
        description="交卷后不能修改。"
        size="sm"
        icon="quiz"
        footer={(
          <div className="dsl-quiz-modal-actions">
            <Button variant="secondary" onClick={closeConfirm} disabled={submitting} data-autofocus>检查一下</Button>
            <Button variant="primary" loading={submitting} onClick={() => void submitQuiz(false)}>
              {submitting ? '正在交卷…' : '确认交卷'}
            </Button>
          </div>
        )}
      >
        <div className="dsl-quiz-confirm-stats">
          <div><span>已答</span><strong>{answeredCount} 题</strong></div>
          <div><span>未答</span><strong className={unansweredCount > 0 ? 'is-warning' : ''}>{unansweredCount} 题</strong></div>
          <div><span>用时</span><strong>{formatClock(elapsedMs)}</strong></div>
          {limited && <div><span>剩余</span><strong>{formatClock(remainingMs)}</strong></div>}
        </div>
        {unansweredCount > 0 && (
          <p className="dsl-quiz-confirm-note">
            未作答题会单列，不计入错题/正确率；得分只来自已作答题，满分仍按全部题目计。
          </p>
        )}
        <p className="dsl-quiz-confirm-note">交卷后不能修改，请确认是否还有想检查的题目。</p>
      </Modal>

      <Modal
        open={exitOpen}
        onClose={closeExit}
        title="先离开一下？"
        description={limited ? '限时测验的计时不会暂停。' : '已答内容会自动保存。'}
        size="sm"
        icon="logout"
        footer={(
          <div className="dsl-quiz-modal-actions">
            <Button variant="primary" onClick={closeExit} disabled={leaving} data-autofocus>继续作答</Button>
            <Button variant="secondary" loading={leaving} onClick={() => void handleExitConfirm()}>
              {leaving ? (hasUploadingAny ? '正在等待图片上传…' : '正在保存…') : '退出'}
            </Button>
          </div>
        )}
      >
        <p className="dsl-quiz-confirm-note">
          已作答内容会保存到草稿，测验会保留在「继续上次测验」里，可以稍后回来接着做。
        </p>
        {hasUploadingAny && (
          <p className="dsl-quiz-confirm-note">图片仍在上传，退出时会先等待上传完成再保存退出。</p>
        )}
      </Modal>
    </div>
  )
}

function getAnswerHint(type: QuestionType, mode: QuizMode): string {
  if (type === 'multiple') return '可多选，选出所有正确项。'
  if (type === 'fill') return '请填写答案，注意拼写与单位。'
  if (type === 'numeric') return '请输入数值；可使用小数。'
  if (type === 'short' || type === 'calculation' || type === 'essay') {
    return mode === 'smart' ? '写清关键步骤，交卷后 AI 会结合作答给出反馈。' : '写清关键步骤，交卷后查看参考答案与解析。'
  }
  return ''
}

function getAnswerPlaceholder(type: QuestionType): string {
  if (type === 'numeric') return '输入数值'
  if (type === 'fill') return '填写答案'
  if (type === 'calculation') return '写出计算过程与结果…'
  if (type === 'essay') return '分点写出你的论述…'
  return '写下简要答案或关键要点…'
}

interface ReviewViewProps {
  quiz: Quiz
  spaceId: string
  aiAvailable: boolean
  onUpdate: (quiz: Quiz) => void
  onRestart: (subject?: string) => void
  onHome: () => void
}

function ReviewView({ quiz, spaceId, aiAvailable, onUpdate, onRestart, onHome }: ReviewViewProps) {
  const { toast, navigate } = useDsl()
  const rootRef = React.useRef<HTMLDivElement>(null)
  const mountedRef = React.useRef(true)
  const analyzingRef = React.useRef(false)
  const results = React.useMemo(
    () => [...(quiz.results ?? [])].sort((a, b) => a.order - b.order),
    [quiz.results],
  )
  const report = quiz.report ?? null
  const [analyzing, setAnalyzing] = React.useState(false)
  const [analyzeError, setAnalyzeError] = React.useState<string | null>(null)
  const [analysisInvalidated, setAnalysisInvalidated] = React.useState(false)
  const [expanded, setExpanded] = React.useState<Record<string, boolean>>(() => {
    const initial: Record<string, boolean> = {}
    for (const item of quiz.results ?? []) {
      const status = resultStatus(item)
      initial[item.questionId] = status === 'wrong' || status === 'pending'
    }
    return initial
  })

  React.useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  React.useEffect(() => {
    scrollPageTop(rootRef.current)
  }, [])

  const runAnalyze = React.useCallback(async (force = false) => {
    if (analyzingRef.current) return
    analyzingRef.current = true
    setAnalyzing(true)
    setAnalyzeError(null)
    try {
      const updated = await api.analyzeQuiz(spaceId, quiz.id, force)
      if (!mountedRef.current) return
      onUpdate(updated)
      const pending = updated.report?.pendingCount ?? 0
      const warning = updated.analysisError?.trim()
      if (pending > 0) toast(`AI 批改完成了一部分，仍有 ${pending} 道题待批改。`, 'info')
      else if (warning) toast(`批改结果已更新，但 AI 学情分析未完成：${warning}`, 'info')
      else if (updated.report?.aiAnalysis) toast('AI 学情分析已更新。', 'success')
      else toast('批改结果已更新。', 'success')
    } catch (error) {
      if (!mountedRef.current) return
      const message = errorMessage(error, 'AI 分析失败，请稍后重试。')
      setAnalyzeError(message)
      toast(`AI 分析失败：${message}`, 'error')
    } finally {
      analyzingRef.current = false
      if (mountedRef.current) setAnalyzing(false)
    }
  }, [onUpdate, quiz.id, spaceId, toast])

  const setAllExpanded = (open: boolean) => {
    const next: Record<string, boolean> = {}
    for (const item of results) next[item.questionId] = open
    setExpanded(next)
  }

  const latestQuizRef = React.useRef(quiz)
  latestQuizRef.current = quiz
  const explanationRefreshSeqRef = React.useRef(0)
  const refreshAfterExplanation = React.useCallback(() => {
    const requestQuiz = quiz
    const refreshSeq = ++explanationRefreshSeqRef.current
    const previousWarning = requestQuiz.analysisError
    void api.getQuiz(spaceId, requestQuiz.id).then(updated => {
      // A regrade or another quiz update may land while this refresh is in
      // flight; never overwrite newer quiz state with an older response.
      if (!mountedRef.current || refreshSeq !== explanationRefreshSeqRef.current || latestQuizRef.current !== requestQuiz) return
      onUpdate(previousWarning && !updated.analysisError ? { ...updated, analysisError: previousWarning } : updated)
    }).catch(() => undefined)
  }, [mountedRef, onUpdate, quiz, spaceId])

  if (!report) {
    return (
      <div ref={rootRef} className="dsl-page dsl-quiz-page">
        <PageHeader back={{ label: '返回测验首页', onClick: onHome }} eyebrow="测验报告" title={quiz.title || '本次测验'} />
        <Card className="dsl-quiz-empty-report">
          <InlineNotice tone="warn" icon="clock">
            报告还没有生成。请返回测验首页并重新打开这份测验；若题目仍待批改，可继续 AI 批改。
          </InlineNotice>
          <div className="dsl-quiz-review-actions">
            <Button variant="secondary" icon="arrowLeft" onClick={onHome}>返回测验首页</Button>
          </div>
        </Card>
      </div>
    )
  }

  const pendingCount = report.pendingCount ?? 0
  const unansweredCount = Math.max(
    0,
    report.unansweredCount ?? results.filter(item => item.gradedBy === 'unanswered').length,
  )
  const gradedCount = Math.max(0, report.total - pendingCount - unansweredCount)
  const accuracyPct = gradedCount > 0 ? Math.round(report.accuracy * 100) : null
  const originMeta = quizOriginMeta(quiz.config.questionOrigin)
  const analysisWarning = analyzing ? '' : (quiz.analysisError ?? '').trim()
  const nextAction = report.nextAction
  const nextView = nextAction?.view
  const showNextCard = pendingCount > 0 || (Boolean(nextAction) && nextView !== 'report')
  const nextCopy = getNextActionCopy(pendingCount > 0 ? 'pending' : nextView)
  const primaryLabel = pendingCount > 0
    ? (aiAvailable ? '继续 AI 批改' : null)
    : (nextAction && nextView !== 'report' ? nextAction.label : null)
  const handlePrimary = () => {
    if (pendingCount > 0) {
      if (aiAvailable) void runAnalyze()
      return
    }
    if (nextView === 'wrong') navigate('wrong')
    else if (nextView === 'graph') navigate('graph')
    else if (nextView === 'quiz') onRestart(quiz.config.subject ?? '')
    else if (nextView !== 'report') onHome()
  }

  const byKnowledge = report.byKnowledge ?? []
  const masteryDelta: KnowledgeDelta[] = (report.masteryDelta ?? []).filter(item => Math.abs(item.after - item.before) > 0.001)
  const hasKnowledge = byKnowledge.length > 0 || masteryDelta.length > 0
  const primaryIcon: IconName = pendingCount > 0
    ? 'sparkles'
    : nextView === 'wrong' ? 'wrong' : nextView === 'graph' ? 'graph' : nextView === 'quiz' ? 'play' : 'arrowRight'

  return (
    <div ref={rootRef} className="dsl-page dsl-quiz-page">
      <PageHeader
        back={{ label: '返回测验首页', onClick: onHome }}
        eyebrow="测验报告"
        title={quiz.title || '本次测验'}
        description={`${formatDateTime(quiz.submittedAt ?? quiz.updatedAt)} 完成`}
      />

      <div className={cx('dsl-quiz-report-top', !showNextCard && 'dsl-quiz-report-top--solo')}>
        <Card className="dsl-quiz-report-hero">
          <div className="dsl-quiz-report-badges">
            <Badge tone={quiz.mode === 'smart' ? 'ai' : 'neutral'} icon={quiz.mode === 'smart' ? 'sparkles' : 'quiz'}>{modeLabel(quiz.mode)}</Badge>
            <Badge tone={originMeta.tone}>{originMeta.label}</Badge>
            <Badge tone={statusTone(quiz.status)}>{STATUS_LABEL[quiz.status] ?? quiz.status}</Badge>
            {pendingCount > 0 && <Badge tone="warning" icon="clock">暂定分数</Badge>}
          </div>
          <div className="dsl-quiz-report-score-row">
            <div className="dsl-quiz-report-score" aria-label={`得分 ${formatScore(report.score)}，满分 ${report.total}`}>
              <span className="dsl-quiz-report-score-value">{formatScore(report.score)}</span>
              <span className="dsl-quiz-report-score-total">/ {report.total} 分</span>
            </div>
            <div className="dsl-quiz-report-metrics">
              <div className="dsl-quiz-report-metric">
                <span>正确率</span>
                <strong>{accuracyPct === null ? '—' : `${accuracyPct}%`}</strong>
                {pendingCount > 0 ? <small>已批改部分</small> : unansweredCount > 0 ? <small>按已作答题</small> : null}
              </div>
              <div className="dsl-quiz-report-metric">
                <span>用时</span>
                <strong>{formatMs(report.durationMs || quiz.durationMs || 0)}</strong>
              </div>
            </div>
          </div>
          <p className="dsl-quiz-report-headline">{report.headline}</p>
          <div className="dsl-quiz-report-counts">
            <span>答对 {report.correctCount} 题</span>
            <span>答错 {report.wrongCount} 题</span>
            {unansweredCount > 0 && <span className="is-unanswered">未作答 {unansweredCount} 题</span>}
            {pendingCount > 0 && <span className="is-warning">待批改 {pendingCount} 题</span>}
          </div>
          {unansweredCount > 0 && (
            <p className="dsl-quiz-report-counts-note">
              未作答 {unansweredCount} 题单列，不计入错题/正确率；得分只来自已作答题，满分仍按全部题目计。
            </p>
          )}
          {pendingCount > 0 && (
            <div className="dsl-quiz-pending-notice">
              <InlineNotice tone="warn" icon="clock">
                {aiAvailable
                  ? `有 ${pendingCount} 题待批改，可继续 AI 批改。`
                  : `有 ${pendingCount} 题待批改，AI 当前不可用，恢复后可继续 AI 批改。`}
                暂定分数会在批改完成后更新；你仍可展开已批改题目查看解析。
              </InlineNotice>
            </div>
          )}
        </Card>

        {showNextCard && (
          <Card className="dsl-quiz-next-card">
            <div className="dsl-quiz-eyebrow">下一步</div>
            <h2 className="dsl-quiz-next-title">{nextCopy.title}</h2>
            <p className="dsl-quiz-next-desc">{nextCopy.description}</p>
            {primaryLabel ? (
              <Button
                variant="primary"
                size="lg"
                icon={primaryIcon}
                loading={pendingCount > 0 && analyzing}
                disabled={analyzing}
                onClick={handlePrimary}
                className="dsl-quiz-next-btn"
              >
                {pendingCount > 0 && analyzing ? '正在批改与分析…' : primaryLabel}
              </Button>
            ) : pendingCount > 0 && !aiAvailable ? (
              <p className="dsl-quiz-next-note">AI 当前不可用，仍有 {pendingCount} 题待批改；恢复 AI 服务后可继续 AI 批改。</p>
            ) : null}
            {pendingCount > 0 && aiAvailable && (
              <p className="dsl-quiz-next-note">批改与学情分析可能需要一点时间。</p>
            )}
          </Card>
        )}
      </div>

      <Card className="dsl-quiz-ai-card">
        <SectionHeader
          icon="sparkles"
          title="AI 学情分析"
          description={report.aiAnalysis ? '结合本次作答与知识点表现生成。' : aiAvailable ? '让 AI 结合本次作答与薄弱点，给出下一步建议。' : undefined}
          action={report.aiAnalysis ? (
            <Button
              variant="ghost"
              size="sm"
              icon="refresh"
              loading={analyzing}
              disabled={analyzing}
              onClick={() => void runAnalyze(true)}
            >
              重新分析
            </Button>
          ) : undefined}
        />
        {report.aiAnalysis ? (
          <div className="dsl-quiz-ai-analysis"><MathText text={report.aiAnalysis} /></div>
        ) : aiAvailable ? (
          <div className="dsl-quiz-ai-empty">
            <p>还没有生成学情分析。{pendingCount > 0 ? '继续 AI 批改后会一并生成。' : '可以现在让 AI 回顾这次测验。'}</p>
            <Button variant="secondary" icon="sparkles" loading={analyzing} disabled={analyzing} onClick={() => void runAnalyze(analysisInvalidated)}>
              {analyzing ? '正在分析…' : analysisInvalidated ? '重新分析' : '让 AI 分析这次测验'}
            </Button>
          </div>
        ) : (
          <p className="dsl-quiz-ai-empty-copy">当前未连接可用的 AI 服务，暂时无法生成学情分析。你仍可查看下方得分、知识点表现与逐题解析。</p>
        )}
        {analysisWarning && !analyzeError && (
          <div className="dsl-quiz-analyze-error">
            <InlineNotice tone="warn" icon="alert">
              AI 学情分析未完成：{analysisWarning}。批改结果已保留，可稍后重新分析。
            </InlineNotice>
          </div>
        )}
        {analyzeError && (
          <div className="dsl-quiz-analyze-error">
            <InlineNotice tone="error" icon="alert">AI 分析失败：{analyzeError}</InlineNotice>
          </div>
        )}
      </Card>

      <Card className="dsl-quiz-knowledge-card">
        <SectionHeader
          icon="target"
          title="知识点表现"
          description="正确率来自本次作答；掌握度变化由测验前后的掌握值对比得到。"
        />
        {!hasKnowledge ? (
          <p className="dsl-quiz-knowledge-empty">给题目关联知识点后这里会显示掌握度变化。</p>
        ) : (
          <div className={cx('dsl-quiz-knowledge-grid', (byKnowledge.length === 0 || masteryDelta.length === 0) && 'dsl-quiz-knowledge-grid--single')}>
            {byKnowledge.length > 0 && (
              <div className="dsl-quiz-knowledge-col">
                <h3 className="dsl-quiz-k-subtitle">知识点正确率</h3>
                <div className="dsl-quiz-k-list">
                  {byKnowledge.map(item => {
                    const pct = Math.max(0, Math.min(100, Math.round((item.rate <= 1 ? item.rate * 100 : item.rate))))
                    return (
                      <div key={item.nodeId} className="dsl-quiz-k-row">
                        <div className="dsl-quiz-k-row-head">
                          <span className="dsl-quiz-k-title">{item.title}</span>
                          <span className="dsl-quiz-k-stat">答对 {item.correct} / {item.total} · {pct}%</span>
                        </div>
                        <div
                          className={cx('dsl-quiz-k-bar', pct < 60 && 'is-low')}
                          role="progressbar"
                          aria-label={`${item.title} 正确率`}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={pct}
                        >
                          <i style={{ width: `${pct}%` }} />
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}
            {byKnowledge.length > 0 && (
              <div className="dsl-quiz-knowledge-col">
                <h3 className="dsl-quiz-k-subtitle">掌握度变化</h3>
                {masteryDelta.length === 0 ? (
                  <p className="dsl-quiz-k-empty">本次没有产生可展示的掌握度变化。</p>
                ) : (
                  <div className="dsl-quiz-delta-list">
                    {masteryDelta.map(item => {
                      const diff = item.after - item.before
                      const up = diff > 0
                      return (
                        <div key={item.nodeId} className="dsl-quiz-delta-row">
                          <span className="dsl-quiz-delta-title">{item.title}</span>
                          <span className="dsl-quiz-delta-values">
                            <span>{formatScore(item.before)}</span>
                            <Icon name="arrowRight" size={14} />
                            <strong className={up ? 'is-up' : 'is-down'}>{formatScore(item.after)}</strong>
                            <span className={cx('dsl-quiz-delta-chip', up ? 'is-up' : 'is-down')}>
                              {up ? '↑' : '↓'} {up ? '+' : ''}{formatScore(diff)}
                            </span>
                          </span>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )}
            {byKnowledge.length === 0 && masteryDelta.length > 0 && (
              <div className="dsl-quiz-knowledge-col">
                <h3 className="dsl-quiz-k-subtitle">掌握度变化</h3>
                <div className="dsl-quiz-delta-list">
                  {masteryDelta.map(item => {
                    const diff = item.after - item.before
                    const up = diff > 0
                    return (
                      <div key={item.nodeId} className="dsl-quiz-delta-row">
                        <span className="dsl-quiz-delta-title">{item.title}</span>
                        <span className="dsl-quiz-delta-values">
                          <span>{formatScore(item.before)}</span>
                          <Icon name="arrowRight" size={14} />
                          <strong className={up ? 'is-up' : 'is-down'}>{formatScore(item.after)}</strong>
                          <span className={cx('dsl-quiz-delta-chip', up ? 'is-up' : 'is-down')}>
                            {up ? '↑' : '↓'} {up ? '+' : ''}{formatScore(diff)}
                          </span>
                        </span>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}
          </div>
        )}
      </Card>

      <section className="dsl-quiz-review" aria-label="逐题回看">
        <SectionHeader
          icon="list"
          title="逐题回看"
          description="错题和待批改题目已默认展开，正确题目可点击展开。"
          action={(
            <div className="dsl-quiz-review-tools">
              <Button variant="ghost" size="sm" onClick={() => setAllExpanded(true)}>全部展开</Button>
              <Button variant="ghost" size="sm" onClick={() => setAllExpanded(false)}>全部收起</Button>
            </div>
          )}
        />
        <Card className="dsl-quiz-review-card">
          {results.length === 0 ? (
            <p className="dsl-quiz-k-empty">暂无逐题记录。</p>
          ) : (
            <div className="dsl-quiz-result-list">
              {results.map((item, index) => (
                <ReviewResultRow
                  key={item.questionId}
                  item={item}
                  index={index}
                  spaceId={spaceId}
                  quizId={quiz.id}
                  onUpdate={onUpdate}
                  analysisBefore={report.aiAnalysis ?? ''}
                  onAnalysisInvalidated={() => setAnalysisInvalidated(true)}
                  onExplanationGenerated={refreshAfterExplanation}
                  open={Boolean(expanded[item.questionId])}
                  onToggle={() => setExpanded(previous => ({ ...previous, [item.questionId]: !previous[item.questionId] }))}
                />
              ))}
            </div>
          )}
        </Card>
      </section>

      <div className="dsl-quiz-review-actions">
        <Button variant="secondary" icon="refresh" onClick={() => onRestart(quiz.config.subject ?? '')}>再来一组</Button>
        <Button variant="ghost" icon="arrowLeft" onClick={onHome}>返回测验首页</Button>
      </div>
    </div>
  )
}

function getNextActionCopy(view?: string): { title: string; description: string } {
  if (view === 'pending') {
    return {
      title: '有待批改题目',
      description: '有题目待批改，可继续 AI 批改；批改完成后会更新暂定分数、逐题反馈与掌握度变化。也可以先展开已批改的题目回顾。',
    }
  }
  if (view === 'wrong') {
    return { title: '把错题真正弄懂', description: '错题已经收好。趁记忆还热，回错题库重做一遍，把遗漏的细节补上。' }
  }
  if (view === 'graph') {
    return { title: '回到知识树看看', description: '把这次的作答表现和掌握度变化放回知识图谱里，找到下一处值得补强的知识点。' }
  }
  if (view === 'quiz') {
    return { title: '再练一组，把手感留住', description: '保留本次科目，重新配置一组新题，把刚刚找到的节奏固化下来。' }
  }
  return { title: '继续下一步', description: '回到测验首页，可以开始新一组练习或查看历史记录。' }
}

interface ReviewResultRowProps {
  item: QuizResultItem
  index: number
  spaceId: string
  quizId: string
  onUpdate: (quiz: Quiz) => void
  analysisBefore: string
  onAnalysisInvalidated: () => void
  onExplanationGenerated: () => void
  open: boolean
  onToggle: () => void
}

function ReviewResultRow({
  item, index, spaceId, quizId, onUpdate, analysisBefore, onAnalysisInvalidated, onExplanationGenerated, open, onToggle,
}: ReviewResultRowProps) {
  const { toast } = useDsl()
  const panelId = React.useId()
  const regradeScoreId = React.useId()
  const regradeFeedbackId = React.useId()
  const regradeTagsId = React.useId()
  const status = resultStatus(item)
  const meta = resultStatusMeta(status)
  const errorTags = item.errorTags ?? []
  const canRegrade = canRegradeResult(item)
  const regradeLockRef = React.useRef(false)
  const mountedRef = React.useRef(true)
  const [regradeOpen, setRegradeOpen] = React.useState(false)
  const [regradeScore, setRegradeScore] = React.useState('')
  const [regradeFeedback, setRegradeFeedback] = React.useState('')
  const [regradeTags, setRegradeTags] = React.useState('')
  const [regradeError, setRegradeError] = React.useState<string | null>(null)
  const [regradeSubmitting, setRegradeSubmitting] = React.useState(false)
  const [explainOpen, setExplainOpen] = React.useState(false)

  React.useEffect(() => () => { mountedRef.current = false }, [])

  const openRegrade = () => {
    if (regradeLockRef.current || regradeSubmitting || !canRegrade) return
    setRegradeScore(Number.isFinite(item.score) ? String(item.score) : '0')
    setRegradeFeedback(item.feedback ?? '')
    setRegradeTags(errorTags.join('，'))
    setRegradeError(null)
    setRegradeOpen(true)
  }

  const closeRegrade = () => {
    if (regradeLockRef.current) return
    setRegradeOpen(false)
    setRegradeError(null)
  }

  const submitRegrade = async () => {
    if (regradeLockRef.current || regradeSubmitting || !canRegrade) return
    const score = parseRegradeScore(regradeScore)
    if (score === null) {
      setRegradeError('得分需为 0–1 之间的数字，可填小数（例如 0.5）。')
      return
    }
    const errorTagList = parseRegradeErrorTags(regradeTags)
    const itemId = item.itemId
    regradeLockRef.current = true
    setRegradeSubmitting(true)
    setRegradeError(null)
    try {
      const updated = await api.regradeQuiz(
        spaceId,
        quizId,
        itemId,
        score,
        regradeFeedback.trim(),
        errorTagList,
      )
      if (!mountedRef.current) return
      const next = clearStaleRegradeAnalysis(updated, analysisBefore)
      onUpdate(next)
      setRegradeOpen(false)
      const hadAnalysis = Boolean(analysisBefore.trim())
      if (hadAnalysis) {
        onAnalysisInvalidated()
        toast('成绩已更新；AI 分析已失效，可重新分析。', 'success')
      } else if (next.analysisError?.trim()) {
        toast(`成绩已更新；${next.analysisError.trim()}`, 'info')
      } else {
        toast('已改判，成绩与报告已更新。', 'success')
      }
    } catch (error) {
      if (mountedRef.current) setRegradeError(errorMessage(error, '改判失败，请稍后重试。'))
    } finally {
      regradeLockRef.current = false
      if (mountedRef.current) setRegradeSubmitting(false)
    }
  }

  return (
    <div className={cx('dsl-quiz-result', open && 'is-open', `dsl-quiz-result--${status}`)}>
      <div className="dsl-quiz-result-head-row">
        <button
          type="button"
          className="dsl-quiz-result-head"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={onToggle}
        >
          <span className="dsl-quiz-result-head-main">
            <span className="dsl-quiz-result-tags">
              <span className="dsl-quiz-result-index">第 {index + 1} 题</span>
              <Badge tone="neutral">{TYPE_LABEL[item.type] ?? item.type}</Badge>
              {item.aiGenerated && <Badge tone="ai" icon="sparkles">AI 生成</Badge>}
              <Badge tone={meta.tone} icon={meta.icon}>{meta.label}</Badge>
            </span>
            {!open && <span className="dsl-quiz-result-preview">{plainPreview(item.content, 100)}</span>}
          </span>
          <span className="dsl-quiz-result-chevron" aria-hidden="true"><Icon name={open ? 'chevronUp' : 'chevronDown'} size={18} /></span>
        </button>
        <Button
          variant="secondary"
          size="sm"
          icon="sparkles"
          className="dsl-quiz-explain-btn"
          aria-label={`查看第 ${index + 1} 题详细解析`}
          onClick={() => setExplainOpen(true)}
        >
          查看详细解析
        </Button>
      </div>
      {open && (
        <div id={panelId} className="dsl-quiz-result-body">
          <div className="dsl-quiz-result-stem"><MathText text={item.content} /></div>
          <div className="dsl-quiz-answer-pair">
            <div className="dsl-quiz-answer-panel">
              <div className="dsl-quiz-answer-panel-label">你的作答</div>
              <div className="dsl-quiz-answer-panel-value"><YourAnswerView item={item} /></div>
            </div>
            <div className="dsl-quiz-answer-panel dsl-quiz-answer-panel--reference">
              <div className="dsl-quiz-answer-panel-label">正确答案 / 参考答案</div>
              <div className="dsl-quiz-answer-panel-value"><ReferenceAnswerView item={item} /></div>
            </div>
          </div>
          {item.explanation && item.explanation.trim() && (
            <div className="dsl-quiz-result-section">
              <h4 className="dsl-quiz-result-section-title"><Icon name="lightbulb" size={15} />解析</h4>
              <div className="dsl-quiz-explanation"><MathText text={item.explanation} /></div>
            </div>
          )}
          {status !== 'pending' && status !== 'unanswered' && item.feedback && item.feedback.trim() && (
            <div className="dsl-quiz-result-section dsl-quiz-feedback">
              <h4 className="dsl-quiz-result-section-title"><Icon name={feedbackIcon(item.gradedBy)} size={15} />{feedbackTitle(item.gradedBy)}</h4>
              <div className="dsl-quiz-feedback-copy"><MathText text={item.feedback} /></div>
            </div>
          )}
          {errorTags.length > 0 && (
            <div className="dsl-quiz-error-tags">
              <span className="dsl-quiz-error-tags-label">错因</span>
              <div className="dsl-quiz-error-tags-list">
                {errorTags.map(tag => <Badge key={tag} tone="error">{tag}</Badge>)}
              </div>
            </div>
          )}
          {canRegrade && (
            <div className="dsl-quiz-regrade-entry">
              <Button variant="secondary" size="sm" icon="edit" onClick={openRegrade} disabled={regradeSubmitting}>
                改判
              </Button>
              <span>{item.gradedBy === 'manual' ? '已人工改判，可再次调整。' : '可人工调整本题得分、反馈与错因。'}</span>
            </div>
          )}
        </div>
      )}
      <Modal
        open={regradeOpen}
        onClose={closeRegrade}
        title={`改判第 ${index + 1} 题`}
        description={`当前得分 ${formatScore(item.score)} 分`}
        icon="edit"
        size="md"
        footer={(
          <div className="dsl-quiz-regrade-foot">
            <Button variant="secondary" data-autofocus disabled={regradeSubmitting} onClick={closeRegrade}>取消</Button>
            <Button variant="primary" icon="check" loading={regradeSubmitting} disabled={regradeSubmitting} onClick={() => void submitRegrade()}>
              保存改判
            </Button>
          </div>
        )}
      >
        <div className="dsl-quiz-regrade">
          <Field label="得分" htmlFor={regradeScoreId} hint="0–1 分，可填小数，例如 0.5。">
            <input
              id={regradeScoreId}
              className="dsl-input dsl-quiz-regrade-score"
              type="number"
              min={0}
              max={1}
              step={0.01}
              inputMode="decimal"
              value={regradeScore}
              onChange={event => setRegradeScore(event.target.value)}
              disabled={regradeSubmitting}
            />
          </Field>
          <Field label="反馈" htmlFor={regradeFeedbackId} hint="可选；会替换该题原有的 AI / 人工反馈。">
            <textarea
              id={regradeFeedbackId}
              className="dsl-input dsl-quiz-regrade-feedback"
              rows={3}
              value={regradeFeedback}
              onChange={event => setRegradeFeedback(event.target.value)}
              disabled={regradeSubmitting}
            />
          </Field>
          <Field label="错因" htmlFor={regradeTagsId} hint="可选；多个错因用逗号、顿号或换行分隔；留空会清除错因。">
            <input
              id={regradeTagsId}
              className="dsl-input dsl-quiz-regrade-tags"
              value={regradeTags}
              onChange={event => setRegradeTags(event.target.value)}
              disabled={regradeSubmitting}
            />
          </Field>
          {item.gradedBy === 'manual' && <p className="dsl-quiz-regrade-note">本题已人工改判，可再次修改。</p>}
          {regradeError && <InlineNotice tone="error">{regradeError}</InlineNotice>}
        </div>
      </Modal>
      {explainOpen ? (
        <ExplanationModal
          key={`quiz:${spaceId}:${quizId}:${item.itemId}`}
          spaceId={spaceId}
          target={{ kind: 'quiz_item', id: item.itemId }}
          questionType={item.type}
          onClose={() => setExplainOpen(false)}
          onGenerated={onExplanationGenerated}
        />
      ) : null}
    </div>
  )
}

function feedbackTitle(gradedBy: QuizResultItem['gradedBy']): string {
  if (gradedBy === 'unanswered') return '未作答'
  if (gradedBy === 'ai') return 'AI 反馈'
  if (gradedBy === 'code') return '代码反馈'
  if (gradedBy === 'manual') return '人工反馈'
  return '反馈'
}

function feedbackIcon(gradedBy: QuizResultItem['gradedBy']): IconName {
  if (gradedBy === 'unanswered') return 'info'
  if (gradedBy === 'ai') return 'sparkles'
  if (gradedBy === 'manual') return 'edit'
  return 'check'
}

function YourAnswerView({ item }: { item: QuizResultItem }) {
  const answer = item.yourAnswer ?? {}
  if (!hasAnswer(answer)) return <span className="dsl-quiz-answer-empty">未作答</span>
  const images = answer.images ?? []
  const text = typeof answer.text === 'string' ? answer.text : ''
  let content: React.ReactNode = null
  if (item.type === 'single' || item.type === 'multiple') {
    const keys = choiceKeys(answer.choice)
    content = keys.length > 0 ? <ChoiceAnswerView keys={keys} options={item.options} /> : <TextAnswerView text={text} />
  } else if (item.type === 'true_false') {
    const value = parseBool(answer.boolean) ?? parseBool(answer.choice) ?? parseBool(answer.text)
    content = value !== null ? <TrueFalseAnswerView value={value} /> : <TextAnswerView text={text} />
  } else {
    content = <TextAnswerView text={text} />
  }
  return (
    <div className="dsl-quiz-answer-content">
      {content}
      {images.length > 0 && (
        <span className="dsl-quiz-answer-images"><Icon name="image" size={14} />作答图片 {images.length} 张</span>
      )}
    </div>
  )
}

function ReferenceAnswerView({ item }: { item: QuizResultItem }) {
  if (item.type === 'single' || item.type === 'multiple') {
    const keys = choiceKeys(item.answer?.choice)
    if (keys.length > 0) return <ChoiceAnswerView keys={keys} options={item.options} />
    const text = referenceText(item)
    if (text) return <TextAnswerView text={text} />
  } else if (item.type === 'true_false') {
    const value = parseBool(item.answer?.choice) ?? parseBool(item.answerText)
    if (value !== null) return <TrueFalseAnswerView value={value} />
    const text = referenceText(item)
    if (text) return <TextAnswerView text={text} />
  } else {
    const text = referenceText(item)
    if (text) return <TextAnswerView text={text} />
  }
  return <span className="dsl-quiz-answer-empty">暂无参考答案</span>
}

function ChoiceAnswerView({ keys, options }: { keys: string[]; options: QuestionOption[] }) {
  const orderedKeys = orderChoiceKeys(keys, options)
  if (orderedKeys.length === 0) return <span className="dsl-quiz-answer-empty">未作答</span>
  return (
    <div className="dsl-quiz-choice-answer">
      {orderedKeys.map((key, index) => {
        const optionIndex = options.findIndex((option, i) => keyEquals(optionKey(option, i), key))
        const option = optionIndex >= 0 ? options[optionIndex] : undefined
        return (
          <div key={`${key}-${index}`} className="dsl-quiz-choice-answer-row">
            <span className="dsl-quiz-choice-answer-key" aria-hidden="true">{key}</span>
            {option ? <div className="dsl-quiz-choice-answer-text"><MathText text={option.text} /></div> : null}
          </div>
        )
      })}
    </div>
  )
}

function TrueFalseAnswerView({ value }: { value: boolean }) {
  return (
    <span className={cx('dsl-quiz-tf-answer', value ? 'is-true' : 'is-false')}>
      <Icon name={value ? 'check' : 'close'} size={14} strokeWidth={2.5} />
      {value ? '对' : '错'}
    </span>
  )
}

function TextAnswerView({ text }: { text: string }) {
  if (!text || !text.trim()) return <span className="dsl-quiz-answer-empty">未作答</span>
  return <MathText text={text} />
}
