import fs from 'node:fs'
import path from 'node:path'
import { inflateRawSync } from 'node:zlib'
import type { QuestionOption, QuestionType } from '../shared/types.ts'
import { decodeTextBuffer, extractDocxStructuredText, extractImportDocumentByFormat } from './document-text.ts'
import { stripHtml } from './importer.ts'

export interface ParsedSourceQuestion {
  number: string
  numberValue?: number
  typeHint?: QuestionType
  rawTypeHint?: string
  stem: string
  options: QuestionOption[]
  answerText: string
  answerLetters: string[]
  trueFalseChoice?: 'true' | 'false'
  explanation: string
  subparts?: string[]
  raw: string
}

/** One `题号 -> 答案` pair parsed from a centralized answer-key section. */
export interface ParsedAnswerKeyEntry {
  number: string
  numberValue?: number
  answerText: string
  answerLetters: string[]
  trueFalseChoice?: 'true' | 'false'
  section?: string
  raw: string
}

/** One centralized answer-key section, e.g. `参考答案：1.A 2.AC` or `一、选择题答案 1.B 2.C`. */
export interface ParsedAnswerKeySection {
  section?: string
  entries: ParsedAnswerKeyEntry[]
  raw: string
}

/** Internal side table: question section membership without changing the public ParsedSourceQuestion shape. */
const questionSectionMeta = new WeakMap<ParsedSourceQuestion, string>()

function inheritQuestionSection(from: ParsedSourceQuestion, to: ParsedSourceQuestion): ParsedSourceQuestion {
  const section = questionSectionMeta.get(from)
  if (section) questionSectionMeta.set(to, section)
  return to
}

function typeFromHint(raw: string): QuestionType | undefined {
  const text = raw.normalize('NFKC').trim().toLowerCase()
  if (/多选|多项|不定项|多选.*(?:题|选择)/.test(text)) return 'multiple'
  if (/单选|单项|选择(?:题)?$/.test(text)) return 'single'
  if (/判断/.test(text)) return 'true_false'
  if (/计算/.test(text)) return 'calculation'
  if (/简答|问答/.test(text)) return 'short'
  if (/论述|分析|材料/.test(text)) return 'essay'
  if (/填空/.test(text)) return 'fill'
  return undefined
}

function stripLeadingQuestionMarker(line: string): { number: string; rest: string } | null {
  const match = /^\s*(\d+)\s*[.．、)）]\s*(.*)$/.exec(line)
  if (!match) return null
  return { number: match[1]!, rest: match[2] ?? '' }
}

function stripTypeMarker(text: string): { rest: string; rawTypeHint?: string; typeHint?: QuestionType } {
  let rest = text
  let rawTypeHint: string | undefined
  let typeHint: QuestionType | undefined
  // A type label immediately after the question number, e.g. （单选） / 【判断题】 / (多选).
  const bracket = /^\s*[（(【\[]\s*([^）)】\]]{1,12})\s*[）)】\]]\s*/.exec(rest)
  if (bracket) {
    const inside = bracket[1]!.trim()
    const mapped = typeFromHint(inside)
    if (mapped) {
      rest = rest.slice(bracket[0].length)
      rawTypeHint = inside
      typeHint = mapped
    }
  }
  if (!typeHint) {
    const plain = /^\s*(单选|多选|判断题|判断|选择题|计算题|计算|简答题|简答|论述题|论述|填空题|填空)(?:\s*[:：.．、-]\s*|\s+|$)/.exec(rest)
    if (plain) {
      const mapped = typeFromHint(plain[1]!)
      if (mapped) {
        rest = rest.slice(plain[0].length)
        rawTypeHint = plain[1]
        typeHint = mapped
      }
    }
  }
  return { rest, rawTypeHint, typeHint }
}

function normalizeParseText(input: string): string {
  return String(input ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
}

function normalizedLine(line: string): string {
  return String(line ?? '').normalize('NFKC').replace(/\u00a0/g, ' ').trim()
}

function stripOuterPipes(line: string): string {
  let text = String(line ?? '').trim()
  if (text.startsWith('|')) text = text.slice(1).trim()
  if (text.endsWith('|')) text = text.slice(0, -1).trim()
  return text
}

const TABLE_BORDER_LINE = /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/

function isTableBorderLine(line: string): boolean {
  return TABLE_BORDER_LINE.test(line.trim())
}

function normalizeAnswerText(raw: string): string {
  return String(raw ?? '').normalize('NFKC').replace(/\u00a0/g, ' ').trim()
}

const CHOICE_SEPARATOR = /[\s,，、/\\;；&+和与及|]/
const CHOICE_ANSWERISH_LINE = /^[A-Za-z\s,，、/\\;；&+和与及|.。选故应项()（）[\]【】]+$/

function trimAnswerPunctuation(text: string): string {
  return text.trim().replace(/[。．.;；]+$/u, '').trim()
}

function orderChoiceLetters(letters: string[], keys: string[]): string[] {
  const order = new Map<string, number>()
  keys.forEach((key, index) => {
    const normalized = key.toUpperCase()
    if (/^[A-Z]$/.test(normalized) && !order.has(normalized)) order.set(normalized, index)
  })
  return [...new Set(letters.map(letter => letter.toUpperCase()))].sort((a, b) => {
    const ai = order.get(a)
    const bi = order.get(b)
    if (ai !== undefined && bi !== undefined) return ai - bi
    if (ai !== undefined) return -1
    if (bi !== undefined) return 1
    return a.localeCompare(b)
  })
}

interface StrictChoiceAnswer {
  letters: string[]
  consumed: string
  rest: string
}

/** Strictly parse a leading answer expression (`AC`, `A、C`, `A和C`, …). Anything unexpected rejects the whole prefix. */
function parseStrictChoiceAnswer(raw: string, allowedLetters: string[]): StrictChoiceAnswer | null {
  let source = normalizeAnswerText(raw)
  if (!source) return null
  if ((source.startsWith('(') && source.endsWith(')'))
    || (source.startsWith('[') && source.endsWith(']'))
    || (source.startsWith('【') && source.endsWith('】'))) {
    source = source.slice(1, -1).trim()
    if (!source) return null
  }
  const allowed = new Set(
    allowedLetters.map(letter => letter.toUpperCase()).filter(letter => /^[A-Z]$/.test(letter)),
  )
  if (allowed.size === 0) return null
  let pos = 0
  const lead = /^(?:故|应|所以)?\s*(?:选择|选)\s*/.exec(source)
  if (lead && lead[0].length < source.length) pos = lead[0].length
  while (pos < source.length && /\s/.test(source[pos]!)) pos += 1
  const letters: string[] = []
  let lastLetterEnd = pos
  let i = pos
  let sawLetter = false
  while (i < source.length) {
    const ch = source[i]!
    if (/[A-Za-z]/.test(ch)) {
      const upper = ch.toUpperCase()
      if (!allowed.has(upper)) return null
      letters.push(upper)
      sawLetter = true
      i += 1
      lastLetterEnd = i
      continue
    }
    if (CHOICE_SEPARATOR.test(ch)) {
      i += 1
      continue
    }
    if (ch === '。' || ch === '．' || ch === '.') {
      if (!sawLetter) return null
      const rest = source.slice(i + 1).trim()
      if (!rest || /^[。．.;；\s]*$/.test(rest)) {
        return { letters, consumed: source.slice(pos, lastLetterEnd).trim(), rest: '' }
      }
      return { letters, consumed: source.slice(pos, lastLetterEnd).trim(), rest }
    }
    if (sawLetter && (ch === '项' || ch === '选')) {
      const suffix = source.startsWith('选项', i) ? '选项' : ch === '项' ? '项' : ''
      if (suffix) {
        const after = source.slice(i + suffix.length)
        if (/^[\s。．.;；]*$/.test(after)) {
          return { letters, consumed: source.slice(pos, lastLetterEnd).trim(), rest: '' }
        }
      }
    }
    return null
  }
  if (!sawLetter) return null
  return { letters, consumed: source.slice(pos, lastLetterEnd).trim(), rest: '' }
}

function splitInlineExplanation(text: string): { answer: string; explanation: string } | null {
  const source = String(text ?? '')
  if (!source.trim()) return null
  const candidates: Array<{ index: number; end: number }> = []
  const bracket = /(?:【\s*(?:解析|详解|分析|解答)\s*】|\[\s*(?:解析|详解|分析|解答)\s*\])\s*[:：]?/.exec(source)
  if (bracket) candidates.push({ index: bracket.index, end: bracket.index + bracket[0].length })
  const plain = /(?:^|[。．.;；,，!?！？\s])\s*(?:解析|详解|分析|解答)\s*[:：]\s*/.exec(source)
  if (plain) candidates.push({ index: plain.index, end: plain.index + plain[0].length })
  if (candidates.length === 0) return null
  candidates.sort((a, b) => a.index - b.index)
  const found = candidates[0]!
  const answer = source.slice(0, found.index).replace(/[。．.;；,，!?！？\s]+$/u, '').trim()
  const explanation = source.slice(found.end).trim()
  return { answer, explanation }
}

function parseChoiceLettersFromText(text: string, keys: string[]): string[] {
  const parts: string[] = []
  let started = false
  for (const line of normalizeParseText(text).split('\n')) {
    let candidate = normalizedLine(line)
    if (!candidate) {
      if (started) break
      continue
    }
    const inline = splitInlineExplanation(candidate)
    if (inline) {
      if (!inline.answer) break
      candidate = inline.answer.trim()
    }
    if (!candidate) {
      if (started) break
      continue
    }
    if (!CHOICE_ANSWERISH_LINE.test(candidate)) break
    parts.push(candidate)
    started = true
  }
  if (parts.length === 0) return []
  const parsed = parseStrictChoiceAnswer(parts.join(' '), keys)
  if (!parsed) return []
  return orderChoiceLetters(parsed.letters, keys)
}

function parseAnswerLetters(answerText: string, options: QuestionOption[], typeHint?: QuestionType): string[] {
  if (typeHint === 'true_false') return []
  const allowLetters = options.length > 0 || typeHint === 'single' || typeHint === 'multiple'
  if (!allowLetters) return []
  const optionKeys = options
    .map(option => String(option.key ?? '').trim().toUpperCase())
    .filter(key => /^[A-Z]$/.test(key))
  if (options.length > 0 && optionKeys.length === 0) return []
  const allowed = optionKeys.length > 0 ? optionKeys : ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']
  const letters = parseChoiceLettersFromText(answerText, allowed)
  return orderChoiceLetters(letters, allowed)
}

function parseTrueFalse(answerText: string): 'true' | 'false' | undefined {
  const firstLine = normalizeAnswerText(answerText).split('\n').map(line => line.trim()).find(Boolean) ?? ''
  if (/^(?:正确|对|√|是|true|t)(?=$|[\s,，。.;；:：、)）】\]])/i.test(firstLine)) return 'true'
  if (/^(?:错误|错|×|否|false|f)(?=$|[\s,，。.;；:：、)）】\]])/i.test(firstLine)) return 'false'
  return undefined
}

function cleanOptionText(text: string): string {
  return text.replace(/\s*\|\s*$/, '').trim()
}

function optionCells(line: string): string[] | null {
  if (!line.includes('|')) return null
  const cells = line.split('|').map(cell => cell.trim())
  while (cells.length > 0 && cells[0] === '') cells.shift()
  while (cells.length > 0 && cells[cells.length - 1] === '') cells.pop()
  if (cells.length < 2 || cells.length % 2 !== 0) return null
  return cells
}

function parseOptionTableRow(line: string): Array<{ key: string; text: string }> | null {
  const cells = optionCells(line)
  if (!cells) return null
  const options: Array<{ key: string; text: string }> = []
  for (let i = 0; i < cells.length; i += 2) {
    const keyMatch = /^([A-Ha-h])\s*[.．、:：)）]?$/.exec(cells[i] ?? '')
    if (!keyMatch) return null
    options.push({ key: keyMatch[1]!.toUpperCase(), text: cleanOptionText(cells[i + 1] ?? '') })
  }
  return options.length > 0 ? options : null
}

function parseOptionLine(line: string): Array<{ key: string; text: string }> {
  const raw = line.trim()
  if (!raw || isTableBorderLine(raw)) return []
  if (raw.includes('|')) {
    const tableOptions = parseOptionTableRow(stripOuterPipes(raw))
    if (tableOptions) return tableOptions
  }
  const inner = stripOuterPipes(raw)
  let match = /^[（(]\s*([A-Ha-h])\s*[）)]\s*(.*)$/.exec(inner)
  if (match) return [{ key: match[1]!.toUpperCase(), text: cleanOptionText(match[2] ?? '') }]
  match = /^([A-Ha-h])\s*(?:[.．、:：)）|])\s*(.*)$/.exec(inner)
  if (match) return [{ key: match[1]!.toUpperCase(), text: cleanOptionText(match[2] ?? '') }]
  return []
}

function isOptionTableHeaderRow(line: string): boolean {
  const inner = stripOuterPipes(line)
  if (!inner.includes('|')) return false
  const cells = inner.split('|').map(cell => cell.trim()).filter(Boolean)
  if (cells.length < 2) return false
  return /^(?:选项|选项字母|字母|序号|题号)$/.test(cells[0] ?? '')
    && /^(?:选项内容|内容|选项|描述|选项描述|答案|解析)$/.test(cells[1] ?? '')
}

const ANSWER_LABELS = new Set([
  '正确答案', '参考答案', '标准答案', '答案', '课本答案',
  '课本要点答案', '参考要点答案', '要点答案', '答题要点', '评分要点',
])
const ANSWER_FALLBACK_LABELS = new Set(['解答要点'])

interface LabelMatch {
  kind: 'answer' | 'fallback'
  rest: string
}

function matchAnswerLabelLine(line: string): LabelMatch | null {
  const text = stripOuterPipes(line).trim()
  if (!text) return null
  const bracket = /^(?:【\s*([^】]{1,12})\s*】|\[\s*([^\]]{1,12})\s*\])\s*(?:[:：|]\s*)?(.*)$/.exec(text)
  if (bracket) {
    const word = (bracket[1] ?? bracket[2] ?? '').trim()
    if (ANSWER_LABELS.has(word)) return { kind: 'answer', rest: (bracket[3] ?? '').trim() }
    if (ANSWER_FALLBACK_LABELS.has(word)) return { kind: 'fallback', rest: (bracket[3] ?? '').trim() }
  }
  const plain = /^([^:：|]{1,12}?)\s*[:：|]\s*(.*)$/.exec(text)
  if (plain) {
    const word = plain[1]!.trim()
    if (ANSWER_LABELS.has(word)) return { kind: 'answer', rest: (plain[2] ?? '').trim() }
    if (ANSWER_FALLBACK_LABELS.has(word)) return { kind: 'fallback', rest: (plain[2] ?? '').trim() }
  }
  return null
}

function matchExplanationLine(line: string): { rest: string } | null {
  const text = stripOuterPipes(line).trim()
  if (!text) return null
  const bracket = /^(?:【\s*(?:解析|详解|分析|解答)\s*】|\[\s*(?:解析|详解|分析|解答)\s*\])\s*(?:[:：|]\s*)?(.*)$/.exec(text)
  if (bracket) return { rest: (bracket[1] ?? '').trim() }
  const plain = /^(?:解析|详解|分析|解答)\s*[:：|]\s*(.*)$/.exec(text)
  if (plain) return { rest: (plain[1] ?? '').trim() }
  return null
}

interface ResolvedAnswerZone {
  answerText: string
  answerLetters: string[]
  trueFalseChoice?: 'true' | 'false'
  explanation: string
}

function isPureTrueFalseLine(line: string): boolean {
  return /^(?:正确|错误|对|错|√|×|是|否|true|false|t|f)[\s。．.;；]*$/i.test(normalizedLine(line))
}

function resolveAnswerZone(
  answerLines: string[],
  explanationLines: string[],
  options: QuestionOption[],
  typeHint?: QuestionType,
): ResolvedAnswerZone {
  const rawAnswerText = answerLines.join('\n').trim()
  const baseExplanation = explanationLines.join('\n').trim()
  const trueFalse = parseTrueFalse(rawAnswerText)
  const choiceContext = typeHint !== 'true_false'
    && (options.length > 0 || typeHint === 'single' || typeHint === 'multiple')
  if (choiceContext) {
    const optionKeys = options
      .map(option => String(option.key ?? '').trim().toUpperCase())
      .filter(key => /^[A-Z]$/.test(key))
    const allowed = optionKeys.length > 0 ? optionKeys : ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']
    const parts: string[] = []
    let idx = 0
    while (idx < answerLines.length && !answerLines[idx]!.trim()) idx += 1
    const firstIndex = idx
    while (idx < answerLines.length) {
      const candidate = normalizedLine(answerLines[idx]!)
      if (!candidate || !CHOICE_ANSWERISH_LINE.test(candidate)) break
      parts.push(candidate)
      idx += 1
    }
    if (parts.length > 0) {
      const parsed = parseStrictChoiceAnswer(parts.join(' '), allowed)
      if (parsed) {
        const letters = orderChoiceLetters(parsed.letters, allowed)
        const remaining = answerLines.slice(idx).map(line => line.trim()).filter(Boolean)
        const explanationParts: string[] = []
        if (parsed.rest.trim()) explanationParts.push(parsed.rest.trim())
        if (remaining.length > 0) explanationParts.push(remaining.join('\n'))
        if (baseExplanation) explanationParts.push(baseExplanation)
        const answerText = trimAnswerPunctuation(parsed.rest ? parsed.consumed : parts.join('\n'))
        const tf = parseTrueFalse(answerText)
        return {
          answerText,
          answerLetters: letters,
          ...(tf ? { trueFalseChoice: tf } : {}),
          explanation: explanationParts.join('\n').trim(),
        }
      }
    } else {
      // `正确答案：A。B项错误` — accept only the complete answer prefix before a sentence boundary.
      const firstLine = answerLines[firstIndex]?.trim() ?? ''
      const boundary = firstLine.indexOf('。')
      if (boundary > 0) {
        const prefix = normalizedLine(firstLine.slice(0, boundary))
        const suffix = firstLine.slice(boundary + 1).trim()
        if (prefix && CHOICE_ANSWERISH_LINE.test(prefix)) {
          const parsed = parseStrictChoiceAnswer(prefix, allowed)
          if (parsed && !parsed.rest) {
            const remaining = answerLines.slice(firstIndex + 1).map(line => line.trim()).filter(Boolean)
            const explanationParts: string[] = []
            if (suffix) explanationParts.push(suffix)
            if (remaining.length > 0) explanationParts.push(remaining.join('\n'))
            if (baseExplanation) explanationParts.push(baseExplanation)
            return {
              answerText: trimAnswerPunctuation(parsed.consumed),
              answerLetters: orderChoiceLetters(parsed.letters, allowed),
              explanation: explanationParts.join('\n').trim(),
            }
          }
        }
      }
    }
  }
  if (trueFalse) {
    let idx = 0
    while (idx < answerLines.length && !answerLines[idx]!.trim()) idx += 1
    const first = answerLines[idx]?.trim() ?? ''
    const explanationParts: string[] = []
    let answerText = rawAnswerText
    if (first && isPureTrueFalseLine(first)) {
      const rest = first.replace(/[\s。．.;；]+$/u, '').trim()
      answerText = normalizedLine(rest)
      const remaining = answerLines.slice(idx + 1).map(line => line.trim()).filter(Boolean)
      if (remaining.length > 0) explanationParts.push(remaining.join('\n'))
    } else if (first) {
      const boundary = /^(正确|错误|对|错|√|×|是|否|true|false|t|f)\s*。\s*(.*)$/i.exec(normalizedLine(first))
      if (boundary) {
        answerText = boundary[1]!
        if (boundary[2]?.trim()) explanationParts.push(boundary[2].trim())
        const remaining = answerLines.slice(idx + 1).map(line => line.trim()).filter(Boolean)
        if (remaining.length > 0) explanationParts.push(remaining.join('\n'))
      }
    }
    if (baseExplanation) explanationParts.push(baseExplanation)
    return {
      answerText,
      answerLetters: [],
      trueFalseChoice: trueFalse,
      explanation: explanationParts.join('\n').trim(),
    }
  }
  return {
    answerText: rawAnswerText,
    answerLetters: [],
    explanation: baseExplanation,
  }
}

interface AnswerKeyHeader {
  section?: string
  rest: string
}

interface RawAnswerKeyEntry {
  number: string
  answerText: string
  raw: string
}

const ANSWER_KEY_SECTION_HEADER = /^((?:(?:[一二三四五六七八九十]+|[（(][一二三四五六七八九十]+[）)])\s*[、.．)]?\s*)?(?:单项选择题|单项选择|多项选择题|多项选择|不定项选择题|不定项选择|选择题|单选题|多选题|判断题|判断|填空题|填空|简答题|简答|计算题|计算|论述题|论述|名词解释|分析题))(?:\s*(?:参考|标准))?答案(?:速查|汇总|(?:及|与|和)?(?:解析|详解))?\s*[:：|]?\s*(.*)$/u
const ANSWER_KEY_PLAIN_HEADER = /^(?:(?:[一二三四五六七八九十]+|[（(][一二三四五六七八九十]+[）)])\s*[、.．)]?\s*)?(?:参考答案|标准答案|答案)(?:速查|汇总|(?:及|与|和)?(?:解析|详解))?\s*[:：|]?\s*(.*)$/u
const ANSWER_KEY_TABLE_HEADER = /^(?:题号|序号|编号|题目)\s*\|\s*(?:参考答案|正确答案|标准答案|答案)(?:\s*\|\s*(?:解析|说明))?\s*$/

function matchAnswerKeyHeader(line: string): AnswerKeyHeader | null {
  const trimmed = normalizedLine(line)
  if (!trimmed) return null
  const inner = stripOuterPipes(trimmed).replace(/\s+/g, ' ')
  if (ANSWER_KEY_TABLE_HEADER.test(inner)) return { rest: '' }
  const qualified = ANSWER_KEY_SECTION_HEADER.exec(trimmed)
  if (qualified) {
    const section = (qualified[1] ?? '').replace(/\s+/g, ' ').trim()
    return { ...(section ? { section } : {}), rest: (qualified[2] ?? '').trim() }
  }
  const plain = ANSWER_KEY_PLAIN_HEADER.exec(trimmed)
  if (plain) {
    const ordinal = sectionOrdinalOf(trimmed)
    return { ...(ordinal ? { section: ordinal } : {}), rest: (plain[1] ?? '').trim() }
  }
  return null
}

function parseAnswerKeyEntryLine(line: string): RawAnswerKeyEntry[] | null {
  const original = line.trim()
  let s = stripOuterPipes(original)
  s = s.normalize('NFKC').replace(/\u00a0/g, ' ').replace(/\u3000/g, ' ').trim()
  if (!s || TABLE_BORDER_LINE.test(s)) return null
  const entries: RawAnswerKeyEntry[] = []
  let pos = 0
  const isDelimiter = (ch: string) => /[\s,，;；。|、.．]/.test(ch)
  const skipDelimiters = () => {
    while (pos < s.length && isDelimiter(s[pos]!)) pos += 1
  }
  const tokenBoundary = (index: number) => index >= s.length || /[\s,，;；。|、0-9.．]/.test(s[index]!)
  const readTruth = (requireBoundary: boolean): string | null => {
    const match = /^(?:正确|错误|对|错|√|×|是|否|T|F)/i.exec(s.slice(pos))
    if (!match) return null
    if (requireBoundary && !tokenBoundary(pos + match[0].length)) return null
    pos += match[0].length
    return match[0]
  }
  while (pos < s.length) {
    skipDelimiters()
    if (pos >= s.length) break
    const rest = s.slice(pos)
    const range = /^(\d{1,4})\s*[-~—–至]\s*(\d{1,4})\s*(?:[.．、:：|]\s*)?/.exec(rest)
    if (range) {
      const start = Number(range[1])
      const end = Number(range[2])
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end - start > 500) return null
      const count = end - start + 1
      pos += range[0].length
      let tokens: string[] | null = null
      const compactLetters = /^([A-Ha-h]+)/.exec(s.slice(pos))
      if (compactLetters && compactLetters[1]!.length === count) {
        const after = pos + compactLetters[1]!.length
        if (after >= s.length || /[\s,，;；。|、0-9.．]/.test(s[after]!)) {
          tokens = [...compactLetters[1]!.toUpperCase()]
          pos = after
        }
      }
      if (!tokens) {
        const saved = pos
        const truthy: string[] = []
        let ok = true
        while (truthy.length < count) {
          const token = readTruth(false)
          if (!token) {
            ok = false
            break
          }
          truthy.push(token)
        }
        if (ok && truthy.length === count && tokenBoundary(pos)) tokens = truthy
        else pos = saved
      }
      if (!tokens) return null
      for (let i = 0; i < count; i += 1) {
        entries.push({ number: String(start + i), answerText: tokens[i]!, raw: original })
      }
      continue
    }
    let number: string
    const bracketNumber = /^[（(]\s*(\d{1,4})\s*[）)]\s*/.exec(rest)
    if (bracketNumber) {
      number = bracketNumber[1]!
      pos += bracketNumber[0].length
    } else {
      const numbered = /^(\d{1,4})\s*(?:[.．、:：)）|]|\s+)\s*/.exec(rest)
      if (!numbered) return null
      number = numbered[1]!
      pos += numbered[0].length
    }
    skipDelimiters()
    let answerText = readTruth(true)
    if (!answerText) {
      if (!/[A-Ha-h]/.test(s[pos] ?? '')) return null
      const tokenStart = pos
      let lastLetterEnd = pos
      while (pos < s.length) {
        const ch = s[pos]!
        if (/[A-Ha-h]/.test(ch)) {
          pos += 1
          lastLetterEnd = pos
          continue
        }
        if (/[\s,，、/\\&;；+和与及]/.test(ch)) {
          let next = pos
          while (next < s.length && /[\s,，、/\\&;；+和与及]/.test(s[next]!)) next += 1
          if (next < s.length && /[A-Ha-h]/.test(s[next]!)) {
            pos = next
            continue
          }
        }
        break
      }
      answerText = s.slice(tokenStart, lastLetterEnd)
    }
    if (!answerText) return null
    entries.push({ number, answerText, raw: original })
  }
  return entries.length > 0 ? entries : null
}

function makeAnswerKeyEntry(raw: RawAnswerKeyEntry, section?: string): ParsedAnswerKeyEntry {
  const number = String(raw.number ?? '').trim()
  const answerText = raw.answerText.trim()
  const tf = parseTrueFalse(answerText)
  const allowed = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']
  const letters = parseChoiceLettersFromText(answerText, allowed)
  return {
    number,
    ...(/^\d+$/.test(number) ? { numberValue: Number(number) } : {}),
    answerText,
    answerLetters: orderChoiceLetters(letters, allowed),
    ...(tf ? { trueFalseChoice: tf } : {}),
    ...(section ? { section } : {}),
    raw: raw.raw,
  }
}

function sectionOrdinalOf(section?: string): string | undefined {
  const text = String(section ?? '').normalize('NFKC').trim()
  if (!text) return undefined
  if (/^[一二三四五六七八九十]+$/.test(text)) return text
  const match = /^[（(]?\s*([一二三四五六七八九十]+)\s*[）)、.．]/u.exec(text)
  return match?.[1]
}

function normalizeSectionTitle(section?: string): string {
  let text = String(section ?? '').normalize('NFKC').trim()
  text = text.replace(/^[（(]?\s*[一二三四五六七八九十]+\s*[）)、.．]\s*/u, '')
  text = text.replace(/^第[一二三四五六七八九十\d]+(?:部分|章|节|篇)\s*/u, '')
  text = text.replace(/[（(][^）)]*[）)]/g, '')
  text = text.replace(/\s+/g, '')
  text = text.replace(/(?:参考|标准)?答案(?:速查|汇总)?$/u, '')
  return text.replace(/[，,。.；;：:、]/g, '')
}

type SectionCategory = 'single' | 'multiple' | 'choice' | 'true_false' | 'fill' | 'short' | 'calculation' | 'essay' | 'other'

function sectionCategory(title: string): SectionCategory | undefined {
  if (!title) return undefined
  if (/多选|多项|不定项/.test(title)) return 'multiple'
  if (/单选|单项/.test(title)) return 'single'
  if (/选择/.test(title)) return 'choice'
  if (/判断/.test(title)) return 'true_false'
  if (/填空/.test(title)) return 'fill'
  if (/简答|问答/.test(title)) return 'short'
  if (/计算/.test(title)) return 'calculation'
  if (/论述|分析|材料/.test(title)) return 'essay'
  return 'other'
}

function sectionMatches(questionSection: string | undefined, qualifier: string | undefined): boolean {
  if (!qualifier) return true
  if (!questionSection) return false
  const qOrd = sectionOrdinalOf(questionSection)
  const aOrd = sectionOrdinalOf(qualifier)
  if (aOrd && qOrd && aOrd !== qOrd) return false
  const qTitle = normalizeSectionTitle(questionSection)
  const aTitle = normalizeSectionTitle(qualifier)
  if (!aTitle || /^[一二三四五六七八九十]+$/.test(aTitle)) return Boolean(aOrd && qOrd === aOrd)
  if (!qTitle) return false
  const qCat = sectionCategory(qTitle)
  const aCat = sectionCategory(aTitle)
  const compatible = !qCat || !aCat || qCat === aCat
    || (qCat === 'choice' && (aCat === 'single' || aCat === 'multiple'))
    || (aCat === 'choice' && (qCat === 'single' || qCat === 'multiple'))
  if (!compatible) return false
  if (qTitle === aTitle) return true
  if (qTitle.includes(aTitle) || aTitle.includes(qTitle)) return true
  return Boolean(aOrd && qOrd && aOrd === qOrd)
}

interface DetectedAnswerKeyRegions {
  regions: ParsedAnswerKeySection[]
  consumed: Set<number>
}

function detectAnswerKeyRegions(lines: string[]): DetectedAnswerKeyRegions {
  const regions: ParsedAnswerKeySection[] = []
  const consumed = new Set<number>()
  let i = 0
  while (i < lines.length) {
    const header = matchAnswerKeyHeader(lines[i]!)
    if (!header) {
      i += 1
      continue
    }
    const rawEntries: RawAnswerKeyEntry[] = []
    const restText = header.rest.trim()
    if (restText) {
      const parsedRest = parseAnswerKeyEntryLine(restText)
      if (!parsedRest || parsedRest.length === 0) {
        i += 1
        continue
      }
      rawEntries.push(...parsedRest)
    }
    let lastConsumed = i
    let j = i + 1
    while (j < lines.length) {
      const raw = lines[j]!
      if (!raw.trim() || isTableBorderLine(raw)) {
        j += 1
        continue
      }
      if (matchAnswerKeyHeader(raw)) break
      if (SECTION_LINE.test(raw.trim())) break
      const parsed = parseAnswerKeyEntryLine(raw)
      if (parsed && parsed.length > 0) {
        rawEntries.push(...parsed)
        lastConsumed = j
        j += 1
        continue
      }
      break
    }
    if (rawEntries.length === 0) {
      i += 1
      continue
    }
    for (let k = i; k <= lastConsumed; k += 1) consumed.add(k)
    const section = header.section
    regions.push({
      ...(section ? { section } : {}),
      entries: rawEntries.map(entry => makeAnswerKeyEntry(entry, section)),
      raw: lines.slice(i, lastConsumed + 1).join('\n'),
    })
    i = lastConsumed + 1
  }
  return { regions, consumed }
}

/**
 * Parse centralized answer-key lines such as `参考答案：1.A 2.AC 3.B`,
 * `一、选择题答案 1.B 2.C`, multi-line key lists and `| 题号 | 答案 |` tables.
 */
export function parseAnswerKeyLines(input: string | string[]): ParsedAnswerKeySection[] {
  const lines = normalizeParseText(Array.isArray(input) ? input.join('\n') : input).split('\n')
  const detected = detectAnswerKeyRegions(lines)
  const sections = [...detected.regions]
  const implicit: RawAnswerKeyEntry[] = []
  const implicitLines: string[] = []
  for (let i = 0; i < lines.length; i += 1) {
    if (detected.consumed.has(i)) continue
    const trimmed = lines[i]!.trim()
    if (!trimmed) continue
    const parsed = parseAnswerKeyEntryLine(trimmed)
    if (!parsed || parsed.length === 0) continue
    implicit.push(...parsed)
    implicitLines.push(trimmed)
  }
  if (implicit.length > 0) {
    sections.push({
      entries: implicit.map(entry => makeAnswerKeyEntry(entry)),
      raw: implicitLines.join('\n'),
    })
  }
  return sections
}

function questionHasAnswer(question: ParsedSourceQuestion): boolean {
  return question.answerLetters.length > 0 || Boolean(question.trueFalseChoice) || question.answerText.trim().length > 0
}

function applyEntryToQuestion(question: ParsedSourceQuestion, entry: ParsedAnswerKeyEntry): ParsedSourceQuestion | null {
  const answerText = String(entry.answerText ?? '').trim()
  if (!answerText) return null
  const options = question.options ?? []
  const typeHint = question.typeHint
  const letters = parseAnswerLetters(answerText, options, typeHint)
  const tf = parseTrueFalse(answerText)
  if (typeHint === 'true_false') {
    if (!tf) return null
    return { ...question, answerText, answerLetters: [], trueFalseChoice: tf }
  }
  if (options.length > 0 || typeHint === 'single' || typeHint === 'multiple') {
    if (letters.length === 0 && !tf) return null
  }
  return {
    ...question,
    answerText,
    answerLetters: letters,
    ...(tf ? { trueFalseChoice: tf } : {}),
  }
}

function normalizeAnswerKeySections(
  input: ParsedAnswerKeySection | ParsedAnswerKeySection[] | ParsedAnswerKeyEntry[],
): ParsedAnswerKeySection[] {
  if (Array.isArray(input)) {
    if (input.length === 0) return []
    if (input.every(item => item && typeof item === 'object' && Array.isArray((item as ParsedAnswerKeySection).entries))) {
      return input as ParsedAnswerKeySection[]
    }
    const grouped = new Map<string, ParsedAnswerKeyEntry[]>()
    for (const entry of input as ParsedAnswerKeyEntry[]) {
      const key = String(entry.section ?? '')
      const list = grouped.get(key) ?? []
      list.push(entry)
      grouped.set(key, list)
    }
    return [...grouped.entries()].map(([section, entries]) => ({
      ...(section ? { section } : {}),
      entries,
      raw: entries.map(entry => entry.raw).join('\n'),
    }))
  }
  if (!input || typeof input !== 'object') return []
  if (Array.isArray((input as ParsedAnswerKeySection).entries)) {
    return [input as unknown as ParsedAnswerKeySection]
  }
  if (typeof (input as unknown as ParsedAnswerKeyEntry).number === 'string') {
    const entry = input as unknown as ParsedAnswerKeyEntry
    return [{ ...(entry.section ? { section: entry.section } : {}), entries: [entry], raw: entry.raw }]
  }
  return []
}

/**
 * Apply parsed answer-key sections to questions without mutating the input array.
 * Section-qualified keys only map to questions in the matching section; duplicate numbers
 * are paired only when the number of key entries equals the number of matching questions.
 * Existing local answers are never overwritten.
 */
export function applyAnswerKeySection(
  questions: ParsedSourceQuestion[],
  key: ParsedAnswerKeySection | ParsedAnswerKeySection[] | ParsedAnswerKeyEntry[],
): ParsedSourceQuestion[] {
  const sections = normalizeAnswerKeySections(key)
  if (!Array.isArray(questions) || questions.length === 0 || sections.length === 0) return [...(questions ?? [])]
  const result = questions.map(question => inheritQuestionSection(question, { ...question }))
  for (const section of sections) {
    const entriesByNumber = new Map<string, ParsedAnswerKeyEntry[]>()
    for (const entry of section.entries ?? []) {
      const number = String(entry.number ?? '').trim()
      if (!number) continue
      const list = entriesByNumber.get(number) ?? []
      list.push(entry)
      entriesByNumber.set(number, list)
    }
    const candidatesByNumber = new Map<string, number[]>()
    result.forEach((question, index) => {
      const number = String(question.number ?? '').trim()
      if (!number) return
      const list = candidatesByNumber.get(number) ?? []
      list.push(index)
      candidatesByNumber.set(number, list)
    })
    for (const [number, entries] of entriesByNumber) {
      const allCandidates = candidatesByNumber.get(number) ?? []
      if (allCandidates.length === 0) continue
      const qualifier = section.section ?? entries[0]?.section
      let candidates = allCandidates
      if (qualifier) {
        const scoped = allCandidates.filter(index => sectionMatches(questionSectionMeta.get(result[index]!), qualifier))
        if (scoped.length > 0) candidates = scoped
        else if (allCandidates.length === 1) candidates = allCandidates
        else candidates = []
      }
      if (candidates.length === 0 || candidates.length !== entries.length) continue
      for (let i = 0; i < candidates.length; i += 1) {
        const index = candidates[i]!
        const question = result[index]!
        if (questionHasAnswer(question)) continue
        const next = applyEntryToQuestion(question, entries[i]!)
        if (next) result[index] = inheritQuestionSection(question, next)
      }
    }
  }
  return result
}

const SECTION_LINE = /^\s*(?:[一二三四五六七八九十]+[、.．]|第[一二三四五六七八九十\d]+[章节部分]|[（(][一二三四五六七八九十]+[）)])\s*/

function splitPipeRow(line: string): string[] | null {
  const trimmed = String(line ?? '').trim()
  if (!trimmed || !trimmed.includes('|')) return null
  const cells: string[] = []
  let current = ''
  let escaped = false
  for (const char of trimmed) {
    if (escaped) {
      current += char === '|' ? '|' : `\\${char}`
      escaped = false
    } else if (char === '\\') {
      escaped = true
    } else if (char === '|') {
      cells.push(current.trim())
      current = ''
    } else {
      current += char
    }
  }
  if (escaped) current += '\\'
  cells.push(current.trim())
  if (cells[0] === '') cells.shift()
  if (cells[cells.length - 1] === '') cells.pop()
  return cells.length >= 2 ? cells : null
}

function isTableDelimiterRow(line: string): boolean {
  const cells = splitPipeRow(line)
  return Boolean(cells && cells.length > 0 && cells.every(cell => /^:?-{2,}:?$/.test(cell.replace(/\s+/g, ''))))
}

interface QuestionTableHeader {
  numberIndex: number
  typeIndex: number
  stemIndex: number
  answerIndex: number
  optionColumns: Array<{ index: number; key: string }>
}

function questionTableHeader(line: string): QuestionTableHeader | null {
  const cells = splitPipeRow(line)
  if (!cells) return null
  let numberIndex = -1
  let typeIndex = -1
  let stemIndex = -1
  let answerIndex = -1
  const optionColumns: Array<{ index: number; key: string }> = []
  cells.forEach((raw, index) => {
    const cell = raw.replace(/\s+/g, '').replace(/[：:]/g, '')
    if (numberIndex < 0 && /^(?:题号|序号|编号|no\.?|No\.?)$/i.test(cell)) { numberIndex = index; return }
    if (typeIndex < 0 && /^(?:题型|类型|题目类型|题型标记)$/.test(cell)) { typeIndex = index; return }
    if (stemIndex < 0 && /^(?:题干|题目|问题|试题|题目内容)$/.test(cell)) { stemIndex = index; return }
    if (answerIndex < 0 && /^(?:正确答案|参考答案|标准答案|答案)$/.test(cell)) { answerIndex = index; return }
    const option = /^(?:选项)?([A-H])(?:项|选项)?$/.exec(cell)
    if (option) optionColumns.push({ index, key: option[1]!.toUpperCase() })
  })
  if (stemIndex < 0 || answerIndex < 0) return null
  optionColumns.sort((a, b) => a.index - b.index)
  return { numberIndex, typeIndex, stemIndex, answerIndex, optionColumns }
}

/**
 * Word tables preserve rows as `题号 | 题干 | 选项A | … | 正确答案` in document-text output.
 * Expand those rows into the same plain-text question shape the rest of the parser already
 * understands, while leaving ordinary pipe-form answer keys and option rows untouched.
 */
function expandQuestionTables(text: string): string {
  const lines = text.split('\n')
  const out: string[] = []
  let generatedNumber = 0
  for (let i = 0; i < lines.length;) {
    const header = questionTableHeader(lines[i]!)
    if (!header) {
      out.push(lines[i]!)
      i += 1
      continue
    }
    i += 1
    while (i < lines.length && (isTableDelimiterRow(lines[i]!) || questionTableHeader(lines[i]!))) i += 1
    while (i < lines.length) {
      const rawLine = lines[i]!
      if (isTableDelimiterRow(rawLine)) { i += 1; continue }
      const nextHeader = questionTableHeader(rawLine)
      if (nextHeader) break
      const cells = splitPipeRow(rawLine)
      if (!cells) break
      const stem = String(cells[header.stemIndex] ?? '').trim()
      if (!stem) { i += 1; continue }
      const rawNumber = header.numberIndex >= 0 ? String(cells[header.numberIndex] ?? '').trim() : ''
      const number = /^\d+$/.test(rawNumber) ? rawNumber : String(++generatedNumber)
      const rawType = header.typeIndex >= 0 ? String(cells[header.typeIndex] ?? '').trim() : ''
      const stemWithoutMarker = rawType
        ? stem.replace(/^\s*[（(【\[]\s*(?:单选|多选|判断|选择|计算|简答|论述|填空)[^）)】\]]{0,4}\s*[）)】\]]\s*/u, '')
        : stem
      const parts = [`${number}. ${rawType ? `（${rawType}）` : ''}${stemWithoutMarker}`]
      for (const column of header.optionColumns) {
        const optionText = String(cells[column.index] ?? '').trim()
        if (optionText && !/^[-—–]+$/.test(optionText)) parts.push(`${column.key}. ${optionText}`)
      }
      const answer = String(cells[header.answerIndex] ?? '').replace(/\s*\n\s*/g, ' ').trim()
      if (answer && !/^[-—–]+$/.test(answer)) parts.push(`正确答案：${answer}`)
      out.push(parts.join('\n'))
      i += 1
    }
  }
  return out.join('\n')
}

function parseQuestionSectionHeading(line: string): { title: string; typeHint?: QuestionType } | null {
  const trimmed = line.trim()
  if (!trimmed || isTableBorderLine(trimmed)) return null
  if (!SECTION_LINE.test(trimmed)) return null
  if (matchAnswerKeyHeader(trimmed)) return null
  const withoutNotes = trimmed.replace(/[（(][^）)]*[）)]/g, ' ').trim()
  const notes = [...trimmed.matchAll(/[（(]([^）)]*)[）)]/g)].map(match => match[1] ?? '').join(' ')
  const category = /(?:单项选择题|多项选择题|不定项选择题|选择题|单选题|多选题|判断题|填空题|简答题|计算题|论述题|分析题|材料题|名词解释|单项选择|多项选择|不定项选择|单选|多选|判断|填空|简答|计算|论述|分析|材料)\s*$/u.exec(withoutNotes)?.[0]
  const hint = category ? (typeFromHint(notes) ?? typeFromHint(category)) : undefined
  const chapter = /^第[一二三四五六七八九十\d]+(?:部分|章|节|篇)/.test(trimmed)
  if (!hint && !chapter) return null
  return { title: trimmed, ...(hint ? { typeHint: hint } : {}) }
}

export function parseSourceQuestions(input: string): ParsedSourceQuestion[] {
  const text = normalizeParseText(input)
  if (!text.trim()) return []
  const lines = expandQuestionTables(text).split('\n')
  const { regions, consumed } = detectAnswerKeyRegions(lines)
  interface SourceBlock {
    number: string
    lines: string[]
    section?: string
    sectionType?: QuestionType
  }
  const blocks: SourceBlock[] = []
  let current: SourceBlock | null = null
  let currentSection: { title: string; typeHint?: QuestionType } | undefined
  const flush = () => {
    if (current) {
      blocks.push(current)
      current = null
    }
  }
  for (let i = 0; i < lines.length; i += 1) {
    if (consumed.has(i)) {
      flush()
      continue
    }
    const line = lines[i]!
    const heading = parseQuestionSectionHeading(line)
    if (heading) {
      flush()
      currentSection = heading
      continue
    }
    const marker = stripLeadingQuestionMarker(line)
    if (marker) {
      flush()
      current = {
        number: marker.number,
        lines: [marker.rest],
        ...(currentSection ? { section: currentSection.title } : {}),
        ...(currentSection?.typeHint ? { sectionType: currentSection.typeHint } : {}),
      }
    } else if (current) {
      current.lines.push(line)
    }
  }
  flush()
  if (blocks.length === 0 && regions.length === 0 && /(?:答案|解答要点)\s*[:：]/.test(text)) {
    // A single answer-bearing question without a leading number is still useful.
    blocks.push({ number: '', lines })
  }
  const out: ParsedSourceQuestion[] = []
  for (const block of blocks) {
    const raw = [block.number ? `${block.number}. ${block.lines[0] ?? ''}` : (block.lines[0] ?? ''), ...block.lines.slice(1)].join('\n').trim()
    if (!raw) continue
    const first = block.lines[0] ?? ''
    const typed = stripTypeMarker(first)
    const stemLines: string[] = []
    const options: Array<{ key: string; text: string }> = []
    let answerIndex = -1
    for (let i = 0; i < block.lines.length; i++) {
      const label = matchAnswerLabelLine(block.lines[i]!)
      if (label?.kind === 'answer') { answerIndex = i; break }
    }
    if (answerIndex < 0) {
      for (let i = 0; i < block.lines.length; i++) {
        const label = matchAnswerLabelLine(block.lines[i]!)
        if (label?.kind === 'fallback') { answerIndex = i; break }
      }
    }
    let explanationOnlyIndex = -1
    if (answerIndex < 0) {
      for (let i = 0; i < block.lines.length; i++) {
        if (matchExplanationLine(block.lines[i]!)) { explanationOnlyIndex = i; break }
      }
    }
    const contentEnd = answerIndex >= 0 ? answerIndex : explanationOnlyIndex >= 0 ? explanationOnlyIndex : block.lines.length
    let currentOption: { key: string; text: string } | null = null
    const pushCurrentOption = () => {
      if (currentOption) {
        currentOption.text = currentOption.text.replace(/\s+/g, ' ').trim()
        options.push(currentOption)
        currentOption = null
      }
    }
    for (let i = 0; i < contentEnd; i++) {
      const line = i === 0 ? typed.rest : block.lines[i]!
      if (!line.trim() || isTableBorderLine(line) || isOptionTableHeaderRow(line)) continue
      const parsedOptions = i === 0 && stemLines.length === 0 ? [] : parseOptionLine(line)
      if (parsedOptions.length > 0) {
        pushCurrentOption()
        for (let k = 0; k < parsedOptions.length - 1; k++) {
          const option = parsedOptions[k]!
          options.push({ key: option.key, text: option.text.replace(/\s+/g, ' ').trim() })
        }
        currentOption = { ...parsedOptions[parsedOptions.length - 1]! }
      } else if (currentOption) {
        currentOption.text += `\n${line}`
      } else {
        stemLines.push(line)
      }
    }
    pushCurrentOption()
    // Options may appear before the answer while a question has no stem line; keep the original order.
    const stem = stemLines.join('\n').trim() || stemLines[0]?.trim() || ''
    const answerLines: string[] = []
    const explanationLines: string[] = []
    if (answerIndex >= 0 || explanationOnlyIndex >= 0) {
      let inExplanation = answerIndex < 0
      const consumeAnswerLine = (value: string) => {
        if (/^\s*#{1,6}\s+/.test(value) || SECTION_LINE.test(value)) return
        if (inExplanation) {
          const explanation = matchExplanationLine(value)
          if (explanation) {
            if (explanation.rest.trim()) explanationLines.push(explanation.rest.trim())
          } else {
            explanationLines.push(value)
          }
          return
        }
        const explanation = matchExplanationLine(value)
        if (explanation) {
          inExplanation = true
          if (explanation.rest.trim()) explanationLines.push(explanation.rest.trim())
          return
        }
        const inline = splitInlineExplanation(value)
        if (inline) {
          if (inline.answer.trim()) answerLines.push(inline.answer.trim())
          if (inline.explanation.trim()) explanationLines.push(inline.explanation.trim())
          inExplanation = true
          return
        }
        answerLines.push(value)
      }
      if (answerIndex >= 0) {
        const label = matchAnswerLabelLine(block.lines[answerIndex]!)
        if (label?.rest) consumeAnswerLine(label.rest)
        for (let i = answerIndex + 1; i < block.lines.length; i++) {
          consumeAnswerLine(block.lines[i]!)
        }
      } else {
        for (let i = explanationOnlyIndex; i < block.lines.length; i++) {
          consumeAnswerLine(block.lines[i]!)
        }
      }
    }
    const typeHint = typed.typeHint ?? block.sectionType
    const resolved = resolveAnswerZone(answerLines, explanationLines, options, typeHint)
    const subparts = splitSourceStemSubparts(stem)
    const question: ParsedSourceQuestion = {
      number: block.number,
      ...(block.number && /^\d+$/.test(block.number) ? { numberValue: Number(block.number) } : {}),
      ...(typeHint ? { typeHint } : {}),
      ...(typed.rawTypeHint ? { rawTypeHint: typed.rawTypeHint } : {}),
      stem,
      options,
      answerText: resolved.answerText,
      answerLetters: resolved.answerLetters,
      ...(resolved.trueFalseChoice ? { trueFalseChoice: resolved.trueFalseChoice } : {}),
      explanation: resolved.explanation,
      ...(subparts.length > 0 ? { subparts } : {}),
      raw,
    }
    if (block.section) questionSectionMeta.set(question, block.section)
    out.push(question)
  }
  return regions.length > 0 ? applyAnswerKeySection(out, regions) : out
}

/** Split a multi-part stem such as （1）…（2）…（3）… into matchable subquestion stems. */
export function splitSourceStemSubparts(stem: string): string[] {
  const text = String(stem ?? '').trim()
  if (!text) return []
  const marker = /^[（(]\s*\d{1,2}\s*[）)]/
  const lines = text.split('\n')
  const markerLines = lines.filter(line => marker.test(line.trim()))
  if (markerLines.length >= 2) {
    const parts: string[] = []
    let current = ''
    for (const line of lines) {
      if (marker.test(line.trim())) {
        if (current.trim()) parts.push(current.trim())
        current = line.trim()
      } else if (current) {
        current += `\n${line}`
      }
    }
    if (current.trim()) parts.push(current.trim())
    return parts.filter(part => normalizeSourceStem(part).length >= 6)
  }
  const matches = [...text.matchAll(/[（(]\s*\d{1,2}\s*[）)]/g)]
  if (matches.length < 2) return []
  const parts: string[] = []
  for (let i = 0; i < matches.length; i++) {
    const start = matches[i]!.index ?? 0
    const end = i + 1 < matches.length ? (matches[i + 1]!.index ?? text.length) : text.length
    const part = text.slice(start, end).trim()
    if (normalizeSourceStem(part).length >= 6) parts.push(part)
  }
  return parts
}

/** Remove explicit import truncation notes, never ordinary words such as “截断误差”. */
export function stripTruncationMarkers(value: unknown): string {
  return String(value ?? '')
    .replace(/[（(]\s*(?:题干|题目|本题)?在本页被截断\s*[）)]/g, '')
    .replace(/[（(]\s*AI\s*最小提取[^）)\n]{0,80}截断[^）)\n]*[）)]/g, '')
    .replace(/AI\s*最小提取[^\n]{0,80}截断/g, '')
    .replace(/(?:题干|题目|本题)?在本页被截断/g, '')
}

/** Strip a leading number, section prefix, and type label from a stem for matching. */
export function normalizeSourceStem(value: unknown): string {
  let text = String(value ?? '').normalize('NFKC').trim()
  const marker = stripLeadingQuestionMarker(text)
  if (marker) text = marker.rest
  text = stripTypeMarker(text).rest
  return text
    .replace(/\$/g, '')
    .replace(/\\[a-zA-Z]+/g, '')
    .replace(/[{}\s]+/g, '')
    .replace(/[，,。.；;：:、!?！？"'“”‘’()（）\[\]【】]/g, '')
    .toLowerCase()
}

export function matchSourceQuestion(
  question: { content?: string; sourceNumber?: string; type?: string },
  sources: ParsedSourceQuestion[],
): ParsedSourceQuestion | null {
  const imported = normalizeSourceStem(stripTruncationMarkers(question.content ?? ''))
  if (!imported || sources.length === 0) return null
  const number = String(question.sourceNumber ?? '').trim()
  let best: { source: ParsedSourceQuestion; score: number } | null = null
  for (const source of sources) {
    const candidates: Array<{ stem: string; subpart: boolean }> = [
      { stem: source.stem || source.raw, subpart: false },
      ...(source.subparts ?? []).map(stem => ({ stem, subpart: true })),
    ]
    const typeCompatible = !question.type || !source.typeHint || question.type === source.typeHint
    const numberCompatible = Boolean(number && source.number && number === source.number)
    for (const item of candidates) {
      const candidate = normalizeSourceStem(item.stem)
      if (!candidate) continue
      let score = 0
      if (candidate === imported) score = 1000
      else if (imported.length >= 6 && candidate.startsWith(imported)) score = 800 + Math.min(imported.length, 100)
      else if (candidate.length >= 6 && imported.startsWith(candidate)) score = 760 + Math.min(candidate.length, 100)
      else if (imported.length >= 8 && candidate.includes(imported)
        && typeCompatible && (numberCompatible || item.subpart)) {
        score = 600 + Math.min(imported.length, 100)
      }
      if (score === 0) continue
      if (numberCompatible) score += 20
      if (question.type && source.typeHint === question.type) score += 10
      if (item.subpart && number && candidate.startsWith(normalizeSourceStem(number))) score += 5
      if (!best || score > best.score) {
        best = {
          source: item.subpart ? { ...source, stem: item.stem, subparts: undefined } : source,
          score,
        }
      }
    }
  }
  return best?.source ?? null
}

export function sourceQuestionType(source: ParsedSourceQuestion, fallback: QuestionType): QuestionType {
  if (source.typeHint) {
    if ((source.typeHint === 'single' || source.typeHint === 'multiple') && source.answerLetters.length > 1) return 'multiple'
    // Keep an explicit `multiple` with a single parsed key as `multiple` so the conflict stays visible.
    return source.typeHint
  }
  // A parsed option letter (including F/T) is a choice answer; only fall back to true/false when no letter answer exists.
  if (source.options.length > 0 && source.answerLetters.length > 0) {
    return source.answerLetters.length > 1 ? 'multiple' : 'single'
  }
  if (source.trueFalseChoice) return 'true_false'
  if (source.options.length > 0) return source.answerLetters.length > 1 ? 'multiple' : 'single'
  if (source.answerText.trim()) return fallback
  return fallback
}

/** True when a source answer can be deterministically converted into a structured answer. */
export function sourceHasAnswer(source: ParsedSourceQuestion): boolean {
  const type = sourceQuestionType(source, 'short')
  if (type === 'single' || type === 'multiple') return source.answerLetters.length > 0
  if (type === 'true_false') return Boolean(source.trueFalseChoice)
  return source.answerText.trim().length > 0
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (match, body: string) => {
    if (body === 'amp') return '&'
    if (body === 'lt') return '<'
    if (body === 'gt') return '>'
    if (body === 'quot') return '"'
    if (body === 'apos') return "'"
    const code = body.startsWith('#x') ? Number.parseInt(body.slice(2), 16)
      : body.startsWith('#') ? Number.parseInt(body.slice(1), 10) : NaN
    if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return match
    try { return String.fromCodePoint(code) } catch { return match }
  })
}

/** Extract visible Word text from word/document.xml, preserving paragraphs, tabs and line breaks. */
export function extractDocxDocumentXml(xml: string): string {
  const parts: string[] = []
  const token = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<m:t(?:\s[^>]*)?>([\s\S]*?)<\/m:t>|<w:tab(?:\s[^>]*)?\/?>|<w:(?:br|cr)(?:\s[^>]*)?\/?>|<\/w:p>|<w:p(?:\s[^>]*)?\/>/g
  let match: RegExpExecArray | null
  while ((match = token.exec(xml)) !== null) {
    if (match[1] !== undefined || match[2] !== undefined) {
      parts.push(decodeXmlEntities(match[1] ?? match[2] ?? ''))
    } else if (match[0].startsWith('<w:tab')) {
      parts.push('\t')
    } else {
      parts.push('\n')
    }
  }
  return parts.join('').replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n')
}

function findZipEndOfCentralDirectory(buffer: Buffer): number {
  const min = Math.max(0, buffer.length - 0xffff - 22)
  for (let i = buffer.length - 22; i >= min; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      const commentLength = buffer.readUInt16LE(i + 20)
      if (i + 22 + commentLength === buffer.length) return i
    }
  }
  return -1
}

/** Self-contained DOCX text extraction. Supports stored/deflated ZIP entries and central directory offsets. */
export function extractDocxText(buffer: Buffer): string {
  const eocd = findZipEndOfCentralDirectory(buffer)
  if (eocd < 0) throw new Error('Invalid DOCX: ZIP central directory not found.')
  const disk = buffer.readUInt16LE(eocd + 4)
  const centralDisk = buffer.readUInt16LE(eocd + 6)
  if (disk !== 0 || centralDisk !== 0) throw new Error('Unsupported multi-disk DOCX archive.')
  const entryCount = buffer.readUInt16LE(eocd + 10)
  const centralSize = buffer.readUInt32LE(eocd + 12)
  const centralOffset = buffer.readUInt32LE(eocd + 16)
  if (entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw new Error('Unsupported ZIP64 DOCX archive.')
  }
  if (centralOffset + centralSize > buffer.length) throw new Error('Invalid DOCX central directory bounds.')
  let offset = centralOffset
  for (let index = 0; index < entryCount; index++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('Invalid DOCX central directory entry.')
    }
    const flags = buffer.readUInt16LE(offset + 8)
    const method = buffer.readUInt16LE(offset + 10)
    const crc = buffer.readUInt32LE(offset + 16)
    const compressedSize = buffer.readUInt32LE(offset + 20)
    const uncompressedSize = buffer.readUInt32LE(offset + 24)
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const localOffset = buffer.readUInt32LE(offset + 42)
    const nameStart = offset + 46
    const nameEnd = nameStart + nameLength
    if (nameEnd > buffer.length) throw new Error('Invalid DOCX entry name.')
    const name = buffer.subarray(nameStart, nameEnd).toString((flags & 0x800) ? 'utf8' : 'latin1').replace(/\\/g, '/')
    offset = nameEnd + extraLength + commentLength
    if (name.replace(/^\/+/, '') !== 'word/document.xml') continue
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error('Invalid DOCX local entry header.')
    }
    const localMethod = buffer.readUInt16LE(localOffset + 8)
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    if (localMethod !== method) throw new Error('DOCX compression method mismatch.')
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const dataEnd = dataStart + compressedSize
    if (dataEnd > buffer.length) throw new Error('Invalid DOCX compressed data bounds.')
    const compressed = buffer.subarray(dataStart, dataEnd)
    let data: Buffer
    if (method === 0) data = Buffer.from(compressed)
    else if (method === 8) data = inflateRawSync(compressed)
    else throw new Error(`Unsupported DOCX compression method: ${method}`)
    if (data.length !== uncompressedSize) throw new Error('Invalid DOCX uncompressed size.')
    // Central directory provides CRC-32; validate without relying on external packages.
    const table = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
      table[n] = c >>> 0
    }
    let actual = 0xffffffff
    for (const byte of data) actual = table[(actual ^ byte) & 0xff]! ^ (actual >>> 8)
    if (((actual ^ 0xffffffff) >>> 0) !== crc) throw new Error('Invalid DOCX CRC-32.')
    return extractDocxDocumentXml(data.toString('utf8'))
  }
  throw new Error('DOCX word/document.xml was not found.')
}

export async function extractImportSourceText(filePath: string | null | undefined): Promise<string | null> {
  const file = String(filePath ?? '').trim()
  if (!file) return null
  try {
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return null
    const ext = path.extname(file).toLowerCase()
    if (['.txt', '.md', '.markdown', '.text', '.csv', '.tsv', '.json', '.html', '.htm'].includes(ext)) {
      const text = decodeTextBuffer(fs.readFileSync(file)).text
      return ext === '.html' || ext === '.htm' ? stripHtml(text).text : text
    }
    if (ext === '.docx') {
      return extractDocxStructuredText(fs.readFileSync(file))
    }
    if (ext === '.pdf') {
      const text = (await extractImportDocumentByFormat('pdf', fs.readFileSync(file))).text
      return text.replace(/^第\s*\d+\s*页\s*$/gm, '').replace(/\n{3,}/g, '\n\n').trim()
    }
    if (ext === '.xlsx') {
      return (await extractImportDocumentByFormat('xlsx', fs.readFileSync(file))).text
    }
    return null
  } catch {
    return null
  }
}
