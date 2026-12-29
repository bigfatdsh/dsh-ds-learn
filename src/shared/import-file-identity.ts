/**
 * 上传文件格式识别：浏览器与 Node 通用的纯函数模块（不访问 DOM、fs 或任何运行时能力）。
 *
 * 判定优先级（从高到低）：
 * 1. 文件头签名：PDF / PNG / JPEG / GIF / WebP / BMP / TIFF / HEIC（ftyp brand），
 *    以及 ZIP 容器内的 OOXML 结构。文件头始终优先于扩展名与 MIME，避免伪扩展名
 *    （如 .txt 实为 PDF、Android 的 .bin + octet-stream）误导。
 * 2. 可打印文本内容（UTF-8 / GBK，以及带 BOM 的 UTF-16LE/BE）：结合扩展名、MIME 以及
 *    JSON / HTML 的强内容特征。纯文本 / Markdown 只有在中置信度下接受；二进制乱码不会被猜成文本。
 * 3. 扩展名（仅有名称、无有效文件头时）：受支持格式直接接受；显式不支持的格式
 *    （.doc / .ppt / .zip 等）拒绝并说明原因。
 * 4. MIME（仅当扩展名缺失 / 为占位后缀 / 无法识别时生效）：官方 OOXML、WPS Office、
 *    CSV / Markdown / 纯文本、图片、HEIC 等别名。application/msword 只在与 .docx 扩展名
 *    一致（或文件头确为 DOCX）时接受，不把 .doc 当 DOCX。
 * 5. 兜底 unknown（accept: false）：不把无法判定的文件当作可导入格式。
 *
 * ZIP 容器只有 PK 文件头、无法从结构区分 DOCX/XLSX 时，不会当普通压缩包接受：
 * 先看 name / mime 的 Office 标识以中置信接受，否则返回 unknown。普通 ZIP 一律拒绝。
 *
 * 已知限制：
 * - DOCM / XLSM 与 DOCX / XLSX 共享 word/document.xml、xl/workbook.xml 布局；只有文件头范围内
 *   出现 word/vbaProject.bin、xl/vbaProject.bin 等宏标识时才能拒绝，否则按 DOCX/XLSX 接受。
 * - 文本内容特征只识别 JSON 与 HTML；CSV / TSV / Markdown 依赖扩展名、MIME 或可打印文本佐证，
 *   不对分隔符做冒险猜测。
 * - 头部内容被截断时（例如只有 4 字节 PK），无法进一步验证，只能按 name / MIME 以中置信接受。
 * - ZIP 容器内未发现 OOXML 结构标识时，只依据 name / MIME 的 Office 线索（.docx/.xlsx 扩展名或
 *   OOXML/WPS MIME）以中置信接受；普通 .zip/.bin 或无 Office 线索的 ZIP 一律拒绝。
 */

export type ImportDetectedFormat =
  | 'pdf'
  | 'docx'
  | 'xlsx'
  | 'csv'
  | 'tsv'
  | 'markdown'
  | 'txt'
  | 'json'
  | 'html'
  | 'png'
  | 'jpeg'
  | 'webp'
  | 'gif'
  | 'bmp'
  | 'tiff'
  | 'heic'
  | 'unknown'

export interface ImportIdentityInput {
  name?: string | null
  mime?: string | null
  head?: Uint8Array | ArrayBuffer | null
}

export interface ImportIdentityResult {
  format: ImportDetectedFormat
  extension: string
  category: 'pdf' | 'office' | 'image' | 'text' | 'other'
  confidence: 'high' | 'medium' | 'low'
  source: 'extension' | 'mime' | 'magic' | 'zip-structure' | 'fallback'
  accept: boolean
  reason: string
}

type SupportedFormat = Exclude<ImportDetectedFormat, 'unknown'>
type ImportCategory = ImportIdentityResult['category']
type ImportConfidence = ImportIdentityResult['confidence']
type ImportSource = ImportIdentityResult['source']

const FORMAT_CATEGORY: Record<ImportDetectedFormat, ImportCategory> = {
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

/** 规范化扩展名（不带点）：jpeg → jpg、tiff → tif、markdown → md，其余与格式名一致。 */
const FORMAT_EXTENSION: Record<ImportDetectedFormat, string> = {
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

const FORMAT_LABEL: Record<ImportDetectedFormat, string> = {
  pdf: 'PDF',
  docx: 'DOCX',
  xlsx: 'XLSX',
  csv: 'CSV',
  tsv: 'TSV',
  markdown: 'Markdown',
  txt: '纯文本',
  json: 'JSON',
  html: 'HTML',
  png: 'PNG',
  jpeg: 'JPEG',
  webp: 'WebP',
  gif: 'GIF',
  bmp: 'BMP',
  tiff: 'TIFF',
  heic: 'HEIC/HEIF',
  unknown: '未知格式',
}

const TEXT_FORMATS = new Set<ImportDetectedFormat>(['csv', 'tsv', 'markdown', 'txt', 'json', 'html'])

/** .bin / .tmp 等占位后缀不参与格式判定，交给 MIME 与文件头。 */
const PLACEHOLDER_EXTENSIONS = new Set(['bin', 'tmp', 'temp', 'part', 'crdownload', 'download'])

const EXTENSION_FORMAT: Record<string, SupportedFormat> = {
  pdf: 'pdf',
  docx: 'docx',
  xlsx: 'xlsx',
  csv: 'csv',
  tsv: 'tsv',
  md: 'markdown',
  markdown: 'markdown',
  txt: 'txt',
  json: 'json',
  html: 'html',
  htm: 'html',
  png: 'png',
  jpg: 'jpeg',
  jpeg: 'jpeg',
  webp: 'webp',
  gif: 'gif',
  bmp: 'bmp',
  tif: 'tiff',
  tiff: 'tiff',
  heic: 'heic',
  heif: 'heic',
}

const LEGACY_WORD_EXTENSIONS = new Set(['doc', 'dot', 'docm', 'dotm', 'dotx', 'odt', 'rtf', 'pages', 'wps'])
const LEGACY_EXCEL_EXTENSIONS = new Set(['xls', 'xlt', 'xlsm', 'xlsb', 'xltx', 'xltm', 'ods', 'numbers', 'et'])
const PRESENTATION_EXTENSIONS = new Set(['ppt', 'pptx', 'pptm', 'pps', 'ppsx', 'pot', 'potx', 'potm', 'odp', 'key', 'dps'])
const ARCHIVE_EXTENSIONS = new Set(['zip', 'rar', '7z', 'tar', 'gz', 'gzip', 'tgz', 'bz2', 'xz', 'zst'])
const UNSUPPORTED_IMAGE_EXTENSIONS = new Set(['svg', 'ico', 'avif', 'psd', 'raw'])
const MARKUP_EXTENSIONS = new Set(['xml', 'xsl', 'xsd', 'xslt'])
const MEDIA_EXTENSIONS = new Set(['mp3', 'mp4', 'wav', 'mov', 'avi', 'mkv', 'flv', 'webm', 'm4a', 'aac', 'flac', 'ogg', 'mpeg', 'mpg', 'wma', 'wmv', '3gp'])
const BINARY_EXTENSIONS = new Set(['exe', 'dll', 'apk', 'dmg', 'msi', 'iso', 'jar', 'class'])

const MIME_FORMAT: Record<string, SupportedFormat> = {
  'application/pdf': 'pdf',
  'application/x-pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'text/csv': 'csv',
  'application/csv': 'csv',
  'text/x-csv': 'csv',
  'application/x-csv': 'csv',
  'text/comma-separated-values': 'csv',
  'text/tsv': 'tsv',
  'text/tab-separated-values': 'tsv',
  'application/tsv': 'tsv',
  'application/x-tsv': 'tsv',
  'text/markdown': 'markdown',
  'text/x-markdown': 'markdown',
  'text/plain': 'txt',
  'application/json': 'json',
  'text/json': 'json',
  'application/x-json': 'json',
  'text/html': 'html',
  'application/xhtml+xml': 'html',
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/jpg': 'jpeg',
  'image/pjpeg': 'jpeg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/x-bmp': 'bmp',
  'image/x-ms-bmp': 'bmp',
  'image/tiff': 'tiff',
  'image/tif': 'tiff',
  'image/heic': 'heic',
  'image/heif': 'heic',
  'image/heic-sequence': 'heic',
  'image/heif-sequence': 'heic',
}

const UNSUPPORTED_MIME_REASONS: Record<string, string> = {
  'application/msword': 'MIME application/msword 对应旧版 Word（.doc），不受支持；若文件实际为 DOCX，请提供 .docx 扩展名、OOXML/WPS MIME 或 DOCX 文件头',
  'application/vnd.ms-word': 'MIME application/vnd.ms-word 对应旧版 Word（.doc），不受支持；若文件实际为 DOCX，请提供 .docx 扩展名、OOXML/WPS MIME 或 DOCX 文件头',
  'application/vnd.ms-excel': 'MIME application/vnd.ms-excel 可能对应旧版 Excel（.xls）或 CSV，缺少可确认的扩展名/文件头，不能据此接受为 XLSX/CSV',
  'application/vnd.ms-powerpoint': 'MIME 表明为旧版 PowerPoint 演示文稿（.ppt），不受支持，请导出为 PDF 或图片后导入',
  'application/mspowerpoint': 'MIME 表明为 PowerPoint 演示文稿，不受支持，请导出为 PDF 或图片后导入',
  'application/powerpoint': 'MIME 表明为 PowerPoint 演示文稿，不受支持，请导出为 PDF 或图片后导入',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'MIME 表明为 PowerPoint 演示文稿（.pptx），不受支持，请导出为 PDF 或图片后导入',
  'application/vnd.openxmlformats-officedocument.presentationml.slideshow': 'MIME 表明为 PowerPoint 放映文件（.ppsx），不受支持，请导出为 PDF 或图片后导入',
  'application/vnd.openxmlformats-officedocument.presentationml.template': 'MIME 表明为 PowerPoint 模板（.potx），不受支持，请导出为 PDF 或图片后导入',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.template': 'MIME 表明为 Word 模板（.dotx），不受支持，请另存为 .docx 后导入',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.template': 'MIME 表明为 Excel 模板（.xltx），不受支持，请另存为 .xlsx 后导入',
  'application/vnd.ms-word.document.macroenabled.12': 'MIME 表明为启用宏的 Word 文档（.docm），不受支持，请另存为 .docx 后导入',
  'application/vnd.ms-excel.sheet.macroenabled.12': 'MIME 表明为启用宏的 Excel 工作簿（.xlsm），不受支持，请另存为 .xlsx 后导入',
  'application/vnd.ms-excel.sheet.binary.macroenabled.12': 'MIME 表明为二进制 Excel 工作簿（.xlsb），不受支持，请另存为 .xlsx 后导入',
  'application/vnd.oasis.opendocument.text': 'MIME 表明为 OpenDocument 文本文档（.odt），不受支持，请另存为 .docx 或 PDF 后导入',
  'application/vnd.oasis.opendocument.spreadsheet': 'MIME 表明为 OpenDocument 电子表格（.ods），不受支持，请另存为 .xlsx 或 .csv 后导入',
  'application/vnd.oasis.opendocument.presentation': 'MIME 表明为 OpenDocument 演示文稿（.odp），不受支持，请导出为 PDF 或图片后导入',
  'application/rtf': 'MIME 表明为 RTF 文档，不受支持，请另存为 .docx 或 PDF 后导入',
  'text/rtf': 'MIME 表明为 RTF 文档，不受支持，请另存为 .docx 或 PDF 后导入',
  'image/svg+xml': 'MIME 表明为 SVG 矢量图，不受支持，请转为 PNG/JPG 后导入',
  'image/avif': 'MIME 表明为 AVIF 图片，不受支持，请转为 PNG/JPG/HEIC 后导入',
  'image/x-icon': 'MIME 表明为 ICO 图标，不受支持，请转为 PNG/JPG 后导入',
  'image/vnd.microsoft.icon': 'MIME 表明为 ICO 图标，不受支持，请转为 PNG/JPG 后导入',
  'image/vnd.adobe.photoshop': 'MIME 表明为 PSD 图片，不受支持，请转为 PNG/JPG 后导入',
  'application/xml': 'MIME 表明为 XML 文档，不受支持，请转为 TXT/JSON 或受支持的文档格式',
  'text/xml': 'MIME 表明为 XML 文档，不受支持，请转为 TXT/JSON 或受支持的文档格式',
  'application/x-msdownload': 'MIME 表明为可执行文件，不受支持',
}

const OCTET_STREAM_MIMES = new Set(['application/octet-stream', 'binary/octet-stream', 'application/x-download', 'application/force-download'])
const ZIP_MIMES = new Set(['application/zip', 'application/x-zip', 'application/x-zip-compressed', 'multipart/x-zip'])

const WPS_MIME_PATTERN = /^application\/(?:x-|vnd\.)?wps-office\.([a-z0-9]+)$/

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff] as const
const TIFF_SIGNATURES = [
  [0x49, 0x49, 0x2a, 0x00],
  [0x4d, 0x4d, 0x00, 0x2a],
  [0x49, 0x49, 0x2b, 0x00],
  [0x4d, 0x4d, 0x00, 0x2b],
] as const
const ZIP_SIGNATURES = [
  [0x50, 0x4b, 0x03, 0x04],
  [0x50, 0x4b, 0x05, 0x06],
  [0x50, 0x4b, 0x07, 0x08],
] as const
const OLE_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const
const ARCHIVE_MAGICS: Array<{ signature: readonly number[]; label: string }> = [
  { signature: [0x1f, 0x8b], label: 'GZIP' },
  { signature: [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07], label: 'RAR' },
  { signature: [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], label: '7Z' },
]
const BMP_DIB_HEADER_SIZES = new Set([12, 16, 40, 52, 56, 64, 108, 124])
const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs'])
const HEIF_GENERIC_BRANDS = new Set(['mif1', 'msf1', 'heif'])
const AVIF_BRANDS = new Set(['avif', 'avis'])

const PDF_SCAN_LIMIT = 1024
const ZIP_SCAN_LIMIT = 65536
const ZIP_TOKEN_WORD = 'word/document.xml'
const ZIP_TOKEN_EXCEL = 'xl/workbook.xml'
const ZIP_TOKEN_CONTENT_TYPES = '[Content_Types].xml'
const ZIP_UNSUPPORTED_STRUCTURES: Array<{ token: string; reason: string }> = [
  { token: 'ppt/presentation.xml', reason: 'ZIP 容器内为 PowerPoint 演示文稿结构（ppt/presentation.xml），演示文稿不受支持，请导出为 PDF 或图片后导入' },
  { token: 'word/vbaProject.bin', reason: 'ZIP 容器内为启用宏的 Word 文档（含 word/vbaProject.bin），不受支持，请另存为 .docx 后导入' },
  { token: 'xl/vbaProject.bin', reason: 'ZIP 容器内为启用宏的 Excel 工作簿（含 xl/vbaProject.bin），不受支持，请另存为 .xlsx 后导入' },
  { token: 'xl/workbook.bin', reason: 'ZIP 容器内为二进制 Excel 工作簿（含 xl/workbook.bin），不受支持，请另存为 .xlsx 后导入' },
]

const EMPTY_BYTES = new Uint8Array(0)

/** 去掉 MIME 参数并转小写：`Application/PDF ; charset=binary` → `application/pdf`。 */
export function normalizeUploadMime(mime?: string | null): string {
  if (typeof mime !== 'string') return ''
  const semi = mime.indexOf(';')
  return (semi >= 0 ? mime.slice(0, semi) : mime).trim().toLowerCase()
}

/** 格式对应的规范扩展名（不带点）；unknown 返回空字符串。 */
export function canonicalExtensionForFormat(format: ImportDetectedFormat): string {
  return tableLookup(FORMAT_EXTENSION, format) ?? ''
}

function tableLookup<T>(table: Record<string, T>, key: string): T | undefined {
  return key && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined
}

function detected(format: SupportedFormat, confidence: ImportConfidence, source: ImportSource, reason: string): ImportIdentityResult {
  return {
    format,
    extension: FORMAT_EXTENSION[format],
    category: FORMAT_CATEGORY[format],
    confidence,
    source,
    accept: true,
    reason,
  }
}

function rejected(confidence: ImportConfidence, source: ImportSource, reason: string): ImportIdentityResult {
  return {
    format: 'unknown',
    extension: '',
    category: 'other',
    confidence,
    source,
    accept: false,
    reason,
  }
}

/** 取 basename 与后缀；兼容 Windows 路径、content:// 等 URI（百分号编码与查询串）。 */
function parseUploadName(name?: string | null): { basename: string; extension: string } {
  let raw = typeof name === 'string' ? name.trim() : ''
  if (!raw) return { basename: '', extension: '' }
  raw = raw.replace(/^["']+|["']+$/g, '')
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    const cut = raw.search(/[?#]/)
    if (cut >= 0) raw = raw.slice(0, cut)
    try {
      raw = decodeURIComponent(raw)
    } catch {
      // 保留原始 URI，后续仍按最后一段取后缀
    }
  }
  const base = raw.split(/[\\/]/).pop() ?? ''
  const trimmed = base.trim().replace(/[. ]+$/g, '')
  const dot = trimmed.lastIndexOf('.')
  const extension = dot > 0 ? trimmed.slice(dot + 1).toLowerCase() : ''
  return { basename: base, extension }
}

function toBytes(head?: Uint8Array | ArrayBuffer | null): Uint8Array {
  if (!head) return EMPTY_BYTES
  if (ArrayBuffer.isView(head)) {
    const view = head as ArrayBufferView
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
  }
  if (head instanceof ArrayBuffer || Object.prototype.toString.call(head) === '[object ArrayBuffer]') {
    return new Uint8Array(head as ArrayBuffer)
  }
  return EMPTY_BYTES
}

function asciiAt(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset < 0 || offset + text.length > bytes.length) return false
  for (let i = 0; i < text.length; i++) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false
  }
  return true
}

function findAscii(bytes: Uint8Array, text: string, from: number, to: number): number {
  const end = Math.min(to, bytes.length) - text.length
  for (let i = Math.max(0, from); i <= end; i++) {
    if (asciiAt(bytes, i, text)) return i
  }
  return -1
}

function startsWithBytes(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false
  for (let i = 0; i < signature.length; i++) {
    if (bytes[offset + i] !== signature[i]) return false
  }
  return true
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  if (offset < 0 || offset + 4 > bytes.length) return 0
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  if (offset < 0 || offset + 4 > bytes.length) return 0
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0
}

/** 读取 4 字节可打印 ASCII brand，非 ASCII 返回空串。 */
function readBrand(bytes: Uint8Array, offset: number): string {
  if (offset < 0 || offset + 4 > bytes.length) return ''
  let brand = ''
  for (let i = 0; i < 4; i++) {
    const byte = bytes[offset + i]
    if (byte < 0x20 || byte > 0x7e) return ''
    brand += String.fromCharCode(byte)
  }
  return brand
}

type BinaryInspection =
  | { kind: 'format'; format: SupportedFormat; evidence: string }
  | { kind: 'zip' }
  | { kind: 'rejected'; reason: string }

function looksLikeBmp(bytes: Uint8Array): boolean {
  if (!asciiAt(bytes, 0, 'BM')) return false
  // “BM” 只有两个字节，容易与普通文本混淆：若文件头足够长，用 DIB 头大小或保留字段（偏移 6..9 为 0）佐证。
  if (bytes.length >= 18 && BMP_DIB_HEADER_SIZES.has(readUint32LE(bytes, 14))) return true
  if (bytes.length < 10) return true
  for (let i = 6; i < 10; i++) {
    if (bytes[i] !== 0) return false
  }
  return true
}

function inspectHeifBrand(bytes: Uint8Array): BinaryInspection | null {
  const major = readBrand(bytes, 8)
  if (!major) return null
  const avifRejected: BinaryInspection = {
    kind: 'rejected',
    reason: '文件头为 AVIF 图片（ftyp avif），当前不支持 AVIF，请转为 PNG/JPG/HEIC 后导入',
  }
  if (AVIF_BRANDS.has(major)) return avifRejected
  const boxSize = readUint32BE(bytes, 0)
  const limit = Math.min(bytes.length, boxSize >= 16 ? boxSize : bytes.length)
  const compatible: string[] = []
  for (let offset = 16; offset + 4 <= limit && offset < 16 + 64; offset += 4) {
    const brand = readBrand(bytes, offset)
    if (!brand) break
    compatible.push(brand)
  }
  if (HEIC_BRANDS.has(major) || compatible.some(brand => HEIC_BRANDS.has(brand))) {
    return { kind: 'format', format: 'heic', evidence: `HEIC/HEIF ftyp 签名（${major}）` }
  }
  if (compatible.some(brand => AVIF_BRANDS.has(brand))) return avifRejected
  if (HEIF_GENERIC_BRANDS.has(major)) {
    return { kind: 'format', format: 'heic', evidence: `HEIF/HEIC ftyp 签名（${major}）` }
  }
  return null
}

/** 按固定偏移检查二进制签名与 PDF 标识；全部未命中时返回 null，交给文本 / 扩展名 / MIME。 */
function inspectBinaryHead(bytes: Uint8Array): BinaryInspection | null {
  if (startsWithBytes(bytes, PNG_SIGNATURE)) return { kind: 'format', format: 'png', evidence: 'PNG 文件签名' }
  if (startsWithBytes(bytes, JPEG_SIGNATURE)) return { kind: 'format', format: 'jpeg', evidence: 'JPEG 文件签名（FF D8 FF）' }
  if (asciiAt(bytes, 0, 'GIF87a') || asciiAt(bytes, 0, 'GIF89a')) return { kind: 'format', format: 'gif', evidence: 'GIF 文件签名' }
  if (bytes.length >= 12 && asciiAt(bytes, 0, 'RIFF') && asciiAt(bytes, 8, 'WEBP')) {
    return { kind: 'format', format: 'webp', evidence: 'WebP 文件签名（RIFF…WEBP）' }
  }
  if (looksLikeBmp(bytes)) return { kind: 'format', format: 'bmp', evidence: 'BMP 文件签名（BM）' }
  for (const signature of TIFF_SIGNATURES) {
    if (startsWithBytes(bytes, signature)) return { kind: 'format', format: 'tiff', evidence: 'TIFF 文件签名' }
  }
  if (asciiAt(bytes, 4, 'ftyp')) {
    const heif = inspectHeifBrand(bytes)
    if (heif) return heif
  }
  for (const signature of ZIP_SIGNATURES) {
    if (startsWithBytes(bytes, signature)) return { kind: 'zip' }
  }
  if (startsWithBytes(bytes, OLE_SIGNATURE)) {
    return { kind: 'rejected', reason: '文件头为 OLE2 复合文档（旧版 Office .doc/.xls/.ppt 等），不受支持；请另存为 DOCX/XLSX/PDF 后导入' }
  }
  for (const archive of ARCHIVE_MAGICS) {
    if (startsWithBytes(bytes, archive.signature)) {
      return { kind: 'rejected', reason: `检测到 ${archive.label} 压缩归档文件头，压缩包不支持导入，请解压后选择受支持的文档` }
    }
  }
  const pdfIndex = findAscii(bytes, '%PDF-', 0, PDF_SCAN_LIMIT)
  if (pdfIndex >= 0) {
    const prefix = bytes.subarray(0, pdfIndex)
    const prefixIsWhitespace = prefix.every(byte => byte === 0x09 || byte === 0x0a || byte === 0x0d || byte === 0x20)
    // A markdown/text note may mention "%PDF-" as ordinary prose. Genuine PDFs either start
    // with the signature (optionally after whitespace) or have a non-printable binary prefix.
    if (prefixIsWhitespace || !decodePrintableText(bytes)) {
      return { kind: 'format', format: 'pdf', evidence: 'PDF 文件签名（%PDF-）' }
    }
  }
  return null
}

export function unsupportedExtensionReason(extension: string): string | undefined {
  if (!extension) return undefined
  if (LEGACY_WORD_EXTENSIONS.has(extension)) {
    return extension === 'doc'
      ? '旧版 Word 文档（.doc）不受支持，请另存为 .docx 或 PDF 后导入'
      : `Word/文字处理格式（.${extension}）不受支持，请另存为 .docx 或 PDF 后导入`
  }
  if (LEGACY_EXCEL_EXTENSIONS.has(extension)) {
    return extension === 'xls'
      ? '旧版 Excel 工作簿（.xls）不受支持，请另存为 .xlsx 或 .csv 后导入'
      : `Excel/表格格式（.${extension}）不受支持，请另存为 .xlsx 或 .csv 后导入`
  }
  if (PRESENTATION_EXTENSIONS.has(extension)) return `演示文稿（.${extension}）不受支持，请导出为 PDF 或图片后导入`
  if (ARCHIVE_EXTENSIONS.has(extension)) {
    return extension === 'zip'
      ? '普通 ZIP 压缩包不受支持（仅会识别 DOCX/XLSX 的 OOXML 容器结构）'
      : `压缩归档文件（.${extension}）不受支持，请解压后选择受支持的文档`
  }
  if (UNSUPPORTED_IMAGE_EXTENSIONS.has(extension)) return `图片格式（.${extension}）不受支持，请转为 PNG/JPG 后导入`
  if (MARKUP_EXTENSIONS.has(extension)) return `XML/标记文档（.${extension}）不受支持，请转为 TXT/JSON 或受支持的文档格式`
  if (MEDIA_EXTENSIONS.has(extension)) return `媒体文件（.${extension}）不受支持，请转为受支持的文档或图片格式`
  if (BINARY_EXTENSIONS.has(extension)) return `可执行/二进制文件（.${extension}）不受支持`
  return undefined
}

type MimeInspection =
  | { kind: 'format'; format: SupportedFormat }
  | { kind: 'unsupported'; reason: string }
  | { kind: 'generic'; generic: 'octet-stream' | 'zip' }
  | { kind: 'unknown' }

/** WPS 常见 MIME：application/wps-office.docx、application/vnd.wps-office.xlsx 等。 */
function parseWpsMime(mime: string): { format?: SupportedFormat; reason?: string } | null {
  const match = WPS_MIME_PATTERN.exec(mime)
  if (!match) return null
  const subtype = match[1] ?? ''
  if (subtype === 'docx') return { format: 'docx' }
  if (subtype === 'xlsx') return { format: 'xlsx' }
  if (subtype === 'pdf') return { format: 'pdf' }
  const unsupported = unsupportedExtensionReason(subtype)
  if (unsupported) return { reason: `MIME ${mime} 指向 WPS 的 .${subtype} 文档：${unsupported}` }
  return { reason: `MIME ${mime} 指向的 WPS 文档格式（.${subtype}）不受支持，请另存为 DOCX/XLSX/PDF 后导入` }
}

function inspectMime(mime: string): MimeInspection {
  if (!mime) return { kind: 'unknown' }
  const direct = tableLookup(MIME_FORMAT, mime)
  if (direct) return { kind: 'format', format: direct }
  const wps = parseWpsMime(mime)
  if (wps) return wps.format ? { kind: 'format', format: wps.format } : { kind: 'unsupported', reason: wps.reason ?? `MIME ${mime} 不受支持` }
  const unsupported = tableLookup(UNSUPPORTED_MIME_REASONS, mime)
  if (unsupported) return { kind: 'unsupported', reason: unsupported }
  if (mime.startsWith('audio/') || mime.startsWith('video/')) {
    return { kind: 'unsupported', reason: `暂不支持媒体文件（${mime}），请转为受支持的文档或图片格式` }
  }
  if (mime.startsWith('font/')) return { kind: 'unsupported', reason: `暂不支持字体文件（${mime}）` }
  if (OCTET_STREAM_MIMES.has(mime)) return { kind: 'generic', generic: 'octet-stream' }
  if (ZIP_MIMES.has(mime)) return { kind: 'generic', generic: 'zip' }
  return { kind: 'unknown' }
}

interface DecodedText {
  text: string
  encoding: 'utf-8' | 'gbk' | 'utf-16le' | 'utf-16be'
}

const ENCODING_LABEL: Record<DecodedText['encoding'], string> = {
  'utf-8': 'UTF-8',
  gbk: 'GBK',
  'utf-16le': 'UTF-16LE',
  'utf-16be': 'UTF-16BE',
}

function decodeStrict(bytes: Uint8Array, encoding: DecodedText['encoding']): string | null {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

function isPrintableText(text: string): boolean {
  // 允许制表符、换行、回车、换页；拒绝其余 C0 控制字符、DEL 与 C1 控制字符。
  return !/[\u0000-\u0008\u000B\u000E-\u001F\u007F-\u009F]/.test(text)
}

function decodePrintableSlice(bytes: Uint8Array, encoding: 'utf-8' | 'gbk'): string | null {
  // The Host only passes a bounded head (64KiB); it can end in the middle of a multi-byte
  // character. Trim at most the last 4 bytes and accept the longest printable prefix.
  for (let trim = 0; trim <= Math.min(4, bytes.length - 1); trim += 1) {
    const text = decodeStrict(bytes.subarray(0, bytes.length - trim), encoding)
    if (text !== null && isPrintableText(text) && text.trim().length > 0) return text
  }
  return null
}

/** 仅当整个 head 能严格解码为 UTF-8、GBK 或带 BOM 的 UTF-16 且为可打印文本时返回内容。 */
function decodePrintableText(bytes: Uint8Array): DecodedText | null {
  if (!bytes.length) return null
  const utf8 = decodePrintableSlice(bytes, 'utf-8')
  if (utf8 !== null) return { text: stripBom(utf8), encoding: 'utf-8' }
  if (bytes.length >= 4 && bytes.length % 2 === 0) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      const utf16le = decodeStrict(bytes.subarray(2), 'utf-16le')
      if (utf16le !== null && isPrintableText(utf16le)) return { text: stripBom(utf16le), encoding: 'utf-16le' }
    } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      const utf16be = decodeStrict(bytes.subarray(2), 'utf-16be')
      if (utf16be !== null && isPrintableText(utf16be)) return { text: stripBom(utf16be), encoding: 'utf-16be' }
    } else {
      // Windows tools sometimes omit the UTF-16 BOM. Only accept the unmistakable ASCII-heavy
      // case (every other byte is NUL); arbitrary GBK/UTF-8 bytes are never guessed this way.
      let evenZeros = 0
      let oddZeros = 0
      for (let i = 0; i < bytes.length; i += 1) {
        if (bytes[i] !== 0) continue
        if (i % 2 === 0) evenZeros += 1
        else oddZeros += 1
      }
      const half = Math.floor(bytes.length / 2)
      const nonZeroEven = half - evenZeros
      const nonZeroOdd = half - oddZeros
      if (oddZeros >= 2 && oddZeros >= half * 0.4 && evenZeros === 0) {
        const utf16le = decodeStrict(bytes, 'utf-16le')
        if (utf16le !== null && isPrintableText(utf16le)) return { text: stripBom(utf16le), encoding: 'utf-16le' }
      } else if (evenZeros >= 2 && evenZeros >= half * 0.4 && oddZeros === 0 && nonZeroOdd > 0) {
        const utf16be = decodeStrict(bytes, 'utf-16be')
        if (utf16be !== null && isPrintableText(utf16be)) return { text: stripBom(utf16be), encoding: 'utf-16be' }
      }
      void nonZeroEven
    }
  }
  const gbk = decodePrintableSlice(bytes, 'gbk')
  if (gbk !== null) return { text: stripBom(gbk), encoding: 'gbk' }
  return null
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/** 只对强特征做内容嗅探：完整可解析的 JSON 对象/数组、标准 HTML 文档开头。 */
function sniffStrongTextFormat(text: string): 'json' | 'html' | null {
  const trimmed = text.trimStart()
  if (!trimmed) return null
  const first = trimmed[0]
  if (first === '{' || first === '[') {
    try {
      JSON.parse(trimmed)
      return 'json'
    } catch {
      // 内容被截断或不是 JSON，不凭首字符猜测
    }
  }
  if (first === '<') {
    const lower = trimmed.slice(0, 512).toLowerCase()
    if (
      /^<!doctype\s+html\b/.test(lower)
      || /^<html[\s>]/.test(lower)
      || /^<head[\s>]/.test(lower)
      || /^<body[\s>]/.test(lower)
    ) {
      return 'html'
    }
  }
  return null
}

function nameHint(extension: string): string {
  if (!extension) return '缺失'
  return PLACEHOLDER_EXTENSIONS.has(extension) ? ` .${extension} 为占位后缀` : ` .${extension} 无法识别`
}

function resolveZipOfficeHint(extension: string, mime: string, context: string): ImportIdentityResult | null {
  const extFormat = tableLookup(EXTENSION_FORMAT, extension)
  if (extFormat === 'docx' || extFormat === 'xlsx') {
    return detected(extFormat, 'medium', 'extension', `${context}；依据扩展名 .${extension} 按 ${FORMAT_LABEL[extFormat]} 以中置信接受（若需确认请提供更多文件头内容）`)
  }
  if (!extFormat) {
    const extUnsupported = unsupportedExtensionReason(extension)
    if (extUnsupported) return rejected('high', 'extension', `${extUnsupported}（ZIP 文件头内未发现可确认的 DOCX/XLSX 结构）`)
  }
  const mimeInfo = inspectMime(mime)
  if (mimeInfo.kind === 'format' && (mimeInfo.format === 'docx' || mimeInfo.format === 'xlsx')) {
    return detected(mimeInfo.format, 'medium', 'mime', `${context}；依据 MIME ${mime} 按 ${FORMAT_LABEL[mimeInfo.format]} 以中置信接受（若需确认请提供更多文件头内容）`)
  }
  if (mimeInfo.kind === 'unsupported') {
    return rejected('high', 'mime', `${context}；${mimeInfo.reason}`)
  }
  return null
}

/** ZIP 容器：先看 OOXML 结构，再看不支持的结构标识，最后才回退 name/mime 的 Office 线索。 */
function resolveZipContainer(extension: string, mime: string, bytes: Uint8Array): ImportIdentityResult {
  for (const entry of ZIP_UNSUPPORTED_STRUCTURES) {
    if (findAscii(bytes, entry.token, 0, ZIP_SCAN_LIMIT) >= 0) return rejected('high', 'zip-structure', entry.reason)
  }
  const hasWord = findAscii(bytes, ZIP_TOKEN_WORD, 0, ZIP_SCAN_LIMIT) >= 0
  const hasExcel = findAscii(bytes, ZIP_TOKEN_EXCEL, 0, ZIP_SCAN_LIMIT) >= 0
  const hasContentTypes = findAscii(bytes, ZIP_TOKEN_CONTENT_TYPES, 0, ZIP_SCAN_LIMIT) >= 0
  if (hasWord !== hasExcel) {
    const format: SupportedFormat = hasWord ? 'docx' : 'xlsx'
    const token = hasWord ? ZIP_TOKEN_WORD : ZIP_TOKEN_EXCEL
    return detected(format, 'high', 'zip-structure', `文件头为 ZIP 容器（PK），并在其中发现 ${token}，按 OOXML 结构识别为 ${FORMAT_LABEL[format]}（优先于扩展名/MIME）`)
  }
  if (hasWord && hasExcel) {
    const hint = resolveZipOfficeHint(extension, mime, 'ZIP 容器同时包含 word/document.xml 与 xl/workbook.xml，无法按结构区分 DOCX/XLSX')
    if (hint) return hint
    return rejected('medium', 'zip-structure', 'ZIP 容器同时包含 DOCX 与 XLSX 的结构标识，且名称/MIME 未提供可区分的 Office 标识，无法判定格式')
  }
  if (hasContentTypes) {
    const hint = resolveZipOfficeHint(extension, mime, 'ZIP 容器包含 [Content_Types].xml（OOXML），但未能从文件头分辨 DOCX/XLSX')
    if (hint) return hint
    return rejected('medium', 'zip-structure', 'ZIP 容器包含 OOXML 内容类型文件 [Content_Types].xml，但无法分辨是 DOCX 还是 XLSX，且名称/MIME 未提供 Office 标识，无法判定格式')
  }
  const hint = resolveZipOfficeHint(extension, mime, 'ZIP 容器内未发现 [Content_Types].xml、word/document.xml 或 xl/workbook.xml')
  if (hint) return hint
  return rejected('medium', 'zip-structure', 'ZIP 容器内未发现 DOCX/XLSX 的 OOXML 结构，名称/MIME 也未提供可用的 Office 标识；无法确认是 DOCX/XLSX，普通 ZIP 压缩包不支持导入')
}

function resolveTextContent(extension: string, mime: string, decoded: DecodedText): ImportIdentityResult {
  const extFormat = tableLookup(EXTENSION_FORMAT, extension)
  const extText = extFormat && TEXT_FORMATS.has(extFormat) ? extFormat : undefined
  const mimeInfo = inspectMime(mime)
  // A printable head must not turn a broken/renamed binary container into plain text.
  // Specific binary names/MIME keep their declared format so the parser can report the
  // real corruption (e.g. DOCX_PARSE_FAILED) instead of silently importing garbled bytes.
  const declaresBinary = (extFormat && !TEXT_FORMATS.has(extFormat))
    || (mimeInfo.kind === 'format' && !TEXT_FORMATS.has(mimeInfo.format))
  if (declaresBinary) return resolveWithoutHead(extension, mime)
  if (!extFormat) {
    const extUnsupported = unsupportedExtensionReason(extension)
    if (extUnsupported) {
      return rejected('high', 'extension', `${extUnsupported}（文件头为可打印文本，但不会按纯文本导入）`)
    }
  }
  if (mimeInfo.kind === 'unsupported' && !extText) {
    return rejected('high', 'mime', `${mimeInfo.reason}（文件头为可打印文本，但没有匹配受支持的格式）`)
  }
  const mimeText = mimeInfo.kind === 'format' && TEXT_FORMATS.has(mimeInfo.format) ? mimeInfo.format : undefined
  const encodingLabel = ENCODING_LABEL[decoded.encoding]
  const extConflictNote = extFormat && !extText ? `（忽略与可打印文本内容不符的二进制扩展名 .${extension}）` : ''
  if (extText && extText !== 'txt') {
    return detected(extText, 'medium', 'extension', `文件头为可打印 ${encodingLabel} 文本，扩展名 .${extension} 指向 ${FORMAT_LABEL[extText]}，以中置信接受`)
  }
  if (mimeText && mimeText !== 'txt') {
    return detected(mimeText, 'medium', 'mime', `文件头为可打印 ${encodingLabel} 文本，MIME ${mime} 指向 ${FORMAT_LABEL[mimeText]}，以中置信接受${extConflictNote}`)
  }
  const strong = sniffStrongTextFormat(decoded.text)
  if (strong) {
    return detected(strong, 'medium', 'magic', `文件头为可打印 ${encodingLabel} 文本，内容呈现 ${FORMAT_LABEL[strong]} 特征，以中置信识别为 ${FORMAT_LABEL[strong]}${extConflictNote}`)
  }
  if (extText === 'txt') {
    return detected('txt', 'medium', 'extension', `文件头为可打印 ${encodingLabel} 文本，扩展名 .txt 指向纯文本，以中置信接受`)
  }
  if (mimeText === 'txt') {
    return detected('txt', 'medium', 'mime', `文件头为可打印 ${encodingLabel} 文本，MIME text/plain 指向纯文本，以中置信接受${extConflictNote}`)
  }
  return detected('txt', 'medium', 'magic', `文件头为可打印 ${encodingLabel} 文本，未发现更具体的格式标识，按纯文本以中置信接受${extConflictNote}`)
}

function resolveWithoutHead(extension: string, mime: string): ImportIdentityResult {
  const extFormat = tableLookup(EXTENSION_FORMAT, extension)
  if (extFormat) {
    const mimeInfo = inspectMime(mime)
    const mimeFormat = mimeInfo.kind === 'format' ? mimeInfo.format : undefined
    if (extFormat === 'docx' && (mime === 'application/msword' || mime === 'application/vnd.ms-word')) {
      return detected('docx', 'medium', 'extension', `未提供文件头：扩展名 .${extension} 明确为 DOCX，按扩展名接受（MIME ${mime} 是 Windows 常见的旧版 Word MIME，不能据此把 .docx 当作 .doc）`)
    }
    if (mimeFormat && mimeFormat !== extFormat && mime !== 'text/plain') {
      return detected(extFormat, 'low', 'extension', `未提供文件头：扩展名 .${extension} 指向 ${FORMAT_LABEL[extFormat]}，但 MIME ${mime} 指向 ${FORMAT_LABEL[mimeFormat]}，二者冲突；暂按扩展名以低置信判定，建议提供文件头确认`)
    }
    if (mimeFormat === extFormat) {
      return detected(extFormat, 'medium', 'extension', `未提供文件头：扩展名 .${extension} 与 MIME ${mime} 均指向 ${FORMAT_LABEL[extFormat]}，以中置信接受`)
    }
    return detected(extFormat, 'medium', 'extension', `未提供文件头：依据扩展名 .${extension} 按 ${FORMAT_LABEL[extFormat]} 以中置信接受（如需确认请提供文件头）`)
  }
  const extUnsupported = unsupportedExtensionReason(extension)
  if (extUnsupported) return rejected('high', 'extension', extUnsupported)
  const mimeInfo = inspectMime(mime)
  if (mimeInfo.kind === 'format') {
    if (mimeInfo.format === 'txt') {
      return detected('txt', 'low', 'mime', '未提供文件头且扩展名缺失/无效：仅 MIME text/plain（通用文本）可作线索，按纯文本以低置信识别')
    }
    return detected(mimeInfo.format, 'medium', 'mime', `未提供文件头且扩展名缺失/无效：依据 MIME ${mime} 判定为 ${FORMAT_LABEL[mimeInfo.format]}，以中置信接受`)
  }
  if (mimeInfo.kind === 'unsupported') return rejected('high', 'mime', mimeInfo.reason)
  if (mimeInfo.kind === 'generic') {
    if (mimeInfo.generic === 'zip') {
      return rejected('low', 'fallback', `扩展名${nameHint(extension)}，MIME 为 ${mime}（ZIP），且无文件头可检查 OOXML 结构，无法确认是否为 DOCX/XLSX；普通 ZIP 压缩包不支持导入`)
    }
    return rejected('low', 'fallback', `扩展名${nameHint(extension)}，MIME 为 ${mime}（通用二进制流），且无文件头，无法判定格式；请提供文件头或可识别的扩展名`)
  }
  if (mime) return rejected('low', 'fallback', `扩展名${nameHint(extension)}，MIME ${mime} 无法识别，且无文件头，无法判定格式`)
  return rejected('low', 'fallback', `扩展名${nameHint(extension)}，缺少 MIME 与文件头，无法判定格式`)
}

/**
 * 识别上传文件格式（纯函数，不抛异常、不访问任何运行时资源）。
 *
 * 输入字段均可缺省：name 可为 content:// URI 或任意平台路径；head 可为 Uint8Array（含子视图）
 * 或 ArrayBuffer，空值表示未读取文件头，此时仍可依据 name/MIME 给出中/低置信结果。
 */
export function sniffImportIdentity(input?: ImportIdentityInput | null): ImportIdentityResult {
  const safeInput: ImportIdentityInput = input ?? {}
  const name = typeof safeInput.name === 'string' ? safeInput.name : ''
  const mime = normalizeUploadMime(safeInput.mime)
  const { extension } = parseUploadName(name)
  const bytes = toBytes(safeInput.head)
  if (bytes.length > 0) {
    const binary = inspectBinaryHead(bytes)
    if (binary) {
      if (binary.kind === 'format') {
        return detected(binary.format, 'high', 'magic', `文件头匹配 ${binary.evidence}，按文件内容识别为 ${FORMAT_LABEL[binary.format]}（优先于扩展名/MIME）`)
      }
      if (binary.kind === 'zip') return resolveZipContainer(extension, mime, bytes)
      return rejected('high', 'magic', binary.reason)
    }
    const decoded = decodePrintableText(bytes)
    if (decoded) {
      if (decoded.text.trim().length > 0) return resolveTextContent(extension, mime, decoded)
      // 仅含空白字符：不足以作为文本内容证据，继续按 name/MIME 判定
    } else {
      return rejected('low', 'fallback', '文件头存在但既不是已支持的二进制签名，也不是可打印的 UTF-8/GBK（或带 BOM 的 UTF-16）文本，无法判定格式')
    }
  }
  return resolveWithoutHead(extension, mime)
}
