import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type {
  AttemptAnswer, BootstrapPayload, FileInfo, ImportPreview, ImportCommitResult, KnowledgeEdgeInput,
  KnowledgeNodeInput, QuestionInput, Quiz, QuizConfig, QuizSubmission, Space, TodayPayload,
  QuestionType, Question, SessionMeta, KnowledgeDoc, KnowledgeDocSummary, KnowledgeImportResult, KnowledgeSearchHit,
  ImportProposalNode, ImportProposalEdge, ImportProposalQuestion,
} from '../shared/types.ts'
import type { LearnRpc, RpcMethod } from '../shared/rpc.ts'
import { clamp, normalizeTags, nowIso, pickSubjectColor } from '../shared/util.ts'
import { LearnError, LearnStore } from './store.ts'
import { LearnAI } from './ai.ts'
import { resolveInputText } from './importer.ts'
import { chunkSourceText, type TextChunk } from './chunking.ts'

export interface WorkspaceBridge {
  ensure(space: Space): Promise<string | null>
  rename?(space: Space): Promise<void>
}

export const APP_VERSION = '0.5.0'
const QUIZ_TYPES: QuestionType[] = ['single', 'multiple', 'true_false', 'fill', 'numeric', 'short', 'calculation', 'essay']
const OBJECTIVE_QUIZ_TYPES: QuestionType[] = ['single', 'multiple', 'true_false', 'fill', 'numeric']
const SUBJECTIVE_QUESTION_TYPES: QuestionType[] = ['short', 'calculation', 'essay']
const ANSWER_BATCH_SIZE = 30
function typeLabel(t: QuestionType): string {
  return ({ single: '单选', multiple: '多选', true_false: '判断', fill: '填空', numeric: '数值', short: '简答', calculation: '计算', essay: '论述' } as Record<QuestionType, string>)[t]
}

export class LearnService {
  readonly store: LearnStore
  readonly ai: LearnAI
  readonly dataDir: string
  private bridge?: WorkspaceBridge
  private ctx: any
  private gradingTasks = new Map<string, Promise<Quiz>>()
  private analyzingTasks = new Map<string, Promise<Quiz>>()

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
        const gen = await this.ai.generateQuizVariants({
          spaceId, config: full, need, seeds: seedsPayload,
          typePlan: typeCounts ? planList : undefined,
        })
        if (gen.data.length < need) {
          throw new LearnError('AI_VARIANTS_SHORT', `AI 只生成了 ${gen.data.length} 道可用变式，还需要 ${need} 道`)
        }
        variants = gen.data.slice(0, need)
        aiJobId = gen.jobId
      } catch (error: any) {
        aiWarning = error?.message ?? 'AI 补题失败'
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
          throw new LearnError('NOT_ENOUGH_QUESTIONS', `AI 变式没有补齐所需题型（可用 ${ids.length}/${count} 道${typeCounts ? `，${missing}` : ''}）。请重试或调整题型数量。`, { requested: count, available: ids.length, shortage: shortage() })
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
    const grades = await this.ai.gradeQuiz(spaceId, quizId, pending)
    if (Object.keys(grades).length > 0) quiz = this.store.applyAiGrades(spaceId, quizId, grades)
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
  }): Promise<{ filled: number; conflicts: number; unresolved: number; lastError: string }> {
    const candidates = input.questions.filter(q =>
      (q.answerSource === 'missing' || (!q.answerSource && q.status === 'needs_review')) && Boolean(q.type))
    let filled = 0
    let conflicts = 0
    let unresolved = 0
    let lastError = ''
    if (candidates.length === 0) return { filled, conflicts, unresolved, lastError }
    const groups = new Map<number, ImportProposalQuestion[]>()
    for (const q of candidates) {
      const rawIndex = q.source?.chunkIndex
      const index = typeof rawIndex === 'number' && rawIndex >= 0 && rawIndex < input.chunks.length ? rawIndex : -1
      const arr = groups.get(index)
      if (arr) arr.push(q); else groups.set(index, [q])
    }
    let aborted = false
    for (const [chunkIndex, group] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
      const context = chunkIndex >= 0 ? input.chunks[chunkIndex]!.text : input.fullText.slice(0, 8000)
      for (let offset = 0; offset < group.length; offset += ANSWER_BATCH_SIZE) {
        if (aborted) { unresolved += Math.min(ANSWER_BATCH_SIZE, group.length - offset); continue }
        const batch = group.slice(offset, offset + ANSWER_BATCH_SIZE)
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
          lastError = String(error?.message ?? error).slice(0, 240)
          unresolved += batch.length
          if (/BUDGET|AI_DISABLED|AI_UNAVAILABLE|AI_TIMEOUT/i.test(lastError)) aborted = true
          continue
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
                lastError = String(error?.message ?? error).slice(0, 240)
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
      }
    }
    return { filled, conflicts, unresolved, lastError }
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

  private async previewImport(spaceId: string, p: any): Promise<ImportPreview> {
    const src = await resolveInputText({ text: p.text, url: p.url, fileName: p.fileName, mime: p.mime, base64: p.base64 })
    // AI-only semantics: local code only decodes the file/URL into full text and chunks it.
    // No local regex parse and no local fallback when the model is unavailable.
    const analysis = await this.analyzeImportText({ spaceId, name: src.name, kind: src.kind, text: src.text })
    const activeTag = this.store.getActiveTag()
    const questions: ImportProposalQuestion[] = analysis.questions.map(q =>
      activeTag && !(q.tags ?? []).includes(activeTag) ? { ...q, tags: [...(q.tags ?? []), activeTag] } : q)
    const nodes: ImportProposalNode[] = analysis.nodes.map(n =>
      activeTag && !((n as any).tags ?? []).includes(activeTag) ? { ...n, tags: [...((n as any).tags ?? []), activeTag] } : n)
    const preview: ImportPreview = {
      batchId: `imp_${randomUUID()}`, spaceId,
      sourceName: src.name, sourceKind: src.kind, summary: analysis.summary,
      textPreview: src.text.replace(/\r/g, '').slice(0, 1800),
      questions, nodes, edges: analysis.edges,
      warnings: [...new Set([...src.warnings, ...analysis.warnings])],
      parsedAt: nowIso(), engine: analysis.coverage.analyzedChunks > 0 ? 'ai' : 'pending', coverage: analysis.coverage,
      documentPlan: {
        title: src.name || '导入资料', kind: src.kind,
        tags: activeTag ? [activeTag] : [], chunkCount: analysis.coverage.totalChunks, charCount: src.text.length,
      },
    }
    return this.store.createImportPreview(spaceId, preview, src.text)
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
    const questions = this.store.listQuestions(spaceId, { limit: 8 } as any).items
    let corpus = ''
    for (const summary of docs) {
      const doc = this.store.getKnowledgeDoc(spaceId, summary.id)
      const body = doc.text.length > 9000 ? doc.text.slice(0, 8400) + '\n[…节选…]\n' + doc.text.slice(-400) : doc.text
      corpus += `\n\n### 资料《${doc.title}》（标签：${doc.tags.join('、') || '无'}）\n${body}`
      if (corpus.length > 30_000) { corpus = corpus.slice(0, 30_000) + '\n[…资料较多，已截断…]'; break }
    }
    if (nodes.length > 0) {
      corpus += '\n\n### 知识树知识点\n' + nodes.slice(0, 60).map(n => `- ${n.title}（${n.kind}）：${String(n.summary ?? '').slice(0, 220)}`).join('\n')
    }
    if (questions.length > 0) {
      corpus += '\n\n### 例题与参考答案\n' + questions.slice(0, 8).map((q, i) => `${i + 1}. [${typeLabel(q.type)}] ${q.content.slice(0, 500)}\n答案：${(q.answerText || '').slice(0, 300) || JSON.stringify(q.answer).slice(0, 300)}`).join('\n')
    }
    if (!corpus.trim()) throw new LearnError('NO_MATERIAL', activeTag ? `标签「${activeTag}」下还没有可用于生成讲义的资料或知识点。` : '还没有可用于生成讲义的资料或知识点。')
    const title = String(p.title ?? '').trim() || `${activeTag || '综合'}整合讲义`
    const res = await this.ai.generateHandout({ spaceId, title, tag: activeTag, corpus })
    const doc = this.store.createKnowledgeDoc({
      spaceId, title: res.data.title || title, kind: 'handout', tags: activeTag ? [activeTag] : [],
      source: { kind: 'ai', note: `汇总 ${docs.length} 份资料、${nodes.length} 个知识点、${questions.length} 道例题`, at: nowIso() },
      text: res.data.markdown,
      meta: { tag: activeTag, generatedAt: nowIso(), jobId: res.jobId, sourceDocs: docs.map(d => ({ id: d.id, title: d.title })), nodeCount: nodes.length, questionCount: questions.length },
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
      case 'knowledge.import': return this.importKnowledge(this.getSpaceId(p), p)
      case 'knowledge.update': return this.store.updateKnowledgeDoc(this.getSpaceId(p), String(p.id ?? ''), p.patch ?? {})
      case 'knowledge.delete': { this.store.deleteKnowledgeDoc(this.getSpaceId(p), String(p.id ?? '')); return { ok: true } }
      case 'knowledge.generateQuestions': {
        const spaceId = this.getSpaceId(p)
        const doc = this.store.getKnowledgeDoc(spaceId, String(p.id ?? ''))
        return this.generateKnowledgeQuestions(spaceId, doc)
      }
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
          try { quiz = await this.gradePendingQuiz(spaceId, quizId) } catch { /* keep pending for retry */ }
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
