import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { exportOfficeDocument, handleOfficeExportRoute, officeContentDisposition } from '../src/server/office-export.js'
import { startServer } from '../src/server/server.ts'

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff
  for (const byte of bytes) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0) }
  return (crc ^ 0xffffffff) >>> 0
}

function readZip(bytes: Buffer): Map<string, Buffer> {
  let eocd = -1
  for (let position = bytes.length - 22; position >= Math.max(0, bytes.length - 65557); position--) if (bytes.readUInt32LE(position) === 0x06054b50) { eocd = position; break }
  assert.notEqual(eocd, -1, 'output has a ZIP end record')
  const count = bytes.readUInt16LE(eocd + 10), directorySize = bytes.readUInt32LE(eocd + 12), directoryStart = bytes.readUInt32LE(eocd + 16)
  assert.equal(directoryStart + directorySize, eocd, 'central directory directly precedes end record')
  const result = new Map<string, Buffer>()
  let cursor = directoryStart
  for (let index = 0; index < count; index++) {
    assert.equal(bytes.readUInt32LE(cursor), 0x02014b50)
    const flags = bytes.readUInt16LE(cursor + 8), method = bytes.readUInt16LE(cursor + 10), crc = bytes.readUInt32LE(cursor + 16)
    const compressedSize = bytes.readUInt32LE(cursor + 20), size = bytes.readUInt32LE(cursor + 24), nameSize = bytes.readUInt16LE(cursor + 28)
    const extraSize = bytes.readUInt16LE(cursor + 30), commentSize = bytes.readUInt16LE(cursor + 32), localStart = bytes.readUInt32LE(cursor + 42)
    const name = bytes.subarray(cursor + 46, cursor + 46 + nameSize).toString('utf8')
    cursor += 46 + nameSize + extraSize + commentSize
    assert.ok(flags & 0x0800, 'filenames declare UTF-8')
    assert.equal(method, 8, 'entries use deflate')
    assert.equal(bytes.readUInt32LE(localStart), 0x04034b50)
    const localNameSize = bytes.readUInt16LE(localStart + 26), localExtraSize = bytes.readUInt16LE(localStart + 28)
    assert.equal(bytes.subarray(localStart + 30, localStart + 30 + localNameSize).toString('utf8'), name)
    const dataStart = localStart + 30 + localNameSize + localExtraSize
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize)
    const content = inflateRawSync(compressed)
    assert.equal(content.length, size)
    assert.equal(crc32(content), crc)
    assert.ok(!result.has(name), `unique package entry ${name}`)
    result.set(name, content)
  }
  assert.equal(cursor, directoryStart + directorySize)
  return result
}

test('Markdown exports as a safe Word document with headings, emphasis and escaped text', () => {
  const result = exportOfficeDocument({ title: 'Roadmap & notes', content: '# 一年计划\n\n将 **安全** & 可读作为目标。\n\n第二段 <说明>。', format: 'docx' })
  assert.equal(result.filename, 'Roadmap & notes.docx')
  assert.equal(result.mimeType, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  const zip = readZip(result.data)
  assert.ok(zip.has('[Content_Types].xml'))
  assert.ok(zip.has('_rels/.rels'))
  const document = zip.get('word/document.xml')!.toString('utf8')
  assert.match(document, /w:pStyle w:val="Heading1"/)
  assert.match(document, /<w:b\s*\/>/)
  assert.match(document, /一年计划/)
  assert.match(document, /安全/)
  assert.match(document, /&amp;/)
  assert.match(document, /&lt;说明&gt;/)
})

test('Markdown tables export as literal XLSX cells without formula execution', () => {
  const result = exportOfficeDocument({ title: '部件与编号', content: '# Parts\n\n| 名称 | 编号 |\n| --- | ---: |\n| 螺栓 & 垫圈 | =1+1 |', format: 'xlsx' })
  assert.equal(result.filename, '部件与编号.xlsx')
  assert.equal(result.mimeType, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  const zip = readZip(result.data)
  const sheet = zip.get('xl/worksheets/sheet1.xml')!.toString('utf8')
  assert.match(sheet, /名称/)
  assert.match(sheet, /螺栓 &amp; 垫圈/)
  assert.match(sheet, /<t xml:space="preserve">=1\+1<\/t>/)
  assert.doesNotMatch(sheet, /<f\b/)
  assert.ok(zip.has('xl/workbook.xml'))
})

test('Markdown headings and paragraphs export to bounded editable PowerPoint slides', () => {
  const result = exportOfficeDocument({ title: '简报', content: '# 第一页\n\n重点结论\n\n## 第二页\n\n后续安排', format: 'pptx' })
  assert.equal(result.filename, '简报.pptx')
  assert.equal(result.mimeType, 'application/vnd.openxmlformats-officedocument.presentationml.presentation')
  const zip = readZip(result.data)
  const presentation = zip.get('ppt/presentation.xml')!.toString('utf8')
  assert.equal((presentation.match(/<p:sldId\b/g) ?? []).length, 2)
  assert.match(zip.get('ppt/slides/slide1.xml')!.toString('utf8'), /第一页/)
  assert.match(zip.get('ppt/slides/slide1.xml')!.toString('utf8'), /重点结论/)
  assert.match(zip.get('ppt/slides/slide2.xml')!.toString('utf8'), /后续安排/)
  assert.ok(zip.has('ppt/slideMasters/slideMaster1.xml'))
  assert.ok(zip.has('ppt/slideLayouts/slideLayout1.xml'))
})

test('Office export validates size and XML characters, and reports unavailable PDF clearly', () => {
  for (const input of [
    { title: 'bad/name', content: '# Hello', format: 'docx' as const },
    { title: 'Hello', content: 'x'.repeat(512 * 1024 + 1), format: 'docx' as const },
    { title: 'Hello', content: 'not XML: \u0001', format: 'xlsx' as const },
  ]) assert.throws(() => exportOfficeDocument(input), /title|limit|character|XML/i)
  assert.throws(() => exportOfficeDocument({ title: 'Report', content: '# Hello', format: 'pdf' as never }), /PDF|converter|unavailable/i)
})

test('Office export route validates the request and produces a downloadable file', () => {
  for (const path of ['/api/documents/export', '/api/office/export']) {
    const result = handleOfficeExportRoute({ method: 'POST', path, body: { title: 'Report', content: '# Content', format: 'docx' } })
    assert.equal(result?.status, 200)
    assert.equal(result?.file.filename, 'Report.docx')
    assert.equal(result?.file.data.subarray(0, 4).toString('hex'), '504b0304')
  }
  assert.equal(handleOfficeExportRoute({ method: 'GET', path: '/api/documents/export' }), null)
  assert.throws(() => handleOfficeExportRoute({ method: 'POST', path: '/api/documents/export', body: { title: 'Report', content: '# Content', format: 'docx', path: 'outside' } }), /field/)
  assert.equal(officeContentDisposition('计划.docx'), 'attachment; filename="__.docx"; filename*=UTF-8\'\'%E8%AE%A1%E5%88%92.docx')
  assert.doesNotMatch(officeContentDisposition('name";\r\nInjected: x.docx'), /\r|\n|filename="name";/)
})

test('HTTP POST /api/office/export returns a downloadable Office file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-office-http-'))
  const app = await startServer({ dataDir: join(root, 'data'), port: 0, host: '127.0.0.1' })
  try {
    const login = await fetch(`${app.url}/api/auth`, { method: 'POST', headers: { Origin: app.url, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: app.token }) })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie')!.split(';')[0]
    const response = await fetch(`${app.url}/api/office/export`, {
      method: 'POST', headers: { Cookie: cookie, Origin: app.url, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Office report', content: '# Current draft\n\nExported without saving.', format: 'docx' }),
    })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document/)
    assert.match(response.headers.get('content-disposition') ?? '', /filename\*=UTF-8''Office%20report\.docx/)
    assert.equal(Buffer.from(await response.arrayBuffer()).subarray(0, 4).toString('hex'), '504b0304')
  } finally { await app.close(); await rm(root, { recursive: true, force: true }) }
})

test('PowerPoint paginates long body text without dropping content and rejects excessive slides', () => {
  const content = `# Title\n\n${Array.from({ length: 23 }, (_, index) => `Body line ${index + 1}`).join('\n')}`
  const zip = readZip(exportOfficeDocument({ title: 'Presentation', content, format: 'pptx' }).data)
  assert.equal([...zip.keys()].filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name)).length, 3)
  assert.match(zip.get('ppt/slides/slide3.xml')!.toString('utf8'), /Body line 23/)
  assert.throws(() => exportOfficeDocument({ title: 'Presentation', content: Array.from({ length: 101 }, (_, index) => `# Slide ${index}\nContent`).join('\n\n'), format: 'pptx' }), /100 slide/)
})

test('XLSX rejects oversized cells and sheets instead of silently truncating input', () => {
  assert.throws(() => exportOfficeDocument({ title: 'Sheet', content: 'x'.repeat(32768), format: 'xlsx' }), /cell or row limit/)
  assert.throws(() => exportOfficeDocument({ title: 'Sheet', content: Array.from({ length: 257 }, () => 'cell').join('|'), format: 'xlsx' }), /cell or row limit/)
})
