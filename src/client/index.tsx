import React from 'react'
import baseCss from './base.css'
import { KATEX_CSS } from '../generated/katex-css.ts'
import { api, installTransport } from './api.ts'
import { RpcError } from '../shared/rpc.ts'
import { DslProvider, useDsl, type NavIntent, type ViewName } from './app.tsx'
import { BrandMark, Icon, type IconName } from './icons.tsx'
import { Button, Field, IconButton, Modal } from './ui.tsx'
import { shortDate } from '../shared/util.ts'
import { TodayPage } from './pages/Today.tsx'
import { BankPage } from './pages/Bank.tsx'
import { QuizPage } from './pages/Quiz.tsx'
import { GraphPage } from './pages/Graph.tsx'
import { ImportPage } from './pages/Import.tsx'
import { KnowledgePage } from './pages/Knowledge.tsx'
import { ReportsPage } from './pages/Reports.tsx'
import { SettingsPage } from './pages/Settings.tsx'
import type { SessionMeta } from '../shared/types.ts'

// ── transport: DSH's authenticated same-origin fetch bridge ──────────────────
const transport = async (method: string, params: any): Promise<any> => {
  let res: Response
  try {
    res = await fetch('/api/ds-learn/rpc', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method, params: params ?? {} }),
    })
  } catch (error: any) {
    throw new RpcError('NETWORK', error?.message ? `无法连接学习后台：${error.message}` : '无法连接学习后台。')
  }
  let data: any = null
  try { data = await res.json() } catch { /* non-JSON */ }
  if (!res.ok || !data?.ok) {
    throw new RpcError(String(data?.error?.code ?? `HTTP_${res.status}`), String(data?.error?.message ?? `学习后台返回错误（${res.status}）。`), data?.error?.details)
  }
  return data.result
}

// ── Learn main-panel registration. Learn is a native DSH main panel now, not an overlay. ──
let lastLearnView: ViewName = 'today'
let chatLauncher: ((intent: NavIntent) => void) | null = null
let cancelChatRequests: (() => void) | null = null
const lastTutorSessions = new Map<string, string>()
const LAST_TUTOR_PREFIX = 'dsl.lastTutorSession.'

function readLastTutorSession(spaceId: string): string | null {
  try {
    const stored = window.localStorage.getItem(LAST_TUTOR_PREFIX + spaceId)
    if (stored) return stored
  } catch { /* storage is optional */ }
  return lastTutorSessions.get(spaceId) ?? null
}

function rememberTutorSession(spaceId: string, sessionId: string): void {
  lastTutorSessions.set(spaceId, sessionId)
  try { window.localStorage.setItem(LAST_TUTOR_PREFIX + spaceId, sessionId) } catch { /* storage is optional */ }
}

function forgetTutorSession(spaceId: string, sessionId?: string): void {
  if (sessionId && lastTutorSessions.get(spaceId) !== sessionId) return
  lastTutorSessions.delete(spaceId)
  try { window.localStorage.removeItem(LAST_TUTOR_PREFIX + spaceId) } catch { /* storage is optional */ }
}
const TUTOR_SESSIONS_KEY = 'dsl.tutorSessionIds'
/** Split the free-form tag draft (commas / Chinese commas / newlines) into a unique list. */
function parseTagDraft(text: string | undefined): string[] {
  return [...new Set(String(text ?? '').split(/[,，\n]/).map(tag => tag.trim()).filter(Boolean))]
}
function sameTagList(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  const set = new Set(a)
  return b.every(tag => set.has(tag))
}
function sessionTimeValue(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const parsed = Date.parse(String(value ?? ''))
  return Number.isFinite(parsed) ? parsed : 0
}
function sessionTimeText(value: unknown): string {
  const time = sessionTimeValue(value)
  if (!time) return ''
  const d = new Date(time)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`
}
/** Human-readable conversation name: native title, stored title, then a dated tag-based fallback. Never an id. */
function sessionDisplayName(row: any, meta?: SessionMeta): string {
  const direct = String(row?.title ?? row?.displayTitle ?? row?.name ?? '').trim()
  if (direct) return direct
  const saved = String(meta?.title ?? '').trim()
  if (saved) return saved
  const when = sessionTimeText(row?.updatedAt ?? row?.createdAt ?? meta?.updatedAt)
  const tag = meta?.tags?.[0]
  return `${tag ? `${tag} · ` : ''}学习会话${when ? ` · ${when}` : ''}`
}
function loadTutorSessionIds(): string[] {
  try {
    const raw = window.localStorage.getItem(TUTOR_SESSIONS_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.filter((id: unknown): id is string => typeof id === 'string').slice(-300) : []
  } catch { return [] }
}
const tutorSessionIds = new Set<string>(typeof window === 'undefined' ? [] : loadTutorSessionIds())
if (typeof window !== 'undefined') {
  try {
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i)
      if (key?.startsWith(LAST_TUTOR_PREFIX)) {
        const id = window.localStorage.getItem(key)
        if (id) tutorSessionIds.add(id)
      }
    }
  } catch { /* storage is optional */ }
}
function markTutorSession(sessionId: string): void {
  if (!sessionId || tutorSessionIds.has(sessionId)) return
  tutorSessionIds.add(sessionId)
  while (tutorSessionIds.size > 300) {
    const first = tutorSessionIds.values().next().value
    if (typeof first !== 'string') break
    tutorSessionIds.delete(first)
  }
  try { window.localStorage.setItem(TUTOR_SESSIONS_KEY, JSON.stringify([...tutorSessionIds])) } catch { /* storage is optional */ }
}
function NavIcon({ size = 18 }: { size?: number; active?: boolean }): React.ReactElement {
  return <BrandMark size={Math.min(22, Math.max(16, size))} />
}

/** Native conversation header/hero action: a persistent way back to the Learn workspace. */
function LearnSessionBackIfTutor({ sessionId, preset, openLearn }: { sessionId?: string; preset?: unknown; openLearn: () => void }): React.ReactElement | null {
  const known = Boolean(sessionId && tutorSessionIds.has(sessionId))
  if (preset !== 'ds-learn-tutor' && !known) return null
  return (
    <button type="button" className="dsl-session-back" title="返回 DS Learn 学习工作台" onClick={openLearn}>
      <Icon name="graduation" size={14} aria-hidden="true" />
      <span>学习工作台</span>
    </button>
  )
}

function LearnSessionBackWithSessions({ sessionId, useSessions, openLearn }: { sessionId?: string; useSessions: (selector: (state: any) => unknown) => unknown; openLearn: () => void }): React.ReactElement | null {
  const preset = useSessions((state: any) => state?.byId?.[sessionId ?? '']?.projectionValues?.agentPreset)
  return <LearnSessionBackIfTutor sessionId={sessionId} preset={preset} openLearn={openLearn} />
}

/**
 * `conversation.session.header.actions` / `conversation.hero.options` both provide
 * sessionId + useSessions. Only DS Learn tutor sessions may show the back button; ordinary
 * DSH sessions (in any workspace) must not get it. The hero slot covers blank sessions
 * where DSH hides the whole session header (`hideChrome: blank`).
 */
function LearnSessionBackButton({ sessionId, useSessions, openLearn }: { sessionId?: string; useSessions?: (selector: (state: any) => unknown) => unknown; openLearn: () => void }): React.ReactElement | null {
  if (typeof useSessions === 'function') {
    return <LearnSessionBackWithSessions sessionId={sessionId} useSessions={useSessions} openLearn={openLearn} />
  }
  return <LearnSessionBackIfTutor sessionId={sessionId} openLearn={openLearn} />
}

function LearnPresetLock(): React.ReactElement {
  return (
    <span title="DS Learn 会话固定使用学习教练预设。模型与思考等级仍可在输入栏调整。"
      style={{
        display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 10px', borderRadius: 999,
        fontSize: 12, fontWeight: 650, lineHeight: 1.4, color: 'currentColor',
        border: '1px solid var(--dsw-alias-border-l2, var(--dsw-alias-border-l1, rgba(127,127,127,.35)))',
        background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,.10))',
      }}>
      <Icon name="graduation" size={14} />
      DS Learn Tutor
      <span style={{ opacity: .62, fontWeight: 500 }}>预设已固定</span>
    </span>
  )
}

class PageBoundary extends React.Component<{ children: React.ReactNode; resetKey: string }, { error: Error | null }> {
  state = { error: null as Error | null }
  static getDerivedStateFromError(error: Error): { error: Error } { return { error } }
  componentDidUpdate(prevProps: { resetKey: string }): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null })
  }
  render(): React.ReactNode {
    if (this.state.error) {
      return (
        <div className="dsl-page dsl-page-fallback" role="alert">
          <div className="dsl-boot-card">
            <div className="dsl-boot-eyebrow">DeepSeek Learn</div>
            <h1>这个页面暂时打不开</h1>
            <p>{this.state.error.message || '发生了未知错误。'}</p>
            <div className="dsl-row"><button type="button" className="dsl-btn dsl-btn--primary" onClick={() => this.setState({ error: null })}>重试</button></div>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

function LearnFrame({ ctx }: { ctx: any }): React.ReactElement {
  const dsl = useDsl()
  const view = dsl.view
  const dslRef = React.useRef(dsl)
  dslRef.current = dsl
  const chatSessionIdRef = React.useRef<string | null>(null)
  const creatingRef = React.useRef(false)
  const generationRef = React.useRef(0)
  const mountedRef = React.useRef(true)
  const [creatingChat, setCreatingChat] = React.useState(false)
  const [moreOpen, setMoreOpen] = React.useState(false)
  const [sessionManagerOpen, setSessionManagerOpen] = React.useState(false)
  const [managerSessions, setManagerSessions] = React.useState<any[]>([])
  const [sessionMetaMap, setSessionMetaMap] = React.useState<Record<string, SessionMeta>>({})
  const [tagDrafts, setTagDrafts] = React.useState<Record<string, string>>({})
  const [savingTagId, setSavingTagId] = React.useState('')
  const mainRef = React.useRef<HTMLElement | null>(null)
  React.useLayoutEffect(() => {
    const el = mainRef.current
    if (el) el.scrollTop = 0
  }, [view, dsl.activeSpace.id, dsl.activeTag])

  const sessionsService = (() => { try { return ctx.get?.('sessions') ?? ctx.sessions } catch { return undefined } })()
  const workspacesService = (() => { try { return ctx.get?.('workspaces') ?? ctx.workspaces } catch { return undefined } })()

  const rowsFor = React.useCallback((workspaceId: string | undefined): any[] => {
    if (!workspaceId) return []
    const w = workspacesService?.list?.getSnapshot?.()
    const s = sessionsService?.list?.getSnapshot?.()
    const ws = (w?.items ?? []).find((x: any) => x.workspaceId === workspaceId)
    if (!ws) return []
    const archived = new Set<string>(w?.archivedSessionIds ?? [])
    return (ws.sessionIds ?? [])
      .map((id: string) => s?.byId?.[id])
      .filter(Boolean)
      .filter((row: any) => row.origin !== 'subagent' && row.origin !== 'side')
      .filter((row: any) => !archived.has(row.id))
      .sort((a: any, b: any) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0))
  }, [sessionsService, workspacesService])

  const buildManagerSessions = React.useCallback((): any[] => {
    const s = sessionsService?.list?.getSnapshot?.()
    const w = workspacesService?.list?.getSnapshot?.()
    const learnWorkspaceSessionIds = new Set<string>()
    for (const ws of (w?.items ?? []) as any[]) {
      const marker = `${ws?.path ?? ws?.cwd ?? ws?.directory ?? ''} ${ws?.title ?? ''}`
      if (marker.includes('/ds-learn/') || marker.includes('DS Learn') || marker.includes('DeepSeek Learn')) {
        for (const id of (ws?.sessionIds ?? [])) learnWorkspaceSessionIds.add(String(id))
      }
    }
    const archived = new Set<string>(w?.archivedSessionIds ?? [])
    const rows = Object.values(s?.byId ?? {}).filter((row: any) => row?.id && !['subagent', 'side'].includes(row.origin) && !archived.has(row.id) && (
      learnWorkspaceSessionIds.has(row.id) || tutorSessionIds.has(row.id) ||
      row.projectionValues?.agentPreset === 'ds-learn-tutor' || row.agentPreset === 'ds-learn-tutor'
    ))
    rows.sort((a: any, b: any) => (Number(b.updatedAt) || Date.parse(String(b.updatedAt ?? '')) || 0) - (Number(a.updatedAt) || Date.parse(String(a.updatedAt ?? '')) || 0))
    return rows
  }, [sessionsService, workspacesService])

  const openSessionManager = React.useCallback(async () => {
    setSessionManagerOpen(true)
    const rows = buildManagerSessions()
    setManagerSessions(rows)
    try {
      const metas = await api.listSessionMeta(dslRef.current.activeSpace.id)
      const map: Record<string, SessionMeta> = {}
      for (const m of metas) map[m.sessionId] = m
      setSessionMetaMap(map)
      const drafts: Record<string, string> = {}
      for (const row of rows) drafts[row.id] = (map[row.id]?.tags ?? []).join('，')
      setTagDrafts(drafts)
    } catch (error: any) {
      dslRef.current.toast(error?.message ?? '读取会话标签失败。', 'error')
    }
  }, [buildManagerSessions])

  const saveSessionTags = React.useCallback(async (row: any) => {
    const id = String(row.id ?? '')
    if (!id || savingTagId) return
    const tags = parseTagDraft(tagDrafts[id])
    const title = sessionDisplayName(row, sessionMetaMap[id])
    setSavingTagId(id)
    try {
      const meta = await api.tagSession(dslRef.current.activeSpace.id, id, tags, title)
      setSessionMetaMap(prev => ({ ...prev, [id]: meta }))
      setTagDrafts(prev => ({ ...prev, [id]: meta.tags.join('，') }))
      await dslRef.current.refreshSpaces()
      dslRef.current.toast('会话标签已保存，题库与知识树会按标签聚合。', 'success')
    } catch (error: any) {
      dslRef.current.toast(error?.message ?? '保存会话标签失败。', 'error')
    } finally {
      setSavingTagId('')
    }
  }, [savingTagId, tagDrafts, sessionMetaMap])

  React.useEffect(() => {
    mountedRef.current = true
    cancelChatRequests = () => {
      generationRef.current += 1
      creatingRef.current = false
      setCreatingChat(false)
    }
    return () => {
      mountedRef.current = false
      generationRef.current += 1
      cancelChatRequests = null
    }
  }, [])

  const waitForWorkspace = async (workspaceId: string): Promise<void> => {
    const started = Date.now()
    while (Date.now() - started < 2600) {
      const snap = workspacesService?.list?.getSnapshot?.()
      if (snap?.items?.some((w: any) => w.workspaceId === workspaceId)) return
      await new Promise(resolve => window.setTimeout(resolve, 90))
    }
    throw new Error('学习区还没有同步到 DSH，请稍后重试。')
  }

  const openChat = React.useCallback(async (intent: NavIntent = {}) => {
    // A request already in flight will either finish (or be cancelled on exit/switch).
    // Ignoring repeat clicks prevents creating orphan sessions while staying cancellable.
    if (creatingRef.current) return
    const gen = ++generationRef.current
    creatingRef.current = true
    setCreatingChat(true)
    const cur = dslRef.current
    const activeAtStart = cur.activeSpace.id
    const stale = () => !mountedRef.current || gen !== generationRef.current || dslRef.current.activeSpace.id !== activeAtStart
    try {
      // ctx.get never requires a Cordis inject declaration; keep the fallback for older runtimes.
      let uiWorkspace: any
      try { uiWorkspace = ctx.get?.('uiWorkspace') ?? ctx.uiWorkspace } catch { uiWorkspace = undefined }
      if (typeof uiWorkspace?.openSession !== 'function') {
        throw new Error('当前 DSH 没有提供打开会话的入口，无法进入导师对话。')
      }
      let workspaceId = cur.activeSpace.workspaceId
      if (!workspaceId || !workspacesService?.list?.getSnapshot?.()?.items?.some((w: any) => w.workspaceId === workspaceId)) {
        const space = await api.ensureWorkspace(activeAtStart)
        if (stale()) return
        workspaceId = space.workspaceId
        if (!workspaceId) throw new Error('这个学习区还没有关联到 DSH 工作区，稍后重试。')
        await waitForWorkspace(workspaceId)
        if (stale()) return
        void cur.refreshSpaces()
      }
      const rows = rowsFor(workspaceId)
      let target: string | undefined
      if (intent.sessionId && rows.some(row => row.id === intent.sessionId)) target = intent.sessionId
      if (!target && !intent.newSession) {
        if (chatSessionIdRef.current && rows.some(row => row.id === chatSessionIdRef.current)) target = chatSessionIdRef.current
        else {
          const last = readLastTutorSession(activeAtStart)
          if (last && rows.some(row => row.id === last)) target = last
          else target = rows.find((row: any) => row.projectionValues?.agentPreset === 'ds-learn-tutor' || row.agentPreset === 'ds-learn-tutor')?.id
            // These rows belong to the dedicated DS Learn workspace. If projection metadata has
            // not reached this client yet, reopening the latest session beats minting another blank one.
            ?? rows[0]?.id
        }
      }
      if (!target) {
        const sdk = ctx.get?.('sessions') ?? ctx.sessions
        if (!sdk?.create) throw new Error('当前 DSH 版本没有提供会话创建入口。')
        const id = await sdk.create({ workspaceId, agentPreset: 'ds-learn-tutor' })
        if (stale()) return
        target = String(id)
        // Open first; giving the new session a title is best-effort and must never delay or
        // cancel the user's navigation into the conversation.
        chatSessionIdRef.current = target
        rememberTutorSession(activeAtStart, target)
        markTutorSession(target)
        const tags = intent.tags && intent.tags.length > 0 ? [...new Set(intent.tags)] : (cur.activeTag ? [cur.activeTag] : [])
        const title = `${tags[0] || '学习'} · 导师对话 ${new Date().toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })}`
        void api.tagSession(activeAtStart, target, tags, title).catch(() => { /* tagging is best-effort; session still opens */ })
        uiWorkspace.openSession(target)
        try {
          const remote = ctx.get?.('remote') ?? ctx.remote
          void Promise.resolve(remote?.session?.rename?.({ sessionId: target, title })).catch(() => {})
        } catch { /* default title is fine */ }
        return
      }
      if (stale()) return
      chatSessionIdRef.current = target
      rememberTutorSession(activeAtStart, target)
      markTutorSession(target)
      uiWorkspace.openSession(target)
    } catch (error: any) {
      if (!stale()) {
        cur.toast(error?.rpcError?.message ?? error?.message ?? '打开学习对话失败。', 'error')
        cur.navigate('today')
      }
    } finally {
      if (gen === generationRef.current) {
        creatingRef.current = false
        setCreatingChat(false)
      }
    }
  }, [ctx, rowsFor, waitForWorkspace, workspacesService])

  const exitLearn = React.useCallback(() => {
    try { ctx.layout?.selectPanel?.(null) } catch { /* layout unavailable */ }
  }, [ctx])

  React.useEffect(() => {
    const launcher = (intent: NavIntent) => { void openChat(intent) }
    chatLauncher = launcher
    return () => { if (chatLauncher === launcher) chatLauncher = null }
  }, [openChat])

  const nav = (v: ViewName, intent?: NavIntent) => { dsl.navigate(v, intent) }
  const learnTabs: Array<{ view: ViewName; label: string; icon: IconName }> = [
    { view: 'today', label: '今日学习', icon: 'today' },
    { view: 'graph', label: '知识树', icon: 'graph' },
    { view: 'bank', label: '题库', icon: 'bank' },
    { view: 'wrong', label: '错题库', icon: 'wrong' },
    { view: 'quiz', label: '测验', icon: 'quiz' },
    { view: 'import', label: '导入中心', icon: 'upload' },
    { view: 'knowledge', label: '知识库', icon: 'book' },
    { view: 'reports', label: '学习报告', icon: 'report' },
    { view: 'settings', label: '设置', icon: 'settings' },
  ]

  const bottomItems: Array<{ view: ViewName; label: string; icon: IconName; mentor?: boolean }> = [
    { view: 'today', label: '今日', icon: 'today' },
    { view: 'chat', label: '导师', icon: 'chat', mentor: true },
    { view: 'graph', label: '知识树', icon: 'graph' },
    { view: 'bank', label: '题库', icon: 'bank' },
    { view: 'quiz', label: '测验', icon: 'quiz' },
  ]

  const sheetItem = (v: ViewName, label: string, icon: IconName) => (
    <button key={v} type="button" className="dsl-sheet-item" onClick={() => { setMoreOpen(false); nav(v) }}><Icon name={icon} size={17} /><span>{label}</span></button>
  )

  const page = (() => {
    switch (view) {
      case 'today': return <TodayPage />
      case 'bank': return <BankPage />
      case 'wrong': return <BankPage wrongMode />
      case 'quiz': return <QuizPage />
      case 'graph': return <GraphPage />
      case 'import': return <ImportPage />
      case 'knowledge': return <KnowledgePage />
      case 'reports': return <ReportsPage />
      case 'settings': return <SettingsPage />
      default: return null
    }
  })()

  return (
    <div className="dsl-root dsl-embedded"
      data-dsl-theme={dsl.theme} data-dsl-contrast={dsl.settings.highContrast ? 'high' : undefined}
      data-dsl-motion={dsl.reducedMotion ? 'reduced' : 'full'} data-dsl-gradient={dsl.settings.gradient ? 'on' : 'off'}>
      <div className="dsl-app">
        <div className="dsl-main-shell">
          <header className="dsl-shellbar" aria-label="DS Learn 工作台">
            <div className="dsl-shellbar-top">
              <div className="dsl-shellbrand">
                <BrandMark size={31} />
                <div className="dsl-shellbrand-text">
                  <span className="dsl-shellbrand-name">DeepSeek Learn</span>
                  <span className="dsl-shellbrand-sub">学习工作台</span>
                </div>
              </div>
              <div className="dsl-shell-space">
                <label htmlFor="dsl-shell-space" className="dsl-shell-space-label">学习范围</label>
                <select id="dsl-shell-space" className="dsl-space-select" aria-label="按会话标签筛选学习范围" value={dsl.activeTag}
                  onChange={e => void dsl.selectTag(e.target.value)}>
                  <option value="">全部会话与资料</option>
                  {dsl.tags.map(t => <option key={t} value={t}>{t}</option>)}
                  {dsl.activeTag && !dsl.tags.includes(dsl.activeTag) ? <option value={dsl.activeTag}>{dsl.activeTag}</option> : null}
                </select>
                <Button variant="secondary" size="sm" icon="edit" onClick={() => void openSessionManager()} title="给会话打标签并管理聚合范围">会话标签</Button>
              </div>
              <div className="dsl-shellbar-actions">
                <Button variant="ghost" size="sm" icon="plus" onClick={() => void openChat({ newSession: true })}
                  disabled={creatingChat} title="开始新的导师对话">新对话</Button>
                <Button variant="primary" size="sm" icon="chat" onClick={() => void openChat()}
                  loading={creatingChat} title="打开 AI 导师对话">AI 导师</Button>
                <Button variant="ghost" size="sm" icon="logout" onClick={exitLearn} title="返回 DSH 原生界面">返回 DSH</Button>
              </div>
            </div>
            <nav className="dsl-shelltabs" aria-label="学习功能">
              {learnTabs.map(item => (
                <button key={item.view} type="button" aria-current={view === item.view ? 'page' : undefined}
                  className={`dsl-shelltab ${view === item.view ? 'is-active' : ''}`} onClick={() => nav(item.view)}>
                  <Icon name={item.icon} size={16} aria-hidden="true" />
                  <span>{item.label}</span>
                  {item.view === 'wrong' && item.view === view ? <span className="dsl-shelltab-dot" aria-hidden="true" /> : null}
                </button>
              ))}
            </nav>
          </header>

          <div className="dsl-mobile-top">
            <div className="dsl-mobile-brand"><BrandMark size={28} /><span className="dsl-mobile-brand-name">DS Learn</span></div>
            <select className="dsl-space-select" aria-label="按会话标签筛选学习范围" value={dsl.activeTag}
              onChange={e => void dsl.selectTag(e.target.value)}>
              <option value="">全部会话与资料</option>
              {dsl.tags.map(t => <option key={t} value={t}>{t}</option>)}
            </select>
            <IconButton icon="edit" label="会话标签" size="md" onClick={() => void openSessionManager()} />
            <IconButton icon="settings" label="设置" size="md" onClick={() => nav('settings')} />
          </div>

          <main ref={mainRef} className={`dsl-main ${view === 'graph' ? 'dsl-main--flush' : ''}`}>
            <div key={`${view}:${dsl.activeSpace.id}:${dsl.activeTag}`} className={`dsl-page ${view === 'graph' ? 'dsl-page--flush' : ''}`}>
              <PageBoundary resetKey={`${view}:${dsl.activeSpace.id}:${dsl.activeTag}:${dsl.refreshKey}`}>{page}</PageBoundary>
            </div>
          </main>

          <nav className="dsl-bottom-nav" aria-label="学习导航">
            {bottomItems.map(item => {
              const active = view === item.view || (item.view === 'bank' && view === 'wrong')
              return (
                <button key={item.view} type="button" className={`dsl-bottom-item ${item.mentor ? 'dsl-bottom-item--mentor' : ''} ${active ? 'is-active' : ''}`}
                  onClick={() => nav(item.view, item.view === 'chat' ? {} : undefined)}>
                  <Icon name={item.icon} size={20} /><span>{item.label}</span>
                </button>
              )
            })}
            <button type="button" className="dsl-bottom-item" onClick={() => setMoreOpen(true)}><Icon name="more" size={20} /><span>更多</span></button>
          </nav>
        </div>
      </div>

      {creatingChat ? (
        <div className="dsl-chat-loading" role="status">
          <span className="dsl-spinner" aria-hidden="true" />
          <span>正在准备导师会话…</span>
        </div>
      ) : null}

      <Modal open={moreOpen} onClose={() => setMoreOpen(false)} title="更多学习功能" size="sm">
        <div className="dsl-more-sheet">
          <div className="dsl-sheet-list">
            {sheetItem('wrong', '错题库', 'wrong')}
            {sheetItem('import', '导入中心', 'upload')}
            {sheetItem('knowledge', '知识库', 'book')}
            {sheetItem('reports', '学习报告', 'report')}
            {sheetItem('settings', '设置', 'settings')}
            <button type="button" className="dsl-sheet-item" onClick={() => { setMoreOpen(false); nav('chat', { newSession: true }) }}><Icon name="plus" size={17} /><span>新导师对话</span></button>
            <button type="button" className="dsl-sheet-item" onClick={() => { setMoreOpen(false); exitLearn() }}><Icon name="logout" size={17} /><span>返回 DSH</span></button>
          </div>
          <p className="dsl-caption dsl-mt-12">学习范围按会话标签聚合：同一标签下的多个会话共享题库、错题与知识树；模型与思考等级在导师会话输入栏中调整。</p>
        </div>
      </Modal>

      <Modal open={sessionManagerOpen} onClose={() => setSessionManagerOpen(false)} title="会话标签" icon="book" size="md"
        description="会话是学习单元。给会话打上标签（例如：数学、高数），多个会话的题目、错题和知识树会在同一标签视图下聚合。">
        <div className="dsl-col">
          <div className="dsl-notice dsl-notice--info"><Icon name="info" size={16} /><div>一个会话可添加多个标签：点下方已有标签快速添加，或在输入框里输入后保存。保存后可在顶栏「学习范围」选择标签查看聚合题库与知识树；不选标签时显示全部。新对话会自动继承当前学习范围作为标签。</div></div>
          {managerSessions.length === 0 ? (
            <div className="dsl-empty-quiet">还没有可标记的导师会话。点击「新对话」或「AI 导师」开始一个会话后，再回来打标签。</div>
          ) : (
            <div className="dsl-session-manager">
              {managerSessions.map(row => {
                const id = String(row.id)
                const meta = sessionMetaMap[id]
                const title = sessionDisplayName(row, meta)
                const updatedLabel = sessionTimeText(row.updatedAt ?? row.createdAt ?? meta?.updatedAt)
                const currentTags = parseTagDraft(tagDrafts[id])
                const savedTags = meta?.tags ?? []
                const dirty = !sameTagList(currentTags, savedTags)
                const knownTags = [...new Set([...dsl.tags, ...Object.values(sessionMetaMap).flatMap(item => item.tags)])]
                  .filter(tag => !currentTags.includes(tag)).slice(0, 8)
                const addTag = (tag: string) => {
                  setTagDrafts(prev => {
                    const next = parseTagDraft(prev[id])
                    if (!next.includes(tag)) next.push(tag)
                    return { ...prev, [id]: next.join('，') }
                  })
                }
                const removeTag = (tag: string) => {
                  setTagDrafts(prev => ({ ...prev, [id]: parseTagDraft(prev[id]).filter(item => item !== tag).join('，') }))
                }
                return (
                  <div key={id} className="dsl-session-row">
                    <div className="dsl-session-row-head">
                      <div className="dsl-session-row-main">
                        <div className="dsl-session-row-title" title={title}>{title}</div>
                        <div className="dsl-session-row-sub">{updatedLabel ? `最近更新 ${updatedLabel}` : '导师会话'}</div>
                      </div>
                      <span className="dsl-session-row-count">{currentTags.length > 0 ? `${currentTags.length} 个标签` : '未分类'}</span>
                    </div>
                    <div className="dsl-session-taglist" aria-label={`${title} 已添加的标签`}>
                      {currentTags.length > 0 ? currentTags.map(tag => (
                        <span key={tag} className="dsl-session-tag-chip">
                          <span>{tag}</span>
                          <button type="button" aria-label={`移除标签 ${tag}`} title={`移除标签 ${tag}`} onClick={() => removeTag(tag)} disabled={savingTagId === id}>
                            <Icon name="close" size={11} />
                          </button>
                        </span>
                      )) : <span className="dsl-session-tag-empty">还没有标签，添加后会出现在顶栏「学习范围」中</span>}
                    </div>
                    <div className="dsl-session-row-edit">
                      <input className="dsl-input" aria-label={`添加 ${title} 的标签`} placeholder="添加标签，如：数学，高数（多个用逗号分隔）"
                        value={tagDrafts[id] ?? ''} onChange={e => setTagDrafts(prev => ({ ...prev, [id]: e.target.value }))}
                        onKeyDown={event => {
                          if (event.nativeEvent.isComposing || event.keyCode === 229) return
                          if (event.key === 'Enter') {
                            event.preventDefault()
                            if (dirty && !savingTagId) void saveSessionTags(row)
                          }
                        }} />
                      <Button size="sm" variant={dirty ? 'primary' : 'secondary'} loading={savingTagId === id} disabled={!dirty || (!!savingTagId && savingTagId !== id)}
                        onClick={() => void saveSessionTags(row)}>保存</Button>
                    </div>
                    {knownTags.length > 0 ? (
                      <div className="dsl-session-tag-suggest">
                        <span className="dsl-session-tag-suggest-label">已有标签</span>
                        {knownTags.map(tag => (
                          <button key={tag} type="button" className="dsl-session-tag-suggest-btn" disabled={savingTagId === id}
                            onClick={() => addTag(tag)}><span aria-hidden="true">＋</span>{tag}</button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </Modal>

      <div className="dsl-toasts" aria-live="polite" aria-atomic="false">
        {dsl.toasts.map(t => (
          <div key={t.id} className={`dsl-toast ${t.kind === 'error' ? 'dsl-toast--error' : t.kind === 'success' ? 'dsl-toast--success' : ''}`} role={t.kind === 'error' ? 'alert' : 'status'}>
            <span className="dsl-grow">{t.message}</span>
            <button type="button" aria-label="关闭提示" onClick={() => dsl.dismissToast(t.id)}><Icon name="close" size={14} /></button>
          </div>
        ))}
      </div>
    </div>
  )
}

export const name = 'ds-learn-client'
// uiWorkspace is used for openSession; Cordis property access requires the service to be
// declared here (ctx.get is the only un-injected alternative). Keep the others explicit too.
export const inject = ['slots', 'layout', 'uiWorkspace', 'sessions', 'workspaces', 'remote']

/** Shadow DSH's blank-session preset picker only while the current conversation is a Learn tutor session. */
function installTutorPresetLock(ctx: any): void {
  let heroLock: (() => void) | null = null
  let disposed = false
  const currentSessionId = (): string => {
    try {
      const ws = ctx.get?.('uiWorkspace') ?? ctx.uiWorkspace
      const selection = ws?.selection?.getSnapshot?.()
      return selection?.sessionId ? String(selection.sessionId) : ''
    } catch { return '' }
  }
  const isTutor = (): boolean => {
    const sid = currentSessionId()
    if (!sid) return false
    if (tutorSessionIds.has(sid)) return true
    try {
      const sessions = ctx.get?.('sessions') ?? ctx.sessions
      const row = sessions?.list?.getSnapshot?.()?.byId?.[sid]
      return row?.projectionValues?.agentPreset === 'ds-learn-tutor' || row?.agentPreset === 'ds-learn-tutor'
    } catch { return false }
  }
  const sync = (): void => {
    if (disposed) return
    let should = false
    try { should = isTutor() } catch { should = false }
    if (should && !heroLock) {
      try {
        const dispose = ctx.slots.inject('conversation.hero.agentPreset', () => ctx.slots.register({
          name: 'conversation.hero.agentPreset', priority: -1000,
        }, LearnPresetLock as any))
        heroLock = typeof dispose === 'function' ? dispose : () => {}
      } catch { heroLock = null }
    } else if (!should && heroLock) {
      try { heroLock() } catch { /* owner already disposed */ }
      heroLock = null
    }
  }
  ctx.effect(() => {
    let offSelection: (() => void) | undefined
    let offSessions: (() => void) | undefined
    try {
      const ws = ctx.get?.('uiWorkspace') ?? ctx.uiWorkspace
      if (typeof ws?.selection?.subscribe === 'function') offSelection = ws.selection.subscribe(sync)
    } catch { /* selection store is optional */ }
    try {
      const sessions = ctx.get?.('sessions') ?? ctx.sessions
      if (typeof sessions?.list?.subscribe === 'function') offSessions = sessions.list.subscribe(sync)
    } catch { /* session list is optional */ }
    sync()
    return () => {
      disposed = true
      try { offSelection?.() } catch { /* ignore */ }
      try { offSessions?.() } catch { /* ignore */ }
      try { heroLock?.() } catch { /* ignore */ }
      heroLock = null
    }
  }, 'ds-learn: tutor preset lock')
}

export function apply(ctx: any): void {
  installTransport(transport as any)
  ctx.effect(() => () => {
    cancelChatRequests?.()
    chatLauncher = null
  }, 'ds-learn: reset module state')

  ctx.effect(() => {
    if (typeof document === 'undefined') return () => {}
    document.getElementById('dsh-ds-learn-style')?.remove()
    const style = document.createElement('style')
    style.id = 'dsh-ds-learn-style'
    style.textContent = KATEX_CSS + '\n' + baseCss
    document.head.appendChild(style)
    return () => { style.remove() }
  }, 'ds-learn: styles')

  // Learn is a native DSH main area panel. No full-window overlay and no custom sidebar:
  // the native DSH sidebar remains the single primary navigation with the DS Learn entry.
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main', key: 'ds-learn',
  }, (props: any) => <LearnRoot ctx={ctx} />))

  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: 'ds-learn', order: -100, label: () => 'DS Learn',
  }, NavIcon as any))

  // Give every native conversation a direct, visible return path to the Learn main panel.
  // (The native sidebar remains available too; this header action is the obvious shortcut.)
  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions', id: 'ds-learn.back', order: -20,
    inject: () => ({ openLearn: () => { try { ctx.layout?.selectPanel?.('ds-learn') } catch { /* layout unavailable */ } } }),
  }, LearnSessionBackButton as any))

  // Blank sessions hide the title/header (hideChrome: blank), so the header action alone
  // disappears until the first message. The hero options row is rendered with the session
  // during that blank phase; put the same tutor-only return action there too.
  ctx.slots.inject('conversation.hero.options', () => ctx.slots.register({
    name: 'conversation.hero.options', id: 'ds-learn.hero-back', order: -20,
    inject: () => ({ openLearn: () => { try { ctx.layout?.selectPanel?.('ds-learn') } catch { /* layout unavailable */ } } }),
  }, LearnSessionBackButton as any))

  installTutorPresetLock(ctx)
}

function LearnRoot({ ctx }: { ctx: any }): React.ReactElement {
  return (
    <DslProvider
      initialView={lastLearnView}
      onViewChange={view => { if (view !== 'chat') lastLearnView = view }}
      onOpenChat={intent => { chatLauncher?.(intent) }}
      onExit={() => { try { ctx.layout?.selectPanel?.(null) } catch { /* layout unavailable */ } }}>
      <LearnFrame ctx={ctx} />
    </DslProvider>
  )
}

// We export these for contract tests and the host docs.
export const __test = { transport }
