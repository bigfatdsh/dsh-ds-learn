import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type {
  AttemptAnswer, BootstrapPayload, FileInfo, ImportPreview, ImportCommitResult, KnowledgeEdgeInput,
  KnowledgeNodeInput, QuestionInput, Quiz, QuizConfig, QuizResultItem, QuizSubmission, Space, TodayPayload,
  QuestionType, Question, SessionMeta, KnowledgeDoc, KnowledgeDocSummary, KnowledgeImportResult, KnowledgeSearchHit,
  ImportProposalNode, ImportProposalEdge, ImportProposalQuestion,
  ImportBatch, ImportJobState, ImportJobProgress, ImportAnswerKey,
} from '../shared/types.ts'
import type { LearnRpc, RpcMethod } from '../shared/rpc.ts'
import { MAX_IMPORT_FILE_BYTES } from '../shared/types.ts'
import { renderPdfPages, renderOfficePages, convertImageToPng } from './render.ts'
import { clamp, normalizeTags, nowIso, pickSubjectColor } from '../shared/util.ts'
import { LearnError, LearnStore } from './store.ts'
import { LearnAI } from './ai.ts'
import { resolveInputText } from './importer.ts'
import { chunkSourceText, type TextChunk } from './chunking.ts'

export interface WorkspaceBridge {
  ensure(space: Space): Promise<string | null>
  rename?(space: Space): Promise<void>
}

export const APP_VERSION = '0.9.0'
const QUIZ_TYPES: QuestionType[] = ['single', 'multiple', 'true_false', 'fill', 'numeric', 'short', 'calculation', 'essay']
const OBJECTIVE_QUIZ_TYPES: QuestionType[] = ['single', 'multiple', 'true_false', 'fill', 'numeric']
const SUBJECTIVE_QUESTION_TYPES: QuestionType[] = ['short', 'calculation', 'essay']
const ANSWER_BATCH_SIZE = 30
const MIN_STRUCTURED_SPLIT_CHARS = 600
function typeLabel(t: QuestionType): string {
  return ({ single: '单选', multiple: '多选', true_false: '判断', fill: '填空', numeric: '数值', short: '简答', calculation: '计算', essay: '论述' } as Record<QuestionType, string>)[t]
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

export class LearnService {
  readonly store: LearnStore
  readonly ai: LearnAI
  readonly dataDir: string
  private bridge?: WorkspaceBridge
  private ctx: any
  private gradingTasks = new Map<string, Promise<Quiz>>()
  private analyzingTasks = new Map<string, Promise<Quiz>>()
  private importJobHandles = new Map<string, { promise: Promise<void>; pauseRequested: boolean; cancelRequested: boolean }>()

  constructor(ctx: any, store: LearnStore, dataDir: string, bridge?: WorkspaceBridge) {
    this.ctx = ctx
    this.store = store
    this.dataDir = dataDir
    this.ai = new LearnAI(ctx, store, dataDir)
    this.bridge = bridge
  }

  setBridge(bridge: WorkspaceBridge): void {
    this.bridge = bridge
  }

  private async ensureSpaceWorkspace(space: Space): Promise<Space> {
    if (!this.bridge) return space
    try {
      const wsId = await this.bridge.ensure(space)
      if (wsId && wsId !== space.workspaceId) {
        return this.store.updateSpace(space.id, { workspaceId: wsId })
      }
    } catch {
      // A workspace can be attached lazily; reading/writing the bank must never depend on DSH directory state.
    }
    return space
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
    try { this.resumeOrphanImportJobs(space.id) } catch { /* background import recovery is best-effort */ }
    return {
      version: APP_VERSION, spaces, settings: this.store.getSettings(), aiAvailable: ai.available,
      today, serverTime: nowIso(), activeTag: this.store.getActiveTag(), tags: this.store.listAllTags(space.id),
    }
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

  private async createQuiz(spaceId: string, config: QuizConfig): Promise<Quiz> {
    let count = clamp(Math.trunc(Number(config.count) || 5), 1, 60)
    const timeLimitSec = clamp(Math.trunc(Number(config.timeLimitSec) || 0), 0, 7200)
    const activeTag = this.store.getActiveTag()
    let typeCounts: Partial<Record<QuestionType, number>> | undefined
    if (config.typeCounts && typeof config.typeCounts === 'object') {
      const cleaned: Partial<Record<QuestionType, number>> = {}
      for (const type of QUIZ_TYPES) {
        const n = clamp(Math.trunc(Number((config.typeCounts as any)[type]) || 0), 0, 20)
        if (n > 0) cleaned[type] = n
      }
      const total = Object.values(cleaned).reduce((s, n) => s + (n ?? 0), 0)
      if (total < 1) throw new LearnError('EMPTY_QUIZ', '请至少为一个题型选择数量。')
      if (total > 60) throw new LearnError('QUIZ_TOO_LARGE', '总题量不能超过 60 道。')
      typeCounts = cleaned
      count = total
    }
    const full: QuizConfig = { ...config, count, timeLimitSec, typeCounts, tag: activeTag || config.tag }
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
    if (mode === 'basic') {
      if (picked.length < count) {
        const missing = typeCounts ? `缺少：${shortageLabel()}。` : ''
        throw new LearnError('NOT_ENOUGH_QUESTIONS', `这个范围里只有 ${picked.length} 道可自动判分的题，不够 ${count} 道。${missing}可以减少题量、补充题库，或改用智能做题。`, { requested: count, available: picked.length, shortage: shortage() })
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
    if (ids.length < count && full.includeAiVariants !== false && this.store.getSettings().autoVariants) {
      try {
        const settings = this.store.getSettings()
        if (settings.dailyAiLimit <= 0) throw new LearnError('AI_DISABLED', '后台 AI 已关闭')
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
            if (!created.duplicate && !ids.includes(created.id)) {
              ids.push(created.id)
              haveByType[created.type] = (haveByType[created.type] ?? 0) + 1
            }
          } catch { /* skip malformed variant */ }
        }
        if (ids.length < count) {
          const missing = typeCounts ? `缺少：${shortageLabel()}。` : ''
          const warningSuffix = aiWarning ? `；AI 补题警告：${aiWarning}` : ''
          throw new LearnError('NOT_ENOUGH_QUESTIONS', `AI 变式没有补齐所需题型（可用 ${ids.length}/${count} 道${typeCounts ? `，${missing}` : ''}）${warningSuffix}。请重试或调整题型数量。`, { requested: count, available: ids.length, shortage: shortage(), ai: aiWarning })
        }
        return this.store.createQuiz(spaceId, full, { questionIds: ids })
      })
    }
    if (ids.length < count) {
      const suffix = aiWarning ? `；AI 补题未成功：${aiWarning}` : ''
      const missing = typeCounts ? `缺少：${shortageLabel()}。` : ''
      throw new LearnError('NOT_ENOUGH_QUESTIONS', `题库里符合范围的题只有 ${picked.length} 道，不够 ${count} 道。${missing}${suffix}。可以补充题库，或进行基础做题/减少题量。`, { requested: count, available: ids.length, ai: aiWarning, shortage: shortage() })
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

  private async analyzeQuiz(spaceId: string, quizId: string): Promise<Quiz> {
    const key = `${spaceId}:${quizId}:analysis`
    const running = this.analyzingTasks.get(key)
    if (running) return running
    const task = this.analyzeQuizInner(spaceId, quizId).finally(() => {
      if (this.analyzingTasks.get(key) === task) this.analyzingTasks.delete(key)
    })
    this.analyzingTasks.set(key, task)
    return task
  }

  private async analyzeQuizInner(spaceId: string, quizId: string): Promise<Quiz> {
    let quiz = await this.gradePendingQuiz(spaceId, quizId)
    if (quiz.status === 'active') throw new LearnError('QUIZ_ACTIVE', '先交卷，再让 AI 分析。')
    const analysis = await this.ai.analyzeQuiz(spaceId, quizId, quiz)
    return this.store.setQuizAnalysis(spaceId, quizId, analysis)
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
      (q.answerSource === 'missing' || (!q.answerSource && q.status === 'needs_review')) && Boolean(q.type))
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
        if (/BUDGET|AI_DISABLED|AI_UNAVAILABLE|AI_TIMEOUT/i.test(lastError)) aborted = true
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
          q.status = subjective ? 'needs_review' : 'active'
          q.answerSource = 'ai_verified'
          q.answerStatus = 'ready'
          q.answerConfidence = confidence
          q.answerVerifiedAt = nowIso()
          q.answerReasoning = first.reasoning || first.answer.explanation || ''
          delete q.answerDraft
          q.warning = subjective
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
      answered: questions.filter(q => q.answerSource === 'ai_verified').length,
      conflicts: questions.filter(q => q.answerSource === 'ai_conflict').length,
      unanswered: questions.filter(q => q.answerSource === 'missing').length,
      matchedFile: questions.filter(q => q.answerSource === 'material_matched').length,
      matchedKnowledge: questions.filter(q => q.answerSource === 'knowledge_matched').length,
    }
  }

  private preserveAnsweredImportQuestions(prior: ImportPreview, next: ImportPreview): void {
    const sig = (q: ImportProposalQuestion) => `${q.type ?? ''}|${String(q.content ?? '').replace(/\s+/g, '').toLowerCase()}`
    const old = new Map<string, ImportProposalQuestion>()
    for (const q of prior.questions ?? []) {
      if (['ai_verified', 'ai_conflict', 'material_matched', 'knowledge_matched'].includes(String(q.answerSource))) old.set(sig(q), q)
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
    done: Array<{ index: number; data: any }>; failed: number[]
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
    if (input.done.length === 0) warnings.push('AI 分析未成功：原文已保留，但尚未生成题目或知识点。')
    const summary = input.done.length > 0
      ? `AI 已分析 ${input.done.length}/${input.totalChunks} 块。${summaries.join(' ').slice(0, 700)}`
      : 'AI 尚未完成解析。'
    return { summary, transcript: transcriptParts.join('\n\n---\n\n').slice(0, 500_000), nodes, edges, questions, answerKeys, coverage: { totalChunks: input.totalChunks, analyzedChunks: input.done.length, failedChunks: input.failed }, warnings }
  }

  /** Start a background import job: decode → save full source/chunks → classify → analyze → fill answers → preview. */
  private async startImportJob(spaceId: string, p: any): Promise<ImportJobState> {
    const batchId = `imp_${randomUUID()}`
    const activeTag = this.store.getActiveTag()
    const tags = [...new Set([...normalizeTags(Array.isArray(p.tags) ? p.tags : []), ...(activeTag ? [activeTag] : [])])]
    let sourceName = String(p.fileName || '粘贴的文本')
    let sourceKind: 'file' | 'share' | 'text' = p.url ? 'share' : p.base64 ? 'file' : 'text'
    let sourceText = ''
    let sourceHash = ''
    let warnings: string[] = []
    let pageMode = false
    let pageFiles: string[] = []
    let originalFile: string | null = null
    const rawExt = path.extname(sourceName).toLowerCase()
    const rawMime = String(p.mime || '').toLowerCase()
    if (p.base64) {
      // AI-native file import: save bytes + render pages only. Never extract text / classify locally.
      const buffer = Buffer.from(String(p.base64).replace(/^data:[^,]*,/, ''), 'base64')
      if (buffer.length > MAX_IMPORT_FILE_BYTES) throw new LearnError('FILE_TOO_LARGE', '文件超过 42MB，请拆分后再导入。')
      if (buffer.length === 0) throw new LearnError('EMPTY_FILE', '文件为空。')
      const uploadDir = path.join(this.dataDir, 'imports', batchId)
      const pagesDir = path.join(uploadDir, 'pages')
      fs.mkdirSync(uploadDir, { recursive: true })
      const safeName = path.basename(sourceName).replace(/[\\/:*?"<>|]/g, '_').slice(0, 160) || 'upload'
      originalFile = path.join(uploadDir, safeName)
      fs.writeFileSync(originalFile, buffer)
      sourceHash = createHash('sha256').update(buffer).digest('hex')
      const pdfLike = rawExt === '.pdf' || rawMime === 'application/pdf'
      const officeLike = ['.docx', '.xlsx'].includes(rawExt) ||
        rawMime.includes('wordprocessingml.document') || rawMime.includes('spreadsheetml.sheet')
      const imageExts = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.heic', '.bmp', '.tif', '.tiff']
      const imageLike = rawMime.startsWith('image/') || imageExts.includes(rawExt)
      const textLikeExts = ['.csv', '.txt', '.md', '.markdown', '.json']
      if (pdfLike) {
        pageMode = true
        pageFiles = await renderPdfPages(originalFile, pagesDir, 2)
      } else if (officeLike) {
        pageMode = true
        pageFiles = await renderOfficePages(originalFile, pagesDir)
      } else if (imageLike) {
        pageMode = true
        const imageMimeByExt: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }
        const directMime = imageMimeByExt[rawExt] || (['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(rawMime) ? rawMime : '')
        if (directMime) pageFiles = [originalFile]
        else {
          const converted = path.join(pagesDir, 'page-0001.png')
          pageFiles = [await convertImageToPng(originalFile, converted)]
        }
      } else if (textLikeExts.includes(rawExt) || rawMime.startsWith('text/')) {
        // Container is already plain text: hand the original text to AI untouched (no CSV/Markdown parsing).
        sourceText = buffer.toString('utf8')
        if (!sourceText.trim()) throw new LearnError('EMPTY_TEXT', '没有可解析的文本内容。')
        sourceHash = this.importSourceHash(sourceText)
      } else {
        throw new LearnError('UNSUPPORTED_FILE', '暂不支持这种文件。支持 PDF、图片、DOCX、XLSX、CSV、Markdown、TXT、JSON。')
      }
    } else {
      const src = await resolveInputText({ text: p.text, url: p.url, fileName: p.fileName, mime: p.mime })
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
    const docPlan = {
      title, kind: sourceKind, tags, chunkCount: chunks.length, charCount: pageMode ? 0 : sourceText.length,
      inputMode: pageMode ? 'pages' as const : 'text' as const, pageCount: pageMode ? pageFiles.length : undefined,
    }
    const prior = this.store.listImportBatches(spaceId, 100).find(b => b.sourceHash === sourceHash && !['undone', 'cancelled', 'failed'].includes(b.status))
    if (prior) warnings.push(`检测到相同内容已由批次 ${prior.id.slice(-8)} 导入；本次会复用已完成的 AI 分析缓存，并保留新的来源/标签。`)
    const waiting = pageMode ? `等待 AI 阅读 ${pageFiles.length} 页并转写…` : '等待 AI 解析…'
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
    this.ensureImportJobRunning(spaceId, batchId)
    return { job: this.store.getImportBatch(spaceId, batchId) }
  }

  private getImportPreviewIfReady(spaceId: string, batchId: string): ImportPreview | undefined {
    try { return this.store.getImportPreview(spaceId, batchId) } catch { return undefined }
  }

  private getImportJob(spaceId: string, jobId: string): ImportJobState {
    const job = this.store.getImportBatch(spaceId, jobId)
    const state: ImportJobState = { job }
    if (['preview_ready', 'preview', 'committed', 'undone', 'failed'].includes(job.status)) {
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
        this.store.updateImportJob(spaceId, jobId, {
          status: 'failed', stage: 'failed', paused: false, error: importErrorMessage(error),
          progress: { ...(current.progress ?? { totalChunks: 0, analyzedChunks: 0, failedChunks: [] }), message: '导入任务失败' },
        })
      } catch { /* ignore */ }
    }).finally(() => { this.importJobHandles.delete(jobId) })
  }

  private resumeOrphanImportJobs(spaceId: string): void {
    for (const job of this.store.listImportBatches(spaceId, 60)) {
      if (['queued', 'analyzing', 'answering'].includes(job.status) && !job.paused) this.ensureImportJobRunning(spaceId, job.id)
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
    // Synchronous compatibility wrapper: start the same resumable job, wait until preview is ready.
    const started = await this.startImportJob(spaceId, p)
    await this.waitForImportJob(spaceId, started.job.id)
    const job = this.store.getImportBatch(spaceId, started.job.id)
    if (job.status === 'failed') {
      // All chunks failed: keep the legacy synchronous preview shape (pending engine + warnings),
      // while the background job itself is reported as failed.
      if ((job.progress?.stage as string | undefined) !== 'failed') throw new LearnError('IMPORT_FAILED', job.error || '导入解析失败，请重试。', { jobId: job.id })
      const preserved = this.getImportPreviewIfReady(spaceId, job.id)
      if (preserved) return preserved
      throw new LearnError('IMPORT_FAILED', job.error || '导入解析失败，请重试。', { jobId: job.id })
    }
    if (job.status === 'cancelled') throw new LearnError('IMPORT_FAILED', job.error || '导入解析失败，请重试。', { jobId: job.id })
    return this.store.getImportPreview(spaceId, job.id)
  }

  private async controlImportJob(spaceId: string, jobId: string, action: string): Promise<ImportJobState> {
    const job = this.store.getImportBatch(spaceId, jobId)
    const terminal = ['committed', 'undone']
    if (action === 'pause') {
      if (['preview_ready', 'preview', 'failed', 'cancelled', ...terminal].includes(job.status)) return this.getImportJob(spaceId, jobId)
      const handle = this.importJobHandles.get(jobId)
      if (handle) handle.pauseRequested = true
      this.store.updateImportJob(spaceId, jobId, { paused: true })
    } else if (action === 'resume') {
      if (terminal.includes(job.status) || job.status === 'preview' || job.status === 'preview_ready') return this.getImportJob(spaceId, jobId)
      const handle = this.importJobHandles.get(jobId)
      if (handle) handle.pauseRequested = false
      const stage = job.progress?.stage
      this.store.updateImportJob(spaceId, jobId, {
        paused: false, error: null,
        status: stage === 'analyzing' ? 'analyzing' : (stage === 'answering' || stage === 'matching_file' || stage === 'matching_knowledge') ? 'answering' : 'queued',
      })
      this.ensureImportJobRunning(spaceId, jobId)
    } else if (action === 'retry') {
      if (terminal.includes(job.status)) throw new LearnError('IMPORT_DONE', '该批次已完成或已撤销，不能重试。')
      if (this.importJobHandles.has(jobId)) return this.getImportJob(spaceId, jobId)
      this.store.resetFailedImportChunks(jobId)
      this.store.updateImportJob(spaceId, jobId, { status: 'analyzing', stage: 'analyzing', paused: false, error: null })
      this.ensureImportJobRunning(spaceId, jobId)
    } else if (action === 'cancel') {
      if (terminal.includes(job.status)) return this.getImportJob(spaceId, jobId)
      const handle = this.importJobHandles.get(jobId)
      if (handle) handle.cancelRequested = true
      else this.store.updateImportJob(spaceId, jobId, { status: 'cancelled', stage: 'cancelled', paused: false, error: '导入已取消' })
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
    const remaining = input.questions.filter(q => q.answerSource === 'missing')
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
    const missing = input.questions.filter(q => q.answerSource === 'missing')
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
    let job = this.store.getImportBatch(spaceId, batchId)
    if (['preview_ready', 'preview', 'committed', 'undone', 'failed', 'cancelled'].includes(job.status)) return
    if (job.paused) return
    const row = this.store.db.prepare('SELECT source_text, source_name, source_kind, document_plan, input_mode, original_file FROM import_batches WHERE id=? AND space_id=?').get(batchId, spaceId) as any
    const pageMode = row?.input_mode === 'pages' || job.inputMode === 'pages'
    if (!row?.source_text && !pageMode) throw new Error('导入原文缺失，无法继续分析。')
    const sourceText = String(row.source_text ?? '')
    const initialPreview = this.store.getImportPreview(spaceId, batchId)
    const plan = initialPreview.documentPlan ?? { title: job.sourceName, kind: job.sourceKind as any, tags: [], chunkCount: 0 }
    let progress: ImportJobProgress = {
      totalChunks: 0, analyzedChunks: 0, failedChunks: [], answered: 0, conflicts: 0, unanswered: 0,
      stage: 'classify', message: '准备模型识别整份文档…', ...(job.progress ?? {}),
    }
    const chunkRows0 = this.store.listImportChunks(batchId)
    progress.totalChunks = chunkRows0.length
    const chunks: TextChunk[] = chunkRows0.map(c => ({ index: c.index, start: c.start, end: c.end, text: sourceText.slice(c.start, c.end) }))
    const baseWarnings = [...(initialPreview.warnings ?? [])]
    const saveProgress = (patch: Partial<ImportJobProgress>, update: any = {}) => {
      Object.assign(progress, patch)
      this.store.updateImportJob(spaceId, batchId, { progress, ...update })
    }
    const stopCheck = (): boolean => {
      if (handle.cancelRequested) {
        this.store.updateImportJob(spaceId, batchId, { status: 'cancelled', stage: 'cancelled', paused: false, error: '导入已取消', progress: { ...progress, message: '已取消' } })
        return true
      }
      if (handle.pauseRequested) {
        this.store.updateImportJob(spaceId, batchId, { status: 'paused', stage: 'paused', paused: true, progress: { ...progress, message: '已暂停，可继续' } })
        return true
      }
      return false
    }
    if (stopCheck()) return

    // 1) Document-level classification (non-fatal; extraction can still proceed if classifier fails).
    if (!pageMode && !job.docType && typeof (this.ai as any).classifyDocument === 'function') {
      saveProgress({ stage: 'classify', message: '模型正在识别文档类型/目录/主题…' }, { status: 'analyzing', stage: 'classify' })
      try {
        const cls = await this.ai.classifyDocument({ spaceId, sourceName: row.source_name, sourceKind: row.source_kind, text: sourceText })
        job = this.store.getImportBatch(spaceId, batchId)
        this.store.updateImportJob(spaceId, batchId, { docType: cls.data.docType, outline: cls.data.outline })
        if (cls.data.summary) baseWarnings.push(`模型文档识别：${cls.data.docType} · ${cls.data.summary}`)
      } catch (error: any) {
        baseWarnings.push(`文档类型自动识别未完成：${String(error?.message ?? error).slice(0, 200)}（继续逐块分析）`)
      }
    }
    if (stopCheck()) return

    // 2) Chunk-by-chunk AI extraction with persistent chunk rows + cross-job hash cache.
    for (const chunkRow of chunkRows0) {
      if (stopCheck()) return
      const fresh = this.store.listImportChunks(batchId).find(c => c.index === chunkRow.index)
      if (!fresh || fresh.status === 'done') continue
      const cached = this.store.findCachedChunkAnalysis(fresh.textHash, batchId)
      if (cached) {
        this.store.updateImportChunk(batchId, chunkRow.index, { status: 'done', analysis: cached, error: null })
      } else {
        const pageChunk = pageMode || fresh.kind === 'pages'
        saveProgress({
          stage: 'analyzing',
          message: pageChunk
            ? `AI 正在逐页转写并分片结构化提取第 ${chunkRow.index + 1}/${chunkRows0.length} 页…`
            : `AI 正在分析第 ${chunkRow.index + 1}/${chunkRows0.length} 块…`,
        }, { status: 'analyzing', stage: 'analyzing' })
        try {
          if (pageChunk) {
            const pages = (fresh.attachments ?? []).map((imagePath, idx) => {
              const m = /page-(\d+)\.png$/.exec(imagePath)
              return {
                data: fs.readFileSync(imagePath), name: path.basename(imagePath),
                mediaType: (() => { const ext = path.extname(imagePath).toLowerCase(); return ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/png' })(),
                pageNumber: m ? Number(m[1]) : chunkRow.index + idx + 1,
              }
            })
            if (pages.length === 0) throw new LearnError('AI_RENDER_FAILED', '该分块缺少页面图片。')
            const analysis = await this.analyzePageImportChunk({
              spaceId, sourceName: row.source_name, sourceKind: row.source_kind,
              chunkIndex: chunkRow.index, chunkTotal: chunkRows0.length, pages,
            })
            if (!String(analysis.transcript ?? '').trim()) throw new LearnError('AI_VISION_EMPTY', 'AI 没有返回页面转写：可能当前模型不支持图片视觉输入，或页面无法读取。请切换支持图片的模型后重试。')
            this.store.updateImportChunk(batchId, chunkRow.index, { status: 'done', analysis: JSON.stringify(analysis), error: null })
          } else {
            const res = await this.ai.analyzeImport({
              spaceId, sourceName: row.source_name, sourceKind: row.source_kind, text: chunks[chunkRow.index]!.text,
              chunk: { index: chunkRow.index, total: chunkRows0.length },
            })
            this.store.updateImportChunk(batchId, chunkRow.index, { status: 'done', analysis: JSON.stringify(res.data), error: null })
          }
        } catch (error: any) {
          this.store.updateImportChunk(batchId, chunkRow.index, { status: 'failed', analysis: null, error: importErrorMessage(error) })
        }
      }
      const rowsNow = this.store.listImportChunks(batchId)
      saveProgress({
        totalChunks: rowsNow.length,
        analyzedChunks: rowsNow.filter(c => c.status === 'done').length,
        failedChunks: rowsNow.filter(c => c.status === 'failed').map(c => c.index),
      })
    }
    if (stopCheck()) return

    // 3) Merge all chunk proposals and persist a resumable draft before answer completion.
    const rowsAfter = this.store.listImportChunks(batchId)
    const doneChunks: Array<{ index: number; data: any }> = []
    for (const c of rowsAfter) {
      if (c.status !== 'done' || !c.analysis) continue
      try { doneChunks.push({ index: c.index, data: JSON.parse(c.analysis) }) } catch { /* ignore corrupt cache row */ }
    }
    const failed = rowsAfter.filter(c => c.status === 'failed').map(c => c.index)
    const merged = this.mergeImportChunkAnalyses({ spaceId, sourceName: row.source_name, sourceKind: row.source_kind, pageMode, totalChunks: rowsAfter.length, done: doneChunks, failed })
    job = this.store.getImportBatch(spaceId, batchId)
    const priorDraft = this.store.getImportPreview(spaceId, batchId)
    const scopeTags = Array.isArray(plan.tags) ? plan.tags : []
    if (scopeTags.length > 0) {
      for (const q of merged.questions) q.tags = [...new Set([...(q.tags ?? []), ...scopeTags])]
      for (const n of merged.nodes) n.tags = [...new Set([...(n.tags ?? []), ...scopeTags])]
    }
    if (pageMode) {
      merged.summary = `页面导入采用分阶段 AI 分析：先由 AI 逐页视觉转写，再把转写文本做纯文本分片并交由 AI 做结构化提取。${merged.summary}`
      merged.warnings.unshift('页面模式采用分阶段 AI 分析：先逐页转写页面图片为文本（transcribe），再对转写文本做纯文本分片并结构化提取（structured：题目/答案区/知识点/相似题）；未使用本地规则做任何语义识别。')
    }
    if (doneChunks.length === 0) {
      merged.warnings.push('AI 当前不可用或全部分块分析失败：资料原文已保留，尚未进行语义解析，也没有使用本地规则代替。可稍后重试。')
    }
    if (pageMode && doneChunks.length > 0 && !String(merged.transcript ?? '').trim()) {
      merged.warnings.push('AI 没有返回页面转写：可能当前模型不支持图片视觉输入，或页面无法读取。请切换支持图片的模型后重试。')
    }
    if (pageMode && !job.docType && String(merged.transcript ?? '').trim() && typeof (this.ai as any).classifyDocument === 'function') {
      try {
        const cls = await this.ai.classifyDocument({ spaceId, sourceName: row.source_name, sourceKind: row.source_kind, text: merged.transcript })
        this.store.updateImportJob(spaceId, batchId, { docType: cls.data.docType, outline: cls.data.outline })
        job = this.store.getImportBatch(spaceId, batchId)
        if (cls.data.summary) baseWarnings.push(`模型文档识别：${cls.data.docType} · ${cls.data.summary}`)
      } catch (error: any) {
        baseWarnings.push(`文档类型自动识别未完成：${String(error?.message ?? error).slice(0, 200)}（继续处理预览）`)
      }
    }
    const preview: ImportPreview = {
      ...merged, batchId, spaceId, sourceName: job.sourceName, sourceKind: job.sourceKind as any, parsedAt: nowIso(),
      textPreview: String(merged.transcript || initialPreview.textPreview).slice(0, 1800),
      transcript: merged.transcript || initialPreview.transcript,
      warnings: [...new Set([...baseWarnings, ...merged.warnings])],
      engine: doneChunks.length > 0 ? 'ai' : 'pending',
      coverage: { totalChunks: rowsAfter.length, analyzedChunks: doneChunks.length, failedChunks: failed },
      documentPlan: { ...plan, docType: job.docType, outline: job.outline, inputMode: pageMode ? 'pages' : 'text', pageCount: pageMode ? rowsAfter.reduce((n, c) => n + (c.attachments?.length ?? 0), 0) : undefined },
    }
    this.preserveAnsweredImportQuestions(priorDraft, preview)
    if (doneChunks.length === 0 && failed.length > 0 && !handle.cancelRequested && !handle.pauseRequested) {
      const failedRows = rowsAfter.filter(c => c.status === 'failed')
      const details = failedRows.map(c => `第 ${c.index + 1} 块：${String(c.error || '分析失败（无错误信息）')}`).join('；')
      const errorMessage = `AI 未能完成任何分块分析（0/${rowsAfter.length} 块成功，${failed.length} 块失败）。${details}`.slice(0, 600)
      this.store.updateImportJob(spaceId, batchId, {
        status: 'failed', stage: 'failed', paused: false, error: errorMessage,
        proposal: preview, summary: preview.summary,
        progress: { ...progress, totalChunks: rowsAfter.length, analyzedChunks: 0, failedChunks: failed, stage: 'failed', message: 'AI 分析失败，可重试失败块' },
      })
      return
    }
    const answeringCounts = this.countImportAnswerStates(preview.questions)
    progress = {
      ...progress, totalChunks: rowsAfter.length, analyzedChunks: doneChunks.length, failedChunks: failed,
      ...answeringCounts, stage: 'matching_file', message: '正在核对文件答案区与知识库答案…',
    }
    this.store.updateImportJob(spaceId, batchId, { status: 'answering', stage: 'matching_file', paused: false, proposal: preview, summary: preview.summary, progress })
    if (stopCheck()) return

    // 4) Answer matching: (a) answer-key entries from the SAME file, then (b) existing knowledge base.
    const matchWarnings: string[] = []
    const saveMatchingProgress = (stage: 'matching_file' | 'matching_knowledge' | 'answering', message: string) => {
      const counts = this.countImportAnswerStates(preview.questions)
      progress = { ...progress, ...counts, stage, message }
      this.store.updateImportJob(spaceId, batchId, { proposal: preview, progress, summary: preview.summary })
    }
    const matchStop = () => Boolean(handle.pauseRequested || handle.cancelRequested)
    if ((preview.answerKeys ?? []).length > 0) {
      const fileMatch = await this.matchFileAnswerKeys({
        spaceId, sourceName: row.source_name, questions: preview.questions, answerKeys: preview.answerKeys ?? [],
        shouldStop: matchStop,
        checkpoint: async () => saveMatchingProgress('matching_file', '正在匹配文件答案区…'),
      })
      matchWarnings.push(...fileMatch.warnings)
      if (stopCheck()) return
    }
    if (preview.questions.some(q => q.answerSource === 'missing')) {
      saveMatchingProgress('matching_knowledge', '正在知识库检索对应答案并匹配…')
      const kbMatch = await this.matchKnowledgeBaseAnswers({
        spaceId, questions: preview.questions, preferredTags: scopeTags, excludeBatchId: batchId,
        shouldStop: matchStop,
        checkpoint: async () => saveMatchingProgress('matching_knowledge', '正在知识库检索对应答案并匹配…'),
      })
      matchWarnings.push(...kbMatch.warnings)
      if (stopCheck()) return
    }

    // 5) Resumable two-pass answer completion (checkpoint saves the draft; pause stops after the current batch).
    const contextChunks: TextChunk[] = rowsAfter.map(c => {
      let text = ''
      if (c.kind === 'pages') {
        try { text = String(JSON.parse(c.analysis || '{}')?.transcript ?? '') } catch { text = '' }
      } else text = sourceText.slice(c.start, c.end)
      return { index: c.index, start: c.start, end: c.end, text }
    })
    saveMatchingProgress('answering', preview.questions.some(q => q.answerSource === 'missing') ? '正在对仍缺答案题目进行两次独立 AI 补答…' : '正在核对答案状态…')
    let fill = { filled: 0, conflicts: 0, unresolved: 0, lastError: '', stopped: false }
    if (preview.questions.some(q => q.answerSource === 'missing')) {
      fill = await this.fillMissingAnswers({
        spaceId, sourceName: row.source_name, questions: preview.questions, chunks: contextChunks, fullText: preview.transcript || sourceText,
        shouldStop: () => Boolean(handle.pauseRequested || handle.cancelRequested),
        checkpoint: async () => {
          const counts = this.countImportAnswerStates(preview.questions)
          this.store.updateImportJob(spaceId, batchId, {
            proposal: preview,
            progress: { ...progress, ...counts, stage: 'answering', message: `AI 双解补答中：已校验 ${counts.answered}/${preview.questions.length} 题` },
          })
        },
      })
    }
    const finalCounts = this.countImportAnswerStates(preview.questions)
    let summary = preview.summary
    const finalWarnings = [...preview.warnings, ...matchWarnings]
    if (finalCounts.matchedFile > 0) summary += ` 文件答案区匹配 ${finalCounts.matchedFile} 题。`
    if (finalCounts.matchedKnowledge > 0) summary += ` 知识库匹配 ${finalCounts.matchedKnowledge} 题。`
    if (fill.filled > 0) summary += ` AI 已补答 ${fill.filled} 道缺答案题（两次独立解答一致）。`
    if (fill.conflicts > 0) finalWarnings.push(`${fill.conflicts} 道缺答案题两次独立 AI 解答不一致，已标记待复核，未写入答案。`)
    if (fill.unresolved > 0) finalWarnings.push(`${fill.unresolved} 道缺答案题 AI 未能可靠补答，保持待确认，可人工补充。${fill.lastError ? ` 最后错误：${fill.lastError}` : ''}`)
    preview.summary = summary
    preview.warnings = [...new Set(finalWarnings)]
    progress = {
      ...progress, ...finalCounts, stage: 'ready', message: '预览已就绪',
    }
    if (handle.cancelRequested) {
      this.store.updateImportJob(spaceId, batchId, { status: 'cancelled', stage: 'cancelled', paused: false, error: '导入已取消', proposal: preview, summary, progress: { ...progress, message: '已取消' } })
      return
    }
    if (fill.stopped || handle.pauseRequested) {
      this.store.updateImportJob(spaceId, batchId, {
        status: 'paused', stage: 'answering', paused: true, proposal: preview, summary,
        progress: { ...progress, stage: 'answering', message: '已暂停，可继续补答' },
      })
      return
    }
    this.store.updateImportJob(spaceId, batchId, {
      status: 'preview_ready', stage: 'ready', paused: false, error: null, proposal: preview, summary, progress,
    })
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
    const tables = ['session_meta', 'knowledge_docs', 'knowledge_chunks', 'nodes', 'edges', 'questions', 'question_nodes', 'attempts', 'quizzes', 'quiz_items', 'quiz_reports', 'import_batches', 'files']
    const data: Record<string, unknown[]> = {}
    for (const t of tables) {
      if (t === 'question_nodes') {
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

  private async generateHandout(spaceId: string, p: any): Promise<KnowledgeDoc> {
    const activeTag = this.store.getActiveTag()
    const docs = this.store.listKnowledgeDocs(spaceId, activeTag).filter(d => d.kind !== 'handout')
    const nodes = this.store.listNodes(spaceId)
    const questionList = this.store.listQuestions(spaceId, { limit: 8 } as any)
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
    let includedNodeCount = 0
    if (nodes.length > 0) {
      const lines = nodes.slice(0, 60).map(n => `- ${n.title}（${n.kind}）：${String(n.summary ?? '').slice(0, 220)}`)
      let section = '\n\n### 知识树知识点\n'
      for (const line of lines) {
        const piece = (includedNodeCount === 0 ? '' : '\n') + line
        if (corpus.length + section.length + piece.length > MATERIAL_CORPUS_CHARS) break
        section += piece
        includedNodeCount += 1
      }
      if (includedNodeCount > 0) corpus += section
    }
    let includedQuestionCount = 0
    if (questions.length > 0) {
      const lines = questions.slice(0, 8).map((q, i) => `${i + 1}. [${typeLabel(q.type)}] ${q.content.slice(0, 500)}\n答案：${(q.answerText || '').slice(0, 300) || JSON.stringify(q.answer).slice(0, 300)}`)
      let section = '\n\n### 例题与参考答案\n'
      for (const line of lines) {
        const piece = (includedQuestionCount === 0 ? '' : '\n') + line
        if (corpus.length + section.length + piece.length > MATERIAL_CORPUS_CHARS) break
        section += piece
        includedQuestionCount += 1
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
    const markdown = coverageNotice + res.data.markdown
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
        includedDocIds: includedDocs.map(d => d.id), omittedSources, warnings,
      },
      text: markdown,
      meta: {
        tag: activeTag, generatedAt: nowIso(), jobId: res.jobId,
        sourceDocs: includedDocs.map(d => ({ id: d.id, title: d.title, truncated: d.truncated })),
        nodeCount: nodes.length, questionCount: totalQuestions,
        includedNodeCount, includedQuestionCount,
        truncated, includedDocIds: includedDocs.map(d => d.id), omittedSources, partialSources: truncatedDocs, warnings,
        coverage: {
          limits: { perDocChars: PER_DOC_CHARS, materialCorpusChars: MATERIAL_CORPUS_CHARS },
          docs: { total: docs.length, included: includedDocs.length, partial: truncatedDocs.length, omitted: omittedSources.length },
          nodes: { total: nodes.length, included: includedNodeCount },
          questions: { total: totalQuestions, included: includedQuestionCount },
        },
      },
    })
    return doc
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
      case 'sessions.meta': return this.store.listSessionMeta(this.getSpaceId(p))
      case 'sessions.tag': return this.store.tagSession(this.getSpaceId(p), String(p.sessionId ?? ''), p.tags ?? [], p.title)
      case 'knowledge.list': {
        const spaceId = this.getSpaceId(p)
        return this.store.listKnowledgeDocs(spaceId)
      }
      case 'knowledge.get': return this.store.getKnowledgeDoc(this.getSpaceId(p), String(p.id ?? ''))
      case 'knowledge.import': throw new LearnError('IMPORT_CENTER_ONLY', '知识库导入已统一到导入中心：请从导入中心导入资料、题目和知识点。')
      case 'knowledge.update': return this.store.updateKnowledgeDoc(this.getSpaceId(p), String(p.id ?? ''), p.patch ?? {})
      case 'knowledge.delete': { this.store.deleteKnowledgeDoc(this.getSpaceId(p), String(p.id ?? '')); return { ok: true } }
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
        return this.ensureSpaceWorkspace(this.store.getSpace(String(p.id ?? '')))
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
      case 'quizzes.saveDraft': return this.store.saveQuizDraft(this.getSpaceId(p), String(p.id ?? ''), p.answers ?? {})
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
      case 'quizzes.analyze': return this.analyzeQuiz(this.getSpaceId(p), String(p.id ?? ''))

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
      case 'graph.deleteNode': { this.store.deleteNode(this.getSpaceId(p), String(p.nodeId ?? '')); return { ok: true } }
      case 'graph.createEdge': return this.store.createEdge({ ...(p.input ?? {}), spaceId: this.getSpaceId(p) })
      case 'graph.updateEdge': return this.store.updateEdge(this.getSpaceId(p), String(p.edgeId ?? ''), p.patch ?? {})
      case 'graph.deleteEdge': { this.store.deleteEdge(this.getSpaceId(p), String(p.edgeId ?? '')); return { ok: true } }

      case 'today.get': return this.store.getToday(this.getSpaceId(p))
      case 'report.get': return this.store.getReport(this.getSpaceId(p))
      case 'settings.update': return this.store.updateSettings(p.patch ?? {})

      case 'imports.list': return this.store.listImportBatches(this.getSpaceId(p))
      case 'imports.start': return this.startImportJob(this.getSpaceId(p), p)
      case 'imports.job': return this.getImportJob(this.getSpaceId(p), String(p.jobId ?? ''))
      case 'imports.control': return this.controlImportJob(this.getSpaceId(p), String(p.jobId ?? ''), String(p.action ?? ''))
      case 'imports.preview': {
        const spaceId = this.getSpaceId(p)
        return this.previewImport(spaceId, p)
      }
      case 'imports.commit': return this.store.commitImport(this.getSpaceId(p), String(p.batchId ?? ''), p.selected)
      case 'imports.undo': { this.store.undoImport(this.getSpaceId(p), String(p.batchId ?? '')); return { ok: true } }

      case 'files.upload': return this.uploadFile(p.spaceId, p)

      case 'ai.status': return this.ai.status()
      case 'ai.jobs': return this.store.listAiJobs(this.getSpaceId(p))
      case 'backup.export': return this.backup(this.getSpaceId(p))
      default:
        throw new LearnError('UNKNOWN_METHOD', `未知操作：${method}`)
    }
  }
}
