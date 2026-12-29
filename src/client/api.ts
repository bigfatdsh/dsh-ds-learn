import type {
  AiBudgetInfo, AttemptAnswer, AttemptInput, ImportBatchPage, ImportCapabilities, ImportSourceMode, KnowledgeEdgeInput, KnowledgeNodeInput,
  QuestionInput, QuizConfig, QuizDraftMeta, QuizSubmission, Settings, ExplanationTarget,
} from '../shared/types.ts'
import { RpcError, type LearnRpc, type RpcMethod, type RpcParams, type RpcResult, type RpcTransport } from '../shared/rpc.ts'

let transport: RpcTransport | null = null

export function installTransport(next: RpcTransport): void {
  transport = next
}

export function hasTransport(): boolean {
  return transport !== null
}

export async function rpc<M extends RpcMethod>(method: M, params?: RpcParams<M>): Promise<RpcResult<M>> {
  if (!transport) throw new RpcError('NO_TRANSPORT', 'DS Learn 还没有连接到 DSH 后台。')
  try {
    const p = (params ?? {}) as RpcParams<M>
    return await transport(method, p)
  } catch (error: any) {
    if (error instanceof RpcError) throw error
    const code = error?.code ?? error?.rpcError?.code ?? 'RPC_FAILED'
    const message = error?.message ?? error?.rpcError?.message ?? '操作失败，请重试。'
    throw new RpcError(String(code), String(message), error?.details)
  }
}

function uploadParts(file: File): Promise<{ name: string; mime: string; base64: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new RpcError('FILE_READ_FAILED', '读取本地文件失败。'))
    reader.onload = () => {
      const result = String(reader.result ?? '')
      const comma = result.indexOf(',')
      resolve({ name: file.name, mime: file.type || 'application/octet-stream', base64: comma >= 0 ? result.slice(comma + 1) : result })
    }
    reader.readAsDataURL(file)
  })
}

export const api = {
  bootstrap: () => rpc('app.bootstrap', {}),
  selectTag: (tag: string) => rpc('tags.select', { tag }),
  listSessionMeta: (spaceId: string) => rpc('sessions.meta', { spaceId }),
  tagSession: (spaceId: string, sessionId: string, tags: string[], title?: string) => rpc('sessions.tag', { spaceId, sessionId, tags, title }),
  organizeSession: (spaceId: string, input: { sessionId?: string; text?: string; title?: string; sessionTitle?: string; turn?: number }) => (
    rpc('sessions.organize', { spaceId, ...input })
  ),
  listKnowledge: (spaceId: string) => rpc('knowledge.list', { spaceId }),
  getKnowledge: (spaceId: string, id: string) => rpc('knowledge.get', { spaceId, id }),
  importKnowledge: (spaceId: string, input: { title?: string; tags?: string[]; text?: string; url?: string; fileName?: string; mime?: string; base64?: string }) => rpc('knowledge.import', { spaceId, ...input }),
  updateKnowledge: (spaceId: string, id: string, patch: { title?: string; tags?: string[]; text?: string }) => rpc('knowledge.update', { spaceId, id, patch }),
  getKnowledgeDeleteImpact: (spaceId: string, id: string) => rpc('knowledge.deleteImpact', { spaceId, id }),
  deleteKnowledge: (spaceId: string, id: string) => rpc('knowledge.delete', { spaceId, id }),
  generateKnowledgeQuestions: (spaceId: string, id: string) => rpc('knowledge.generateQuestions', { spaceId, id }),
  generateHandout: (spaceId: string, input: { tag?: string; title?: string } = {}) => rpc('knowledge.generateHandout', { spaceId, ...input }),
  searchKnowledge: (spaceId: string, query: string, tag?: string, limit?: number) => rpc('knowledge.search', { spaceId, query, tag, limit }),
  readUploadParts: (file: File) => uploadParts(file),
  createSpace: (name: string, subjectTags: string[] = [], description = '') => rpc('spaces.create', { name, subjectTags, description }),
  updateSpace: (id: string, patch: LearnRpc['spaces.update']['params']['patch']) => rpc('spaces.update', { id, patch }),
  deleteSpace: (id: string) => rpc('spaces.delete', { id }),
  selectSpace: (id: string) => rpc('spaces.select', { id }),
  ensureWorkspace: (id: string) => rpc('spaces.ensureWorkspace', { id }),
  listQuestions: (spaceId: string, filters: Record<string, unknown> = {}) => rpc('questions.list', { spaceId, filters }),
  getQuestion: (spaceId: string, id: string) => rpc('questions.get', { spaceId, id }),
  createQuestion: (spaceId: string, input: Omit<QuestionInput, 'spaceId'> & { spaceId?: string }) => rpc('questions.create', { spaceId, input }),
  updateQuestion: (spaceId: string, id: string, patch: LearnRpc['questions.update']['params']['patch']) => rpc('questions.update', { spaceId, id, patch }),
  archiveQuestion: (spaceId: string, id: string) => rpc('questions.archive', { spaceId, id }),
  restoreQuestion: (spaceId: string, id: string) => rpc('questions.restore', { spaceId, id }),
  getQuestionDeleteImpact: (spaceId: string, id: string) => rpc('questions.deleteImpact', { spaceId, id }),
  deleteQuestion: (spaceId: string, id: string) => rpc('questions.delete', { spaceId, id }),
  adoptConflictAnswer: (spaceId: string, id: string, candidate: 'first' | 'second') => rpc('questions.adoptConflict', { spaceId, id, candidate }),
  autoConfirmQuestions: (spaceId: string, includeConflicts = true) => rpc('questions.autoConfirm', { spaceId, includeConflicts }),
  getExplanation: (spaceId: string, target: ExplanationTarget) => rpc('explanations.get', { spaceId, target }),
  generateExplanation: (spaceId: string, target: ExplanationTarget, force = false) => (
    rpc('explanations.generate', { spaceId, target, ...(force ? { force: true } : {}) })
  ),
  backfillWrongKnowledge: (spaceId: string, limit?: number) => (
    rpc('questions.backfillWrongKnowledge', { spaceId, ...(limit ? { limit } : {}) })
  ),
  repairImportSource: (spaceId: string, batchId: string) => rpc('imports.repairSource', { spaceId, batchId }),
  listTagUsage: (spaceId: string) => rpc('tags.usage', { spaceId }),
  renameTag: (spaceId: string, from: string, to: string) => rpc('tags.rename', { spaceId, from, to }),
  deleteTag: (spaceId: string, tag: string) => rpc('tags.delete', { spaceId, tag }),
  getWorkspaceStatus: (spaceId: string) => rpc('spaces.workspaceStatus', { spaceId }),
  listWorkspaceOptions: (spaceId: string) => rpc('spaces.workspaceOptions', { spaceId }),
  attachWorkspace: (spaceId: string, workspaceId: string) => rpc('spaces.attachWorkspace', { spaceId, workspaceId }),
  attempt: (spaceId: string, input: AttemptInput) => rpc('questions.attempt', { spaceId, input }),
  createQuiz: (spaceId: string, config: QuizConfig) => rpc('quizzes.create', { spaceId, config }),
  getQuiz: (spaceId: string, id: string) => rpc('quizzes.get', { spaceId, id }),
  listQuizzes: (spaceId: string) => rpc('quizzes.list', { spaceId }),
  saveDraft: (spaceId: string, id: string, answers: Record<string, AttemptAnswer>, meta?: QuizDraftMeta) => (
    rpc('quizzes.saveDraft', { spaceId, id, answers, ...(meta ? { meta } : {}) })
  ),
  submitQuiz: (spaceId: string, id: string, submission: QuizSubmission) => rpc('quizzes.submit', { spaceId, id, submission }),
  analyzeQuiz: (spaceId: string, id: string, force = false) => rpc('quizzes.analyze', { spaceId, id, ...(force ? { force: true } : {}) }),
  regradeQuiz: (spaceId: string, quizId: string, itemId: string, score: number, feedback?: string, errorTags?: string[]) => (
    rpc('quizzes.regrade', { spaceId, quizId, itemId, score, ...(feedback !== undefined ? { feedback } : {}), ...(errorTags ? { errorTags } : {}) })
  ),
  getGraph: (spaceId: string, sessionId?: string) => rpc('graph.get', { spaceId, sessionId }),
  getNode: (spaceId: string, nodeId: string) => rpc('graph.node', { spaceId, nodeId }),
  createNode: (spaceId: string, input: Partial<KnowledgeNodeInput> & { title: string }) => rpc('graph.createNode', { spaceId, input }),
  updateNode: (spaceId: string, nodeId: string, patch: Partial<KnowledgeNodeInput> & { status?: 'pending' | 'confirmed'; pinned?: boolean }) => rpc('graph.updateNode', { spaceId, nodeId, patch }),
  getNodeDeleteImpact: (spaceId: string, nodeId: string) => rpc('graph.deleteNodeImpact', { spaceId, nodeId }),
  deleteNode: (spaceId: string, nodeId: string) => rpc('graph.deleteNode', { spaceId, nodeId }),
  createEdge: (spaceId: string, input: Partial<KnowledgeEdgeInput> & { from: string; to: string }) => rpc('graph.createEdge', { spaceId, input }),
  updateEdge: (spaceId: string, edgeId: string, patch: Partial<KnowledgeEdgeInput> & { status?: 'pending' | 'confirmed' }) => rpc('graph.updateEdge', { spaceId, edgeId, patch }),
  getEdgeDeleteImpact: (spaceId: string, edgeId: string) => rpc('graph.deleteEdgeImpact', { spaceId, edgeId }),
  deleteEdge: (spaceId: string, edgeId: string) => rpc('graph.deleteEdge', { spaceId, edgeId }),
  getToday: (spaceId: string) => rpc('today.get', { spaceId }),
  getReport: (spaceId: string) => rpc('report.get', { spaceId }),
  updateSettings: (patch: Partial<Settings>) => rpc('settings.update', { patch }),
  listImports: (spaceId: string) => rpc('imports.list', { spaceId }),
  listImportsPage: (spaceId: string, options?: { limit?: number; cursor?: string }): Promise<ImportBatchPage> => (
    rpc('imports.listPage', { spaceId, ...(options ?? {}) })
  ),
  previewImport: (spaceId: string, input: { text?: string; url?: string; fileName?: string; mime?: string; base64?: string; sourceMode?: ImportSourceMode; uploadId?: string; uploadChecksum?: string; qualityMode?: 'quality' | 'quick' }) => rpc('imports.preview', { spaceId, ...input }),
  startImport: (spaceId: string, input: { title?: string; tags?: string[]; text?: string; url?: string; fileName?: string; mime?: string; base64?: string; sourceMode?: ImportSourceMode; uploadId?: string; uploadChecksum?: string; qualityMode?: 'quality' | 'quick' }) => rpc('imports.start', { spaceId, ...input }),
  uploadImportChunk: (spaceId: string, input: { uploadId: string; index: number; base64: string; checksum?: string; fileName?: string; mime?: string; size?: number; chunkSize?: number; chunkCount?: number; sourceMode?: ImportSourceMode }) => (
    rpc('imports.uploadChunk', { spaceId, ...input })
  ),
  cancelImportUpload: (spaceId: string, uploadId: string) => rpc('imports.cancelUpload', { spaceId, uploadId }),
  importCapabilities: (spaceId: string): Promise<ImportCapabilities> => rpc('imports.capabilities', { spaceId }),
  getImportJob: (spaceId: string, jobId: string) => rpc('imports.job', { spaceId, jobId }),
  controlImportJob: (spaceId: string, jobId: string, action: 'pause' | 'resume' | 'retry' | 'cancel') => rpc('imports.control', { spaceId, jobId, action }),
  commitImport: (
    spaceId: string,
    batchId: string,
    selected?: { questions?: string[]; nodes?: string[]; edges?: string[] },
    allowPartial = false,
    generateAiSimilar = true,
  ) => rpc('imports.commit', {
    spaceId, batchId, selected,
    ...(allowPartial ? { allowPartial: true } : {}),
    ...(generateAiSimilar ? {} : { generateAiSimilar: false }),
  }),
  enrichImport: (spaceId: string, batchId: string, similarPerQuestion = 1) => (
    rpc('imports.enrich', { spaceId, batchId, similarPerQuestion })
  ),
  retryImportConflicts: (spaceId: string, batchId: string, questionIds?: string[]) => (
    rpc('imports.retryConflicts', { spaceId, batchId, ...(questionIds ? { questionIds } : {}) })
  ),
  undoImport: (spaceId: string, batchId: string) => rpc('imports.undo', { spaceId, batchId }),
  getImportDeleteImpact: (spaceId: string, batchId: string) => rpc('imports.deleteImpact', { spaceId, batchId }),
  deleteImport: (spaceId: string, batchId: string, removeContent = false) => (
    rpc('imports.delete', { spaceId, batchId, ...(removeContent ? { removeContent: true } : {}) })
  ),
  uploadFile: async (spaceId: string, file: File, kind = 'attachment') => {
    const data = await uploadParts(file)
    return rpc('files.upload', { spaceId, ...data, kind })
  },
  aiStatus: () => rpc('ai.status', {}),
  getAiBudget: (): Promise<AiBudgetInfo> => rpc('ai.budget', {}),
  listAiJobs: (spaceId: string) => rpc('ai.jobs', { spaceId }),
  exportBackup: (spaceId: string) => rpc('backup.export', { spaceId }),
}
