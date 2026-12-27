import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientDir = path.join(here, '..', 'src', 'client')
const src = fs.readFileSync(path.join(clientDir, 'index.tsx'), 'utf8')
const appSrc = fs.readFileSync(path.join(clientDir, 'app.tsx'), 'utf8')
const page = name => fs.readFileSync(path.join(clientDir, 'pages', name), 'utf8')

test('every DS service read through ctx.<name> is declared in the client plugin inject list', () => {
  // Regression: reading ctx.uiWorkspace without injecting it throws under Cordis, so the
  // "AI 导师" flow created a session and then bounced back to Today without opening it.
  const m = /export const inject = \[([^\]]+)\]/.exec(src)
  assert.ok(m, 'client inject list exists')
  const injected = new Set([...m[1].matchAll(/'([^']+)'/g)].map(x => x[1]))
  const direct = new Set([...src.matchAll(/\bctx\.(uiWorkspace|sessions|workspaces|uiSession|remote)\b/g)].map(x => x[1]))
  for (const name of direct) assert.ok(injected.has(name), `ctx.${name} must be injected (got: ${[...injected].join(', ')})`)
  assert.ok(direct.has('uiWorkspace'), 'the openSession service is still used')
})

test('Learn is a native main panel with no full-window overlay or custom sidebar', () => {
  assert.match(src, /name: 'main', key: 'ds-learn'/)
  assert.doesNotMatch(src, /name: 'shell\.overlay'/)
  assert.doesNotMatch(src, /dsl-overlay/)
  assert.doesNotMatch(src, /dsl-sidebar/)
  assert.match(src, /dsl-root dsl-embedded/)
  assert.match(src, /className="dsl-shellbar"/)
  assert.match(src, /className="dsl-shelltabs"/)
})

test('chat opens the native conversation and DslProvider never sets chat as a Learn page', () => {
  assert.match(src, /uiWorkspace\.openSession\(target\)/)
  assert.match(src, /markTutorSession\(target\)/)
  assert.match(src, /readLastTutorSession\(activeAtStart\)/)
  assert.match(appSrc, /if \(nextView === 'chat'\)/)
  assert.match(appSrc, /onOpenChat\?\.\(nextIntent\)/)
  assert.doesNotMatch(src, /dsl-overlay--chat|const chrome =/)
})

test('conversation-first model: session tags aggregate scope; no new-subject workspace UI', () => {
  assert.doesNotMatch(src, /新建学习区（科目）/)
  assert.match(src, /按会话标签筛选学习范围/)
  assert.match(src, /会话标签/)
  assert.match(src, /api\.tagSession\(/)
  assert.match(appSrc, /api\.selectTag\(/)
  assert.match(appSrc, /activeTag: string/)
  assert.match(appSrc, /selectTag:/)
  assert.match(src, /KnowledgePage/)
  assert.doesNotMatch(src, /管理科目|科目标签|dsl-subject-add/)
  for (const name of ['Today.tsx', 'Bank.tsx', 'Quiz.tsx', 'Graph.tsx', 'Reports.tsx']) {
    assert.doesNotMatch(page(name), /(?:space|activeSpace)\.subjectTags/, `${name} must not read legacy subjectTags`)
  }
})

test('question bank labels every question as 原题 or AI 生成, and the tutor tool can mark generated questions', () => {
  const bank = page('Bank.tsx')
  assert.match(bank, /function questionOrigin\(/)
  assert.match(bank, /label: 'AI 生成'/)
  assert.match(bank, /label: '原题'/)
  assert.match(bank, /questionOrigin\(question\)/)
  const tools = fs.readFileSync(path.join(here, '..', 'src', 'host', 'tools.ts'), 'utf8')
  assert.match(tools, /aiGenerated: args\.aiGenerated === true/)
  assert.match(tools, /parentQuestionId/)
})

test('return button is shown only for Learn tutor sessions, in the header and in the blank-session hero', () => {
  assert.match(src, /conversation\.session\.header\.actions/)
  assert.match(src, /id: 'ds-learn\.back'/)
  assert.match(src, /conversation\.hero\.options/)
  assert.match(src, /id: 'ds-learn\.hero-back'/)
  assert.match(src, /LearnSessionBackButton/)
  assert.match(src, /if \(preset !== 'ds-learn-tutor' && !known\) return null/)
  assert.match(src, /useSessions\(\(state: any\) => state\?\.byId\?\.\[sessionId \?\? ''\]\?\.projectionValues\?\.agentPreset\)/)
  assert.match(src, /selectPanel\?\.\('ds-learn'\)/)
})

test('tag manager, knowledge and typed-quiz styles use real theme tokens and have a responsive tag editor', () => {
  const base = fs.readFileSync(path.join(clientDir, 'base.css'), 'utf8')
  const defined = new Set([...base.matchAll(/(--dsl-[a-z0-9-]+)\s*:/g)].map(m => m[1]))
  for (const file of ['base.css', 'pages/knowledge.css', 'pages/quiz.css']) {
    const css = fs.readFileSync(path.join(clientDir, file), 'utf8')
    const used = new Set([...css.matchAll(/var\((--dsl-[a-z0-9-]+)/g)].map(m => m[1]))
    const missing = [...used].filter(name => !defined.has(name))
    assert.deepEqual(missing, [], `${file} references undefined DS Learn CSS variables`)
  }
  assert.match(src, /parseTagDraft/)
  assert.match(src, /sessionDisplayName/)
  assert.doesNotMatch(src, /会话 \$\{id\.slice\(0, 8\)\}/)
  assert.doesNotMatch(src, /dsl-session-row-id/)
  assert.match(src, /dsl-session-tag-chip/)
  assert.match(src, /dsl-session-tag-suggest-btn/)
  assert.match(src, /从该会话移出/)
  assert.match(src, /管理标签/)
  assert.match(base, /\.dsl-session-row-edit \{[^}]*min-width: 0/)
  assert.match(base, /@media \(max-width: 600px\)/)
  assert.match(base, /\.dsl-session-row-edit \{ flex-wrap: wrap; \}/)
})

test('knowledge base is browse-only and delegates every import to Import Center', () => {
  const knowledge = page('Knowledge.tsx')
  const importer = page('Import.tsx')
  assert.doesNotMatch(knowledge, /api\.importKnowledge|api\.generateKnowledgeQuestions|readUploadParts|type="file"/)
  assert.match(knowledge, /dsl\.navigate\('import'\)/)
  assert.match(knowledge, /去导入中心导入资料/)
  assert.match(knowledge, /统一导入/)
  assert.match(importer, /preview\.documentPlan/)
  assert.match(importer, /提交时同时保存到知识库/)
})

test('Import Center uses resumable background jobs instead of a blocking preview-only request', () => {
  const importer = page('Import.tsx')
  assert.match(importer, /api\.startImport/)
  assert.match(importer, /api\.getImportJob/)
  assert.match(importer, /api\.controlImportJob/)
  assert.match(importer, /后台运行/)
})

test('answer matching sources and 42MB limit are reflected in Import UI contract', () => {
  const importer = page('Import.tsx')
  assert.match(importer, /MAX_IMPORT_FILE_BYTES/)
  assert.match(importer, /单文件 ≤ 42 MB/)
  assert.match(importer, /material_matched/)
  assert.match(importer, /knowledge_matched/)
  assert.match(importer, /文件答案区/)
})
