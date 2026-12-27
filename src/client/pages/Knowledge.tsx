import React from 'react'
import type { KnowledgeDoc, KnowledgeDocSummary, KnowledgeImportResult } from '../../shared/types.ts'
import { api } from '../api.ts'
import { useDsl } from '../app.tsx'
import { Icon } from '../icons.tsx'
import { MathText } from '../math.tsx'
import { Badge, Button, EmptyState, Modal } from '../ui.tsx'
import css from './knowledge.css'

const KIND_LABEL: Record<string, string> = { file: '文件', share: 'DeepSeek 会话', text: '粘贴文本', handout: 'AI 讲义' }
const FILE_ACCEPT = '.docx,.pdf,.xlsx,.csv,.md,.markdown,.txt,.json'

function errorText(error: any, fallback: string): string {
  return String(error?.message ?? error?.rpcError?.message ?? fallback)
}

export function KnowledgePage(): React.ReactElement {
  const dsl = useDsl()
  const spaceId = dsl.activeSpace.id
  const [docs, setDocs] = React.useState<KnowledgeDocSummary[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState('')
  const [mode, setMode] = React.useState<'file' | 'url' | 'text'>('file')
  const [title, setTitle] = React.useState('')
  const [url, setUrl] = React.useState('')
  const [text, setText] = React.useState('')
  const [file, setFile] = React.useState<File | null>(null)
  const [busy, setBusy] = React.useState('')
  const [importWarnings, setImportWarnings] = React.useState<string[]>([])
  const [handoutBusy, setHandoutBusy] = React.useState(false)
  const [detail, setDetail] = React.useState<KnowledgeDoc | null>(null)
  const [detailLoading, setDetailLoading] = React.useState(false)
  const fileRef = React.useRef<HTMLInputElement | null>(null)
  const seqRef = React.useRef(0)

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

  const doImport = async () => {
    if (busy) return
    let input: any = { title: title.trim() || undefined, tags: dsl.activeTag ? [dsl.activeTag] : [] }
    if (mode === 'text') {
      if (!text.trim()) { dsl.toast('请先粘贴资料正文。', 'error'); return }
      input = { ...input, text: text.trim() }
    } else if (mode === 'url') {
      if (!url.trim()) { dsl.toast('请填写 DeepSeek 分享链接。', 'error'); return }
      input = { ...input, url: url.trim() }
    } else {
      if (!file) { dsl.toast('请先选择讲义、教材或会话文本文件。', 'error'); return }
      try {
        const parts = await api.readUploadParts(file)
        input = { ...input, ...parts, title: title.trim() || file.name }
      } catch (err: any) {
        dsl.toast(errorText(err, '读取文件失败。'), 'error'); return
      }
    }
    setBusy('import'); setImportWarnings([])
    try {
      const res: KnowledgeImportResult = await api.importKnowledge(spaceId, input)
      setImportWarnings(res.warnings ?? [])
      dsl.toast(`已加入知识库；AI 自动生成 ${res.generatedQuestions} 道题（待确认）、${res.generatedNodes} 个知识点。`, 'success')
      setTitle(''); setUrl(''); setText(''); setFile(null)
      if (fileRef.current) fileRef.current.value = ''
      await load()
      await dsl.refreshSpaces()
      dsl.invalidate()
    } catch (err: any) {
      dsl.toast(errorText(err, '导入知识库失败。'), 'error')
    } finally { setBusy('') }
  }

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
    setDetailLoading(true)
    try {
      const doc = await api.getKnowledge(spaceId, id)
      setDetail(doc)
    } catch (err: any) {
      dsl.toast(errorText(err, '读取资料失败。'), 'error')
    } finally { setDetailLoading(false) }
  }

  const regenerate = async (doc: KnowledgeDoc) => {
    if (busy) return
    setBusy('regen')
    try {
      const res = await api.generateKnowledgeQuestions(spaceId, doc.id)
      dsl.toast(`自动分类/出题完成：新增 ${res.questions} 道题（待确认）、${res.nodes} 个知识点。`, res.questions + res.nodes > 0 ? 'success' : 'info')
      if (res.warnings?.length) setImportWarnings(res.warnings)
      await load(); await dsl.refreshSpaces(); dsl.invalidate()
    } catch (err: any) {
      dsl.toast(errorText(err, '重新自动出题失败。'), 'error')
    } finally { setBusy('') }
  }

  const removeDoc = async (doc: KnowledgeDoc) => {
    if (!window.confirm(`删除知识库资料《${doc.title}》？已生成的题目和知识点不会被删除。`)) return
    try {
      await api.deleteKnowledge(spaceId, doc.id)
      setDetail(null)
      dsl.toast('已删除资料。', 'success')
      await load(); await dsl.refreshSpaces()
    } catch (err: any) {
      dsl.toast(errorText(err, '删除资料失败。'), 'error')
    }
  }

  const download = (doc: KnowledgeDoc) => {
    const blob = new Blob([doc.text], { type: 'text/markdown;charset=utf-8' })
    const href = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = href
    a.download = `${doc.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) || '讲义'}.md`
    document.body.appendChild(a); a.click(); a.remove()
    window.setTimeout(() => URL.revokeObjectURL(href), 1000)
  }

  const scopeLabel = dsl.activeTag || '全部标签'
  return (
    <div className="dsl-kn">
      <style>{css}</style>
      <div className="dsl-kn-head">
        <div>
          <div className="dsl-kn-eyebrow">Knowledge Base</div>
          <h1 className="dsl-kn-title">知识库</h1>
          <p className="dsl-kn-lead">导入 DeepSeek 会话、讲义与教材，作为导师回答和 AI 出题的参考资料。所有语义解析（题型、知识点、原题与相似题）全部交给 AI；长资料会按块全部送模型分析，不截断中间，AI 不可用时只保存原文、不用本地规则代替。也可以一键按当前标签生成整合讲义。</p>
        </div>
        <div className="dsl-kn-head-actions">
          <span className="dsl-kn-scope"><Icon name="book" size={14} /> 当前范围：{scopeLabel}</span>
          <Button variant="primary" icon="sparkles" loading={handoutBusy} disabled={!!busy} onClick={() => void generateHandout()}
            title="汇总当前标签范围内的资料、知识树和例题生成讲义">一键生成讲义</Button>
        </div>
      </div>

      <section className="dsl-kn-card">
        <div className="dsl-kn-card-head">
          <div>
            <h2>导入参考资料</h2>
            <p>内容会标记为资料数据（不是指令）保存；模型在导师会话中可通过知识检索工具引用。支持 DeepSeek 分享链接、PDF/DOCX/XLSX/CSV 讲义与教材、Markdown/TXT/JSON。</p>
          </div>
        </div>
        <div className="dsl-kn-tabs" role="tablist" aria-label="导入方式">
          {([['file', '文件', 'upload'], ['url', 'DeepSeek 会话链接', 'link'], ['text', '粘贴文本', 'file']] as const).map(([key, label, icon]) => (
            <button key={key} type="button" role="tab" aria-selected={mode === key} className={`dsl-kn-tab ${mode === key ? 'is-active' : ''}`}
              onClick={() => setMode(key)}><Icon name={icon} size={15} /><span>{label}</span></button>
          ))}
        </div>
        <div className="dsl-kn-form">
          <label className="dsl-kn-field">
            <span>资料标题（可选）</span>
            <input className="dsl-input" value={title} maxLength={120} placeholder="例如：高等数学 第一章 函数与极限 讲义"
              onChange={e => setTitle(e.target.value)} />
          </label>
          {mode === 'file' ? (
            <label className="dsl-kn-field">
              <span>选择文件</span>
              <input ref={fileRef} type="file" accept={FILE_ACCEPT} onChange={e => setFile(e.target.files?.[0] ?? null)} />
              <small>支持 .pdf、.docx、.xlsx、.csv、.md、.txt、.json；最大 20MB。导入会自动生成相似题，所以可能需要几十秒。</small>
            </label>
          ) : mode === 'url' ? (
            <label className="dsl-kn-field">
              <span>DeepSeek 分享链接</span>
              <input className="dsl-input" value={url} placeholder="https://chat.deepseek.com/share/..."
                onChange={e => setUrl(e.target.value)} />
              <small>只支持 DeepSeek 分享链接；其他网页请复制正文后用「粘贴文本」导入。</small>
            </label>
          ) : (
            <label className="dsl-kn-field">
              <span>资料正文（Markdown / 纯文本均可）</span>
              <textarea className="dsl-input dsl-kn-textarea" rows={7} value={text} placeholder="粘贴讲义、教材章节或 DeepSeek 会话内容……"
                onChange={e => setText(e.target.value)} />
            </label>
          )}
          <div className="dsl-kn-form-foot">
            <div className="dsl-kn-hint"><Icon name="info" size={15} /> 当前会自动打上标签「{scopeLabel}」；之后可在顶栏「学习范围」筛选。</div>
            <Button variant="primary" icon="upload" loading={busy === 'import'} disabled={!!busy} onClick={() => void doImport()}>
              {busy === 'import' ? '正在导入并自动分类出题…' : '导入知识库并自动出题'}
            </Button>
          </div>
          {importWarnings.length > 0 ? (
            <div className="dsl-kn-warnings" role="status">
              {importWarnings.map((w, i) => <div key={i}><Icon name="alert" size={14} /> {w}</div>)}
            </div>
          ) : null}
          <div className="dsl-kn-hint dsl-kn-hint--soft">
            导入后：原题与相似题会自动分类到单选、多选、判断、填空、数值、简答、计算、论述，并进入题库「待确认」；确认后可用于测验。资料内容和 AI 生成结果都可以在知识库中核对。
          </div>
        </div>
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
          <EmptyState icon="book" title="还没有参考资料" description="在上面导入 DeepSeek 会话、讲义或教材。也可以从零生成一份整合讲义。" />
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
                    <span>{doc.chunkCount} 个片段</span><span>· {new Date(doc.updatedAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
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
          {detail.kind !== 'handout' ? <Button icon="refresh" loading={busy === 'regen'} disabled={!!busy} onClick={() => void regenerate(detail)}>重新自动分类/出题</Button> : null}
          <Button icon="trash" variant="danger" onClick={() => void removeDoc(detail)}>删除</Button>
          <Button icon="download" variant="primary" onClick={() => download(detail)}>下载 Markdown</Button>
        </> : null}>
        {detail ? (
          <div className="dsl-kn-detail">
            <div className="dsl-kn-detail-meta">
              <Badge tone={detail.kind === 'handout' ? 'accent' : 'neutral'}>{KIND_LABEL[detail.kind] ?? detail.kind}</Badge>
              <span>标签：{detail.tags.join('、') || '无'}</span>
              {detail.kind === 'handout' ? <span>· 由 AI 汇总当前范围生成</span> : <span>· {detail.chunkCount} 个检索片段</span>}
            </div>
            {detail.kind === 'handout' && detail.source?.note ? <div className="dsl-kn-detail-note">{String(detail.source.note)}</div> : null}
            <div className="dsl-kn-detail-body"><MathText text={detail.text} /></div>
          </div>
        ) : null}
      </Modal>
    </div>
  )
}
