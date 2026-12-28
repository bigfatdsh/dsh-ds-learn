import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnError, LearnStore } from './store.ts'
import { LearnService, type WorkspaceBridge } from './service.ts'
import type { Space, WorkspaceOption } from '../shared/types.ts'

export const name = 'ds-learn'
export { extractImportSourceText } from './import-source-repair.ts'
export const inject = ['connection']

function expandHome(p: string): string {
  return p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p
}

export function resolveDataDir(ctx: any, config?: any): string {
  if (config?.dataDir) return expandHome(String(config.dataDir))
  if (process.env.DSH_LEARN_DATA_DIR) return process.env.DSH_LEARN_DATA_DIR
  const pc = (() => { try { return ctx.get?.('profileContext') } catch { return undefined } })()
  const home = process.env.DSH_HOME || (typeof pc?.home === 'string' ? pc.home : path.join(os.homedir(), '.dsh'))
  const profile = process.env.DSH_PROFILE || 'desktop'
  return path.join(home, 'ds-learn', profile)
}

export function makeWorkspaceBridge(ctx: any, dataDir: string): WorkspaceBridge | undefined {
  if (!ctx) return undefined
  const make = (space: Space) => `DS Learn · ${space.name}`.slice(0, 120)
  const warn = (message: string): void => {
    try { ctx.logger?.warn?.(`[ds-learn] ${message}`) } catch { /* logging is optional */ }
  }
  const getRegistry = (): any => {
    try { return ctx.get?.('workspaceRegistry') } catch (error: any) {
      warn(`workspace registry lookup failed: ${String(error?.message ?? error).slice(0, 160)}`)
      return undefined
    }
  }
  const unavailable = (message: string, reason: 'registry_unavailable' | 'unlinked' = 'registry_unavailable'): LearnError =>
    new LearnError('WORKSPACE_UNAVAILABLE', message, { reason })
  const optionFrom = (workspace: any): WorkspaceOption | null => {
    if (!workspace || typeof workspace !== 'object') return null
    const id = String(workspace.id ?? workspace.workspaceId ?? '').trim()
    if (!id) return null
    const title = String(workspace.title ?? workspace.name ?? id).trim() || id
    const rawPath = workspace.path ?? workspace.cwd ?? workspace.rootPath ?? workspace.root
    const workspacePath = typeof rawPath === 'string' && rawPath.trim() ? rawPath.trim() : undefined
    return { id, title, ...(workspacePath ? { path: workspacePath } : {}) }
  }
  return {
    async ensure(space: Space): Promise<string | null> {
      const registry = getRegistry()
      if (!registry) {
        throw unavailable('DSH 工作区服务未就绪（workspaceRegistry 不可用），请重启 DSH 或在设置中选择已有工作区。')
      }
      const dir = path.join(dataDir, 'workspaces', space.id)
      try {
        fs.mkdirSync(dir, { recursive: true })
      } catch (error: any) {
        throw unavailable(`无法准备学习区工作区目录：${String(error?.message ?? error).slice(0, 160)}`, 'unlinked')
      }
      let ws: any
      if (typeof registry.resolveByPath === 'function') {
        try {
          ws = await registry.resolveByPath(dir)
        } catch (error: any) {
          throw unavailable(`解析学习区工作区失败：${String(error?.message ?? error).slice(0, 160)}`, 'unlinked')
        }
      }
      if (!ws) {
        if (typeof registry.create !== 'function') {
          throw unavailable('DSH 工作区服务未提供创建功能，请重启 DSH 或在设置中选择已有工作区。', 'unlinked')
        }
        try {
          ws = await registry.create(dir, make(space))
        } catch (error: any) {
          warn(`workspace create first attempt failed: ${String(error?.message ?? error).slice(0, 160)}`)
          try {
            ws = await registry.create(dir, `DS Learn · ${space.id.slice(-8)}`)
          } catch (error2: any) {
            warn(`workspace create failed: ${String(error2?.message ?? error2).slice(0, 160)}`)
            throw unavailable(`创建学习区工作区失败：${String(error2?.message ?? error2).slice(0, 160)}`, 'unlinked')
          }
        }
      }
      else if (ws.title !== make(space)) {
        try { await ws.setTitle?.(make(space)) } catch { /* title clash with a normal workspace is not fatal */ }
      }
      const id = String(ws?.id ?? ws?.workspaceId ?? '').trim()
      if (!id) throw unavailable('DSH 工作区创建成功但未返回工作区 ID，请重启 DSH 后重试。', 'unlinked')
      return id
    },
    async list(): Promise<WorkspaceOption[] | null> {
      const registry = getRegistry()
      if (!registry || typeof registry.list !== 'function') return null
      try {
        const rows = await registry.list()
        if (!Array.isArray(rows)) return null
        return rows.map(optionFrom).filter(Boolean) as WorkspaceOption[]
      } catch (error: any) {
        warn(`workspace list failed: ${String(error?.message ?? error).slice(0, 160)}`)
        return null
      }
    },
    async find(workspaceId: string): Promise<WorkspaceOption | null> {
      const registry = getRegistry()
      if (!registry) {
        throw unavailable('DSH 工作区服务未就绪（workspaceRegistry 不可用），请重启 DSH 后重试。')
      }
      if (typeof registry.get !== 'function' && typeof registry.list !== 'function') {
        throw unavailable('DSH 工作区服务无法查询工作区，请重启 DSH 后重试。')
      }
      try {
        if (typeof registry.get === 'function') {
          const ws = await registry.get(workspaceId)
          if (ws) {
            const option = optionFrom(ws)
            if (option) return option
          }
        }
        if (typeof registry.list === 'function') {
          const rows = await registry.list()
          if (Array.isArray(rows)) {
            const ws = rows.find((item: any) => String(item?.id ?? item?.workspaceId ?? '') === workspaceId)
            if (ws) return optionFrom(ws)
          }
        }
      } catch (error: any) {
        throw unavailable(`查询 DSH 工作区失败：${String(error?.message ?? error).slice(0, 160)}`)
      }
      return null
    },
    async rename(space: Space): Promise<void> {
      if (!space.workspaceId) return
      const registry = getRegistry()
      if (!registry) {
        throw unavailable('DSH 工作区服务未就绪（workspaceRegistry 不可用），无法更新工作区名称。')
      }
      try {
        let ws: any
        if (typeof registry.get === 'function') ws = await registry.get(space.workspaceId)
        if (!ws && typeof registry.list === 'function') {
          const rows = await registry.list()
          if (Array.isArray(rows)) {
            ws = rows.find((item: any) => String(item?.id ?? item?.workspaceId ?? '') === space.workspaceId)
          }
        }
        if (ws && typeof ws.setTitle === 'function') await ws.setTitle(make(space))
      } catch (error: any) {
        throw unavailable(`更新 DSH 工作区名称失败：${String(error?.message ?? error).slice(0, 160)}`)
      }
    },
  }
}

/**
 * One-off, gated cleanup for sessions that belonged to the old per-subject learning
 * workspaces. DSH has no public session-delete API, so detach them from the live
 * workspace registry first (updating workspace.json), then remove their session logs
 * and projection cache. The queue is stored in our settings and only contains
 * explicitly selected legacy session ids; once cleared this is a no-op forever.
 */
async function runPendingLegacySessionCleanup(ctx: any, store: LearnStore, dataDir: string): Promise<void> {
  let pending = store.pendingLegacySessionCleanup()
  if (pending.length === 0) return
  const pc = (() => { try { return ctx.get?.('profileContext') } catch { return undefined } })()
  const dshHome = process.env.DSH_HOME || (typeof pc?.home === 'string' ? pc.home : path.join(os.homedir(), '.dsh'))
  const registry = (() => { try { return ctx.get?.('workspaceRegistry') } catch { return undefined } })()
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
  for (let attempt = 0; attempt < 8 && pending.length > 0; attempt++) {
    if (typeof registry?.list !== 'function') { await wait(400); continue }
    try {
      const workspaces = registry.list() as any[]
      const learnWorkspaces = workspaces.filter(ws => String(ws?.path ?? '').includes(`${path.sep}ds-learn${path.sep}`))
      const remaining = new Set<string>()
      for (const sid of pending) {
        try {
          for (const ws of learnWorkspaces) {
            if (Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sid)) {
              await ws.detachSession(sid)
            }
          }
        } catch (error: any) {
          remaining.add(sid)
          try { ctx.logger?.warn?.(`[ds-learn] legacy session detach failed for ${sid}: ${error?.message ?? error}`) } catch { /* ignore */ }
          continue
        }
        try {
          const sessionsRoot = path.join(dshHome, 'sessions')
          if (fs.existsSync(sessionsRoot)) {
            for (const dir of fs.readdirSync(sessionsRoot)) {
              if (!dir.includes('ds-learn')) continue
              const target = path.join(sessionsRoot, dir, sid)
              if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true })
            }
          }
          const cache = path.join(dshHome, 'storages', 'session_projcache', 'sessions', `${sid}.json`)
          if (fs.existsSync(cache)) fs.rmSync(cache, { force: true })
        } catch (error: any) {
          remaining.add(sid)
          try { ctx.logger?.warn?.(`[ds-learn] legacy session file cleanup failed for ${sid}: ${error?.message ?? error}`) } catch { /* ignore */ }
        }
      }
      pending = [...remaining]
      store.setPendingLegacySessionCleanup(pending)
      if (pending.length === 0) {
        try { ctx.logger?.info?.('[ds-learn] legacy learning-workspace sessions cleaned up') } catch { /* ignore */ }
        return
      }
      await wait(500)
    } catch (error: any) {
      try { ctx.logger?.warn?.(`[ds-learn] legacy session cleanup retry: ${error?.message ?? error}`) } catch { /* ignore */ }
      await wait(500)
    }
  }
  if (pending.length > 0) {
    try { ctx.logger?.warn?.(`[ds-learn] legacy session cleanup still pending: ${pending.length}`) } catch { /* ignore */ }
  }
}

function errorResponse(error: unknown): Response {
  if (error instanceof LearnError) {
    const status = /NOT_FOUND|NOT_PREVIEW|NOT_COMMITTED/.test(error.code) ? 404
      : /CONFLICT|ALREADY|BLOCKED/.test(error.code) ? 409
        : /BUDGET|DISABLED/.test(error.code) ? 429
          : /AI_FAILED|AI_UNAVAILABLE|AI_NO_MODEL/.test(error.code) ? 502 : 400
    return Response.json({ error: { code: error.code, message: error.message, details: error.details } }, { status, headers: { 'cache-control': 'no-store' } })
  }
  const message = error instanceof Error ? error.message : 'Unexpected server error'
  return Response.json({ error: { code: 'INTERNAL', message } }, { status: 500, headers: { 'cache-control': 'no-store' } })
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((block: any) => block?.type === 'text' ? String(block.text ?? '') : '').join('\n').trim()
  }
  return ''
}

interface AutoOrganizerTiming {
  debounceMs?: number
  retryDelaysMs?: number[]
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)))
}

export function installAutoOrganizer(ctx: any, service: LearnService, timing: AutoOrganizerTiming = {}): () => void {
  if (typeof ctx.on !== 'function') return () => {}
  let disposed = false
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const seen = new Set<string>()
  const tails = new Map<string, Promise<void>>()
  const debounceMs = Number.isFinite(Number(timing.debounceMs)) ? Math.max(0, Number(timing.debounceMs)) : 1100
  const retryDelays = Array.isArray(timing.retryDelaysMs)
    ? timing.retryDelaysMs.slice(0, 2).map(value => Math.max(0, Number(value) || 0))
    : [1000, 2000]

  const isTutorSession = (session: any): boolean => {
    const presets = ctx.get?.('agentPresets')
    if (typeof presets?.presetForSession !== 'function') return false
    try { return presets.presetForSession(session) === 'ds-learn-tutor' } catch { return false }
  }

  const organizer = async (session: any, event: any): Promise<void> => {
    if (disposed) return
    const store = service.store
    if (!store.getSettings().autoAnalyze) return
    const sessionId = String(session?.id ?? '')
    if (!sessionId) return
    if (!isTutorSession(session)) return
    const events: any[] = (() => { try { return session.snapshotEvents?.() ?? [] } catch { return [] } })()
    const rawTurn = Number(event?.data?.turn)
    const turn = Number.isInteger(rawTurn) && rawTurn >= 0 ? rawTurn : undefined
    let start = -1
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]?.type === 'turn/start' && events[i]?.data?.turn === turn) { start = i; break }
    }
    const slice = start >= 0 ? events.slice(start).filter(e => Number(e.seq ?? 0) <= Number(event.seq ?? Infinity)) : events.slice(-40)
    const userParts: string[] = []
    const assistantParts: string[] = []
    for (const e of slice) {
      if (e?.type === 'user/message') {
        const src = e.data?.source?.kind
        if (src && src !== 'user') continue
        const t = contentText(e.data?.content) || contentText(e.data?.message?.content)
        if (t) userParts.push(t)
      } else if (e?.type === 'assistant/message') {
        const t = contentText(e.data?.message?.content)
        if (t) assistantParts.push(t)
      }
    }
    const user = userParts.join('\n').trim()
    const assistant = assistantParts.join('\n').trim()
    if (!assistant || (user + assistant).length < 70) return
    let cwd = ''
    try { cwd = String(session.header?.cwd ?? session.meta?.cwd ?? '') } catch { cwd = '' }
    let spaceId: string | undefined
    try {
      const reg = ctx.get?.('workspaceRegistry')
      const ws = cwd ? await reg?.resolveByPath?.(cwd) : undefined
      if (ws) spaceId = store.listSpaces().find(s => s.workspaceId === ws.id)?.id
    } catch { /* optional */ }
    if (!spaceId) spaceId = store.getSettings().activeSpaceId || store.listSpaces()[0]?.id
    if (!spaceId) return
    const storedTitle = store.getSessionMeta(spaceId, sessionId)?.title?.trim() || ''
    let liveTitle = ''
    try { liveTitle = String(session?.title ?? session?.header?.title ?? '').trim() } catch { liveTitle = '' }
    const sessionTitle = storedTitle || liveTitle || '学习会话'
    const text = `学生：${user.slice(0, 4000)}\n\n导师：${assistant.slice(0, 8000)}`
    const attempts = 1 + retryDelays.length
    let lastError: any
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (disposed) return
      try {
        const result = await service.organizeSession({
          spaceId, sessionId, sessionTitle, text, source: 'auto', ...(turn !== undefined ? { turn } : {}),
        })
        try {
          ctx.logger?.info?.(
            `[ds-learn] auto organizer ${result.skipped ? 'skipped duplicate' : 'completed'}: session=${sessionId}`
            + `${turn !== undefined ? ` turn=${turn}` : ''} created=${result.created}`,
          )
        } catch { /* logging is optional */ }
        return
      } catch (error: any) {
        lastError = error
        try {
          ctx.logger?.warn?.(
            `[ds-learn] auto organizer attempt ${attempt + 1}/${attempts} failed: ${String(error?.message ?? error).slice(0, 240)}`,
          )
        } catch { /* ignore */ }
        if (attempt < retryDelays.length) await delay(retryDelays[attempt]!)
      }
    }
    if (disposed) return
    const errorMessage = String(lastError?.message ?? lastError ?? '未知错误').slice(0, 600)
    const errorCode = typeof lastError?.code === 'string' ? lastError.code : ''
    try {
      store.recordAudit(
        spaceId, 'ai.organize.failed', `AI 自动整理失败（${attempts} 次尝试）：${errorMessage.slice(0, 180)}`,
        { sessionId, sessionTitle, turn, source: 'auto', attempts, errorCode, error: errorMessage },
        'session', sessionId,
      )
    } catch { /* failure audit must not hide the original failure */ }
    try {
      const log = typeof ctx.logger?.error === 'function' ? ctx.logger.error : ctx.logger?.warn
      log?.call(ctx.logger, `[ds-learn] auto organizer failed after ${attempts} attempts: ${errorMessage.slice(0, 240)}`)
    } catch { /* ignore */ }
  }
  let off: any
  try {
    off = ctx.on('session/event', (session: any, event: any) => {
      if (disposed || event?.type !== 'turn/end' || event?.data?.reason?.kind !== 'completed') return
      if (!service.store.getSettings().autoAnalyze) return
      const sessionId = String(session?.id ?? '')
      if (!sessionId) return
      const rawTurn = Number(event?.data?.turn)
      const turn = Number.isInteger(rawTurn) && rawTurn >= 0 ? rawTurn : undefined
      // One key per session + turn (not event seq), so duplicate turn-end events
      // cannot enqueue the same turn twice while it is pending or after it settled.
      const key = `${sessionId}:${turn !== undefined ? `turn:${turn}` : `seq:${event?.seq ?? ''}`}`
      if (timers.has(key) || seen.has(key)) return
      seen.add(key)
      if (seen.size > 2000) for (const oldKey of [...seen].slice(0, 500)) {
        if (!timers.has(oldKey)) seen.delete(oldKey)
      }
      const timer = setTimeout(() => {
        timers.delete(key)
        if (disposed) return
        const previous = tails.get(sessionId) ?? Promise.resolve()
        const next = previous.catch(() => {}).then(() => organizer(session, event))
        tails.set(sessionId, next)
        void next.then(
          () => { if (tails.get(sessionId) === next) tails.delete(sessionId) },
          () => { if (tails.get(sessionId) === next) tails.delete(sessionId) },
        )
      }, debounceMs)
      timers.set(key, timer)
    })
  } catch { return () => {} }
  return () => {
    disposed = true
    for (const t of timers.values()) clearTimeout(t)
    timers.clear()
    try { off?.() } catch { /* ignore */ }
  }
}

export async function apply(ctx: any, config?: any): Promise<void> {
  const dataDir = resolveDataDir(ctx, config)
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  fs.mkdirSync(path.join(dataDir, 'files'), { recursive: true, mode: 0o700 })
  const store = new LearnStore(path.join(dataDir, 'learn.sqlite'))
  const bridge = makeWorkspaceBridge(ctx, dataDir)
  const service = new LearnService(ctx, store, dataDir, bridge)
  ;(globalThis as any).__dsLearnService = service
  void runPendingLegacySessionCleanup(ctx, store, dataDir).catch(() => { /* retried next startup */ })
  const sweepTimer = setInterval(() => {
    try { service.sweepExpiredQuizzes() } catch (error: any) {
      try { ctx.logger?.warn?.(`[ds-learn] quiz sweep failed: ${String(error?.message ?? error).slice(0, 160)}`) } catch { /* ignore */ }
    }
    void service.processWrongKnowledgeQueue().catch((error: any) => {
      try { ctx.logger?.warn?.(`[ds-learn] wrong knowledge queue failed: ${String(error?.message ?? error).slice(0, 160)}`) } catch { /* ignore */ }
    })
  }, 10_000)
  void service.processWrongKnowledgeQueue().catch((error: any) => {
    try { ctx.logger?.warn?.(`[ds-learn] wrong knowledge startup recovery failed: ${String(error?.message ?? error).slice(0, 160)}`) } catch { /* ignore */ }
  })
  sweepTimer.unref?.()

  const route = ctx.connection.fetch.register({
    path: '/api/ds-learn/rpc',
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request: Request): Promise<Response> => {
      try {
        const declared = Number(request.headers.get('content-length') ?? NaN)
        if (Number.isFinite(declared) && declared > 80 * 1024 * 1024) {
          return Response.json({ error: { code: 'PAYLOAD_TOO_LARGE', message: '请求内容过大。' } }, { status: 413 })
        }
        const raw = await request.text()
        if (raw.length > 80 * 1024 * 1024) {
          return Response.json({ error: { code: 'PAYLOAD_TOO_LARGE', message: '请求内容过大。' } }, { status: 413 })
        }
        let body: any
        try { body = JSON.parse(raw) } catch { throw new LearnError('BAD_REQUEST', '请求不是有效的 JSON。') }
        const method = body?.method
        if (typeof method !== 'string' || method.length === 0 || method.length > 80) {
          throw new LearnError('BAD_REQUEST', '缺少操作名。')
        }
        const result = await service.dispatch(method, body?.params ?? {})
        return Response.json({ ok: true, result }, { headers: { 'cache-control': 'no-store' } })
      } catch (error) {
        return errorResponse(error)
      }
    },
  })

  const disposeService = (() => {
    try {
      if (typeof ctx.provide === 'function') return ctx.provide('dsLearn', service)
      if (ctx.reflect?.provide) return ctx.reflect.provide('dsLearn', service)
    } catch { /* service lookup stays unavailable; HTTP still works */ }
    return () => {}
  })()
  const disposeOrganizer = installAutoOrganizer(ctx, service)

  ctx.effect(() => () => {
    try { disposeOrganizer() } catch { /* ignore */ }
    try { clearInterval(sweepTimer) } catch { /* ignore */ }
    try { route?.() } catch { /* disposed */ }
    try { disposeService?.() } catch { /* disposed */ }
    try { store.close() } catch { /* closed */ }
    try { if ((globalThis as any).__dsLearnService === service) delete (globalThis as any).__dsLearnService } catch { /* ignore */ }
  }, 'ds-learn: host lifecycle')

  try {
    ctx.logger?.info?.(`[ds-learn] ready · ${dataDir}`)
  } catch { /* logging is optional */ }
}
