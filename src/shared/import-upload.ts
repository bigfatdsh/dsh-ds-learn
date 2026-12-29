/**
 * Import Center 的分块上传协议（纯函数，浏览器客户端与 host 服务共用）。
 *
 * 设计目标：
 * - 不依赖 node:crypto / Buffer / atob / btoa：base64 与 CRC32 都在本模块内实现，浏览器通用；
 * - base64 与 CRC32 都按「字节范围」直接编码/计算，不复制整块字节数组；
 * - 分块长度按 3 字节对齐（默认 384 KiB，最大 768 KiB）：除最后一块外都不带 base64 填充，
 *   各块 base64 顺序拼接与整文件 base64 完全等价；
 * - planImportUpload 返回的 chunk 的 base64 / checksum 是按需计算的 getter（不缓存）：
 *   逐块发送时同一时刻只多驻留一个块的 base64，不会保留整文件 base64；
 * - createCrc32 提供增量 CRC32：流式客户端可用 File.slice 逐段 update 得到整文件校验，
 *   再用 createImportUploadSessionFromSummary 构造会话，无需先把整文件读进内存；
 * - host 可以按 uploadId 保存会话，逐块接收、乱序到达、断点续传，最后用 assembleImportUploadChunks 校验整文件。
 *
 * 校验边界：分块与整文件使用 CRC32，只用于发现截断、错序、重复、偶发损坏或实现 bug；
 * 它不是密码学校验，不能防篡改。需要内容真实性/长期完整性时，host 应额外用 node:crypto 计算
 * SHA-256 并按 uploadId 保存，会话里的 uploadId 只作为幂等键，不是鉴权凭据。
 */
import { MAX_IMPORT_FILE_BYTES } from './types.ts'
import type { ImportSourceMode } from './types.ts'

/** 默认分块大小：384 KiB。384 能被 3 整除，非末块 base64 无填充。 */
export const DEFAULT_IMPORT_UPLOAD_CHUNK_BYTES = 384 * 1024
/** 允许的最小分块：3 KiB（保证 chunkCount 有上界，同时便于小文件测试/弱网调试）。 */
export const MIN_IMPORT_UPLOAD_CHUNK_BYTES = 3 * 1024
/** 允许的最大分块：768 KiB（单块 base64 最多 1 MiB 个字符，Android 低内存下峰值有界）。 */
export const MAX_IMPORT_UPLOAD_CHUNK_BYTES = 768 * 1024
/** 单次导入文件总量硬上限（42 MiB），与 Import Center / 旧版知识导入保持一致。 */
export const MAX_IMPORT_UPLOAD_BYTES = MAX_IMPORT_FILE_BYTES
/** 单文件最多分块数（42 MiB / 3 KiB = 14336），用于 host 估算会话存储上界。 */
export const MAX_IMPORT_UPLOAD_CHUNKS = Math.ceil(MAX_IMPORT_UPLOAD_BYTES / MIN_IMPORT_UPLOAD_CHUNK_BYTES)
/** 未提供或无法识别 MIME 时的回退值。 */
export const DEFAULT_IMPORT_UPLOAD_MIME = 'application/octet-stream'

export interface ImportUploadSession {
  /** 客户端生成的幂等键（默认 up_ + 32 位随机十六进制），不是鉴权 token。 */
  uploadId: string
  fileName: string
  mime: string
  size: number
  chunkSize: number
  chunkCount: number
  /** 整文件 CRC32，8 位小写十六进制；host 可另算 SHA-256 作为安全摘要并按 uploadId 保存。 */
  checksum: string
}

export interface ImportUploadChunk {
  index: number
  offset: number
  size: number
  base64: string
  /** 该块原始字节的 CRC32，8 位小写十六进制。 */
  checksum: string
}

export interface ImportUploadPlan {
  session: ImportUploadSession
  chunks: ImportUploadChunk[]
}

export interface ImportUploadMeta {
  fileName: string
  mime?: string
  sourceMode?: ImportSourceMode
  chunkSize?: number
  /** 可选：由调用方指定幂等键（8–80 位字母/数字/_/-），默认随机生成。 */
  uploadId?: string
}

/** 流式客户端已算出的大小与整文件 CRC32（通常来自 createCrc32 的增量计算）。 */
export interface ImportUploadSummary {
  size: number
  checksum: string
}

/** 增量 CRC32 计算器：update 可多次调用，hex 返回当前累计值（不改变内部状态）。 */
export interface Crc32 {
  update(bytes: Uint8Array): void
  hex(): string
}

/** 单个分块经 JSON RPC 上传时的最小载荷。 */
export interface ImportUploadChunkPayload {
  index: number
  base64: string
  checksum?: string
}

/** 组装/校验所需的最小会话字段；传入完整 ImportUploadSession 时还会校验其中的整文件 CRC32。 */
export interface ImportUploadSessionBounds {
  size: number
  chunkSize: number
  chunkCount: number
  checksum?: string
}

export interface ImportUploadValidationMeta {
  fileName?: string
  mime?: string
  size?: number
  chunkSize?: number
  sourceMode?: ImportSourceMode
  uploadId?: string
  /** host 可指定比 42 MiB 更严格的上限；超过硬上限会报问题。 */
  maxBytes?: number
}

export interface ImportUploadProgress {
  uploadedChunks: number
  totalChunks: number
  uploadedBytes: number
  totalBytes: number
  /** 0–100，四舍五入保留两位小数；空文件（0 字节）视为 100。 */
  percent: number
}

// ---------------------------------------------------------------------------
// CRC32（IEEE 802.3，反射多项式 0xEDB88320）
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[i] = c >>> 0
  }
  return table
})()

function hex8(value: number): string {
  return (value >>> 0).toString(16).padStart(8, '0')
}

/** 以未取反的运行状态继续计算 CRC32，返回新的未取反状态（供整块与增量 API 共用）。 */
function crc32Update(state: number, bytes: Uint8Array, start: number, end: number): number {
  let crc = state
  for (let i = start; i < end; i += 1) {
    crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]!
  }
  return crc >>> 0
}

function crc32Range(bytes: Uint8Array, start: number, end: number): number {
  return (crc32Update(0xffffffff, bytes, start, end) ^ 0xffffffff) >>> 0
}

/**
 * 增量 CRC32：用于低内存流式读取（例如按 File.slice 一段段 update），无需把整文件读入内存。
 *
 * 语义：内部状态是未取反的运行值；hex() 返回 (state ^ 0xffffffff) >>> 0 的 8 位小写十六进制，
 * 是只读快照——调用 hex() 后仍可继续 update，可重复调用。按任意边界分段 update 的结果，
 * 与 crc32Hex(分段顺序拼接后的全部字节) 完全一致（空 update 不影响结果）。
 * 碰撞边界与 crc32Hex 相同：非密码学校验，只用于完整性，不防篡改。
 */
export function createCrc32(): Crc32 {
  let state = 0xffffffff
  return {
    update(bytes: Uint8Array): void {
      if (!(bytes instanceof Uint8Array)) throw new TypeError('createCrc32.update: bytes 必须是 Uint8Array')
      state = crc32Update(state, bytes, 0, bytes.length)
    },
    hex(): string {
      return hex8((state ^ 0xffffffff) >>> 0)
    },
  }
}

/**
 * 计算整块字节的 CRC32，返回 8 位小写十六进制（标准向量 "123456789" -> "cbf43926"）。
 * 等价的流式写法见 createCrc32。
 *
 * 碰撞边界：CRC32 是线性、非密码学校验，32 位空间下随机错误漏检率约 2^-32；
 * 样本量达到约 2^16 时存在生日碰撞，且攻击者可以轻易构造出同 CRC 的不同内容。
 * 因此它只用于传输完整性（截断、错序、重复、偶发位翻转），不能替代 SHA-256。
 */
export function crc32Hex(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('crc32Hex: bytes 必须是 Uint8Array')
  return hex8(crc32Range(bytes, 0, bytes.length))
}

// ---------------------------------------------------------------------------
// 纯 JS base64（无 atob/btoa/Buffer 依赖）
// ---------------------------------------------------------------------------

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const BASE64_CODES = new Uint8Array(64)
for (let i = 0; i < 64; i += 1) BASE64_CODES[i] = BASE64_ALPHABET.charCodeAt(i)

const BASE64_DECODE = new Int16Array(128).fill(-1)
for (let i = 0; i < 64; i += 1) BASE64_DECODE[BASE64_ALPHABET.charCodeAt(i)] = i

const ASCII_STRING_CHUNK = 0x8000

function asciiCodesToString(codes: Uint8Array): string {
  let out = ''
  for (let start = 0; start < codes.length; start += ASCII_STRING_CHUNK) {
    const piece = codes.subarray(start, Math.min(start + ASCII_STRING_CHUNK, codes.length))
    // 每批最多 0x8000 个参数，避免 String.fromCharCode(...arr) 的参数栈溢出。
    out += String.fromCharCode.apply(null, piece as unknown as number[])
  }
  return out
}

/** 只编码 bytes[start, end) 范围，返回新的 base64 字符串（不修改、不复制输入字节）。 */
function encodeBase64Range(bytes: Uint8Array, start: number, end: number): string {
  const length = end - start
  if (length === 0) return ''
  const out = new Uint8Array(Math.ceil(length / 3) * 4)
  let o = 0
  let i = start
  const fullEnd = start + Math.floor(length / 3) * 3
  for (; i < fullEnd; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!
    out[o++] = BASE64_CODES[(n >>> 18) & 0x3f]!
    out[o++] = BASE64_CODES[(n >>> 12) & 0x3f]!
    out[o++] = BASE64_CODES[(n >>> 6) & 0x3f]!
    out[o++] = BASE64_CODES[n & 0x3f]!
  }
  const remaining = end - i
  if (remaining === 1) {
    const n = bytes[i]! << 16
    out[o++] = BASE64_CODES[(n >>> 18) & 0x3f]!
    out[o++] = BASE64_CODES[(n >>> 12) & 0x3f]!
    out[o++] = 61
    out[o++] = 61
  } else if (remaining === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8)
    out[o++] = BASE64_CODES[(n >>> 18) & 0x3f]!
    out[o++] = BASE64_CODES[(n >>> 12) & 0x3f]!
    out[o++] = BASE64_CODES[(n >>> 6) & 0x3f]!
    out[o++] = 61
  }
  return asciiCodesToString(out)
}

function decodeBase64Char(code: number, context: string): number {
  if (code < 0 || code >= 128) throw new Error(`${context}: base64 含非法字符`)
  const value = BASE64_DECODE[code]!
  if (value < 0) throw new Error(`${context}: base64 含非法字符（只接受标准字母表，不含空白）`)
  return value
}

/**
 * 严格解码标准 base64：长度必须是 4 的倍数，填充只能在末尾且个数正确，
 * 填充位必须为零（非规范编码会被拒绝，避免同一内容有多种载荷）。
 */
function decodeBase64Strict(text: string, context: string): Uint8Array {
  const length = text.length
  if (length === 0) return new Uint8Array(0)
  if (length % 4 !== 0) throw new Error(`${context}: base64 长度 ${length} 不是 4 的倍数`)
  let padding = 0
  if (text.charCodeAt(length - 1) === 61) {
    padding = 1
    if (text.charCodeAt(length - 2) === 61) padding = 2
  }
  const out = new Uint8Array((length / 4) * 3 - padding)
  const groups = length / 4
  let o = 0
  for (let g = 0; g < groups; g += 1) {
    const base = g * 4
    const c0 = decodeBase64Char(text.charCodeAt(base), context)
    const c1 = decodeBase64Char(text.charCodeAt(base + 1), context)
    const c2Code = text.charCodeAt(base + 2)
    const c3Code = text.charCodeAt(base + 3)
    if (g === groups - 1 && padding > 0) {
      if (padding === 2) {
        if (c2Code !== 61 || c3Code !== 61) throw new Error(`${context}: base64 填充格式错误`)
        if ((c1 & 0x0f) !== 0) throw new Error(`${context}: base64 非规范（填充位不为零）`)
        out[o++] = (c0 << 2) | (c1 >>> 4)
      } else {
        if (c3Code !== 61) throw new Error(`${context}: base64 填充格式错误`)
        const c2 = decodeBase64Char(c2Code, context)
        if ((c2 & 0x03) !== 0) throw new Error(`${context}: base64 非规范（填充位不为零）`)
        out[o++] = (c0 << 2) | (c1 >>> 4)
        out[o++] = ((c1 & 0x0f) << 4) | (c2 >>> 2)
      }
    } else {
      const c2 = decodeBase64Char(c2Code, context)
      const c3 = decodeBase64Char(c3Code, context)
      out[o++] = (c0 << 2) | (c1 >>> 4)
      out[o++] = ((c1 & 0x0f) << 4) | (c2 >>> 2)
      out[o++] = ((c2 & 0x03) << 6) | c3
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// 元数据规范化与校验辅助
// ---------------------------------------------------------------------------

const UPLOAD_ID_RE = /^[A-Za-z0-9_-]{8,80}$/
const CHECKSUM_RE = /^[0-9a-fA-F]{8}$/
const MIME_RE = /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(?:\s*;[\x20-\x7e]*)?$/

function isImportSourceMode(value: unknown): value is ImportSourceMode {
  return value === 'auto' || value === 'page' || value === 'text'
}

/** MIME 规范化：trim 后需形如 type/subtype[; 参数]，否则回退为 application/octet-stream。 */
function normalizeImportMime(mime: unknown): string {
  if (typeof mime !== 'string') return DEFAULT_IMPORT_UPLOAD_MIME
  const trimmed = mime.trim()
  if (trimmed.length === 0 || trimmed.length > 200 || !MIME_RE.test(trimmed)) return DEFAULT_IMPORT_UPLOAD_MIME
  return trimmed
}

/**
 * 文件名安全提示（返回空数组表示通过）。
 * 只做协议层的安全/跨平台提示，不改变文件名、不访问文件系统。
 */
function importUploadFileNameIssues(fileName: unknown): string[] {
  if (typeof fileName !== 'string' || fileName.length === 0) return ['文件名为空']
  if (fileName.trim().length === 0) return ['文件名不能全是空白']
  const issues: string[] = []
  if (fileName.length > 255) issues.push('文件名超过 255 个字符')
  if (/[\u0000-\u001f\u007f]/.test(fileName)) issues.push('文件名包含控制字符')
  if (fileName.includes('/') || fileName.includes('\\')) issues.push('文件名包含路径分隔符')
  if (fileName === '.' || fileName === '..') issues.push('文件名不能是 . 或 ..')
  if (/[. ]$/.test(fileName)) issues.push('文件名不能以点或空格结尾（Windows 不兼容）')
  if (/[<>:"|?*]/.test(fileName)) issues.push('文件名包含 Windows 非法字符 <>:"|?*')
  const stem = fileName.split('.')[0]!.trim().toUpperCase()
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(stem)) issues.push('文件名是 Windows 保留设备名')
  return issues
}

/**
 * 规范化分块大小：向下对齐到 3 的倍数；超出 [3 KiB, 768 KiB] 或不是有限数字则抛错。
 * 例：4000 -> 3999，8192 -> 8190，undefined -> 384 KiB。
 */
export function normalizeImportUploadChunkSize(chunkSize?: number): number {
  if (chunkSize === undefined) return DEFAULT_IMPORT_UPLOAD_CHUNK_BYTES
  if (typeof chunkSize !== 'number' || !Number.isFinite(chunkSize)) {
    throw new TypeError('chunkSize 必须是有限数字')
  }
  const aligned = Math.floor(chunkSize / 3) * 3
  if (!Number.isFinite(aligned) || aligned < MIN_IMPORT_UPLOAD_CHUNK_BYTES || aligned > MAX_IMPORT_UPLOAD_CHUNK_BYTES) {
    throw new RangeError(`chunkSize ${chunkSize} 不在允许范围 ${MIN_IMPORT_UPLOAD_CHUNK_BYTES}–${MAX_IMPORT_UPLOAD_CHUNK_BYTES} 字节内（对齐到 3 的倍数后为 ${aligned}）`)
  }
  return aligned
}

function generateImportUploadId(): string {
  const cryptoApi = (globalThis as {
    crypto?: { randomUUID?: () => string; getRandomValues?: (array: Uint8Array) => Uint8Array }
  }).crypto
  if (cryptoApi) {
    try {
      if (typeof cryptoApi.randomUUID === 'function') return `up_${cryptoApi.randomUUID().replace(/-/g, '')}`
      if (typeof cryptoApi.getRandomValues === 'function') {
        const bytes = new Uint8Array(16)
        cryptoApi.getRandomValues(bytes)
        let hex = ''
        for (const byte of bytes) hex += byte.toString(16).padStart(2, '0')
        return `up_${hex}`
      }
    } catch {
      // 某些 WebView 的 crypto 存在但不可用，继续走非密码学回退。
    }
  }
  let random = ''
  for (let i = 0; i < 4; i += 1) random += Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0')
  return `up_${Date.now().toString(36)}${random}`
}

/** 校验并解析会话的边界字段；供 assemble / decode / progress 共用。 */
function resolveImportUploadSession(session: unknown, context: string): Required<Omit<ImportUploadSessionBounds, 'checksum'>> & { checksum?: string } {
  if (typeof session !== 'object' || session === null) throw new Error(`${context}: session 必须是对象`)
  const raw = session as Record<string, unknown>
  const size = raw.size
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
    throw new Error(`${context}: session.size 必须是非负安全整数`)
  }
  if (size > MAX_IMPORT_UPLOAD_BYTES) {
    throw new Error(`${context}: session.size ${size} 超过上限 ${MAX_IMPORT_UPLOAD_BYTES} 字节`)
  }
  const chunkSize = raw.chunkSize
  if (typeof chunkSize !== 'number' || !Number.isSafeInteger(chunkSize)) {
    throw new Error(`${context}: session.chunkSize 必须是整数`)
  }
  if (chunkSize % 3 !== 0) throw new Error(`${context}: session.chunkSize 必须是 3 的倍数（base64 对齐约束）`)
  if (chunkSize < MIN_IMPORT_UPLOAD_CHUNK_BYTES || chunkSize > MAX_IMPORT_UPLOAD_CHUNK_BYTES) {
    throw new Error(`${context}: session.chunkSize ${chunkSize} 超出允许范围 ${MIN_IMPORT_UPLOAD_CHUNK_BYTES}–${MAX_IMPORT_UPLOAD_CHUNK_BYTES} 字节`)
  }
  const chunkCount = raw.chunkCount
  if (typeof chunkCount !== 'number' || !Number.isSafeInteger(chunkCount) || chunkCount < 0) {
    throw new Error(`${context}: session.chunkCount 必须是非负整数`)
  }
  const expectedCount = Math.ceil(size / chunkSize)
  if (chunkCount !== expectedCount) {
    throw new Error(`${context}: session.chunkCount 应为 ${expectedCount}（size ${size} / chunkSize ${chunkSize}），实际为 ${chunkCount}`)
  }
  let checksum: string | undefined
  if (raw.checksum !== undefined) {
    if (typeof raw.checksum !== 'string' || !CHECKSUM_RE.test(raw.checksum)) {
      throw new Error(`${context}: session.checksum 必须是 8 位十六进制 CRC32`)
    }
    checksum = raw.checksum.toLowerCase()
  }
  return { size, chunkSize, chunkCount, checksum }
}

// ---------------------------------------------------------------------------
// 编码（客户端）
// ---------------------------------------------------------------------------

function assertImportUploadRange(bytes: Uint8Array, offset: number, length: number, context: string): void {
  if (!(bytes instanceof Uint8Array)) throw new TypeError(`${context}: bytes 必须是 Uint8Array`)
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError(`${context}: offset 必须是非负安全整数`)
  if (!Number.isSafeInteger(length) || length < 0) throw new RangeError(`${context}: length 必须是非负安全整数`)
  if (offset + length > bytes.length) {
    throw new RangeError(`${context}: 范围越界（offset ${offset} + length ${length} > bytes.length ${bytes.length}）`)
  }
  if (length > MAX_IMPORT_UPLOAD_CHUNK_BYTES) {
    throw new RangeError(`${context}: 单块长度 ${length} 超过上限 ${MAX_IMPORT_UPLOAD_CHUNK_BYTES} 字节`)
  }
}

/**
 * 编码 bytes[offset, offset + length) 为 base64 + CRC32。
 * 只分配「这一块」的输出（临时 ASCII 码数组 + 最终 base64 字符串），不产生整文件 base64。
 * 允许任意长度（调用方负责除末块外按 chunkSize 切块）；length 上限 768 KiB。
 */
export function encodeImportUploadChunk(bytes: Uint8Array, offset: number, length: number): { base64: string; checksum: string } {
  const context = 'encodeImportUploadChunk'
  assertImportUploadRange(bytes, offset, length, context)
  const end = offset + length
  return {
    base64: encodeBase64Range(bytes, offset, end),
    checksum: hex8(crc32Range(bytes, offset, end)),
  }
}

interface NormalizedImportUploadMeta {
  fileName: string
  mime: string
  uploadId: string
  chunkSize: number
}

function normalizeImportUploadMeta(meta: ImportUploadMeta, context: string): NormalizedImportUploadMeta {
  if (typeof meta !== 'object' || meta === null) throw new TypeError(`${context}: meta 必须是对象`)
  if (typeof meta.fileName !== 'string' || meta.fileName.trim().length === 0) throw new Error(`${context}: fileName 不能为空`)
  const fileName = meta.fileName.trim()
  const nameIssues = importUploadFileNameIssues(fileName)
  if (nameIssues.length > 0) throw new Error(`${context}: 文件名不安全：${nameIssues.join('；')}`)
  if (meta.sourceMode !== undefined && !isImportSourceMode(meta.sourceMode)) {
    throw new Error(`${context}: sourceMode 必须是 auto、page 或 text`)
  }
  if (meta.uploadId !== undefined && (typeof meta.uploadId !== 'string' || !UPLOAD_ID_RE.test(meta.uploadId))) {
    throw new Error(`${context}: uploadId 必须匹配 /^[A-Za-z0-9_-]{8,80}$/`)
  }
  return {
    fileName,
    mime: normalizeImportMime(meta.mime),
    uploadId: meta.uploadId ?? generateImportUploadId(),
    chunkSize: normalizeImportUploadChunkSize(meta.chunkSize),
  }
}

function assertImportUploadSize(size: unknown, context: string): number {
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
    throw new Error(`${context}: size 必须是非负安全整数`)
  }
  if (size > MAX_IMPORT_UPLOAD_BYTES) {
    throw new Error(`${context}: 文件大小 ${size} 字节超过上限 ${MAX_IMPORT_UPLOAD_BYTES} 字节`)
  }
  return size
}

function finalizeImportUploadSession(normalized: NormalizedImportUploadMeta, size: number, checksum: string): ImportUploadSession {
  return {
    uploadId: normalized.uploadId,
    fileName: normalized.fileName,
    mime: normalized.mime,
    size,
    chunkSize: normalized.chunkSize,
    chunkCount: Math.ceil(size / normalized.chunkSize),
    checksum: checksum.toLowerCase(),
  }
}

function buildImportUploadSessionFromBytes(bytes: Uint8Array, meta: ImportUploadMeta, context: string): ImportUploadSession {
  if (!(bytes instanceof Uint8Array)) throw new TypeError(`${context}: bytes 必须是 Uint8Array`)
  // 先校验 meta，再扫描整文件算 CRC，避免非法请求白扫大文件。
  const normalized = normalizeImportUploadMeta(meta, context)
  const size = assertImportUploadSize(bytes.length, context)
  return finalizeImportUploadSession(normalized, size, crc32Hex(bytes))
}

/**
 * 只生成 uploadId / 文件元数据 / 整文件 CRC32 的会话（不生成任何分块 base64）。
 * Android 低内存客户端推荐路径：先调用本函数拿 session，再对每个 index 调用
 * encodeImportUploadChunk(bytes, index * chunkSize, size) 并立刻发送、释放引用。
 * 若连整文件 bytes 都不想持有，改用 createCrc32 + createImportUploadSessionFromSummary 流式构造会话。
 * 注意：sourceMode 不进入 ImportUploadSession，由 host 在规划阶段单独保存。
 */
export function createImportUploadSession(bytes: Uint8Array, meta: ImportUploadMeta): ImportUploadSession {
  return buildImportUploadSessionFromBytes(bytes, meta, 'createImportUploadSession')
}

/**
 * 真流式客户端的会话入口：用 createCrc32 按 File.slice 逐段算出整文件 CRC32 与文件大小后，
 * 直接以 { size, checksum } 构造会话，无需把整个文件读入内存或生成整文件 base64。
 * 校验/规范化与 createImportUploadSession 一致（checksum 接受大小写十六进制并规范为小写）。
 * 典型两遍流程：
 *   1) 第一遍流式读文件：crc.update(new Uint8Array(await file.slice(offset, offset + chunkSize).arrayBuffer()))，
 *      循环得到 crc.hex() 与本函数生成的 session，先发 begin(session)；
 *   2) 第二遍按 session.chunkSize 逐块 File.slice -> Uint8Array -> encodeImportUploadChunk -> 发送，
 *      每块发出后即可释放；host 用 decodeImportUploadChunk 逐块落盘，最后 assembleImportUploadChunks 校验。
 */
export function createImportUploadSessionFromSummary(summary: ImportUploadSummary, meta: ImportUploadMeta): ImportUploadSession {
  const context = 'createImportUploadSessionFromSummary'
  if (typeof summary !== 'object' || summary === null) throw new TypeError(`${context}: summary 必须是 { size, checksum } 对象`)
  const normalized = normalizeImportUploadMeta(meta, context)
  const size = assertImportUploadSize(summary.size, context)
  if (typeof summary.checksum !== 'string' || !CHECKSUM_RE.test(summary.checksum)) {
    throw new Error(`${context}: checksum 必须是 8 位十六进制 CRC32（可用 createCrc32 增量计算）`)
  }
  return finalizeImportUploadSession(normalized, size, summary.checksum)
}

/**
 * 规划一次分块上传，返回会话与分块列表。
 *
 * 内存说明：chunks[i].base64 / checksum 是惰性 getter（每次访问重新计算、不缓存），
 * 只有访问某个块时才临时编码该块（默认 384 KiB -> 约 512 KiB 字符串），
 * 因此按顺序逐块发送时不会同时持有整文件 base64；代价是重复访问同一 chunk 会重新编码，
 * 且调用方在消费期间不得修改 bytes（改了会与 session.checksum 不一致）。
 * 需要完全物化的普通对象时，对单个 chunk 做 { ...chunk } 或调用 encodeImportUploadChunk。
 * 低内存/流式集成（不必持有整文件 bytes）：createCrc32 + createImportUploadSessionFromSummary +
 * encodeImportUploadChunk；或 createImportUploadSession + encodeImportUploadChunk。
 */
export function planImportUpload(bytes: Uint8Array, meta: ImportUploadMeta): ImportUploadPlan {
  const session = buildImportUploadSessionFromBytes(bytes, meta, 'planImportUpload')
  const chunks: ImportUploadChunk[] = []
  for (let index = 0; index < session.chunkCount; index += 1) {
    const offset = index * session.chunkSize
    const size = Math.min(session.chunkSize, session.size - offset)
    chunks.push({
      index,
      offset,
      size,
      get base64(): string {
        return encodeBase64Range(bytes, offset, offset + size)
      },
      get checksum(): string {
        return hex8(crc32Range(bytes, offset, offset + size))
      },
    })
  }
  return { session, chunks }
}

// ---------------------------------------------------------------------------
// 校验 / 组装（host 侧，也可用于测试）
// ---------------------------------------------------------------------------

/**
 * 校验并解码单个分块载荷：索引范围、base64 严格编码与期望长度（防超长/截断）、可选 CRC32。
 * 不做重复/缺失检查（由 assembleImportUploadChunks 负责），适合 host 每收到一块就落盘。
 */
export function decodeImportUploadChunk(chunk: ImportUploadChunkPayload, session: ImportUploadSessionBounds): Uint8Array {
  const context = 'decodeImportUploadChunk'
  const bounds = resolveImportUploadSession(session, context)
  if (typeof chunk !== 'object' || chunk === null) throw new Error(`${context}: 分块必须是对象`)
  const raw = chunk as unknown as Record<string, unknown>
  const index = raw.index
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= bounds.chunkCount) {
    throw new Error(`${context}: 分块索引无效：${String(index)}（应为 0–${Math.max(0, bounds.chunkCount - 1)} 的整数）`)
  }
  const chunkOffset = index * bounds.chunkSize
  const expectedSize = Math.min(bounds.chunkSize, bounds.size - chunkOffset)
  const base64 = raw.base64
  if (typeof base64 !== 'string') throw new Error(`${context}: 分块 ${index} 缺少 base64 字符串`)
  const expectedBase64Length = Math.ceil(expectedSize / 3) * 4
  if (base64.length !== expectedBase64Length) {
    throw new Error(`${context}: 分块 ${index} 的 base64 长度 ${base64.length} 应为 ${expectedBase64Length}（对应 ${expectedSize} 字节），疑似截断或超长`)
  }
  const checksum = raw.checksum
  if (checksum !== undefined && (typeof checksum !== 'string' || !CHECKSUM_RE.test(checksum))) {
    throw new Error(`${context}: 分块 ${index} 的 checksum 格式无效（应为 8 位十六进制 CRC32）`)
  }
  const bytes = decodeBase64Strict(base64, `${context}: 分块 ${index}`)
  if (bytes.length !== expectedSize) {
    throw new Error(`${context}: 分块 ${index} 解码后长度 ${bytes.length} 与期望 ${expectedSize} 不符`)
  }
  if (typeof checksum === 'string') {
    const actual = hex8(crc32Range(bytes, 0, bytes.length))
    const declared = checksum.toLowerCase()
    if (actual !== declared) throw new Error(`${context}: 分块 ${index} CRC32 校验失败（声明 ${declared}，实际 ${actual}）`)
  }
  return bytes
}

/**
 * 组装完整字节。chunks 可任意顺序；要求索引齐全且不重复、每块长度与 session 推导一致、
 * base64 规范且（若提供）CRC32 匹配；session 带 checksum 时还会校验整文件 CRC32。
 * 保护：session.size ≤ 42 MiB、chunkSize ∈ [3 KiB, 768 KiB] 且为 3 的倍数、chunkCount 一致、
 * 每块 base64 长度严格等于期望值（超长/截断在解码前即被拒绝）。
 */
export function assembleImportUploadChunks(
  chunks: ReadonlyArray<ImportUploadChunkPayload>,
  session: ImportUploadSessionBounds,
): Uint8Array {
  const context = 'assembleImportUploadChunks'
  const bounds = resolveImportUploadSession(session, context)
  if (!Array.isArray(chunks)) throw new TypeError(`${context}: chunks 必须是分块数组`)
  if (chunks.length !== bounds.chunkCount) {
    throw new Error(`${context}: 分块数量不匹配（缺失或多余）：期望 ${bounds.chunkCount}，实际 ${chunks.length}`)
  }
  const seen = new Uint8Array(bounds.chunkCount)
  const result = new Uint8Array(bounds.size)
  for (let position = 0; position < chunks.length; position += 1) {
    const item = chunks[position] as unknown
    if (typeof item !== 'object' || item === null) throw new Error(`${context}: 第 ${position} 个分块不是对象`)
    const index = (item as { index?: unknown }).index
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= bounds.chunkCount) {
      throw new Error(`${context}: 分块索引无效：${String(index)}（应为 0–${bounds.chunkCount - 1} 的整数）`)
    }
    if (seen[index]) throw new Error(`${context}: 分块索引重复：${index}`)
    const bytes = decodeImportUploadChunk(item as ImportUploadChunkPayload, bounds)
    result.set(bytes, index * bounds.chunkSize)
    seen[index] = 1
  }
  for (let index = 0; index < bounds.chunkCount; index += 1) {
    if (!seen[index]) throw new Error(`${context}: 缺少分块 ${index}`)
  }
  if (bounds.checksum !== undefined) {
    const actual = hex8(crc32Range(result, 0, result.length))
    if (actual !== bounds.checksum) {
      throw new Error(`${context}: 整文件 CRC32 校验失败（期望 ${bounds.checksum}，实际 ${actual}）`)
    }
  }
  return result
}

/**
 * 校验一个上传会话并返回问题列表（空数组 = 通过）。不会抛错，可用于校验来自客户端的不可信 JSON。
 * 检查：字段类型与范围、chunkCount 与 size/chunkSize 一致、checksum 格式、文件名安全提示；
 * meta 中提供的 fileName/mime/size/chunkSize/sourceMode/uploadId 还需与会话一致（chunkSize 按向下对齐后比较）。
 * 注意：文件名问题属于安全提示，host 可据此拒绝，但本函数不判断业务上是否接受该文件类型。
 */
export function validateImportUploadSession(session: ImportUploadSession, meta: ImportUploadValidationMeta = {}): string[] {
  if (typeof session !== 'object' || session === null) return ['上传会话必须是对象']
  const issues: string[] = []
  const raw = session as unknown as Record<string, unknown>
  const metaRaw = (typeof meta === 'object' && meta !== null ? meta : {}) as Record<string, unknown>

  const uploadId = raw.uploadId
  if (typeof uploadId !== 'string' || !UPLOAD_ID_RE.test(uploadId)) {
    issues.push('uploadId 缺失或格式非法（应为 8–80 位字母、数字、下划线或连字符）')
  }
  const fileName = raw.fileName
  for (const issue of importUploadFileNameIssues(fileName)) issues.push(`文件名不安全：${issue}`)

  const mime = raw.mime
  if (typeof mime !== 'string' || normalizeImportMime(mime) !== mime) {
    issues.push(`mime 无效或未规范化（应为 type/subtype[; 参数]，默认 ${DEFAULT_IMPORT_UPLOAD_MIME}）`)
  }

  let maxBytes = MAX_IMPORT_UPLOAD_BYTES
  if (metaRaw.maxBytes !== undefined) {
    const value = metaRaw.maxBytes
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
      issues.push('meta.maxBytes 必须是正整数')
    } else if (value > MAX_IMPORT_UPLOAD_BYTES) {
      issues.push(`meta.maxBytes ${value} 超过硬上限 ${MAX_IMPORT_UPLOAD_BYTES} 字节`)
    } else {
      maxBytes = value
    }
  }

  const size = raw.size
  const sizeValid = typeof size === 'number' && Number.isSafeInteger(size) && size >= 0
  let checkedSize: number | undefined
  if (!sizeValid) issues.push('size 必须是非负安全整数')
  else {
    checkedSize = size
    if (size > maxBytes) issues.push(`文件大小 ${size} 字节超过上限 ${maxBytes} 字节`)
  }

  const chunkSize = raw.chunkSize
  let checkedChunkSize: number | undefined
  if (typeof chunkSize !== 'number' || !Number.isSafeInteger(chunkSize)) {
    issues.push('chunkSize 必须是整数')
  } else if (chunkSize % 3 !== 0) {
    issues.push('chunkSize 必须是 3 的倍数（base64 对齐约束）')
  } else if (chunkSize < MIN_IMPORT_UPLOAD_CHUNK_BYTES || chunkSize > MAX_IMPORT_UPLOAD_CHUNK_BYTES) {
    issues.push(`chunkSize ${chunkSize} 超出允许范围 ${MIN_IMPORT_UPLOAD_CHUNK_BYTES}–${MAX_IMPORT_UPLOAD_CHUNK_BYTES} 字节`)
  } else {
    checkedChunkSize = chunkSize
  }

  const chunkCount = raw.chunkCount
  const chunkCountValid = typeof chunkCount === 'number' && Number.isSafeInteger(chunkCount) && chunkCount >= 0
  if (!chunkCountValid) {
    issues.push('chunkCount 必须是非负整数')
  } else if (checkedSize !== undefined && checkedChunkSize !== undefined) {
    const expectedCount = Math.ceil(checkedSize / checkedChunkSize)
    if (chunkCount !== expectedCount) {
      issues.push(`chunkCount 应为 ${expectedCount}（size ${checkedSize} / chunkSize ${checkedChunkSize}），实际为 ${chunkCount}`)
    }
  }

  const checksum = raw.checksum
  if (typeof checksum !== 'string' || !CHECKSUM_RE.test(checksum)) {
    issues.push('checksum 必须是 8 位十六进制 CRC32（整文件校验锚点）')
  }

  if (metaRaw.fileName !== undefined) {
    if (typeof metaRaw.fileName !== 'string') issues.push('meta.fileName 必须是字符串')
    else if (metaRaw.fileName.trim() !== fileName) issues.push('会话文件名与 meta.fileName 不一致')
  }
  if (metaRaw.mime !== undefined) {
    if (typeof metaRaw.mime !== 'string') issues.push('meta.mime 必须是字符串')
    else if (normalizeImportMime(metaRaw.mime) !== mime) issues.push('会话 mime 与 meta.mime 不一致')
  }
  if (metaRaw.size !== undefined) {
    if (typeof metaRaw.size !== 'number' || !Number.isSafeInteger(metaRaw.size) || metaRaw.size < 0) {
      issues.push('meta.size 必须是非负整数')
    } else if (metaRaw.size !== size) {
      issues.push(`会话 size ${String(size)} 与 meta.size ${metaRaw.size} 不一致`)
    }
  }
  if (metaRaw.chunkSize !== undefined) {
    const value = metaRaw.chunkSize
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      issues.push('meta.chunkSize 必须是有限数字')
    } else {
      const corrected = Math.floor(value / 3) * 3
      if (corrected < MIN_IMPORT_UPLOAD_CHUNK_BYTES || corrected > MAX_IMPORT_UPLOAD_CHUNK_BYTES) {
        issues.push(`meta.chunkSize ${value} 超出允许范围 ${MIN_IMPORT_UPLOAD_CHUNK_BYTES}–${MAX_IMPORT_UPLOAD_CHUNK_BYTES} 字节`)
      } else if (corrected !== chunkSize) {
        issues.push(`会话 chunkSize ${String(chunkSize)} 与 meta.chunkSize ${value}（向下对齐为 ${corrected}）不一致`)
      }
    }
  }
  if (metaRaw.uploadId !== undefined && metaRaw.uploadId !== uploadId) issues.push('会话 uploadId 与 meta.uploadId 不一致')
  if (metaRaw.sourceMode !== undefined && !isImportSourceMode(metaRaw.sourceMode)) {
    issues.push('meta.sourceMode 必须是 auto、page 或 text')
  }
  return issues
}

// ---------------------------------------------------------------------------
// 进度（客户端 UI / host 断点续传）
// ---------------------------------------------------------------------------

/**
 * 根据「已确认收到的分块索引」计算进度。可乱序、可重复、可包含非法索引（忽略）；
 * 按块字节数加权（最后一块可能更小），不使用「最大 index」推断，避免乱序/重传时高估进度。
 * percent 保留两位小数；0 字节文件视为 100。进度只依赖已确认索引，重传同一块不会重复计数。
 */
export function computeImportUploadProgress(
  session: Pick<ImportUploadSession, 'size' | 'chunkSize' | 'chunkCount'>,
  receivedChunkIndices: Iterable<number>,
): ImportUploadProgress {
  const context = 'computeImportUploadProgress'
  const { size, chunkSize, chunkCount } = resolveImportUploadSession(session, context)
  const source = receivedChunkIndices as unknown
  if (
    source === null || source === undefined || typeof source === 'string'
    || typeof (source as { [Symbol.iterator]?: unknown })[Symbol.iterator] !== 'function'
  ) {
    throw new TypeError(`${context}: receivedChunkIndices 必须是分块索引的可迭代集合（如数组或 Set）`)
  }
  const seen = new Uint8Array(chunkCount)
  let uploadedChunks = 0
  let uploadedBytes = 0
  for (const index of source as Iterable<number>) {
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= chunkCount || seen[index]) continue
    seen[index] = 1
    uploadedChunks += 1
    uploadedBytes += Math.min(chunkSize, size - index * chunkSize)
  }
  const percent = size === 0 ? 100 : Math.min(100, Math.round((uploadedBytes / size) * 10000) / 100)
  return { uploadedChunks, totalChunks: chunkCount, uploadedBytes, totalBytes: size, percent }
}
