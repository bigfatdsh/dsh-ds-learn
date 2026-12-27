import React from 'react'
import type { AIJob, AiBudgetInfo, LlmStatus, Settings, Space } from '../../shared/types.ts'
import { api } from '../api.ts'
import { useDsl } from '../app.tsx'
import { Icon, type IconName } from '../icons.tsx'
import { Badge, Button, Card, EmptyState, Field, InlineNotice, PageHeader, Segmented, Spinner, cx } from '../ui.tsx'
import { budgetSummary } from './import-state.ts'
import settingsCss from './settings.css'

const MAX_TAGS = 8

type BadgeTone = NonNullable<React.ComponentProps<typeof Badge>['tone']>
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
  dailyAiLimit: string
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
  return { dailyAiLimit: String(settings.dailyAiLimit), backgroundModel: settings.backgroundModel }
}

function aiDirty(draft: AiDraft, settings: Settings): boolean {
  return draft.dailyAiLimit.trim() !== String(settings.dailyAiLimit) || draft.backgroundModel !== settings.backgroundModel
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
      setBudgetError(errorText(error, '读取今日 AI 预算失败。'))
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
  const aiLimitOff = settings.dailyAiLimit <= 0
  const budgetExhausted = budget !== null && budget.dailyLimit > 0
    && (budget.remainingToday <= 0 || budget.usedToday >= budget.dailyLimit)
  const aiStatusText = aiLimitOff
    ? '后台 AI 已关闭'
    : budgetExhausted
      ? '今日额度已用完'
      : !modelOk
        ? '不可用'
        : budgetLoading
          ? '额度检测中'
          : budgetError
            ? '额度未知'
            : '可用'
  const aiReason = aiLimitOff
    ? '每日后台 AI 调用上限为 0，后台 AI 已关闭。'
    : budgetExhausted
      ? `今日后台 AI 调用已达上限（${budget.usedToday}/${budget.dailyLimit} 次），今日额度已用完。`
      : modelOk
        ? (modelDetail || '后台模型可用。')
        : (modelDetail || '未检测到可用的后台模型；请检查 DSH 的模型登录与默认模型设置。')

  // ── AI automation form ────────────────────────────────────────────────────
  const [aiDraft, setAiDraft] = React.useState<AiDraft>(() => aiFrom(settings))
  const [aiFieldError, setAiFieldError] = React.useState<string | null>(null)
  const [aiError, setAiError] = React.useState<string | null>(null)
  const [aiSaving, setAiSaving] = React.useState(false)

  React.useEffect(() => {
    setAiDraft(prev => (aiDirty(prev, settings) ? prev : aiFrom(settings)))
  }, [settings])

  const editAi = (patch: Partial<AiDraft>) => {
    setAiDraft(prev => ({ ...prev, ...patch }))
    if (aiFieldError) setAiFieldError(null)
    if (aiError) setAiError(null)
  }

  const saveAi = async (event?: React.FormEvent) => {
    event?.preventDefault()
    if (aiSaving) return
    const limit = parseIntStrict(aiDraft.dailyAiLimit)
    if (limit === null || limit < 0 || limit > 500) {
      setAiFieldError('请输入 0–500 的整数；0 表示关闭后台 AI。')
      return
    }
    const backgroundModel = aiDraft.backgroundModel.trim()
    setAiFieldError(null)
    setAiError(null)
    setAiSaving(true)
    try {
      await updateSettings({ dailyAiLimit: limit, backgroundModel })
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
      `后台任务上限：${settings.dailyAiLimit} 次 / 天`,
      ...(budget ? [`今日 AI 预算：${budgetSummary(budget)}`] : []),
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
                <p className="dsl-settings-intro-hint">不再按科目新建学习区或工作区；在顶栏「会话标签」里管理聚合。</p>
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
                <p>决定哪些学习环节可以调用后台 AI，以及每天最多调用多少次。</p>
                <p className="dsl-settings-intro-hint">只影响之后的会话与后台任务；交互会话的模型与思考等级在输入栏调整。</p>
              </>
            )}
          >
            <div className="dsl-settings-ai-status">
              {aiLimitOff ? (
                <InlineNotice
                  tone="warn"
                  icon="alert"
                  action={<Button size="sm" variant="secondary" icon="refresh" loading={llmLoading || budgetLoading} onClick={recheckAi}>重新检测</Button>}
                >
                  后台 AI 已关闭：每日后台 AI 调用上限为 0。手动学习与已有题库仍可使用；AI 导入、补题、批改等会提示不可用。
                </InlineNotice>
              ) : budgetExhausted ? (
                <InlineNotice
                  tone="warn"
                  icon="alert"
                  action={<Button size="sm" variant="secondary" icon="refresh" loading={llmLoading || budgetLoading} onClick={recheckAi}>重新检测</Button>}
                >
                  今日 AI 额度已用完：已用 {budget?.usedToday ?? 0}/{budget?.dailyLimit ?? settings.dailyAiLimit}，剩余 0。请等待额度重置或调整每日上限。
                </InlineNotice>
              ) : llmError ? (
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
                  后台 AI 模型可用{llm?.models?.length ? `，检测到 ${llm.models.length} 个可选模型` : ''}。每日后台调用受下面的上限约束。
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
                <div className="dsl-settings-control-label">今日 AI 预算</div>
                {budgetError ? (
                  <div className="dsl-settings-ai-budget-error" role="alert">{budgetError}</div>
                ) : (
                  <div className="dsl-settings-control-desc">
                    {budget ? budgetSummary(budget) : budgetLoading ? '正在读取今日 AI 预算…' : '暂无今日 AI 预算信息。'}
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
              <div className="dsl-settings-fields-2">
                <Field label="每日后台 AI 调用上限" htmlFor="dsl-settings-ai-limit" hint="0–500 次；0 表示关闭所有后台 AI 调用。" error={aiFieldError}>
                  <div className="dsl-settings-unit-input">
                    <input
                      id="dsl-settings-ai-limit"
                      className="dsl-input"
                      type="number"
                      inputMode="numeric"
                      min={0}
                      max={500}
                      step={1}
                      value={aiDraft.dailyAiLimit}
                      disabled={aiSaving}
                      onChange={event => editAi({ dailyAiLimit: event.target.value })}
                    />
                    <span className="dsl-settings-unit">次 / 天</span>
                  </div>
                </Field>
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
              </div>
              {aiError ? <InlineNotice tone="error">{aiError}</InlineNotice> : null}
              <div className="dsl-settings-form-actions">
                <span className="dsl-settings-form-hint">开关改动立即保存；上限与后台模型修改后点击保存。任务执行情况见下方列表。</span>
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
                <p className="dsl-settings-intro-hint">AI 变式、批改与分析任务都会留下记录，并计入每日上限。</p>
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
                description="AI 变式、批改或分析任务会在这里留下记录，并计入每日上限。"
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
