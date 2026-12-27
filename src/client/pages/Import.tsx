import React from 'react'
import { MAX_IMPORT_FILE_BYTES } from '../../shared/types.ts'
import type {
  ImportBatch, ImportCommitResult, ImportJobState, ImportPreview, ImportProposalEdge, ImportProposalNode, ImportProposalQuestion,
} from '../../shared/types.ts'
import { api } from '../api.ts'
import { useDsl } from '../app.tsx'
import { Icon, type IconName } from '../icons.tsx'
import { MathText, plainPreview } from '../math.tsx'
import {
  Badge, Button, Card, EmptyState, IconButton, InlineNotice, Modal, PageHeader, SectionHeader, Spinner, cx,
} from '../ui.tsx'
import importCss from './import.css'

type ImportTab = 'file' | 'text' | 'link'
type BadgeTone = NonNullable<React.ComponentProps<typeof Badge>['tone']>

interface PreviewSelection {
  questions: Set<string>
  nodes: Set<string>
  edges: Set<string>
}

const MAX_FILE_BYTES = MAX_IMPORT_FILE_BYTES
const FILE_EXTENSIONS = ['pdf', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'heic', 'docx', 'xlsx', 'csv', 'md', 'markdown', 'txt', 'json']
const FILE_ACCEPT = FILE_EXTENSIONS.map(ext => `.${ext}`).join(',')
const FILE_HINT = FILE_EXTENSIONS.map(ext => `.${ext}`).join('、')

const TEXT_PLACEHOLDER = [
  '1. 题干……',
  'A. 选项一',
  'B. 选项二',
  'C. 选项三',
  'D. 选项四',
  '答案：B',
  '解析：……',
  '',
  '2. 下一题……',
].join('\n')

const IMPORT_TABS: Array<{ id: ImportTab; label: string; hint: string; icon: IconName }> = [
  { id: 'file', label: '文件', hint: 'Word、PDF、Excel、CSV、Markdown、TXT、JSON', icon: 'file' },
  { id: 'text', label: '文本', hint: '粘贴题目、答案与解析', icon: 'edit' },
  { id: 'link', label: '链接', hint: 'DeepSeek 分享链接', icon: 'link' },
]

const QUESTION_TYPE_LABEL: Record<string, string> = {
  single: '单选', multiple: '多选', true_false: '判断', fill: '填空',
  numeric: '数值', short: '简答', calculation: '计算', essay: '论述',
}

const NODE_KIND_LABEL: Record<string, string> = {
  concept: '概念', mistake: '错因', technique: '方法', formula: '公式',
  pitfall: '易错点', example: '例题', link: '关联', other: '其他',
}

const RELATION_LABEL: Record<string, string> = {
  prerequisite: '前置', contains: '包含', related: '相关', contrast: '对比', applies: '应用',
}

const SOURCE_KIND_META: Record<string, { label: string; icon: IconName }> = {
  file: { label: '文件', icon: 'file' },
  share: { label: '分享链接', icon: 'link' },
  text: { label: '粘贴文本', icon: 'edit' },
}

const BATCH_STATUS_META: Record<string, { label: string; tone: BadgeTone; icon: IconName }> = {
  queued: { label: '排队中', tone: 'info', icon: 'clock' },
  analyzing: { label: 'AI 分析中', tone: 'ai', icon: 'sparkles' },
  answering: { label: 'AI 补答校验中', tone: 'ai', icon: 'sparkles' },
  preview_ready: { label: '预览 · 未确认', tone: 'warning', icon: 'clock' },
  paused: { label: '已暂停', tone: 'warning', icon: 'clock' },
  cancelled: { label: '已取消', tone: 'neutral', icon: 'close' },
  preview: { label: '预览 · 未确认', tone: 'warning', icon: 'clock' },
  committed: { label: '已导入', tone: 'success', icon: 'check' },
  undone: { label: '已撤销', tone: 'neutral', icon: 'undo' },
  failed: { label: '解析失败', tone: 'error', icon: 'alert' },
}

type BatchControlAction = 'pause' | 'resume' | 'retry'

function previewHasNoAnalyzedChunks(preview: ImportPreview): boolean {
  return preview.coverage?.analyzedChunks === 0
}

function errorText(error: unknown, fallback: string): string {
  const message = (error as { message?: unknown } | null | undefined)?.message
  return typeof message === 'string' && message.trim() ? message : fallback
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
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

function validateFile(file: File): string | null {
  const lower = file.name.toLowerCase()
  const dot = lower.lastIndexOf('.')
  const ext = dot >= 0 ? lower.slice(dot + 1) : ''
  if (!ext || !FILE_EXTENSIONS.includes(ext)) {
    return `不支持这种文件格式。请选择 ${FILE_HINT} 文件。`
  }
  if (file.size > MAX_FILE_BYTES) {
    return `文件大小 ${formatBytes(file.size)}，超过 42 MB 上限，请拆分后再导入。`
  }
  if (file.size === 0) return '这个文件是空的，请换一个文件。'
  return null
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('读取本地文件失败，请重试。'))
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      const comma = result.indexOf(',')
      if (comma < 0) reject(new Error('读取本地文件失败，请重试。'))
      else resolve(result.slice(comma + 1))
    }
    reader.readAsDataURL(file)
  })
}

function sourceKindMeta(kind: string): { label: string; icon: IconName } {
  return SOURCE_KIND_META[kind] ?? { label: kind || '未知来源', icon: 'file' }
}

function engineMeta(engine: ImportPreview['engine']): { label: string; tone: BadgeTone; icon: IconName; title: string } {
  if (engine === 'ai') {
    return { label: 'AI 解析', tone: 'ai', icon: 'sparkles', title: '题目、答案、题型与知识点全部由 AI 解析生成，Host 只做格式校验与保存。' }
  }
  if (engine === 'pending') {
    return { label: '等待 AI 解析', tone: 'warning', icon: 'clock', title: 'AI 当前不可用或解析失败；原文已保留，没有使用本地规则替代。' }
  }
  if (engine === 'mixed') {
    return { label: '旧版导入数据', tone: 'info', icon: 'file', title: '这是旧版本地解析与 AI 混合生成的预览数据。' }
  }
  return { label: '旧版本地规则数据', tone: 'info', icon: 'file', title: '旧版本导入留下的本地规则解析数据；新导入不再使用本地语义解析。' }
}

function answerSourceMeta(source: ImportProposalQuestion['answerSource']): { label: string; tone: BadgeTone; icon: IconName; title: string } | null {
  if (source === 'ai_verified') return { label: 'AI 补答 · 已校验', tone: 'success', icon: 'check', title: '答案缺失，由 AI 在相同原文上下文下两次独立解答，结果一致且通过题型校验。' }
  if (source === 'ai_conflict') return { label: 'AI 补答 · 冲突', tone: 'error', icon: 'alert', title: '两次独立 AI 解答不一致；没有写入答案，不用于自动判分，请人工复核。' }
  if (source === 'material_matched') return { label: '文件答案区 · 已匹配', tone: 'success', icon: 'link', title: '按题号/章节自动匹配同一份文件答案区的条目，并已通过题型格式校验。' }
  if (source === 'knowledge_matched') return { label: '知识库匹配', tone: 'success', icon: 'book', title: '从已有知识库检索并确认是同一道题的答案，附原文出处。' }
  if (source === 'missing') return { label: '缺答案', tone: 'warning', icon: 'edit', title: '材料没有提供答案，等待 AI 补答或人工补充。' }
  if (source === 'material') return { label: '材料答案', tone: 'neutral', icon: 'file', title: '答案来自导入材料原文，AI 不会覆盖它。' }
  if (source === 'manual') return { label: '人工答案', tone: 'neutral', icon: 'edit', title: '答案由人工编辑填写。' }
  return null
}

function answerRefSummary(ref: string | undefined): string {
  if (!ref) return ''
  try {
    const r = JSON.parse(ref)
    if (r.matchedFrom === 'knowledge_base') return `《${r.knowledgeDocTitle || '知识库资料'}》${typeof r.knowledgeOrdinal === 'number' ? ` · 第 ${r.knowledgeOrdinal + 1} 段` : ''}${r.recallScore ? ` · 相关度 ${r.recallScore}` : ''}`
    if (r.matchedFrom === 'file_answer_key') return `${r.keySection ? `${r.keySection} · ` : ''}答案区第 ${r.keyLabel || '?'} 题${typeof r.sourceChunkIndex === 'number' ? ` · 原第 ${r.sourceChunkIndex + 1} 块` : ''}`
  } catch { /* ignore malformed provenance */ }
  return ''
}

function emptySelection(): PreviewSelection {
  return { questions: new Set<string>(), nodes: new Set<string>(), edges: new Set<string>() }
}

function selectionFromPreview(preview: ImportPreview): PreviewSelection {
  return {
    questions: new Set(preview.questions.filter(item => item.selected !== false).map(item => item.key)),
    nodes: new Set(preview.nodes.filter(item => item.selected !== false).map(item => item.key)),
    edges: new Set(preview.edges.filter(item => item.selected !== false).map(item => item.key)),
  }
}

function SelectAllCheck({ total, selected, label, onChange }: {
  total: number; selected: number; label: string; onChange: (next: boolean) => void
}) {
  const ref = React.useRef<HTMLInputElement>(null)
  const all = total > 0 && selected >= total
  const some = selected > 0 && selected < total
  React.useEffect(() => {
    if (ref.current) ref.current.indeterminate = some
  }, [some])
  return (
    <label className="dsl-check dsl-import-allcheck">
      <input
        ref={ref}
        type="checkbox"
        checked={all}
        disabled={total === 0}
        onChange={event => onChange(event.target.checked)}
        aria-label={all ? `取消全选${label}` : `全选${label}`}
      />
      <span>{all ? '取消全选' : '全选'}</span>
    </label>
  )
}

function PrefixBadge({ children, tone = 'info' }: { children: React.ReactNode; tone?: BadgeTone }) {
  return <Badge tone={tone}>{children}</Badge>
}

function PreviewBody({ preview, selection, onChange }: {
  preview: ImportPreview
  selection: PreviewSelection
  onChange: (next: PreviewSelection) => void
}) {
  const engine = engineMeta(preview.engine)
  const kind = sourceKindMeta(preview.sourceKind)
  const qTotal = preview.questions.length
  const nTotal = preview.nodes.length
  const eTotal = preview.edges.length
  const coverage = preview.coverage
  const failedChunks = coverage?.failedChunks?.length ?? 0
  const noAnalyzedChunks = previewHasNoAnalyzedChunks(preview)
  const nodeTitles = new Map<string, string>(preview.nodes.map(node => [node.key, node.title || node.key] as [string, string]))

  const withGroup = (group: keyof PreviewSelection, value: Set<string>): PreviewSelection => {
    if (group === 'questions') return { ...selection, questions: value }
    if (group === 'nodes') return { ...selection, nodes: value }
    return { ...selection, edges: value }
  }
  const toggleOne = (group: keyof PreviewSelection, key: string, checked: boolean) => {
    const next = new Set(selection[group])
    if (checked) next.add(key)
    else next.delete(key)
    onChange(withGroup(group, next))
  }
  const setAll = (group: keyof PreviewSelection, keys: string[], checked: boolean) => {
    onChange(withGroup(group, new Set(checked ? keys : [])))
  }

  return (
    <div className="dsl-import-preview">
      <div className="dsl-import-preview-summary">
        <div className="dsl-import-preview-badges">
          <Badge tone="info" icon={kind.icon}>{kind.label}</Badge>
          <Badge tone={engine.tone} icon={engine.icon} title={engine.title}>{engine.label}</Badge>
          {coverage && coverage.totalChunks > 0 ? (
            <Badge tone={failedChunks > 0 ? 'warning' : 'ai'} icon="layers"
              title="整份材料被分成多块后逐块交给 AI 分析；未分析块不会用本地规则猜测。">
              已分析 {coverage.analyzedChunks}/{coverage.totalChunks} 块{failedChunks > 0 ? ` · 失败 ${failedChunks} 块` : ''}
            </Badge>
          ) : null}
        </div>
        {preview.documentPlan ? (
          <div className="dsl-import-docplan">
            <Icon name="book" size={16} />
            <span>
              提交时同时保存到知识库：<strong>{preview.documentPlan.title}</strong>
              <span className="dsl-import-docplan-meta">
                {preview.documentPlan.kind === 'file' ? '文件' : preview.documentPlan.kind === 'share' ? 'DeepSeek 会话' : '粘贴文本'} · {preview.documentPlan.chunkCount} 块
                {preview.documentPlan.charCount ? ` · ${preview.documentPlan.charCount.toLocaleString('zh-CN')} 字` : ''}
                {preview.documentPlan.tags.length > 0 ? ` · 标签：${preview.documentPlan.tags.join('、')}` : ''}
              </span>
            </span>
          </div>
        ) : null}
        <p className="dsl-import-preview-summary-text">
          {preview.summary || `识别 ${qTotal} 道题、${nTotal} 个知识点、${eTotal} 条关系。`}
        </p>
        <p className="dsl-import-preview-tip">
          {noAnalyzedChunks
            ? `当前没有可导入内容：0/${coverage?.totalChunks ?? 0} 个资料块完成分析，不能确认导入。${failedChunks > 0 ? '请重试失败块，待 AI 完成分析后再核对并确认。' : '请关闭后重新导入资料。'}`
            : '核对下面的识别结果，取消勾选不想导入的条目。确认前不会写入题库或知识库；确认时会原子保存完整资料、所选题目、知识点和关系；关闭弹窗后可用页面上的「继续核对」回来。'}
        </p>
      </div>

      {noAnalyzedChunks ? (
        <InlineNotice tone="error" icon="alert">
          <strong>没有可导入内容：</strong>
          {`已分析 ${coverage?.analyzedChunks ?? 0}/${coverage?.totalChunks ?? 0} 块${failedChunks > 0 ? `，失败 ${failedChunks} 块。` : '。'}`}
          {failedChunks > 0 ? '请重试失败块，待 AI 完成分析后再确认导入。' : '请关闭后重新导入资料。'}
        </InlineNotice>
      ) : failedChunks > 0 ? (
        <InlineNotice tone="warn" icon="alert">
          <strong>部分资料块分析失败：</strong>
          {`已分析 ${coverage?.analyzedChunks ?? 0}/${coverage?.totalChunks ?? 0} 块，失败 ${failedChunks} 块。当前预览仅包含已分析内容；未分析部分不会导入，也不会用本地规则补全。`}
        </InlineNotice>
      ) : null}

      {preview.warnings.length > 0 ? (
        <InlineNotice tone="warn">
          <ul className="dsl-import-warn-list">
            {preview.warnings.map((warning, index) => <li key={index}>{warning}</li>)}
          </ul>
        </InlineNotice>
      ) : null}

      {preview.textPreview ? (
        <details className="dsl-import-origin">
          <summary>查看原文片段<span className="dsl-import-origin-meta">前 {preview.textPreview.length} 个字符</span></summary>
          <pre className="dsl-import-origin-pre">{preview.textPreview}</pre>
        </details>
      ) : null}

      <section className="dsl-import-pick-section" aria-labelledby="dsl-import-pick-q-title">
        <div className="dsl-import-pick-head">
          <div className="dsl-import-pick-heading">
            <h3 id="dsl-import-pick-q-title" className="dsl-import-pick-title">题目<span className="dsl-import-pick-total">{qTotal}</span></h3>
            <span className="dsl-import-pick-count">已选 {selection.questions.size} / {qTotal}</span>
          </div>
          {qTotal > 0 ? (
            <SelectAllCheck
              total={qTotal}
              selected={selection.questions.size}
              label="题目"
              onChange={checked => setAll('questions', preview.questions.map(item => item.key), checked)}
            />
          ) : null}
        </div>
        {qTotal === 0 ? (
          <p className="dsl-import-pick-empty">AI 尚未从这份资料中解析出题目。若警告提示模型不可用或解析失败，请稍后重试；不会用本地规则代替。</p>
        ) : (
          <div className="dsl-import-picks">
            {preview.questions.map((question, index) => (
              <QuestionPick
                key={`${question.key}-${index}`}
                question={question}
                checked={selection.questions.has(question.key)}
                onToggle={checked => toggleOne('questions', question.key, checked)}
              />
            ))}
          </div>
        )}
      </section>

      <section className="dsl-import-pick-section" aria-labelledby="dsl-import-pick-n-title">
        <div className="dsl-import-pick-head">
          <div className="dsl-import-pick-heading">
            <h3 id="dsl-import-pick-n-title" className="dsl-import-pick-title">知识点<span className="dsl-import-pick-total">{nTotal}</span></h3>
            <span className="dsl-import-pick-count">已选 {selection.nodes.size} / {nTotal}</span>
          </div>
          {nTotal > 0 ? (
            <SelectAllCheck
              total={nTotal}
              selected={selection.nodes.size}
              label="知识点"
              onChange={checked => setAll('nodes', preview.nodes.map(item => item.key), checked)}
            />
          ) : null}
        </div>
        {nTotal === 0 ? (
          <p className="dsl-import-pick-empty">AI 尚未从这份资料中解析出知识点。题目仍可单独导入；若模型解析失败请稍后重试。</p>
        ) : (
          <div className="dsl-import-picks">
            {preview.nodes.map((node, index) => (
              <NodePick
                key={`${node.key}-${index}`}
                node={node}
                checked={selection.nodes.has(node.key)}
                onToggle={checked => toggleOne('nodes', node.key, checked)}
              />
            ))}
          </div>
        )}
      </section>

      <section className="dsl-import-pick-section" aria-labelledby="dsl-import-pick-e-title">
        <div className="dsl-import-pick-head">
          <div className="dsl-import-pick-heading">
            <h3 id="dsl-import-pick-e-title" className="dsl-import-pick-title">关系<span className="dsl-import-pick-total">{eTotal}</span></h3>
            <span className="dsl-import-pick-count">已选 {selection.edges.size} / {eTotal}</span>
          </div>
          {eTotal > 0 ? (
            <SelectAllCheck
              total={eTotal}
              selected={selection.edges.size}
              label="关系"
              onChange={checked => setAll('edges', preview.edges.map(item => item.key), checked)}
            />
          ) : null}
        </div>
        {eTotal > 0 ? <p className="dsl-import-pick-note">关系需要两端知识点都被勾选才会写入知识树；取消其中一端，关系会自动跳过。</p> : null}
        {eTotal === 0 ? (
          <p className="dsl-import-pick-empty">没有识别到知识点之间的关系。</p>
        ) : (
          <div className="dsl-import-picks">
            {preview.edges.map((edge, index) => (
              <EdgePick
                key={`${edge.key}-${index}`}
                edge={edge}
                fromTitle={nodeTitles.get(edge.fromKey) ?? edge.fromKey}
                toTitle={nodeTitles.get(edge.toKey) ?? edge.toKey}
                checked={selection.edges.has(edge.key)}
                onToggle={checked => toggleOne('edges', edge.key, checked)}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  )
}

function QuestionPick({ question, checked, onToggle }: {
  question: ImportProposalQuestion; checked: boolean; onToggle: (checked: boolean) => void
}) {
  const typeLabel = QUESTION_TYPE_LABEL[String(question.type ?? '')] ?? '题目'
  const answerMeta = answerSourceMeta(question.answerSource)
  return (
    <label className={cx('dsl-import-pick', checked && 'is-checked')}>
      <input
        type="checkbox"
        className="dsl-import-pick-check"
        checked={checked}
        onChange={event => onToggle(event.target.checked)}
        aria-label={`选择题目 ${question.key}`}
      />
      <div className="dsl-import-pick-body">
        <div className="dsl-import-pick-meta">
          <span className="dsl-import-key dsl-mono">{question.key}</span>
          <Badge tone="info">{typeLabel}</Badge>
          {answerMeta ? <Badge tone={answerMeta.tone} icon={answerMeta.icon} title={answerMeta.title}>{answerMeta.label}</Badge> : null}
          {typeof question.confidence === 'number' ? (
            <span className={cx('dsl-import-confidence', question.confidence < 0.6 && 'is-low')}>
              置信度 {Math.round(question.confidence * 100)}%
            </span>
          ) : null}
          {question.warning ? <Badge tone="warning" icon="alert">待检查</Badge> : null}
        </div>
        <div className="dsl-import-q-stem">
          <MathText text={question.content || '（题干为空）'} />
        </div>
        {question.options && question.options.length > 0 ? (
          <ul className="dsl-import-options" aria-label="选项">
            {question.options.map(option => (
              <li key={option.key} className="dsl-import-option">
                <span className="dsl-import-option-key dsl-mono">{option.key}</span>
                <span className="dsl-import-option-text">{option.text}</span>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="dsl-import-answers">
          <div className={cx('dsl-import-answer-row', !question.answerText && 'is-missing')}>
            <span className="dsl-import-answer-label">答案</span>
            <span className="dsl-import-answer-value">
              {question.answerText ? plainPreview(question.answerText, 120) : '未识别到明确答案'}
            </span>
          </div>
          {question.explanation ? (
            <div className="dsl-import-answer-row">
              <span className="dsl-import-answer-label">解析</span>
              <span className="dsl-import-answer-value">{plainPreview(question.explanation, 150)}</span>
            </div>
          ) : null}
          {question.answerSource === 'ai_verified' && question.answerReasoning ? (
            <div className="dsl-import-answer-row">
              <span className="dsl-import-answer-label">AI 推导</span>
              <span className="dsl-import-answer-value">{plainPreview(question.answerReasoning, 150)}</span>
            </div>
          ) : null}
          {(question.answerSource === 'material_matched' || question.answerSource === 'knowledge_matched') && question.answerEvidence ? (
            <div className="dsl-import-answer-row">
              <span className="dsl-import-answer-label">答案依据</span>
              <span className="dsl-import-answer-value">{plainPreview(question.answerEvidence, 150)}</span>
            </div>
          ) : null}
          {(question.answerSource === 'material_matched' || question.answerSource === 'knowledge_matched') && answerRefSummary(question.answerRef) ? (
            <div className="dsl-import-answer-row">
              <span className="dsl-import-answer-label">匹配来源</span>
              <span className="dsl-import-answer-value">{answerRefSummary(question.answerRef)}</span>
            </div>
          ) : null}
        </div>
        {question.warning ? (
          <div className="dsl-import-pick-warning">
            <Icon name="alert" size={13} />
            <span>{question.warning}</span>
          </div>
        ) : null}
      </div>
    </label>
  )
}

function NodePick({ node, checked, onToggle }: {
  node: ImportProposalNode; checked: boolean; onToggle: (checked: boolean) => void
}) {
  const kindLabel = NODE_KIND_LABEL[String(node.kind ?? '')] ?? '知识点'
  return (
    <label className={cx('dsl-import-pick', checked && 'is-checked')}>
      <input
        type="checkbox"
        className="dsl-import-pick-check"
        checked={checked}
        onChange={event => onToggle(event.target.checked)}
        aria-label={`选择知识点 ${node.title || node.key}`}
      />
      <div className="dsl-import-pick-body">
        <div className="dsl-import-pick-meta">
          <span className="dsl-import-key dsl-mono">{node.key}</span>
          <Badge tone="accent">{kindLabel}</Badge>
          {typeof node.confidence === 'number' ? (
            <span className={cx('dsl-import-confidence', node.confidence < 0.6 && 'is-low')}>
              置信度 {Math.round(node.confidence * 100)}%
            </span>
          ) : null}
        </div>
        <div className="dsl-import-node-title">{node.title || '（未命名知识点）'}</div>
        {node.summary ? <div className="dsl-import-node-summary">{plainPreview(node.summary, 180)}</div> : null}
      </div>
    </label>
  )
}

function EdgePick({ edge, fromTitle, toTitle, checked, onToggle }: {
  edge: ImportProposalEdge; fromTitle: string; toTitle: string; checked: boolean; onToggle: (checked: boolean) => void
}) {
  const relationLabel = RELATION_LABEL[String(edge.relation ?? '')] ?? String(edge.relation || '关联')
  return (
    <label className={cx('dsl-import-pick', checked && 'is-checked')}>
      <input
        type="checkbox"
        className="dsl-import-pick-check"
        checked={checked}
        onChange={event => onToggle(event.target.checked)}
        aria-label={`选择关系 ${edge.key}`}
      />
      <div className="dsl-import-pick-body">
        <div className="dsl-import-edge-line">
          <span className="dsl-import-key dsl-mono">{edge.key}</span>
          <span className="dsl-import-edge-node" title={`知识点 key：${edge.fromKey}`}>{fromTitle}</span>
          <span className="dsl-import-edge-arrow" aria-hidden="true"><Icon name="arrowRight" size={14} /></span>
          <span className="dsl-import-edge-node" title={`知识点 key：${edge.toKey}`}>{toTitle}</span>
          <Badge tone="info">{relationLabel}</Badge>
        </div>
      </div>
    </label>
  )
}

function BatchRow({ batch, onUndo, onOpenReady, onControl, controlAction }: {
  batch: ImportBatch; onUndo: (batch: ImportBatch) => void
  onOpenReady?: (batch: ImportBatch) => void
  onControl?: (batch: ImportBatch, action: BatchControlAction) => void
  controlAction?: BatchControlAction | null
}) {
  const kind = sourceKindMeta(batch.sourceKind)
  const status = BATCH_STATUS_META[batch.status] ?? { label: batch.status || '未知状态', tone: 'neutral' as BadgeTone, icon: 'info' as IconName }
  const counts = batch.counts
  const failedChunks = batch.progress?.failedChunks?.length ?? 0
  const isFailed = batch.status === 'failed'
  const isPartialPreview = (batch.status === 'preview_ready' || batch.status === 'preview') && failedChunks > 0
  const canRetry = onControl !== undefined && (isFailed || isPartialPreview)
  const retrying = controlAction === 'retry'
  const controlling = controlAction !== undefined && controlAction !== null
  const summaryText = batch.summary?.trim()
  const error = batch.error?.trim()
  const failureText = error || summaryText || 'AI 未能完成资料分析，未生成可确认的导入内容。'
  const progressMessage = batch.progress?.message || (isFailed ? '分析未完成' : isPartialPreview ? '部分资料块未完成分析' : '处理中…')
  return (
    <article className={cx('dsl-import-batch', `is-${batch.status}`)}>
      <span className="dsl-import-batch-icon" aria-hidden="true"><Icon name={kind.icon} size={18} /></span>
      <div className="dsl-import-batch-main">
        <div className="dsl-import-batch-titleline">
          <h3 className="dsl-import-batch-name" title={batch.sourceName}>{batch.sourceName || '未命名资料'}</h3>
          <PrefixBadge>{kind.label}</PrefixBadge>
          <Badge tone={status.tone} icon={status.icon}>{status.label}</Badge>
        </div>
        {isFailed ? (
          <div className="dsl-import-batch-failure" role="alert">
            <Icon name="alert" size={15} />
            <div className="dsl-import-batch-failure-body">
              <strong>解析失败，没有生成可确认的导入结果</strong>
              <p>{failureText}</p>
              {error && summaryText && error !== summaryText ? <p className="dsl-import-batch-failure-summary">摘要：{summaryText}</p> : null}
            </div>
          </div>
        ) : (
          <p className="dsl-import-batch-summary">{summaryText || '（没有摘要）'}</p>
        )}
        {batch.progress && (!counts || isFailed || isPartialPreview) ? (
          <div className="dsl-import-batch-progress">
            <span>{progressMessage}</span>
            <span>已分析 {batch.progress.analyzedChunks}/{batch.progress.totalChunks} 块</span>
            {failedChunks > 0 || isFailed ? (
              <span className={isFailed || isPartialPreview ? 'dsl-import-batch-progress-failed' : undefined}>失败 {failedChunks} 块</span>
            ) : null}
            {batch.progress.matchedFile ? <span>文件答案区匹配 {batch.progress.matchedFile} 题</span> : null}
            {batch.progress.matchedKnowledge ? <span>知识库匹配 {batch.progress.matchedKnowledge} 题</span> : null}
            {batch.progress.answered ? <span>AI 补答 {batch.progress.answered} 题</span> : null}
          </div>
        ) : null}
        {isPartialPreview ? (
          <div className="dsl-import-batch-warning" role="status">
            <Icon name="alert" size={14} />
            <span>{`当前预览仅包含已分析内容；有 ${failedChunks} 块分析失败，未分析部分不会导入，也不会用本地规则补全。可先查看预览，或重试失败块。`}</span>
          </div>
        ) : null}
        <div className="dsl-import-batch-meta">
          <span className="dsl-import-batch-date"><Icon name="clock" size={13} /> {formatDateTime(batch.createdAt) || '时间未知'}</span>
          {counts ? (
            <span className="dsl-import-counts">
              <span><b>{counts.questions}</b> 题</span>
              <span><b>{counts.nodes}</b> 个知识点</span>
              <span><b>{counts.edges}</b> 条关系</span>
              {counts.documents ? <span><b>{counts.documents}</b> 份资料</span> : null}
            </span>
          ) : (
            <span>尚未入库</span>
          )}
        </div>
      </div>
      <div className="dsl-import-batch-action">
        {onControl && ['queued', 'analyzing', 'answering'].includes(batch.status) ? (
          <Button variant="ghost" size="sm" icon="pause" loading={controlAction === 'pause'} disabled={controlling && controlAction !== 'pause'} onClick={() => onControl(batch, 'pause')}>暂停</Button>
        ) : null}
        {onControl && batch.status === 'paused' ? (
          <Button variant="ghost" size="sm" icon="play" loading={controlAction === 'resume'} disabled={controlling && controlAction !== 'resume'} onClick={() => onControl(batch, 'resume')}>继续</Button>
        ) : null}
        {onOpenReady && (batch.status === 'preview_ready' || batch.status === 'preview') ? (
          <Button variant="secondary" size="sm" icon="eye" disabled={controlling} onClick={() => onOpenReady(batch)}>查看预览</Button>
        ) : null}
        {canRetry ? (
          <Button
            variant="primary"
            size="sm"
            icon="refresh"
            loading={retrying}
            disabled={controlling && !retrying}
            onClick={() => onControl?.(batch, 'retry')}
          >
            重试失败块
          </Button>
        ) : null}
        {batch.status === 'committed' ? (
          <Button variant="secondary" size="sm" icon="undo" onClick={() => onUndo(batch)}>撤销</Button>
        ) : null}
      </div>
    </article>
  )
}

export function ImportPage() {
  const dsl = useDsl()
  const { activeSpace, refreshKey, invalidate, toast, navigate } = dsl

  const [tab, setTab] = React.useState<ImportTab>('file')
  const [file, setFile] = React.useState<File | null>(null)
  const [dragOver, setDragOver] = React.useState(false)
  const [text, setText] = React.useState('')
  const [link, setLink] = React.useState('')
  const [entryError, setEntryError] = React.useState<string | null>(null)
  const [entryNotice, setEntryNotice] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState<ImportTab | null>(null)
  const [busyLabel, setBusyLabel] = React.useState('')
  const [jobState, setJobState] = React.useState<ImportJobState | null>(null)
  const [jobActionBusy, setJobActionBusy] = React.useState(false)

  const [preview, setPreview] = React.useState<ImportPreview | null>(null)
  const [previewOpen, setPreviewOpen] = React.useState(false)
  const [selection, setSelection] = React.useState<PreviewSelection>(() => emptySelection())
  const [committing, setCommitting] = React.useState(false)
  const [commitError, setCommitError] = React.useState<string | null>(null)
  const [previewRetryBusy, setPreviewRetryBusy] = React.useState(false)

  const [batches, setBatches] = React.useState<ImportBatch[]>([])
  const [batchesLoading, setBatchesLoading] = React.useState(true)
  const [batchesError, setBatchesError] = React.useState<string | null>(null)
  const [batchControlBusy, setBatchControlBusy] = React.useState<{ batchId: string; action: BatchControlAction } | null>(null)

  const [undoTarget, setUndoTarget] = React.useState<ImportBatch | null>(null)
  const [undoError, setUndoError] = React.useState<string | null>(null)
  const [undoing, setUndoing] = React.useState(false)

  const [lastResult, setLastResult] = React.useState<ImportCommitResult | null>(null)

  const fileInputRef = React.useRef<HTMLInputElement>(null)
  const dropzoneRef = React.useRef<HTMLDivElement>(null)
  const resultRef = React.useRef<HTMLDivElement>(null)
  const spaceIdRef = React.useRef(activeSpace.id)
  const previewSeqRef = React.useRef(0)
  const listSeqRef = React.useRef(0)
  spaceIdRef.current = activeSpace.id

  // Switching learning space: drop every transient UI state so nothing from the previous space leaks in.
  React.useEffect(() => {
    previewSeqRef.current += 1
    listSeqRef.current += 1
    setDragOver(false)
    setEntryError(null)
    setEntryNotice(null)
    setFile(null)
    setText('')
    setLink('')
    setBusy(null)
    setBusyLabel('')
    setPreview(null)
    setPreviewOpen(false)
    setSelection(emptySelection())
    setCommitError(null)
    setCommitting(false)
    setPreviewRetryBusy(false)
    setBatchControlBusy(null)
    setUndoTarget(null)
    setUndoError(null)
    setUndoing(false)
    setLastResult(null)
    setBatches([])
    setBatchesError(null)
    setBatchesLoading(true)
  }, [activeSpace.id])

  const loadBatches = React.useCallback(async () => {
    const seq = ++listSeqRef.current
    setBatchesLoading(true)
    setBatchesError(null)
    try {
      const list = await api.listImports(activeSpace.id)
      if (seq !== listSeqRef.current) return
      setBatches(Array.isArray(list) ? list : [])
    } catch (error) {
      if (seq !== listSeqRef.current) return
      setBatchesError(errorText(error, '加载导入记录失败，请重试。'))
    } finally {
      if (seq === listSeqRef.current) setBatchesLoading(false)
    }
  }, [activeSpace.id])

  React.useEffect(() => { void loadBatches() }, [loadBatches, refreshKey])

  React.useEffect(() => {
    if (lastResult) resultRef.current?.focus({ preventScroll: true })
  }, [lastResult])

  const openPreviewFrom = (next: ImportPreview) => {
    setPreview(next)
    setSelection(selectionFromPreview(next))
    setCommitError(null)
    setPreviewOpen(true)
  }

  const openReadyBatch = async (batch: ImportBatch) => {
    try {
      const state = await api.getImportJob(activeSpace.id, batch.id)
      if (state.preview) openPreviewFrom(state.preview)
      else toast('这份预览还没有就绪，请稍后刷新。', 'info')
    } catch (error) {
      toast(errorText(error, '读取导入预览失败。'), 'error')
    }
  }

  const controlBatchFromHistory = async (batch: ImportBatch, action: BatchControlAction) => {
    if (batchControlBusy) return
    const requestSpaceId = spaceIdRef.current
    setBatchControlBusy({ batchId: batch.id, action })
    try {
      await api.controlImportJob(requestSpaceId, batch.id, action)
      if (spaceIdRef.current !== requestSpaceId) return
      if (action === 'retry' && preview?.batchId === batch.id) {
        setPreviewOpen(false)
        setPreview(null)
        setSelection(emptySelection())
        setCommitError(null)
      }
      await loadBatches()
    } catch (error) {
      if (spaceIdRef.current === requestSpaceId) {
        toast(errorText(error, action === 'retry' ? '重试失败块失败，请稍后再试。' : '操作导入任务失败。'), 'error')
      }
    } finally {
      if (spaceIdRef.current === requestSpaceId) setBatchControlBusy(null)
    }
  }

  const retryPreviewBatch = async () => {
    if (!preview || previewRetryBusy) return
    const requestSpaceId = spaceIdRef.current
    const batchId = preview.batchId
    setPreviewRetryBusy(true)
    setCommitError(null)
    try {
      await api.controlImportJob(requestSpaceId, batchId, 'retry')
      if (spaceIdRef.current !== requestSpaceId) return
      setPreviewOpen(false)
      setPreview(null)
      setSelection(emptySelection())
      setCommitError(null)
      toast('已开始重试失败块，可在“最近导入”查看进度。', 'info')
      await loadBatches()
    } catch (error) {
      if (spaceIdRef.current === requestSpaceId) {
        const message = errorText(error, '重试失败块失败，请稍后再试。')
        if (previewOpen) setCommitError(message)
        else toast(message, 'error')
      }
    } finally {
      if (spaceIdRef.current === requestSpaceId) setPreviewRetryBusy(false)
    }
  }

  React.useEffect(() => {
    if (!batches.some(b => ['queued', 'analyzing', 'answering'].includes(b.status))) return
    const timer = window.setTimeout(() => { void loadBatches() }, 1500)
    return () => window.clearTimeout(timer)
  }, [batches, loadBatches])

  const changeTab = (next: ImportTab) => {
    if (busy && next !== tab) return
    setTab(next)
    setEntryError(null)
    setEntryNotice(null)
    setDragOver(false)
  }

  const onTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (busy) return
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % IMPORT_TABS.length
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + IMPORT_TABS.length) % IMPORT_TABS.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = IMPORT_TABS.length - 1
    if (nextIndex === null) return
    event.preventDefault()
    const next = IMPORT_TABS[nextIndex]!
    changeTab(next.id)
    window.requestAnimationFrame(() => document.getElementById(`dsl-import-tab-${next.id}`)?.focus())
  }

  // ── file entry ────────────────────────────────────────────────────────────
  const openFilePicker = () => {
    if (busy) return
    fileInputRef.current?.click()
  }

  const acceptPickedFile = (picked: File, count: number) => {
    setEntryError(null)
    setEntryNotice(null)
    const problem = validateFile(picked)
    if (problem) {
      setFile(null)
      setEntryError(problem)
      return
    }
    setFile(picked)
    if (count > 1) setEntryNotice(`一次只处理一个文件，已选择「${picked.name}」。其余 ${count - 1} 个文件请分批导入。`)
  }

  const onPickFile = (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files
    const picked = files && files.length > 0 ? files[0]! : null
    const count = files ? files.length : 0
    event.target.value = ''
    if (picked) acceptPickedFile(picked, count)
  }

  const onDropzoneKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    openFilePicker()
  }

  const onDropzoneDragEnter = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    if (!busy) setDragOver(true)
  }

  const onDropzoneDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    if (busy) return
    event.dataTransfer.dropEffect = 'copy'
    if (!dragOver) setDragOver(true)
  }

  const onDropzoneDragLeave = (event: React.DragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
    setDragOver(false)
  }

  const onDropzoneDrop = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDragOver(false)
    if (busy) return
    const files = event.dataTransfer.files
    if (!files || files.length === 0) return
    acceptPickedFile(files[0]!, files.length)
  }

  const applyJobState = (state: ImportJobState) => {
    setJobState(state)
    const p = state.job.progress
    const fallback = state.job.status === 'paused' ? '导入已暂停，可继续'
      : state.job.status === 'analyzing' ? 'AI 正在分析资料块…'
      : state.job.status === 'answering' ? 'AI 正在双解补答并校验…'
      : state.job.status === 'queued' ? '正在排队…' : '正在处理导入任务…'
    setBusyLabel(p?.message || fallback)
  }

  const waitForImportJob = async (requestSpaceId: string, started: ImportJobState, seq: number): Promise<ImportJobState | null> => {
    let current = started
    applyJobState(current)
    let failures = 0
    while (true) {
      if (seq !== previewSeqRef.current || spaceIdRef.current !== requestSpaceId) return null
      const status = current.job.status
      if (status === 'preview_ready' || status === 'preview') return current
      if (status === 'failed' || status === 'cancelled') throw new Error(current.job.error || (status === 'cancelled' ? '导入已取消。' : '导入任务失败，请重试。'))
      await new Promise(resolve => window.setTimeout(resolve, 700))
      try {
        const next = await api.getImportJob(requestSpaceId, current.job.id)
        if (seq !== previewSeqRef.current || spaceIdRef.current !== requestSpaceId) return null
        current = next
        applyJobState(current)
        failures = 0
      } catch (error) {
        failures += 1
        if (failures >= 3) throw error
      }
    }
  }

  const controlImportJob = async (action: 'pause' | 'resume' | 'retry') => {
    if (!jobState || jobActionBusy) return
    setJobActionBusy(true)
    try {
      const next = await api.controlImportJob(spaceIdRef.current, jobState.job.id, action)
      applyJobState(next)
    } catch (error) {
      setEntryError(errorText(error, '操作导入任务失败。'))
    } finally { setJobActionBusy(false) }
  }

  const startFilePreview = async () => {
    if (busy) return
    if (!file) {
      setEntryError('请先选择要导入的文件。')
      return
    }
    const problem = validateFile(file)
    if (problem) {
      setEntryError(problem)
      setEntryNotice(null)
      return
    }
    const current = file
    const seq = ++previewSeqRef.current
    const requestSpaceId = spaceIdRef.current
    setEntryError(null)
    setEntryNotice(null)
    setBusy('file')
    setBusyLabel('正在读取文件…')
    let base64: string
    try {
      base64 = await readFileAsBase64(current)
    } catch (error) {
      if (seq === previewSeqRef.current && spaceIdRef.current === requestSpaceId) {
        setEntryError(errorText(error, '读取本地文件失败，请重试。'))
        setBusy(null)
        setBusyLabel('')
      }
      return
    }
    if (seq !== previewSeqRef.current || spaceIdRef.current !== requestSpaceId) return
    setBusyLabel('正在解析文档…')
    try {
      const started = await api.startImport(requestSpaceId, { fileName: current.name, mime: current.type || '', base64 })
      if (seq !== previewSeqRef.current || spaceIdRef.current !== requestSpaceId) return
      const finished = await waitForImportJob(requestSpaceId, started, seq)
      if (!finished) return
      if (!finished.preview) throw new Error('导入任务没有返回预览结果。')
      openPreviewFrom(finished.preview)
    } catch (error) {
      if (seq === previewSeqRef.current && spaceIdRef.current === requestSpaceId) {
        setEntryError(errorText(error, '文档解析失败，请重试。'))
      }
    } finally {
      if (seq === previewSeqRef.current) {
        setBusy(null)
        setBusyLabel('')
        setJobState(null)
        void loadBatches()
      }
    }
  }

  // ── text / link entries ───────────────────────────────────────────────────
  const requestPreview = async (
    kind: 'text' | 'link',
    label: string,
    start: (spaceId: string) => Promise<ImportJobState>,
  ): Promise<void> => {
    const seq = ++previewSeqRef.current
    const requestSpaceId = spaceIdRef.current
    setEntryError(null)
    setEntryNotice(null)
    setBusy(kind)
    setBusyLabel(label)
    setJobState(null)
    try {
      const started = await start(requestSpaceId)
      if (seq !== previewSeqRef.current || spaceIdRef.current !== requestSpaceId) return
      const finished = await waitForImportJob(requestSpaceId, started, seq)
      if (!finished) return
      if (!finished.preview) throw new Error('导入任务没有返回预览结果。')
      openPreviewFrom(finished.preview)
    } catch (error) {
      if (seq === previewSeqRef.current && spaceIdRef.current === requestSpaceId) {
        setEntryError(errorText(error, kind === 'link' ? '分享链接分析失败，请重试或改用粘贴正文。' : '解析失败，请重试。'))
      }
    } finally {
      if (seq === previewSeqRef.current) {
        setBusy(null)
        setBusyLabel('')
        setJobState(null)
        void loadBatches()
      }
    }
  }

  const startTextPreview = async () => {
    if (busy) return
    const value = text.trim()
    if (!value) {
      setEntryError('请先粘贴要解析的题目或笔记。')
      return
    }
    await requestPreview('text', '正在创建导入任务…', spaceId => api.startImport(spaceId, { text: value, fileName: '粘贴的文本' }))
  }

  const startLinkPreview = async () => {
    if (busy) return
    const value = link.trim()
    if (!value) {
      setEntryError('请先输入分享链接。')
      return
    }
    let valid = false
    try { valid = new URL(value).protocol === 'https:' } catch { valid = false }
    if (!valid) {
      setEntryError('请输入以 https:// 开头的完整分享链接，例如 https://chat.deepseek.com/share/…。')
      return
    }
    await requestPreview('link', '正在创建导入任务并抓取分享…', spaceId => api.startImport(spaceId, { url: value }))
  }

  // ── preview modal actions ─────────────────────────────────────────────────
  const closePreview = () => {
    if (committing || previewRetryBusy) return
    setPreviewOpen(false)
    setCommitError(null)
  }

  const selectedTotal = selection.questions.size + selection.nodes.size + selection.edges.size

  const confirmImport = async () => {
    if (!preview || committing) return
    if (previewHasNoAnalyzedChunks(preview)) {
      setCommitError(`没有可导入内容：已分析 ${preview.coverage?.analyzedChunks ?? 0}/${preview.coverage?.totalChunks ?? 0} 块，不能确认导入。请关闭预览后重试失败块。`)
      return
    }
    const questions = preview.questions.filter(item => selection.questions.has(item.key)).map(item => item.key)
    const nodes = preview.nodes.filter(item => selection.nodes.has(item.key)).map(item => item.key)
    const edges = preview.edges.filter(item => selection.edges.has(item.key)).map(item => item.key)
    if (questions.length + nodes.length + edges.length === 0) {
      setCommitError('至少选择 1 项后才能确认导入。')
      return
    }
    const requestSpaceId = spaceIdRef.current
    const sourceKind = preview.sourceKind
    const batchId = preview.batchId
    setCommitting(true)
    setCommitError(null)
    try {
      const result = await api.commitImport(requestSpaceId, batchId, { questions, nodes, edges })
      if (spaceIdRef.current !== requestSpaceId) return
      const created = result.created ?? { questions: [], nodes: [], edges: [], duplicates: 0 }
      const duplicateText = created.duplicates > 0 ? `跳过 ${created.duplicates} 项重复` : '没有重复项'
      setPreviewOpen(false)
      setPreview(null)
      setSelection(emptySelection())
      setLastResult(result)
      if (sourceKind === 'file') setFile(null)
      else if (sourceKind === 'share') setLink('')
      else setText('')
      toast(
        `已导入：新增 ${created.questions.length} 题、${created.nodes.length} 个知识点、${created.edges.length} 条关系、${created.documents?.length ?? 0} 份知识库资料，${duplicateText}。`,
        'success',
      )
      setBatches(prev => (
        prev.some(item => item.id === result.batch.id)
          ? prev.map(item => (item.id === result.batch.id ? result.batch : item))
          : [result.batch, ...prev]
      ))
      invalidate()
    } catch (error) {
      if (spaceIdRef.current === requestSpaceId) {
        setCommitError(errorText(error, '确认导入失败，请重试。'))
      }
    } finally {
      if (spaceIdRef.current === requestSpaceId) setCommitting(false)
    }
  }

  // ── undo ──────────────────────────────────────────────────────────────────
  const requestUndo = (batch: ImportBatch) => {
    setUndoTarget(batch)
    setUndoError(null)
  }

  const closeUndo = () => {
    if (undoing) return
    setUndoTarget(null)
    setUndoError(null)
  }

  const confirmUndo = async () => {
    if (!undoTarget || undoing) return
    const target = undoTarget
    const requestSpaceId = spaceIdRef.current
    setUndoing(true)
    setUndoError(null)
    try {
      await api.undoImport(requestSpaceId, target.id)
      if (spaceIdRef.current !== requestSpaceId) return
      setUndoTarget(null)
      setUndoError(null)
      setLastResult(prev => (prev && prev.batch.id === target.id ? null : prev))
      setBatches(prev => prev.map(item => (item.id === target.id ? { ...item, status: 'undone' as const } : item)))
      toast('已撤销这次导入。', 'success')
      invalidate()
    } catch (error) {
      if (spaceIdRef.current === requestSpaceId) {
        setUndoError(errorText(error, '撤销失败，请重试。'))
      }
    } finally {
      if (spaceIdRef.current === requestSpaceId) setUndoing(false)
    }
  }

  const focusDropzone = () => {
    changeTab('file')
    window.setTimeout(() => dropzoneRef.current?.focus(), 0)
  }

  const pendingPreview = preview && !previewOpen ? preview : null
  const pendingPreviewBlocked = pendingPreview !== null && previewHasNoAnalyzedChunks(pendingPreview)
  const pendingPreviewFailedChunks = pendingPreview?.coverage?.failedChunks?.length ?? 0
  const previewBlocked = preview !== null && previewHasNoAnalyzedChunks(preview)
  const previewFailedChunks = preview?.coverage?.failedChunks?.length ?? 0
  const liveText = busy
    ? busyLabel
    : preview && previewOpen
      ? previewHasNoAnalyzedChunks(preview)
        ? '识别结果没有可导入内容，请重试失败块或重新导入。'
        : `识别完成，共 ${preview.questions.length} 道题、${preview.nodes.length} 个知识点、${preview.edges.length} 条关系。请在弹窗中核对。`
      : pendingPreviewBlocked
        ? '当前识别结果没有可导入内容，请先重试失败块或重新导入。'
        : pendingPreview
          ? '还有一份识别结果等待确认。'
          : ''

  const previewEngine = preview ? engineMeta(preview.engine) : null

  return (
    <>
      <style>{importCss}</style>
      <div className="dsl-import-page">
        <PageHeader
          eyebrow="IMPORT"
          title="导入中心"
          description="支持文字版/扫描版 PDF、图片、Word、Excel、CSV、Markdown、TXT、粘贴文本与 DeepSeek 分享链接。PDF/图片/Office 直接渲染成页面图片交给视觉 AI 阅读与识别（不做本地文本抽取）；先预览、再入库，导入后仍可撤销；资料只进入当前学习区。"
          actions={<IconButton icon="refresh" label="刷新" loading={batchesLoading} onClick={() => void loadBatches()} />}
        />

        <div className="dsl-import-sr" role="status" aria-live="polite">{liveText}</div>

        <div className="dsl-import-content">
          {lastResult ? (
            <div ref={resultRef} className="dsl-import-result" tabIndex={-1} aria-live="polite">
              <InlineNotice
                tone="success"
                icon="check"
                action={(
                  <div className="dsl-import-result-actions">
                    <Button size="sm" variant="secondary" onClick={() => navigate('bank')}>去题库</Button>
                    <Button size="sm" variant="secondary" onClick={() => navigate('graph')}>看知识树</Button>
                    <IconButton icon="close" label="关闭导入结果提示" size="sm" onClick={() => setLastResult(null)} />
                  </div>
                )}
              >
                <b>导入完成。</b>新增 {lastResult.created.questions.length} 题、{lastResult.created.nodes.length} 个知识点、{lastResult.created.edges.length} 条关系、{lastResult.created.documents?.length ?? 0} 份知识库资料；
                {lastResult.created.duplicates > 0 ? `跳过 ${lastResult.created.duplicates} 项重复。` : '没有重复项。'}
              </InlineNotice>
            </div>
          ) : null}

          {pendingPreview ? (
            <div className="dsl-import-pending">
              {pendingPreviewBlocked ? (
                <InlineNotice
                  tone="error"
                  icon="alert"
                  action={pendingPreviewFailedChunks > 0 ? (
                    <Button size="sm" variant="primary" icon="refresh" loading={previewRetryBusy} disabled={busy !== null} onClick={() => void retryPreviewBatch()}>重试失败块</Button>
                  ) : undefined}
                >
                  <b>这份识别结果没有可导入内容：</b>「{pendingPreview.sourceName}」
                  {`已分析 ${pendingPreview.coverage?.analyzedChunks ?? 0}/${pendingPreview.coverage?.totalChunks ?? 0} 块${pendingPreviewFailedChunks > 0 ? `，失败 ${pendingPreviewFailedChunks} 块。请重试失败块，待 AI 完成分析后再确认导入。` : '。请关闭后重新导入这份资料。'}`}
                </InlineNotice>
              ) : (
                <InlineNotice
                  tone={pendingPreviewFailedChunks > 0 ? 'warn' : 'info'}
                  icon={pendingPreviewFailedChunks > 0 ? 'alert' : 'file'}
                  action={<Button size="sm" variant="primary" icon="eye" disabled={busy !== null} onClick={() => setPreviewOpen(true)}>继续核对</Button>}
                >
                  <b>还有一份识别结果等你确认：</b>「{pendingPreview.sourceName}」· {pendingPreview.questions.length} 题 · {pendingPreview.nodes.length} 个知识点 · {pendingPreview.edges.length} 条关系。
                  未确认前不会写入题库；该批次会以「预览 · 未确认」保留在“最近导入”里。
                  {pendingPreviewFailedChunks > 0 ? (
                    <>
                      <br />
                      <b>部分资料块分析失败：</b>{`有 ${pendingPreviewFailedChunks} 块未完成分析，当前预览仅包含已分析内容；可稍后在“最近导入”重试失败块。`}
                    </>
                  ) : null}
                </InlineNotice>
              )}
            </div>
          ) : null}

          <section className="dsl-import-entry" aria-label="导入方式">
            <div className="dsl-import-methods" role="tablist" aria-label="导入方式">
              {IMPORT_TABS.map((item, index) => {
                const active = tab === item.id
                return (
                  <button
                    key={item.id}
                    id={`dsl-import-tab-${item.id}`}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    aria-controls="dsl-import-panel"
                    tabIndex={active ? 0 : -1}
                    disabled={busy !== null && !active}
                    className={cx('dsl-import-method', active && 'is-active')}
                    onClick={() => changeTab(item.id)}
                    onKeyDown={event => onTabKeyDown(event, index)}
                  >
                    <span className="dsl-import-method-icon" aria-hidden="true"><Icon name={item.icon} size={19} /></span>
                    <span className="dsl-import-method-text">
                      <span className="dsl-import-method-title">{item.label}</span>
                      <span className="dsl-import-method-hint">{item.hint}</span>
                    </span>
                  </button>
                )
              })}
            </div>

            <Card className="dsl-import-panel" role="tabpanel" id="dsl-import-panel" aria-labelledby={`dsl-import-tab-${tab}`}>
              {tab === 'file' ? (
                <>
                  <div
                    ref={dropzoneRef}
                    className={cx('dsl-import-dropzone', dragOver && 'is-dragover', busy === 'file' && 'is-busy')}
                    role="button"
                    tabIndex={0}
                    aria-label="选择要导入的文件"
                    aria-disabled={busy !== null}
                    onClick={openFilePicker}
                    onKeyDown={onDropzoneKeyDown}
                    onDragEnter={onDropzoneDragEnter}
                    onDragOver={onDropzoneDragOver}
                    onDragLeave={onDropzoneDragLeave}
                    onDrop={onDropzoneDrop}
                  >
                    <span className="dsl-import-dropzone-icon" aria-hidden="true">
                      <Icon name={dragOver ? 'download' : 'upload'} size={23} />
                    </span>
                    <span className="dsl-import-dropzone-title">{dragOver ? '松手导入' : '把资料拖到这里'}</span>
                    <span className="dsl-import-dropzone-desc">
                      {dragOver ? '把文件放在这里，马上开始解析。' : `支持 ${FILE_HINT} · 一次一个文件，单文件 ≤ 42 MB`}
                    </span>
                    <span className="dsl-btn dsl-btn--primary dsl-btn--md dsl-import-dropzone-cta" aria-hidden="true">
                      <Icon name="file" size={17} />
                      <span className="dsl-btn-label">选择文件</span>
                    </span>
                  </div>
                  <input
                    ref={fileInputRef}
                    className="dsl-import-file-input"
                    type="file"
                    accept={FILE_ACCEPT}
                    onChange={onPickFile}
                    tabIndex={-1}
                    aria-label="选择文件"
                  />
                  {file ? (
                    <div className="dsl-import-filecard">
                      <span className="dsl-import-filecard-icon" aria-hidden="true"><Icon name="file" size={19} /></span>
                      <div className="dsl-import-filecard-info">
                        <div className="dsl-import-filecard-name" title={file.name}>{file.name}</div>
                        <div className="dsl-import-filecard-meta">{formatBytes(file.size)} · 已就绪，尚未解析</div>
                      </div>
                      <div className="dsl-import-filecard-actions">
                        <IconButton
                          icon="trash"
                          label="移除已选文件"
                          size="md"
                          disabled={busy !== null}
                          onClick={() => { setFile(null); setEntryError(null); setEntryNotice(null) }}
                        />
                        <Button
                          variant="primary"
                          icon="eye"
                          loading={busy === 'file'}
                          disabled={busy !== null}
                          onClick={() => void startFilePreview()}
                        >
                          解析并预览
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </>
              ) : null}

              {tab === 'text' ? (
                <>
                  <div className="dsl-import-fieldwrap">
                    <label className="dsl-field-label" htmlFor="dsl-import-text">粘贴题目、答案与解析</label>
                    <textarea
                      id="dsl-import-text"
                      className="dsl-textarea dsl-import-textarea"
                      rows={9}
                      value={text}
                      disabled={busy !== null}
                      spellCheck={false}
                      placeholder={TEXT_PLACEHOLDER}
                      onChange={event => { setText(event.target.value); if (entryError) setEntryError(null) }}
                      aria-describedby="dsl-import-text-hint"
                    />
                    <div id="dsl-import-text-hint" className="dsl-field-hint">
                      AI 会通读整份内容块并判断题目、答案、题型与知识点；不需要本地规则，也不会用正则猜题型。
                    </div>
                  </div>
                  <div className="dsl-import-submit-row">
                    <span className="dsl-import-counter">{text.trim() ? `已输入 ${text.length} 个字符` : '支持直接粘贴题目、解析或课堂笔记'}</span>
                    <Button
                      variant="primary"
                      icon="eye"
                      loading={busy === 'text'}
                      disabled={busy !== null || !text.trim()}
                      onClick={() => void startTextPreview()}
                    >
                      解析文本
                    </Button>
                  </div>
                </>
              ) : null}

              {tab === 'link' ? (
                <form
                  className="dsl-import-linkform"
                  noValidate
                  onSubmit={event => { event.preventDefault(); void startLinkPreview() }}
                >
                  <div className="dsl-import-fieldwrap">
                    <label className="dsl-field-label" htmlFor="dsl-import-link">DeepSeek 分享链接</label>
                    <div className="dsl-import-linkrow">
                      <span className="dsl-input-icon">
                        <Icon name="link" size={16} />
                        <input
                          id="dsl-import-link"
                          className="dsl-input"
                          type="url"
                          inputMode="url"
                          autoComplete="off"
                          spellCheck={false}
                          placeholder="https://chat.deepseek.com/share/…"
                          value={link}
                          disabled={busy !== null}
                          onChange={event => { setLink(event.target.value); if (entryError) setEntryError(null) }}
                          aria-describedby="dsl-import-link-hint"
                        />
                      </span>
                      <Button
                        type="submit"
                        variant="primary"
                        icon="eye"
                        loading={busy === 'link'}
                        disabled={busy !== null || !link.trim()}
                      >
                        分析分享链接
                      </Button>
                    </div>
                    <div id="dsl-import-link-hint" className="dsl-field-hint">
                      粘贴公开分享链接（以 https:// 开头）。分析可能需要几秒；若链接失效或需要登录，可改用「文本」粘贴正文。
                    </div>
                  </div>
                </form>
              ) : null}

              {busy ? (
                <div className="dsl-import-progress">
                  <Spinner label={busyLabel || '正在处理…'} />
                  {jobState ? (
                    <div className="dsl-import-jobpanel">
                      <div className="dsl-import-jobmets">
                        <span>已分析 {jobState.job.progress?.analyzedChunks ?? 0}/{jobState.job.progress?.totalChunks ?? 0} 块</span>
                        {jobState.job.progress?.failedChunks?.length ? <span>失败 {jobState.job.progress.failedChunks.length} 块</span> : null}
                        {jobState.job.progress?.matchedFile ? <span>文件答案区匹配 {jobState.job.progress.matchedFile} 题</span> : null}
                        {jobState.job.progress?.matchedKnowledge ? <span>知识库匹配 {jobState.job.progress.matchedKnowledge} 题</span> : null}
                        {jobState.job.progress?.answered ? <span>AI 补答 {jobState.job.progress.answered} 题</span> : null}
                        {jobState.job.progress?.conflicts ? <span>冲突 {jobState.job.progress.conflicts} 题</span> : null}
                        {jobState.job.docType ? <span>文档类型 {jobState.job.docType}</span> : null}
                      </div>
                      <div className="dsl-import-jobactions">
                        {jobState.job.paused || jobState.job.status === 'paused' ? (
                          <Button size="sm" icon="play" loading={jobActionBusy} onClick={() => void controlImportJob('resume')}>继续</Button>
                        ) : (
                          <Button size="sm" icon="pause" loading={jobActionBusy} onClick={() => void controlImportJob('pause')}>暂停</Button>
                        )}
                        <Button size="sm" variant="ghost" onClick={() => {
                          previewSeqRef.current += 1
                          setBusy(null); setJobState(null); setBusyLabel('')
                          setEntryNotice('导入任务已放到后台继续运行；可在下方导入历史查看进度，完成后点「查看预览」。')
                          void loadBatches()
                        }}>后台运行</Button>
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {tab === 'file' && entryNotice ? <InlineNotice tone="info">{entryNotice}</InlineNotice> : null}

              {entryError ? (
                <InlineNotice
                  tone="error"
                  action={tab === 'link' ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        changeTab('text')
                        window.setTimeout(() => document.getElementById('dsl-import-text')?.focus(), 0)
                      }}
                    >
                      改用粘贴正文
                    </Button>
                  ) : undefined}
                >
                  {entryError}
                </InlineNotice>
              ) : null}
            </Card>
          </section>

          <section className="dsl-import-recent" aria-label="最近导入">
            <SectionHeader
              icon="clock"
              title="最近导入"
              description="确认后的批次才会写入当前学习区；导入后可在这里撤销。"
              action={batches.length > 0 ? <span className="dsl-import-recent-count">共 {batches.length} 批</span> : undefined}
            />
            {batchesError ? (
              <div className="dsl-import-recent-error">
                <InlineNotice tone="error" action={<Button size="sm" variant="secondary" onClick={() => void loadBatches()}>重试</Button>}>
                  {batchesError}
                </InlineNotice>
              </div>
            ) : null}
            {batchesLoading && batches.length === 0 ? (
              <Card className="dsl-import-recent-loading"><Spinner label="正在加载导入记录…" /></Card>
            ) : null}
            {!batchesLoading && !batchesError && batches.length === 0 ? (
              <EmptyState
                icon="upload"
                title="还没有导入记录"
                description="从上方选择文件、粘贴文本或分析分享链接。识别结果会先进入预览，确认后才会写入当前学习区。"
                actionLabel="导入第一份资料"
                onAction={focusDropzone}
              />
            ) : null}
            {batches.length > 0 ? (
              <div className={cx('dsl-import-batches', batchesLoading && 'is-refreshing')} aria-busy={batchesLoading}>
                {batches.map(batch => (
                  <BatchRow
                    key={batch.id}
                    batch={batch}
                    onUndo={requestUndo}
                    onOpenReady={batch => void openReadyBatch(batch)}
                    onControl={(b, action) => void controlBatchFromHistory(b, action)}
                    controlAction={batchControlBusy?.batchId === batch.id ? batchControlBusy.action : null}
                  />
                ))}
              </div>
            ) : null}
          </section>
        </div>

        <Modal
          open={previewOpen && preview !== null}
          onClose={closePreview}
          title="核对识别结果"
          description={preview ? `${preview.sourceName} · ${formatDateTime(preview.parsedAt) || '刚刚解析'}` : undefined}
          icon="eye"
          size="xl"
          footer={preview ? (
            <div className="dsl-import-preview-foot">
              {commitError ? <InlineNotice tone="error">{commitError}</InlineNotice> : null}
              <div className="dsl-import-preview-footrow">
                <span className="dsl-import-preview-footinfo" aria-live="polite">
                  {previewBlocked
                    ? `没有可导入内容（已分析 ${preview.coverage?.analyzedChunks ?? 0}/${preview.coverage?.totalChunks ?? 0} 块）${previewFailedChunks > 0 ? '，请重试失败块' : ''}`
                    : selectedTotal > 0
                      ? `已选 ${selection.questions.size} 题 · ${selection.nodes.size} 个知识点 · ${selection.edges.size} 条关系${previewEngine ? ` · ${previewEngine.label}` : ''}`
                      : '至少选择 1 项才能导入'}
                </span>
                <Button variant="secondary" disabled={committing || previewRetryBusy} onClick={closePreview}>{previewBlocked ? '关闭' : '稍后确认'}</Button>
                {previewBlocked ? (
                  previewFailedChunks > 0 ? (
                    <Button
                      variant="primary"
                      icon="refresh"
                      loading={previewRetryBusy}
                      disabled={committing}
                      onClick={() => void retryPreviewBatch()}
                    >
                      重试失败块
                    </Button>
                  ) : null
                ) : (
                  <Button
                    variant="primary"
                    icon="check"
                    loading={committing}
                    disabled={committing || selectedTotal === 0 || previewRetryBusy}
                    onClick={() => void confirmImport()}
                  >
                    确认导入
                  </Button>
                )}
              </div>
            </div>
          ) : undefined}
        >
          {preview ? <PreviewBody preview={preview} selection={selection} onChange={setSelection} /> : null}
        </Modal>

        <Modal
          open={undoTarget !== null}
          onClose={closeUndo}
          title="撤销这次导入？"
          description={undoTarget ? `「${undoTarget.sourceName}」` : undefined}
          icon="undo"
          size="md"
          footer={(
            <>
              <Button variant="secondary" data-autofocus disabled={undoing} onClick={closeUndo}>保留</Button>
              <Button variant="danger" loading={undoing} onClick={() => void confirmUndo()}>撤销导入</Button>
            </>
          )}
        >
          {undoError ? <div className="dsl-import-undo-error"><InlineNotice tone="error">{undoError}</InlineNotice></div> : null}
          <p className="dsl-import-undo-text">
            将移除这次导入新增的题目、知识点和关系。如果其中已有作答记录或其他学习证据，系统会拒绝整批撤销并保留数据。
          </p>
        </Modal>
      </div>
    </>
  )
}
