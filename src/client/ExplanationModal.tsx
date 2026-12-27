import React from 'react'
import type {
  ExplanationDoc, ExplanationFormula, ExplanationKnowledgePoint, ExplanationResult, ExplanationStep,
  ExplanationTarget, ExplanationAnswerCheck, QuestionType,
} from '../shared/types.ts'
import { api } from './api.ts'
import { MathText } from './math.tsx'
import { Badge, Button, InlineNotice, Modal } from './ui.tsx'
import css from './explanation.css'

// EXPLANATION_HELPERS_START
type ExplanationErrorCategory = 'budget' | 'unavailable' | 'timeout' | 'truncated' | 'format' | 'failed'

interface ExplanationErrorInfo {
  category: ExplanationErrorCategory
  title: string
  message: string
}

interface ExplanationTopWarning {
  tone: 'error' | 'warn'
  text: string
}

export function explanationTargetKey(target: ExplanationTarget): string {
  if (target.kind === 'import_question') return `${target.kind}:${target.batchId}:${target.key}`
  return `${target.kind}:${target.id}`
}

function explanationTypeLabel(type?: string | null): string {
  switch (type) {
    case 'single': return '单选题'
    case 'multiple': return '多选题'
    case 'true_false': return '判断题'
    case 'fill': return '填空题'
    case 'numeric': return '数值题'
    case 'short': return '简答题'
    case 'calculation': return '计算题'
    case 'essay': return '论述题'
    default: return '未标注题型'
  }
}

function explanationErrorField(error: unknown, key: string): unknown {
  if (!error || typeof error !== 'object') return undefined
  const record = error as Record<string, unknown>
  if (record[key] !== undefined) return record[key]
  const nested = record.rpcError
  if (nested && typeof nested === 'object') return (nested as Record<string, unknown>)[key]
  return undefined
}

function classifyExplanationError(error: unknown): ExplanationErrorInfo {
  const code = typeof explanationErrorField(error, 'code') === 'string'
    ? String(explanationErrorField(error, 'code')).toUpperCase()
    : ''
  const rawMessage = typeof explanationErrorField(error, 'message') === 'string'
    ? String(explanationErrorField(error, 'message')).trim()
    : (typeof error === 'string' ? error.trim() : '')
  const haystack = `${code} ${rawMessage}`.toLowerCase()
  const make = (category: ExplanationErrorCategory, title: string, fallback: string): ExplanationErrorInfo => ({
    category, title, message: rawMessage || fallback,
  })
  if (/BUDGET|QUOTA|LIMIT|DISABLED/.test(code) || /额度|预算|上限|已关闭|quota|budget/.test(haystack)) {
    return make('budget', 'AI 预算受限', '今日 AI 预算/额度不足或后台 AI 已关闭，请调整额度或稍后重试。')
  }
  if (/TIMEOUT|TIME_OUT/.test(code) || /超时|timed? ?out|timeout/.test(haystack)) {
    return make('timeout', 'AI 请求超时', 'AI 响应超时，请稍后重试。')
  }
  if (/TRUNC|OUTPUT_TRUNCATED/.test(code) || /截断|max[-_ ]?tokens|truncat/.test(haystack)) {
    return make('truncated', '详细解析被截断', 'AI 输出被截断，无法得到完整解析，请重试。')
  }
  if (/FORMAT|SCHEMA|JSON|INVALID|BAD_/.test(code)
    || /格式|json|结构|无法解析|解析失败|结果为空|没有返回可用|必须是|不能为空|不能超过|不能重复|无效|需要\s*\d/.test(haystack)) {
    return make('format', '详细解析格式无法解析', 'AI 返回的内容不符合详细解析格式，请重试。')
  }
  if (/UNAVAILABLE|NO_MODEL|NO_PROVIDER/.test(code) || /不可用|没有可用|未配置|没有配置|模型服务/.test(haystack)) {
    return make('unavailable', 'AI 当前不可用', '当前没有可用的 AI 模型服务，请稍后重试。')
  }
  return make('failed', '生成详细解析失败', '请稍后重试。')
}

function explanationAnswerWarnings(doc: Pick<ExplanationDoc, 'answerCheck' | 'solvable' | 'limitation'>): ExplanationTopWarning[] {
  const warnings: ExplanationTopWarning[] = []
  const check: Partial<ExplanationAnswerCheck> | undefined = doc.answerCheck && typeof doc.answerCheck === 'object'
    ? doc.answerCheck
    : undefined
  const status = check?.status
  const note = typeof check?.note === 'string' ? check.note.trim() : ''
  const withNote = (text: string) => note ? `${text} ${note}` : text
  if (status === 'contradicts') {
    warnings.push({
      tone: 'error',
      text: withNote('独立推导与参考答案不一致，参考答案可能有问题，未改写标准答案。'),
    })
  } else if (status === 'reference_incomplete') {
    warnings.push({ tone: 'warn', text: withNote('参考答案不完整，无法完整核对；以下给出独立推导，未改写标准答案。') })
  } else if (status === 'not_comparable') {
    warnings.push({ tone: 'warn', text: withNote('独立推导与参考答案无法直接比较，请人工核对；未改写标准答案。') })
  }
  if (doc.solvable === false) {
    warnings.push({ tone: 'warn', text: '当前条件不足以确定唯一答案；以下仅展示可确认的推导与限制，请人工核对。' })
  }
  const limitation = typeof doc.limitation === 'string' ? doc.limitation.trim() : ''
  if (limitation) warnings.push({ tone: 'warn', text: `解析限制：${limitation}` })
  return warnings
}

function explanationStepNumber(index: unknown, fallback: number): number {
  const value = typeof index === 'number' ? index : Number(index)
  return Number.isFinite(value) && value >= 1 ? Math.trunc(value) : fallback
}

function explanationNeedsGeneration(result: Pick<ExplanationResult, 'state'>): boolean {
  return result.state === 'missing'
}
// EXPLANATION_HELPERS_END

function explanationText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

function explanationList<T>(value: unknown): T[] {
  return Array.isArray(value) ? value as T[] : []
}

function explanationTextList(value: unknown): string[] {
  return explanationList<unknown>(value).map(explanationText).filter(Boolean)
}

function ExplanationMathList({ items }: { items: unknown }) {
  const math = explanationTextList(items)
  if (math.length === 0) return null
  return (
    <div className="dsl-explain-math-list">
      {math.map((value, index) => (
        <MathText key={`${index}-${value.slice(0, 24)}`} text={value} className="dsl-explain-math-item" />
      ))}
    </div>
  )
}

function ExplanationField({ label, children, className }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={className ? `dsl-explain-field ${className}` : 'dsl-explain-field'}>
      <div className="dsl-explain-field-label">{label}</div>
      {children}
    </div>
  )
}

function ExplanationDocView({ doc }: { doc: ExplanationDoc }) {
  const warnings = explanationAnswerWarnings(doc)
  const goal = explanationText(doc.goal)
  const given = explanationTextList(doc.given)
  const formulas = explanationList<ExplanationFormula>(doc.formulas)
  const steps = explanationList<ExplanationStep>(doc.steps)
  const verification = explanationList<{ method?: unknown; text?: unknown; math?: unknown }>(doc.verification)
  const commonMistakes = explanationList<{ mistake?: unknown; why?: unknown; fix?: unknown }>(doc.commonMistakes)
  const finalAnswer = doc.finalAnswer && typeof doc.finalAnswer === 'object' ? doc.finalAnswer : null
  const finalText = explanationText(finalAnswer?.text)
  const finalMath = explanationTextList(finalAnswer?.math)
  const finalChoice = Array.isArray(finalAnswer?.choice)
    ? finalAnswer.choice.map(explanationText).filter(Boolean).join('、')
    : explanationText(finalAnswer?.choice)
  const knowledgePoints = explanationList<ExplanationKnowledgePoint>(doc.knowledgePoints)
  const hasFinalAnswer = Boolean(finalText || finalMath.length > 0 || finalChoice)

  return (
    <div className="dsl-explain-doc">
      {warnings.length > 0 ? (
        <div className="dsl-explain-alerts" role="alert">
          {warnings.map((warning, index) => (
            <InlineNotice key={`${index}-${warning.text}`} tone={warning.tone} icon="alert">
              <MathText text={warning.text} className="dsl-explain-prose" />
            </InlineNotice>
          ))}
        </div>
      ) : null}

      {goal ? (
        <section className="dsl-explain-section">
          <h3 className="dsl-explain-heading">要做什么</h3>
          <MathText text={goal} className="dsl-explain-prose" />
        </section>
      ) : null}

      {given.length > 0 ? (
        <section className="dsl-explain-section">
          <h3 className="dsl-explain-heading">已知条件</h3>
          <ul className="dsl-explain-list">
            {given.map((item, index) => (
              <li key={`${index}-${item.slice(0, 24)}`}><MathText text={item} className="dsl-explain-prose" /></li>
            ))}
          </ul>
        </section>
      ) : null}

      {formulas.length > 0 ? (
        <section className="dsl-explain-section">
          <h3 className="dsl-explain-heading">公式卡片</h3>
          <div className="dsl-explain-formula-grid">
            {formulas.map((formula, index) => {
              const name = explanationText(formula?.name)
              const statement = explanationText(formula?.statement)
              const when = explanationText(formula?.when)
              if (!name && !statement && !when) return null
              return (
                <article key={explanationText(formula?.id) || `${index}-${name.slice(0, 20)}`} className="dsl-explain-formula">
                  {name ? <div className="dsl-explain-formula-name"><MathText text={name} /></div> : null}
                  {statement ? (
                    <ExplanationField label="公式">
                      <MathText text={statement} className="dsl-explain-prose" />
                    </ExplanationField>
                  ) : null}
                  {when ? (
                    <ExplanationField label="适用条件">
                      <MathText text={when} className="dsl-explain-prose" />
                    </ExplanationField>
                  ) : null}
                </article>
              )
            })}
          </div>
        </section>
      ) : null}

      {steps.length > 0 ? (
        <section className="dsl-explain-section">
          <h3 className="dsl-explain-heading">推导步骤</h3>
          <ol className="dsl-explain-steps">
            {steps.map((step, index) => {
              const number = explanationStepNumber(step?.index, index + 1)
              const title = explanationText(step?.title)
              const what = explanationText(step?.what)
              const why = explanationText(step?.why)
              const result = explanationText(step?.result)
              const check = explanationText(step?.check)
              const math = explanationTextList(step?.math)
              return (
                <li key={`${index}-${number}-${title.slice(0, 20)}`} className="dsl-explain-step">
                  <div className="dsl-explain-step-head">
                    <span className="dsl-explain-step-index">第 {number} 步</span>
                    {title ? <h4 className="dsl-explain-step-title"><MathText text={title} /></h4> : null}
                  </div>
                  {what ? (
                    <ExplanationField label="做什么">
                      <MathText text={what} className="dsl-explain-prose" />
                    </ExplanationField>
                  ) : null}
                  {why ? (
                    <ExplanationField label="为什么" className="dsl-explain-why">
                      <MathText text={why} className="dsl-explain-prose" />
                    </ExplanationField>
                  ) : null}
                  {math.length > 0 ? (
                    <ExplanationField label="公式推导">
                      <ExplanationMathList items={math} />
                    </ExplanationField>
                  ) : null}
                  {result ? (
                    <ExplanationField label="本步结果">
                      <MathText text={result} className="dsl-explain-prose" />
                    </ExplanationField>
                  ) : null}
                  {check ? (
                    <ExplanationField label="检查" className="dsl-explain-check">
                      <MathText text={check} className="dsl-explain-prose" />
                    </ExplanationField>
                  ) : null}
                </li>
              )
            })}
          </ol>
        </section>
      ) : null}

      {hasFinalAnswer ? (
        <section className="dsl-explain-section">
          <h3 className="dsl-explain-heading">最终答案</h3>
          <div className="dsl-explain-final">
            {finalText ? <MathText text={finalText} className="dsl-explain-prose" /> : null}
            <ExplanationMathList items={finalMath} />
            {finalChoice ? (
              <div className="dsl-explain-choice">选项：<MathText text={finalChoice} /></div>
            ) : null}
          </div>
        </section>
      ) : null}

      {verification.length > 0 ? (
        <section className="dsl-explain-section">
          <h3 className="dsl-explain-heading">验算</h3>
          <div className="dsl-explain-card-list">
            {verification.map((item, index) => {
              const method = explanationText(item?.method)
              const text = explanationText(item?.text)
              if (!method && !text) return null
              return (
                <article key={`${index}-${method.slice(0, 20)}`} className="dsl-explain-card">
                  {method ? <h4 className="dsl-explain-card-title"><MathText text={method} /></h4> : null}
                  {text ? <MathText text={text} className="dsl-explain-prose" /> : null}
                  <ExplanationMathList items={item?.math} />
                </article>
              )
            })}
          </div>
        </section>
      ) : null}

      {commonMistakes.length > 0 ? (
        <section className="dsl-explain-section">
          <h3 className="dsl-explain-heading">常见错误</h3>
          <div className="dsl-explain-card-list">
            {commonMistakes.map((item, index) => {
              const mistake = explanationText(item?.mistake)
              const why = explanationText(item?.why)
              const fix = explanationText(item?.fix)
              if (!mistake && !why && !fix) return null
              return (
                <article key={`${index}-${mistake.slice(0, 20)}`} className="dsl-explain-card dsl-explain-mistake">
                  {mistake ? (
                    <ExplanationField label="容易错在">
                      <MathText text={mistake} className="dsl-explain-prose" />
                    </ExplanationField>
                  ) : null}
                  {why ? (
                    <ExplanationField label="原因">
                      <MathText text={why} className="dsl-explain-prose" />
                    </ExplanationField>
                  ) : null}
                  {fix ? (
                    <ExplanationField label="怎么避免">
                      <MathText text={fix} className="dsl-explain-prose" />
                    </ExplanationField>
                  ) : null}
                </article>
              )
            })}
          </div>
        </section>
      ) : null}

      {knowledgePoints.length > 0 ? (
        <section className="dsl-explain-section">
          <h3 className="dsl-explain-heading">涉及知识点</h3>
          <div className="dsl-explain-kps">
            {knowledgePoints.map((point, index) => {
              const title = explanationText(point?.title)
              if (!title) return null
              const kindLabel = explanationText(point?.kind) || '知识点'
              const summary = explanationText(point?.summary)
              return (
                <span key={`${explanationText(point?.key) || index}-${title.slice(0, 20)}`} className="dsl-explain-kp" title={summary || undefined}>
                  <Badge tone="neutral">{kindLabel}</Badge>
                  <span className="dsl-explain-kp-title"><MathText text={title} /></span>
                </span>
              )
            })}
          </div>
        </section>
      ) : null}
    </div>
  )
}

export interface ExplanationModalProps {
  spaceId: string
  target: ExplanationTarget
  onClose: () => void
  subject?: string
  questionType?: QuestionType
  onGenerated?: (result: ExplanationResult) => void
}

interface ExplanationRequestError {
  info: ExplanationErrorInfo
  retryMode: 'reload' | 'regenerate'
}

export function ExplanationModal({ spaceId, target, onClose, subject, questionType, onGenerated }: ExplanationModalProps) {
  const targetKey = explanationTargetKey(target)
  const [result, setResult] = React.useState<ExplanationResult | null>(null)
  const [doc, setDoc] = React.useState<ExplanationDoc | null>(null)
  const [busy, setBusy] = React.useState(true)
  const [error, setError] = React.useState<ExplanationRequestError | null>(null)
  const [confirmRegenerate, setConfirmRegenerate] = React.useState(false)
  const confirmButtonId = React.useId()
  const regenerateButtonId = React.useId()
  const mountedRef = React.useRef(false)
  const spaceIdRef = React.useRef(spaceId)
  spaceIdRef.current = spaceId
  const requestSeqRef = React.useRef(0)
  const busyRef = React.useRef(false)
  const startedKeyRef = React.useRef<string | null>(null)
  const confirmWasOpenRef = React.useRef(false)
  const onGeneratedRef = React.useRef(onGenerated)
  onGeneratedRef.current = onGenerated
  const openerRef = React.useRef<HTMLElement | null>(
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  )

  React.useEffect(() => () => {
    const opener = openerRef.current
    if (opener && opener.isConnected) {
      try { opener.focus({ preventScroll: true }) } catch { /* ignore detached/inert triggers */ }
    }
  }, [])

  const isCurrentRequest = (seq: number, requestSpaceId: string) => (
    seq === requestSeqRef.current && spaceIdRef.current === requestSpaceId
  )
  const isCurrent = (seq: number, requestSpaceId: string) => (
    mountedRef.current && isCurrentRequest(seq, requestSpaceId)
  )
  const notifyGenerated = (generated: ExplanationResult) => {
    // A generation that finishes after the modal is closed still consumed AI
    // and may have updated knowledge/evidence. Notify the owner page, but let
    // the owner guard against having navigated away or switched spaces; this
    // component never touches its own state after unmount.
    try { onGeneratedRef.current?.(generated) } catch { /* parent refresh is best-effort */ }
  }

  const loadInitial = async (seq: number, requestSpaceId: string) => {
    try {
      const initial = await api.getExplanation(requestSpaceId, target)
      if (!isCurrent(seq, requestSpaceId)) return
      if (explanationNeedsGeneration(initial)) {
        const generated = await api.generateExplanation(requestSpaceId, target, false)
        if (!isCurrentRequest(seq, requestSpaceId)) return
        if (!generated.doc || typeof generated.doc !== 'object' || Array.isArray(generated.doc)) {
          throw new Error('AI 没有返回可用的详细解析，请重试。')
        }
        if (mountedRef.current) {
          setResult(generated)
          setDoc(generated.doc)
          setError(null)
        }
        notifyGenerated(generated)
        return
      }
      if (!initial.doc || typeof initial.doc !== 'object' || Array.isArray(initial.doc)) {
        throw new Error('详细解析结果为空，请重试。')
      }
      setResult(initial)
      setDoc(initial.doc)
      setError(null)
    } catch (err) {
      if (!isCurrent(seq, requestSpaceId)) return
      setError({ info: classifyExplanationError(err), retryMode: 'reload' })
    } finally {
      if (isCurrent(seq, requestSpaceId)) {
        busyRef.current = false
        setBusy(false)
      }
    }
  }

  React.useEffect(() => {
    mountedRef.current = true
    const key = `${spaceId}:${targetKey}`
    if (startedKeyRef.current !== key) {
      startedKeyRef.current = key
      const seq = ++requestSeqRef.current
      busyRef.current = true
      setBusy(true)
      setError(null)
      void loadInitial(seq, spaceId)
    }
    return () => { mountedRef.current = false }
  }, [spaceId, targetKey])

  React.useEffect(() => {
    if (confirmRegenerate) {
      confirmWasOpenRef.current = true
      const button = document.getElementById(confirmButtonId)
      if (button instanceof HTMLButtonElement && !button.disabled) {
        button.focus({ preventScroll: true })
      }
      return
    }
    if (!confirmWasOpenRef.current) return
    confirmWasOpenRef.current = false
    if (!busyRef.current) {
      const button = document.getElementById(regenerateButtonId)
      if (button instanceof HTMLButtonElement && !button.disabled) {
        button.focus({ preventScroll: true })
      }
    }
  }, [confirmRegenerate, confirmButtonId, regenerateButtonId])

  const restartReload = () => {
    if (busyRef.current) return
    const requestSpaceId = spaceIdRef.current
    const seq = ++requestSeqRef.current
    busyRef.current = true
    setConfirmRegenerate(false)
    setBusy(true)
    setError(null)
    void loadInitial(seq, requestSpaceId)
  }

  const generateDoc = async (force: boolean) => {
    if (busyRef.current) return
    const requestSpaceId = spaceIdRef.current
    const seq = ++requestSeqRef.current
    busyRef.current = true
    setConfirmRegenerate(false)
    setBusy(true)
    setError(null)
    try {
      const generated = await api.generateExplanation(requestSpaceId, target, force)
      if (!isCurrentRequest(seq, requestSpaceId)) return
      if (!generated.doc || typeof generated.doc !== 'object' || Array.isArray(generated.doc)) {
        throw new Error('AI 没有返回可用的详细解析，请重试。')
      }
      if (mountedRef.current) {
        setResult(generated)
        setDoc(generated.doc)
        setError(null)
      }
      notifyGenerated(generated)
    } catch (err) {
      if (!isCurrent(seq, requestSpaceId)) return
      setError({ info: classifyExplanationError(err), retryMode: force ? 'regenerate' : 'reload' })
    } finally {
      if (isCurrent(seq, requestSpaceId)) {
        busyRef.current = false
        setBusy(false)
      }
    }
  }

  const retry = () => {
    if (busyRef.current) return
    if (error?.retryMode === 'regenerate') {
      // Retrying a failed force=true generation spends AI quota again, so it
      // must pass through the same second confirmation as "重新生成".
      setConfirmRegenerate(true)
      return
    }
    restartReload()
  }

  const regenerate = () => {
    if (busyRef.current) return
    setConfirmRegenerate(false)
    void generateDoc(true)
  }

  const effectiveSubject = explanationText(result?.subject) || explanationText(subject)
  const effectiveType = result?.questionType ?? questionType
  const hasDocument = doc !== null

  return (
    <>
      <style>{css}</style>
      <Modal
        open
        onClose={onClose}
        title="详细解析"
        icon="sparkles"
        size="xl"
        footer={confirmRegenerate ? (
          <>
            <span className="dsl-explain-confirm-copy" role="alert">
              重新生成会再次调用 AI 并消耗每日 AI 额度，当前解析将被替换。确定继续？
            </span>
            <Button variant="secondary" onClick={() => setConfirmRegenerate(false)} disabled={busy}>取消</Button>
            <Button
              id={confirmButtonId}
              className="dsl-explain-confirm-btn"
              data-autofocus
              variant="primary"
              icon="refresh"
              loading={busy}
              disabled={busy}
              onClick={regenerate}
            >
              确认重新生成
            </Button>
            <Button variant="secondary" onClick={onClose}>关闭</Button>
          </>
        ) : (
          <>
            {hasDocument ? (
              <Button
                id={regenerateButtonId}
                variant="secondary"
                icon="refresh"
                onClick={() => setConfirmRegenerate(true)}
                disabled={busy}
              >
                重新生成
              </Button>
            ) : null}
            <Button variant="secondary" onClick={onClose}>关闭</Button>
          </>
        )}
      >
        <div className="dsl-explain" aria-busy={busy || undefined}>
          <div className="dsl-explain-meta">
            <Badge tone="neutral">学科：{effectiveSubject || '未标注'}</Badge>
            <Badge tone="neutral">{explanationTypeLabel(effectiveType)}</Badge>
            <Badge tone="ai" icon="sparkles">AI 生成</Badge>
            {result?.cached ? <span className="dsl-explain-cache">缓存命中</span> : null}
            {result?.generatedAt ? (
              <span className="dsl-explain-age">生成时间：{new Date(result.generatedAt).toLocaleString('zh-CN')}</span>
            ) : null}
          </div>

          {busy ? (
            <div className="dsl-explain-loading" role="status" aria-live="polite">
              <span className="dsl-spinner" aria-hidden="true" />
              <span>正在逐步拆解…</span>
            </div>
          ) : null}

          {error ? (
            <div className="dsl-explain-error" role="alert">
              <InlineNotice
                tone="error"
                icon="alert"
                action={<Button size="sm" variant="secondary" icon="refresh" onClick={retry} disabled={busy}>重试</Button>}
              >
                {doc ? '重新生成失败，以下仍是上一版。' : ''}
                <strong>{error.info.title}</strong>：
                <MathText text={error.info.message} className="dsl-explain-prose" />
              </InlineNotice>
            </div>
          ) : null}

          {result?.state === 'needs_review' ? (
            <InlineNotice tone="warn" icon="alert">
              该详细解析标记为待复核，请结合题干与参考答案核对后使用。
            </InlineNotice>
          ) : null}

          {doc ? <ExplanationDocView doc={doc} /> : null}

          {!busy && !error && !doc ? (
            <div className="dsl-explain-muted">暂时没有可展示的详细解析。</div>
          ) : null}
        </div>
      </Modal>
    </>
  )
}
