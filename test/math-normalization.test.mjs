import test from 'node:test'
import assert from 'node:assert/strict'
import katex from 'katex'
import { normalizeMathMarkdown } from '../src/shared/math.ts'

function mathTokens(markdown) {
  return [...String(markdown).matchAll(/\$\$[\s\S]*?\$\$|\$[^$\n]+?\$/g)].map(match => match[0])
}

function assertAllKatex(markdown) {
  const tokens = mathTokens(markdown)
  assert.ok(tokens.length > 0, `expected math tokens in: ${markdown}`)
  for (const token of tokens) {
    const display = token.startsWith('$$')
    const tex = token.slice(display ? 2 : 1, display ? -2 : -1).trim()
    const html = katex.renderToString(tex, {
      displayMode: display, throwOnError: false, errorColor: 'currentColor',
      strict: 'ignore', trust: false, output: 'htmlAndMathml',
    })
    assert.ok(!html.includes('katex-error'), `invalid KaTeX: ${tex}`)
    assert.ok(!html.includes('ParseError'), `invalid KaTeX: ${tex}`)
  }
  return tokens
}

test('plain-text limits, trig functions and fill blanks become valid KaTeX', () => {
  const out = normalizeMathMarkdown('lim(x→0)(sin2x/(3x)+x sin(1/(3x)))=______。')
  assert.match(out, /^\$\\lim_\{x\\to 0\}/)
  assert.match(out, /\\sin 2x/)
  assert.match(out, /\\underline\{\\qquad\}/)
  assert.ok(out.endsWith('。'))
  assertAllKatex(out)
})

test('bare LaTeX fractions, integrals and options are wrapped without changing TeX commands', () => {
  const raw = String.raw`\frac{d}{dx}\int_a^b f(x)\mathrm{d}x=f(x)`
  const out = normalizeMathMarkdown(raw)
  assert.equal(out, '$' + raw + '$')
  const opts = normalizeMathMarkdown(String.raw`\cos\frac{x}{2}+C`)
  assert.match(opts, /^\$\\cos\\frac\{x\}\{2\}\+C\$/)
  assertAllKatex(opts)
  const rawLimit = String.raw`\lim_{x\to\infty}\frac{(x+2)^3}{x(2x-3)^2}\sin\frac{3}{x}`
  assert.equal(normalizeMathMarkdown('计算：' + rawLimit), '计算：$' + rawLimit + '$')
})

test('unicode super/subscripts, radicals and paren exponents are converted', () => {
  const out = normalizeMathMarkdown('∫₀¹|2x-1|dx=______；x²−1=0；√(x²−1)；e^(2x)；x₀。')
  assert.match(out, /\\int_\{0\}\^\{1\}/)
  assert.match(out, /x\^\{2\}/)
  assert.match(out, /\\sqrt\{x\^\{2\}-1\}/)
  assert.match(out, /e\^\{2x\}/)
  assert.match(out, /x_\{0\}/)
  assertAllKatex(out)
})

test('piecewise braces remain visible and derivative/differential prose is normalized', () => {
  const piecewise = normalizeMathMarkdown('设 f(x)={ tanx/x, x<0; e^(2x)+3, x≥0 }，求 f‴(0)。')
  assert.match(piecewise, /\\\{/)
  assert.match(piecewise, /\\\}/)
  assert.match(piecewise, /f'''\(0\)/)
  assertAllKatex(piecewise)
  const prose = normalizeMathMarkdown('设函数f(x)二阶可导，求 y′(x)，dy。')
  assert.match(prose, /\$f\(x\)\$/)
  assert.match(prose, /\$y'\(x\)\$/)
  assert.match(prose, /\$dy\$/)
})

test('existing math, inline code and Markdown structure are preserved; normalization is idempotent', () => {
  const input = '## x=1 与 $x^2$\n- 已有 `\\frac{1}{2}` 公式\n使用 $\\frac{1}{2}$ 和 \\(x+1\\)，再写 x+1。'
  const once = normalizeMathMarkdown(input)
  const twice = normalizeMathMarkdown(once)
  assert.equal(twice, once)
  assert.match(once, /^## /)
  assert.match(once, /\n- 已有 /)
  assert.ok(once.includes('$x^2$'))
  assert.ok(once.includes('`\\frac{1}{2}`'))
  assert.ok(once.includes('$\\frac{1}{2}$'))
  assert.ok(once.includes('\\(x+1\\)'))
  assert.match(once, /\$x\+1\$/)
  assertAllKatex(once)
})

test('plain Chinese and simple numbers are not wrapped as math', () => {
  assert.equal(normalizeMathMarkdown('这是第 2 页的说明文字，不需要公式。'), '这是第 2 页的说明文字，不需要公式。')
  assert.equal(normalizeMathMarkdown('1'), '1')
  assert.equal(normalizeMathMarkdown('Markdown 与 PDF'), 'Markdown 与 PDF')
  assert.equal(normalizeMathMarkdown('one-shot test-1 page-2'), 'one-shot test-1 page-2')
  assert.equal(normalizeMathMarkdown('The equation is x=1.'), 'The equation is x=1.')
  assert.equal(normalizeMathMarkdown('file_name _note_'), 'file_name _note_')
})

test('bare multi-character superscripts, escaped percent and TeX right-dot stay valid', () => {
  const out = normalizeMathMarkdown('e^-x；e^-12；x^+10；x_-1；x^12；P=50%；f(x)=\\left.x\\right.')
  assert.match(out, /e\^\{-x\}/)
  assert.match(out, /e\^\{-12\}/)
  assert.match(out, /x\^\{?\+10\}?/)
  assert.match(out, /x_\{-1\}/)
  assert.match(out, /x\^\{12\}/)
  assert.match(out, /50\\%/)
  assert.match(out, /\\right\.\$/)
  assertAllKatex(out)
})

test('CJK inside TeX text and multi-line display environments are preserved', () => {
  const text = normalizeMathMarkdown('条件 \\text{当 } x>0。')
  assert.match(text, /\$\\text\{当 \} x>0\$/)
  assertAllKatex(text)
  const env = '\\begin{aligned}\nx &= 1 \\\\\ny &= 2\n\\end{aligned}'
  const out = normalizeMathMarkdown(env)
  assert.equal(out, `$$${env}$$`)
  assertAllKatex(out)
})

test('indented Markdown lists keep their marker outside math', () => {
  const out = normalizeMathMarkdown('    - x=1\n')
  assert.equal(out, '    - $x=1$\n')
})

test('Markdown tables, English prose and currency are not mistaken for math', () => {
  const table = '| 项目 | 数值 |\n|---|---|\n| x=1 | 是 |\n'
  assert.equal(normalizeMathMarkdown(table), table)
  assert.equal(normalizeMathMarkdown('Answer: x=1'), 'Answer: x=1')
  assert.equal(normalizeMathMarkdown('cosine x=1'), 'cosine x=1')
  const price = '花费 $5，且 x=1。'
  const once = normalizeMathMarkdown(price)
  assert.equal(once, '花费 ＄5，且 $x=1$。')
  assert.equal(normalizeMathMarkdown(once), once)
})

test('radicals over TeX commands, ampersands, hashes, empty scripts, bold and multiplication stay valid', () => {
  const out = normalizeMathMarkdown('√\\frac{1}{2}；A&B=1；C#=1；x=_；**x=1**；2*3=6。')
  assert.match(out, /\\sqrt\{\\frac\{1\}\{2\}\}/)
  assert.match(out, /A\\&B=1/)
  assert.match(out, /C\\#=1/)
  assert.match(out, /x=\\_/)
  assert.match(out, /\*\*\$x=1\$\*\*/)
  assert.match(out, /2\\cdot 3=6/)
  assertAllKatex(out)
})

test('bare inline environments next to a formula are never glued into three dollars', () => {
  const raw = '设 f(x)=\\begin{cases}x,&x<0\\\\x^2,&x\\ge0\\end{cases}，求 f(0)。'
  assert.equal(normalizeMathMarkdown(raw), raw)
  assert.ok(!normalizeMathMarkdown(raw).includes('$$$'))
})

test('English labels, nested TeX text, operatorname and sqrt over a power stay correct', () => {
  for (const text of ['Solution: x=1', 'Result: x=1', 'Proof: x=1', 'Method: x=1', 'Area: x=1', 'Thus x=1']) {
    assert.equal(normalizeMathMarkdown(text), text)
  }
  const nestedText = '\\text{当 $x>0$ 时，} y=1'
  assert.equal(normalizeMathMarkdown(nestedText), nestedText)
  const nestedBold = '\\text{当 \\textbf{且} } x>0'
  assert.equal(normalizeMathMarkdown(nestedBold), nestedBold)
  const operator = normalizeMathMarkdown('\\operatorname{arcsinh} x')
  assert.equal(operator, '$\\operatorname{arcsinh} x$')
  assertAllKatex(operator)
  const rootPower = normalizeMathMarkdown('√x²=1')
  assert.equal(rootPower, '$\\sqrt{x^{2}}=1$')
  assertAllKatex(rootPower)
  assert.equal(normalizeMathMarkdown('\\$5'), '＄5')
})

test('existing escaped-dollar math/code, escaped braces, set braces and HTML tags stay intact', () => {
  assert.equal(normalizeMathMarkdown('$\\$5$'), '$\\$5$')
  assert.equal(normalizeMathMarkdown('`\\$5`'), '`\\$5`')
  assert.equal(normalizeMathMarkdown('\\{x=1\\}'), '$\\{x=1\\}$')
  const set = normalizeMathMarkdown('f(x)=\\frac{1}{2}, x∈{1,2}')
  assert.equal(set, '$f(x)=\\frac{1}{2}, x\\in \\{1,2\\}$')
  assertAllKatex(set)
  const html = '第一行<br>第二行 <span class="x">值</span>'
  assert.equal(normalizeMathMarkdown(html), html)
})
