import type { AnswerSpec, AttemptAnswer, Question, QuestionType } from './types.ts'

export const AUTO_GRADABLE_TYPES: readonly QuestionType[] = ['single', 'multiple', 'true_false', 'fill', 'numeric']

export function isAutoGradable(type: QuestionType): boolean {
  return AUTO_GRADABLE_TYPES.includes(type)
}

/** Normalize text for objective comparison. NFKC folds full-width digits/letters and math symbols. */
export function normalizeAnswerText(value: unknown, caseSensitive = false): string {
  if (value === null || value === undefined) return ''
  let s = String(value).normalize('NFKC').trim()
  s = s.replace(/\s+/g, '')
  // Common trailing punctuation typed by learners.
  s = s.replace(/[。；;，,、]+$/g, '')
  if (!caseSensitive) s = s.toLowerCase()
  return s
}

export function normalizeChoice(value: unknown): string {
  if (Array.isArray(value)) return value.map(v => String(v).trim().toUpperCase()).filter(Boolean).sort().join(',')
  return String(value ?? '').trim().toUpperCase()
}

export function parseBoolean(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value
  const s = String(value ?? '').normalize('NFKC').trim().toLowerCase()
  if (['true', 't', '1', '对', '正确', '是', '√', 'yes', 'y'].includes(s)) return true
  if (['false', 'f', '0', '错', '错误', '否', '×', 'x', 'no', 'n'].includes(s)) return false
  return null
}

export interface GradeResult {
  graded: boolean
  correct: boolean
  score: number
  feedback: string
}

/** Pure deterministic grader used by basic quizzes, smart quizzes (objective first) and practice. */
export function gradeObjective(question: Pick<Question, 'type' | 'options' | 'answer'>, answer: AttemptAnswer): GradeResult {
  const spec: AnswerSpec = question.answer ?? { type: question.type }
  switch (question.type) {
    case 'single': {
      const expected = normalizeChoice(spec.choice)
      const got = normalizeChoice(answer.choice)
      if (!got) return { graded: true, correct: false, score: 0, feedback: '未作答。' }
      const ok = expected === got
      return { graded: true, correct: ok, score: ok ? 1 : 0, feedback: ok ? '选项正确。' : `正确答案是 ${expected}。` }
    }
    case 'multiple': {
      const exp = new Set(normalizeChoice(spec.choice).split(',').filter(Boolean))
      const got = new Set(normalizeChoice(answer.choice).split(',').filter(Boolean))
      if (got.size === 0) return { graded: true, correct: false, score: 0, feedback: '未作答。' }
      const ok = exp.size === got.size && [...exp].every(k => got.has(k))
      return { graded: true, correct: ok, score: ok ? 1 : 0, feedback: ok ? '选项正确。' : `正确答案是 ${[...exp].sort().join('、')}。` }
    }
    case 'true_false': {
      const exp = parseBoolean(spec.choice)
      let got = parseBoolean(answer.boolean)
      if (got === null) got = parseBoolean(answer.text)
      if (got === null) return { graded: true, correct: false, score: 0, feedback: '未作答。' }
      const ok = exp === got
      return { graded: true, correct: ok, score: ok ? 1 : 0, feedback: ok ? '判断正确。' : `正确答案是${exp ? '正确' : '错误'}。` }
    }
    case 'fill': {
      const accepted = (spec.accepted ?? []).filter(a => String(a).trim().length > 0)
      const got = normalizeAnswerText(answer.text, spec.caseSensitive === true)
      if (!got) return { graded: true, correct: false, score: 0, feedback: '未作答。' }
      const ok = accepted.some(a => normalizeAnswerText(a, spec.caseSensitive === true) === got)
      return { graded: true, correct: ok, score: ok ? 1 : 0, feedback: ok ? '答案正确。' : `参考答案：${accepted[0] ?? '（未设置）'}` }
    }
    case 'numeric': {
      const raw = String(answer.text ?? '').normalize('NFKC').trim().replace(/[,，\s]/g, '')
      const got = Number(raw)
      const expected = Number(spec.value)
      if (!raw || !Number.isFinite(got)) return { graded: true, correct: false, score: 0, feedback: '未作答或不是有效数字。' }
      if (!Number.isFinite(expected)) return { graded: false, correct: false, score: 0, feedback: '题目缺少有效数值答案。' }
      const tolerance = Number.isFinite(Number(spec.tolerance)) && Number(spec.tolerance) >= 0
        ? Number(spec.tolerance)
        : Math.max(1e-6, Math.abs(expected) * 0.005)
      const ok = Math.abs(got - expected) <= tolerance + 1e-12
      return {
        graded: true, correct: ok, score: ok ? 1 : 0,
        feedback: ok ? '数值正确。' : `数值不在允许误差内（参考值 ${expected}${spec.unit ? ' ' + spec.unit : ''}）。`,
      }
    }
    default:
      return { graded: false, correct: false, score: 0, feedback: '该题型需要 AI 批改或人工判分。' }
  }
}

/** Derive the wrong-book state from an attempt history (chronological order is restored internally). */
export function deriveWrongState(attempts: Array<{ correct: boolean; score: number; createdAt: string; gradedBy?: string }>): {
  unresolved: boolean
  everWrong: boolean
  wrongCount: number
  correctAfterWrong: number
  lastWrongAt?: string
  lastCorrectAt?: string
  lastAttemptAt?: string
} {
  const sorted = [...attempts].filter(a => a.gradedBy !== 'pending').sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  let unresolved = false
  let everWrong = false
  let wrongCount = 0
  let correctAfterWrong = 0
  let lastWrongAt: string | undefined
  let lastCorrectAt: string | undefined
  let lastAttemptAt: string | undefined
  for (const a of sorted) {
    lastAttemptAt = a.createdAt
    if (a.score < 0.5) {
      everWrong = true
      wrongCount += 1
      unresolved = true
      lastWrongAt = a.createdAt
    } else {
      lastCorrectAt = a.createdAt
      if (unresolved) {
        unresolved = false
        correctAfterWrong += 1
      }
    }
  }
  return { unresolved, everWrong, wrongCount, correctAfterWrong, lastWrongAt, lastCorrectAt, lastAttemptAt }
}
