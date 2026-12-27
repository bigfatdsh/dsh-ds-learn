/**
 * Normalize mixed Chinese/English mathematical text into Markdown + KaTeX.
 *
 * The model is instructed to emit `$...$` / `$$...$$`, but older imports and
 * occasional provider misses contain plain linear notation (`lim(x→0)`,
 * `∫₀¹`, `e^(2x)`) or bare LaTeX (`\frac{1}{2}`). This module is deterministic:
 * it only wraps likely math spans and never changes Chinese wording. Existing
 * math delimiters and inline code are preserved verbatim.
 */

const CJK_OR_FULLWIDTH = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/
const NON_CJK_RUN = /[^\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]+/g
const PROTECTED = /```[\s\S]*?```|\$\$[\s\S]*?\$\$|\$(?:\\.|[^$\n])+?\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]|`[^`\n]+`/g
const MATH_SIGNAL = /\\[A-Za-z]+|[=<>^]|[→←≤≥≠≈∞π∫∮∑∏√·×÷±∂∇Δξθαβγλμσφω]|[²³⁴⁵⁶⁷⁸⁹⁰₁₂₃₄₅₆₇₈₉₀₋₊ˣⁿ′″‴]|\b(?:arcsin|arccos|arctan|arccot|sinh|cosh|tanh|sin|cos|tan|cot|sec|csc|ln|log|exp|lim)\b|\b[A-Za-z](?:′|'{1,3})?\s*\(\s*[A-Za-z0-9]+\s*\)|\b(?:dx|dy|dt|du|dv|dz)\b|\b[A-Za-z]_\{?[+-]?[A-Za-z0-9]|\d+\s*\/\s*\d+|\b[A-Za-z]\s*\/\s*[A-Za-z0-9(]|(?<![A-Za-z])[A-Za-z0-9)]\s*[+\-]\s*\d|\b[A-Za-z]\s*[+\-]\s*[A-Za-z]\b|\)\s*[+\-]\s*[A-Za-z(]|[A-Za-z0-9)]\s*\^\s*[A-Za-z0-9(]/

const SUP: Record<string, string> = {
  '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4', '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9',
  '⁺': '+', '⁻': '-', '⁼': '=', '⁽': '(', '⁾': ')', 'ⁿ': 'n', 'ˣ': 'x',
}
const SUB: Record<string, string> = {
  '₀': '0', '₁': '1', '₂': '2', '₃': '3', '₄': '4', '₅': '5', '₆': '6', '₇': '7', '₈': '8', '₉': '9',
  '₊': '+', '₋': '-', '₌': '=', '₍': '(', '₎': ')',
}
const SYMBOLS: Record<string, string> = {
  '→': '\\to ', '←': '\\leftarrow ', '↔': '\\leftrightarrow ', '⇒': '\\Rightarrow ', '⇔': '\\Leftrightarrow ',
  '≤': '\\le ', '≥': '\\ge ', '≠': '\\ne ', '≈': '\\approx ', '≡': '\\equiv ',
  '∞': '\\infty ', 'π': '\\pi ', 'Δ': '\\Delta ', 'δ': '\\delta ', 'ξ': '\\xi ', 'θ': '\\theta ',
  'α': '\\alpha ', 'β': '\\beta ', 'γ': '\\gamma ', 'η': '\\eta ', 'κ': '\\kappa ', 'λ': '\\lambda ',
  'μ': '\\mu ', 'ν': '\\nu ', 'ρ': '\\rho ', 'σ': '\\sigma ', 'τ': '\\tau ', 'φ': '\\varphi ',
  'χ': '\\chi ', 'ψ': '\\psi ', 'ω': '\\omega ', 'Γ': '\\Gamma ', 'Θ': '\\Theta ', 'Λ': '\\Lambda ',
  'Π': '\\Pi ', 'Σ': '\\Sigma ', 'Φ': '\\Phi ', 'Ψ': '\\Psi ', 'Ω': '\\Omega ',
  '∂': '\\partial ', '∇': '\\nabla ', '∫': '\\int ', '∬': '\\iint ', '∮': '\\oint ', '∑': '\\sum ', '∏': '\\prod ',
  '·': '\\cdot ', '×': '\\times ', '÷': '\\div ', '±': '\\pm ', '∓': '\\mp ', '∈': '\\in ', '∉': '\\notin ',
  '∪': '\\cup ', '∩': '\\cap ', '∅': '\\varnothing ', '∀': '\\forall ', '∃': '\\exists ',
  '−': '-', '–': '-', '—': '-', '′': "'", '″': "''", '‴': "'''",
}

const FUNCTION_NAMES = [
  'arcsin', 'arccos', 'arctan', 'arccot', 'sinh', 'cosh', 'tanh',
  'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'ln', 'log', 'exp', 'lim', 'max', 'min',
]
const FUNCTION_RE = new RegExp(`(?<![\\\\A-Za-z])(${FUNCTION_NAMES.join('|')})`, 'g')

function mapUnicode(s: string): string {
  let out = s.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿˣ]+/g, run => `^{${[...run].map(ch => SUP[ch] ?? ch).join('')}}`)
  out = out.replace(/[₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎]+/g, run => `_{${[...run].map(ch => SUB[ch] ?? ch).join('')}}`)
  out = out.replace(/[→←↔⇒⇔≤≥≠≈≡∞πΔδξθαβγηκλμνρστφχψωΓΘΛΠΣΦΨΩ∂∇∫∬∮∑∏·×÷±∓∈∉∪∩∅∀∃−–—′″‴]/g, ch => SYMBOLS[ch] ?? ch)
  return out
}

/** Read one balanced `{...}` TeX argument starting at `start`. */
function readTexGroup(input: string, start: number): { end: number } | null {
  if (input[start] !== '{') return null
  let depth = 1
  for (let i = start + 1; i < input.length; i++) {
    if (input[i] === '{') depth++
    else if (input[i] === '}') {
      depth--
      if (depth === 0) return { end: i }
    }
  }
  return null
}

/** Replace `√(...)`, `√{...}` and `√x` while handling nested radicals. */
function replaceSqrt(input: string): string {
  let out = ''
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!
    if (ch !== '√') { out += ch; continue }
    let j = i + 1
    while (input[j] === ' ') j++
    if (j >= input.length) { out += '\\surd '; i = j - 1; continue }
    let inner = ''
    let grouped = false
    if (input[j] === '(') {
      grouped = true
      let depth = 1
      let k = j + 1
      for (; k < input.length; k++) {
        if (input[k] === '(') depth++
        else if (input[k] === ')') { depth--; if (depth === 0) break }
        inner += input[k]
      }
      i = k < input.length ? k : input.length - 1
    } else if (input[j] === '{') {
      grouped = true
      let depth = 1
      let k = j + 1
      for (; k < input.length; k++) {
        if (input[k] === '{') depth++
        else if (input[k] === '}') { depth--; if (depth === 0) break }
        inner += input[k]
      }
      i = k < input.length ? k : input.length - 1
    } else if (input[j] === '\\') {
      const cmd = /^\\[A-Za-z]+/.exec(input.slice(j))
      inner = cmd ? cmd[0] : input[j]!
      let end = j + inner.length
      // Keep command arguments (`\frac{a}{b}`) inside the radicand.
      for (;;) {
        let cursor = end
        while (input[cursor] === ' ') cursor++
        const group = readTexGroup(input, cursor)
        if (!group) break
        inner += input.slice(end, group.end + 1)
        end = group.end + 1
      }
      i = end - 1
    } else if (input.codePointAt(j)! > 0xffff) {
      inner = String.fromCodePoint(input.codePointAt(j)!)
      i = j + 1
    } else {
      inner = input[j]!
      i = j
    }
    if (!grouped) {
      let cursor = i + 1
      while (input[cursor] === '^' || input[cursor] === '_') {
        const group = readTexGroup(input, cursor + 1)
        if (!group) break
        inner += input.slice(cursor, group.end + 1)
        i = group.end
        cursor = i + 1
      }
    }
    out += `\\sqrt{${replaceSqrt(inner.trim())}}`
  }
  return out
}

/** Turn linear `x^(a+b)` / `x_(n+1)` into TeX groups. */
function replaceParenScripts(input: string): string {
  let out = ''
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!
    if ((ch === '^' || ch === '_') && input[i + 1] === '(') {
      let depth = 1
      let k = i + 2
      let inner = ''
      for (; k < input.length; k++) {
        if (input[k] === '(') depth++
        else if (input[k] === ')') { depth--; if (depth === 0) break }
        inner += input[k]
      }
      if (depth === 0) {
        out += ch + '{' + replaceParenScripts(inner) + '}'
        i = k
        continue
      }
    }
    out += ch
  }
  return out
}

/** Bare multi-character scripts render incorrectly in TeX (`e^-x`, `x^12`). */
function replaceBareScripts(input: string): string {
  return input
    .replace(/\^(?!\{)([+-](?:\d+|[A-Za-z])|\d{2,})/g, (_m, token: string) => `^{${token}}`)
    .replace(/_(?!\{)([+-](?:\d+|[A-Za-z])|\d{2,})/g, (_m, token: string) => `_{${token}}`)
}

function convertFunctions(s: string): string {
  return s
    .replace(FUNCTION_RE, (_m, name: string) => `\\${name} `)
    .replace(/\\lim\s+\(([^()]*)\)/g, '\\lim_{$1}')
    .replace(/\\lim\s+_/g, '\\lim_')
    .replace(/\\int\s+_/g, '\\int_')
    .replace(/\\sum\s+_/g, '\\sum_')
    .replace(/\\prod\s+_/g, '\\prod_')
}

function escapePlainBraces(s: string): string {
  const stack: boolean[] = []
  let out = ''
  for (const ch of s) {
    if (ch === '{') {
      const trimmed = out.trimEnd()
      const trailingSlashes = /\\+$/.exec(trimmed)?.[0].length ?? 0
      if (trailingSlashes % 2 === 1) {
        stack.push(true)
        out += '{'
        continue
      }
      const open = trimmed.endsWith('^') || trimmed.endsWith('_') || /\\[A-Za-z]+$/.test(trimmed)
      stack.push(open)
      out += open ? '{' : '\\{'
    } else if (ch === '}') {
      const open = stack.pop()
      out += open === false ? '\\}' : '}'
    } else out += ch
  }
  return out
}

function plainToTex(raw: string): string {
  const hadRawTex = /\\[A-Za-z]+/.test(raw)
  let s = mapUnicode(raw)
  s = replaceSqrt(s)
  s = replaceParenScripts(s)
  s = replaceBareScripts(s)
  s = s.replace(/_{2,}/g, '\\underline{\\qquad}')
  const protectedCommands: string[] = []
  s = s.replace(/\\(?:operatorname|mathrm|text)\{[^{}]*\}/g, block => {
    const index = protectedCommands.push(block) - 1
    return String.fromCharCode(0xe900 + index)
  })
  s = convertFunctions(s)
  s = s.replace(/[\ue900-\uf8ff]/g, ch => protectedCommands[ch.charCodeAt(0) - 0xe900] ?? ch)
  s = s.replace(/(?<!\\)%/g, '\\%')
  s = s.replace(/(?<!\\)&/g, '\\&').replace(/(?<!\\)#/g, '\\#').replace(/(?<!\\)\*/g, '\\cdot ')
  s = s.replace(/(?<![\\A-Za-z0-9}])_(?![{A-Za-z0-9\\])/g, '\\_')
  s = s.replace(/(?<![\\A-Za-z0-9}?])\^(?![{A-Za-z0-9+\-\\(])/g, '\\^{}')
  s = s.replace(/(\\(?:in|notin|subset|subseteq|supset|supseteq)\s*)\{([^{}]*)\}/g, (_m, op: string, body: string) => `${op}\\{${body}\\}`)
  if (!hadRawTex) s = escapePlainBraces(s)
  // A bare `^` without a single-token operand would be invalid KaTeX; keep the
  // original text readable instead of turning the whole question into an error.
  s = s.replace(/\s+/g, ' ').trim()
  return s
}

function normalizePlainRun(run: string): string {
  if (run.includes('`') || run.includes('](')) return run
  const bold = /^(\s*)\*\*([^*]+)\*\*([.,;:!?]*\s*)$/.exec(run)
  if (bold) return `${bold[1]}**${normalizePlainRun(bold[2]!)}**${bold[3]}`
  if (run.includes('*') && !/[A-Za-z0-9)]\s*\*\s*[A-Za-z0-9(]/.test(run)) return run
  const lead = /^\s*/.exec(run)?.[0] ?? ''
  const trail = /\s*$/.exec(run)?.[0] ?? ''
  let core = run.slice(lead.length, run.length - trail.length)
  if (!core) return run
  let suffix = ''
  const trailing = /[.,;:!?]+$/.exec(core)
  if (trailing) {
    let trailingText = trailing[0]
    // `\right.` / `\left.` use a literal dot as their delimiter; it is part of
    // the TeX and must never be stripped as sentence punctuation.
    if (trailingText.startsWith('.') && /\\(?:right|left)$/.test(core.slice(0, -trailingText.length))) {
      trailingText = trailingText.slice(1)
    }
    suffix = trailingText
    if (suffix.length) core = core.slice(0, -suffix.length)
  }
  if (!core || !MATH_SIGNAL.test(core)) return run
  // Keep Markdown structural markers and prose-like English untouched.
  if (/^[A-Za-z][A-Za-z'-]+$/.test(core) && !/^(?:dx|dy|dt|du|dv|dz)$/i.test(core)) return run
  const proseCandidate = core.replace(/\\[A-Za-z]+/g, ' ')
  const allowedMathWord = (word: string): boolean => {
    const lower = word.toLowerCase()
    if (/^(?:dx|dy|dt|du|dv|dz)$/.test(lower) || /^[a-z]{1,2}$/.test(lower)) return true
    return FUNCTION_NAMES.some(fn => new RegExp(`^${fn}(?:[0-9]+[a-z]{0,2}|[a-z]{1,2})?$`).test(lower))
  }
  const unknownProse = (proseCandidate.match(/[A-Za-z]{2,}/g) ?? []).some(word => !allowedMathWord(word))
  if (unknownProse) return run
  const tex = plainToTex(core)
  if (!tex) return run
  return `${lead}$${tex}$${suffix}${trail}`
}

function normalizePlainSegment(segment: string): string {
  // Valid math delimiters are already split out as PROTECTED tokens, so any
  // dollar sign left here is an unpaired currency/literal sign. Turn it into a
  // full-width sign so it cannot pair with a later normalized `$...$` span.
  segment = segment.replace(/\\?\$/g, '＄')
  const saved: string[] = []
  const withProtectedTags = segment.replace(/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/g, tag => {
    const index = saved.push(tag) - 1
    return String.fromCharCode(0xe000 + Math.min(index, 0x18ff))
  })
  const withProtectedCjk = withProtectedTags.replace(/\\[A-Za-z]+\{[^{}]*[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff][^{}]*\}/g, block =>
    block.replace(/[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g, ch => {
      const index = saved.push(ch) - 1
      return String.fromCharCode(0xe000 + Math.min(index, 0x18ff))
    }))
  const normalized = withProtectedCjk.split('\n').map(line => {
    if (/^\s*\|.*\|\s*$/.test(line) || /^\s*\|?\s*:?-{3,}/.test(line)) return line
    const prefix = /^(\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+))/.exec(line)
    if (!prefix) return line.replace(NON_CJK_RUN, run => normalizePlainRun(run))
    return prefix[1]! + line.slice(prefix[1]!.length).replace(NON_CJK_RUN, run => normalizePlainRun(run))
  }).join('\n')
  return normalized.replace(/[\ue000-\uf8ff]/g, ch => saved[ch.charCodeAt(0) - 0xe000] ?? ch)
}

export function normalizeMathMarkdown(value: unknown): string {
  const text = String(value ?? '')
  if (/\\text(?:bf|it|rm|sf|tt)?\{[^{}]*(?:\$|\\[A-Za-z]+\{)/.test(text)) return text
  // A bare TeX environment is already layout-level TeX. Only wrap it when it is
  // the whole value; for mixed prose, leave it untouched rather than splitting
  // it into invalid fragments.
  if (/\\begin\{[A-Za-z*]+\}/.test(text)) {
    const trimmed = text.trim()
    return /^\\begin\{[A-Za-z*]+\}[\s\S]*\\end\{[A-Za-z*]+\}$/.test(trimmed) ? `$$${trimmed}$$` : text
  }
  if (!text || !/[A-Za-z0-9\\^_=<>$]/.test(text) || CJK_OR_FULLWIDTH.test(text) === false && !MATH_SIGNAL.test(text) && !/\$/.test(text)) return text
  let out = ''
  let last = 0
  for (const m of text.matchAll(PROTECTED)) {
    const start = m.index ?? 0
    out += normalizePlainSegment(text.slice(last, start))
    out += m[0]
    last = start + m[0].length
  }
  out += normalizePlainSegment(text.slice(last))
  return out
}
