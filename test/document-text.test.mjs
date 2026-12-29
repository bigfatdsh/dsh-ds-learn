import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateRawSync } from 'node:zlib'
import {
  decodeTextBuffer,
  extractDocxStructuredText,
  extractDocxStructuredXml,
  reconstructPdfPageText,
  extractPdfText,
  extractPdfPages,
  extractXlsxStructuredText,
  extractImportDocumentByFormat,
  extractImportTextByFormat,
} from '../src/host/document-text.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixtures = path.join(here, 'fixtures')
const qualityDir = path.join(fixtures, 'import-quality')
const qualityPath = (name) => path.join(qualityDir, name)
const hasQuality = (name) => fs.existsSync(qualityPath(name))

/* -------------------------------------------------------------------------- */
/* Helpers: minimal ZIP writer (stored/deflated) for synthetic DOCX fixtures   */
/* -------------------------------------------------------------------------- */

function crc32(buffer) {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c >>> 0
  }
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i++) crc = table[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

/** Build a tiny ZIP with local headers, central directory and EOCD. */
function makeZip(entries) {
  const localChunks = []
  const centralChunks = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), 'utf8')
    const method = entry.method ?? 8
    const compressed = method === 8 ? deflateRawSync(data) : data
    const crc = crc32(data)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6) // UTF-8 file name
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)

    localChunks.push(local, name, Buffer.from(compressed))
    centralChunks.push(central, name)
    offset += local.length + name.length + compressed.length
  }
  const centralOffset = offset
  const centralDirectory = Buffer.concat(centralChunks)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDirectory.length, 12)
  eocd.writeUInt32LE(centralOffset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...localChunks, centralDirectory, eocd])
}

function utf16leWithBom(text) {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
}

function toUtf16Be(text) {
  const le = Buffer.from(text, 'utf16le')
  const be = Buffer.alloc(le.length)
  for (let i = 0; i < le.length; i += 2) {
    be[i] = le[i + 1]
    be[i + 1] = le[i]
  }
  return be
}

/** Minimal 2-page PDF with no text operators, for empty-PDF structure checks. */
function blankPdf(pageCount = 2) {
  const objects = []
  objects.push('<< /Type /Catalog /Pages 2 0 R >>')
  const kids = Array.from({ length: pageCount }, (_, i) => `${i + 3} 0 R`).join(' ')
  objects.push(`<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`)
  for (let i = 0; i < pageCount; i++) objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 500] >>')
  let pdf = '%PDF-1.4\n'
  const offsets = []
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'))
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`
  })
  const xrefOffset = Buffer.byteLength(pdf, 'latin1')
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const off of offsets) pdf += `${String(off).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}

/* -------------------------------------------------------------------------- */
/* 1. decodeTextBuffer                                                         */
/* -------------------------------------------------------------------------- */

test('decodeTextBuffer: UTF-8 BOM removed, CRLF/CR normalized to LF', () => {
  const buffer = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('多选题\r\n正确答案\r结束', 'utf8'),
  ])
  const result = decodeTextBuffer(buffer)
  assert.equal(result.encoding, 'utf-8')
  assert.equal(result.text, '多选题\n正确答案\n结束')
  assert.ok(!result.text.includes('\uFEFF'), 'BOM 字符应被移除')
})

test('decodeTextBuffer: UTF-16LE BOM with Chinese text', () => {
  const result = decodeTextBuffer(utf16leWithBom('多选题 / 正确答案\r\n第二行'))
  assert.equal(result.encoding, 'utf-16le')
  assert.equal(result.text, '多选题 / 正确答案\n第二行')
})

test('decodeTextBuffer: UTF-16BE BOM with Chinese text', () => {
  const buffer = Buffer.concat([Buffer.from([0xfe, 0xff]), toUtf16Be('多选题 / 正确答案\r\n第二行')])
  const result = decodeTextBuffer(buffer)
  assert.equal(result.encoding, 'utf-16be')
  assert.equal(result.text, '多选题 / 正确答案\n第二行')
})

test('decodeTextBuffer: obvious NUL-alternating UTF-16 without BOM', () => {
  const le = decodeTextBuffer(Buffer.from('多选题 A B C\r\nSecond line', 'utf16le'))
  assert.equal(le.encoding, 'utf-16le')
  assert.equal(le.text, '多选题 A B C\nSecond line')

  const be = decodeTextBuffer(toUtf16Be('Question 1\r\nAnswer B'))
  assert.equal(be.encoding, 'utf-16be')
  assert.equal(be.text, 'Question 1\nAnswer B')
})

test('decodeTextBuffer: GB18030 Chinese "多选题/正确答案"', () => {
  // '多选题/正确答案' encoded as GB18030 (invalid UTF-8 byte sequence).
  const gb = Buffer.from('b6e0d1a1cce22fd5fdc8b7b4f0b0b8', 'hex')
  assert.throws(() => new TextDecoder('utf-8', { fatal: true }).decode(gb), '前提：这段 GB18030 不是合法 UTF-8')
  const result = decodeTextBuffer(gb)
  assert.equal(result.encoding, 'gb18030')
  assert.equal(result.text, '多选题/正确答案')
})

test('decodeTextBuffer: invalid UTF-8 falls back to GB18030 instead of mojibake', () => {
  // '下列哪个是质数？ A.4 B.6 C.7 D.9 正确答案：C' encoded as GB18030.
  const gb = Buffer.from(
    'cfc2c1d0c4c4b8f6cac7d6cacafda3bf20412e3420422e3620432e3720442e3920d5fdc8b7b4f0b0b8a3ba43',
    'hex',
  )
  assert.throws(() => new TextDecoder('utf-8', { fatal: true }).decode(gb), '前提：GB18030 字节不是合法 UTF-8')
  const result = decodeTextBuffer(gb)
  assert.equal(result.encoding, 'gb18030')
  assert.equal(result.text, '下列哪个是质数？ A.4 B.6 C.7 D.9 正确答案：C')
})

test('decodeTextBuffer: undecodable bytes throw explicitly rather than returning replacement characters', () => {
  assert.throws(() => decodeTextBuffer(Buffer.from([0xff, 0xff, 0xff])), /解码/)
})

test('decodeTextBuffer: accepts a Uint8Array view with a non-zero byteOffset', () => {
  const backing = Buffer.concat([Buffer.from('xxx'), Buffer.from('\ufeffHello\r\n', 'utf8'), Buffer.from('yyy')])
  const view = new Uint8Array(backing.buffer, backing.byteOffset + 3, backing.length - 6)
  assert.equal(view.byteOffset > 0, true)
  assert.deepEqual(decodeTextBuffer(view), { text: 'Hello\n', encoding: 'utf-8' })
})

test('decodeTextBuffer: real encoding fixtures', { skip: !hasQuality('questions-gbk.txt') && '可选 import-quality 夹具缺失' }, () => {
  const gbk = decodeTextBuffer(fs.readFileSync(qualityPath('questions-gbk.txt')))
  assert.equal(gbk.encoding, 'gb18030')
  assert.match(gbk.text, /多选题/)
  assert.match(gbk.text, /正确答案/)

  const utf16le = decodeTextBuffer(fs.readFileSync(qualityPath('questions-utf16le.txt')))
  assert.equal(utf16le.encoding, 'utf-16le')
  assert.match(utf16le.text, /多选题/)
  assert.match(utf16le.text, /正确答案/)

  const utf8bom = decodeTextBuffer(fs.readFileSync(qualityPath('questions-utf8-bom.txt')))
  assert.equal(utf8bom.encoding, 'utf-8')
  assert.match(utf8bom.text, /多选题/)
  assert.ok(!utf8bom.text.startsWith('\uFEFF'))

  const windows = decodeTextBuffer(fs.readFileSync(qualityPath('windows-answer-key.txt')))
  assert.equal(windows.encoding, 'utf-8')
  assert.ok(!windows.text.includes('\r'))
})

/* -------------------------------------------------------------------------- */
/* 2. DOCX structured text                                                     */
/* -------------------------------------------------------------------------- */

const SYNTHETIC_DOCUMENT_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
  <w:body>
    <w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:r><w:t>一、选择题</w:t></w:r></w:p>
    <w:p><w:r><w:t>段落</w:t><w:tab/><w:t>制表</w:t><w:br/><w:t>换行 &amp; 实体 &lt;x&gt; &#x4E2D;</w:t></w:r></w:p>
    <w:tbl>
      <w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr>
      <w:tblGrid><w:gridCol w:w="100"/></w:tblGrid>
      <w:tr>
        <w:tc><w:p><w:r><w:t>题号</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>题干</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>选项A</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>选项B</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>选项C</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>选项D</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>答案</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>1</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>下列哪个是质数？</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>4</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>6</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>7</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>9</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>C</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>2</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>下列属于输入设备的是（ ）</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>键盘</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>显示器</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>鼠标</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>打印机</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>A、</w:t></w:r></w:p><w:p><w:r><w:t>C</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p><w:r><w:t>二、下一张表</w:t></w:r></w:p>
    <w:tbl>
      <w:tr><w:tc><w:p><w:r><w:t>题号</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>答案</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>C</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>2</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>A、</w:t></w:r></w:p><w:p><w:r><w:t>C</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
    <w:p><m:oMath><m:r><m:t>a</m:t></m:r><m:r><m:t>+</m:t></m:r><m:r><m:t>b</m:t></m:r></m:oMath></w:p>
  </w:body>
</w:document>`

const SYNTHETIC_EXPECTED = [
  '一、选择题',
  '段落\t制表',
  '换行 & 实体 <x> 中',
  '题号 | 题干 | 选项A | 选项B | 选项C | 选项D | 答案',
  '1 | 下列哪个是质数？ | 4 | 6 | 7 | 9 | C',
  '2 | 下列属于输入设备的是（ ） | 键盘 | 显示器 | 鼠标 | 打印机 | A、 C',
  '二、下一张表',
  '题号 | 答案',
  '1 | C',
  '2 | A、 C',
  'a+b',
].join('\n')

test('DOCX: synthetic table XML keeps 题号|题干|选项A-D|答案 rows and interleaves text', () => {
  const deflatedDocx = makeZip([
    { name: '[Content_Types].xml', data: '<Types/>', method: 0 },
    { name: 'word/document.xml', data: SYNTHETIC_DOCUMENT_XML, method: 8 },
  ])
  const storedDocx = makeZip([{ name: 'word/document.xml', data: SYNTHETIC_DOCUMENT_XML, method: 0 }])
  assert.equal(extractDocxStructuredText(deflatedDocx), SYNTHETIC_EXPECTED)
  assert.equal(extractDocxStructuredText(storedDocx), SYNTHETIC_EXPECTED)
  // Uint8Array (not Buffer) input works too.
  assert.equal(extractDocxStructuredText(new Uint8Array(deflatedDocx)), SYNTHETIC_EXPECTED)

  const lines = extractDocxStructuredText(deflatedDocx).split('\n')
  const headerIndex = lines.indexOf('题号 | 题干 | 选项A | 选项B | 选项C | 选项D | 答案')
  assert.ok(headerIndex > 0, '表头应独立成行')
  assert.equal(lines[headerIndex + 1], '1 | 下列哪个是质数？ | 4 | 6 | 7 | 9 | C')
  assert.equal(lines[headerIndex + 2], '2 | 下列属于输入设备的是（ ） | 键盘 | 显示器 | 鼠标 | 打印机 | A、 C')
  assert.ok(lines.indexOf('二、下一张表') > headerIndex + 2, '表格应位于正文原位置')
  assert.ok(lines.indexOf('题号 | 答案') > lines.indexOf('二、下一张表'), '第二张表应位于正文之后')
  assert.equal(lines[lines.length - 1], 'a+b', 'm:t 公式文本应保留')
})

test('DOCX: tables:false flattens cells to paragraphs without losing text', () => {
  const flat = extractDocxStructuredText(makeZip([{ name: 'word/document.xml', data: SYNTHETIC_DOCUMENT_XML }]), { tables: false })
  assert.ok(!flat.includes(' | '), '关闭表格后不应输出行列分隔')
  const expected = [
    '一、选择题',
    '段落\t制表',
    '换行 & 实体 <x> 中',
    '题号', '题干', '选项A', '选项B', '选项C', '选项D', '答案',
    '1', '下列哪个是质数？', '4', '6', '7', '9', 'C',
    '2', '下列属于输入设备的是（ ）', '键盘', '显示器', '鼠标', '打印机', 'A、 C',
    '二、下一张表',
    '题号', '答案', '1', 'C', '2', 'A、 C',
    'a+b',
  ].join('\n')
  assert.equal(flat, expected)
})

test('DOCX: nested table stays inside its parent cell without breaking outer rows', () => {
  const xml = `<w:document xmlns:w="w" xmlns:m="m"><w:body><w:tbl>
    <w:tr>
      <w:tc><w:p><w:r><w:t>外层A</w:t></w:r></w:p></w:tc>
      <w:tc>
        <w:p><w:r><w:t>外层B</w:t></w:r></w:p>
        <w:tbl>
          <w:tr><w:tc><w:p><w:r><w:t>内1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>内2</w:t></w:r></w:p></w:tc></w:tr>
          <w:tr><w:tc><w:p><w:r><w:t>内3</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>内4</w:t></w:r></w:p></w:tc></w:tr>
        </w:tbl>
        <w:p><w:r><w:t>外层B尾</w:t></w:r></w:p>
      </w:tc>
    </w:tr>
  </w:tbl></w:body></w:document>`
  const text = extractDocxStructuredXml(xml)
  assert.equal(text.split('\n').length, 1, '嵌套表格不应把外层表格撑成多行')
  assert.equal(text, '外层A | 外层B [内1 \\| 内2 ; 内3 \\| 内4] 外层B尾')
})

test('DOCX: mc:Fallback is skipped when mc:Choice exists (no duplicated text-box text)', () => {
  const xml = `<w:document xmlns:w="w" xmlns:mc="mc"><w:body><w:p>
    <w:r><w:t>前</w:t></w:r>
    <mc:AlternateContent>
      <mc:Choice Requires="wps"><w:drawing><w:t>ChoiceText</w:t></w:drawing></mc:Choice>
      <mc:Fallback><w:pict><w:t>FallbackText</w:t><w:p><w:r><w:t>FallbackParagraph</w:t></w:r></w:p></w:pict></mc:Fallback>
    </mc:AlternateContent>
    <w:r><w:t>后</w:t></w:r>
  </w:p></w:body></w:document>`
  // The nested fallback paragraph must be completely ignored, not emitted as a second line.
  const text = extractDocxStructuredXml(xml)
  assert.equal(text, '前ChoiceText后')
  assert.ok(!text.includes('Fallback'))
})

test('DOCX: real sample.docx paragraphs', () => {
  const text = extractDocxStructuredText(fs.readFileSync(path.join(fixtures, 'sample.docx')))
  assert.match(text, /# 代数/)
  assert.match(text, /2\+3=\?/)
  assert.match(text, /答案：C/)
  assert.match(text, /解析：7 只有 1 和它本身两个因数。/)
})

test('DOCX: real table fixture preserves all 7 columns and row order', { skip: !hasQuality('table-multiselect.docx') && '可选 import-quality 夹具缺失' }, () => {
  const text = extractDocxStructuredText(fs.readFileSync(qualityPath('table-multiselect.docx')))
  const lines = text.split('\n')
  const tableLines = lines.filter(line => line.split(' | ').length === 7)
  assert.equal(tableLines.length, 8, '表头 + 7 行题目')
  assert.deepEqual(tableLines[0].split(' | '), ['题号', '题干', '选项A', '选项B', '选项C', '选项D', '正确答案'])
  assert.equal(tableLines[1], '1 | （多选）下列属于输入设备的是（ ） | 键盘 | 显示器 | 鼠标 | 打印机 | A、C')
  assert.equal(tableLines[2], '2 | （多选）下列属于输出设备的有（ ） | 键盘 | 显示器 | 鼠标 | 打印机 | BD')
  assert.equal(tableLines[3].split(' | ')[6], 'A、 C', '同一单元格内的两个段落应用空格压缩')
  assert.ok(text.indexOf('题号 | 题干') < text.indexOf('二、普通段落题'))
  assert.ok(text.indexOf('二、普通段落题') < text.indexOf('参考答案：8.B 9.AC 10.对'))
})

/* -------------------------------------------------------------------------- */
/* 3. reconstructPdfPageText (pure)                                            */
/* -------------------------------------------------------------------------- */

test('PDF layout: two columns with shared baselines read left column fully before right column', () => {
  const items = [
    { str: '右栏第一行', x: 340, y: 720, width: 120, height: 12 },
    { str: '左栏第二行', x: 50, y: 700, width: 120, height: 12 },
    { str: '左栏第一行', x: 50, y: 720, width: 120, height: 12 },
    { str: '右栏第二行', x: 340, y: 700, width: 120, height: 12 },
  ]
  assert.equal(reconstructPdfPageText(items), '左栏第一行\n左栏第二行\n右栏第一行\n右栏第二行')
})

test('PDF layout: single column clusters by baseline, then sorts same baseline by x', () => {
  const items = [
    { str: 'world', x: 60, y: 700, width: 30, height: 12 },
    { str: 'Hello', x: 10, y: 700, width: 35, height: 12 },
    { str: 'top', x: 10, y: 730, width: 20, height: 12 },
    { str: 'bottom', x: 10, y: 660, width: 40, height: 12 },
  ]
  assert.equal(reconstructPdfPageText(items), 'top\nHello world\nbottom')
  // Slightly different baselines within tolerance still share a line; whitespace-only items are ignored.
  const jittered = [
    { str: 'A.', x: 10, y: 100, width: 12, height: 10 },
    { str: ' ', x: 22, y: 100, width: 3, height: 0 },
    { str: 'answer', x: 30, y: 100.8, width: 35, height: 10 },
    { str: 'second', x: 10, y: 80, width: 30, height: 10 },
  ]
  assert.equal(reconstructPdfPageText(jittered), 'A. answer\nsecond')
})

test('PDF layout: ambiguous or unbalanced layouts fall back to single-column order', () => {
  // Only one aligned row on each side: not enough evidence for two columns.
  const ambiguous = [
    { str: '试卷标题', x: 50, y: 740, width: 400, height: 12 },
    { str: '左一', x: 50, y: 700, width: 120, height: 12 },
    { str: '右一', x: 340, y: 700, width: 120, height: 12 },
    { str: '页脚', x: 50, y: 80, width: 400, height: 12 },
  ]
  assert.equal(reconstructPdfPageText(ambiguous), '试卷标题\n左一 右一\n页脚')

  // Two aligned rows but a very narrow sidebar: columns are unbalanced, so stay conservative.
  const sidebar = [
    { str: '左栏一', x: 50, y: 720, width: 40, height: 12 },
    { str: '右栏一', x: 340, y: 720, width: 200, height: 12 },
    { str: '左栏二', x: 50, y: 700, width: 40, height: 12 },
    { str: '右栏二', x: 340, y: 700, width: 200, height: 12 },
  ]
  assert.equal(reconstructPdfPageText(sidebar), '左栏一 右栏一\n左栏二 右栏二')
  assert.equal(reconstructPdfPageText([]), '')
})

/* -------------------------------------------------------------------------- */
/* 4. PDF extraction (real fixtures + synthetic empty PDF)                     */
/* -------------------------------------------------------------------------- */

test('PDF: sample.pdf yields page marker and readable single-column text', async () => {
  const buffer = fs.readFileSync(path.join(fixtures, 'sample.pdf'))
  const text = await extractPdfText(buffer)
  assert.ok(text.startsWith('第 1 页\n'))
  assert.match(text, /What is 2 \+ 3/)
  assert.match(text, /Answer: 5/)

  const result = await extractPdfPages(buffer)
  assert.equal(result.pageCount, 1)
  assert.equal(result.hasText, true)
  assert.equal(result.pages.length, 1)
  assert.equal(result.pages[0].pageNumber, 1)
  assert.equal(result.pages[0].hasText, true)
  assert.equal(result.pages[0].source, 'items')
  assert.equal(result.text, `第 1 页\n${result.pages[0].text}`)
})

test('PDF: empty pages keep 第 N 页 markers and expose hasText=false', async () => {
  const result = await extractPdfPages(blankPdf(2))
  assert.equal(result.pageCount, 2)
  assert.equal(result.hasText, false)
  assert.equal(result.text, '第 1 页\n\n第 2 页')
  assert.deepEqual(result.pages.map(page => page.hasText), [false, false])
  assert.deepEqual(result.pages.map(page => page.source), ['empty', 'empty'])
  assert.equal(await extractPdfText(blankPdf(1)), '第 1 页')
  assert.equal(await extractImportTextByFormat('pdf', blankPdf(2)), '第 1 页\n\n第 2 页')
})

test('PDF: real two-column fixture reads title → left column → right column → footer', { skip: !hasQuality('two-column.pdf') && '可选 import-quality 夹具缺失' }, async () => {
  const result = await extractPdfPages(fs.readFileSync(qualityPath('two-column.pdf')))
  assert.equal(result.hasText, true)
  assert.match(result.text, /^第 1 页\n/)
  const orderedMarkers = [
    'Two-column text PDF - synthetic fixture',
    'LEFT COLUMN',
    '1. Which device is an input device?',
    'A. Monitor B. Keyboard C. Printer D. Speaker',
    '2. Which device is an output device?',
    '3. True or false: a byte has 8 bits.',
    'RIGHT COLUMN',
    '4. Which one is a storage device?',
    '5. Which one is an input device?',
    '6. Which one is an output device?',
    'Correct answer: D',
    'Synthetic fixture generated for dsh-ds-learn import-quality tests.',
  ]
  let cursor = -1
  for (const marker of orderedMarkers) {
    const index = result.text.indexOf(marker)
    assert.ok(index > cursor, `阅读顺序错误：${marker} 应出现在上一标记之后（index=${index}, cursor=${cursor}）`)
    cursor = index
  }
  assert.ok(result.text.endsWith('Synthetic fixture generated for dsh-ds-learn import-quality tests.'))
})

/* -------------------------------------------------------------------------- */
/* 5. extractXlsxStructuredText                                                */
/* -------------------------------------------------------------------------- */

test('XLSX: sample.xlsx keeps sheet name, markdown table header and escaped pipes', async () => {
  const text = await extractXlsxStructuredText(fs.readFileSync(path.join(fixtures, 'sample.xlsx')))
  assert.equal(
    text,
    [
      '# 数学',
      '| 题目 | 选项 | 答案 | 解析 |',
      '| --- | --- | --- | --- |',
      '| 下列哪个是质数？ | 4\\|6\\|7\\|9 | C | 7 只有 1 和自身 |',
      '| 3+4=? |  | 7 | 加法 |',
    ].join('\n'),
  )
})

test('XLSX: multi-sheet fixture keeps every sheet and its rows', { skip: !hasQuality('question-bank.xlsx') && '可选 import-quality 夹具缺失' }, async () => {
  const text = await extractXlsxStructuredText(fs.readFileSync(qualityPath('question-bank.xlsx')))
  assert.equal((text.match(/^# /gm) ?? []).length, 2, '应输出两个 sheet 标题')
  assert.ok(text.startsWith('# 题目表\n| 题号 | 题型 | 题干 | 选项A | 选项B | 选项C | 选项D | 答案 |\n| --- | --- | --- | --- | --- | --- | --- | --- |'))
  assert.match(text, /\n\| 2 \| 多选题 \| 下列属于输出设备的有（ ） \| 显示器 \| 键盘 \| 打印机 \| 鼠标 \| AC \|/)
  assert.match(text, /\n\| 3 \| 多选题 \| 下列属于存储设备的有（ ） \| 显示器 \| 硬盘 \| 键盘 \| U盘 \| B、D \|/)
  assert.match(text, /\n\n# 答案区\n\| 题号 \| 答案 \|\n\| --- \| --- \|/)
  assert.match(text, /\n\| 2 \| AC \|\n\| 3 \| B、D \|/)
})

/* -------------------------------------------------------------------------- */
/* 6. Unified entry                                                           */
/* -------------------------------------------------------------------------- */

test('Unified entry: docx/pdf/xlsx formats and structured PDF pages', async () => {
  const docxBuffer = fs.readFileSync(path.join(fixtures, 'sample.docx'))
  const pdfBuffer = fs.readFileSync(path.join(fixtures, 'sample.pdf'))
  const xlsxBuffer = fs.readFileSync(path.join(fixtures, 'sample.xlsx'))

  const docx = await extractImportDocumentByFormat('docx', docxBuffer)
  assert.equal(docx.format, 'docx')
  assert.equal(docx.hasText, true)
  assert.match(docx.text, /# 代数/)
  assert.equal(await extractImportTextByFormat('docx', docxBuffer), docx.text)

  const pdf = await extractImportDocumentByFormat('pdf', pdfBuffer)
  assert.equal(pdf.format, 'pdf')
  assert.equal(pdf.hasText, true)
  assert.ok(Array.isArray(pdf.pages) && pdf.pages.length === 1)
  assert.match(pdf.text, /^第 1 页\n/)
  assert.equal(await extractImportTextByFormat('pdf', pdfBuffer), pdf.text)

  const xlsx = await extractImportDocumentByFormat('xlsx', xlsxBuffer)
  assert.equal(xlsx.format, 'xlsx')
  assert.equal(xlsx.hasText, true)
  assert.match(xlsx.text, /^# 数学\n\| 题目 \| 选项 \| 答案 \| 解析 \|/)
  assert.equal(await extractImportTextByFormat('xlsx', xlsxBuffer), xlsx.text)

  // Case-insensitive and optional leading dot are tolerated.
  assert.equal((await extractImportDocumentByFormat('.DOCX', docxBuffer)).format, 'docx')
  await assert.rejects(() => extractImportTextByFormat('txt', docxBuffer), /不支持的文档格式/)
})
