import React from 'react'
import type { KnowledgeDeleteImpact, KnowledgeDoc, KnowledgeDocSummary } from '../../shared/types.ts'
import { api } from '../api.ts'
import { useDsl } from '../app.tsx'
import { Icon } from '../icons.tsx'
import { MathText } from '../math.tsx'
import { Badge, Button, EmptyState, InlineNotice, Modal, Spinner } from '../ui.tsx'
import css from './knowledge.css'
import { knowledgeDeleteGuidance, knowledgeDeleteSuccessToast } from './delete-state.ts'
import { saveBlobFile } from '../platform-compat.ts'

const KIND_LABEL: Record<string, string> = { file: '文件', share: 'DeepSeek 会话', text: '粘贴文本', handout: 'AI 讲义' }

function errorText(error: any, fallback: string): string {
  return String(error?.message ?? error?.rpcError?.message ?? fallback)
}

// KNOWLEDGE_EDIT_HELPERS_START
interface KnowledgeEditState {
  docId: string
  title: string
  tagsText: string
  text: string
}

interface KnowledgeEditPatch {
  title?: string
  tags?: string[]
  text?: string
}

interface KnowledgeHandoutNotice {
  warnings: string[]
  truncated: boolean
  coverageLines: string[]
  coverageText: string
}

function plainRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function knowledgeEditFromDoc(doc: KnowledgeDoc): KnowledgeEditState {
  return { docId: doc.id, title: doc.title, tagsText: doc.tags.join('，'), text: doc.text }
}

function parseKnowledgeTags(raw: string): string[] {
  const tags: string[] = []
  for (const piece of raw.split(/[,，、\r\n]+/)) {
    const tag = piece.trim()
    if (tag && !tags.includes(tag)) tags.push(tag)
  }
  return tags
}

function knowledgeEditError(edit: KnowledgeEditState): string {
  if (!edit.title.trim()) return '请填写资料标题。'
  if (!edit.text.trim()) return '资料正文不能为空，请输入 Markdown 内容。'
  return ''
}

function knowledgeEditPatch(edit: KnowledgeEditState, original: KnowledgeDoc): KnowledgeEditPatch {
  const patch: KnowledgeEditPatch = {}
  const title = edit.title.trim()
  const tags = parseKnowledgeTags(edit.tagsText)
  if (title !== original.title) patch.title = title
  if (JSON.stringify(tags) !== JSON.stringify(original.tags)) patch.tags = tags
  if (edit.text !== original.text) patch.text = edit.text
  return patch
}

function knowledgeSummaryFromDoc(doc: KnowledgeDoc): KnowledgeDocSummary {
  return {
    id: doc.id,
    spaceId: doc.spaceId,
    title: doc.title,
    kind: doc.kind,
    tags: doc.tags,
    source: doc.source,
    importBatchId: doc.importBatchId,
    chunkCount: doc.chunkCount,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  }
}

function knowledgeDocIsPageIndex(doc: Pick<KnowledgeDocSummary, 'source'> & { meta?: Record<string, unknown>; text?: string }): boolean {
  if (plainRecord(doc.source).inputMode === 'pages') return true
  if (plainRecord(doc.meta).inputMode === 'pages') return true
  const text = typeof doc.text === 'string' ? doc.text.trimStart() : ''
  return text.startsWith('【题目优先索引：') || text.startsWith('【题目索引｜非全文】')
}

function countValue(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : null
}

function knowledgeHandoutNotice(doc: { source?: Record<string, unknown>; meta?: Record<string, unknown> }): KnowledgeHandoutNotice {
  const source = plainRecord(doc.source)
  const meta = plainRecord(doc.meta)
  const warnings: string[] = []
  for (const raw of [
    ...(Array.isArray(meta.warnings) ? meta.warnings : []),
    ...(Array.isArray(source.warnings) ? source.warnings : []),
  ]) {
    const warning = typeof raw === 'string' ? raw.trim() : ''
    if (warning && !warnings.includes(warning)) warnings.push(warning)
  }
  const coverage = plainRecord(meta.coverage)
  const docs = plainRecord(coverage.docs)
  const nodes = plainRecord(coverage.nodes)
  const questions = plainRecord(coverage.questions)
  const limits = plainRecord(coverage.limits)
  const coverageLines: string[] = []
  let gap = false

  const docsTotal = countValue(docs.total)
  const docsIncluded = countValue(docs.included)
  if (docsTotal !== null && docsIncluded !== null && (docsTotal > 0 || docsIncluded > 0)) {
    let line = `资料：纳入 ${docsIncluded}/${docsTotal} 份`
    const partial = countValue(docs.partial) ?? 0
    const omitted = countValue(docs.omitted) ?? 0
    if (partial > 0) line += `，节选 ${partial} 份`
    if (omitted > 0) line += `，未纳入 ${omitted} 份`
    coverageLines.push(line)
    if (docsIncluded < docsTotal) gap = true
  }
  const nodesTotal = countValue(nodes.total)
  const nodesIncluded = countValue(nodes.included)
  if (nodesTotal !== null && nodesIncluded !== null && (nodesTotal > 0 || nodesIncluded > 0)) {
    coverageLines.push(`知识点：纳入 ${nodesIncluded}/${nodesTotal} 个`)
    if (nodesIncluded < nodesTotal) gap = true
  }
  const questionsTotal = countValue(questions.total)
  const questionsIncluded = countValue(questions.included)
  if (questionsTotal !== null && questionsIncluded !== null && (questionsTotal > 0 || questionsIncluded > 0)) {
    coverageLines.push(`例题：纳入 ${questionsIncluded}/${questionsTotal} 道`)
    if (questionsIncluded < questionsTotal) gap = true
  }
  const perDocChars = countValue(limits.perDocChars)
  const materialCorpusChars = countValue(limits.materialCorpusChars)
  if (perDocChars !== null || materialCorpusChars !== null) {
    const parts: string[] = []
    if (perDocChars !== null) parts.push(`每份 ${perDocChars} 字`)
    if (materialCorpusChars !== null) parts.push(`资料合计 ${materialCorpusChars} 字`)
    coverageLines.push(`长度上限：${parts.join('、')}`)
  }
  const truncated = source.truncated === true || meta.truncated === true || gap
  return { warnings, truncated, coverageLines, coverageText: coverageLines.join('；') }
}
// KNOWLEDGE_EDIT_HELPERS_END

interface KnowledgeDeleteState {
  doc: KnowledgeDoc
  impact: KnowledgeDeleteImpact | null
  loading: boolean
  error: string
  deleting: boolean
  restoreDetail: boolean
}

/**
 * Knowledge base is a viewer/consumer of imported sources now. All ingestion (files, links,
 * pasted text → full source document + question bank + knowledge tree proposals) happens
 * in the unified Import Center, so there is exactly one preview/commit/undo lifecycle.
 */
export function KnowledgePage(): React.ReactElement {
  const dsl = useDsl()
  const spaceId = dsl.activeSpace.id
  const [docs, setDocs] = React.useState<KnowledgeDocSummary[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState('')
  const [detail, setDetail] = React.useState<KnowledgeDoc | null>(null)
  const [detailLoading, setDetailLoading] = React.useState(false)
  const [handoutBusy, setHandoutBusy] = React.useState(false)
  const [deleteState, setDeleteState] = React.useState<KnowledgeDeleteState | null>(null)
  const [editing, setEditing] = React.useState<KnowledgeEditState | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [editError, setEditError] = React.useState('')
  const seqRef = React.useRef(0)
  const detailSeqRef = React.useRef(0)
  const deleteSeqRef = React.useRef(0)
  const deleteLockRef = React.useRef(false)
  const saveSeqRef = React.useRef(0)
  const saveLockRef = React.useRef(false)
  const detailActiveRef = React.useRef(false)
  const spaceIdRef = React.useRef(spaceId)
  spaceIdRef.current = spaceId
  detailActiveRef.current = detail !== null || detailLoading || editing !== null

  const load = React.useCallback(async () => {
    const seq = ++seqRef.current
    setLoading(true); setError('')
    try {
      const list = await api.listKnowledge(spaceId)
      if (seq !== seqRef.current) return
      setDocs(Array.isArray(list) ? list : [])
    } catch (err: any) {
      if (seq !== seqRef.current) return
      setError(errorText(err, '加载知识库失败。'))
    } finally {
      if (seq === seqRef.current) setLoading(false)
    }
  }, [spaceId])

  React.useEffect(() => { void load() }, [load, dsl.activeTag, dsl.refreshKey])

  React.useEffect(() => {
    detailSeqRef.current += 1
    deleteSeqRef.current += 1
    saveSeqRef.current += 1
    deleteLockRef.current = false
    saveLockRef.current = false
    setDetail(null)
    setDetailLoading(false)
    setDeleteState(null)
    setEditing(null)
    setSaving(false)
    setEditError('')
    return () => {
      detailSeqRef.current += 1
      saveSeqRef.current += 1
      saveLockRef.current = false
    }
  }, [spaceId])

  const generateHandout = async () => {
    if (handoutBusy) return
    setHandoutBusy(true)
    try {
      const doc = await api.generateHandout(spaceId, { tag: dsl.activeTag || undefined })
      dsl.toast(`已生成讲义《${doc.title}》`, 'success')
      await load()
      await dsl.refreshSpaces()
      if (!detailActiveRef.current) setDetail(doc)
    } catch (err: any) {
      dsl.toast(errorText(err, '生成讲义失败。'), 'error')
    } finally { setHandoutBusy(false) }
  }

  const openDoc = async (id: string) => {
    if (saveLockRef.current) return
    saveSeqRef.current += 1
    setEditing(null)
    setSaving(false)
    setEditError('')
    const seq = ++detailSeqRef.current
    const requestSpaceId = spaceId
    setDetailLoading(true)
    try {
      const doc = await api.getKnowledge(requestSpaceId, id)
      if (seq !== detailSeqRef.current || spaceIdRef.current !== requestSpaceId) return
      setDetail(doc)
    } catch (err: any) {
      if (seq !== detailSeqRef.current || spaceIdRef.current !== requestSpaceId) return
      dsl.toast(errorText(err, '读取资料失败。'), 'error')
    } finally { if (seq === detailSeqRef.current) setDetailLoading(false) }
  }

  React.useEffect(() => {
    if (!editing) return
    document.getElementById('dsl-kn-edit-title')?.focus({ preventScroll: true })
  }, [editing?.docId])

  const beginEdit = () => {
    if (!detail || saving || saveLockRef.current) return
    setEditing(knowledgeEditFromDoc(detail))
    setEditError('')
  }

  const cancelEdit = () => {
    if (saving || saveLockRef.current) return
    setEditing(null)
    setEditError('')
  }

  const closeDetail = () => {
    if (saving || saveLockRef.current) return
    if (editing) {
      cancelEdit()
      return
    }
    setDetail(null)
  }

  const saveEdit = async () => {
    const target = editing
    const original = detail
    if (!target || !original || original.id !== target.docId || saving || saveLockRef.current) return
    const validation = knowledgeEditError(target)
    if (validation) {
      setEditError(validation)
      return
    }
    const patch = knowledgeEditPatch(target, original)
    if (Object.keys(patch).length === 0) {
      setEditing(null)
      setEditError('')
      dsl.toast('没有需要保存的修改。', 'info')
      return
    }
    const seq = ++saveSeqRef.current
    const requestSpaceId = spaceId
    saveLockRef.current = true
    setSaving(true)
    setEditError('')
    try {
      const updated = await api.updateKnowledge(requestSpaceId, target.docId, patch)
      if (seq !== saveSeqRef.current || spaceIdRef.current !== requestSpaceId) return
      if (!updated || updated.id !== target.docId) {
        throw new Error('保存结果与当前资料不一致，请刷新后重试。')
      }
      saveLockRef.current = false
      setSaving(false)
      setDetail(prev => prev && prev.id === updated.id ? updated : prev)
      setEditing(prev => prev && prev.docId === updated.id ? null : prev)
      setEditError('')
      setDocs(prev => prev.map(doc => doc.id === updated.id ? knowledgeSummaryFromDoc(updated) : doc))
      dsl.toast(`已保存资料，共 ${updated.chunkCount} 个检索片段。`, 'success')
      await load()
    } catch (err: any) {
      if (seq !== saveSeqRef.current || spaceIdRef.current !== requestSpaceId) return
      saveLockRef.current = false
      setSaving(false)
      setEditError(errorText(err, '保存资料失败，请重试。'))
    }
  }

  const loadDeleteImpact = React.useCallback((doc: KnowledgeDoc, restoreDetail: boolean) => {
    const seq = ++deleteSeqRef.current
    const requestSpaceId = spaceId
    setDeleteState({ doc, impact: null, loading: true, error: '', deleting: false, restoreDetail })
    api.getKnowledgeDeleteImpact(requestSpaceId, doc.id).then(impact => {
      if (seq !== deleteSeqRef.current || spaceIdRef.current !== requestSpaceId) return
      if (!impact || impact.docId !== doc.id) {
        setDeleteState(prev => prev && prev.doc.id === doc.id
          ? { ...prev, loading: false, error: '删除影响数据与当前资料不一致，请重试检查。' }
          : prev)
        return
      }
      setDeleteState(prev => prev && prev.doc.id === doc.id
        ? { ...prev, impact, loading: false, error: '' }
        : prev)
    }).catch((err: any) => {
      if (seq !== deleteSeqRef.current || spaceIdRef.current !== requestSpaceId) return
      setDeleteState(prev => prev && prev.doc.id === doc.id
        ? { ...prev, loading: false, error: errorText(err, '读取知识库删除影响失败，请重试。') }
        : prev)
    })
  }, [spaceId])

  const openDelete = React.useCallback((doc: KnowledgeDoc) => {
    if (deleteLockRef.current) return
    detailSeqRef.current += 1
    setDetail(null)
    loadDeleteImpact(doc, true)
  }, [loadDeleteImpact])

  const retryDeleteImpact = React.useCallback(() => {
    if (!deleteState || deleteState.loading || deleteState.deleting || deleteLockRef.current) return
    loadDeleteImpact(deleteState.doc, deleteState.restoreDetail)
  }, [deleteState, loadDeleteImpact])

  const closeDelete = React.useCallback(() => {
    if (deleteState?.deleting || deleteLockRef.current) return
    const restore = deleteState?.restoreDetail ? deleteState.doc : null
    deleteSeqRef.current += 1
    setDeleteState(null)
    if (restore) setDetail(restore)
  }, [deleteState])

  const confirmDelete = React.useCallback(async () => {
    const target = deleteState
    if (!target || !target.impact || target.loading || target.deleting || deleteLockRef.current) return
    if (!knowledgeDeleteGuidance(target.impact).allowed) return
    const seq = deleteSeqRef.current
    const requestSpaceId = spaceId
    deleteLockRef.current = true
    setDeleteState(prev => prev && prev.doc.id === target.doc.id ? { ...prev, deleting: true, error: '' } : prev)
    try {
      const result = await api.deleteKnowledge(requestSpaceId, target.doc.id)
      if (seq !== deleteSeqRef.current || spaceIdRef.current !== requestSpaceId) return
      if (!result || result.ok !== true) throw new Error('删除结果异常，请刷新知识库后确认。')
      deleteSeqRef.current += 1
      setDeleteState(null)
      setDetail(prev => prev && prev.id === target.doc.id ? null : prev)
      setDocs(prev => prev.filter(doc => doc.id !== target.doc.id))
      // The destructive request is finished and its dialog is closed. Let a
      // second delete start while the list/spaces refresh continues; load()
      // uses seqRef so an older refresh cannot overwrite a newer result.
      deleteLockRef.current = false
      dsl.toast(knowledgeDeleteSuccessToast(result), 'success')
      await load()
      await dsl.refreshSpaces()
    } catch (err: any) {
      if (seq === deleteSeqRef.current && spaceIdRef.current === requestSpaceId) {
        deleteLockRef.current = false
        setDeleteState(prev => prev && prev.doc.id === target.doc.id
          ? { ...prev, deleting: false, error: errorText(err, '删除资料失败，请重试。') }
          : prev)
      }
    }
  }, [deleteState, dsl, load, spaceId])

  const download = async (doc: KnowledgeDoc) => {
    try {
      const blob = new Blob([doc.text], { type: 'text/markdown;charset=utf-8' })
      const filename = `${doc.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) || '讲义'}.md`
      const result = await saveBlobFile({ filename, blob, mime: 'text/markdown;charset=utf-8' })
      if (result.status === 'cancelled') {
        dsl.toast(result.message, 'info')
        return
      }
      if (result.status === 'unsupported') throw new Error(result.message)
      dsl.toast(result.message, 'success')
    } catch (error) {
      dsl.toast(`下载讲义失败：${errorText(error, '请重试。')}`, 'error')
    }
  }

  const goImport = () => dsl.navigate('import')
  const scopeLabel = dsl.activeTag || '全部标签'
  const deleteGuidance = deleteState?.impact ? knowledgeDeleteGuidance(deleteState.impact) : null
  const pageIndex = detail ? knowledgeDocIsPageIndex(detail) : false
  const handoutNotice = detail?.kind === 'handout' ? knowledgeHandoutNotice(detail) : null
  return (
    <div className="dsl-kn">
      <style>{css}</style>
      <div className="dsl-kn-head">
        <div>
          <div className="dsl-kn-eyebrow">Knowledge Base</div>
          <h1 className="dsl-kn-title">知识库</h1>
          <p className="dsl-kn-lead">这里管理已经导入的资料，并作为导师回答和 AI 出题的参考语料。所有资料的原始导入统一在<strong>导入中心</strong>完成。v0.10.0 起采用题目优先关键路径：AI 逐页/逐块提取题目与材料已有答案 → 预览确认 → 提交；v0.12.0 起提交后会自动分类、双解补答并按原题生成相似题（可在导入中心查看进度）。全文转写、知识点/关系、答案区匹配仍未自动执行。</p>
        </div>
        <div className="dsl-kn-head-actions">
          <span className="dsl-kn-scope"><Icon name="book" size={14} /> 当前范围：{scopeLabel}</span>
          <div className="dsl-kn-head-buttons">
            <Button variant="secondary" icon="upload" onClick={goImport} title="导入中心是唯一导入入口">去导入中心导入资料</Button>
            <Button variant="primary" icon="sparkles" loading={handoutBusy} onClick={() => void generateHandout()}
              title="汇总当前标签范围内的资料、知识树和例题生成讲义">一键生成讲义</Button>
          </div>
        </div>
      </div>

      <section className="dsl-kn-card">
        <div className="dsl-kn-card-head">
          <div>
            <h2>统一导入说明</h2>
            <p>导入中心一次提交会保存<strong>知识库资料</strong>与<strong>题库题目</strong>（含材料已有答案）；文本导入保留原文与分块，页面导入的正文是明确标注的题目索引/无题说明，不是完整原文。v0.12.0 起提交后会自动进行学科/题型分类、双解补答与相似题生成；全文转写、知识点/关系抽取、答案区/知识库匹配仍在关键路径之外。旧批次中已有的答案校验或知识点数据仍可查看。一次导入对应一个批次，可在导入中心整批撤销。</p>
          </div>
          <Button variant="secondary" icon="upload" onClick={goImport}>去导入中心</Button>
        </div>
        <div className="dsl-kn-hint"><Icon name="info" size={15} /> 知识库页面不再单独接收导入，避免同一份材料出现两套流程和两套历史。需要重新分析资料时，请到导入中心重新导入或在该批次中重试。</div>
      </section>

      <section className="dsl-kn-card">
        <div className="dsl-kn-card-head">
          <div>
            <h2>当前范围的资料 <span className="dsl-kn-count">{docs.length}</span></h2>
            <p>标签「{scopeLabel}」下的资料；生成讲义会汇总这里的资料、该范围的知识树与例题。</p>
          </div>
          <Button variant="ghost" icon="refresh" onClick={() => void load()} loading={loading}>刷新</Button>
        </div>
        {error ? <div className="dsl-kn-error" role="alert"><Icon name="alert" size={15} /> {error}</div> : null}
        {loading && docs.length === 0 ? <div className="dsl-kn-loading"><span className="dsl-spinner" /> 正在读取知识库…</div> : null}
        {!loading && !error && docs.length === 0 ? (
          <EmptyState icon="book" title="还没有参考资料" description="从导入中心导入 DeepSeek 会话、讲义、教材或粘贴文本；导入确认后资料会出现在这里。" actionLabel="去导入中心" onAction={goImport} />
        ) : null}
        {docs.length > 0 ? (
          <div className="dsl-kn-list">
            {docs.map(doc => (
              <div key={doc.id} className="dsl-kn-row">
                <div className="dsl-kn-row-main">
                  <div className="dsl-kn-row-title"><Icon name={doc.kind === 'handout' ? 'sparkles' : 'file'} size={16} /> {doc.title}</div>
                  <div className="dsl-kn-row-meta">
                    <Badge tone={doc.kind === 'handout' ? 'accent' : 'neutral'}>{KIND_LABEL[doc.kind] ?? doc.kind}</Badge>
                    {knowledgeDocIsPageIndex(doc) ? (
                      <Badge tone="neutral" icon="book" title="页面模式导入的正文是题目索引/无题说明，不是资料全文">题目索引（非全文）</Badge>
                    ) : null}
                    {doc.kind === 'handout' && knowledgeHandoutNotice(doc).truncated ? (
                      <Badge tone="warning" icon="alert" title="生成时部分来源被节选或未纳入，打开讲义查看详情">覆盖不完整</Badge>
                    ) : null}
                    {doc.tags.map(t => <span key={t} className="dsl-kn-tag">{t}</span>)}
                    <span>{doc.chunkCount} 个片段</span>
                    {doc.importBatchId ? <span>· 导入批次 {doc.importBatchId.slice(-8)}</span> : null}
                    <span>· {new Date(doc.updatedAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                  </div>
                </div>
                <div className="dsl-kn-row-actions">
                  <Button size="sm" variant="secondary" icon="eye" disabled={detailLoading} onClick={() => void openDoc(doc.id)}>查看</Button>
                </div>
              </div>
            ))}
          </div>
        ) : null}
      </section>

      <Modal open={!!detail} onClose={closeDetail} title={detail?.title ?? '资料'} icon={detail?.kind === 'handout' ? 'sparkles' : 'book'} size="lg"
        footer={detail ? (editing ? <>
          <Button variant="secondary" onClick={cancelEdit} disabled={saving}>取消</Button>
          <Button variant="primary" icon="check" loading={saving} disabled={saving} onClick={() => void saveEdit()}>保存修改</Button>
        </> : <>
          <Button onClick={closeDetail}>关闭</Button>
          <Button icon="edit" variant="secondary" onClick={beginEdit}>编辑资料</Button>
          <Button icon="trash" variant="danger" onClick={() => openDelete(detail)}>删除资料</Button>
          <Button icon="download" variant="primary" onClick={() => { void download(detail) }}>下载 Markdown</Button>
        </>) : null}>
        {detail ? (
          <div className="dsl-kn-detail">
            <div className="dsl-kn-detail-meta">
              <Badge tone={detail.kind === 'handout' ? 'accent' : 'neutral'}>{KIND_LABEL[detail.kind] ?? detail.kind}</Badge>
              {pageIndex ? <Badge tone="warning" icon="book" title="页面模式导入：正文是题目索引/无题说明，不是资料全文">题目索引（非全文）</Badge> : null}
              <span>标签：{detail.tags.join('、') || '无'}</span>
              {detail.importBatchId ? <span>· 来源导入批次 {detail.importBatchId}</span> : null}
              {detail.kind === 'handout' ? <span>· 由 AI 汇总当前范围生成</span> : null}
              <span>· {detail.chunkCount} 个检索片段</span>
            </div>
            {detail.kind === 'handout' && detail.source?.note ? <div className="dsl-kn-detail-note">{String(detail.source.note)}</div> : null}
            {handoutNotice && handoutNotice.warnings.length > 0 ? (
              <div className="dsl-kn-warnings" role="status">
                {handoutNotice.warnings.map((warning, index) => (
                  <div key={`${index}-${warning}`}><Icon name="alert" size={14} /><span>{warning}</span></div>
                ))}
              </div>
            ) : null}
            {handoutNotice && handoutNotice.truncated ? (
              <InlineNotice tone="warn" icon="alert">
                本讲义覆盖不完整：部分资料、知识点或例题仅节选或未纳入，请查看上方提示并结合原文核对。
              </InlineNotice>
            ) : null}
            {handoutNotice && handoutNotice.coverageText ? (
              <div className="dsl-kn-detail-note"><strong>覆盖情况：</strong>{handoutNotice.coverageText}</div>
            ) : null}
            {editing ? (
              <div className="dsl-kn-edit">
                <div className="dsl-kn-edit-field">
                  <label htmlFor="dsl-kn-edit-title">标题</label>
                  <input
                    id="dsl-kn-edit-title"
                    className="dsl-kn-edit-input"
                    value={editing.title}
                    onChange={event => setEditing(prev => prev ? { ...prev, title: event.target.value } : prev)}
                    disabled={saving}
                    maxLength={240}
                  />
                </div>
                <div className="dsl-kn-edit-field">
                  <label htmlFor="dsl-kn-edit-tags">标签</label>
                  <input
                    id="dsl-kn-edit-tags"
                    className="dsl-kn-edit-input"
                    value={editing.tagsText}
                    onChange={event => setEditing(prev => prev ? { ...prev, tagsText: event.target.value } : prev)}
                    disabled={saving}
                    placeholder="用逗号、顿号或换行分隔；留空表示无标签"
                  />
                  <div className="dsl-kn-edit-hint">保存后会用于知识库筛选和讲义生成范围。</div>
                </div>
                {pageIndex ? (
                  <InlineNotice tone="info" icon="info">
                    这是页面模式/题目索引资料：正文仅为题目索引或无题说明，不是资料全文。请保留开头的索引说明；保存后仍按题目索引口径处理，检索片段会带【题目索引｜非全文】标记，不会变成全文。
                  </InlineNotice>
                ) : null}
                <div className="dsl-kn-edit-field">
                  <div className="dsl-kn-edit-label-row">
                    <label htmlFor="dsl-kn-edit-text">Markdown 正文</label>
                    <span>{editing.text.length} 字符</span>
                  </div>
                  <textarea
                    id="dsl-kn-edit-text"
                    className="dsl-kn-edit-textarea"
                    value={editing.text}
                    onChange={event => setEditing(prev => prev ? { ...prev, text: event.target.value } : prev)}
                    disabled={saving}
                    rows={16}
                    spellCheck={false}
                    placeholder="支持 Markdown 与 $LaTeX$ 公式"
                  />
                  <div className="dsl-kn-edit-hint">保存正文会重建检索片段，并清理引用该资料的答案出处引用；题目和答案正文不会被删除。</div>
                </div>
                {editError ? <InlineNotice tone="error" icon="alert">{editError}</InlineNotice> : null}
              </div>
            ) : (
              <div className="dsl-kn-detail-body"><MathText text={detail.text} /></div>
            )}
          </div>
        ) : null}
      </Modal>

      {deleteState ? (
        <Modal
          open
          onClose={closeDelete}
          title="永久删除知识库资料？"
          description="删除后无法恢复。请先确认影响范围。"
          icon="trash"
          size="md"
          footer={(
            <>
              <Button variant="secondary" data-autofocus disabled={deleteState.deleting} onClick={closeDelete}>取消</Button>
              {!deleteState.impact && !deleteState.loading ? (
                <Button variant="secondary" icon="refresh" disabled={deleteState.deleting} onClick={retryDeleteImpact}>重试检查</Button>
              ) : null}
              {deleteGuidance ? (
                <Button
                  variant="danger"
                  icon="trash"
                  loading={deleteState.deleting}
                  disabled={!deleteGuidance.allowed || deleteState.deleting}
                  title={!deleteGuidance.allowed ? deleteGuidance.blockers[0] : undefined}
                  onClick={() => void confirmDelete()}
                >
                  {deleteState.error ? '重试删除' : '确认永久删除'}
                </Button>
              ) : null}
            </>
          )}
        >
          <div className="dsl-kn-delete">
            <div className="dsl-kn-delete-doc">
              <span className="dsl-kn-delete-label">资料</span>
              <p className="dsl-kn-delete-title" title={deleteState.doc.title}>{deleteState.doc.title || '（未命名资料）'}</p>
            </div>
            {deleteState.loading ? <Spinner label="正在检查删除影响…" /> : null}
            {deleteState.error ? <InlineNotice tone="error" icon="alert">{deleteState.error}</InlineNotice> : null}
            {deleteGuidance ? (
              <>
                <div className="dsl-kn-delete-stats" aria-label="删除影响">
                  <div className="dsl-kn-delete-stat">
                    <span>分块数</span>
                    <strong>{deleteGuidance.chunks}</strong>
                  </div>
                  <div className="dsl-kn-delete-stat">
                    <span>答案出处引用</span>
                    <strong>{deleteGuidance.answerRefs}</strong>
                  </div>
                </div>
                <InlineNotice tone="info" icon="book">{deleteGuidance.retentionNotice}</InlineNotice>
                <InlineNotice tone={deleteGuidance.answerRefs > 0 ? 'warn' : 'info'} icon="link">
                  {deleteGuidance.answerRefNotice}
                </InlineNotice>
                {!deleteGuidance.allowed ? (
                  <InlineNotice tone="error" icon="alert">
                    <div className="dsl-kn-delete-blockers">
                      <strong>当前资料不能删除：</strong>
                      <ul>
                        {deleteGuidance.blockers.map((blocker, index) => <li key={index}>{blocker}</li>)}
                      </ul>
                    </div>
                  </InlineNotice>
                ) : null}
              </>
            ) : null}
          </div>
        </Modal>
      ) : null}
    </div>
  )
}
