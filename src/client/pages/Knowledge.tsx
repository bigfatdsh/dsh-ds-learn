import React from 'react'
import type { KnowledgeDeleteImpact, KnowledgeDoc, KnowledgeDocSummary } from '../../shared/types.ts'
import { api } from '../api.ts'
import { useDsl } from '../app.tsx'
import { Icon } from '../icons.tsx'
import { MathText } from '../math.tsx'
import { Badge, Button, EmptyState, InlineNotice, Modal, Spinner } from '../ui.tsx'
import css from './knowledge.css'
import { knowledgeDeleteGuidance, knowledgeDeleteSuccessToast } from './delete-state.ts'

const KIND_LABEL: Record<string, string> = { file: '文件', share: 'DeepSeek 会话', text: '粘贴文本', handout: 'AI 讲义' }

function errorText(error: any, fallback: string): string {
  return String(error?.message ?? error?.rpcError?.message ?? fallback)
}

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
  const seqRef = React.useRef(0)
  const detailSeqRef = React.useRef(0)
  const deleteSeqRef = React.useRef(0)
  const deleteLockRef = React.useRef(false)
  const spaceIdRef = React.useRef(spaceId)
  spaceIdRef.current = spaceId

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
    deleteLockRef.current = false
    setDetail(null)
    setDetailLoading(false)
    setDeleteState(null)
  }, [spaceId])

  const generateHandout = async () => {
    if (handoutBusy) return
    setHandoutBusy(true)
    try {
      const doc = await api.generateHandout(spaceId, { tag: dsl.activeTag || undefined })
      dsl.toast(`已生成讲义《${doc.title}》`, 'success')
      await load()
      await dsl.refreshSpaces()
      setDetail(doc)
    } catch (err: any) {
      dsl.toast(errorText(err, '生成讲义失败。'), 'error')
    } finally { setHandoutBusy(false) }
  }

  const openDoc = async (id: string) => {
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

  const download = (doc: KnowledgeDoc) => {
    const blob = new Blob([doc.text], { type: 'text/markdown;charset=utf-8' })
    const href = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = href
    a.download = `${doc.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) || '讲义'}.md`
    document.body.appendChild(a); a.click(); a.remove()
    window.setTimeout(() => URL.revokeObjectURL(href), 1000)
  }

  const goImport = () => dsl.navigate('import')
  const scopeLabel = dsl.activeTag || '全部标签'
  const deleteGuidance = deleteState?.impact ? knowledgeDeleteGuidance(deleteState.impact) : null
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

      <Modal open={!!detail} onClose={() => setDetail(null)} title={detail?.title ?? '资料'} icon={detail?.kind === 'handout' ? 'sparkles' : 'book'} size="lg"
        footer={detail ? <>
          <Button onClick={() => setDetail(null)}>关闭</Button>
          <Button icon="trash" variant="danger" onClick={() => openDelete(detail)}>删除资料</Button>
          <Button icon="download" variant="primary" onClick={() => download(detail)}>下载 Markdown</Button>
        </> : null}>
        {detail ? (
          <div className="dsl-kn-detail">
            <div className="dsl-kn-detail-meta">
              <Badge tone={detail.kind === 'handout' ? 'accent' : 'neutral'}>{KIND_LABEL[detail.kind] ?? detail.kind}</Badge>
              <span>标签：{detail.tags.join('、') || '无'}</span>
              {detail.importBatchId ? <span>· 来源导入批次 {detail.importBatchId}</span> : null}
              {detail.kind === 'handout' ? <span>· 由 AI 汇总当前范围生成</span> : <span>· {detail.chunkCount} 个检索片段</span>}
            </div>
            {detail.kind === 'handout' && detail.source?.note ? <div className="dsl-kn-detail-note">{String(detail.source.note)}</div> : null}
            <div className="dsl-kn-detail-body"><MathText text={detail.text} /></div>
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
