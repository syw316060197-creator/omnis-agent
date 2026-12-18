import test from 'node:test'
import assert from 'node:assert/strict'
import { readCompletion } from '../src/server/completion.ts'
import { ComparisonGrants } from '../src/server/comparison-grants.ts'
import type { ApiModelRuntimeProfile } from '../src/shared/model-config.ts'

const profile: ApiModelRuntimeProfile = { profileId:'demo', baseUrl:'http://127.0.0.1:1/v1', model:'gpt-6.1-sol', protocol:'chat-completions', apiKey:'dummy', contextTokens:8192, pricing:{inputUsdPerMillionTokens:1,outputUsdPerMillionTokens:1} }
test('only a consistent upstream model in streamed choices identifies a model cohort', async () => {
  for (const next of ['model-a', 'model-b']) {
    const choices = [{model:'model-a',choices:[{delta:{content:'Hello'}}]}, {model:next,choices:[{delta:{},finish_reason:'stop'}]}]
    const stream = choices.map(chunk => 'data: ' + JSON.stringify(chunk) + '\n\n').join('') + 'data: [DONE]\n\n'
    const response = new Response(stream, {headers:{'content-type':'text/event-stream'}})
    const {json} = await readCompletion(response, 4096)
    assert.equal(json.model, next === 'model-a' ? 'model-a' : undefined)
    assert.equal(json.choices[0].message.content, 'Hello')
  }
})
const body = { capabilityId:'new', version:3, confirmed:true, maxSamples:3, model:profile.model, profileId:profile.profileId, baseUrl:profile.baseUrl, hash:'content' }
const candidate = { id:'new', workspaceId:'alpha', version:3, hash:'content', replacesId:'old', kind:'tool' as const, status:'draft' as const }
const ctx = { workspaceId:'alpha',capabilityId:'new',version:3,comparisonId:'round1',sampleId:'s1',taskDescription:'Double input numbers',signal:AbortSignal.timeout(3000) }

test('comparison grant is single-round, checks workspace and pinned configuration, reserves each sample before dispatch', async () => {
  let count=0, active=profile
  const receipts: any[]=[]
  const grants = new ComparisonGrants(()=>active,()=>candidate,r=>receipts.push(r),async (_url, init) => {
    count++
    const payload = JSON.parse(String(init!.body))
    assert.equal(payload.stream,false); assert.equal(payload.tools,undefined)
    return Response.json({model:'observed',choices:[{finish_reason:'stop',message:{content:'4'}}],usage:{prompt_tokens:5, completion_tokens:2}})
  })
  assert.throws(()=>grants.authorize({...body,confirmed:false}))
  for (const changed of [{ baseUrl:'http://127.0.0.1:2/v1' }, {profileId:'other'}, {hash:'other'}]) assert.throws(()=>grants.authorize({...body, ...changed}))
  const consent=grants.authorize(body)
  const run=(change={})=>grants.execute({n:2},{ ...ctx, authorizationId:consent.authorizationId, ...change })
  await assert.rejects(run({workspaceId:'beta'}))
  active={...profile,apiKey:'changed'}; await assert.rejects(run()); active=profile
  const settled=await Promise.allSettled([run(),run()]); assert.equal(settled.filter(r=>r.status==='fulfilled').length,1)
  const success = settled.find(r=>r.status==='fulfilled')!.value
  assert.equal(success.output,4); assert.equal(success.model,'observed'); assert.equal(success.modelProvenance,'observed'); assert.equal(success.usage.inputTokens,5)
  await assert.rejects(run({sampleId:'s2',comparisonId:'round2'}))
  await run({sampleId:'s2'}); await run({sampleId:'s3'}); await assert.rejects(run({sampleId:'s4'}))
  assert.equal(count,3); assert.equal(receipts.filter(r=>r.status==='completed').length,3)
  assert.doesNotMatch(JSON.stringify(receipts),/dummy|Double input numbers/)
})

test('a change of candidate or cancellation during a direct comparison discards the late answer', async () => {
  for (const mode of ['cancel', 'revise']) {
    const controller = new AbortController(), receipts: string[] = []
    let current = { ...candidate }
    const grants = new ComparisonGrants(() => profile, () => current, row => receipts.push(row.status), async () => {
      if (mode === 'cancel') controller.abort()
      else current = { ...candidate, hash: 'changed' }
      return Response.json({ model: 'observed', choices: [{ message: { content: '4' } }] })
    })
    const { authorizationId } = grants.authorize(body)
    await assert.rejects(grants.execute({ n: 2 }, { ...ctx, authorizationId, signal: controller.signal }))
    assert.deepEqual(receipts, ['failed'])
  }
})

test('absence of observed model stays unknown and failed calls cannot be replayed',async()=>{
  let count=0
  const grants = new ComparisonGrants(()=>profile,()=>candidate,()=>{},async ()=>++count===1 ? new Response('rate limited',{status:429}) : Response.json({choices:[{message:{content:'null'}}]}))
  const { authorizationId }=grants.authorize(body)
  await assert.rejects(grants.execute({}, {...ctx,authorizationId}))
  await assert.rejects(grants.execute({}, {...ctx,authorizationId}))
  const answer=await grants.execute({}, {...ctx,authorizationId,sampleId:'s2'})
  assert.equal(answer.modelProvenance,'unknown'); assert.equal(count,2); assert.equal(answer.usage.inputTokens,null)
})
