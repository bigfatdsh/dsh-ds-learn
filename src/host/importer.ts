import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type {
  AnswerSpec, ImportPreview, ImportProposalEdge, ImportProposalNode, ImportProposalQuestion, ImportBatch,
  KnowledgeNodeInput, QuestionInput, QuestionOption, QuestionType, SourceRef,
} from '../shared/types.ts'
import { parseBoolean } from '../shared/grading.ts'
import { fingerprint, normalizeQuestionType, normalizeTags, nowIso, shortDate } from '../shared/util.ts'
import { LearnError, LearnStore } from './store.ts'

export interface PreviewSource {
  name: string
  kind: 'file' | 'share' | 'text'
  text: string
  warnings: string[]
  engine: 'local' | 'ai' | 'mixed'
  summary?: string
  nodes?: ImportProposalNode[]
  edges?: ImportProposalEdge[]
  questions?: ImportProposalQuestion[]
}

const QUESTION_START = /^\s*(?:题目?\s*)?(?:(?:\d{1,3})\s*[.、．:：)）]|[（(]\s*\d{1,3}\s*[）)]|第\s*[0-9一二三四五六七八九十百]+\s*题\s*[.、．:：]?)\s*(.*)$/
const OPTION_RE = /^([A-Ha-h])\s*[.、．:：)）]\s*(.+)$/
const ANSWER_RE = /^(?:【\s*(?:参考)?答案\s*】|(?:参考)?答案|正确答案)\s*[:：]?\s*(.*)$/i
const EXPLAIN_RE = /^(?:【\s*(?:解析|详解|解答|分析)\s*】|解析|详解|分析|解答)\s*[:：]?\s*(.*)$/

const SUBJECT_HINTS: Array<[RegExp, string]> = [
  [/数学|math|代数|几何|函数|方程|微积分|概率|统计/i, '数学'],
  [/物理|physics|力学|电磁|光学|热学/i, '物理'],
  [/化学|chemistry|有机|无机|元素|反应/i, '化学'],
  [/生物|biology|细胞|遗传|生态/i, '生物'],
  [/英语|english|语法|vocab|单词/i, '英语'],
  [/语文|chinese|古诗|文言|阅读|作文/i, '语文'],
  [/历史|history|朝代/i, '历史'],
  [/地理|geography|经纬|气候/i, '地理'],
  [/政治|道德|法治|哲学/i, '政治'],
]

export function guessSubject(text: string): string {
  for (const [re, subject] of SUBJECT_HINTS) if (re.test(text)) return subject
  return ''
}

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

function cleanStem(lines: string[]): string {
  return lines.join('\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

function splitInlineOptions(line: string): string[] {
  // "A. 4  B. 6  C. 7  D. 9" on one line -> separate lines.
  if ((line.match(/(?:^|\s)[A-H][.、．:：)）]\s+/g) ?? []).length >= 2) {
    return line.replace(/\s+(?=[A-H][.、．:：)）]\s+)/g, '\n').split('\n')
  }
  return [line]
}

export function parseQuestionsFromText(text: string, opts: { sourceName?: string; sourceKind?: 'file' | 'share' | 'text' } = {}): ImportProposalQuestion[] {
  const normalized = text.replace(/\r\n?/g, '\n').trim()
  if (!normalized) return []
  const rawLines = normalized.split('\n').flatMap(splitInlineOptions)
  const blocks: string[][] = []
  let current: string[] = []
  let sawNumbered = false
  for (const line of rawLines) {
    const m = QUESTION_START.exec(line)
    if (m) {
      const headingOnly = /^#{1,6}\s|^第[一二三四五六七八九十0-9]+[章节讲课]/.test(line) && !/[?？=]/.test(line) && !ANSWER_RE.test(line)
      const blockHasBody = current.some(l => !QUESTION_START.test(l) && l.trim() && !/^#{1,6}\s/.test(l))
      if (current.length > 0 && blockHasBody && !headingOnly) { blocks.push(current); current = [] }
      if (headingOnly) { if (current.length) { blocks.push(current); current = [] } continue }
      sawNumbered = true
      const rest = m[1]?.trim()
      if (rest) current.push(rest)
      continue
    }
    if (/^#{1,6}\s/.test(line)) {
      if (current.length > 0) { blocks.push(current); current = [] }
      continue
    }
    current.push(line)
  }
  if (current.some(l => l.trim())) blocks.push(current)
  if (!sawNumbered && blocks.length === 0) {
    // A single unnumbered question or prose: only accept it if it has an answer/option marker.
    if (/答案|解析|^[A-D][.、．]/m.test(normalized)) blocks.push(normalized.split('\n'))
  }
  const subjectFromName = guessSubject(opts.sourceName ?? '')
  const out: ImportProposalQuestion[] = []
  blocks.forEach((lines, index) => {
    let answerText = ''
    let explanation = ''
    let inExplain = false
    const stem: string[] = []
    const options: QuestionOption[] = []
    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (!line) { if (inExplain) explanation += '\n'; else stem.push(''); continue }
      const opt = OPTION_RE.exec(line)
      if (opt && !ANSWER_RE.test(line) && !/^(?:答案|解析|分析)/.test(line)) {
        options.push({ key: opt[1]!.toUpperCase(), text: opt[2]!.trim() })
        inExplain = false
        continue
      }
      const ans = ANSWER_RE.exec(line)
      if (ans) {
        answerText = ans[1]!.trim()
        // "答案：A 解析：..."
        const inlineExplain = answerText.match(/\s*(?:解析|详解|分析|解答)\s*[:：]\s*(.+)$/)
        if (inlineExplain) { explanation = inlineExplain[1]!.trim(); answerText = answerText.slice(0, inlineExplain.index ?? 0).trim() }
        inExplain = false
        continue
      }
      const exp = EXPLAIN_RE.exec(line)
      if (exp) { explanation = [explanation, exp[1]!.trim()].filter(Boolean).join('\n'); inExplain = true; continue }
      if (inExplain) { explanation = [explanation, line].filter(Boolean).join('\n'); continue }
      stem.push(line)
    }
    const content = cleanStem(stem)
    if (!content || content.length < 2) return
    const subject = subjectFromName || guessSubject(content)
    const labels = [...new Set(blocks.map(b => b.join(' ')).filter(b => b.length > 0))]
    const title = opts.sourceName ? path.basename(opts.sourceName, path.extname(opts.sourceName)).slice(0, 40) : ''
    let type: QuestionType = 'short'
    let answer: AnswerSpec = { type: 'short' }
    if (options.length >= 2) {
      const letters = (answerText.toUpperCase().match(/[A-H]/g) ?? []).filter(l => options.some(o => o.key === l))
      const unique = [...new Set(letters)]
      if (unique.length > 1) {
        type = 'multiple'
        answer = { type, choice: unique }
      } else {
        type = 'single'
        answer = { type, choice: unique[0] ?? '' }
      }
    } else if (parseBoolean(answerText) !== null && (/(判断|对错|正确|错误|true|false)/i.test(content) || !/[?？=]/.test(content))) {
      const b = parseBoolean(answerText)
      type = 'true_false'
      answer = { type, choice: b === null ? '' : b ? 'true' : 'false' }
    } else if (/(?:_{2,}|（\s*）|\(\s*\)|填空)/.test(content)) {
      type = 'fill'
      const accepted = answerText.split(/\s*(?:\||｜|或|\/)\s*/).map(s => s.trim()).filter(Boolean)
      answer = { type, accepted }
    } else if (answerText && /^[-+]?(?:\d+\.?\d*|\.\d+)\s*[%％]?$/.test(answerText.replace(/[，,\s]/g, '')) && /[\d?？=]/.test(content) && /(?:计算|等于|多少|求|[=])/.test(content)) {
      type = 'numeric'
      const val = Number(answerText.replace(/[，,\s%％]/g, ''))
      answer = { type, value: val }
    } else {
      type = 'short'
      answer = { type, reference: answerText }
    }
    const missingAnswer = type === 'single' ? !answer.choice : type === 'multiple' ? !(Array.isArray(answer.choice) && answer.choice.length) : type === 'short' ? !answer.reference : false
    const warning = missingAnswer ? '未识别到答案，需要确认后才能用于基础做题。' : undefined
    const source: SourceRef = {
      kind: opts.sourceKind ?? 'text', fileName: opts.sourceName, note: `本地解析 · 第 ${index + 1} 题`,
    }
    out.push({
      key: `q${index + 1}`,
      spaceId: '', content, type, options, answer, answerText, explanation, subject,
      tags: [title].filter(Boolean), difficulty: 3,
      knowledgeTitles: [], source, aiGenerated: false, status: missingAnswer ? 'needs_review' : 'active',
      selected: true, confidence: missingAnswer ? 0.55 : 0.78, warning,
    })
  })
  return out
}

function extractHeadingNodes(text: string): ImportProposalNode[] {
  const nodes: ImportProposalNode[] = []
  const seen = new Set<string>()
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  for (const line of lines) {
    let title = ''
    const h = /^#{1,4}\s+(.+?)\s*#*\s*$/.exec(line.trim())
    if (h) title = h[1]!.trim()
    else {
      const c = /^第[0-9一二三四五六七八九十百]+[章节讲课单元].{0,60}$/.exec(line.trim())
      if (c && line.trim().length <= 60) title = line.trim()
    }
    if (!title || title.length < 2 || seen.has(title)) continue
    if (nodes.length >= 12) break
    seen.add(title)
    nodes.push({
      key: `n${nodes.length + 1}`, spaceId: '', kind: 'concept', title: title.replace(/^第[0-9一二三四五六七八九十百]+[章节讲课单元]\s*/, '') || title,
      summary: '', contentMarkdown: '', tags: [], aiGenerated: false, status: 'confirmed', selected: true, confidence: 0.7,
    })
  }
  return nodes
}

export function buildLocalPreview(spaceId: string, source: PreviewSource, batchId?: string): ImportPreview {
  const questions = source.questions ?? parseQuestionsFromText(source.text, { sourceName: source.name, sourceKind: source.kind })
  const nodes = source.nodes ?? extractHeadingNodes(source.text)
  const warnings = [...source.warnings]
  const noAnswer = questions.filter(q => q.warning).length
  if (noAnswer) warnings.push(`${noAnswer} 道题缺少可自动判分的答案，已标记为待确认。`)
  if (questions.length === 0 && nodes.length === 0) warnings.push('没有识别到题目或知识点。可以补充“答案：/解析：”或让 AI 整理这段材料。')
  const subject = guessSubject(source.name + '\n' + source.text.slice(0, 800))
  const summary = source.summary ?? ([
    questions.length ? `识别 ${questions.length} 道题` : '', nodes.length ? `${nodes.length} 个知识点` : '',
  ].filter(Boolean).join('，') || '材料预览')
  const textPreview = source.text.replace(/\r/g, '').slice(0, 1800)
  const qs = questions.map((q, i) => ({ ...q, key: q.key || `q${i + 1}`, spaceId, subject: q.subject || subject, source: { ...q.source, kind: source.kind, fileName: source.name } }))
  return {
    batchId: batchId ?? `imp_${randomUUID()}`, spaceId, sourceName: source.name, sourceKind: source.kind, textPreview,
    summary, questions: qs, nodes: nodes.map((n, i) => ({ ...n, key: n.key || `n${i + 1}`, spaceId })),
    edges: source.edges ?? [], warnings, parsedAt: nowIso(), engine: source.engine,
  }
}

const TEXT_EXT = ['.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.html', '.htm', '.yml', '.yaml']

function tableToQuestionText(rows: unknown[][]): string {
  const clean = rows.filter(r => Array.isArray(r) && r.some(c => String(c ?? '').trim() !== '')).map(r => r.map(c => String(c ?? '').trim()))
  if (clean.length < 2) return clean.map(r => r.join(' | ')).join('\n')
  const headers = clean[0]!.map(h => h.toLowerCase())
  const find = (re: RegExp) => headers.findIndex(h => re.test(h))
  const qi = find(/题目|题干|question|问题/)
  const ai = find(/答案|answer/)
  if (qi < 0 || ai < 0) return clean.map(r => r.join(' | ')).join('\n')
  const oi = find(/选项|options?/); const ei = find(/解析|explanation|分析/)
  return clean.slice(1).map((row, i) => {
    const q = row[qi]
    if (!q) return ''
    const lines = [`${i + 1}. ${q}`]
    if (oi >= 0 && row[oi]) {
      const opts = row[oi]!.split(/\r?\n|\|/).map(s => s.trim()).filter(Boolean)
      opts.forEach((o, j) => lines.push(/^[A-H][.、．:：)）]/.test(o) ? o : `${String.fromCharCode(65 + j)}. ${o}`))
    }
    lines.push(`答案：${row[ai] ?? ''}`)
    if (ei >= 0 && row[ei]) lines.push(`解析：${row[ei]}`)
    return lines.join('\n')
  }).filter(Boolean).join('\n\n')
}

export async function textFromBuffer(name: string, mime: string, buffer: Buffer): Promise<{ text: string; warnings: string[] }> {
  const ext = path.extname(name).toLowerCase()
  const warnings: string[] = []
  if (ext === '.csv' || ext === '.tsv' || mime.includes('csv')) {
    try {
      // @ts-ignore optional dependency resolved at build time
      const { parse } = await import('csv-parse/sync')
      const rows: unknown[][] = parse(buffer.toString('utf8'), { bom: true, relax_column_count: true, skip_empty_lines: true, delimiter: ext === '.tsv' ? '\t' : ',' })
      return { text: tableToQuestionText(rows), warnings }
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
      const { extractText, getDocumentProxy } = await import('unpdf')
      const pdf: any = await getDocumentProxy(new Uint8Array(buffer))
      const totalPages = Number(pdf.numPages ?? 0)
      if (totalPages > 250) throw new LearnError('PDF_TOO_LONG', 'PDF 超过 250 页，请拆分后再导入。')
      const result: any = await extractText(pdf, { mergePages: false })
      const pages: string[] = Array.isArray(result.text) ? result.text : [String(result.text ?? '')]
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
      for (const sheet of (Array.isArray(loaded) ? loaded : []).slice(0, 8)) {
        const sheetName = String(sheet?.sheet ?? sheet?.name ?? 'Sheet')
        lines.push(`# ${sheetName}`)
        const rows: any[] = Array.isArray(sheet?.data) ? sheet.data : []
        const tabular = tableToQuestionText(rows.slice(0, 1500))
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
    if (buffer.length > 20 * 1024 * 1024) throw new LearnError('FILE_TOO_LARGE', '文件超过 20MB，请拆分后再导入。')
    if (buffer.length === 0) throw new LearnError('EMPTY_FILE', '文件为空。')
    const extracted = await textFromBuffer(sourceName, input.mime ?? '', buffer)
    text = extracted.text
    warnings.push(...extracted.warnings)
    kind = 'file'
  }
  if (!text.trim()) throw new LearnError('EMPTY_TEXT', '没有可解析的文本内容。')
  return { name: sourceName, kind, text, warnings }
}

export async function previewSource(store: LearnStore, spaceId: string, input: { text?: string; url?: string; fileName?: string; mime?: string; base64?: string }): Promise<ImportPreview> {
  const source = await resolveInputText(input)
  const preview = buildLocalPreview(spaceId, { ...source, engine: 'local' })
  return store.createImportPreview(spaceId, preview)
}
