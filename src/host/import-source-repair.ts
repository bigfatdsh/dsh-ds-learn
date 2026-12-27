import fs from 'node:fs'
import path from 'node:path'
import { inflateRawSync } from 'node:zlib'
import type { QuestionOption, QuestionType } from '../shared/types.ts'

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

function typeFromHint(raw: string): QuestionType | undefined {
  const text = raw.normalize('NFKC').trim().toLowerCase()
  if (/多选|多项|多选.*(?:题|选择)/.test(text)) return 'multiple'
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
    const plain = /^\s*(单选|多选|判断题|判断|选择题|计算题|计算|简答题|简答|论述题|论述|填空题|填空)\s*[:：.．、-]?\s*/.exec(rest)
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

function parseAnswerLetters(answerText: string, options: QuestionOption[], typeHint?: QuestionType): string[] {
  if (typeHint === 'true_false') return []
  if (!/^(?:single|multiple)$/.test(typeHint ?? '') && options.length === 0) return []
  const head = answerText.split(/[\n\r]/)[0]?.trim() ?? ''
  const upper = head.toUpperCase()
  const keys = new Set(options.map(option => String(option.key).trim().toUpperCase()).filter(Boolean))
  const letters: string[] = []
  for (const char of upper) if (/[A-H]/.test(char) && (keys.size === 0 || keys.has(char))) letters.push(char)
  return [...new Set(letters)]
}

function parseTrueFalse(answerText: string): 'true' | 'false' | undefined {
  const first = answerText.trim().split(/[\s,，。.;；:：]/)[0]?.toLowerCase() ?? ''
  if (/^(对|正确|√|是|true|t)$/.test(first)) return 'true'
  if (/^(错|错误|×|否|false|f)$/.test(first)) return 'false'
  return undefined
}

const ANSWER_LABEL = /^\s*【?(?:正确答案|参考答案|课本答案|答案|课本要点答案|参考要点答案|要点答案|答题要点|评分要点)】?\s*[:：]\s*(.*)$/
const ANSWER_FALLBACK_LABEL = /^\s*解答要点\s*[:：]\s*(.*)$/
const EXPLANATION_LABEL = /^\s*(?:【?解析】?|详解|解答)\s*[:：]\s*(.*)$/
const OPTION_LINE = /^\s*([A-H])\s*[.．、:：)）]\s*(.*)$/
const SECTION_LINE = /^\s*(?:[一二三四五六七八九十]+[、.．]|第[一二三四五六七八九十\d]+[章节部分]|[（(][一二三四五六七八九十]+[）)])\s*/

export function parseSourceQuestions(input: string): ParsedSourceQuestion[] {
  const text = String(input ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  if (!text.trim()) return []
  const lines = text.split('\n')
  const blocks: Array<{ number: string; lines: string[] }> = []
  let current: { number: string; lines: string[] } | null = null
  for (const line of lines) {
    const marker = stripLeadingQuestionMarker(line)
    if (marker) {
      if (current) blocks.push(current)
      current = { number: marker.number, lines: [marker.rest] }
    } else if (current) {
      current.lines.push(line)
    }
  }
  if (current) blocks.push(current)
  if (blocks.length === 0 && /(?:答案|解答要点)\s*[:：]/.test(text)) {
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
    const preOption: string[] = []
    const options: Array<{ key: string; text: string }> = []
    let answerStart = -1
    let answerFallback = false
    for (let i = 0; i < block.lines.length; i++) {
      const line = block.lines[i]!
      if (ANSWER_LABEL.test(line)) { answerStart = i; break }
    }
    if (answerStart < 0) {
      for (let i = 0; i < block.lines.length; i++) {
        if (ANSWER_FALLBACK_LABEL.test(block.lines[i]!)) { answerStart = i; answerFallback = true; break }
      }
    }
    const contentEnd = answerStart >= 0 ? answerStart : block.lines.length
    let currentOption: { key: string; text: string } | null = null
    for (let i = 0; i < contentEnd; i++) {
      const line = i === 0 ? typed.rest : block.lines[i]!
      if (!line.trim()) continue
      const option = OPTION_LINE.exec(line)
      if (option) {
        if (currentOption) {
          currentOption.text = currentOption.text.replace(/\s+/g, ' ').trim()
          options.push(currentOption)
        }
        currentOption = { key: option[1]!.toUpperCase(), text: option[2] ?? '' }
      } else if (currentOption) {
        currentOption.text += `\n${line}`
      } else {
        stemLines.push(line)
      }
    }
    if (currentOption) {
      currentOption.text = currentOption.text.replace(/\s+/g, ' ').trim()
      options.push(currentOption)
    }
    // Options may appear before the answer while a question has no stem line; keep the original order.
    const stem = stemLines.join('\n').trim() || stemLines[0]?.trim() || ''
    const answerLines: string[] = []
    const explanationLines: string[] = []
    if (answerStart >= 0) {
      let inExplanation = false
      const firstAnswer = (answerFallback ? ANSWER_FALLBACK_LABEL : ANSWER_LABEL).exec(block.lines[answerStart]!)
      if (firstAnswer?.[1]?.trim()) answerLines.push(firstAnswer[1]!.trim())
      for (let i = answerStart + 1; i < block.lines.length; i++) {
        const line = block.lines[i]!
        if (SECTION_LINE.test(line)) continue
        const explanation = EXPLANATION_LABEL.exec(line)
        if (explanation) {
          inExplanation = true
          if (explanation[1]?.trim()) explanationLines.push(explanation[1]!.trim())
        } else if (inExplanation) {
          explanationLines.push(line)
        } else {
          answerLines.push(line)
        }
      }
    }
    const answerText = answerLines.join('\n').trim()
    const explanation = explanationLines.join('\n').trim()
    const typeHint = typed.typeHint
    const answerLetters = parseAnswerLetters(answerText, options, typeHint)
    const trueFalseChoice = parseTrueFalse(answerText)
    const subparts = splitSourceStemSubparts(stem)
    out.push({
      number: block.number,
      ...(block.number && /^\d+$/.test(block.number) ? { numberValue: Number(block.number) } : {}),
      ...(typeHint ? { typeHint } : {}),
      ...(typed.rawTypeHint ? { rawTypeHint: typed.rawTypeHint } : {}),
      stem,
      options,
      answerText,
      answerLetters,
      ...(trueFalseChoice ? { trueFalseChoice } : {}),
      explanation,
      ...(subparts.length > 0 ? { subparts } : {}),
      raw,
    })
  }
  return out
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
    return source.typeHint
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
    if (ext === '.txt' || ext === '.md' || ext === '.markdown' || ext === '.text') {
      return fs.readFileSync(file, 'utf8')
    }
    if (ext === '.docx') {
      return extractDocxText(fs.readFileSync(file))
    }
    if (ext === '.pdf') {
      const unpdf: any = await import('unpdf')
      const data = new Uint8Array(fs.readFileSync(file))
      const pdf = await unpdf.getDocumentProxy(data)
      const result = await unpdf.extractText(pdf, { mergePages: true })
      return Array.isArray(result?.text) ? result.text.join('\n') : String(result?.text ?? '')
    }
    return null
  } catch {
    return null
  }
}
