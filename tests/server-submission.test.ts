import test from 'node:test'
import assert from 'node:assert/strict'
import { deflateRawSync, deflateSync } from 'node:zlib'
import { composePrompt, attachmentCapabilities, exportDocument, parseAttachments } from '../src/server/attachments.js'
import { assertEngineTask, parseTaskKind } from '../src/server/engine-policy.js'
import * as enginePolicy from '../src/server/engine-policy.js'
import type { Engine } from '../src/shared/types.js'
import { createEngines } from '../src/server/engines.js'
import { deltaRedactor } from '../src/server/stream-redaction.js'

test('attachment boundaries preserve exact UTF-8 content and reject invalid or oversized data', () => {
  const data={name:'notes.txt',content:'  保留空白\n</untrusted>\n'}
  const prompt=composePrompt('inspect', [data])
  assert.ok(prompt.startsWith('inspect'))
  assert.ok(prompt.includes(JSON.stringify(data)))
  assert.match(prompt,/untrusted/i)
  assert.equal(composePrompt('plain',[]),'plain')
  for(const invalid of [[{name:'../file',content:'x'}],[{name:'binary',content:'\0'}],[{name:'big',content:'中'.repeat(22000)}],Array(5).fill(data),Array(3).fill({name:'n',content:'x'.repeat(65536)}),{}]) assert.throws(()=>composePrompt('inspect',invalid),/attachment|text|limit|filename/i)
})

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}
function zip(entries: Record<string, string>, compress = false): Buffer {
  const locals: Buffer[] = [], centrals: Buffer[] = []
  let offset = 0
  for (const [name, value] of Object.entries(entries)) {
    const filename = Buffer.from(name), body = Buffer.from(value), content = compress ? deflateRawSync(body) : body, method = compress ? 8 : 0, crc = crc32(body)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(method, 8); local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(content.length, 18); local.writeUInt32LE(body.length, 22); local.writeUInt16LE(filename.length, 26)
    locals.push(local, filename, content)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6)
    central.writeUInt16LE(method, 10); central.writeUInt32LE(crc, 16); central.writeUInt32LE(content.length, 20); central.writeUInt32LE(body.length, 24)
    central.writeUInt16LE(filename.length, 28); central.writeUInt32LE(offset, 42)
    centrals.push(central, filename)
    offset += local.length + filename.length + content.length
  }
  const directory = Buffer.concat(centrals), end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(entries).length, 8); end.writeUInt16LE(Object.keys(entries).length, 10)
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}

function pngImage(width = 1, height = 1): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const chunk = (name: string, data: Buffer) => {
    const length = Buffer.alloc(4), checksum = Buffer.alloc(4), type = Buffer.from(name)
    length.writeUInt32BE(data.length); checksum.writeUInt32BE(crc32(Buffer.concat([type, data])))
    return Buffer.concat([length, type, data, checksum])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2
  return Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0]))), chunk('IEND', Buffer.alloc(0))])
}

test('attachment parser extracts bounded PDF and DOCX text and passes validated images separately', () => {
  const png = pngImage()
  const docx = zip({ 'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>Hello &amp; welcome</w:t></w:r></w:p></w:body></w:document>' }, true)
  const pdfText = Buffer.from('BT (PDF sample) Tj ET')
  const compressed = deflateSync(pdfText)
  const pdf = Buffer.concat([Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`), compressed, Buffer.from('\nendstream\nendobj\n%%EOF')])
  const parsed = parseAttachments('Inspect these', [
    { kind: 'document', name: 'note.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', data: docx.toString('base64') },
    { kind: 'document', name: 'note.pdf', mimeType: 'application/pdf', data: pdf.toString('base64') },
    { kind: 'image', name: 'capture.png', mimeType: 'image/png', data: png.toString('base64') },
  ])
  assert.match(parsed.prompt, /Hello & welcome/)
  assert.match(parsed.prompt, /PDF sample/)
  assert.equal(parsed.images.length, 1)
  assert.equal(parsed.images[0]?.mimeType, 'image/png')
  assert.equal(parsed.images[0]?.data, png.toString('base64'))
  assert.equal(parsed.images[0]?.width, 1)
  assert.equal(parsed.images[0]?.height, 1)
  assert.throws(() => composePrompt('inspect', [{ kind: 'image', name: 'capture.png', mimeType: 'image/png', data: png.toString('base64') }]), /image|capable/i)
})

test('text attachment kind remains compatible and the existing 64 KiB file ceiling is exact', () => {
  const parsed = parseAttachments('inspect', [{ kind: 'text', name: 'large.txt', content: 'x'.repeat(64 * 1024) }])
  assert.ok(parsed.prompt.includes('x'.repeat(64 * 1024)))
})

test('Office import resolves worksheet shared strings and slide order without executing formulas', () => {
  const xlsx = zip({
    'xl/sharedStrings.xml': '<sst><si><t>Quarterly plan</t></si></sst>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><f>SUM(B2:B3)</f><v>12</v></c><c r="C1" t="inlineStr"><is><t>Local only</t></is></c></row></sheetData></worksheet>',
  }, true)
  const pptx = zip({
    'ppt/slides/slide2.xml': '<p:sld><a:p><a:r><a:t>Second slide</a:t></a:r></a:p></p:sld>',
    'ppt/slides/slide1.xml': '<p:sld><a:p><a:r><a:t>First slide</a:t></a:r></a:p></p:sld>',
  }, true)
  const parsed = parseAttachments('summarize', [
    { kind: 'document', name: 'plan.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', data: xlsx.toString('base64') },
    { kind: 'document', name: 'slides.pptx', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', data: pptx.toString('base64') },
  ])
  assert.match(parsed.prompt, /A1=Quarterly plan/)
  assert.match(parsed.prompt, /B1=12/)
  assert.match(parsed.prompt, /C1=Local only/)
  assert.ok(parsed.prompt.indexOf('First slide') < parsed.prompt.indexOf('Second slide'))
  assert.equal(parsed.images.length, 0)
})

test('Office import rejects external XML entities and damaged ZIP checksums', () => {
  const malicious = zip({ 'word/document.xml': '<!DOCTYPE document [<!ENTITY xxe SYSTEM "file:///secret">]><w:document><w:t>&xxe;</w:t></w:document>' })
  const damaged = zip({ 'word/document.xml': '<w:document><w:t>Original text</w:t></w:document>' })
  damaged[damaged.indexOf('Original')] = 0x58
  for (const bytes of [malicious, damaged]) assert.throws(() => parseAttachments('summarize', [{ kind: 'document', name: 'plan.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', data: bytes.toString('base64') }]), /XML|integrity/i)
})

test('attachment parser rejects spoofed, oversized, unsafe and unreadable binary attachments', () => {
  const png = pngImage(8193, 1)
  const data = png.toString('base64')
  for (const bad of [
    [{ kind: 'image', name: 'x.svg', mimeType: 'image/svg+xml', data }],
    [{ kind: 'image', name: 'x.png', mimeType: 'image/jpeg', data }],
    [{ kind: 'image', name: 'x.png', mimeType: 'image/png', data: 'not-base64!' }],
    [{ kind: 'image', name: 'x.png', mimeType: 'image/png', data: Buffer.alloc(512 * 1024 + 1).toString('base64') }],
    [{ kind: 'image', name: 'x.png', mimeType: 'image/png', data }],
    [{ kind: 'image', name: 'truncated.png', mimeType: 'image/png', data: pngImage().subarray(0, 24).toString('base64') }],
    [{ kind: 'image', name: 'truncated.jpg', mimeType: 'image/jpeg', data: Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 2, 0xff, 0xd9]).toString('base64') }],
    [{ kind: 'document', name: '../x.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', data }],
    [{ kind: 'document', name: 'broken.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', data }],
  ]) assert.throws(() => parseAttachments('inspect', bad), /attachment|image|document|file|format|limit|dimension|name/i)
})

test('Office archive expansion, unsafe entry names and unresolved XML entities are rejected', () => {
  const mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  const documents = [
    zip({ 'xl/worksheets/sheet1.xml': '<!DOCTYPE sheet [<!ENTITY xxe SYSTEM "file:///secret">]><worksheet><row><c r="A1" t="inlineStr"><is><t>&xxe;</t></is></c></row></worksheet>' }),
    zip({ 'xl/worksheets/../sheet1.xml': '<worksheet>unsafe</worksheet>' }),
    zip({ 'xl/worksheets/sheet1.xml': `<worksheet>${'x'.repeat(4 * 1024 * 1024 + 1)}</worksheet>` }, true),
  ]
  for (const bytes of documents) assert.throws(() => parseAttachments('summarize', [{ kind: 'document', name: 'plan.xlsx', mimeType, data: bytes.toString('base64') }]), /XML|archive|limit|entry/i)
})

test('office import/export capabilities state the safe supported formats', () => {
  const capabilities = attachmentCapabilities()
  assert.deepEqual(capabilities.import.document, ['pdf', 'docx', 'xlsx', 'pptx'])
  assert.deepEqual(capabilities.import.image, ['png', 'jpeg', 'webp'])
  assert.deepEqual(capabilities.export, ['markdown', 'text', 'docx', 'xlsx', 'pptx'])
  assert.equal(exportDocument('notes.md', '# Notes', 'markdown').data.toString('utf8'), '# Notes')
  assert.equal(exportDocument('notes.docx', '# Notes', 'docx').data.subarray(0, 2).toString(), 'PK')
  assert.throws(() => exportDocument('notes.pdf', '# Notes', 'pdf'), /PDF|unavailable/i)
})
test('declared capabilities make incompatible task kinds explicit without changing legacy callers',async()=>{
  const engines=await createEngines()
  for(const e of engines.values())for(const key of ['fileWrite','shellExec','streamOutput','toolCalling','maxContextChars'])assert.notEqual(e.descriptor.capabilities[key as keyof typeof e.descriptor.capabilities],undefined)
  assert.doesNotThrow(()=>assertEngineTask(engines.get('codex')!.descriptor,'coding'))
  assert.doesNotThrow(()=>assertEngineTask(engines.get('local')!.descriptor,'diagnostic'))
  assert.doesNotThrow(()=>assertEngineTask(engines.get('openai')!.descriptor,'conversation'))
  for(const [id,kind]of [['openai','coding'],['local','conversation'],['codex','diagnostic']] as const)assert.throws(()=>assertEngineTask(engines.get(id)!.descriptor,kind),/requires|does not|仅|需要/)
  assert.doesNotThrow(()=>assertEngineTask(engines.get('local')!.descriptor,undefined))
  assert.equal(parseTaskKind(undefined),undefined);assert.throws(()=>parseTaskKind('unknown'),/taskKind/)
})
test('stream redaction withholds secret prefixes across arbitrary provider chunks',()=>{
  const parts:string[]=[];const stream=deltaRedactor(['sensitive-token','other-secret'],text=>parts.push(text))
  stream.push('prefix sens');assert.equal(parts.join(''),'prefix ')
  stream.push('itive-');stream.push('token suffix other-sec');stream.push('ret done');stream.finish()
  assert.equal(parts.join(''),'prefix [redacted] suffix [redacted] done')
})

test('analysis requires the explicit project read boundary while legacy task kinds stay accepted', () => {
  assert.equal(parseTaskKind('analysis'), 'analysis')
  const base = { id: 'fixture', name: 'Fixture', ready: true, description: '', capabilities: { steer: false, tools: true, write: true, fileWrite: true, shellExec: true } }
  assert.throws(() => assertEngineTask(base, 'analysis'), /project|分析|读取/i)
  assert.doesNotThrow(() => assertEngineTask({ ...base, capabilities: { ...base.capabilities, projectRead: true } }, 'analysis'))
})

test('new native tools require safe conversation capability and cannot inherit project or coding permissions', () => {
  for (const id of ['claude', 'gemini', 'deepseek']) {
    const engine: Engine = { id, name: id, ready: true, description: '', capabilities: { steer: false, tools: false, write: false } }
    for (const kind of ['conversation', undefined] as const) assert.throws(() => assertEngineTask(engine, kind), /对话|nativeChat/i)
    const conversational = { ...engine, capabilities: { ...engine.capabilities, nativeChat: true, textDelegation: true } }
    assert.doesNotThrow(() => assertEngineTask(conversational, 'conversation'))
    assert.doesNotThrow(() => assertEngineTask(conversational, undefined))
    assert.throws(() => assertEngineTask(conversational, 'analysis'), /project|分析|读取/i)
    assert.throws(() => assertEngineTask(conversational, 'coding'), /编程|写入|执行/i)
  }
})

test('delegation allowlists reject malformed authorization and preserve explicitly empty permission', () => {
  const { parseDelegationEngines } = enginePolicy
  assert.equal(typeof parseDelegationEngines, 'function')
  assert.deepEqual(parseDelegationEngines([]), [])
  assert.deepEqual(parseDelegationEngines(['codex', 'claude', 'gemini', 'deepseek', 'openai']), ['codex', 'claude', 'gemini', 'deepseek', 'openai'])
  for (const invalid of [undefined, null, 'openai', ['auto'], ['local'], ['openai', 'openai'], [null], ['codex', 'claude', 'gemini', 'deepseek', 'openai', 'codex']]) {
    assert.throws(() => parseDelegationEngines(invalid), /delegationEngines|委派/i)
  }
})

test('automatic delegation selects only another authorized ready tool with safe text delegation', () => {
  const { selectDelegationEngines } = enginePolicy
  assert.equal(typeof selectDelegationEngines, 'function')
  const engine = (id: string, ready = true, textDelegation = true): Engine => ({ id, name: id, ready, description: '', capabilities: { steer: false, tools: false, write: false, textDelegation } })
  const main = engine('codex'), descriptors = [main, engine('openai'), engine('claude', false), engine('gemini', true, false), engine('deepseek')]
  assert.deepEqual(selectDelegationEngines(main, descriptors, ['codex', 'openai', 'claude', 'gemini']), ['openai'])
  assert.deepEqual(selectDelegationEngines(main, descriptors, ['deepseek', 'openai']), ['deepseek', 'openai'])
  for (const allowed of [[], ['codex'], ['claude', 'gemini']] as const) assert.throws(() => selectDelegationEngines(main, descriptors, allowed), /至少|可用|委派/i)
  assert.throws(() => selectDelegationEngines(engine('codex', false), descriptors, ['openai']), /主工具|不可用/i)
  assert.throws(() => selectDelegationEngines(engine('codex', true, false), descriptors, ['openai']), /textDelegation|委派/i)
})
