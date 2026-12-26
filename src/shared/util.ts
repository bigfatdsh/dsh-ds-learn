import type { QuestionType } from './types.ts'

export function nowIso(): string {
  return new Date().toISOString()
}

/** Small, stable FNV-1a-based fingerprint for duplicate detection (not a security hash). */
export function fingerprint(parts: Array<string | null | undefined>): string {
  // Keep mathematical/notation punctuation (2:3, 1,2,3, x;y) intact. Normalize only
  // whitespace, case, width and trailing sentence stops, and serialize parts so
  // field boundaries can never collide.
  const text = JSON.stringify(parts.filter(Boolean).map(part =>
    String(part).normalize('NFKC').toLowerCase().replace(/\s+/g, '').replace(/[。.!！?？]+$/g, '')))
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    h1 ^= c
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= c + i
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0')
}

export function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n))
}

export function normalizeQuestionType(value: unknown): QuestionType {
  const s = String(value ?? '').toLowerCase()
  const aliases: Record<string, QuestionType> = {
    single: 'single', single_choice: 'single', 'single-choice': 'single', '单选': 'single', '单选题': 'single', 'choice': 'single',
    multiple: 'multiple', multi: 'multiple', multiple_choice: 'multiple', 'multiple-choice': 'multiple', '多选': 'multiple', '多选题': 'multiple',
    true_false: 'true_false', bool: 'true_false', boolean: 'true_false', '判断': 'true_false', '判断题': 'true_false',
    fill: 'fill', blank: 'fill', '填空': 'fill', '填空题': 'fill',
    numeric: 'numeric', number: 'numeric', '计算': 'calculation', '计算题': 'calculation',
    short: 'short', '简答': 'short', '简答题': 'short',
    calculation: 'calculation', essay: 'essay', '论述': 'essay', '解答': 'calculation', '解答题': 'calculation',
  }
  return aliases[s] ?? 'short'
}

export function stripChoicePrefix(text: string): { key?: string; text: string } {
  const m = text.match(/^\s*([A-Ha-h])[.、．:：)）]\s*(.+)$/s)
  if (!m) return { text: text.trim() }
  return { key: m[1]!.toUpperCase(), text: m[2]!.trim() }
}

/** Extract A/B/C/D options from a multi-line stem, returning the cleaned stem separately. */
export function normalizeStemAndOptions(content: string): { content: string; options: Array<{ key: string; text: string }> } {
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  const options: Array<{ key: string; text: string }> = []
  const stem: string[] = []
  for (const line of lines) {
    const m = line.match(/^\s*([A-Ha-h])[.、．:：)）]\s+(.+)$/s)
    if (m) options.push({ key: m[1]!.toUpperCase(), text: m[2]!.trim() })
    else stem.push(line)
  }
  return { content: stem.join('\n').trim(), options }
}

export function formatMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0:00'
  const total = Math.floor(ms / 1000)
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

export function timeAgo(value: string | undefined, now = Date.now()): string {
  if (!value) return '暂无'
  const t = Date.parse(value)
  if (!Number.isFinite(t)) return value
  const diff = Math.max(0, now - t)
  const min = Math.floor(diff / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h} 小时前`
  const d = Math.floor(h / 24)
  if (d < 30) return `${d} 天前`
  const dt = new Date(t)
  return `${dt.getMonth() + 1} 月 ${dt.getDate()} 日`
}

export function shortDate(value: string | undefined): string {
  if (!value) return ''
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getMonth() + 1}月${d.getDate()}日`
}

export function dayKey(value: string | number | Date): string {
  const d = new Date(value)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function normalizeTags(tags: unknown): string[] {
  if (Array.isArray(tags)) return [...new Set(tags.map(t => String(t).trim()).filter(Boolean))].slice(0, 24)
  if (typeof tags === 'string') return [...new Set(tags.split(/[,，、#\n]/).map(t => t.trim()).filter(Boolean))].slice(0, 24)
  return []
}

const SUBJECT_COLORS = ['#2F9476', '#D99945', '#5A7FA6', '#A56A8A', '#7A8F4A', '#C26E52', '#587D78', '#8B77AA']

export function pickSubjectColor(index: number): string {
  return SUBJECT_COLORS[Math.abs(index) % SUBJECT_COLORS.length]!
}

export function sanitizeSubjectTags(tags: unknown): string[] {
  return normalizeTags(tags).slice(0, 8)
}

export function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : v === null || v === undefined ? fallback : String(v)
}

export function asNumber(v: unknown, fallback: number): number {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : fallback
}
