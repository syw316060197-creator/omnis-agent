import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PersonalLibrary } from '../src/server/library.ts'
import { GoalDesk } from '../src/server/goal-desk.ts'
import { reviewedDelivery } from '../src/shared/goal-desk.ts'
import type { WorkflowRun } from '../src/shared/workflows.ts'

function sample() {
  const review = { verdict: 'approved', summary: '最终结论', findings: [], round: 1 }
  return { id:'abc', workspaceId:'project', templateId:'builtin-goal-review', title:'结果', goal:'核实项目', status:'completed',
    createdAt:'2026-01-01', completedAt:'2026-01-02', nodes:[
      { id:'a', kind:'task', taskKind:'analysis', workflowRole:'goal-task', title:'原始分析', status:'completed', sessionId:'task-session', turnId:'task-turn', completedAt:'2026-01-01T00:02:00Z', result:'初始记录', attempts:[{number:1,requestId:'request-a',sessionId:'task-session',turnId:'task-turn',engineId:'engine-a',status:'completed',startedAt:'2026-01-01T00:01:00Z',completedAt:'2026-01-01T00:02:00Z',error:null,result:'初始记录',usage:{inputTokens:31,outputTokens:8,costUsd:0.2}}] },
      { id:'b', kind:'task', taskKind:'analysis', workflowRole:'goal-correction', title:'补证', status:'completed', sessionId:'correction-session', turnId:'correction-turn', completedAt:'2026-01-02T00:01:00Z', result:'修正证据', attempts:[{number:1,requestId:'request-b',sessionId:'correction-session',turnId:'correction-turn',engineId:'engine-a',status:'completed',startedAt:'2026-01-02T00:00:00Z',completedAt:'2026-01-02T00:01:00Z',error:null,result:'修正证据'}] },
      { id:'c', kind:'reviewer', taskKind:'analysis', workflowRole:'goal-reviewer', title:'复核', status:'completed', sessionId:'session', turnId:'review-turn', completedAt:'2026-01-02T00:02:00Z', review, attempts:[{number:1,requestId:'request-review',sessionId:'session',turnId:'review-turn',engineId:'engine-review',status:'completed',startedAt:'2026-01-02T00:01:00Z',completedAt:'2026-01-02T00:02:00Z',error:null,result:'复核 JSON',review}] }
    ] } as unknown as WorkflowRun
}

test('delivery requires the final approved attempt and separates evidence from the conclusion', () => {
  const run = sample()
  const delivery = reviewedDelivery(run)!
  assert.equal(delivery.sessionId, 'session')
  assert.match(delivery.text, /最终结论[\s\S]*初始记录[\s\S]*修正证据/)
  assert.equal(reviewedDelivery({...run,status:'paused'}), null)
  assert.equal(reviewedDelivery({...run,templateId:'ad-hoc'}), null)
  run.nodes[2]!.attempts.push({status:'failed'} as any)
  assert.equal(reviewedDelivery(run),null)
})

test('approved delivery accepts only untouched goal tasks skipped for known workflow reasons', async t => {
  const skipReasons = [
    'Skipped before execution because the current attempt budget allows at most 1 planned task.',
    'Skipped because the current attempt budget allows at most 1 remaining task.',
    'Superseded by adaptive replanning before execution.',
    'The independent reviewer approved early completion before this check started.',
  ]
  for (const reason of skipReasons) {
    const run = sample()
    run.nodes.splice(1, 0, { id:'unstarted', kind:'task', taskKind:'analysis', workflowRole:'goal-task', title:'未执行检查', status:'skipped', sessionId:null, turnId:null, result:'', error:reason, completedAt:'2026-01-02', attempts:[] } as any)
    const delivery = reviewedDelivery(run)
    assert.ok(delivery, reason)
    assert.ok(delivery!.text.includes(`未执行：${reason}`))

    const dir = await mkdtemp(join(tmpdir(),'omnis-goal-skip-'))
    const lib = new PersonalLibrary(dir)
    try {
      const item = lib.archiveGoal(run)
      assert.ok(item.contentText.includes(`未执行检查 · 未执行\n${reason}`))
    } finally { lib.close(); await rm(dir,{recursive:true,force:true}) }
  }
})

test('delivery rejects skipped tasks that ran, lack a skip reason, or leave no completed execution evidence', () => {
  const run = sample()
  const skipped = { id:'unstarted', kind:'task', taskKind:'analysis', workflowRole:'goal-task', title:'未执行检查', status:'skipped', sessionId:null, turnId:null, result:'', error:'Superseded by adaptive replanning before execution.', completedAt:'2026-01-02', attempts:[] } as any
  run.nodes.splice(1, 0, skipped)
  assert.ok(reviewedDelivery(run))

  assert.equal(reviewedDelivery({...run, nodes:run.nodes.map(node=>node.id === 'unstarted' ? {...node,error:'User cancelled this task'} : node)}), null)
  assert.equal(reviewedDelivery({...run, nodes:run.nodes.map(node=>node.id === 'unstarted' ? {...node,turnId:'old-turn'} : node)}), null)
  assert.equal(reviewedDelivery({...run, nodes:run.nodes.map(node=>node.id === 'unstarted' ? {...node,attempts:[{status:'completed'}]} : node)}), null)
  assert.equal(reviewedDelivery({...run, nodes:run.nodes.map(node=>node.id === 'a' ? {...node,status:'skipped',sessionId:null,turnId:null,result:'',attempts:[]} : node)}), null)
  assert.equal(reviewedDelivery({...run, nodes:run.nodes.map(node=>node.id === 'a' ? {...node,attempts:[{...node.attempts[0]!,result:''}],result:''} : node)}), null)
  assert.equal(reviewedDelivery({...run, nodes:run.nodes.map(node=>node.id === 'unstarted' ? {...node,status:'running'} : node)}), null)
})

test('goal notices retain acknowledgements, refresh on state change and reject obsolete actions', () => {
  const run=sample(), settings=new Map<string, unknown>()
  const db={setting:(key:string,fallback:unknown)=>key==='workflows.runs.v1'?[run]:settings.get(key)??fallback,setSetting:(key:string,val:unknown)=>settings.set(key,val)}
  const open=()=>new GoalDesk(db as any,()=>{})
  const desk=open()
  run.status='paused'
  const [notice]=desk.notices()
  assert.equal(notice.workspaceId,'project')
  assert.equal('goal' in notice,false)
  desk.acknowledge(run.id,notice.stamp)
  assert.equal(open().notices().length,0)
  run.status='completed'
  desk.invalidate()
  assert.throws(()=>desk.acknowledge(run.id,notice.stamp),/changed/)
  assert.equal(desk.notices()[0].status,'completed')
})

test('delivery archive is atomic across retries, restarts, edits and trash', async t=>{
  const dir=await mkdtemp(join(tmpdir(),'omnis-goal-'))
  let lib=new PersonalLibrary(dir)
  t.after(async()=>{ lib.close(); await rm(dir,{recursive:true,force:true}) })
  const run=sample()
  const delivery=reviewedDelivery(run)!
  const item=lib.archiveGoal(run)
  assert.equal(item.source.sessionId,'session')
  assert.match(item.contentText, /# 结果[\s\S]*经独立复核的结论[\s\S]*最终结论/)
  assert.match(item.contentText, /技术执行记录[\s\S]*初始记录[\s\S]*输入 31[\s\S]*修正证据/)
  assert.notEqual(item.contentText, delivery.text)
  lib.close()
  lib=new PersonalLibrary(dir)
  assert.equal(lib.archiveGoal(run).id,item.id)
  lib.update(item.id,{baseVersion:1,content:'Edited'})
  assert.equal(lib.archiveGoal(run).contentText,'Edited')
  lib.setStatus(item.id,'trashed')
  assert.throws(()=>lib.archiveGoal(run),/trash/)
  assert.throws(()=>lib.archiveGoal({...run,status:'failed'}),/approved/)
  const unapproved=sample(); (unapproved.nodes[2] as any).attempts[0].review.verdict='revise'
  assert.throws(()=>lib.archiveGoal(unapproved),/approved/)
  assert.equal(lib.list({status:'trashed'}).items.length,1)
})

test('goal archive stores the approved report with compact technical evidence', async t => {
  const dir = await mkdtemp(join(tmpdir(),'omnis-goal-report-'))
  const lib = new PersonalLibrary(dir)
  t.after(async () => { lib.close(); await rm(dir,{recursive:true,force:true}) })
  const run = sample()
  const reviewer = run.nodes.find(node => node.workflowRole === 'goal-reviewer')!
  const review = reviewer.attempts.at(-1)!.review!
  review.deliverable = { title:'正式报告', body:'# 正式报告\n\n细节比一句复核摘要更完整。' }
  reviewer.review = review
  const delivery = reviewedDelivery(run)!

  const archived = lib.archiveGoal(run)
  assert.equal(archived.title, '结果')
  assert.match(archived.contentText, /# 正式报告[\s\S]*细节比一句复核摘要更完整。/)
  assert.match(archived.contentText, /技术执行记录[\s\S]*输入 31/)
  assert.match(archived.contentText, /初始记录[\s\S]*修正证据/)
  assert.notEqual(archived.contentText, delivery.text)
  assert.equal(archived.contentText.indexOf('初始记录'), archived.contentText.lastIndexOf('初始记录'), 'the task result is stored once')
})

test('goal archive rejects a report when the final review attempt is no longer approved', async t => {
  const dir = await mkdtemp(join(tmpdir(),'omnis-goal-unapproved-report-'))
  const lib = new PersonalLibrary(dir)
  t.after(async () => { lib.close(); await rm(dir,{recursive:true,force:true}) })
  const run = sample()
  const reviewer = run.nodes.find(node => node.workflowRole === 'goal-reviewer')!
  reviewer.attempts.at(-1)!.review!.deliverable = { title:'Approved draft', body:'No longer approved.' }
  reviewer.attempts.push({ number:2, requestId:'request-review-2', sessionId:'session-2', turnId:'turn-2', engineId:'engine-review', status:'failed', completedAt:'2026-01-03T00:00:00Z', result:'Partial unapproved report' } as any)
  assert.throws(() => lib.archiveGoal(run), /approved/)
  assert.equal(lib.list({status:'available'}).items.length, 0)
})
