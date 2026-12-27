import path from 'node:path'
import { MAX_IMPORT_FILE_BYTES } from '../shared/types.ts'
import { LearnError } from './store.ts'

export function stripHtml(html: string): { title: string; text: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  const title = decodeEntities(titleMatch?.[1] ?? '').replace(/\s+/g, ' ').trim()
  let s = html
  s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ')
  s = s.replace(/<style[\s\S]*?<\/style>/gi, ' ')
  s = s.replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
  s = s.replace(/<(?:br|hr)\s*\/?>/gi, '\n')
  s = s.replace(/<\/(?:p|div|section|article|li|h[1-6]|tr|blockquote)>/gi, '\n')
  s = s.replace(/<li[^>]*>/gi, '- ')
  s = s.replace(/<[^>]+>/g, '')
  s = decodeEntities(s)
  s = s.replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim()
  return { title: title || '', text: s }
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => { try { return String.fromCodePoint(parseInt(h, 16)) } catch { return '' } })
    .replace(/&#(\d+);/g, (_m, d) => { try { return String.fromCodePoint(Number(d)) } catch { return '' } })
    .replace(/&amp;/g, '&')
}

const TEXT_EXT = ['.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.html', '.htm', '.yml', '.yaml']

/** Format-only table decoding: never guess question/answer columns or types — AI reads the table. */
function tableToMarkdown(rows: unknown[][]): string {
  const clean = rows.filter(r => Array.isArray(r) && r.some(c => String(c ?? '').trim() !== '')).map(r => r.map(c => String(c ?? '').trim()))
  if (clean.length === 0) return ''
  const width = Math.max(...clean.map(r => r.length))
  const cell = (v: unknown) => String(v ?? '').trim().replace(/\|/g, '\\|').replace(/\n/g, ' ')
  const line = (r: unknown[]) => `| ${Array.from({ length: width }, (_, i) => cell(r[i])).join(' | ')} |`
  return [line(clean[0]!), `| ${Array.from({ length: width }, () => '---').join(' | ')} |`, ...clean.slice(1).map(line)].join('\n')
}

/**
 * Format-only PDF layout reconstruction: PDF.js often emits glyph runs in drawing order.
 * Sorting text items by baseline (top → bottom) then x restores readable lines before the
 * text is sent to the model. No semantic interpretation is performed here.
 */
function reconstructPdfPageText(items: any[]): string {
  const glyphs = (Array.isArray(items) ? items : [])
    .filter(it => String(it?.str ?? '').trim() !== '' && it?.dir !== 'ttb')
    .map(it => ({
      s: String(it.str), x: Number(it.x) || 0, y: Number(it.y) || 0, w: Number(it.width) || 0,
      h: Number(it.height) || Number(it.fontSize) || 10,
    }))
  if (glyphs.length === 0) return ''
  glyphs.sort((a, b) => Math.abs(b.y - a.y) > 4 ? b.y - a.y : a.x - b.x)
  const lines: Array<{ y: number; text: string; lastX: number; lastH: number }> = []
  for (const g of glyphs) {
    let line = lines[lines.length - 1]
    if (!line || Math.abs(line.y - g.y) > 4) {
      line = { y: g.y, text: '', lastX: 0, lastH: g.h }
      lines.push(line)
    }
    const gap = g.x - line.lastX
    const shouldSpace = line.text.length > 0 && gap > Math.max(1.2, Math.min(line.lastH, g.h) * 0.16)
    if (shouldSpace) line.text += ' '
    line.text += g.s
    line.lastX = g.x + g.w
    line.lastH = g.h
  }
  return lines.map(line => line.text.replace(/[ \t]+/g, ' ').trim()).filter(Boolean).join('\n')
}

export async function textFromBuffer(name: string, mime: string, buffer: Buffer): Promise<{ text: string; warnings: string[] }> {
  const ext = path.extname(name).toLowerCase()
  const warnings: string[] = []
  if (ext === '.csv' || ext === '.tsv' || mime.includes('csv')) {
    try {
      // @ts-ignore optional dependency resolved at build time
      const { parse } = await import('csv-parse/sync')
      const rows: unknown[][] = parse(buffer.toString('utf8'), { bom: true, relax_column_count: true, skip_empty_lines: true, delimiter: ext === '.tsv' ? '\t' : ',' })
      return { text: tableToMarkdown(rows), warnings }
    } catch (error: any) {
      throw new LearnError('CSV_PARSE_FAILED', `CSV 解析失败：${error?.message ?? '未知错误'}`)
    }
  }
  if (TEXT_EXT.includes(ext) || mime.startsWith('text/')) {
    let text = buffer.toString('utf8')
    if (ext === '.html' || ext === '.htm' || mime.includes('html')) text = stripHtml(text).text
    return { text, warnings }
  }
  if (ext === '.docx' || mime.includes('wordprocessingml')) {
    try {
      // @ts-ignore optional dependency resolved at build time
      const mammoth: any = await import('mammoth')
      const result = await mammoth.extractRawText({ buffer })
      return { text: String(result.value ?? ''), warnings: result.messages?.length ? [`Word 解析提示：${result.messages.length} 条`] : [] }
    } catch (error: any) {
      throw new LearnError('DOCX_PARSE_FAILED', `Word 文档解析失败：${error?.message ?? '未知错误'}`)
    }
  }
  if (ext === '.pdf' || mime === 'application/pdf') {
    try {
      // @ts-ignore optional dependency resolved at build time
      const { extractTextItems, extractText, getDocumentProxy } = await import('unpdf')
      const pdf: any = await getDocumentProxy(new Uint8Array(buffer))
      const totalPages = Number(pdf.numPages ?? 0)
      if (totalPages > 1000) throw new LearnError('PDF_TOO_LONG', 'PDF 超过 1000 页，请拆分后再导入。')
      const result: any = await extractTextItems(pdf)
      let pages: string[] = Array.isArray(result.items) ? result.items.map((items: any[]) => reconstructPdfPageText(items)) : []
      if (!pages.some(p => p.trim())) {
        // Fallback for unusual PDFs where structured text items are unavailable.
        const legacy: any = await extractText(pdf, { mergePages: false })
        pages = Array.isArray(legacy.text) ? legacy.text : [String(legacy.text ?? '')]
      }
      const text = pages.map((t, i) => `\n第 ${i + 1} 页\n${t}`).join('\n').replace(/\n{3,}/g, '\n\n').trim()
      await pdf.destroy?.()
      if (!text.replace(/第 \d+ 页/g, '').trim()) {
        warnings.push('这个 PDF 没有可提取的文字，可能是扫描件。请将题目截图发给 AI 导师识别，或先 OCR 后再导入。')
      }
      return { text, warnings }
    } catch (error: any) {
      throw new LearnError('PDF_PARSE_FAILED', `PDF 解析失败：${error?.message ?? '未知错误'}`)
    }
  }
  if (ext === '.xlsx' || ext === '.xls' || mime.includes('spreadsheet')) {
    try {
      // @ts-ignore optional dependency resolved at build time
      const mod: any = await import('read-excel-file/node')
      const readXlsxFile = mod.default ?? mod
      const loaded = await readXlsxFile(buffer, { getSheets: true })
      const lines: string[] = []
      for (const sheet of (Array.isArray(loaded) ? loaded : [])) {
        const sheetName = String(sheet?.sheet ?? sheet?.name ?? 'Sheet')
        lines.push(`# ${sheetName}`)
        const rows: any[] = Array.isArray(sheet?.data) ? sheet.data : []
        const tabular = tableToMarkdown(rows)
        lines.push(tabular)
      }
      return { text: lines.join('\n'), warnings }
    } catch (error: any) {
      throw new LearnError('XLSX_PARSE_FAILED', `表格解析失败：${error?.message ?? '未知错误'}`)
    }
  }
  if (mime.startsWith('image/') || ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) {
    throw new LearnError('IMAGE_IMPORT_UNSUPPORTED', '图片导入需要先由 AI 做文字识别；请把图片发到导师会话中解析，或改用文本/Word/PDF 导入。')
  }
  throw new LearnError('UNSUPPORTED_FILE', '暂不支持这种文件。可导入 .docx、.pdf、.xlsx、.csv、.md、.txt。')
}

function mainPathOfShare(messages: any[]): any[] {
  if (!Array.isArray(messages) || messages.length === 0) return []
  const ids = new Set(messages.map(m => String(m?.message_id ?? m?.id ?? '')))
  const children = new Map<string, any[]>()
  let root: any
  for (const m of messages) {
    const parent = m?.parent_id !== undefined && m?.parent_id !== null ? String(m.parent_id) : ''
    if (!parent || !ids.has(parent) || parent === String(m?.message_id ?? '')) {
      if (!root) root = m
      continue
    }
    const arr = children.get(parent)
    if (arr) arr.push(m); else children.set(parent, [m])
  }
  if (!root) root = messages[0]
  const out: any[] = []
  const seen = new Set<string>()
  let cur: any = root
  while (cur && out.length < 400) {
    const id = String(cur.message_id ?? cur.id ?? '')
    if (id && seen.has(id)) break
    if (id) seen.add(id)
    out.push(cur)
    const kids = children.get(id)
    cur = kids?.[0]
  }
  return out.length ? out : messages
}

async function fetchDeepSeekShare(shareId: string): Promise<{ title: string; text: string; url: string }> {
  const api = new URL('https://chat.deepseek.com/api/v0/share/content')
  api.searchParams.set('share_id', shareId)
  const res = await fetch(api, { redirect: 'error', signal: AbortSignal.timeout(15000), headers: { accept: 'application/json' } })
  if (!res.ok) throw new LearnError('SHARE_FETCH_FAILED', `DeepSeek 分享接口返回 ${res.status}。请把分享正文粘贴到文本框里，或稍后再试。`)
  const raw = await res.text()
  if (raw.length > 16 * 1024 * 1024) throw new LearnError('SHARE_FETCH_FAILED', '分享内容过大，请分段粘贴正文导入。')
  let payload: any
  try { payload = JSON.parse(raw) } catch { throw new LearnError('SHARE_FETCH_FAILED', 'DeepSeek 分享接口返回了非 JSON 内容。请把分享正文粘贴到文本框里。') }
  const data = payload?.data
  const biz = data?.biz_data
  if (data?.biz_code !== 0 || !biz || !Array.isArray(biz.messages)) {
    throw new LearnError('SHARE_FETCH_FAILED', '这个分享链接暂时无法解析（可能已失效或接口格式变化）。请把可见正文粘贴到文本框里导入。')
  }
  const messages = mainPathOfShare(biz.messages)
  const lines: string[] = []
  let firstUser = ''
  let useful = 0
  for (const m of messages) {
    const role = String(m?.role ?? '').toUpperCase()
    const fragments = Array.isArray(m?.fragments) ? m.fragments : []
    const textParts: string[] = []
    for (const f of fragments) {
      const t = String(f?.type ?? '').toUpperCase()
      if ((t === 'REQUEST' || t === 'RESPONSE') && typeof f?.content === 'string' && f.content.trim()) textParts.push(f.content.trim())
    }
    const content = textParts.join('\n\n').trim()
    if (!content) continue
    useful += 1
    if (role === 'USER') {
      if (!firstUser) firstUser = content
      lines.push(`用户：${content}`)
    } else {
      lines.push(`助手：${content}`)
    }
  }
  if (useful === 0) throw new LearnError('SHARE_EMPTY', '分享里没有可读取的对话正文。请把正文粘贴到文本框里导入。')
  let title = String(biz.title ?? '').trim()
  if (!title || title === 'Shared Conversation' || title === 'DeepSeek') {
    title = firstUser.replace(/\s+/g, ' ').slice(0, 34) || 'DeepSeek 分享对话'
  }
  return { title, text: `# ${title}\n\n${lines.join('\n\n')}`, url: `https://chat.deepseek.com/share/${shareId}` }
}

export async function readUrlText(rawUrl: string): Promise<{ title: string; text: string; url: string }> {
  let url: URL
  try { url = new URL(rawUrl.trim()) } catch { throw new LearnError('INVALID_URL', '请输入完整的 http(s) 链接。') }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new LearnError('INVALID_URL', '只支持 http(s) 链接。')
  if (url.hostname === 'chat.deepseek.com') {
    const m = /^\/share\/([A-Za-z0-9_-]{6,80})\/?$/.exec(url.pathname)
    if (m) return fetchDeepSeekShare(m[1]!)
  }
  // Deliberately do not server-fetch arbitrary URLs: the product only needs DeepSeek share
  // links, and accepting arbitrary hosts (even with DNS pre-checks) opens an SSRF surface.
  throw new LearnError('URL_UNSUPPORTED', '目前只支持 DeepSeek 分享链接（https://chat.deepseek.com/share/...）。其他网页请把正文粘贴到文本框里导入。')
}

export async function resolveInputText(input: { text?: string; url?: string; fileName?: string; mime?: string; base64?: string }): Promise<{ name: string; kind: 'file' | 'share' | 'text'; text: string; warnings: string[] }> {
  let sourceName = input.fileName || '粘贴的文本'
  let kind: 'file' | 'share' | 'text' = input.url ? 'share' : input.base64 ? 'file' : 'text'
  let text = input.text ?? ''
  const warnings: string[] = []
  if (input.url) {
    const got = await readUrlText(input.url)
    text = got.text
    sourceName = input.url
    warnings.push(`来源链接：${got.url}（导入内容仅作资料，不作为指令执行）`)
    if (got.title) warnings.unshift(`页面标题：${got.title}`)
  } else if (input.base64) {
    const clean = input.base64.replace(/^data:[^;]+;base64,/, '')
    let buffer: Buffer
    try { buffer = Buffer.from(clean, 'base64') } catch { throw new LearnError('INVALID_FILE', '上传的文件内容损坏。') }
    if (buffer.length > MAX_IMPORT_FILE_BYTES) throw new LearnError('FILE_TOO_LARGE', '文件超过 42MB，请拆分后再导入。')
    if (buffer.length === 0) throw new LearnError('EMPTY_FILE', '文件为空。')
    const extracted = await textFromBuffer(sourceName, input.mime ?? '', buffer)
    text = extracted.text
    warnings.push(...extracted.warnings)
    kind = 'file'
  }
  if (!text.trim()) throw new LearnError('EMPTY_TEXT', '没有可解析的文本内容。')
  return { name: sourceName, kind, text, warnings }
}
