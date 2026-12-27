import type { QuestionType } from '../../shared/types.ts'

/** Canonical display order for quiz setup, delivery, and the answer sheet. */
export const QUIZ_TYPE_ORDER: QuestionType[] = [
  'single', 'multiple', 'true_false', 'fill', 'numeric', 'short', 'calculation', 'essay',
]

export const QUIZ_TYPE_LABEL: Record<QuestionType, string> = {
  single: '单选题',
  multiple: '多选题',
  true_false: '判断题',
  fill: '填空题',
  numeric: '数值题',
  short: '简答题',
  calculation: '计算题',
  essay: '论述题',
}

export interface QuizSheetRow<T> {
  item: T
  /** Global zero-based position in the delivered quiz. */
  index: number
}

export interface QuizSheetGroup<T> {
  type: QuestionType
  label: string
  rows: QuizSheetRow<T>[]
}

/**
 * Group questions for the answer sheet in canonical type order while keeping
 * each question's original global index. Empty groups are omitted.
 */
export function groupQuestionsByType<T extends { type: QuestionType }>(
  questions: T[],
): QuizSheetGroup<T>[] {
  const buckets = new Map<QuestionType, QuizSheetRow<T>[]>()
  questions.forEach((item, index) => {
    const list = buckets.get(item.type) ?? []
    list.push({ item, index })
    buckets.set(item.type, list)
  })
  const ordered: QuestionType[] = [
    ...QUIZ_TYPE_ORDER.filter(type => buckets.has(type)),
    ...[...buckets.keys()].filter(type => !QUIZ_TYPE_ORDER.includes(type)),
  ]
  return ordered.map(type => ({
    type,
    label: QUIZ_TYPE_LABEL[type] ?? String(type),
    rows: buckets.get(type) ?? [],
  }))
}

/**
 * Normalize a multiple-choice answer to option order for display and storage.
 * Legacy click-ordered answers (e.g. B,A,C) render as A,B,C; unknown keys fall
 * back to a stable alphabetical order after known option keys.
 */
export function orderChoiceKeys(
  keys: readonly string[],
  options: ReadonlyArray<{ key?: string }>,
): string[] {
  const unique = new Map<string, string>()
  for (const raw of keys) {
    const key = String(raw ?? '').trim().toUpperCase()
    if (key && !unique.has(key)) unique.set(key, key)
  }
  const order = new Map<string, number>()
  options.forEach((option, index) => {
    const declared = String(option?.key ?? '').trim().toUpperCase()
    const key = declared || String.fromCharCode(65 + Math.min(index, 25))
    if (!order.has(key)) order.set(key, index)
  })
  return [...unique.values()].sort((a, b) => {
    const ai = order.get(a)
    const bi = order.get(b)
    if (ai !== undefined && bi !== undefined) return ai - bi
    if (ai !== undefined) return -1
    if (bi !== undefined) return 1
    return a.localeCompare(b)
  })
}
