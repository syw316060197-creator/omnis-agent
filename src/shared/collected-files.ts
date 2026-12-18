import type { Asset } from './types.js'

/** The vault copy stays fixed even if the original project file changes. */
export interface CollectedFileAsset extends Asset {
  outputFile: { turnId: string; relativePath: string; extension: string; sha256: string }
}

export interface HashedDocumentAsset extends Asset { contentSha256: string }
