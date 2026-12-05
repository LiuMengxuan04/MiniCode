import type { ToolRegistry } from './tool.js'
import type {
  ChatMessage,
  ModelAdapter,
  ModelRequestOptions,
  ProviderThinkingBlock,
  ProviderUsage,
  StepDiagnostics,
  ToolCall,
} from './types.js'
import type { RuntimeConfig } from './config.js'
import { resolveMaxOutputTokens } from './utils/context.js'
import { buildAnthropicSnipBoundaryText } from './compact/snipCompact.js'
import { normalizeEndpointUrl, parseAssistantText, postModelRequest } from './model-http.js'
import { requestChatCompletion } from './chat-completions.js'
import { throwIfAborted } from './abort.js'

type AnthropicContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean }
  | { type: string; [key: string]: unknown }

type AnthropicMessage = {
  role: 'user' | 'assistant'
  content: AnthropicContentBlock[]
}

type AnthropicUsage = {
  input_tokens?: number
  output_tokens?: number
  cache_creation_input_tokens?: number
  cache_read_input_tokens?: number
}

function isTextBlock(block: AnthropicContentBlock): block is Extract<AnthropicContentBlock, {
  type: 'text'
}> {
  return block.type === 'text' && typeof block.text === 'string'
}

function isToolUseBlock(block: AnthropicContentBlock): block is Extract<AnthropicContentBlock, {
  type: 'tool_use'
}> {
  return (
    block.type === 'tool_use' &&
    typeof block.id === 'string' &&
    typeof block.name === 'string'
  )
}

function isThinkingBlock(block: AnthropicContentBlock): block is ProviderThinkingBlock {
  return block.type === 'thinking' || block.type === 'redacted_thinking'
}

function toTextBlock(text: string): AnthropicContentBlock {
  return { type: 'text', text }
}

const CACHE_CONTROL = { type: 'ephemeral' as const }

function isCacheableBlock(block: AnthropicContentBlock): boolean {
  return (isTextBlock(block) && block.text.length > 0)
    || block.type === 'tool_use' || block.type === 'tool_result'
}

/** Keep the previous user boundary while writing the latest one, with at most two marks. */
function withMessageCacheBreakpoints(messages: AnthropicMessage[]): AnthropicMessage[] {
  const selected = new Set<number>()
  for (let i = messages.length - 1; i >= 0 && selected.size < 2; i--) {
    if (messages[i].role === 'user') selected.add(i)
  }
  if (selected.size === 0) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].content.some(isCacheableBlock)) {
        selected.add(i)
        break
      }
    }
  }
  return messages.map((message, i) => {
    if (!selected.has(i)) return message
    for (let j = message.content.length - 1; j >= 0; j--) {
      if (isCacheableBlock(message.content[j])) {
        return { ...message, content: message.content.map((block, index) =>
          index === j ? { ...block, cache_control: CACHE_CONTROL } : block) }
      }
    }
    return message
  })
}

function normalizeAnthropicUsage(usage: AnthropicUsage | undefined): ProviderUsage | undefined {
  if (!usage) return undefined
  const inputTokens =
    (usage.input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0)
  const outputTokens = usage.output_tokens ?? 0
  const totalTokens = inputTokens + outputTokens
  if (totalTokens <= 0) return undefined
  return {
    inputTokens,
    ...(usage.cache_read_input_tokens !== undefined ? { cachedInputTokens: usage.cache_read_input_tokens } : {}),
    outputTokens,
    totalTokens,
    source: 'anthropic',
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

function pushAnthropicMessage(
  messages: AnthropicMessage[],
  role: 'user' | 'assistant',
  block: AnthropicContentBlock,
): void {
  const last = messages.at(-1)
  if (last?.role === role) {
    last.content.push(block)
    return
  }

  messages.push({ role, content: [block] })
}

function toAnthropicMessages(messages: ChatMessage[], currentOrigin: string): {
  system: string
  messages: AnthropicMessage[]
} {
  const system = messages
    .filter(message => message.role === 'system')
    .map(message => message.content)
    .join('\n\n')

  const converted: AnthropicMessage[] = []
  // Reserve every legal historical ID before allocating replacements.
  const legalId = /^[a-zA-Z0-9_-]+$/
  const reserved = new Set(messages.flatMap(message =>
    'toolUseId' in message && legalId.test(message.toolUseId) ? [message.toolUseId] : []))
  const mappedIds = new Map<string, string>()
  const toolId = (id: string): string => {
    if (legalId.test(id)) return id
    const existing = mappedIds.get(id)
    if (existing) return existing
    const base = id.replace(/[^a-zA-Z0-9_-]/g, '_') || 'tool'
    let mapped = base
    for (let suffix = 1; reserved.has(mapped); suffix++) mapped = `${base}_${suffix}`
    reserved.add(mapped)
    mappedIds.set(id, mapped)
    return mapped
  }

  for (const message of messages) {
    if (message.role === 'system') continue

    if (message.role === 'user') {
      pushAnthropicMessage(converted, 'user', toTextBlock(message.content))
      continue
    }

    if (message.role === 'assistant_thinking') {
      if (message.origin !== undefined && message.origin !== currentOrigin) continue
      for (const block of message.blocks) {
        if ((block.type === 'thinking' && typeof block.thinking === 'string'
          && typeof block.signature === 'string' && block.signature.length > 0)
          || (block.type === 'redacted_thinking' && typeof block.data === 'string' && block.data.length > 0)) {
          pushAnthropicMessage(converted, 'assistant', block)
        }
      }
      continue
    }

    if (message.role === 'assistant' || message.role === 'assistant_progress') {
      pushAnthropicMessage(
        converted,
        'assistant',
        toTextBlock(toAssistantText(message)),
      )
      continue
    }

    if (message.role === 'assistant_tool_call') {
      pushAnthropicMessage(converted, 'assistant', {
        type: 'tool_use',
        id: toolId(message.toolUseId),
        name: message.toolName,
        input: message.input,
      })
      continue
    }

    if (message.role === 'context_summary') {
      pushAnthropicMessage(converted, 'user', toTextBlock(
        `[Context Summary from earlier conversation]\n${message.content}`,
      ))
      continue
    }

    if (message.role === 'snip_boundary') {
      pushAnthropicMessage(converted, 'user', toTextBlock(
        buildAnthropicSnipBoundaryText(),
      ))
      continue
    }

    pushAnthropicMessage(converted, 'user', {
      type: 'tool_result',
      tool_use_id: toolId(message.toolUseId),
      content: message.content,
      is_error: message.isError,
    })
  }

  return { system, messages: converted }
}

export class HttpModelAdapter implements ModelAdapter {
  constructor(
    private readonly tools: ToolRegistry,
    private readonly getRuntimeConfig: () => Promise<RuntimeConfig>,
  ) {}

  async next(
    messages: ChatMessage[],
    options: ModelRequestOptions = {},
  ) {
    throwIfAborted(options.signal)
    const runtime = await this.getRuntimeConfig()
    if (new URL(runtime.baseUrl).pathname.replace(/\/+$/, '').endsWith('/chat/completions')) {
      return requestChatCompletion(runtime, messages, options.tools ?? this.tools.list(), options.signal)
    }
    const endpoint = new URL(runtime.baseUrl)
    endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}/v1/messages`
    const url = endpoint.toString()
    const thinkingOrigin = `anthropic:${normalizeEndpointUrl(url)}`
    const payload = toAnthropicMessages(messages, thinkingOrigin)
    const maxOutputTokens = resolveMaxOutputTokens(
      runtime.model,
      runtime.maxOutputTokens,
    )

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
    }

    if (runtime.authToken) {
      headers.Authorization = `Bearer ${runtime.authToken}`
    } else if (runtime.apiKey) {
      headers['x-api-key'] = runtime.apiKey
    }

    const tools = options.tools ?? this.tools.list()
    const requestBody = {
      model: runtime.model,
      system: payload.system.length > 0
        ? [{ type: 'text', text: payload.system, cache_control: CACHE_CONTROL }]
        : undefined,
      messages: withMessageCacheBreakpoints(payload.messages),
      tools: tools.map((tool, index) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema,
        ...(index === tools.length - 1 ? { cache_control: CACHE_CONTROL } : {}),
      })),
      max_tokens: maxOutputTokens,
    }

    const data = await postModelRequest(url, headers, requestBody, options.signal) as {
      stop_reason?: string
      content?: AnthropicContentBlock[]
      usage?: AnthropicUsage
      error?: { message?: string }
    }

    const toolCalls: ToolCall[] = []
    const textParts: string[] = []
    const thinkingBlocks: ProviderThinkingBlock[] = []
    const blockTypes: string[] = []
    const ignoredBlockTypes = new Set<string>()

    for (const block of data.content ?? []) {
      blockTypes.push(block.type)

      if (isTextBlock(block)) {
        textParts.push(block.text)
        continue
      }

      if (isToolUseBlock(block)) {
        toolCalls.push({
          id: block.id,
          toolName: block.name,
          input: block.input,
        })
        continue
      }

      if (isThinkingBlock(block)) {
        thinkingBlocks.push(block)
        continue
      }

      ignoredBlockTypes.add(block.type)
    }

    const parsedText = parseAssistantText(textParts.join('\n').trim())
    const diagnostics: StepDiagnostics = {
      stopReason: data.stop_reason,
      blockTypes,
      ignoredBlockTypes: [...ignoredBlockTypes],
    }
    const usage = normalizeAnthropicUsage(data.usage)

    if (toolCalls.length > 0) {
      return {
        type: 'tool_calls' as const,
        calls: toolCalls,
        content: parsedText.content || undefined,
        contentKind:
          parsedText.kind === 'progress'
            ? ('progress' as const)
            : undefined,
        thinkingBlocks,
        thinkingOrigin,
        diagnostics,
        usage,
      }
    }

    return {
      type: 'assistant' as const,
      content: parsedText.content,
      kind: parsedText.kind,
      thinkingBlocks,
      thinkingOrigin,
      diagnostics,
      usage,
    }
  }
}

// Preserve the original adapter entry point for existing callers.
export { HttpModelAdapter as AnthropicModelAdapter }
