import type { Attachment } from './attachments.js'

export type LibraryItemKind = 'note' | 'result' | 'file'
export type LibraryItemStatus = 'available' | 'trashed'

export interface LibrarySource {
  kind: 'manual' | 'result' | 'file'
  label?: string
  sessionId?: string
  messageId?: string
  filename?: string
  mimeType?: string
}

export interface LibraryItemSummary {
  id: string
  kind: LibraryItemKind
  title: string
  category: string | null
  tags: string[]
  status: LibraryItemStatus
  version: number
  source: LibrarySource
  sizeBytes: number
  mimeType?: string
  filename?: string
  excerpt: string | null
  createdAt: string
  updatedAt: string
}

export interface LibraryItemDetail extends Omit<LibraryItemSummary, 'excerpt'> {
  contentText: string | null
}

export interface LibraryItemVersion {
  itemId: string
  version: number
  title: string
  category: string | null
  tags: string[]
  source: LibrarySource
  contentText: string | null
  createdAt: string
}

export interface LibraryReference {
  name: string
  content: string
}

export interface CreateLibraryItemRequest {
  kind: 'note' | 'result'
  title: string
  content: string
  category?: string | null
  tags?: string[]
  source?: Omit<LibrarySource, 'kind'> & { kind?: 'manual' | 'result' }
}

export interface ImportLibraryFileRequest {
  attachment: Attachment
  title?: string
  category?: string | null
  tags?: string[]
}

export interface UpdateLibraryItemRequest {
  baseVersion: number
  title?: string
  content?: string
  category?: string | null
  tags?: string[]
}

export interface LibraryListResult {
  items: LibraryItemSummary[]
  limit: number
  offset: number
  hasMore: boolean
}
