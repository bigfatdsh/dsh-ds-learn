import type {
  AIJob, AiBudgetInfo, Attempt, AttemptAnswer, AttemptInput, BootstrapPayload, FileInfo, GraphPayload, ImportBatch,
  ImportBatchPage, ImportCommitResult, ImportPreview, KnowledgeEdge, KnowledgeEdgeInput, KnowledgeNode, KnowledgeNodeInput,
  LlmStatus, NodeDetail, Question, QuestionInput, QuestionListResult, Quiz, QuizConfig, QuizDraftMeta, QuizSubmission,
  ReportPayload, Settings, Space, TodayPayload, SessionMeta, KnowledgeDoc, KnowledgeDocSummary,
  KnowledgeImportResult, KnowledgeSearchHit, ImportJobState, ImportDeleteImpact, ImportDeleteResult,
  QuestionDeleteImpact, QuestionDeleteResult, KnowledgeDeleteImpact, KnowledgeDeleteResult, AutoConfirmResult,
  ExplanationTarget, ExplanationResult, WrongKnowledgeBackfillResult, ImportSourceRepairResult,
  TagUsage, TagMutationResult, WorkspaceBindingInfo, WorkspaceOption, ImportCapabilities, ImportSourceMode,
  GraphNodeDeleteImpact, GraphEdgeDeleteImpact,
} from './types.ts'

export interface SessionOrganizeResult {
  spaceId: string
  sessionId: string
  sessionTitle: string
  turn?: number
  created: number
  createdNodes: Array<{ id: string; title: string; parentTitle?: string; implicit?: boolean }>
  skipped: boolean
  skippedReason?: string
  auditId?: string
  jobId?: string
  warnings?: string[]
}

export interface LearnRpc {
  'app.bootstrap': { params: Record<string, never>; result: BootstrapPayload }
  'imports.start': { params: { spaceId: string; title?: string; tags?: string[]; text?: string; url?: string; fileName?: string; mime?: string; base64?: string; sourceMode?: ImportSourceMode; uploadId?: string; uploadChecksum?: string; qualityMode?: 'quality' | 'quick' }; result: ImportJobState }
  'imports.uploadChunk': { params: { spaceId: string; uploadId: string; index: number; base64: string; checksum?: string; fileName?: string; mime?: string; size?: number; chunkSize?: number; chunkCount?: number; sourceMode?: ImportSourceMode }; result: { uploadId: string; index: number; received: number; chunkCount: number; complete: boolean } }
  'imports.cancelUpload': { params: { spaceId: string; uploadId: string }; result: { ok: boolean } }
  'imports.capabilities': { params: { spaceId: string }; result: ImportCapabilities }
  'imports.job': { params: { spaceId: string; jobId: string }; result: ImportJobState }
  'imports.control': { params: { spaceId: string; jobId: string; action: 'pause' | 'resume' | 'retry' | 'cancel' }; result: ImportJobState }
  'tags.select': { params: { tag: string }; result: { activeTag: string } }
  'sessions.meta': { params: { spaceId: string }; result: SessionMeta[] }
  'sessions.tag': { params: { spaceId: string; sessionId: string; tags: string[]; title?: string }; result: SessionMeta }
  'sessions.organize': { params: { spaceId: string; sessionId?: string; text?: string; title?: string; sessionTitle?: string; turn?: number }; result: SessionOrganizeResult }
  'knowledge.list': { params: { spaceId: string }; result: KnowledgeDocSummary[] }
  'knowledge.get': { params: { spaceId: string; id: string }; result: KnowledgeDoc }
  'knowledge.import': { params: { spaceId: string; title?: string; tags?: string[]; text?: string; url?: string; fileName?: string; mime?: string; base64?: string }; result: KnowledgeImportResult }
  'knowledge.update': { params: { spaceId: string; id: string; patch: { title?: string; tags?: string[]; text?: string } }; result: KnowledgeDoc }
  'knowledge.deleteImpact': { params: { spaceId: string; id: string }; result: KnowledgeDeleteImpact }
  'knowledge.delete': { params: { spaceId: string; id: string }; result: KnowledgeDeleteResult }
  'knowledge.generateQuestions': { params: { spaceId: string; id: string }; result: { questions: number; nodes: number; warnings: string[] } }
  'knowledge.generateHandout': { params: { spaceId: string; tag?: string; title?: string }; result: KnowledgeDoc }
  'knowledge.search': { params: { spaceId: string; query: string; tag?: string; limit?: number }; result: KnowledgeSearchHit[] }
  'spaces.create': { params: { name: string; subjectTags?: string[]; description?: string; color?: string }; result: Space }
  'spaces.update': { params: { id: string; patch: Partial<Pick<Space, 'name' | 'subjectTags' | 'color' | 'description' | 'icon'>> }; result: Space }
  'spaces.delete': { params: { id: string }; result: { ok: true } }
  'spaces.select': { params: { id: string }; result: Settings }
  'spaces.ensureWorkspace': { params: { id: string }; result: Space }
  'questions.list': { params: { spaceId: string; filters?: Record<string, unknown> }; result: QuestionListResult }
  'questions.get': { params: { spaceId: string; id: string }; result: Question }
  'questions.create': { params: { spaceId: string; input: Omit<QuestionInput, 'spaceId'> & { spaceId?: string } }; result: Question }
  'questions.update': { params: { spaceId: string; id: string; patch: Partial<QuestionInput> & { archived?: boolean; status?: Question['status'] } }; result: Question }
  'questions.archive': { params: { spaceId: string; id: string }; result: Question }
  'questions.restore': { params: { spaceId: string; id: string }; result: Question }
  'questions.deleteImpact': { params: { spaceId: string; id: string }; result: QuestionDeleteImpact }
  'questions.delete': { params: { spaceId: string; id: string }; result: QuestionDeleteResult }
  'questions.adoptConflict': { params: { spaceId: string; id: string; candidate: 'first' | 'second' }; result: Question }
  'questions.autoConfirm': { params: { spaceId: string; includeConflicts?: boolean }; result: AutoConfirmResult }
  'explanations.get': { params: { spaceId: string; target: ExplanationTarget }; result: ExplanationResult }
  'explanations.generate': { params: { spaceId: string; target: ExplanationTarget; force?: boolean }; result: ExplanationResult }
  'questions.backfillWrongKnowledge': { params: { spaceId: string; limit?: number }; result: WrongKnowledgeBackfillResult }
  'imports.repairSource': { params: { spaceId: string; batchId: string }; result: ImportSourceRepairResult }
  'tags.usage': { params: { spaceId: string }; result: TagUsage[] }
  'tags.rename': { params: { spaceId: string; from: string; to: string }; result: TagMutationResult }
  'tags.delete': { params: { spaceId: string; tag: string }; result: TagMutationResult }
  'spaces.workspaceStatus': { params: { spaceId: string }; result: WorkspaceBindingInfo }
  'spaces.workspaceOptions': { params: { spaceId: string }; result: WorkspaceOption[] }
  'spaces.attachWorkspace': { params: { spaceId: string; workspaceId: string }; result: WorkspaceBindingInfo }
  'questions.attempt': { params: { spaceId: string; input: AttemptInput }; result: Attempt }
  'quizzes.create': { params: { spaceId: string; config: QuizConfig }; result: Quiz }
  'quizzes.get': { params: { spaceId: string; id: string }; result: Quiz }
  'quizzes.list': { params: { spaceId: string }; result: Quiz[] }
  'quizzes.saveDraft': { params: { spaceId: string; id: string; answers: Record<string, AttemptAnswer>; meta?: QuizDraftMeta }; result: Quiz }
  'quizzes.submit': { params: { spaceId: string; id: string; submission: QuizSubmission }; result: Quiz }
  'quizzes.analyze': { params: { spaceId: string; id: string; force?: boolean }; result: Quiz }
  'quizzes.regrade': { params: { spaceId: string; quizId: string; itemId: string; score: number; feedback?: string; errorTags?: string[] }; result: Quiz }
  'graph.get': { params: { spaceId: string; sessionId?: string; includePending?: boolean }; result: GraphPayload }
  'graph.node': { params: { spaceId: string; nodeId: string }; result: NodeDetail }
  'graph.createNode': { params: { spaceId: string; input: Partial<KnowledgeNodeInput> & { title: string } }; result: KnowledgeNode }
  'graph.updateNode': { params: { spaceId: string; nodeId: string; patch: Partial<KnowledgeNodeInput> & { status?: 'pending' | 'confirmed'; pinned?: boolean } }; result: KnowledgeNode }
  'graph.deleteNode': { params: { spaceId: string; nodeId: string }; result: { ok: true } }
  'graph.deleteNodeImpact': { params: { spaceId: string; nodeId: string }; result: GraphNodeDeleteImpact }
  'graph.createEdge': { params: { spaceId: string; input: Partial<KnowledgeEdgeInput> & { from: string; to: string } }; result: KnowledgeEdge }
  'graph.updateEdge': { params: { spaceId: string; edgeId: string; patch: Partial<KnowledgeEdgeInput> & { status?: 'pending' | 'confirmed' } }; result: KnowledgeEdge }
  'graph.deleteEdgeImpact': { params: { spaceId: string; edgeId: string }; result: GraphEdgeDeleteImpact }
  'graph.deleteEdge': { params: { spaceId: string; edgeId: string }; result: { ok: true } }
  'today.get': { params: { spaceId: string }; result: TodayPayload }
  'report.get': { params: { spaceId: string }; result: ReportPayload }
  'settings.update': { params: { patch: Partial<Settings> }; result: Settings }
  'imports.list': { params: { spaceId: string }; result: ImportBatch[] }
  'imports.listPage': { params: { spaceId: string; limit?: number; cursor?: string }; result: ImportBatchPage }
  'imports.preview': { params: { spaceId: string; text?: string; url?: string; fileName?: string; mime?: string; base64?: string; sourceMode?: ImportSourceMode; uploadId?: string; uploadChecksum?: string; qualityMode?: 'quality' | 'quick' }; result: ImportPreview }
  'imports.commit': { params: { spaceId: string; batchId: string; selected?: { questions?: string[]; nodes?: string[]; edges?: string[] }; allowPartial?: boolean; generateAiSimilar?: boolean }; result: ImportCommitResult }
  'imports.enrich': { params: { spaceId: string; batchId: string; similarPerQuestion?: number }; result: ImportBatch }
  'imports.retryConflicts': { params: { spaceId: string; batchId: string; questionIds?: string[] }; result: ImportBatch }
  'imports.undo': { params: { spaceId: string; batchId: string }; result: { ok: true } }
  'imports.deleteImpact': { params: { spaceId: string; batchId: string }; result: ImportDeleteImpact }
  'imports.delete': { params: { spaceId: string; batchId: string; removeContent?: boolean }; result: ImportDeleteResult }
  'files.upload': { params: { spaceId: string; name: string; mime: string; base64: string; kind?: string }; result: FileInfo }
  'ai.status': { params: Record<string, never>; result: LlmStatus }
  'ai.budget': { params: Record<string, never>; result: AiBudgetInfo }
  'ai.jobs': { params: { spaceId: string }; result: AIJob[] }
  'backup.export': { params: { spaceId: string }; result: unknown }
}

export type RpcMethod = keyof LearnRpc
export type RpcParams<M extends RpcMethod> = LearnRpc[M]['params']
export type RpcResult<M extends RpcMethod> = LearnRpc[M]['result']
export type RpcTransport = <M extends RpcMethod>(method: M, params: RpcParams<M>) => Promise<RpcResult<M>>

export class RpcError extends Error {
  code: string
  details?: unknown
  constructor(code: string, message: string, details?: unknown) {
    super(message)
    this.name = 'RpcError'
    this.code = code
    this.details = details
  }
}
