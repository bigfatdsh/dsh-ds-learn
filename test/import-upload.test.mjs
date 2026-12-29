import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { crc32 as nodeCrc32 } from 'node:zlib'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_IMPORT_UPLOAD_CHUNK_BYTES,
  DEFAULT_IMPORT_UPLOAD_MIME,
  MAX_IMPORT_UPLOAD_BYTES,
  MAX_IMPORT_UPLOAD_CHUNK_BYTES,
  MAX_IMPORT_UPLOAD_CHUNKS,
  MIN_IMPORT_UPLOAD_CHUNK_BYTES,
  assembleImportUploadChunks,
  computeImportUploadProgress,
  createCrc32,
  createImportUploadSessionFromSummary,
  crc32Hex,
  createImportUploadSession,
  decodeImportUploadChunk,
  encodeImportUploadChunk,
  normalizeImportUploadChunkSize,
  planImportUpload,
  validateImportUploadSession,
} from '../src/shared/import-upload.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SOURCE_PATH = path.join(HERE, '../src/shared/import-upload.ts')
const LARGE_SIZE = 2 * 1024 * 1024 + 12_345
const LARGE_BYTES = new Uint8Array(randomBytes(LARGE_SIZE))
const LARGE_CHUNKS = Math.ceil(LARGE_SIZE / DEFAULT_IMPORT_UPLOAD_CHUNK_BYTES)
const LARGE_ID = 'up_large_fixture_0001'

function planLarge(overrides = {}) {
  return planImportUpload(LARGE_BYTES, {
    fileName: '高等数学 讲义.pdf',
    mime: 'application/pdf',
    uploadId: LARGE_ID,
    ...overrides,
  })
}

/** 把惰性 getter 的分块物化为普通对象（模拟 JSON RPC 里可序列化的载荷）。 */
function plainChunks(plan) {
  return plan.chunks.map(chunk => ({
    index: chunk.index,
    offset: chunk.offset,
    size: chunk.size,
    base64: chunk.base64,
    checksum: chunk.checksum,
  }))
}

function assertBytesEqual(actual, expected) {
  assert.equal(actual.length, expected.length, 'byte length differs')
  assert.ok(Buffer.from(actual).equals(Buffer.from(expected)), 'bytes differ')
}

function expectedPercent(uploadedBytes, totalBytes) {
  return totalBytes === 0 ? 100 : Math.round((uploadedBytes / totalBytes) * 10000) / 100
}

test('crc32Hex matches the standard vector and Node zlib across >2 MiB of random bytes', () => {
  assert.equal(crc32Hex(new TextEncoder().encode('123456789')), 'cbf43926')
  assert.equal(crc32Hex(new Uint8Array(0)), '00000000')
  for (const length of [1, 2, 3, 4, 5, 6, 7, 255, 4096]) {
    const bytes = new Uint8Array(randomBytes(length))
    assert.equal(
      crc32Hex(bytes),
      (nodeCrc32(bytes) >>> 0).toString(16).padStart(8, '0'),
      `crc mismatch at length ${length}`,
    )
  }
  assert.equal(crc32Hex(LARGE_BYTES), (nodeCrc32(LARGE_BYTES) >>> 0).toString(16).padStart(8, '0'))

  // 支持带 byteOffset 的视图，不依赖底层 buffer 的起始位置。
  const backing = new Uint8Array(20)
  backing.set(new TextEncoder().encode('123456789'), 5)
  assert.equal(crc32Hex(backing.subarray(5, 14)), 'cbf43926')

  assert.throws(() => crc32Hex('123456789'), TypeError)
  assert.throws(() => crc32Hex([1, 2, 3]), TypeError)
})

test('createCrc32 computes CRC32 incrementally across arbitrary slices, empty updates and views', () => {
  const vector = new TextEncoder().encode('123456789')
  const empty = createCrc32()
  assert.equal(empty.hex(), '00000000')

  const oneByOne = createCrc32()
  for (const byte of vector) oneByOne.update(new Uint8Array([byte]))
  assert.equal(oneByOne.hex(), 'cbf43926')
  assert.equal(oneByOne.hex(), 'cbf43926', 'hex() can be read repeatedly')

  const split = createCrc32()
  assert.equal(split.update(new Uint8Array(0)), undefined)
  split.update(vector.subarray(0, 4))
  split.update(new Uint8Array(0))
  split.update(vector.subarray(4))
  assert.equal(split.hex(), 'cbf43926')

  // hex() 是只读快照，不是 finalize：调用后仍可继续 update。
  const snapshot = createCrc32()
  snapshot.update(vector.subarray(0, 4))
  assert.equal(snapshot.hex(), crc32Hex(vector.subarray(0, 4)))
  snapshot.update(vector.subarray(4))
  assert.equal(snapshot.hex(), crc32Hex(vector))

  // 独立实例互不影响。
  const a = createCrc32()
  const b = createCrc32()
  a.update(vector.subarray(0, 3))
  b.update(vector.subarray(3))
  assert.notEqual(a.hex(), b.hex())
  a.update(vector.subarray(3))
  assert.equal(a.hex(), 'cbf43926')
  assert.equal(b.hex(), crc32Hex(vector.subarray(3)))

  // >2 MiB 随机字节：按不等长切片（含空片）流式 update，结果与 crc32Hex/zlib 一致。
  const stream = createCrc32()
  let position = 0
  const boundaries = [0, 1, 2, 3, 17, 8191, 8192, 65_537, 393_216, LARGE_SIZE - 100]
  for (const end of boundaries.slice(1)) {
    stream.update(LARGE_BYTES.subarray(position, end))
    position = end
  }
  // 最后 100 字节放在带 byteOffset 的独立视图里传入。
  const backing = new Uint8Array(120)
  backing.set(LARGE_BYTES.subarray(position), 10)
  const tailView = backing.subarray(10, 10 + (LARGE_SIZE - position))
  assert.equal(tailView.byteOffset, 10)
  stream.update(tailView)
  assert.equal(position + tailView.length, LARGE_SIZE)
  assert.equal(stream.hex(), crc32Hex(LARGE_BYTES))
  assert.equal(stream.hex(), (nodeCrc32(LARGE_BYTES) >>> 0).toString(16).padStart(8, '0'))

  // 非法输入抛 TypeError，且不污染已有状态。
  const guarded = createCrc32()
  guarded.update(vector.subarray(0, 4))
  assert.throws(() => guarded.update('12345'), TypeError)
  assert.throws(() => guarded.update([1, 2, 3]), TypeError)
  assert.throws(() => guarded.update(null), TypeError)
  assert.equal(guarded.hex(), crc32Hex(vector.subarray(0, 4)))
  guarded.update(vector.subarray(4))
  assert.equal(guarded.hex(), 'cbf43926')
})

test('the shared module uses no Node builtin imports, require, atob/btoa or Buffer', () => {
  const source = fs.readFileSync(SOURCE_PATH, 'utf8')
  assert.doesNotMatch(source, /^\s*import\b[^\n]*\bfrom\s+['"]node:/m)
  assert.doesNotMatch(source, /^\s*import\b[^\n]*\bfrom\s+['"](?:crypto|zlib|buffer|fs)['"]/m)
  assert.doesNotMatch(source, /\brequire\s*\(/)
  assert.doesNotMatch(source, /\b(?:atob|btoa|Buffer)\s*[.(]/)
})

test('planImportUpload plans a >2 MiB file with bounded chunks and round-trips exactly', () => {
  const plan = planLarge()
  const { session } = plan
  assert.deepEqual(
    Object.keys(session).sort(),
    ['checksum', 'chunkCount', 'chunkSize', 'fileName', 'mime', 'size', 'uploadId'],
  )
  assert.equal(session.uploadId, LARGE_ID)
  assert.equal(session.fileName, '高等数学 讲义.pdf')
  assert.equal(session.mime, 'application/pdf')
  assert.equal(session.size, LARGE_SIZE)
  assert.equal(session.size, 2 * 1024 * 1024 + 12_345)
  assert.equal(session.chunkSize, DEFAULT_IMPORT_UPLOAD_CHUNK_BYTES)
  assert.equal(session.chunkSize, 384 * 1024)
  assert.equal(session.chunkSize % 3, 0)
  assert.equal(session.chunkCount, LARGE_CHUNKS)
  assert.equal(session.chunkCount, 6)
  assert.equal(session.checksum, crc32Hex(LARGE_BYTES))
  assert.equal(session.checksum, (nodeCrc32(LARGE_BYTES) >>> 0).toString(16).padStart(8, '0'))

  assert.equal(plan.chunks.length, session.chunkCount)
  let previousEnd = 0
  for (let i = 0; i < plan.chunks.length; i += 1) {
    const chunk = plan.chunks[i]
    assert.equal(chunk.index, i)
    assert.equal(chunk.offset, i * session.chunkSize)
    assert.equal(chunk.offset, previousEnd)
    const expectedSize = Math.min(session.chunkSize, session.size - chunk.offset)
    assert.equal(chunk.size, expectedSize)
    previousEnd = chunk.offset + chunk.size
    const base64 = chunk.base64
    // 单块 base64 内存峰值有上界：远小于整文件 base64 一次性拼接。
    assert.ok(base64.length <= 4 * Math.ceil(session.chunkSize / 3) + 4)
    assert.equal(base64.length, 4 * Math.ceil(chunk.size / 3))
    const checksum = chunk.checksum
    assert.match(checksum, /^[0-9a-f]{8}$/)
    assert.equal(checksum, crc32Hex(LARGE_BYTES.subarray(chunk.offset, chunk.offset + chunk.size)))
    if (i < plan.chunks.length - 1) {
      assert.equal(chunk.size, session.chunkSize)
      assert.equal(chunk.size % 3, 0)
      assert.equal(base64.includes('='), false, 'aligned non-final chunks must not contain padding')
    } else {
      assert.equal(chunk.size % 3, 2)
      assert.ok(base64.endsWith('='))
      assert.equal(base64.endsWith('=='), false)
    }
    // 惰性 getter：重复访问结果稳定，且与按范围直接编码一致（不缓存整文件 base64）。
    assert.equal(typeof Object.getOwnPropertyDescriptor(chunk, 'base64')?.get, 'function')
    assert.equal(typeof Object.getOwnPropertyDescriptor(chunk, 'checksum')?.get, 'function')
    assert.equal(chunk.base64, base64)
    assert.deepEqual(encodeImportUploadChunk(LARGE_BYTES, chunk.offset, chunk.size), { base64, checksum })
  }
  assert.equal(previousEnd, session.size)

  // 分块 base64 顺序拼接 === 整文件 base64（无丢失、无多余填充）。
  const joined = plan.chunks.map(chunk => chunk.base64).join('')
  const full = Buffer.from(LARGE_BYTES).toString('base64')
  assert.equal(joined.length, full.length)
  assert.equal(joined, full)

  const assembled = assembleImportUploadChunks(plan.chunks, plan.session)
  assertBytesEqual(assembled, LARGE_BYTES)

  // host 侧可独立用 node:crypto 计算 SHA-256，并按 uploadId 关联保存。
  const sha256 = createHash('sha256').update(assembled).digest('hex')
  assert.equal(sha256, createHash('sha256').update(LARGE_BYTES).digest('hex'))
  assert.match(sha256, /^[0-9a-f]{64}$/)
  assert.equal(
    createImportUploadSession(LARGE_BYTES, { fileName: 'x.pdf', uploadId: LARGE_ID }).checksum,
    session.checksum,
  )
})

test('streaming flow computes the session from an incremental CRC without taking the whole file at once', () => {
  // 模拟浏览器 File：只暴露 size 与 slice 式读取，每次读取返回独立的小数组。
  const virtualFile = {
    size: LARGE_SIZE,
    read(offset, length) {
      return LARGE_BYTES.slice(offset, offset + length)
    },
  }
  const meta = {
    fileName: ' 流式 讲义.pdf ',
    mime: 'application/pdf',
    sourceMode: 'page',
    uploadId: 'up_stream_fixture_0001',
  }
  const chunkSize = DEFAULT_IMPORT_UPLOAD_CHUNK_BYTES

  // 第一遍：逐块读取并增量算 CRC，不持有整文件 bytes 或整文件 base64。
  const crc = createCrc32()
  for (let offset = 0; offset < virtualFile.size; offset += chunkSize) {
    crc.update(virtualFile.read(offset, Math.min(chunkSize, virtualFile.size - offset)))
  }
  const session = createImportUploadSessionFromSummary({ size: virtualFile.size, checksum: crc.hex() }, meta)
  // 与整文件路径生成的会话逐字段一致（含整文件 CRC）。
  assert.deepEqual(session, planImportUpload(LARGE_BYTES, meta).session)
  assert.equal(session.checksum, crc32Hex(LARGE_BYTES))
  assert.deepEqual(validateImportUploadSession(session), [])
  assert.deepEqual(validateImportUploadSession(session, meta), [])
  assert.equal(session.size, 2 * 1024 * 1024 + 12_345)
  assert.equal(session.chunkCount, LARGE_CHUNKS)

  // 第二遍：按 session 逐块读取/编码/发送（JSON RPC 每块一次请求），同一时刻只有一块 base64。
  const hostChunks = []
  for (let index = 0; index < session.chunkCount; index += 1) {
    const offset = index * session.chunkSize
    const size = Math.min(session.chunkSize, session.size - offset)
    const slice = virtualFile.read(offset, size)
    assert.equal(slice.length, size)
    assert.ok(slice.length <= session.chunkSize)
    const { base64, checksum } = encodeImportUploadChunk(slice, 0, slice.length)
    assert.ok(base64.length <= 4 * Math.ceil(session.chunkSize / 3) + 4)
    assert.equal(checksum, crc32Hex(slice))
    // 模拟 JSON RPC：块载荷可完整往返，host 每收到一块就解码校验并落盘。
    const payload = JSON.parse(JSON.stringify({ uploadId: session.uploadId, index, base64, checksum }))
    const hostBytes = decodeImportUploadChunk(payload, session)
    assertBytesEqual(hostBytes, LARGE_BYTES.subarray(offset, offset + size))
    hostChunks.push({ index: payload.index, base64: payload.base64, checksum: payload.checksum })
  }
  // host 侧乱序组装 + 整文件 CRC 校验 + 独立 SHA-256。
  const assembled = assembleImportUploadChunks([...hostChunks].reverse(), session)
  assertBytesEqual(assembled, LARGE_BYTES)
  assert.equal(
    createHash('sha256').update(assembled).digest('hex'),
    createHash('sha256').update(LARGE_BYTES).digest('hex'),
  )
})

test('createImportUploadSessionFromSummary validates size/checksum and normalizes metadata', () => {
  const meta = { fileName: ' a.pdf ', mime: 'application/pdf', uploadId: 'up_summary_fixture_01' }
  const session = createImportUploadSessionFromSummary({ size: 1000, checksum: 'CBF43926' }, meta)
  assert.deepEqual(session, {
    uploadId: 'up_summary_fixture_01',
    fileName: 'a.pdf',
    mime: 'application/pdf',
    size: 1000,
    chunkSize: DEFAULT_IMPORT_UPLOAD_CHUNK_BYTES,
    chunkCount: 1,
    checksum: 'cbf43926',
  })
  assert.deepEqual(validateImportUploadSession(session, meta), [])
  assert.deepEqual(validateImportUploadSession(session, { fileName: 'a.pdf', mime: 'application/pdf' }), [])

  // 空文件：size 0 / CRC 00000000 合法，chunkCount 0；MIME 回退默认值。
  const empty = createImportUploadSessionFromSummary(
    { size: 0, checksum: '00000000' },
    { fileName: 'empty', uploadId: 'up_summary_fixture_02' },
  )
  assert.equal(empty.size, 0)
  assert.equal(empty.chunkCount, 0)
  assert.equal(empty.mime, DEFAULT_IMPORT_UPLOAD_MIME)
  assert.deepEqual(validateImportUploadSession(empty), [])

  for (const badSize of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1000', null, undefined]) {
    assert.throws(
      () => createImportUploadSessionFromSummary({ size: badSize, checksum: 'cbf43926' }, meta),
      /size/,
      `expected size ${String(badSize)} to be rejected`,
    )
  }
  assert.throws(
    () => createImportUploadSessionFromSummary({ size: MAX_IMPORT_UPLOAD_BYTES + 1, checksum: 'cbf43926' }, meta),
    /超过上限/,
  )
  for (const badChecksum of ['', 'xyz', 'cbf4392', 'cbf439260', 'zzzzzzzz', null, 123, undefined]) {
    assert.throws(
      () => createImportUploadSessionFromSummary({ size: 10, checksum: badChecksum }, meta),
      /checksum/,
      `expected checksum ${String(badChecksum)} to be rejected`,
    )
  }
  assert.throws(() => createImportUploadSessionFromSummary(null, meta), /summary/)
  assert.throws(() => createImportUploadSessionFromSummary('summary', meta), /summary/)
  assert.throws(() => createImportUploadSessionFromSummary({ size: 10, checksum: 'cbf43926' }, 'not-meta'), /meta/)
  assert.throws(
    () => createImportUploadSessionFromSummary({ size: 10, checksum: 'cbf43926' }, { ...meta, fileName: '../evil.pdf' }),
    /文件名/,
  )
  assert.throws(
    () => createImportUploadSessionFromSummary({ size: 10, checksum: 'cbf43926' }, { ...meta, sourceMode: 'ocr' }),
    /sourceMode/,
  )
  assert.throws(
    () => createImportUploadSessionFromSummary({ size: 10, checksum: 'cbf43926' }, { ...meta, chunkSize: 3 }),
    /chunkSize/,
  )
  const aligned = createImportUploadSessionFromSummary(
    { size: 10, checksum: 'cbf43926' },
    { ...meta, chunkSize: 4000, sourceMode: 'text' },
  )
  assert.equal(aligned.chunkSize, 3999)
  assert.equal(aligned.chunkCount, 1)
  assert.deepEqual(
    validateImportUploadSession(aligned, { ...meta, chunkSize: 4000, sourceMode: 'text' }),
    [],
  )
})

test('small files at alignment boundaries produce canonical base64 and round-trip', () => {
  const chunkSize = MIN_IMPORT_UPLOAD_CHUNK_BYTES
  const sizes = [
    0, 1, 2, 3, 4, 5, 6, 7, 8,
    chunkSize - 2, chunkSize - 1, chunkSize, chunkSize + 1, chunkSize + 2, chunkSize + 3,
    chunkSize * 2, chunkSize * 2 + 1, chunkSize * 2 + 2,
  ]
  for (const size of sizes) {
    const bytes = new Uint8Array(randomBytes(size))
    const plan = planImportUpload(bytes, { fileName: `boundary-${size}.bin`, chunkSize })
    assert.equal(plan.session.chunkSize, chunkSize)
    assert.equal(plan.session.chunkCount, Math.ceil(size / chunkSize))
    assert.equal(plan.session.checksum, crc32Hex(bytes))
    for (const chunk of plan.chunks) {
      assert.equal(chunk.base64.length, 4 * Math.ceil(chunk.size / 3))
      assert.equal(chunk.checksum, crc32Hex(bytes.subarray(chunk.offset, chunk.offset + chunk.size)))
      const padding = (3 - (chunk.size % 3)) % 3
      if (padding === 0) assert.equal(chunk.base64.includes('='), false)
      else assert.ok(chunk.base64.endsWith('='.repeat(padding)))
    }
    assert.equal(
      plan.chunks.map(chunk => chunk.base64).join(''),
      Buffer.from(bytes).toString('base64'),
      `base64 mismatch at size ${size}`,
    )
    assertBytesEqual(assembleImportUploadChunks(plan.chunks, plan.session), bytes)
  }
})

test('encodeImportUploadChunk encodes arbitrary byte ranges and rejects bad ranges', () => {
  const bytes = new Uint8Array(randomBytes(5000))
  const full = encodeImportUploadChunk(bytes, 0, bytes.length)
  assert.equal(full.base64, Buffer.from(bytes).toString('base64'))
  assert.equal(full.checksum, crc32Hex(bytes))

  const view = bytes.subarray(137, 137 + 1001)
  const part = encodeImportUploadChunk(bytes, 137, 1001)
  assert.equal(part.base64, Buffer.from(view).toString('base64'))
  assert.equal(part.checksum, crc32Hex(view))
  assert.deepEqual(encodeImportUploadChunk(bytes, 0, 0), { base64: '', checksum: '00000000' })

  assert.throws(() => encodeImportUploadChunk(bytes, -1, 3), /offset/)
  assert.throws(() => encodeImportUploadChunk(bytes, 0, -1), /length/)
  assert.throws(() => encodeImportUploadChunk(bytes, 1.5, 3), /offset/)
  assert.throws(() => encodeImportUploadChunk(bytes, 0, 2.5), /length/)
  assert.throws(() => encodeImportUploadChunk(bytes, bytes.length, 1), /越界/)
  assert.throws(() => encodeImportUploadChunk(bytes, bytes.length - 2, 3), /越界/)
  assert.throws(() => encodeImportUploadChunk(bytes, Number.NaN, 3), /offset/)
  assert.throws(() => encodeImportUploadChunk(bytes, '0', 3), /offset/)
  assert.throws(() => encodeImportUploadChunk('not bytes', 0, 1), TypeError)

  const oversized = new Uint8Array(MAX_IMPORT_UPLOAD_CHUNK_BYTES + 8)
  assert.throws(
    () => encodeImportUploadChunk(oversized, 0, MAX_IMPORT_UPLOAD_CHUNK_BYTES + 1),
    /超过上限/,
  )
  const max = encodeImportUploadChunk(oversized, 0, MAX_IMPORT_UPLOAD_CHUNK_BYTES)
  assert.equal(max.base64.length, 4 * Math.ceil(MAX_IMPORT_UPLOAD_CHUNK_BYTES / 3))
  assert.equal(max.base64.length, 1_048_576)
})

test('assembleImportUploadChunks accepts any order, JSON payloads and optional chunk checksums', () => {
  const plan = planLarge()
  const plain = plainChunks(plan)

  const reversed = [...plain].reverse()
  assertBytesEqual(assembleImportUploadChunks(reversed, plan.session), LARGE_BYTES)

  const shuffled = [plain[4], plain[0], plain[5], plain[2], plain[1], plain[3]]
  assert.equal(shuffled.filter(Boolean).length, LARGE_CHUNKS)
  assertBytesEqual(assembleImportUploadChunks(shuffled, plan.session), LARGE_BYTES)

  // 每块一次 JSON 请求：把块载荷做 JSON 往返后再乱序组装。
  const rpcPayloads = plain.map(({ index, base64, checksum }) =>
    JSON.parse(JSON.stringify({ index, base64, checksum }))).reverse()
  assertBytesEqual(assembleImportUploadChunks(rpcPayloads, plan.session), LARGE_BYTES)

  // 可选 CRC：不传 checksum 时仍按长度与整文件 checksum 校验。
  const withoutChecksums = plain.map(({ index, base64 }) => ({ index, base64 }))
  assertBytesEqual(assembleImportUploadChunks(withoutChecksums, plan.session), LARGE_BYTES)

  // 仅传三字段 session（不校验整文件 CRC）。
  const boundsOnly = { size: plan.session.size, chunkSize: plan.session.chunkSize, chunkCount: plan.session.chunkCount }
  assertBytesEqual(assembleImportUploadChunks(shuffled, boundsOnly), LARGE_BYTES)

  const decoded = decodeImportUploadChunk(plain[2], plan.session)
  const expected = LARGE_BYTES.subarray(2 * plan.session.chunkSize, 3 * plan.session.chunkSize)
  assertBytesEqual(decoded, expected)
  assert.throws(() => decodeImportUploadChunk({ ...plain[0], index: -1 }, plan.session), /索引无效/)
  assert.throws(() => decodeImportUploadChunk({ ...plain[0], index: LARGE_CHUNKS }, plan.session), /索引无效/)
  assert.throws(() => decodeImportUploadChunk({ ...plain[0], index: 0.5 }, plan.session), /索引无效/)
})

test('assembleImportUploadChunks rejects missing, duplicate, oversized and malformed chunks', () => {
  const plan = planLarge()
  const plain = plainChunks(plan)
  const { session } = plan
  const { chunkCount } = session

  // 缺失 / 多余 / 重复 / 越界 / 非整数索引 / 非对象。
  assert.throws(() => assembleImportUploadChunks(plain.slice(0, -1), session), /数量不匹配/)
  assert.throws(() => assembleImportUploadChunks(plain.slice(1), session), /数量不匹配/)
  assert.throws(() => assembleImportUploadChunks([...plain, { ...plain[0], index: chunkCount }], session), /数量不匹配/)
  assert.throws(
    () => assembleImportUploadChunks([...plain.slice(0, -1), { ...plain[0], index: 0 }], session),
    /分块索引重复：0/,
  )
  assert.throws(
    () => assembleImportUploadChunks([...plain.slice(0, -1), { ...plain[0], index: chunkCount }], session),
    /索引无效/,
  )
  assert.throws(
    () => assembleImportUploadChunks([...plain.slice(0, -1), { ...plain[0], index: 1.5 }], session),
    /索引无效/,
  )
  assert.throws(() => assembleImportUploadChunks([...plain.slice(0, -1), 'chunk'], session), /不是对象/)

  // 超长 / 截断：在解码前按期望的 base64 长度拒绝。
  const tooLong = plain.map((chunk, i) => (i === 0 ? { ...chunk, base64: `${chunk.base64}AAAA` } : chunk))
  assert.throws(() => assembleImportUploadChunks(tooLong, session), /base64 长度/)
  const truncated = plain.map((chunk, i) => (i === 0 ? { ...chunk, base64: chunk.base64.slice(0, -1) } : chunk))
  assert.throws(() => assembleImportUploadChunks(truncated, session), /base64 长度/)

  // 小会话 + 巨大伪造块：解码前拒绝，不按伪造长度分配内存。
  const tinySession = { size: 1, chunkSize: MIN_IMPORT_UPLOAD_CHUNK_BYTES, chunkCount: 1 }
  assert.throws(
    () => assembleImportUploadChunks([{ index: 0, base64: 'A'.repeat(4 * 1024 * 1024) }], tinySession),
    /base64 长度/,
  )

  // 非法字符 / 非规范填充位。
  const badChar = plain.map((chunk, i) => (i === 0 ? { ...chunk, base64: `!${chunk.base64.slice(1)}` } : chunk))
  assert.throws(() => assembleImportUploadChunks(badChar, session), /非法字符/)

  const paddedBytes = new Uint8Array(randomBytes(MIN_IMPORT_UPLOAD_CHUNK_BYTES + 1))
  const paddedPlan = planImportUpload(paddedBytes, { fileName: 'pad.bin', chunkSize: MIN_IMPORT_UPLOAD_CHUNK_BYTES })
  const paddedPlain = plainChunks(paddedPlan)
  const lastIndex = paddedPlan.session.chunkCount - 1
  const canonicalLast = paddedPlain[lastIndex].base64
  assert.ok(canonicalLast.endsWith('=='))
  const nonCanonical = paddedPlain.map((chunk, i) =>
    (i === lastIndex ? { ...chunk, base64: `${canonicalLast[0]}B==` } : chunk))
  assert.throws(() => assembleImportUploadChunks(nonCanonical, paddedPlan.session), /非规范/)

  // 单字节填充（末块 size % 3 === 2，base64 以一个 = 结尾）同样拒绝非零填充位。
  const onePadBytes = new Uint8Array(randomBytes(MIN_IMPORT_UPLOAD_CHUNK_BYTES + 2))
  const onePadPlan = planImportUpload(onePadBytes, { fileName: 'pad2.bin', chunkSize: MIN_IMPORT_UPLOAD_CHUNK_BYTES })
  const onePadChunks = plainChunks(onePadPlan)
  const onePadIndex = onePadChunks.length - 1
  const canonicalOnePad = onePadChunks[onePadIndex].base64
  assert.ok(canonicalOnePad.endsWith('='))
  assert.equal(canonicalOnePad.endsWith('=='), false)
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const thirdChar = canonicalOnePad[2]
  const mutatedThird = alphabet[alphabet.indexOf(thirdChar) | 1]
  assert.notEqual(mutatedThird, thirdChar)
  const nonCanonicalOnePad = onePadChunks.map((chunk, i) => (i === onePadIndex
    ? { ...chunk, base64: `${canonicalOnePad.slice(0, 2)}${mutatedThird}=` }
    : chunk))
  assert.throws(() => assembleImportUploadChunks(nonCanonicalOnePad, onePadPlan.session), /非规范/)

  // 缺少 base64 / 坏 CRC（数值错误、格式错误）。
  const missingBase64 = plain.map((chunk, i) => (i === 1 ? { index: chunk.index, checksum: chunk.checksum } : chunk))
  assert.throws(() => assembleImportUploadChunks(missingBase64, session), /缺少 base64/)
  const badCrc = plain.map((chunk, i) =>
    (i === 1 ? { ...chunk, checksum: chunk.checksum === '00000000' ? 'ffffffff' : '00000000' } : chunk))
  assert.throws(() => assembleImportUploadChunks(badCrc, session), /分块 1 CRC32 校验失败/)
  const malformedCrc = plain.map((chunk, i) => (i === 1 ? { ...chunk, checksum: 'xyz' } : chunk))
  assert.throws(() => assembleImportUploadChunks(malformedCrc, session), /checksum 格式无效/)

  assert.throws(() => assembleImportUploadChunks(null, session), /chunks 必须是分块数组/)
  assert.throws(() => assembleImportUploadChunks(plain, null), /session 必须是对象/)
})

test('assemble validates session bounds and the whole-file checksum anchor', () => {
  const plan = planLarge()
  const plain = plainChunks(plan)
  const { session } = plan
  const fake = overrides => ({
    size: session.size,
    chunkSize: session.chunkSize,
    chunkCount: session.chunkCount,
    ...overrides,
  })

  // 总量保护：超过 42 MiB 在分配结果数组前就被拒绝。
  assert.throws(
    () => assembleImportUploadChunks(plain, fake({
      size: MAX_IMPORT_UPLOAD_BYTES + 1,
      chunkCount: Math.ceil((MAX_IMPORT_UPLOAD_BYTES + 1) / session.chunkSize),
    })),
    /超过上限/,
  )
  assert.throws(() => assembleImportUploadChunks(plain, fake({ size: -1 })), /session.size/)
  assert.throws(() => assembleImportUploadChunks(plain, fake({ size: 1.5 })), /session.size/)
  assert.throws(
    () => assembleImportUploadChunks(plain, fake({
      chunkSize: session.chunkSize + 1,
      chunkCount: Math.ceil(session.size / (session.chunkSize + 1)),
    })),
    /3 的倍数/,
  )
  assert.throws(
    () => assembleImportUploadChunks(plain, fake({ chunkSize: 3, chunkCount: Math.ceil(session.size / 3) })),
    /超出允许范围/,
  )
  assert.throws(
    () => assembleImportUploadChunks(plain, fake({
      chunkSize: MAX_IMPORT_UPLOAD_CHUNK_BYTES + 3,
      chunkCount: Math.ceil(session.size / (MAX_IMPORT_UPLOAD_CHUNK_BYTES + 3)),
    })),
    /超出允许范围/,
  )
  assert.throws(() => assembleImportUploadChunks(plain, fake({ chunkCount: session.chunkCount - 1 })), /chunkCount 应为/)
  assert.throws(() => assembleImportUploadChunks(plain, fake({ checksum: 'not-a-crc' })), /session.checksum/)

  // 每块 CRC 都正确、长度也正确，但第一块内容被整体替换成全零：整文件 CRC 锚点必须拒绝。
  const zeroChunkSize = plain[0].size
  const zeroBytes = new Uint8Array(zeroChunkSize)
  const tampered = [
    { index: 0, base64: Buffer.from(zeroBytes).toString('base64'), checksum: crc32Hex(zeroBytes) },
    ...plain.slice(1),
  ]
  assert.throws(() => assembleImportUploadChunks(tampered, session), /整文件 CRC32 校验失败/)

  // 只传三字段 session 时不做整文件 CRC 校验，仅做每块校验。
  const boundsOnly = { size: session.size, chunkSize: session.chunkSize, chunkCount: session.chunkCount }
  const assembled = assembleImportUploadChunks(tampered, boundsOnly)
  assert.equal(assembled.length, session.size)
  assertBytesEqual(assembled.subarray(0, zeroChunkSize), zeroBytes)
  assertBytesEqual(assembled.subarray(zeroChunkSize), LARGE_BYTES.subarray(zeroChunkSize))
})

test('normalizeImportUploadChunkSize defaults to 384 KiB, aligns down to a multiple of 3, and enforces bounds', () => {
  assert.equal(DEFAULT_IMPORT_UPLOAD_CHUNK_BYTES, 384 * 1024)
  assert.equal(DEFAULT_IMPORT_UPLOAD_CHUNK_BYTES % 3, 0)
  assert.equal(MIN_IMPORT_UPLOAD_CHUNK_BYTES, 3 * 1024)
  assert.equal(MAX_IMPORT_UPLOAD_CHUNK_BYTES, 768 * 1024)
  assert.equal(MAX_IMPORT_UPLOAD_CHUNK_BYTES % 3, 0)
  assert.equal(MAX_IMPORT_UPLOAD_BYTES, 42 * 1024 * 1024)
  assert.equal(MAX_IMPORT_UPLOAD_CHUNKS, 14336)

  assert.equal(normalizeImportUploadChunkSize(), DEFAULT_IMPORT_UPLOAD_CHUNK_BYTES)
  assert.equal(normalizeImportUploadChunkSize(undefined), DEFAULT_IMPORT_UPLOAD_CHUNK_BYTES)
  assert.equal(normalizeImportUploadChunkSize(4000), 3999)
  assert.equal(normalizeImportUploadChunkSize(4096), 4095)
  assert.equal(normalizeImportUploadChunkSize(8192), 8190)
  const requested = 256 * 1024 + 1
  assert.equal(normalizeImportUploadChunkSize(requested), requested - (requested % 3))
  assert.equal(normalizeImportUploadChunkSize(MIN_IMPORT_UPLOAD_CHUNK_BYTES + 1), MIN_IMPORT_UPLOAD_CHUNK_BYTES)
  assert.equal(normalizeImportUploadChunkSize(MAX_IMPORT_UPLOAD_CHUNK_BYTES + 2), MAX_IMPORT_UPLOAD_CHUNK_BYTES)

  for (const bad of [
    0, 1, 2, 3, MIN_IMPORT_UPLOAD_CHUNK_BYTES - 1, MAX_IMPORT_UPLOAD_CHUNK_BYTES + 3,
    1e9, -3072, Number.NaN, Number.POSITIVE_INFINITY, '4096', null,
  ]) {
    assert.throws(() => normalizeImportUploadChunkSize(bad), /chunkSize/, `expected ${String(bad)} to be rejected`)
  }
})

test('planImportUpload auto-corrects non-multiple-of-3 chunkSize and rejects out-of-range sizes', () => {
  const bytes = new Uint8Array(randomBytes(50_000))
  for (const requested of [4000, 4096, 8192, 3200]) {
    const plan = planImportUpload(bytes, { fileName: 'aligned.pdf', chunkSize: requested })
    const expected = Math.floor(requested / 3) * 3
    assert.equal(plan.session.chunkSize, expected)
    assert.equal(plan.session.chunkSize % 3, 0)
    assert.equal(plan.session.chunkCount, Math.ceil(bytes.length / expected))
    const chunks = plainChunks(plan)
    for (let i = 0; i < chunks.length - 1; i += 1) {
      assert.equal(chunks[i].size, expected)
      assert.equal(chunks[i].size % 3, 0)
      assert.equal(chunks[i].base64.includes('='), false)
    }
    assert.equal(chunks.map(chunk => chunk.base64).join(''), Buffer.from(bytes).toString('base64'))
    assertBytesEqual(assembleImportUploadChunks(chunks, plan.session), bytes)
    assert.deepEqual(validateImportUploadSession(plan.session, { fileName: 'aligned.pdf', chunkSize: requested }), [])
  }

  for (const requested of [
    0, 2, 3, 3071, 3072 * 1000, MAX_IMPORT_UPLOAD_CHUNK_BYTES + 3,
    Number.NaN, Number.POSITIVE_INFINITY, '4096',
  ]) {
    assert.throws(
      () => planImportUpload(new Uint8Array([1, 2, 3]), { fileName: 'bad.pdf', chunkSize: requested }),
      /chunkSize/,
    )
  }
  assert.throws(
    () => planImportUpload(new Uint8Array(MAX_IMPORT_UPLOAD_BYTES + 1), { fileName: 'huge.bin' }),
    /超过上限/,
  )
})

test('planImportUpload validates metadata, normalizes names/MIME and generates unique upload ids', () => {
  const bytes = new Uint8Array(randomBytes(1000))
  const a = planImportUpload(bytes, { fileName: '  notes.md  ' })
  assert.equal(a.session.fileName, 'notes.md')
  assert.equal(a.session.mime, DEFAULT_IMPORT_UPLOAD_MIME)
  assert.equal(a.session.mime, 'application/octet-stream')
  assert.match(a.session.uploadId, /^[A-Za-z0-9_-]{8,80}$/)
  assert.ok(a.session.uploadId.startsWith('up_'))
  const b = planImportUpload(bytes, { fileName: 'notes.md' })
  assert.notEqual(a.session.uploadId, b.session.uploadId)
  assert.equal(a.session.checksum, b.session.checksum)

  const withMime = planImportUpload(bytes, {
    fileName: 'a.pdf',
    mime: '  application/pdf ; q=1  ',
    sourceMode: 'page',
    uploadId: 'up_fixed_fixture_01',
  })
  assert.equal(withMime.session.mime, 'application/pdf ; q=1')
  assert.equal(withMime.session.uploadId, 'up_fixed_fixture_01')
  assert.equal(
    planImportUpload(bytes, { fileName: 'a.txt', mime: 'text/plain; charset=utf-8' }).session.mime,
    'text/plain; charset=utf-8',
  )
  assert.equal(planImportUpload(bytes, { fileName: 'a.bin', mime: 'not a mime' }).session.mime, DEFAULT_IMPORT_UPLOAD_MIME)
  assert.equal(planImportUpload(bytes, { fileName: 'a.bin', mime: '' }).session.mime, DEFAULT_IMPORT_UPLOAD_MIME)
  for (const sourceMode of ['auto', 'page', 'text']) {
    assert.equal(planImportUpload(bytes, { fileName: 'm.pdf', sourceMode }).session.size, 1000)
  }
  assert.throws(() => planImportUpload(bytes, { fileName: 'm.pdf', sourceMode: 'ocr' }), /sourceMode/)
  assert.throws(() => planImportUpload(bytes, { fileName: '' }), /fileName/)
  assert.throws(() => planImportUpload(bytes, { fileName: '   ' }), /fileName/)
  assert.throws(() => planImportUpload(bytes, 'not-meta'), /meta/)
  assert.throws(() => planImportUpload('not-bytes', { fileName: 'a.txt' }), TypeError)

  for (const fileName of [
    '../evil.pdf', 'a/b.pdf', 'a\\b.pdf', '.', '..', 'CON.txt', 'nul',
    'trail.', 'bad\u0000name', 'x'.repeat(256), 'a:b.pdf', 'a|b.txt',
  ]) {
    assert.throws(
      () => planImportUpload(bytes, { fileName }),
      /文件名/,
      `expected unsafe name ${JSON.stringify(fileName)} to be rejected`,
    )
  }
  for (const uploadId of ['short', 'has space 1', 'bad/slash', 'x'.repeat(81)]) {
    assert.throws(() => planImportUpload(bytes, { fileName: 'a.txt', uploadId }), /uploadId/)
  }
})

test('validateImportUploadSession accepts a valid session and reports structural problems', () => {
  const bytes = new Uint8Array(randomBytes(10_000))
  const plan = planImportUpload(bytes, {
    fileName: ' 笔记 01.pdf ',
    mime: 'application/pdf',
    sourceMode: 'auto',
    uploadId: 'up_validate_fixture_1',
  })
  const session = plan.session
  assert.deepEqual(validateImportUploadSession(session), [])
  assert.deepEqual(validateImportUploadSession(session, {
    fileName: '  笔记 01.pdf ',
    mime: 'application/pdf',
    size: session.size,
    chunkSize: session.chunkSize,
    sourceMode: 'page',
    uploadId: session.uploadId,
    maxBytes: MAX_IMPORT_UPLOAD_BYTES,
  }), [])
  // mime '' 会在规划时落回默认值，与默认 mime 会话一致。
  const defaultMimePlan = planImportUpload(bytes, { fileName: 'plain.bin' })
  assert.deepEqual(validateImportUploadSession(defaultMimePlan.session, { fileName: 'plain.bin', mime: '' }), [])

  const withSession = patch => ({ ...session, ...patch })
  const issue = (patched, pattern) => {
    const issues = validateImportUploadSession(patched)
    assert.ok(issues.some(text => pattern.test(text)), `expected ${pattern} in ${JSON.stringify(issues)}`)
  }
  issue(withSession({ uploadId: 'bad id' }), /uploadId/)
  issue(withSession({ uploadId: '' }), /uploadId/)
  issue(withSession({ fileName: '../evil.pdf' }), /路径分隔符/)
  issue(withSession({ fileName: 'CON.txt' }), /保留设备名/)
  issue(withSession({ fileName: 'trail.' }), /结尾/)
  issue(withSession({ fileName: 'trail ' }), /结尾/)
  issue(withSession({ fileName: 'bad\u0000name.pdf' }), /控制字符/)
  issue(withSession({ fileName: 'x'.repeat(256) }), /255/)
  issue(withSession({ fileName: '   ' }), /文件名/)
  issue(withSession({ fileName: 'a:b.pdf' }), /非法字符/)
  issue(withSession({ mime: '' }), /mime/)
  issue(withSession({ mime: 'not a mime' }), /mime/)
  issue(withSession({ mime: ' text/plain' }), /mime/)
  issue(withSession({ size: -1 }), /size/)
  issue(withSession({ size: 1.5 }), /size/)
  issue(withSession({ size: MAX_IMPORT_UPLOAD_BYTES + 1 }), /超过上限/)
  issue(withSession({ chunkSize: 4096 }), /3 的倍数/)
  issue(withSession({ chunkSize: 3 }), /超出允许范围/)
  issue(withSession({ chunkSize: MAX_IMPORT_UPLOAD_CHUNK_BYTES + 3 }), /超出允许范围/)
  issue(withSession({ chunkSize: 'big' }), /chunkSize/)
  issue(withSession({ chunkCount: session.chunkCount + 1 }), /chunkCount 应为/)
  issue(withSession({ chunkCount: -1 }), /chunkCount/)
  issue(withSession({ checksum: 'xyz' }), /checksum/)

  // meta 一致性。
  const metaIssue = (meta, pattern) => {
    const issues = validateImportUploadSession(session, meta)
    assert.ok(issues.some(text => pattern.test(text)), `expected ${pattern} in ${JSON.stringify(issues)}`)
  }
  metaIssue({ fileName: 'other.pdf' }, /不一致/)
  metaIssue({ mime: 'text/plain' }, /不一致/)
  metaIssue({ size: session.size + 1 }, /不一致/)
  metaIssue({ chunkSize: session.chunkSize + 3 }, /不一致/)
  metaIssue({ uploadId: 'up_other_fixture_02' }, /不一致/)
  metaIssue({ sourceMode: 'ocr' }, /sourceMode/)
  metaIssue({ maxBytes: 100 }, /超过上限/)
  metaIssue({ maxBytes: MAX_IMPORT_UPLOAD_BYTES + 1 }, /maxBytes/)
  metaIssue({ maxBytes: 0 }, /maxBytes/)

  // 非 3 倍数 meta.chunkSize 向下对齐后与会话一致，不应误报。
  const alignedPlan = planImportUpload(bytes, { fileName: 'aligned.pdf', chunkSize: 4000 })
  assert.equal(alignedPlan.session.chunkSize, 3999)
  assert.deepEqual(validateImportUploadSession(alignedPlan.session, { fileName: 'aligned.pdf', chunkSize: 4000 }), [])
  assert.ok(validateImportUploadSession(alignedPlan.session, { chunkSize: 4096 }).some(text => /不一致/.test(text)))

  // 空文件会话合法（是否接受空文件导入由业务层决定）。
  const emptyPlan = planImportUpload(new Uint8Array(0), { fileName: 'empty.txt' })
  assert.equal(emptyPlan.session.size, 0)
  assert.equal(emptyPlan.session.chunkCount, 0)
  assert.equal(emptyPlan.session.checksum, '00000000')
  assert.deepEqual(emptyPlan.chunks, [])
  assert.deepEqual(validateImportUploadSession(emptyPlan.session), [])
  assertBytesEqual(assembleImportUploadChunks([], emptyPlan.session), new Uint8Array(0))

  // 运行时畸形输入不抛错，返回问题列表。
  assert.deepEqual(validateImportUploadSession(null), ['上传会话必须是对象'])
  const malformed = validateImportUploadSession({})
  assert.ok(malformed.length >= 5)
  for (const pattern of [/uploadId/, /文件名/, /size/, /chunkSize/, /chunkCount/, /checksum/, /mime/]) {
    assert.ok(malformed.some(text => pattern.test(text)), `expected ${pattern} in malformed session issues`)
  }
  assert.ok(validateImportUploadSession({ ...session, size: '10000' }).some(text => /size/.test(text)))
})

test('computeImportUploadProgress reports unique acknowledged bytes and percentage', () => {
  const plan = planLarge()
  const { session } = plan
  const chunkSize = session.chunkSize
  const lastSize = session.size - (session.chunkCount - 1) * chunkSize

  assert.deepEqual(computeImportUploadProgress(session, []), {
    uploadedChunks: 0,
    totalChunks: session.chunkCount,
    uploadedBytes: 0,
    totalBytes: session.size,
    percent: 0,
  })

  const first = computeImportUploadProgress(session, [0])
  assert.equal(first.uploadedChunks, 1)
  assert.equal(first.uploadedBytes, chunkSize)
  assert.equal(first.percent, expectedPercent(chunkSize, session.size))
  assert.equal(first.percent, 18.64)

  // 乱序、重复、非法索引：只统计唯一有效的分块索引。
  const noisy = computeImportUploadProgress(session, [0, 0, 2, 2, 99, -1, 1.5, Number.NaN, '1'])
  const setOrder = computeImportUploadProgress(session, new Set([2, 0]))
  assert.deepEqual(noisy, setOrder)
  assert.equal(noisy.uploadedChunks, 2)
  assert.equal(noisy.uploadedBytes, 2 * chunkSize)
  assert.equal(noisy.percent, expectedPercent(2 * chunkSize, session.size))

  const all = computeImportUploadProgress(session, plan.chunks.map(chunk => chunk.index).reverse())
  assert.equal(all.uploadedChunks, session.chunkCount)
  assert.equal(all.uploadedBytes, session.size)
  assert.equal(all.totalBytes, session.size)
  assert.equal(all.totalChunks, session.chunkCount)
  assert.equal(all.percent, 100)

  // 最后一块更小：按字节加权，而不是按块数平均。
  assert.ok(lastSize < chunkSize)
  const allButLast = computeImportUploadProgress(session, [0, 1, 2, 3, 4])
  assert.equal(allButLast.uploadedBytes, session.size - lastSize)
  assert.equal(allButLast.percent, expectedPercent(session.size - lastSize, session.size))
  assert.ok(allButLast.percent > 90)

  const empty = planImportUpload(new Uint8Array(0), { fileName: 'empty.txt' })
  assert.deepEqual(computeImportUploadProgress(empty.session, []), {
    uploadedChunks: 0,
    totalChunks: 0,
    uploadedBytes: 0,
    totalBytes: 0,
    percent: 100,
  })

  assert.throws(() => computeImportUploadProgress({ ...session, chunkCount: 1 }, []), /chunkCount 应为/)
  assert.throws(() => computeImportUploadProgress(session, null), TypeError)
  assert.throws(() => computeImportUploadProgress(session, '012345'), TypeError)
  assert.throws(() => computeImportUploadProgress(session, 123), TypeError)
})
