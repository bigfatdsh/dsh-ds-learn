import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { LearnError, LearnStore } from '../src/host/store.ts'
import { LearnService } from '../src/host/service.ts'
import { renderPdfPages, renderOfficePages, convertImageToPng, getImportCapabilities } from '../src/host/render.ts'

const require = createRequire(import.meta.url)
const { PNG } = require('pngjs')
const here = path.dirname(fileURLToPath(import.meta.url))
const fixtures = path.join(here, 'fixtures')
const samplePdfPath = path.join(fixtures, 'sample.pdf')
const sampleDocxPath = path.join(fixtures, 'sample.docx')
const samplePdf = fs.readFileSync(samplePdfPath)
const sampleDocx = fs.readFileSync(sampleDocxPath)
const legacyKitPath = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/libreoffice-kit/lib/index.js'
const PNG_SIGNATURE = '89504e470d0a1a0a'

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-xplat-'))
}

async function expectLearnError(promise, code, pattern) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof LearnError, `expected LearnError, got ${String(error)}`)
    assert.equal(error.code, code)
    if (pattern) assert.match(String(error.message), pattern)
    return true
  })
}

const offlineCtx = { get: () => undefined }
const officeKitCtx = { get: (name) => name === 'officeKit' ? { convert: async () => ({ pdf: new Uint8Array(samplePdf) }), discoverRuntime: async () => ({ engine: 'test' }) } : undefined }

test('import rendering sources and built host bundle contain no macOS-only system commands', () => {
  const hostDir = path.join(here, '..', 'src', 'host')
  for (const name of fs.readdirSync(hostDir)) {
    if (!name.endsWith('.ts')) continue
    const text = fs.readFileSync(path.join(hostDir, name), 'utf8')
    assert.ok(!text.includes('/usr/bin/osascript'), `${name} must not call /usr/bin/osascript`)
    assert.ok(!text.includes('/usr/bin/sips'), `${name} must not call /usr/bin/sips`)
  }
  const renderSource = fs.readFileSync(path.join(hostDir, 'render.ts'), 'utf8')
  assert.ok(!renderSource.includes('node:child_process'), 'render.ts must not spawn platform commands')
  const bundlePath = path.join(here, '..', 'index.js')
  if (fs.existsSync(bundlePath)) {
    const bundle = fs.readFileSync(bundlePath, 'utf8')
    assert.ok(!bundle.includes('/usr/bin/osascript'), 'built host bundle must not call /usr/bin/osascript')
    assert.ok(!bundle.includes('/usr/bin/sips'), 'built host bundle must not call /usr/bin/sips')
    assert.ok(bundle.includes('@hyzyla/pdfium'), 'built host bundle must load the cross-platform PDF engine')
  }
})

test('PDFium renders the fixture PDF to numbered PNG pages without platform tools', async () => {
  const dir = tmpDir()
  try {
    const pages = await renderPdfPages(samplePdfPath, dir, 2)
    assert.deepEqual(pages, [path.join(dir, 'page-0001.png')])
    const png = fs.readFileSync(pages[0])
    assert.equal(png.subarray(0, 8).toString('hex'), PNG_SIGNATURE)
    assert.ok(png.length > 1000, 'rendered page should contain real pixels')
    assert.ok(png.readUInt32BE(16) > 0 && png.readUInt32BE(20) > 0)
    const decoded = PNG.sync.read(png)
    assert.ok(decoded.width > 0 && decoded.height > 0)
    // A page that is not blank contains varied pixel values.
    const unique = new Set()
    for (let i = 0; i < decoded.data.length && unique.size < 8; i += 4) unique.add(decoded.data[i])
    assert.ok(unique.size > 1, 'rendered page should not be blank')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('PDF rendering rejects invalid input and unsupported scale gracefully', async () => {
  const dir = tmpDir()
  try {
    const notPdf = path.join(dir, 'fake.pdf')
    fs.writeFileSync(notPdf, 'not a pdf file')
    await expectLearnError(renderPdfPages(notPdf, dir), 'AI_RENDER_FAILED', /不是有效的 PDF/)
    const pages = await renderPdfPages(samplePdfPath, path.join(dir, 'scaled'), 0.4)
    assert.equal(pages.length, 1)
    assert.equal(fs.readFileSync(pages[0]).subarray(0, 8).toString('hex'), PNG_SIGNATURE)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('capabilities report pdfium, officeKit and pure-JS image decoders', async () => {
  const caps = await getImportCapabilities(officeKitCtx)
  assert.equal(caps.platform, process.platform)
  assert.deepEqual(caps.page, { pdf: true, office: true, images: true })
  assert.deepEqual(caps.text, { pdf: true, office: true })
  assert.deepEqual(caps.imageConvert, { heic: true, bmp: true, tiff: true })
  assert.deepEqual(caps.engines.pdf, ['pdfium'])
  assert.deepEqual(caps.engines.office, ['dsh-office-kit'])
  assert.deepEqual(caps.engines.images, ['heic-decode', 'bmp-js', 'utif'])
  assert.ok(Array.isArray(caps.notes) && caps.notes.some(note => /pdfium/.test(note)))
})

test('capabilities without officeKit only fall back to the legacy kit on macOS', async () => {
  const linuxCaps = await getImportCapabilities(offlineCtx, 'linux')
  assert.equal(linuxCaps.page.office, false)
  assert.deepEqual(linuxCaps.engines.office, [])
  assert.ok(linuxCaps.notes.some(note => /无法将 Word\/Excel 渲染为页面.*文本提取模式/.test(note)))
  const caps = await getImportCapabilities(offlineCtx)
  assert.match(caps.platform, /darwin|win32|linux|android/)
  assert.equal(caps.page.office, caps.engines.office.length > 0)
  if (!caps.page.office) {
    assert.ok(caps.notes.some(note => /无法将 Word\/Excel 渲染为页面.*文本提取模式/.test(note)))
  }
  assert.deepEqual(caps.page.pdf, true)
})

test('officeKit capability requires discoverRuntime to report an available engine', async () => {
  const missingRuntime = { get: (name) => name === 'officeKit' ? { convert: async () => ({}), discoverRuntime: async () => undefined } : undefined }
  const caps = await getImportCapabilities(missingRuntime, 'linux')
  assert.equal(caps.page.office, false)
  const legacyExports = { get: (name) => name === 'officeKit' ? { convert: async () => ({}) } : undefined }
  const capsWithoutProbe = await getImportCapabilities(legacyExports, 'linux')
  assert.equal(capsWithoutProbe.page.office, false)
})

test('renderOfficePages converts through ctx officeKit and renders the returned PDF with PDFium', async () => {
  const dir = tmpDir()
  let seen
  const ctx = {
    get: (name) => name === 'officeKit' ? {
      convert: async (request) => {
        seen = request
        return { pdf: new Uint8Array(samplePdf) }
      },
    } : undefined,
  }
  try {
    const pages = await renderOfficePages(sampleDocxPath, dir, ctx)
    assert.deepEqual(pages, [path.join(dir, 'page-0001.png')])
    assert.equal(fs.readFileSync(pages[0]).subarray(0, 8).toString('hex'), PNG_SIGNATURE)
    assert.deepEqual(fs.readFileSync(path.join(dir, 'office.pdf')), samplePdf)
    assert.ok(seen, 'officeKit.convert should be called')
    assert.equal(seen.extension, 'docx')
    assert.equal(seen.priority, 'foreground')
    assert.equal(seen.source.version, createHash('sha256').update(sampleDocx).digest('hex'))
    assert.equal(seen.source.bytes, sampleDocx.length)
    assert.equal(seen.source.key, `ds-learn:office:${path.resolve(sampleDocxPath)}`)
    const signal = new AbortController().signal
    const full = await seen.source.read(signal, sampleDocx.length)
    assert.equal(full.version, seen.source.version)
    assert.ok(full.bytes instanceof Uint8Array)
    assert.deepEqual(Buffer.from(full.bytes), sampleDocx)
    const bounded = await seen.source.read(signal, 10)
    assert.ok(bounded.bytes.length <= 11, 'bounded read should not exceed maxBytes plus one sentinel byte')
    assert.deepEqual(Buffer.from(bounded.bytes), sampleDocx.subarray(0, 11))
    const aborted = new AbortController()
    aborted.abort()
    await assert.rejects(() => seen.source.read(aborted.signal, sampleDocx.length), /取消/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('officeKit conversion failures are reported with an actionable text-fallback hint', async () => {
  const dir = tmpDir()
  try {
    const throwing = { get: () => ({ convert: async () => { throw new Error('engine exploded') } }) }
    await expectLearnError(renderOfficePages(sampleDocxPath, path.join(dir, 'a'), throwing), 'AI_RENDER_FAILED',
      /Word\/Excel 页面渲染失败.*engine exploded.*文本提取模式/s)
    const empty = { get: () => ({ convert: async () => ({}) }) }
    await expectLearnError(renderOfficePages(sampleDocxPath, path.join(dir, 'b'), empty), 'AI_RENDER_FAILED',
      /没有返回 PDF.*文本提取模式/s)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function assertPixel(image, x, y, expected, tolerance = 0) {
  const offset = (y * image.width + x) * 4
  for (let channel = 0; channel < 4; channel++) {
    const actual = image.data[offset + channel]
    assert.ok(Math.abs(actual - expected[channel]) <= tolerance,
      `pixel (${x},${y}) channel ${channel}: expected ${expected[channel]}±${tolerance}, got ${actual}`)
  }
}

test('HEIC, BMP and TIFF images convert to PNG with correct colors on any platform', async () => {
  const dir = tmpDir()
  try {
    for (const ext of ['heic', 'bmp', 'tiff']) {
      const out = path.join(dir, ext + '.png')
      const result = await convertImageToPng(path.join(fixtures, `sample-tiny.${ext}`), out)
      assert.equal(result, out)
      const png = PNG.sync.read(fs.readFileSync(out))
      assert.equal(png.width, 64)
      assert.equal(png.height, 64)
      const tolerance = ext === 'heic' ? 24 : 0
      assertPixel(png, 8, 32, [200, 80, 30, 255], tolerance)
      assertPixel(png, 56, 32, [40, 160, 220, 255], tolerance)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function makeBmp32(width, height, bgr, alpha) {
  const pixels = Buffer.alloc(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    pixels[i * 4] = bgr[0]
    pixels[i * 4 + 1] = bgr[1]
    pixels[i * 4 + 2] = bgr[2]
    pixels[i * 4 + 3] = alpha
  }
  const header = Buffer.alloc(54)
  header.write('BM', 0, 'ascii')
  header.writeUInt32LE(54 + pixels.length, 2)
  header.writeUInt32LE(54, 10)
  header.writeUInt32LE(40, 14)
  header.writeInt32LE(width, 18)
  header.writeInt32LE(height, 22)
  header.writeUInt16LE(1, 26)
  header.writeUInt16LE(32, 28)
  header.writeUInt32LE(0, 30)
  header.writeUInt32LE(pixels.length, 34)
  return Buffer.concat([header, pixels])
}

test('32-bit BI_RGB BMP without alpha bytes converts as opaque with correct channels', async () => {
  const dir = tmpDir()
  const input = path.join(dir, 'opaque.bmp')
  const output = path.join(dir, 'opaque.png')
  try {
    fs.writeFileSync(input, makeBmp32(2, 2, [30, 80, 200], 0))
    await convertImageToPng(input, output)
    const png = PNG.sync.read(fs.readFileSync(output))
    assert.equal(png.width, 2)
    assert.equal(png.height, 2)
    assertPixel(png, 0, 0, [200, 80, 30, 255])
    assertPixel(png, 1, 1, [200, 80, 30, 255])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('image conversion reports corrupt and unsupported inputs with friendly errors', async () => {
  const dir = tmpDir()
  try {
    const corrupt = path.join(dir, 'broken.heic')
    fs.writeFileSync(corrupt, Buffer.from('not a heic'))
    await expectLearnError(convertImageToPng(corrupt, path.join(dir, 'x.png')), 'AI_RENDER_FAILED', /图片格式转换失败/)
    const unknown = path.join(dir, 'image.xyz')
    fs.writeFileSync(unknown, Buffer.from('whatever'))
    await expectLearnError(convertImageToPng(unknown, path.join(dir, 'y.png')), 'AI_RENDER_UNAVAILABLE', /不支持将 \.xyz 图片转换为 PNG/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('imports.capabilities validates the space and reports capabilities through the RPC dispatcher', async () => {
  const dir = tmpDir()
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const service = new LearnService(officeKitCtx, store, dir)
  try {
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    const caps = await service.dispatch('imports.capabilities', { spaceId })
    assert.equal(caps.platform, process.platform)
    assert.equal(caps.page.pdf, true)
    assert.equal(caps.page.office, true)
    assert.ok(caps.engines.office.includes('dsh-office-kit'))
    assert.ok(caps.engines.pdf.includes('pdfium'))
    await assert.rejects(service.dispatch('imports.capabilities', {}), (error) => error instanceof LearnError && error.code === 'MISSING_SPACE')
    await assert.rejects(service.dispatch('imports.capabilities', { spaceId: 'missing-space' }), (error) => error instanceof LearnError)
  } finally {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
