import React from 'react'
import type { MasteryBand, ReportPayload, Settings, Space } from '../../shared/types.ts'
import { api } from '../api.ts'
import { useDsl, type DslAppApi } from '../app.tsx'
import { Icon, type IconName } from '../icons.tsx'
import { Button, Card, IconButton, InlineNotice, MasteryBadge, PageHeader, SectionHeader, StatTile } from '../ui.tsx'
import css from './reports.css'
import { basicQuizUnavailableCopy, buildReportPrefill } from './today-report-state.ts'

const BAND_ORDER: MasteryBand[] = ['none', 'red', 'orange', 'lime', 'green']
const BAND_LABEL: Record<MasteryBand, string> = {
  none: '未测',
  red: '未掌握',
  orange: '入门',
  lime: '熟悉',
  green: '掌握',
}
const RADAR_PREVIEW = 8
const ERROR_TAG_PREVIEW = 6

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

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
}

function clamp100(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, value))
}

function formatTimeLimit(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return ''
  if (seconds < 60) return `${Math.round(seconds)} 秒`
  return `${Math.round(seconds / 60)} 分钟`
}

function formatDateTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return `${date.getMonth() + 1}月${date.getDate()}日 ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

/** 动态宽度统一走 CSS 变量，避免把视觉值散落成内联样式。 */
function cssVar(name: string, value: string): React.CSSProperties {
  return { [name]: value } as React.CSSProperties
}

function parseDayKey(key: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(key)
  if (!match) return null
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  return Number.isNaN(date.getTime()) ? null : date
}

function downloadJson(filename: string, payload: unknown): void {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  try {
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    link.rel = 'noopener'
    link.style.display = 'none'
    document.body.appendChild(link)
    link.click()
    link.remove()
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}

function percentValue(ratio: number, available: boolean): React.ReactNode {
  if (!available) return '—'
  return (
    <span className="dsl-reports-stat-num">
      {Math.round(clamp01(ratio) * 100)}
      <span className="dsl-reports-stat-unit">%</span>
    </span>
  )
}

function normalizeDistribution(list: ReportPayload['masteryDistribution']): Array<{ band: MasteryBand; label: string; count: number }> {
  return BAND_ORDER.map(band => {
    const found = list.find(item => item.band === band)
    return { band, label: BAND_LABEL[band], count: Math.max(0, Math.round(found?.count ?? 0)) }
  })
}

export function ReportsPage() {
  const { activeSpace, refreshKey, navigate, toast } = useDsl()
  const [report, setReport] = React.useState<ReportPayload | null>(null)
  const [failure, setFailure] = React.useState<{ spaceId: string; message: string } | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [reloadTick, setReloadTick] = React.useState(0)
  const [exporting, setExporting] = React.useState(false)

  React.useEffect(() => {
    let cancelled = false
    const spaceId = activeSpace.id
    setLoading(true)
    setFailure(null)
    api.getReport(spaceId).then(payload => {
      if (cancelled) return
      setReport(payload)
    }).catch((error: unknown) => {
      if (cancelled) return
      setFailure({ spaceId, message: errorMessage(error) })
    }).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => { cancelled = true }
  }, [activeSpace.id, refreshKey, reloadTick])

  const current = report && report.spaceId === activeSpace.id ? report : null
  const failureMessage = failure && failure.spaceId === activeSpace.id ? failure.message : null
  const retry = () => setReloadTick(tick => tick + 1)

  const handleExport = async () => {
    if (exporting) return
    const space = activeSpace
    setExporting(true)
    try {
      const payload = await api.exportBackup(space.id)
      if (payload === null || payload === undefined) throw new Error('备份内容为空。')
      const now = new Date()
      const stamp = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`
      const slug = space.name.trim().replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'space'
      downloadJson(`ds-learn-${slug}-${stamp}.json`, payload)
      toast('学习备份已导出。', 'success')
    } catch (error: unknown) {
      toast(`导出失败：${errorMessage(error)}`, 'error')
    } finally {
      setExporting(false)
    }
  }

  const state = current
    ? failureMessage
      ? 'partial'
      : current.totalAttempts === 0
        ? 'empty'
        : 'ready'
    : failureMessage
      ? 'error'
      : 'loading'
  const busy = loading || (!current && !failureMessage)

  return (
    <div className="dsl-reports" data-state={state} aria-busy={busy ? true : undefined}>
      <style>{css}</style>

      <PageHeader
        eyebrow={activeSpace.name}
        title="学习报告"
        description="仅统计当前学习区。所有数字都来自你的作答证据，而不是停留时长。"
        actions={
          <React.Fragment>
            <IconButton icon="refresh" label="刷新学习报告" onClick={retry} loading={loading} />
            <Button variant="secondary" icon="download" loading={exporting} onClick={() => { void handleExport() }}>导出备份</Button>
          </React.Fragment>
        }
      />

      {current ? (
        <ReportsBoard report={current} failure={failureMessage} onRetry={retry} />
      ) : failureMessage ? (
        <Card className="dsl-reports-error" role="group" aria-label="学习报告加载失败">
          <div className="dsl-reports-error-head">
            <span className="dsl-reports-error-icon" aria-hidden="true"><Icon name="alert" size={20} /></span>
            <div className="dsl-reports-error-copy">
              <h2 className="dsl-reports-error-title">学习报告没有取到</h2>
              <p className="dsl-reports-error-text" role="alert">{failureMessage}</p>
            </div>
          </div>
          <div className="dsl-reports-error-actions">
            <Button variant="primary" icon="refresh" onClick={retry}>重试</Button>
            <Button variant="ghost" icon="today" onClick={() => navigate('today')}>回到今日学习</Button>
            <Button variant="ghost" icon="quiz" onClick={() => navigate('quiz')}>先做一组小测</Button>
          </div>
        </Card>
      ) : (
        <ReportsSkeleton />
      )}
    </div>
  )
}

function ReportsBoard({ report, failure, onRetry }: { report: ReportPayload; failure: string | null; onRetry: () => void }) {
  const { activeSpace, settings, navigate } = useDsl()
  const [showTable, setShowTable] = React.useState(false)

  const dist = normalizeDistribution(report.masteryDistribution)
  const distTotal = dist.reduce((sum, item) => sum + item.count, 0)
  const radar = [...report.radar].sort((a, b) => a.value - b.value).slice(0, RADAR_PREVIEW)
  const allErrorTags = [...report.errorTags].sort((a, b) => b.count - a.count)
  const errorTags = allErrorTags.slice(0, ERROR_TAG_PREVIEW)
  const maxTagCount = errorTags.reduce((max, item) => Math.max(max, Math.max(0, item.count)), 0)
  const trend = report.trend
  const trendAttempts = trend.reduce((sum, day) => sum + Math.max(0, day.attempts), 0)
  const trendCorrect = trend.reduce((sum, day) => sum + Math.min(Math.max(0, day.attempts), Math.max(0, day.correct)), 0)
  const trendWrong = Math.max(0, trendAttempts - trendCorrect)
  const hasAttempts = report.totalAttempts > 0
  const retention = typeof report.retention === 'number' && Number.isFinite(report.retention) ? report.retention : null
  const basicQuizBlocked = report.quizBasicAvailable <= 0
  const smartQuizAvailable = Math.max(0, Math.trunc(Number(report.quizSmartAvailable) || 0))
  const basicQuizUnavailable = basicQuizUnavailableCopy(smartQuizAvailable)
  const smartErrorPrefill = buildReportPrefill(settings, settings.defaultQuestionCount, false, smartQuizAvailable, 'smart')
  const next = chooseNextStep({ report, settings, space: activeSpace, navigate })
  const updatedAt = formatDateTime(report.generatedAt)

  return (
    <React.Fragment>
      {failure ? (
        <InlineNotice
          tone="error"
          icon="alert"
          action={<Button variant="ghost" size="sm" icon="refresh" onClick={onRetry}>重试</Button>}
        >
          刷新失败：{failure}。下面仍是上一次生成的报告。
        </InlineNotice>
      ) : null}

      <div className="dsl-reports-stats">
        <StatTile
          label="总体正确率"
          value={percentValue(report.accuracy, hasAttempts)}
          hint={hasAttempts ? `基于 ${report.totalAttempts} 次已批改作答` : '完成测验后开始记录'}
          tone="accent"
          icon="target"
        />
        <StatTile
          label="独立正确率"
          value={report.independentCount > 0 && report.independentAccuracy !== null
            ? percentValue(report.independentAccuracy, true)
            : <span className="dsl-reports-stat-quiet">数据不足</span>}
          hint={report.independentCount > 0 ? `基于 ${report.independentCount} 次无提示作答` : '还没有无提示作答样本'}
          icon="lightbulb"
        />
        <StatTile
          label="延迟保持率"
          value={retention === null ? <span className="dsl-reports-stat-quiet">数据不足</span> : percentValue(retention, true)}
          hint="隔日重做同一题的正确率"
          icon="clock"
        />
        <StatTile
          label="学习天数"
          value={hasAttempts ? (
            <span className="dsl-reports-stat-num">
              {Math.max(0, report.studyDays)}
              <span className="dsl-reports-stat-unit">天</span>
            </span>
          ) : '—'}
          hint={`累计 ${Math.max(0, report.quizCount)} 次测验`}
          icon="today"
        />
      </div>

      <p className="dsl-reports-caption">
        <Icon name="info" size={14} />
        <span>口径：正确率按已批改作答计；独立正确率只看无提示的作答；延迟保持率指间隔 24 小时以上重做同一题的正确率。它们都来自作答证据，与停留时长无关。</span>
      </p>

      <Card className="dsl-reports-panel dsl-reports-trend-card">
        <SectionHeader
          icon="report"
          title="近 14 天作答趋势"
          description={trendAttempts > 0 ? `近 14 天答对 ${trendCorrect} 题，答错 ${trendWrong} 题。` : '近 14 天还没有作答记录。'}
          action={
            <Button
              variant="ghost"
              size="sm"
              icon={showTable ? 'chevronUp' : 'list'}
              aria-expanded={showTable}
              aria-controls="dsl-reports-trend-table"
              onClick={() => setShowTable(open => !open)}
            >
              {showTable ? '收起数据表' : '查看数据表'}
            </Button>
          }
        />
        <div className="dsl-reports-legend">
          <span className="dsl-reports-legend-item"><i className="dsl-reports-legend-dot dsl-reports-legend-dot--ok" aria-hidden="true" />答对</span>
          <span className="dsl-reports-legend-item"><i className="dsl-reports-legend-dot dsl-reports-legend-dot--bad" aria-hidden="true" />答错</span>
          <span className="dsl-reports-legend-item"><i className="dsl-reports-legend-dot dsl-reports-legend-dot--rail" aria-hidden="true" />无作答</span>
        </div>
        <figure className="dsl-reports-chart">
          <TrendChartFrame data={trend} attempts={trendAttempts} correct={trendCorrect} wrong={trendWrong} />
        </figure>
        {trendAttempts === 0 ? (
          <p className="dsl-reports-inline-note">
            <Icon name="info" size={14} />
            <span>这 14 天还没有作答记录。完成一次测验后，这里会按天记下答对与答错。</span>
          </p>
        ) : null}
        {showTable ? (
          <div className="dsl-reports-table-wrap" id="dsl-reports-trend-table">
            <table className="dsl-reports-table" aria-label="近 14 天作答数据">
              <thead>
                <tr>
                  <th scope="col">日期</th>
                  <th scope="col">作答</th>
                  <th scope="col">答对</th>
                  <th scope="col">答错</th>
                  <th scope="col">正确率</th>
                </tr>
              </thead>
              <tbody>
                {trend.map((day, index) => {
                  const date = parseDayKey(day.date)
                  const attempts = Math.max(0, day.attempts)
                  const correct = Math.min(attempts, Math.max(0, day.correct))
                  const wrong = Math.max(0, attempts - correct)
                  return (
                    <tr key={`${day.date}-${index}`}>
                      <th scope="row">{date ? `${date.getMonth() + 1}月${date.getDate()}日` : day.date}</th>
                      <td>{attempts}</td>
                      <td>{correct}</td>
                      <td>{wrong}</td>
                      <td>{attempts > 0 ? `${Math.round(clamp01(day.accuracy) * 100)}%` : '—'}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        ) : null}
      </Card>

      <div className="dsl-reports-grid">
        <Card className="dsl-reports-panel dsl-reports-dist">
          <SectionHeader
            icon="layers"
            title="掌握度分布"
            description={distTotal > 0 ? `已确认的 ${distTotal} 个知识点` : undefined}
          />
          {distTotal === 0 ? (
            <ReportsBlank
              icon="layers"
              title="还没有可统计的知识点"
              text="导入资料并确认知识点后，这里会按未测、未掌握、入门、熟悉、掌握五档显示分布。"
              action={<Button variant="ghost" size="sm" iconRight="arrowRight" onClick={() => navigate('import')}>去导入资料</Button>}
            />
          ) : (
            <React.Fragment>
              <div
                className="dsl-reports-dist-bar"
                role="img"
                aria-label={`掌握度分布：${dist.map(item => `${item.label} ${item.count} 个`).join('，')}`}
              >
                {dist.filter(item => item.count > 0).map(item => (
                  <span
                    key={item.band}
                    className={`dsl-reports-dist-seg dsl-reports-band--${item.band}`}
                    style={cssVar('--dsl-reports-w', `${(item.count / distTotal) * 100}%`)}
                    title={`${item.label} ${item.count} 个`}
                  />
                ))}
              </div>
              <ul className="dsl-reports-dist-legend">
                {dist.map(item => (
                  <li key={item.band} className="dsl-reports-dist-item">
                    <span className={`dsl-reports-band-dot dsl-reports-band--${item.band}`} aria-hidden="true" />
                    <span className="dsl-reports-dist-name">{item.label}</span>
                    <span className="dsl-reports-dist-count">{item.count}<span className="dsl-reports-dist-unit"> 个</span></span>
                    <span className="dsl-reports-dist-pct">{distTotal > 0 ? `${Math.round((item.count / distTotal) * 100)}%` : '—'}</span>
                  </li>
                ))}
              </ul>
              <p className="dsl-reports-panel-note">占比按当前学习区全部已确认知识点计算。</p>
            </React.Fragment>
          )}
        </Card>

        <Card className="dsl-reports-panel dsl-reports-errors">
          <SectionHeader
            icon="flag"
            title="错因分布"
            description={errorTags.length > 0 ? '按出现次数从高到低' : undefined}
          />
          {errorTags.length === 0 ? (
            <ReportsBlank
              icon="flag"
              title="还没有错因记录"
              text={basicQuizBlocked
                ? basicQuizUnavailable
                : '完成一次带错因分析的测验后，这里会出现你的高频错因。'}
              action={basicQuizBlocked ? (
                smartQuizAvailable > 0 ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    iconRight="arrowRight"
                    onClick={() => navigate('quiz', { quizPrefill: smartErrorPrefill })}
                  >
                    改用智能模式 · {smartErrorPrefill.count} 题
                  </Button>
                ) : undefined
              ) : (
                <Button
                  variant="ghost"
                  size="sm"
                  iconRight="arrowRight"
                  onClick={() => navigate('quiz', { quizPrefill: buildReportPrefill(settings, settings.defaultQuestionCount, false, report.quizBasicAvailable) })}
                >
                  开始一次测验
                </Button>
              )}
            />
          ) : (
            <React.Fragment>
              <ul className="dsl-reports-tags">
                {errorTags.map(item => {
                  const count = Math.max(0, Math.round(item.count))
                  const width = maxTagCount > 0 ? Math.max(4, Math.min(100, (count / maxTagCount) * 100)) : 0
                  return (
                    <li key={item.tag} className="dsl-reports-tag-item">
                      <div className="dsl-reports-tag-head">
                        <span className="dsl-reports-tag-name">{item.tag}</span>
                        <span className="dsl-reports-tag-count">{count} 次</span>
                      </div>
                      <span className="dsl-reports-tag-track" aria-hidden="true">
                        <span className="dsl-reports-tag-fill" style={cssVar('--dsl-reports-w', `${width}%`)} />
                      </span>
                    </li>
                  )
                })}
              </ul>
              {allErrorTags.length > errorTags.length ? (
                <p className="dsl-reports-panel-note">另有 {allErrorTags.length - errorTags.length} 类错因未显示。</p>
              ) : null}
            </React.Fragment>
          )}
        </Card>
      </div>

        <Card className="dsl-reports-panel dsl-reports-weak">
          <SectionHeader
            icon="target"
            title="掌握度最需关注"
            description={radar.length > 0
              ? `按掌握度从低到高，最多显示 8 个${report.strongest ? ` · 最稳「${report.strongest.title}」${Math.round(clamp100(report.strongest.value))} 分` : ''}`
              : undefined}
          />
          {radar.length === 0 ? (
            <ReportsBlank
              icon="target"
              title="还没有带掌握度的知识点"
              text="完成一次关联知识点的测验或练习后，这里会按掌握度从低到高列出最值得回看的内容。"
              action={<Button variant="ghost" size="sm" iconRight="arrowRight" onClick={() => navigate('graph')}>打开知识树</Button>}
            />
          ) : (
            <div className="dsl-reports-weak-list">
              {radar.map((node, index) => {
                const value = Math.round(clamp100(node.value))
                return (
                  <button
                    key={node.nodeId}
                    type="button"
                    className="dsl-reports-weak-row"
                    onClick={() => navigate('graph', { nodeId: node.nodeId })}
                    aria-label={`${node.title}，掌握度 ${value} 分。打开知识点`}
                  >
                    <span className="dsl-reports-weak-index" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
                    <span className="dsl-reports-weak-body">
                      <span className="dsl-reports-weak-head">
                        <span className="dsl-reports-weak-title" title={node.title}>{node.title}</span>
                        <MasteryBadge value={node.value} band={node.band} />
                      </span>
                      <span
                        className="dsl-reports-weak-track"
                        role="progressbar"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={value}
                        aria-label={`${node.title} 掌握度`}
                      >
                        <span
                          className={`dsl-reports-weak-fill dsl-reports-band--${node.band}`}
                          style={cssVar('--dsl-reports-w', `${clamp100(node.value)}%`)}
                        />
                      </span>
                    </span>
                    <Icon name="chevronRight" size={15} className="dsl-reports-row-chev" />
                  </button>
                )
              })}
            </div>
          )}
        </Card>

        <Card className="dsl-reports-next">
          <div className="dsl-reports-next-main">
          <div className="dsl-reports-next-kicker">
            <span className="dsl-reports-next-icon" aria-hidden="true"><Icon name="lightbulb" size={16} /></span>
            <span>下一步</span>
          </div>
          <h2 className="dsl-reports-next-title">{next.title}</h2>
          <p className="dsl-reports-next-text">{next.text}</p>
          {next.note ? <p className="dsl-reports-next-text">{next.note}</p> : null}
          </div>
          <div className="dsl-reports-next-foot">
            <Button variant="primary" icon={next.icon} iconRight="arrowRight" onClick={next.run} disabled={next.disabled}>{next.cta}</Button>
            {next.smart ? (
              <Button variant="secondary" icon="sparkles" onClick={next.smart.run}>{next.smart.label}</Button>
            ) : null}
            {!next.disabled && next.meta ? <span className="dsl-reports-next-meta">{next.meta}</span> : null}
          </div>
        </Card>

      <p className="dsl-reports-foot">
        数据更新于 {updatedAt || '刚刚'} · 共 {Math.max(0, report.totalAttempts)} 次已批改作答 · 每次打开或点击右上角刷新都会重新汇总。
      </p>
    </React.Fragment>
  )
}

function ReportsBlank({ icon, title, text, action }: { icon: IconName; title: string; text: string; action?: React.ReactNode }) {
  return (
    <div className="dsl-reports-blank">
      <span className="dsl-reports-blank-icon" aria-hidden="true"><Icon name={icon} size={17} /></span>
      <div className="dsl-reports-blank-copy">
        <p className="dsl-reports-blank-title">{title}</p>
        <p className="dsl-reports-blank-text">{text}</p>
        {action ? <div className="dsl-reports-blank-action">{action}</div> : null}
      </div>
    </div>
  )
}

type NextStep = {
  title: string
  text: string
  cta: string
  icon: IconName
  meta?: string
  disabled?: boolean
  note?: string
  smart?: { label: string; run: () => void }
  run: () => void
}

/**
 * 只给一条主要建议：先保证证据够用，再看最薄弱的知识点，然后看错因，最后才是常规巩固。
 */
function chooseNextStep({ report, settings, space, navigate }: {
  report: ReportPayload
  settings: Settings
  space: Space
  navigate: DslAppApi['navigate']
}): NextStep {
  const attempts = Math.max(0, report.totalAttempts)
  const radarSorted = [...report.radar].sort((a, b) => a.value - b.value)
  const weakest = radarSorted[0]
  const errorTotal = report.errorTags.reduce((sum, item) => sum + Math.max(0, item.count), 0)
  const topTag = [...report.errorTags].sort((a, b) => b.count - a.count)[0]
  const limit = formatTimeLimit(settings.defaultTimeLimitSec)
  const timeMeta = (count: number) => `${count} 题 · ${limit ? `限时 ${limit}` : '不限时'}`
  const basicAvailable = Math.max(0, Math.trunc(Number(report.quizBasicAvailable) || 0))
  const smartAvailable = Math.max(0, Math.trunc(Number(report.quizSmartAvailable) || 0))
  const basicBlocked = basicAvailable <= 0
  const basicNote = basicBlocked ? basicQuizUnavailableCopy(smartAvailable) : undefined
  const smartStep = (desiredCount: number, wrongFirst: boolean): NextStep['smart'] => {
    if (!basicBlocked || smartAvailable <= 0) return undefined
    const prefill = buildReportPrefill(settings, desiredCount, wrongFirst, smartAvailable, 'smart')
    return {
      label: `改用智能模式 · ${prefill.count} 题`,
      run: () => navigate('quiz', { quizPrefill: prefill }),
    }
  }

  if (attempts < 3) {
    const desired = Math.max(1, settings.defaultQuestionCount)
    const prefill = buildReportPrefill(settings, desired, false, basicAvailable)
    return {
      title: '先完成一次测验',
      text: attempts === 0
        ? '还没有足够的作答证据。用一组小测试试手，交卷后这里会出现掌握度分布、最需要回看的点和错因。'
        : '再完成一两次测验，报告会更可靠。现在只有几段作答，还不足以判断哪里稳、哪里需要回看。',
      cta: '开始一次测验',
      icon: 'quiz',
      meta: basicBlocked ? undefined : timeMeta(prefill.count),
      disabled: basicBlocked,
      note: basicNote,
      smart: smartStep(desired, false),
      run: () => { if (!basicBlocked) navigate('quiz', { quizPrefill: prefill }) },
    }
  }

  const lowMastery = weakest && (weakest.band === 'red' || weakest.band === 'orange' || weakest.value < 60)
  if (lowMastery && weakest) {
    const score = Math.round(clamp100(weakest.value))
    return {
      title: '去补最薄弱的一个点',
      text: `「${weakest.title}」目前掌握度 ${score} 分，是现在最该回看的知识点。先回到知识树读一遍它的概念与例子，再合上资料，用自己的话复述一次。`,
      cta: '去补这个知识点',
      icon: 'graph',
      meta: `当前最薄弱 · ${score} 分`,
      run: () => navigate('graph', { nodeId: weakest.nodeId }),
    }
  }

  if (errorTotal >= 3 || (attempts >= 3 && report.accuracy < 0.7)) {
    const desired = Math.max(1, errorTotal || settings.defaultQuestionCount)
    const prefill = buildReportPrefill(settings, desired, true, basicAvailable)
    return {
      title: '做一组错题小测',
      text: topTag
        ? `最近的作答里，「${topTag.tag}」出现了 ${Math.max(0, topTag.count)} 次。用一组错题优先的小测，把它们逐个找出来。`
        : '最近的作答里还有几个没弄透的地方。用一组错题优先的小测，把它们找出来。',
      cta: '开始错题小测',
      icon: 'quiz',
      meta: basicBlocked ? undefined : timeMeta(prefill.count),
      disabled: basicBlocked,
      note: basicNote,
      smart: smartStep(desired, true),
      run: () => { if (!basicBlocked) navigate('quiz', { quizPrefill: prefill }) },
    }
  }

  const desired = Math.max(1, settings.defaultQuestionCount)
  const wrongFirst = report.errorTags.length > 0
  const prefill = buildReportPrefill(settings, desired, wrongFirst, basicAvailable)
  const strongest = report.strongest
  return {
    title: '把稳的地方再走深一步',
    text: strongest
      ? `「${strongest.title}」已经有 ${Math.round(clamp100(strongest.value))} 分的掌握度。换一组题或一个新的问法，把“会用”变成“讲得清”。`
      : '目前的作答状态不错。换一组题或一个新的问法，把“会用”变成“讲得清”。',
    cta: '再做一组练习',
    icon: 'quiz',
    meta: basicBlocked ? undefined : timeMeta(prefill.count),
    disabled: basicBlocked,
    note: basicNote,
    smart: smartStep(desired, wrongFirst),
    run: () => { if (!basicBlocked) navigate('quiz', { quizPrefill: prefill }) },
  }
}

/** 用真实像素宽度绘制，保证窄屏时坐标轴文字也不会跟着缩成 5px。 */
function useMeasuredWidth() {
  const ref = React.useRef<HTMLDivElement | null>(null)
  const [width, setWidth] = React.useState(0)
  React.useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = () => {
      const next = Math.round(el.getBoundingClientRect().width)
      setWidth(prev => (prev === next ? prev : next))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  return [ref, width] as const
}

function TrendChartFrame({ data, attempts, correct, wrong }: {
  data: ReportPayload['trend']
  attempts: number
  correct: number
  wrong: number
}) {
  const [ref, width] = useMeasuredWidth()
  return (
    <div ref={ref} className="dsl-reports-chart-frame">
      {width > 0 ? <TrendChart data={data} width={width} attempts={attempts} correct={correct} wrong={wrong} /> : null}
    </div>
  )
}

function bottomRoundedBarPath(x: number, y: number, w: number, h: number, r: number): string {
  const radius = Math.max(0, Math.min(r, w / 2, h))
  return [
    `M ${x} ${y}`,
    `L ${x + w} ${y}`,
    `L ${x + w} ${y + h - radius}`,
    `Q ${x + w} ${y + h} ${x + w - radius} ${y + h}`,
    `L ${x + radius} ${y + h}`,
    `Q ${x} ${y + h} ${x} ${y + h - radius}`,
    'Z',
  ].join(' ')
}

function TrendChart({ data, width, attempts, correct, wrong }: {
  data: ReportPayload['trend']
  width: number
  attempts: number
  correct: number
  wrong: number
}) {
  const height = width < 460 ? 208 : 236
  const maxAttempts = data.reduce((max, day) => Math.max(max, Math.max(0, day.attempts)), 0)
  const tickMax = maxAttempts <= 0 ? 2 : Math.max(2, Math.ceil(maxAttempts / 2) * 2)
  const left = tickMax >= 100 ? 40 : 34
  const right = 6
  const top = 14
  const bottom = 26
  const plotW = Math.max(10, width - left - right)
  const plotH = height - top - bottom
  const baseline = top + plotH
  const n = Math.max(1, data.length)
  const colW = plotW / n
  const barW = Math.max(4, Math.min(24, colW * 0.52))
  const labelStep = n > 7 ? Math.ceil(n / 7) : 1
  const labelIndexes = new Set<number>()
  for (let i = n - 1; i >= 0 && labelIndexes.size < 7; i -= labelStep) labelIndexes.add(i)
  const fontSize = width < 460 ? 10 : 11
  const ticks = [tickMax, tickMax / 2, 0]
  const emptyDays = data.filter(day => !(day.attempts > 0)).length
  const chartLabel = `近 14 天作答趋势：共作答 ${attempts} 次，答对 ${correct} 次，答错 ${wrong} 次，${emptyDays} 天没有作答。详细数据可展开数据表查看。`

  return (
    <svg
      className="dsl-reports-trend-svg"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={chartLabel}
    >
      <title>{chartLabel}</title>
      {ticks.map(tick => {
        const y = top + plotH - (tick / tickMax) * plotH
        return (
          <g key={`tick-${tick}`}>
            <line
              className={tick === 0 ? 'dsl-reports-trend-axis' : 'dsl-reports-trend-grid'}
              x1={left}
              x2={width - right}
              y1={y}
              y2={y}
            />
            <text className="dsl-reports-trend-tick" x={left - 8} y={y + 3.5} textAnchor="end" fontSize={fontSize}>{tick}</text>
          </g>
        )
      })}
      {data.map((day, index) => {
        const cx = left + index * colW + colW / 2
        const x = cx - barW / 2
        const dayAttempts = Math.max(0, day.attempts)
        const dayCorrect = Math.min(dayAttempts, Math.max(0, day.correct))
        const dayWrong = Math.max(0, dayAttempts - dayCorrect)
        const date = parseDayKey(day.date)
        const dateText = date ? `${date.getMonth() + 1}月${date.getDate()}日` : day.date
        const tooltip = dayAttempts > 0
          ? `${dateText} · 答对 ${dayCorrect} / 答错 ${dayWrong}`
          : `${dateText} · 无作答`
        const totalH = (dayAttempts / tickMax) * plotH
        const barH = dayAttempts > 0 ? Math.max(2, totalH) : 0
        const barTop = baseline - barH
        const radius = Math.min(5, barW / 2)
        const hasWrong = dayWrong > 0
        // 底座画整根柱（有错题时用 error 色、上下都圆角），再把答对的一段从底部叠上去；
        // 这样无论三个分段里哪一段为 0，柱子的上下外轮廓都保持圆角。
        const correctH = dayCorrect > 0
          ? (hasWrong ? Math.min(barH, Math.max(1, (dayCorrect / tickMax) * plotH)) : barH)
          : 0
        return (
          <g key={`${day.date}-${index}`}>
            <title>{tooltip}</title>
            {dayAttempts === 0 ? (
              <rect
                className="dsl-reports-trend-rail"
                x={x}
                y={top}
                width={barW}
                height={plotH}
                rx={Math.min(6, barW / 2)}
              />
            ) : (
              <React.Fragment>
                <rect
                  className={`dsl-reports-trend-bar dsl-reports-trend-bar--${hasWrong ? 'bad' : 'ok'}`}
                  x={x}
                  y={barTop}
                  width={barW}
                  height={barH}
                  rx={Math.min(radius, barH)}
                />
                {hasWrong && dayCorrect > 0 && correctH > 0 ? (
                  <path
                    className="dsl-reports-trend-bar dsl-reports-trend-bar--ok"
                    d={bottomRoundedBarPath(x, baseline - correctH, barW, correctH, Math.min(radius, correctH))}
                  />
                ) : null}
              </React.Fragment>
            )}
            {labelIndexes.has(index) ? (
              <text className="dsl-reports-trend-xlabel" x={cx} y={height - 7} textAnchor="middle" fontSize={fontSize}>
                {date ? `${date.getMonth() + 1}/${date.getDate()}` : day.date.slice(5)}
              </text>
            ) : null}
          </g>
        )
      })}
    </svg>
  )
}

function ReportsSkeleton() {
  return (
    <div className="dsl-reports-skeleton">
      <div className="dsl-reports-skel-stack" aria-hidden="true">
        <div className="dsl-reports-stats">
          {[0, 1, 2, 3].map(i => <div key={i} className="dsl-reports-skel dsl-reports-skel--stat" />)}
        </div>
        <div className="dsl-reports-skel dsl-reports-skel--trend" />
        <div className="dsl-reports-grid">
          <div className="dsl-reports-skel dsl-reports-skel--dist" />
          <div className="dsl-reports-skel dsl-reports-skel--errors" />
        </div>
        <div className="dsl-reports-skel dsl-reports-skel--weak" />
        <div className="dsl-reports-skel dsl-reports-skel--next" />
      </div>
      <span className="dsl-sr" role="status">正在加载学习报告…</span>
    </div>
  )
}
