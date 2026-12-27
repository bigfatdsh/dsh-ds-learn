import React from 'react'
import type { BootstrapPayload, QuizConfig, Settings, Space } from '../shared/types.ts'
import type { LlmStatus } from '../shared/types.ts'
import { api } from './api.ts'

export type ViewName = 'today' | 'chat' | 'graph' | 'bank' | 'wrong' | 'quiz' | 'import' | 'knowledge' | 'reports' | 'settings'
export type ToastKind = 'info' | 'success' | 'error'

export interface NavIntent {
  quizPrefill?: Partial<QuizConfig>
  quizId?: string
  nodeId?: string
  questionId?: string
  sessionId?: string
  newSession?: boolean
  /** Tags assigned to a newly created tutor session. */
  tags?: string[]
}

export interface ToastItem { id: number; message: string; kind: ToastKind }

export interface DslAppApi {
  ready: boolean
  spaces: Space[]
  activeSpace: Space
  settings: Settings
  aiAvailable: boolean
  view: ViewName
  intent: NavIntent
  refreshKey: number
  activeTag: string
  tags: string[]
  theme: 'light' | 'dark'
  reducedMotion: boolean
  navigate: (view: ViewName, intent?: NavIntent) => void
  switchSpace: (id: string) => Promise<void>
  createSpace: (name: string, subjectTags?: string[]) => Promise<Space>
  refreshSpaces: () => Promise<void>
  selectTag: (tag: string) => Promise<void>
  updateSettings: (patch: Partial<Settings>) => Promise<void>
  invalidate: () => void
  toast: (message: string, kind?: ToastKind) => void
  exitLearn: () => void
  toasts: ToastItem[]
  dismissToast: (id: number) => void
}

const Ctx = React.createContext<DslAppApi | null>(null)

export function useDsl(): DslAppApi {
  const value = React.useContext(Ctx)
  if (!value) throw new Error('useDsl must be used inside DslProvider')
  return value
}

function isView(value: unknown): value is ViewName {
  return ['today', 'chat', 'graph', 'bank', 'wrong', 'quiz', 'import', 'knowledge', 'reports', 'settings'].includes(String(value))
}

export function DslProvider({ children, initialBootstrap, initialView, onViewChange, onOpenChat, onExit }: {
  children: React.ReactNode
  initialBootstrap?: BootstrapPayload | null
  initialView?: ViewName
  onViewChange?: (view: ViewName, intent: NavIntent) => void
  onOpenChat?: (intent: NavIntent) => void
  onExit?: () => void
}) {
  const [boot, setBoot] = React.useState<BootstrapPayload | null>(initialBootstrap ?? null)
  const [spaces, setSpaces] = React.useState<Space[]>(initialBootstrap?.spaces ?? [])
  const [settings, setSettings] = React.useState<Settings | null>(initialBootstrap?.settings ?? null)
  const [aiAvailable, setAiAvailable] = React.useState(Boolean(initialBootstrap?.aiAvailable))
  const [activeSpaceId, setActiveSpaceId] = React.useState<string>(initialBootstrap?.settings?.activeSpaceId ?? initialBootstrap?.spaces?.[0]?.id ?? '')
  const [activeTag, setActiveTag] = React.useState<string>(initialBootstrap?.activeTag ?? '')
  const [tags, setTags] = React.useState<string[]>(initialBootstrap?.tags ?? [])
  const [view, setView] = React.useState<ViewName>(initialView && initialView !== 'chat' ? initialView : 'today')
  const [intent, setIntent] = React.useState<NavIntent>({})
  const [refreshKey, setRefreshKey] = React.useState(0)
  const [toasts, setToasts] = React.useState<ToastItem[]>([])
  const [bootError, setBootError] = React.useState<string | null>(null)
  const [systemDark, setSystemDark] = React.useState(false)
  const [systemReduced, setSystemReduced] = React.useState(false)
  const toastId = React.useRef(0)
  const timers = React.useRef<number[]>([])
  const bootInFlight = React.useRef(false)
  const aliveRef = React.useRef(true)

  React.useEffect(() => {
    const mqDark = window.matchMedia?.('(prefers-color-scheme: dark)')
    const mqMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')
    const sync = () => { setSystemDark(Boolean(mqDark?.matches)); setSystemReduced(Boolean(mqMotion?.matches)) }
    sync()
    mqDark?.addEventListener?.('change', sync)
    mqMotion?.addEventListener?.('change', sync)
    return () => { mqDark?.removeEventListener?.('change', sync); mqMotion?.removeEventListener?.('change', sync) }
  }, [])

  React.useEffect(() => () => { for (const t of timers.current) window.clearTimeout(t) }, [])
  React.useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])

  async function bootstrap() {
    if (bootInFlight.current) return
    bootInFlight.current = true
    setBootError(null)
    try {
      const data = await api.bootstrap()
      if (!aliveRef.current) return
      setBoot(data)
      setSpaces(data.spaces)
      setSettings(data.settings)
      setAiAvailable(data.aiAvailable)
      setActiveSpaceId(data.settings.activeSpaceId || data.spaces[0]?.id || '')
      setActiveTag(data.activeTag ?? '')
      setTags(data.tags ?? [])
    } catch (error: any) {
      if (aliveRef.current) setBootError(error?.message ?? 'DS Learn 后台没有响应。')
    } finally {
      bootInFlight.current = false
    }
  }

  React.useEffect(() => {
    if (!boot) void bootstrap()
  }, [])

  const activeSpace = React.useMemo(
    () => spaces.find(s => s.id === activeSpaceId) ?? spaces.find(s => s.id === settings?.activeSpaceId) ?? spaces[0],
    [spaces, activeSpaceId, settings?.activeSpaceId],
  )

  const dismissToast = React.useCallback((id: number) => setToasts(list => list.filter(t => t.id !== id)), [])
  const toast = React.useCallback((message: string, kind: ToastKind = 'info') => {
    const id = ++toastId.current
    setToasts(list => [...list.slice(-3), { id, message, kind }])
    const timer = window.setTimeout(() => setToasts(list => list.filter(t => t.id !== id)), kind === 'error' ? 6000 : 3600)
    timers.current.push(timer)
  }, [])

  const refreshSpaces = React.useCallback(async () => {
    try {
      const data = await api.bootstrap()
      setSpaces(data.spaces)
      setSettings(data.settings)
      setAiAvailable(data.aiAvailable)
      setActiveSpaceId(prev => data.spaces.some(s => s.id === prev) ? prev : (data.settings.activeSpaceId || data.spaces[0]?.id || ''))
      setActiveTag(data.activeTag ?? '')
      setTags(data.tags ?? [])
      setRefreshKey(k => k + 1)
    } catch (error: any) {
      toast(error?.message ?? '刷新学习区失败。', 'error')
    }
  }, [toast])

  const switchSpace = React.useCallback(async (id: string) => {
    try {
      const next = await api.selectSpace(id)
      setActiveSpaceId(id)
      setSettings(next)
      setRefreshKey(k => k + 1)
    } catch (error: any) {
      toast(error?.message ?? '切换学习区失败。', 'error')
    }
  }, [toast])

  const selectTag = React.useCallback(async (tag: string) => {
    try {
      const res = await api.selectTag(tag)
      setActiveTag(res.activeTag)
      setRefreshKey(k => k + 1)
    } catch (error: any) {
      toast(error?.message ?? '切换标签范围失败。', 'error')
    }
  }, [toast])

  const createSpace = React.useCallback(async (name: string, subjectTags: string[] = []) => {
    const space = await api.createSpace(name.trim(), subjectTags)
    const data = await api.bootstrap()
    setSpaces(data.spaces)
    setSettings(data.settings)
    setAiAvailable(data.aiAvailable)
    setActiveSpaceId(space.id)
    setRefreshKey(k => k + 1)
    return space
  }, [])

  const updateSettings = React.useCallback(async (patch: Partial<Settings>) => {
    const next = await api.updateSettings(patch)
    setSettings(next)
    setRefreshKey(k => k + 1)
  }, [])

  const navigate = React.useCallback((nextView: ViewName, nextIntent: NavIntent = {}) => {
    // Chat is DSH's native conversation panel, not a Learn page. Ask the shell to open a
    // tutor session and keep the Learn view untouched (it unmounts when DSH switches main).
    if (nextView === 'chat') {
      onOpenChat?.(nextIntent)
      return
    }
    setView(nextView)
    setIntent(nextIntent)
    onViewChange?.(nextView, nextIntent)
  }, [onOpenChat, onViewChange])

  const invalidate = React.useCallback(() => setRefreshKey(k => k + 1), [])

  const effectiveTheme: 'light' | 'dark' = settings?.theme === 'dark' || (settings?.theme !== 'light' && systemDark) ? 'dark' : 'light'
  const reducedMotion = systemReduced || settings?.motion === 'reduced' || (settings?.motion !== 'full' && systemReduced)

  const apiValue = React.useMemo<DslAppApi | null>(() => {
    if (!boot || !activeSpace || !settings) return null
    return {
      ready: true, spaces, activeSpace, settings, aiAvailable, view, intent, refreshKey, activeTag, tags,
      theme: effectiveTheme, reducedMotion,
      navigate, switchSpace, createSpace, refreshSpaces, selectTag, updateSettings, invalidate, toast, exitLearn: () => onExit?.(),
      toasts, dismissToast,
    }
  }, [boot, spaces, activeSpace, settings, aiAvailable, view, intent, refreshKey, activeTag, tags, effectiveTheme, reducedMotion, navigate, switchSpace, createSpace, refreshSpaces, selectTag, updateSettings, invalidate, toast, toasts, dismissToast, onExit])

  if (bootError) {
    return (
      <div className="dsl-root dsl-boot" data-dsl-theme={effectiveTheme}>
        <div className="dsl-boot-card">
          <div className="dsl-boot-eyebrow">DeepSeek Learn</div>
          <h1>学习工作台暂时没有连上</h1>
          <p>{bootError}</p>
          <div className="dsl-row">
            <button type="button" className="dsl-btn dsl-btn--primary" onClick={() => void bootstrap()}>重试</button>
            <button type="button" className="dsl-btn" onClick={() => onExit?.()}>返回 DSH</button>
          </div>
        </div>
      </div>
    )
  }
  if (!apiValue) {
    return (
      <div className="dsl-root dsl-boot" data-dsl-theme={effectiveTheme}>
        <div className="dsl-boot-card dsl-boot-card--quiet">
          <div className="dsl-boot-spinner" aria-hidden="true" />
          <h1>正在打开学习工作台</h1>
          <p>连接 DSH 账户、学习区和知识库…</p>
        </div>
      </div>
    )
  }
  return <Ctx.Provider value={apiValue}>{children}</Ctx.Provider>
}
