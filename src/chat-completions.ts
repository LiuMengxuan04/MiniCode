import type { RuntimeConfig } from './config.js'
import type { AgentStep, ChatMessage, ModelToolDefinition } from './types.js'
import { buildAnthropicSnipBoundaryText } from './compact/snipCompact.js'
import { normalizeEndpointUrl, parseAssistantText, postModelRequest } from './model-http.js'
import { resolveMaxOutputTokens } from './utils/context.js'
import { ModelRequestError } from './utils/errors.js'

const reasoningRequiredTargets = new Set<string>()

function isDeepSeekApiHost(baseUrl: string): boolean {
  const host = new URL(baseUrl).hostname.toLowerCase()
  return host === 'api.deepseek.com' || host.endsWith('.deepseek.com')
}

function isMissingReasoningContentError(error: unknown): boolean {
  return error instanceof ModelRequestError
    && error.status === 400
    && /reasoning_content/i.test(error.message)
}

type FunctionCall = {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}
type Assistant = {
  role: 'assistant'
  content: string | null
  reasoning_content?: string
  tool_calls?: FunctionCall[]
}
type WireMessage = Assistant | { role: 'system' | 'user'; content: string }
  | { role: 'tool'; tool_call_id: string; content: string }

function toChatMessages(
  messages: ChatMessage[],
  currentOrigin: string,
  backfillEmptyReasoning = false,
): WireMessage[] {
  const converted: WireMessage[] = []
  for (const message of messages) {
    switch (message.role) {
      case 'system':
      case 'user':
        converted.push({ role: message.role, content: message.content })
        break
      case 'context_summary':
        converted.push({ role: 'user', content: `[Context Summary from earlier conversation]\n${message.content}` })
        break
      case 'snip_boundary':
        converted.push({ role: 'user', content: buildAnthropicSnipBoundaryText() })
        break
      case 'tool_result':
        converted.push({ role: 'tool', tool_call_id: message.toolUseId, content: message.isError ? `Error: ${message.content}` : message.content })
        break
      case 'assistant_thinking': {
        if (message.origin !== undefined) {
          if (message.origin !== currentOrigin) break
        } else if (message.blocks.some(block => block.type === 'redacted_thinking'
          || (typeof block.signature === 'string' && block.signature.length > 0))) break
        const reasoning = message.blocks.map(block => block.thinking).filter(text => typeof text === 'string').join('\n')
        if (!reasoning) break
        const last = converted.at(-1)
        const assistant: Assistant = last?.role === 'assistant' ? last : { role: 'assistant', content: null }
        if (assistant !== last) converted.push(assistant)
        assistant.reasoning_content = reasoning
        break
      }
      default: {
        const last = converted.at(-1)
        const assistant: Assistant = last?.role === 'assistant' ? last : { role: 'assistant', content: null }
        if (assistant !== last) converted.push(assistant)
        if (message.role === 'assistant_tool_call') {
          assistant.tool_calls ??= []
          assistant.tool_calls.push({ type: 'function', id: message.toolUseId, function: {
            name: message.toolName, arguments: JSON.stringify(message.input),
          } })
        } else {
          const text = message.role === 'assistant_progress' ? `<progress>\n${message.content}\n</progress>` : message.content
          assistant.content = assistant.content ? `${assistant.content}\n${text}` : text
        }
      }
    }
  }
  if (backfillEmptyReasoning) {
    for (const message of converted) {
      if (message.role === 'assistant' && message.reasoning_content === undefined) {
        message.reasoning_content = ''
      }
    }
  }
  return converted
}

function parseToolArguments(raw: string): unknown {
  if (!raw.trim()) return {}
  try { return JSON.parse(raw) } catch { return raw }
}

type ChatCompletionResponse = {
  choices?: { message?: Assistant; finish_reason?: string }[]
  usage?: {
    prompt_tokens: number
    completion_tokens: number
    total_tokens: number
    prompt_cache_hit_tokens?: number
    prompt_tokens_details?: { cached_tokens?: number }
  }
}

export async function requestChatCompletion(
  runtime: RuntimeConfig, messages: ChatMessage[], tools: ModelToolDefinition[], signal?: AbortSignal,
): Promise<AgentStep> {
  const currentOrigin = `chat_completions:${normalizeEndpointUrl(runtime.baseUrl)}`
  const targetKey = `${currentOrigin}\0${runtime.model}`
  const headers = {
    'content-type': 'application/json',
    Authorization: `Bearer ${runtime.authToken ?? runtime.apiKey}`,
  }
  const maxTokens = resolveMaxOutputTokens(runtime.model, runtime.maxOutputTokens)
  const wireTools = tools.length ? tools.map(tool => ({ type: 'function', function: {
    name: tool.name, description: tool.description, parameters: tool.inputSchema,
  } })) : undefined
  const send = (wireMessages: WireMessage[]) => postModelRequest(runtime.baseUrl, headers, {
    model: runtime.model,
    messages: wireMessages,
    max_tokens: maxTokens,
    tools: wireTools,
  }, signal) as Promise<ChatCompletionResponse>

  const backfill = reasoningRequiredTargets.has(targetKey)
    || (tools.length > 0 && isDeepSeekApiHost(runtime.baseUrl))
  const wireMessages = toChatMessages(messages, currentOrigin, backfill)
  let data: ChatCompletionResponse
  try {
    data = await send(wireMessages)
  } catch (error) {
    if (
      backfill
      || !isMissingReasoningContentError(error)
      || !wireMessages.some(message => message.role === 'assistant' && message.reasoning_content === undefined)
    ) {
      throw error
    }
    data = await send(toChatMessages(messages, currentOrigin, true))
    if (reasoningRequiredTargets.size < 64) reasoningRequiredTargets.add(targetKey)
  }
  const choice = data.choices?.[0]
  const message = choice?.message
  if (message?.role !== 'assistant') throw new Error('Chat Completions response is missing an assistant message.')
  const parsed = parseAssistantText(message.content ?? '')
  const thinkingBlocks = message.reasoning_content
    ? [{ type: 'thinking' as const, thinking: message.reasoning_content }]
    : undefined
  const cachedInputTokens = data.usage?.prompt_cache_hit_tokens ?? data.usage?.prompt_tokens_details?.cached_tokens
  const usage = data.usage && {
    source: 'chat_completions', inputTokens: data.usage.prompt_tokens,
    outputTokens: data.usage.completion_tokens, totalTokens: data.usage.total_tokens,
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
  }
  const diagnostics = { stopReason: choice?.finish_reason === 'length' ? 'max_tokens' : choice?.finish_reason,
    blockTypes: thinkingBlocks ? ['thinking'] : [] }
  if (message.tool_calls?.length) {
    const calls = message.tool_calls.map(call => ({
      id: call.id, toolName: call.function.name, input: parseToolArguments(call.function.arguments),
    }))
    return { type: 'tool_calls', calls, content: parsed.content, contentKind: parsed.kind === 'progress' ? 'progress' : undefined,
      thinkingBlocks, ...(thinkingBlocks ? { thinkingOrigin: currentOrigin } : {}), usage, diagnostics }
  }
  return { type: 'assistant', ...parsed, thinkingBlocks, ...(thinkingBlocks ? { thinkingOrigin: currentOrigin } : {}), usage, diagnostics }
}
