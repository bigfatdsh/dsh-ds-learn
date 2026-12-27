import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientDir = path.join(here, '..', 'src', 'client')
const indexSource = fs.readFileSync(path.join(clientDir, 'index.tsx'), 'utf8')
const baseCss = fs.readFileSync(path.join(clientDir, 'base.css'), 'utf8')

function slice(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start + startMarker.length)
  assert.ok(start >= 0 && end > start, `expected ${startMarker} before ${endMarker}`)
  return source.slice(start, end)
}

const helperStart = indexSource.indexOf('// TAG_MANAGEMENT_HELPERS_START')
const helperEnd = indexSource.indexOf('// TAG_MANAGEMENT_HELPERS_END')
assert.ok(helperStart >= 0 && helperEnd > helperStart, 'tag management helper markers exist')
const helperJs = ts.transpileModule(`${indexSource.slice(helperStart, helperEnd)}
export { tagUsageSummary, tagRenameDraftError, tagRenameWillMerge, nextActiveTagAfterSessionTagChange, tagMutationErrorText }
`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const helperExports = {}
new Function('exports', 'module', helperJs)(helperExports, { exports: helperExports })
const { tagUsageSummary, tagRenameDraftError, tagRenameWillMerge, nextActiveTagAfterSessionTagChange, tagMutationErrorText } = helperExports

test('tag usage copy lists every content type in the required order', () => {
  assert.equal(
    tagUsageSummary({ tag: '数学', sessions: 2, questions: 3, docs: 1, nodes: 4, quizzes: 5 }),
    '2 个会话 · 3 道题 · 1 份资料 · 4 个知识点 · 5 场测验',
  )
  assert.equal(
    tagUsageSummary({ tag: '空', sessions: Number.NaN, questions: -1, docs: 0, nodes: 0.9, quizzes: 0 }),
    '0 个会话 · 0 道题 · 0 份资料 · 0 个知识点 · 0 场测验',
  )
})

test('rename validation rejects empty and unchanged names', () => {
  assert.match(tagRenameDraftError('数学', '   '), /请输入/)
  assert.match(tagRenameDraftError('数学', ' 数学 '), /相同/)
  assert.equal(tagRenameDraftError('数学', '高数'), null)
  assert.equal(tagRenameDraftError('数学', '新的数学'), null)
  assert.equal(tagRenameWillMerge(['数学', '高数'], '数学', '高数'), true)
  assert.equal(tagRenameWillMerge(['数学', '高数'], '数学', '物理'), false)
  assert.equal(tagRenameWillMerge(['数学', '高数'], '数学', '数学'), false)
  assert.equal(tagMutationErrorText(new Error('服务不可用'), '兜底'), '服务不可用')
  assert.equal(tagMutationErrorText({ message: '请求失败' }, '兜底'), '请求失败')
  assert.equal(tagMutationErrorText({}, '兜底'), '兜底')
})

test('session save switches active range only when the removed old tag owned the active range', () => {
  assert.equal(nextActiveTagAfterSessionTagChange('数学', ['数学', '英语'], ['数学', '物理']), null)
  assert.equal(nextActiveTagAfterSessionTagChange('物理', ['数学', '英语'], ['数学']), null)
  assert.equal(nextActiveTagAfterSessionTagChange('', ['数学'], ['物理']), null)
  assert.equal(nextActiveTagAfterSessionTagChange('数学', ['数学', '英语'], ['英语', '物理']), '英语')
  assert.equal(nextActiveTagAfterSessionTagChange('数学', ['数学'], ['新高数']), '新高数')
  assert.equal(nextActiveTagAfterSessionTagChange('数学', ['数学'], []), '')
})

test('session Modal exposes a prominent manager entry and explains session-only chip removal semantics', () => {
  const modal = slice(indexSource, 'function LearnFrame', 'function LearnRoot')
  assert.match(modal, /className="dsl-session-manager-entry"/)
  assert.match(modal, /管理标签<\/Button>/)
  assert.match(modal, /setSessionManagerView\('tags'\)/)
  assert.match(modal, /重命名会迁移所有引用；删除会从所有内容\/会话移除该标签。/)
  assert.match(modal, /这里只调整会话归属；新建题目\/资料请用当前范围；已有内容改名\/删除用『管理标签』，会迁移所有引用。/)
  assert.match(modal, /aria-label=\{`从该会话移出 \$\{tag\}`\}/)
  assert.match(modal, /title=\{`从该会话移出 \$\{tag\}`\}/)
  assert.doesNotMatch(modal, /移除标签/)
  assert.match(modal, /sessionManagerView === 'tags'/)
  assert.match(modal, /<TagManagerModal/)
  assert.match(modal, /onTagsChanged=\{reloadSessionManagerData\}/)
  assert.match(baseCss, /\.dsl-session-manager-entry \{/)
})

test('TagManagerModal loads usage, shows empty/loading/refresh/error states and all usage rows', () => {
  const manager = slice(indexSource, 'function TagManagerModal', 'function LearnFrame')
  assert.match(manager, /<Modal[\s\S]*?title="管理标签"/)
  assert.match(manager, /description="重命名会迁移所有引用；删除会从所有内容\/会话移除该标签，删除后不可恢复。"/)
  assert.match(manager, /api\.listTagUsage\(spaceId\)/)
  assert.match(manager, /const \[usage, setUsage\] = React\.useState<TagUsage\[\] \| null>\(null\)/)
  assert.match(manager, /const \[loading, setLoading\] = React\.useState\(true\)/)
  assert.match(manager, /const \[refreshing, setRefreshing\] = React\.useState\(false\)/)
  assert.match(manager, /const \[loadError, setLoadError\] = React\.useState<string \| null>\(null\)/)
  assert.match(manager, /正在读取标签用量…/)
  assert.match(manager, /正在刷新标签…/)
  assert.match(manager, /还没有可管理的标签/)
  assert.match(manager, /role="alert"[\s\S]*?onClick=\{\(\) => void loadUsage\(usage !== null\)\}/)
  assert.match(manager, /aria-busy=\{refreshing \|\| undefined\}/)
  assert.match(manager, /tagUsageSummary\(entry\)/)
  assert.match(manager, /aria-label=\{`重命名标签 \$\{entry\.tag\}`\}/)
  assert.match(manager, /aria-label=\{`删除标签 \$\{entry\.tag\}`\}/)
  assert.match(baseCss, /\.dsl-tag-manager-list \{[^}]*max-height:[^}]*overflow: auto;/)
})

test('inline rename uses original tag prefill, validates, calls renameTag with both names and refreshes usage/spaces/drafts', () => {
  const manager = slice(indexSource, 'function TagManagerModal', 'function LearnFrame')
  assert.match(manager, /setRenameDraft\(tag\)/)
  assert.match(manager, /value=\{renameDraft\}/)
  assert.match(manager, /autoFocus/)
  assert.match(manager, /const validation = tagRenameDraftError\(tag, renameDraft\)/)
  assert.match(manager, /disabled=\{Boolean\(validation\) \|\| busy\}/)
  assert.match(manager, /await api\.renameTag\(spaceId, tag, to\)/)
  assert.match(manager, /mutationLockRef\.current = true/)
  assert.match(manager, /const afterTagMutation = async \(\) => \{[\s\S]*?await dslRef\.current\.refreshSpaces\(\)[\s\S]*?await onTagsChangedRef\.current\?\.\(\)[\s\S]*?await loadUsage\(true\)/)
  assert.match(manager, /toast\(`已重命名标签「\$\{tag\}」为「\$\{to\}」。`, 'success'\)/)
  assert.match(manager, /setActionError\(\{[\s\S]*?mode: 'rename'[\s\S]*?tagMutationErrorText\(error, '重命名标签失败，请重试。'\)/)
  assert.match(manager, /重命名标签失败，请重试。/)
  assert.match(manager, /确认重命名/)
  assert.match(manager, /重试/)
  assert.match(manager, />\s*取消\s*<\/Button>/)
})

test('delete requires a second confirmation, shows impact and warning, calls deleteTag and refreshes server active range/drafts', () => {
  const manager = slice(indexSource, 'function TagManagerModal', 'function LearnFrame')
  assert.match(manager, /const startDelete = \(tag: string\) => \{[\s\S]*?setDeleteTag\(tag\)/)
  assert.doesNotMatch(slice(manager, 'const startDelete = (tag: string) => {', 'const cancelDelete'), /api\.deleteTag/)
  assert.match(manager, /const submitDelete = async \(tag: string\) => \{[\s\S]*?await api\.deleteTag\(spaceId, tag\)/)
  assert.match(manager, /确定删除标签「\{entry\.tag\}」吗？将影响：\{tagUsageSummary\(entry\)\}\。/)
  assert.match(manager, /此操作不可恢复；相关内容会从该标签移除/)
  assert.match(manager, /确认删除/)
  assert.match(manager, /role="alertdialog" aria-label=\{`确认删除标签 \$\{entry\.tag\}`\}/)
  assert.match(manager, /setDeleteTag\(null\)/)
  assert.match(manager, /toast\(`已删除标签「\$\{tag\}」，相关内容已从该标签移出。`, 'success'\)/)
  assert.match(manager, /const afterTagMutation = async \(\) => \{[\s\S]*?await dslRef\.current\.refreshSpaces\(\)/)
  assert.match(manager, /deleteTag 失败|删除标签失败，请重试。/)
  assert.match(manager, /mode: 'delete'/)
})

test('tag rename/delete refresh reloads session metadata and drafts so old tags are never saved back', () => {
  const loader = slice(indexSource, 'const reloadSessionManagerData = React.useCallback', 'const openSessionManager = React.useCallback')
  assert.match(loader, /const rows = buildManagerSessions\(\)/)
  assert.match(loader, /setManagerSessions\(rows\)/)
  assert.match(loader, /const metas = await api\.listSessionMeta\(spaceId\)/)
  assert.match(loader, /setSessionMetaMap\(map\)/)
  assert.match(loader, /for \(const row of rows\) drafts\[row\.id\] = \(map\[row\.id\]\?\.tags \?\? \[\]\)\.join\('，'\)/)
  assert.match(loader, /setTagDrafts\(drafts\)/)
  assert.match(indexSource, /onTagsChanged=\{reloadSessionManagerData\}/)
  assert.match(indexSource, /const openSessionManager = React\.useCallback[\s\S]*?await reloadSessionManagerData\(\)/)
})

test('saving session tags updates meta/draft, switches removed active scope, refreshes spaces and manager rows', () => {
  const save = slice(indexSource, 'const saveSessionTags = React.useCallback', 'React.useEffect(() => {')
  assert.match(save, /const previousTags = sessionMetaMap\[id\]\?\.tags \?\? \[\]/)
  assert.match(save, /const activeBefore = dslRef\.current\.activeTag/)
  assert.match(save, /const nextActive = nextActiveTagAfterSessionTagChange\(activeBefore, previousTags, meta\.tags \?\? \[\]\)/)
  assert.match(save, /setSessionMetaMap\(prev => \(\{ \.\.\.prev, \[id\]: meta \}\)\)/)
  assert.match(save, /setTagDrafts\(prev => \(\{ \.\.\.prev, \[id\]: meta\.tags\.join\('，'\) \}\)\)/)
  assert.match(save, /if \(nextActive !== null\) await dslRef\.current\.selectTag\(nextActive\)/)
  assert.match(save, /await dslRef\.current\.refreshSpaces\(\)/)
  assert.match(save, /setManagerSessions\(buildManagerSessions\(\)\)/)
  assert.match(save, /if \(!id \|\| savingTagId \|\| savingTagLockRef\.current\) return/)
  assert.match(save, /setSavingTagId\(id\)/)
  assert.match(indexSource, /\[\s*savingTagId, tagDrafts, sessionMetaMap, buildManagerSessions,?\s*\]|\[\s*savingTagId, tagDrafts, sessionMetaMap, buildManagerSessions\s*\]/)
  assert.doesNotMatch(managerSlice(), /getAiBudget|listTagUsage\s*\([^)]*budget|budgetBlocked/)
})

function managerSlice() {
  return slice(indexSource, 'function TagManagerModal', 'function LearnFrame')
}

test('tag manager blocks close, back and Escape routing while a mutation owns the lock', () => {
  const manager = slice(indexSource, 'function TagManagerModal', 'function LearnFrame')
  assert.match(manager, /const requestClose = \(\) => \{[\s\S]*?if \(busy \|\| mutationLockRef\.current\) return[\s\S]*?onClose\(\)/)
  assert.match(manager, /const requestBack = \(\) => \{[\s\S]*?if \(busy \|\| mutationLockRef\.current\) return[\s\S]*?onBack\?\.\(\)/)
  assert.match(manager, /onClose=\{requestClose\}/)
  assert.match(manager, /disabled=\{busy\} onClick=\{requestBack\}>返回会话标签/)
  assert.match(manager, /disabled=\{busy\} onClick=\{requestClose\}>关闭/)
})

test('rename to an existing tag is allowed and shows a merge hint at confirmation', () => {
  const manager = slice(indexSource, 'function TagManagerModal', 'function LearnFrame')
  assert.match(manager, /const mergeRename = editingRename && tagRenameWillMerge\(usage\.map\(item => item\.tag\), entry\.tag, renameDraft\)/)
  assert.match(manager, /mergeRename \? <div className="dsl-tag-rename-merge" role="status">将与已有标签合并<\/div>/)
  assert.match(baseCss, /\.dsl-tag-rename-merge \{/)
})

test('session save has a synchronous ref lock and disables every row edit control while saving', () => {
  const save = slice(indexSource, 'const saveSessionTags = React.useCallback', 'React.useEffect(() => {')
  assert.match(indexSource, /const savingTagLockRef = React\.useRef<string \| null>\(null\)/)
  assert.match(save, /if \(!id \|\| savingTagId \|\| savingTagLockRef\.current\) return/)
  assert.match(save, /savingTagLockRef\.current = id/)
  assert.match(save, /finally \{[\s\S]*?if \(savingTagLockRef\.current === id\) \{[\s\S]*?savingTagLockRef\.current = null[\s\S]*?setSavingTagId\(''\)/)
  const modal = slice(indexSource, 'function LearnFrame', 'function LearnRoot')
  assert.match(modal, /const addTag = \(tag: string\) => \{\s*if \(savingTagId === id\) return/)
  assert.match(modal, /const removeTag = \(tag: string\) => \{\s*if \(savingTagId === id\) return/)
  assert.match(modal, /aria-label=\{`添加 \$\{title\} 的标签`\}[\s\S]*?disabled=\{savingTagId === id\}/)
  assert.match(modal, /aria-label=\{`从该会话移出 \$\{tag\}`\}[\s\S]*?disabled=\{savingTagId === id\}/)
  assert.match(modal, /disabled=\{!dirty \|\| !!savingTagId\}/)
  assert.match(modal, /className="dsl-session-tag-suggest-btn" disabled=\{savingTagId === id\}/)
})

test('new sessions inherit the latest activeTag and report tagging failures with a toast', () => {
  const chat = slice(indexSource, 'const openChat = React.useCallback', 'const exitLearn = React.useCallback')
  assert.match(chat, /const latestActiveTag = dslRef\.current\.activeTag/)
  assert.match(chat, /const tags = intent\.tags[\s\S]*?latestActiveTag \? \[latestActiveTag\] : \[\]/)
  assert.doesNotMatch(chat, /cur\.activeTag \? \[cur\.activeTag\]/)
  assert.match(chat, /void api\.tagSession\(activeAtStart, target, tags, title\)\.catch\(\(error: any\) => \{[\s\S]*?dslRef\.current\.toast\(message, 'error'\)/)
  assert.match(chat, /新会话标签继承失败/)
  assert.doesNotMatch(chat, /api\.tagSession\(activeAtStart, target, tags, title\)\.catch\(\(\) =>/)
})

test('tag manager CSS is responsive and client source has no quota coupling in the manager', () => {
  assert.match(baseCss, /\.dsl-tag-manager-row \{/)
  assert.match(baseCss, /\.dsl-tag-rename-editor-row \{/)
  assert.match(baseCss, /\.dsl-tag-delete-confirm \{/)
  assert.match(baseCss, /@media \(max-width: 600px\)/)
  assert.doesNotMatch(managerSlice(), /额度|预算|ai\.getAiBudget|budgetBlocked/)
  assert.match(indexSource, /dslRef\.current\.refreshSpaces\(\)/)
})
