/**
 * dsh-router 通用供应商运行时（dsh-supplier-bundle）。
 *
 * 放法：和 providers.json 一起放进 `~/.dsh/profiles/<profile>/suppliers/`，
 * 同目录还需要一个内容为 `{ "type": "module" }` 的 package.json（本目录自带）。
 * 供应商增删只改 providers.json，本文件不用动。
 *
 * 本文件不含任何账号信息；providers.json 里也不要写 API key 的值
 * （只写 apiKeyEnv 的环境变量名），key 由供应商详情页的 CredentialStore 管。
 *
 * dsh-router 供应商页的「添加供应商」按钮会自动把本文件落到缺它的 profile。
 */
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const config = require('./providers.json')

const HEADER_TIMEOUT_MS = 120000
const DEFAULT_MODEL_TIMEOUT_MS = 15000
const DEFAULT_PROBE_TIMEOUT_MS = 10000
const DEFAULT_CHAT_TIMEOUT_MS = 15000
const DEFAULT_CONTEXT_LENGTH_K = 300

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

// base 配错（例如漏了 /v1）时，很多网关会把前端 SPA 当 API 路由返回：HTTP 200 + <!doctype html>。
// 200 会被当成"上游可用"，随后 SSE 解析器在 HTML 里找不到 response.completed，
// 最终报成「stream ended before a completion event」，排查时会完全误导方向。这里拦一道。
function isHtmlResponse(response) {
  const type = (response?.headers?.get?.('content-type') ?? '').toLowerCase()
  return type.includes('text/html')
}

function stateForStatus(status, body = '') {
  return status === 429
    ? 'rate_limit'
    : status === 401
      ? 'session_dead'
      : status === 403
        // 403 里"区域/地区限制"（This model is not available in your region）不是账号失效，
        // 冷 30 分钟的 session_dead 纯属白等；restricted 只冷 2 分钟。
        ? /region|not available in your region|地区|区域|地域/.test(body)
          ? 'restricted'
          : 'session_dead'
        : status === 404
          ? 'unavailable'
          : 'unknown'
}

function objectOf(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

function linkedRequestSignal(parentSignal, timeoutMs, timeoutMessage) {
  const controller = new AbortController()
  const onAbort = () => controller.abort(parentSignal?.reason ?? new Error('request aborted'))
  if (parentSignal?.aborted) onAbort()
  else parentSignal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => {
    const error = new Error(timeoutMessage)
    error.name = 'TimeoutError'
    controller.abort(error)
  }, timeoutMs)
  return {
    signal: controller.signal,
    clearTimer: () => clearTimeout(timer),
    cleanup: () => {
      clearTimeout(timer)
      parentSignal?.removeEventListener('abort', onAbort)
    },
  }
}

async function fetchUntilHeaders(url, init, label, parentSignal, bindSignalToBody = false) {
  const linked = linkedRequestSignal(parentSignal, HEADER_TIMEOUT_MS, `${label} upstream response headers timed out after ${HEADER_TIMEOUT_MS}ms`)
  let response
  try {
    response = await fetch(url, { ...init, signal: linked.signal })
  } catch (error) {
    linked.cleanup()
    throw error
  }
  if (bindSignalToBody && response.body) {
    return new Response(linkedBody(response.body, linked), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
  }
  linked.cleanup()
  return response
}

function linkedBody(body, linked) {
  if (!body) {
    linked.cleanup()
    return null
  }
  const reader = body.getReader()
  return new ReadableStream({
    async pull(controller) {
      try {
        const result = await reader.read()
        if (result.done) {
          linked.cleanup()
          controller.close()
        } else {
          controller.enqueue(result.value)
        }
      } catch (error) {
        linked.cleanup()
        controller.error(error)
      }
    },
    async cancel(reason) {
      linked.cleanup()
      await reader.cancel(reason)
    },
  })
}

function nativeResponsesBody(rawBody, model, stream) {
  const parsed = JSON.parse(rawBody)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('body must be an object')
  return JSON.stringify({ ...parsed, model, stream })
}

async function requestNativeResponses({ spec, headers, body, signal, stream }) {
  const label = spec.id
  const linked = linkedRequestSignal(signal, HEADER_TIMEOUT_MS, `${label} upstream response headers timed out after ${HEADER_TIMEOUT_MS}ms`)
  let upstream
  try {
    upstream = await fetch(spec.responsesUrl ?? `${spec.base}/responses`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(stream ? { Accept: 'text/event-stream' } : {}),
        ...headers,
      },
      body,
      signal: linked.signal,
    })
  } catch (error) {
    linked.cleanup()
    throw error
  }
  linked.clearTimer()

  if (upstream.status < 200 || upstream.status >= 300) {
    try {
      const text = await upstream.text().catch(() => '')
      return { ok: false, state: stateForStatus(upstream.status, text), message: `upstream ${upstream.status}: ${text.slice(0, 120)}` }
    } finally {
      linked.cleanup()
    }
  }
  if (isHtmlResponse(upstream)) {
    try { await upstream.body?.cancel() } catch {}
    linked.cleanup()
    return {
      ok: false,
      state: 'unavailable',
      message: `${label} Responses 路由返回 HTML 而非 API 响应：${spec.responsesUrl ?? `${spec.base}/responses`}（base 是否漏了 /v1？）`,
    }
  }
  if (stream) {
    const bodyStream = linkedBody(upstream.body, linked)
    return bodyStream
      ? { ok: true, stream: bodyStream }
      : { ok: false, state: 'transport', message: `${label} upstream: empty stream body` }
  }
  try {
    const text = await upstream.text().catch(() => '')
    return text
      ? { ok: true, status: upstream.status, body: text }
      : { ok: false, state: 'transport', message: `${label} upstream: empty body` }
  } finally {
    linked.cleanup()
  }
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) {
    if (content == null) return ''
    throw new Error('unsupported non-text message content')
  }
  return content.map((part) => {
    if (typeof part === 'string') return part
    const item = objectOf(part)
    if (typeof item?.text === 'string') return item.text
    throw new Error(`unsupported message content part: ${String(item?.type ?? 'unknown')}`)
  }).filter(Boolean).join('\n\n')
}

function responseContent(content, role) {
  if (typeof content === 'string') {
    return content ? [{ type: role === 'assistant' ? 'output_text' : 'input_text', text: content }] : []
  }
  if (!Array.isArray(content)) return []
  return content.flatMap((part) => {
    const item = objectOf(part)
    if (!item) return []
    if (typeof item.text === 'string') return [{ type: role === 'assistant' ? 'output_text' : 'input_text', text: item.text }]
    const image = objectOf(item.image_url)
    if ((item.type === 'image_url' || image) && typeof (image?.url ?? item.image_url) === 'string') {
      if (role !== 'user') throw new Error('image content is only supported in user messages')
      return [{ type: 'input_image', image_url: image?.url ?? item.image_url, ...(image?.detail ? { detail: image.detail } : {}) }]
    }
    throw new Error(`unsupported Chat content part: ${String(item.type ?? 'unknown')}`)
  })
}

function mapChatRequest(rawBody, model, effort) {
  const chat = JSON.parse(rawBody)
  if (!chat || typeof chat !== 'object' || Array.isArray(chat)) throw new Error('Chat request body must be an object')
  const input = []
  const instructions = []
  for (const rawMessage of Array.isArray(chat.messages) ? chat.messages : []) {
    const message = objectOf(rawMessage)
    if (!message) continue
    const role = typeof message.role === 'string' ? message.role : 'user'
    if (role === 'system' || role === 'developer') {
      const text = textOf(message.content)
      if (text) instructions.push(text)
      continue
    }
    if (role === 'tool') {
      input.push({ type: 'function_call_output', call_id: String(message.tool_call_id ?? ''), output: textOf(message.content) })
      continue
    }
    const responseRole = role === 'assistant' ? 'assistant' : 'user'
    const content = responseContent(message.content, responseRole)
    if (content.length) input.push({ type: 'message', role: responseRole, content })
    if (responseRole === 'assistant') {
      for (const rawCall of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        const call = objectOf(rawCall)
        const fn = objectOf(call?.function)
        if (!call || !fn || typeof fn.name !== 'string') continue
        const args = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {})
        input.push({ type: 'function_call', call_id: String(call.id ?? ''), name: fn.name, arguments: args })
      }
    }
  }

  const out = { model, input, stream: true, store: false }
  if (instructions.length) out.instructions = instructions.join('\n\n')
  for (const key of ['temperature', 'top_p', 'parallel_tool_calls', 'service_tier', 'metadata', 'prompt_cache_key', 'safety_identifier', 'truncation']) {
    if (chat[key] !== undefined) out[key] = chat[key]
  }
  const maxTokens = chat.max_completion_tokens ?? chat.max_tokens
  if (maxTokens !== undefined) out.max_output_tokens = maxTokens
  let reasoning = objectOf(chat.reasoning) ? { ...chat.reasoning } : undefined
  const selectedEffort = effort !== 'auto' && effort !== '' && effort !== 'none' && effort !== 'off'
    ? effort
    : (chat.reasoning_effort && effort !== 'none' && effort !== 'off' ? chat.reasoning_effort : undefined)
  if (effort === 'none' || effort === 'off') reasoning = undefined
  else if (selectedEffort) reasoning = { ...(reasoning ?? {}), effort: selectedEffort }
  if (reasoning && Object.keys(reasoning).length) out.reasoning = reasoning

  if (Array.isArray(chat.tools)) {
    const tools = chat.tools.flatMap((rawTool) => {
      const tool = objectOf(rawTool)
      const fn = objectOf(tool?.function) ?? tool
      if (typeof fn?.name !== 'string') return []
      return [{ type: 'function', name: fn.name, ...(typeof fn.description === 'string' ? { description: fn.description } : {}), parameters: fn.parameters ?? { type: 'object', properties: {} }, ...(fn.strict === undefined ? {} : { strict: fn.strict }) }]
    })
    if (tools.length) out.tools = tools
  }
  if (chat.tool_choice !== undefined) {
    const choice = objectOf(chat.tool_choice)
    if (choice && (choice.function || choice.name)) {
      const fn = objectOf(choice.function) ?? choice
      if (typeof fn.name === 'string') out.tool_choice = { type: 'function', name: fn.name }
    } else if (['auto', 'none', 'required'].includes(chat.tool_choice)) out.tool_choice = chat.tool_choice
  }
  if (objectOf(chat.text)) out.text = chat.text
  else if (objectOf(chat.response_format)) {
    const format = chat.response_format
    if (format.type === 'json_object') out.text = { format: { type: 'json_object' } }
    else if (format.type === 'json_schema' && objectOf(format.json_schema)) {
      const schema = format.json_schema
      out.text = { format: { type: 'json_schema', name: schema.name ?? 'response', schema: schema.schema ?? {}, ...(schema.strict === undefined ? {} : { strict: schema.strict }) } }
    }
  }
  return out
}

function chatChunk(meta, delta, finishReason = null, usage) {
  const chunk = {
    id: meta.id,
    object: 'chat.completion.chunk',
    created: meta.created,
    model: meta.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }
  if (usage) {
    chunk.choices = []
    chunk.usage = {
      prompt_tokens: Number(usage.input_tokens) || 0,
      completion_tokens: Number(usage.output_tokens) || 0,
      total_tokens: (Number(usage.input_tokens) || 0) + (Number(usage.output_tokens) || 0),
    }
  }
  return `data: ${JSON.stringify(chunk)}\n\n`
}

function parseSseFrame(frame) {
  let event = ''
  const data = []
  for (const line of frame.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    let value = colon < 0 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') event = value
    else if (field === 'data') data.push(value)
  }
  return { event, data: data.join('\n') }
}

function responsesToChatStream(upstream, model, providerLabel = '') {
  const reader = upstream.getReader()
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const meta = { id: `chatcmpl-${Date.now().toString(36)}`, created: Math.floor(Date.now() / 1000), model }
  const toolIndices = new Map()
  const toolSlots = new Map()
  const queue = []
  let buffer = ''
  let cancelled = false
  let terminal = false
  let completed = false
  let emittedContent = false
  let textDeltaSeen = false
  let reasoningDeltaSeen = false
  let nextToolIndex = 0
  let usage
  let streamError

  const emit = (data) => { if (data) queue.push(encoder.encode(data)) }
  const finish = (reason = 'stop') => {
    if (terminal) return
    terminal = true
    emit(chatChunk(meta, {}, reason))
    if (usage) emit(chatChunk(meta, {}, null, usage))
    emit('data: [DONE]\n\n')
  }
  const fail = (message) => {
    const error = new Error(message || 'Responses stream failed')
    if (!emittedContent) {
      terminal = true
      streamError = error
      return
    }
    emit(`data: ${JSON.stringify({ error: { message: error.message, type: 'api_error' } })}\n\n`)
    finish('error')
  }
  const chatToolIndex = (sourceIndex) => {
    if (!toolIndices.has(sourceIndex)) toolIndices.set(sourceIndex, nextToolIndex++)
    return toolIndices.get(sourceIndex)
  }
  const startTool = (sourceIndex, item = {}) => {
    const index = chatToolIndex(sourceIndex)
    let slot = toolSlots.get(index)
    if (!slot) {
      slot = { argsDeltaSeen: false }
      toolSlots.set(index, slot)
    }
    if (!slot.started) {
      slot.started = true
      slot.id = typeof item.call_id === 'string' && item.call_id ? item.call_id : (item.id || `call_${index}`)
      slot.name = typeof item.name === 'string' ? item.name : ''
      emit(chatChunk(meta, { tool_calls: [{ index, id: slot.id, type: 'function', function: { name: slot.name, arguments: '' } }] }))
      emittedContent = true
      const args = typeof item.arguments === 'string' ? item.arguments : ''
      if (args) {
        slot.argsDeltaSeen = true
        emit(chatChunk(meta, { tool_calls: [{ index, function: { arguments: args } }] }))
      }
    }
    return { index, slot }
  }
  const processFrame = (raw) => {
    const frame = parseSseFrame(raw)
    if (!frame.data) return
    if (frame.data === '[DONE]') {
      if (completed) finish('stop')
      else fail(`${providerLabel ? `${providerLabel} ` : ''}Responses stream ended before response.completed`)
      return
    }
    let payload
    try { payload = JSON.parse(frame.data) } catch { return }
    const type = typeof payload.type === 'string' ? payload.type : frame.event
    if (type === 'response.output_text.delta') {
      if (typeof payload.delta === 'string' && payload.delta) {
        textDeltaSeen = true
        emittedContent = true
        emit(chatChunk(meta, { content: payload.delta }))
      }
    } else if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
      if (typeof payload.delta === 'string' && payload.delta) {
        reasoningDeltaSeen = true
        emittedContent = true
        emit(chatChunk(meta, { reasoning_content: payload.delta }))
      }
    } else if (type === 'response.output_item.added' || type === 'response.output_item.done') {
      const item = objectOf(payload.item)
      if (item?.type === 'function_call') {
        const sourceIndex = Number.isInteger(payload.output_index) ? payload.output_index : nextToolIndex
        const { index, slot } = startTool(sourceIndex, item)
        const args = typeof item.arguments === 'string' ? item.arguments : ''
        if (type.endsWith('.done') && args && !slot.argsDeltaSeen) {
          slot.argsDeltaSeen = true
          emit(chatChunk(meta, { tool_calls: [{ index, function: { arguments: args } }] }))
        }
      }
    } else if (type === 'response.function_call_arguments.delta') {
      const delta = typeof payload.delta === 'string' ? payload.delta : ''
      if (delta) {
        const sourceIndex = Number.isInteger(payload.output_index) ? payload.output_index : nextToolIndex
        const { index, slot } = startTool(sourceIndex, { call_id: payload.call_id, id: payload.item_id, name: payload.name })
        slot.argsDeltaSeen = true
        emittedContent = true
        emit(chatChunk(meta, { tool_calls: [{ index, function: { arguments: delta } }] }))
      }
    } else if (type === 'response.completed' || type === 'response.incomplete') {
      const response = objectOf(payload.response) ?? payload
      completed = true
      const output = Array.isArray(response.output) ? response.output : []
      output.forEach((rawItem, sourceIndex) => {
        const item = objectOf(rawItem)
        if (!item) return
        if (item.type === 'message' && !textDeltaSeen) {
          for (const part of Array.isArray(item.content) ? item.content : []) {
            const text = objectOf(part)?.text
            if (typeof text === 'string' && text) { emit(chatChunk(meta, { content: text })); emittedContent = true }
          }
        } else if (item.type === 'reasoning' && !reasoningDeltaSeen) {
          for (const part of Array.isArray(item.summary) ? item.summary : []) {
            const text = objectOf(part)?.text
            if (typeof text === 'string' && text) { emit(chatChunk(meta, { reasoning_content: text })); emittedContent = true }
          }
        } else if (item.type === 'function_call') {
          const { index, slot } = startTool(sourceIndex, item)
          const args = typeof item.arguments === 'string' ? item.arguments : ''
          if (args && !slot.argsDeltaSeen) {
            slot.argsDeltaSeen = true
            emit(chatChunk(meta, { tool_calls: [{ index, function: { arguments: args } }] }))
          }
        }
      })
      usage = objectOf(response.usage)
      if (response.status === 'failed') { fail(objectOf(response.error)?.message ?? 'Responses request failed'); return }
      const incomplete = objectOf(response.incomplete_details)
      const reason = response.status === 'incomplete'
        ? incomplete?.reason === 'content_filter' ? 'content_filter' : 'length'
        : output.some((item) => objectOf(item)?.type === 'function_call') ? 'tool_calls' : 'stop'
      finish(reason)
    } else if (type === 'response.failed' || type === 'error') {
      const error = objectOf(payload.error) ?? objectOf(objectOf(payload.response)?.error)
      fail(typeof error?.message === 'string' ? error.message : (typeof payload.message === 'string' ? payload.message : 'Responses request failed'))
    }
  }

  const release = () => { try { reader.releaseLock() } catch {} }
  return new ReadableStream({
    async pull(controller) {
      if (cancelled) return
      try {
        while (!queue.length && !terminal && !streamError) {
          const { done, value } = await reader.read()
          if (done) {
            buffer += decoder.decode()
            const parts = buffer.split(/\r?\n\r?\n/)
            buffer = ''
            for (const part of parts) if (part.trim()) processFrame(part)
            if (!terminal && !streamError) fail(`${providerLabel ? `${providerLabel} ` : ''}Responses stream ended before response.completed`)
            release()
            break
          }
          buffer += decoder.decode(value, { stream: true })
          let match
          while ((match = /\r?\n\r?\n/.exec(buffer))) {
            const frame = buffer.slice(0, match.index)
            buffer = buffer.slice(match[0].length + match.index)
            processFrame(frame)
            if (terminal || streamError || cancelled) break
          }
        }
        if (streamError) { controller.error(streamError); release(); return }
        if (queue.length && !cancelled) controller.enqueue(queue.shift())
        if (terminal && queue.length === 0 && !cancelled) controller.close()
      } catch (error) {
        if (!cancelled) {
          fail(messageOf(error))
          if (streamError) controller.error(streamError)
          else if (queue.length) controller.enqueue(queue.shift())
          if (terminal && queue.length === 0) controller.close()
        }
        release()
      }
    },
    async cancel(reason) {
      cancelled = true
      try { await reader.cancel(reason) } catch {}
      release()
    },
  })
}

function modelListFromPayload(payload, spec) {
  const raw = spec.modelPayload === 'array-or-data'
    ? (Array.isArray(payload) ? payload : payload?.data ?? [])
    : payload.data ?? []
  if (!Array.isArray(raw)) throw new TypeError('model list payload is not an array')
  const filter = spec.modelFilter ? new RegExp(spec.modelFilter) : undefined
  const seen = spec.dedupeModels ? new Set() : undefined
  const models = []
  for (const model of raw) {
    if (!model?.id) continue
    if (filter?.test(model.id) || (spec.dedupeModels && seen.has(model.id))) continue
    if (spec.dedupeModels) seen.add(model.id)
    let contextLength = DEFAULT_CONTEXT_LENGTH_K
    if (spec.modelNormalize === 'codex-window') {
      const rawContext = model.context_window ?? model.context_length ?? model.max_context_length ?? model.limit?.context
      contextLength = typeof rawContext === 'number' && Number.isFinite(rawContext) && rawContext > 0
        ? Math.min(Math.round(rawContext / 1000), DEFAULT_CONTEXT_LENGTH_K)
        : DEFAULT_CONTEXT_LENGTH_K
    }
    models.push({
      id: model.id,
      context_length: contextLength,
      ...(spec.modelFlags === 'opencode-free' ? { free: model.id.endsWith('-free') || model.id === 'big-pickle' } : {}),
    })
  }
  return models
}

function fallbackModels(spec) {
  return spec.fallbackModels.map((model) => ({ ...model }))
}

function modelFailure(spec, cache, policy) {
  if (policy === 'fallback') return fallbackModels(spec)
  if (policy === 'cache-empty') return cache ?? []
  // 'cache-fallback' 与未识别取值同语义：先用缓存，缓存为空才退回静态兜底模型
  return cache ?? fallbackModels(spec)
}

function modelEmpty(spec, cache, models) {
  if (models.length) return models
  if (spec.emptyModels === 'fallback') return fallbackModels(spec)
  if (spec.emptyModels === 'list') return models
  if (spec.emptyModels === 'cache-empty') return cache ?? []
  // 'cache-fallback' 与未识别取值同语义：先用缓存，缓存为空才退回静态兜底模型
  return cache ?? fallbackModels(spec)
}

function makeHeaders(spec, apiKey, withContentType = false, probe = false) {
  const headers = {
    'User-Agent': 'dsh-router',
    ...(probe && spec.probeHeaders ? spec.probeHeaders : spec.headers ?? {}),
  }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  if (withContentType) headers['Content-Type'] = 'application/json'
  return headers
}

function rewriteChatBody(rawBody, model, effort) {
  let parsed
  try {
    parsed = JSON.parse(rawBody)
  } catch {
    return rawBody
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return rawBody
  parsed.model = model
  if (effort !== 'auto' && effort !== '' && effort !== 'none' && effort !== 'off') parsed.reasoning_effort = effort
  else if (effort === 'none' || effort === 'off') {
    delete parsed.reasoning_effort
    delete parsed.reasoning_summary
  }
  return JSON.stringify(parsed)
}

function probeSuccess(mode, status) {
  if (mode === '200') return status === 200
  if (mode === '2xx') return status >= 200 && status < 300
  return status >= 200 && status < 300
}

function probeError(mode, status, text) {
  const detail = text.slice(0, 120)
  if (mode === 'invalid') return { ok: false, error: `key 无效: ${detail || `HTTP ${status}`}` }
  if (mode === 'model') return { ok: false, error: `probe 模型不可用: ${detail || `HTTP ${status}`}` }
  if (mode === 'upstream') return { ok: false, error: `上游 HTTP ${status}` }
  if (mode === 'verification-body') return { ok: false, error: `验证失败: ${detail}` }
  return { ok: false, error: `验证失败: ${detail || `HTTP ${status}`}` }
}

function createFactory(spec) {
  return (env) => {
    let modelsCache
    const listKeys = () => env.credentials.list(spec.id)
    const getKey = (uid) => env.credentials.get(spec.id, uid)
    const currentAlias = () => env.store.get(spec.id).alias || spec.id
    const stripAlias = (model, alias) => alias && model.startsWith(`${alias}/`) ? model.slice(alias.length + 1) : model
    const modelsUrl = `${spec.base}/models`
    const chatUrl = `${spec.base}/chat/completions`

    async function refreshModels(force = false) {
      if (force) modelsCache = undefined
      try {
        const keys = listKeys()
        const account = keys.length ? getKey(keys[0]) : undefined
        const response = await fetch(modelsUrl, {
          headers: makeHeaders(spec, account?.apiKey),
          signal: AbortSignal.timeout(DEFAULT_MODEL_TIMEOUT_MS),
        })
        if (!response.ok) return modelFailure(spec, modelsCache, spec.modelsHttpFailure)
        const models = modelListFromPayload(await response.json(), spec)
        if (models.length) modelsCache = models
        return modelEmpty(spec, modelsCache, models)
      } catch {
        return modelFailure(spec, modelsCache, spec.modelsExceptionFailure)
      }
    }

    async function probeKey(apiKey) {
      if (spec.responsesOnly !== true) {
        try {
          const response = await fetch(modelsUrl, {
            headers: makeHeaders(spec, apiKey, false, true),
            signal: AbortSignal.timeout(DEFAULT_PROBE_TIMEOUT_MS),
          })
          if (probeSuccess(spec.probeModelsSuccess, response.status)) {
            if (isHtmlResponse(response)) return { ok: false, error: `验证失败: ${modelsUrl} 返回 HTML 而非 API 响应，base 可能漏了 /v1` }
            return { ok: true }
          }
          if (response.status === 401 || response.status === 403) {
            const text = await response.text().catch(() => '')
            return probeError(spec.probeModelsUnauthorized ?? 'invalid', response.status, text)
          }
        } catch {}
      }

      if (spec.responsesOnly === true) {
        const responsesUrl = responseUrlFor(spec)
        try {
          const response = await fetchUntilHeaders(responsesUrl, {
            method: 'POST',
            headers: { ...makeHeaders(spec, apiKey, true, true), Accept: 'application/json' },
            body: JSON.stringify({ model: spec.probeModel, input: 'ping', stream: false, max_output_tokens: 1 }),
          }, spec.id, undefined)
          if (probeSuccess(spec.probeResponsesSuccess, response.status)) {
            if (isHtmlResponse(response)) return { ok: false, error: `验证失败: ${responsesUrl} 返回 HTML 而非 API 响应，base 可能漏了 /v1` }
            return { ok: true }
          }
          const mode = response.status === 401 || response.status === 403
            ? spec.probeResponsesUnauthorized
            : (response.status === 400 || response.status === 404) && spec.probeResponsesClientError
              ? spec.probeResponsesClientError
              : spec.probeResponsesOtherError
          const text = await response.text().catch(() => '')
          return probeError(mode ?? 'verification', response.status, text)
        } catch (error) {
          return { ok: false, error: `验证失败: ${messageOf(error)}` }
        }
      }

      try {
        const response = await fetch(chatUrl, {
          method: 'POST',
          headers: makeHeaders(spec, apiKey, true, true),
          body: JSON.stringify({ model: spec.probeModel, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false }),
          signal: AbortSignal.timeout(DEFAULT_CHAT_TIMEOUT_MS),
        })
        if (probeSuccess(spec.probeChatSuccess, response.status)) {
          if (isHtmlResponse(response)) return { ok: false, error: `验证失败: ${chatUrl} 返回 HTML 而非 API 响应，base 可能漏了 /v1` }
          return { ok: true }
        }
        const mode = response.status === 401 || response.status === 403
          ? spec.probeChatUnauthorized
          : (response.status === 400 || response.status === 404) && spec.probeChatClientError
            ? spec.probeChatClientError
            : spec.probeChatOtherError
        const text = await response.text().catch(() => '')
        return probeError(mode ?? 'verification', response.status, text)
      } catch (error) {
        return { ok: false, error: `验证失败: ${messageOf(error)}` }
      }
    }

    async function addApiKey(input) {
      const key = input.apiKey.trim()
      if (!key) return { ok: false, error: 'API key 不能为空' }
      const result = await probeKey(key)
      if (!result.ok) return result
      let n = listKeys().length + 1
      let uid = `key-${n}`
      while (getKey(uid) !== undefined) uid = `key-${++n}`
      const nickname = input.name.trim() || `Key ${n}`
      env.credentials.save(spec.id, uid, { name: nickname, apiKey: key })
      env.log(`${spec.id} add api key ${uid}`)
      return { ok: true, account: { uid, nickname } }
    }

    async function ordinaryChat(uid, effort, req, model, account) {
      let body
      try {
        body = spec.chatBridge === 'responses'
          ? JSON.stringify(mapChatRequest(req.rawBody, model, effort))
          : rewriteChatBody(req.rawBody, model, effort)
      } catch (error) {
        return { ok: false, state: 'bad_request', message: `cannot map Chat request to Responses: ${messageOf(error)}` }
      }

      let upstream
      try {
        const init = {
          method: 'POST',
          headers: makeHeaders(spec, account.apiKey, true),
          ...(spec.chatBridge === 'responses' ? { headers: { ...makeHeaders(spec, account.apiKey, true), Accept: 'text/event-stream' } } : {}),
          body,
        }
        if (spec.chatTimeout === 'total') {
          // 总时长上限：HEADER_TIMEOUT_MS 覆盖「响应头 + 响应体」，计时器随流结束才清除；
          // bindSignalToBody=true 把 req.signal 挂进同一 AbortController，客户端取消仍能传导到上游
          // （原写法用 AbortSignal.timeout 会丢掉 req.signal，取消传不到上游）
          upstream = await fetchUntilHeaders(chatUrlFor(spec), init, spec.id, req.signal, true)
        } else {
          upstream = await fetchUntilHeaders(spec.chatBridge === 'responses' ? responseUrlFor(spec) : chatUrl, init, spec.id, req.signal, spec.chatBridge === 'responses')
        }
      } catch (error) {
        return { ok: false, state: 'transport', message: messageOf(error) }
      }
      if (upstream.status < 200 || upstream.status >= 300) {
        const text = await upstream.text().catch(() => '')
        return { ok: false, state: stateForStatus(upstream.status, text), message: `upstream ${upstream.status}: ${text.slice(0, 120)}` }
      }
      if (isHtmlResponse(upstream)) {
        const url = chatUrlFor(spec)
        try { await upstream.body?.cancel() } catch {}
        return { ok: false, state: 'unavailable', message: `${spec.id} chat 路由返回 HTML 而非 API 响应：${url}（base 是否漏了 /v1？）` }
      }
      if (spec.chatBridge === 'responses') {
        if (!upstream.body) return { ok: false, state: 'transport', message: `${spec.id} Responses upstream: empty stream body` }
        return { ok: true, stream: responsesToChatStream(upstream.body, model, spec.id === 'alltokens' ? 'AllTokens' : '') }
      }
      if (req.stream) return upstream.body ? { ok: true, stream: upstream.body } : { ok: false, state: 'transport', message: `${spec.id} upstream: empty stream body` }
      const text = await upstream.text().catch(() => '')
      return text ? { ok: true, status: upstream.status, body: text } : { ok: false, state: 'transport', message: `${spec.id} upstream: empty body` }
    }

    return {
      id: spec.id,
      name: spec.name,
      priority: spec.priority,
      apiKeyHint: spec.apiKeyHint,
      status: () => ({
        id: spec.id,
        name: spec.name,
        accounts: listKeys().map((uid) => {
          const account = getKey(uid)
          return { uid, nickname: account?.name ?? uid, credits: -1, state: 'ok' }
        }),
      }),
      listModels: (force) => refreshModels(force),
      addApiKey,
      async removeLink(uid) {
        if (getKey(uid) === undefined) return false
        env.credentials.remove(spec.id, uid)
        return true
      },
      async chatOnce(uid, effort, req) {
        if (spec.responsesOnly === true) {
          return { ok: false, state: 'bad_request', message: `${spec.name} 仅支持原生 Responses，请使用 /v1/responses。` }
        }
        const model = stripAlias(req.model, currentAlias())
        const models = await refreshModels()
        if (!models.some((entry) => entry.id === model)) return { ok: false, state: 'no_such_model', message: `unknown model ${JSON.stringify(req.model)}` }
        const account = getKey(uid)
        if (!account) return { ok: false, state: 'no_such_model', message: `unknown account ${JSON.stringify(uid)}` }
        return ordinaryChat(uid, effort, req, model, account)
      },
      async responsesOnce(uid, _effort, req) {
        const account = getKey(uid)
        if (!account) return { ok: false, state: 'no_such_model', message: `unknown account ${JSON.stringify(uid)}` }
        const model = stripAlias(req.model, currentAlias())
        let body
        try {
          body = nativeResponsesBody(req.rawBody, model, req.stream)
        } catch (error) {
          return { ok: false, state: 'bad_request', message: `invalid Responses request: ${messageOf(error)}` }
        }
        try {
          return await requestNativeResponses({ spec, headers: makeHeaders(spec, account.apiKey), body, signal: req.signal, stream: req.stream })
        } catch (error) {
          return { ok: false, state: 'transport', message: messageOf(error) }
        }
      },
      dispose: () => { modelsCache = undefined },
    }
  }
}

function responseUrlFor(spec) {
  return spec.responsesUrl ?? `${spec.base}/responses`
}

function chatUrlFor(spec) {
  return spec.chatBridge === 'responses' ? responseUrlFor(spec) : `${spec.base}/chat/completions`
}

const providers = Array.isArray(config.providers) ? config.providers : []
// 不再校验 provider 数量：新增/删除供应商只改 providers.json，无需同步改本文件。
// 仅保留「不能为空」这一条底线，避免整包静默变成空清单。
if (!providers.length) throw new Error('provider configuration is empty')
const ids = new Set()
for (const spec of providers) {
  if (!spec || typeof spec.id !== 'string' || ids.has(spec.id)) throw new Error('provider configuration contains duplicate or invalid id')
  ids.add(spec.id)
  if (typeof spec.base !== 'string' || !Array.isArray(spec.fallbackModels)) throw new Error(`provider configuration incomplete: ${spec.id}`)
}

export default Object.freeze({
  kind: 'dsh-supplier-bundle',
  providers: Object.freeze(providers.map((spec) => Object.freeze({ id: spec.id, create: createFactory(spec) }))),
})
