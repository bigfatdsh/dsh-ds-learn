import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type {
  AttemptAnswer, BootstrapPayload, FileInfo, ImportPreview, ImportCommitResult, KnowledgeEdgeInput,
  KnowledgeNodeInput, QuestionInput, Quiz, QuizConfig, QuizSubmission, Space, TodayPayload,
} from '../shared/types.ts'
import type { LearnRpc, RpcMethod } from '../shared/rpc.ts'
import { clamp, nowIso, pickSubjectColor } from '../shared/util.ts'
import { LearnError, LearnStore } from './store.ts'
import { LearnAI } from './ai.ts'
import { buildLocalPreview, resolveInputText } from './importer.ts'

export interface WorkspaceBridge {
  ensure(space: Space): Promise<string | null>
  rename?(space: Space): Promise<void>
}

export const APP_VERSION = '0.1.0'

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
    let defaultSpace = this.store.ensureDefaultSpace()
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
      today, serverTime: nowIso(),
    }
  }

  private getSpaceId(params: any): string {
    const id = String(params?.spaceId ?? '')
    if (!id) throw new LearnError('MISSING_SPACE', '缺少学习区。')
    this.store.getSpace(id)
    return id
  }

  private async createQuiz(spaceId: string, config: QuizConfig): Promise<Quiz> {
    const count = clamp(Math.trunc(Number(config.count) || 5), 1, 60)
    const timeLimitSec = clamp(Math.trunc(Number(config.timeLimitSec) || 0), 0, 7200)
    const full: QuizConfig = { ...config, count, timeLimitSec }
    const mode = full.mode === 'smart' ? 'smart' : 'basic'
    full.mode = mode
    const picked = this.store.selectQuizQuestions(spaceId, full)
    if (mode === 'basic') {
      if (picked.length < count) {
        throw new LearnError('NOT_ENOUGH_QUESTIONS', `这个范围里只有 ${picked.length} 道可自动判分的题，不够 ${count} 道。可以减少题量、补充题库，或改用智能做题。`, { requested: count, available: picked.length })
      }
      return this.store.createQuiz(spaceId, full, { questionIds: picked.map(q => q.id) })
    }
    const ids = picked.map(q => q.id)
    let aiWarning: string | undefined
    let variants: QuestionInput[] = []
    let aiJobId = ''
    let seedParent: string | undefined
    if (ids.length < count && full.includeAiVariants !== false && this.store.getSettings().autoVariants) {
      try {
        const settings = this.store.getSettings()
        if (settings.dailyAiLimit <= 0) throw new LearnError('AI_DISABLED', '后台 AI 已关闭')
        const nodes = this.store.listNodes(spaceId)
        const titleOf = (id: string) => nodes.find(n => n.id === id)?.title
        let seeds = picked.slice(0, 6)
        if (seeds.length === 0) seeds = this.store.listQuestions(spaceId, { view: 'wrong', limit: 6, subject: full.subject }).items
        seedParent = seeds[0]?.id
        const seedsPayload = seeds.map(q => ({ content: q.content, subject: q.subject, tags: q.tags, knowledgeTitles: q.knowledgeNodeIds.map(titleOf).filter(Boolean) as string[] }))
        const gen = await this.ai.generateQuizVariants({ spaceId, config: full, need: count - ids.length, seeds: seedsPayload })
        if (gen.data.length < count - ids.length) {
          throw new LearnError('AI_VARIANTS_SHORT', `AI 只生成了 ${gen.data.length} 道可用变式，还需要 ${count - ids.length} 道`)
        }
        variants = gen.data.slice(0, count - ids.length)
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
          try {
            const created = this.store.createQuestion({
              ...qi, spaceId, aiGenerated: true, source: { kind: 'ai', note: `AI 变式 · ${aiJobId}` },
              parentQuestionId: qi.parentQuestionId ?? seedParent, status: 'active',
            })
            if (!created.duplicate) ids.push(created.id)
          } catch { /* skip malformed variant */ }
        }
        if (ids.length < count) {
          throw new LearnError('NOT_ENOUGH_QUESTIONS', `AI 变式没有全部通过校验，可用题目仍不足 ${count} 道。请重试或减少题量。`, { requested: count, available: ids.length })
        }
        return this.store.createQuiz(spaceId, full, { questionIds: ids })
      })
    }
    if (ids.length < count) {
      const suffix = aiWarning ? `；AI 补题未成功：${aiWarning}` : ''
      throw new LearnError('NOT_ENOUGH_QUESTIONS', `题库里符合范围的题只有 ${picked.length} 道，不够 ${count} 道${suffix}。可以补充题库，或进行基础做题/减少题量。`, { requested: count, available: ids.length, ai: aiWarning })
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

  private async previewImport(spaceId: string, p: any): Promise<ImportPreview> {
    const src = await resolveInputText({ text: p.text, url: p.url, fileName: p.fileName, mime: p.mime, base64: p.base64 })
    let local = buildLocalPreview(spaceId, { name: src.name, kind: src.kind, text: src.text, warnings: src.warnings, engine: 'local' })
    if (src.kind === 'share') {
      // A shared conversation is mostly prose; only keep locally parsed questions that look complete.
      local = { ...local, questions: local.questions.filter(q => (q.options?.length ?? 0) >= 2 || Boolean(q.answerText)) }
    }
    let preview = local
    const status = await this.ai.status()
    if (status.available && src.text.trim().length >= 60) {
      try {
        const res = await this.ai.analyzeImport({ spaceId, sourceName: src.name, sourceKind: src.kind, text: src.text })
        const ai = res.data
        const nodes = [...local.nodes]
        const byTitle = new Map(nodes.map(n => [n.title.trim().toLowerCase(), n.key]))
        const keyMap = new Map<string, string>()
        let nextNode = nodes.length
        for (const an of ai.nodes) {
          const norm = an.title.trim().toLowerCase()
          const existing = byTitle.get(norm)
          if (existing) { keyMap.set(an.key, existing); continue }
          const key = `n${++nextNode}`
          nodes.push({ ...an, key, spaceId, selected: true })
          byTitle.set(norm, key)
          keyMap.set(an.key, key)
        }
        for (const an of ai.nodes) {
          if (!an.parentId) continue
          const mappedSelf = keyMap.get(an.key)
          const mappedParent = keyMap.get(String(an.parentId))
          if (!mappedSelf || !mappedParent || mappedSelf === mappedParent) continue
          const targetNode = nodes.find(n => n.key === mappedSelf)
          if (targetNode) targetNode.parentId = mappedParent
        }
        const edges = [...local.edges]
        const edgeSeen = new Set(edges.map(e => `${e.fromKey}|${e.toKey}|${e.relation}`))
        let nextEdge = edges.length
        for (const ae of ai.edges) {
          const from = keyMap.get(ae.fromKey)
          const to = keyMap.get(ae.toKey)
          if (!from || !to || from === to) continue
          const sig = `${from}|${to}|${ae.relation}`
          if (edgeSeen.has(sig)) continue
          edgeSeen.add(sig)
          edges.push({ key: `e${++nextEdge}`, fromKey: from, toKey: to, relation: ae.relation, selected: true })
        }
        const questions = [...local.questions]
        const qSeen = new Set(questions.map(q => q.content.replace(/\s+/g, '').toLowerCase()))
        let nextQ = questions.length
        for (const aq of ai.questions) {
          if (questions.length >= local.questions.length + 8) break
          const sig = aq.content.replace(/\s+/g, '').toLowerCase()
          if (!sig || qSeen.has(sig)) continue
          qSeen.add(sig)
          questions.push({ ...aq, key: `q${++nextQ}`, spaceId, selected: true })
        }
        preview = {
          ...local, questions, nodes, edges, engine: 'mixed',
          summary: ai.summary || local.summary,
          warnings: [...local.warnings],
        }
      } catch (error: any) {
        local = { ...local, warnings: [...local.warnings, `AI 整理未完成：${error?.message ?? '模型不可用'}。已保留本地解析结果。`] }
        preview = local
      }
    }
    return this.store.createImportPreview(spaceId, preview)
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
    const tables = ['nodes', 'edges', 'questions', 'question_nodes', 'attempts', 'quizzes', 'quiz_items', 'quiz_reports', 'import_batches', 'files']
    const data: Record<string, unknown[]> = {}
    for (const t of tables) {
      if (t === 'question_nodes') {
        data[t] = this.store.db.prepare('SELECT qn.* FROM question_nodes qn JOIN questions q ON q.id=qn.question_id WHERE q.space_id=?').all(spaceId)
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
    else if (method === 'graph.updateEdge') requireObject('patch')
    switch (method) {
      case 'app.bootstrap': return this.bootstrap()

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
        return this.store.createQuestion({ ...(p.input ?? {}), spaceId })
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
      case 'graph.createNode': return this.store.createNode({ ...(p.input ?? {}), spaceId: this.getSpaceId(p) })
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
