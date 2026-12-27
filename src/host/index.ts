import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnError, LearnStore } from './store.ts'
import { LearnService, type WorkspaceBridge } from './service.ts'
import type { Space } from '../shared/types.ts'

export const name = 'ds-learn'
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

function makeWorkspaceBridge(ctx: any, dataDir: string): WorkspaceBridge | undefined {
  const registry = (() => { try { return ctx.get?.('workspaceRegistry') } catch { return undefined } })()
  if (!registry?.create) return undefined
  const make = (space: Space) => `DS Learn · ${space.name}`.slice(0, 120)
  return {
    async ensure(space: Space): Promise<string | null> {
      const dir = path.join(dataDir, 'workspaces', space.id)
      fs.mkdirSync(dir, { recursive: true })
      let ws = await registry.resolveByPath?.(dir)
      if (!ws) {
        try { ws = await registry.create(dir, make(space)) }
        catch { ws = await registry.create(dir, `DS Learn · ${space.id.slice(-8)}`) }
      }
      else if (ws.title !== make(space)) {
        try { await ws.setTitle?.(make(space)) } catch { /* title clash with a normal workspace is not fatal */ }
      }
      return ws?.id ?? null
    },
    async rename(space: Space): Promise<void> {
      if (!space.workspaceId) return
      const ws = registry.get?.(space.workspaceId)
      if (ws && typeof ws.setTitle === 'function') await ws.setTitle(make(space))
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

function installAutoOrganizer(ctx: any, service: LearnService): () => void {
  if (typeof ctx.on !== 'function') return () => {}
  let disposed = false
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const done = new Set<string>()
  const tails = new Map<string, Promise<void>>()
  const allowedKinds = new Set(['concept', 'mistake', 'technique', 'formula', 'pitfall', 'example', 'link', 'other'])
  const organizer = async (session: any, event: any): Promise<void> => {
    const store = service.store
    if (!store.getSettings().autoAnalyze) return
    const sessionId = String(session?.id ?? '')
    if (!sessionId) return
    const sidKey = `${sessionId}:${event.data?.turn ?? ''}:${event.seq ?? ''}`
    if (done.has(sidKey)) return
    const presets = ctx.get?.('agentPresets')
    if (typeof presets?.presetForSession !== 'function') return
    try {
      const preset = presets?.presetForSession?.(session)
      if (preset !== 'ds-learn-tutor') return
    } catch { return }
    const events: any[] = (() => { try { return session.snapshotEvents?.() ?? [] } catch { return [] } })()
    const turn = event.data?.turn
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
    if (!assistant || (user + assistant).length < 70) { done.add(sidKey); return }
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
    try {
      const result = await service.ai.analyzeTurn({
        spaceId, sessionId, text: `学生：${user.slice(0, 4000)}\n\n导师：${assistant.slice(0, 8000)}`,
        sessionTitle: String(session.title ?? session.header?.title ?? '学习会话'), turn: Number(turn) || undefined,
      })
      const source = { kind: 'session' as const, sessionId, sessionTitle: String(session.title ?? session.header?.title ?? '导师会话'), turn: Number(turn) || undefined }
      const createdNodes: Array<{ id: string; title: string; parentTitle?: string }> = []
      for (const n of result.data.nodes.slice(0, 4)) {
        const kind = allowedKinds.has(n.kind) ? n.kind : 'concept'
        let existing = store.findNodeByTitle(spaceId, n.title, kind as any)
        if (existing) {
          const sessions = [...new Set([...existing.sessionIds, sessionId])]
          if (sessions.length !== existing.sessionIds.length) store.updateNode(spaceId, existing.id, { sessionIds: sessions })
          continue
        }
        if (n.parentTitle) {
          const p = store.findNodeByTitle(spaceId, n.parentTitle, 'concept')
          if (!p) {
            try { store.createNode({ spaceId, kind: 'concept', title: n.parentTitle, summary: '', contentMarkdown: '', source, sessionIds: [sessionId], aiGenerated: true, status: 'pending' }) } catch { /* duplicate */ }
          }
        }
        const node = store.createNode({
          spaceId, kind: kind as any, title: n.title, summary: n.summary, contentMarkdown: n.contentMarkdown,
          source, sessionIds: [sessionId], aiGenerated: true, status: 'pending', tags: [],
        })
        createdNodes.push({ id: node.id, title: node.title, parentTitle: n.parentTitle })
      }
      for (const c of createdNodes) {
        if (!c.parentTitle) continue
        const parent = store.findNodeByTitle(spaceId, c.parentTitle, 'concept')
        if (parent && parent.id !== c.id) { try { store.updateNode(spaceId, c.id, { parentId: parent.id }) } catch { /* ignore */ } }
      }
      for (const e of result.data.edges.slice(0, 6)) {
        const from = store.findNodeByTitle(spaceId, e.fromTitle)
        const to = store.findNodeByTitle(spaceId, e.toTitle)
        if (!from || !to || from.id === to.id) continue
        try { store.createEdge({ spaceId, from: from.id, to: to.id, relation: e.relation as any, aiGenerated: true, status: 'pending' }) } catch { /* ignore */ }
      }
      if (createdNodes.length > 0) {
        store.recordAudit(spaceId, 'ai.organize', `AI 从会话整理了 ${createdNodes.length} 个待确认知识点`, { sessionId, turn, nodes: createdNodes.map(n => n.title) }, 'session', sessionId)
      }
      done.add(sidKey)
      if (done.size > 2000) for (const key of [...done].slice(0, 500)) done.delete(key)
    } catch (error: any) {
      try { ctx.logger?.warn?.('[ds-learn] auto organizer skipped:', error?.message ?? error) } catch { /* ignore */ }
    } finally { /* queued turns run in order; nothing to clear here */ }
  }
  let off: any
  try {
    off = ctx.on('session/event', (session: any, event: any) => {
      if (disposed || event?.type !== 'turn/end' || event?.data?.reason?.kind !== 'completed') return
      const key = `${session?.id}:${event?.data?.turn}:${event?.seq}`
      if (timers.has(key) || done.has(key)) return
      const timer = setTimeout(() => {
        timers.delete(key)
        if (disposed) return
        const sid = String(session?.id ?? '')
        const previous = tails.get(sid) ?? Promise.resolve()
        const next = previous.catch(() => {}).then(() => organizer(session, event))
        tails.set(sid, next)
        void next.then(() => { if (tails.get(sid) === next) tails.delete(sid) }, () => { if (tails.get(sid) === next) tails.delete(sid) })
      }, 1100)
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
    try { route?.() } catch { /* disposed */ }
    try { disposeService?.() } catch { /* disposed */ }
    try { store.close() } catch { /* closed */ }
    try { if ((globalThis as any).__dsLearnService === service) delete (globalThis as any).__dsLearnService } catch { /* ignore */ }
  }, 'ds-learn: host lifecycle')

  try {
    ctx.logger?.info?.(`[ds-learn] ready · ${dataDir}`)
  } catch { /* logging is optional */ }
}
