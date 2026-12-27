export interface AiPriceTier {
  /** Cache read price, CNY per million tokens. */
  hit: number
  /** Uncached input and cache write price, CNY per million tokens. */
  miss: number
  /** Output price, CNY per million tokens. */
  out: number
}

export interface AiPriceTable {
  idle: AiPriceTier
  peak: AiPriceTier
}

export const AI_MODEL_PRICES: Record<string, AiPriceTable> = {
  'deepseek-flash': { idle: { hit: 0.02, miss: 1, out: 4 }, peak: { hit: 0.04, miss: 2, out: 8 } },
  'deepseek-v4-flash': { idle: { hit: 0.02, miss: 1, out: 4 }, peak: { hit: 0.04, miss: 2, out: 8 } },
  'deepseek-v4-pro': { idle: { hit: 0.15, miss: 4.5, out: 13.5 }, peak: { hit: 0.3, miss: 9, out: 27 } },
}

export interface AiUsageForPricing {
  inputTokens?: number | string | null
  outputTokens?: number | string | null
  cacheReadTokens?: number | string | null
  cacheWriteTokens?: number | string | null
  totalTokens?: number | string | null
}

export function normalizeAiModelId(model: unknown): string {
  const raw = String(model ?? '').trim().toLowerCase()
  if (!raw) return 'deepseek-flash'
  const bare = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw
  return bare || 'deepseek-flash'
}

/** Resolve exact model IDs first, then the longest known `modelId-<suffix>` version prefix. */
export function resolveAiModelId(model: unknown): string {
  const id = normalizeAiModelId(model)
  if (Object.hasOwn(AI_MODEL_PRICES, id)) return id
  const prefix = Object.keys(AI_MODEL_PRICES)
    .filter(key => id.startsWith(`${key}-`))
    .sort((a, b) => b.length - a.length)[0]
  return prefix ?? 'deepseek-flash'
}

const BEIJING_WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }

function beijingParts(at: Date | string | number): { weekday: number; hour: number } {
  const date = at instanceof Date ? at : new Date(at)
  if (!Number.isFinite(date.getTime())) return { weekday: 0, hour: 0 }
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai', weekday: 'short', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(date)
  const weekdayName = parts.find(part => part.type === 'weekday')?.value ?? 'Sun'
  const hour = Number(parts.find(part => part.type === 'hour')?.value ?? 0)
  return { weekday: BEIJING_WEEKDAYS[weekdayName] ?? 0, hour }
}

/** Peak: Mon–Fri Beijing time 09:00–12:00 and 14:00–18:00. Weekends and boundaries at 12/18 are idle. */
export function isPeakAiTime(at: Date | string | number): boolean {
  const { weekday, hour } = beijingParts(at)
  if (weekday === 0 || weekday === 6) return false
  return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18)
}

function finiteToken(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function priceTier(table: AiPriceTable, at: Date | string | number): AiPriceTier {
  return isPeakAiTime(at) ? table.peak : table.idle
}

/** Raw estimated cost in CNY for one AI job. Missing usage yields 0. Unknown models use deepseek-flash. */
export function calculateAiCost(model: unknown, createdAt: Date | string | number, usage: AiUsageForPricing | null | undefined): number {
  if (!usage || typeof usage !== 'object') return 0
  const table = AI_MODEL_PRICES[resolveAiModelId(model)] ?? AI_MODEL_PRICES['deepseek-flash']!
  const tier = priceTier(table, createdAt)
  const miss = finiteToken(usage.inputTokens) + finiteToken(usage.cacheWriteTokens)
  const hit = finiteToken(usage.cacheReadTokens)
  const out = finiteToken(usage.outputTokens)
  return (miss * tier.miss + hit * tier.hit + out * tier.out) / 1_000_000
}

export function roundAiCost(value: number, digits = 6): number {
  if (!Number.isFinite(value)) return 0
  const factor = 10 ** digits
  return Math.round((value + Number.EPSILON) * factor) / factor
}
