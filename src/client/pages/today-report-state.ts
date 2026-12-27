import type { QuizConfig, QuizMode, Settings, TodayPayload } from '../../shared/types.ts'

type PrefillSettings = Pick<Settings, 'defaultQuestionCount' | 'defaultTimeLimitSec'>

export const BASIC_QUIZ_UNAVAILABLE_WITH_SMART = '当前范围没有可用于基础测验的题，可改用智能模式或补充答案。'
export const BASIC_QUIZ_UNAVAILABLE_WITHOUT_SMART = '当前范围没有可用于基础测验的题，请补充可用题目或答案。'

export function basicQuizUnavailableCopy(smartAvailable: number): string {
  return smartAvailable > 0 ? BASIC_QUIZ_UNAVAILABLE_WITH_SMART : BASIC_QUIZ_UNAVAILABLE_WITHOUT_SMART
}

/** Respect both the configured limit and the usable questions for the chosen quiz mode. */
export function buildTodayReviewPrefill(
  today: Pick<TodayPayload, 'dueTotal' | 'stats' | 'quizBasicAvailable' | 'quizSmartAvailable'>,
  settings: PrefillSettings,
  mode: QuizMode = 'basic',
): QuizConfig {
  const configured = Math.max(1, Math.trunc(Number(settings.defaultQuestionCount) || 1))
  const rawAvailable = mode === 'smart' ? today.quizSmartAvailable : today.quizBasicAvailable
  const available = Math.max(1, Math.trunc(Number(rawAvailable) || 0))
  const requested = Math.max(1, today.dueTotal + today.stats.wrong)
  return {
    mode,
    wrongFirst: true,
    count: Math.max(1, Math.min(configured, available, requested)),
    timeLimitSec: settings.defaultTimeLimitSec,
  }
}

export function buildReportPrefill(
  settings: PrefillSettings,
  desiredCount: number,
  wrongFirst: boolean,
  availableQuestions: number,
  mode: QuizMode = 'basic',
): QuizConfig {
  const configured = Math.max(1, Math.trunc(Number(settings.defaultQuestionCount) || 1))
  const available = Math.max(1, Math.min(configured, Math.max(1, Math.trunc(Number(availableQuestions) || 0))))
  return {
    mode,
    wrongFirst,
    count: Math.max(1, Math.min(available, Math.max(1, Math.trunc(Number(desiredCount) || 1)))),
    timeLimitSec: settings.defaultTimeLimitSec,
  }
}
