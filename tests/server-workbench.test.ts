import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from '../src/server/server.js'

test('workbench submissions enforce kind and attachments; memory edits and scoped totals use persisted data',async()=>{
  const root=await mkdtemp(join(tmpdir(),'omnis-workbench-'));await mkdir(join(root,'ui'));await writeFile(join(root,'ui','index.html'),'<!doctype html><title>fixture app</title>')
  const app=await startServer({dataDir:join(root,'data'),port:0,host:'127.0.0.1',staticDir:join(root,'ui')})
  let cookie=''
  const req=(path:string,method='GET',body?:unknown)=>fetch(app.url+'/api'+path,{method,headers:{Origin:app.url,Cookie:cookie,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)})
  try{
    const auth=await req('/auth','POST',{token:app.token});cookie=auth.headers.get('set-cookie')!.split(';')[0]
    const w:any=await(await req('/workspaces','POST',{name:'fixture'})).json()
    const s:any=await(await req('/sessions','POST',{workspaceId:w.id,engineId:'local'})).json()
    const path=`/sessions/${s.id}/turns`
    assert.equal((await req(path,'POST',{prompt:'code',engineId:'local',taskKind:'coding',clientRequestId:'invalid-kind'})).status,422)
    assert.equal((await req(path,'POST',{prompt:'inspect',attachments:[{name:'big.txt',content:'x'.repeat(65537)}],clientRequestId:'invalid-file'})).status,413)
    const payload={prompt:'inspect',engineId:'local',taskKind:'diagnostic',attachments:[{name:'note.txt',content:'unique attachment text'}],clientRequestId:'valid'}
    const response=await req(path,'POST',payload);assert.equal(response.status,202);const turn:any=await response.json()
    assert.equal(turn.taskKind,'diagnostic');assert.match(turn.prompt,/unique attachment text/)
    const duplicate:any=await(await req(path,'POST',payload)).json();assert.equal(duplicate.id,turn.id)
    assert.equal((await req(path,'POST',{...payload,attachments:[{name:'note.txt',content:'changed'}]})).status,409)
    for(let i=0;i<100;i++){const detail:any=await(await req(`/sessions/${s.id}`)).json();if(detail.turns[0]?.status==='completed')break;await new Promise(resolve=>setTimeout(resolve,20))}
    const detail:any=await(await req(`/sessions/${s.id}`)).json();assert.equal(detail.turns[0].status,'completed')
    const memory:any=await(await req('/memories','POST',{sessionId:s.id,title:'original',content:'original note',sourceMessageId:detail.messages[0].id})).json()
    const edited=await req(`/memories/${memory.id}`,'PATCH',{content:'edited note'});assert.equal(edited.status,200);assert.equal((await edited.json() as any).sourceMessageId,detail.messages[0].id)
    assert.equal((await req(`/memories/${memory.id}`,'PATCH',{sessionId:'other'})).status,400)
    const totals:any=await(await req(`/workspaces/${w.id}/usage?sessionId=${s.id}&turnId=${turn.id}`)).json();assert.equal(totals.workspace.turns,1);assert.equal(totals.turn.inputTokens,null)
    assert.equal((await fetch(app.url+'/capabilities')).status,200)
  }finally{await app.close();await rm(root,{recursive:true,force:true})}
})
