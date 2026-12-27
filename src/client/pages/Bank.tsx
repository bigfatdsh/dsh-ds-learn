import React from 'react'
import type {
  AnswerSpec, AutoConfirmResult, ExplanationTarget, Question, QuestionDeleteImpact, QuestionInput, QuestionOption,
  QuestionType, SourceRef,
} from '../../shared/types.ts'
import { api } from '../api.ts'
import { useDsl } from '../app.tsx'
import { ExplanationModal, explanationTargetKey } from '../ExplanationModal.tsx'
import { Icon, type IconName } from '../icons.tsx'
import { MathText, plainPreview } from '../math.tsx'
import {
  Badge, Button, Card, Drawer, EmptyState, Field, IconButton, InlineNotice, Menu, Modal, PageHeader,
  Segmented, Spinner, StatTile, cx,
} from '../ui.tsx'
// @ts-ignore -- esbuild loads .css through its text loader.
import css from './bank.css'
import {
  QUESTION_DELETE_ARCHIVE_HINT, questionDeleteConsequenceNotes, questionDeleteDecision, questionDeleteMetrics,
  questionDeleteSuccessToast,
} from './delete-state.ts'

const TYPE_OPTIONS: Array<{ value: QuestionType; label: string }> = [
  { value: 'single', label: '单选' },
  { value: 'multiple', label: '多选' },
  { value: 'true_false', label: '判断' },
  { value: 'fill', label: '填空' },
  { value: 'numeric', label: '数值' },
  { value: 'short', label: '简答' },
  { value: 'calculation', label: '计算' },
  { value: 'essay', label: '论述' },
]

const TYPE_LABEL: Record<QuestionType, string> = {
  single: '单选', multiple: '多选', true_false: '判断', fill: '填空',
  numeric: '数值', short: '简答', calculation: '计算', essay: '论述',
}

const BANK_TABS = [
  { value: 'all', label: '全部' },
  { value: 'needs_review', label: '待确认' },
  { value: 'ai', label: 'AI 生成' },
  { value: 'archived', label: '已归档' },
] as const
type BankTab = (typeof BANK_TABS)[number]['value']

const WRONG_TABS = [
  { value: 'pending', label: '待攻克' },
  { value: 'recovered', label: '已攻克' },
] as const
type WrongTab = (typeof WRONG_TABS)[number]['value']

const SORT_OPTIONS = [
  { value: 'recent', label: '最近更新' },
  { value: 'difficulty', label: '最难优先' },
  { value: 'wrong', label: '错题最多' },
] as const
type SortKey = (typeof SORT_OPTIONS)[number]['value']

const DIFFICULTY_LABEL: Record<number, string> = { 1: '入门', 2: '基础', 3: '中等', 4: '较难', 5: '挑战' }
const LIST_LIMIT = 100000

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() ? error.message : fallback
}

function splitList(raw: string, separator: RegExp): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of String(raw ?? '').split(separator)) {
    const value = part.trim().replace(/^#+/, '').trim()
    if (value && !seen.has(value)) {
      seen.add(value)
      out.push(value)
    }
  }
  return out
}

function parseTags(raw: string): string[] {
  return splitList(raw, /[,，、;；\n]+/)
}

function parseKnowledgeTitles(raw: string): string[] {
  return splitList(raw, /[,，、;；\n]+/)
}

function parseFill(raw: string): string[] {
  return splitList(raw, /[\n|｜]+/)
}

function parseKeys(raw: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of String(raw ?? '').split(/[\s,，、;；]+/)) {
    const key = part.trim().toUpperCase()
    if (key && !seen.has(key)) {
      seen.add(key)
      out.push(key)
    }
  }
  return out
}

const OPTION_PREFIX = /^\s*([A-Za-z0-9_]{1,4})\s*[.．、:：)）]\s*(.*?)\s*$/

function parseOptionLines(raw: string): { options: QuestionOption[]; duplicateKeys: string[] } {
  const lines = String(raw ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const matches = lines.map(line => {
    const match = OPTION_PREFIX.exec(line)
    return match ? { key: match[1]!.toUpperCase(), text: match[2]!.trim() } : null
  })
  const used = new Set<string>()
  for (const match of matches) if (match) used.add(match.key)
  const autoKeys = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')
  let cursor = 0
  const nextAutoKey = (): string => {
    while (cursor < autoKeys.length) {
      const key = autoKeys[cursor++]!
      if (!used.has(key)) {
        used.add(key)
        return key
      }
    }
    let n = 1
    while (used.has(`K${n}`)) n += 1
    const key = `K${n}`
    used.add(key)
    return key
  }
  const options: QuestionOption[] = []
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  lines.forEach((line, index) => {
    const explicit = matches[index]
    if (explicit) {
      if (seen.has(explicit.key)) duplicates.add(explicit.key)
      seen.add(explicit.key)
      options.push({ key: explicit.key, text: explicit.text })
    } else {
      const key = nextAutoKey()
      seen.add(key)
      options.push({ key, text: line })
    }
  })
  return { options, duplicateKeys: [...duplicates] }
}

function choiceKeys(answer?: AnswerSpec): string[] {
  const raw = answer?.choice
  if (Array.isArray(raw)) return parseKeys(raw.join(','))
  if (typeof raw === 'string') return parseKeys(raw)
  return []
}

function toBooleanChoice(raw: unknown): '' | 'true' | 'false' {
  if (raw === true) return 'true'
  if (raw === false) return 'false'
  const value = String(raw ?? '').normalize('NFKC').trim().toLowerCase()
  if (['true', 't', '1', '对', '正确', '是', '√', 'yes', 'y'].includes(value)) return 'true'
  if (['false', 'f', '0', '错', '错误', '否', '×', 'no', 'n'].includes(value)) return 'false'
  return ''
}

function isPendingWrong(question: Question): boolean {
  return question.stats?.wrong?.unresolved === true
}

function isRecoveredWrong(question: Question): boolean {
  return question.stats?.wrong?.everWrong === true && question.stats.wrong.unresolved !== true
}

function shortDate(iso?: string): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  const monthDay = `${date.getMonth() + 1}月${date.getDate()}日`
  return date.getFullYear() === new Date().getFullYear() ? monthDay : `${date.getFullYear()}年${monthDay}`
}

function dateTime(iso?: string): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  return `${shortDate(iso)} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function dateTitle(iso?: string): string | undefined {
  if (!iso) return undefined
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? undefined : date.toLocaleString('zh-CN', { hour12: false })
}

function sourceInfo(source?: SourceRef): { icon: IconName; text: string } {
  const value = source ?? { kind: 'manual' as const }
  switch (value.kind) {
    case 'session':
      return { icon: 'chat', text: value.sessionTitle ? `来自会话「${value.sessionTitle}」` : '来自会话' }
    case 'file':
      return { icon: 'file', text: value.fileName ? `来自文件「${value.fileName}」` : '来自文件' }
    case 'ai':
      return { icon: 'sparkles', text: 'AI 出题流程' }
    case 'quiz':
      return { icon: 'quiz', text: '来自测验' }
    case 'share':
      return { icon: 'link', text: '分享导入' }
    default:
      return { icon: 'edit', text: '手动创建' }
  }
}

/** 题库里的每道题都必须能一眼分辨：AI 生成的相似题/变式，还是原题（手动/导入/会话录入）。 */
function questionOrigin(question: Pick<Question, 'aiGenerated' | 'source'>): { ai: boolean; label: 'AI 生成' | '原题'; tone: 'ai' | 'neutral'; icon: IconName; detail: string } {
  const ai = Boolean(question.aiGenerated) || question.source?.kind === 'ai'
  return ai
    ? { ai, label: 'AI 生成', tone: 'ai', icon: 'sparkles', detail: 'AI 生成或 AI 生成的相似题/变式，不是原始题目' }
    : { ai, label: '原题', tone: 'neutral', icon: 'book', detail: '原题：手动录入、导入资料或会话录入；AI 仅用于识读/整理，不改变原题来源' }
}

function statusBadge(status: Question['status']): React.ReactNode {
  if (status === 'needs_review') return <Badge tone="warning" icon="flag">待确认</Badge>
  if (status === 'archived') return <Badge>已归档</Badge>
  return <Badge tone="accent">使用中</Badge>
}

function primaryAnswerText(question: Question): string {
  const raw = String(question.answerText ?? '').trim()
  if (raw) return raw
  if (question.type === 'single' || question.type === 'multiple') return choiceKeys(question.answer).join('、')
  if (question.type === 'true_false') {
    const bool = toBooleanChoice(question.answer?.choice ?? question.answerText)
    return bool === 'true' ? '正确' : bool === 'false' ? '错误' : ''
  }
  if (question.type === 'fill') return (question.answer?.accepted ?? []).find(Boolean) ?? ''
  if (question.type === 'numeric') {
    return question.answer?.value !== undefined && question.answer?.value !== null ? String(question.answer.value) : ''
  }
  return question.answer?.reference?.trim() ?? ''
}

// CONFLICT_HELPERS_START
type ConflictCandidateKey = 'first' | 'second'

interface ConflictCandidateView {
  key: ConflictCandidateKey
  label: string
  answerText: string
  reasoning: string
  evidence: string
  confidence: number | null
  hasAnswer: boolean
  adoptable: boolean
}

interface ConflictDraftView {
  parsed: boolean
  candidates: ConflictCandidateView[]
  judgeReason: string
  error: string | null
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function draftText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

function conflictConfidenceValue(value: unknown): number | null {
  const parsed = typeof value === 'number'
    ? value
    : (typeof value === 'string' && value.trim() ? Number(value) : Number.NaN)
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : null
}

function conflictConfidenceText(value: number | null): string {
  return value === null || !Number.isFinite(value) || value < 0 || value > 1
    ? '未提供'
    : `${Math.round(value * 100)}%`
}

/** Turn an AI AnswerSpec (or a plain value) into readable candidate text. */
function conflictAnswerText(answer: unknown): string {
  if (answer === null || answer === undefined) return ''
  if (typeof answer === 'string') return answer.trim()
  if (typeof answer === 'number' || typeof answer === 'boolean') return String(answer)
  if (Array.isArray(answer)) return answer.map(conflictAnswerText).filter(Boolean).join('、')
  if (!plainObject(answer)) return ''
  const choice = answer.choice
  if (Array.isArray(choice)) return choice.map(draftText).filter(Boolean).join('、')
  const choiceText = draftText(choice)
  if (choiceText) return choiceText
  const accepted = Array.isArray(answer.accepted) ? answer.accepted.map(draftText).filter(Boolean) : []
  if (accepted.length > 0) return accepted.join('、')
  const value = answer.value
  if (typeof value === 'number' || (typeof value === 'string' && value.trim())) {
    const unit = draftText(answer.unit)
    return `${String(value).trim()}${unit ? ` ${unit}` : ''}`
  }
  for (const key of ['reference', 'rubric', 'text', 'answerText']) {
    const text = draftText(answer[key])
    if (text) return text
  }
  return ''
}

/** Mirror the server's draft validation so the UI never enables an adopt the server will reject. */
function conflictAnswerAdoptable(answer: unknown): boolean {
  if (!plainObject(answer)) return false
  if (Array.isArray(answer.choice)) {
    if (answer.choice.some(item => String(item).trim() !== '')) return true
  } else if (typeof answer.choice === 'string' && answer.choice.trim() !== '') {
    return true
  }
  if (Array.isArray(answer.accepted) && answer.accepted.some(item => String(item).trim() !== '')) return true
  if (typeof answer.reference === 'string' && answer.reference.trim() !== '') return true
  return typeof answer.value === 'number' && Number.isFinite(answer.value)
}

function parseConflictCandidate(raw: unknown, key: ConflictCandidateKey, label: string): ConflictCandidateView {
  const record = plainObject(raw) ? raw : {}
  const answerText = draftText(record.answerText) || conflictAnswerText(record.answer)
  const reasoning = draftText(record.reasoning) || draftText(record.explanation)
  const evidence = draftText(record.evidence)
  const hasAnswer = answerText.length > 0
  return {
    key,
    label,
    answerText,
    reasoning,
    evidence,
    confidence: conflictConfidenceValue(record.confidence),
    hasAnswer,
    adoptable: hasAnswer && conflictAnswerAdoptable(record.answer),
  }
}

function parseConflictDraft(raw: unknown): ConflictDraftView {
  const candidates = [
    parseConflictCandidate(undefined, 'first', '第一轮候选'),
    parseConflictCandidate(undefined, 'second', '第二轮候选'),
  ]
  if (raw === null || raw === undefined || (typeof raw === 'string' && !raw.trim())) {
    return {
      parsed: false,
      candidates,
      judgeReason: '',
      error: '缺少冲突草稿，无法展示两轮候选答案。请编辑答案或重新补答。',
    }
  }
  let value: unknown = raw
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw)
    } catch {
      return {
        parsed: false,
        candidates,
        judgeReason: '',
        error: '冲突草稿不是合法的 JSON，无法读取候选答案。请编辑答案或重新补答。',
      }
    }
  }
  if (!plainObject(value)) {
    return {
      parsed: false,
      candidates,
      judgeReason: '',
      error: '冲突草稿格式异常，无法读取候选答案。请编辑答案或重新补答。',
    }
  }
  return {
    parsed: true,
    candidates: [
      parseConflictCandidate(value.first, 'first', '第一轮候选'),
      parseConflictCandidate(value.second, 'second', '第二轮候选'),
    ],
    judgeReason: draftText(value.judgeReason),
    error: null,
  }
}
// CONFLICT_HELPERS_END

// AUTO_CONFIRM_HELPERS_START
function autoConfirmButtonLabel(pendingTotal: number | null): string {
  if (pendingTotal === null || !Number.isFinite(pendingTotal)) return 'AI 一键自动确认'
  return `AI 一键自动确认（待处理 ${Math.max(0, Math.trunc(pendingTotal))} 题）`
}

function autoConfirmReady(pendingTotal: number | null, pendingCountLoading: boolean): boolean {
  return !pendingCountLoading && pendingTotal !== null && Number.isFinite(pendingTotal) && pendingTotal > 0
}

function autoConfirmCount(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.max(0, Math.trunc(parsed)) : 0
}

function autoConfirmSummary(result: Pick<AutoConfirmResult, 'confirmed' | 'adjudicated' | 'remaining'>): string {
  return `已自动确认 ${autoConfirmCount(result.confirmed)} 题，AI 裁决解决 ${autoConfirmCount(result.adjudicated)} 题，仍待确认 ${autoConfirmCount(result.remaining)} 题`
}

function autoConfirmNoProgress(result: Pick<AutoConfirmResult, 'confirmed' | 'adjudicated' | 'remaining'>): boolean {
  return autoConfirmCount(result.confirmed) + autoConfirmCount(result.adjudicated) === 0
    && autoConfirmCount(result.remaining) > 0
}

function autoConfirmWarnings(result: Pick<AutoConfirmResult, 'failed' | 'messages'>): string[] {
  const warnings: string[] = []
  const failed = autoConfirmCount(result.failed)
  if (failed > 0) warnings.push(`有 ${failed} 题处理失败，可稍后重试。`)
  if (Array.isArray(result.messages)) {
    for (const raw of result.messages) {
      const message = typeof raw === 'string' ? raw.trim() : ''
      // The backend always ends messages with a success summary. The dialog has
      // its own summary notice, so only surface the actionable/warning messages.
      if (!message || /^自动确认完成[:：]/.test(message) || warnings.includes(message)) continue
      warnings.push(message)
    }
  }
  return warnings
}

function isAutoConfirmResult(value: unknown): value is AutoConfirmResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (!['confirmed', 'adjudicated', 'remaining'].every(key => typeof record[key] === 'number' && Number.isFinite(record[key]))) return false
  return ['confirmedIds', 'remainingIds'].every(key => (
    Array.isArray(record[key]) && (record[key] as unknown[]).every(item => typeof item === 'string')
  ))
}
// AUTO_CONFIRM_HELPERS_END

interface EditorFormState {
  type: QuestionType
  content: string
  optionsText: string
  singleChoice: string
  multipleText: string
  trueFalse: '' | 'true' | 'false'
  fillText: string
  numericValue: string
  numericTolerance: string
  reference: string
  explanation: string
  subject: string
  tags: string
  knowledgeTitles: string
  difficulty: number
}

type FormErrors = Partial<Record<'content' | 'options' | 'answer', string>>

function initialForm(question: Question | null, defaultSubject: string, nodeTitles: Record<string, string>): EditorFormState {
  if (!question) {
    return {
      type: 'single', content: '', optionsText: '', singleChoice: '', multipleText: '', trueFalse: 'true',
      fillText: '', numericValue: '', numericTolerance: '0', reference: '', explanation: '',
      subject: defaultSubject, tags: '', knowledgeTitles: '', difficulty: 3,
    }
  }
  const answer = question.answer ?? ({ type: question.type } as AnswerSpec)
  const keys = choiceKeys(answer)
  const accepted = (answer.accepted ?? []).map(value => String(value).trim()).filter(Boolean)
  const isSubjective = question.type === 'short' || question.type === 'calculation' || question.type === 'essay'
  const knowledgeTitles = (question.knowledgeNodeIds ?? [])
    .map(id => nodeTitles[id])
    .filter((title): title is string => Boolean(title))
    .join(', ')
  return {
    type: question.type,
    content: question.content ?? '',
    optionsText: (question.options ?? []).map(option => `${option.key}. ${option.text}`).join('\n'),
    singleChoice: question.type === 'single' ? (keys[0] ?? '') : '',
    multipleText: question.type === 'multiple' ? keys.join(', ') : '',
    trueFalse: question.type === 'true_false' ? toBooleanChoice(answer.choice ?? question.answerText) : 'true',
    fillText: question.type === 'fill' ? (accepted.length ? accepted.join('\n') : (question.answerText ?? '')) : '',
    numericValue: question.type === 'numeric' && answer.value !== undefined && answer.value !== null ? String(answer.value) : '',
    numericTolerance: question.type === 'numeric' && answer.tolerance !== undefined && answer.tolerance !== null ? String(answer.tolerance) : '0',
    reference: answer.reference ?? (isSubjective ? (question.answerText ?? '') : ''),
    explanation: question.explanation ?? '',
    subject: question.subject ?? '',
    tags: (question.tags ?? []).join(', '),
    knowledgeTitles,
    difficulty: Math.min(5, Math.max(1, Math.round(Number(question.difficulty) || 3))),
  }
}

interface DraftResult {
  errors: FormErrors
  message?: string
  draft?: Omit<QuestionInput, 'spaceId'>
}

function buildDraft(form: EditorFormState, editing: Question | null, nodeTitles: Record<string, string>): DraftResult {
  const errors: FormErrors = {}
  const content = form.content.trim()
  if (!content) errors.content = '请填写题干内容。'

  const type = form.type
  let options: QuestionOption[] = []
  let answer: AnswerSpec = { type }
  let answerText = ''

  if (type === 'single' || type === 'multiple') {
    const parsed = parseOptionLines(form.optionsText)
    options = parsed.options
    if (options.length < 2) errors.options = '选择题至少需要两个选项。'
    else if (options.some(option => !option.text)) errors.options = '请为每个选项填写内容。'
    else if (parsed.duplicateKeys.length) errors.options = `选项 key 不能重复：${parsed.duplicateKeys.join('、')}。`
    const optionKeys = new Set(options.map(option => option.key))
    if (type === 'single') {
      const key = form.singleChoice.trim().toUpperCase()
      if (!key) errors.answer = '请选择正确答案。'
      else if (options.length >= 2 && !optionKeys.has(key)) errors.answer = '正确答案必须是当前选项中的一个 key。'
      answer = { type: 'single', choice: key }
      answerText = key
    } else {
      const keys = parseKeys(form.multipleText)
      if (keys.length === 0) errors.answer = '请填写或勾选至少一个正确答案。'
      else if (options.length >= 2) {
        const missing = keys.filter(key => !optionKeys.has(key))
        if (missing.length) errors.answer = `答案 key 必须出现在选项中：${missing.join('、')}。`
      }
      answer = { type: 'multiple', choice: keys }
      answerText = keys.join('、')
    }
  } else if (type === 'true_false') {
    const choice = toBooleanChoice(form.trueFalse)
    if (!choice) errors.answer = '请选择“对”或“错”。'
    answer = { type: 'true_false', choice: choice || undefined }
    answerText = choice === 'true' ? '正确' : choice === 'false' ? '错误' : ''
  } else if (type === 'fill') {
    const accepted = parseFill(form.fillText)
    if (accepted.length === 0) errors.answer = '请填写至少一个可接受答案。'
    answer = { type: 'fill', accepted }
    answerText = accepted[0] ?? ''
  } else if (type === 'numeric') {
    const rawValue = form.numericValue.trim()
    const rawTolerance = form.numericTolerance.trim()
    const value = Number(rawValue.replace(/[,，\s]/g, ''))
    const tolerance = Number(rawTolerance.replace(/[,，\s]/g, ''))
    if (!rawValue) errors.answer = '请填写数值答案的参考值。'
    else if (!Number.isFinite(value)) errors.answer = '参考值必须是有效数字。'
    if (!errors.answer) {
      if (!rawTolerance) errors.answer = '请填写容差（没有误差时填 0）。'
      else if (!Number.isFinite(tolerance) || tolerance < 0) errors.answer = '容差必须是大于等于 0 的数字。'
    }
    answer = {
      type: 'numeric',
      value: rawValue && Number.isFinite(value) ? value : undefined,
      tolerance: rawTolerance && Number.isFinite(tolerance) && tolerance >= 0 ? tolerance : undefined,
    }
    answerText = rawValue && Number.isFinite(value) ? String(value) : ''
  } else {
    const reference = form.reference.trim()
    if (!reference) errors.answer = '请填写参考答案或评分要点。'
    answer = { type, reference }
    if (editing && editing.type === type && editing.answer?.rubric) answer.rubric = editing.answer.rubric
    answerText = reference
  }

  const messages = [...new Set(Object.values(errors).filter((value): value is string => Boolean(value)))]
  if (messages.length) return { errors, message: messages.join(' ') }

  const preservedUnknownNodeIds = editing
    ? (editing.knowledgeNodeIds ?? []).filter(id => !nodeTitles[id])
    : []
  const draft: Omit<QuestionInput, 'spaceId'> = {
    content,
    type,
    options: type === 'single' || type === 'multiple' ? options : [],
    answer,
    answerText,
    explanation: form.explanation.trim(),
    subject: form.subject.trim(),
    tags: parseTags(form.tags),
    difficulty: Math.min(5, Math.max(1, Math.round(Number(form.difficulty) || 3))),
    knowledgeNodeIds: preservedUnknownNodeIds,
    knowledgeTitles: parseKnowledgeTitles(form.knowledgeTitles),
  }
  return { errors: {}, draft }
}

interface EditorProps {
  question: Question | null
  spaceId: string
  defaultSubject: string
  subjects: string[]
  nodeTitles: Record<string, string>
  onCancel: () => void
  onSaved: (saved: Question, meta: { mode: 'create' | 'edit'; duplicate: boolean }) => void
}

function QuestionEditor({ question, spaceId, defaultSubject, subjects, nodeTitles, onCancel, onSaved }: EditorProps) {
  const [form, setForm] = React.useState<EditorFormState>(() => initialForm(question, defaultSubject, nodeTitles))
  const [errors, setErrors] = React.useState<FormErrors>({})
  const [formError, setFormError] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)
  const savingRef = React.useRef(false)
  const formRef = React.useRef<HTMLFormElement>(null)
  const uid = React.useId().replace(/:/g, '')
  const formId = `dsl-bank-editor-${uid}`
  const isChoice = form.type === 'single' || form.type === 'multiple'
  const isSubjective = form.type === 'short' || form.type === 'calculation' || form.type === 'essay'

  const requestClose = React.useCallback(() => {
    if (!savingRef.current) onCancel()
  }, [onCancel])

  const patchForm = (patch: Partial<EditorFormState>) => {
    setForm(prev => ({ ...prev, ...patch }))
    setErrors({})
    setFormError(null)
  }

  const changeType = (next: QuestionType) => {
    setForm(prev => {
      const updated = { ...prev, type: next }
      if (next === 'multiple' && !prev.multipleText.trim() && prev.singleChoice) updated.multipleText = prev.singleChoice
      if (next === 'single' && !prev.singleChoice.trim()) {
        const keys = parseKeys(prev.multipleText)
        if (keys.length === 1) updated.singleChoice = keys[0]!
      }
      return updated
    })
    setErrors({})
    setFormError(null)
  }

  const parsedOptions = React.useMemo(() => parseOptionLines(form.optionsText), [form.optionsText])
  const optionKeys = React.useMemo(() => {
    const out: string[] = []
    for (const option of parsedOptions.options) if (!out.includes(option.key)) out.push(option.key)
    return out
  }, [parsedOptions])
  const multipleKeys = React.useMemo(() => parseKeys(form.multipleText), [form.multipleText])
  const singleKeys = React.useMemo(() => {
    const keys = [...optionKeys]
    const selected = form.singleChoice.trim().toUpperCase()
    if (selected && !keys.includes(selected)) keys.push(selected)
    return keys.length ? keys : ['A', 'B', 'C', 'D']
  }, [optionKeys, form.singleChoice])
  const optionText = (key: string): string => parsedOptions.options.find(option => option.key === key)?.text ?? ''
  const unknownNodeCount = question
    ? (question.knowledgeNodeIds ?? []).filter(id => !nodeTitles[id]).length
    : 0

  const toggleMultipleKey = (key: string, checked: boolean) => {
    const next = checked ? parseKeys(`${form.multipleText},${key}`) : multipleKeys.filter(item => item !== key)
    patchForm({ multipleText: next.join(', ') })
  }

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (savingRef.current) return
    const result = buildDraft(form, question, nodeTitles)
    if (!result.draft) {
      setErrors(result.errors)
      setFormError(result.message ?? '请检查标出的字段后再保存。')
      window.setTimeout(() => {
        formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
      }, 0)
      return
    }
    savingRef.current = true
    setSaving(true)
    setFormError(null)
    try {
      const saved = question
        ? await api.updateQuestion(spaceId, question.id, result.draft)
        : await api.createQuestion(spaceId, result.draft)
      savingRef.current = false
      setSaving(false)
      onSaved(saved, { mode: question ? 'edit' : 'create', duplicate: saved.duplicate === true })
    } catch (error) {
      savingRef.current = false
      setSaving(false)
      setFormError(errorMessage(error, question ? '保存修改失败，请稍后重试。' : '创建题目失败，请稍后重试。'))
    }
  }

  return (
    <Modal
      open
      onClose={requestClose}
      title={question ? '编辑题目' : '新建题目'}
      description={question
        ? '修改后立即更新题库。题干、答案与解析支持 Markdown 和 $LaTeX$。'
        : '把一道题完整地收进题库。题干、答案与解析支持 Markdown 和 $LaTeX$。'}
      size="lg"
      icon={question ? 'edit' : 'plus'}
      footer={(
        <>
          <Button variant="secondary" onClick={requestClose} disabled={saving}>取消</Button>
          <Button variant="primary" type="submit" form={formId} loading={saving} icon={question ? 'check' : 'plus'}>
            {question ? '保存修改' : '保存题目'}
          </Button>
        </>
      )}
    >
      <form ref={formRef} id={formId} className="dsl-bank-form" onSubmit={handleSubmit} noValidate>
        {formError ? <InlineNotice tone="error" icon="alert">{formError}</InlineNotice> : null}

        <div className="dsl-bank-form-row dsl-bank-form-row--meta">
          <Field label="题型" htmlFor={`${uid}-type`} required>
            <select
              id={`${uid}-type`}
              className="dsl-select"
              value={form.type}
              onChange={event => changeType(event.target.value as QuestionType)}
            >
              {TYPE_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
          </Field>
          <Field label="难度" htmlFor={`${uid}-difficulty`}>
            <div className="dsl-bank-range-row">
              <input
                id={`${uid}-difficulty`}
                type="range"
                min={1}
                max={5}
                step={1}
                value={form.difficulty}
                aria-valuetext={`${form.difficulty} 级，${DIFFICULTY_LABEL[form.difficulty] ?? ''}`}
                onChange={event => patchForm({ difficulty: Number(event.target.value) })}
              />
              <span className="dsl-bank-range-value">
                {form.difficulty}<small>/5</small>
                <em>{DIFFICULTY_LABEL[form.difficulty] ?? ''}</em>
              </span>
            </div>
          </Field>
        </div>

        <Field
          label="题干"
          htmlFor={`${uid}-content`}
          required
          error={errors.content}
          hint="支持 Markdown 与 $LaTeX$；选择题的选项可写在下方，无需在题干中重复。"
        >
          <textarea
            id={`${uid}-content`}
            className="dsl-textarea dsl-bank-stem-input"
            rows={5}
            value={form.content}
            onChange={event => patchForm({ content: event.target.value })}
            placeholder="输入完整题干，例如：已知函数 $f(x)=x^2-2x$，求它的最小值。"
            aria-invalid={Boolean(errors.content)}
          />
        </Field>

        {isChoice ? (
          <Field
            label="选项"
            htmlFor={`${uid}-options`}
            required
            error={errors.options}
            hint="每行一个。支持 “A. 内容”；不写字母时，会按 A、B、C… 自动编号。"
          >
            <textarea
              id={`${uid}-options`}
              className="dsl-textarea dsl-bank-options-input"
              rows={4}
              value={form.optionsText}
              onChange={event => patchForm({ optionsText: event.target.value })}
              placeholder={'A. ...\nB. ...\nC. ...\nD. ...'}
              aria-invalid={Boolean(errors.options)}
            />
          </Field>
        ) : null}

        <div className="dsl-bank-answer-field">
          {form.type === 'single' ? (
            <Field
              label="正确答案"
              htmlFor={`${uid}-single`}
              required
              error={errors.answer}
              hint="从当前选项中选择一个正确 key。"
            >
              <select
                id={`${uid}-single`}
                className="dsl-select"
                value={form.singleChoice}
                onChange={event => patchForm({ singleChoice: event.target.value })}
                aria-invalid={Boolean(errors.answer)}
              >
                <option value="">请选择正确选项</option>
                {singleKeys.map(key => {
                  const text = optionText(key)
                  return <option key={key} value={key}>{key}{text ? ` · ${plainPreview(text, 28)}` : ''}</option>
                })}
              </select>
            </Field>
          ) : null}

          {form.type === 'multiple' ? (
            <Field
              label="正确答案（多选）"
              required
              error={errors.answer}
              hint="勾选正确选项，或直接输入自定义 key（逗号分隔）；key 需能在上方选项中找到。"
            >
              <div className="dsl-bank-multi-answer">
                {optionKeys.length > 0 ? (
                  <div className="dsl-bank-check-grid" role="group" aria-label="正确选项 key">
                    {optionKeys.map(key => {
                      const checked = multipleKeys.includes(key)
                      return (
                        <label key={key} className={cx('dsl-bank-check', checked && 'is-checked')}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={event => toggleMultipleKey(key, event.target.checked)}
                          />
                          <span className="dsl-bank-check-key">{key}</span>
                          <span className="dsl-bank-check-text">{plainPreview(optionText(key), 24) || '选项'}</span>
                        </label>
                      )
                    })}
                  </div>
                ) : null}
                <input
                  className="dsl-input"
                  aria-label="多选答案 key，逗号分隔"
                  value={form.multipleText}
                  onChange={event => patchForm({ multipleText: event.target.value })}
                  placeholder="例如：A, C；也可以输入自定义 key"
                  aria-invalid={Boolean(errors.answer)}
                />
              </div>
            </Field>
          ) : null}

          {form.type === 'true_false' ? (
            <Field label="正确答案" htmlFor={`${uid}-tf`} required error={errors.answer} hint="选择“对”或“错”。">
              <select
                id={`${uid}-tf`}
                className="dsl-select"
                value={form.trueFalse}
                onChange={event => patchForm({ trueFalse: event.target.value as EditorFormState['trueFalse'] })}
                aria-invalid={Boolean(errors.answer)}
              >
                <option value="" disabled>请选择“对”或“错”</option>
                <option value="true">对</option>
                <option value="false">错</option>
              </select>
            </Field>
          ) : null}

          {form.type === 'fill' ? (
            <Field
              label="可接受答案"
              htmlFor={`${uid}-fill`}
              required
              error={errors.answer}
              hint="多个可接受答案用 | 或换行分隔。"
            >
              <textarea
                id={`${uid}-fill`}
                className="dsl-textarea"
                rows={3}
                value={form.fillText}
                onChange={event => patchForm({ fillText: event.target.value })}
                placeholder={'答案一 | 答案二\n或每行一个可接受答案'}
                aria-invalid={Boolean(errors.answer)}
              />
            </Field>
          ) : null}

          {form.type === 'numeric' ? (
            <Field
              label="数值答案"
              required
              error={errors.answer}
              hint="参考值与允许的绝对误差；没有误差时容差填 0。"
            >
              <div className="dsl-bank-numeric-grid">
                <label className="dsl-bank-inline-input">
                  <span>参考值</span>
                  <input
                    type="number"
                    step="any"
                    inputMode="decimal"
                    className="dsl-input"
                    value={form.numericValue}
                    onChange={event => patchForm({ numericValue: event.target.value })}
                    placeholder="例如：3.14"
                    aria-label="参考值"
                    aria-invalid={Boolean(errors.answer)}
                  />
                </label>
                <label className="dsl-bank-inline-input">
                  <span>容差 ±</span>
                  <input
                    type="number"
                    step="any"
                    min={0}
                    inputMode="decimal"
                    className="dsl-input"
                    value={form.numericTolerance}
                    onChange={event => patchForm({ numericTolerance: event.target.value })}
                    placeholder="0"
                    aria-label="允许误差（容差）"
                    aria-invalid={Boolean(errors.answer)}
                  />
                </label>
              </div>
            </Field>
          ) : null}

          {isSubjective ? (
            <Field
              label="参考答案 / 评分要点"
              htmlFor={`${uid}-reference`}
              required
              error={errors.answer}
              hint={form.type === 'calculation'
                ? '写出关键步骤与最终结果；支持 Markdown 与 $LaTeX$。'
                : '支持 Markdown 与 $LaTeX$，用于自评、人工批改或 AI 批改。'}
            >
              <textarea
                id={`${uid}-reference`}
                className="dsl-textarea dsl-bank-reference-input"
                rows={4}
                value={form.reference}
                onChange={event => patchForm({ reference: event.target.value })}
                placeholder="写出参考答案、关键步骤或评分要点。"
                aria-invalid={Boolean(errors.answer)}
              />
            </Field>
          ) : null}
        </div>

        <Field label="解析" htmlFor={`${uid}-explanation`} hint="可选。说明解题思路、易错点或关键步骤。">
          <textarea
            id={`${uid}-explanation`}
            className="dsl-textarea"
            rows={3}
            value={form.explanation}
            onChange={event => patchForm({ explanation: event.target.value })}
            placeholder="为什么是这个答案？写下来，复习会更快。"
          />
        </Field>

        <div className="dsl-bank-form-row">
          <Field label="主题" htmlFor={`${uid}-subject`}>
            <input
              id={`${uid}-subject`}
              className="dsl-input"
              list={`${uid}-subject-list`}
              value={form.subject}
              onChange={event => patchForm({ subject: event.target.value })}
              placeholder="例如：高等数学"
            />
            <datalist id={`${uid}-subject-list`}>
              {subjects.map(item => <option key={item} value={item} />)}
            </datalist>
          </Field>
          <Field label="标签" htmlFor={`${uid}-tags`} hint="用逗号分隔，例如：极限, 洛必达法则。">
            <input
              id={`${uid}-tags`}
              className="dsl-input"
              value={form.tags}
              onChange={event => patchForm({ tags: event.target.value })}
              placeholder="极限, 洛必达法则"
            />
          </Field>
        </div>

        <Field
          label="知识点"
          htmlFor={`${uid}-knowledge`}
          hint="用逗号分隔标题；保存时会关联已有知识点，缺少的会自动创建。"
        >
          <input
            id={`${uid}-knowledge`}
            className="dsl-input"
            value={form.knowledgeTitles}
            onChange={event => patchForm({ knowledgeTitles: event.target.value })}
            placeholder="例如：函数极限, 导数定义"
          />
          {unknownNodeCount > 0 ? (
            <div className="dsl-bank-form-note">有 {unknownNodeCount} 个原知识点名称暂未载入，保存时会保留它们。</div>
          ) : null}
        </Field>
      </form>
    </Modal>
  )
}

interface CardProps {
  question: Question
  nodeTitles: Record<string, string>
  wrongMode: boolean
  menuOpen: boolean
  archiveBusy: boolean
  onToggleMenu: (id: string) => void
  onCloseMenu: () => void
  onOpen: (question: Question) => void
  onEdit: (question: Question) => void
  onToggleArchive: (question: Question) => void
  onDelete: (question: Question) => void
}

function QuestionCard({
  question, nodeTitles, wrongMode, menuOpen, archiveBusy, onToggleMenu, onCloseMenu, onOpen, onEdit, onToggleArchive, onDelete,
}: CardProps) {
  const stats = question.stats
  const wrong = stats?.wrong
  const attempts = stats?.attempts ?? 0
  const wrongCount = wrong?.wrongCount ?? 0
  const knowledge = (question.knowledgeNodeIds ?? [])
    .map(id => ({ id, title: nodeTitles[id] }))
    .filter((item): item is { id: string; title: string } => Boolean(item.title))
  const source = sourceInfo(question.source)
  const origin = questionOrigin(question)
  const last = attempts === 0
    ? (stats?.pendingAttempts
      ? { text: '最近待批改', tone: 'is-muted' }
      : { text: '尚未作答', tone: 'is-muted' })
    : stats?.lastCorrect === true
      ? { text: '最近答对', tone: 'is-success' }
      : stats?.lastCorrect === false
        ? { text: '最近答错', tone: 'is-error' }
        : { text: '最近待批改', tone: 'is-muted' }
  const menuItems = [
    { label: '编辑', icon: 'edit' as IconName, onClick: () => onEdit(question) },
    {
      label: question.status === 'archived' ? '恢复题目' : '归档题目',
      icon: (question.status === 'archived' ? 'undo' : 'flag') as IconName,
      onClick: () => onToggleArchive(question),
      disabled: archiveBusy,
      divider: true,
    },
    {
      label: '永久删除题目',
      icon: 'trash' as IconName,
      onClick: () => onDelete(question),
      danger: true,
      divider: true,
    },
  ]

  return (
    <Card className="dsl-bank-card" role="listitem">
      <button
        type="button"
        className="dsl-bank-card-open"
        onClick={() => onOpen(question)}
        aria-label={`查看题目详情：${plainPreview(question.content, 64)}`}
        aria-haspopup="dialog"
      />
      <div className="dsl-bank-card-top">
        <div className="dsl-bank-card-badges">
          <Badge className="dsl-bank-type-badge">{TYPE_LABEL[question.type]}</Badge>
          <span className={cx('dsl-bank-card-subject', !question.subject && 'is-empty')} title={question.subject ? `科目：${question.subject}` : '未设置科目'}>
            {question.subject || '未分类'}
          </span>
          <Badge tone={origin.tone} icon={origin.icon} title={origin.detail}>{origin.label}</Badge>
          {question.answerSource === 'material_matched' ? <Badge tone="success" icon="link" title="按题号/章节匹配同一份文件的答案区">文件答案区 · 已匹配</Badge> : null}
          {question.answerSource === 'knowledge_matched' ? <Badge tone="success" icon="book" title="从已有知识库检索并确认是同一道题的答案">知识库匹配</Badge> : null}
          {question.answerSource === 'ai_verified' ? <Badge tone="success" icon="check" title="答案由 AI 两次独立解答一致后补齐">AI 补答 · 已校验</Badge> : null}
          {question.answerSource === 'ai_adjudicated' ? <Badge tone="success" icon="sparkles" title="AI 复核裁决高置信确认，可人工编辑">AI 复核确认</Badge> : null}
          {question.answerSource === 'ai_conflict' ? <Badge tone="error" icon="alert" title="两次独立 AI 解答不一致，未写入答案，不用于自动判分">AI 补答 · 冲突</Badge> : null}
          {question.answerSource === 'missing' ? <Badge tone="warning" icon="edit">缺答案</Badge> : null}
          {question.status === 'needs_review' ? <Badge tone="warning" icon="flag">待确认</Badge> : null}
          {question.status === 'archived' ? <Badge>已归档</Badge> : null}
          {wrongMode ? (
            wrong?.unresolved
              ? <Badge tone="error" icon="wrong">待攻克</Badge>
              : <Badge tone="success" icon="check">已攻克</Badge>
          ) : null}
        </div>
        <div className="dsl-bank-card-menu">
          <IconButton
            icon="more"
            label="更多题目操作"
            size="sm"
            onClick={() => onToggleMenu(question.id)}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            loading={archiveBusy}
          />
          <Menu open={menuOpen} onClose={onCloseMenu} items={menuItems} width={184} />
        </div>
      </div>

      <div className="dsl-bank-card-stem">
        <MathText text={question.content} />
      </div>

      {knowledge.length > 0 ? (
        <div className="dsl-bank-card-knowledge" aria-label="知识点">
          {knowledge.slice(0, 2).map(item => (
            <span key={item.id} className="dsl-bank-knowledge-tag" title={item.title}>
              <span aria-hidden="true">#</span>{item.title}
            </span>
          ))}
          {knowledge.length > 2 ? (
            <span className="dsl-bank-knowledge-more" title={knowledge.slice(2).map(item => item.title).join('、')}>+{knowledge.length - 2}</span>
          ) : null}
        </div>
      ) : null}

      <div className="dsl-bank-card-footer">
        <div className="dsl-bank-card-stats">
          {wrongMode ? (
            <>
              <span className="dsl-bank-wrong-count">×{wrongCount} 错</span>
              <span className="dsl-bank-stat-sep" aria-hidden="true">/</span>
              <span>
                最近错{' '}
                {wrong?.lastWrongAt
                  ? <time dateTime={wrong.lastWrongAt} title={dateTitle(wrong.lastWrongAt)}>{shortDate(wrong.lastWrongAt)}</time>
                  : '—'}
              </span>
            </>
          ) : (
            <>
              <span>作答 {attempts} 次</span>
              <span className="dsl-bank-stat-sep" aria-hidden="true">·</span>
              <span>错题 {wrongCount} 次</span>
              <span className="dsl-bank-stat-sep" aria-hidden="true">·</span>
              <span className={cx('dsl-bank-last', last.tone)}>{last.text}</span>
            </>
          )}
        </div>
        <span className="dsl-bank-card-source" title={source.text}>
          <Icon name={source.icon} size={13} />
          <span>{source.text}</span>
        </span>
      </div>
    </Card>
  )
}

interface DetailProps {
  question: Question
  nodeTitles: Record<string, string>
  wrongMode: boolean
  busy: boolean
  conflictAdopting: ConflictCandidateKey | null
  error: string | null
  onClose: () => void
  onEdit: (question: Question) => void
  onToggleArchive: (question: Question) => void
  onConfirm: (question: Question) => void
  onDelete: (question: Question) => void
  onAdoptConflict: (question: Question, candidate: ConflictCandidateKey) => void
  onExplain: (question: Question) => void
}

function ConflictAnswerPanel({ question, adopting, busy, onAdopt }: {
  question: Question
  adopting: ConflictCandidateKey | null
  busy: boolean
  onAdopt: (question: Question, candidate: ConflictCandidateKey) => void
}) {
  const draft = parseConflictDraft(question.answerDraft)
  const rawDraftText = typeof question.answerDraft === 'string' ? question.answerDraft : ''
  return (
    <div className="dsl-bank-conflict">
      <InlineNotice tone="error" icon="alert">
        <strong>答案存在冲突，当前没有确定答案：</strong>
        两次独立 AI 解答不一致，系统没有写入任何一轮答案，也不会自动判分。请从下方两轮候选中采用一个，或编辑题目手动填写答案。
      </InlineNotice>
      {draft.error ? <InlineNotice tone="warn" icon="alert">{draft.error}</InlineNotice> : null}
      {!draft.parsed && rawDraftText.trim() ? (
        <div className="dsl-bank-conflict-block">
          <span className="dsl-bank-conflict-label">原始冲突草稿（仅文本，可能已截断）</span>
          <pre
            className="dsl-bank-conflict-text dsl-bank-conflict-raw"
            tabIndex={0}
            role="region"
            aria-label="原始冲突草稿"
          >
            {rawDraftText}
          </pre>
        </div>
      ) : null}
      {draft.parsed ? (
        <>
          <div className="dsl-bank-conflict-judge">
            <h4 className="dsl-bank-detail-subheading">复核意见</h4>
            {draft.judgeReason ? (
              <div className="dsl-bank-conflict-text" tabIndex={0} role="region" aria-label="冲突复核意见">
                <MathText text={draft.judgeReason} />
              </div>
            ) : <div className="dsl-bank-muted">未提供复核意见。</div>}
          </div>
          <div className="dsl-bank-conflict-candidates">
            {draft.candidates.map(candidate => {
              const isAdopting = adopting === candidate.key
              const disabled = busy || adopting !== null || !candidate.adoptable
              const specMissing = candidate.hasAnswer && !candidate.adoptable
              return (
                <article
                  key={candidate.key}
                  className={cx('dsl-bank-conflict-candidate', !candidate.hasAnswer && 'is-empty')}
                  aria-label={`${candidate.label}候选答案`}
                >
                  <div className="dsl-bank-conflict-candidate-head">
                    <div>
                      <h4 className="dsl-bank-conflict-candidate-title">{candidate.label}</h4>
                      <span className="dsl-bank-conflict-confidence">置信度：{conflictConfidenceText(candidate.confidence)}</span>
                    </div>
                    <Button
                      variant="secondary"
                      size="sm"
                      icon="check"
                      loading={isAdopting}
                      disabled={disabled}
                      title={!candidate.adoptable
                        ? (candidate.hasAnswer ? '候选缺少可写入的规范答案，无法采用' : '候选答案为空，无法采用')
                        : adopting && !isAdopting ? '正在采用另一轮候选，请稍候' : undefined}
                      onClick={() => onAdopt(question, candidate.key)}
                    >
                      采用此答案
                    </Button>
                  </div>
                  {candidate.hasAnswer ? (
                    <div
                      className="dsl-bank-conflict-answer"
                      tabIndex={0}
                      role="region"
                      aria-label={`${candidate.label}候选答案`}
                    >
                      <MathText text={candidate.answerText} />
                    </div>
                  ) : (
                    <div className="dsl-bank-conflict-empty">
                      该轮候选答案为空，无法采用；请编辑题目手动填写，或重新补答后再试。
                    </div>
                  )}
                  {specMissing ? (
                    <div className="dsl-bank-conflict-empty">
                      该轮候选只有答案文本，缺少可写入的规范答案结构，无法采用；请编辑题目或重新补答。
                    </div>
                  ) : null}
                  <div className="dsl-bank-conflict-block">
                    <span className="dsl-bank-conflict-label">推理 / 解析</span>
                    {candidate.reasoning ? (
                      <div
                        className="dsl-bank-conflict-text"
                        tabIndex={0}
                        role="region"
                        aria-label={`${candidate.label}推理与解析`}
                      >
                        <MathText text={candidate.reasoning} />
                      </div>
                    ) : <div className="dsl-bank-muted">未提供推理或解析。</div>}
                  </div>
                  <div className="dsl-bank-conflict-block">
                    <span className="dsl-bank-conflict-label">证据</span>
                    {candidate.evidence ? (
                      <div
                        className="dsl-bank-conflict-text"
                        tabIndex={0}
                        role="region"
                        aria-label={`${candidate.label}证据`}
                      >
                        <MathText text={candidate.evidence} />
                      </div>
                    ) : <div className="dsl-bank-muted">未提供证据。</div>}
                  </div>
                </article>
              )
            })}
          </div>
        </>
      ) : null}
    </div>
  )
}

function QuestionDetailDrawer({
  question, nodeTitles, wrongMode, busy, conflictAdopting, error, onClose, onEdit, onToggleArchive, onConfirm, onDelete,
  onAdoptConflict, onExplain,
}: DetailProps) {
  const isChoice = question.type === 'single' || question.type === 'multiple'
  const isSubjective = question.type === 'short' || question.type === 'calculation' || question.type === 'essay'
  const correctKeys = isChoice ? choiceKeys(question.answer) : []
  const accepted = (question.answer?.accepted ?? []).map(value => String(value).trim()).filter(Boolean)
  const mainAnswer = primaryAnswerText(question)
  const answerLabel = isSubjective || question.type === 'fill' ? '参考答案' : '正确答案'
  const stats = question.stats
  const attempts = stats?.attempts ?? 0
  const correct = stats?.correct ?? 0
  const wrongCount = stats?.wrong?.wrongCount ?? 0
  const streak = stats?.streak ?? 0
  const level = Math.min(5, Math.max(1, Math.round(Number(question.difficulty) || 3)))
  const source = sourceInfo(question.source)
  const origin = questionOrigin(question)
  const knowledgeTitles = (question.knowledgeNodeIds ?? [])
    .map(id => ({ id, title: nodeTitles[id] }))
    .filter((item): item is { id: string; title: string } => Boolean(item.title))
  const unknownKnowledge = (question.knowledgeNodeIds ?? []).length - knowledgeTitles.length
  const archived = question.status === 'archived'
  const isConflict = question.answerSource === 'ai_conflict'
  const actionsBusy = busy || conflictAdopting !== null
  const reference = question.answer?.reference?.trim() ?? ''
  const rubric = question.answer?.rubric?.trim() ?? ''
  const numericValue = question.answer?.value
  const numericTolerance = question.answer?.tolerance
  const numericUnit = question.answer?.unit?.trim() ?? ''
  const lastBadge = attempts > 0 && stats?.lastCorrect !== null && stats?.lastCorrect !== undefined
    ? <Badge tone={stats.lastCorrect ? 'success' : 'error'}>{stats.lastCorrect ? '最近答对' : '最近答错'}</Badge>
    : null

  return (
    <Drawer
      open
      onClose={onClose}
      width={560}
      title="题目详情"
      subtitle={<span className="dsl-bank-detail-subtitle">{TYPE_LABEL[question.type]} · {origin.label} · {source.text}</span>}
      footer={(
        <>
          {question.status === 'needs_review' && question.answerSource !== 'ai_conflict' ? (
            <Button variant="secondary" icon="check" loading={busy} disabled={actionsBusy} onClick={() => onConfirm(question)}>确认采用</Button>
          ) : null}
          <Button
            variant="ghost"
            icon={archived ? 'undo' : 'flag'}
            className="dsl-bank-detail-archive"
            loading={busy}
            disabled={actionsBusy}
            onClick={() => onToggleArchive(question)}
          >
            {archived ? '恢复' : '归档'}
          </Button>
          <Button variant="danger" icon="trash" disabled={actionsBusy} onClick={() => onDelete(question)}>
            永久删除题目
          </Button>
          <Button variant="secondary" onClick={onClose} disabled={actionsBusy}>关闭</Button>
          <Button variant="primary" icon="edit" onClick={() => onEdit(question)} disabled={actionsBusy}>编辑</Button>
        </>
      )}
    >
      <article className="dsl-bank-detail">
        <div className="dsl-bank-detail-badges">
          <Badge className="dsl-bank-type-badge">{TYPE_LABEL[question.type]}</Badge>
          <span className={cx('dsl-bank-detail-subject', !question.subject && 'is-empty')}>{question.subject || '未分类'}</span>
          <Badge tone={origin.tone} icon={origin.icon} title={origin.detail}>{origin.label}</Badge>
          {question.answerSource === 'ai_adjudicated' ? <Badge tone="success" icon="sparkles" title="AI 复核裁决高置信确认，可人工编辑">AI 复核确认</Badge> : null}
          {question.status === 'needs_review' ? <Badge tone="warning" icon="flag">待确认</Badge> : null}
          {question.status === 'archived' ? <Badge>已归档</Badge> : null}
          {wrongMode && question.stats?.wrong?.everWrong ? (
            question.stats.wrong.unresolved
              ? <Badge tone="error" icon="wrong">待攻克</Badge>
              : <Badge tone="success" icon="check">已攻克</Badge>
          ) : null}
        </div>

        {error ? <InlineNotice tone="error" icon="alert">{error}</InlineNotice> : null}

        <section className="dsl-bank-detail-stem-block" aria-label="题干">
          <MathText text={question.content} className="dsl-bank-detail-stem" />
        </section>

        {isChoice ? (
          <section className="dsl-bank-detail-section">
            <h3 className="dsl-bank-detail-heading"><Icon name="list" size={14} /> 选项</h3>
            {question.options.length > 0 ? (
              <ol className="dsl-bank-detail-options">
                {question.options.map(option => {
                  const isCorrect = correctKeys.includes(option.key)
                  return (
                    <li key={option.key} className={cx('dsl-bank-option', isCorrect && 'is-correct')}>
                      <span className="dsl-bank-option-key">{option.key}</span>
                      <MathText text={option.text} className="dsl-bank-option-content" />
                      {isCorrect ? <Badge tone="success" icon="check">正确</Badge> : null}
                    </li>
                  )
                })}
              </ol>
            ) : <div className="dsl-bank-detail-note">未设置选项。</div>}
          </section>
        ) : null}

        <section
          id={`dsl-bank-detail-answer-${question.id}`}
          className="dsl-bank-detail-section"
          tabIndex={-1}
        >
          <h3 className="dsl-bank-detail-heading"><Icon name="check" size={14} /> {isConflict ? '答案冲突待处理' : '答案与解析'}</h3>
          {isConflict ? (
            <ConflictAnswerPanel
              question={question}
              adopting={conflictAdopting}
              busy={busy}
              onAdopt={onAdoptConflict}
            />
          ) : (
          <div className="dsl-bank-answer-block">
            <div className="dsl-bank-answer-label">{answerLabel}</div>
            {mainAnswer
              ? <MathText text={mainAnswer} className="dsl-bank-answer-text" />
              : <div className="dsl-bank-muted">未设置答案。</div>}
            {(question.answerSource === 'material_matched' || question.answerSource === 'knowledge_matched') && question.answerEvidence ? (
              <div className="dsl-bank-detail-note">答案依据：{plainPreview(question.answerEvidence, 180)}</div>
            ) : null}

            {isChoice ? (
              <div className="dsl-bank-answer-spec">
                <div className="dsl-bank-answer-label">正确选项</div>
                {correctKeys.length > 0 ? (
                  <div className="dsl-bank-correct-options">
                    {correctKeys.map(key => {
                      const option = question.options.find(item => item.key === key)
                      return (
                        <div key={key} className="dsl-bank-correct-option">
                          <span className="dsl-bank-option-key is-correct">{key}</span>
                          {option
                            ? <MathText text={option.text} className="dsl-bank-option-content" />
                            : <span className="dsl-bank-muted">选项内容缺失</span>}
                        </div>
                      )
                    })}
                  </div>
                ) : <div className="dsl-bank-detail-note">未标注正确选项。</div>}
              </div>
            ) : null}

            {question.type === 'fill' && accepted.length > 0 ? (
              <div className="dsl-bank-answer-spec">
                <div className="dsl-bank-answer-label">可接受答案</div>
                <div className="dsl-bank-answer-chips">
                  {accepted.map((value, index) => (
                    <div key={`${value}-${index}`} className="dsl-bank-answer-chip">
                      <MathText text={value} />
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {question.type === 'numeric' ? (
              <div className="dsl-bank-answer-numeric">
                <div>
                  <span className="dsl-bank-answer-label">参考值</span>
                  <strong>{numericValue !== undefined && numericValue !== null ? String(numericValue) : '—'}{numericUnit ? ` ${numericUnit}` : ''}</strong>
                </div>
                <div>
                  <span className="dsl-bank-answer-label">容差</span>
                  <strong>± {numericTolerance !== undefined && numericTolerance !== null ? String(numericTolerance) : '0'}</strong>
                </div>
              </div>
            ) : null}

            {isSubjective && reference && reference !== mainAnswer ? (
              <div className="dsl-bank-answer-spec">
                <div className="dsl-bank-answer-label">参考要点</div>
                <MathText text={reference} className="dsl-bank-answer-text" />
              </div>
            ) : null}

            {isSubjective && rubric ? (
              <div className="dsl-bank-answer-spec">
                <div className="dsl-bank-answer-label">评分要点</div>
                <MathText text={rubric} className="dsl-bank-answer-text" />
              </div>
            ) : null}
          </div>
          )}

          <div className="dsl-bank-detail-subsection">
            <div className="dsl-bank-detail-subheading-row">
              <h4 className="dsl-bank-detail-subheading">解析</h4>
              <Button
                variant="secondary"
                size="sm"
                icon="sparkles"
                className="dsl-bank-explain-btn"
                disabled={actionsBusy}
                onClick={() => onExplain(question)}
              >
                查看详细解析
              </Button>
            </div>
            {question.explanation?.trim()
              ? <MathText text={question.explanation} className="dsl-bank-detail-explain" />
              : <div className="dsl-bank-detail-note">暂无解析。</div>}
          </div>
        </section>

        <section className="dsl-bank-detail-section">
          <h3 className="dsl-bank-detail-heading"><Icon name="report" size={14} /> 作答统计</h3>
          <div className="dsl-bank-detail-stats">
            <StatTile label="作答次数" value={attempts} tone="neutral" />
            <StatTile label="答对次数" value={correct} tone="success" />
            <StatTile label="错题次数" value={wrongCount} tone="error" />
            <StatTile label="当前连胜" value={streak} tone="accent" />
          </div>
          <div className="dsl-bank-detail-last">
            <span className="dsl-bank-detail-last-label">最近作答</span>
            {stats?.lastAttemptAt
              ? <time dateTime={stats.lastAttemptAt} title={dateTitle(stats.lastAttemptAt)}>{dateTime(stats.lastAttemptAt)}</time>
              : <span className="dsl-bank-detail-note">还没有作答记录</span>}
            {lastBadge}
          </div>
        </section>

        <section className="dsl-bank-detail-section">
          <h3 className="dsl-bank-detail-heading"><Icon name="book" size={14} /> 题目信息</h3>
          <dl className="dsl-bank-detail-meta">
            <div className="dsl-bank-meta-row">
              <dt>主题</dt>
              <dd>{question.subject || '未分类'}</dd>
            </div>
            <div className="dsl-bank-meta-row">
              <dt>难度</dt>
              <dd>
                <span className="dsl-bank-diff" aria-label={`难度 ${level} / 5`}>
                  <span className="dsl-bank-diff-pips" aria-hidden="true">
                    {[1, 2, 3, 4, 5].map(value => <i key={value} className={value <= level ? 'is-on' : undefined} />)}
                  </span>
                  <span>{level}/5 · {DIFFICULTY_LABEL[level]}</span>
                </span>
              </dd>
            </div>
            <div className="dsl-bank-meta-row">
              <dt>题目来源</dt>
              <dd>
                <span className="dsl-bank-detail-source">
                  <Badge tone={origin.tone} icon={origin.icon} title={origin.detail}>{origin.label}</Badge>
                  <Icon name={source.icon} size={14} /> {source.text}
                </span>
              </dd>
            </div>
            <div className="dsl-bank-meta-row">
              <dt>状态</dt>
              <dd>{statusBadge(question.status)}</dd>
            </div>
            {question.parentQuestionId ? (
              <div className="dsl-bank-meta-row dsl-bank-meta-row--wide">
                <dt>原题 ID</dt>
                <dd>
                  <code className="dsl-bank-parent-id">{question.parentQuestionId}</code>
                  <span className="dsl-bank-detail-note"> 由 AI 根据原题生成的相似题/变式</span>
                </dd>
              </div>
            ) : null}
            <div className="dsl-bank-meta-row dsl-bank-meta-row--wide">
              <dt>标签</dt>
              <dd>
                {question.tags.length > 0 ? (
                  <div className="dsl-bank-detail-tags">
                    {question.tags.map(tag => <span key={tag} className="dsl-bank-detail-tag">{tag}</span>)}
                  </div>
                ) : <span className="dsl-bank-detail-note">未添加标签</span>}
              </dd>
            </div>
            <div className="dsl-bank-meta-row dsl-bank-meta-row--wide">
              <dt>知识点</dt>
              <dd>
                {knowledgeTitles.length > 0 ? (
                  <div className="dsl-bank-detail-tags">
                    {knowledgeTitles.map(item => (
                      <span key={item.id} className="dsl-bank-detail-tag dsl-bank-detail-tag--knowledge" title={item.title}>
                        <span aria-hidden="true">#</span>{item.title}
                      </span>
                    ))}
                  </div>
                ) : null}
                {unknownKnowledge > 0 ? (
                  <div className="dsl-bank-detail-note">另有 {unknownKnowledge} 个知识点名称暂未载入。</div>
                ) : null}
                {knowledgeTitles.length === 0 && unknownKnowledge === 0 ? <span className="dsl-bank-detail-note">未关联知识点</span> : null}
              </dd>
            </div>
          </dl>
        </section>
      </article>
    </Drawer>
  )
}

interface QuestionDeleteState {
  question: Question
  impact: QuestionDeleteImpact | null
  loading: boolean
  error: string | null
  deleting: boolean
  restoreDetail: boolean
}

function QuestionDeleteModal({ state, onClose, onRetryImpact, onConfirm }: {
  state: QuestionDeleteState
  onClose: () => void
  onRetryImpact: () => void
  onConfirm: () => void
}) {
  const impact = state.impact
  const decision = impact ? questionDeleteDecision(impact) : null
  const metrics = impact ? questionDeleteMetrics(impact) : []
  const consequenceNotes = impact ? questionDeleteConsequenceNotes(impact) : []
  const archived = state.question.status === 'archived'
  return (
    <Modal
      open
      onClose={onClose}
      title="永久删除题目？"
      description="永久删除后无法恢复。请先确认这道题的影响范围。"
      icon="trash"
      size="md"
      footer={(
        <>
          <Button variant="secondary" data-autofocus disabled={state.deleting} onClick={onClose}>取消</Button>
          {!impact && !state.loading ? (
            <Button variant="secondary" icon="refresh" disabled={state.deleting} onClick={onRetryImpact}>重试检查</Button>
          ) : null}
          {impact ? (
            <Button
              variant="danger"
              icon="trash"
              loading={state.deleting}
              disabled={!decision?.allowed || state.deleting}
              title={!decision?.allowed ? decision?.blockers[0] : undefined}
              onClick={onConfirm}
            >
              {state.error ? '重试删除' : '确认永久删除'}
            </Button>
          ) : null}
        </>
      )}
    >
      <div className="dsl-bank-delete">
        <div className="dsl-bank-delete-question">
          <span className="dsl-bank-delete-label">题目</span>
          <p className="dsl-bank-delete-stem">{plainPreview(state.question.content, 180) || '（无题干）'}</p>
        </div>
        {state.loading ? (
          <div className="dsl-bank-delete-loading"><Spinner label="正在检查题目关联…" /></div>
        ) : null}
        {state.error ? <InlineNotice tone="error" icon="alert">{state.error}</InlineNotice> : null}
        {impact && decision ? (
          <>
            <div className="dsl-bank-delete-stats" aria-label="删除影响">
              {metrics.map(item => (
                <div key={item.key} className="dsl-bank-delete-stat">
                  <span>{item.label}</span>
                  <strong>{item.value}</strong>
                </div>
              ))}
            </div>
            {!decision.allowed ? (
              <>
                <InlineNotice tone="warn" icon="alert">
                  <div className="dsl-bank-delete-blockers">
                    <strong>当前不能永久删除：</strong>
                    <ul>
                      {decision.blockers.map((blocker, index) => <li key={index}>{blocker}</li>)}
                    </ul>
                  </div>
                </InlineNotice>
                <p className="dsl-bank-delete-hint">
                  {archived
                    ? '这道题已归档；上述记录需要保留，不能永久删除。归档状态已保留学习历史。'
                    : QUESTION_DELETE_ARCHIVE_HINT}
                </p>
              </>
            ) : (
              <>
                <p className="dsl-bank-delete-hint">删除后题目本身无法恢复。</p>
                {consequenceNotes.map((note, index) => (
                  <p key={`${index}-${note}`} className="dsl-bank-delete-hint">{note}</p>
                ))}
              </>
            )}
          </>
        ) : null}
      </div>
    </Modal>
  )
}

function BankSkeleton() {
  return (
    <div className="dsl-bank-loading">
      <Spinner label="正在加载题目…" />
      <div className="dsl-bank-skeleton-grid" aria-hidden="true">
        {[0, 1, 2, 3].map(index => (
          <div key={index} className="dsl-bank-skeleton-card">
            <div className="dsl-bank-skeleton-row">
              <span className="dsl-bank-skeleton-pill" />
              <span className="dsl-bank-skeleton-pill dsl-bank-skeleton-pill--short" />
            </div>
            <span className="dsl-bank-skeleton-line" />
            <span className="dsl-bank-skeleton-line" />
            <span className="dsl-bank-skeleton-line dsl-bank-skeleton-line--last" />
            <div className="dsl-bank-skeleton-row dsl-bank-skeleton-row--foot">
              <span className="dsl-bank-skeleton-pill dsl-bank-skeleton-pill--tiny" />
              <span className="dsl-bank-skeleton-pill dsl-bank-skeleton-pill--short" />
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

function BankWorkspace({ spaceId, wrongMode }: { spaceId: string; wrongMode: boolean }) {
  const { activeSpace, settings, refreshKey, invalidate, toast, navigate, intent } = useDsl()
  const defaultSort: SortKey = wrongMode ? 'wrong' : 'recent'

  const [bankTab, setBankTab] = React.useState<BankTab>('all')
  const [wrongTab, setWrongTab] = React.useState<WrongTab>('pending')
  const [searchInput, setSearchInput] = React.useState('')
  const [search, setSearch] = React.useState('')
  const [subject, setSubject] = React.useState('')
  const [type, setType] = React.useState('')
  const [sort, setSort] = React.useState<SortKey>(defaultSort)
  const [items, setItems] = React.useState<Question[]>([])
  const [total, setTotal] = React.useState(0)
  const [loading, setLoading] = React.useState(true)
  const [hasLoaded, setHasLoaded] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [observedSubjects, setObservedSubjects] = React.useState<string[]>([])
  const [nodeTitles, setNodeTitles] = React.useState<Record<string, string>>({})
  const [openMenuId, setOpenMenuId] = React.useState<string | null>(null)
  const [detail, setDetail] = React.useState<Question | null>(null)
  const [detailBusy, setDetailBusy] = React.useState(false)
  const [detailError, setDetailError] = React.useState<string | null>(null)
  const [editor, setEditor] = React.useState<{ key: string; question: Question | null } | null>(null)
  const [archiveBusyId, setArchiveBusyId] = React.useState<string | null>(null)
  const [questionDelete, setQuestionDelete] = React.useState<QuestionDeleteState | null>(null)
  const [conflictAdopting, setConflictAdopting] = React.useState<{ questionId: string; candidate: ConflictCandidateKey } | null>(null)
  const [pendingTotal, setPendingTotal] = React.useState<number | null>(null)
  const [pendingCountLoading, setPendingCountLoading] = React.useState(false)
  const [pendingCountError, setPendingCountError] = React.useState<string | null>(null)
  const [autoConfirmOpen, setAutoConfirmOpen] = React.useState(false)
  const [autoConfirmIncludeConflicts, setAutoConfirmIncludeConflicts] = React.useState(true)
  const [autoConfirmBusy, setAutoConfirmBusy] = React.useState(false)
  const [autoConfirmError, setAutoConfirmError] = React.useState<string | null>(null)
  const [autoConfirmResult, setAutoConfirmResult] = React.useState<AutoConfirmResult | null>(null)
  const [explanationRequest, setExplanationRequest] = React.useState<{ target: ExplanationTarget; resumeDetail: Question } | null>(null)
  const graphSequence = React.useRef(0)
  const questionDeleteSeqRef = React.useRef(0)
  const questionDeleteLockRef = React.useRef(false)
  const conflictAdoptSeqRef = React.useRef(0)
  const conflictAdoptLockRef = React.useRef<string | null>(null)
  const autoConfirmSeqRef = React.useRef(0)
  const autoConfirmLockRef = React.useRef(false)
  const pendingCountSeqRef = React.useRef(0)
  const bankMountedRef = React.useRef(true)
  const detailRef = React.useRef<Question | null>(detail)
  detailRef.current = detail
  const explanationQuestionIdRef = React.useRef<string | null>(null)
  const explanationSpaceIdRef = React.useRef<string | null>(null)
  const detailRefreshSeqRef = React.useRef(0)
  const spaceIdRef = React.useRef(spaceId)
  spaceIdRef.current = spaceId

  React.useEffect(() => {
    bankMountedRef.current = true
    return () => { bankMountedRef.current = false }
  }, [])

  React.useEffect(() => {
    setConflictAdopting(null)
    setAutoConfirmOpen(false)
    setAutoConfirmBusy(false)
    setAutoConfirmError(null)
    setAutoConfirmResult(null)
    setAutoConfirmIncludeConflicts(true)
    setExplanationRequest(null)
    autoConfirmLockRef.current = false
    return () => {
      questionDeleteSeqRef.current += 1
      questionDeleteLockRef.current = false
      conflictAdoptSeqRef.current += 1
      conflictAdoptLockRef.current = null
      autoConfirmSeqRef.current += 1
      autoConfirmLockRef.current = false
    }
  }, [spaceId])

  React.useEffect(() => {
    const seq = ++pendingCountSeqRef.current
    if (wrongMode) {
      setPendingTotal(null)
      setPendingCountError(null)
      setPendingCountLoading(false)
      return
    }
    let cancelled = false
    setPendingCountLoading(true)
    setPendingCountError(null)
    api.listQuestions(spaceId, { view: 'needs_review', limit: 1 }).then(result => {
      if (cancelled || seq !== pendingCountSeqRef.current) return
      setPendingTotal(Number.isFinite(result.total) ? result.total : result.items.length)
    }).catch(err => {
      if (cancelled || seq !== pendingCountSeqRef.current) return
      setPendingCountError(errorMessage(err, '读取待确认数量失败，请刷新重试。'))
      setPendingTotal(null)
    }).finally(() => {
      if (!cancelled && seq === pendingCountSeqRef.current) setPendingCountLoading(false)
    })
    return () => { cancelled = true }
  }, [spaceId, refreshKey, wrongMode])

  React.useEffect(() => {
    const next = searchInput.trim()
    if (next === search) return
    const timer = window.setTimeout(() => setSearch(next), 280)
    return () => window.clearTimeout(timer)
  }, [searchInput, search])

  const rememberSubjects = React.useCallback((list: Array<{ subject?: string }>) => {
    const next = list.map(item => String(item.subject ?? '').trim()).filter(Boolean)
    if (next.length === 0) return
    setObservedSubjects(prev => {
      const seen = new Set(prev)
      let changed = false
      for (const value of next) {
        if (!seen.has(value)) {
          seen.add(value)
          changed = true
        }
      }
      return changed ? [...seen] : prev
    })
  }, [])

  const loadGraph = React.useCallback(() => {
    const sequence = ++graphSequence.current
    api.getGraph(spaceId).then(graph => {
      if (graphSequence.current !== sequence) return
      const next: Record<string, string> = {}
      for (const node of graph.nodes) next[node.id] = node.title
      setNodeTitles(next)
    }).catch(() => { /* Optional metadata: a graph failure never blocks the bank. */ })
  }, [spaceId])

  React.useEffect(() => {
    void loadGraph()
    return () => { graphSequence.current += 1 }
  }, [loadGraph])

  React.useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    const filters: Record<string, unknown> = wrongMode
      ? {
          view: 'wrong', includeRecovered: true,
          search: search || undefined, subject: subject || undefined, type: type || undefined,
          sort, limit: LIST_LIMIT,
        }
      : {
          view: bankTab,
          search: search || undefined, subject: subject || undefined, type: type || undefined,
          sort, limit: LIST_LIMIT,
        }
    api.listQuestions(spaceId, filters).then(result => {
      if (cancelled) return
      setItems(result.items)
      setTotal(result.total)
      setHasLoaded(true)
      setLoading(false)
      rememberSubjects(result.items)
    }).catch(err => {
      if (cancelled) return
      setError(errorMessage(err, '题目加载失败，请检查后台连接后重试。'))
      setLoading(false)
    })
    return () => { cancelled = true }
  }, [spaceId, refreshKey, wrongMode, bankTab, search, subject, type, sort, rememberSubjects])

  const closeDetail = React.useCallback(() => {
    setDetail(null)
    setDetailError(null)
    setDetailBusy(false)
  }, [])
  const closeMenu = React.useCallback(() => setOpenMenuId(null), [])
  const closeEditor = React.useCallback(() => setEditor(null), [])
  const openDetail = React.useCallback((question: Question) => {
    setOpenMenuId(null)
    setDetailError(null)
    setDetail(question)
  }, [])
  const openEdit = React.useCallback((question: Question) => {
    setOpenMenuId(null)
    setEditor({ key: question.id, question })
  }, [])
  const openCreate = React.useCallback(() => {
    setOpenMenuId(null)
    setEditor({ key: `new-${Date.now()}`, question: null })
  }, [])
  const toggleMenu = React.useCallback((id: string) => {
    setOpenMenuId(prev => prev === id ? null : id)
  }, [])
  const clearFilters = React.useCallback(() => {
    setSearchInput('')
    setSearch('')
    setSubject('')
    setType('')
    setSort(defaultSort)
    setOpenMenuId(null)
  }, [defaultSort])

  // Optional navigation intent: e.g. Today or a knowledge node asks this page to open one question.
  React.useEffect(() => {
    const targetId = intent.questionId
    if (!targetId) return
    let cancelled = false
    api.getQuestion(spaceId, targetId).then(question => {
      if (!cancelled) openDetail(question)
    }).catch(() => { /* A stale intent must not block the ordinary bank view. */ })
    return () => { cancelled = true }
  }, [intent.questionId, openDetail, spaceId])

  const handleSaved = React.useCallback((saved: Question, meta: { mode: 'create' | 'edit'; duplicate: boolean }) => {
    setEditor(null)
    if (meta.mode === 'edit') setDetail(prev => prev && prev.id === saved.id ? saved : prev)
    rememberSubjects([saved])
    if (meta.mode === 'create' && !wrongMode) setBankTab('all')
    invalidate()
    void loadGraph()
    if (meta.duplicate) toast('题库里已有同一道题，这次没有重复添加。', 'info')
    else if (meta.mode === 'edit') toast('修改已保存。', 'success')
    else toast('题目已添加到题库。', 'success')
  }, [invalidate, loadGraph, rememberSubjects, toast, wrongMode])

  const toggleArchiveFromCard = React.useCallback(async (question: Question) => {
    if (archiveBusyId) return
    setArchiveBusyId(question.id)
    try {
      const updated = question.status === 'archived'
        ? await api.restoreQuestion(spaceId, question.id)
        : await api.archiveQuestion(spaceId, question.id)
      rememberSubjects([updated])
      invalidate()
      toast(updated.status === 'archived' ? '题目已归档。' : '题目已恢复。', 'success')
    } catch (err) {
      toast(errorMessage(err, '操作失败，请稍后重试。'), 'error')
    } finally {
      setArchiveBusyId(null)
    }
  }, [archiveBusyId, invalidate, rememberSubjects, spaceId, toast])

  const toggleArchiveFromDetail = React.useCallback(async (question: Question) => {
    if (detailBusy) return
    setDetailBusy(true)
    setDetailError(null)
    try {
      const updated = question.status === 'archived'
        ? await api.restoreQuestion(spaceId, question.id)
        : await api.archiveQuestion(spaceId, question.id)
      setDetail(prev => prev && prev.id === updated.id ? updated : prev)
      rememberSubjects([updated])
      invalidate()
      toast(updated.status === 'archived' ? '题目已归档，可在详情中恢复。' : '题目已恢复。', 'success')
    } catch (err) {
      setDetailError(errorMessage(err, question.status === 'archived' ? '恢复失败，请重试。' : '归档失败，请重试。'))
    } finally {
      setDetailBusy(false)
    }
  }, [detailBusy, invalidate, rememberSubjects, spaceId, toast])

  const confirmFromDetail = React.useCallback(async (question: Question) => {
    if (detailBusy) return
    if (question.answerSource === 'ai_conflict') {
      setDetailError('这道题存在答案冲突，请先从两轮候选中采用一个答案，或编辑题目填写答案；不能只改状态。')
      return
    }
    setDetailBusy(true)
    setDetailError(null)
    try {
      const updated = await api.updateQuestion(spaceId, question.id, { status: 'active' })
      const origin = questionOrigin(question)
      const hasAnswer = primaryAnswerText(question).trim().length > 0
      setDetail(prev => prev && prev.id === updated.id ? updated : prev)
      rememberSubjects([updated])
      invalidate()
      const confirmedToast = origin.ai ? '已确认采用这道 AI 生成的题目，可用于测验。' : '已确认采用这道题目，可用于测验。'
      const missingAnswerToast = origin.ai
        ? '已确认采用这道 AI 生成的题目；当前仍缺少确定答案，请先补充答案后再使用。'
        : '已确认采用这道题目；当前仍缺少确定答案，请先补充答案后再使用。'
      toast(hasAnswer ? confirmedToast : missingAnswerToast, 'success')
    } catch (err) {
      setDetailError(errorMessage(err, '确认题目失败，请重试。'))
    } finally { setDetailBusy(false) }
  }, [detailBusy, invalidate, rememberSubjects, spaceId, toast])

  const adoptConflictAnswer = React.useCallback(async (question: Question, candidate: ConflictCandidateKey) => {
    if (question.answerSource !== 'ai_conflict') return
    if (detailBusy || conflictAdoptLockRef.current) return
    const requestSeq = ++conflictAdoptSeqRef.current
    const token = `${question.id}:${candidate}`
    conflictAdoptLockRef.current = token
    setConflictAdopting({ questionId: question.id, candidate })
    setDetailError(null)
    try {
      const updated = await api.adoptConflictAnswer(spaceId, question.id, candidate)
      if (requestSeq !== conflictAdoptSeqRef.current) return
      if (!updated || updated.id !== question.id) {
        throw new Error('采用结果与当前题目不一致，请刷新后重试。')
      }
      setDetail(prev => prev && prev.id === updated.id ? updated : prev)
      setItems(prev => prev.map(item => item.id === updated.id ? updated : item))
      rememberSubjects([updated])
      invalidate()
      toast(`已采用${candidate === 'first' ? '第一轮' : '第二轮'}候选答案，冲突已解决。`, 'success')
      window.setTimeout(() => {
        document.getElementById(`dsl-bank-detail-answer-${question.id}`)?.focus({ preventScroll: true })
      }, 0)
    } catch (err) {
      if (requestSeq === conflictAdoptSeqRef.current) {
        setDetailError(errorMessage(err, '采用候选答案失败，请重试。'))
      }
    } finally {
      if (conflictAdoptLockRef.current === token) conflictAdoptLockRef.current = null
      if (requestSeq === conflictAdoptSeqRef.current) {
        setConflictAdopting(prev => prev && prev.questionId === question.id && prev.candidate === candidate ? null : prev)
      }
    }
  }, [detailBusy, invalidate, rememberSubjects, spaceId, toast])

  const openAutoConfirm = () => {
    if (autoConfirmLockRef.current || !autoConfirmReady(pendingTotal, pendingCountLoading)) return
    setAutoConfirmIncludeConflicts(true)
    setAutoConfirmError(null)
    setAutoConfirmResult(null)
    setAutoConfirmOpen(true)
  }

  const closeAutoConfirm = () => {
    if (autoConfirmBusy || autoConfirmLockRef.current) return
    setAutoConfirmOpen(false)
    setAutoConfirmError(null)
    setAutoConfirmResult(null)
  }

  const runAutoConfirm = async () => {
    if (autoConfirmLockRef.current || autoConfirmBusy || !autoConfirmReady(pendingTotal, pendingCountLoading)) return
    const requestSpaceId = spaceId
    const seq = ++autoConfirmSeqRef.current
    const includeConflicts = autoConfirmIncludeConflicts
    autoConfirmLockRef.current = true
    setAutoConfirmBusy(true)
    setAutoConfirmError(null)
    const openedDetail = detail
    try {
      const result = await api.autoConfirmQuestions(requestSpaceId, includeConflicts)
      if (seq !== autoConfirmSeqRef.current || spaceIdRef.current !== requestSpaceId) return
      if (!isAutoConfirmResult(result)) throw new Error('自动确认返回结果异常，请重试。')
      setAutoConfirmResult(result)
      const summary = autoConfirmSummary(result)
      const warnings = autoConfirmWarnings(result)
      const noProgress = autoConfirmNoProgress(result)
      toast(summary, warnings.length > 0 || noProgress ? 'info' : 'success')
      if (warnings.length > 0) {
        const more = warnings.length > 2 ? `，另有 ${warnings.length - 2} 条警告` : ''
        toast(`自动确认警告：${warnings.slice(0, 2).join('；')}${more}`, 'error')
      }
      invalidate()
      if (openedDetail) {
        const detailId = openedDetail.id
        api.getQuestion(requestSpaceId, detailId).then(fresh => {
          if (seq !== autoConfirmSeqRef.current || spaceIdRef.current !== requestSpaceId) return
          setDetail(prev => prev && prev.id === fresh.id ? fresh : prev)
        }).catch(() => undefined)
      }
    } catch (err: any) {
      if (seq !== autoConfirmSeqRef.current || spaceIdRef.current !== requestSpaceId) return
      const message = errorMessage(err, '自动确认失败，请重试。')
      setAutoConfirmError(message)
      toast(message, 'error')
      // A network error/timeout may still have confirmed some questions on the
      // server; always refresh the pending list and count before offering retry.
      invalidate()
    } finally {
      if (seq === autoConfirmSeqRef.current && spaceIdRef.current === requestSpaceId) {
        autoConfirmLockRef.current = false
        setAutoConfirmBusy(false)
      }
    }
  }

  const reloadDetailQuestion = (questionId: string) => {
    const requestSpaceId = spaceIdRef.current
    const seq = ++detailRefreshSeqRef.current
    api.getQuestion(requestSpaceId, questionId).then(fresh => {
      if (!bankMountedRef.current || spaceIdRef.current !== requestSpaceId || seq !== detailRefreshSeqRef.current) return
      setDetail(prev => prev && prev.id === fresh.id ? fresh : prev)
    }).catch(() => undefined)
  }

  const openQuestionExplanation = (question: Question) => {
    explanationQuestionIdRef.current = question.id
    explanationSpaceIdRef.current = spaceId
    setDetailError(null)
    setDetail(null)
    setExplanationRequest({
      target: { kind: 'question', id: question.id },
      resumeDetail: question,
    })
  }

  const closeQuestionExplanation = () => {
    const resume = explanationRequest?.resumeDetail ?? null
    setExplanationRequest(null)
    if (!resume) return
    // Return to the detail drawer only after the explanation dialog has closed,
    // so two focus-trapping dialogs never overlap. Refresh the question because
    // explanation generation may update derived knowledge evidence.
    setDetail(resume)
    reloadDetailQuestion(resume.id)
  }

  const handleQuestionExplanationGenerated = () => {
    if (!bankMountedRef.current || explanationSpaceIdRef.current !== spaceIdRef.current) return
    invalidate()
    loadGraph()
    // If the modal was closed while generating, the drawer was already reopened
    // with an early snapshot. Reload it now that knowledge/evidence has landed.
    const questionId = explanationQuestionIdRef.current
    if (questionId && detailRef.current?.id === questionId) reloadDetailQuestion(questionId)
  }

  const loadQuestionDeleteImpact = React.useCallback((question: Question, restoreDetail: boolean) => {
    const seq = ++questionDeleteSeqRef.current
    const requestSpaceId = spaceId
    setQuestionDelete({ question, impact: null, loading: true, error: null, deleting: false, restoreDetail })
    api.getQuestionDeleteImpact(requestSpaceId, question.id).then(impact => {
      if (seq !== questionDeleteSeqRef.current) return
      if (!impact || impact.questionId !== question.id) {
        setQuestionDelete(prev => prev && prev.question.id === question.id
          ? { ...prev, loading: false, error: '删除影响数据与当前题目不一致，请重试检查。' }
          : prev)
        return
      }
      setQuestionDelete(prev => prev && prev.question.id === question.id
        ? { ...prev, impact, loading: false, error: null }
        : prev)
    }).catch(err => {
      if (seq !== questionDeleteSeqRef.current) return
      setQuestionDelete(prev => prev && prev.question.id === question.id
        ? { ...prev, loading: false, error: errorMessage(err, '读取题目删除影响失败，请重试。') }
        : prev)
    })
  }, [spaceId])

  const openQuestionDelete = React.useCallback((question: Question, restoreDetail: boolean) => {
    if (questionDeleteLockRef.current) return
    setOpenMenuId(null)
    if (restoreDetail) {
      setDetail(null)
      setDetailError(null)
      setDetailBusy(false)
    }
    loadQuestionDeleteImpact(question, restoreDetail)
  }, [loadQuestionDeleteImpact])

  const retryQuestionDeleteImpact = React.useCallback(() => {
    if (!questionDelete || questionDelete.loading || questionDelete.deleting || questionDeleteLockRef.current) return
    loadQuestionDeleteImpact(questionDelete.question, questionDelete.restoreDetail)
  }, [loadQuestionDeleteImpact, questionDelete])

  const closeQuestionDelete = React.useCallback(() => {
    if (questionDelete?.deleting || questionDeleteLockRef.current) return
    const restore = questionDelete?.restoreDetail ? questionDelete.question : null
    questionDeleteSeqRef.current += 1
    setQuestionDelete(null)
    if (restore) {
      setDetail(restore)
      setDetailError(null)
      setDetailBusy(false)
    }
  }, [questionDelete])

  const confirmQuestionDelete = React.useCallback(async () => {
    const target = questionDelete
    if (!target || !target.impact || target.loading || target.deleting || questionDeleteLockRef.current) return
    if (!questionDeleteDecision(target.impact).allowed) return
    const seq = questionDeleteSeqRef.current
    const requestSpaceId = spaceId
    questionDeleteLockRef.current = true
    setQuestionDelete(prev => prev && prev.question.id === target.question.id
      ? { ...prev, deleting: true, error: null }
      : prev)
    try {
      const result = await api.deleteQuestion(requestSpaceId, target.question.id)
      if (seq !== questionDeleteSeqRef.current) return
      if (!result || result.ok !== true || result.questionId !== target.question.id) {
        throw new Error('删除结果异常，题目可能尚未删除；请关闭后刷新确认。')
      }
      questionDeleteSeqRef.current += 1
      setQuestionDelete(null)
      setDetail(prev => prev && prev.id === target.question.id ? null : prev)
      setDetailError(null)
      setDetailBusy(false)
      setOpenMenuId(prev => prev === target.question.id ? null : prev)
      const wasListed = items.some(item => item.id === target.question.id)
      setItems(prev => prev.filter(item => item.id !== target.question.id))
      if (wasListed) setTotal(prev => Math.max(0, prev - 1))
      invalidate()
      toast(questionDeleteSuccessToast(result), 'success')
    } catch (err) {
      if (seq !== questionDeleteSeqRef.current) return
      setQuestionDelete(prev => prev && prev.question.id === target.question.id
        ? { ...prev, deleting: false, error: errorMessage(err, '删除题目失败，请稍后重试。') }
        : prev)
    } finally {
      questionDeleteLockRef.current = false
    }
  }, [invalidate, items, questionDelete, spaceId, toast])

  const subjects = React.useMemo(() => {
    const out: string[] = []
    const seen = new Set<string>()
    const add = (value?: string) => {
      const next = String(value ?? '').trim()
      if (next && !seen.has(next)) {
        seen.add(next)
        out.push(next)
      }
    }
    for (const value of observedSubjects) add(value)
    for (const question of items) add(question.subject)
    add(subject)
    return out
  }, [observedSubjects, items, subject])

  const pendingItems = React.useMemo(() => wrongMode ? items.filter(isPendingWrong) : [], [items, wrongMode])
  const recoveredItems = React.useMemo(() => wrongMode ? items.filter(isRecoveredWrong) : [], [items, wrongMode])
  const visibleItems = wrongMode ? (wrongTab === 'pending' ? pendingItems : recoveredItems) : items
  const displayTotal = wrongMode ? visibleItems.length : total
  const queryFiltered = search.trim() !== '' || subject !== '' || type !== ''
  const filtersActive = searchInput.trim() !== '' || queryFiltered || sort !== defaultSort
  const state: 'loading' | 'error' | 'empty' | 'ready' = error
    ? 'error'
    : loading && visibleItems.length === 0
      ? 'loading'
      : visibleItems.length === 0
        ? 'empty'
        : 'ready'
  const showHeaderActions = !error && items.length > 0
  const showWrongCounts = wrongMode && !error && hasLoaded
  const countPlaceholder = error
    ? '暂时无法显示题数'
    : loading && items.length === 0
      ? '正在读取题目…'
      : null

  const startWrongQuiz = () => {
    const count = Math.min(settings.defaultQuestionCount, pendingItems.length || 5)
    navigate('quiz', {
      quizPrefill: {
        mode: 'basic',
        wrongFirst: true,
        count,
        timeLimitSec: settings.defaultTimeLimitSec,
        subject: subject || undefined,
      },
    })
  }

  const headerActions = showHeaderActions ? (
    wrongMode ? (
      <Button variant="primary" icon="quiz" onClick={startWrongQuiz}>错题小测</Button>
    ) : (
      <>
        <Button variant="secondary" icon="upload" onClick={() => navigate('import')}>导入资料</Button>
        <Button variant="primary" icon="plus" onClick={openCreate}>新建题目</Button>
      </>
    )
  ) : undefined

  let emptyBody: React.ReactNode = null
  let emptyExtraClass: string | undefined
  if (!wrongMode) {
    if (bankTab === 'all' && !queryFiltered) {
      emptyBody = (
        <EmptyState
          icon="bank"
          title="题库还是空的"
          description="先新建一道题，或者导入笔记、PDF、表格，把资料整理成可练习的题目。"
        >
          <div className="dsl-bank-empty-actions">
            <Button variant="primary" icon="plus" onClick={openCreate}>新建题目</Button>
            <Button variant="secondary" icon="upload" onClick={() => navigate('import')}>导入资料</Button>
          </div>
        </EmptyState>
      )
    } else if (queryFiltered) {
      emptyBody = (
        <EmptyState icon="search" title="没有找到匹配的题目" description="换个关键词，或清除当前筛选再试试。">
          <div className="dsl-bank-empty-actions">
            <Button variant="primary" icon="refresh" onClick={clearFilters}>清除筛选</Button>
            <Button variant="secondary" icon="plus" onClick={openCreate}>新建题目</Button>
          </div>
        </EmptyState>
      )
    } else if (bankTab === 'archived') {
      emptyBody = (
        <EmptyState
          icon="layers"
          title="还没有已归档的题目"
          description="归档不会删除作答记录；归档的题目会保留在这里，可随时恢复。"
        >
          <div className="dsl-bank-empty-actions">
            <Button variant="primary" icon="list" onClick={() => { setBankTab('all'); setOpenMenuId(null) }}>查看全部</Button>
            <Button variant="secondary" icon="plus" onClick={openCreate}>新建题目</Button>
          </div>
        </EmptyState>
      )
    } else {
      const isAi = bankTab === 'ai'
      emptyBody = (
        <EmptyState
          icon={isAi ? 'sparkles' : 'flag'}
          title={isAi ? '还没有 AI 生成的题目' : '没有待确认的题目'}
          description={isAi ? 'AI 生成的题目会集中出现在这里，方便统一查看。' : '需要确认的题目会集中出现在这里，方便复查。'}
        >
          <div className="dsl-bank-empty-actions">
            <Button variant="primary" icon="list" onClick={() => { setBankTab('all'); setOpenMenuId(null) }}>查看全部</Button>
            <Button variant="secondary" icon="plus" onClick={openCreate}>新建题目</Button>
          </div>
        </EmptyState>
      )
    }
  } else if (items.length === 0 && !queryFiltered) {
    emptyBody = (
      <EmptyState
        icon="wrong"
        title="错题库还是空的"
        description="答错的题会自动收进错题库，不需要手动添加。也可以先去题库挑几道题练练，或导入资料开始积累。"
      >
        <div className="dsl-bank-empty-actions">
          <Button variant="primary" icon="bank" onClick={() => navigate('bank')}>去题库</Button>
          <Button variant="secondary" icon="upload" onClick={() => navigate('import')}>导入资料</Button>
        </div>
      </EmptyState>
    )
  } else if (items.length === 0) {
    emptyBody = (
      <EmptyState icon="search" title="没有找到符合条件的错题" description="换个关键词，或清除筛选后再看看。">
        <div className="dsl-bank-empty-actions">
          <Button variant="primary" icon="refresh" onClick={clearFilters}>清除筛选</Button>
          <Button variant="secondary" icon="bank" onClick={() => navigate('bank')}>去题库</Button>
        </div>
      </EmptyState>
    )
  } else if (wrongTab === 'pending') {
    emptyExtraClass = 'dsl-bank-empty--cleared'
    emptyBody = (
      <EmptyState
        icon="check"
        title="待攻克的错题已经清空"
        description="已攻克的题目仍可回看；也可以去题库继续练习，让新的错题自然收进来。"
      >
        <div className="dsl-bank-empty-actions">
          <Button variant="secondary" icon="check" onClick={() => { setWrongTab('recovered'); setOpenMenuId(null) }}>
            查看已攻克（{recoveredItems.length}）
          </Button>
          <Button variant="ghost" icon="bank" onClick={() => navigate('bank')}>去题库</Button>
        </div>
      </EmptyState>
    )
  } else {
    emptyBody = (
      <EmptyState
        icon="wrong"
        title="还没有已攻克的错题"
        description="再练一题，把待攻克的题慢慢变成已攻克。"
      >
        <div className="dsl-bank-empty-actions">
          <Button variant="secondary" icon="wrong" onClick={() => { setWrongTab('pending'); setOpenMenuId(null) }}>
            返回待攻克（{pendingItems.length}）
          </Button>
          <Button variant="ghost" icon="bank" onClick={() => navigate('bank')}>去题库</Button>
        </div>
      </EmptyState>
    )
  }

  const wrongTabOptions = WRONG_TABS.map(tab => ({
    ...tab,
    count: showWrongCounts ? (tab.value === 'pending' ? pendingItems.length : recoveredItems.length) : undefined,
  }))
  const showAutoConfirmEntry = !wrongMode && bankTab === 'needs_review' && pendingTotal !== null && pendingTotal > 0
  const autoConfirmWarningList = autoConfirmResult ? autoConfirmWarnings(autoConfirmResult) : []
  const autoConfirmNoProgressResult = autoConfirmResult ? autoConfirmNoProgress(autoConfirmResult) : false

  return (
    <div className={cx('dsl-bank', wrongMode && 'dsl-bank--wrong')} data-state={state}>
      <div className="dsl-bank-head">
        <PageHeader
          eyebrow={wrongMode ? 'MISTAKE BOOK' : 'QUESTION BANK'}
          title={wrongMode ? '错题库' : '题库'}
          description={wrongMode ? (
            <span className="dsl-bank-wrong-desc">
              <span>答错的题会自动收进这里。重练并攻克它们，把薄弱点一点点补上。</span>
              <Badge tone="error" icon="wrong">自动收录</Badge>
            </span>
          ) : '把做过的题、容易忘的点和重要方法收在一起，随时回看、修订与练习。'}
          actions={headerActions}
        />
      </div>

      <div className="dsl-bank-viewbar">
        {wrongMode ? (
          <Segmented<WrongTab>
            className="dsl-bank-tabs dsl-segmented--error"
            ariaLabel="错题攻克状态"
            value={wrongTab}
            options={wrongTabOptions}
            onChange={next => { setWrongTab(next); setOpenMenuId(null) }}
          />
        ) : (
          <Segmented<BankTab>
            className="dsl-bank-tabs"
            ariaLabel="题库视图"
            value={bankTab}
            options={[...BANK_TABS]}
            onChange={next => { setBankTab(next); setOpenMenuId(null) }}
          />
        )}
        <span className="dsl-bank-viewhint">
          <Icon name="info" size={14} />
          {wrongMode ? '错题小测会优先抽取待攻克题目' : '按题型、科目与关键词快速定位题目'}
        </span>
      </div>

      {!wrongMode && bankTab === 'needs_review' && pendingCountError ? (
        <InlineNotice
          tone="error"
          icon="alert"
          action={<Button size="sm" variant="secondary" icon="refresh" onClick={() => invalidate()}>重试</Button>}
        >
          待确认统计暂不可用：{pendingCountError}
        </InlineNotice>
      ) : null}

      {showAutoConfirmEntry ? (
        <section className="dsl-bank-auto-entry" aria-labelledby="dsl-bank-auto-entry-title">
          <div className="dsl-bank-auto-entry-main">
            <span className="dsl-bank-auto-entry-icon" aria-hidden="true"><Icon name="sparkles" size={18} /></span>
            <div>
              <h2 id="dsl-bank-auto-entry-title" className="dsl-bank-auto-entry-title">AI 一键自动确认</h2>
              <p className="dsl-bank-auto-entry-copy">
                处理当前标签下全部待确认题（{pendingTotal} 题），不受下方搜索、科目、题型筛选影响。已通过 AI 双解校验的题直接确认；冲突题可选 AI 复核，只有高置信且通过校验才会自动确认。
              </p>
            </div>
          </div>
          <div className="dsl-bank-auto-entry-actions">
            <Button
              variant="primary"
              icon="sparkles"
              onClick={openAutoConfirm}
              disabled={!autoConfirmReady(pendingTotal, pendingCountLoading)}
              title="处理当前标签下全部待确认题，不受搜索、科目、题型筛选影响"
            >
              {autoConfirmButtonLabel(pendingTotal)}
            </Button>
            <span className="dsl-bank-auto-entry-note">默认同时 AI 复核冲突题，可在弹窗中关闭</span>
          </div>
        </section>
      ) : null}

      <div className="dsl-bank-toolbar">
        <div className="dsl-bank-toolbar-top">
          <div className="dsl-bank-search dsl-input-icon" role="search">
            <Icon name="search" size={16} />
            <input
              type="search"
              className="dsl-input dsl-bank-search-input"
              value={searchInput}
              onChange={event => setSearchInput(event.target.value)}
              placeholder="搜索题干、答案、标签或来源…"
              aria-label="搜索题目"
              autoComplete="off"
            />
            {searchInput ? (
              <IconButton
                icon="close"
                label="清除搜索"
                size="sm"
                className="dsl-bank-search-clear"
                onClick={() => { setSearchInput(''); setSearch('') }}
              />
            ) : null}
          </div>
          <div className="dsl-bank-controls">
            <label className="dsl-bank-control">
              <span className="dsl-bank-control-label">题型</span>
              <select
                className="dsl-select dsl-input dsl-bank-select"
                value={type}
                onChange={event => { setType(event.target.value); setOpenMenuId(null) }}
                aria-label="按题型筛选"
              >
                <option value="">全部题型</option>
                {TYPE_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </label>
            <label className="dsl-bank-control">
              <span className="dsl-bank-control-label">排序</span>
              <select
                className="dsl-select dsl-input dsl-bank-select"
                value={sort}
                onChange={event => { setSort(event.target.value as SortKey); setOpenMenuId(null) }}
                aria-label="题目排序"
              >
                {SORT_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </label>
          </div>
        </div>

        <div className="dsl-bank-subjects-row">
          <span className="dsl-bank-filter-label"><Icon name="filter" size={13} /> 科目</span>
          <div className="dsl-bank-subjects" role="group" aria-label="按主题筛选">
            <button
              type="button"
              className={cx('dsl-bank-chip', !subject && 'is-active')}
              aria-pressed={!subject}
              onClick={() => { setSubject(''); setOpenMenuId(null) }}
            >
              全部主题
            </button>
            {subjects.map(item => (
              <button
                key={item}
                type="button"
                className={cx('dsl-bank-chip', subject === item && 'is-active')}
                aria-pressed={subject === item}
                title={item}
                onClick={() => { setSubject(prev => prev === item ? '' : item); setOpenMenuId(null) }}
              >
                {item}
              </button>
            ))}
          </div>
        </div>

        <div className="dsl-bank-toolbar-meta">
          <div className="dsl-bank-count" aria-live="polite">
            {countPlaceholder ?? (
              <>
                共 <strong>{displayTotal}</strong> 题
                {loading ? <span className="dsl-bank-updating"> · 正在更新…</span> : null}
              </>
            )}
          </div>
          {filtersActive ? (
            <Button variant="ghost" size="sm" icon="refresh" onClick={clearFilters}>清除筛选</Button>
          ) : null}
        </div>
      </div>

      <div className="dsl-bank-content" data-state={state}>
        {state === 'loading' ? <BankSkeleton /> : null}

        {state === 'error' ? (
          <div className="dsl-bank-load-error">
            <InlineNotice
              tone="error"
              icon="alert"
              action={<Button variant="secondary" size="sm" icon="refresh" onClick={() => invalidate()}>重试</Button>}
            >
              <strong>题目加载失败</strong>
              <span>{error}</span>
            </InlineNotice>
          </div>
        ) : null}

        {state === 'empty' ? (
          <div className={cx('dsl-bank-empty', emptyExtraClass)}>{emptyBody}</div>
        ) : null}

        {state === 'ready' ? (
          <div
            className={cx('dsl-bank-grid', loading && 'is-updating')}
            role="list"
            aria-label={wrongMode ? '错题列表' : '题目列表'}
            aria-busy={loading ? 'true' : undefined}
          >
            {visibleItems.map(question => (
              <QuestionCard
                key={question.id}
                question={question}
                nodeTitles={nodeTitles}
                wrongMode={wrongMode}
                menuOpen={openMenuId === question.id}
                archiveBusy={archiveBusyId === question.id}
                onToggleMenu={toggleMenu}
                onCloseMenu={closeMenu}
                onOpen={openDetail}
                onEdit={openEdit}
                onToggleArchive={toggleArchiveFromCard}
                onDelete={question => openQuestionDelete(question, false)}
              />
            ))}
          </div>
        ) : null}
      </div>

      <Modal
        open={autoConfirmOpen}
        onClose={closeAutoConfirm}
        title="AI 一键自动确认"
        description="只处理当前标签下全部待确认题，不受搜索、科目、题型筛选影响。"
        icon="sparkles"
        size="md"
        footer={autoConfirmResult ? (
          <Button variant="secondary" onClick={closeAutoConfirm}>关闭</Button>
        ) : (
          <>
            <Button variant="secondary" onClick={closeAutoConfirm} disabled={autoConfirmBusy}>取消</Button>
            <Button
              variant="primary"
              icon={autoConfirmError ? 'refresh' : 'sparkles'}
              loading={autoConfirmBusy}
              disabled={autoConfirmBusy || !autoConfirmReady(pendingTotal, pendingCountLoading)}
              onClick={() => void runAutoConfirm()}
            >
              {autoConfirmError ? '重试自动确认' : (autoConfirmIncludeConflicts ? '开始自动确认' : '仅确认已校验题')}
            </Button>
          </>
        )}
      >
        {autoConfirmResult ? (
          <div className="dsl-bank-auto-body">
            <InlineNotice
              tone={autoConfirmWarningList.length > 0 ? 'warn' : autoConfirmNoProgressResult ? 'info' : 'success'}
              icon={autoConfirmWarningList.length > 0 ? 'alert' : autoConfirmNoProgressResult ? 'info' : 'check'}
            >
              {autoConfirmNoProgressResult ? '本次未自动确认题目；' : ''}{autoConfirmSummary(autoConfirmResult)}
            </InlineNotice>
            {autoConfirmWarningList.length > 0 ? (
              <div className="dsl-bank-auto-warnings" role="alert">
                {autoConfirmWarningList.map((warning, index) => (
                  <div key={`${index}-${warning}`}><Icon name="alert" size={14} /><span>{warning}</span></div>
                ))}
              </div>
            ) : null}
            <p className="dsl-bank-auto-muted">正在刷新当前标签下的待确认列表与计数；仍待确认的题目可逐个打开查看。</p>
          </div>
        ) : (
          <div className="dsl-bank-auto-body">
            <div className="dsl-bank-auto-stage">
              <h3>已通过 AI 双解校验的题</h3>
              <p>直接确认并转正，不再额外调用 AI，也不消耗每日 AI 额度。</p>
            </div>
            <div className={cx('dsl-bank-auto-stage', !autoConfirmIncludeConflicts && 'is-skipped')}>
              <h3>冲突题（AI 复核裁决）</h3>
              <p>AI 复核会消耗每日 AI 额度；只有高置信且通过校验才会写入答案并自动确认，其余继续保留待确认。</p>
            </div>
            <label className={cx('dsl-bank-auto-option', autoConfirmBusy && 'is-disabled')}>
              <input
                type="checkbox"
                checked={autoConfirmIncludeConflicts}
                onChange={event => setAutoConfirmIncludeConflicts(event.target.checked)}
                disabled={autoConfirmBusy}
              />
              <span>
                <strong>同时 AI 复核冲突题</strong>
                <small>默认开启；关闭后仅确认已校验题，冲突题保持原样且不调用 AI。</small>
              </span>
            </label>
            <div className="dsl-bank-auto-count">
              当前标签下待确认：<strong>{pendingTotal ?? '—'} 题</strong>（不随下方搜索、科目、题型筛选变化）
            </div>
            <InlineNotice tone="warn" icon="clock">
              执行可能需要一点时间，请勿重复点击；处理期间按钮与关闭操作会被禁用。只有高置信且通过校验的冲突裁决才会自动确认，其余保留待确认。
            </InlineNotice>
            {autoConfirmError ? <InlineNotice tone="error" icon="alert">{autoConfirmError}</InlineNotice> : null}
          </div>
        )}
      </Modal>

      {detail ? (
        <QuestionDetailDrawer
          question={detail}
          nodeTitles={nodeTitles}
          wrongMode={wrongMode}
          busy={detailBusy}
          conflictAdopting={conflictAdopting && conflictAdopting.questionId === detail.id ? conflictAdopting.candidate : null}
          error={detailError}
          onClose={closeDetail}
          onEdit={openEdit}
          onToggleArchive={toggleArchiveFromDetail}
          onConfirm={confirmFromDetail}
          onDelete={question => openQuestionDelete(question, true)}
          onAdoptConflict={adoptConflictAnswer}
          onExplain={openQuestionExplanation}
        />
      ) : null}

      {explanationRequest ? (
        <ExplanationModal
          key={explanationTargetKey(explanationRequest.target)}
          spaceId={spaceId}
          target={explanationRequest.target}
          subject={explanationRequest.resumeDetail.subject}
          questionType={explanationRequest.resumeDetail.type}
          onClose={closeQuestionExplanation}
          onGenerated={handleQuestionExplanationGenerated}
        />
      ) : null}

      {questionDelete ? (
        <QuestionDeleteModal
          state={questionDelete}
          onClose={closeQuestionDelete}
          onRetryImpact={retryQuestionDeleteImpact}
          onConfirm={() => void confirmQuestionDelete()}
        />
      ) : null}

      {editor ? (
        <QuestionEditor
          key={editor.key}
          question={editor.question}
          spaceId={spaceId}
          defaultSubject={subject || ''}
          subjects={subjects}
          nodeTitles={nodeTitles}
          onCancel={closeEditor}
          onSaved={handleSaved}
        />
      ) : null}
    </div>
  )
}

export function BankPage({ wrongMode = false }: { wrongMode?: boolean }) {
  const { activeSpace } = useDsl()
  return (
    <>
      <style>{css}</style>
      <BankWorkspace
        key={`${activeSpace.id}:${wrongMode ? 'wrong' : 'bank'}`}
        spaceId={activeSpace.id}
        wrongMode={wrongMode}
      />
    </>
  )
}
