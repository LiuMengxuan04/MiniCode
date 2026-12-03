import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { z } from 'zod'
import {
  OpenAICompatibleModelAdapter,
  resolveChatCompletionsUrl,
} from '../src/openai-adapter.js'
import type { RuntimeConfig } from '../src/config.js'
import { ToolRegistry } from '../src/tool.js'
import { PermissionManager } from '../src/permissions.js'
import { runAgentTurnWithOutcome } from '../src/agent-loop.js'
import { ModelRequestError } from '../src/utils/errors.js'
import type { ChatMessage, ModelToolDefinition } from '../src/types.js'

type ServerHandle = {
  baseUrl: string
  close: () => Promise<void>
}

const activeServers: ServerHandle[] = []

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop()
    if (server) {
      await server.close()
    }
  }
})

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, bodyText: string) => void | Promise<void>,
): Promise<ServerHandle> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8')
      void Promise.resolve(handler(req, res, bodyText)).catch(error => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' })
        }
        res.end(JSON.stringify({ error: { message: String(error) } }))
      })
    })
  })

  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', () => resolve())
  })

  const address = server.address() as AddressInfo
  const handle: ServerHandle = {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>(resolve => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
  activeServers.push(handle)
  return handle
}

function createRuntime(
  baseUrl: string,
  overrides: Partial<RuntimeConfig> = {},
): RuntimeConfig {
  return {
    provider: 'openai-compatible',
    model: 'example-model',
    baseUrl,
    apiKey: 'test-openai-key',
    contextWindow: 32_768,
    maxOutputTokens: 8_192,
    supportsTools: false,
    mcpServers: {},
    sourceSummary: 'test',
    ...overrides,
  }
}

const sampleTool: ModelToolDefinition = {
  name: 'read_note',
  description: 'Read a note by key',
  inputSchema: {
    type: 'object',
    properties: {
      key: { type: 'string' },
    },
    required: ['key'],
  },
}

describe('resolveChatCompletionsUrl', () => {
  it('normalizes bare origins, /v1 paths, and full endpoint URLs', () => {
    assert.equal(
      resolveChatCompletionsUrl('https://api.example.com'),
      'https://api.example.com/v1/chat/completions',
    )
    assert.equal(
      resolveChatCompletionsUrl('https://api.example.com/'),
      'https://api.example.com/v1/chat/completions',
    )
    assert.equal(
      resolveChatCompletionsUrl('https://api.example.com/v1'),
      'https://api.example.com/v1/chat/completions',
    )
    assert.equal(
      resolveChatCompletionsUrl('https://api.example.com/v1/'),
      'https://api.example.com/v1/chat/completions',
    )
    assert.equal(
      resolveChatCompletionsUrl('https://api.example.com/v1/chat/completions'),
      'https://api.example.com/v1/chat/completions',
    )
  })
})

describe('OpenAICompatibleModelAdapter', () => {
  it('streams text SSE deltas, uses Bearer auth, and omits tools on text-only requests', async () => {
    let seenUrl = ''
    let seenHeaders: http.IncomingHttpHeaders = {}
    let seenBody: Record<string, unknown> = {}

    const server = await startServer((req, res, bodyText) => {
      seenUrl = req.url ?? ''
      seenHeaders = req.headers
      seenBody = JSON.parse(bodyText)

      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      // Split an SSE frame across writes and include multibyte UTF-8 text.
      const chunk1 = `data: ${JSON.stringify({
        choices: [{ index: 0, delta: { role: 'assistant', content: '<final>Hello ' }, finish_reason: null }],
      })}\n\n`
      const chunk2 = `data: ${JSON.stringify({
        choices: [{ index: 0, delta: { content: '世界' }, finish_reason: null }],
      })}\n\n`
      const chunk3 = `data: ${JSON.stringify({
        choices: [{ index: 0, delta: { content: '!' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 18, completion_tokens: 5, total_tokens: 23 },
      })}\n\ndata: [DONE]\n\n`

      res.write(chunk1.slice(0, 20))
      res.write(chunk1.slice(20))
      const utf8Buf = Buffer.from(chunk2, 'utf8')
      res.write(utf8Buf.subarray(0, utf8Buf.length - 10))
      res.write(utf8Buf.subarray(utf8Buf.length - 10))
      res.end(chunk3)
    })

    const adapter = new OpenAICompatibleModelAdapter(
      new ToolRegistry([]),
      async () => createRuntime(server.baseUrl, { maxOutputTokens: 16_384 }),
    )

    const messages: ChatMessage[] = [
      { role: 'system', content: 'You are concise.' },
      { role: 'user', content: 'Say hi' },
      { role: 'assistant_thinking', blocks: [{ type: 'thinking', thinking: 'ignored' }] },
    ]

    const step = await adapter.next(messages, { tools: [] })

    assert.equal(seenUrl, '/v1/chat/completions')
    assert.equal(seenHeaders.authorization, 'Bearer test-openai-key')
    assert.equal(seenHeaders['anthropic-version'], undefined)
    assert.equal(seenHeaders['x-api-key'], undefined)
    assert.equal(seenBody.model, 'example-model')
    assert.equal(seenBody.stream, true)
    assert.equal(seenBody.max_tokens, 16_384)
    assert.equal('tools' in seenBody, false)
    assert.deepEqual(seenBody.messages, [
      { role: 'system', content: 'You are concise.' },
      { role: 'user', content: 'Say hi' },
    ])

    assert.equal(step.type, 'assistant')
    assert.equal(step.content, 'Hello 世界!')
    assert.equal(step.kind, 'final')
    assert.equal(step.diagnostics?.stopReason, 'stop')
    assert.deepEqual(step.usage, {
      inputTokens: 18,
      outputTokens: 5,
      totalTokens: 23,
      source: 'openai-compatible',
    })
  })

  it('assembles fragmented and interleaved multi-tool calls by stream index', async () => {
    let seenBody: Record<string, unknown> = {}

    const server = await startServer((_req, res, bodyText) => {
      seenBody = JSON.parse(bodyText)
      res.writeHead(200, { 'content-type': 'text/event-stream' })

      const frames = [
        {
          choices: [{
            index: 0,
            delta: {
              content: 'Checking both notes.',
              tool_calls: [
                { index: 0, id: 'call_', type: 'function', function: { name: 'read_', arguments: '{"ke' } },
              ],
            },
            finish_reason: null,
          }],
        },
        {
          choices: [{
            index: 0,
            delta: {
              tool_calls: [
                { index: 1, id: 'call_2', type: 'function', function: { name: 'read_note', arguments: '{"key":' } },
                { index: 0, id: '1', function: { name: 'note', arguments: 'y":"alpha"}' } },
              ],
            },
            finish_reason: null,
          }],
        },
        {
          choices: [{
            index: 0,
            delta: {
              tool_calls: [
                { index: 1, function: { arguments: '"beta"}' } },
              ],
            },
            finish_reason: 'tool_calls',
          }],
        },
      ]

      for (const frame of frames) {
        res.write(`data: ${JSON.stringify(frame)}\n\n`)
      }
      res.end('data: [DONE]\n\n')
    })

    const adapter = new OpenAICompatibleModelAdapter(
      new ToolRegistry([]),
      async () => createRuntime(server.baseUrl, { supportsTools: true }),
    )

    const step = await adapter.next(
      [{ role: 'user', content: 'Read alpha and beta' }],
      { tools: [sampleTool] },
    )

    assert.deepEqual(seenBody.tools, [
      {
        type: 'function',
        function: {
          name: 'read_note',
          description: 'Read a note by key',
          parameters: sampleTool.inputSchema,
        },
      },
    ])

    assert.equal(step.type, 'tool_calls')
    assert.equal(step.content, 'Checking both notes.')
    assert.deepEqual(step.calls, [
      { id: 'call_1', toolName: 'read_note', input: { key: 'alpha' } },
      { id: 'call_2', toolName: 'read_note', input: { key: 'beta' } },
    ])
  })

  it('replays multiple tool results with original tool_call_id across the existing agent loop', async () => {
    const requests: Array<{ messages: Array<Record<string, unknown>> }> = []

    const server = await startServer((_req, res, bodyText) => {
      const parsed = JSON.parse(bodyText) as { messages: Array<Record<string, unknown>> }
      requests.push(parsed)
      res.writeHead(200, { 'content-type': 'text/event-stream' })

      if (requests.length === 1) {
        res.write(`data: ${JSON.stringify({
          choices: [{
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, id: 'call_alpha', type: 'function', function: { name: 'read_note', arguments: '{"key":"a"}' } },
                { index: 1, id: 'call_beta', type: 'function', function: { name: 'read_note', arguments: '{"key":"b"}' } },
              ],
            },
            finish_reason: 'tool_calls',
          }],
        })}\n\n`)
        res.end('data: [DONE]\n\n')
        return
      }

      res.write(`data: ${JSON.stringify({
        choices: [{
          index: 0,
          delta: { content: '<final>Combined a=one and b=two.' },
          finish_reason: 'stop',
        }],
      })}\n\n`)
      res.end('data: [DONE]\n\n')
    })

    const notes: Record<string, string> = { a: 'one', b: 'two' }
    const tools = new ToolRegistry([
      {
        name: 'read_note',
        description: 'Read a note by key',
        inputSchema: sampleTool.inputSchema,
        schema: z.object({ key: z.string() }),
        async run(input) {
          return { ok: true, output: notes[input.key] ?? 'missing' }
        },
      },
    ])
    const permissions = new PermissionManager(process.cwd())
    const adapter = new OpenAICompatibleModelAdapter(
      tools,
      async () => createRuntime(server.baseUrl, { supportsTools: true }),
    )

    const result = await runAgentTurnWithOutcome({
      model: adapter,
      tools,
      messages: [
        { role: 'system', content: 'Use read_note.' },
        { role: 'user', content: 'Read a and b' },
      ],
      cwd: process.cwd(),
      permissions,
    })

    assert.equal(result.outcome, 'final')
    assert.equal(result.toolCalls, 2)
    assert.equal(requests.length, 2)

    const replayMessages = requests[1].messages
    assert.deepEqual(replayMessages, [
      { role: 'system', content: 'Use read_note.' },
      { role: 'user', content: 'Read a and b' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_alpha', type: 'function', function: { name: 'read_note', arguments: '{"key":"a"}' } },
          { id: 'call_beta', type: 'function', function: { name: 'read_note', arguments: '{"key":"b"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_alpha', content: 'one' },
      { role: 'tool', tool_call_id: 'call_beta', content: 'two' },
    ])
  })

  it('propagates HTTP 401 authentication errors without retrying', async () => {
    let requestCount = 0
    const server = await startServer((_req, res) => {
      requestCount += 1
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Invalid API key' } }))
    })

    const adapter = new OpenAICompatibleModelAdapter(
      new ToolRegistry([]),
      async () => createRuntime(server.baseUrl),
    )

    await assert.rejects(
      adapter.next([{ role: 'user', content: 'hello' }], { tools: [] }),
      (error: unknown) => {
        assert.ok(error instanceof ModelRequestError)
        assert.equal(error.status, 401)
        assert.match(error.message, /Invalid API key/)
        return true
      },
    )
    assert.equal(requestCount, 1)
  })

  it('aborts promptly before fetch and while streaming SSE', async () => {
    let requestCount = 0
    let markStreamStarted: (() => void) | undefined
    const streamStarted = new Promise<void>(resolve => {
      markStreamStarted = resolve
    })

    const server = await startServer((_req, res) => {
      requestCount += 1
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({
        choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }],
      })}\n\n`)
      markStreamStarted?.()
      // Keep stream open until the client aborts.
    })

    const adapter = new OpenAICompatibleModelAdapter(
      new ToolRegistry([]),
      async () => createRuntime(server.baseUrl),
    )

    const preAborted = new AbortController()
    preAborted.abort(new Error('already cancelled'))
    await assert.rejects(
      adapter.next([{ role: 'user', content: 'skip' }], { tools: [], signal: preAborted.signal }),
      /already cancelled/,
    )
    assert.equal(requestCount, 0)

    const controller = new AbortController()
    const pending = adapter.next(
      [{ role: 'user', content: 'wait' }],
      { tools: [], signal: controller.signal },
    )

    await streamStarted
    controller.abort(new Error('cancelled by user'))

    await assert.rejects(pending, /cancelled by user|abort/i)
    assert.equal(requestCount, 1)
  })

  it('rejects malformed SSE streams (invalid JSON, truncated stream, non-SSE content-type)', async () => {
    let mode: 'bad-json' | 'truncated' | 'non-sse' = 'bad-json'
    const server = await startServer((_req, res) => {
      if (mode === 'non-sse') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('plain text error')
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (mode === 'bad-json') {
        res.end('data: {not-valid-json\n\n')
        return
      }
      res.end(`data: ${JSON.stringify({
        choices: [{ index: 0, delta: { content: 'cut off' }, finish_reason: null }],
      })}\n\n`)
    })

    const adapter = new OpenAICompatibleModelAdapter(
      new ToolRegistry([]),
      async () => createRuntime(server.baseUrl),
    )

    mode = 'bad-json'
    await assert.rejects(
      adapter.next([{ role: 'user', content: 'hi' }], { tools: [] }),
      /malformed/i,
    )

    mode = 'truncated'
    await assert.rejects(
      adapter.next([{ role: 'user', content: 'hi' }], { tools: [] }),
      /malformed|completion/i,
    )

    mode = 'non-sse'
    await assert.rejects(
      adapter.next([{ role: 'user', content: 'hi' }], { tools: [] }),
      /content-type|malformed/i,
    )
  })

  it('rejects invalid or non-object tool call arguments after assembly', async () => {
    let payload = '{"key":'
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({
        choices: [{
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, id: 'call_bad', type: 'function', function: { name: 'read_note', arguments: payload } },
            ],
          },
          finish_reason: 'tool_calls',
        }],
      })}\n\n`)
      res.end('data: [DONE]\n\n')
    })

    const adapter = new OpenAICompatibleModelAdapter(
      new ToolRegistry([]),
      async () => createRuntime(server.baseUrl, { supportsTools: true }),
    )

    payload = '{"key":'
    await assert.rejects(
      adapter.next([{ role: 'user', content: 'hi' }], { tools: [sampleTool] }),
      /invalid tool call arguments/i,
    )

    payload = '[1, 2, 3]'
    await assert.rejects(
      adapter.next([{ role: 'user', content: 'hi' }], { tools: [sampleTool] }),
      /invalid tool call arguments/i,
    )
  })

  it('rejects missing explicit limits, disabled tool support, and oversized requests without calling the endpoint', async () => {
    let requestCount = 0
    const server = await startServer((_req, res) => {
      requestCount += 1
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: [DONE]\n\n')
    })

    // Missing explicit contextWindow even for a known model alias.
    const missingContext = new OpenAICompatibleModelAdapter(
      new ToolRegistry([]),
      async () => createRuntime(server.baseUrl, { model: 'gpt-4o', contextWindow: undefined }),
    )
    await assert.rejects(
      missingContext.next([{ role: 'user', content: 'hi' }], { tools: [] }),
      /contextWindow/i,
    )

    // Missing explicit maxOutputTokens even for a known model alias.
    const missingOutput = new OpenAICompatibleModelAdapter(
      new ToolRegistry([]),
      async () => createRuntime(server.baseUrl, { model: 'gpt-4o', maxOutputTokens: undefined }),
    )
    await assert.rejects(
      missingOutput.next([{ role: 'user', content: 'hi' }], { tools: [] }),
      /maxOutputTokens/i,
    )

    // Output limit >= context window.
    const invalidBudget = new OpenAICompatibleModelAdapter(
      new ToolRegistry([]),
      async () => createRuntime(server.baseUrl, { contextWindow: 4_096, maxOutputTokens: 4_096 }),
    )
    await assert.rejects(
      invalidBudget.next([{ role: 'user', content: 'hi' }], { tools: [] }),
      /maxOutputTokens.*contextWindow/i,
    )

    // Tool-bearing request rejected when supportsTools is unset/false.
    const toolsDisabled = new OpenAICompatibleModelAdapter(
      new ToolRegistry([]),
      async () => createRuntime(server.baseUrl, { supportsTools: undefined }),
    )
    await assert.rejects(
      toolsDisabled.next([{ role: 'user', content: 'hi' }], { tools: [sampleTool] }),
      /tool support/i,
    )

    // Tool-bearing history rejected when supportsTools is false.
    await assert.rejects(
      toolsDisabled.next(
        [
          { role: 'user', content: 'hi' },
          { role: 'assistant_tool_call', toolUseId: 'c1', toolName: 'read_note', input: { key: 'a' } },
          { role: 'tool_result', toolUseId: 'c1', toolName: 'read_note', content: 'ok', isError: false },
        ],
        { tools: [] },
      ),
      /tool support/i,
    )

    // Oversized history + reserved output rejected without mutating messages.
    const smallWindow = new OpenAICompatibleModelAdapter(
      new ToolRegistry([]),
      async () => createRuntime(server.baseUrl, { contextWindow: 256, maxOutputTokens: 128, supportsTools: true }),
    )
    const oversizedMessages: ChatMessage[] = [
      { role: 'system', content: 's'.repeat(300) },
      { role: 'user', content: 'u'.repeat(300) },
    ]
    const snapshot = structuredClone(oversizedMessages)
    await assert.rejects(
      smallWindow.next(oversizedMessages, { tools: [] }),
      /context window|exceeds/i,
    )
    assert.deepEqual(oversizedMessages, snapshot)

    // Oversized tool schemas + reserved output rejected.
    const largeTool: ModelToolDefinition = {
      name: 'large_schema_tool',
      description: 'd'.repeat(500),
      inputSchema: { type: 'object', properties: { payload: { type: 'string', description: 'p'.repeat(500) } } },
    }
    await assert.rejects(
      smallWindow.next([{ role: 'user', content: 'hi' }], { tools: [largeTool] }),
      /context window|exceeds/i,
    )

    assert.equal(requestCount, 0)
  })
})
