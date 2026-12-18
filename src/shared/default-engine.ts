import type { AppSettings, Engine } from './types.js'

export function chooseDefaultEngine(engines: Pick<Engine, 'id' | 'ready'>[], preference: AppSettings['defaultEngineId'] = 'auto'): string {
  if (preference !== 'auto' && preference !== 'local') return preference
  return ['openai', 'codex', 'claude', 'gemini', 'deepseek'].find(id => engines.some(engine => engine.id === id && engine.ready)) ?? 'openai'
}
