import { deflateRawSync } from 'node:zlib'
import { HttpError } from './errors.js'

export const OFFICE_EXPORT_FORMATS = ['docx', 'xlsx', 'pptx'] as const
export type OfficeExportFormat = typeof OFFICE_EXPORT_FORMATS[number]
export interface OfficeExport { filename: string; mimeType: string; data: Buffer }

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const DRAWING = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const PRESENTATION = 'http://schemas.openxmlformats.org/presentationml/2006/main'
const MIME: Record<OfficeExportFormat, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

function validate(value: unknown, label: string, maxBytes: number): string {
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, `${label} must be non-empty text`)
  if (Buffer.byteLength(value, 'utf8') > maxBytes) throw new HttpError(413, `${label} byte limit exceeded`)
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/.test(value) || Buffer.from(value, 'utf8').toString('utf8') !== value) throw new HttpError(400, `${label} contains invalid XML characters`)
  return value
}

function xml(value: string): string { return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;') }
function cleanText(value: string): string {
  return value.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1').replace(/(?<!\w)\*(.+?)\*(?!\w)/g, '$1').replace(/(?<!\w)_(.+?)_(?!\w)/g, '$1').replace(/~~(.+?)~~/g, '$1').replace(/`(.+?)`/g, '$1').replace(/^\s*[-*+]\s+/g, '• ').replace(/^\s*\d+\.\s+/g, '• ')
}

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff
  for (const byte of bytes) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0) }
  return (crc ^ 0xffffffff) >>> 0
}

/** Small in-memory ZIP writer. Only fixed package entry names are accepted here. */
function zipPackage(entries: Record<string, string>): Buffer {
  const localParts: Buffer[] = [], directoryParts: Buffer[] = []
  let offset = 0
  for (const [name, value] of Object.entries(entries)) {
    const filename = Buffer.from(name), data = Buffer.from(value, 'utf8'), compressed = deflateRawSync(data), checksum = crc32(data)
    const local = Buffer.alloc(30), directory = Buffer.alloc(46)
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8)
    local.writeUInt16LE(33, 12); local.writeUInt32LE(checksum, 14); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(filename.length, 26)
    directory.writeUInt32LE(0x02014b50); directory.writeUInt16LE(20, 4); directory.writeUInt16LE(20, 6); directory.writeUInt16LE(0x0800, 8); directory.writeUInt16LE(8, 10)
    directory.writeUInt16LE(33, 14); directory.writeUInt32LE(checksum, 16); directory.writeUInt32LE(compressed.length, 20); directory.writeUInt32LE(data.length, 24); directory.writeUInt16LE(filename.length, 28); directory.writeUInt32LE(offset, 42)
    localParts.push(local, filename, compressed); directoryParts.push(directory, filename)
    offset += local.length + filename.length + compressed.length
  }
  const directory = Buffer.concat(directoryParts), end = Buffer.alloc(22), count = Object.keys(entries).length
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16)
  const result = Buffer.concat([...localParts, directory, end])
  if (result.length > 8 * 1024 * 1024) throw new HttpError(413, 'Generated Office file exceeds 8 MiB')
  return result
}

function relationships(items: { id: string; type: string; target: string }[]): string {
  return `${XML}<Relationships xmlns="${RELS}">${items.map(item => `<Relationship Id="${item.id}" Type="${OFFICE}/${item.type}" Target="${item.target}"/>`).join('')}</Relationships>`
}

function contentTypes(overrides: Record<string, string>): string {
  return `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${Object.entries(overrides).map(([path, type]) => `<Override PartName="/${path}" ContentType="${type}"/>`).join('')}</Types>`
}

interface Paragraph { text: string; heading: number }
function paragraphs(content: string): Paragraph[] {
  const result: Paragraph[] = []
  let code = false
  for (const line of content.replace(/\r\n?/g, '\n').split('\n')) {
    if (/^\s*```/.test(line)) { code = !code; continue }
    const heading = !code ? /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line) : null
    result.push({ text: heading ? heading[2]! : line, heading: heading?.[1]?.length ?? 0 })
  }
  return result
}

function wordRuns(value: string): string {
  const parts = value.split(/(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g)
  return parts.filter(Boolean).map(part => {
    const bold = part.startsWith('**') && part.endsWith('**'), italic = !bold && part.startsWith('*') && part.endsWith('*'), code = part.startsWith('`') && part.endsWith('`')
    const text = bold ? part.slice(2, -2) : italic || code ? part.slice(1, -1) : part
    const properties = `${bold ? '<w:b/>' : ''}${italic ? '<w:i/>' : ''}${code ? '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>' : ''}`
    return `<w:r>${properties ? `<w:rPr>${properties}</w:rPr>` : ''}<w:t xml:space="preserve">${xml(text)}</w:t></w:r>`
  }).join('') || '<w:r><w:t/></w:r>'
}

function docx(content: string): Buffer {
  const body = paragraphs(content).map(paragraph => `<w:p>${paragraph.heading ? `<w:pPr><w:pStyle w:val="Heading${Math.min(paragraph.heading, 3)}"/></w:pPr>` : ''}${wordRuns(paragraph.text)}</w:p>`).join('')
  const styles = `${XML}<w:styles xmlns:w="${WORD}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Microsoft YaHei"/><w:sz w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="140" w:line="300" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>${[1, 2, 3].map(level => `<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="140"/><w:outlineLvl w:val="${level - 1}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${[36, 30, 26][level - 1]}"/></w:rPr></w:style>`).join('')}</w:styles>`
  return zipPackage({
    '[Content_Types].xml': contentTypes({ 'word/document.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml', 'word/styles.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml' }),
    '_rels/.rels': relationships([{ id: 'rId1', type: 'officeDocument', target: 'word/document.xml' }]),
    'word/document.xml': `${XML}<w:document xmlns:w="${WORD}" xmlns:r="${OFFICE}"><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`,
    'word/_rels/document.xml.rels': relationships([{ id: 'rId1', type: 'styles', target: 'styles.xml' }]),
    'word/styles.xml': styles,
  })
}

function tableCells(line: string): string[] {
  const input = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return input.split(/(?<!\\)\|/).map(cell => cleanText(cell.replace(/\\\|/g, '|').trim()))
}
function column(index: number): string {
  let result = ''
  for (let value = index + 1; value > 0; value = Math.floor((value - 1) / 26)) result = String.fromCharCode(65 + (value - 1) % 26) + result
  return result
}
function xlsx(content: string): Buffer {
  const rows: string[][] = []
  for (const paragraph of paragraphs(content)) {
    const line = paragraph.text
    if (/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line)) continue
    rows.push(line.includes('|') ? tableCells(line) : [cleanText(line)])
  }
  if (rows.length > 20000 || rows.some(row => row.length > 256 || row.some(cell => cell.length > 32767))) throw new HttpError(413, 'XLSX export cell or row limit exceeded')
  const sheet = rows.map((cells, row) => `<row r="${row + 1}">${cells.map((text, cell) => `<c r="${column(cell)}${row + 1}" t="inlineStr"><is><t xml:space="preserve">${xml(text)}</t></is></c>`).join('')}</row>`).join('')
  const namespace = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  return zipPackage({
    '[Content_Types].xml': contentTypes({ 'xl/workbook.xml': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml', 'xl/worksheets/sheet1.xml': 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml' }),
    '_rels/.rels': relationships([{ id: 'rId1', type: 'officeDocument', target: 'xl/workbook.xml' }]),
    'xl/workbook.xml': `${XML}<workbook xmlns="${namespace}" xmlns:r="${OFFICE}"><sheets><sheet name="Document" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': relationships([{ id: 'rId1', type: 'worksheet', target: 'worksheets/sheet1.xml' }]),
    'xl/worksheets/sheet1.xml': `${XML}<worksheet xmlns="${namespace}"><sheetViews><sheetView workbookViewId="0"/></sheetViews><sheetFormatPr defaultRowHeight="18"/><cols><col min="1" max="256" width="32" customWidth="1"/></cols><sheetData>${sheet}</sheetData></worksheet>`,
  })
}

interface Slide { title: string; lines: string[] }
function wrap(value: string, maximum: number): string[] {
  const lines: string[] = []
  let line = '', width = 0
  for (const point of value) {
    const size = point.codePointAt(0)! > 0xff ? 2 : 1
    if (width + size > maximum && line) { lines.push(line); line = ''; width = 0 }
    line += point; width += size
  }
  if (line) lines.push(line)
  return lines.length ? lines : ['']
}
function slidesOf(title: string, content: string): Slide[] {
  const result: Slide[] = [], sections: Slide[] = []
  let section: Slide = { title, lines: [] }
  for (const paragraph of paragraphs(content)) {
    if (paragraph.heading > 0 && paragraph.heading <= 2) {
      if (section.lines.length || sections.length || section.title !== title) sections.push(section)
      section = { title: cleanText(paragraph.text), lines: [] }
    } else if (paragraph.text.trim()) section.lines.push(...wrap(cleanText(paragraph.text), 76))
  }
  sections.push(section)
  for (const item of sections) {
    const titleLines = wrap(item.title, 60)
    if (titleLines.length > 2) throw new HttpError(413, 'PowerPoint slide title exceeds two lines; shorten the heading')
    for (let start = 0; start < Math.max(1, item.lines.length); start += 11) result.push({ title: item.title, lines: item.lines.slice(start, start + 11) })
  }
  if (result.length > 100) throw new HttpError(413, 'PowerPoint export exceeds the 100 slide limit')
  return result
}

const group = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>'
function shape(id: number, name: string, text: string[], y: number, height: number, size: number, bold: boolean): string {
  if (!text.length) text = ['']
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="685800" y="${y}"/><a:ext cx="10820400" cy="${height}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr wrap="none" lIns="0" tIns="0" rIns="0" bIns="0"/><a:lstStyle/>${text.map(line => `<a:p><a:pPr><a:lnSpc><a:spcPct val="115000"/></a:lnSpc></a:pPr><a:r><a:rPr lang="zh-CN" sz="${size}" b="${bold ? 1 : 0}" dirty="0"><a:solidFill><a:srgbClr val="182033"/></a:solidFill><a:latin typeface="Calibri"/><a:ea typeface="Microsoft YaHei"/></a:rPr><a:t>${xml(line)}</a:t></a:r><a:endParaRPr lang="zh-CN" sz="${size}"/></a:p>`).join('')}</p:txBody></p:sp>`
}
function theme(): string {
  const colors: Record<string, string> = { dk1: '000000', lt1: 'FFFFFF', dk2: '182033', lt2: 'F4F6FA', accent1: '3569B8', accent2: '3B8C6E', accent3: 'D39A35', accent4: '9F5BB5', accent5: '43A0B1', accent6: 'BE5B64', hlink: '0563C1', folHlink: '954F72' }
  const fill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'
  const line = '<a:ln w="9525" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln>'
  return `${XML}<a:theme xmlns:a="${DRAWING}" name="Omnis"><a:themeElements><a:clrScheme name="Omnis">${Object.entries(colors).map(([name, color]) => `<a:${name}><a:srgbClr val="${color}"/></a:${name}>`).join('')}</a:clrScheme><a:fontScheme name="Omnis"><a:majorFont><a:latin typeface="Calibri"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface="Arial"/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface="Arial"/></a:minorFont></a:fontScheme><a:fmtScheme name="Omnis"><a:fillStyleLst>${fill.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${line.repeat(3)}</a:lnStyleLst><a:effectStyleLst>${'<a:effectStyle><a:effectLst/></a:effectStyle>'.repeat(3)}</a:effectStyleLst><a:bgFillStyleLst>${fill.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`
}

function pptx(title: string, content: string): Buffer {
  const slides = slidesOf(title, content)
  const types: Record<string, string> = {
    'ppt/presentation.xml': 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml',
    'ppt/slideMasters/slideMaster1.xml': 'application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml',
    'ppt/slideLayouts/slideLayout1.xml': 'application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml',
    'ppt/theme/theme1.xml': 'application/vnd.openxmlformats-officedocument.theme+xml',
  }
  const colorMap = 'accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" bg1="lt1" bg2="lt2" folHlink="folHlink" hlink="hlink" tx1="dk1" tx2="dk2"'
  const entries: Record<string, string> = {
    '_rels/.rels': relationships([{ id: 'rId1', type: 'officeDocument', target: 'ppt/presentation.xml' }]),
    'ppt/presentation.xml': `${XML}<p:presentation xmlns:a="${DRAWING}" xmlns:r="${OFFICE}" xmlns:p="${PRESENTATION}"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${slides.map((_, index) => `<p:sldId id="${256 + index}" r:id="rId${index + 2}"/>`).join('')}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000" type="screen16x9"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': relationships([{ id: 'rId1', type: 'slideMaster', target: 'slideMasters/slideMaster1.xml' }, ...slides.map((_, index) => ({ id: `rId${index + 2}`, type: 'slide', target: `slides/slide${index + 1}.xml` }))]),
    'ppt/slideMasters/slideMaster1.xml': `${XML}<p:sldMaster xmlns:a="${DRAWING}" xmlns:r="${OFFICE}" xmlns:p="${PRESENTATION}"><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree>${group}</p:spTree></p:cSld><p:clrMap ${colorMap}/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>`,
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': relationships([{ id: 'rId1', type: 'slideLayout', target: '../slideLayouts/slideLayout1.xml' }, { id: 'rId2', type: 'theme', target: '../theme/theme1.xml' }]),
    'ppt/slideLayouts/slideLayout1.xml': `${XML}<p:sldLayout xmlns:a="${DRAWING}" xmlns:r="${OFFICE}" xmlns:p="${PRESENTATION}" type="blank" preserve="1"><p:cSld name="Blank"><p:spTree>${group}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`,
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': relationships([{ id: 'rId1', type: 'slideMaster', target: '../slideMasters/slideMaster1.xml' }]),
    'ppt/theme/theme1.xml': theme(),
  }
  slides.forEach((slide, index) => {
    const name = `ppt/slides/slide${index + 1}.xml`
    types[name] = 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml'
    entries[name] = `${XML}<p:sld xmlns:a="${DRAWING}" xmlns:r="${OFFICE}" xmlns:p="${PRESENTATION}"><p:cSld><p:spTree>${group}${shape(2, 'Title', wrap(slide.title, 60), 457200, 1371600, 3200, true)}${shape(3, 'Body', slide.lines, 1981200, 4114800, 2200, false)}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`
    entries[`ppt/slides/_rels/slide${index + 1}.xml.rels`] = relationships([{ id: 'rId1', type: 'slideLayout', target: '../slideLayouts/slideLayout1.xml' }])
  })
  entries['[Content_Types].xml'] = contentTypes(types)
  return zipPackage(entries)
}

/** Creates a basic editable Office document; no macros, remote resources or embedded code. */
export function exportOfficeDocument(input: { title: unknown; content: unknown; format: unknown }): OfficeExport {
  const title = validate(input.title, 'title', 800).trim(), content = validate(input.content, 'content', 512 * 1024)
  if (title.length > 200 || /[\\/:<>"|?*\x00-\x1f\x7f]/.test(title) || title === '.' || title === '..') throw new HttpError(400, 'Export title must be a plain filename of at most 200 characters')
  const format = input.format
  if (format === 'pdf') throw new HttpError(501, 'PDF export is unavailable: no supported local PDF converter is configured')
  if (format !== 'docx' && format !== 'xlsx' && format !== 'pptx') throw new HttpError(400, 'Office format must be docx, xlsx or pptx')
  const filename = `${title.replace(/\.(?:md|txt|docx|xlsx|pptx)$/i, '')}.${format}`
  return { filename, mimeType: MIME[format], data: format === 'docx' ? docx(content) : format === 'xlsx' ? xlsx(content) : pptx(title, content) }
}

/** Mount this helper only after the ordinary request authentication/CSRF boundary. */
export function handleOfficeExportRoute(request: { method: string; path: string; body?: unknown }): { status: number; file: OfficeExport } | null {
  if (!['/api/documents/export', '/api/office/export'].includes(request.path) || request.method !== 'POST') return null
  if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) throw new HttpError(400, 'Office export requires a JSON object')
  const body = request.body as Record<string, unknown>
  if (Object.keys(body).some(key => !['title', 'content', 'format'].includes(key))) throw new HttpError(400, 'Unsupported Office export field')
  return { status: 200, file: exportOfficeDocument({ title: body.title, content: body.content, format: body.format }) }
}

export function officeContentDisposition(filename: string): string {
  const safe = filename.replace(/[\x00-\x1f\x7f"\\;]/g, '_')
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_')
  const encoded = encodeURIComponent(safe).replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}
