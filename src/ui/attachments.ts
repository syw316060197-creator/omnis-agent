import type { Attachment, DocumentAttachment, ImageAttachment, TextAttachment } from '../shared/attachments'
import type { Turn } from '../shared/types'

export const ATTACHMENT_LIMITS = {
  maxFiles: 4,
  textFileBytes: 64 * 1024,
  textTotalBytes: 128 * 1024,
  binaryFileBytes: 384 * 1024,
  binaryTotalBytes: 512 * 1024,
} as const

export const ATTACHMENT_ACCEPT = [
  'text/*', '.md', '.txt', '.json', '.ts', '.tsx', '.js', '.jsx', '.py', '.vue', '.css', '.html', '.xml', '.yaml', '.yml', '.toml', '.csv', '.sql', '.sh', '.ps1', '.log',
  'application/pdf', '.pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation', '.pptx',
  'image/png', 'image/jpeg', 'image/webp', '.png', '.jpg', '.jpeg', '.webp',
].join(',')

/** Only server-confirmed file metadata is eligible for folding. */
export function requestSummary(turn: Pick<Turn, 'prompt' | 'userPrompt' | 'textAttachments' | 'images'>): string {
  const names = [...(turn.textAttachments ?? []), ...(turn.images ?? [])].map(file => file.name)
  const text = turn.userPrompt ?? turn.prompt
  return names.length ? text + '\n附件：' + names.join('、') : text
}

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const documents: Record<string, DocumentAttachment['mimeType']> = {
  'application/pdf': 'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}
const images: Record<string, ImageAttachment['mimeType']> = { 'image/png': 'image/png', 'image/jpeg': 'image/jpeg', 'image/webp': 'image/webp' }
const textMime = /^(?:text\/[a-z0-9.+-]+|application\/(?:json|ld\+json|xml|javascript|x-javascript|x-yaml|yaml|toml|sql|x-sh|x-shellscript|csv))$/i
const textExtensions = new Set(['.md', '.txt', '.json', '.ts', '.tsx', '.js', '.jsx', '.py', '.vue', '.css', '.html', '.htm', '.xml', '.yaml', '.yml', '.toml', '.csv', '.sql', '.sh', '.ps1', '.log'])
const mimeByExtension: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.docx': documents['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  '.xlsx': documents['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  '.pptx': documents['application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
}

function byteLength(item: Attachment): number {
  if ('content' in item) return encoder.encode(item.content).length
  const base64 = item.data.replace(/\s/g, '')
  return Math.floor(base64.length * 3 / 4) - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0)
}

export function attachmentBytes(items: Attachment[]): number {
  return items.reduce((sum, item) => sum + byteLength(item), 0)
}

function binaryBytes(items: Attachment[]): number {
  return items.reduce((sum, item) => sum + (item.kind === 'image' || item.kind === 'document' ? byteLength(item) : 0), 0)
}

function validName(name: string): boolean {
  return !!name.trim() && name.length <= 200 && !/[\\/:\u0000-\u001f\u007f]/u.test(name) && !['.', '..'].includes(name.trim())
}

function base64(bytes: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(binary)
}

function classify(file: Pick<File, 'name' | 'type'>): { kind: 'text' } | { kind: 'document'; mimeType: DocumentAttachment['mimeType'] } | { kind: 'image'; mimeType: ImageAttachment['mimeType'] } {
  const mime = file.type.toLocaleLowerCase().split(';')[0]!.trim()
  const extension = file.name.toLocaleLowerCase().match(/\.[^.]+$/)?.[0] ?? ''
  const byExtension = mimeByExtension[extension]
  if ((byExtension && mime && mime !== 'application/octet-stream' && mime !== byExtension) || ((images[mime] || documents[mime]) && mime !== byExtension)) throw new Error(`${file.name} 的扩展名与文件类型不匹配。`)
  if (byExtension && images[byExtension]) return { kind: 'image', mimeType: images[byExtension]! }
  if (byExtension && documents[byExtension]) return { kind: 'document', mimeType: documents[byExtension]! }
  if (textMime.test(mime) || ((!mime || mime === 'application/octet-stream') && textExtensions.has(extension))) return { kind: 'text' }
  throw new Error(`${file.name} 不是支持的文本、图片、PDF 或 Office 文件。`)
}

/** Read new browser files, while checking their size against the current composer attachments. */
export interface AttachmentFile { name: string; type: string; size: number; arrayBuffer(): Promise<ArrayBuffer> }

export function assertAttachmentLimits(items: Attachment[]) {
  if (items.length > ATTACHMENT_LIMITS.maxFiles) throw new Error('每条消息最多附加 4 份文件。')
  const textBytes = items.filter((item): item is TextAttachment => !item.kind || item.kind === 'text').reduce((sum, item) => sum + byteLength(item), 0)
  if (textBytes > ATTACHMENT_LIMITS.textTotalBytes) throw new Error('文本附件合计超过 128 KiB，请减少附件内容。')
  if (binaryBytes(items) > ATTACHMENT_LIMITS.binaryTotalBytes) throw new Error('图片和 Office 附件合计超过 512 KiB，请减少附件内容。')
}

/** Returns only new files. The caller merges them with attachments still retained after reading. */
export async function readAttachments(files: AttachmentFile[], existing: Attachment[] = []): Promise<Attachment[]> {
  if (existing.length + files.length > ATTACHMENT_LIMITS.maxFiles) throw new Error(`每条消息最多附加 ${ATTACHMENT_LIMITS.maxFiles} 份文件，请移除部分文件后再试。`)
  const result: Attachment[] = []

  for (const file of files) {
    if (!validName(file.name)) throw new Error('文件名无效，请使用 200 字以内、不含路径分隔符和控制字符的名称。')
    if (!Number.isSafeInteger(file.size) || file.size < 0) throw new Error(`${file.name} 文件大小无效。`)
    const type = classify(file)
    if (type.kind === 'text') {
      if (file.size > ATTACHMENT_LIMITS.textFileBytes) throw new Error(`${file.name} 超过 64 KiB，请拆分或摘录后再试。`)
      let content: string
      try {
        const buffer = await file.arrayBuffer()
        if (buffer.byteLength !== file.size) throw new Error('incomplete')
        content = decoder.decode(buffer)
      }
      catch { throw new Error(`${file.name} 不是有效 UTF-8 文本，请先转换编码。`) }
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(content)) throw new Error(`${file.name} 含有二进制控制字符；请先转换为普通文本。`)
      const bytes = encoder.encode(content).length
      if (bytes > ATTACHMENT_LIMITS.textFileBytes) throw new Error(`${file.name} 超过 64 KiB，请拆分后再试。`)
      result.push({ kind: 'text', name: file.name, content })
      continue
    }

    if (file.size > ATTACHMENT_LIMITS.binaryFileBytes) throw new Error(`${file.name} 超过 384 KiB，请压缩或选用较小文件。`)
    const buffer = await file.arrayBuffer()
    const bytes = new Uint8Array(buffer)
    if (!bytes.byteLength || bytes.byteLength !== file.size || bytes.byteLength > ATTACHMENT_LIMITS.binaryFileBytes) throw new Error(`${file.name} 无法完整读取。`)
    const data = base64(bytes)
    result.push(type.kind === 'image'
      ? { kind: 'image', name: file.name, mimeType: type.mimeType, data }
      : { kind: 'document', name: file.name, mimeType: type.mimeType, data })
  }

  assertAttachmentLimits([...existing, ...result])
  return result
}
