import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { LearnStore } from '../src/host/store.ts'
import { LearnService } from '../src/host/service.ts'
import { planImportUpload } from '../src/shared/import-upload.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixtures = path.join(here, 'fixtures', 'import-quality')
const TERMINAL = new Set(['preview_ready', 'preview', 'failed', 'partial', 'blocked', 'cancelled'])
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function makeHarness(ai) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-quality-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const service = new LearnService({ get: () => undefined }, store, dir)
  service.ai = ai
  const boot = await service.dispatch('app.bootstrap', {})
  return {
    dir, store, service, spaceId: boot.spaces[0].id,
    cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) },
  }
}

async function waitTerminal(service, spaceId, jobId, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = await service.dispatch('imports.job', { spaceId, jobId })
    if (TERMINAL.has(last.job.status)) return last
    await sleep(15)
  }
  throw new Error(`import job timeout: ${JSON.stringify(last?.job)}`)
}

function fakeAnalyzeQuestions(questions, captures = []) {
  return {
    calls: captures,
    ai: {
      status: async () => ({ available: true }),
      analyzeImport: async (input) => {
        captures.push(input)
        const made = questions.map((q, i) => ({
          key: `q${i + 1}`, spaceId: input.spaceId, explanation: '', difficulty: 2, subject: '测试',
          tags: [], selected: true, aiGenerated: true,
          ...q,
          source: { kind: 'file', fileName: input.sourceName, chunkIndex: input.chunk?.index ?? 0, ...(q.source ?? {}) },
          options: (q.options ?? []).map(option => ({ ...option })),
        }))
        return {
          jobId: `job-${input.chunk?.index ?? 0}`,
          data: { summary: '质量回归', nodes: [], edges: [], questions: made },
        }
      },
    },
  }
}

const OPTIONS = [
  { key: 'A', text: '选项一' }, { key: 'B', text: '选项二' },
  { key: 'C', text: '选项三' }, { key: 'D', text: '选项四' },
]

test('a multiple-select question with only one key is never ready and stays conflicted after commit', async () => {
  const fake = fakeAnalyzeQuestions([{
    content: '下列哪些是偶数？', type: 'multiple', options: OPTIONS,
    answer: { type: 'multiple', choice: ['A'] }, answerText: 'A',
    answerSource: 'material', answerStatus: 'ready', status: 'active',
  }])
  const h = await makeHarness(fake.ai)
  try {
    const started = await h.service.dispatch('imports.start', {
      spaceId: h.spaceId, fileName: 'multi.txt',
      text: '下列哪些是偶数？\nA. 选项一\nB. 选项二\nC. 选项三\nD. 选项四\n正确答案：A',
    })
    const ready = await waitTerminal(h.service, h.spaceId, started.job.id)
    assert.equal(ready.job.status, 'preview_ready', ready.job.error)
    const q = ready.preview.questions[0]
    assert.equal(q.type, 'multiple')
    assert.deepEqual(q.answer.choice, ['A'], 'conflicting source answer must be preserved as evidence')
    assert.equal(q.answerStatus, 'conflict')
    assert.equal(q.status, 'needs_review')
    assert.match(String(q.warning), /答案一致性校验/)
    assert.ok(ready.preview.warnings.some(w => /答案一致性校验/.test(w)))

    const committed = await h.service.dispatch('imports.commit', {
      spaceId: h.spaceId, batchId: started.job.id, selected: { questions: ['q1'] }, generateAiSimilar: false,
    })
    assert.equal(committed.batch.status, 'committed')
    const stored = h.store.listImportOwnedQuestions(h.spaceId, started.job.id)[0]
    assert.equal(stored.answerStatus, 'conflict')
    assert.equal(stored.status, 'needs_review')
    assert.equal(stored.autoGradable, false)
  } finally {
    h.cleanup()
  }
})

test('quick mode still enforces the answer contract and never leaves an invalid multiple ready', async () => {
  const fake = fakeAnalyzeQuestions([{
    content: '下列哪些是偶数？', type: 'multiple', options: OPTIONS,
    answer: { type: 'multiple', choice: ['A'] }, answerText: 'A',
    answerSource: 'material', answerStatus: 'ready', status: 'active',
  }])
  const h = await makeHarness(fake.ai)
  try {
    const started = await h.service.dispatch('imports.start', {
      spaceId: h.spaceId, fileName: 'quick.txt', qualityMode: 'quick',
      text: '下列哪些是偶数？\nA. 选项一\nB. 选项二\nC. 选项三\nD. 选项四\n正确答案：A',
    })
    const ready = await waitTerminal(h.service, h.spaceId, started.job.id)
    assert.equal(ready.job.status, 'preview_ready', ready.job.error)
    assert.equal(ready.preview.documentPlan.qualityMode, 'quick')
    assert.equal(ready.preview.questions[0].answerStatus, 'conflict')
    assert.ok(ready.preview.warnings.some(w => /快速模式/.test(w)))
  } finally {
    h.cleanup()
  }
})

test('answerText mismatch conflict is not washed into ready by the second contract pass or commit', async () => {
  const fake = fakeAnalyzeQuestions([{
    content: '下列说法正确的是', type: 'single', options: OPTIONS,
    answer: { type: 'single', choice: 'A' }, answerText: 'C', explanation: '解析不提及最终选项。',
    answerSource: 'material', answerStatus: 'ready', status: 'active',
  }])
  const h = await makeHarness(fake.ai)
  try {
    const started = await h.service.dispatch('imports.start', {
      spaceId: h.spaceId, fileName: 'mismatch.txt',
      text: '下列说法正确的是\nA. 选项一\nB. 选项二\nC. 选项三\nD. 选项四\n正确答案：C',
    })
    const ready = await waitTerminal(h.service, h.spaceId, started.job.id)
    assert.equal(ready.job.status, 'preview_ready', ready.job.error)
    const q = ready.preview.questions[0]
    assert.equal(q.answerStatus, 'conflict')
    assert.equal(q.status, 'needs_review')
    assert.ok(q.answerDraft, 'raw mismatch evidence must be kept')
    const committed = await h.service.dispatch('imports.commit', {
      spaceId: h.spaceId, batchId: started.job.id, selected: { questions: ['q1'] }, generateAiSimilar: false,
    })
    assert.equal(committed.batch.status, 'committed')
    const stored = h.store.listImportOwnedQuestions(h.spaceId, started.job.id)[0]
    assert.equal(stored.answerStatus, 'conflict')
    assert.equal(stored.status, 'needs_review')
    assert.equal(stored.autoGradable, false)
  } finally {
    h.cleanup()
  }
})

test('Android .bin DOCX is sniffed as DOCX, table rows survive extraction and repair restores answers/conflicts', async () => {
  const fake = fakeAnalyzeQuestions([
    {
      content: '（多选）下列属于输入设备的是（ ）', type: 'multiple',
      options: [
        { key: 'A', text: '键盘' }, { key: 'B', text: '显示器' }, { key: 'C', text: '鼠标' }, { key: 'D', text: '打印机' },
      ],
      answer: { type: 'multiple', choice: [] }, answerText: '',
      answerSource: 'missing', answerStatus: 'needs_review', status: 'needs_review',
    },
    {
      content: '（多选）下列属于输出设备的是（ ）', type: 'multiple',
      options: [
        { key: 'A', text: '显示器' }, { key: 'B', text: '键盘' }, { key: 'C', text: '鼠标' }, { key: 'D', text: '摄像头' },
      ],
      answer: { type: 'multiple', choice: [] }, answerText: '',
      answerSource: 'missing', answerStatus: 'needs_review', status: 'needs_review',
    },
  ])
  const h = await makeHarness(fake.ai)
  try {
    const bytes = fs.readFileSync(path.join(fixtures, 'android-content.bin'))
    const started = await h.service.dispatch('imports.start', {
      spaceId: h.spaceId, fileName: 'android-content.bin', mime: 'application/octet-stream',
      base64: bytes.toString('base64'), sourceMode: 'text',
    })
    const ready = await waitTerminal(h.service, h.spaceId, started.job.id)
    assert.equal(ready.job.status, 'preview_ready', ready.job.error)
    assert.ok(fake.calls.length >= 1)
    assert.match(fake.calls[0].text, /1 \| （多选）下列属于输入设备的是（ ） \| 键盘 \| 显示器 \| 鼠标 \| 打印机 \| A、C/)
    const row = h.store.db.prepare('SELECT original_file, source_name FROM import_batches WHERE id=?').get(started.job.id)
    assert.match(String(row.original_file), /android-content\.docx$/, 'placeholder .bin must be saved with the sniffed canonical suffix')
    assert.equal(row.source_name, 'android-content.bin')

    const q1 = ready.preview.questions.find(q => q.content.includes('输入设备'))
    const q4 = ready.preview.questions.find(q => q.content.includes('输出设备'))
    assert.ok(q1 && q4)
    assert.equal(q1.type, 'multiple')
    assert.deepEqual(q1.answer.choice, ['A', 'C'])
    assert.equal(q1.answerStatus, 'ready')
    assert.equal(q1.answerSource, 'material')
    assert.equal(q4.type, 'multiple')
    assert.deepEqual(q4.answer.choice, ['A'])
    assert.equal(q4.answerStatus, 'conflict', 'source says multiple but only A: must be flagged, not converted to single')
    assert.equal(q4.status, 'needs_review')
  } finally {
    h.cleanup()
  }
})

test('Windows GBK and UTF-16LE text files decode before AI extraction', async () => {
  for (const name of ['questions-gbk.txt', 'questions-utf16le.txt', 'questions-utf8-bom.txt']) {
    const fake = fakeAnalyzeQuestions([])
    const h = await makeHarness(fake.ai)
    try {
      const bytes = fs.readFileSync(path.join(fixtures, name))
      const started = await h.service.dispatch('imports.start', {
        spaceId: h.spaceId, fileName: name, mime: 'text/plain',
        base64: bytes.toString('base64'), sourceMode: 'text',
      })
      const ready = await waitTerminal(h.service, h.spaceId, started.job.id)
      assert.equal(ready.job.status, 'preview_ready', `${name}: ${ready.job.error}`)
      const combined = fake.calls.map(call => call.text).join('\n')
      assert.match(combined, /多选题/, `${name} should decode Chinese content`)
      assert.match(combined, /正确答案/, `${name} should preserve answer labels`)
      assert.doesNotMatch(combined, /\uFFFD/, `${name} must not contain replacement characters`)
    } finally {
      h.cleanup()
    }
  }
})

test('chunked mobile upload reassembles through RPC and rejects corrupted chunks', async () => {
  const fake = fakeAnalyzeQuestions([])
  const h = await makeHarness(fake.ai)
  try {
    const text = '移动端分块上传回归。\n'.repeat(800)
    const bytes = new Uint8Array(Buffer.from(text, 'utf8'))
    const plan = planImportUpload(bytes, {
      fileName: 'mobile-chunked.txt', mime: 'text/plain', sourceMode: 'text', chunkSize: 4095,
    })
    assert.ok(plan.session.chunkCount >= 2)
    let last
    for (let i = 0; i < plan.chunks.length; i += 1) {
      const chunk = plan.chunks[i]
      last = await h.service.dispatch('imports.uploadChunk', {
        spaceId: h.spaceId, uploadId: plan.session.uploadId, index: chunk.index,
        base64: chunk.base64, checksum: chunk.checksum,
        ...(i === 0 ? {
          fileName: plan.session.fileName, mime: plan.session.mime, size: plan.session.size,
          chunkSize: plan.session.chunkSize, chunkCount: plan.session.chunkCount, sourceMode: 'text',
        } : {}),
      })
    }
    assert.equal(last.complete, true)
    const started = await h.service.dispatch('imports.start', {
      spaceId: h.spaceId, uploadId: plan.session.uploadId, uploadChecksum: plan.session.checksum,
    })
    const ready = await waitTerminal(h.service, h.spaceId, started.job.id)
    assert.equal(ready.job.status, 'preview_ready', ready.job.error)
    const combined = fake.calls.map(call => call.text).join('\n')
    assert.ok(combined.includes('移动端分块上传回归。'))
    assert.equal(combined.replace(/\s+/g, '').length >= text.replace(/\s+/g, '').length, true)

    const bad = planImportUpload(new Uint8Array(Buffer.from('corruption-check')), {
      fileName: 'bad.txt', mime: 'text/plain', chunkSize: 3075,
    })
    await assert.rejects(
      h.service.dispatch('imports.uploadChunk', {
        spaceId: h.spaceId, uploadId: bad.session.uploadId, index: 0,
        base64: bad.chunks[0].base64, checksum: '00000000',
        fileName: bad.session.fileName, mime: bad.session.mime, size: bad.session.size,
        chunkSize: bad.session.chunkSize, chunkCount: bad.session.chunkCount, sourceMode: 'text',
      }),
      error => error?.code === 'IMPORT_UPLOAD_INVALID' && /CRC32/.test(String(error.message)),
    )
  } finally {
    h.cleanup()
  }
})
