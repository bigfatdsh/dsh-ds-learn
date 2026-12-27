import type {
  KnowledgeDeleteImpact, KnowledgeDeleteResult, QuestionDeleteImpact, QuestionDeleteResult,
} from '../../shared/types.ts'

export interface QuestionDeleteMetric {
  key: 'attempts' | 'quizItems' | 'childQuestions' | 'nodeLinks'
  label: string
  value: number
}

export interface QuestionDeleteDecision {
  allowed: boolean
  blockers: string[]
}

export interface KnowledgeDeleteGuidance {
  allowed: boolean
  chunks: number
  answerRefs: number
  blockers: string[]
  notes: string[]
  answerRefNotice: string
  retentionNotice: string
}

export const KNOWLEDGE_DELETE_RETENTION = '只删除这份知识库资料及其分块，不会删除题库题目、知识点、知识树或历史作答。'
export const QUESTION_DELETE_ARCHIVE_HINT = '建议改用“归档”以保留学习历史；归档后仍可恢复。'

function count(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.floor(n)
}

function cleanMessages(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map(item => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean)
}

/** Metrics shown before a permanent question deletion. Labels are intentionally explicit. */
export function questionDeleteMetrics(impact: QuestionDeleteImpact): QuestionDeleteMetric[] {
  return [
    { key: 'attempts', label: '作答次数', value: count(impact.attempts) },
    { key: 'quizItems', label: '被测验引用次数', value: count(impact.quizItems) },
    { key: 'childQuestions', label: '子变式数', value: count(impact.childQuestions) },
    { key: 'nodeLinks', label: '知识点关联数', value: count(impact.nodeLinks) },
  ]
}

/**
 * The server's canDelete flag is authoritative, and attempt/quiz references are a hard client
 * guard as well: deleting such a question would silently destroy learning history.
 */
export function questionDeleteDecision(impact: QuestionDeleteImpact): QuestionDeleteDecision {
  const attempts = count(impact.attempts)
  const quizItems = count(impact.quizItems)
  const blockers = cleanMessages(impact.blockers)
  const allowed = impact.canDelete === true && attempts === 0 && quizItems === 0 && blockers.length === 0
  if (allowed) return { allowed: true, blockers: [] }
  if (blockers.length === 0) {
    if (attempts > 0) blockers.push(`已有 ${attempts} 次作答记录，永久删除会丢失学习历史。`)
    if (quizItems > 0) blockers.push(`被 ${quizItems} 个测验题目引用，永久删除会影响已有测验。`)
    if (blockers.length === 0) blockers.push('当前题目存在阻止永久删除的关联数据。')
  }
  return { allowed: false, blockers }
}

export function questionDeleteSuccessToast(result: QuestionDeleteResult): string {
  const detached = count(result?.detachedChildren)
  return detached > 0
    ? `题目已永久删除，${detached} 个子变式已解除与本题的关联。`
    : '题目已永久删除。'
}

/** Consequences that need to be stated explicitly before an allowed permanent question delete. */
export function questionDeleteConsequenceNotes(impact: QuestionDeleteImpact): string[] {
  const notes: string[] = []
  const nodeLinks = count(impact.nodeLinks)
  const childQuestions = count(impact.childQuestions)
  if (nodeLinks > 0) notes.push(`将同时解除 ${nodeLinks} 个知识点关联。`)
  if (childQuestions > 0) notes.push(`将解除 ${childQuestions} 个子变式的父题引用，子题本身保留。`)
  return notes
}

export function knowledgeDeleteGuidance(impact: KnowledgeDeleteImpact): KnowledgeDeleteGuidance {
  const chunks = count(impact.chunks)
  const answerRefs = count(impact.answerRefs)
  const messages = cleanMessages(impact.messages)
  const allowed = impact.canDelete === true
  const answerRefNotice = answerRefs > 0
    ? `有 ${answerRefs} 处答案出处引用/证据指向这份资料；删除后将清理这些失效的答案出处引用/证据。`
    : '没有答案出处引用这份资料。'
  return {
    allowed,
    chunks,
    answerRefs,
    blockers: allowed ? [] : (messages.length > 0 ? messages : ['当前资料存在阻止删除的关联数据。']),
    notes: allowed ? messages : [],
    answerRefNotice,
    retentionNotice: KNOWLEDGE_DELETE_RETENTION,
  }
}

export function knowledgeDeleteSuccessToast(result: KnowledgeDeleteResult): string {
  const chunks = count(result?.deletedChunks)
  const refs = count(result?.clearedAnswerRefs)
  const base = chunks > 0 ? `已删除知识库资料及 ${chunks} 个分块。` : '已删除知识库资料。'
  return refs > 0 ? `${base}已清理 ${refs} 处失效的答案出处引用/证据。` : base
}
