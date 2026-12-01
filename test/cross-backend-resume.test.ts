import assert from 'node:assert/strict'
import { it, type TestContext } from 'node:test'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { HttpModelAdapter } from '../src/anthropic-adapter.js'
import { runAgentTurn } from '../src/agent-loop.js'
import { saveSession, loadSession, clearSession } from '../src/session.js'
import { normalizeEndpointUrl } from '../src/model-http.js'
import { ToolRegistry } from '../src/tool.js'
import type { ChatMessage } from '../src/types.js'

type Block = Record<string, unknown> & { type: string }
type RequestBody = {
  system?: Block[]
  tools?: Block[]
  messages: { role: string; content: Block[] }[]
}
const chatUrl = 'https://chat.test/v1/chat/completions'
const officialUrl = 'https://claude.test'
const proxyUrl = 'https://proxy.test/anthropic'
const tools = new ToolRegistry([{
  name: 'echo', description: 'Echo', inputSchema: { type: 'object' }, schema: z.object({}),
  async run() { return { ok: true, output: 'echo-result' } },
}])
const initial = (): ChatMessage[] => [{ role: 'system', content: 'System' }, { role: 'user', content: 'Inspect' }]
const signed = (issuer: string): Block[] => [
  { type: 'thinking', thinking: `${issuer} reasoning`, signature: `${issuer}-sig-1` },
  { type: 'redacted_thinking', data: `${issuer}-data-1` },
]

// Return HTTP 400, rather than throwing assertions inside fetch, just like a protocol gateway.
function validate(body: RequestBody, issuer: string): void {
  let previous = ''
  const calls = new Set<string>()
  for (const message of body.messages) {
    assert.ok(['user', 'assistant'].includes(message.role))
    assert.notEqual(message.role, previous)
    previous = message.role
    assert.ok(Array.isArray(message.content) && message.content.length > 0)
    for (const block of message.content) {
      if (block.type === 'thinking') {
        assert.deepEqual(Object.keys(block).sort(), ['signature', 'thinking', 'type'])
        assert.ok(typeof block.thinking === 'string' && block.thinking.length > 0)
        assert.ok(typeof block.signature === 'string' && block.signature.startsWith(`${issuer}-sig-`))
      } else if (block.type === 'redacted_thinking') {
        assert.deepEqual(Object.keys(block).sort(), ['data', 'type'])
        assert.ok(typeof block.data === 'string' && block.data.startsWith(`${issuer}-data-`))
      } else if (block.type === 'tool_use') {
        assert.equal(message.role, 'assistant')
        assert.ok(typeof block.id === 'string' && /^[a-zA-Z0-9_-]+$/.test(block.id))
        assert.ok(!calls.has(block.id))
        calls.add(block.id)
      } else if (block.type === 'tool_result') {
        assert.equal(message.role, 'user')
        assert.ok(typeof block.tool_use_id === 'string' && /^[a-zA-Z0-9_-]+$/.test(block.tool_use_id))
        assert.ok(calls.delete(block.tool_use_id))
      }
    }
  }
  assert.equal(calls.size, 0)
  const marks = JSON.stringify(body).match(/"cache_control":/g) ?? []
  assert.ok(marks.length <= 4)
}

// Cache the serialized prefix at each breakpoint. Control annotations do not form model input.
function cachePrefixes(body: RequestBody): Buffer[] {
  const clean = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (key, item) => key === 'cache_control' ? undefined : item))
  const prefix: unknown[] = [clean(body.tools), clean(body.system)]
  const prefixes: Buffer[] = []
  for (const message of body.messages) {
    prefix.push(message.role)
    for (const block of message.content) {
      prefix.push(clean(block))
      if (block.cache_control) prefixes.push(Buffer.from(JSON.stringify(prefix)))
    }
  }
  return prefixes
}

function server(t: TestContext) {
  const requests: { url: string; body: RequestBody; hit: number }[] = []
  const statuses: number[] = []
  const counts = new Map<string, number>()
  const cache = new Map<string, Buffer[]>()
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    const count = counts.get(url) ?? 0
    counts.set(url, count + 1)
    if (url.includes('/chat/completions')) {
      // A strict chat endpoint rejects empty assistant shells and Claude reasoning leakage.
      for (const message of body.messages) {
        if (message.role === 'assistant') {
          assert.ok(message.content || message.tool_calls?.length || message.reasoning_content)
          if (message.reasoning_content) assert.ok(!/claude|proxy/.test(message.reasoning_content))
        }
      }
      requests.push({ url, body, hit: 0 })
      statuses.push(200)
      return Response.json({ choices: [{ message: count === 0 ? {
        role: 'assistant', content: 'Inspecting', reasoning_content: 'chat reasoning',
        tool_calls: ['functions.read_file:0', 'functions_read_file_0', 'functions/read_file:0'].map(id => ({
          id, type: 'function', function: { name: 'echo', arguments: '{}' },
        })),
      } : { role: 'assistant', content: '<final>chat done' } }] })
    }
    const issuer = url.startsWith(officialUrl) ? 'claude' : 'proxy'
    try { validate(body, issuer) } catch (error) {
      statuses.push(400)
      return Response.json({ error: { message: String(error) } }, { status: 400 })
    }
    const prefixes = cachePrefixes(body)
    const old = cache.get(url) ?? []
    const hit = Math.max(0, ...prefixes.filter(prefix => old.some(stored => stored.equals(prefix))).map(prefix => prefix.length))
    cache.set(url, [...old, ...prefixes])
    requests.push({ url, body, hit })
    statuses.push(200)
    return Response.json({
      content: count < 2 ? [...signed(issuer), { type: 'tool_use', id: `${issuer}_tool_${count}`, name: 'echo', input: {} }]
        : [...signed(issuer), { type: 'text', text: '<final>done' }],
      stop_reason: count < 2 ? 'tool_use' : 'end_turn',
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: Math.floor(hit / 4) },
    })
  })
  return { requests, statuses }
}

function adapter(baseUrl: string) {
  return new HttpModelAdapter(tools, async () => ({ baseUrl, model: 'fixture', apiKey: 'key', mcpServers: {}, sourceSummary: 'test' }))
}
async function turn(baseUrl: string, messages: ChatMessage[]) {
  return runAgentTurn({ model: adapter(baseUrl), tools, messages, cwd: process.cwd() })
}
const sessionCwd = path.join(os.tmpdir(), 'minicode-cross-backend-resume-test')
async function resume(t: TestContext, messages: ChatMessage[]) {
  const id = randomUUID()
  t.after(() => clearSession(sessionCwd, id))
  await saveSession(sessionCwd, id, messages)
  const loaded = await loadSession(sessionCwd, id)
  assert.ok(loaded)
  assert.deepEqual(loaded, messages.slice(1))
  return [messages[0], ...loaded, { role: 'user', content: 'Continue' } as ChatMessage]
}
const blocks = (body: RequestBody) => body.messages.flatMap(message => message.content)

it('resumes Chat Completions on Anthropic with collision-free paired IDs and no unsigned thinking', async t => {
  const mock = server(t)
  const history = await turn(chatUrl, initial())
  assert.ok(history.some(message => message.role === 'assistant_thinking' && message.origin === `chat_completions:${chatUrl}`))
  const loaded = await resume(t, history)
  await turn(officialUrl, loaded)
  const requests = mock.requests.filter(request => request.url.startsWith(officialUrl))
  assert.equal(requests.length, 3)
  for (const request of requests) {
    const content = blocks(request.body)
    assert.ok(!JSON.stringify(content).includes('chat reasoning'))
    const ids = content.filter(block => block.type === 'tool_use').slice(0, 3).map(block => block.id)
    assert.equal(new Set(ids).size, 3)
    assert.equal(ids[1], 'functions_read_file_0')
    assert.deepEqual(content.filter(block => block.type === 'tool_result').slice(0, 3).map(block => block.tool_use_id), ids)
    assert.ok(JSON.stringify(content).includes('chat done'))
    assert.ok(JSON.stringify(content).includes('echo-result'))
  }
  assert.deepEqual(blocks(requests[0].body).filter(block => block.type === 'thinking'), [])
  assert.ok(mock.statuses.every(status => status === 200))
})

it('upgrades persisted f8d2249 unsigned thinking without origin', async t => {
  const mock = server(t)
  const messages: ChatMessage[] = [...initial(), { role: 'assistant_thinking', blocks: [
    { type: 'thinking', thinking: 'old unsigned' },
    { type: 'thinking', thinking: 'empty signature', signature: '' },
    { type: 'redacted_thinking', data: '' },
    { type: 'redacted_thinking', data: 42 },
  ] }, { role: 'assistant', content: 'old answer' }]
  await turn(officialUrl, await resume(t, messages))
  assert.equal(mock.requests.length, 3)
  assert.ok(!JSON.stringify(mock.requests[0].body).includes('old unsigned'))
  assert.ok(mock.statuses.every(status => status === 200))
})

it('isolates proxy signatures on official Claude and replays newly issued official blocks', async t => {
  const mock = server(t)
  const history = await turn(proxyUrl, initial())
  assert.ok(history.some(message => message.role === 'assistant_thinking' && message.origin === `anthropic:${proxyUrl}/v1/messages`))
  await turn(officialUrl, await resume(t, history))
  const official = mock.requests.filter(request => request.url.startsWith(officialUrl))
  assert.equal(official.length, 3)
  for (const request of official) {
    assert.ok(!JSON.stringify(request.body).includes('proxy-sig'))
    assert.ok(!JSON.stringify(request.body).includes('proxy-data'))
  }
  assert.deepEqual(blocks(official[1].body).filter(block => ['thinking', 'redacted_thinking'].includes(block.type)), signed('claude'))
  assert.ok(mock.statuses.every(status => status === 200))
})

for (const legacy of [false, true]) {
  it(`resumes ${legacy ? 'legacy' : 'current'} Claude on chat without leaking thinking or empty assistant shells`, async t => {
    const mock = server(t)
    const history = await turn(officialUrl, initial())
    if (legacy) for (const message of history) if (message.role === 'assistant_thinking') delete message.origin
    // Standalone trailing redacted thinking used to create an empty assistant message.
    history.push({ role: 'user', content: 'More' }, { role: 'assistant_thinking', blocks: [{ type: 'redacted_thinking', data: 'claude-data-tail' }] })
    const result = await turn(chatUrl, await resume(t, history))
    const chat = mock.requests.filter(request => request.url === chatUrl)
    assert.equal(chat.length, 2)
    assert.ok(!JSON.stringify(chat[0].body).includes('reasoning_content'))
    assert.ok(JSON.stringify(chat[1].body).includes('chat reasoning'))
    assert.ok(result.some(message => message.role === 'assistant_thinking' && message.origin === `chat_completions:${chatUrl}`))
    assert.ok(mock.statuses.every(status => status === 200))
  })
}

it('preserves legacy Claude signatures and usage through resume with byte-prefix cache hits at every later tool step', async t => {
  const mock = server(t)
  const usage = { source: 'anthropic', inputTokens: 100, outputTokens: 10, totalTokens: 110 }
  const messages: ChatMessage[] = [...initial(),
    { role: 'assistant_thinking', blocks: signed('claude') as Extract<ChatMessage, { role: 'assistant_thinking' }>['blocks'] },
    { role: 'assistant', content: 'legacy answer', providerUsage: usage },
  ]
  const loaded = await resume(t, messages)
  assert.deepEqual(loaded.find(message => message.role === 'assistant'), messages[3])
  const result = await turn(officialUrl, loaded)
  assert.equal(mock.requests.length, 3)
  for (const request of mock.requests) {
    assert.deepEqual(blocks(request.body).filter(block => ['thinking', 'redacted_thinking'].includes(block.type)).slice(0, 2), signed('claude'))
  }
  assert.equal(mock.requests[0].hit, 0)
  assert.ok(mock.requests.slice(1).every(request => request.hit > 0))
  const final = result.at(-1)
  assert.ok(final?.role === 'assistant' && (final.providerUsage?.cachedInputTokens ?? 0) > 0)
  assert.ok(mock.statuses.every(status => status === 200))
})

it('normalizes endpoint identity without credentials, queries, fragments or trailing slashes', () => {
  assert.equal(normalizeEndpointUrl('https://user:password@EXAMPLE.test:443/anthropic/v1/messages///?key=secret#fragment'), 'https://example.test/anthropic/v1/messages')
  assert.notEqual(normalizeEndpointUrl(proxyUrl), normalizeEndpointUrl(officialUrl))
})

it('strict protocol mock returns 400 for invalid signatures, extra fields, IDs, roles, empty content and excess cache marks', async t => {
  server(t)
  const valid: RequestBody = { messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }, { role: 'assistant', content: signed('claude') }] }
  const invalid: RequestBody[] = [
    ...[
      { type: 'thinking', thinking: 'unsigned' },
      { type: 'thinking', thinking: '', signature: 'claude-sig-1' },
      ...signed('proxy'),
      { ...signed('claude')[0], origin: 'custom' },
      { ...signed('claude')[0], cache_control: { type: 'ephemeral' } },
      { ...signed('claude')[1], origin: 'custom' },
      { type: 'redacted_thinking', data: '' },
      { type: 'tool_use', id: 'functions.echo:0' },
    ].map(block => ({ messages: [valid.messages[0], { role: 'assistant', content: [block] }] })),
    { messages: [{ role: 'user', content: [] }] },
    { messages: [valid.messages[0], valid.messages[0]] },
    { messages: [{ role: 'tool', content: [{ type: 'text', text: 'bad role' }] }] },
    { ...valid, tools: Array.from({ length: 5 }, () => ({ type: 'tool', cache_control: {} })) },
  ]
  for (const body of invalid) {
    const response = await fetch(`${officialUrl}/v1/messages`, { method: 'POST', body: JSON.stringify(body) })
    assert.equal(response.status, 400)
  }
})

it('chat replay accepts legacy unsigned reasoning and normalized same-origin reasoning but drops other endpoints and empty blocks', async t => {
  const mock = server(t)
  const origin = `chat_completions:${chatUrl}`
  const messages: ChatMessage[] = [...initial(),
    { role: 'assistant_thinking', blocks: [{ type: 'thinking', thinking: 'legacy reasoning' }] },
    { role: 'assistant', content: 'legacy answer' },
    { role: 'user', content: 'Next' },
    { role: 'assistant_thinking', origin: 'chat_completions:https://other.test/v1/chat/completions', blocks: [{ type: 'thinking', thinking: 'foreign reasoning' }] },
    { role: 'assistant_thinking', origin, blocks: [{ type: 'thinking', thinking: '' }] },
    { role: 'assistant_thinking', origin, blocks: [{ type: 'redacted_thinking', data: 'opaque' }] },
    { role: 'assistant_thinking', origin, blocks: [{ type: 'thinking', thinking: 'same endpoint reasoning' }] },
    { role: 'assistant', content: 'same endpoint answer' },
  ]
  const step = await adapter(`${chatUrl}///?key=rotated`).next(await resume(t, messages))
  assert.equal(step.thinkingOrigin, origin)
  const wire = JSON.stringify(mock.requests[0].body)
  assert.ok(wire.includes('legacy reasoning'))
  assert.ok(wire.includes('same endpoint reasoning'))
  assert.ok(!wire.includes('foreign reasoning'))
})
