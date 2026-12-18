import type { Capability, CapabilityComparison, CapabilityDraft, InputSchema, JsonValue, Metric } from '../shared/evolution'

export interface ComparisonModelTarget { capabilityId: string; version: number; hash: string; profileId: string; model: string; baseUrl: string }
export interface ReplacementActivation { comparisonId: string; engineId: string; model: string; taskKind?: string }
export const comparisonLabels = { improved: '样本表现更好', equivalent: '样本表现持平', regressed: '候选有退化', insufficient: '证据不足' }
export const provenanceLabels = { observed: '已核实', configured: '配置值', unknown: '未知' }
export function replacementBlocker(item: Capability, comparison: CapabilityComparison, taskKind?: string): string {
  if (item.status === 'melted') return '该候选已停用，请创建新候选。'
  if (item.modelPolicies?.some(policy => policy.version === item.version && policy.hash === item.hash && policy.comparisonId === comparison.id && (!taskKind || !policy.taskKind || policy.taskKind === taskKind))) return '此范围已用过这次对照。可选择其他任务类别，或创建新候选。'
  if (item.status === 'archived') return '请先恢复已归档能力。'
  if (nativeApprovalBlocker(item)) return nativeApprovalBlocker(item)
  if (comparison.candidateId !== item.id || comparison.candidateVersion !== item.version || comparison.candidateHash !== item.hash || comparison.baselineId !== item.replacesId || comparison.baselineVersion !== item.replacesVersion) return '对照对应的版本已变化，请重新对照当前候选。'
  if (!['improved', 'equivalent'].includes(comparison.verdict)) return '对照未证明候选合格，保留原方法。'
  if (comparison.modelProvenance !== 'observed' || !comparison.engineId || !comparison.model) return '尚未核实实际模型，不能据此启用替代候选。'
  return ''
}

export const capabilityLabels = { draft: '草稿', active: '已启用', melted: '已熔化', archived: '已归档' }
export const feedbackLabels = { unrated: '尚未评价', accepted: '确认可用', corrected: '需要修正' }
export const jobLabels = { queued: '等待空闲', running: '生成中', completed: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断' }
export function nativeApprovalBlocker(item: Capability): string {
  return item.runtime === 'uv-python' && (!item.nativeApproval || item.nativeApproval.version !== item.version || item.nativeApproval.hash !== item.hash) ? '此原生版本尚未批准。阅读源码和主机访问风险后，明确批准当前版本。' : ''
}
export function capabilityGroups(items: Capability[]): { label: string; items: Capability[] }[] {
  return [{ label: '液态配方', items: items.filter(item => item.kind === 'skill' && item.status !== 'archived' && item.status !== 'draft') }, { label: '固态工具', items: items.filter(item => item.kind === 'tool' && item.status !== 'draft' && item.status !== 'archived') }, { label: '待审草稿', items: items.filter(item => item.status === 'draft') }, { label: '已归档', items: items.filter(item => item.status === 'archived') }].filter(group => group.items.length)
}
export function formatDuration(value: number | null | undefined): string { return value == null ? '未知' : `${Number(value.toFixed(1))} ms` }
export function formatMetric(metric: Metric): string {
  return `${metric.rate === null ? '未知' : `${Math.round(metric.rate * 1000) / 10}%`}（${metric.count} / ${metric.total}）`
}
export function promotionBlocker(item: Capability): string {
  if (item.kind !== 'tool') return '液态配方保存后即可按需读取。'
  if (item.replacesId) return '替代候选需先对照，再到“复用与演进”按模型范围启用。'
  if (item.status === 'archived') return '请先恢复已归档能力。'
  if (nativeApprovalBlocker(item)) return nativeApprovalBlocker(item)
  if (!item.validation) return '请先使用可信样本验证当前版本。'
  if (item.validation.hash !== item.hash) return '源码、结构或样本已更改，请重新验证当前版本。'
  if (!item.validation.results.length) return '至少需要一个用户用例或已确认的历史样本。'
  if (!item.validation.passed || item.validation.results.some(result => !result.passed)) return '验证尚未全部通过，请修订后重新验证。'
  return ''
}
export function parseJson(text: string, label: string, maxBytes = 65536): JsonValue {
  if (new TextEncoder().encode(text).byteLength > maxBytes) throw new Error(`${label}不能超过 ${maxBytes / 1024} KiB。`)
  let result: unknown
  try { result = JSON.parse(text) } catch { throw new Error(`${label}不是有效 JSON，请检查引号、逗号和括号。`) }
  function inspect(value: unknown, depth: number): void {
    if (depth > 16) throw new Error(`${label}嵌套不能超过 16 层。`)
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error(`${label}只能使用有限数值。`)
    if (value && typeof value === 'object') for (const item of Object.values(value)) inspect(item, depth + 1)
  }
  inspect(result, 0)
  return result as JsonValue
}
export interface DraftFields { name: string; summary: string; kind: 'skill' | 'tool'; runtime?: 'quickjs' | 'uv-python'; skillMarkdown: string; source: string; schema: string; tests: string }
export function parseDraftFields(fields: DraftFields): Omit<CapabilityDraft, 'workspaceId'> {
  if (!fields.name.trim()) throw new Error('请填写能力名称。')
  const valueBytes = fields.runtime === 'uv-python' ? 262144 : 65536
  const parsed = parseJson(fields.tests || '[]', '测试用例', 1024 * 1024)
  if (!Array.isArray(parsed) || parsed.length > 20) throw new Error('测试用例必须是最多 20 项的 JSON 数组。')
  const tests = parsed.map(item => {
    if (!item || Array.isArray(item) || typeof item !== 'object' || typeof item.name !== 'string' || !item.name.trim() || !Object.hasOwn(item, 'input') || !Object.hasOwn(item, 'expected') || Object.keys(item).some(key => !['name', 'input', 'expected'].includes(key))) throw new Error('每个用户测试仅包含 name、input、expected 字段；历史来源由服务验证。')
    if (['input', 'expected'].some(key => new TextEncoder().encode(JSON.stringify(item[key])).length > valueBytes)) throw new Error(`每个测试的输入 / 预期结果不能超过 ${valueBytes / 1024} KiB。`)
    return { name: item.name.trim(), input: item.input, expected: item.expected }
  })
  const draft: Omit<CapabilityDraft, 'workspaceId'> = { name: fields.name.trim(), summary: fields.summary.trim(), kind: fields.kind, skillMarkdown: fields.skillMarkdown, tests }
  if (fields.kind === 'tool') {
    if (fields.runtime && !['quickjs', 'uv-python'].includes(fields.runtime)) throw new Error('不支持这个运行时。')
    const schema = parseJson(fields.schema, '输入结构')
    if (!schema || Array.isArray(schema) || typeof schema !== 'object' || !['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'].includes(String(schema.type))) throw new Error('输入结构需要受支持的 type。可用类型：object、array、string、number、integer、boolean、null。')
    if (!fields.source.trim()) throw new Error(fields.runtime === 'uv-python' ? '请填写通过标准输入读取 JSON、输出一个 JSON 结果的 Python 源码。' : '请填写定义 function run(input) 的 JavaScript 源码。')
    if (new TextEncoder().encode(fields.source).length > valueBytes) throw new Error(`源码不能超过 ${valueBytes / 1024} KiB。`)
    draft.source = fields.source; draft.inputSchema = schema as unknown as InputSchema
    if (fields.runtime) draft.runtime = fields.runtime
  }
  return draft
}
