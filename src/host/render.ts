import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'
import { LearnError } from './store.ts'

const execFileAsync = promisify(execFile)

/**
 * Pure format conversion: PDF pages are rendered to PNG by macOS PDFKit (JXA).
 * No text extraction and no semantic recognition happens here — the images are
 * handed to the vision-capable AI in the import worker.
 */
const PDF_RENDER_JXA = `
ObjC.import('Foundation');
ObjC.import('AppKit');
ObjC.import('PDFKit');
function run(argv) {
  var input = argv[0], outDir = argv[1], scale = parseFloat(argv[2] || '2');
  var doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(input));
  if (!doc || doc.isNil()) throw new Error('cannot open pdf');
  $.NSFileManager.defaultManager.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(outDir, true, $(), null);
  var count = doc.pageCount;
  for (var i = 0; i < count; i++) {
    var page = doc.pageAtIndex(i);
    var box = page.boundsForBox($.PDFDisplayBoxMediaBox);
    var w = Math.max(1, Math.round(box.size.width * scale)), h = Math.max(1, Math.round(box.size.height * scale));
    var img = page.thumbnailOfSizeForBox($.NSMakeSize(w, h), $.PDFDisplayBoxMediaBox);
    var tiff = img.TIFFRepresentation;
    var rep = $.NSBitmapImageRep.imageRepWithData(tiff);
    var png = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
    var p = outDir + '/page-' + ('0000' + (i + 1)).slice(-4) + '.png';
    if (!png.writeToFileAtomically(p, true)) throw new Error('cannot write ' + p);
  }
  return String(count);
}
`

export async function renderPdfPages(inputPath: string, outDir: string, scale = 2): Promise<string[]> {
  fs.mkdirSync(outDir, { recursive: true })
  const scriptPath = path.join(outDir, '.render-pdf.js')
  fs.writeFileSync(scriptPath, PDF_RENDER_JXA, 'utf8')
  try {
    await execFileAsync('/usr/bin/osascript', ['-l', 'JavaScript', scriptPath, inputPath, outDir, String(scale)], { maxBuffer: 2 * 1024 * 1024 })
  } catch (error: any) {
    throw new LearnError('AI_RENDER_FAILED', `PDF 页面渲染失败：${String(error?.stderr || error?.message || error).slice(0, 300)}`)
  }
  const pages = fs.readdirSync(outDir).filter(f => /^page-\d+\.png$/.test(f)).sort()
  if (pages.length === 0) throw new LearnError('AI_RENDER_FAILED', 'PDF 未能渲染出任何页面。')
  return pages.map(f => path.join(outDir, f))
}

async function loadLibreOfficeKit(): Promise<any> {
  const candidates = [
    '@deepseek-ai/libreoffice-kit',
    '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/libreoffice-kit/lib/index.js',
  ]
  for (const candidate of candidates) {
    try { return await import(candidate.startsWith('/') ? pathToFileURL(candidate).href : candidate) } catch { /* try next */ }
  }
  throw new LearnError('AI_RENDER_UNAVAILABLE', 'Office 页面渲染引擎不可用，无法把 Word/Excel 转成页面图片交给 AI。')
}

/** Convert DOCX/XLSX to PDF with DSH's LibreOffice kit, then render pages to images. */
export async function renderOfficePages(inputPath: string, outDir: string): Promise<string[]> {
  fs.mkdirSync(outDir, { recursive: true })
  const kit = await loadLibreOfficeKit()
  const pdfPath = path.join(outDir, 'office.pdf')
  let converter: any
  try {
    converter = await kit.createConverter({ timeoutMs: 240_000 })
    await converter.render({ inputPath, outputPath: pdfPath })
  } catch (error: any) {
    throw new LearnError('AI_RENDER_FAILED', `Office 页面渲染失败：${String(error?.message ?? error).slice(0, 300)}`)
  } finally {
    try { await converter?.dispose?.() } catch { /* ignore */ }
  }
  if (!fs.existsSync(pdfPath)) throw new LearnError('AI_RENDER_FAILED', 'Office 文档未能转成页面。')
  return renderPdfPages(pdfPath, outDir, 2)
}

/** Convert any non-web image (HEIC, BMP, …) to PNG with macOS sips before making it an AI attachment. */
export async function convertImageToPng(inputPath: string, outPath: string): Promise<string> {
  try {
    await execFileAsync('/usr/bin/sips', ['-s', 'format', 'png', '-Z', '2400', inputPath, '--out', outPath], { maxBuffer: 2 * 1024 * 1024 })
  } catch (error: any) {
    throw new LearnError('AI_RENDER_FAILED', `图片格式转换失败：${String(error?.stderr || error?.message || error).slice(0, 300)}`)
  }
  if (!fs.existsSync(outPath)) throw new LearnError('AI_RENDER_FAILED', '图片格式转换失败。')
  return outPath
}
