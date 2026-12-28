import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import type { ImportCapabilities } from '../shared/types.ts'
import { LearnError } from './store.ts'

const MAX_PDF_PAGES = 1000
const MAX_IMAGE_DIMENSION = 2400
const MAX_IMAGE_PIXELS = 50_000_000

export interface ImportRenderer {
  renderPdfPages: typeof renderPdfPages
  renderOfficePages: typeof renderOfficePages
  convertImageToPng: typeof convertImageToPng
  getImportCapabilities: typeof getImportCapabilities
}

function messageOf(error: unknown): string {
  const err = error as any
  return String(err?.stderr || err?.message || error || '').trim().slice(0, 300)
}

function errorCode(error: unknown): string {
  return String((error as any)?.code ?? '')
}

function assertPixelBudget(width: unknown, height: unknown): void {
  const w = Math.trunc(Number(width))
  const h = Math.trunc(Number(height))
  if (!(w > 0) || !(h > 0)) return
  if (!Number.isSafeInteger(w * h) || w * h > MAX_IMAGE_PIXELS) {
    throw new Error(`图片像素过大（${w}×${h}），无法安全转换。`)
  }
}

function bytesFromImageData(value:any): { width: number; height: number; data: Buffer } {
  const width = Math.trunc(Number(value?.width))
  const height = Math.trunc(Number(value?.height))
  const raw = value?.data
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('图像尺寸无效。')
  }
  assertPixelBudget(width, height)
  if (!(raw instanceof Uint8Array) && !(raw instanceof Uint8ClampedArray) && !Buffer.isBuffer(raw)) {
    throw new Error('图像像素数据无效。')
  }
  const data = Buffer.from(raw)
  if (data.length < width * height * 4) throw new Error('图像像素数据不完整。')
  return { width, height, data }
}

/** BMP is decoded by bmp-js as ABGR bytes; normalize to RGBA for pngjs. */
function abgrToRgba(image:{ width: number; height: number; data: Buffer }): { width: number; height: number; data: Buffer } {
  const out = Buffer.alloc(image.width * image.height * 4)
  for (let i = 0; i + 3 < image.data.length; i += 4) {
    out[i] = image.data[i + 3]!
    out[i + 1] = image.data[i + 2]!
    out[i + 2] = image.data[i + 1]!
    out[i + 3] = image.data[i]!
  }
  return { width: image.width, height: image.height, data: out }
}

/**
 * bmp-js assumes a 40-byte DIB header and pixel data right after it. Many real BMP writers
 * (including macOS) emit V4/V5 headers with BI_BITFIELDS and a later pixel offset. Rewrite
 * common uncompressed 24/32-bit files (standard BGRA masks) into the layout bmp-js decodes.
 * 32-bit BI_RGB files without any alpha byte are treated as opaque, matching image viewers.
 */
function normalizeBmpForDecoder(raw: Buffer): Buffer {
  if (raw.length < 54 || raw.toString('ascii', 0, 2) !== 'BM') return raw
  const offset = raw.readUInt32LE(10)
  const headerSize = raw.readUInt32LE(14)
  const width = raw.readInt32LE(18)
  const height = raw.readInt32LE(22)
  const bitPP = raw.readUInt16LE(28)
  const compression = raw.readUInt32LE(30)
  if (headerSize < 40 || width <= 0 || height === 0 || offset > raw.length) return raw
  if (bitPP === 24) {
    if (compression !== 0) return raw
  } else if (bitPP === 32) {
    if (compression !== 0 && compression !== 3) return raw
    if (compression === 3) {
      if (raw.length < 70) return raw
      const rMask = raw.readUInt32LE(54)
      const gMask = raw.readUInt32LE(58)
      const bMask = raw.readUInt32LE(62)
      const aMask = raw.readUInt32LE(66)
      if (rMask !== 0xff0000 || gMask !== 0xff00 || bMask !== 0xff || (aMask !== 0 && aMask !== 0xff000000)) return raw
    }
  } else {
    return raw
  }
  const rowBytes = bitPP === 24 ? Math.ceil(width * 3 / 4) * 4 : width * 4
  const pixelBytes = rowBytes * Math.abs(height)
  if (offset + pixelBytes > raw.length) return raw
  const out = Buffer.alloc(54 + pixelBytes)
  raw.copy(out, 0, 0, 14)
  out.writeUInt32LE(54 + pixelBytes, 2)
  out.writeUInt32LE(54, 10)
  out.writeUInt32LE(40, 14)
  raw.copy(out, 18, 18, 54)
  out.writeUInt32LE(0, 30)
  raw.copy(out, 54, offset, offset + pixelBytes)
  if (bitPP === 32) {
    let hasAlpha = false
    for (let i = 57; i < out.length; i += 4) {
      if (out[i] !== 0) { hasAlpha = true; break }
    }
    if (!hasAlpha) for (let i = 57; i < out.length; i += 4) out[i] = 255
  }
  return out
}

function downsampleRgba(image:{ width: number; height: number; data: Buffer }, maxDimension = MAX_IMAGE_DIMENSION): { width: number; height: number; data: Buffer } {
  const longest = Math.max(image.width, image.height)
  if (longest <= maxDimension) return image
  const ratio = maxDimension / longest
  const width = Math.max(1, Math.round(image.width * ratio))
  const height = Math.max(1, Math.round(image.height * ratio))
  const out = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    const sy = Math.min(image.height - 1, Math.floor(y * image.height / height))
    for (let x = 0; x < width; x++) {
      const sx = Math.min(image.width - 1, Math.floor(x * image.width / width))
      const from = (sy * image.width + sx) * 4
      const to = (y * width + x) * 4
      out[to] = image.data[from]!
      out[to + 1] = image.data[from + 1]!
      out[to + 2] = image.data[from + 2]!
      out[to + 3] = image.data[from + 3]!
    }
  }
  return { width, height, data: out }
}

async function importOptional(specifier: string): Promise<any> {
  return import(specifier)
}

async function writePng(outPath:string, value:any): Promise<void> {
  let pngModule:any
  try {
    pngModule = await importOptional('pngjs')
  } catch (error:any) {
    throw new LearnError('AI_RENDER_UNAVAILABLE', 'PNG 编码模块不可用，无法生成可交给 AI 的页面图片。')
  }
  const PNG = pngModule.PNG ?? pngModule.default?.PNG ?? pngModule.default
  if (!PNG?.sync?.write) throw new LearnError('AI_RENDER_UNAVAILABLE', 'PNG 编码模块不可用，无法生成页面图片。')
  let image: { width: number; height: number; data: Buffer }
  try {
    image = downsampleRgba(bytesFromImageData(value))
    const png = new PNG({ width: image.width, height: image.height })
    png.data = image.data
    const encoded = PNG.sync.write(png)
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(outPath, encoded)
  } catch (error:any) {
    if (error instanceof LearnError) throw error
    throw new LearnError('AI_RENDER_FAILED', `PNG 图片写入失败：${messageOf(error)}`)
  }
}

async function loadPdfium(): Promise<any> {
  let pdfiumModule:any
  try {
    pdfiumModule = await import('@hyzyla/pdfium')
  } catch (error:any) {
    throw new LearnError('AI_RENDER_UNAVAILABLE', 'PDF 页面渲染引擎（pdfium）不可用，当前宿主无法渲染 PDF；可改用文本提取模式。')
  }
  const PDFiumLibrary = pdfiumModule.PDFiumLibrary ?? pdfiumModule.default?.PDFiumLibrary
  if (!PDFiumLibrary?.init) {
    throw new LearnError('AI_RENDER_UNAVAILABLE', 'PDF 页面渲染引擎（pdfium）不可用，当前宿主无法渲染 PDF；可改用文本提取模式。')
  }
  try {
    return await PDFiumLibrary.init()
  } catch (error:any) {
    throw new LearnError('AI_RENDER_UNAVAILABLE', `PDF 页面渲染引擎初始化失败：${messageOf(error)}`)
  }
}

// Keep the historical kit loader isolated to macOS. The current host should prefer officeKit.
async function loadLegacyLibreOfficeKit(): Promise<any> {
  if (process.platform !== 'darwin') {
    throw new LearnError('AI_RENDER_UNAVAILABLE', '当前宿主无法将 Word/Excel 渲染为页面，可改用文本提取模式。')
  }
  const candidates = [
    '@deepseek-ai/libreoffice-kit',
    '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/libreoffice-kit/lib/index.js',
  ]
  for (const candidate of candidates) {
    try { return await import(candidate.startsWith('/') ? pathToFileURL(candidate).href : candidate) } catch { /* try next */ }
  }
  throw new LearnError('AI_RENDER_UNAVAILABLE', '当前宿主无法将 Word/Excel 渲染为页面，可改用文本提取模式。')
}

/**
 * Render every PDF page to a PNG using pdfium (pure WASM), independent of host OS.
 * Output names remain page-0001.png ... and are returned in numeric page order.
 */
export async function renderPdfPages(inputPath:string, outDir:string, scale = 2, _ctx?:any): Promise<string[]> {
  fs.mkdirSync(outDir, { recursive: true })
  const raw = fs.readFileSync(inputPath)
  // PDF allows the %PDF- header anywhere in the first 1024 bytes (BOM or leading junk).
  if (raw.length === 0 || raw.subarray(0, 1024).indexOf(Buffer.from('%PDF-', 'ascii')) < 0) {
    throw new LearnError('AI_RENDER_FAILED', 'PDF 页面渲染失败：输入文件不是有效的 PDF。')
  }
  let lib:any
  let doc:any
  const pages:string[] = []
  try {
    lib = await loadPdfium()
    try {
      doc = await lib.loadDocument(new Uint8Array(raw))
    } catch (error:any) {
      throw new LearnError('AI_RENDER_FAILED', `PDF 页面渲染失败：无法打开 PDF（${messageOf(error)}）。`)
    }
    const count = typeof doc.getPageCount === 'function' ? Number(doc.getPageCount()) : [...doc.pages()].length
    if (!Number.isFinite(count) || count <= 0) throw new LearnError('AI_RENDER_FAILED', 'PDF 未能渲染出任何页面。')
    if (count > MAX_PDF_PAGES) throw new LearnError('PDF_TOO_LONG', 'PDF 超过 1000 页，请拆分后再导入。')
    const safeScale = Math.max(0.25, Math.min(4, Number.isFinite(Number(scale)) ? Number(scale) : 2))
    for (let i = 0; i < count; i++) {
      let page:any
      try {
        page = typeof doc.getPage === 'function' ? doc.getPage(i) : [...doc.pages()][i]
        if (!page) throw new Error('page missing')
        const img = await page.render({ scale: safeScale })
        const outPath = path.join(outDir, `page-${String(i + 1).padStart(4, '0')}.png`)
        await writePng(outPath, img)
        pages.push(outPath)
      } catch (error:any) {
        if (error instanceof LearnError) throw error
        throw new LearnError('AI_RENDER_FAILED', `PDF 页面渲染失败：第 ${i + 1} 页无法渲染（${messageOf(error)}）。`)
      } finally {
        try { page?.close?.() } catch { /* ignore */ }
      }
    }
    if (pages.length === 0) throw new LearnError('AI_RENDER_FAILED', 'PDF 未能渲染出任何页面。')
    return pages
  } catch (error:any) {
    if (error instanceof LearnError) throw error
    throw new LearnError('AI_RENDER_FAILED', `PDF 页面渲染失败：${messageOf(error)}`)
  } finally {
    try { doc?.destroy?.() } catch { /* ignore */ }
    try { lib?.destroy?.() } catch { /* ignore */ }
  }
}

function officeExtension(inputPath:string): string {
  return path.extname(inputPath).replace(/^\./, '').toLowerCase()
}

/** Render DOCX/XLSX to PNG pages. Prefer the DSH officeKit service; keep the macOS legacy kit only as fallback. */
export async function renderOfficePages(inputPath:string, outDir:string, ctx?:any): Promise<string[]> {
  fs.mkdirSync(outDir, { recursive: true })
  const bytes = fs.readFileSync(inputPath)
  if (bytes.length === 0) throw new LearnError('AI_RENDER_FAILED', 'Office 源文件为空，无法渲染。')
  const version = createHash('sha256').update(bytes).digest('hex')
  const extension = officeExtension(inputPath)
  const pdfPath = path.join(outDir, 'office.pdf')
  let officeKit:any
  try { officeKit = ctx?.get?.('officeKit') } catch { officeKit = undefined }
  if (typeof officeKit?.convert === 'function') {
    let result:any
    try {
      const source = {
        key: `ds-learn:office:${path.resolve(inputPath)}`,
        version,
        bytes: bytes.length,
        read: async (signal:AbortSignal, maxBytes:number) => {
          if (signal?.aborted) throw new Error('Office 转换已取消。')
          const limit = Math.max(1, Number(maxBytes) || bytes.length + 1)
          return { version, bytes: new Uint8Array(bytes.subarray(0, Math.min(bytes.length, limit + 1))) }
        },
      }
      result = await officeKit.convert({ extension, priority: 'foreground', source })
    } catch (error:any) {
      throw new LearnError('AI_RENDER_FAILED', `Word/Excel 页面渲染失败：${messageOf(error) || '当前宿主 Office 引擎转换失败'}。可改用文本提取模式。`)
    }
    const pdf = result?.pdf
    if (!(pdf instanceof Uint8Array) || pdf.length === 0) {
      throw new LearnError('AI_RENDER_FAILED', 'Word/Excel 页面渲染失败：Office 引擎没有返回 PDF。可改用文本提取模式。')
    }
    fs.writeFileSync(pdfPath, Buffer.from(pdf))
    return renderPdfPages(pdfPath, outDir, 2, ctx)
  }
  // Compatibility path for macOS hosts that only provide the bundled legacy converter.
  let kit:any
  try { kit = await loadLegacyLibreOfficeKit() } catch (error:any) {
    throw new LearnError('AI_RENDER_UNAVAILABLE', '当前宿主无法将 Word/Excel 渲染为页面，可改用文本提取模式。')
  }
  let converter:any
  try {
    converter = await kit.createConverter?.({ timeoutMs: 240_000 })
    if (!converter?.render) throw new Error('LibreOffice kit 未提供渲染器。')
    await converter.render({ inputPath, outputPath: pdfPath })
  } catch (error:any) {
    throw new LearnError('AI_RENDER_FAILED', `Office 页面渲染失败：${messageOf(error)}`)
  } finally {
    try { await converter?.dispose?.() } catch { /* ignore */ }
  }
  if (!fs.existsSync(pdfPath)) throw new LearnError('AI_RENDER_FAILED', 'Office 文档未能转成页面。')
  return renderPdfPages(pdfPath, outDir, 2, ctx)
}

/** Convert HEIC/BMP/TIFF (etc.) to a PNG using pure-JS/WASM decoders; no platform commands. */
export async function convertImageToPng(inputPath:string, outPath:string): Promise<string> {
  const ext = path.extname(inputPath).toLowerCase()
  let image: { width: number; height: number; data: Buffer }
  try {
    const raw = fs.readFileSync(inputPath)
    if (ext === '.heic' || ext === '.heif') {
      const mod:any = await importOptional('heic-decode')
      const decode = mod.default?.default ?? mod.default ?? mod
      if (typeof decode !== 'function') throw new Error('HEIC 解码器不可用。')
      image = bytesFromImageData(await decode({ buffer: raw }))
    } else if (ext === '.bmp') {
      if (raw.length >= 26 && raw.toString('ascii', 0, 2) === 'BM') {
        assertPixelBudget(raw.readInt32LE(18), raw.readInt32LE(22))
      }
      const mod:any = await importOptional('bmp-js')
      const decoder = mod.default ?? mod
      const decoded = decoder.decode(normalizeBmpForDecoder(raw))
      image = abgrToRgba(bytesFromImageData(decoded))
    } else if (ext === '.tif' || ext === '.tiff') {
      const mod:any = await importOptional('utif')
      const UTIF = mod.default ?? mod
      const ifds = UTIF.decode(raw)
      if (!Array.isArray(ifds) || ifds.length === 0) throw new Error('TIFF 没有可读取的图像帧。')
      assertPixelBudget(ifds[0]?.width, ifds[0]?.height)
      UTIF.decodeImage(raw, ifds[0])
      const rgba = UTIF.toRGBA8(ifds[0])
      image = bytesFromImageData({ width: ifds[0]?.width, height: ifds[0]?.height, data: rgba })
    } else {
      throw new LearnError('AI_RENDER_UNAVAILABLE', `当前宿主不支持将 ${ext || '该格式'} 图片转换为 PNG。`)
    }
  } catch (error:any) {
    if (error instanceof LearnError) throw error
    throw new LearnError('AI_RENDER_FAILED', `图片格式转换失败：${messageOf(error) || '当前宿主缺少对应的图片解码模块'}`)
  }
  await writePng(outPath, image)
  if (!fs.existsSync(outPath)) throw new LearnError('AI_RENDER_FAILED', '图片格式转换失败。')
  return outPath
}

async function canImport(specifier:string): Promise<boolean> {
  try { await import(specifier); return true } catch { return false }
}

/** Capability probes must never hold the Import page hostage if a host engine probe stalls. */
async function probeWithTimeout<T>(probe: () => Promise<T | undefined> | T | undefined, fallback: T, ms = 6000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const attempt: Promise<T> = Promise.resolve()
    .then(probe)
    .then(value => (value === undefined ? fallback : value), () => fallback)
  try {
    return await Promise.race<T>([
      attempt,
      new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), ms) }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Lightweight runtime capability report used by the import UI and live probes. */
export async function getImportCapabilities(ctx?:any, platform: string = process.platform): Promise<ImportCapabilities> {
  const [pdfiumModule, pngModule, heic, bmp, tiff] = await Promise.all([
    importOptional('@hyzyla/pdfium').catch(() => null),
    importOptional('pngjs').catch(() => null),
    canImport('heic-decode'),
    canImport('bmp-js'),
    canImport('utif'),
  ])
  const pdfLib = (pdfiumModule as any)?.PDFiumLibrary ?? (pdfiumModule as any)?.default?.PDFiumLibrary
  const pngOk = Boolean((pngModule as any)?.PNG ?? (pngModule as any)?.default?.PNG)
  const pdf = Boolean(pdfLib?.init) && pngOk
  let officeKit:any
  try { officeKit = ctx?.get?.('officeKit') } catch { officeKit = undefined }
  let officeKitOk = false
  if (typeof officeKit?.convert === 'function' && typeof officeKit?.discoverRuntime === 'function') {
    officeKitOk = Boolean(await probeWithTimeout<any>(() => officeKit.discoverRuntime(), undefined))
  }
  let legacyOffice = false
  if (platform === 'darwin' && !officeKitOk) {
    try {
      const kit:any = await probeWithTimeout<any>(() => loadLegacyLibreOfficeKit(), undefined)
      if (typeof kit?.createConverter === 'function') {
        if (typeof kit.discoverRuntime === 'function') {
          legacyOffice = Boolean(await probeWithTimeout<any>(() => kit.discoverRuntime(), undefined))
        } else {
          legacyOffice = true
        }
      }
    } catch {
      legacyOffice = false
    }
  }
  const office = officeKitOk || legacyOffice
  const engines = {
    pdf: pdf ? ['pdfium'] : [],
    office: officeKitOk ? ['dsh-office-kit'] : legacyOffice ? ['libreoffice-kit'] : [],
    images: [heic ? 'heic-decode' : '', bmp ? 'bmp-js' : '', tiff ? 'utif' : ''].filter(Boolean),
  }
  const notes:string[] = []
  notes.push('PDF 页面使用纯 WASM 的 pdfium 渲染；文本提取是跨平台兼容降级，可能丢失公式、版式、图片或扫描内容。')
  if (!office) notes.push('当前宿主无法将 Word/Excel 渲染为页面，可改用文本提取模式。')
  if (!pdf) notes.push('PDF 页面渲染引擎不可用，PDF 只能尝试文本提取模式。')
  if (!heic || !bmp || !tiff) notes.push('部分 HEIC/BMP/TIFF 图片转换器不可用，仅 PNG/JPG/WebP/GIF 可直传。')
  return {
    platform,
    page: { pdf, office, images: true },
    text: { pdf: true, office: true },
    imageConvert: { heic, bmp, tiff },
    engines,
    notes,
  }
}
