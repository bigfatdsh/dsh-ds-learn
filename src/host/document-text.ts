import { inflateRawSync } from 'node:zlib'

/**
 * Host-side document text extraction shared by the importer and source repair.
 *
 * This module is intentionally self-contained (Node built-ins + already-installed
 * `unpdf` / `read-excel-file/node` loaded lazily) so it can be reused by Android and
 * Windows consumers without pulling in mammoth, a DOM implementation or an AI/GUI layer.
 */

/* ========================================================================== *
 * 1. Text buffer decoding
 * ========================================================================== */

export type TextEncoding = 'utf-8' | 'utf-16le' | 'utf-16be' | 'gb18030'

export interface DecodedText {
  text: string
  encoding: TextEncoding
}

interface DetectedEncoding {
  encoding: TextEncoding
  body: Uint8Array
  forced: boolean
}

function normalizeDecodedText(text: string): string {
  return text.replace(/^\uFEFF+/, '').replace(/\r\n?/g, '\n')
}

let gb18030DecoderState: TextDecoder | null | undefined

function getGb18030Decoder(): TextDecoder {
  if (gb18030DecoderState === undefined) {
    try {
      gb18030DecoderState = new TextDecoder('gb18030', { fatal: true })
    } catch {
      gb18030DecoderState = null
    }
  }
  if (!gb18030DecoderState) {
    throw new Error(
      '当前运行环境不支持 GB18030 解码（TextDecoder 缺少完整 ICU 数据），无法可靠解码此文件；已拒绝返回乱码。',
    )
  }
  return gb18030DecoderState
}

/** Detect BOM-less UTF-16 only when the NUL bytes clearly alternate by code unit. */
function detectBomlessUtf16(bytes: Uint8Array): 'utf-16le' | 'utf-16be' | null {
  if (bytes.length < 4 || bytes.length % 2 !== 0) return null
  const sampleLength = Math.min(bytes.length, 8192)
  const pairs = Math.floor(sampleLength / 2)
  if (pairs < 2) return null
  let evenZeros = 0
  let oddZeros = 0
  for (let i = 0; i < pairs; i++) {
    if (bytes[i * 2] === 0) evenZeros += 1
    if (bytes[i * 2 + 1] === 0) oddZeros += 1
  }
  const evenRatio = evenZeros / pairs
  const oddRatio = oddZeros / pairs
  // ASCII-heavy UTF-16LE has NUL high bytes at odd offsets; UTF-16BE at even offsets.
  // Requiring 25% of code units plus a 4x margin keeps this conservative for binary data.
  if (oddRatio >= 0.25 && oddRatio >= evenRatio * 4) return 'utf-16le'
  if (evenRatio >= 0.25 && evenRatio >= oddRatio * 4) return 'utf-16be'
  return null
}

function detectEncoding(input: Uint8Array): DetectedEncoding {
  if (!(input instanceof Uint8Array)) throw new TypeError('decodeTextBuffer 需要 Buffer 或 Uint8Array。')
  // UTF-32 BOMs must be rejected before the shorter UTF-16LE BOM check (FF FE 00 00).
  if (input.length >= 4 && input[0] === 0x00 && input[1] === 0x00 && input[2] === 0xfe && input[3] === 0xff) {
    throw new Error('暂不支持 UTF-32BE 文本；请先转换为 UTF-8 或 UTF-16。')
  }
  if (input.length >= 4 && input[0] === 0xff && input[1] === 0xfe && input[2] === 0x00 && input[3] === 0x00) {
    throw new Error('暂不支持 UTF-32LE 文本；请先转换为 UTF-8 或 UTF-16。')
  }
  if (input.length >= 3 && input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf) {
    return { encoding: 'utf-8', body: input.subarray(3), forced: true }
  }
  if (input.length >= 2 && input[0] === 0xff && input[1] === 0xfe) {
    return { encoding: 'utf-16le', body: input.subarray(2), forced: true }
  }
  if (input.length >= 2 && input[0] === 0xfe && input[1] === 0xff) {
    return { encoding: 'utf-16be', body: input.subarray(2), forced: true }
  }
  const bomlessUtf16 = detectBomlessUtf16(input)
  if (bomlessUtf16) return { encoding: bomlessUtf16, body: input, forced: true }
  return { encoding: 'utf-8', body: input, forced: false }
}

function decodeStrict(encoding: TextEncoding, body: Uint8Array): DecodedText {
  let decoder: TextDecoder
  try {
    decoder = encoding === 'gb18030' ? getGb18030Decoder() : new TextDecoder(encoding, { fatal: true })
  } catch (error: any) {
    throw new Error(`当前运行环境不支持 ${encoding} 解码：${error?.message ?? '未知错误'}`)
  }
  let text: string
  try {
    text = decoder.decode(body)
  } catch {
    throw new Error(`无法按 ${encoding} 解码文本：字节序列无效或长度不完整。`)
  }
  return { text: normalizeDecodedText(text), encoding }
}

/**
 * Decode a text buffer.
 *
 * Order: BOM (UTF-8 / UTF-16LE / UTF-16BE) → obvious NUL-alternating UTF-16 without BOM →
 * strict UTF-8 → strict GB18030. A BOM is authoritative: invalid bytes after a BOM throw
 * instead of silently turning into replacement characters. Invalid UTF-8 without a BOM is
 * retried as GB18030; if that also fails, an explicit error is thrown rather than mojibake.
 * Line endings are normalized (`\r\n` / `\r` → `\n`).
 *
 * Limitation: BOM-less pure-CJK UTF-16 has no alternating NUL bytes and cannot be told apart
 * from GB18030 reliably, so it is intentionally not guessed.
 */
export function decodeTextBuffer(input: Buffer | Uint8Array): DecodedText {
  const detected = detectEncoding(input)
  if (detected.forced) return decodeStrict(detected.encoding, detected.body)
  try {
    return decodeStrict('utf-8', detected.body)
  } catch {
    // Not valid UTF-8: try GB18030 below. If this succeeds it was a legacy Chinese text file.
  }
  return decodeStrict('gb18030', detected.body)
}

/* ========================================================================== *
 * 2. DOCX structured text (self-contained ZIP reader + XML state machine)
 * ========================================================================== */

export interface DocxStructuredTextOptions {
  /**
   * Preserve table rows (default true). When false, each non-empty cell is emitted
   * as its own paragraph line in document order so no table text is lost.
   */
  tables?: boolean
}

type XmlToken =
  | { type: 'text'; value: string; cdata?: boolean }
  | { type: 'open'; name: string }
  | { type: 'self'; name: string }
  | { type: 'close'; name: string }

function decodeXmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (match: string, body: string): string => {
    if (body === 'amp') return '&'
    if (body === 'lt') return '<'
    if (body === 'gt') return '>'
    if (body === 'quot') return '"'
    if (body === 'apos') return "'"
    const code = body.startsWith('#x')
      ? Number.parseInt(body.slice(2), 16)
      : Number.parseInt(body.slice(1), 10)
    if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return match
    if (code >= 0xd800 && code <= 0xdfff) return match
    try {
      return String.fromCodePoint(code)
    } catch {
      return match
    }
  })
}

/** Find the closing `>` of a tag, ignoring `>` inside quoted attribute values. */
function findTagEnd(xml: string, start: number): number {
  let quote = ''
  for (let i = start; i < xml.length; i++) {
    const ch = xml[i]
    if (quote) {
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '>') return i
  }
  return -1
}

/**
 * Tiny XML tokenizer. DOCX text lives in w:t / m:t elements; we only need element names and
 * text/CDATA payloads. Comments, processing instructions and declarations are skipped.
 */
function* tokenizeXml(xml: string): Generator<XmlToken> {
  let i = 0
  const n = xml.length
  while (i < n) {
    const lt = xml.indexOf('<', i)
    if (lt === -1) {
      if (i < n) yield { type: 'text', value: xml.slice(i) }
      return
    }
    if (lt > i) yield { type: 'text', value: xml.slice(i, lt) }
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4)
      if (end === -1) return
      i = end + 3
      continue
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9)
      const stop = end === -1 ? n : end
      yield { type: 'text', value: xml.slice(lt + 9, stop), cdata: true }
      if (end === -1) return
      i = end + 3
      continue
    }
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2)
      if (end === -1) return
      i = end + 2
      continue
    }
    if (xml.startsWith('<!', lt)) {
      const end = findTagEnd(xml, lt + 2)
      if (end === -1) return
      i = end + 1
      continue
    }
    if (xml.startsWith('</', lt)) {
      const end = findTagEnd(xml, lt + 2)
      if (end === -1) return
      const name = xml.slice(lt + 2, end).trim()
      if (name) yield { type: 'close', name }
      i = end + 1
      continue
    }
    const end = findTagEnd(xml, lt + 1)
    if (end === -1) return
    let inner = xml.slice(lt + 1, end).trim()
    let selfClosing = false
    if (inner.endsWith('/')) {
      selfClosing = true
      inner = inner.slice(0, -1).trimEnd()
    }
    let nameEnd = 0
    while (nameEnd < inner.length && !/[\s/]/.test(inner[nameEnd] ?? '')) nameEnd += 1
    const name = inner.slice(0, nameEnd)
    i = end + 1
    if (!name) continue
    yield selfClosing ? { type: 'self', name } : { type: 'open', name }
  }
}

type DocxBlock =
  | { kind: 'paragraph'; text: string }
  | { kind: 'table'; rows: string[][] }

interface DocxTableFrame {
  rows: string[][]
  currentRow: string[] | null
  cellParts: string[] | null
}

/**
 * Pure DOCX `word/document.xml` → structured text.
 *
 * - Body paragraphs are newline-separated; `w:tab` → `\t`, `w:br` / `w:cr` → newline.
 * - Tables are emitted row by row (`w:tr` → one line), cells separated by `' | '`.
 *   Text inside a cell is collapsed to one line (paragraphs/tabs/breaks become spaces).
 * - Nested tables stay inside their parent cell as `[row | row ; row | row]` so they never
 *   flatten into a fake outer row and never lose text.
 * - `m:t` (Office Math) text is captured inline with normal runs.
 * - `mc:Fallback` under `mc:AlternateContent` is skipped when a `mc:Choice` exists, avoiding
 *   duplicated text-box content.
 */
export function extractDocxStructuredXml(xml: string, opts: DocxStructuredTextOptions = {}): string {
  if (typeof xml !== 'string' || xml.length === 0) return ''

  const blocks: DocxBlock[] = []
  const tables: DocxTableFrame[] = []
  let paragraphParts: string[] | null = null
  let captureParts: string[] | null = null
  const alternateStack: Array<{ sawChoice: boolean }> = []
  let skipDepth = 0

  function appendValue(value: string): void {
    if (!value) return
    const table = tables[tables.length - 1]
    if (table) {
      if (table.cellParts) table.cellParts.push(value)
      return
    }
    if (!paragraphParts) paragraphParts = []
    paragraphParts.push(value)
  }

  function flushCapture(): void {
    if (!captureParts) return
    const value = captureParts.join('')
    captureParts = null
    appendValue(value)
  }

  function appendCapturedValue(value: string): void {
    if (captureParts) captureParts.push(value)
  }

  function flushParagraph(): void {
    if (paragraphParts === null) return
    const raw = paragraphParts.join('')
    paragraphParts = null
    const cleaned = raw
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/^\n+/, '')
      .replace(/\n+$/, '')
      .replace(/[ \t]+$/, '')
    if (!cleaned.trim()) return
    blocks.push({ kind: 'paragraph', text: cleaned })
  }

  function serializeCell(parts: string[]): string {
    return parts.join('').replace(/\s+/g, ' ').trim()
  }

  function finishCell(frame: DocxTableFrame): void {
    if (frame.cellParts === null) return
    const cell = serializeCell(frame.cellParts)
    frame.cellParts = null
    if (frame.currentRow === null) frame.currentRow = []
    frame.currentRow.push(cell)
  }

  function finishRow(frame: DocxTableFrame): void {
    if (frame.cellParts !== null) finishCell(frame)
    if (frame.currentRow !== null) {
      frame.rows.push(frame.currentRow)
      frame.currentRow = null
    }
  }

  function openTable(): void {
    if (tables.length === 0) flushParagraph()
    tables.push({ rows: [], currentRow: null, cellParts: null })
  }

  function openRow(): void {
    const frame = tables[tables.length - 1]
    if (!frame) return
    if (frame.currentRow !== null) finishRow(frame)
    frame.currentRow = []
  }

  function openCell(): void {
    const frame = tables[tables.length - 1]
    if (!frame) return
    if (frame.currentRow === null) frame.currentRow = []
    if (frame.cellParts !== null) finishCell(frame)
    frame.cellParts = []
  }

  function addEmptyCell(): void {
    const frame = tables[tables.length - 1]
    if (!frame) return
    if (frame.cellParts !== null) finishCell(frame)
    if (frame.currentRow === null) frame.currentRow = []
    frame.currentRow.push('')
  }

  function closeTable(): void {
    const frame = tables.pop()
    if (!frame) return
    finishRow(frame)
    const rows = frame.rows.filter(row => row.some(cell => cell.trim() !== ''))
    if (rows.length === 0) return
    const parent = tables[tables.length - 1]
    if (parent) {
      // Nested table: keep it bracketed inside the parent cell so outer rows stay single lines.
      if (parent.cellParts) {
        const inline = rows.map(row => row.join(' | ')).join(' ; ')
        parent.cellParts.push(`[${inline}]`)
      }
      return
    }
    blocks.push({ kind: 'table', rows })
  }

  function closeParagraphBoundary(): void {
    const table = tables[tables.length - 1]
    if (table) {
      if (table.cellParts && table.cellParts.length > 0) table.cellParts.push(' ')
      return
    }
    flushParagraph()
  }

  /** A new paragraph after a nested table needs a separator before its text (the nested
   * table closes with `]`, not whitespace), while consecutive plain paragraphs already
   * end with the space pushed by `closeParagraphBoundary`. */
  function ensureCellSeparator(): void {
    const table = tables[tables.length - 1]
    if (!table || !table.cellParts || table.cellParts.length === 0) return
    const last = table.cellParts[table.cellParts.length - 1] ?? ''
    if (!/\s$/.test(last)) table.cellParts.push(' ')
  }

  function appendTab(): void {
    const table = tables[tables.length - 1]
    if (table) {
      if (table.cellParts) table.cellParts.push(' ')
      return
    }
    if (!paragraphParts) paragraphParts = []
    paragraphParts.push('\t')
  }

  function appendBreak(): void {
    const table = tables[tables.length - 1]
    if (table) {
      if (table.cellParts) table.cellParts.push('\n')
      return
    }
    if (!paragraphParts) paragraphParts = []
    paragraphParts.push('\n')
  }

  function handleOpen(name: string, selfClosing: boolean): void {
    if (skipDepth > 0) {
      if (!selfClosing) skipDepth += 1
      return
    }
    if (name === 'mc:AlternateContent') {
      if (!selfClosing) alternateStack.push({ sawChoice: false })
      return
    }
    if (name === 'mc:Choice') {
      const alt = alternateStack[alternateStack.length - 1]
      if (alt) alt.sawChoice = true
      return
    }
    if (name === 'mc:Fallback') {
      const alt = alternateStack[alternateStack.length - 1]
      if (!selfClosing && alt && alt.sawChoice) skipDepth = 1
      return
    }
    if (name === 'w:t' || name === 'm:t') {
      if (selfClosing) return
      if (captureParts) flushCapture()
      captureParts = []
      return
    }
    if (name === 'w:tab') {
      appendTab()
      return
    }
    if (name === 'w:br' || name === 'w:cr') {
      appendBreak()
      return
    }
    if (name === 'w:tbl') {
      if (!selfClosing) openTable()
      return
    }
    if (name === 'w:tr') {
      if (!selfClosing) openRow()
      return
    }
    if (name === 'w:tc') {
      if (selfClosing) addEmptyCell()
      else openCell()
      return
    }
    if (name === 'w:p') {
      if (selfClosing) {
        closeParagraphBoundary()
      } else {
        const table = tables[tables.length - 1]
        if (table) {
          ensureCellSeparator()
        } else {
          if (paragraphParts !== null) flushParagraph()
          paragraphParts = []
        }
      }
    }
  }

  function handleClose(name: string): void {
    if (skipDepth > 0) {
      skipDepth -= 1
      return
    }
    if (name === 'mc:AlternateContent') {
      alternateStack.pop()
      return
    }
    if (name === 'w:t' || name === 'm:t') {
      flushCapture()
      return
    }
    if (name === 'w:p') {
      closeParagraphBoundary()
      return
    }
    if (name === 'w:tc') {
      const frame = tables[tables.length - 1]
      if (frame) finishCell(frame)
      return
    }
    if (name === 'w:tr') {
      const frame = tables[tables.length - 1]
      if (frame) finishRow(frame)
      return
    }
    if (name === 'w:tbl') {
      closeTable()
    }
  }

  for (const token of tokenizeXml(xml)) {
    if (token.type === 'text') {
      if (skipDepth > 0) continue
      // Appending through a helper keeps TypeScript from narrowing `captureParts` across
      // nested-function mutations; the helper is a no-op outside w:t / m:t.
      appendCapturedValue(token.cdata ? token.value : decodeXmlEntities(token.value))
      continue
    }
    if (token.type === 'close') {
      handleClose(token.name)
      continue
    }
    handleOpen(token.name, token.type === 'self')
  }
  // Tolerate truncated XML: flush captures, unwind open tables, then flush any loose paragraph.
  flushCapture()
  while (tables.length > 0) closeTable()
  flushParagraph()

  const lines: string[] = []
  for (const block of blocks) {
    if (block.kind === 'paragraph') {
      lines.push(block.text)
      continue
    }
    if (opts.tables === false) {
      for (const row of block.rows) {
        for (const cell of row) {
          if (cell.trim()) lines.push(cell)
        }
      }
    } else {
      // Escape literal pipes inside cells so downstream table readers can split rows safely.
      for (const row of block.rows) lines.push(row.map(cell => cell.replace(/\|/g, '\\|')).join(' | '))
    }
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

/* ---- Minimal ZIP reader (central directory, stored/deflated, CRC-32) ---- */

function toBuffer(input: Buffer | Uint8Array): Buffer {
  if (Buffer.isBuffer(input)) return input
  if (input instanceof Uint8Array) return Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  throw new TypeError('需要 Buffer 或 Uint8Array。')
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

let crcTable: Uint32Array | null = null

function crc32(data: Uint8Array): number {
  if (!crcTable) {
    const table = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
      table[n] = c >>> 0
    }
    crcTable = table
  }
  const table = crcTable
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i++) {
    crc = table[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/** Read one entry by name from a ZIP/DOCX using its central directory. */
function readZipEntry(buffer: Buffer, entryName: string): Buffer {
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
    const nextOffset = nameEnd + extraLength + commentLength
    if (nameEnd > buffer.length || nextOffset > buffer.length) throw new Error('Invalid DOCX entry name.')
    const name = buffer.subarray(nameStart, nameEnd).toString((flags & 0x800) ? 'utf8' : 'latin1').replace(/\\/g, '/')
    offset = nextOffset
    if (name.replace(/^\/+/, '') !== entryName) continue
    if (flags & 0x0001) throw new Error('Unsupported encrypted DOCX entry.')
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
    if (crc32(data) !== crc) throw new Error('Invalid DOCX CRC-32.')
    return data
  }
  throw new Error(`DOCX ${entryName} was not found.`)
}

/**
 * Extract structured text from a DOCX buffer. The ZIP reader is self-contained (no mammoth,
 * no external ZIP library) and reads `word/document.xml` via the central directory.
 */
export function extractDocxStructuredText(
  input: Buffer | Uint8Array,
  opts: DocxStructuredTextOptions = {},
): string {
  const xmlBytes = readZipEntry(toBuffer(input), 'word/document.xml')
  const xml = decodeTextBuffer(xmlBytes).text
  return extractDocxStructuredXml(xml, opts)
}

/* ========================================================================== *
 * 3. PDF page layout reconstruction (pure, conservative two-column detection)
 * ========================================================================== */

export type PdfPageSource = 'items' | 'fallback' | 'empty'

export interface PdfPageText {
  pageNumber: number
  text: string
  hasText: boolean
  source: PdfPageSource
}

export interface PdfTextExtraction {
  pageCount: number
  pages: PdfPageText[]
  /** Text with a `第 N 页` marker for every page, including pages with no extractable text. */
  text: string
  hasText: boolean
}

interface PdfGlyph {
  s: string
  x: number
  y: number
  w: number
  h: number
  index: number
}

type FragmentSide = 'left' | 'right' | 'spanning'

interface PdfFragment {
  x: number
  right: number
  y: number
  h: number
  text: string
  rowIndex: number
  side: FragmentSide | null
}

interface PdfRow {
  y: number
  glyphs: PdfGlyph[]
  fragments: PdfFragment[]
}

interface ColumnSplit {
  split: number
  gutter: number
  alignedRows: number
  spanningCount: number
  balance: number
}

function medianValue(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = values.slice().sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)] ?? 0
}

function finiteNumber(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : fallback
}

function mergeGlyphText(glyphs: PdfGlyph[]): string {
  let out = ''
  let lastRight: number | null = null
  let lastH = 0
  for (const glyph of glyphs) {
    if (lastRight !== null) {
      const gap = glyph.x - lastRight
      const threshold = Math.max(1.2, Math.min(lastH, glyph.h) * 0.16)
      if (gap > threshold && !/\s$/.test(out) && !/^\s/.test(glyph.s)) out += ' '
    }
    out += glyph.s
    lastRight = lastRight === null ? glyph.x + glyph.w : Math.max(lastRight, glyph.x + glyph.w)
    lastH = glyph.h
  }
  return out.replace(/[ \t]+/g, ' ').trim()
}

function fragmentsText(fragments: PdfFragment[]): string {
  return fragments
    .slice()
    .sort((a, b) => a.x - b.x)
    .map(fragment => fragment.text)
    .filter(text => text !== '')
    .join(' ')
    .trim()
}

function classifyFragment(fragment: PdfFragment, split: number): FragmentSide {
  if (fragment.right <= split) return 'left'
  if (fragment.x >= split) return 'right'
  return 'spanning'
}

function startAlignmentRatio(fragments: PdfFragment[], tolerance: number): number {
  if (fragments.length === 0) return 0
  const center = medianValue(fragments.map(fragment => fragment.x))
  const aligned = fragments.filter(fragment => Math.abs(fragment.x - center) <= tolerance).length
  return aligned / fragments.length
}

/**
 * A genuine two-column page has at most one column's worth of fragments per side on any
 * baseline. Two far-apart fragments on the same side mean the split left another column
 * there (e.g. a three-column layout), so reject the candidate.
 */
function hasWideSameSideRowGap(fragments: PdfFragment[], threshold: number): boolean {
  const byRow = new Map<number, PdfFragment[]>()
  for (const fragment of fragments) {
    const list = byRow.get(fragment.rowIndex)
    if (list) list.push(fragment)
    else byRow.set(fragment.rowIndex, [fragment])
  }
  for (const rowFragments of byRow.values()) {
    if (rowFragments.length < 2) continue
    rowFragments.sort((a, b) => a.x - b.x)
    for (let i = 1; i < rowFragments.length; i++) {
      if (rowFragments[i]!.x - rowFragments[i - 1]!.right > threshold) return true
    }
  }
  return false
}

/**
 * Conservative column split check. All criteria must hold; otherwise the page falls back to
 * ordinary baseline/x single-column reading. Criteria:
 *  - at least 2 fragments wholly left and 2 wholly right of the split;
 *  - a real gutter (>= max(8pt, 0.75 × median glyph height));
 *  - both columns reasonably wide and balanced (narrower >= 40% of wider, >= 2× median height);
 *  - each column's starts line up (>= 60% within tolerance of that column's median x);
 *  - no extra column-sized gap inside one side on the same baseline;
 *  - at least 2 baselines contain fragments on both sides;
 *  - spanning fragments are a minority (<= max(2, 30% of fragments)).
 */
function evaluateColumnSplit(
  split: number,
  fragments: PdfFragment[],
  rows: PdfRow[],
  minGutter: number,
  minColumnWidth: number,
  startTolerance: number,
): ColumnSplit | null {
  const left: PdfFragment[] = []
  const right: PdfFragment[] = []
  const spanning: PdfFragment[] = []
  for (const fragment of fragments) {
    const side = classifyFragment(fragment, split)
    if (side === 'left') left.push(fragment)
    else if (side === 'right') right.push(fragment)
    else spanning.push(fragment)
  }
  if (left.length < 2 || right.length < 2) return null
  if (spanning.length > Math.max(2, Math.floor(fragments.length * 0.3))) return null
  const leftMinX = Math.min(...left.map(fragment => fragment.x))
  const leftMaxRight = Math.max(...left.map(fragment => fragment.right))
  const rightMinX = Math.min(...right.map(fragment => fragment.x))
  const rightMaxRight = Math.max(...right.map(fragment => fragment.right))
  const gutter = rightMinX - leftMaxRight
  if (!(gutter >= minGutter)) return null
  const leftWidth = leftMaxRight - leftMinX
  const rightWidth = rightMaxRight - rightMinX
  if (leftWidth <= 0 || rightWidth <= 0) return null
  const narrow = Math.min(leftWidth, rightWidth)
  const wide = Math.max(leftWidth, rightWidth)
  if (narrow < minColumnWidth) return null
  if (narrow < 0.4 * wide) return null
  if (startAlignmentRatio(left, startTolerance) < 0.6) return null
  if (startAlignmentRatio(right, startTolerance) < 0.6) return null
  if (hasWideSameSideRowGap(left, gutter) || hasWideSameSideRowGap(right, gutter)) return null
  let alignedRows = 0
  for (const row of rows) {
    let hasLeft = false
    let hasRight = false
    let hasSpanning = false
    for (const fragment of row.fragments) {
      const side = classifyFragment(fragment, split)
      if (side === 'left') hasLeft = true
      else if (side === 'right') hasRight = true
      else hasSpanning = true
    }
    // Rows containing a spanning fragment are full-width rows (or a sign the split cuts a
    // column line); only clean left+right rows count as evidence for a two-column layout.
    if (hasLeft && hasRight && !hasSpanning) alignedRows += 1
  }
  if (alignedRows < 2) return null
  return { split, gutter, alignedRows, spanningCount: spanning.length, balance: narrow / wide }
}

function betterColumnSplit(candidate: ColumnSplit, current: ColumnSplit): boolean {
  // Prefer the split that explains the most rows as clean two-column rows; among those,
  // prefer the widest gutter (keeps full-width headers/footers outside the columns), then
  // fewer spanning fragments and more balanced columns. A split that cuts through column
  // lines turns them into spanning rows and loses clean aligned rows, so it ranks lower.
  if (candidate.alignedRows !== current.alignedRows) return candidate.alignedRows > current.alignedRows
  if (candidate.gutter !== current.gutter) return candidate.gutter > current.gutter
  if (candidate.spanningCount !== current.spanningCount) return candidate.spanningCount < current.spanningCount
  return candidate.balance > current.balance
}

/**
 * Reconstruct readable text from unpdf / PDF.js text items (`str`, `x`, `y`, `width`,
 * `height`, `dir`). Coordinates follow PDF user space: y grows upward, so reading order is
 * descending y. The function is pure and deterministic.
 *
 * Strategy:
 *  1. Drop whitespace-only items and vertical `ttb` items; normalize embedded newlines.
 *  2. Cluster items into baselines (tolerance from median glyph height), then split each
 *     baseline into fragments wherever a horizontal gap exceeds ~1.1× median glyph height.
 *     This separates side-by-side columns that share the same baseline.
 *  3. Look for a conservative two-column split (see `evaluateColumnSplit`). Candidates are
 *     midpoints between consecutive fragment edges; the cleanest widest corridor wins.
 *  4. Two-column result: full-width rows split the page into vertical bands; within each band
 *     the left column is read completely (top→bottom) before the right column. If no split
 *     passes the checks, fall back to single-column order (baseline top→bottom, x left→right).
 *
 * Known limitations: vertical writing (`ttb`) and RTL visual ordering are not reconstructed;
 * baseline offsets beyond the clustering tolerance prevent column alignment detection and fall
 * back to single-column order (conservative).
 */
export function reconstructPdfPageText(items: any[]): string {
  const glyphs: PdfGlyph[] = []
  if (Array.isArray(items)) {
    items.forEach((item: any, index: number) => {
      if (!item || typeof item !== 'object') return
      const raw = String(item.str ?? '')
      if (raw.trim() === '') return
      if (String(item.dir ?? '') === 'ttb') return
      const fontSize = finiteNumber(item.fontSize, 0)
      const rawHeight = finiteNumber(item.height, 0)
      glyphs.push({
        s: raw.replace(/[\r\n]+/g, ' '),
        x: finiteNumber(item.x, 0),
        y: finiteNumber(item.y, 0),
        w: Math.max(0, finiteNumber(item.width, 0)),
        h: Math.max(1, rawHeight > 0 ? rawHeight : (fontSize > 0 ? fontSize : 10)),
        index,
      })
    })
  }
  if (glyphs.length === 0) return ''

  const medianHeight = medianValue(glyphs.map(glyph => glyph.h))
  const baselineTolerance = Math.max(2, Math.min(6, medianHeight * 0.4))
  const spaceFragmentGap = Math.max(10, medianHeight * 1.1)
  const minGutter = Math.max(8, medianHeight * 0.75)
  const minColumnWidth = Math.max(medianHeight * 2, 1)
  const startTolerance = Math.max(6, medianHeight * 0.75)

  // Step 1: baseline rows (stable deterministic order for equal baselines: x, then source index).
  glyphs.sort((a, b) => b.y - a.y || a.x - b.x || a.index - b.index)
  const rows: PdfRow[] = []
  for (const glyph of glyphs) {
    const last = rows[rows.length - 1]
    if (last && Math.abs(last.y - glyph.y) <= baselineTolerance) last.glyphs.push(glyph)
    else rows.push({ y: glyph.y, glyphs: [glyph], fragments: [] })
  }

  // Step 2: split each baseline into horizontal fragments separated by column-sized gaps.
  const allFragments: PdfFragment[] = []
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const row = rows[rowIndex]!
    row.glyphs.sort((a, b) => a.x - b.x || a.index - b.index)
    const fragments: PdfFragment[] = []
    let current: PdfGlyph[] = []
    let currentRight = Number.NEGATIVE_INFINITY
    const pushCurrent = (): void => {
      if (current.length === 0) return
      const text = mergeGlyphText(current)
      if (text) {
        const fragment: PdfFragment = {
          x: Math.min(...current.map(glyph => glyph.x)),
          right: Math.max(...current.map(glyph => glyph.x + glyph.w)),
          y: row.y,
          h: Math.max(...current.map(glyph => glyph.h)),
          text,
          rowIndex,
          side: null,
        }
        fragments.push(fragment)
        allFragments.push(fragment)
      }
      current = []
      currentRight = Number.NEGATIVE_INFINITY
    }
    for (const glyph of row.glyphs) {
      if (current.length > 0 && glyph.x - currentRight > spaceFragmentGap) pushCurrent()
      current.push(glyph)
      const glyphRight = glyph.x + glyph.w
      currentRight = currentRight === Number.NEGATIVE_INFINITY ? glyphRight : Math.max(currentRight, glyphRight)
    }
    pushCurrent()
    row.fragments = fragments
  }
  if (allFragments.length === 0) return ''

  // Step 3: enumerate candidate gutters between consecutive fragment edges.
  const sortedEdges = Array.from(new Set(allFragments.flatMap(fragment => [fragment.x, fragment.right])))
    .filter(edge => Number.isFinite(edge))
    .sort((a, b) => a - b)
  let bestSplit: ColumnSplit | null = null
  for (let i = 0; i < sortedEdges.length - 1; i++) {
    const leftEdge = sortedEdges[i]!
    const rightEdge = sortedEdges[i + 1]!
    if (rightEdge - leftEdge <= 1e-6) continue
    const candidate = evaluateColumnSplit(
      (leftEdge + rightEdge) / 2,
      allFragments,
      rows,
      minGutter,
      minColumnWidth,
      startTolerance,
    )
    if (candidate && (!bestSplit || betterColumnSplit(candidate, bestSplit))) bestSplit = candidate
  }

  // Step 4a: conservative fallback = ordinary single-column order (baseline rows top→bottom).
  if (!bestSplit) {
    const lines: string[] = []
    for (const row of rows) {
      const text = fragmentsText(row.fragments)
      if (text) lines.push(text)
    }
    return lines.join('\n')
  }

  const chosen = bestSplit
  for (const fragment of allFragments) fragment.side = classifyFragment(fragment, chosen.split)

  // Step 4b: read two columns band by band. Full-width rows (spanning) preserve document order.
  const lines: string[] = []
  let leftBand: string[] = []
  let rightBand: string[] = []
  const flushBand = (): void => {
    for (const text of leftBand) if (text) lines.push(text)
    for (const text of rightBand) if (text) lines.push(text)
    leftBand = []
    rightBand = []
  }
  for (const row of rows) {
    const hasSpanning = row.fragments.some(fragment => fragment.side === 'spanning')
    if (hasSpanning) {
      flushBand()
      const text = fragmentsText(row.fragments)
      if (text) lines.push(text)
      continue
    }
    const leftText = fragmentsText(row.fragments.filter(fragment => fragment.side === 'left'))
    const rightText = fragmentsText(row.fragments.filter(fragment => fragment.side === 'right'))
    if (leftText) leftBand.push(leftText)
    if (rightText) rightBand.push(rightText)
  }
  flushBand()
  return lines.join('\n')
}

/* ========================================================================== *
 * 4. PDF extraction (unpdf, structured items with extractText fallback)
 * ========================================================================== */

function copyUint8Array(input: Buffer | Uint8Array): Uint8Array {
  if (!(input instanceof Uint8Array)) throw new TypeError('需要 Buffer 或 Uint8Array。')
  // PDF.js may take ownership/detach its input; always hand it a copy.
  return new Uint8Array(input)
}

function formatPdfPages(pages: PdfPageText[]): string {
  return pages
    .map(page => {
      const body = page.text.replace(/\r\n?/g, '\n').replace(/^\n+/, '').replace(/\n+$/, '')
      return body ? `第 ${page.pageNumber} 页\n${body}` : `第 ${page.pageNumber} 页`
    })
    .join('\n\n')
}

/**
 * Extract PDF text per page with the structured layout function and return the page-level
 * structure. Every page keeps its `第 N 页` marker even when it has no extractable text, so
 * callers can distinguish "scanned / empty PDF" from extraction failure via `hasText` /
 * `pages[].text` / `pages[].source`.
 *
 * If structured items are unavailable (or the whole document yields no structured text),
 * `extractText(pdf, { mergePages: false })` is used as a fallback. The document proxy is
 * always destroyed in a `finally` block.
 */
export async function extractPdfPages(input: Buffer | Uint8Array): Promise<PdfTextExtraction> {
  const source = copyUint8Array(input)
  const unpdf: any = await import('unpdf')
  const { getDocumentProxy, extractTextItems, extractText } = unpdf
  if (typeof getDocumentProxy !== 'function' || typeof extractTextItems !== 'function') {
    throw new Error('unpdf 模块不可用：缺少 getDocumentProxy 或 extractTextItems。')
  }
  const pdf: any = await getDocumentProxy(source)
  try {
    let structuredPages: any[][] | null = null
    let structuredError: unknown = null
    try {
      const result: any = await extractTextItems(pdf)
      if (result && Array.isArray(result.items)) structuredPages = result.items
    } catch (error) {
      structuredError = error
    }

    let pageCount = Math.max(0, Math.floor(Number(pdf?.numPages) || 0))
    if (structuredPages) pageCount = Math.max(pageCount, structuredPages.length)
    const structuredTexts: string[] = []
    for (let i = 0; i < pageCount; i++) {
      structuredTexts.push(reconstructPdfPageText(structuredPages?.[i] ?? []))
    }
    const structuredHasAny = structuredTexts.some(text => text.trim() !== '')

    let legacyPages: string[] | null = null
    let legacyError: unknown = null
    if ((!structuredHasAny || structuredPages === null) && typeof extractText === 'function') {
      try {
        const legacy: any = await extractText(pdf, { mergePages: false })
        const raw = legacy?.text
        if (Array.isArray(raw)) legacyPages = raw.map((pageText: any) => String(pageText ?? ''))
        else if (raw !== undefined && raw !== null) legacyPages = [String(raw)]
      } catch (error) {
        legacyError = error
      }
    }
    if (structuredPages === null && legacyPages === null) {
      throw structuredError ?? legacyError ?? new Error('PDF 无结构文本项，且 extractText 回退失败。')
    }
    if (legacyPages) pageCount = Math.max(pageCount, legacyPages.length)

    const pages: PdfPageText[] = []
    for (let i = 0; i < pageCount; i++) {
      const structured = structuredTexts[i] ?? ''
      const legacy = legacyPages?.[i] ?? ''
      const useStructured = structured.trim() !== ''
      const useLegacy = !useStructured && legacy.trim() !== ''
      const text = useStructured ? structured : (useLegacy ? legacy.replace(/\r\n?/g, '\n').trim() : '')
      const pageSource: PdfPageSource = useStructured ? 'items' : (useLegacy ? 'fallback' : 'empty')
      pages.push({ pageNumber: i + 1, text, hasText: text.trim() !== '', source: pageSource })
    }
    const text = formatPdfPages(pages)
    return { pageCount, pages, text, hasText: pages.some(page => page.hasText) }
  } finally {
    try {
      await pdf?.destroy?.()
    } catch {
      // Never mask an extraction error with a cleanup error.
    }
  }
}

/** PDF → text with `第 N 页` markers (markers are kept for empty pages; see `extractPdfPages`). */
export async function extractPdfText(input: Buffer | Uint8Array): Promise<string> {
  return (await extractPdfPages(input)).text
}

/* ========================================================================== *
 * 5. XLSX structured text (read-excel-file/node, markdown tables per sheet)
 * ========================================================================== */

interface WorkbookSheet {
  name: string
  rows: unknown[][]
}

function isSheetRecord(value: unknown): boolean {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Array.isArray((value as any).data)
}

function xlsxCellToText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return ''
    const iso = value.toISOString()
    return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return ''
  return String(value)
    .replace(/\r\n?/g, '\n')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim()
}

function markdownTable(rows: unknown[][]): string {
  const cleaned = rows
    .filter((row): row is unknown[] => Array.isArray(row))
    .map(row => row.map(cell => xlsxCellToText(cell)))
    .filter(row => row.some(cell => cell !== ''))
  if (cleaned.length === 0) return ''
  const width = Math.max(...cleaned.map(row => row.length), 1)
  const line = (row: string[]): string =>
    `| ${Array.from({ length: width }, (_, i) => (row[i] ?? '').replace(/\|/g, '\\|')).join(' | ')} |`
  return [
    line(cleaned[0] ?? []),
    `| ${Array.from({ length: width }, () => '---').join(' | ')} |`,
    ...cleaned.slice(1).map(line),
  ].join('\n')
}

/**
 * Extract every sheet of an XLSX workbook as `# <sheet name>` followed by a markdown table.
 * Column boundaries are preserved (missing cells padded, pipes escaped, newlines flattened).
 *
 * API note: read-excel-file v9 (pinned 9.3.32) removed the old `getSheets: true` name-list
 * flow — the default export now returns all sheets directly as `[{ sheet, data }]`.
 * We consume that v9 shape; the legacy v8 fallback is kept only for older hosts.
 */
export async function extractXlsxStructuredText(input: Buffer | Uint8Array): Promise<string> {
  const buffer = toBuffer(input)
  const mod: any = await import('read-excel-file/node')
  const readXlsxFile: any = mod?.default ?? mod
  if (typeof readXlsxFile !== 'function') throw new Error('read-excel-file/node 默认导出不可用。')
  const loaded: any = await readXlsxFile(buffer)
  const sheets: WorkbookSheet[] = []

  if (Array.isArray(loaded) && loaded.every(isSheetRecord)) {
    // read-excel-file v9: [{ sheet: 'Sheet 1', data: [[...], ...] }, ...]
    loaded.forEach((sheet: any, index: number) => {
      sheets.push({
        name: String(sheet.sheet ?? sheet.name ?? `Sheet${index + 1}`),
        rows: Array.isArray(sheet.data) ? sheet.data : [],
      })
    })
  } else {
    // Legacy read-excel-file v8: default call returned only the first sheet's rows.
    let names: any = []
    try {
      names = await readXlsxFile(buffer, { getSheets: true })
    } catch {
      names = []
    }
    const nameList: any[] = Array.isArray(names) ? names : []
    if (nameList.length > 0 && nameList.every(item => !Array.isArray(item))) {
      for (let i = 0; i < nameList.length; i++) {
        const item = nameList[i]
        const name = String(typeof item === 'string' ? item : (item?.name ?? item?.sheet ?? `Sheet${i + 1}`))
        const rows: any = await readXlsxFile(buffer, { sheet: name })
        sheets.push({ name, rows: Array.isArray(rows) ? rows : [] })
      }
    } else {
      sheets.push({ name: 'Sheet1', rows: Array.isArray(loaded) ? loaded : [] })
    }
  }

  return sheets
    .map((sheet, index) => {
      const name = sheet.name.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim() || `Sheet${index + 1}`
      const table = markdownTable(sheet.rows)
      return table ? `# ${name}\n${table}` : `# ${name}`
    })
    .join('\n\n')
}

/* ========================================================================== *
 * 6. Unified entry for importers
 * ========================================================================== */

export type ImportTextFormat = 'docx' | 'pdf' | 'xlsx'

export interface ExtractedDocumentText {
  format: ImportTextFormat
  text: string
  hasText: boolean
  /** Present for PDFs: per-page structure lets callers detect scanned/empty documents. */
  pages?: PdfPageText[]
}

/**
 * Unified structured entry. `format` accepts 'docx' | 'pdf' | 'xlsx' (case-insensitive,
 * an optional leading dot is tolerated). Throws on unsupported formats.
 */
export async function extractImportDocumentByFormat(
  format: string,
  input: Buffer | Uint8Array,
): Promise<ExtractedDocumentText> {
  const normalized = String(format ?? '').trim().toLowerCase().replace(/^\./, '')
  if (normalized === 'docx') {
    const text = extractDocxStructuredText(input)
    return { format: 'docx', text, hasText: text.trim() !== '' }
  }
  if (normalized === 'pdf') {
    const result = await extractPdfPages(input)
    return { format: 'pdf', text: result.text, hasText: result.hasText, pages: result.pages }
  }
  if (normalized === 'xlsx') {
    const text = await extractXlsxStructuredText(input)
    return { format: 'xlsx', text, hasText: text.trim() !== '' }
  }
  throw new Error(`不支持的文档格式：${String(format)}（仅支持 docx、pdf、xlsx）`)
}

/** Unified string entry: returns the same text as `extractImportDocumentByFormat(...).text`. */
export async function extractImportTextByFormat(format: string, input: Buffer | Uint8Array): Promise<string> {
  return (await extractImportDocumentByFormat(format, input)).text
}
