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
