import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientDir = path.join(here, '..', 'src', 'client')
const settings = fs.readFileSync(path.join(clientDir, 'pages', 'Settings.tsx'), 'utf8')
const settingsCss = fs.readFileSync(path.join(clientDir, 'pages', 'settings.css'), 'utf8')
const indexSource = fs.readFileSync(path.join(clientDir, 'index.tsx'), 'utf8')

function slice(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start + startMarker.length)
  assert.ok(start >= 0 && end > start, `expected ${startMarker} before ${endMarker}`)
  return source.slice(start, end)
}

const helperStart = settings.indexOf('// WORKSPACE_BINDING_HELPERS_START')
const helperEnd = settings.indexOf('// WORKSPACE_BINDING_HELPERS_END')
assert.ok(helperStart >= 0 && helperEnd > helperStart, 'workspace binding helper markers exist')
const helperJs = ts.transpileModule(`${settings.slice(helperStart, helperEnd)}
export { workspaceBindingView, workspaceOptionLabel, dedupeWorkspaceOptions }
`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
const helperExports = {}
new Function('exports', 'module', helperJs)(helperExports, { exports: helperExports })
const { workspaceBindingView, workspaceOptionLabel, dedupeWorkspaceOptions } = helperExports

test('workspace binding presentation covers linked, unlinked, missing and registry_unavailable states', () => {
  const linked = workspaceBindingView({ state: 'linked', linked: true, workspaceId: 'w1', title: '高数', message: '已就绪' })
  assert.equal(linked.linked, true)
  assert.equal(linked.badge, '已关联')
  assert.equal(linked.tone, 'success')
  assert.equal(linked.summary, '已就绪')

  const unlinked = workspaceBindingView({ state: 'unlinked', linked: false })
  assert.equal(unlinked.linked, false)
  assert.equal(unlinked.badge, '未关联')
  assert.equal(unlinked.tone, 'warning')
  assert.match(unlinked.summary, /还没有关联 DSH 工作区/)

  const missing = workspaceBindingView({ state: 'missing', linked: false, message: '工作区已丢失' })
  assert.equal(missing.linked, false)
  assert.equal(missing.badge, '关联已失效')
  assert.equal(missing.summary, '工作区已丢失')

  const unavailable = workspaceBindingView({ state: 'registry_unavailable', linked: false })
  assert.equal(unavailable.linked, false)
  assert.equal(unavailable.badge, '工作区服务不可用')
  assert.equal(unavailable.tone, 'warning')
  assert.match(unavailable.summary, /无法读取 DSH 工作区列表/)

  assert.equal(
    workspaceOptionLabel({ id: 'w1', title: '数学工作区', path: '/Users/me/math' }),
    '数学工作区 — /Users/me/math',
  )
  assert.equal(workspaceOptionLabel({ id: 'w2', title: '数学工作区' }), '数学工作区')
  assert.deepEqual(
    dedupeWorkspaceOptions([
      { id: 'w1', title: '第一个', path: '/one' },
      { id: 'w1', title: '重复', path: '/dup' },
      { id: 'w2', title: '第二个' },
      { id: '', title: '无 id' },
    ]),
    [{ id: 'w1', title: '第一个', path: '/one' }, { id: 'w2', title: '第二个' }],
  )
})

test('Settings workspace area loads status, handles loading/error/retry and activeSpace changes', () => {
  assert.match(settings, /api\.getWorkspaceStatus\(activeSpace\.id\)/)
  assert.match(settings, /const workspaceStatusSeqRef = React\.useRef\(0\)/)
  assert.match(settings, /const loadWorkspaceStatus = React\.useCallback\(async \(\) => \{[\s\S]*?activeSpaceIdRef\.current !== targetId[\s\S]*?\}, \[activeSpace\.id\]\)/)
  assert.match(settings, /const \[workspaceStatus, setWorkspaceStatus\] = React\.useState<WorkspaceBindingInfo \| null>\(null\)/)
  assert.match(settings, /const \[workspaceStatusLoading, setWorkspaceStatusLoading\] = React\.useState\(true\)/)
  assert.match(settings, /const \[workspaceStatusError, setWorkspaceStatusError\] = React\.useState<string \| null>\(null\)/)
  assert.match(settings, /正在检测 DSH 工作区关联…/)
  assert.match(settings, /workspaceStatusError \? \([\s\S]*?onClick=\{\(\) => void loadWorkspaceStatus\(\)\}/)
  assert.match(settings, /setWorkspaceStatusLoading\(true\)[\s\S]*?setWorkspaceStatusError\(null\)[\s\S]*?setWorkspaceActionError\(null\)/)
  assert.match(settings, /React\.useEffect\(\(\) => \{[\s\S]*?void loadWorkspaceStatus\(\)[\s\S]*?\}, \[loadWorkspaceStatus\]\)/)
  assert.match(settings, /setWorkspaceStatus\(null\)[\s\S]*?setWorkspaceOptions\(null\)/)
  assert.match(settings, /setShowWorkspaceOptions\(false\)[\s\S]*?setSelectedWorkspaceId\(''\)/)
})

test('Settings layers actions by binding state and shows linked workspace details', () => {
  assert.match(settings, /<Badge tone=\{workspaceView\.tone\} icon=\{workspaceView\.linked \? 'check' : 'alert'\}>\{workspaceView\.badge\}<\/Badge>/)
  assert.match(settings, /workspaceStatus\.title \|\| '未命名 DSH 工作区'/)
  assert.match(settings, /className="dsl-settings-workspace-path" title=\{workspaceStatus\.path\}>\{workspaceStatus\.path\}/)
  assert.match(settings, /className="dsl-settings-workspace-id dsl-mono">\{workspaceStatus\.workspaceId\}/)
  assert.match(settings, /workspaceStatus\.message \? <p className="dsl-settings-workspace-note">\{workspaceStatus\.message\}<\/p>/)
  assert.match(settings, />\s*重新检测\s*<\/Button>/)
  assert.match(settings, /const workspaceLinked = Boolean\(workspaceStatus\?\.linked\)/)
  assert.match(settings, /const workspaceNeedsBinding = Boolean\(workspaceStatus\) && !workspaceLinked[\s\S]*?workspaceStatus\?\.state === 'unlinked' \|\| workspaceStatus\?\.state === 'missing'\)/)
  assert.match(settings, /const workspaceRegistryUnavailable = workspaceStatus\?\.state === 'registry_unavailable'/)
  assert.match(settings, /const canPickWorkspace = Boolean\(workspaceStatus\) && !workspaceRegistryUnavailable/)
  assert.match(settings, /\{workspaceStatus && \(workspaceLinked \|\| workspaceNeedsBinding\) \? \(/)
  assert.match(settings, /\{workspaceNeedsBinding \? \(\s*<Button[\s\S]*?自动创建学习工作区\s*<\/Button>\s*\) : null\}/)
  assert.match(settings, /\{workspaceLinked \? '更换工作区' : '选择已有工作区'\}/)
  assert.match(settings, /aria-expanded=\{showWorkspaceOptions && canPickWorkspace\}/)
  assert.match(settings, /loading=\{workspaceAction === 'ensure'\}/)
  assert.match(settings, /disabled=\{workspaceBusy \|\| workspaceStatusLoading\}/)
  assert.match(settings, /\{showWorkspaceOptions && canPickWorkspace \? \(/)
  assert.match(settings, /if \(workspaceActionLockRef\.current \|\| !canPickWorkspace\) return/)
  assert.match(settings, /if \(workspaceActionLockRef\.current \|\| !selectedWorkspaceId \|\| !canPickWorkspace\) return/)
  assert.match(settings, /if \(!workspaceStatus \|\| workspaceLinked \|\| workspaceRegistryUnavailable\) \{\s*setShowWorkspaceOptions\(false\)/)
})

test('Settings lists existing workspaces with title/path and handles options loading/empty/error and attach', () => {
  assert.match(settings, /api\.listWorkspaceOptions\(activeSpace\.id\)/)
  assert.match(settings, /const \[workspaceOptions, setWorkspaceOptions\] = React\.useState<WorkspaceOption\[\] \| null>\(null\)/)
  assert.match(settings, /const \[workspaceOptionsLoading, setWorkspaceOptionsLoading\] = React\.useState\(false\)/)
  assert.match(settings, /const \[workspaceOptionsError, setWorkspaceOptionsError\] = React\.useState<string \| null>\(null\)/)
  assert.match(settings, /const \[showWorkspaceOptions, setShowWorkspaceOptions\] = React\.useState\(false\)/)
  assert.match(settings, /const \[selectedWorkspaceId, setSelectedWorkspaceId\] = React\.useState\(''\)/)
  assert.match(settings, /const loadWorkspaceOptions = React\.useCallback\(async \(\) => \{[\s\S]*?api\.listWorkspaceOptions\(activeSpace\.id\)[\s\S]*?setWorkspaceOptions\(dedupeWorkspaceOptions\(Array\.isArray\(next\) \? next : \[\]\)\)[\s\S]*?\}, \[activeSpace\.id\]\)/)
  assert.match(settings, /workspaceOptionsError \? \([\s\S]*?onClick=\{\(\) => void loadWorkspaceOptions\(\)\}/)
  assert.match(settings, /暂无可关联的 DSH 工作区。/)
  assert.match(settings, /<select[\s\S]*?id="dsl-settings-workspace-option"[\s\S]*?value=\{selectedWorkspaceId\}/)
  assert.match(settings, /workspaceOptionLabel\(option\)/)
  assert.match(settings, /关联所选工作区/)
  assert.match(settings, /disabled=\{workspaceBusy \|\| workspaceOptionsLoading \|\| !selectedWorkspaceId\}/)
  const attach = slice(settings, 'const attachSelectedWorkspace = async () => {', '// ── study rhythm form')
  assert.match(attach, /if \(workspaceActionLockRef\.current \|\| !selectedWorkspaceId \|\| !canPickWorkspace\) return/)
  assert.match(attach, /workspaceActionLockRef\.current = true/)
  assert.match(attach, /await api\.attachWorkspace\(activeSpace\.id, selectedWorkspaceId\)/)
  assert.match(attach, /await Promise\.all\(\[refreshSpaces\(\), loadWorkspaceStatus\(\)\]\)/)
  assert.match(attach, /toast\('已关联 DSH 工作区。', 'success'\)/)
  assert.match(attach, /setWorkspaceActionError\(message\)[\s\S]*?toast\(message, 'error'\)/)
  assert.match(attach, /finally \{[\s\S]*?workspaceActionLockRef\.current = false/)
})

test('auto-create calls ensureWorkspace, refreshes spaces/status, reports missing workspaceId and guards duplicates', () => {
  const ensure = slice(settings, 'const ensureWorkspaceBinding = async () => {', 'const attachSelectedWorkspace = async () => {')
  assert.match(ensure, /if \(workspaceActionLockRef\.current \|\| !workspaceNeedsBinding\) return/)
  assert.match(ensure, /const previousWorkspaceId = workspaceStatus\?\.workspaceId \?\? ''/)
  assert.match(ensure, /const created = workspaceNeedsBinding && updated\.workspaceId !== previousWorkspaceId/)
  assert.match(ensure, /toast\(created \? '已自动创建并关联 DSH 工作区。' : '已重新检测到工作区。', 'success'\)/)
  assert.match(ensure, /workspaceActionLockRef\.current = true/)
  assert.match(ensure, /const updated = await api\.ensureWorkspace\(activeSpace\.id\)/)
  assert.match(ensure, /await refreshSpaces\(\)/)
  assert.match(ensure, /await loadWorkspaceStatus\(\)/)
  assert.match(ensure, /if \(!updated\?\.workspaceId\) \{[\s\S]*?setWorkspaceActionError\(message\)[\s\S]*?toast\(message, 'error'\)/)
  assert.match(ensure, /setWorkspaceActionError\(message\)/)
  assert.match(ensure, /finally \{[\s\S]*?workspaceActionLockRef\.current = false[\s\S]*?setWorkspaceAction\(null\)/)
  assert.match(settings, /const \[workspaceAction, setWorkspaceAction\] = React\.useState<'ensure' \| 'attach' \| null>\(null\)/)
  assert.match(settings, /const workspaceActionLockRef = React\.useRef\(false\)/)
  assert.match(settings, /workspaceActionError \? <InlineNotice tone="error" icon="alert">\{workspaceActionError\}<\/InlineNotice>/)
})

test('Settings copy explains binding semantics without touching the existing space form', () => {
  assert.match(settings, /学习区与 DSH 工作区绑定；题库\/资料按会话标签聚合；未关联时可在本页修复。/)
  assert.doesNotMatch(settings, /不再按科目新建学习区或工作区/)
  assert.match(settings, /修改名称不会搬数据；绑定 DSH 工作区用于会话\/导师\/会话上下文；选择已有工作区不会改该工作区文件。/)
  assert.match(settings, /id="dsl-settings-space-name"/)
  assert.match(settings, /id="dsl-settings-space-desc"/)
  assert.match(settings, /id="dsl-settings-space-color"/)
  assert.match(settings, /api\.updateSpace\(targetId, \{ name, description, color \}\)/)
  assert.match(settingsCss, /\.dsl-settings-workspace \{/)
  assert.match(settingsCss, /\.dsl-settings-workspace-picker \{/)
  assert.match(settingsCss, /\.dsl-settings-workspace-path \{[^}]*text-overflow: ellipsis;/)
  assert.match(settingsCss, /@media \(max-width: 560px\)/)
})

test('openChat points unlinked workspaces to Settings and keeps auto-ensure failures understandable', () => {
  const chat = slice(indexSource, 'const openChat = React.useCallback', 'const exitLearn = React.useCallback')
  assert.match(chat, /const workspaceBindingHint = '当前学习区还没有关联 DSH 工作区，请到 设置 → 学习区 → DSH 工作区 重新检测\/自动创建\/选择已有工作区'/)
  assert.match(chat, /try \{[\s\S]*?space = await api\.ensureWorkspace\(activeAtStart\)/)
  assert.match(chat, /\} catch \{[\s\S]*?throw new Error\(workspaceBindingHint\)/)
  assert.match(chat, /if \(!workspaceId\) throw new Error\(workspaceBindingHint\)/)
  assert.doesNotMatch(chat, /这个学习区还没有关联到 DSH 工作区，稍后重试/)
})
