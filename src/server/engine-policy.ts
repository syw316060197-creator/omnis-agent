import type { DelegationEngineId, Engine, TaskKind } from '../shared/types.js'
import { HttpError } from './errors.js'

export function parseTaskKind(value: unknown): TaskKind | undefined {
  if (value === undefined) return undefined
  if (value !== 'conversation' && value !== 'coding' && value !== 'diagnostic' && value !== 'analysis') throw new HttpError(400, 'taskKind must be conversation, coding, diagnostic or analysis')
  return value
}
export function assertEngineTask(engine: Engine, kind: TaskKind | undefined): void {
  if ((kind === undefined || kind === 'conversation') && ['claude', 'gemini', 'deepseek'].includes(engine.id) && engine.capabilities.nativeChat !== true) throw new HttpError(422, '该原生工具尚未声明安全的普通对话能力 nativeChat。')
  if (kind === 'analysis' && !engine.capabilities.projectRead) throw new HttpError(422, '分析任务需要受控项目读取能力，请选择支持 projectRead 的模型引擎。')
  if (kind === 'coding' && (!engine.capabilities.fileWrite || !engine.capabilities.shellExec)) throw new HttpError(422, '编程任务需要文件写入和命令执行能力，请选择 Codex 引擎。')
  if (kind === 'diagnostic' && engine.id !== 'local') throw new HttpError(422, '诊断任务仅使用本地诊断引擎。')
  if (kind === 'conversation' && engine.id === 'local') throw new HttpError(422, '对话任务需要模型引擎，本地诊断不生成模型回复。')
}

const delegationIds: readonly DelegationEngineId[] = ['codex', 'claude', 'gemini', 'deepseek', 'openai']

export function parseDelegationEngines(value: unknown): DelegationEngineId[] {
  if (!Array.isArray(value) || value.length > delegationIds.length || value.some(id => typeof id !== 'string' || !delegationIds.includes(id as DelegationEngineId)) || new Set(value).size !== value.length) throw new HttpError(400, 'delegationEngines must be a unique list of codex, claude, gemini, deepseek or openai')
  return [...value] as DelegationEngineId[]
}

export function selectDelegationEngines(main: Engine, engines: readonly Engine[], allowed: readonly DelegationEngineId[]): DelegationEngineId[] {
  if (!main.ready) throw new HttpError(422, '自动委派的主工具当前不可用。')
  if (main.capabilities.textDelegation !== true) throw new HttpError(422, '主工具需要安全文本委派能力 textDelegation 才能自动委派。')
  const available = allowed.filter(id => id !== main.id && engines.some(engine => engine.id === id && engine.ready && engine.capabilities.textDelegation === true))
  if (!available.length) throw new HttpError(422, '自动委派至少需要一个其他已授权、可用且支持文本委派的工具。')
  return available
}
