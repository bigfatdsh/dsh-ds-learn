/**
 * 答案契约（全导入链路复用的纯函数模块）。
 *
 * 设计原则：
 * 1. 结构化答案（answer spec）是唯一事实来源；原始展示文本 rawAnswerText 只用于一致性核对，
 *    绝不拼接、扫描或保留与结构不一致的旧文本。
 * 2. 选择题 key 采用严格语法解析：支持数组、单字母、紧凑大写串与明确分隔符；
 *    不从解释性文字里扫描字母。存在格式污染、非法 key 或重复选项 key 时明确给出 issue。
 * 3. 重复的答案 key 会被去重（保序）；重复的「选项定义 key」属于题目数据缺陷，在
 *    validateQuestionAnswer 中记录 DUPLICATE_OPTION_KEY，可通过 canonicalOptionKeys 的
 *    rejectDuplicates 选项直接拒绝。
 * 4. conflict 仅表示「题型与答案数量矛盾」：单选多答案 / 多选仅一个答案。
 *    answerText 与结构化答案不一致（ANSWER_TEXT_MISMATCH）是展示一致性问题，
 *    conflict=false 但 ok=false，不会被 allowIncomplete 降级或忽略。
 * 5. 缺少结构化答案时 hasAnswer=false、ok=false、conflict=false；
 *    allowIncomplete=true 时仍返回带 type 的空规范结构，否则 answer=null。
 * 6. 本模块无第三方依赖、不引用 node:*，可直接在浏览器与 Node 中使用。
 */

import type { QuestionType } from './types.ts'

export type AnswerIssueCode =
  | 'INVALID_QUESTION_TYPE'
  | 'INVALID_OPTIONS'
  | 'INVALID_OPTION_KEY'
  | 'DUPLICATE_OPTION_KEY'
  | 'TOO_FEW_OPTIONS'
  | 'INVALID_ANSWER_FIELD'
  | 'ANSWER_TYPE_MISMATCH'
  | 'ANSWER_MISSING'
  | 'ANSWER_UNPARSEABLE'
  | 'ANSWER_KEY_NOT_FOUND'
  | 'SINGLE_MULTI_CHOICE'
  | 'MULTIPLE_SINGLE_CHOICE'
  | 'ANSWER_TEXT_MISMATCH'
  | 'NUMERIC_INVALID'

export interface AnswerIssue {
  code: AnswerIssueCode
  message: string
}

export interface AnswerValidation {
  ok: boolean
  conflict: boolean
  hasAnswer: boolean
  answer: Record<string, any> | null
  answerText: string
  issues: AnswerIssue[]
}

export interface CanonicalOptionKeysOptions {
  /** 为 true 时，选项定义中出现重复 key 直接抛错；默认按“去重保序”处理。 */
  rejectDuplicates?: boolean
}

type AnyRecord = Record<string, any>

const QUESTION_TYPES: readonly QuestionType[] = [
  'single', 'multiple', 'true_false', 'fill', 'numeric', 'short', 'calculation', 'essay',
]

const TYPE_LABELS: Record<QuestionType, string> = {
  single: '单选题',
  multiple: '多选题',
  true_false: '判断题',
  fill: '填空题',
  numeric: '数值题',
  short: '简答题',
  calculation: '计算题',
  essay: '论述题',
}

/** 选项 key：规范化为大写后只允许 1～4 位字母或数字。 */
// Bank's editor has always accepted underscores (e.g. A_1); keeping the same character
// set avoids silently invalidating existing questions during normalization.
const OPTION_KEY_RE = /^[A-Z0-9_]{1,4}$/u

/** 选择题答案的分隔符：空白、常见中英文标点、连接词/符号。全角形式先经 NFKC 折叠。 */
const CHOICE_SEPARATOR_RE = /[\s,、/\\;；&+和与及]+/u
const CHOICE_SEPARATOR_TRIM_RE = /^[\s,、/\\;；&+和与及]+|[\s,、/\\;；&+和与及]+$/gu

const OUTER_WRAPPERS: ReadonlyArray<readonly [string, string]> = [
  ['(', ')'], ['（', '）'], ['[', ']'], ['【', '】'], ['{', '}'],
  ['“', '”'], ['"', '"'], ["'", "'"], ['「', '」'], ['『', '』'], ['《', '》'],
]

/**
 * 仅允许“答案 + 尾部肯定性判断标注”，如 A（对）、AC(正确)、A（√）。
 * 标注必须是成对括号且只含肯定词；“A（错）”“A项错误”“A（解析）”等一律按解释文本拒绝。
 */
const AFFIRMATIVE_ANNOTATION_RE = /\s*[（(]\s*(?:对|正确|√|✓|是|true|t|yes|y|1)\s*[）)]\s*$/iu

/** 明确且有限的答案前缀。只有整个剩余片段都能解析为 key 时才会被接受。 */
const ANSWER_PREFIX_PATTERNS: readonly RegExp[] = [
  /^[【\[]\s*(?:正确|参考|标准)?答案\s*[】\]]\s*(?:[:：]|是|为)?\s*/u,
  /^(?:正确答案|参考答案|标准答案|答案选项|正确选项|答案|答)\s*(?:是|为)?\s*[:：]?\s*/u,
  /^(?:故选|应选|选择|选项|选)\s*[:：]?\s*/u,
]

/** 判断题肯定/否定词表（对齐现有客观题判分器，另兼容 y/n 与 是/否）。 */
const TRUE_TOKENS = new Set(['true', 't', 'yes', 'y', '1', '对', '正确', '√', '是'])
const FALSE_TOKENS = new Set(['false', 'f', 'no', 'n', '0', '错', '错误', '×', '否'])

function isRecord(value: unknown): value is AnyRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** NFKC 折叠全角字符，并移除零宽字符。 */
function cleanText(value: string): string {
  return value.normalize('NFKC').replace(/[\u200B-\u200D\u2060\uFEFF]/gu, '')
}

function clipText(value: unknown, max = 24): string {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function numericText(value: number): string {
  return String(value === 0 ? 0 : value)
}

function normalizeQuestionType(type: unknown): QuestionType | null {
  if (typeof type !== 'string') return null
  const normalized = type.trim().toLowerCase()
  return (QUESTION_TYPES as readonly string[]).includes(normalized) ? normalized as QuestionType : null
}

/* -------------------------------------------------------------------------- */
/* 选项 key 规范化                                                             */
/* -------------------------------------------------------------------------- */

function canonicalizeOptionKey(raw: unknown): { key: string; error: string } {
  if (raw === undefined || raw === null) return { key: '', error: 'key 不能为空' }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return { key: '', error: 'key 必须是字符串或有限数字' }
    raw = String(raw)
  }
  if (typeof raw !== 'string') return { key: '', error: 'key 必须是字符串或数字' }
  const key = cleanText(raw).trim().toUpperCase()
  if (!key) return { key: '', error: 'key 不能为空' }
  if (!OPTION_KEY_RE.test(key)) {
    return { key: '', error: `key「${clipText(key)}」格式无效：仅支持 1～4 位字母或数字` }
  }
  return { key, error: '' }
}

/**
 * 规范化选项 key（trim、NFKC、转大写、仅接受 1～4 位字母数字）。
 * 默认去重保序；空 key / 缺失 key / 非法 key 一律抛错。
 * opts.rejectDuplicates=true 时，重复的选项定义 key 也会抛错。
 */
export function canonicalOptionKeys(
  options: unknown,
  opts: CanonicalOptionKeysOptions = {},
): string[] {
  if (!Array.isArray(options)) throw new Error('选项必须是数组')
  const keys: string[] = []
  const seen = new Set<string>()
  for (let index = 0; index < options.length; index++) {
    const item: unknown = options[index]
    let rawKey: unknown
    if (typeof item === 'string' || typeof item === 'number') rawKey = item
    else if (isRecord(item)) rawKey = item.key
    else rawKey = undefined
    const parsed = canonicalizeOptionKey(rawKey)
    if (parsed.error) throw new Error(`第 ${index + 1} 个选项的 ${parsed.error}`)
    if (seen.has(parsed.key)) {
      if (opts.rejectDuplicates === true) throw new Error(`选项 key 重复：${parsed.key}`)
      continue
    }
    seen.add(parsed.key)
    keys.push(parsed.key)
  }
  return keys
}

interface OptionScan {
  shapeValid: boolean
  keys: string[]
  duplicates: string[]
  invalidMessages: string[]
}

/** 供 validateQuestionAnswer 使用：扫描选项定义，同时保留重复/非法项以便记录 issue。 */
function scanOptionKeys(options: unknown): OptionScan {
  if (options === undefined || options === null) {
    return { shapeValid: true, keys: [], duplicates: [], invalidMessages: [] }
  }
  if (!Array.isArray(options)) {
    return { shapeValid: false, keys: [], duplicates: [], invalidMessages: [] }
  }
  const keys: string[] = []
  const seen = new Set<string>()
  const duplicateSet = new Set<string>()
  const duplicates: string[] = []
  const invalidMessages: string[] = []
  options.forEach((item, index) => {
    let rawKey: unknown
    if (typeof item === 'string' || typeof item === 'number') rawKey = item
    else if (isRecord(item)) rawKey = item.key
    else rawKey = undefined
    const parsed = canonicalizeOptionKey(rawKey)
    if (parsed.error) {
      invalidMessages.push(`第 ${index + 1} 个选项的 ${parsed.error}`)
      return
    }
    if (seen.has(parsed.key)) {
      if (!duplicateSet.has(parsed.key)) {
        duplicateSet.add(parsed.key)
        duplicates.push(parsed.key)
      }
      return
    }
    seen.add(parsed.key)
    keys.push(parsed.key)
  })
  return { shapeValid: true, keys, duplicates, invalidMessages }
}

/* -------------------------------------------------------------------------- */
/* 选择题答案严格解析                                                           */
/* -------------------------------------------------------------------------- */

function stripOuterWrappers(input: string): string {
  for (const [open, close] of OUTER_WRAPPERS) {
    if (input.length >= open.length + close.length && input.startsWith(open) && input.endsWith(close)) {
      const inner = input.slice(open.length, input.length - close.length).trim()
      if (inner) return inner
    }
  }
  return input
}

function stripAffirmativeAnnotation(input: string): string {
  const next = input.replace(AFFIRMATIVE_ANNOTATION_RE, '').trim()
  // 标注前面必须还有答案本体；孤立的“（对）”不能被洗成空字符串而当作缺失答案
  return next || input
}

/**
 * 去掉明确答案前缀、成对外层包裹与句末标点；不会删除或跳过任何解释性文字。
 * allowAffirmativeAnnotation 仅对选择题开启，避免把“错（对）”这种矛盾标注当成判断题答案。
 */
function stripChoiceDecorations(input: string, allowAffirmativeAnnotation = true): string {
  let text = cleanText(input).trim()
  for (let round = 0; round < 5; round++) {
    const before = text
    text = stripOuterWrappers(text)
    text = text.replace(/[。．.!！]+$/u, '').trim()
    if (allowAffirmativeAnnotation) text = stripAffirmativeAnnotation(text)
    for (const pattern of ANSWER_PREFIX_PATTERNS) {
      const next = text.replace(pattern, '').trim()
      if (next !== text) {
        text = next
        break
      }
    }
    if (text === before) break
  }
  return text.replace(/[。．.!！]+$/u, '').trim()
}

interface ChoiceFragmentResult {
  tokens: string[]
  malformed: boolean
  reasons: string[]
  empty: boolean
}

/**
 * 解析一个字符串片段。
 * - 有选项表时：先精确匹配完整选项 key；否则仅接受“全大写纯字母紧凑串”的逐字符拆分，
 *   或语法合法但不在选项表中的单个 key（由调用方记为 KEY_NOT_FOUND）。
 * - 无选项表时：接受单字符 key、全大写纯字母紧凑串（逐字符拆分），以及含数字的
 *   1～4 位大写字母数字 token（按单个多字符 key 处理）；分隔符列表中的多字符 key
 *   需提供选项表确认。
 * - 任何片段只要混入无法解析的文字，就标记 malformed；调用方不会从文本中扫描字母。
 */
function parseChoiceFragment(raw: string, lookup: Map<string, number> | null): ChoiceFragmentResult {
  const text = stripChoiceDecorations(raw)
  if (!text) return { tokens: [], malformed: false, reasons: [], empty: true }

  const trimmed = text.replace(CHOICE_SEPARATOR_TRIM_RE, '').trim()
  if (!trimmed) {
    return { tokens: [], malformed: true, reasons: ['答案只包含分隔符，缺少选项 key'], empty: false }
  }

  const parts = trimmed.split(CHOICE_SEPARATOR_RE).filter(part => part.length > 0)
  if (parts.length > 1) {
    const tokens: string[] = []
    const reasons: string[] = []
    let malformed = false
    for (const part of parts) {
      const canonical = part.toUpperCase()
      if (lookup) {
        if (lookup.has(canonical) || OPTION_KEY_RE.test(canonical)) {
          // 不在选项表中的合法形态 key 也收集，便于给出精确的“key 不存在”问题
          tokens.push(canonical)
        } else {
          malformed = true
          reasons.push(`无法解析片段「${clipText(part)}」`)
        }
      } else if (/^[A-Z0-9]$/u.test(canonical)) {
        tokens.push(canonical)
      } else {
        malformed = true
        reasons.push(`无法解析片段「${clipText(part)}」（未提供选项表时仅支持单字符 key 或紧凑大写串）`)
      }
    }
    return { tokens, malformed, reasons, empty: false }
  }

  const token = parts[0] ?? trimmed
  const upper = token.toUpperCase()
  if (lookup) {
    if (lookup.has(upper)) return { tokens: [upper], malformed: false, reasons: [], empty: false }
    if (/^[A-Z]{2,}$/u.test(token)) {
      // 紧凑串：如 AC、ABD（仅全大写，避免把小写英文单词误当选项集合）
      return { tokens: [...token], malformed: false, reasons: [], empty: false }
    }
    if (OPTION_KEY_RE.test(upper)) {
      return { tokens: [upper], malformed: false, reasons: [], empty: false }
    }
    return {
      tokens: [],
      malformed: true,
      reasons: [`答案包含无法解析的文本「${clipText(token)}」；仅接受选项 key 或明确分隔的 key 列表`],
      empty: false,
    }
  }

  if (/^[A-Z]{2,}$/u.test(token)) {
    return { tokens: [...token], malformed: false, reasons: [], empty: false }
  }
  if (OPTION_KEY_RE.test(token)) {
    return { tokens: [upper], malformed: false, reasons: [], empty: false }
  }
  if (OPTION_KEY_RE.test(upper) && token !== upper) {
    return {
      tokens: [],
      malformed: true,
      reasons: [`无法解析「${clipText(token)}」：小写多字符 key 或小写紧凑串需提供选项表才能确认`],
      empty: false,
    }
  }
  return {
    tokens: [],
    malformed: true,
    reasons: [`答案包含无法解析的文本「${clipText(token)}」；仅接受选项 key 或明确分隔的 key 列表`],
    empty: false,
  }
}

function compareKeys(a: string, b: string, lookup: Map<string, number> | null): number {
  if (lookup) {
    const ai = lookup.get(a)
    const bi = lookup.get(b)
    if (ai !== undefined && bi !== undefined) return ai - bi
    if (ai !== undefined) return -1
    if (bi !== undefined) return 1
  }
  return a < b ? -1 : a > b ? 1 : 0
}

function sortKeys(keys: string[], lookup: Map<string, number> | null): string[] {
  return keys.sort((a, b) => compareKeys(a, b, lookup))
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)]
}

interface ChoiceDetail {
  /** 可用于规范化结构的 key：存在格式污染时为空；否则为选项表内合法 key（或无选项表时的语法合法 key）。 */
  keys: string[]
  /** 语法层解析出的全部 key（含不在选项表中的 key），用于旧展示文本比对。 */
  extractedKeys: string[]
  /** extractedKeys 中不存在于选项表的 key。 */
  invalidKeys: string[]
  malformed: boolean
  reasons: string[]
  empty: boolean
}

function parseChoiceDetail(input: unknown, lookup: Map<string, number> | null): ChoiceDetail {
  const tokens: string[] = []
  const reasons: string[] = []
  let malformed = false
  let empty = true

  const absorb = (result: ChoiceFragmentResult): void => {
    if (!result.empty) empty = false
    if (result.malformed) malformed = true
    if (result.reasons.length > 0) reasons.push(...result.reasons)
    if (result.tokens.length > 0) tokens.push(...result.tokens)
  }

  if (Array.isArray(input)) {
    let sawContent = false
    for (const item of input) {
      if (item === null || item === undefined) continue
      if (typeof item === 'string') {
        const result = parseChoiceFragment(item, lookup)
        if (!result.empty) sawContent = true
        if (!result.empty || result.tokens.length > 0) absorb(result)
      } else if (typeof item === 'number' && Number.isFinite(item)) {
        sawContent = true
        absorb(parseChoiceFragment(numericText(item), lookup))
      } else {
        sawContent = true
        malformed = true
        reasons.push('数组元素不是有效的选项 key（仅支持选项 key 字符串）')
      }
    }
    empty = !sawContent
  } else if (typeof input === 'string') {
    const result = parseChoiceFragment(input, lookup)
    if (result.empty) empty = true
    else absorb(result)
  } else if (typeof input === 'number' && Number.isFinite(input)) {
    absorb(parseChoiceFragment(numericText(input), lookup))
  } else if (input === null || input === undefined) {
    empty = true
  } else {
    empty = false
    malformed = true
    reasons.push('不支持的选项答案格式：仅支持选项 key 字符串、数字或它们的数组')
  }

  const extractedKeys = sortKeys(uniqueStrings(tokens), lookup)
  const invalidKeys = lookup ? extractedKeys.filter(key => !lookup.has(key)) : []
  const validKeys = lookup ? extractedKeys.filter(key => lookup.has(key)) : extractedKeys
  return {
    // 一旦混入无法解析的文字，整段结构化答案视为不可信，不透出任何部分 key，避免“误收”
    keys: malformed ? [] : validKeys,
    extractedKeys,
    invalidKeys,
    malformed,
    reasons: uniqueStrings(reasons),
    empty,
  }
}

/**
 * 严格解析选择题答案。
 *
 * 支持：数组、单字母（大小写）、全大写紧凑串（AC）、分隔符列表
 * （A,C / A、C / A C / A/C / A;C / A和C / A与C / A及C / A&C / A+C 等，含全角经 NFKC）。
 * 允许有限的明确答案前缀（答案：/正确答案为/故选：/【答案】等）与整段成对括号包裹。
 * 允许尾部肯定性判断标注（A（对）/ A(正确) / A（√））；否定或解释性括号仍拒绝。
 * 重复答案 key 去重；结果按选项表顺序排序（未提供选项表时按字典序）。
 *
 * 保守规则：
 * - 有选项表时，任何 key 不在表中都会产生 issue；存在 issue 时返回 keys: []。
 * - 小写多字符紧凑串（如 ac）不会被拆分；未提供选项表时，分隔符列表中的多字符 key 不直接放行。
 * - 片段中混入解释文字（如“B项错误”“A、C项错误”）一律拒绝，且不返回任何 key。
 * - opts.allowSingle=false 时，仅 1 个 key 会产生 issue。
 */
export function parseChoiceKeys(
  input: unknown,
  optionKeys?: string[],
  opts: { allowSingle?: boolean } = {},
): { keys: string[]; issue?: string } {
  let lookup: Map<string, number> | null = null
  if (optionKeys !== undefined && optionKeys !== null) {
    if (!Array.isArray(optionKeys)) return { keys: [], issue: '选项表必须是字符串数组' }
    lookup = new Map<string, number>()
    for (let index = 0; index < optionKeys.length; index++) {
      const parsed = canonicalizeOptionKey(optionKeys[index])
      if (parsed.error) {
        return { keys: [], issue: `选项表第 ${index + 1} 项无效：${parsed.error}` }
      }
      if (!lookup.has(parsed.key)) lookup.set(parsed.key, lookup.size)
    }
  }

  const detail = parseChoiceDetail(input, lookup)
  const problems: string[] = []
  if (detail.malformed) {
    problems.push(...(detail.reasons.length > 0 ? detail.reasons : ['答案格式无效']))
  }
  if (detail.invalidKeys.length > 0) {
    const allowed = lookup ? [...lookup.keys()].join('、') : ''
    problems.push(`选项 ${detail.invalidKeys.join('、')} 不存在于当前选项${allowed ? `（可选：${allowed}）` : ''}`)
  }
  if (detail.empty) problems.push('答案为空')
  if (!detail.empty && !detail.malformed && detail.invalidKeys.length === 0 && detail.keys.length === 0) {
    problems.push('未能解析出有效的选项 key')
  }
  if (!detail.malformed && detail.invalidKeys.length === 0 && detail.keys.length === 1 && opts.allowSingle === false) {
    problems.push('答案只包含 1 个选项 key，至少需要 2 个')
  }
  if (problems.length > 0) return { keys: [], issue: uniqueStrings(problems).join('；') }
  return { keys: detail.keys }
}

/* -------------------------------------------------------------------------- */
/* 判断题 / 数值辅助                                                           */
/* -------------------------------------------------------------------------- */

interface TrueFalseRead {
  empty: boolean
  value: boolean | null
}

function readTrueFalse(input: unknown): TrueFalseRead {
  if (typeof input === 'boolean') return { empty: false, value: input }
  if (typeof input === 'number') {
    if (input === 1) return { empty: false, value: true }
    if (input === 0) return { empty: false, value: false }
    return { empty: false, value: null }
  }
  if (input === null || input === undefined) return { empty: true, value: null }
  if (typeof input !== 'string') return { empty: false, value: null }
  const token = stripChoiceDecorations(input, false).toLowerCase()
  if (!token) return { empty: true, value: null }
  if (TRUE_TOKENS.has(token)) return { empty: false, value: true }
  if (FALSE_TOKENS.has(token)) return { empty: false, value: false }
  return { empty: false, value: null }
}

/** 严格解析有限数字：数字或纯十进制数字串（允许全角经 NFKC、科学计数法）。 */
function parseFiniteNumber(input: unknown): number | null {
  if (typeof input === 'number') return Number.isFinite(input) ? (input === 0 ? 0 : input) : null
  if (typeof input !== 'string') return null
  const text = cleanText(input).trim().replace(/^−/u, '-')
  if (!text) return null
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u.test(text)) return null
  const value = Number(text)
  return Number.isFinite(value) ? (value === 0 ? 0 : value) : null
}

/* -------------------------------------------------------------------------- */
/* 展示文本与内容判断（service / UI 复用）                                      */
/* -------------------------------------------------------------------------- */

function acceptedTextItems(value: unknown): string[] {
  const list: unknown[] = Array.isArray(value) ? value : (value === undefined || value === null ? [] : [value])
  const items: string[] = []
  for (const item of list) {
    if (typeof item === 'string') {
      const text = item.trim()
      if (text) items.push(text)
    } else if (typeof item === 'number' && Number.isFinite(item)) {
      items.push(numericText(item))
    }
  }
  return items
}

function firstAcceptedText(value: unknown): string {
  return acceptedTextItems(value)[0] ?? ''
}

function choiceTextFromSpec(value: unknown): string {
  if (Array.isArray(value)) {
    const parts: string[] = []
    for (const item of value) {
      if (typeof item === 'string') {
        const text = item.trim()
        if (text) parts.push(text)
      } else if (typeof item === 'number' && Number.isFinite(item)) {
        parts.push(numericText(item))
      }
    }
    return parts.join('、')
  }
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return numericText(value)
  return ''
}

function numericDisplayText(value: unknown): string {
  return typeof value === 'number' && Number.isFinite(value) ? numericText(value) : ''
}

function rawPrimitiveText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number') return Number.isFinite(value) ? numericText(value) : ''
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return ''
}

function trueFalseSpecText(spec: AnyRecord): string {
  if (spec.choice !== undefined && spec.choice !== null) {
    const read = readTrueFalse(spec.choice)
    if (read.value !== null) return read.value ? '对' : '错'
    return rawPrimitiveText(spec.choice)
  }
  if (typeof spec.value === 'boolean') return spec.value ? '对' : '错'
  return ''
}

function genericSpecText(spec: AnyRecord): string {
  const choice = choiceTextFromSpec(spec.choice)
  if (choice) return choice
  if (typeof spec.choice === 'boolean') return spec.choice ? '对' : '错'
  const accepted = firstAcceptedText(spec.accepted)
  if (accepted) return accepted
  if (typeof spec.reference === 'string' && spec.reference.trim()) return spec.reference.trim()
  const numeric = numericDisplayText(spec.value)
  if (numeric) return numeric
  if (typeof spec.value === 'boolean') return spec.value ? '对' : '错'
  return ''
}

/**
 * 从规范化答案结构生成展示文本：
 * - single：单 key；multiple（或 single 冲突的多 key）以“、”连接
 * - true_false：对 / 错
 * - fill：首个 accepted（去空后的首选值），不拼接全部备选答案
 * - numeric：String(value)，不拼接 unit
 * - short / calculation / essay：reference（不拼接、不替代为 rubric）
 * 对缺少 type 的旧形态或直接值保持兼容；纯函数，不抛错。
 */
export function answerTextFromSpec(answer: unknown): string {
  if (answer === null || answer === undefined) return ''
  if (typeof answer === 'string') return answer.trim()
  if (typeof answer === 'number') return numericDisplayText(answer)
  if (typeof answer === 'boolean') return answer ? '对' : '错'
  if (Array.isArray(answer)) return choiceTextFromSpec(answer)
  if (!isRecord(answer)) return ''
  const spec = answer
  const type = typeof spec.type === 'string' ? spec.type.trim().toLowerCase() : ''
  switch (type) {
    case 'true_false':
      return trueFalseSpecText(spec)
    case 'single':
    case 'multiple':
      return choiceTextFromSpec(spec.choice)
    case 'fill':
      return firstAcceptedText(spec.accepted)
    case 'numeric':
      return numericDisplayText(spec.value)
    case 'short':
    case 'calculation':
    case 'essay':
      return typeof spec.reference === 'string' ? spec.reference.trim() : ''
    default:
      return genericSpecText(spec)
  }
}

function hasChoiceContent(value: unknown): boolean {
  if (typeof value === 'string') return value.trim() !== ''
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'boolean') return true
  if (Array.isArray(value)) {
    return value.some(item =>
      (typeof item === 'string' && item.trim() !== '')
      || (typeof item === 'number' && Number.isFinite(item))
      || typeof item === 'boolean',
    )
  }
  return false
}

/**
 * 判断答案结构是否含有实质内容：
 * choice 非空 / accepted 有有效项 / value 为有限数字 / reference 非空 / rubric 非空。
 * 直接传入字符串、有限数字、布尔值或数组时也按同样直觉处理；永不抛错。
 */
export function answerSpecHasContent(answer: unknown): boolean {
  if (answer === null || answer === undefined) return false
  if (typeof answer === 'string') return answer.trim() !== ''
  if (typeof answer === 'number') return Number.isFinite(answer)
  if (typeof answer === 'boolean') return true
  if (Array.isArray(answer)) return hasChoiceContent(answer)
  if (!isRecord(answer)) return false
  const spec = answer
  if (hasChoiceContent(spec.choice)) return true
  if (acceptedTextItems(spec.accepted).length > 0) return true
  if (typeof spec.value === 'number' && Number.isFinite(spec.value)) return true
  if (typeof spec.reference === 'string' && spec.reference.trim() !== '') return true
  if (typeof spec.rubric === 'string' && spec.rubric.trim() !== '') return true
  return false
}

/* -------------------------------------------------------------------------- */
/* 校验主流程                                                                  */
/* -------------------------------------------------------------------------- */

function sameKeySet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  const set = new Set(a)
  for (const item of b) {
    if (!set.has(item)) return false
  }
  return true
}

function finalizeAnswer(
  candidate: Record<string, any>,
  issues: AnswerIssue[],
  conflict: boolean,
  allowIncomplete: boolean,
): AnswerValidation {
  const hasAnswer = answerSpecHasContent(candidate)
  // 只有“缺少答案”且 allowIncomplete=false 时 answer 才为 null。
  // 已给出但存在冲突/非法 key/文本不一致的答案仍返回规范化结构（带 issue，ok=false），便于人工复核。
  const answer = hasAnswer || allowIncomplete ? candidate : null
  const answerText = answer ? answerTextFromSpec(answer) : ''
  const ok = hasAnswer && !conflict && issues.length === 0
  return { ok, conflict, hasAnswer, answer, answerText, issues }
}

function appendOptionIssues(issues: AnswerIssue[], scan: OptionScan): void {
  if (!scan.shapeValid) {
    issues.push({ code: 'INVALID_OPTIONS', message: '选项必须是数组（[{ key, text }] 或选项 key 字符串数组）' })
  }
  for (const message of scan.invalidMessages) {
    issues.push({ code: 'INVALID_OPTION_KEY', message })
  }
  if (scan.duplicates.length > 0) {
    issues.push({ code: 'DUPLICATE_OPTION_KEY', message: `选项 key 重复：${scan.duplicates.join('、')}` })
  }
  if (scan.keys.length < 2) {
    issues.push({ code: 'TOO_FEW_OPTIONS', message: `选择题至少需要 2 个有效选项（当前 ${scan.keys.length} 个）` })
  }
}

function validateChoiceAnswer(
  type: 'single' | 'multiple',
  options: unknown,
  rawAnswer: unknown,
  rawAnswerText: string | undefined,
  allowIncomplete: boolean,
  issues: AnswerIssue[],
): AnswerValidation {
  const scan = scanOptionKeys(options)
  appendOptionIssues(issues, scan)
  const lookup = new Map<string, number>()
  scan.keys.forEach((key, index) => lookup.set(key, index))

  const payload = isRecord(rawAnswer) ? rawAnswer.choice : rawAnswer
  const detail = parseChoiceDetail(payload, lookup)
  const label = TYPE_LABELS[type]

  if (detail.empty) {
    issues.push({ code: 'ANSWER_MISSING', message: `缺少${label}的结构化答案` })
  } else {
    if (detail.malformed) {
      const reason = detail.reasons.length > 0 ? detail.reasons.join('；') : '无法解析选项 key'
      issues.push({ code: 'ANSWER_UNPARSEABLE', message: `${label}答案格式无效：${reason}` })
    }
    if (detail.invalidKeys.length > 0) {
      issues.push({
        code: 'ANSWER_KEY_NOT_FOUND',
        message: `选项 ${detail.invalidKeys.join('、')} 不存在于当前选项（可选：${scan.keys.join('、') || '无'}）`,
      })
    }
    if (!detail.malformed && detail.invalidKeys.length === 0 && detail.keys.length === 0) {
      issues.push({ code: 'ANSWER_UNPARSEABLE', message: `${label}答案格式无效：未能解析出有效的选项 key` })
    }
  }

  let conflict = false
  if (type === 'single' && detail.keys.length > 1) {
    conflict = true
    issues.push({
      code: 'SINGLE_MULTI_CHOICE',
      message: `单选题给出了 ${detail.keys.length} 个答案（${detail.keys.join('、')}），应恰好 1 个`,
    })
  } else if (type === 'multiple' && detail.keys.length === 1) {
    conflict = true
    issues.push({
      code: 'MULTIPLE_SINGLE_CHOICE',
      message: `多选题只给出了 1 个答案（${detail.keys[0]}），应至少 2 个`,
    })
  }

  // rawAnswerText 仅做一致性核对：两边都能严格解析出 key 集合且不同才记录；
  // 解释性文本无法严格解析时不从中扫描字母。缺失结构化答案时不因旧文本额外记 mismatch。
  if (!detail.malformed && detail.extractedKeys.length > 0) {
    const textDetail = parseChoiceDetail(rawAnswerText, lookup)
    if (
      !textDetail.empty
      && !textDetail.malformed
      && textDetail.extractedKeys.length > 0
      && !sameKeySet(detail.extractedKeys, textDetail.extractedKeys)
    ) {
      issues.push({
        code: 'ANSWER_TEXT_MISMATCH',
        message: `原始答案文本解析为「${textDetail.extractedKeys.join('、')}」，与结构化答案「${detail.extractedKeys.join('、')}」不一致；answerText 已按结构化答案重新生成`,
      })
    }
  }

  let candidate: Record<string, any>
  if (type === 'single') {
    const choice: string | string[] = detail.keys.length === 1
      ? detail.keys[0]
      : (detail.keys.length === 0 ? '' : [...detail.keys])
    candidate = { type: 'single', choice }
  } else {
    candidate = { type: 'multiple', choice: [...detail.keys] }
  }
  return finalizeAnswer(candidate, issues, conflict, allowIncomplete)
}

function validateTrueFalseAnswer(
  rawAnswer: unknown,
  rawAnswerText: string | undefined,
  allowIncomplete: boolean,
  issues: AnswerIssue[],
): AnswerValidation {
  let payload: unknown
  if (isRecord(rawAnswer)) {
    if (rawAnswer.choice !== undefined && rawAnswer.choice !== null) payload = rawAnswer.choice
    else if (typeof rawAnswer.value === 'boolean') payload = rawAnswer.value
    else payload = rawAnswer.choice
  } else {
    payload = rawAnswer
  }
  const read = readTrueFalse(payload)
  let candidate: Record<string, any> = { type: 'true_false', choice: '' }

  if (read.empty) {
    issues.push({ code: 'ANSWER_MISSING', message: '缺少判断题的结构化答案' })
  } else if (read.value === null) {
    issues.push({
      code: 'ANSWER_UNPARSEABLE',
      message: `判断题答案「${clipText(payload)}」无法识别；支持：对/错、正确/错误、√/×、true/false、t/f、yes/no、1/0`,
    })
  } else {
    candidate = { type: 'true_false', choice: read.value ? 'true' : 'false' }
    if (rawAnswerText !== undefined) {
      const textRead = readTrueFalse(rawAnswerText)
      if (textRead.value !== null && textRead.value !== read.value) {
        issues.push({
          code: 'ANSWER_TEXT_MISMATCH',
          message: `原始答案文本解析为「${textRead.value ? '对' : '错'}」，与结构化答案「${read.value ? '对' : '错'}」不一致；answerText 已按结构化答案重新生成`,
        })
      }
    }
  }
  return finalizeAnswer(candidate, issues, false, allowIncomplete)
}

function validateFillAnswer(
  rawAnswer: unknown,
  allowIncomplete: boolean,
  issues: AnswerIssue[],
): AnswerValidation {
  let rawAccepted: unknown
  let caseSensitive = false
  if (isRecord(rawAnswer)) {
    rawAccepted = rawAnswer.accepted
    caseSensitive = rawAnswer.caseSensitive === true
  } else {
    rawAccepted = rawAnswer
  }
  const items: unknown[] = Array.isArray(rawAccepted)
    ? rawAccepted
    : (rawAccepted === undefined || rawAccepted === null ? [] : [rawAccepted])
  const accepted: string[] = []
  const seen = new Set<string>()
  let sawInvalidInput = false
  for (const item of items) {
    if (item === undefined || item === null) continue
    let text = ''
    if (typeof item === 'string') {
      text = item.trim()
    } else if (typeof item === 'number' && Number.isFinite(item)) {
      text = numericText(item)
    } else {
      sawInvalidInput = true
      issues.push({
        code: 'INVALID_ANSWER_FIELD',
        message: `填空题答案项「${clipText(item)}」无效：仅支持文本或有限数字`,
      })
      continue
    }
    if (!text) continue
    if (seen.has(text)) continue
    seen.add(text)
    accepted.push(text)
  }
  const candidate: Record<string, any> = { type: 'fill', accepted }
  if (caseSensitive) candidate.caseSensitive = true
  if (accepted.length === 0 && !sawInvalidInput) {
    issues.push({ code: 'ANSWER_MISSING', message: '缺少填空题的结构化答案 accepted' })
  }
  return finalizeAnswer(candidate, issues, false, allowIncomplete)
}

function validateNumericAnswer(
  rawAnswer: unknown,
  rawAnswerText: string | undefined,
  allowIncomplete: boolean,
  issues: AnswerIssue[],
): AnswerValidation {
  const meta = isRecord(rawAnswer) ? rawAnswer : null
  const payload: unknown = meta ? meta.value : rawAnswer
  let value: number | null = null
  const blank = payload === undefined || payload === null
    || (typeof payload === 'string' && cleanText(payload).trim() === '')
  if (blank) {
    issues.push({ code: 'ANSWER_MISSING', message: '缺少数值题的结构化答案 value' })
  } else {
    value = parseFiniteNumber(payload)
    if (value === null) {
      issues.push({
        code: 'NUMERIC_INVALID',
        message: `数值答案「${clipText(payload)}」无效：必须是有限数字`,
      })
    }
  }

  let tolerance: number | undefined
  let unit: string | undefined
  if (meta) {
    if (meta.tolerance !== undefined && meta.tolerance !== null) {
      const parsedTolerance = parseFiniteNumber(meta.tolerance)
      if (parsedTolerance === null || parsedTolerance < 0) {
        issues.push({ code: 'NUMERIC_INVALID', message: '数值容差必须是非负有限数字' })
      } else {
        tolerance = parsedTolerance
      }
    }
    if (meta.unit !== undefined && meta.unit !== null) {
      if (typeof meta.unit === 'string') {
        const trimmedUnit = meta.unit.trim()
        if (trimmedUnit) unit = trimmedUnit
      } else {
        issues.push({ code: 'INVALID_ANSWER_FIELD', message: '数值单位必须是文本' })
      }
    }
  }

  const candidate: Record<string, any> = { type: 'numeric' }
  if (value !== null) {
    candidate.value = value
    if (tolerance !== undefined) candidate.tolerance = tolerance
    if (unit !== undefined) candidate.unit = unit
  }

  if (value !== null && rawAnswerText !== undefined) {
    const textValue = parseFiniteNumber(rawAnswerText)
    if (textValue !== null && textValue !== value) {
      issues.push({
        code: 'ANSWER_TEXT_MISMATCH',
        message: `原始答案文本解析为「${numericText(textValue)}」，与结构化数值答案「${numericText(value)}」不一致；answerText 已按结构化答案重新生成`,
      })
    }
  }
  return finalizeAnswer(candidate, issues, false, allowIncomplete)
}

function validateSubjectiveAnswer(
  type: 'short' | 'calculation' | 'essay',
  rawAnswer: unknown,
  allowIncomplete: boolean,
  issues: AnswerIssue[],
): AnswerValidation {
  let reference = ''
  let rubric = ''
  const invalidFields: string[] = []
  if (isRecord(rawAnswer)) {
    const rawReference = rawAnswer.reference
    if (rawReference !== undefined && rawReference !== null) {
      if (typeof rawReference === 'string') reference = rawReference.trim()
      else invalidFields.push('reference')
    }
    const rawRubric = rawAnswer.rubric
    if (rawRubric !== undefined && rawRubric !== null) {
      if (typeof rawRubric === 'string') rubric = rawRubric.trim()
      else invalidFields.push('rubric')
    }
  } else if (typeof rawAnswer === 'string') {
    reference = rawAnswer.trim()
  } else if (typeof rawAnswer === 'number' && Number.isFinite(rawAnswer)) {
    reference = numericText(rawAnswer)
  } else if (rawAnswer !== undefined && rawAnswer !== null) {
    invalidFields.push('reference')
  }
  if (invalidFields.length > 0) {
    issues.push({
      code: 'INVALID_ANSWER_FIELD',
      message: `${TYPE_LABELS[type]}的 ${invalidFields.join('、')} 必须是文本`,
    })
  }
  const candidate: Record<string, any> = { type, reference, rubric }
  if (!reference && !rubric && invalidFields.length === 0) {
    issues.push({
      code: 'ANSWER_MISSING',
      message: `缺少${TYPE_LABELS[type]}的参考答案（reference）或评分标准（rubric）`,
    })
  }
  return finalizeAnswer(candidate, issues, false, allowIncomplete)
}

/**
 * 校验并规范化一道题的答案。
 *
 * @param type 题型（QuestionType 或导入链路的原始字符串；未知题型返回 INVALID_QUESTION_TYPE）
 * @param options 选项列表（[{ key, text }] 或 key 字符串数组；非选择题可传 []/null/undefined）
 * @param rawAnswer 结构化答案：可直接传 AnswerSpec 对象，也可按题型直接传 choice / boolean / accepted 数组 / number / reference 字符串
 * @param rawAnswerText 原始展示文本，仅用于和结构化答案做一致性核对，不会被直接保留
 * @param opts.allowIncomplete=true 时，缺少答案仍返回带 type 的空规范结构（ok 仍为 false）
 *
 * 行为要点：
 * - single 恰好 1 个合法 key；multiple 至少 2 个合法且互不重复的 key。
 * - single 多个 key → conflict=true + SINGLE_MULTI_CHOICE；multiple 仅 1 个 key → conflict=true + MULTIPLE_SINGLE_CHOICE。
 * - 重复答案 key 去重；重复选项定义 key → DUPLICATE_OPTION_KEY（conflict=false）。
 * - 选择题缺答案 → ANSWER_MISSING；mix 入解释文本/无法解析 → ANSWER_UNPARSEABLE（不会扫描字母）。
 * - 选项表外 key → ANSWER_KEY_NOT_FOUND；有效选项不足 2 个 → TOO_FEW_OPTIONS。
 * - rawAnswerText 仅在能严格解析且 key 集合与结构不同时报 ANSWER_TEXT_MISMATCH：
 *   conflict=false、ok=false，allowIncomplete 不会让它豁免；answerText 始终由结构重新生成。
 * - 判断题/数值题额外核对 rawAnswerText 可严格解析时的值，不一致同样记 ANSWER_TEXT_MISMATCH。
 *   fill/主观题不做旧文本等价比较（避免把合法备选或不同表述误判为不一致）。
 * - answerText 规则：single key；多 key 用“、”；true_false 对/错；fill 首选 accepted；numeric String(value)（不含 unit）；主观 reference。
 * - 只要 answer 非 null，则 answerText === answerTextFromSpec(answer) 且 hasAnswer === answerSpecHasContent(answer)。
 * - 返回值纯函数、不抛异常；issues 中 code 取值见 AnswerIssueCode。
 */
export function validateQuestionAnswer(
  type: QuestionType | string,
  options: unknown,
  rawAnswer: unknown,
  rawAnswerText?: string,
  opts: { allowIncomplete?: boolean } = {},
): AnswerValidation {
  const allowIncomplete = opts.allowIncomplete === true
  const questionType = normalizeQuestionType(type)
  if (!questionType) {
    return {
      ok: false,
      conflict: false,
      hasAnswer: false,
      answer: null,
      answerText: '',
      issues: [{ code: 'INVALID_QUESTION_TYPE', message: `不支持的题型「${clipText(type)}」` }],
    }
  }

  const issues: AnswerIssue[] = []
  if (isRecord(rawAnswer)) {
    const declared = rawAnswer.type
    if (typeof declared === 'string' && declared.trim() !== '') {
      const normalizedDeclared = normalizeQuestionType(declared) ?? declared.trim().toLowerCase()
      if (normalizedDeclared !== questionType) {
        issues.push({
          code: 'ANSWER_TYPE_MISMATCH',
          message: `结构化答案题型「${clipText(declared)}」与题目题型「${TYPE_LABELS[questionType]}」不一致`,
        })
      }
    } else if (declared !== undefined && declared !== null) {
      issues.push({
        code: 'ANSWER_TYPE_MISMATCH',
        message: `结构化答案的 type 字段无效，题目题型为「${TYPE_LABELS[questionType]}」`,
      })
    }
  }

  switch (questionType) {
    case 'single':
    case 'multiple':
      return validateChoiceAnswer(questionType, options, rawAnswer, rawAnswerText, allowIncomplete, issues)
    case 'true_false':
      return validateTrueFalseAnswer(rawAnswer, rawAnswerText, allowIncomplete, issues)
    case 'fill':
      return validateFillAnswer(rawAnswer, allowIncomplete, issues)
    case 'numeric':
      return validateNumericAnswer(rawAnswer, rawAnswerText, allowIncomplete, issues)
    case 'short':
    case 'calculation':
    case 'essay':
      return validateSubjectiveAnswer(questionType, rawAnswer, allowIncomplete, issues)
    default:
      return {
        ok: false,
        conflict: false,
        hasAnswer: false,
        answer: null,
        answerText: '',
        issues: [{ code: 'INVALID_QUESTION_TYPE', message: `不支持的题型「${clipText(type)}」` }],
      }
  }
}
