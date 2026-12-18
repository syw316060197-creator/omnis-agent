import { createHash } from 'node:crypto'
import type { WorkflowRun } from '../shared/workflows.js'
import type { GoalNotice } from '../shared/goal-desk.js'
import type { Repository } from './repository.js'
import { HttpError } from './errors.js'

const readKey = 'goal.acknowledged.v1'
export class GoalDesk {
  private cache?: GoalNotice[]
  constructor(private db: Repository, private emit: (type: string, payload: unknown) => void) {}
  invalidate() { this.cache = undefined }
  notices() {
    if (this.cache) return this.cache
    const acknowledged = new Set(this.db.setting<string[]>(readKey, []))
    const notices: GoalNotice[] = []
    const savedRuns = this.db.workflowGoalNoticeRuns?.() ?? this.db.setting<WorkflowRun[]>('workflows.runs.v1', [])
    for (const run of savedRuns) {
      const { id, status, title, workspaceId, pauseReason } = run
      if (run.templateId !== 'builtin-goal-review' ||
        (status !== 'paused' && status !== 'completed' && status !== 'failed' && status !== 'interrupted')) continue
      const stamp = createHash('sha256').update(JSON.stringify([id,status,pauseReason,run.completedAt,
        run.nodes.map(n=>n.attempts.length),run.supplementaryInstructions?.length,run.policy])).digest('hex')
      if (!acknowledged.has(stamp)) notices.push({id,stamp,status,title,workspaceId,pauseReason})
    }
    return this.cache = notices.reverse()
  }
  acknowledge(id: string, stamp: unknown) {
    const read = this.db.setting<string[]>(readKey, [])
    if (!this.notices().some(item=>item.id===id && item.stamp===stamp)) throw new HttpError(409,'Goal notice changed. Refresh before dismissing it.')
    this.db.setSetting(readKey,[...read,stamp].slice(-2000))
    this.invalidate()
    this.emit('goal.read',{workflowId:id})
  }
}
