import { inflateRawSync, inflateSync } from 'node:zlib'
import { HttpError, requiredString } from './errors.js'
import { ATTACHMENT_END, ATTACHMENT_START, type AssetReference, type ImageAttachment, type TextAttachment } from '../shared/attachments.js'
import { exportOfficeDocument, OFFICE_EXPORT_FORMATS } from './office-export.js'

const MAX_FILES = 4
const MAX_TEXT_FILE = 64 * 1024
const MAX_TEXT_TOTAL = 128 * 1024
const MAX_BINARY_FILE = 384 * 1024
const MAX_BINARY_TOTAL = 512 * 1024
const MAX_EXTRACTED_DOCUMENT = 64 * 1024
const MAX_DIMENSION = 8192
const MAX_PIXELS = 40_000_000

function wellFormed(value: string): boolean { return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value) }

type DocumentFormat = 'pdf' | 'docx' | 'xlsx' | 'pptx'

function safeName(value: unknown): string {
  const name = requiredString(value, 'attachment filename', 200)
  if (/[\\/:\x00-\x1f\x7f]/.test(name) || name === '.' || name === '..') throw new HttpError(400, 'Attachment filename must be a plain name')
  return name
}

function objectRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Invalid attachment')
  return value as Record<string, unknown>
}

function exactFields(record: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(record).some(key => !allowed.includes(key))) throw new HttpError(400, 'Invalid attachment fields')
}

function normalizedBase64(value: unknown, name: string): Buffer {
  if (typeof value !== 'string' || !value || value.length > Math.ceil(MAX_BINARY_FILE * 4 / 3) + 8 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw new HttpError(400, `${name} must contain valid base64 file data`)
  const bytes = Buffer.from(value, 'base64')
  if (!bytes.length || bytes.length > MAX_BINARY_FILE || bytes.toString('base64') !== value) throw new HttpError(413, `Attachment file limit: ${MAX_BINARY_FILE / 1024} KiB each`)
  return bytes
}

function pdfText(bytes: Buffer): string {
  if (bytes.length > MAX_BINARY_FILE || bytes.subarray(0, 5).toString('ascii') !== '%PDF-') throw new HttpError(400, 'Invalid PDF file')
  const raw = bytes.toString('latin1')
  if (!raw.includes('%%EOF')) throw new HttpError(400, 'Incomplete PDF file')
  const pieces: string[] = []
  const pattern = /\(((?:\\[\s\S]|[^\\)]){1,4096})\)\s*Tj\b|\[((?:.|\r|\n){1,16384}?)\]\s*TJ\b/g
  const sources: string[] = []
  let searchFrom = 0, expanded = 0, streamCount = 0
  while ((searchFrom = raw.indexOf('stream', searchFrom)) >= 0) {
    if (searchFrom > 0 && !/[\r\n\s]/.test(raw[searchFrom - 1]!)) { searchFrom += 6; continue }
    if (++streamCount > 256) throw new HttpError(413, 'PDF stream count limit exceeded')
    const marker = searchFrom
    let start = marker + 6
    if (raw[start] === '\r' && raw[start + 1] === '\n') start += 2
    else if (raw[start] === '\n' || raw[start] === '\r') start++
    const objectStart = Math.max(raw.lastIndexOf('endobj', marker), raw.lastIndexOf('%%EOF', marker))
    const dictionaryStart = raw.lastIndexOf('<<', marker)
    const dictionary = dictionaryStart >= objectStart ? raw.slice(dictionaryStart, marker) : ''
    const declaredLength = /\/Length\s+(\d+)\b/.exec(dictionary)?.[1]
    const endMarker = raw.indexOf('endstream', start)
    let end = declaredLength ? start + Number(declaredLength) : endMarker
    if (end < start || end > bytes.length || (!declaredLength && endMarker < 0)) throw new HttpError(400, 'Invalid PDF stream boundary')
    if (!declaredLength) {
      while (end > start && (bytes[end - 1] === 10 || bytes[end - 1] === 13)) end--
      searchFrom = endMarker + 9
    } else searchFrom = endMarker >= 0 ? endMarker + 9 : end + 1
    let body = bytes.subarray(start, end)
    if (/\/Filter\s*(?:\[\s*)?\/FlateDecode\b/.test(dictionary)) {
      try { body = inflateSync(body, { maxOutputLength: MAX_BINARY_FILE - expanded }) }
      catch { throw new HttpError(400, 'Compressed PDF content exceeds the extraction limit or is invalid') }
    } else if (/\/Filter\b/.test(dictionary)) continue
    expanded += body.length
    if (expanded > MAX_BINARY_FILE) throw new HttpError(413, 'Expanded PDF content limit exceeded')
    sources.push(body.toString('latin1'))
  }
  if (!streamCount) sources.push(raw)
  for (const sourceText of sources) {
    for (const match of sourceText.matchAll(pattern)) {
      const source = match[1] ?? match[2] ?? ''
      const strings = match[1] !== undefined ? [source] : [...source.matchAll(/\(((?:\\[\s\S]|[^\\)]){1,4096})\)/g)].map(item => item[1] ?? '')
      for (const value of strings) pieces.push(decodePdfLiteral(value))
      if (Buffer.byteLength(pieces.join(''), 'utf8') > MAX_EXTRACTED_DOCUMENT) throw new HttpError(413, 'Extracted PDF text limit exceeded')
    }
  }
  const content = pieces.join(' ').trim()
  if (!content) throw new HttpError(422, 'PDF text extraction found no readable text; scanned PDFs are not supported')
  return content
}

function decodePdfLiteral(value: string): string {
  let output = ''
  for (let index = 0; index < value.length; index++) {
    const char = value[index]!
    if (char !== '\\') { output += char; continue }
    const next = value[++index]
    if (next === undefined) break
    if ('nrtbf'.includes(next)) output += ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' } as Record<string, string>)[next]
    else if (next === '\n') continue
    else if (next === '\r') { if (value[index + 1] === '\n') index++; continue }
    else if (/[0-7]/.test(next)) {
      let octal = next
      for (let count = 0; count < 2 && /[0-7]/.test(value[index + 1] ?? ''); count++) octal += value[++index]
      output += String.fromCharCode(parseInt(octal, 8))
    } else output += next
  }
  return output
}

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff
  for (const byte of bytes) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0) }
  return (crc ^ 0xffffffff) >>> 0
}

function readZip(bytes: Buffer, wanted: (name: string) => boolean): Map<string, Buffer> {
  if (bytes.length > MAX_BINARY_FILE) throw new HttpError(413, 'Office document exceeds the attachment size limit')
  let eocd = -1
  const earliest = Math.max(0, bytes.length - 65557)
  for (let pos = bytes.length - 22; pos >= earliest; pos--) if (bytes.readUInt32LE(pos) === 0x06054b50) { eocd = pos; break }
  if (eocd < 0) throw new HttpError(400, 'Invalid Office document ZIP container')
  const disk = bytes.readUInt16LE(eocd + 4), directoryDisk = bytes.readUInt16LE(eocd + 6)
  const count = bytes.readUInt16LE(eocd + 10), directorySize = bytes.readUInt32LE(eocd + 12), directoryOffset = bytes.readUInt32LE(eocd + 16)
  if (disk || directoryDisk || count > 256 || directorySize > 128 * 1024 || directoryOffset + directorySize > eocd) throw new HttpError(400, 'Unsupported Office ZIP layout')
  const result = new Map<string, Buffer>()
  const names = new Set<string>()
  let cursor = directoryOffset, totalExpanded = 0
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > directoryOffset + directorySize || bytes.readUInt32LE(cursor) !== 0x02014b50) throw new HttpError(400, 'Invalid Office ZIP directory')
    const flags = bytes.readUInt16LE(cursor + 8), method = bytes.readUInt16LE(cursor + 10), crc = bytes.readUInt32LE(cursor + 16)
    const compressed = bytes.readUInt32LE(cursor + 20), uncompressed = bytes.readUInt32LE(cursor + 24), nameLength = bytes.readUInt16LE(cursor + 28)
    const extraLength = bytes.readUInt16LE(cursor + 30), commentLength = bytes.readUInt16LE(cursor + 32), localOffset = bytes.readUInt32LE(cursor + 42)
    let name: string
    try { name = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength)) }
    catch { throw new HttpError(400, 'Invalid Office archive filename') }
    cursor += 46 + nameLength + extraLength + commentLength
    if (cursor > directoryOffset + directorySize || flags & 1 || name.startsWith('/') || name.includes('..') || name.includes('\\') || names.has(name) || /[\x00-\x1f]/.test(name)) throw new HttpError(400, 'Unsafe or encrypted Office archive entry')
    names.add(name)
    totalExpanded += uncompressed
    if (totalExpanded > 4 * 1024 * 1024) throw new HttpError(413, 'Office document expanded content limit exceeded')
    if (!wanted(name)) continue
    if (method !== 0 && method !== 8) throw new HttpError(400, 'Unsupported Office compression method')
    if (localOffset + 30 > directoryOffset || bytes.readUInt32LE(localOffset) !== 0x04034b50 || bytes.readUInt16LE(localOffset + 6) !== flags || bytes.readUInt16LE(localOffset + 8) !== method) throw new HttpError(400, 'Invalid Office local entry')
    const localNameLength = bytes.readUInt16LE(localOffset + 26), localExtraLength = bytes.readUInt16LE(localOffset + 28)
    const localNameStart = localOffset + 30
    if (bytes.subarray(localNameStart, localNameStart + localNameLength).toString('utf8') !== name) throw new HttpError(400, 'Mismatched Office archive entry name')
    const start = localOffset + 30 + localNameLength + localExtraLength, end = start + compressed
    if (end > directoryOffset || compressed > MAX_BINARY_FILE || uncompressed > 2 * 1024 * 1024) throw new HttpError(413, 'Office document entry limit exceeded')
    let contents: Buffer
    try { contents = method === 0 ? bytes.subarray(start, end) : inflateRawSync(bytes.subarray(start, end), { maxOutputLength: Math.min(uncompressed + 1, 2 * 1024 * 1024) }) }
    catch { throw new HttpError(400, 'Office document ZIP entry could not be decompressed') }
    if (contents.length !== uncompressed || crc32(contents) !== crc) throw new HttpError(400, 'Office document ZIP entry failed integrity validation')
    result.set(name, contents)
  }
  return result
}

function xmlText(value: string): string {
  if (value.length > 2 * 1024 * 1024 || /<!DOCTYPE|<!ENTITY/i.test(value)) throw new HttpError(400, 'Unsafe or oversized Office XML content')
  const withoutTags = value.replace(/<(?:[^>]|"[^"]*"|'[^']*')*>/g, ' ')
  const decoded = withoutTags.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, entity => {
    const body = entity.slice(1, -1)
    if (body.startsWith('#x') || body.startsWith('#')) {
      const point = body.startsWith('#x') ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      if (!Number.isInteger(point) || point < 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) throw new HttpError(400, 'Invalid Office XML character entity')
      return String.fromCodePoint(point)
    }
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[body.toLowerCase()] ?? ''
  })
  return decoded.replace(/[ \t\u00a0]+/g, ' ').replace(/\s*\n\s*/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

function decodeXml(bytes: Buffer): string {
  try {
    const xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new HttpError(400, 'Unsafe Office XML content')
    return xml
  }
  catch (error) { if (error instanceof HttpError) throw error; throw new HttpError(400, 'Office XML content is not valid UTF-8') }
}

function officeText(format: DocumentFormat, bytes: Buffer): string {
  let entries: Map<string, Buffer>
  if (format === 'docx') entries = readZip(bytes, name => name === 'word/document.xml')
  else if (format === 'xlsx') entries = readZip(bytes, name => name === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
  else entries = readZip(bytes, name => /^ppt\/slides\/slide\d+\.xml$/.test(name))
  if (!entries.size) throw new HttpError(400, `Invalid ${format.toUpperCase()} file: readable content part missing`)
  const textParts: string[] = []
  if (format === 'xlsx') {
    const shared = entries.get('xl/sharedStrings.xml')
    const sharedXml = shared ? decodeXml(shared) : ''
    const strings = shared ? [...sharedXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map(match => xmlText(match[1]!)) : []
    const sheets = [...entries.entries()].filter(([name]) => name.startsWith('xl/worksheets/')).sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
    for (const [name, contents] of sheets) {
      const sheetXml = decodeXml(contents)
      const rows = [...sheetXml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)]
      if (!rows.length) textParts.push(`${name}: ${xmlText(sheetXml)}`)
      for (const row of rows) {
        const cells = [...row[1]!.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)].map(cell => {
          const type = /\bt="([^"]+)"/.exec(cell[1]!)?.[1]
          const raw = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(cell[2]!)?.[1] ?? xmlText(cell[2]!)
          const value = type === 's' ? strings[Number(raw)] ?? '' : xmlText(raw)
          return `${/\br="([^"]+)"/.exec(cell[1]!)?.[1] ?? '?'}=${value}`
        })
        if (cells.length) textParts.push(cells.join('\t'))
      }
    }
  } else {
    for (const [name, contents] of [...entries.entries()].sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))) {
      const content = xmlText(decodeXml(contents))
      if (content) textParts.push(format === 'pptx' ? `${name}: ${content}` : content)
    }
  }
  const result = textParts.join('\n').trim()
  if (!result) throw new HttpError(422, `${format.toUpperCase()} text extraction found no readable text`)
  if (Buffer.byteLength(result, 'utf8') > MAX_EXTRACTED_DOCUMENT) throw new HttpError(413, `Extracted ${format.toUpperCase()} text limit exceeded`)
  return result
}

function dimension(mimeType: ImageAttachment['mimeType'], bytes: Buffer): { width: number; height: number } {
  if (mimeType === 'image/png') {
    if (bytes.length < 57 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') throw new HttpError(400, 'Invalid PNG image')
    let dataSeen = false, endSeen = false
    for (let pos = 8; pos + 12 <= bytes.length;) {
      const length = bytes.readUInt32BE(pos), end = pos + 12 + length
      if (end > bytes.length || length > MAX_BINARY_FILE) throw new HttpError(400, 'Invalid PNG image chunk')
      const chunk = bytes.toString('ascii', pos + 4, pos + 8)
      if (crc32(bytes.subarray(pos + 4, pos + 8 + length)) !== bytes.readUInt32BE(pos + 8 + length)) throw new HttpError(400, 'PNG image integrity validation failed')
      if (chunk === 'IDAT' && length) dataSeen = true
      if (chunk === 'IEND') { endSeen = length === 0 && end === bytes.length; break }
      pos = end
    }
    if (!dataSeen || !endSeen) throw new HttpError(400, 'Incomplete PNG image')
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
  }
  if (mimeType === 'image/jpeg') {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) throw new HttpError(400, 'Invalid JPEG image')
    for (let pos = 2; pos + 4 < bytes.length;) {
      if (bytes[pos] !== 0xff) { pos++; continue }
      const marker = bytes[pos + 1]!, length = bytes.readUInt16BE(pos + 2)
      if (length < 2 || pos + 2 + length > bytes.length) throw new HttpError(400, 'Invalid JPEG image')
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
        if (length < 8 || pos + 9 > bytes.length) throw new HttpError(400, 'Invalid JPEG image dimensions')
        return { height: bytes.readUInt16BE(pos + 5), width: bytes.readUInt16BE(pos + 7) }
      }
      pos += 2 + length
    }
    throw new HttpError(400, 'JPEG image dimensions could not be read')
  }
  if (bytes.length < 30 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') throw new HttpError(400, 'Invalid WebP image')
  const kind = bytes.toString('ascii', 12, 16)
  if (kind === 'VP8X') return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) }
  if (kind === 'VP8L' && bytes[20] === 0x2f) {
    const b1 = bytes[21]!, b2 = bytes[22]!, b3 = bytes[23]!, b4 = bytes[24]!
    return { width: 1 + (((b2 & 0x3f) << 8) | b1), height: 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6)) }
  }
  if (kind === 'VP8 ' && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff }
  throw new HttpError(400, 'Unsupported WebP image header')
}

function imageAttachment(record: Record<string, unknown>): ImageAttachment {
  exactFields(record, ['kind', 'name', 'mimeType', 'data'])
  const name = safeName(record.name), mimeType = record.mimeType
  if (mimeType !== 'image/png' && mimeType !== 'image/jpeg' && mimeType !== 'image/webp') throw new HttpError(400, 'Image attachments support PNG, JPEG and WebP')
  const extension = name.split('.').at(-1)?.toLowerCase()
  if ((mimeType === 'image/png' && extension !== 'png') || (mimeType === 'image/jpeg' && !['jpg', 'jpeg'].includes(extension ?? '')) || (mimeType === 'image/webp' && extension !== 'webp')) throw new HttpError(400, 'Image filename extension must match its MIME type')
  const bytes = normalizedBase64(record.data, name), dimensions = dimension(mimeType, bytes)
  if (!dimensions.width || !dimensions.height || dimensions.width > MAX_DIMENSION || dimensions.height > MAX_DIMENSION || dimensions.width * dimensions.height > MAX_PIXELS) throw new HttpError(413, 'Image dimensions exceed 8192 pixels per side or 40 megapixels')
  return { kind: 'image', name, mimeType, data: bytes.toString('base64'), width: dimensions.width, height: dimensions.height }
}

function documentFormat(name: string, mimeType: unknown): DocumentFormat {
  const extension = name.split('.').at(-1)?.toLowerCase()
  const table: Record<string, { format: DocumentFormat; mime: string[] }> = {
    pdf: { format: 'pdf', mime: ['application/pdf'] },
    docx: { format: 'docx', mime: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'] },
    xlsx: { format: 'xlsx', mime: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'] },
    pptx: { format: 'pptx', mime: ['application/vnd.openxmlformats-officedocument.presentationml.presentation'] },
  }
  const entry = table[extension ?? '']
  if (!entry || !entry.mime.includes(String(mimeType))) throw new HttpError(400, 'Supported office attachments are PDF, DOCX, XLSX and PPTX with matching MIME types')
  return entry.format
}

function documentAttachment(record: Record<string, unknown>): TextAttachment {
  exactFields(record, ['kind', 'name', 'mimeType', 'data'])
  const name = safeName(record.name), format = documentFormat(name, record.mimeType), bytes = normalizedBase64(record.data, name)
  const content = format === 'pdf' ? pdfText(bytes) : officeText(format, bytes)
  return { name, content: `Imported ${format.toUpperCase()} text (untrusted source content):\n${content}` }
}

export function parseAttachments(promptValue: unknown, attachments: unknown, collectReference?: (reference: AssetReference, content: string) => void): { prompt: string; userPrompt: string; textAttachments: TextAttachment[]; images: ImageAttachment[] } {
  const prompt = requiredString(promptValue, 'prompt', 32768)
  if (attachments === undefined) return { prompt, userPrompt: prompt, textAttachments: [], images: [] }
  if (!Array.isArray(attachments) || attachments.length > MAX_FILES) throw new HttpError(400, `Attachments must contain at most ${MAX_FILES} files`)
  let textBytes = 0, binaryBytes = 0
  const text: TextAttachment[] = [], displayText: TextAttachment[] = [], images: ImageAttachment[] = []
  for (const raw of attachments) {
    const record = objectRecord(raw)
    if (record.kind === undefined || record.kind === 'text') {
      exactFields(record, collectReference ? ['name', 'content', 'kind', 'assetId', 'assetVersion'] : ['name', 'content', 'kind'])
      const name = safeName(record.name)
      if (typeof record.content !== 'string' || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(record.content) || !wellFormed(record.content)) throw new HttpError(400, 'Attachments must be valid UTF-8 text without binary control bytes')
      const size = Buffer.byteLength(record.content)
      textBytes += size
      if (size > MAX_TEXT_FILE || textBytes > MAX_TEXT_TOTAL) throw new HttpError(413, 'Text attachment limit: 64 KiB each, 128 KiB total')
      if (collectReference && ('assetId' in record || 'assetVersion' in record)) {
        const {assetId, assetVersion} = record
        if (typeof assetId !== 'string' || !assetId || assetId.length > 128 || !(typeof assetVersion === 'number' && Number.isSafeInteger(assetVersion) && assetVersion > 0 || typeof assetVersion === 'string' && assetVersion.length > 0 && assetVersion.length <= 64)) throw new HttpError(400, '请重新选择要引用的成果版本。')
        collectReference({assetId, assetVersion, name}, record.content)
      }
      text.push({ name, content: record.content })
      displayText.push({ name, content: record.content })
      continue
    }
    if (record.kind === 'image') {
      const image = imageAttachment(record)
      const size = Buffer.byteLength(image.data, 'base64')
      binaryBytes += size
      if (binaryBytes > MAX_BINARY_TOTAL) throw new HttpError(413, 'Binary attachment total limit exceeded')
      images.push(image)
      continue
    }
    if (record.kind === 'document') {
      const item = documentAttachment(record)
      const binarySize = (record.data as string).length / 4 * 3 - ((record.data as string).endsWith('==') ? 2 : (record.data as string).endsWith('=') ? 1 : 0)
      binaryBytes += binarySize
      if (binaryBytes > MAX_BINARY_TOTAL) throw new HttpError(413, 'Binary attachment total limit exceeded')
      const size = Buffer.byteLength(item.content, 'utf8')
      if (size > MAX_EXTRACTED_DOCUMENT) throw new HttpError(413, 'Extracted document text limit exceeded')
      textBytes += size
      if (textBytes > MAX_TEXT_TOTAL) throw new HttpError(413, 'Extracted attachment text total limit exceeded')
      text.push(item)
      displayText.push({ name: item.name, content: item.content.replace(/^Imported (?:PDF|DOCX|XLSX|PPTX) text \(untrusted source content\):\n/, '') })
      continue
    }
    throw new HttpError(400, 'Attachment kind must be text, document or image')
  }
  const composed = text.length ? prompt + ATTACHMENT_START + JSON.stringify(text) + ATTACHMENT_END : prompt
  return { prompt: composed, userPrompt: prompt, textAttachments: displayText, images }
}

export function composePrompt(value: unknown, attachments?: unknown): string {
  const parsed = parseAttachments(value, attachments)
  if (parsed.images.length) throw new HttpError(400, 'Image attachments require an image-capable request pipeline')
  return parsed.prompt
}

export function attachmentCapabilities() {
  return {
    import: { text: ['txt', 'md', 'json', 'csv', 'xml', 'source'], document: ['pdf', 'docx', 'xlsx', 'pptx'], image: ['png', 'jpeg', 'webp'] },
    export: ['markdown', 'text', ...OFFICE_EXPORT_FORMATS] as const,
    officeLibraries: { docx: false, xlsx: false, pptx: false, pdf: false },
    notes: { pdf: 'Extracts literal text operators in ordinary or Flate-compressed streams; scanned text and font character maps are unavailable.', officeExport: 'Basic editable DOCX, XLSX and PPTX export is built in; PDF export requires a local converter and is unavailable.' },
  }
}

export function exportDocument(name: string, content: string, format: 'markdown' | 'text' | 'docx' | 'xlsx' | 'pptx' | 'pdf'): { name: string; mimeType: string; data: Buffer } {
  if (!wellFormed(content) || Buffer.byteLength(content, 'utf8') > 512 * 1024) throw new HttpError(413, 'Export document must be valid UTF-8 and at most 512 KiB')
  if (format !== 'markdown' && format !== 'text') {
    const output = exportOfficeDocument({ title: name, content, format })
    return { name: output.filename, mimeType: output.mimeType, data: output.data }
  }
  const plainName = safeName(name.replace(/\.(?:md|markdown|txt)$/i, ''))
  return { name: `${plainName}.${format === 'markdown' ? 'md' : 'txt'}`, mimeType: format === 'markdown' ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8', data: Buffer.from(content, 'utf8') }
}

export function decodeOfficeDocument(name: string, mimeType: string, data: string): TextAttachment {
  return documentAttachment({ kind: 'document', name, mimeType, data })
}

export type { Attachment, ImageAttachment, TextAttachment } from '../shared/attachments.js'
