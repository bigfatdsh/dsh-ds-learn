import React from 'react'
import type { AIJob, AiBudgetInfo, LlmStatus, Settings, Space, WorkspaceBindingInfo, WorkspaceOption } from '../../shared/types.ts'
import { api } from '../api.ts'
import { useDsl } from '../app.tsx'
import { Icon, type IconName } from '../icons.tsx'
import { Badge, Button, Card, EmptyState, Field, InlineNotice, PageHeader, Segmented, Spinner, cx } from '../ui.tsx'
import { formatEstimatedCost } from './import-state.ts'
import settingsCss from './settings.css'

const MAX_TAGS = 8

type BadgeTone = NonNullable<React.ComponentProps<typeof Badge>['tone']>

// WORKSPACE_BINDING_HELPERS_START
function workspaceBindingView(info: WorkspaceBindingInfo): {
  linked: boolean
  badge: string
  tone: 'success' | 'warning'
  summary: string
} {
  if (info.linked) {
    return {
      linked: true,
      badge: '已关联',
      tone: 'success',
      summary: info.message?.trim() || '会话、导师与会话上下文会使用这个 DSH 工作区。',
    }
  }
  if (info.state === 'registry_unavailable') {
    return {
      linked: false,
      badge: '工作区服务不可用',
      tone: 'warning',
      summary: info.message?.trim() || '暂时无法读取 DSH 工作区列表，请稍后重新检测。',
    }
  }
  if (info.state === 'missing') {
    return {
      linked: false,
      badge: '关联已失效',
      tone: 'warning',
      summary: info.message?.trim() || '原关联的 DSH 工作区不存在，请重新选择或自动创建。',
    }
  }
  return {
    linked: false,
    badge: '未关联',
    tone: 'warning',
    summary: info.message?.trim() || '当前学习区还没有关联 DSH 工作区，请自动创建或选择已有工作区。',
  }
}

function workspaceOptionLabel(option: WorkspaceOption): string {
  return option.path?.trim() ? `${option.title} — ${option.path}` : option.title
}

function dedupeWorkspaceOptions(options: WorkspaceOption[]): WorkspaceOption[] {
  const seen = new Set<string>()
  const unique: WorkspaceOption[] = []
  for (const option of Array.isArray(options) ? options : []) {
    const id = String(option?.id ?? '')
    if (!id || seen.has(id)) continue
    seen.add(id)
    unique.push(option)
  }
  return unique
}
// WORKSPACE_BINDING_HELPERS_END
type InstantKey = 'theme' | 'motion' | 'gradient' | 'highContrast' | 'autoAnalyze' | 'autoVariants'
type ToggleKey = 'gradient' | 'highContrast' | 'autoAnalyze' | 'autoVariants'

interface RhythmDraft {
  count: string
  limitMin: string
  reviewLimit: string
  halfLife: string
}
type RhythmKey = keyof RhythmDraft
type RhythmErrors = Partial<Record<RhythmKey, string>>

interface AiDraft {
  backgroundModel: string
}

interface SpaceDraft {
  name: string
  tags: string
  description: string
  color: string
}
type SpaceFieldErrors = Partial<Record<'name' | 'tags', string>>

const THEME_OPTIONS: Array<{ value: Settings['theme']; label: string }> = [
  { value: 'system', label: '跟随系统' },
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
]

const MOTION_OPTIONS: Array<{ value: Settings['motion']; label: string }> = [
  { value: 'system', label: '跟随系统' },
  { value: 'full', label: '完整' },
  { value: 'reduced', label: '减少' },
]

const JOB_KIND_LABEL: Record<string, string> = {
  'quiz.variants': 'AI 变式',
  'quiz.grade': 'AI 批改',
  'quiz.analysis': '测验分析',
  'quiz.analyze': '测验分析',
  'import.analyze': '导入分析',
  'import.classify': '文档分类',
  'import.enrich.classify': 'AI 补全分类',
  'import.answer': 'AI 补答',
  'import.answer.verify': '答案复核',
  'import.answer.key_match': '文件答案匹配',
  'import.answer.knowledge_match': '知识库答案匹配',
  'import.similar': 'AI 相似题',
  'handout.generate': '生成讲义',
  'session.organize': '会话知识点整理',
}

const JOB_STATUS_META: Record<string, { label: string; tone: BadgeTone; icon: IconName }> = {
  queued: { label: '排队中', tone: 'neutral', icon: 'clock' },
  running: { label: '进行中', tone: 'accent', icon: 'play' },
  done: { label: '已完成', tone: 'success', icon: 'check' },
  failed: { label: '失败', tone: 'error', icon: 'alert' },
  cancelled: { label: '已取消', tone: 'neutral', icon: 'close' },
}

function errorText(error: unknown, fallback: string): string {
  const message = (error as { message?: unknown } | null | undefined)?.message
  return typeof message === 'string' && message.trim() ? message : fallback
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function formatDateTime(iso?: string): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

function parseIntStrict(raw: string): number | null {
  const value = raw.trim()
  if (!/^-?\d+$/.test(value)) return null
  const number = Number(value)
  return Number.isSafeInteger(number) ? number : null
}

function parseTags(raw: string): string[] {
  const seen = new Set<string>()
  for (const part of raw.split(/[,，、#\n]/)) {
    const tag = part.trim()
    if (tag) seen.add(tag)
  }
  return [...seen].slice(0, 64)
}

function normalizeHex(color: string | undefined): string {
  return /^#[0-9a-fA-F]{6}$/.test(String(color ?? '')) ? String(color).toLowerCase() : '#2f9476'
}

function safeFilePart(name: string): string {
  const cleaned = String(name ?? '')
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return cleaned || 'space'
}

function dayStamp(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function rhythmFrom(settings: Settings): RhythmDraft {
  return {
    count: String(settings.defaultQuestionCount),
    limitMin: String(Math.round(settings.defaultTimeLimitSec / 60)),
    reviewLimit: String(settings.dailyReviewLimit),
    halfLife: String(settings.halfLifeDays),
  }
}

function rhythmDirty(draft: RhythmDraft, settings: Settings): boolean {
  return draft.count.trim() !== String(settings.defaultQuestionCount)
    || draft.limitMin.trim() !== String(Math.round(settings.defaultTimeLimitSec / 60))
    || draft.reviewLimit.trim() !== String(settings.dailyReviewLimit)
    || draft.halfLife.trim() !== String(settings.halfLifeDays)
}

function aiFrom(settings: Settings): AiDraft {
  return { backgroundModel: settings.backgroundModel }
}

function aiDirty(draft: AiDraft, settings: Settings): boolean {
  return draft.backgroundModel !== settings.backgroundModel
}

function spaceFrom(space: Space): SpaceDraft {
  return {
    name: space.name,
    tags: (space.subjectTags ?? []).join(', '),
    description: space.description ?? '',
    color: normalizeHex(space.color),
  }
}

function spaceDirty(draft: SpaceDraft, space: Space): boolean {
  return draft.name.trim() !== space.name
    || parseTags(draft.tags).join('\u0000') !== (space.subjectTags ?? []).slice(0, 64).join('\u0000')
    || draft.description.trim() !== (space.description ?? '').trim()
    || draft.color.toLowerCase() !== normalizeHex(space.color)
}

function SettingsSection({ id, icon, title, description, children }: {
  id: string
  icon: IconName
  title: string
  description: React.ReactNode
  children: React.ReactNode
}) {
  const titleId = `dsl-settings-${id}-title`
  return (
    <section className="dsl-settings-section" aria-labelledby={titleId}>
      <div className="dsl-settings-intro">
        <div className="dsl-settings-intro-head">
          <span className="dsl-settings-intro-icon" aria-hidden="true"><Icon name={icon} size={18} /></span>
          <h2 id={titleId} className="dsl-settings-intro-title">{title}</h2>
        </div>
        <div className="dsl-settings-intro-desc">{description}</div>
      </div>
      <Card className="dsl-settings-card">{children}</Card>
    </section>
  )
}

function ToggleRow({ id, label, description, checked, busy, onChange }: {
  id: string
  label: string
  description: React.ReactNode
  checked: boolean
  busy?: boolean
  onChange: (next: boolean) => void
}) {
  return (
    <label className={cx('dsl-settings-toggle-row', busy && 'is-busy')} htmlFor={id}>
      <span className="dsl-settings-toggle-text">
        <span className="dsl-settings-toggle-label">{label}</span>
        <span className="dsl-settings-toggle-desc">{description}</span>
      </span>
      <span className={cx('dsl-switch', 'dsl-settings-switch')}>
        <input
          id={id}
          type="checkbox"
          role="switch"
          checked={checked}
          disabled={busy}
          aria-busy={busy || undefined}
          onChange={event => onChange(event.target.checked)}
        />
        <span className="dsl-switch-track" aria-hidden="true" />
      </span>
    </label>
  )
}

export function SettingsPage() {
  const dsl = useDsl()
  const { activeSpace, settings, aiAvailable, refreshSpaces, updateSettings, toast, refreshKey, theme, reducedMotion } = dsl

  // DslAppApi does not expose bootstrap.version yet; load it from the existing
  // bootstrap response instead of hard-coding a version in the UI.
  const [appVersion, setAppVersion] = React.useState('')
  React.useEffect(() => {
    let alive = true
    void api.bootstrap().then(data => {
      if (!alive) return
      const version = typeof data?.version === 'string' ? data.version.trim() : ''
      if (version) setAppVersion(version)
    }).catch(() => { /* keep the explicit unknown placeholder */ })
    return () => { alive = false }
  }, [])
  const versionLabel = appVersion || '未知'

  // ── instant-save controls (optimistic overrides; removed after the RPC settles) ──
  const [overrides, setOverrides] = React.useState<Partial<Record<InstantKey, string | boolean>>>({})
  const [pending, setPending] = React.useState<Partial<Record<InstantKey, boolean>>>({})
  const pendingRef = React.useRef<Partial<Record<InstantKey, boolean>>>({})
  const activeSpaceIdRef = React.useRef(activeSpace.id)
  activeSpaceIdRef.current = activeSpace.id

  const shown = <K extends InstantKey,>(key: K): Settings[K] => {
    const override = overrides[key]
    return (override !== undefined ? override : settings[key]) as Settings[K]
  }

  const saveInstant = async (key: InstantKey, patch: Partial<Settings>, next: string | boolean) => {
    if (pendingRef.current[key]) return
    pendingRef.current[key] = true
    setOverrides(prev => ({ ...prev, [key]: next }))
    setPending(prev => ({ ...prev, [key]: true }))
    try {
      await updateSettings(patch)
    } catch (error) {
      toast(errorText(error, '保存失败，请重试。'), 'error')
    } finally {
      delete pendingRef.current[key]
      setOverrides(prev => {
        if (!(key in prev)) return prev
        const copy = { ...prev }
        delete copy[key]
        return copy
      })
      setPending(prev => {
        if (!prev[key]) return prev
        const copy = { ...prev }
        delete copy[key]
        return copy
      })
    }
  }

  const changeTheme = (value: Settings['theme']) => {
    if (value === shown('theme')) return
    void saveInstant('theme', { theme: value }, value)
  }

  const changeMotion = (value: Settings['motion']) => {
    if (value === shown('motion')) return
    void saveInstant('motion', { motion: value }, value)
  }

  const toggleInstant = (key: ToggleKey, next: boolean) => {
    const patch: Partial<Settings> = {}
    patch[key] = next
    void saveInstant(key, patch, next)
  }

  // ── study space form ──────────────────────────────────────────────────────
  const [spaceDraft, setSpaceDraft] = React.useState<SpaceDraft>(() => spaceFrom(activeSpace))
  const [spaceFieldErrors, setSpaceFieldErrors] = React.useState<SpaceFieldErrors>({})
  const [spaceError, setSpaceError] = React.useState<string | null>(null)
  const [spaceSaving, setSpaceSaving] = React.useState(false)
  const [workspaceStatus, setWorkspaceStatus] = React.useState<WorkspaceBindingInfo | null>(null)
  const [workspaceStatusLoading, setWorkspaceStatusLoading] = React.useState(true)
  const [workspaceStatusError, setWorkspaceStatusError] = React.useState<string | null>(null)
  const [workspaceOptions, setWorkspaceOptions] = React.useState<WorkspaceOption[] | null>(null)
  const [workspaceOptionsLoading, setWorkspaceOptionsLoading] = React.useState(false)
  const [workspaceOptionsError, setWorkspaceOptionsError] = React.useState<string | null>(null)
  const [showWorkspaceOptions, setShowWorkspaceOptions] = React.useState(false)
  const [selectedWorkspaceId, setSelectedWorkspaceId] = React.useState('')
  const [workspaceAction, setWorkspaceAction] = React.useState<'ensure' | 'attach' | null>(null)
  const [workspaceActionError, setWorkspaceActionError] = React.useState<string | null>(null)
  const workspaceStatusSeqRef = React.useRef(0)
  const workspaceOptionsSeqRef = React.useRef(0)
  const workspaceActionSeqRef = React.useRef(0)
  const workspaceActionLockRef = React.useRef(false)
  const workspaceLinked = Boolean(workspaceStatus?.linked)
  const workspaceNeedsBinding = Boolean(workspaceStatus) && !workspaceLinked
    && (workspaceStatus?.state === 'unlinked' || workspaceStatus?.state === 'missing')
  const workspaceRegistryUnavailable = workspaceStatus?.state === 'registry_unavailable'
  const canPickWorkspace = Boolean(workspaceStatus) && !workspaceRegistryUnavailable

  React.useEffect(() => {
    setSpaceDraft(spaceFrom(activeSpace))
    setSpaceFieldErrors({})
    setSpaceError(null)
    setSpaceSaving(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSpace.id])

  React.useEffect(() => {
    setSpaceDraft(prev => (spaceDirty(prev, activeSpace) ? prev : spaceFrom(activeSpace)))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSpace.name, activeSpace.subjectTags, activeSpace.description, activeSpace.color, activeSpace.updatedAt])

  const editSpace = (patch: Partial<SpaceDraft>) => {
    setSpaceDraft(prev => ({ ...prev, ...patch }))
    setSpaceFieldErrors({})
    if (spaceError) setSpaceError(null)
  }

  const saveSpace = async (event?: React.FormEvent) => {
    event?.preventDefault()
    if (spaceSaving) return
    const targetId = activeSpace.id
    const name = spaceDraft.name.trim()
    const errors: SpaceFieldErrors = {}
    if (!name) errors.name = '学习区名称不能为空。'
    if (Object.keys(errors).length > 0) {
      setSpaceFieldErrors(errors)
      return
    }
    const description = spaceDraft.description.trim()
    const color = normalizeHex(spaceDraft.color)
    setSpaceFieldErrors({})
    setSpaceError(null)
    setSpaceSaving(true)
    try {
      await api.updateSpace(targetId, { name, description, color })
      if (activeSpaceIdRef.current === targetId) {
        setSpaceDraft({ name, tags: spaceDraft.tags, description, color })
      }
      await refreshSpaces()
      if (activeSpaceIdRef.current === targetId) toast('学习区信息已保存。', 'success')
    } catch (error) {
      const message = errorText(error, '保存学习区失败，请重试。')
      if (activeSpaceIdRef.current === targetId) {
        setSpaceError(message)
        toast(message, 'error')
      }
    } finally {
      if (activeSpaceIdRef.current === targetId) setSpaceSaving(false)
    }
  }

  const loadWorkspaceStatus = React.useCallback(async () => {
    const seq = ++workspaceStatusSeqRef.current
    const targetId = activeSpace.id
    setWorkspaceStatusLoading(true)
    setWorkspaceStatusError(null)
    setWorkspaceActionError(null)
    try {
      const next = await api.getWorkspaceStatus(activeSpace.id)
      if (seq !== workspaceStatusSeqRef.current || activeSpaceIdRef.current !== targetId) return
      setWorkspaceStatus(next)
    } catch (error) {
      if (seq !== workspaceStatusSeqRef.current || activeSpaceIdRef.current !== targetId) return
      setWorkspaceStatus(null)
      setWorkspaceStatusError(errorText(error, '读取 DSH 工作区关联失败，请重试。'))
    } finally {
      if (seq === workspaceStatusSeqRef.current && activeSpaceIdRef.current === targetId) {
        setWorkspaceStatusLoading(false)
      }
    }
  }, [activeSpace.id])

  const loadWorkspaceOptions = React.useCallback(async () => {
    const seq = ++workspaceOptionsSeqRef.current
    const targetId = activeSpace.id
    setWorkspaceOptionsLoading(true)
    setWorkspaceOptionsError(null)
    try {
      const next = await api.listWorkspaceOptions(activeSpace.id)
      if (seq !== workspaceOptionsSeqRef.current || activeSpaceIdRef.current !== targetId) return
      setWorkspaceOptions(dedupeWorkspaceOptions(Array.isArray(next) ? next : []))
    } catch (error) {
      if (seq !== workspaceOptionsSeqRef.current || activeSpaceIdRef.current !== targetId) return
      setWorkspaceOptions([])
      setWorkspaceOptionsError(errorText(error, '读取已有 DSH 工作区失败，请重试。'))
    } finally {
      if (seq === workspaceOptionsSeqRef.current && activeSpaceIdRef.current === targetId) {
        setWorkspaceOptionsLoading(false)
      }
    }
  }, [activeSpace.id])

  React.useEffect(() => {
    workspaceStatusSeqRef.current += 1
    workspaceOptionsSeqRef.current += 1
    workspaceActionSeqRef.current += 1
    workspaceActionLockRef.current = false
    setWorkspaceStatus(null)
    setWorkspaceStatusError(null)
    setWorkspaceStatusLoading(true)
    setWorkspaceOptions(null)
    setWorkspaceOptionsError(null)
    setWorkspaceOptionsLoading(false)
    setShowWorkspaceOptions(false)
    setSelectedWorkspaceId('')
    setWorkspaceAction(null)
    setWorkspaceActionError(null)
    void loadWorkspaceStatus()
    return () => {
      workspaceStatusSeqRef.current += 1
      workspaceOptionsSeqRef.current += 1
      workspaceActionSeqRef.current += 1
    }
  }, [loadWorkspaceStatus])

  React.useEffect(() => {
    if (!workspaceStatus || workspaceLinked || workspaceRegistryUnavailable) {
      setShowWorkspaceOptions(false)
      setSelectedWorkspaceId('')
    }
  }, [workspaceStatus?.state, workspaceLinked, workspaceRegistryUnavailable])

  const toggleWorkspaceOptions = () => {
    if (workspaceActionLockRef.current || !canPickWorkspace) return
    const next = !showWorkspaceOptions
    setShowWorkspaceOptions(next)
    setWorkspaceActionError(null)
    if (next) {
      setSelectedWorkspaceId('')
      void loadWorkspaceOptions()
    }
  }

  const ensureWorkspaceBinding = async () => {
    if (workspaceActionLockRef.current || !workspaceNeedsBinding) return
    const previousWorkspaceId = workspaceStatus?.workspaceId ?? ''
    const targetId = activeSpace.id
    const seq = ++workspaceActionSeqRef.current
    workspaceActionLockRef.current = true
    setWorkspaceAction('ensure')
    setWorkspaceActionError(null)
    try {
      const updated = await api.ensureWorkspace(activeSpace.id)
      if (activeSpaceIdRef.current !== targetId || workspaceActionSeqRef.current !== seq) return
      await refreshSpaces()
      if (activeSpaceIdRef.current !== targetId || workspaceActionSeqRef.current !== seq) return
      await loadWorkspaceStatus()
      if (activeSpaceIdRef.current !== targetId || workspaceActionSeqRef.current !== seq) return
      if (!updated?.workspaceId) {
        const message = '未能自动创建 DSH 工作区，请选择已有工作区或重新检测。'
        setWorkspaceActionError(message)
        toast(message, 'error')
        return
      }
      setShowWorkspaceOptions(false)
      setSelectedWorkspaceId('')
      const created = workspaceNeedsBinding && updated.workspaceId !== previousWorkspaceId
      toast(created ? '已自动创建并关联 DSH 工作区。' : '已重新检测到工作区。', 'success')
    } catch (error) {
      if (activeSpaceIdRef.current !== targetId || workspaceActionSeqRef.current !== seq) return
      const message = errorText(error, '自动创建 DSH 工作区失败，请重试。')
      setWorkspaceActionError(message)
      toast(message, 'error')
    } finally {
      if (workspaceActionSeqRef.current === seq) {
        workspaceActionLockRef.current = false
        setWorkspaceAction(null)
      }
    }
  }

  const attachSelectedWorkspace = async () => {
    if (workspaceActionLockRef.current || !selectedWorkspaceId || !canPickWorkspace) return
    const targetId = activeSpace.id
    const seq = ++workspaceActionSeqRef.current
    workspaceActionLockRef.current = true
    setWorkspaceAction('attach')
    setWorkspaceActionError(null)
    try {
      await api.attachWorkspace(activeSpace.id, selectedWorkspaceId)
      if (activeSpaceIdRef.current !== targetId || workspaceActionSeqRef.current !== seq) return
      await Promise.all([refreshSpaces(), loadWorkspaceStatus()])
      if (activeSpaceIdRef.current !== targetId || workspaceActionSeqRef.current !== seq) return
      setShowWorkspaceOptions(false)
      setSelectedWorkspaceId('')
      toast('已关联 DSH 工作区。', 'success')
    } catch (error) {
      if (activeSpaceIdRef.current !== targetId || workspaceActionSeqRef.current !== seq) return
      const message = errorText(error, '关联 DSH 工作区失败，请重试。')
      setWorkspaceActionError(message)
      toast(message, 'error')
    } finally {
      if (workspaceActionSeqRef.current === seq) {
        workspaceActionLockRef.current = false
        setWorkspaceAction(null)
      }
    }
  }

  // ── study rhythm form ─────────────────────────────────────────────────────
  const [rhythmDraft, setRhythmDraft] = React.useState<RhythmDraft>(() => rhythmFrom(settings))
  const [rhythmErrors, setRhythmErrors] = React.useState<RhythmErrors>({})
  const [rhythmError, setRhythmError] = React.useState<string | null>(null)
  const [rhythmSaving, setRhythmSaving] = React.useState(false)

  React.useEffect(() => {
    setRhythmDraft(prev => (rhythmDirty(prev, settings) ? prev : rhythmFrom(settings)))
  }, [settings])

  const editRhythm = (key: RhythmKey, value: string) => {
    setRhythmDraft(prev => ({ ...prev, [key]: value }))
    setRhythmErrors(prev => {
      if (!prev[key]) return prev
      const copy = { ...prev }
      delete copy[key]
      return copy
    })
    if (rhythmError) setRhythmError(null)
  }

  const saveRhythm = async (event?: React.FormEvent) => {
    event?.preventDefault()
    if (rhythmSaving) return
    const count = parseIntStrict(rhythmDraft.count)
    const limitMin = parseIntStrict(rhythmDraft.limitMin)
    const reviewLimit = parseIntStrict(rhythmDraft.reviewLimit)
    const halfLife = parseIntStrict(rhythmDraft.halfLife)
    const errors: RhythmErrors = {}
    if (count === null || count < 1 || count > 30) errors.count = '请输入 1–30 的整数。'
    if (limitMin === null || limitMin < 0 || limitMin > 120) errors.limitMin = '请输入 0–120 的整数（分钟）。'
    if (reviewLimit === null || reviewLimit < 3 || reviewLimit > 60) errors.reviewLimit = '请输入 3–60 的整数。'
    if (halfLife === null || halfLife < 7 || halfLife > 180) errors.halfLife = '请输入 7–180 的整数（天）。'
    setRhythmErrors(errors)
    setRhythmError(null)
    if (Object.keys(errors).length > 0 || count === null || limitMin === null || reviewLimit === null || halfLife === null) return
    setRhythmSaving(true)
    try {
      await updateSettings({
        defaultQuestionCount: count,
        defaultTimeLimitSec: limitMin * 60,
        dailyReviewLimit: reviewLimit,
        halfLifeDays: halfLife,
      })
      toast('已保存。', 'success')
    } catch (error) {
      const message = errorText(error, '保存学习节奏失败，请重试。')
      setRhythmError(message)
      toast(message, 'error')
    } finally {
      setRhythmSaving(false)
    }
  }

  // ── LLM status & today's budget ───────────────────────────────────────────
  const [llm, setLlm] = React.useState<LlmStatus | null>(null)
  const [llmLoading, setLlmLoading] = React.useState(false)
  const [llmError, setLlmError] = React.useState<string | null>(null)
  const llmSeqRef = React.useRef(0)
  const [budget, setBudget] = React.useState<AiBudgetInfo | null>(null)
  const [budgetLoading, setBudgetLoading] = React.useState(true)
  const [budgetError, setBudgetError] = React.useState<string | null>(null)
  const budgetSeqRef = React.useRef(0)

  const loadAiStatus = React.useCallback(async () => {
    const seq = ++llmSeqRef.current
    setLlmLoading(true)
    setLlmError(null)
    try {
      const status = await api.aiStatus()
      if (seq !== llmSeqRef.current) return
      setLlm(status)
    } catch (error) {
      if (seq !== llmSeqRef.current) return
      setLlmError(errorText(error, '检测 AI 状态失败。'))
    } finally {
      if (seq === llmSeqRef.current) setLlmLoading(false)
    }
  }, [])

  const loadBudget = React.useCallback(async () => {
    const seq = ++budgetSeqRef.current
    setBudgetLoading(true)
    setBudgetError(null)
    setBudget(null)
    try {
      const next = await api.getAiBudget()
      if (seq !== budgetSeqRef.current) return
      setBudget(next)
    } catch (error) {
      if (seq !== budgetSeqRef.current) return
      setBudgetError(errorText(error, '读取今日 AI 花费失败。'))
    } finally {
      if (seq === budgetSeqRef.current) setBudgetLoading(false)
    }
  }, [])

  const recheckAi = React.useCallback(() => {
    void loadAiStatus()
    void loadBudget()
  }, [loadAiStatus, loadBudget])

  React.useEffect(() => {
    void loadAiStatus()
    void loadBudget()
  }, [loadAiStatus, loadBudget])

  const modelOk = llm ? Boolean(llm.available) : aiAvailable
  const modelDetail = llm?.reason?.trim() || ''
  const aiStatusText = modelOk ? '可用' : '不可用'
  const aiReason = modelOk
    ? (modelDetail || '后台模型可用。')
    : (modelDetail || '未检测到可用的后台模型；请检查 DSH 的模型登录与默认模型设置。')

  // ── AI automation form ────────────────────────────────────────────────────
  const [aiDraft, setAiDraft] = React.useState<AiDraft>(() => aiFrom(settings))
  const [aiError, setAiError] = React.useState<string | null>(null)
  const [aiSaving, setAiSaving] = React.useState(false)

  React.useEffect(() => {
    setAiDraft(prev => (aiDirty(prev, settings) ? prev : aiFrom(settings)))
  }, [settings])

  const editAi = (patch: Partial<AiDraft>) => {
    setAiDraft(prev => ({ ...prev, ...patch }))
    if (aiError) setAiError(null)
  }

  const saveAi = async (event?: React.FormEvent) => {
    event?.preventDefault()
    if (aiSaving) return
    const backgroundModel = aiDraft.backgroundModel.trim()
    setAiError(null)
    setAiSaving(true)
    try {
      await updateSettings({ backgroundModel })
      await Promise.all([loadAiStatus(), loadBudget()])
      toast('AI 设置已保存。', 'success')
    } catch (error) {
      const message = errorText(error, '保存 AI 设置失败，请重试。')
      setAiError(message)
      toast(message, 'error')
    } finally {
      setAiSaving(false)
    }
  }

  // ── background AI jobs ────────────────────────────────────────────────────
  const [jobs, setJobs] = React.useState<AIJob[]>([])
  const [jobsLoading, setJobsLoading] = React.useState(true)
  const [jobsError, setJobsError] = React.useState<string | null>(null)
  const jobsSeqRef = React.useRef(0)

  const loadJobs = React.useCallback(async () => {
    const seq = ++jobsSeqRef.current
    setJobsLoading(true)
    setJobsError(null)
    try {
      const list = await api.listAiJobs(activeSpace.id)
      if (seq !== jobsSeqRef.current) return
      setJobs(Array.isArray(list) ? list.slice(0, 8) : [])
    } catch (error) {
      if (seq !== jobsSeqRef.current) return
      setJobsError(errorText(error, '加载后台任务失败，请重试。'))
    } finally {
      if (seq === jobsSeqRef.current) setJobsLoading(false)
    }
  }, [activeSpace.id])

  React.useEffect(() => {
    jobsSeqRef.current += 1
    setJobs([])
    setJobsError(null)
    setJobsLoading(true)
  }, [activeSpace.id])

  React.useEffect(() => { void loadJobs() }, [loadJobs, refreshKey])

  // ── data export & diagnostics ─────────────────────────────────────────────
  const [exporting, setExporting] = React.useState(false)
  const [exportError, setExportError] = React.useState<string | null>(null)
  const [copied, setCopied] = React.useState(false)

  const exportBackup = async () => {
    if (exporting) return
    setExporting(true)
    setExportError(null)
    try {
      const data = await api.exportBackup(activeSpace.id)
      const json = JSON.stringify(data ?? {}, null, 2)
      const blob = new Blob([json], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const filename = `ds-learn-${safeFilePart(activeSpace.name)}-${dayStamp(new Date())}.json`
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      link.rel = 'noopener'
      link.style.display = 'none'
      document.body.appendChild(link)
      try {
        link.click()
      } finally {
        link.remove()
        window.setTimeout(() => URL.revokeObjectURL(url), 1500)
      }
      toast(`数据留档已导出：${filename}`, 'success')
    } catch (error) {
      const message = errorText(error, '导出数据留档失败，请重试。')
      setExportError(message)
      toast(message, 'error')
    } finally {
      setExporting(false)
    }
  }

  const copyDiagnostics = async () => {
    const lines = [
      `DS Learn ${versionLabel}`,
      `学习区 ID：${activeSpace.id}`,
      `主题：${settings.theme}（当前显示：${theme === 'dark' ? '深色' : '浅色'}）`,
      `动效：${settings.motion}（当前：${reducedMotion ? '减少动效' : '完整动效'}）`,
      `高对比：${settings.highContrast ? '开启' : '关闭'}`,
      `AI 状态：${aiStatusText}`,
      `后台模型：${settings.backgroundModel || '跟随默认模型'}`,
      ...(budget ? [`今日 AI 花费：${formatEstimatedCost(budget.estimatedCost)}（今日调用 ${budget.usedToday} 次）`] : []),
    ]
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable')
      await navigator.clipboard.writeText(lines.join('\n'))
      setCopied(true)
      toast('诊断信息已复制到剪贴板。', 'success')
      window.setTimeout(() => setCopied(false), 2400)
    } catch {
      toast('复制失败，请检查剪贴板权限后重试。', 'error')
    }
  }

  const workspaceView = workspaceStatus ? workspaceBindingView(workspaceStatus) : null
  const workspaceBusy = workspaceAction !== null

  return (
    <>
      <style>{settingsCss}</style>
      <div className="dsl-settings-page">
        <PageHeader
          eyebrow="SETTINGS"
          title="设置"
          description="管理学习库、学习节奏、AI 自动化、外观与数据导出。学习范围由顶栏的会话标签聚合控制；这里的设置只影响 DS Learn，不改动 DSH 的外观与模型选项。"
          actions={
            <Badge
              tone={aiStatusText === '可用' ? 'success' : 'warning'}
              icon={aiStatusText === '可用' ? 'sparkles' : 'alert'}
              title={aiReason}
            >
              AI 状态 · {aiStatusText}
            </Badge>
          }
        />

        <div className="dsl-settings-sections">
          {/* 1. Appearance */}
          <SettingsSection
            id="appearance"
            icon="sun"
            title="外观"
            description={(
              <>
                <p>主题、动效与对比度。切换后立即生效，只作用于 DS Learn。</p>
                <p className="dsl-settings-intro-hint">跟随系统会实时响应系统外观。</p>
              </>
            )}
          >
            <div className="dsl-settings-fieldrow" aria-busy={pending.theme || undefined}>
              <div className="dsl-settings-fieldrow-text">
                <div className="dsl-settings-control-label" id="dsl-settings-theme-label">主题</div>
                <div className="dsl-settings-control-desc">跟随系统，或固定为浅色 / 深色。</div>
              </div>
              <div className="dsl-settings-control" role="group" aria-labelledby="dsl-settings-theme-label">
                <Segmented<Settings['theme']>
                  value={shown('theme')}
                  options={THEME_OPTIONS}
                  onChange={changeTheme}
                  ariaLabel="主题"
                />
              </div>
            </div>
            <div className="dsl-settings-divider" role="presentation" />
            <div className="dsl-settings-fieldrow" aria-busy={pending.motion || undefined}>
              <div className="dsl-settings-fieldrow-text">
                <div className="dsl-settings-control-label" id="dsl-settings-motion-label">动效</div>
                <div className="dsl-settings-control-desc">「减少」会关闭页面过渡、流动光晕与背景动效；跟随系统时实时响应系统设置。</div>
              </div>
              <div className="dsl-settings-control" role="group" aria-labelledby="dsl-settings-motion-label">
                <Segmented<Settings['motion']>
                  value={shown('motion')}
                  options={MOTION_OPTIONS}
                  onChange={changeMotion}
                  ariaLabel="动效"
                />
              </div>
            </div>
            <div className="dsl-settings-divider" role="presentation" />
            <ToggleRow
              id="dsl-settings-gradient"
              label="晨雾流动背景"
              description="在页面背景上叠加缓慢流动的晨雾与光晕；启用「减少动效」时会自动停用。"
              checked={Boolean(shown('gradient'))}
              busy={Boolean(pending.gradient)}
              onChange={next => toggleInstant('gradient', next)}
            />
            <div className="dsl-settings-divider" role="presentation" />
            <ToggleRow
              id="dsl-settings-contrast"
              label="高对比边框与更强对比"
              description="加强边框、分隔线与文字的对比度，不改变当前主题。"
              checked={Boolean(shown('highContrast'))}
              busy={Boolean(pending.highContrast)}
              onChange={next => toggleInstant('highContrast', next)}
            />

            <div className="dsl-settings-preview-wrap">
              <div
                className={cx('dsl-settings-preview', !settings.gradient && 'is-plain')}
                role="img"
                aria-label={`外观预览：${theme === 'dark' ? '深色' : '浅色'}主题，${reducedMotion ? '减少动效' : '完整动效'}，晨雾背景${settings.gradient ? '开启' : '关闭'}。`}
              >
                <div className="dsl-settings-preview-top">
                  <span className="dsl-settings-preview-dot" aria-hidden="true" />
                  <span className="dsl-settings-preview-eyebrow">DS LEARN</span>
                  <span className="dsl-settings-preview-tag">{theme === 'dark' ? '深色' : '浅色'} · {reducedMotion ? '减少动效' : '完整动效'}</span>
                </div>
                <div className="dsl-settings-preview-title">晨光书房</div>
                <div className="dsl-settings-preview-line">一眼看清今天该学什么。</div>
                <div className="dsl-settings-preview-actions">
                  <span className="dsl-settings-preview-btn">开始学习</span>
                  <span className="dsl-settings-preview-accent"><i aria-hidden="true" />强调色</span>
                </div>
              </div>
              <p className="dsl-settings-preview-caption">外观预览随主题与系统设置实时变化；强调色沿用 DS Learn 主色。</p>
            </div>
          </SettingsSection>

          {/* 2. Study space */}
          <SettingsSection
            id="space"
            icon="book"
            title="学习库"
            description={(
              <>
                <p>所有会话共享同一个学习库；题库、知识树、测验与报告的范围由顶栏选择的会话标签聚合决定。</p>
                <p className="dsl-settings-intro-hint">学习区与 DSH 工作区绑定；题库/资料按会话标签聚合；未关联时可在本页修复。</p>
              </>
            )}
          >
            <div className="dsl-settings-space-summary">
              <span className="dsl-settings-space-dot" style={{ background: normalizeHex(activeSpace.color) }} aria-hidden="true" />
              <div className="dsl-settings-space-summary-main">
                <div className="dsl-settings-space-kicker">当前学习区</div>
                <div className="dsl-settings-space-name">{activeSpace.name}</div>
                <div className="dsl-settings-space-meta">
                  <span className="dsl-settings-muted">所有会话/题库/知识树共用一个学习库，按标签范围聚合</span>
                  <span className="dsl-settings-mono dsl-mono">{activeSpace.id}</span>
                </div>
              </div>
            </div>
            <div
              className="dsl-settings-workspace"
              aria-busy={workspaceStatusLoading || workspaceBusy || workspaceOptionsLoading || undefined}
            >
              <div className="dsl-settings-workspace-head">
                <div className="dsl-settings-workspace-title">
                  <h3>DSH 工作区</h3>
                  {workspaceView ? (
                    <Badge tone={workspaceView.tone} icon={workspaceView.linked ? 'check' : 'alert'}>{workspaceView.badge}</Badge>
                  ) : null}
                  {workspaceStatusLoading ? <span className="dsl-settings-workspace-checking" role="status">正在检测…</span> : null}
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  icon="refresh"
                  loading={workspaceStatusLoading}
                  disabled={workspaceBusy || workspaceStatusLoading}
                  onClick={() => void loadWorkspaceStatus()}
                >
                  重新检测
                </Button>
              </div>

              {workspaceStatusError ? (
                <InlineNotice
                  tone="error"
                  icon="alert"
                  action={<Button size="sm" variant="secondary" icon="refresh" loading={workspaceStatusLoading} onClick={() => void loadWorkspaceStatus()}>重试</Button>}
                >
                  {workspaceStatusError}
                </InlineNotice>
              ) : null}

              {workspaceStatusLoading && !workspaceStatus && !workspaceStatusError ? (
                <div className="dsl-settings-workspace-loading" role="status">正在检测 DSH 工作区关联…</div>
              ) : null}

              {workspaceStatus && workspaceView ? (
                workspaceView.linked ? (
                  <div className="dsl-settings-workspace-linked">
                    <div className="dsl-settings-workspace-name">{workspaceStatus.title || '未命名 DSH 工作区'}</div>
                    {workspaceStatus.path ? (
                      <div className="dsl-settings-workspace-path" title={workspaceStatus.path}>{workspaceStatus.path}</div>
                    ) : null}
                    {workspaceStatus.workspaceId ? (
                      <div className="dsl-settings-workspace-id dsl-mono">{workspaceStatus.workspaceId}</div>
                    ) : null}
                    {workspaceStatus.message ? <p className="dsl-settings-workspace-note">{workspaceStatus.message}</p> : null}
                  </div>
                ) : (
                  <InlineNotice tone={workspaceView.tone === 'success' ? 'success' : 'warn'} icon="alert">
                    <strong>{workspaceView.badge}</strong>：{workspaceView.summary}
                  </InlineNotice>
                )
              ) : null}

              {workspaceStatus && (workspaceLinked || workspaceNeedsBinding) ? (
                <div className="dsl-settings-workspace-actions">
                  {workspaceNeedsBinding ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      icon="sparkles"
                      loading={workspaceAction === 'ensure'}
                      disabled={workspaceBusy || workspaceStatusLoading}
                      onClick={() => void ensureWorkspaceBinding()}
                    >
                      自动创建学习工作区
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="layers"
                    aria-expanded={showWorkspaceOptions && canPickWorkspace}
                    disabled={workspaceBusy || workspaceStatusLoading}
                    onClick={toggleWorkspaceOptions}
                  >
                    {workspaceLinked ? '更换工作区' : '选择已有工作区'}
                  </Button>
                </div>
              ) : null}

              {workspaceActionError ? <InlineNotice tone="error" icon="alert">{workspaceActionError}</InlineNotice> : null}

              {showWorkspaceOptions && canPickWorkspace ? (
                <div className="dsl-settings-workspace-picker">
                  <div className="dsl-settings-workspace-picker-head">
                    <label className="dsl-settings-workspace-picker-label" htmlFor="dsl-settings-workspace-option">选择已有工作区</label>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={workspaceBusy || workspaceOptionsLoading}
                      onClick={toggleWorkspaceOptions}
                    >
                      收起
                    </Button>
                  </div>
                  {workspaceOptionsError ? (
                    <InlineNotice
                      tone="error"
                      icon="alert"
                      action={<Button size="sm" variant="secondary" icon="refresh" loading={workspaceOptionsLoading} onClick={() => void loadWorkspaceOptions()}>重试</Button>}
                    >
                      {workspaceOptionsError}
                    </InlineNotice>
                  ) : null}
                  {workspaceOptionsLoading ? (
                    <div className="dsl-settings-workspace-loading" role="status">正在读取已有 DSH 工作区…</div>
                  ) : null}
                  {!workspaceOptionsLoading && !workspaceOptionsError && workspaceOptions && workspaceOptions.length === 0 ? (
                    <p className="dsl-settings-workspace-empty">
                      {workspaceLinked
                        ? '暂无可更换的 DSH 工作区。请到 DSH 中创建工作区后重新检测。'
                        : '暂无可关联的 DSH 工作区。可先自动创建学习工作区，或到 DSH 中创建工作区后重新检测。'}
                    </p>
                  ) : null}
                  {workspaceOptions && workspaceOptions.length > 0 ? (
                    <>
                      <select
                        id="dsl-settings-workspace-option"
                        className="dsl-input dsl-settings-workspace-select"
                        value={selectedWorkspaceId}
                        disabled={workspaceBusy || workspaceOptionsLoading}
                        onChange={event => { setSelectedWorkspaceId(event.target.value); setWorkspaceActionError(null) }}
                      >
                        <option value="">请选择已有 DSH 工作区</option>
                        {workspaceOptions.map(option => (
                          <option key={option.id} value={option.id}>{workspaceOptionLabel(option)}</option>
                        ))}
                      </select>
                      <div className="dsl-settings-workspace-picker-actions">
                        <Button
                          size="sm"
                          variant="primary"
                          icon="check"
                          loading={workspaceAction === 'attach'}
                          disabled={workspaceBusy || workspaceOptionsLoading || !selectedWorkspaceId}
                          onClick={() => void attachSelectedWorkspace()}
                        >
                          关联所选工作区
                        </Button>
                      </div>
                    </>
                  ) : null}
                </div>
              ) : null}

              <p className="dsl-settings-workspace-footnote">
                修改名称不会搬数据；绑定 DSH 工作区用于会话/导师/会话上下文；选择已有工作区不会改该工作区文件。
              </p>
            </div>
            <form className="dsl-settings-form" noValidate onSubmit={event => void saveSpace(event)}>
              <Field label="学习库名称" htmlFor="dsl-settings-space-name" error={spaceFieldErrors.name} required>
                <input
                  id="dsl-settings-space-name"
                  className="dsl-input"
                  type="text"
                  value={spaceDraft.name}
                  maxLength={60}
                  autoComplete="off"
                  disabled={spaceSaving}
                  onChange={event => editSpace({ name: event.target.value })}
                />
              </Field>
              <Field label="学习区说明" htmlFor="dsl-settings-space-desc" hint="可选，简单说明这个学习区的用途。">
                <textarea
                  id="dsl-settings-space-desc"
                  className="dsl-textarea dsl-settings-textarea"
                  rows={2}
                  value={spaceDraft.description}
                  maxLength={240}
                  placeholder="例如：高二数学一轮复习，重点函数与导数。"
                  disabled={spaceSaving}
                  onChange={event => editSpace({ description: event.target.value })}
                />
              </Field>
              <div className="dsl-settings-fields-2">
                <Field label="学习区颜色" htmlFor="dsl-settings-space-color" hint="用于侧栏与卡片上的学习区标识。">
                  <div className="dsl-settings-color-row">
                    <input
                      id="dsl-settings-space-color"
                      className="dsl-settings-color"
                      type="color"
                      value={spaceDraft.color}
                      disabled={spaceSaving}
                      onChange={event => editSpace({ color: event.target.value })}
                    />
                    <code className="dsl-settings-color-code dsl-mono">{spaceDraft.color}</code>
                  </div>
                </Field>
              </div>
              {spaceError ? <InlineNotice tone="error">{spaceError}</InlineNotice> : null}
              <div className="dsl-settings-form-actions">
                <span className="dsl-settings-form-hint">只修改当前学习区的名称、说明与外观，不会删除题目或历史记录。</span>
                <Button type="submit" variant="primary" icon="check" loading={spaceSaving} disabled={spaceSaving}>保存学习区</Button>
              </div>
            </form>
          </SettingsSection>

          {/* 3. Study rhythm */}
          <SettingsSection
            id="rhythm"
            icon="clock"
            title="学习节奏"
            description={(
              <>
                <p>默认题量、限时与复习上限，影响之后的今日复习与默认测验。</p>
                <p className="dsl-settings-intro-hint">不会改写已有的作答记录与掌握证据。</p>
              </>
            )}
          >
            <form className="dsl-settings-form" noValidate onSubmit={event => void saveRhythm(event)}>
              <div className="dsl-settings-fields-2">
                <Field label="默认题量" htmlFor="dsl-settings-rhythm-count" hint="1–30 题。" error={rhythmErrors.count}>
                  <div className="dsl-settings-unit-input">
                    <input
                      id="dsl-settings-rhythm-count"
                      className="dsl-input"
                      type="number"
                      inputMode="numeric"
                      min={1}
                      max={30}
                      step={1}
                      value={rhythmDraft.count}
                      onChange={event => editRhythm('count', event.target.value)}
                    />
                    <span className="dsl-settings-unit">题</span>
                  </div>
                </Field>
                <Field label="默认限时" htmlFor="dsl-settings-rhythm-limit" hint="0–120 分钟；0 表示不限时。" error={rhythmErrors.limitMin}>
                  <div className="dsl-settings-unit-input">
                    <input
                      id="dsl-settings-rhythm-limit"
                      className="dsl-input"
                      type="number"
                      inputMode="numeric"
                      min={0}
                      max={120}
                      step={1}
                      value={rhythmDraft.limitMin}
                      onChange={event => editRhythm('limitMin', event.target.value)}
                    />
                    <span className="dsl-settings-unit">分钟</span>
                  </div>
                </Field>
                <Field label="每日复习上限" htmlFor="dsl-settings-rhythm-review" hint="3–60 题，今日复习最多安排的题量。" error={rhythmErrors.reviewLimit}>
                  <div className="dsl-settings-unit-input">
                    <input
                      id="dsl-settings-rhythm-review"
                      className="dsl-input"
                      type="number"
                      inputMode="numeric"
                      min={3}
                      max={60}
                      step={1}
                      value={rhythmDraft.reviewLimit}
                      onChange={event => editRhythm('reviewLimit', event.target.value)}
                    />
                    <span className="dsl-settings-unit">题</span>
                  </div>
                </Field>
                <Field label="记忆半衰期" htmlFor="dsl-settings-rhythm-halflife" hint="7–180 天；越长，之后的复习间隔拉得越开。" error={rhythmErrors.halfLife}>
                  <div className="dsl-settings-unit-input">
                    <input
                      id="dsl-settings-rhythm-halflife"
                      className="dsl-input"
                      type="number"
                      inputMode="numeric"
                      min={7}
                      max={180}
                      step={1}
                      value={rhythmDraft.halfLife}
                      onChange={event => editRhythm('halfLife', event.target.value)}
                    />
                    <span className="dsl-settings-unit">天</span>
                  </div>
                </Field>
              </div>
              {rhythmError ? <InlineNotice tone="error">{rhythmError}</InlineNotice> : null}
              <div className="dsl-settings-form-actions">
                <span className="dsl-settings-form-hint">限时按分钟填写，保存时换算为秒；半衰期只影响之后的复习安排。</span>
                <Button type="submit" variant="primary" icon="check" loading={rhythmSaving} disabled={rhythmSaving}>保存学习节奏</Button>
              </div>
            </form>
          </SettingsSection>

          {/* 4. AI automation */}
          <SettingsSection
            id="ai"
            icon="sparkles"
            title="AI 自动化"
            description={(
              <>
                <p>决定哪些学习环节可以调用后台 AI；每次调用都会计入今日 AI 调用统计与花费。</p>
                <p className="dsl-settings-intro-hint">只影响之后的会话与后台任务；交互会话的模型与思考等级在输入栏调整。</p>
              </>
            )}
          >
            <div className="dsl-settings-ai-status">
              {llmError ? (
                <InlineNotice
                  tone="error"
                  icon="alert"
                  action={<Button size="sm" variant="secondary" icon="refresh" loading={llmLoading || budgetLoading} onClick={recheckAi}>重新检测</Button>}
                >
                  检测 AI 状态失败：{llmError}。{modelOk ? '沿用上次状态：AI 模型可用。' : '沿用上次状态：AI 模型不可用。'}
                </InlineNotice>
              ) : modelOk ? (
                <InlineNotice
                  tone="success"
                  icon="sparkles"
                  action={<Button size="sm" variant="ghost" icon="refresh" loading={llmLoading || budgetLoading} onClick={recheckAi}>重新检测</Button>}
                >
                  后台 AI 模型可用{llm?.models?.length ? `，检测到 ${llm.models.length} 个可选模型` : ''}。AI 调用会按当前模型价格计入今日花费。
                </InlineNotice>
              ) : (
                <InlineNotice
                  tone="warn"
                  icon="alert"
                  action={<Button size="sm" variant="secondary" icon="refresh" loading={llmLoading || budgetLoading} onClick={recheckAi}>重新检测</Button>}
                >
                  后台 AI 当前不可用：{modelDetail || '未检测到可用模型。'} 请检查 DSH 的模型登录与默认模型设置；失效期间仍可使用手动学习与已有题库；AI 导入、组卷、补题、讲义等会明确提示不可用（不回退本地文本识别）。
                </InlineNotice>
              )}
            </div>

            <div className="dsl-settings-ai-budget" aria-live="polite" aria-busy={budgetLoading || undefined}>
              <div className="dsl-settings-ai-budget-text">
                <div className="dsl-settings-control-label">今日 AI 花费</div>
                {budgetError ? (
                  <div className="dsl-settings-ai-budget-error" role="alert">{budgetError}</div>
                ) : budget ? (
                  <>
                    <div className="dsl-settings-ai-cost-value">{formatEstimatedCost(budget.estimatedCost)}</div>
                    <div className="dsl-settings-control-desc">
                      今日调用 {budget.usedToday} 次 · 按当前模型价格估算，实际账单以服务商为准。
                    </div>
                  </>
                ) : (
                  <div className="dsl-settings-control-desc">
                    {budgetLoading ? '正在读取今日 AI 花费…' : '暂无今日 AI 花费信息。'}
                  </div>
                )}
              </div>
              {budgetError ? (
                <Button size="sm" variant="secondary" icon="refresh" loading={budgetLoading} onClick={() => void loadBudget()}>重试</Button>
              ) : null}
            </div>

            <ToggleRow
              id="dsl-settings-auto-analyze"
              label="自动整理"
              description="自动把收录的内容整理成知识点与关系，方便之后复习。"
              checked={Boolean(shown('autoAnalyze'))}
              busy={Boolean(pending.autoAnalyze)}
              onChange={next => toggleInstant('autoAnalyze', next)}
            />
            <div className="dsl-settings-divider" role="presentation" />
            <ToggleRow
              id="dsl-settings-auto-variants"
              label="自动生成变式"
              description="在生成变式题时自动调用后台 AI，巩固同一知识点。"
              checked={Boolean(shown('autoVariants'))}
              busy={Boolean(pending.autoVariants)}
              onChange={next => toggleInstant('autoVariants', next)}
            />

            <form className="dsl-settings-form dsl-settings-ai-form" noValidate onSubmit={event => void saveAi(event)}>
              <Field label="后台模型" htmlFor="dsl-settings-ai-model" hint="可留空，使用当前默认模型；格式为 provider/model 或模型名。只影响后台任务，不改交互会话的模型与思考等级。">
                <input
                  id="dsl-settings-ai-model"
                  className="dsl-input"
                  type="text"
                  value={aiDraft.backgroundModel}
                  maxLength={120}
                  placeholder="留空 = 当前默认模型"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={aiSaving}
                  onChange={event => editAi({ backgroundModel: event.target.value })}
                />
              </Field>
              {aiError ? <InlineNotice tone="error">{aiError}</InlineNotice> : null}
              <div className="dsl-settings-form-actions">
                <span className="dsl-settings-form-hint">开关改动立即保存；后台模型修改后点击保存。任务执行情况见下方列表。</span>
                <Button type="submit" variant="primary" icon="check" loading={aiSaving} disabled={aiSaving}>保存 AI 设置</Button>
              </div>
            </form>
          </SettingsSection>

          {/* 5. Background AI jobs */}
          <SettingsSection
            id="jobs"
            icon="layers"
            title="后台任务"
            description={(
              <>
                <p>当前学习区的后台 AI 任务记录，按创建时间从新到旧。</p>
                <p className="dsl-settings-intro-hint">AI 变式、批改与分析任务都会留下记录，并计入今日 AI 调用统计与花费。</p>
              </>
            )}
          >
            <div className="dsl-settings-card-head">
              <div className="dsl-settings-fieldrow-text">
                <div className="dsl-settings-control-label">仅显示最近 8 条</div>
                <div className="dsl-settings-control-desc">只显示当前学习区的记录；其他学习区的任务不会出现在这里。</div>
              </div>
              <Button size="sm" variant="secondary" icon="refresh" loading={jobsLoading} onClick={() => void loadJobs()}>刷新</Button>
            </div>
            {jobsError ? (
              <div className="dsl-settings-jobs-error">
                <InlineNotice tone="error" action={<Button size="sm" variant="secondary" onClick={() => void loadJobs()}>重试</Button>}>
                  {jobsError}
                </InlineNotice>
              </div>
            ) : null}
            {jobsLoading && jobs.length === 0 ? <Spinner label="正在加载后台任务…" /> : null}
            {!jobsLoading && !jobsError && jobs.length === 0 ? (
              <EmptyState
                compact
                icon="sparkles"
                title="还没有后台任务"
                description="AI 变式、批改或分析任务会在这里留下记录，并计入今日 AI 调用统计与花费。"
              />
            ) : null}
            {jobs.length > 0 ? (
              <ul className={cx('dsl-settings-jobs', jobsLoading && 'is-loading')} aria-busy={jobsLoading}>
                {jobs.map(job => {
                  const status = JOB_STATUS_META[job.status] ?? { label: job.status || '未知状态', tone: 'neutral' as BadgeTone, icon: 'info' as IconName }
                  return (
                    <li key={job.id} className={cx('dsl-settings-job', `is-${job.status}`)}>
                      <div className="dsl-settings-job-titleline">
                        <Badge tone="info">{JOB_KIND_LABEL[job.kind] ?? job.kind ?? '后台任务'}</Badge>
                        <span className="dsl-settings-job-summary">{job.summary || '（没有摘要）'}</span>
                        <Badge tone={status.tone} icon={status.icon}>{status.label}</Badge>
                      </div>
                      <div className="dsl-settings-job-meta">
                        <span className="dsl-settings-job-time"><Icon name="clock" size={12} /> 创建于 {formatDateTime(job.createdAt) || '时间未知'}</span>
                      </div>
                      {job.error ? (
                        <div className="dsl-settings-job-error" role="alert">
                          <Icon name="alert" size={13} />
                          <span>{job.error}</span>
                        </div>
                      ) : null}
                    </li>
                  )
                })}
              </ul>
            ) : null}
          </SettingsSection>

          {/* 6. Data export */}
          <SettingsSection
            id="data"
            icon="download"
            title="数据与导出"
            description={(
              <>
                <p>学习区数据保存在本机 DSH profile 的私有目录中（SQLite 数据库与文件），不会自动云同步。</p>
                <p className="dsl-settings-intro-hint">仅导出，不含恢复：当前仅提供 JSON 数据导出留档；附件二进制与导入原文件可能不包含，恢复需另行处理。</p>
              </>
            )}
          >
            <div className="dsl-settings-data-actions">
              <Button variant="primary" icon="download" loading={exporting} disabled={exporting} onClick={() => void exportBackup()}>
                导出数据留档（仅导出，不含恢复）
              </Button>
              <Button variant="secondary" icon={copied ? 'check' : 'file'} onClick={() => void copyDiagnostics()}>
                {copied ? '已复制诊断信息' : '复制诊断信息'}
              </Button>
            </div>
            <p className="dsl-settings-data-note">导出内容用于留档，当前不包含恢复功能；附件二进制、导入原文件及部分运行数据可能不包含，恢复需另行处理。诊断信息只包含版本、学习区 ID 与外观 / AI 可用性状态，不含密钥或对话内容。</p>
            {exportError ? <InlineNotice tone="error">{exportError}</InlineNotice> : null}
            <dl className="dsl-settings-meta">
              <div className="dsl-settings-meta-row">
                <dt>应用版本</dt>
                <dd className="dsl-mono">{versionLabel}</dd>
              </div>
              <div className="dsl-settings-meta-row">
                <dt>当前学习区 ID</dt>
                <dd className="dsl-mono">{activeSpace.id}</dd>
              </div>
              <div className="dsl-settings-meta-row">
                <dt>自动云同步</dt>
                <dd>未开启（仅手动导出）</dd>
              </div>
            </dl>
          </SettingsSection>

          {/* 7. About & help */}
          <SettingsSection
            id="about"
            icon="info"
            title="关于与帮助"
            description={<p>DS Learn 是嵌入在 DSH 里的学习工作台：学习区、题库、错题、测验、知识树与导入中心。</p>}
          >
            <ul className="dsl-settings-about">
              <li>
                <span className="dsl-settings-about-icon" aria-hidden="true"><Icon name="graduation" size={16} /></span>
                <div>
                  <b>会话预设</b>
                  <p>使用 DS Learn Tutor 预设；模型与思考等级在会话输入栏调整，不在本页设置。</p>
                </div>
              </li>
              <li>
                <span className="dsl-settings-about-icon" aria-hidden="true"><Icon name="monitor" size={16} /></span>
                <div>
                  <b>Computer Use</b>
                  <p>macOS 与 Windows 可用；Android 没有原生 CUA。</p>
                </div>
              </li>
              <li>
                <span className="dsl-settings-about-icon" aria-hidden="true"><Icon name="info" size={16} /></span>
                <div>
                  <b>版本</b>
                  <p>DS Learn {versionLabel} · 设计主题「晨光书房 × 学习仪表」。</p>
                </div>
              </li>
            </ul>
          </SettingsSection>
        </div>
      </div>
    </>
  )
}
