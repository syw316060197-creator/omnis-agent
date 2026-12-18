export interface MemoryDirective { action: 'remember' | 'forget' | 'correct' | 'temporary' | 'restore'; scope: 'workspace' | 'personal'; text?: string; selector?: string }
const personalScope = /^(?:我的?个人偏好|个人偏好|所有项目|跨项目)/
function memorySelector(value: string): string { return value.replace(/^(?:我的?|这条|那条)?(?:记忆|个人偏好|项目约定)[：:，,\s]*/, '').replace(/[。！!]$/, '').trim() }

/** Only direct user instructions are interpreted. Quoted examples and questions stay ordinary chat. */
export function parseMemoryDirective(text: string): MemoryDirective | null {
  const value = text.trim()
  if (!value || value.length > 12000 || /[？?]/.test(value) || /(?:怎么|如何|什么|为什么|是否|能否|[吗呢][。！!]?$)/.test(value) || /^(?:不要|别|不必|不用|请勿)(?:记住|记下)/.test(value)) return null
  if (/[，,。；;]\s*(?:今天|现在|这次|本次|顺便|另外)(?:先|请|帮我|给我|写|生成|做|再)/.test(value)
    || /^(?:请)?(?:停用|停止使用)(?:自动整理|记忆整理员|记忆功能|记忆工具|记忆服务)/.test(value)) return null
  let match = /^(?:请)?(?:记住|记下来|记一下)(?:[：:，,\s]+)([\s\S]+)$/.exec(value)
  if (match) {
    const body = match[1]!.trim()
    if (!body || /^(?:比如|例如|假如|如果|[“”"'`])/.test(body)) return null
    if (/^(?:仅(?:这次|本次|本任务)|只(?:在|对)?(?:这次|本次|本任务)|这次|本次)/.test(body)) return { action: 'temporary', scope: 'workspace', text: body }
    return { action: 'remember', scope: personalScope.test(body) ? 'personal' : 'workspace', text: body }
  }
  // A durable writing/style preference is an instruction even without “记住”.
  // Recurring actions remain ordinary task/schedule requests.
  if (/^(?:请)?(?:以后|今后)(?:的)?[^，,。；;：:]{1,60}(?:按|采用|使用|统一用|都用|先写|先列|先说明|先给|保持)[\s\S]+$/.test(value)
    && !/(?:每天|每周|每月|每年|每隔|定时|提醒|定期|自动执行|运行任务|启动任务|停用任务)/.test(value)) return { action: 'remember', scope: 'workspace', text: value }
  if (/^(?:这个|当前|本)项目(?:以后|今后|以后都|的长期约定)[\s\S]+/.test(value) && !/(?:怎么|如何|什么|为什么|是否|能否|[吗呢]$)/.test(value)) return { action: 'remember', scope: 'workspace', text: value }
  match = /^(?:请)?(?:忘掉|忘记|停止使用|停用)(?:[：:，,\s]*)([\s\S]+)$/.exec(value)
  if (match && !/^(?:密码|如何|怎么|什么|[“”"'`])|了[。！!]?$/.test(match[1]!)
    && (!/^(?:请)?(?:停止使用|停用)/.test(value) || /(?:记忆|偏好|项目约定)/.test(match[1]!))) return { action: 'forget', scope: personalScope.test(match[1]!) ? 'personal' : 'workspace', selector: memorySelector(match[1]!) }
  match = /^(?:请)?(?:恢复记忆|撤回忘记|撤销忘记)(?:[：:，,\s]*)([\s\S]+)$/.exec(value)
  if (match) return { action: 'restore', scope: personalScope.test(match[1]!) ? 'personal' : 'workspace', selector: memorySelector(match[1]!) }
  match = /^(?:请)?(?:更正|纠正)(?:[：:，,\s]*)(.+?)(?:[，,]?改为|[，,]?更正为|[，,]?纠正为|[，,]?应为)[：:，,\s]*([\s\S]+)$/.exec(value)
  if (match && (/(?:记忆|偏好|项目约定)/.test(match[1]!) || /^(?:请)?(?:更正|纠正)[：:]/.test(value))) return { action: 'correct', scope: personalScope.test(match[1]!) ? 'personal' : 'workspace', selector: memorySelector(match[1]!), text: match[2]!.trim() }
  return null
}
