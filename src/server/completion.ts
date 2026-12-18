/** Bounded Chat Completions decoder; transport completion is not model completion. */
function decodeUtf8(decoder: TextDecoder, input: Uint8Array | undefined, stream: boolean, allowMalformed: boolean): string | null {
  try { return decoder.decode(input, { stream }) }
  catch (error) { if (allowMalformed) return null; throw error }
}

export async function readCompletion(response: Response, limit: number, onDelta?: (text: string) => void, onToolActivity?: () => void): Promise<{ json: any; bytes: number; invalidJson?: boolean }> {
  if (!response.body) throw new Error('API returned no response body')
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true })
  const streaming = response.ok && /(?:^|;)\s*text\/event-stream(?:;|$)/i.test(response.headers.get('content-type') ?? '')
  let bytes = 0, pending = '', data: string[] = [], eventChars = 0, text = '', finished = false, doneMarker = false, finishReason: string | null = null, usage: unknown
  let observedModel: string | undefined, modelChanged = false
  const calls = new Map<number, { id: string; type: string; function: { name: string; arguments: string } }>()
  const accept = () => {
    if (!data.length) return
    const raw = data.join('\n'); data = []; eventChars = 0
    if (raw === '[DONE]') { doneMarker = true; return }
    if (doneMarker) throw new Error('API stream contains data after completion')
    let event: any
    try { event = JSON.parse(raw) } catch { throw new Error('API stream returned invalid JSON') }
    if (event?.error) throw new Error('Conversational API reported a stream error')
    if (event?.usage) usage = event.usage
    if (typeof event?.model === 'string' && event.model.trim()) {
      const model = event.model.trim()
      if (model.length > 200 || /[\x00-\x1f\x7f]/.test(model) || (observedModel && observedModel !== model)) modelChanged = true
      else observedModel = model
    }
    if (!Array.isArray(event?.choices)) throw new Error('API stream returned invalid choices')
    for (const choice of event.choices) {
      if (choice.index !== undefined && choice.index !== 0) continue
      const delta = choice.delta ?? {}
      if (finished && (delta.content || delta.tool_calls?.length)) throw new Error('API stream continued after finish')
      if (delta.content != null) {
        if (typeof delta.content !== 'string') throw new Error('API stream returned invalid text')
        text += delta.content
        if (text.length > 131072) throw new Error('Conversational response output limit exceeded')
        if (delta.content) onDelta?.(delta.content)
      }
      if (delta.tool_calls != null) {
        if (!Array.isArray(delta.tool_calls)) throw new Error('API stream returned invalid tool calls')
        if (delta.tool_calls.length) onToolActivity?.()
        for (const fragment of delta.tool_calls) {
          const index = fragment?.index
          if (!Number.isInteger(index) || index < 0 || index >= 16) throw new Error('API stream tool call limit exceeded')
          let call = calls.get(index)
          if (!call) { call = { id: '', type: '', function: { name: '', arguments: '' } }; calls.set(index, call) }
          for (const key of ['id', 'type'] as const) if (fragment[key] != null) {
            if (typeof fragment[key] !== 'string') throw new Error('API stream returned invalid tool metadata')
            call[key] += fragment[key]
            if (call[key].length > 200) throw new Error('API stream tool metadata limit exceeded')
          }
          for (const key of ['name', 'arguments'] as const) if (fragment.function?.[key] != null) {
            if (typeof fragment.function[key] !== 'string') throw new Error('API stream returned invalid tool arguments')
            call.function[key] += fragment.function[key]
            if (call.function[key].length > (key === 'name' ? 200 : 786432)) throw new Error('API stream tool argument limit exceeded')
          }
        }
      }
      if (choice.finish_reason != null) {
        if (typeof choice.finish_reason !== 'string' || finished) throw new Error('API stream returned invalid finish reason')
        finished = true; finishReason = choice.finish_reason
      }
    }
  }
  const line = (value: string) => {
    if (!value) accept()
    else if (value.startsWith('data:')) {
      const part = value.slice(5).replace(/^ /, '')
      eventChars += part.length + 1
      if (eventChars > 1048576 || data.length >= 4096) throw new Error('API stream event limit exceeded')
      data.push(part)
    }
  }
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      bytes += part.value.byteLength
      if (bytes > limit) throw new Error('API response output limit exceeded')
      const decoded = decodeUtf8(decoder, part.value, true, !response.ok)
      if (decoded === null) { await reader.cancel().catch(() => {}); return { json: null, bytes, invalidJson: true } }
      pending += decoded
      if (streaming) {
        let end: number
        while ((end = pending.indexOf('\n')) >= 0) { line(pending.slice(0, end).replace(/\r$/, '')); pending = pending.slice(end + 1) }
      }
    }
    const finalText = decodeUtf8(decoder, undefined, false, !response.ok)
    if (finalText === null) return { json: null, bytes, invalidJson: true }
    pending += finalText
    if (!streaming) {
      try { return { json: JSON.parse(pending), bytes } }
      catch {
        if (!response.ok) return { json: null, bytes, invalidJson: true }
        throw new Error('Conversational API returned invalid JSON')
      }
    }
    if (pending) line(pending.replace(/\r$/, ''))
    accept()
    if (!finished || !doneMarker) throw new Error('API stream ended incomplete without a final finish marker')
    if (!['stop', 'tool_calls', 'length'].includes(finishReason!)) throw new Error(`API stream stopped with ${finishReason}`)
    if (calls.size && finishReason !== 'tool_calls') throw new Error('API stream tool calls ended without tool_calls finish')
    return { json: { ...(!modelChanged && observedModel ? { model: observedModel } : {}), choices: [{ message: { content: text, ...(calls.size ? { tool_calls: [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call) } : {}) }, finish_reason: finishReason }], usage }, bytes }
  } catch (error) { await reader.cancel().catch(() => {}); throw error }
  finally { reader.releaseLock() }
}

/** Bounded Responses API decoder. A streaming response is successful only after response.completed. */
export async function readResponses(response: Response, limit: number, onDelta?: (text: string) => void, onToolActivity?: () => void): Promise<{ json: any; bytes: number; invalidJson?: boolean }> {
  if (!response.body) throw new Error('API returned no response body')
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true })
  const streaming = response.ok && /(?:^|;)\s*text\/event-stream(?:;|$)/i.test(response.headers.get('content-type') ?? '')
  let bytes = 0, pending = '', data: string[] = [], eventChars = 0, eventName = '', text = '', completed = false, result: any

  const normalize = (value: any) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Responses API returned an invalid response')
    if (value.status === undefined) throw new Error('Responses API response omitted its status')
    if (value.status !== 'completed') throw new Error(`Responses API returned an ${String(value.status)} response`)
    const output = Array.isArray(value.output) ? value.output : []
    const textParts: string[] = [], calls: any[] = []
    for (const item of output) {
      if (!item || typeof item !== 'object') continue
      if (item.type === 'message' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part?.type === 'output_text' && typeof part.text === 'string') textParts.push(part.text)
          else if (part?.type === 'refusal' && typeof part.refusal === 'string') textParts.push(part.refusal)
        }
      }
      if (item.type === 'function_call') {
        if (calls.length >= 16) throw new Error('API tool call limit exceeded')
        calls.push({ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } })
      }
    }
    if (!textParts.length && typeof value.output_text === 'string') textParts.push(value.output_text)
    if (!textParts.length && text) textParts.push(text)
    const observed = value.usage
    return {
      ...value,
      choices: [{ message: { content: textParts.length ? textParts.join('') : null, ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: calls.length ? 'tool_calls' : value.status === 'incomplete' ? 'length' : 'stop' }],
      usage: observed ? { prompt_tokens: observed.input_tokens, completion_tokens: observed.output_tokens, prompt_tokens_details: { cached_tokens: observed.input_tokens_details?.cached_tokens } } : undefined,
    }
  }
  const accept = () => {
    if (!data.length) return
    const raw = data.join('\n'); data = []; eventChars = 0
    if (raw === '[DONE]') return
    let event: any
    try { event = JSON.parse(raw) } catch { throw new Error('Responses API stream returned invalid JSON') }
    const type = typeof event?.type === 'string' ? event.type : eventName
    if (type === 'error' || type === 'response.failed') throw new Error('Responses API reported a stream error')
    if (type === 'response.incomplete') throw new Error('Responses API returned an incomplete response')
    if (type === 'response.output_text.delta') {
      if (completed || typeof event.delta !== 'string') throw new Error('Responses API stream returned invalid text')
      text += event.delta
      if (text.length > 131072) throw new Error('Conversational response output limit exceeded')
      if (event.delta) onDelta?.(event.delta)
    }
    if (type === 'response.output_item.added' && event.item?.type === 'function_call') onToolActivity?.()
    if (type === 'response.completed') {
      if (completed) throw new Error('Responses API stream completed more than once')
      if (!event.response || typeof event.response !== 'object') throw new Error('Responses API stream completed without a response')
      result = event.response
      completed = true
    }
  }
  const line = (value: string) => {
    if (!value) { accept(); eventName = ''; return }
    if (value.startsWith(':')) return
    if (value.startsWith('event:')) eventName = value.slice(6).trim()
    else if (value.startsWith('data:')) {
      const part = value.slice(5).replace(/^ /, '')
      eventChars += part.length + 1
      if (eventChars > 1048576 || data.length >= 4096) throw new Error('API stream event limit exceeded')
      data.push(part)
    }
  }
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      bytes += part.value.byteLength
      if (bytes > limit) throw new Error('API response output limit exceeded')
      const decoded = decodeUtf8(decoder, part.value, true, !response.ok)
      if (decoded === null) { await reader.cancel().catch(() => {}); return { json: null, bytes, invalidJson: true } }
      pending += decoded
      if (streaming) {
        let end: number
        while ((end = pending.indexOf('\n')) >= 0) { line(pending.slice(0, end).replace(/\r$/, '')); pending = pending.slice(end + 1) }
      }
    }
    const finalText = decodeUtf8(decoder, undefined, false, !response.ok)
    if (finalText === null) return { json: null, bytes, invalidJson: true }
    pending += finalText
    if (!streaming) {
      let parsed: any
      try { parsed = JSON.parse(pending) }
      catch {
        if (!response.ok) return { json: null, bytes, invalidJson: true }
        throw new Error('Responses API returned invalid JSON')
      }
      if (!response.ok) return { json: parsed, bytes }
      return { json: normalize(parsed), bytes }
    }
    if (pending) line(pending.replace(/\r$/, ''))
    accept()
    if (!completed) throw new Error('Responses API stream ended without a completed response')
    return { json: normalize(result), bytes }
  } catch (error) { await reader.cancel().catch(() => {}); throw error }
  finally { reader.releaseLock() }
}
