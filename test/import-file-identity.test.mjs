import test from 'node:test'
import assert from 'node:assert/strict'
import {
  sniffImportIdentity,
  normalizeUploadMime,
  canonicalExtensionForFormat,
} from '../src/shared/import-file-identity.ts'

const CATEGORY = {
  pdf: 'pdf',
  docx: 'office',
  xlsx: 'office',
  csv: 'text',
  tsv: 'text',
  markdown: 'text',
  txt: 'text',
  json: 'text',
  html: 'text',
  png: 'image',
  jpeg: 'image',
  webp: 'image',
  gif: 'image',
  bmp: 'image',
  tiff: 'image',
  heic: 'image',
  unknown: 'other',
}
const CANONICAL = {
  pdf: 'pdf',
  docx: 'docx',
  xlsx: 'xlsx',
  csv: 'csv',
  tsv: 'tsv',
  markdown: 'md',
  txt: 'txt',
  json: 'json',
  html: 'html',
  png: 'png',
  jpeg: 'jpg',
  webp: 'webp',
  gif: 'gif',
  bmp: 'bmp',
  tiff: 'tif',
  heic: 'heic',
  unknown: '',
}

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

function assertAccepted(result, format, expected = {}) {
  assert.equal(result.format, format)
  assert.equal(result.accept, true)
  assert.equal(result.category, CATEGORY[format])
  assert.equal(result.extension, CANONICAL[format])
  assert.equal(typeof result.reason, 'string')
  assert.ok(result.reason.length > 0, 'reason should not be empty')
  if (expected.confidence) assert.equal(result.confidence, expected.confidence)
  if (expected.source) assert.equal(result.source, expected.source)
  if (expected.reasonPattern) assert.match(result.reason, expected.reasonPattern)
}

function assertRejected(result, reasonPattern) {
  assert.equal(result.format, 'unknown')
  assert.equal(result.accept, false)
  assert.equal(result.category, 'other')
  assert.equal(result.extension, '')
  assert.equal(typeof result.reason, 'string')
  assert.ok(result.reason.length > 0, 'reason should not be empty')
  if (reasonPattern) assert.match(result.reason, reasonPattern)
}

function ascii(text) {
  return Buffer.from(text, 'ascii')
}

function u32be(value) {
  const buffer = Buffer.alloc(4)
  buffer.writeUInt32BE(value, 0)
  return buffer
}

function pad(bytes, length = 32) {
  return Buffer.concat([Buffer.from(bytes), Buffer.alloc(length)])
}

function zipHead(...entries) {
  return Buffer.concat([
    Buffer.from([0x50, 0x4b, 0x03, 0x04]),
    ascii(entries.join('\u0000')),
    Buffer.from([0, 0, 0, 0]),
  ])
}

function ftypHead(major, ...compatible) {
  const boxSize = 16 + compatible.length * 4
  const buffer = Buffer.alloc(boxSize)
  buffer.writeUInt32BE(boxSize, 0)
  buffer.write('ftyp', 4, 'ascii')
  buffer.write(major, 8, 'ascii')
  buffer.writeUInt32BE(0, 12)
  compatible.forEach((brand, index) => buffer.write(brand, 16 + index * 4, 'ascii'))
  return buffer
}

const PDF_HEAD = Buffer.concat([ascii('%PDF-1.7\n'), Buffer.from([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a])])
const PK_ONLY = Uint8Array.from([0x50, 0x4b, 0x03, 0x04])
const DOCX_HEAD = zipHead('[Content_Types].xml', '_rels/.rels', 'word/document.xml')
const XLSX_HEAD = zipHead('[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml')
const PLAIN_ZIP_HEAD = zipHead('readme.txt', 'photos/holiday.jpg')
const PNG_HEAD = pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const JPEG_HEAD = pad([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const GIF89_HEAD = ascii('GIF89a\x01\x00\x01\x00\x00\x00\x00;')
const GIF87_HEAD = ascii('GIF87a\x01\x00\x01\x00\x00\x00\x00;')
const WEBP_HEAD = Buffer.concat([ascii('RIFF'), Buffer.from([0x24, 0x00, 0x00, 0x00]), ascii('WEBPVP8 '), Buffer.alloc(8)])
const BMP_HEAD = (() => {
  const buffer = Buffer.alloc(54)
  buffer.write('BM', 0, 'ascii')
  buffer.writeUInt32LE(54, 2)
  buffer.writeUInt32LE(40, 14)
  return buffer
})()
const TIFF_LE_HEAD = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
const TIFF_BE_HEAD = Buffer.from([0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00])
const HEIC_HEAD = ftypHead('heic', 'mif1', 'heic')
const HEIC_COMPAT_HEAD = ftypHead('mif1', 'heic')
const AVIF_HEAD = ftypHead('avif', 'mif1', 'avif')
const GBK_TEXT_HEAD = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xcb, 0xb5, 0xc3, 0xf7]) // “中文说明”的 GBK 编码
const CSV_TEXT_HEAD = Buffer.from('学号,姓名,成绩\n1,张三,95\n2,李四,88\n', 'utf8')
const TSV_TEXT_HEAD = Buffer.from('学号\t姓名\t成绩\n1\t张三\t95\n', 'utf8')
const MARKDOWN_TEXT_HEAD = Buffer.from('# 标题\n\n- 条目一\n- 条目二\n', 'utf8')
const JSON_TEXT_HEAD = Buffer.from('{"title":"学习笔记","items":[1,2,3]}', 'utf8')
const HTML_TEXT_HEAD = Buffer.from('<!DOCTYPE html>\n<html lang="zh-CN"><body>你好</body></html>', 'utf8')
const UTF16LE_TEXT_HEAD = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('题目,答案\n1,A\n', 'utf16le')])
const UTF16BE_TEXT_HEAD = (() => {
  const littleEndian = Buffer.from('题目,答案\n1,A\n', 'utf16le')
  const bigEndian = Buffer.alloc(littleEndian.length)
  for (let i = 0; i < littleEndian.length; i += 2) {
    bigEndian[i] = littleEndian[i + 1]
    bigEndian[i + 1] = littleEndian[i]
  }
  return Buffer.concat([Buffer.from([0xfe, 0xff]), bigEndian])
})()

test('normalizeUploadMime 去参数、去空白并转小写', () => {
  assert.equal(normalizeUploadMime(), '')
  assert.equal(normalizeUploadMime(null), '')
  assert.equal(normalizeUploadMime(undefined), '')
  assert.equal(normalizeUploadMime(''), '')
  assert.equal(normalizeUploadMime('; charset=utf-8'), '')
  assert.equal(normalizeUploadMime(' Application/PDF ; charset=binary '), 'application/pdf')
  assert.equal(normalizeUploadMime('TEXT/CSV;charset=UTF-8'), 'text/csv')
  assert.equal(normalizeUploadMime('application/vnd.openxmlformats-officedocument.wordprocessingml.document; name="a;b"'), DOCX_MIME)
})

test('canonicalExtensionForFormat 返回规范扩展名（jpg/tif/md 等）', () => {
  assert.equal(canonicalExtensionForFormat('jpeg'), 'jpg')
  assert.equal(canonicalExtensionForFormat('tiff'), 'tif')
  assert.equal(canonicalExtensionForFormat('markdown'), 'md')
  assert.equal(canonicalExtensionForFormat('heic'), 'heic')
  assert.equal(canonicalExtensionForFormat('docx'), 'docx')
  assert.equal(canonicalExtensionForFormat('unknown'), '')
  for (const [format, extension] of Object.entries(CANONICAL)) {
    assert.equal(canonicalExtensionForFormat(format), extension)
  }
})

test('文件头优先：伪扩展名 .txt 与 octet-stream 仍识别为 PDF', () => {
  const fakeText = sniffImportIdentity({ name: '课堂笔记.txt', mime: 'application/octet-stream', head: PDF_HEAD })
  assertAccepted(fakeText, 'pdf', { confidence: 'high', source: 'magic', reasonPattern: /PDF/ })
  const fakeBin = sniffImportIdentity({ name: '下载.bin', mime: 'application/octet-stream', head: PDF_HEAD })
  assertAccepted(fakeBin, 'pdf', { confidence: 'high', source: 'magic' })
  const namedPdf = sniffImportIdentity({ name: 'report.pdf', mime: 'image/png', head: PDF_HEAD })
  assertAccepted(namedPdf, 'pdf', { confidence: 'high', source: 'magic' })
})

test('Android content:// 无扩展名：PDF 文件头或 application/pdf MIME 均可识别', () => {
  const uri = 'content://com.android.providers.downloads.documents/document/msf%3A1000000123'
  assertAccepted(
    sniffImportIdentity({ name: uri, mime: 'application/octet-stream', head: PDF_HEAD }),
    'pdf',
    { confidence: 'high', source: 'magic' },
  )
  assertAccepted(
    sniffImportIdentity({ name: uri, mime: 'application/pdf' }),
    'pdf',
    { confidence: 'medium', source: 'mime' },
  )
  assertRejected(sniffImportIdentity({ name: uri, mime: 'application/octet-stream' }), /占位|无法判定/)
})

test('Android .bin + application/octet-stream + DOCX/XLSX 文件头', () => {
  assertAccepted(
    sniffImportIdentity({ name: 'content://com.example.provider/document/88.bin', mime: 'application/octet-stream', head: DOCX_HEAD }),
    'docx',
    { confidence: 'high', source: 'zip-structure', reasonPattern: /word\/document\.xml/ },
  )
  assertAccepted(
    sniffImportIdentity({ name: '作业.bin', mime: 'application/octet-stream', head: XLSX_HEAD }),
    'xlsx',
    { confidence: 'high', source: 'zip-structure', reasonPattern: /xl\/workbook\.xml/ },
  )
  assertAccepted(
    sniffImportIdentity({ name: 'content://com.example.provider/document/42', mime: 'application/octet-stream', head: XLSX_HEAD }),
    'xlsx',
    { confidence: 'high', source: 'zip-structure' },
  )
})

test('仅 PK 的截断 DOCX/XLSX：无 Office 线索拒绝，有 .docx/.xlsx/WPS MIME 才按 Office 中置信接受', () => {
  const noHint = sniffImportIdentity({ name: '下载.bin', mime: 'application/octet-stream', head: PK_ONLY })
  assertRejected(noHint, /ZIP|OOXML/)
  assert.equal(noHint.confidence, 'medium')
  assert.equal(noHint.source, 'zip-structure')

  assertAccepted(
    sniffImportIdentity({ name: 'word', mime: 'application/wps-office.docx', head: PK_ONLY }),
    'docx',
    { confidence: 'medium', source: 'mime' },
  )
  assertAccepted(
    sniffImportIdentity({ name: 'report.docx', mime: 'application/octet-stream', head: PK_ONLY }),
    'docx',
    { confidence: 'medium', source: 'extension' },
  )
  assertAccepted(
    sniffImportIdentity({ name: '表格.xlsx', mime: 'application/zip', head: PK_ONLY }),
    'xlsx',
    { confidence: 'medium', source: 'extension' },
  )
})

test('WPS MIME 别名识别 DOCX/XLSX，且不把 WPS 旧格式当作 DOCX', () => {
  assertAccepted(
    sniffImportIdentity({ name: '汇报材料', mime: 'application/wps-office.docx' }),
    'docx',
    { confidence: 'medium', source: 'mime' },
  )
  assertAccepted(
    sniffImportIdentity({ name: 'content://com.example.provider/document/42', mime: 'application/wps-office.xlsx; charset=binary' }),
    'xlsx',
    { confidence: 'medium', source: 'mime' },
  )
  assertAccepted(
    sniffImportIdentity({ name: '材料.bin', mime: 'application/vnd.wps-office.docx' }),
    'docx',
    { confidence: 'medium', source: 'mime' },
  )
  assertAccepted(
    sniffImportIdentity({ name: '表格.tmp', mime: 'Application/VND.WPS-OFFICE.XLSX' }),
    'xlsx',
    { confidence: 'medium', source: 'mime' },
  )
  assertRejected(
    sniffImportIdentity({ name: '旧稿', mime: 'application/wps-office.doc' }),
    /旧版 Word|\.doc/,
  )
  assertRejected(
    sniffImportIdentity({ name: '旧稿.doc', mime: 'application/wps-office.doc' }),
    /旧版 Word|\.doc/,
  )
  // WPS MIME 与真正的 OOXML 结构同时出现时，文件头优先
  assertAccepted(
    sniffImportIdentity({ name: '材料.xlsx', mime: 'application/wps-office.xlsx', head: DOCX_HEAD }),
    'docx',
    { confidence: 'high', source: 'zip-structure' },
  )
})

test('Windows 中文路径与大小写扩展名', () => {
  assertAccepted(
    sniffImportIdentity({ name: 'C:\\Users\\张三\\Desktop\\期末 复习\\试卷.DOCX' }),
    'docx',
    { confidence: 'medium', source: 'extension' },
  )
  assertAccepted(
    sniffImportIdentity({ name: 'D:\\资料\\成绩表.XLSX', mime: 'application/octet-stream' }),
    'xlsx',
    { confidence: 'medium', source: 'extension' },
  )
  assertAccepted(
    sniffImportIdentity({ name: 'E:\\扫描件\\照片.JPEG' }),
    'jpeg',
    { confidence: 'medium', source: 'extension' },
  )
  assertAccepted(
    sniffImportIdentity({ name: 'D:\\资料\\提交材料.PDF' }),
    'pdf',
    { confidence: 'medium', source: 'extension' },
  )
})

test('application/msword 只在扩展名 .docx 或 DOCX 文件头时按 DOCX，不把 .doc 当 DOCX', () => {
  assertAccepted(
    sniffImportIdentity({ name: '合同.DOCX', mime: 'application/msword' }),
    'docx',
    { confidence: 'medium', source: 'extension' },
  )
  assertAccepted(
    sniffImportIdentity({ name: '合同', mime: 'application/msword', head: DOCX_HEAD }),
    'docx',
    { confidence: 'high', source: 'zip-structure' },
  )
  // 仅凭 application/msword 不能推断 DOCX
  assertRejected(sniffImportIdentity({ name: '合同', mime: 'application/msword' }), /msword|旧版 Word|\.doc/)
  assertRejected(sniffImportIdentity({ name: '合同.doc', mime: 'application/msword' }), /\.doc|旧版 Word/)
  // 扩展名 .doc 明确指向旧版 Word，无文件头 / 仅 PK 时都不能当作 DOCX
  assertRejected(sniffImportIdentity({ name: '合同.doc', mime: DOCX_MIME }), /\.doc|旧版 Word/)
  assertRejected(sniffImportIdentity({ name: '合同.doc', mime: 'application/msword', head: PK_ONLY }), /\.doc|旧版 Word/)
  // 真实 DOCX 文件头优先于 .doc 扩展名
  assertAccepted(
    sniffImportIdentity({ name: '合同.doc', mime: 'application/msword', head: DOCX_HEAD }),
    'docx',
    { confidence: 'high', source: 'zip-structure' },
  )
})

test('普通 ZIP 不误判为 DOCX/XLSX，也不会被接受为其它格式', () => {
  const zipNamed = sniffImportIdentity({ name: '资料.zip', mime: 'application/zip', head: PLAIN_ZIP_HEAD })
  assertRejected(zipNamed, /ZIP|压缩包/)
  assert.equal(zipNamed.confidence, 'high')
  assertRejected(
    sniffImportIdentity({ name: '备份', mime: 'application/zip', head: PLAIN_ZIP_HEAD }),
    /ZIP/,
  )
  assertRejected(
    sniffImportIdentity({ name: 'arch.bin', mime: 'application/octet-stream', head: PLAIN_ZIP_HEAD }),
    /ZIP/,
  )
  assertRejected(
    sniffImportIdentity({ name: 'archive.zip', mime: 'application/zip' }),
    /ZIP/,
  )
  assertRejected(
    sniffImportIdentity({ name: 'blob', mime: 'application/zip' }),
    /ZIP/,
  )
})

test('ZIP 内的 OOXML 结构优先于扩展名与 MIME', () => {
  assertAccepted(
    sniffImportIdentity({ name: '其实是表格.xlsx', mime: XLSX_MIME, head: DOCX_HEAD }),
    'docx',
    { confidence: 'high', source: 'zip-structure' },
  )
  assertAccepted(
    sniffImportIdentity({ name: '伪装.txt', mime: 'text/plain', head: XLSX_HEAD }),
    'xlsx',
    { confidence: 'high', source: 'zip-structure' },
  )
  assertAccepted(
    sniffImportIdentity({ name: '资料.zip', mime: 'application/zip', head: DOCX_HEAD }),
    'docx',
    { confidence: 'high', source: 'zip-structure' },
  )
})

test('ZIP 内的不支持 Office 结构（PPTX、宏文档、XLSB）明确拒绝', () => {
  assertRejected(
    sniffImportIdentity({ name: 'slides.pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', head: zipHead('[Content_Types].xml', 'ppt/presentation.xml') }),
    /演示文稿|PPTX/,
  )
  assertRejected(
    sniffImportIdentity({ name: '报告.docx', mime: DOCX_MIME, head: zipHead('[Content_Types].xml', 'word/document.xml', 'word/vbaProject.bin') }),
    /宏|vbaProject/,
  )
  assertRejected(
    sniffImportIdentity({ name: '工作簿.xlsx', mime: XLSX_MIME, head: zipHead('[Content_Types].xml', 'xl/workbook.xml', 'xl/vbaProject.bin') }),
    /宏|vbaProject/,
  )
  assertRejected(
    sniffImportIdentity({ name: '工作簿.xlsx', mime: XLSX_MIME, head: zipHead('[Content_Types].xml', 'xl/workbook.bin') }),
    /xlsb|二进制/i,
  )
})

test('图片文件头签名：PNG/JPEG/WebP/GIF/BMP/TIFF/HEIC', () => {
  const cases = [
    ['png', PNG_HEAD],
    ['jpeg', JPEG_HEAD],
    ['webp', WEBP_HEAD],
    ['gif', GIF87_HEAD],
    ['gif', GIF89_HEAD],
    ['bmp', BMP_HEAD],
    ['tiff', TIFF_LE_HEAD],
    ['tiff', TIFF_BE_HEAD],
    ['heic', HEIC_HEAD],
  ]
  for (const [format, head] of cases) {
    const result = sniffImportIdentity({ name: 'content://com.example.provider/document/7', mime: 'application/octet-stream', head })
    assertAccepted(result, format, { confidence: 'high', source: 'magic' })
  }
})

test('图片文件头优先于图片扩展名（伪扩展名不误导）', () => {
  assertAccepted(
    sniffImportIdentity({ name: 'fake.jpg', mime: 'image/jpeg', head: PNG_HEAD }),
    'png',
    { confidence: 'high', source: 'magic' },
  )
  assertAccepted(
    sniffImportIdentity({ name: 'fake.png', mime: 'image/png', head: JPEG_HEAD }),
    'jpeg',
    { confidence: 'high', source: 'magic' },
  )
  // 不支持的 OLE2 / 压缩归档文件头也不会被扩展名带偏
  const ole = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(20)])
  assertRejected(sniffImportIdentity({ name: '其实是图片.png', mime: 'image/png', head: ole }), /OLE2|旧版 Office/)
  const gzip = Buffer.concat([Buffer.from([0x1f, 0x8b, 0x08, 0x00]), Buffer.alloc(20)])
  assertRejected(sniffImportIdentity({ name: '其实是文档.pdf', mime: 'application/pdf', head: gzip }), /GZIP|压缩/)
})

test('HEIC / HEIF 别名与 AVIF 拒绝', () => {
  assertAccepted(sniffImportIdentity({ name: 'photo.heif' }), 'heic', { confidence: 'medium', source: 'extension' })
  assertAccepted(sniffImportIdentity({ name: 'blob', mime: 'image/heif' }), 'heic', { confidence: 'medium', source: 'mime' })
  assertAccepted(sniffImportIdentity({ name: 'blob', mime: 'image/heic' }), 'heic', { confidence: 'medium', source: 'mime' })
  assertAccepted(sniffImportIdentity({ head: HEIC_COMPAT_HEAD }), 'heic', { confidence: 'high', source: 'magic' })
  const avifByMagic = sniffImportIdentity({ name: 'photo.heic', mime: 'image/heic', head: AVIF_HEAD })
  assertRejected(avifByMagic, /AVIF/)
  assertRejected(sniffImportIdentity({ name: 'photo.avif' }), /avif/i)
  assertRejected(sniffImportIdentity({ name: 'blob', mime: 'image/avif' }), /AVIF/)
})

test('不支持的文本类文件（SVG/RTF/XML）不会当纯文本接受', () => {
  const svgText = ascii('<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>')
  assertRejected(
    sniffImportIdentity({ name: 'icon.svg', mime: 'image/svg+xml', head: svgText }),
    /SVG|svg|图片/,
  )
  assertRejected(
    sniffImportIdentity({ name: 'icon.svg', head: svgText }),
    /图片格式|svg/i,
  )
  assertRejected(
    sniffImportIdentity({ name: 'doc.rtf', mime: 'application/rtf', head: ascii('{\\rtf1 hello}') }),
    /RTF|rtf/,
  )
  assertRejected(
    sniffImportIdentity({ name: 'blob', mime: 'image/svg+xml', head: svgText }),
    /SVG|svg/i,
  )
  assertRejected(
    sniffImportIdentity({ name: 'feed.xml', head: ascii('<?xml version="1.0"?><root/>') }),
    /XML|xml/,
  )
})

test('纯未知、占位后缀与空信息均拒绝且原因清晰', () => {
  const random = Uint8Array.from([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07])
  assertRejected(sniffImportIdentity({ name: 'blob', mime: 'application/octet-stream', head: random }), /无法判定|不是已支持/)
  assertRejected(sniffImportIdentity({}), /无法判定/)
  assertRejected(sniffImportIdentity({ name: 'file.bin', mime: 'application/octet-stream' }), /占位|无法判定/)
  assertRejected(sniffImportIdentity({ name: 'file.xyz', mime: 'application/x-unknown' }), /无法判定/)
  assertRejected(sniffImportIdentity({ name: 'file.tmp' }), /占位|无法判定/)
  assertRejected(sniffImportIdentity({ head: ascii('  \n\t  ') }), /无法判定/)
  assertRejected(sniffImportIdentity({ name: 'slides.ppt' }), /演示文稿|ppt/i)
  assertRejected(sniffImportIdentity({ name: 'slides.pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }), /演示文稿|PPTX/)
  assertRejected(sniffImportIdentity({ name: 'legacy.xls', mime: 'application/vnd.ms-excel' }), /Excel|xls/i)
})

test('二进制乱码即使名为 .txt/.csv 也不当文本接受', () => {
  const garbage = Uint8Array.from([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07])
  assertRejected(sniffImportIdentity({ name: 'notes.txt', mime: 'text/plain', head: garbage }), /可打印|无法判定/)
  assertRejected(sniffImportIdentity({ name: 'data.csv', mime: 'text/csv', head: Uint8Array.from([0xff, 0xfe, 0x00, 0x01, 0x02]) }), /可打印|无法判定/)
})

test('head 为空时按扩展名识别受支持格式', () => {
  assertAccepted(sniffImportIdentity({ name: '论文.pdf' }), 'pdf', { confidence: 'medium', source: 'extension' })
  assertAccepted(sniffImportIdentity({ name: 'book.MD' }), 'markdown', { confidence: 'medium', source: 'extension' })
  assertAccepted(sniffImportIdentity({ name: 'data.TSV' }), 'tsv', { confidence: 'medium', source: 'extension' })
  assertAccepted(sniffImportIdentity({ name: 'page.htm' }), 'html', { confidence: 'medium', source: 'extension' })
  assertAccepted(sniffImportIdentity({ name: 'photo.tif' }), 'tiff', { confidence: 'medium', source: 'extension' })
  assertAccepted(sniffImportIdentity({ name: 'paper.pdf', head: new Uint8Array(0) }), 'pdf', { confidence: 'medium', source: 'extension' })
  assertAccepted(sniffImportIdentity({ name: 'paper.pdf', head: new ArrayBuffer(0) }), 'pdf', { confidence: 'medium', source: 'extension' })
})

test('head 为空时按 MIME 识别（含占位后缀与参数）', () => {
  assertAccepted(
    sniffImportIdentity({ name: 'blob', mime: 'APPLICATION/PDF; charset=binary' }),
    'pdf',
    { confidence: 'medium', source: 'mime' },
  )
  assertAccepted(
    sniffImportIdentity({ name: '下载.bin', mime: 'application/pdf' }),
    'pdf',
    { confidence: 'medium', source: 'mime' },
  )
  assertAccepted(
    sniffImportIdentity({ name: '下载.tmp', mime: XLSX_MIME }),
    'xlsx',
    { confidence: 'medium', source: 'mime' },
  )
  assertAccepted(
    sniffImportIdentity({ name: 'blob', mime: DOCX_MIME }),
    'docx',
    { confidence: 'medium', source: 'mime' },
  )
  assertAccepted(
    sniffImportIdentity({ name: 'blob', mime: 'text/plain' }),
    'txt',
    { confidence: 'low', source: 'mime' },
  )
  assertRejected(sniffImportIdentity({ name: 'blob', mime: 'application/octet-stream' }), /无法判定|通用二进制/)
})

test('MIME 与扩展名冲突且无文件头时按扩展名低置信判定', () => {
  assertAccepted(
    sniffImportIdentity({ name: 'data.csv', mime: 'application/pdf' }),
    'csv',
    { confidence: 'low', source: 'extension', reasonPattern: /冲突/ },
  )
  assertAccepted(
    sniffImportIdentity({ name: 'scan.pdf', mime: 'image/png' }),
    'pdf',
    { confidence: 'low', source: 'extension', reasonPattern: /冲突/ },
  )
})

test('CSV / TSV：扩展名、MIME 与可打印文本', () => {
  assertAccepted(
    sniffImportIdentity({ name: '成绩.csv', mime: 'text/csv', head: CSV_TEXT_HEAD }),
    'csv',
    { confidence: 'medium', source: 'extension' },
  )
  assertAccepted(
    sniffImportIdentity({ name: 'content://com.example.provider/document/88.bin', mime: 'text/csv', head: CSV_TEXT_HEAD }),
    'csv',
    { confidence: 'medium', source: 'mime' },
  )
  assertAccepted(
    sniffImportIdentity({ name: '导出数据', mime: 'application/csv', head: CSV_TEXT_HEAD }),
    'csv',
    { confidence: 'medium', source: 'mime' },
  )
  assertAccepted(
    sniffImportIdentity({ name: 'data.csv', mime: 'text/plain' }),
    'csv',
    { confidence: 'medium', source: 'extension' },
  )
  assertAccepted(
    sniffImportIdentity({ name: 'data.tsv', mime: 'text/plain', head: TSV_TEXT_HEAD }),
    'tsv',
    { confidence: 'medium', source: 'extension' },
  )
  assertAccepted(
    sniffImportIdentity({ name: 'blob', mime: 'text/tab-separated-values' }),
    'tsv',
    { confidence: 'medium', source: 'mime' },
  )
  // 扩展名 .txt 是弱线索：具体文本 MIME 可以覆盖它
  assertAccepted(
    sniffImportIdentity({ name: 'download.txt', mime: 'text/csv', head: CSV_TEXT_HEAD }),
    'csv',
    { confidence: 'medium', source: 'mime' },
  )
})

test('Markdown / 纯文本：UTF-8 与 GBK 可打印文本中置信接受', () => {
  assertAccepted(
    sniffImportIdentity({ name: 'README.MD', mime: 'text/markdown', head: MARKDOWN_TEXT_HEAD }),
    'markdown',
    { confidence: 'medium', source: 'extension' },
  )
  assertAccepted(
    sniffImportIdentity({ name: '说明.txt', mime: 'text/plain', head: GBK_TEXT_HEAD }),
    'txt',
    { confidence: 'medium', source: 'extension', reasonPattern: /GBK/ },
  )
  assertAccepted(
    sniffImportIdentity({ head: GBK_TEXT_HEAD }),
    'txt',
    { confidence: 'medium', source: 'magic', reasonPattern: /GBK/ },
  )
  assertAccepted(
    sniffImportIdentity({ name: 'blob', mime: 'text/markdown', head: Buffer.from('# 标题\n', 'utf8') }),
    'markdown',
    { confidence: 'medium', source: 'mime' },
  )
  assertAccepted(
    sniffImportIdentity({ name: 'readme.txt' }),
    'txt',
    { confidence: 'medium', source: 'extension' },
  )
  assertAccepted(
    sniffImportIdentity({ name: 'readme.markdown', mime: 'text/plain' }),
    'markdown',
    { confidence: 'medium', source: 'extension' },
  )
})

test('JSON / HTML：强内容特征与 MIME', () => {
  assertAccepted(
    sniffImportIdentity({ name: 'notes.txt', mime: 'text/plain', head: JSON_TEXT_HEAD }),
    'json',
    { confidence: 'medium', source: 'magic', reasonPattern: /JSON/ },
  )
  assertAccepted(
    sniffImportIdentity({ name: 'page', mime: 'application/json' }),
    'json',
    { confidence: 'medium', source: 'mime' },
  )
  assertAccepted(
    sniffImportIdentity({ name: 'notes.txt', head: HTML_TEXT_HEAD }),
    'html',
    { confidence: 'medium', source: 'magic', reasonPattern: /HTML/ },
  )
  assertAccepted(
    sniffImportIdentity({ name: 'index.html', mime: 'text/plain', head: Buffer.from('<html><body>ok</body></html>', 'utf8') }),
    'html',
    { confidence: 'medium', source: 'extension' },
  )
  assertAccepted(
    sniffImportIdentity({ name: 'blob', mime: 'text/html' }),
    'html',
    { confidence: 'medium', source: 'mime' },
  )
  assertAccepted(
    sniffImportIdentity({ name: '数据.JSON', head: Buffer.from('[1,2,3]', 'utf8') }),
    'json',
    { confidence: 'medium', source: 'extension' },
  )
})

test('带 BOM 的 UTF-16LE / UTF-16BE 文本同样以中置信识别', () => {
  assertAccepted(
    sniffImportIdentity({ name: 'questions-utf16le.txt', mime: 'text/plain', head: UTF16LE_TEXT_HEAD }),
    'txt',
    { confidence: 'medium', source: 'extension', reasonPattern: /UTF-16LE/ },
  )
  assertAccepted(
    sniffImportIdentity({ name: 'answer.TXT', head: UTF16BE_TEXT_HEAD }),
    'txt',
    { confidence: 'medium', source: 'extension', reasonPattern: /UTF-16BE/ },
  )
  assertAccepted(
    sniffImportIdentity({ name: 'data.csv', head: UTF16LE_TEXT_HEAD }),
    'csv',
    { confidence: 'medium', source: 'extension', reasonPattern: /UTF-16LE/ },
  )
  assertAccepted(
    sniffImportIdentity({ head: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('{"ok":true}', 'utf16le')]) }),
    'json',
    { confidence: 'medium', source: 'magic' },
  )
  // BOM 后是奇数个字节的疑似二进制不会被当成文本
  assertRejected(
    sniffImportIdentity({ name: 'notes.txt', head: Uint8Array.from([0xff, 0xfe, 0x00, 0x01, 0x02]) }),
    /可打印|无法判定/,
  )
})

test('可打印文本但无具体线索时按纯文本中置信，不猜测 CSV / 不误判截断 JSON', () => {
  assertAccepted(
    sniffImportIdentity({ head: Buffer.from('第一行,第二行\n1,2\n', 'utf8') }),
    'txt',
    { confidence: 'medium', source: 'magic' },
  )
  assertAccepted(
    sniffImportIdentity({ name: 'blob', mime: 'text/plain', head: Buffer.from('hello UTF-8 文本', 'utf8') }),
    'txt',
    { confidence: 'medium', source: 'mime' },
  )
  assertAccepted(
    sniffImportIdentity({ name: 'notes.txt', head: Buffer.from('{not json', 'utf8') }),
    'txt',
    { confidence: 'medium', source: 'extension' },
  )
})

test('Uint8Array 子视图（byteOffset）与 ArrayBuffer 输入都能处理', () => {
  const withPrefix = Buffer.concat([ascii('xxx'), PNG_HEAD])
  assertAccepted(
    sniffImportIdentity({ name: 'blob', head: withPrefix.subarray(3) }),
    'png',
    { confidence: 'high', source: 'magic' },
  )
  const pdfArrayBuffer = PDF_HEAD.buffer.slice(PDF_HEAD.byteOffset, PDF_HEAD.byteOffset + PDF_HEAD.byteLength)
  assertAccepted(
    sniffImportIdentity({ name: 'blob', head: pdfArrayBuffer }),
    'pdf',
    { confidence: 'high', source: 'magic' },
  )
  const docxArrayBuffer = DOCX_HEAD.buffer.slice(DOCX_HEAD.byteOffset, DOCX_HEAD.byteOffset + DOCX_HEAD.byteLength)
  assertAccepted(
    sniffImportIdentity({ name: 'blob', head: docxArrayBuffer }),
    'docx',
    { confidence: 'high', source: 'zip-structure' },
  )
})

test('PDF 签名只在文件头前 1024 字节内生效', () => {
  const pdfInside = Buffer.concat([Buffer.alloc(700, 0x20), ascii('%PDF-1.4\n')])
  assertAccepted(
    sniffImportIdentity({ name: 'notes.txt', mime: 'text/plain', head: pdfInside }),
    'pdf',
    { confidence: 'high', source: 'magic' },
  )
  const pdfOutside = Buffer.concat([Buffer.alloc(1100, 0x20), ascii('%PDF-1.4\n')])
  const result = sniffImportIdentity({ name: 'notes.txt', mime: 'text/plain', head: pdfOutside })
  assertAccepted(result, 'txt', { confidence: 'medium', source: 'extension' })
})

test('content:// 百分号编码路径与查询串可还原扩展名', () => {
  const encodedXlsx = 'content://com.android.externalstorage.documents/document/primary%3ADownload%2F%E6%88%90%E7%BB%A9%E5%8D%95.XLSX'
  assertAccepted(sniffImportIdentity({ name: encodedXlsx }), 'xlsx', { confidence: 'medium', source: 'extension' })
  assertAccepted(
    sniffImportIdentity({ name: 'content://com.example.provider/document/report.PDF?version=2' }),
    'pdf',
    { confidence: 'medium', source: 'extension' },
  )
  // 隐藏文件（只有前导点）没有扩展名
  assertRejected(sniffImportIdentity({ name: '.txt' }), /无法判定/)
})

test('缺省 / null / undefined 输入不抛异常且返回稳定结构', () => {
  for (const input of [null, undefined, {}, { name: null, mime: null, head: null }, { name: '', mime: '', head: new Uint8Array(0) }]) {
    const result = sniffImportIdentity(input)
    assertRejected(result, /无法判定/)
    assert.deepEqual(Object.keys(result).sort(), ['accept', 'category', 'confidence', 'extension', 'format', 'reason', 'source'])
    assert.equal(result.format, 'unknown')
  }
})
