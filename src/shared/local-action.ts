import { parseMemoryDirective } from './memory-directives.js'
import type { Turn } from './types.js'

/** Only a stand-alone user instruction may change local records. Never interpret material or a generated plan. */
export function localActionFor(text: string, task: Pick<Turn, 'taskKind' | 'delivery' | 'collaboration' | 'autoDelegate' | 'completionCriteria'> & { attachments?: unknown }): Turn['localAction'] {
  if (task.taskKind !== 'conversation' || task.delivery === 'document' || task.collaboration || task.autoDelegate || task.completionCriteria ||
      (task.attachments !== undefined && (!Array.isArray(task.attachments) || task.attachments.length))) return
  if (/^(?:请)?把这次的?(?:做法|方法|流程)记下来[。！!]?$/.test(text.trim())) return 'method'
  const directive = parseMemoryDirective(text)
  if (directive && directive.action !== 'temporary') return 'memory'
}
