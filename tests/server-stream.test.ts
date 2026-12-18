import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createEngines, type ExecutionRequest } from '../src/server/engines.js'
import { listenHttp } from '../src/server/http-port.js'

function request(): ExecutionRequest { return { workspace: {id:'w',name:'fixture',path:process.cwd(),isGit:false,createdAt:''},prompt:'hello',memory:'',context:[],signal:new AbortController().signal,timeoutMs:3000,codexModel:'' } }
async function fixture(handle: (body:any,res:import('node:http').ServerResponse)=>void, protocol: 'chat-completions' | 'responses' = 'chat-completions') {
  const errors:unknown[]=[]
  const server=createServer((req,res)=>{let body='';req.on('data',chunk=>body+=chunk);req.on('end',()=>{try{handle(JSON.parse(body),res)}catch(error){errors.push(error);res.writeHead(500);res.end('{}')}})})
  await listenHttp(server,0,'127.0.0.1')
  const values={OMNIS_API_BASE_URL:`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,OMNIS_API_KEY:'fixture-not-real',OMNIS_MODEL:'fixture',OMNIS_API_PROTOCOL:protocol}
  const old=Object.fromEntries(Object.keys(values).map(key=>[key,process.env[key]]));Object.assign(process.env,values)
  return {engine:(await createEngines()).get('openai')!,async close(){for(const [key,value]of Object.entries(old))value===undefined?delete process.env[key]:process.env[key]=value;server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));if(errors.length)throw errors[0]}}
}
const event=(data:unknown)=>`data: ${JSON.stringify(data)}\r\n\r\n`
test('compatible stream delivers text before completion, joins fragmented UTF-8 and reports usage',async()=>{
  let release!:()=>void,started!:()=>void
  const seen=new Promise<void>(resolve=>started=resolve),gate=new Promise<void>(resolve=>release=resolve)
  const app=await fixture((body,res)=>{assert.equal(body.stream,true);res.writeHead(200,{'Content-Type':'text/event-stream'});const bytes=Buffer.from(event({choices:[{index:0,delta:{content:'你好 '},finish_reason:null}]}));const n=bytes.indexOf(Buffer.from('你'));res.write(bytes.subarray(0,n+1));res.write(bytes.subarray(n+1));void gate.then(()=>res.end(event({choices:[{index:0,delta:{content:'world'},finish_reason:'stop'}]})+event({choices:[],usage:{prompt_tokens:7,completion_tokens:2}})+'data: [DONE]\n\n'))})
  try{const deltas:string[]=[];const pending=app.engine.execute({...request(),onDelta:text=>{deltas.push(text);started()}});await Promise.race([seen,pending]);assert.equal(deltas.join(''),'你好 ');release();const result=await pending;assert.equal(result.content,'你好 world');assert.equal(result.usage.inputTokens,7);assert.equal(result.usage.cachedTokens,null)}finally{release();await app.close()}
})
test('stream joins tool argument fragments and calls the real capability interface once',async()=>{
  let rounds=0,calls=0
  const app=await fixture((_body,res)=>{res.writeHead(200,{'Content-Type':'text/event-stream'});if(rounds++===0)res.end(event({choices:[{index:0,delta:{tool_calls:[{index:0,id:'call1',type:'function',function:{name:'capability_search',arguments:'{"query":'}}]}}]})+event({choices:[{index:0,delta:{tool_calls:[{index:0,function:{arguments:'"text"}'}}]},finish_reason:'tool_calls'}]})+'data: [DONE]\n\n');else res.end(event({choices:[{index:0,delta:{content:'found'},finish_reason:'stop'}]})+'data: [DONE]\n\n')})
  try{const result=await app.engine.execute({...request(),onDelta(){},capabilities:{catalog:'',async call(name,args){calls++;assert.equal(name,'capability_search');assert.deepEqual(args,{query:'text'});return[]}}});assert.equal(calls,1);assert.equal(rounds,2);assert.equal(result.content,'found')}finally{await app.close()}
})
test('truncated stream cannot become a completed response',async()=>{
  const app=await fixture((_body,res)=>{res.writeHead(200,{'Content-Type':'text/event-stream'});res.end(event({choices:[{index:0,delta:{content:'incomplete'}}]}))})
  try{await assert.rejects(app.engine.execute({...request(),onDelta(){}}),/incomplete|finish|stream/i)}finally{await app.close()}
})
test('read-only generation disables streaming even with a delta callback',async()=>{
  const app=await fixture((body,res)=>{assert.equal(body.stream,false);assert.equal(body.model,'archivist-fixture');assert.equal(body.tools,undefined);assert.ok(!JSON.stringify(body.messages).includes('private catalog'));res.end(JSON.stringify({choices:[{message:{content:'summary'},finish_reason:'stop'}]}))})
  try{const result=await app.engine.execute({...request(),readOnly:true,apiModel:'archivist-fixture',capabilities:{catalog:'private catalog',async call(){throw new Error('unexpected tool')}},onDelta(){throw new Error('unexpected delta')}});assert.equal(result.content,'summary')}finally{await app.close()}
})
test('non-successful provider responses with malformed JSON report HTTP status without leaking the API key',async()=>{
  const app=await fixture((_body,res)=>{res.writeHead(403,{'Content-Type':'application/json'});res.end('{"error":{"message":"provider denied"')})
  try{await assert.rejects(app.engine.execute(request()),error=>{assert.match(error.message,/HTTP 403/);assert.match(error.message,/invalid JSON/i);assert.doesNotMatch(error.message,/fixture-not-real/);return true})}finally{await app.close()}
})
test('non-successful provider responses expose a structured reason while redacting the API key',async()=>{
  const app=await fixture((_body,res)=>{res.writeHead(403,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message:'Access denied for fixture-not-real by Cloudflare'}}))})
  try{await assert.rejects(app.engine.execute(request()),error=>{assert.match(error.message,/HTTP 403/);assert.match(error.message,/Access denied for \[redacted\] by Cloudflare/);assert.doesNotMatch(error.message,/fixture-not-real/);return true})}finally{await app.close()}
})
for (const protocol of ['chat-completions','responses'] as const) test(`non-successful ${protocol === 'responses' ? 'Responses API' : 'Chat Completions'} responses with invalid UTF-8 preserve the HTTP status`,async()=>{
  const app=await fixture((_body,res)=>{res.writeHead(403,{'Content-Type':'application/json'});res.end(Buffer.from([0xff]))},protocol)
  try{await assert.rejects(app.engine.execute(request()),error=>{assert.match(error.message,/HTTP 403/);assert.match(error.message,/invalid|malformed/i);assert.doesNotMatch(error.message,/fixture-not-real/);return true})}finally{await app.close()}
})
