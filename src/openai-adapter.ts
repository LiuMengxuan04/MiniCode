import { TextDecoder } from 'node:util'
import type { ToolRegistry } from './tool.js'
import type {
  AgentStep,
  ChatMessage,
  ModelAdapter,
  ModelRequestOptions,
  ModelToolDefinition,
  ProviderUsage,
  StepDiagnostics,
  ToolCall,
} from './types.js'
import type { RuntimeConfig } from './config.js'
import { buildAnthropicSnipBoundaryText } from './compact/snipCompact.js'
import { abortError, abortableDelay, throwIfAborted } from './abort.js'
import { ModelRequestError } from './utils/errors.js'

const DEFAULT_MAX_RETRIES = 4
const BASE_RETRY_DELAY_MS = 500
const MAX_RETRY_DELAY_MS = 8_000

export type OpenAIToolCall = {
  id: string
  type: 'function'
  function: {
    name: string
    arguments: string
  }
}

export type OpenAIMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: OpenAIToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string }

export type OpenAITool = {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

type OpenAIUsage = {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
}

type OpenAIToolCallDelta = {
  index?: unknown
  id?: unknown
  type?: unknown
  function?: {
    name?: unknown
    arguments?: unknown
  }
}

type OpenAIStreamChunk = {
  choices?: unknown
  usage?: OpenAIUsage
  error?: unknown
}

type ToolCallAccumulator = {
  id: string
  name: string
  arguments: string
}

function getRetryLimit(): number {
  const value = Number(process.env.MINI_CODE_MAX_RETRIES)
  if (!Number.isFinite(value) || value < 0) {
    return DEFAULT_MAX_RETRIES
  }
  return Math.floor(value)
}

function shouldRetryStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status < 600)
}

function parseRetryAfterMs(retryAfter: string | null): number | null {
  if (!retryAfter) return null
  const asSeconds = Number(retryAfter)
  if (Number.isFinite(asSeconds) && asSeconds >= 0) {
    return Math.floor(asSeconds * 1000)
  }

  const at = Date.parse(retryAfter)
  if (!Number.isFinite(at)) {
    return null
  }
  return Math.max(0, at - Date.now())
}

function getRetryDelayMs(attempt: number, retryAfterMs: number | null): number {
  if (retryAfterMs !== null) {
    return retryAfterMs
  }
  const base = Math.min(
    BASE_RETRY_DELAY_MS * Math.pow(2, Math.max(0, attempt - 1)),
    MAX_RETRY_DELAY_MS,
  )
  const jitter = Math.random() * 0.25 * base
  return Math.floor(base + jitter)
}

async function readErrorBody(response: Response): Promise<unknown> {
  const text = await response.text()
  if (!text.trim()) {
    return {}
  }
  try {
    return JSON.parse(text)
  } catch {
    return { error: { message: text.trim() } }
  }
}

function extractErrorMessage(data: unknown, status: number): string {
  if (typeof data === 'string' && data.trim()) {
    return data.trim()
  }

  if (
    typeof data === 'object' &&
    data !== null &&
    'error' in data &&
    typeof data.error === 'object' &&
    data.error !== null &&
    'message' in data.error &&
    typeof data.error.message === 'string' &&
    data.error.message.trim()
  ) {
    return data.error.message.trim()
  }

  if (
    typeof data === 'object' &&
    data !== null &&
    'error' in data &&
    typeof data.error === 'string' &&
    data.error.trim()
  ) {
    return data.error.trim()
  }

  if (
    typeof data === 'object' &&
    data !== null &&
    'message' in data &&
    typeof data.message === 'string' &&
    data.message.trim()
  ) {
    return data.message.trim()
  }

  return `Model request failed: ${status}`
}

function parseAssistantText(content: string): {
  content: string
  kind?: 'final' | 'progress'
} {
  const trimmed = content.trim()
  if (!trimmed) {
    return { content: '' }
  }

  const markers: Array<{
    prefix: string
    kind: 'final' | 'progress'
  }> = [
    { prefix: '<final>', kind: 'final' },
    { prefix: '[FINAL]', kind: 'final' },
    { prefix: '<progress>', kind: 'progress' },
    { prefix: '[PROGRESS]', kind: 'progress' },
  ]

  for (const marker of markers) {
    if (trimmed.startsWith(marker.prefix)) {
      const rawContent = trimmed.slice(marker.prefix.length).trim()
      const closingTag =
        marker.kind === 'progress'
          ? /<\/progress>/gi
          : /<\/final>/gi
      return {
        content: rawContent.replace(closingTag, '').trim(),
        kind: marker.kind,
      }
    }
  }

  return { content: trimmed }
}

function normalizeOpenAIUsage(usage: OpenAIUsage | undefined): ProviderUsage | undefined {
  if (!usage) return undefined
  const inputTokens = usage.prompt_tokens ?? 0
  const outputTokens = usage.completion_tokens ?? 0
  const totalTokens = usage.total_tokens ?? (inputTokens + outputTokens)
  if (totalTokens <= 0) return undefined
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    source: 'openai-compatible',
  }
}

function toAssistantText(message: Extract<ChatMessage, {
  role: 'assistant' | 'assistant_progress'
}>): string {
  if (message.role === 'assistant_progress') {
    return `<progress>\n${message.content}\n</progress>`
  }
  return message.content
}

export function resolveChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (trimmed.endsWith('/chat/completions')) {
    return trimmed
  }
  if (trimmed.endsWith('/v1')) {
    return `${trimmed}/chat/completions`
  }
  return `${trimmed}/v1/chat/completions`
}

export function toOpenAIMessages(messages: ChatMessage[]): OpenAIMessage[] {
  const system = messages
    .filter((message): message is Extract<ChatMessage, { role: 'system' }> => message.role === 'system')
    .map(message => message.content)
    .join('\n\n')

  const converted: OpenAIMessage[] = []
  if (system) {
    converted.push({ role: 'system', content: system })
  }

  for (const message of messages) {
    if (message.role === 'system' || message.role === 'assistant_thinking') {
      continue
    }

    if (message.role === 'user') {
      converted.push({ role: 'user', content: message.content })
      continue
    }

    if (message.role === 'context_summary') {
      converted.push({
        role: 'user',
        content: `[Context Summary from earlier conversation]\n${message.content}`,
      })
      continue
    }

    if (message.role === 'snip_boundary') {
      converted.push({
        role: 'user',
        content: buildAnthropicSnipBoundaryText(),
      })
      continue
    }

    if (message.role === 'assistant' || message.role === 'assistant_progress') {
      const text = toAssistantText(message)
      const last = converted.at(-1)
      if (last?.role === 'assistant' && !last.tool_calls) {
        last.content = last.content ? `${last.content}\n${text}` : text
      } else {
        converted.push({ role: 'assistant', content: text })
      }
      continue
    }

    if (message.role === 'assistant_tool_call') {
      const toolCall: OpenAIToolCall = {
        id: message.toolUseId,
        type: 'function',
        function: {
          name: message.toolName,
          arguments: JSON.stringify(message.input ?? {}),
        },
      }
      const last = converted.at(-1)
      if (last?.role === 'assistant') {
        if (!last.tool_calls) {
          last.tool_calls = [toolCall]
        } else {
          last.tool_calls.push(toolCall)
        }
      } else {
        converted.push({
          role: 'assistant',
          content: null,
          tool_calls: [toolCall],
        })
      }
      continue
    }

    converted.push({
      role: 'tool',
      tool_call_id: message.toolUseId,
      content: message.content,
    })
  }

  return converted
}

export function toOpenAITools(tools: ModelToolDefinition[]): OpenAITool[] {
  return tools.map(tool => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  }))
}

export function estimateOpenAIRequestInputTokens(
  messages: OpenAIMessage[],
  tools: OpenAITool[] = [],
): number {
  let tokens = 0

  for (const message of messages) {
    tokens += 4
    if (message.content) {
      tokens += Math.ceil(message.content.length / 3)
    }
    if (message.role === 'tool') {
      tokens += Math.ceil(message.tool_call_id.length / 3)
    }
    if (message.role === 'assistant' && message.tool_calls) {
      for (const call of message.tool_calls) {
        tokens +=
          4 +
          Math.ceil(
            (call.id.length + call.function.name.length + call.function.arguments.length) / 2.5,
          )
      }
    }
  }

  for (const tool of tools) {
    tokens += Math.ceil(JSON.stringify(tool).length / 2.5)
  }

  return tokens
}

function requireExplicitLimit(
  value: number | undefined,
  field: 'contextWindow' | 'maxOutputTokens',
  model: string,
): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(
      `OpenAI-compatible adapter requires an explicit positive integer ${field} for model "${model}".`,
    )
  }
  return value
}

function parseSseEventPayload(rawEvent: string): string | null {
  const lines = rawEvent.split('\n')
  const dataLines: string[] = []

  for (const line of lines) {
    if (line === '' || line.startsWith(':')) {
      continue
    }
    if (line.startsWith('data:')) {
      const value = line.startsWith('data: ') ? line.slice(6) : line.slice(5)
      dataLines.push(value)
      continue
    }
    if (
      line.startsWith('event:') ||
      line.startsWith('id:') ||
      line.startsWith('retry:')
    ) {
      continue
    }
    throw new Error('Malformed OpenAI SSE stream: unexpected non-SSE line')
  }

  if (dataLines.length === 0) {
    return null
  }
  return dataLines.join('\n')
}

function finalizeToolCalls(
  accumulators: Map<number, ToolCallAccumulator>,
  supportsTools: boolean,
  model: string,
): ToolCall[] {
  if (accumulators.size === 0) {
    return []
  }

  if (!supportsTools) {
    throw new Error(
      `Model "${model}" returned tool calls while tool support is disabled.`,
    )
  }

  const ordered = [...accumulators.entries()].sort((a, b) => a[0] - b[0])
  const calls: ToolCall[] = []

  for (const [index, entry] of ordered) {
    const id = entry.id.trim()
    const toolName = entry.name.trim()
    if (!id || !toolName) {
      throw new Error(
        `Malformed tool call at index ${index}: missing id or function name.`,
      )
    }

    let parsedArgs: unknown
    try {
      parsedArgs = JSON.parse(entry.arguments)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(
        `Invalid tool call arguments for "${toolName}" (${id}): ${detail}`,
      )
    }

    if (
      typeof parsedArgs !== 'object' ||
      parsedArgs === null ||
      Array.isArray(parsedArgs)
    ) {
      throw new Error(
        `Invalid tool call arguments for "${toolName}" (${id}): expected a JSON object.`,
      )
    }

    calls.push({
      id,
      toolName,
      input: parsedArgs,
    })
  }

  return calls
}

async function consumeOpenAISseStream(
  response: Response,
  signal: AbortSignal | undefined,
  supportsTools: boolean,
  model: string,
): Promise<AgentStep> {
  const contentType = response.headers.get('content-type')
  if (contentType && !contentType.toLowerCase().includes('text/event-stream')) {
    await response.body?.cancel().catch(() => {})
    throw new Error(
      `Malformed OpenAI SSE stream: unexpected content-type "${contentType}"`,
    )
  }

  if (!response.body) {
    throw new Error('Malformed OpenAI SSE stream: empty response body')
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8')
  const textParts: string[] = []
  const toolCallsByIndex = new Map<number, ToolCallAccumulator>()
  let finishReason: string | undefined
  let usage: ProviderUsage | undefined
  let sawDone = false
  let buffer = ''

  const onAbort = () => {
    void reader.cancel(abortError(signal!)).catch(() => {})
  }
  if (signal) {
    if (signal.aborted) {
      onAbort()
      throw abortError(signal)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  }

  const processEvent = (rawEvent: string): void => {
    const payload = parseSseEventPayload(rawEvent)
    if (payload === null) {
      return
    }
    const trimmed = payload.trim()
    if (!trimmed) {
      return
    }
    if (trimmed === '[DONE]') {
      sawDone = true
      return
    }

    let parsed: OpenAIStreamChunk
    try {
      const value = JSON.parse(trimmed) as unknown
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new Error('expected JSON object')
      }
      parsed = value as OpenAIStreamChunk
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`Malformed OpenAI SSE chunk: ${detail}`)
    }

    if (parsed.error !== undefined && parsed.error !== null) {
      throw new Error(extractErrorMessage(parsed, 500))
    }

    if (parsed.usage) {
      usage = normalizeOpenAIUsage(parsed.usage)
    }

    if (parsed.choices === undefined) {
      return
    }
    if (!Array.isArray(parsed.choices)) {
      throw new Error('Malformed OpenAI SSE chunk: choices must be an array')
    }

    const choice = parsed.choices[0] as
      | {
          delta?: {
            content?: unknown
            tool_calls?: unknown
          }
          finish_reason?: unknown
        }
      | undefined

    if (!choice) {
      return
    }

    if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) {
      finishReason = choice.finish_reason
    }

    const delta = choice.delta
    if (!delta) {
      return
    }

    if (delta.content !== undefined && delta.content !== null) {
      if (typeof delta.content !== 'string') {
        throw new Error(
          'Malformed OpenAI SSE chunk: unsupported non-text delta content',
        )
      }
      textParts.push(delta.content)
    }

    if (delta.tool_calls !== undefined && delta.tool_calls !== null) {
      if (!Array.isArray(delta.tool_calls)) {
        throw new Error(
          'Malformed OpenAI SSE chunk: delta.tool_calls must be an array',
        )
      }

      for (const rawToolDelta of delta.tool_calls as OpenAIToolCallDelta[]) {
        if (
          typeof rawToolDelta !== 'object' ||
          rawToolDelta === null ||
          typeof rawToolDelta.index !== 'number' ||
          !Number.isInteger(rawToolDelta.index) ||
          rawToolDelta.index < 0
        ) {
          throw new Error(
            'Malformed OpenAI SSE chunk: tool call delta missing valid index',
          )
        }

        if (
          rawToolDelta.type !== undefined &&
          rawToolDelta.type !== null &&
          rawToolDelta.type !== 'function'
        ) {
          throw new Error(
            `Unsupported OpenAI tool call type "${String(rawToolDelta.type)}"`,
          )
        }

        let acc = toolCallsByIndex.get(rawToolDelta.index)
        if (!acc) {
          acc = { id: '', name: '', arguments: '' }
          toolCallsByIndex.set(rawToolDelta.index, acc)
        }

        if (typeof rawToolDelta.id === 'string') {
          acc.id += rawToolDelta.id
        }
        if (typeof rawToolDelta.function?.name === 'string') {
          acc.name += rawToolDelta.function.name
        }
        if (typeof rawToolDelta.function?.arguments === 'string') {
          acc.arguments += rawToolDelta.function.arguments
        }
      }
    }
  }

  try {
    while (!sawDone) {
      throwIfAborted(signal)
      const { value, done } = await reader.read()
      throwIfAborted(signal)

      if (done) {
        break
      }

      buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n')
      let boundary = buffer.indexOf('\n\n')
      while (boundary !== -1) {
        const rawEvent = buffer.slice(0, boundary).replace(/\r$/g, '')
        buffer = buffer.slice(boundary + 2)
        processEvent(rawEvent)
        if (sawDone) {
          break
        }
        boundary = buffer.indexOf('\n\n')
      }
    }

    if (!sawDone) {
      buffer = (buffer + decoder.decode()).replace(/\r\n/g, '\n')
      if (buffer.trim()) {
        for (const rawEvent of buffer.split('\n\n')) {
          if (rawEvent.trim()) {
            processEvent(rawEvent)
          }
        }
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }

  if (!sawDone && finishReason === undefined) {
    throw new Error('Malformed OpenAI SSE stream: stream ended before completion')
  }

  const toolCalls = finalizeToolCalls(toolCallsByIndex, supportsTools, model)
  const parsedText = parseAssistantText(textParts.join(''))
  const blockTypes: string[] = []
  if (parsedText.content) {
    blockTypes.push('text')
  }
  if (toolCalls.length > 0) {
    blockTypes.push('tool_calls')
  }

  const diagnostics: StepDiagnostics = {
    stopReason: finishReason,
    blockTypes,
    ignoredBlockTypes: [],
  }

  if (toolCalls.length > 0) {
    return {
      type: 'tool_calls',
      calls: toolCalls,
      content: parsedText.content || undefined,
      contentKind: parsedText.kind === 'progress' ? 'progress' : undefined,
      diagnostics,
      usage,
    }
  }

  return {
    type: 'assistant',
    content: parsedText.content,
    kind: parsedText.kind,
    diagnostics,
    usage,
  }
}

export class OpenAICompatibleModelAdapter implements ModelAdapter {
  constructor(
    private readonly tools: ToolRegistry,
    private readonly getRuntimeConfig: () => Promise<RuntimeConfig>,
  ) {}

  async next(
    messages: ChatMessage[],
    options: ModelRequestOptions = {},
  ): Promise<AgentStep> {
    throwIfAborted(options.signal)
    const runtime = await this.getRuntimeConfig()
    throwIfAborted(options.signal)

    const contextWindow = requireExplicitLimit(
      runtime.contextWindow,
      'contextWindow',
      runtime.model,
    )
    const maxOutputTokens = requireExplicitLimit(
      runtime.maxOutputTokens,
      'maxOutputTokens',
      runtime.model,
    )
    if (maxOutputTokens >= contextWindow) {
      throw new Error(
        `Configured maxOutputTokens (${maxOutputTokens}) must be smaller than contextWindow (${contextWindow}) for model "${runtime.model}".`,
      )
    }

    const supportsTools = runtime.supportsTools === true
    const requestedTools = options.tools ?? this.tools.list()
    if (!supportsTools) {
      if (requestedTools.length > 0) {
        throw new Error(
          `Model "${runtime.model}" does not have tool support enabled (supportsTools is false/unset); refusing to send ${requestedTools.length} tool(s).`,
        )
      }
      const hasToolHistory = messages.some(
        message =>
          message.role === 'assistant_tool_call' || message.role === 'tool_result',
      )
      if (hasToolHistory) {
        throw new Error(
          `Model "${runtime.model}" does not have tool support enabled (supportsTools is false/unset); refusing to replay tool history.`,
        )
      }
    }

    const token = runtime.authToken || runtime.apiKey
    if (!token) {
      throw new Error(
        'No auth configured for OpenAI-compatible provider. Set OPENAI_API_KEY or OPENAI_AUTH_TOKEN.',
      )
    }

    const openAIMessages = toOpenAIMessages(messages)
    const openAITools = supportsTools && requestedTools.length > 0
      ? toOpenAITools(requestedTools)
      : []

    const estimatedInputTokens = estimateOpenAIRequestInputTokens(
      openAIMessages,
      openAITools,
    )
    if (estimatedInputTokens + maxOutputTokens > contextWindow) {
      throw new Error(
        `Request exceeds configured context window for model "${runtime.model}": estimated input (${estimatedInputTokens}) + reserved maxOutputTokens (${maxOutputTokens}) > contextWindow (${contextWindow}).`,
      )
    }

    const url = resolveChatCompletionsUrl(runtime.baseUrl)
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      Authorization: `Bearer ${token}`,
    }

    const requestBody: Record<string, unknown> = {
      model: runtime.model,
      messages: openAIMessages,
      max_tokens: maxOutputTokens,
      stream: true,
    }
    if (openAITools.length > 0) {
      requestBody.tools = openAITools
    }

    const maxRetries = getRetryLimit()
    let response: Response | null = null
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(requestBody),
        signal: options.signal,
      })
      if (response.ok) {
        break
      }
      if (!shouldRetryStatus(response.status) || attempt >= maxRetries) {
        break
      }
      const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'))
      await response.body?.cancel().catch(() => {})
      await abortableDelay(
        getRetryDelayMs(attempt + 1, retryAfterMs),
        options.signal,
      )
    }

    if (!response) {
      throw new Error('Model request failed before receiving a response')
    }

    if (!response.ok) {
      const errorData = await readErrorBody(response)
      throw new ModelRequestError(
        extractErrorMessage(errorData, response.status),
        response.status,
      )
    }

    return consumeOpenAISseStream(
      response,
      options.signal,
      supportsTools,
      runtime.model,
    )
  }
}
