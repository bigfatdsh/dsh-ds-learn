import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'

// Fixture-only regression checks: pure Node built-ins, no Python and no src/ imports.
const fixtureDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'import-quality')
const MAX_FIXTURE_BYTES = 200 * 1024
const ZIP_FIXTURES = ['table-multiselect.docx', 'question-bank.xlsx', 'android-content.bin']
const CORE_FILES = [
  'table-multiselect.docx',
  'question-bank.xlsx',
  'questions-gbk.txt',
  'questions-utf16le.txt',
  'questions-utf8-bom.txt',
  'android-content.bin',
  'windows-answer-key.txt',
  'two-column.pdf',
]
const EXPECTED_TABLE_HEADER = ['题号', '题干', '选项A', '选项B', '选项C', '选项D', '正确答案']
const EXPECTED_TABLE_ROWS = [
  ['1', '（多选）下列属于输入设备的是（ ）', '键盘', '显示器', '鼠标', '打印机', 'A、C'],
  ['2', '（多选）下列属于输出设备的有（ ）', '键盘', '显示器', '鼠标', '打印机', 'BD'],
  ['3', '（多选）下列属于存储设备的有（ ）', '硬盘', '显示器', 'U盘', '键盘', 'A、\nC'],
  ['4', '（多选）下列属于输出设备的是（ ）', '显示器', '键盘', '鼠标', '摄像头', 'A'],
  ['5', '（判断）计算机内部采用二进制表示数据。', '正确', '错误', '—', '—', '对'],
  ['6', '（填空）一个字节（Byte）等于 ____ 个二进制位（bit）。', '—', '—', '—', '—', '8'],
  ['7', '（简答）请简述输入设备与输出设备的主要区别，并各举一例。', '—', '—', '—', '—',
    '输入设备负责把外部信息送入计算机，例如键盘；输出设备负责把计算机的处理结果呈现给使用者，例如显示器。'],
]

function fixture(name) {
  return fs.readFileSync(path.join(fixtureDir, name))
}

function decodeXml(value) {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (entity, body) => {
    if (body === 'amp') return '&'
    if (body === 'lt') return '<'
    if (body === 'gt') return '>'
    if (body === 'quot') return '"'
    if (body === 'apos') return "'"
    const code = body.startsWith('#x') ? Number.parseInt(body.slice(2), 16) : Number(body.slice(1))
    return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity
  })
}

/** Minimal ZIP reader for stored/deflated entries, so no unzip binary is required. */
function readZip(buffer) {
  assert.ok(buffer.length > 22, 'ZIP 文件过短')
  assert.equal(buffer.subarray(0, 4).toString('latin1'), 'PK\x03\x04', '应为 ZIP 本地文件头 PK\\x03\\x04')
  let eocd = -1
  const min = Math.max(0, buffer.length - 22 - 0xffff)
  for (let i = buffer.length - 22; i >= min; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50 && i + 22 + buffer.readUInt16LE(i + 20) === buffer.length) {
      eocd = i
      break
    }
  }
  assert.ok(eocd >= 0, '应包含 ZIP 中央目录结束记录')
  assert.equal(buffer.readUInt16LE(eocd + 4), 0, '不支持多卷 ZIP')
  assert.equal(buffer.readUInt16LE(eocd + 6), 0, '不支持多卷 ZIP')
  const count = buffer.readUInt16LE(eocd + 10)
  let offset = buffer.readUInt32LE(eocd + 16)
  const entries = new Map()
  for (let index = 0; index < count; index++) {
    assert.equal(buffer.readUInt32LE(offset), 0x02014b50, `第 ${index + 1} 个中央目录项魔数错误`)
    const flags = buffer.readUInt16LE(offset + 8)
    const method = buffer.readUInt16LE(offset + 10)
    const compressedSize = buffer.readUInt32LE(offset + 20)
    const uncompressedSize = buffer.readUInt32LE(offset + 24)
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const localOffset = buffer.readUInt32LE(offset + 42)
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString((flags & 0x0800) ? 'utf8' : 'latin1')
    assert.ok(!name.includes('\uFFFD'), `ZIP 条目名应按 UTF-8 正常解码：${name}`)
    offset += 46 + nameLength + extraLength + commentLength

    assert.equal(buffer.readUInt32LE(localOffset), 0x04034b50, `ZIP 本地文件头错误：${name}`)
    const dataStart = localOffset + 30
      + buffer.readUInt16LE(localOffset + 26)
      + buffer.readUInt16LE(localOffset + 28)
    const raw = buffer.subarray(dataStart, dataStart + compressedSize)
    let data
    if (method === 8) data = inflateRawSync(raw)
    else if (method === 0) data = Buffer.from(raw)
    else assert.fail(`不支持的 ZIP 压缩方式 ${method}：${name}`)
    assert.equal(data.length, uncompressedSize, `ZIP 解压长度不一致：${name}`)
    entries.set(name, data)
  }
  return entries
}

function docxParagraphTexts(xml) {
  return [...xml.matchAll(/<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g)].map(paragraph =>
    [...paragraph[1].matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)]
      .map(token => decodeXml(token[1]))
      .join(''))
}

function docxRows(xml) {
  return [...xml.matchAll(/<w:tr(?:\s[^>]*)?>([\s\S]*?)<\/w:tr>/g)].map(row =>
    [...row[1].matchAll(/<w:tc(?:\s[^>]*)?>([\s\S]*?)<\/w:tc>/g)].map(cell => {
      const paragraphs = [...cell[1].matchAll(/<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g)].map(paragraph =>
        [...paragraph[1].matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)]
          .map(token => decodeXml(token[1]))
          .join(''))
      return paragraphs.join('\n')
    }))
}

function tagAttr(tag, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|\\s)${escaped}="([^"]*)"`).exec(tag)
  return match ? decodeXml(match[1]) : undefined
}

function readSharedStrings(xml) {
  if (!xml) return []
  return [...xml.matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g)].map(item =>
    [...item[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)]
      .map(token => decodeXml(token[1]))
      .join(''))
}

function readSheetRows(xml, sharedStrings) {
  return [...xml.matchAll(/<row(?:\s[^>]*)?>([\s\S]*?)<\/row>/g)].map(row =>
    [...row[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)].map(cell => {
      const body = cell[2] ?? ''
      const type = tagAttr(cell[1], 't') ?? ''
      if (type === 'inlineStr') {
        return [...body.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map(token => decodeXml(token[1])).join('')
      }
      const value = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? ''
      if (type === 's') return sharedStrings[Number(value)] ?? ''
      return decodeXml(value)
    }))
}

function readXlsxSheets(entries) {
  const workbookXml = entries.get('xl/workbook.xml')?.toString('utf8')
  assert.ok(workbookXml, 'xlsx 应包含 xl/workbook.xml')
  const relsXml = entries.get('xl/_rels/workbook.xml.rels')?.toString('utf8') ?? ''
  const rels = new Map([...relsXml.matchAll(/<Relationship\b[^>]*>/g)]
    .map(match => [tagAttr(match[0], 'Id'), tagAttr(match[0], 'Target')]))
  const sharedStrings = readSharedStrings(entries.get('xl/sharedStrings.xml')?.toString('utf8'))
  return [...workbookXml.matchAll(/<sheet\b[^>]*>/g)].map(match => {
    const name = tagAttr(match[0], 'name')
    const target = rels.get(tagAttr(match[0], 'r:id'))
    assert.ok(target, `找不到 sheet 关系：${name}`)
    const entryName = target.startsWith('/') ? target.slice(1) : path.posix.normalize(`xl/${target}`)
    const xml = entries.get(entryName)?.toString('utf8')
    assert.ok(xml, `找不到 sheet 数据：${entryName}`)
    return { name, entryName, rows: readSheetRows(xml, sharedStrings) }
  })
}

test('夹具核心文件齐全、非空且全部小于 200KB', () => {
  for (const name of CORE_FILES) {
    const fullPath = path.join(fixtureDir, name)
    assert.ok(fs.existsSync(fullPath), `缺少夹具：${name}`)
    const stat = fs.statSync(fullPath)
    assert.ok(stat.isFile(), `不是普通文件：${name}`)
    assert.ok(stat.size > 0, `夹具为空：${name}`)
    assert.ok(stat.size < MAX_FIXTURE_BYTES, `${name} 过大：${stat.size} bytes`)
  }
  assert.ok(fs.existsSync(path.join(fixtureDir, 'README.md')), '应包含 README.md')
  assert.ok(fs.existsSync(path.join(fixtureDir, 'generate-fixtures.py')), '应包含生成脚本')
})

test('夹具文件名、路径和 ZIP 条目名均能按 UTF-8 正常展示', () => {
  const names = fs.readdirSync(fixtureDir, { encoding: 'utf8' })
  for (const name of names) {
    assert.ok(!name.includes('\uFFFD'), `文件名含替换字符：${name}`)
    assert.equal(Buffer.from(name, 'utf8').toString('utf8'), name, `文件名无法按 UTF-8 往返：${name}`)
    assert.ok(!name.startsWith('~$'), `不应提交 Office 临时文件：${name}`)
    const fullPath = path.join(fixtureDir, name)
    assert.ok(!fullPath.includes('\uFFFD'), `路径含替换字符：${fullPath}`)
  }
  for (const name of [...CORE_FILES, 'README.md', 'generate-fixtures.py']) {
    assert.ok(names.includes(name), `目录列表缺少：${name}`)
  }
  for (const name of ZIP_FIXTURES) {
    assert.ok(readZip(fixture(name)).has('[Content_Types].xml'), `${name} 应包含 [Content_Types].xml`)
  }
})

test('ZIP 容器夹具均以 PK 头开始且可解压条目', () => {
  const magic = 'PK\x03\x04'
  for (const name of ZIP_FIXTURES) {
    const buffer = fixture(name)
    assert.equal(buffer.subarray(0, 4).toString('latin1'), magic, `${name} 缺少 PK 头`)
    const entries = readZip(buffer)
    assert.ok(entries.size > 0, `${name} 应能解压出条目`)
  }
})

test('table-multiselect.docx：真实 Word 表格、多选/冲突/跨行答案、段落题与文末答案区', () => {
  const entries = readZip(fixture('table-multiselect.docx'))
  assert.ok(entries.has('[Content_Types].xml'), '缺少 [Content_Types].xml')
  const documentXml = entries.get('word/document.xml')?.toString('utf8')
  assert.ok(documentXml, '缺少 word/document.xml')
  assert.ok(!documentXml.includes('\uFFFD'), 'document.xml 应按 UTF-8 正常解码')
  assert.match(documentXml, /<w:tbl>/, '表格题必须保留真实 <w:tbl>，不能拍扁成段落')
  assert.equal((documentXml.match(/<w:tbl>/g) ?? []).length, 1, '应保留 1 个题目表格')
  assert.ok((documentXml.match(/<w:tr(?:\s[^>]*)?>/g) ?? []).length >= 8, '表格应为表头 + 至少 7 道题')

  const rows = docxRows(documentXml)
  assert.equal(rows.length, 8, '表格应为表头 + 7 道表格题')
  assert.ok(rows.every(cells => cells.length === 7), '每道表格题应保留 7 列')
  assert.deepEqual(rows[0], EXPECTED_TABLE_HEADER)
  for (let index = 0; index < EXPECTED_TABLE_ROWS.length; index++) {
    assert.deepEqual(rows[index + 1], EXPECTED_TABLE_ROWS[index], `表格第 ${index + 1} 题结构不符`)
  }
  assert.equal(rows[3][6], 'A、\nC', '第 3 题答案单元格应由两个段落组成（A、 + C）')

  const dataRows = rows.slice(1)
  const multiRows = dataRows.filter(cells => cells[1].startsWith('（多选）'))
  assert.equal(multiRows.length, 4, '表格应有 4 道标注（多选）的题')
  const multiAnswers = multiRows.map(cells => cells[6])
  assert.ok(multiAnswers.includes('A、C'), '应含答案 A、C')
  assert.ok(multiAnswers.includes('BD'), '应含答案 BD')
  assert.ok(multiAnswers.includes('A、\nC'), '应含跨行答案 A、 + C')
  const conflicts = multiRows.filter(cells => /^[A-Z]\s*$/.test(cells[6]))
  assert.equal(conflicts.length, 1, '应保留 1 道（多选）但只有单字母答案的故意冲突题')
  assert.equal(conflicts[0][0], '4')
  assert.equal(conflicts[0][6], 'A')
  for (const marker of ['（判断）', '（填空）', '（简答）']) {
    assert.ok(dataRows.filter(cells => cells[1].startsWith(marker)).length >= 1, `缺少${marker}题`)
  }

  const paragraphTexts = docxParagraphTexts(documentXml)
  const plainText = paragraphTexts.join('\n')
  assert.ok(plainText.includes('8.（单选）下列属于输入设备的是（ ）'), '缺少普通段落单选题 8')
  assert.ok(plainText.includes('9.（多选）下列属于输出设备的有（ ）'), '缺少普通段落多选题 9')
  assert.ok(plainText.includes('10.（判断）在计算机中，1 KB 通常等于 1024 字节。'), '缺少普通段落判断题 10')
  assert.ok(plainText.includes('A. 显示器\nB. 扫描仪\nC. 打印机\nD. 音箱'), '第 8 题选项应为普通段落')
  assert.equal(paragraphTexts.at(-1), '参考答案：8.B 9.AC 10.对', '文末应保留集中答案区')
  assert.equal((plainText.match(/（多选）/g) ?? []).length, 5, '全文应有 5 道（多选）标注（表格 4 + 段落 1）')
})

test('android-content.bin 与 table-multiselect.docx 字节完全一致', () => {
  const docx = fixture('table-multiselect.docx')
  const bin = fixture('android-content.bin')
  assert.equal(path.extname('android-content.bin'), '.bin')
  assert.equal(path.basename(path.join(fixtureDir, 'android-content.bin')), 'android-content.bin')
  assert.ok(bin.equals(docx), 'android-content.bin 应是 table-multiselect.docx 的逐字节副本')
  const entries = readZip(bin)
  const documentXml = entries.get('word/document.xml')?.toString('utf8') ?? ''
  assert.ok(documentXml.includes('<w:tbl>'), '即使扩展名为 .bin，内容仍是含表格的 docx')
})

test('question-bank.xlsx：题目表与答案区两个 sheet，多选答案含 AC 与 B、D', () => {
  const entries = readZip(fixture('question-bank.xlsx'))
  assert.ok(entries.has('[Content_Types].xml'), '缺少 [Content_Types].xml')
  assert.ok(entries.has('xl/_rels/workbook.xml.rels'), '应包含 workbook 关系表')
  assert.ok(entries.has('xl/worksheets/sheet1.xml') && entries.has('xl/worksheets/sheet2.xml'), '应包含两个 worksheet XML')
  const workbookXml = entries.get('xl/workbook.xml')?.toString('utf8') ?? ''
  assert.ok(!workbookXml.includes('\uFFFD'), 'workbook.xml 应按 UTF-8 正常解码')
  assert.match(workbookXml, /<sheet\b/, 'workbook.xml 应包含 sheet 定义')
  const sharedStringsXml = entries.get('xl/sharedStrings.xml')?.toString('utf8')
  if (sharedStringsXml) assert.ok(!sharedStringsXml.includes('\uFFFD'), 'sharedStrings.xml 应按 UTF-8 正常解码')
  const sheets = readXlsxSheets(entries)
  assert.deepEqual(sheets.map(sheet => sheet.name), ['题目表', '答案区'])
  assert.ok(sheets.every(sheet => /^xl\/worksheets\/sheet\d+\.xml$/.test(sheet.entryName)), '两个 sheet 都应指向 worksheet XML')
  assert.ok(sheets.every(sheet => sheet.rows.length >= 2), '两个 sheet 都应包含表头和数据行')

  const [questions, answers] = sheets
  assert.deepEqual(questions.rows[0], ['题号', '题型', '题干', '选项A', '选项B', '选项C', '选项D', '答案'])
  const data = questions.rows.slice(1)
  assert.ok(data.length >= 5, '题目表至少 5 道题')
  assert.ok(data.every(row => row.length === 8 && row.every(cell => cell.trim() !== '')), '题目表每行应为 8 个非空单元格')
  assert.ok(data.some(row => row[1] === '多选题' && row[7] === 'AC'), '应含多选题答案 AC')
  assert.ok(data.some(row => row[1] === '多选题' && row[7] === 'B、D'), '应含多选题答案 B、D')
  assert.deepEqual(data.find(row => row[7] === 'AC'),
    ['2', '多选题', '下列属于输出设备的有（ ）', '显示器', '键盘', '打印机', '鼠标', 'AC'])
  assert.deepEqual(data.find(row => row[7] === 'B、D'),
    ['3', '多选题', '下列属于存储设备的有（ ）', '显示器', '硬盘', '键盘', 'U盘', 'B、D'])

  assert.deepEqual(answers.rows[0], ['题号', '答案'])
  const answerMap = new Map(answers.rows.slice(1).map(row => [row[0], row[1]]))
  assert.equal(answerMap.size, data.length, '答案区题号数量应与题目表一致')
  for (const row of data) assert.equal(answerMap.get(row[0]), row[7], `题号 ${row[0]} 的答案区与题目表应一致`)
  assert.ok(answers.rows.some(row => row[1] === 'B、D'), '答案区也应保留 B、D')
})

test('questions-gbk.txt 以 GB18030 解码为中文题（至少 3 题，含多选题/正确答案）', () => {
  const buffer = fixture('questions-gbk.txt')
  assert.throws(() => new TextDecoder('utf-8', { fatal: true }).decode(buffer), 'GB18030 中文夹具不应是合法 UTF-8')
  const text = new TextDecoder('gb18030').decode(buffer)
  assert.ok(!text.includes('\uFFFD'), 'GB18030 解码不应出现替换字符')
  assert.ok(text.includes('导入质量回归题（GB18030 合成夹具）'))
  assert.ok(text.includes('多选题'))
  assert.ok(text.includes('正确答案'))
  assert.ok(text.includes('A、C'))
  assert.ok(text.includes('下列属于输入设备的是'))
  assert.ok((text.match(/^\d+\.\s/gm) ?? []).length >= 3, 'GBK 文本至少 3 道编号题')
})

test('questions-utf16le.txt 带 FF FE BOM，按 UTF-16LE 解码为中文题', () => {
  const buffer = fixture('questions-utf16le.txt')
  assert.equal(buffer[0], 0xff)
  assert.equal(buffer[1], 0xfe)
  assert.equal(buffer.length % 2, 0, 'UTF-16LE 字节数应为偶数')
  const decoded = new TextDecoder('utf-16le').decode(buffer)
  assert.ok(!decoded.includes('\uFFFD'), 'UTF-16LE 解码不应出现替换字符')
  const text = decoded.replace(/^\uFEFF/, '')
  assert.ok(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]).equals(buffer), 'BOM + UTF-16LE 应可无损往返')
  assert.ok(text.includes('UTF-16LE 编码题（BOM 合成夹具）'))
  assert.ok(text.includes('多选题'))
  assert.ok(text.includes('正确答案'))
  assert.ok(text.includes('下列属于输出设备的是'))
  assert.ok((text.match(/^\d+\.\s/gm) ?? []).length >= 3, 'UTF-16LE 文本至少 3 道编号题')
})

test('questions-utf8-bom.txt 带 EF BB BF BOM，UTF-8 解码为中文题', () => {
  const buffer = fixture('questions-utf8-bom.txt')
  assert.deepEqual([...buffer.subarray(0, 3)], [0xef, 0xbb, 0xbf])
  const decoded = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  assert.ok(!decoded.includes('\uFFFD'), 'UTF-8 解码不应出现替换字符')
  const text = decoded.replace(/^\uFEFF/, '')
  assert.ok(text.includes('UTF-8 BOM 编码题（合成夹具）'))
  assert.ok(text.includes('多选题'))
  assert.ok(text.includes('正确答案：ABD'))
  assert.ok(text.includes('填空题'))
  assert.ok((text.match(/^\d+\.\s/gm) ?? []).length >= 3, 'UTF-8 BOM 文本至少 3 道编号题')
})

test('windows-answer-key.txt 使用 CRLF 换行且无孤立 CR/LF', () => {
  const buffer = fixture('windows-answer-key.txt')
  const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  assert.ok(text.includes('\r\n'), '应使用 CRLF 换行')
  assert.ok(!/(?<!\r)\n/.test(text), '不应存在孤立 LF')
  assert.ok(!/\r(?!\n)/.test(text), '不应存在孤立 CR')
  assert.ok(text.endsWith('\r\n'), '最后一行也应以 CRLF 结尾')
  assert.ok(text.includes('参考答案（Windows CRLF 合成夹具）'))
  assert.ok(text.includes('1.A、C'))
  assert.ok(text.includes('10.对'))
  assert.ok((text.match(/\r\n/g) ?? []).length >= 10, '应包含至少 10 行 CRLF 内容')
})

test('two-column.pdf 为可提取的文字型两栏 PDF（左右栏独立文字坐标）', () => {
  const buffer = fixture('two-column.pdf')
  assert.equal(buffer.subarray(0, 5).toString('latin1'), '%PDF-')
  const latin = buffer.toString('latin1')
  assert.ok(latin.includes('/MediaBox [0 0 612 792]'), '应为 Letter 单页 PDF')
  assert.ok(latin.includes('%%EOF'), 'PDF 应完整结束')
  assert.ok(!latin.includes('/Subtype /Image'), '应为文字型 PDF，不使用整页图片')
  const blocks = [...latin.matchAll(/BT \/F(\d) (\d+) Tf (\d+) (\d+) Td \(([^()]*)\) Tj ET/g)].map(match => ({
    font: match[1], size: Number(match[2]), x: Number(match[3]), y: Number(match[4]), text: match[5],
  }))
  const left = blocks.filter(block => block.x === 50)
  const right = blocks.filter(block => block.x === 330)
  assert.ok(left.length >= 3, '左栏文字块不足')
  assert.ok(right.length >= 3, '右栏文字块不足')
  assert.ok(left.some(block => block.text === 'LEFT COLUMN'), '左栏缺少标识文字')
  assert.ok(right.some(block => block.text === 'RIGHT COLUMN'), '右栏缺少标识文字')
  assert.ok(left.some(block => block.text.includes('1. Which device is an input device?')))
  assert.ok(right.some(block => block.text.includes('4. Which one is a storage device?')))
  const aligned = left.filter(l => right.some(r => r.y === l.y && r.font === l.font && r.size === l.size))
  assert.ok(aligned.length >= 3, '左右栏应包含同起点高度的独立文字块')
})

test('现有 test/fixtures/sample.pdf 仍作为单栏文本 PDF 对照存在', () => {
  const samplePath = path.resolve(fixtureDir, '..', 'sample.pdf')
  assert.ok(fs.existsSync(samplePath), '应保留现有 sample.pdf，无需复制进本目录')
  const buffer = fs.readFileSync(samplePath)
  assert.ok(buffer.length > 0, 'sample.pdf 不应为空')
  assert.equal(buffer.subarray(0, 5).toString('latin1'), '%PDF-')
})
