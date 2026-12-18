import type { Asset, Message } from './types.js'

/** Workspace-wide identity for an editable Markdown document. */
export interface WorkspaceDocument {
  id: string
  workspaceId: string
  title: string
  currentVersion: number
  currentAssetId: string
  createdAt: string
  updatedAt: string
}

export interface DocumentVersion extends Asset {
  documentId: string
  version: number
  sourceMessageId?: string
  previousVersionId?: string
}

export interface DocumentSnapshot {
  document: WorkspaceDocument
  asset: DocumentVersion
  content: string
  provenance?: { sessionId: string; sessionTitle: string; sessionArchived: boolean; workspaceId: string; workspaceName: string; messageId?: string }
}

export interface DocumentSaveRequest {
  sessionId: string
  sourceMessageId?: string
  requestId: string
  title: string
  content: string
}

export interface NewDocumentRequest extends DocumentSaveRequest {
  workspaceId: string
}

/** The service resolves the actual immutable message; clients never supply its text. */
export interface PreserveMessageRequest { messageId: string; requestId?: string }

export interface DocumentVersionRequest extends DocumentSaveRequest {
  baseVersion: number
}

export interface DocumentSource {
  message: Message
  sessionId: string
}
