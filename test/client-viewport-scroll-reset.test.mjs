import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientDir = path.join(here, '..', 'src', 'client')
const indexSource = fs.readFileSync(path.join(clientDir, 'index.tsx'), 'utf8')
const quizSource = fs.readFileSync(path.join(clientDir, 'pages', 'Quiz.tsx'), 'utf8')
const baseCss = fs.readFileSync(path.join(clientDir, 'base.css'), 'utf8')

function transpileToFunction(functionSource, name) {
  const js = ts.transpileModule(functionSource, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText
  return new Function(`${js}\nreturn ${name};`)()
}

test('scrollPageTop resets main, scrollable ancestors, document and window viewport', () => {
  const helper = quizSource.match(/function scrollPageTop\(root: HTMLElement \| null\): void \{([\s\S]*?)\n\}/)
  assert.ok(helper, 'Quiz scrollPageTop helper exists')
  const scrollPageTop = transpileToFunction(`function scrollPageTop(root) {${helper[1]}}`, 'scrollPageTop')
  const outer = { scrollTop: 12, parentElement: null }
  const main = { scrollTop: 420, parentElement: outer }
  const scrolling = { scrollTop: 55 }
  const root = {
    closest: selector => (selector === '.dsl-main' ? main : null),
    parentElement: outer,
    ownerDocument: { scrollingElement: scrolling },
  }
  let called = null
  const previousWindow = globalThis.window
  globalThis.window = { scrollTo: options => { called = options } }
  try {
    scrollPageTop(root)
    assert.equal(main.scrollTop, 0)
    assert.equal(outer.scrollTop, 0)
    assert.equal(scrolling.scrollTop, 0)
    assert.deepEqual(called, { top: 0, left: 0, behavior: 'auto' })
  } finally {
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
})

test('LearnFrame layout reset also clears ancestors, document and window viewport', () => {
  const effect = indexSource.match(
    /const mainRef = React\.useRef<HTMLElement \| null>\(null\)\s*\n\s*React\.useLayoutEffect\(\(\) => \{([\s\S]*?)\n\s*\}, \[([^\]]+)\]\)/,
  )
  assert.ok(effect, 'LearnFrame mainRef effect exists')
  assert.match(effect[1], /ownerDocument\?\.scrollingElement/)
  assert.match(effect[1], /window\.scrollTo\(\{ top: 0, left: 0, behavior: 'auto' \}\)/)
  const outer = { scrollTop: 37, parentElement: null }
  const scrolling = { scrollTop: 22 }
  const main = { scrollTop: 180, parentElement: outer, ownerDocument: { scrollingElement: scrolling } }
  let called = null
  const previousWindow = globalThis.window
  globalThis.window = { scrollTo: options => { called = options } }
  try {
    const runEffect = new Function('mainRef', effect[1])
    runEffect({ current: main })
    assert.equal(main.scrollTop, 0)
    assert.equal(outer.scrollTop, 0)
    assert.equal(scrolling.scrollTop, 0)
    assert.deepEqual(called, { top: 0, left: 0, behavior: 'auto' })
    runEffect({ current: null })
  } finally {
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
})

test('desktop Learn shell bar is sticky so it stays visible inside an outer scroll frame', () => {
  assert.match(baseCss, /\.dsl-shellbar\s*\{[^}]*position:\s*sticky[^}]*top:\s*0/s)
  assert.match(baseCss, /\.dsl-mobile-top\s*\{[^}]*position:\s*sticky/s)
})
