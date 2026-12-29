import fs from 'node:fs'
import path from 'node:path'
import { crc32Hex, decodeImportUploadChunk, DEFAULT_IMPORT_UPLOAD_CHUNK_BYTES, DEFAULT_IMPORT_UPLOAD_MIME, MAX_IMPORT_UPLOAD_BYTES, MAX_IMPORT_UPLOAD_CHUNK_BYTES, MAX_IMPORT_UPLOAD_CHUNKS, MIN_IMPORT_UPLOAD_CHUNK_BYTES } from '../shared/import-upload.ts'
import type { ImportSourceMode } from '../shared/types.ts'

const UPLOAD_ID_RE = /^[A-Za-z0-9_-]{8,80}$/
const CHECKSUM_RE = /^[0-9a-f]{8}$/
const STALE_UPLOAD_MS = 24 * 60 * 60 * 1000

interface StoredUploadMeta {
  uploadId: string
  fileName: string
  mime: string
  size: number
  chunkSize: number
  chunkCount: number
  sourceMode: ImportSourceMode
  createdAt: number
}

export interface ImportUploadChunkInput {
  uploadId: string
  index: number
  base64: string
  checksum?: string
  fileName?: string
  mime?: string
  size?: number
  chunkSize?: number
  chunkCount?: number
  sourceMode?: ImportSourceMode
}

export interface ImportUploadChunkResult {
  uploadId: string
  index: number
  received: number
  chunkCount: number
  complete: boolean
}

export interface ConsumedImportUpload {
  fileName: string
  mime: string
  sourceMode: ImportSourceMode
  size: number
  buffer: Buffer
}

function normalizedMime(value: unknown): string {
  const mime = String(value ?? '').split(';')[0]!.trim().toLowerCase()
  return mime || DEFAULT_IMPORT_UPLOAD_MIME
}

function validSourceMode(value: unknown): ImportSourceMode {
  return value === 'page' || value === 'text' ? value : 'auto'
}

function positiveInt(value: unknown): number | undefined {
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

/**
 * Server-side staging for low-memory mobile imports.
 * Every chunk is decoded and CRC-checked before it is written; complete uploads are
 * verified once more (size + optional whole-file CRC) before the import starts.
 */
export class ImportUploadStore {
  private readonly root: string
  private lastCleanup = 0

  constructor(dataDir: string) {
    this.root = path.join(dataDir, 'import-uploads')
  }

  private uploadDir(uploadId: string): string {
    if (!UPLOAD_ID_RE.test(uploadId)) throw new Error('上传会话 ID 格式非法。')
    return path.join(this.root, uploadId)
  }

  private metaPath(uploadId: string): string {
    return path.join(this.uploadDir(uploadId), 'meta.json')
  }

  private partPath(uploadId: string, index: number): string {
    return path.join(this.uploadDir(uploadId), `part-${String(index).padStart(6, '0')}.bin`)
  }

  private readMeta(uploadId: string): StoredUploadMeta | null {
    try {
      const raw = JSON.parse(fs.readFileSync(this.metaPath(uploadId), 'utf8'))
      if (!raw || typeof raw !== 'object') return null
      return raw as StoredUploadMeta
    } catch {
      return null
    }
  }

  private countReceived(uploadId: string, chunkCount: number): number {
    let received = 0
    try {
      for (let i = 0; i < chunkCount; i += 1) {
        if (fs.existsSync(this.partPath(uploadId, i))) received += 1
      }
    } catch { /* unreadable directory: caller still gets an honest count */ }
    return received
  }

  private buildMeta(input: ImportUploadChunkInput): StoredUploadMeta {
    const uploadId = String(input.uploadId ?? '').trim()
    this.uploadDir(uploadId)
    const fileName = String(input.fileName ?? '').trim()
    if (!fileName) throw new Error('分块上传缺少文件名。')
    if (fileName.length > 255) throw new Error('文件名过长（最多 255 个字符）。')
    const size = positiveInt(input.size)
    if (!size || size > MAX_IMPORT_UPLOAD_BYTES) throw new Error(`文件大小必须为 1–${MAX_IMPORT_UPLOAD_BYTES} 字节。`)
    const chunkSize = positiveInt(input.chunkSize) ?? DEFAULT_IMPORT_UPLOAD_CHUNK_BYTES
    if (chunkSize < MIN_IMPORT_UPLOAD_CHUNK_BYTES || chunkSize > MAX_IMPORT_UPLOAD_CHUNK_BYTES || chunkSize % 3 !== 0) {
      throw new Error('分块大小非法：需要 3 的倍数且在允许范围内。')
    }
    const chunkCount = Math.ceil(size / chunkSize)
    if (chunkCount < 1 || chunkCount > MAX_IMPORT_UPLOAD_CHUNKS) throw new Error('分块数量超出上限。')
    if (input.chunkCount !== undefined && Number(input.chunkCount) !== chunkCount) {
      throw new Error(`分块数量与文件大小不一致（期望 ${chunkCount}，收到 ${String(input.chunkCount)}）。`)
    }
    return {
      uploadId, fileName,
      mime: normalizedMime(input.mime),
      size, chunkSize, chunkCount,
      sourceMode: validSourceMode(input.sourceMode),
      createdAt: Date.now(),
    }
  }

  private assertSameMeta(stored: StoredUploadMeta, next: StoredUploadMeta): void {
    for (const key of ['fileName', 'mime', 'size', 'chunkSize', 'chunkCount', 'sourceMode'] as const) {
      if (stored[key] !== next[key]) {
        throw new Error(`上传会话元数据不一致：${key} 与首个分块不同，请重新开始上传。`)
      }
    }
  }

  /** Delete abandoned partial uploads so mobile retries do not leak disk space. */
  cleanupStale(now = Date.now()): number {
    let removed = 0
    let names: string[] = []
    try { names = fs.readdirSync(this.root) } catch { return 0 }
    for (const name of names) {
      if (!UPLOAD_ID_RE.test(name)) continue
      const dir = path.join(this.root, name)
      try {
        const stat = fs.statSync(dir)
        if (now - stat.mtimeMs > STALE_UPLOAD_MS) {
          fs.rmSync(dir, { recursive: true, force: true })
          removed += 1
        }
      } catch { /* another cleanup may have removed it */ }
    }
    return removed
  }

  acceptChunk(input: ImportUploadChunkInput): ImportUploadChunkResult {
    const now = Date.now()
    if (now - this.lastCleanup > 60 * 60 * 1000) {
      this.cleanupStale(now)
      this.lastCleanup = now
    }
    const uploadId = String(input.uploadId ?? '').trim()
    const dir = this.uploadDir(uploadId)
    let meta = this.readMeta(uploadId)
    let isNew = false
    if (!meta) {
      meta = this.buildMeta(input)
      isNew = true
    } else if (input.fileName !== undefined || input.size !== undefined || input.chunkCount !== undefined) {
      this.assertSameMeta(meta, this.buildMeta({ ...input, uploadId }))
    }
    const index = Number(input.index)
    if (!Number.isInteger(index) || index < 0 || index >= meta.chunkCount) {
      throw new Error(`分块序号无效：${String(input.index)}（应为 0–${meta.chunkCount - 1}）。`)
    }
    const checksum = input.checksum === undefined ? undefined : String(input.checksum).trim().toLowerCase()
    if (checksum !== undefined && !CHECKSUM_RE.test(checksum)) throw new Error('分块校验和格式无效。')
    const bytes = decodeImportUploadChunk(
      { index, base64: String(input.base64 ?? ''), ...(checksum ? { checksum } : {}) },
      { size: meta.size, chunkSize: meta.chunkSize, chunkCount: meta.chunkCount },
    )
    // Only create the staging directory after the first chunk has passed all validation.
    if (isNew) {
      fs.mkdirSync(dir, { recursive: true })
      const tmp = `${this.metaPath(uploadId)}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(meta))
      fs.renameSync(tmp, this.metaPath(uploadId))
    }
    const part = this.partPath(uploadId, index)
    const tmp = `${part}.tmp`
    fs.writeFileSync(tmp, Buffer.from(bytes))
    fs.renameSync(tmp, part)
    const received = this.countReceived(uploadId, meta.chunkCount)
    return { uploadId, index, received, chunkCount: meta.chunkCount, complete: received === meta.chunkCount }
  }

  /**
   * Assemble and consume an upload. The whole-file CRC is optional because older clients
   * only send per-chunk CRCs; when supplied it must match.
   */
  consume(uploadId: string, uploadChecksum?: string): ConsumedImportUpload {
    const meta = this.readMeta(uploadId)
    if (!meta) throw new Error('上传会话不存在或已过期，请重新上传文件。')
    const chunks: Buffer[] = []
    for (let i = 0; i < meta.chunkCount; i += 1) {
      const part = this.partPath(uploadId, i)
      let bytes: Buffer
      try { bytes = fs.readFileSync(part) } catch { throw new Error(`上传尚未完成：缺少第 ${i + 1}/${meta.chunkCount} 块。`) }
      const expectedSize = Math.min(meta.chunkSize, meta.size - i * meta.chunkSize)
      if (bytes.length !== expectedSize) throw new Error(`上传分块 ${i} 长度异常，请重新上传。`)
      chunks.push(bytes)
    }
    const buffer = Buffer.concat(chunks, meta.size)
    if (buffer.length !== meta.size) throw new Error('上传文件大小与声明不一致，请重新上传。')
    const declared = String(uploadChecksum ?? '').trim().toLowerCase()
    if (declared) {
      if (!CHECKSUM_RE.test(declared)) throw new Error('整文件校验和格式无效。')
      const actual = crc32Hex(buffer)
      if (actual !== declared) throw new Error('整文件校验失败，上传内容可能损坏，请重新上传。')
    }
    return { fileName: meta.fileName, mime: meta.mime, sourceMode: meta.sourceMode, size: meta.size, buffer }
  }

  remove(uploadId: string): boolean {
    const dir = this.uploadDir(uploadId)
    if (!fs.existsSync(dir)) return false
    fs.rmSync(dir, { recursive: true, force: true })
    return true
  }

  cancel(uploadId: string): boolean {
    return this.remove(uploadId)
  }
}
