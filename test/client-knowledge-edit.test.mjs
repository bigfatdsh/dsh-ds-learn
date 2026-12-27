import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const here = path.dirname(fileURLToPath(import.meta.url))
const pagesDir = path.join(here, '..', 'src', 'client', 'pages')
const knowledge = fs.readFileSync(path.join(pagesDir, 'Knowledge.tsx'), 'utf8')
const knowledgeCss = fs.readFileSync(path.join(pagesDir, 'knowledge.css'), 'utf8')

// Execute the pure editing helpers directly from Knowledge.tsx.
const helperStart = knowledge.indexOf('// KNOWLEDGE_EDIT_HELPERS_START')
const helperEnd = knowledge.indexOf('// KNOWLEDGE_EDIT_HELPERS_END')
assert.ok(helperStart >= 0 && helperEnd > helperStart, 'knowledge helper markers exist')
const helperSource = `${knowledge.slice(helperStart, helperEnd)}
export {
  knowledgeEditFromDoc, parseKnowledgeTags, knowledgeEditError, knowledgeEditPatch,
  knowledgeSummaryFromDoc, knowledgeDocIsPageIndex, knowledgeHandoutNotice,
}
`
const helperJs = ts.transpileModule(helperSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
const helperExports = {}
new Function('exports', 'module', helperJs)(helperExports, { exports: helperExports })
const {
  knowledgeEditFromDoc, parseKnowledgeTags, knowledgeEditError, knowledgeEditPatch,
  knowledgeSummaryFromDoc, knowledgeDocIsPageIndex, knowledgeHandoutNotice,
} = helperExports

const baseDoc = {
  id: 'doc-1',
  spaceId: 'space-1',
  title: '资料标题',
  kind: 'text',
  tags: ['math', '代数'],
  source: { kind: 'file', fileName: 'notes.md', inputMode: 'text' },
  importBatchId: 'batch-1',
  chunkCount: 2,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  text: '# 标题\n\n正文第一段。',
  meta: { chunkCount: 2, inputMode: 'text' },
}

test('edit state is created from the current document and validates title/body', () => {
  const edit = knowledgeEditFromDoc(baseDoc)
  assert.deepEqual(edit, {
    docId: 'doc-1',
    title: '资料标题',
    tagsText: 'math，代数',
    text: '# 标题\n\n正文第一段。',
  })
  assert.equal(knowledgeEditError(edit), '')
  assert.match(knowledgeEditError({ ...edit, title: '   ' }), /请填写资料标题/)
  for (const text of ['', '   ', '\n\t']) {
    assert.match(knowledgeEditError({ ...edit, text }), /资料正文不能为空/)
  }
})

test('tag parsing and edit patches trim, dedupe and only send changed fields', () => {
  assert.deepEqual(parseKnowledgeTags('math, 代数，几何、math\n新标签'), ['math', '代数', '几何', '新标签'])
  assert.deepEqual(parseKnowledgeTags(' ,，、 \n '), [])
  const edit = knowledgeEditFromDoc(baseDoc)
  assert.deepEqual(knowledgeEditPatch(edit, baseDoc), {})
  assert.deepEqual(knowledgeEditPatch({ ...edit, text: '# 更新正文' }, baseDoc), { text: '# 更新正文' })
  assert.deepEqual(
    knowledgeEditPatch({ ...edit, title: '  新标题  ', tagsText: 'a, b' }, baseDoc),
    { title: '新标题', tags: ['a', 'b'] },
  )
  assert.deepEqual(knowledgeEditPatch({ ...edit, tagsText: '' }, baseDoc), { tags: [] })
})

test('saved documents become list summaries without leaking full text', () => {
  const summary = knowledgeSummaryFromDoc({ ...baseDoc, chunkCount: 5 })
  assert.equal(summary.id, 'doc-1')
  assert.equal(summary.chunkCount, 5)
  assert.equal(summary.title, '资料标题')
  assert.equal('text' in summary, false)
  assert.equal('meta' in summary, false)
})

test('page-mode markers are recognized from source, meta or text prefix', () => {
  assert.equal(knowledgeDocIsPageIndex({ source: { inputMode: 'pages' } }), true)
  assert.equal(knowledgeDocIsPageIndex({ source: {}, meta: { inputMode: 'pages' } }), true)
  assert.equal(knowledgeDocIsPageIndex({ source: {}, text: '  【题目优先索引：未转写】\n\n题目' }), true)
  assert.equal(knowledgeDocIsPageIndex({ source: {}, text: '【题目索引｜非全文】\n分块' }), true)
  assert.equal(knowledgeDocIsPageIndex({ source: { inputMode: 'text' }, text: '# 普通资料' }), false)
  assert.equal(knowledgeDocIsPageIndex({ source: {} }), false)
})

test('handout notices expose warnings, truncated flags and readable coverage', () => {
  const notice = knowledgeHandoutNotice({
    source: { warnings: ['共享提示', '资料 A 已节选'], truncated: true, inputMode: 'pages' },
    meta: {
      warnings: ['字段截断提示', '共享提示'],
      coverage: {
        docs: { total: 3, included: 2, partial: 1, omitted: 1 },
        nodes: { total: 5, included: 3 },
        questions: { total: 8, included: 6 },
        limits: { perDocChars: 9000, materialCorpusChars: 30000 },
      },
    },
  })
  assert.deepEqual(notice.warnings, ['字段截断提示', '共享提示', '资料 A 已节选'])
  assert.equal(notice.truncated, true)
  assert.deepEqual(notice.coverageLines, [
    '资料：纳入 2/3 份，节选 1 份，未纳入 1 份',
    '知识点：纳入 3/5 个',
    '例题：纳入 6/8 道',
    '长度上限：每份 9000 字、资料合计 30000 字',
  ])
  assert.equal(
    notice.coverageText,
    '资料：纳入 2/3 份，节选 1 份，未纳入 1 份；知识点：纳入 3/5 个；例题：纳入 6/8 道；长度上限：每份 9000 字、资料合计 30000 字',
  )

  const complete = knowledgeHandoutNotice({
    source: { warnings: [] },
    meta: { warnings: [], truncated: false, coverage: { docs: { total: 2, included: 2 }, nodes: { total: 0, included: 0 } } },
  })
  assert.equal(complete.truncated, false)
  assert.deepEqual(complete.warnings, [])
  assert.deepEqual(complete.coverageLines, ['资料：纳入 2/2 份'])
  const sourceFlag = knowledgeHandoutNotice({ source: { truncated: true }, meta: {} })
  assert.equal(sourceFlag.truncated, true)
})

test('Knowledge editor wires validation, save patch, busy states and success updates', () => {
  const start = knowledge.indexOf('const saveEdit = async () => {')
  const end = knowledge.indexOf('const loadDeleteImpact', start)
  assert.ok(start >= 0 && end > start)
  const block = knowledge.slice(start, end)
  assert.match(block, /const validation = knowledgeEditError\(target\)[\s\S]*?setEditError\(validation\)[\s\S]*?return/)
  assert.match(block, /const patch = knowledgeEditPatch\(target, original\)/)
  assert.match(block, /if \(Object\.keys\(patch\)\.length === 0\)[\s\S]*?setEditing\(null\)[\s\S]*?没有需要保存的修改/)
  assert.match(block, /saveLockRef\.current = true[\s\S]*?setSaving\(true\)/)
  assert.match(block, /api\.updateKnowledge\(requestSpaceId, target\.docId, patch\)/)
  assert.match(block, /if \(seq !== saveSeqRef\.current \|\| spaceIdRef\.current !== requestSpaceId\) return/)
  assert.match(block, /setDetail\(prev => prev && prev\.id === updated\.id \? updated : prev\)/)
  assert.match(block, /setEditing\(prev => prev && prev\.docId === updated\.id \? null : prev\)/)
  assert.match(block, /setDocs\(prev => prev\.map\(doc => doc\.id === updated\.id \? knowledgeSummaryFromDoc\(updated\) : doc\)\)/)
  assert.match(block, /dsl\.toast\(`已保存资料，共 \$\{updated\.chunkCount\} 个检索片段。`, 'success'\)/)
  assert.match(block, /await load\(\)/)
  assert.match(block, /setEditError\(errorText\(err, '保存资料失败，请重试。'\)\)/)

  assert.match(knowledge, /<Modal open=\{!!detail\} onClose=\{closeDetail\}/)
  assert.match(knowledge, /editing \? <>\s*<Button variant="secondary" onClick=\{cancelEdit\} disabled=\{saving\}>取消<\/Button>\s*<Button variant="primary" icon="check" loading=\{saving\} disabled=\{saving\} onClick=\{\(\) => void saveEdit\(\)\}>保存修改<\/Button>/)
  assert.match(knowledge, /<Button icon="edit" variant="secondary" onClick=\{beginEdit\}>编辑资料<\/Button>/)
  assert.match(knowledge, /<textarea[\s\S]*?id="dsl-kn-edit-text"[\s\S]*?disabled=\{saving\}/)
  assert.match(knowledge, /<input[\s\S]*?id="dsl-kn-edit-title"[\s\S]*?disabled=\{saving\}/)
  assert.match(knowledge, /setEditing\(knowledgeEditFromDoc\(detail\)\)/)
  assert.match(knowledge, /document\.getElementById\('dsl-kn-edit-title'\)\?\.focus/)
})

test('cancel restores the saved view and leaving edit never saves; stale/space guards are present', () => {
  const cancelStart = knowledge.indexOf('const cancelEdit = () => {')
  const cancelEnd = knowledge.indexOf('const closeDetail = () => {', cancelStart)
  assert.ok(cancelStart >= 0 && cancelEnd > cancelStart)
  const cancelBlock = knowledge.slice(cancelStart, cancelEnd)
  assert.match(cancelBlock, /if \(saving \|\| saveLockRef\.current\) return/)
  assert.match(cancelBlock, /setEditing\(null\)[\s\S]*?setEditError\(''\)/)
  assert.doesNotMatch(cancelBlock, /api\./)

  const closeStart = cancelEnd
  const closeEnd = knowledge.indexOf('const saveEdit = async () => {', closeStart)
  const closeBlock = knowledge.slice(closeStart, closeEnd)
  assert.match(closeBlock, /if \(saving \|\| saveLockRef\.current\) return/)
  assert.match(closeBlock, /if \(editing\) \{[\s\S]*?cancelEdit\(\)[\s\S]*?return/)
  assert.match(closeBlock, /setDetail\(null\)/)

  assert.match(knowledge, /editing \? \([\s\S]*?<MathText text=\{detail\.text\} \/>/)
  assert.match(knowledge, /saveSeqRef\.current \+= 1[\s\S]*?saveLockRef\.current = false[\s\S]*?setEditing\(null\)[\s\S]*?setSaving\(false\)/)
  assert.match(knowledge, /return \(\) => \{[\s\S]*?detailSeqRef\.current \+= 1[\s\S]*?saveSeqRef\.current \+= 1[\s\S]*?saveLockRef\.current = false/)
  assert.match(knowledge, /if \(saveLockRef\.current\) return[\s\S]*?saveSeqRef\.current \+= 1[\s\S]*?setEditing\(null\)/)
})

test('handout generation keeps the explicit tag, avoids stealing an active edit, and shows warnings/coverage', () => {
  assert.match(knowledge, /api\.generateHandout\(spaceId, \{ tag: dsl\.activeTag \|\| undefined \}\)/)
  assert.match(knowledge, /detailActiveRef\.current = detail !== null \|\| detailLoading \|\| editing !== null/)
  assert.match(knowledge, /await dsl\.refreshSpaces\(\)[\s\S]*?if \(!detailActiveRef\.current\) setDetail\(doc\)/)
  assert.match(knowledge, /handoutNotice\.warnings\.length > 0/)
  assert.match(knowledge, /className="dsl-kn-warnings"/)
  assert.match(knowledge, /handoutNotice\.truncated \? \([\s\S]*?本讲义覆盖不完整/)
  assert.match(knowledge, /handoutNotice\.coverageText \? \([\s\S]*?覆盖情况：/)
  assert.match(knowledge, /knowledgeHandoutNotice\(doc\)\.truncated \? \([\s\S]*?覆盖不完整/)
  assert.match(knowledge, /删除资料/)
  assert.match(knowledge, /下载 Markdown/)
  assert.doesNotMatch(knowledge, /dangerouslySetInnerHTML/)
  const css = knowledgeCss
  assert.match(css, /\.dsl-kn-edit-textarea \{[^}]*min-height:[^}]*max-height:[^}]*overflow-wrap:\s*anywhere/)
  assert.match(css, /\.dsl-kn-edit-input, \.dsl-kn-edit-textarea \{[^}]*min-width:\s*0/)
  assert.match(css, /\.dsl-kn-edit-input:focus-visible, \.dsl-kn-edit-textarea:focus-visible/)
  assert.match(css, /@media \(max-width: 720px\)[\s\S]*?\.dsl-kn-edit-textarea/)
})

test('page-index details and edit hints keep the index-only wording and marker', () => {
  assert.match(knowledge, /knowledgeDocIsPageIndex\(detail\)/)
  assert.match(knowledge, /题目索引（非全文）/)
  assert.match(knowledge, /这是页面模式\/题目索引资料：正文仅为题目索引或无题说明，不是资料全文/)
  assert.match(knowledge, /保存后仍按题目索引口径处理/)
  assert.match(knowledge, /【题目索引｜非全文】/)
})
