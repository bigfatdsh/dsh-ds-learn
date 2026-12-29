/** Shared domain types. Host and Client compile against this file; no runtime imports. */

export type ID = string
export type ISODate = string

export type QuestionType =
  | 'single' | 'multiple' | 'true_false' | 'fill' | 'numeric'
  | 'short' | 'calculation' | 'essay'

export type AttemptContext = 'quiz' | 'practice' | 'review' | 'manual' | 'import'
export type Confidence = 'sure' | 'unsure' | 'guess'
export type GradedBy = 'code' | 'ai' | 'manual' | 'pending' | 'unanswered'
export type QuestionStatus = 'active' | 'archived' | 'needs_review'
export type QuizMode = 'basic' | 'smart'
export type QuizStatus = 'active' | 'submitted' | 'graded' | 'analyzed' | 'cancelled'
export type NodeKind = 'concept' | 'mistake' | 'technique' | 'formula' | 'pitfall' | 'example' | 'link' | 'other'
export type EdgeRelation = 'prerequisite' | 'contains' | 'related' | 'contrast' | 'applies'
export type MasteryBand = 'none' | 'red' | 'orange' | 'lime' | 'green'

export interface SourceRef {
  kind: 'session' | 'file' | 'quiz' | 'manual' | 'ai' | 'share' | 'text'
  sessionId?: string
  sessionTitle?: string
  turn?: number
  seq?: number
  fileId?: string
  fileName?: string
  page?: number
  batchId?: string
  parentQuestionId?: string
  url?: string
  note?: string
  at?: ISODate
  /** Original AI chunk this proposal came from (import pipeline context lookup). */
  chunkIndex?: number
}

export type AnswerSource = 'material' | 'material_matched' | 'knowledge_matched' | 'ai_generated' | 'ai_verified' | 'ai_conflict' | 'ai_adjudicated' | 'manual' | 'missing'
export type AnswerStatus = 'ready' | 'needs_review' | 'conflict'

export interface QuestionOption {
  key: string
  text: string
}

export interface AnswerSpec {
  type: QuestionType
  /** single: option key; multiple: option keys; true_false: "true"/"false". */
  choice?: string | string[]
  accepted?: string[]
  caseSensitive?: boolean
  value?: number
  tolerance?: number
  unit?: string
  /** Human readable reference answer for subjective types. */
  reference?: string
  rubric?: string
}

export interface QuestionInput {
  spaceId: string
  /** The DS Learn tutor session this question belongs to (undefined for standalone/library questions). */
  sessionId?: string
  content: string
  type?: QuestionType
  options?: QuestionOption[]
  answer?: AnswerSpec
  answerText?: string
  explanation?: string
  subject?: string
  tags?: string[]
  difficulty?: number
  knowledgeNodeIds?: string[]
  knowledgeTitles?: string[]
  source?: SourceRef
  aiGenerated?: boolean
  parentQuestionId?: string
  status?: QuestionStatus
  /** Provenance of the current answer (never overwrite a material answer with AI). */
  answerSource?: AnswerSource
  answerStatus?: AnswerStatus
  answerConfidence?: number
  answerVerifiedAt?: ISODate
  answerReasoning?: string
  /** JSON of conflicting AI attempts; never used as the graded answer. */
  answerDraft?: string
  /** Short quote from the answer key / knowledge chunk that matched this answer. */
  answerEvidence?: string
  /** JSON provenance: matchedFrom, key label/section, chunk or knowledge doc/ordinal, confidence. */
  answerRef?: string
  /** Auto knowledge classification is allowed only while this stays auto. */
  knowledgeMode?: 'auto' | 'manual'
}

export interface WrongState {
  unresolved: boolean
  everWrong: boolean
  wrongCount: number
  correctAfterWrong: number
  lastWrongAt?: ISODate
  lastCorrectAt?: ISODate
  lastAttemptAt?: ISODate
}

export interface QuestionStats {
  attempts: number
  /** Attempts awaiting AI grading; not counted as answered/graded evidence. */
  pendingAttempts?: number
  correct: number
  lastCorrect: boolean | null
  lastAttemptAt?: ISODate
  streak: number
  wrong: WrongState
}

export interface Question {
  id: string
  spaceId: string
  sessionId?: string
  content: string
  type: QuestionType
  options: QuestionOption[]
  answer: AnswerSpec
  answerText: string
  explanation: string
  subject: string
  tags: string[]
  difficulty: number
  knowledgeNodeIds: string[]
  source: SourceRef
  aiGenerated: boolean
  parentQuestionId?: string
  answerSource?: AnswerSource
  answerStatus?: AnswerStatus
  answerConfidence?: number
  answerVerifiedAt?: ISODate
  answerReasoning?: string
  answerDraft?: string
  answerEvidence?: string
  answerRef?: string
  knowledgeMode?: 'auto' | 'manual'
  fingerprint: string
  status: QuestionStatus
  autoGradable: boolean
  createdAt: ISODate
  updatedAt: ISODate
  version: number
  stats?: QuestionStats
  /** Only present when explicitly requested for an editable view. */
  duplicate?: boolean
}

export interface AttemptAnswer {
  /** Choice key(s) for objective types. */
  choice?: string | string[]
  /** True/false answer. */
  boolean?: boolean
  /** Fill-in, numeric, short or essay answer as typed. */
  text?: string
  /** Stored local file ids (uploaded answer images). */
  images?: string[]
}

export interface AttemptInput {
  questionId: string
  answer: AttemptAnswer
  confidence?: Confidence
  hintsUsed?: number
  durationMs?: number
  context?: AttemptContext
  quizId?: string
  quizItemId?: string
  /** Optional self score for subjective non-smart practice. */
  selfScore?: number
  feedback?: string
}

export interface Attempt {
  id: string
  spaceId: string
  questionId: string
  quizId?: string
  quizItemId?: string
  context: AttemptContext
  answer: AttemptAnswer
  score: number
  correct: boolean
  confidence?: Confidence
  hintsUsed: number
  durationMs: number
  gradedBy: GradedBy
  feedback: string
  errorTags: string[]
  createdAt: ISODate
}

export interface QuizDraftMeta {
  confidence?: Record<string, Confidence>
  hintsUsed?: Record<string, number>
  durationMs?: Record<string, number>
}

export interface QuizConfig {
  subject?: string
  count: number
  timeLimitSec: number
  mode: QuizMode
  wrongFirst?: boolean
  knowledgeNodeIds?: string[]
  includeAiVariants?: boolean
  /** Which question origins may enter the final quiz. */
  questionOrigin?: 'original' | 'ai' | 'mixed'
  difficulty?: 'mixed' | 'easy' | 'medium' | 'hard'
  /** Per-question-type quotas. When present, `count` must equal their sum. */
  typeCounts?: Partial<Record<QuestionType, number>>
  /** Tag scope the quiz was created in (informational; server-side active tag also applies). */
  tag?: string
}

export interface QuizQuestionView {
  id: string
  order: number
  content: string
  type: QuestionType
  options: QuestionOption[]
  difficulty: number
  tags: string[]
  knowledgeNodeIds: string[]
  source: SourceRef
  aiGenerated: boolean
  autoGradable: boolean
}

export interface Quiz {
  id: string
  spaceId: string
  title: string
  mode: QuizMode
  status: QuizStatus
  config: QuizConfig
  questionCount: number
  startedAt: ISODate
  deadlineAt: ISODate
  submittedAt?: ISODate
  gradedAt?: ISODate
  score: number | null
  total: number | null
  createdAt: ISODate
  updatedAt: ISODate
  /** Active quizzes expose content without answers. */
  questions?: QuizQuestionView[]
  answers?: Record<string, AttemptAnswer>
  durationMs?: number
  /** Report rows exist once submitted. */
  results?: QuizResultItem[]
  report?: QuizReport | null
  /** Saved metadata for the active draft; cleared after submission. */
  draftMeta?: QuizDraftMeta
  /** Transient: grading succeeded but AI analysis failed. Never persisted. */
  analysisError?: string
}

export interface QuizResultItem {
  /** Stable quiz_items.id, used for per-item regrading. */
  itemId: string
  questionId: string
  order: number
  content: string
  type: QuestionType
  options: QuestionOption[]
  yourAnswer: AttemptAnswer
  answer: AnswerSpec
  answerText: string
  explanation: string
  correct: boolean
  score: number
  gradedBy: GradedBy
  feedback: string
  errorTags?: string[]
  knowledgeNodeIds: string[]
  aiGenerated: boolean
  source: SourceRef
}

export interface KnowledgeDelta {
  nodeId: string
  title: string
  before: number
  after: number
  delta: number
}

export interface QuizReport {
  score: number
  total: number
  accuracy: number
  durationMs: number
  correctCount: number
  wrongCount: number
  pendingCount: number
  unansweredCount?: number
  byKnowledge: Array<{ nodeId: string; title: string; correct: number; total: number; rate: number }>
  masteryDelta: KnowledgeDelta[]
  errorTags: Array<{ tag: string; count: number }>
  headline: string
  nextAction?: { label: string; view: string; payload?: Record<string, unknown> }
  aiAnalysis?: string
}

export interface QuizSubmission {
  answers: Record<string, AttemptAnswer>
  confidence?: Record<string, Confidence>
  hintsUsed?: Record<string, number>
  durationMs?: Record<string, number>
  /** Results of AI grading for subjective/short-answer items, keyed by question id. */
  aiGrades?: Record<string, { score: number; feedback?: string; errorTags?: string[]; correct?: boolean }>
  autoSubmit?: boolean
}

export interface KnowledgeNodeInput {
  spaceId: string
  kind?: NodeKind
  title: string
  summary?: string
  contentMarkdown?: string
  parentId?: string | null
  tags?: string[]
  source?: SourceRef
  sessionIds?: string[]
  aiGenerated?: boolean
  status?: 'pending' | 'confirmed'
  positionX?: number | null
  positionY?: number | null
  pinned?: boolean
  aliases?: string[]
}

export interface KnowledgeNode {
  id: string
  spaceId: string
  kind: NodeKind
  title: string
  summary: string
  contentMarkdown: string
  parentId: string | null
  tags: string[]
  source?: SourceRef
  sessionIds: string[]
  aiGenerated: boolean
  status: 'pending' | 'confirmed'
  positionX: number | null
  positionY: number | null
  pinned: boolean
  aliases?: string[]
  createdAt: ISODate
  updatedAt: ISODate
  mastery?: MasteryView
  questionCount?: number
  wrongCount?: number
  children?: KnowledgeNode[]
}

export interface KnowledgeEdge {
  id: string
  spaceId: string
  from: string
  to: string
  relation: EdgeRelation
  label: string
  weight: number
  aiGenerated: boolean
  status: 'pending' | 'confirmed'
  createdAt: ISODate
}

export interface KnowledgeEdgeInput {
  spaceId: string
  from: string
  to: string
  relation?: EdgeRelation
  label?: string
  weight?: number
  aiGenerated?: boolean
  status?: 'pending' | 'confirmed'
}

export interface MasteryView {
  nodeId: string
  spaceId: string
  /** 0..100 */
  value: number
  alpha: number
  beta: number
  evidenceCount: number
  confidence: number
  band: MasteryBand
  color: string
  colorSoft: string
  redFlag: boolean
  wrongCount: number
  lastEvidenceAt?: ISODate
  updatedAt: ISODate
  label: string
}

export interface MasteryEvidence {
  attemptId: string
  questionId: string
  questionContent: string
  correct: boolean
  score: number
  weight: number
  confidence?: Confidence
  hintsUsed: number
  difficulty: number
  createdAt: ISODate
  effect: number
  reason: string
}

export interface GraphPayload {
  spaceId: string
  nodes: KnowledgeNode[]
  edges: KnowledgeEdge[]
  mastery: Record<string, MasteryView>
  sessions: Array<{ id: string; title: string; updatedAt?: string; source: 'dsh' | 'deepseek' | 'learn' }>
  generatedAt: ISODate
}

export interface NodeDetail {
  node: KnowledgeNode
  mastery?: MasteryView
  evidence: MasteryEvidence[]
  children: KnowledgeNode[]
  questions: Question[]
  edges: KnowledgeEdge[]
}

export interface QuestionListResult {
  items: Question[]
  total: number
}

export interface Space {
  id: string
  name: string
  subjectTags: string[]
  color: string
  icon: string
  workspaceId?: string
  description: string
  createdAt: ISODate
  updatedAt: ISODate
  counts?: { questions: number; wrong: number; nodes: number; quizzes: number }
}

export interface Settings {
  theme: 'system' | 'light' | 'dark'
  motion: 'system' | 'full' | 'reduced'
  gradient: boolean
  highContrast: boolean
  autoCapture: boolean
  autoAnalyze: boolean
  autoVariants: boolean
  dailyAiLimit: number
  backgroundModel: string
  defaultQuestionCount: number
  defaultTimeLimitSec: number
  dailyReviewLimit: number
  halfLifeDays: number
  activeSpaceId?: string
  lastView?: string
  onboardingDone: boolean
}

export interface TodayPayload {
  spaceId: string
  headline: string
  /** Number of confirmed concept nodes whose interval review is due, before the daily limit. */
  dueTotal: number
  due: Array<{ nodeId: string; title: string; value: number; band: MasteryBand; reason: string }>
  weakNodes: Array<{ nodeId: string; title: string; value: number; band: MasteryBand }>
  wrongQuestions: Array<{ question: Question; wrong: WrongState }>
  recentQuizzes: Array<{ id: string; title: string; score: number | null; total: number | null; mode: QuizMode; submittedAt?: ISODate; status: QuizStatus }>
  /** Currently usable questions for a new quiz (activeTag/space scope, not archived/conflict/missing). */
  quizBasicAvailable: number
  quizSmartAvailable: number
  stats: {
    questions: number
    wrong: number
    nodes: number
    mastered: number
    /** Average mastery of confirmed concepts with evidence; null when none has been assessed yet. */
    avgMastery: number | null
    attempts: number
    correct: number
    sessions: number
  }
  plan: { label: string; detail: string; action: 'review' | 'quiz' | 'graph' | 'bank' | 'chat' }
}

export interface ReportPayload {
  spaceId: string
  masteryDistribution: Array<{ band: MasteryBand; count: number }>
  radar: Array<{ nodeId: string; title: string; value: number; band: MasteryBand }>
  /** Highest-mastery confirmed concept with evidence, across the whole report scope (not only radar). */
  strongest: { nodeId: string; title: string; value: number; band: MasteryBand } | null
  /** Active (non-archived) questions in scope, used to cap quiz prefill counts. */
  activeQuestionCount: number
  /** Currently usable questions for a new quiz (activeTag/space scope, not archived/conflict/missing). */
  quizBasicAvailable: number
  quizSmartAvailable: number
  trend: Array<{ date: string; attempts: number; correct: number; accuracy: number }>
  errorTags: Array<{ tag: string; count: number }>
  totalAttempts: number
  accuracy: number
  /** Accuracy on graded attempts made without hints; null when there is no such sample. */
  independentAccuracy: number | null
  independentCount: number
  retention: number | null
  quizCount: number
  studyDays: number
  generatedAt: ISODate
}

export interface ImportProposalQuestion extends QuestionInput {
  key: string
  selected?: boolean
  confidence?: number
  warning?: string
  sourceNumber?: string
  sourceSection?: string
  sourcePage?: number
}

export interface ImportAnswerKey {
  key?: string
  label?: string
  section?: string
  typeHint?: string
  answer?: unknown
  answerText?: string
  explanation?: string
  evidence?: string
  sourceChunkIndex?: number
  sourcePage?: number
}

export interface ImportProposalNode extends KnowledgeNodeInput {
  key: string
  selected?: boolean
  confidence?: number
}

export interface ImportProposalEdge {
  key: string
  fromKey: string
  toKey: string
  relation: EdgeRelation
  selected?: boolean
}

export interface ImportPreview {
  /** AI transcription of page images (all-AI import); used as knowledge doc text. */
  transcript?: string
  /** Answer-key entries extracted from answer sections within this material. */
  answerKeys?: ImportAnswerKey[]
  batchId: string
  spaceId: string
  sourceName: string
  sourceKind: 'file' | 'share' | 'text'
  textPreview: string
  summary: string
  questions: ImportProposalQuestion[]
  nodes: ImportProposalNode[]
  edges: ImportProposalEdge[]
  warnings: string[]
  parsedAt: ISODate
  engine: 'local' | 'ai' | 'mixed' | 'pending'
  /** Chunk-level model coverage for the AI-only import pipeline. */
  coverage?: { totalChunks: number; analyzedChunks: number; failedChunks: number[] }
  /** Full source will be saved to the knowledge base when this preview is committed. */
  documentPlan?: { title: string; kind: 'file' | 'share' | 'text'; tags: string[]; chunkCount: number; charCount?: number; docType?: string; outline?: string[]; inputMode?: 'text' | 'pages'; pageCount?: number; qualityMode?: 'quality' | 'quick' }
}

export type ImportBatchStatus =
  | 'queued' | 'analyzing' | 'answering' | 'preview_ready' | 'partial' | 'blocked'
  | 'paused' | 'cancelled' | 'preview' | 'committed' | 'undone' | 'failed'

export interface ImportChunkFailure {
  index: number
  code?: string
  message: string
}

export interface ImportBatchPage {
  items: ImportBatch[]
  /** True total across every page, not just the returned slice. */
  total: number
  hasMore: boolean
  nextCursor?: string
}

export interface ImportBatch {
  id: string
  spaceId: string
  sourceName: string
  sourceKind: string
  status: ImportBatchStatus
  summary: string
  createdAt: ISODate
  committedAt?: ISODate
  counts?: { questions: number; nodes: number; edges: number; documents?: number }
  /** Current existing imported content; `counts` remains the historical commit snapshot. */
  liveCounts?: { questions: number; nodes: number; edges: number; documents?: number }
  /** Post-commit AI enrichment status (answers, classification, similar questions). */
  enrichment?: ImportEnrichment
  progress?: ImportJobProgress
  paused?: boolean
  error?: string
  sourceHash?: string
  docType?: string
  outline?: string[]
  inputMode?: 'text' | 'pages'
  /** Server-derived: a retry may still succeed if today's AI budget is available. */
  retryable?: boolean
  retryReason?: string
}

export interface ImportJobProgress {
  totalChunks: number
  analyzedChunks: number
  failedChunks: number[]
  blockedChunks?: number[]
  answered?: number
  conflicts?: number
  unanswered?: number
  matchedFile?: number
  matchedKnowledge?: number
  stage?: 'classify' | 'analyzing' | 'matching_file' | 'matching_knowledge' | 'answering' | 'merging' | 'ready' | 'partial' | 'blocked' | 'paused'
  message?: string
  /** Per-chunk, redacted failure details surfaced to the UI. */
  chunkFailures?: ImportChunkFailure[]
  budgetBlocked?: boolean
  budgetLimit?: number
  callsUsed?: number
  retryCount?: number
}

export interface ImportJobState {
  job: ImportBatch
  preview?: ImportPreview
}

export type ImportEnrichmentState = 'queued' | 'running' | 'done' | 'partial' | 'failed'
export type ImportEnrichmentStage = 'classification' | 'answers' | 'similar' | 'done'

export interface ImportEnrichmentClassificationStats {
  total: number
  updated: number
  failed: number
  skipped: number
  error?: string
}

export interface ImportEnrichmentAnswerStats {
  total: number
  filled: number
  conflicts: number
  unresolved: number
  error?: string
}

export interface ImportEnrichmentSimilarStats {
  perQuestion: number
  requested: number
  created: number
  duplicates: number
  failed: number
  error?: string
}

export interface ImportEnrichment {
  state: ImportEnrichmentState
  stage?: ImportEnrichmentStage
  startedAt?: ISODate
  updatedAt?: ISODate
  finishedAt?: ISODate
  classification?: ImportEnrichmentClassificationStats
  answers?: ImportEnrichmentAnswerStats
  similar?: ImportEnrichmentSimilarStats
  /** Original answer-enrichment targets; keeps material source repairs out of unrelated batch totals. */
  answerTargetIds?: string[]
  callsUsed?: number
  budgetBlocked?: boolean
  retryable?: boolean
  message?: string
  error?: string
}

export interface ImportCommitResult {
  batch: ImportBatch
  created: { questions: string[]; nodes: string[]; edges: string[]; documents?: string[]; duplicates: number }
}

export interface ImportDeleteBlocker {
  kind: 'question' | 'node' | 'document'
  entityId: string
  label?: string
  count: number
  message: string
}

export interface ImportDeleteImpact {
  batchId: string
  status: ImportBatchStatus
  sourceName: string
  counts: { questions: number; nodes: number; edges: number; documents: number }
  /** Number of question answers that reference documents owned by this batch. */
  answerRefs: number
  /** AI job rows that will be hidden/scubbed (quota accounting stays intact). */
  aiJobs: number
  fileExists: boolean
  /** True only when the record can be removed without breaking referenced content. */
  canDeleteRecord: boolean
  canDeleteContent: boolean
  canUndo: boolean
  blockers: ImportDeleteBlocker[]
  messages: string[]
  /** Historical learning data that will be removed with the imported content. */
  history: {
    attempts: number
    wrongAttempts: number
    quizItems: number
    quizzes: number
  }
}

export interface ImportDeleteResult {
  ok: true
  batchId: string
  deletedContent: { questions: number; nodes: number; edges: number; documents: number }
  clearedAnswerRefs: number
  hiddenAiJobs: number
  filesRemoved: boolean
  warnings: string[]
  historyCleaned?: {
    attempts: number
    wrongAttempts: number
    quizItems: number
    deletedQuizzes: number
    rebuiltQuizzes: number
  }
}

export interface QuestionDeleteImpact {
  questionId: string
  attempts: number
  quizItems: number
  childQuestions: number
  nodeLinks: number
  canDelete: boolean
  blockers: string[]
}

export interface QuestionDeleteResult {
  ok: true
  questionId: string
  detachedChildren: number
}

export interface AutoConfirmResult {
  /** Questions examined in the current active-tag scope. */
  scanned: number
  /** Already AI-verified questions marked active without extra AI calls. */
  confirmed: number
  /** Previously conflicting questions resolved and marked active by AI review. */
  adjudicated: number
  /** Conflicts still pending review. */
  remaining: number
  failed: number
  confirmedIds: string[]
  remainingIds: string[]
  messages: string[]
}

export type ExplanationTarget =
  | { kind: 'question'; id: string }
  | { kind: 'quiz_item'; id: string }
  | { kind: 'import_question'; batchId: string; key: string }

export interface ExplanationFormula {
  id: string
  name: string
  statement: string
  when: string
}

export interface ExplanationStep {
  index: number
  title: string
  what: string
  why: string
  math: string[]
  result: string
  check?: string
  formulaIds?: string[]
}

export interface ExplanationKnowledgePoint {
  key: string
  title: string
  kind: 'concept' | 'formula' | 'technique' | 'pitfall'
  summary: string
  aliases?: string[]
  stepIndexes?: number[]
  confidence?: number
}

export interface ExplanationAnswerCheck {
  status: 'agrees' | 'contradicts' | 'not_comparable' | 'reference_incomplete'
  note: string
}

export interface ExplanationDoc {
  schemaVersion: number
  solvable: boolean
  limitation?: string
  goal: string
  given: string[]
  formulas: ExplanationFormula[]
  steps: ExplanationStep[]
  verification: Array<{ method: string; text: string; math?: string[] }>
  commonMistakes: Array<{ mistake: string; why: string; fix: string }>
  finalAnswer: { text: string; math?: string[]; choice?: string | string[] }
  answerCheck: ExplanationAnswerCheck
  knowledgePoints: ExplanationKnowledgePoint[]
}

export interface ExplanationResult {
  state: 'missing' | 'ready' | 'needs_review'
  cacheKey: string
  explanationId?: string
  doc?: ExplanationDoc
  questionType?: QuestionType
  subject?: string
  generatedAt?: ISODate
  cached?: boolean
}

export interface WrongKnowledgeBackfillResult {
  queued: number
  skipped: number
  remaining: number
}

export interface KnowledgeDeleteImpact {
  docId: string
  title: string
  chunks: number
  answerRefs: number
  canDelete: boolean
  messages: string[]
}

export interface KnowledgeDeleteResult {
  ok: true
  clearedAnswerRefs: number
  deletedChunks: number
  warnings?: string[]
}

export interface GraphNodeDeleteImpact {
  nodeId: string
  title: string
  questionLinks: number
  edges: number
  children: number
  quizRefs: number
  parentTitle?: string
  messages: string[]
}

export interface GraphEdgeDeleteImpact {
  edgeId: string
  fromTitle: string
  toTitle: string
  relation: string
  label?: string
}

export interface FileInfo {
  id: string
  spaceId?: string
  name: string
  mime: string
  size: number
  kind: string
  createdAt: ISODate
}

export interface NodeMasterySnapshot {
  nodes: KnowledgeNode[]
  questions: Question[]
  attempts: Attempt[]
  views: Record<string, MasteryView>
  wrongStates: Record<string, WrongState>
}

export interface BootstrapPayload {
  version: string
  spaces: Space[]
  settings: Settings
  aiAvailable: boolean
  today?: TodayPayload | null
  serverTime: ISODate
  activeTag: string
  tags: string[]
}
export interface SessionMeta {
  sessionId: string
  spaceId: string
  title: string
  tags: string[]
  createdAt: ISODate
  updatedAt: ISODate
}
export interface KnowledgeDocSummary {
  id: string
  spaceId: string
  title: string
  kind: 'file' | 'share' | 'text' | 'handout'
  tags: string[]
  source: Record<string, unknown>
  importBatchId?: string
  chunkCount: number
  createdAt: ISODate
  updatedAt: ISODate
}
export interface KnowledgeDoc extends KnowledgeDocSummary {
  text: string
  meta?: Record<string, unknown>
}
export interface KnowledgeChunk {
  id: string
  docId: string
  ordinal: number
  heading?: string
  text: string
}
export interface KnowledgeImportResult {
  document: KnowledgeDoc
  generatedQuestions: number
  generatedNodes: number
  warnings: string[]
}
export interface KnowledgeSearchHit {
  docId: string
  title: string
  tags: string[]
  ordinal: number
  heading?: string
  text: string
  score: number
  /** True when this document is a page-import question index, not the full source text. */
  indexOnly?: boolean
  /** Original import mode when known (for example `pages` or `text`). */
  inputMode?: string
}

export interface ApiErrorShape {
  code: string
  message: string
  details?: unknown
}

export interface LlmStatus {
  available: boolean
  reason?: string
  models?: string[]
}

export interface AIJob {
  id: string
  spaceId?: string
  kind: string
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
  summary: string
  error?: string
  createdAt: ISODate
  finishedAt?: ISODate
  model?: string
  stage?: string
  batchId?: string
  maxTokens?: number
  reasoningEffort?: string
  finishKind?: string
  usage?: AiTokenUsage
  partialChars?: number
  reasoningChars?: number
}

/** Token accounting exposed by the DSH LLM stream (fields are absent when the provider omits them). */
export interface AiTokenUsage {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  /** Already included in outputTokens when providers report it; never add it again. */
  reasoningTokens?: number
}

export interface AiBudgetInfo {
  usedToday: number
  runningToday: number
  failedToday: number
  resetAt: ISODate
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalTokens: number
  /** Estimated CNY cost for today's AI jobs using the model price table. */
  estimatedCost: number
}

export interface ImportSourceRepairResult {
  matched: number
  updated: number
  skipped: number
  remaining: number
  messages: string[]
}

export interface TagUsage {
  tag: string
  sessions: number
  questions: number
  docs: number
  nodes: number
  quizzes: number
}

export interface TagMutationCounts {
  sessions: number
  questions: number
  docs: number
  nodes: number
  quizzes: number
}

export interface TagMutationResult {
  ok: true
  activeTag: string
  counts: TagMutationCounts
}

export type WorkspaceBindingState = 'linked' | 'unlinked' | 'missing' | 'registry_unavailable'

export interface WorkspaceBindingInfo {
  state: WorkspaceBindingState
  linked: boolean
  workspaceId?: string
  title?: string
  path?: string
  message?: string
}

export interface WorkspaceOption {
  id: string
  title: string
  path?: string
}

/** Maximum single uploaded material size (42 MiB) for Import Center and legacy knowledge import. */
export const MAX_IMPORT_FILE_BYTES = 42 * 1024 * 1024

/** How an imported file is prepared for the AI. `auto` prefers page images and falls back to text. */
export type ImportSourceMode = 'auto' | 'page' | 'text'

/**
 * Host-side import capabilities, used by Import Center to explain platform limitations
 * and to decide whether text extraction is available as a compatibility fallback.
 */
export interface ImportCapabilities {
  platform: string
  /** Page-image rendering (vision AI input). */
  page: {
    pdf: boolean
    office: boolean
    images: boolean
  }
  /** Pure text extraction fallback (no local semantic recognition). */
  text: {
    pdf: boolean
    office: boolean
  }
  /** Non-web image formats that can be converted to PNG on this host. */
  imageConvert: {
    heic: boolean
    bmp: boolean
    tiff: boolean
  }
  /** Renderer identifiers in the order they are attempted; for diagnostics and tests. */
  engines: {
    pdf: string[]
    office: string[]
    images: string[]
  }
  notes: string[]
}
