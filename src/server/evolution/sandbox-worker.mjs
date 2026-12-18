import { parentPort, workerData } from 'node:worker_threads'
import { performance } from 'node:perf_hooks'

// This code is evaluated only by QuickJS. Capture intrinsics before source runs,
// and retain the returned handles outside guest globals so source cannot replace
// the serializer. No JS functions or other host objects are bound into the VM.
const bootstrap = `(() => {
  const ownKeys = Reflect.ownKeys;
  const descriptor = Object.getOwnPropertyDescriptor;
  const prototype = Object.getPrototypeOf;
  const create = Object.create;
  const isArray = Array.isArray;
  const finite = Number.isFinite;
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  const objectPrototype = Object.prototype;
  const arrayPrototype = Array.prototype;
  const charCode = Function.prototype.call.bind(String.prototype.charCodeAt);
  const ErrorClass = Error;
  const fail = () => { throw new ErrorClass('Output must be bounded plain JSON'); };
  const serialize = (value) => {
    const ancestors = create(null);
    let nodes = 0, bytes = 0;
    const append = (text) => {
      for (let i = 0; i < text.length; i++) {
        const code = charCode(text, i);
        if (code < 128) bytes++;
        else if (code < 2048) bytes += 2;
        else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length && charCode(text, i + 1) >= 0xdc00 && charCode(text, i + 1) <= 0xdfff) { bytes += 4; i++; }
        else bytes += 3;
        if (bytes > 65536) fail();
      }
      return text;
    };
    const visit = (item, depth) => {
      if (depth > 16 || ++nodes > 65536) fail();
      if (item === null || typeof item === 'boolean' || typeof item === 'string') return append(stringify(item));
      if (typeof item === 'number') { if (!finite(item)) fail(); return append(stringify(item)); }
      if (typeof item !== 'object') fail();
      const array = isArray(item), proto = prototype(item);
      if (array ? proto !== arrayPrototype : proto !== objectPrototype && proto !== null) fail();
      for (let i = 0; i < depth; i++) if (ancestors[i] === item) fail();
      ancestors[depth] = item;
      const keys = ownKeys(item);
      if (array && keys.length !== item.length + 1) fail();
      let output = append(array ? '[' : '{'), count = 0;
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (typeof key !== 'string') fail();
        if (array && key === 'length') continue;
        if (array && key !== '' + count) fail();
        const field = descriptor(item, key);
        if (!field || !field.enumerable || !descriptor(field, 'value')) fail();
        if (count++) output += append(',');
        if (!array) output += append(stringify(key)) + append(':');
        output += visit(field.value, depth + 1);
      }
      delete ancestors[depth];
      return output + append(array ? ']' : '}');
    };
    return visit(value, 0);
  };
  return { parse, serialize };
})()`

let runtime, context, timedOut = false
const handles = []
let response
try {
  const [{ newQuickJSWASMModuleFromVariant }, { default: variant }] = await Promise.all([
    import('quickjs-emscripten-core'), import('@jitl/quickjs-wasmfile-release-sync'),
  ])
  const quickjs = await newQuickJSWASMModuleFromVariant(variant)
  runtime = quickjs.newRuntime()
  runtime.setMemoryLimit(16 * 1024 * 1024)
  runtime.setMaxStackSize(512 * 1024)
  const deadline = performance.now() + 1000
  runtime.setInterruptHandler(() => { timedOut ||= performance.now() >= deadline; return timedOut })
  // Proxy is unnecessary for pure JSON tools and would make inspecting returned
  // object descriptors invoke guest traps. Other language intrinsics stay local.
  context = runtime.newContext({ intrinsics: { BaseObjects: true, Date: true, Eval: true, StringNormalize: true, RegExp: true, JSON: true, MapSet: true, TypedArrays: true, Promise: true } })
  const hold = handle => { handles.push(handle); return handle }
  const unwrap = (result, phase) => {
    if (result.error) { result.error.dispose(); throw new Error(phase) }
    return hold(result.value)
  }
  const support = unwrap(context.evalCode(bootstrap, 'sandbox-bootstrap.js'), 'Sandbox initialization failed')
  const parse = hold(context.getProp(support, 'parse'))
  const serialize = hold(context.getProp(support, 'serialize'))
  const inputString = hold(context.newString(workerData.inputJson))
  const input = unwrap(context.callFunction(parse, context.undefined, inputString), 'Sandbox input is not valid JSON')
  unwrap(context.evalCode(workerData.source, 'capability.js', { type: 'global' }), 'Sandbox execution failed (invalid source, memory limit or runtime error)')
  const run = unwrap(context.evalCode('typeof run === "function" ? run : undefined', 'sandbox-entrypoint.js'), 'Sandbox run(input) entrypoint is unavailable')
  if (context.typeof(run) !== 'function') throw new Error('Sandbox source must define function run(input)')
  const output = unwrap(context.callFunction(run, context.undefined, input), 'Sandbox execution failed (runtime error or memory limit)')
  const encoded = unwrap(context.callFunction(serialize, context.undefined, output), 'Sandbox output must be bounded plain JSON (no promises, cycles, accessors, nonfinite values or excess depth)')
  if (context.typeof(encoded) !== 'string') throw new Error('Sandbox output is not valid JSON')
  const json = context.getString(encoded)
  if (Buffer.byteLength(json, 'utf8') > 65536) throw new Error('Sandbox output byte limit exceeded')
  // Promise brand checks must use the interpreter's internal tag: source can
  // replace a Promise's prototype with null and otherwise disguise it as {}.
  // The serializer has already rejected accessors/cycles and Proxy is disabled,
  // so traversing the same bounded shape cannot invoke arbitrary guest getters.
  const rejectPromises = (handle, shape) => {
    if (shape === null || typeof shape !== 'object') return
    const state = context.getPromiseState(handle)
    if (state.type !== 'fulfilled' || !state.notAPromise) {
      if (state.type === 'fulfilled') state.value.dispose()
      else if (state.type === 'rejected') state.error.dispose()
      throw new Error('Sandbox output must be JSON, not a Promise')
    }
    for (const key of Object.keys(shape)) {
      const child = context.getProp(handle, key)
      try { rejectPromises(child, shape[key]) } finally { child.dispose() }
    }
  }
  rejectPromises(output, JSON.parse(json))
  response = { ok: true, json }
} catch (error) {
  response = { ok: false, timedOut, error: timedOut ? 'Sandbox execution deadline exceeded (1 second)' : error instanceof Error ? error.message : 'Sandbox execution failed' }
} finally {
  try {
    for (let i = handles.length - 1; i >= 0; i--) if (handles[i].alive) handles[i].dispose()
    context?.dispose()
    runtime?.dispose()
  } catch { response = { ok: false, timedOut, error: 'Sandbox memory cleanup failed' } }
}
parentPort?.postMessage(response)
parentPort?.close()
