import React from 'react'
import type { MasteryBand, QuestionType, TodayPayload } from '../../shared/types.ts'
import { api } from '../api.ts'
import { useDsl } from '../app.tsx'
import { Icon, type IconName } from '../icons.tsx'
import { plainPreview } from '../math.tsx'
import { Button, Card, InlineNotice, MasteryBadge, ProgressRing, SectionHeader, StatTile } from '../ui.tsx'
import css from './today.css'
import { basicQuizUnavailableCopy, buildTodayReviewPrefill } from './today-report-state.ts'

const DUE_PREVIEW = 6
const WRONG_PREVIEW = 5
const QUIZ_PREVIEW = 5

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

const BAND_COLOR: Record<MasteryBand, string> = {
  none: 'var(--dsl-muted)',
  red: 'var(--dsl-mastery-0)',
  orange: 'var(--dsl-mastery-1)',
  lime: 'var(--dsl-mastery-2)',
  green: 'var(--dsl-mastery-3)',
}

const QUESTION_TYPE_LABEL: Record<QuestionType, string> = {
  single: '单选题',
  multiple: '多选题',
  true_false: '判断题',
  fill: '填空题',
  numeric: '数值题',
  short: '简答题',
  calculation: '计算题',
  essay: '论述题',
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string' && message.trim()) return message.trim()
  }
  return '服务暂时没有响应，请稍后再试。'
}

function greetingFor(hour: number): string {
  if (hour < 5) return '夜深了'
  if (hour < 9) return '早上好'
  if (hour < 12) return '上午好'
  if (hour < 14) return '中午好'
  if (hour < 18) return '下午好'
  return '晚上好'
}

/** 把时间戳归到本地自然日：今天 / 昨天 / N 天前 / 月日 / 年月日。 */
function relativeDay(iso: string | undefined): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date()
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startOfThatDay = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  const days = Math.round((startOfToday - startOfThatDay) / 86_400_000)
  if (days <= 0) return '今天'
  if (days === 1) return '昨天'
  if (days < 7) return `${days} 天前`
  if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日`
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`
}

function formatTimeLimit(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return ''
  if (seconds < 60) return `${Math.round(seconds)} 秒`
  return `${Math.round(seconds / 60)} 分钟`
}

function trimNumber(value: number): string {
  if (!Number.isFinite(value)) return '—'
  const rounded = Math.round(value * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

function accuracyOf(stats: TodayPayload['stats']): number | null {
  if (!stats.attempts || stats.attempts <= 0) return null
  return Math.max(0, Math.min(100, Math.round((stats.correct / stats.attempts) * 100)))
}

type QuizSummary = TodayPayload['recentQuizzes'][number]

function quizModeName(mode: QuizSummary['mode']): string {
  return mode === 'smart' ? '智能测验' : '基础测验'
}

type QuizOutcome =
  | { kind: 'score'; text: string }
  | { kind: 'state'; text: string; tone: 'accent' | 'warning' | 'muted' }

function quizOutcome(quiz: QuizSummary): QuizOutcome {
  if (quiz.status !== 'active' && quiz.status !== 'cancelled' && quiz.score !== null && quiz.total !== null && quiz.total > 0) {
    return { kind: 'score', text: `${trimNumber(quiz.score)} / ${trimNumber(quiz.total)}` }
  }
  if (quiz.status === 'active') return { kind: 'state', text: '继续作答', tone: 'accent' }
  if (quiz.status === 'submitted') return { kind: 'state', text: '批改中', tone: 'warning' }
  if (quiz.status === 'cancelled') return { kind: 'state', text: '已取消', tone: 'muted' }
  return { kind: 'state', text: '待查看', tone: 'muted' }
}

export function TodayPage() {
  const { activeSpace, refreshKey, navigate } = useDsl()
  const [today, setToday] = React.useState<TodayPayload | null>(null)
  const [failure, setFailure] = React.useState<{ spaceId: string; message: string } | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [reloadTick, setReloadTick] = React.useState(0)

  React.useEffect(() => {
    let cancelled = false
    const spaceId = activeSpace.id
    setLoading(true)
    setFailure(null)
    api.getToday(spaceId).then(payload => {
      if (cancelled) return
      setToday(payload)
    }).catch((error: unknown) => {
      if (cancelled) return
      setFailure({ spaceId, message: errorMessage(error) })
    }).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => { cancelled = true }
  }, [activeSpace.id, refreshKey, reloadTick])

  const current = today && today.spaceId === activeSpace.id ? today : null
  const failureMessage = failure && failure.spaceId === activeSpace.id ? failure.message : null
  const retry = () => setReloadTick(tick => tick + 1)

  const now = new Date()
  const month = now.getMonth() + 1
  const day = now.getDate()
  const dateLabel = `${month}月${day}日 ${WEEKDAYS[now.getDay()]}`
  const isoToday = `${now.getFullYear()}-${pad2(month)}-${pad2(day)}`
  const greeting = greetingFor(now.getHours())
  const lede = current
    ? (current.headline || '今天，从一小步开始。')
    : failureMessage
      ? '今天的安排暂时没有取到，点一下重试，或者先去题库看看。'
      : '正在整理今天的学习安排…'
  const isEmpty = Boolean(current && current.stats.questions === 0 && current.stats.nodes === 0)
  const state = current ? (failureMessage ? 'partial' : isEmpty ? 'empty' : 'ready') : failureMessage ? 'error' : 'loading'
  const busy = loading || (!current && !failureMessage)

  return (
    <div className="dsl-today" data-state={state} aria-busy={busy ? true : undefined}>
      <style>{css}</style>

      <header className="dsl-today-head">
        <div className="dsl-today-head-main">
          <p className="dsl-today-date">
            <span className="dsl-today-date-dot" aria-hidden="true" />
            <time dateTime={isoToday}>{dateLabel}</time>
          </p>
          <h1 className="dsl-today-title">{greeting}，{activeSpace.name}</h1>
          <p className="dsl-today-lede">{lede}</p>
        </div>
        <div className="dsl-today-head-actions">
          <Button variant="secondary" icon="chat" onClick={() => navigate('chat')}>和导师聊聊</Button>
        </div>
      </header>

      {current ? (
        <TodayContent key={current.spaceId} today={current} failure={failureMessage} onRetry={retry} />
      ) : failureMessage ? (
        <Card className="dsl-today-error" role="group" aria-label="今日学习加载失败">
          <div className="dsl-today-error-head">
            <span className="dsl-today-error-icon" aria-hidden="true"><Icon name="alert" size={20} /></span>
            <div className="dsl-today-error-copy">
              <h2 className="dsl-today-error-title">今天的安排没有取到</h2>
              <p className="dsl-today-error-text" role="alert">{failureMessage}</p>
            </div>
          </div>
          <div className="dsl-today-error-actions">
            <Button variant="primary" icon="refresh" onClick={retry}>重试</Button>
            <Button variant="ghost" icon="bank" onClick={() => navigate('bank')}>先去题库</Button>
            <Button variant="ghost" icon="chat" onClick={() => navigate('chat')}>和导师聊聊</Button>
          </div>
        </Card>
      ) : (
        <TodaySkeleton />
      )}
    </div>
  )
}

function TodayContent({ today, failure, onRetry }: { today: TodayPayload; failure: string | null; onRetry: () => void }) {
  const { activeSpace, settings, navigate } = useDsl()
  const [showAllDue, setShowAllDue] = React.useState(false)

  const stats = today.stats
  const due = today.due
  const weakNodes = today.weakNodes
  const wrongQuestions = today.wrongQuestions
  const recentQuizzes = today.recentQuizzes
  const onboarding = stats.questions === 0 && stats.nodes === 0

  const basicAvailable = Math.max(0, Math.trunc(Number(today.quizBasicAvailable) || 0))
  const smartAvailable = Math.max(0, Math.trunc(Number(today.quizSmartAvailable) || 0))
  const basicQuizBlocked = basicAvailable <= 0
  const planIsQuiz = today.plan.action === 'review' || today.plan.action === 'quiz'
  const prefill = buildTodayReviewPrefill(today, settings, 'basic')
  const smartPrefill = buildTodayReviewPrefill(today, settings, 'smart')
  const basicQuizUnavailable = basicQuizUnavailableCopy(smartAvailable)
  const questionCount = prefill.count
  const timeLimit = formatTimeLimit(settings.defaultTimeLimitSec)
  const openReviewQuiz = () => {
    if (basicQuizBlocked) return
    navigate('quiz', { quizPrefill: prefill })
  }
  const openSmartQuiz = () => navigate('quiz', { quizPrefill: smartPrefill })

  const runPlan = () => {
    switch (today.plan.action) {
      case 'bank': navigate('bank'); break
      case 'graph': navigate('graph'); break
      case 'chat': navigate('chat'); break
      default:
        if (basicQuizBlocked) return
        navigate('quiz', { quizPrefill: prefill })
    }
  }

  const staleNotice = failure ? (
    <InlineNotice
      tone="error"
      icon="alert"
      action={<Button variant="ghost" size="sm" icon="refresh" onClick={onRetry}>重试</Button>}
    >
      刷新失败：{failure}。以下是上一次取到的安排。
    </InlineNotice>
  ) : null

  if (onboarding) {
    return (
      <React.Fragment>
        {staleNotice}
        <TodayOnboarding />
      </React.Fragment>
    )
  }

  const accuracy = accuracyOf(stats)
  const ringValue = stats.avgMastery !== null && Number.isFinite(stats.avgMastery) ? Math.max(0, Math.min(100, stats.avgMastery)) : null
  const dueRows = showAllDue ? due : due.slice(0, DUE_PREVIEW)
  const hiddenDue = Math.max(0, due.length - DUE_PREVIEW)
  const wrongTop = wrongQuestions.slice(0, WRONG_PREVIEW)
  const quizTop = recentQuizzes.slice(0, QUIZ_PREVIEW)
  const hasWrong = wrongQuestions.length > 0
  const rhythm = hasWrong ? '错题优先' : '从到期知识点出发'

  let ctaLabel = '开始今日学习'
  let planMeta = ''
  switch (today.plan.action) {
    case 'review':
      ctaLabel = `开始复习 · ${questionCount} 题`
      planMeta = `${rhythm} · ${timeLimit ? `限时 ${timeLimit}` : '不限时'}`
      break
    case 'quiz':
      ctaLabel = `开始今日学习 · ${questionCount} 题`
      planMeta = `${rhythm} · ${timeLimit ? `限时 ${timeLimit}` : '不限时'}`
      break
    case 'bank':
      ctaLabel = '去题库添加题目'
      planMeta = stats.questions > 0 ? `题库里已有 ${stats.questions} 道题` : '从一道题或一份资料开始'
      break
    case 'graph':
      ctaLabel = '打开知识树'
      planMeta = `已确认 ${stats.nodes} 个知识点`
      break
    case 'chat':
      ctaLabel = '和导师聊聊'
      planMeta = '带着卡住的地方来'
      break
    default:
      break
  }
  if (planIsQuiz && basicQuizBlocked) {
    ctaLabel = '暂无可用的基础测验题'
    planMeta = basicQuizUnavailable
  }

  return (
    <React.Fragment>
      {staleNotice}

      <Card tone="mist" className="dsl-today-hero" role="region" aria-labelledby="dsl-today-plan-title">
        <div className="dsl-today-hero-main">
          <div className="dsl-today-hero-eyebrow">
            <span className="dsl-today-hero-mark" aria-hidden="true"><Icon name="target" size={15} /></span>
            <span>今日主行动</span>
          </div>
          <h2 id="dsl-today-plan-title" className="dsl-today-hero-title">{today.plan.label}</h2>
          <p className="dsl-today-hero-detail">{today.plan.detail}</p>
          <div className="dsl-today-hero-foot">
            <Button variant="primary" size="lg" iconRight="arrowRight" onClick={runPlan} disabled={planIsQuiz && basicQuizBlocked}>
              {ctaLabel}
            </Button>
            {planIsQuiz && basicQuizBlocked && smartAvailable > 0 ? (
              <Button variant="secondary" size="lg" icon="quiz" onClick={openSmartQuiz}>
                改用智能模式 · {smartPrefill.count} 题
              </Button>
            ) : null}
            {planMeta ? <span className="dsl-today-hero-meta">{planMeta}</span> : null}
          </div>
        </div>
        <div className="dsl-today-hero-side">
          <ProgressRing
            value={ringValue}
            size={108}
            stroke={6}
            label={ringValue === null ? '平均掌握度暂无数据' : `平均掌握度 ${Math.round(ringValue)} 分`}
          >
            <span className="dsl-today-ring-num">{ringValue === null ? '—' : Math.round(ringValue)}</span>
          </ProgressRing>
          <span className="dsl-today-ring-label">平均掌握度</span>
          <span className="dsl-today-ring-hint">{ringValue === null ? '尚未形成评估' : '来自已评估的知识点'}</span>
        </div>
      </Card>

      <div className="dsl-today-stats">
        <div className="dsl-today-statwrap">
          <StatTile
            label="待清错题"
            value={stats.wrong}
            hint={stats.wrong > 0 ? '点开错题本，逐道攻克' : '错题本已经清空'}
            tone={stats.wrong > 0 ? 'error' : 'neutral'}
            icon="wrong"
          />
          <Icon name="chevronRight" size={15} className="dsl-today-statbtn-chev" />
          <button
            type="button"
            className="dsl-today-statbtn"
            onClick={() => navigate('wrong')}
            aria-label={`待清错题 ${stats.wrong} 道，打开错题本`}
          />
        </div>

        <div className="dsl-today-statwrap">
          <StatTile
            label="到期知识"
            value={due.length}
            hint={due.length > 0 ? '今天值得回看' : '今天没有到期项'}
            tone={due.length > 0 ? 'warm' : 'neutral'}
            icon="clock"
          />
          <Icon name="chevronRight" size={15} className="dsl-today-statbtn-chev" />
          <button
            type="button"
            className="dsl-today-statbtn"
            onClick={() => navigate('graph')}
            aria-label={`到期知识 ${due.length} 个，打开知识树`}
          />
        </div>

        <StatTile
          label="已掌握"
          value={stats.nodes > 0 ? `${stats.mastered}/${stats.nodes}` : '—'}
          hint={stats.nodes > 0 ? '已掌握 / 知识点数' : '还没有知识点'}
          icon="layers"
        />

        <div className="dsl-today-statwrap">
          <StatTile
            label="总作答"
            value={stats.attempts}
            hint={accuracy !== null ? `正确率 ${accuracy}%` : '作答后显示正确率'}
            icon="report"
          />
          <Icon name="chevronRight" size={15} className="dsl-today-statbtn-chev" />
          <button
            type="button"
            className="dsl-today-statbtn"
            onClick={() => navigate('reports')}
            aria-label={`总作答 ${stats.attempts} 次${accuracy !== null ? `，正确率 ${accuracy}%` : ''}，打开学习报告`}
          />
        </div>
      </div>

      <div className="dsl-today-grid">
        <Card className="dsl-today-panel dsl-today-panel--due">
          <SectionHeader
            icon="clock"
            title="到期复习"
            description={due.length > 0 ? '错题优先，按到期紧迫度排序' : undefined}
          />
          {due.length === 0 ? (
            <PanelBlank
              icon="check"
              title="今天没有到期复习"
              text="记忆还新鲜。想多练一点，可以生成一组小测，或者去推进新的知识点。"
            />
          ) : (
            <div className="dsl-today-list dsl-today-due-list" id="dsl-today-due-list">
              {dueRows.map(item => (
                <button
                  key={item.nodeId}
                  type="button"
                  className="dsl-today-due-row"
                  onClick={() => navigate('graph', { nodeId: item.nodeId })}
                  aria-label={`${item.title}，掌握度 ${Math.round(item.value)} 分，${item.reason}。打开知识点`}
                >
                  <span className="dsl-today-due-body">
                    <span className="dsl-today-due-title" title={item.title}>{item.title}</span>
                    <span className="dsl-today-due-reason">{item.reason}</span>
                  </span>
                  <MasteryBadge value={item.value} band={item.band} />
                  <Icon name="chevronRight" size={15} className="dsl-today-row-chev" />
                </button>
              ))}
              {hiddenDue > 0 ? (
                <button
                  type="button"
                  className="dsl-today-more"
                  aria-expanded={showAllDue}
                  aria-controls="dsl-today-due-list"
                  onClick={() => setShowAllDue(open => !open)}
                >
                  {showAllDue ? '收起' : `展开其余 ${hiddenDue} 个`}
                  <Icon name={showAllDue ? 'chevronUp' : 'chevronDown'} size={14} />
                </button>
              ) : null}
            </div>
          )}
          <div className="dsl-today-panel-foot">
            {basicQuizBlocked ? (
              <React.Fragment>
                <span className="dsl-today-hero-meta">{basicQuizUnavailable}</span>
                {smartAvailable > 0 ? (
                  <Button variant="secondary" icon="quiz" onClick={openSmartQuiz}>
                    改用智能模式 · {smartPrefill.count} 题
                  </Button>
                ) : null}
              </React.Fragment>
            ) : (
              <Button variant="secondary" icon="quiz" iconRight="arrowRight" onClick={openReviewQuiz}>生成复习小测</Button>
            )}
          </div>
        </Card>

        <Card className="dsl-today-panel dsl-today-panel--weak">
          <SectionHeader
            icon="target"
            title="最薄弱知识点"
            description={weakNodes.length > 0 ? '先看掌握度最低的几个' : undefined}
          />
          {weakNodes.length === 0 ? (
            <PanelBlank
              icon="sparkles"
              title="目前没有明显薄弱点"
              text="完成一次小测后，这里会按掌握度列出最需要回看的知识点。"
            />
          ) : (
            <div className="dsl-today-list dsl-today-weak-list">
              {weakNodes.map(item => (
                <button
                  key={item.nodeId}
                  type="button"
                  className="dsl-today-weak-row"
                  onClick={() => navigate('graph', { nodeId: item.nodeId })}
                  aria-label={`${item.title}，掌握度 ${Math.round(item.value)} 分。打开知识点`}
                >
                  <ProgressRing
                    value={item.value}
                    size={38}
                    stroke={3.5}
                    color={BAND_COLOR[item.band] ?? 'var(--dsl-muted)'}
                    label={`掌握度 ${Math.round(item.value)} 分`}
                  />
                  <span className="dsl-today-weak-body">
                    <span className="dsl-today-weak-title" title={item.title}>{item.title}</span>
                    <MasteryBadge band={item.band} />
                  </span>
                  <Icon name="chevronRight" size={15} className="dsl-today-row-chev" />
                </button>
              ))}
            </div>
          )}
          <div className="dsl-today-panel-foot">
            <Button variant="ghost" iconRight="arrowRight" onClick={() => navigate('graph')}>查看知识树</Button>
          </div>
        </Card>

        <Card className="dsl-today-panel dsl-today-panel--wrong">
          <SectionHeader
            icon="flag"
            title="待攻克错题"
            description={wrongTop.length > 0 ? '按错误次数排序，先弄懂一道' : undefined}
            action={
              <Button variant="ghost" size="sm" iconRight="arrowRight" onClick={() => navigate('wrong')}>
                {stats.wrong > 0 ? `全部错题 · ${stats.wrong}` : '错题本'}
              </Button>
            }
          />
          {wrongTop.length === 0 ? (
            <PanelBlank
              icon="check"
              title="错题本已经清空"
              text="做错的题，隔天再回看一次，会记得更牢。"
              action={<Button variant="ghost" size="sm" iconRight="arrowRight" onClick={() => navigate('bank')}>去题库看看</Button>}
            />
          ) : (
            <div className="dsl-today-list dsl-today-wrong-list">
              {wrongTop.map(item => {
                const count = Math.max(0, item.wrong.wrongCount)
                const preview = plainPreview(item.question.content, 104) || '（题干为空）'
                const lastWrong = relativeDay(item.wrong.lastWrongAt)
                const meta = [
                  QUESTION_TYPE_LABEL[item.question.type] ?? '题目',
                  lastWrong ? `上次答错：${lastWrong}` : '',
                ].filter(Boolean).join(' · ')
                return (
                  <button
                    key={item.question.id}
                    type="button"
                    className="dsl-today-wrong-row"
                    onClick={() => navigate('wrong', { questionId: item.question.id })}
                    aria-label={`错 ${count} 次：${plainPreview(item.question.content, 140) || '（题干为空）'}。点击查看题目`}
                  >
                    <span className="dsl-today-wrong-body">
                      <span className="dsl-today-wrong-stem">{preview}</span>
                      <span className="dsl-today-wrong-meta">{meta}</span>
                    </span>
                    <span className="dsl-today-wrong-count" aria-hidden="true">×{count}</span>
                    <Icon name="chevronRight" size={15} className="dsl-today-row-chev" />
                  </button>
                )
              })}
            </div>
          )}
        </Card>

        <Card className="dsl-today-panel dsl-today-panel--quiz">
          <SectionHeader
            icon="quiz"
            title="最近测验"
            description={quizTop.length > 0 ? '接着上次的进度' : undefined}
          />
          {quizTop.length === 0 ? (
            <PanelBlank
              icon="quiz"
              title="还没有测验记录"
              text="用一组小测检验最近的记忆，结果会留在这里。"
              action={<Button variant="ghost" size="sm" iconRight="arrowRight" onClick={() => navigate('quiz')}>开始一次测验</Button>}
            />
          ) : (
            <div className="dsl-today-list dsl-today-quiz-list">
              {quizTop.map(quiz => {
                const outcome = quizOutcome(quiz)
                const modeName = quizModeName(quiz.mode)
                const when = quiz.submittedAt ? relativeDay(quiz.submittedAt) : quiz.status === 'active' ? '尚未交卷' : ''
                const outcomeText = outcome.kind === 'score' ? `得分 ${outcome.text}` : outcome.text
                return (
                  <button
                    key={quiz.id}
                    type="button"
                    className="dsl-today-quiz-row"
                    onClick={() => navigate('quiz', { quizId: quiz.id })}
                    aria-label={`${quiz.title}，${modeName}，${outcomeText}${when ? `，${when}` : ''}。打开测验`}
                  >
                    <span className={`dsl-today-quiz-glyph${quiz.mode === 'smart' ? ' dsl-today-quiz-glyph--smart' : ''}`} aria-hidden="true">
                      <Icon name={quiz.mode === 'smart' ? 'sparkles' : 'quiz'} size={16} />
                    </span>
                    <span className="dsl-today-quiz-body">
                      <span className="dsl-today-quiz-title" title={quiz.title}>{quiz.title}</span>
                      <span className="dsl-today-quiz-meta">{modeName}{when ? ` · ${when}` : ''}</span>
                    </span>
                    {outcome.kind === 'score' ? (
                      <span className="dsl-today-quiz-result">{outcome.text}</span>
                    ) : (
                      <span className={`dsl-today-quiz-state dsl-today-quiz-state--${outcome.tone}`}>{outcome.text}</span>
                    )}
                    <Icon name="chevronRight" size={15} className="dsl-today-row-chev" />
                  </button>
                )
              })}
            </div>
          )}
          <div className="dsl-today-panel-foot">
            <Button variant="ghost" iconRight="arrowRight" onClick={() => navigate('reports')}>查看学习报告</Button>
          </div>
        </Card>
      </div>
    </React.Fragment>
  )
}

function PanelBlank({ icon, title, text, action }: { icon: IconName; title: string; text: string; action?: React.ReactNode }) {
  return (
    <div className="dsl-today-blank">
      <span className="dsl-today-blank-icon" aria-hidden="true"><Icon name={icon} size={17} /></span>
      <div className="dsl-today-blank-copy">
        <p className="dsl-today-blank-title">{title}</p>
        <p className="dsl-today-blank-text">{text}</p>
        {action ? <div className="dsl-today-blank-action">{action}</div> : null}
      </div>
    </div>
  )
}

function TodayOnboarding() {
  const { activeSpace, navigate } = useDsl()
  const steps: Array<{ title: string; text: string }> = [
    { title: '导入资料', text: '笔记、讲义、错题照片，都可以。' },
    { title: '确认知识点', text: '留下真正需要掌握的概念。' },
    { title: '开始第一次复习', text: '作答之后，今日安排会跟着你走。' },
  ]
  return (
    <Card tone="mist" className="dsl-today-onboard-card" role="region" aria-labelledby="dsl-today-onboard-title">
      <div className="dsl-today-onboard-main">
        <div className="dsl-today-hero-eyebrow">
          <span className="dsl-today-hero-mark" aria-hidden="true"><Icon name="graduation" size={15} /></span>
          <span>第一次来到这里</span>
        </div>
        <h2 id="dsl-today-onboard-title" className="dsl-today-onboard-title">从一份资料开始</h2>
        <p className="dsl-today-onboard-text">
          导入笔记、PDF 或一段文字，DS Learn 会帮你整理出题目和知识树。第一次导入后，{activeSpace.name} 的学习安排就会从这里长出来。
        </p>
        <div className="dsl-today-onboard-actions">
          <Button variant="primary" size="lg" icon="upload" iconRight="arrowRight" onClick={() => navigate('import')}>导入学习资料</Button>
          <Button variant="ghost" icon="plus" onClick={() => navigate('bank')}>添加第一道题</Button>
          <Button variant="ghost" icon="chat" onClick={() => navigate('chat')}>和导师聊聊</Button>
        </div>
      </div>
      <ol className="dsl-today-onboard-steps" aria-label="开始的三个步骤">
        {steps.map((step, index) => (
          <li key={step.title} className={`dsl-today-onboard-step${index === 0 ? ' dsl-today-onboard-step--current' : ''}`}>
            <span className="dsl-today-onboard-num">{index + 1}</span>
            <span className="dsl-today-onboard-step-copy">
              <span className="dsl-today-onboard-step-title">{step.title}</span>
              <span className="dsl-today-onboard-step-text">{step.text}</span>
            </span>
          </li>
        ))}
      </ol>
    </Card>
  )
}

function TodaySkeleton() {
  return (
    <div className="dsl-today-skeleton">
      <div className="dsl-today-skel-stack" aria-hidden="true">
        <div className="dsl-today-skel dsl-today-skel--hero" />
        <div className="dsl-today-stats">
          {[0, 1, 2, 3].map(i => <div key={i} className="dsl-today-skel dsl-today-skel--stat" />)}
        </div>
        <div className="dsl-today-grid">
          <div className="dsl-today-skel dsl-today-skel--panel dsl-today-skel--wide" />
          <div className="dsl-today-skel dsl-today-skel--panel dsl-today-skel--narrow" />
          <div className="dsl-today-skel dsl-today-skel--panel dsl-today-skel--wide" />
          <div className="dsl-today-skel dsl-today-skel--panel dsl-today-skel--narrow" />
        </div>
      </div>
      <span className="dsl-sr" role="status">正在加载今日学习…</span>
    </div>
  )
}
