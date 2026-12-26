import type {
  Attempt, Confidence, KnowledgeNode, MasteryBand, MasteryEvidence, MasteryView, Question, WrongState,
} from './types.ts'
import { deriveWrongState } from './grading.ts'

export interface MasteryParams {
  /** Beta prior pseudo-counts; prior mean = alpha / (alpha + beta) = 0.5. */
  priorAlpha: number
  priorBeta: number
  halfLifeDays: number
  /** Weight multiplier lost for each hint used. */
  hintPenalty: number
  /** Lowest weight a heavily hinted attempt can reach. */
  minHintWeight: number
  /** Evidence older than roughly ten half-lives no longer vanishes completely. */
  minDecay: number
}

export const DEFAULT_MASTERY_PARAMS: MasteryParams = {
  priorAlpha: 1.2,
  priorBeta: 1.2,
  halfLifeDays: 30,
  hintPenalty: 0.18,
  minHintWeight: 0.32,
  minDecay: 0.18,
}

export const MASTERY_STOPS: Array<{ at: number; color: string; soft: string }> = [
  { at: 0, color: '#D2584B', soft: 'rgba(210,88,75,.16)' },
  { at: 45, color: '#D2584B', soft: 'rgba(210,88,75,.16)' },
  { at: 62, color: '#D99945', soft: 'rgba(217,153,69,.18)' },
  { at: 80, color: '#9BAE55', soft: 'rgba(155,174,85,.18)' },
  { at: 100, color: '#2F9476', soft: 'rgba(47,148,118,.18)' },
]

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '')
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
}

/** Continuous red → amber → lime → jade color; the band is only a label, not a hard step. */
export function masteryColor(value: number): { color: string; soft: string; band: MasteryBand } {
  const v = Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0))
  let left = MASTERY_STOPS[0]!
  let right = MASTERY_STOPS[MASTERY_STOPS.length - 1]!
  for (let i = 0; i < MASTERY_STOPS.length - 1; i++) {
    if (v >= MASTERY_STOPS[i]!.at && v <= MASTERY_STOPS[i + 1]!.at) {
      left = MASTERY_STOPS[i]!
      right = MASTERY_STOPS[i + 1]!
      break
    }
  }
  const span = Math.max(1e-9, right.at - left.at)
  const t = Math.max(0, Math.min(1, (v - left.at) / span))
  const a = hexToRgb(left.color)
  const b = hexToRgb(right.color)
  const rgb = a.map((x, i) => Math.round(x + (b[i]! - x) * t))
  const color = `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`
  const soft = `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, .16)`
  const band: MasteryBand = v < 45 ? 'red' : v < 62 ? 'orange' : v < 80 ? 'lime' : 'green'
  return { color, soft, band }
}

export function masteryLabel(band: MasteryBand): string {
  switch (band) {
    case 'red': return '待巩固'
    case 'orange': return '在进步'
    case 'lime': return '接近掌握'
    case 'green': return '已掌握'
    default: return '暂无证据'
  }
}

export function evidenceWeight(
  attempt: Pick<Attempt, 'confidence' | 'hintsUsed' | 'score' | 'correct' | 'gradedBy' | 'createdAt'>,
  question: Pick<Question, 'difficulty'>,
  now: number | string,
  params: MasteryParams = DEFAULT_MASTERY_PARAMS,
): number {
  if (attempt.gradedBy === 'pending') return 0
  const diff = Math.max(1, Math.min(5, Number(question.difficulty) || 3))
  const diffWeight = 0.62 + 0.38 * (diff / 5)
  const hints = Math.max(0, Math.trunc(Number(attempt.hintsUsed) || 0))
  const hintWeight = Math.max(params.minHintWeight, 1 - params.hintPenalty * hints)
  const ok = Number(attempt.score) >= 0.5
  let confWeight = 1
  if (attempt.confidence === 'guess') confWeight = ok ? 0.78 : 0.82
  else if (attempt.confidence === 'unsure') confWeight = ok ? 0.92 : 0.95
  else if (attempt.confidence === 'sure' && !ok) confWeight = 1.08
  const nowMs = typeof now === 'number' ? now : Date.parse(now)
  const at = Date.parse(attempt.createdAt)
  const ageDays = Number.isFinite(at) && Number.isFinite(nowMs) ? Math.max(0, (nowMs - at) / 86_400_000) : 0
  const decay = Math.max(params.minDecay, 0.5 ** (ageDays / Math.max(1, params.halfLifeDays)))
  return Math.max(0, diffWeight * hintWeight * confWeight * decay)
}

function bandFor(value: number): MasteryBand {
  return value < 45 ? 'red' : value < 62 ? 'orange' : value < 80 ? 'lime' : 'green'
}

function emptyMastery(node: KnowledgeNode, nowIso: string): MasteryView {
  const base = masteryColor(50)
  return {
    nodeId: node.id, spaceId: node.spaceId, value: 50, alpha: DEFAULT_MASTERY_PARAMS.priorAlpha,
    beta: DEFAULT_MASTERY_PARAMS.priorBeta, evidenceCount: 0, confidence: 0, band: 'none',
    color: '#9AA39F', colorSoft: 'rgba(154,163,159,.14)', redFlag: false, wrongCount: 0,
    updatedAt: nowIso, label: '暂无证据',
  }
}

export interface ComputeMasteryInput {
  nodes: KnowledgeNode[]
  questions: Question[]
  attempts: Attempt[]
  now?: number | string
  params?: Partial<MasteryParams>
  /** Optional precomputed wrong states keyed by question id. */
  wrongStates?: Record<string, WrongState>
}

/** Compute every node's cached mastery view from the immutable evidence (attempts × question↔node links). */
export function computeMastery(input: ComputeMasteryInput): Record<string, MasteryView> {
  const params: MasteryParams = { ...DEFAULT_MASTERY_PARAMS, ...(input.params ?? {}) }
  const nowMs = input.now === undefined ? Date.now() : (typeof input.now === 'number' ? input.now : Date.parse(input.now))
  const nowIso = new Date(nowMs).toISOString()
  const qById = new Map(input.questions.map(q => [q.id, q]))
  const nodeById = new Map(input.nodes.map(n => [n.id, n]))
  const byQuestion = new Map<string, Attempt[]>()
  for (const a of input.attempts) {
    if (a.gradedBy === 'pending') continue
    const list = byQuestion.get(a.questionId)
    if (list) list.push(a)
    else byQuestion.set(a.questionId, [a])
  }
  const wrongByQuestion: Record<string, WrongState> = input.wrongStates ?? {}
  for (const [qid, list] of byQuestion) {
    if (!wrongByQuestion[qid]) wrongByQuestion[qid] = deriveWrongState(list)
  }
  const state = new Map<string, { alpha: number; beta: number; evidence: number; red: boolean; wrong: number; last?: string }>()
  for (const node of input.nodes) {
    state.set(node.id, { alpha: params.priorAlpha, beta: params.priorBeta, evidence: 0, red: false, wrong: 0 })
  }
  const allAttempts = [...input.attempts]
    .filter(a => a.gradedBy !== 'pending')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  for (const attempt of allAttempts) {
    const q = qById.get(attempt.questionId)
    if (!q) continue
    const w = evidenceWeight(attempt, q, nowMs, params)
    if (w <= 0) continue
    for (const nodeId of q.knowledgeNodeIds) {
      const node = nodeById.get(nodeId)
      if (!node || node.kind !== 'concept' || node.status === 'pending') continue
      const s = state.get(nodeId)!
      s.evidence += 1
      if (!s.last || attempt.createdAt > s.last) s.last = attempt.createdAt
      const score = Math.max(0, Math.min(1, Number(attempt.score) || 0))
      if (score >= 0.5) {
        s.alpha += w * (0.5 + 0.5 * score)
      } else {
        s.beta += w * (1 - score)
      }
    }
  }
  const out: Record<string, MasteryView> = {}
  for (const node of input.nodes) {
    if (node.kind !== 'concept') continue
    const s = state.get(node.id)!
    if (s.evidence === 0) {
      out[node.id] = emptyMastery(node, nowIso)
      continue
    }
    let wrongFlag = false
    let wrongCount = 0
    for (const q of input.questions) {
      if (!q.knowledgeNodeIds.includes(node.id)) continue
      const ws = wrongByQuestion[q.id]
      if (ws && ws.unresolved) { wrongFlag = true; wrongCount += 1 }
    }
    const value = Math.max(0, Math.min(100, (s.alpha / (s.alpha + s.beta)) * 100))
    const c = masteryColor(value)
    const body: MasteryView = {
      nodeId: node.id, spaceId: node.spaceId, value: Math.round(value * 10) / 10,
      alpha: s.alpha, beta: s.beta, evidenceCount: s.evidence,
      confidence: Math.round((s.evidence / (s.evidence + 3)) * 100) / 100,
      band: bandFor(value), color: c.color, colorSoft: c.soft,
      redFlag: wrongFlag, wrongCount,
      updatedAt: nowIso, label: masteryLabel(bandFor(value)),
    }
    if (s.last) body.lastEvidenceAt = s.last
    out[node.id] = body
  }
  return out
}

export interface MasteryEvidenceContext {
  attempt: Attempt
  question: Question
  /** Mastery after this single attempt was added, for display. */
  nodeId: string
}

/** Explainable evidence list for the knowledge drawer. */
export function buildMasteryEvidence(input: ComputeMasteryInput, nodeId: string): MasteryEvidence[] {
  const params: MasteryParams = { ...DEFAULT_MASTERY_PARAMS, ...(input.params ?? {}) }
  const nowMs = input.now === undefined ? Date.now() : (typeof input.now === 'number' ? input.now : Date.parse(input.now))
  const qById = new Map(input.questions.map(q => [q.id, q]))
  const sorted = [...input.attempts]
    .filter(a => a.gradedBy !== 'pending')
    .filter(a => qById.get(a.questionId)?.knowledgeNodeIds.includes(nodeId))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  const rows: MasteryEvidence[] = []
  let alpha = params.priorAlpha
  let beta = params.priorBeta
  for (const a of sorted) {
    const q = qById.get(a.questionId)
    if (!q) continue
    const weight = evidenceWeight(a, q, nowMs, params)
    const before = (alpha / (alpha + beta)) * 100
    const ok = Number(a.score) >= 0.5
    if (ok) alpha += weight * (0.5 + 0.5 * a.score)
    else beta += weight * (1 - a.score)
    const after = (alpha / (alpha + beta)) * 100
    rows.push({
      attemptId: a.id, questionId: a.questionId, questionContent: q.content.slice(0, 180),
      correct: ok, score: a.score, weight: Math.round(weight * 1000) / 1000,
      confidence: a.confidence, hintsUsed: a.hintsUsed, difficulty: q.difficulty,
      createdAt: a.createdAt, effect: Math.round((after - before) * 10) / 10,
      reason: a.confidence === 'sure' && !ok
        ? '自信但答错（假会信号）'
        : ok
          ? (a.hintsUsed > 0 ? '借助提示答对' : '独立答对')
          : (a.confidence === 'guess' ? '不确定且答错' : '答错'),
    })
  }
  return rows.reverse()
}

/** Convenience for Host: wrong state for every question touched by attempts. */
export function wrongStatesByQuestion(attempts: Attempt[]): Record<string, WrongState> {
  const bucket = new Map<string, Attempt[]>()
  for (const a of attempts) {
    const arr = bucket.get(a.questionId)
    if (arr) arr.push(a)
    else bucket.set(a.questionId, [a])
  }
  const out: Record<string, WrongState> = {}
  for (const [qid, list] of bucket) out[qid] = deriveWrongState(list)
  return out
}

export function safeConfidence(v: unknown): Confidence | undefined {
  return v === 'sure' || v === 'unsure' || v === 'guess' ? v : undefined
}
