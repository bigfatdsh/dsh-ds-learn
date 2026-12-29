import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { planImportUpload } from '../src/shared/import-upload.ts'
import { ImportUploadStore } from '../src/host/import-upload-host.ts'

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-upload-host-'))
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

function firstMeta(plan, sourceMode = 'text') {
  return {
    fileName: plan.session.fileName, mime: plan.session.mime, size: plan.session.size,
    chunkSize: plan.session.chunkSize, chunkCount: plan.session.chunkCount, sourceMode,
  }
}

test('host staging validates the first chunk before creating files and accepts out-of-order chunks', () => {
  const { dir, cleanup } = tempDir()
  try {
    const store = new ImportUploadStore(dir)
    const bytes = new Uint8Array(Buffer.from('host upload test '.repeat(400), 'utf8'))
    const plan = planImportUpload(bytes, { fileName: 'upload.txt', mime: 'text/plain', chunkSize: 3075 })
    assert.throws(
      () => store.acceptChunk({
        uploadId: plan.session.uploadId, index: 999, base64: plan.chunks[0].base64,
        checksum: plan.chunks[0].checksum, ...firstMeta(plan),
      }),
      /分块序号无效/,
    )
    assert.equal(fs.existsSync(path.join(dir, 'import-uploads', plan.session.uploadId)), false,
      'invalid first chunk must not leave a staging directory')

    for (const chunk of [...plan.chunks].reverse()) {
      const result = store.acceptChunk({
        uploadId: plan.session.uploadId, index: chunk.index, base64: chunk.base64, checksum: chunk.checksum,
        ...(chunk.index === plan.chunks.length - 1 ? firstMeta(plan) : {}),
      })
      if (chunk.index === 0) assert.equal(result.complete, true)
    }
    const consumed = store.consume(plan.session.uploadId, plan.session.checksum)
    assert.equal(Buffer.compare(consumed.buffer, Buffer.from(bytes)), 0)
    assert.equal(consumed.sourceMode, 'text')
    assert.equal(store.remove(plan.session.uploadId), true)
    assert.equal(fs.existsSync(path.join(dir, 'import-uploads', plan.session.uploadId)), false)
  } finally {
    cleanup()
  }
})

test('host staging rejects metadata drift, corrupt chunks, incomplete consumption and cleans stale uploads', () => {
  const { dir, cleanup } = tempDir()
  try {
    const store = new ImportUploadStore(dir)
    const bytes = new Uint8Array(Buffer.from('123456789'.repeat(800), 'utf8'))
    const plan = planImportUpload(bytes, { fileName: 'meta.txt', mime: 'text/plain', chunkSize: 3075, sourceMode: 'text' })
    store.acceptChunk({
      uploadId: plan.session.uploadId, index: 0, base64: plan.chunks[0].base64,
      checksum: plan.chunks[0].checksum, ...firstMeta(plan),
    })
    assert.throws(() => store.acceptChunk({
      uploadId: plan.session.uploadId, index: 0, base64: plan.chunks[0].base64,
      checksum: plan.chunks[0].checksum, fileName: 'other.txt', mime: 'text/plain',
      size: plan.session.size, chunkSize: plan.session.chunkSize, chunkCount: plan.session.chunkCount, sourceMode: 'text',
    }), /元数据不一致/)
    assert.throws(() => store.consume(plan.session.uploadId), /缺少第 2/)
    if (plan.chunks.length > 1) {
      assert.throws(() => store.acceptChunk({
        uploadId: plan.session.uploadId, index: 1, base64: plan.chunks[1].base64, checksum: '00000000',
      }), /CRC32 校验失败/)
    }
    const dirPath = path.join(dir, 'import-uploads', plan.session.uploadId)
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000)
    fs.utimesSync(dirPath, old, old)
    assert.equal(store.cleanupStale(Date.now()), 1)
    assert.equal(fs.existsSync(dirPath), false)
  } finally {
    cleanup()
  }
})
