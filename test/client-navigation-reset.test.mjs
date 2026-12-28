import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

// DSH host chrome behavior (`hideChrome` / native header hiding) is external host
// behavior, not a LearnFrame layout contract, so it is intentionally out of scope.

const here = path.dirname(fileURLToPath(import.meta.url))
const clientDir = path.join(here, '..', 'src', 'client')
const indexSource = fs.readFileSync(path.join(clientDir, 'index.tsx'), 'utf8')
const quizSource = fs.readFileSync(path.join(clientDir, 'pages', 'Quiz.tsx'), 'utf8')
const quizCss = fs.readFileSync(path.join(clientDir, 'pages', 'quiz.css'), 'utf8')

function transpileToFunction(functionSource, name) {
  const js = ts.transpileModule(functionSource, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText
  return new Function(`${js}\nreturn ${name};`)()
}

function functionSource(name) {
  const sf = ts.createSourceFile('index.tsx', indexSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let found = ''
  const visit = node => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node.getText(sf)
    ts.forEachChild(node, visit)
  }
  visit(sf)
  assert.ok(found, `${name} exists`)
  return found.replace(/^export\s+/, '')
}

function buildExitHelpers() {
  const names = ['pickNonBlankExitSessionId', 'filterExitSessionCandidates', 'collectExitSessionRows', 'openNonBlankExitSession']
  const source = names.map(functionSource).join('\n')
  const js = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText
  const make = new Function('tutorSessionIds', 'markTutorSession', 'rememberTutorSession', `${js}
    return { openNonBlankExitSession, collectExitSessionRows, filterExitSessionCandidates };
  `)
  return make(new Set(), () => {}, () => {})
}

function valueAt(root, dottedPath) {
  return dottedPath.split('.').reduce((value, key) => (value == null ? undefined : value[key]), root)
}

test('LearnFrame mainRef useLayoutEffect resets main scrollTop when view, space or tag changes', () => {
  const effect = indexSource.match(
    /const mainRef = React\.useRef<HTMLElement \| null>\(null\)\s*\n\s*React\.useLayoutEffect\(\(\) => \{([\s\S]*?)\n\s*\}, \[([^\]]+)\]\)/,
  )
  assert.ok(effect, 'mainRef useLayoutEffect block exists')
  const effectBody = effect[1]
  const dependencyPaths = effect[2].split(',').map(value => value.trim())
  assert.deepEqual(dependencyPaths, ['view', 'dsl.activeSpace.id', 'dsl.activeTag'])
  assert.match(effectBody, /const el = mainRef\.current/)
  assert.match(effectBody, /el\.scrollTop = 0/)

  const runEffect = new Function('mainRef', effectBody)
  const mainRef = { current: { scrollTop: 180 } }
  let previousDependencies = null
  let runs = 0
  const flush = state => {
    const dependencies = dependencyPaths.map(dependencyPath => valueAt(state, dependencyPath))
    const changed = previousDependencies === null
      || dependencies.length !== previousDependencies.length
      || dependencies.some((value, index) => !Object.is(value, previousDependencies[index]))
    previousDependencies = dependencies
    if (changed) {
      runEffect(mainRef)
      runs += 1
    }
    return changed
  }

  let state = { view: 'bank', dsl: { activeSpace: { id: 'space-a' }, activeTag: 'tag-a', refreshKey: 0 } }
  assert.equal(flush(state), true)
  assert.equal(mainRef.current.scrollTop, 0)
  assert.equal(runs, 1)

  mainRef.current.scrollTop = 86
  state = { ...state, dsl: { ...state.dsl, refreshKey: 1 } }
  assert.equal(flush(state), false, 'unrelated refreshKey must not reset scrollTop')
  assert.equal(mainRef.current.scrollTop, 86)

  for (const nextState of [
    { ...state, view: 'quiz' },
    { ...state, dsl: { ...state.dsl, activeTag: 'tag-b' } },
    { ...state, dsl: { ...state.dsl, activeSpace: { id: 'space-b' } } },
  ]) {
    mainRef.current.scrollTop = 210
    state = nextState
    assert.equal(flush(state), true)
    assert.equal(mainRef.current.scrollTop, 0)
  }
  assert.equal(runs, 4)

  assert.doesNotThrow(() => runEffect({ current: null }))
})

test('LearnFrame wires mainRef to the main scroller inside dsl-main-shell', () => {
  assert.match(indexSource, /<main ref=\{mainRef\} className=\{`dsl-main /)
  const sourceFile = ts.createSourceFile('index.tsx', indexSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const main = []
  const visit = node => {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(sourceFile) === 'main') {
      const ref = node.openingElement.attributes.properties.find(attribute => (
        ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === 'ref'
      ))
      if (ref && ref.initializer && ts.isJsxExpression(ref.initializer) && ref.initializer.expression?.getText(sourceFile) === 'mainRef') {
        main.push(node)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  assert.equal(main.length, 1, 'one main element receives ref={mainRef}')
})

test('shellbar and mobile-top stay top-level children of dsl-main-shell without a view condition', () => {
  const sourceFile = ts.createSourceFile('index.tsx', indexSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const classNameOf = node => {
    if (!ts.isJsxElement(node)) return ''
    const attribute = node.openingElement.attributes.properties.find(prop => (
      ts.isJsxAttribute(prop) && prop.name.getText(sourceFile) === 'className'
    ))
    if (!attribute || !attribute.initializer) return ''
    if (ts.isStringLiteral(attribute.initializer)) return attribute.initializer.text
    if (ts.isJsxExpression(attribute.initializer) && attribute.initializer.expression) {
      const expression = attribute.initializer.expression
      if (ts.isNoSubstitutionTemplateLiteral(expression) || ts.isStringLiteral(expression)) return expression.text
    }
    return ''
  }
  const elements = []
  const visit = node => {
    if (ts.isJsxElement(node)) elements.push(node)
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)

  const shellbar = elements.filter(element => element.openingElement.tagName.getText(sourceFile) === 'header' && classNameOf(element) === 'dsl-shellbar')
  const mobileTop = elements.filter(element => element.openingElement.tagName.getText(sourceFile) === 'div' && classNameOf(element) === 'dsl-mobile-top')
  const main = elements.filter(element => element.openingElement.tagName.getText(sourceFile) === 'main')
  assert.equal(shellbar.length, 1, 'one shellbar exists')
  assert.equal(mobileTop.length, 1, 'one mobile top exists')
  assert.equal(main.length, 1, 'one main exists')
  assert.ok(shellbar[0].getStart(sourceFile) < main[0].getStart(sourceFile))
  assert.ok(mobileTop[0].getStart(sourceFile) < main[0].getStart(sourceFile))

  function hasConditionalAncestor(node) {
    for (let current = node.parent; current; current = current.parent) {
      if (ts.isConditionalExpression(current) || ts.isIfStatement(current) || ts.isSwitchStatement(current)) return true
      if (ts.isBinaryExpression(current)) {
        const kind = current.operatorToken.kind
        if (kind === ts.SyntaxKind.AmpersandAmpersandToken || kind === ts.SyntaxKind.BarBarToken || kind === ts.SyntaxKind.QuestionQuestionToken) {
          return true
        }
      }
      if (ts.isJsxExpression(current)) return true
    }
    return false
  }

  for (const element of [shellbar[0], mobileTop[0]]) {
    const parent = element.parent
    assert.ok(ts.isJsxElement(parent), 'element is a direct JSX child')
    assert.ok(classNameOf(parent).split(/\s+/).includes('dsl-main-shell'), 'direct parent is dsl-main-shell')
    assert.equal(hasConditionalAncestor(element), false, 'element is not wrapped in a view/conditional branch')
  }
})

test('quiz layout :has rule adjusts only the inner page and quiz.css never hides the shell chrome', () => {
  const hasRule = quizCss.match(/\.dsl-root\s+\.dsl-page:has\(>\s*\.dsl-quiz-page\)\s*\{([\s\S]*?)\}/)
  assert.ok(hasRule, 'quiz page :has layout rule exists')
  assert.doesNotMatch(hasRule[1], /display\s*:\s*none|visibility\s*:\s*hidden/)
  assert.match(hasRule[1], /max-width\s*:\s*none/)
  assert.match(hasRule[1], /padding\s*:\s*0/)
  assert.match(hasRule[1], /animation\s*:\s*none/)
  assert.match(quizCss, /\.dsl-root\s+\.dsl-page\.dsl-page--quiz\s*,/, 'WebView fallback selector exists')
  assert.match(indexSource, /view === 'quiz' \? 'dsl-page--quiz' : ''/, 'shell marks quiz pages without relying on :has()')
  assert.doesNotMatch(
    quizCss,
    /\.dsl-(?:shellbar|mobile-top)\b[^{}]*\{[^{}]*(?:display\s*:\s*none|visibility\s*:\s*hidden)/,
  )
  assert.doesNotMatch(quizCss, /dsl-quiz-page[^{}]*\{[^{}]*(?:display\s*:\s*none|visibility\s*:\s*hidden)/)
})

test('Quiz keeps its own scrollPageTop helper and calls it for quiz page mounts', () => {
  const helper = quizSource.match(/function scrollPageTop\(root: HTMLElement \| null\): void \{([\s\S]*?)\n\}/)
  assert.ok(helper, 'Quiz scrollPageTop helper exists')
  assert.match(helper[1], /root\?\.closest\('\.dsl-main'\)/)
  assert.match(helper[1], /scrollTop = 0/)
  const scrollPageTop = transpileToFunction(`function scrollPageTop(root: HTMLElement | null): void {${helper[1]}}`, 'scrollPageTop')
  const main = { scrollTop: 420 }
  const root = { closest: selector => (selector === '.dsl-main' ? main : null) }
  scrollPageTop(root)
  assert.equal(main.scrollTop, 0)
  main.scrollTop = 73
  assert.doesNotThrow(() => scrollPageTop(null))
  assert.doesNotThrow(() => scrollPageTop({ closest: () => null }))
  assert.equal(main.scrollTop, 73)
  assert.ok((quizSource.match(/scrollPageTop\(rootRef\.current\)/g) ?? []).length >= 3)
})

test('pickNonBlankExitSessionId picks the latest nonblank native session and never a blank one', () => {
  const pick = transpileToFunction(functionSource('pickNonBlankExitSessionId'), 'pickNonBlankExitSessionId')
  assert.equal(pick([]), undefined)
  assert.equal(pick([{ id: 'blank-only', blank: true, updatedAt: 999 }]), undefined)
  assert.equal(pick([{ id: 'unknown-blank', updatedAt: 999 }]), undefined)
  assert.equal(pick([
    { id: 'blank-newest', blank: true, updatedAt: 1000 },
    { id: 'older', blank: false, updatedAt: 100 },
    { id: 'latest', blank: false, updatedAt: 300 },
    { id: '', blank: false, updatedAt: 999 },
  ]), 'latest')
  assert.equal(pick([
    { id: 'a', blank: false, updatedAt: '2026-01-01T00:00:00Z' },
    { id: 'b', blank: false, updatedAt: '2026-02-01T00:00:00Z' },
  ]), 'b')
})

test('exit candidate filtering drops archived, subagent/side and other-workspace sessions', () => {
  const filter = transpileToFunction(functionSource('filterExitSessionCandidates'), 'filterExitSessionCandidates')
  const rows = [
    { id: 'good', blank: false, origin: 'user', updatedAt: 10 },
    { id: 'archived', blank: false, origin: 'user', updatedAt: 99 },
    { id: 'sub', blank: false, origin: 'subagent', updatedAt: 98 },
    { id: 'side', blank: false, origin: 'side', updatedAt: 97 },
    { id: 'other-workspace', blank: false, origin: 'user', updatedAt: 96 },
  ]
  assert.deepEqual(
    filter(rows, ['archived'], ['good', 'archived', 'sub', 'side']).map(row => row.id),
    ['good'],
  )
})

test('openNonBlankExitSession awaits openSession, then selects the Learn panel; rejection returns false', async () => {
  const { openNonBlankExitSession, collectExitSessionRows } = buildExitHelpers()
  const rows = {
    'blank-current': { id: 'blank-current', blank: true, origin: 'user', updatedAt: 999 },
    'good-current': { id: 'good-current', blank: false, origin: 'user', updatedAt: 100 },
    'archived': { id: 'archived', blank: false, origin: 'user', updatedAt: 200 },
    'sub': { id: 'sub', blank: false, origin: 'subagent', updatedAt: 300 },
    'side': { id: 'side', blank: false, origin: 'side', updatedAt: 400 },
    'other-workspace': { id: 'other-workspace', blank: false, origin: 'user', updatedAt: 1000 },
  }
  const workspaces = {
    items: [
      { workspaceId: 'w-current', sessionIds: ['blank-current', 'good-current', 'archived', 'sub', 'side'] },
      { workspaceId: 'w-other', sessionIds: ['other-workspace'] },
    ],
    archivedSessionIds: ['archived'],
  }
  const makeCtx = openSession => {
    const events = []
    let openImpl = openSession
    let selected = 'blank-current'
    return {
      events,
      setOpen(next) { openImpl = next },
      setSelected(id) { selected = id },
      ctx: {
        get(name) {
          if (name === 'sessions') return { list: { getSnapshot: () => ({ byId: rows }) } }
          if (name === 'workspaces') return { list: { getSnapshot: () => workspaces } }
          if (name === 'uiWorkspace') return {
            selection: { getSnapshot: () => ({ sessionId: selected }) },
            openSession: id => openImpl(id),
          }
          return undefined
        },
        layout: { selectPanel: panel => events.push(['panel', panel]) },
      },
    }
  }

  const lifecycle = makeCtx(async id => {
    lifecycle.events.push(['open-start', id])
    await Promise.resolve()
    lifecycle.events.push(['open-end', id])
  })
  assert.deepEqual(collectExitSessionRows(lifecycle.ctx).map(row => row.id), ['blank-current', 'good-current'])
  const pending = openNonBlankExitSession(lifecycle.ctx, undefined, 's1')
  assert.deepEqual(lifecycle.events, [['open-start', 'good-current']])
  assert.equal(await pending, true)
  assert.deepEqual(lifecycle.events, [
    ['open-start', 'good-current'],
    ['open-end', 'good-current'],
    ['panel', null],
  ])

  const failing = makeCtx(() => Promise.reject(new Error('open failed')))
  assert.equal(await openNonBlankExitSession(failing.ctx, [{ id: 'target', blank: false }], 's1'), false)
  assert.deepEqual(failing.events, [])
})

test('exitLearn/onExit use async fire-safe fallbacks and exitLearn passes filtered workspace rows', () => {
  const helper = functionSource('openNonBlankExitSession')
  assert.match(helper, /async function openNonBlankExitSession\(ctx: any, candidates\?: any\[\] \| null, spaceId\?: string\): Promise<boolean>/)
  assert.match(helper, /const rows = Array\.isArray\(candidates\) \? candidates : collectExitSessionRows\(ctx\)/)
  assert.match(helper, /const target = pickNonBlankExitSessionId\(rows\)/)
  assert.match(helper, /await Promise\.resolve\(uiWorkspace\.openSession\(target\)\)/)
  assert.match(helper, /try \{ ctx\?\.layout\?\.selectPanel\?\.\(null\) \} catch/)
  assert.match(helper, /return true/)
  assert.match(helper, /catch \{\s*return false\s*\}/)

  const exit = indexSource.match(/const exitLearn = React\.useCallback\(\(\) => \{([\s\S]*?)\n\s*\}, \[ctx, rowsFor\]\)/)
  assert.ok(exit, 'exitLearn callback exists')
  assert.match(exit[1], /void \(async \(\) => \{/)
  assert.match(exit[1], /const rows = rowsFor\(cur\.activeSpace\.workspaceId\)/)
  assert.match(exit[1], /if \(await openNonBlankExitSession\(ctx, rows, cur\.activeSpace\.id\)\) return/)
  assert.match(exit[1], /fallback\(\)/)
  assert.match(exit[1], /\.catch\(fallback\)/)

  const root = indexSource.slice(indexSource.indexOf('function LearnRoot'))
  const onExit = root.match(/onExit=\{\(\) => \{([\s\S]*?)\}\}>/)
  assert.ok(onExit, 'LearnRoot onExit callback exists')
  assert.match(onExit[1], /void \(async \(\) => \{/)
  assert.match(onExit[1], /if \(await openNonBlankExitSession\(ctx\)\) return/)
  assert.match(onExit[1], /fallback\(\)/)
  assert.match(onExit[1], /\.catch\(fallback\)/)
})

test('only the persistent leading return entry is registered; legacy conditional slots are gone', () => {
  assert.equal((indexSource.match(/conversation\.header\.leading/g) ?? []).length >= 1, true)
  assert.match(indexSource, /name: 'conversation\.header\.leading', id: 'ds-learn\.leading-back'/)
  assert.match(indexSource, /ctx\.slots\.inject\('conversation\.header\.leading'[\s\S]*?LearnWorkspaceLeadingButton as any/)
  assert.doesNotMatch(indexSource, /conversation\.session\.header\.actions/)
  assert.doesNotMatch(indexSource, /conversation\.hero\.options/)
  assert.doesNotMatch(indexSource, /id: 'ds-learn\.back'|id: 'ds-learn\.hero-back'/)
  assert.equal((indexSource.match(/ctx\.slots\.inject\('conversation\.header\.leading'/g) ?? []).length, 1)
  const leading = functionSource('LearnWorkspaceLeadingButton')
  assert.match(leading, /aria-label="学习工作台"/)
  assert.match(leading, /title="返回 DS Learn 学习工作台"/)
  assert.match(leading, /<span>学习工作台<\/span>/)
  assert.doesNotMatch(leading, /sessionId|useSessions|tutorSessionIds/)
})
