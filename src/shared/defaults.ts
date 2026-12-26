import type { Settings } from './types.ts'

export const DEFAULT_SETTINGS: Settings = {
  theme: 'system',
  motion: 'system',
  gradient: true,
  highContrast: false,
  autoCapture: true,
  autoAnalyze: true,
  autoVariants: true,
  dailyAiLimit: 30,
  backgroundModel: '',
  defaultQuestionCount: 5,
  defaultTimeLimitSec: 600,
  dailyReviewLimit: 12,
  halfLifeDays: 30,
  onboardingDone: false,
}

export const SETTINGS_KEYS: Array<keyof Settings> = [
  'theme', 'motion', 'gradient', 'highContrast', 'autoCapture', 'autoAnalyze', 'autoVariants',
  'dailyAiLimit', 'backgroundModel', 'defaultQuestionCount', 'defaultTimeLimitSec',
  'dailyReviewLimit', 'halfLifeDays', 'activeSpaceId', 'lastView', 'onboardingDone',
]

export function coerceSettings(raw: Record<string, unknown>, base: Settings = DEFAULT_SETTINGS): Settings {
  const next: Settings = { ...base }
  if (raw.theme === 'light' || raw.theme === 'dark' || raw.theme === 'system') next.theme = raw.theme
  if (raw.motion === 'full' || raw.motion === 'reduced' || raw.motion === 'system') next.motion = raw.motion
  for (const k of ['gradient', 'highContrast', 'autoCapture', 'autoAnalyze', 'autoVariants', 'onboardingDone'] as const) {
    if (typeof raw[k] === 'boolean') next[k] = raw[k] as boolean
  }
  const clampi = (v: unknown, lo: number, hi: number, fallback: number) => {
    const n = Number(v)
    return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n))) : fallback
  }
  next.dailyAiLimit = clampi(raw.dailyAiLimit, 0, 500, base.dailyAiLimit)
  next.defaultQuestionCount = clampi(raw.defaultQuestionCount, 1, 30, base.defaultQuestionCount)
  next.defaultTimeLimitSec = clampi(raw.defaultTimeLimitSec, 0, 7200, base.defaultTimeLimitSec)
  next.dailyReviewLimit = clampi(raw.dailyReviewLimit, 3, 60, base.dailyReviewLimit)
  next.halfLifeDays = clampi(raw.halfLifeDays, 7, 180, base.halfLifeDays)
  if (typeof raw.backgroundModel === 'string') next.backgroundModel = raw.backgroundModel
  if (typeof raw.activeSpaceId === 'string' && raw.activeSpaceId) next.activeSpaceId = raw.activeSpaceId
  if (typeof raw.lastView === 'string' && raw.lastView) next.lastView = raw.lastView
  return next
}
