import { describe, it, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { AnthropicModelAdapter } from '../src/anthropic-adapter.js'
import { runAgentTurn } from '../src/agent-loop.js'
import { GoalManager } from '../src/goal/manager.js'
import { nextGoalReminder } from '../src/goal/context.js'
import { PlanManager } from '../src/plan/manager.js'
import { createGoalTools } from '../src/tools/goal.js'
import { createUpdatePlanTool } from '../src/tools/plan.js'
import { ToolRegistry } from '../src/tool.js'
import { tokenCountWithEstimation } from '../src/utils/token-estimator.js'
import type { ChatMessage, ModelToolDefinition } from '../src/types.js'

type WireBlock = { type: string; cache_control?: { type: string }; [key: string]: unknown }
type WireMessage = { role: string; content: WireBlock[] }
type WireRequest = {
  system?: WireBlock[]
  tools: { name: string; cache_control?: { type: string } }[]
  messages: WireMessage[]
}
const ephemeral = { type: 'ephemeral' }
const done = { stop_reason: 'end_turn', content: [{ type: 'text', text: '<final>Done</final>' }] }

function fixture(t: TestContext, tools = new ToolRegistry([]), response: (step: number) => unknown = () => done) {
  const requests: WireRequest[] = []
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
    assert.equal(url, 'https://example.test/v1/messages')
    requests.push(JSON.parse(String(init.body)))
    return Response.json(response(requests.length))
  })
  const adapter = new AnthropicModelAdapter(tools, async () => ({
    model: 'test-model', baseUrl: 'https://example.test', apiKey: 'fixture', mcpServers: {}, sourceSummary: 'test',
  }))
  return { adapter, requests }
}

function markedBlocks(request: WireRequest): Array<{ cache_control?: { type: string } }> {
  return [...request.tools, ...(request.system ?? []), ...request.messages.flatMap(message => message.content)]
    .filter(block => block.cache_control !== undefined)
}

function withoutMarks(messages: WireMessage[]): WireMessage[] {
  return messages.map(message => ({ ...message, content: message.content.map(({ cache_control: _mark, ...block }) => block) }))
}

describe('Anthropic prompt caching', () => {
  it('slides two user boundaries across tool steps and Plan/Goal reminders while preserving the payload prefix', async t => {
    const plan = new PlanManager('cache-test')
    const goal = new GoalManager(plan)
    goal.create('Inspect the result')
    const tools = new ToolRegistry([createUpdatePlanTool(plan), ...createGoalTools(goal), {
      name: 'read_result', description: 'Read a fixture', inputSchema: { type: 'object' }, schema: z.object({}),
      async run() { return { ok: true, output: 'a'.repeat(17_000) } },
    }])
    const definitionsBefore = tools.list().map(({ name, description, inputSchema }) => ({ name, description, inputSchema: structuredClone(inputSchema) }))
    const usage = { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 5 }
    const { adapter, requests } = fixture(t, tools, step => {
      if (step === 1) return { usage, content: [
        { type: 'thinking', thinking: 'Plan first', signature: 'signed' },
        { type: 'tool_use', id: 'plan', name: 'update_plan', input: { todos: [{ title: 'Read result', status: 'pending' }] } },
      ] }
      if (step === 2) return { usage, content: [
        { type: 'redacted_thinking', data: 'opaque' },
        { type: 'tool_use', id: 'criteria', name: 'update_goal', input: { action: 'set_criteria', criteria: ['Read result'] } },
        { type: 'tool_use', id: 'read', name: 'read_result', input: {} },
      ] }
      if (step === 3) return { usage, content: [{ type: 'tool_use', id: 'read-again', name: 'read_result', input: {} }] }
      return { ...done, usage }
    })
    const history = await runAgentTurn({ model: adapter, tools, plan,
      runtimeReminder: messages => nextGoalReminder(messages, goal), cwd: process.cwd(),
      messages: [{ role: 'system', content: 'Static instructions' }, { role: 'user', content: 'Inspect' }],
    })
    assert.equal(requests.length, 4)
    for (const [index, request] of requests.entries()) {
      assert.deepEqual(request.tools.map(tool => tool.cache_control), [undefined, undefined, undefined, ephemeral])
      assert.equal(request.system?.length, 1)
      assert.equal(request.system?.[0].type, 'text')
      assert.deepEqual(request.system?.[0].cache_control, ephemeral)
      assert.deepEqual(request.system, requests[0].system)
      const users = request.messages.filter(message => message.role === 'user')
      assert.equal(users.length, index + 1)
      for (const [userIndex, user] of users.entries()) {
        assert.deepEqual(user.content.map(block => block.cache_control), user.content.map((_, blockIndex) =>
          userIndex >= users.length - 2 && blockIndex === user.content.length - 1 ? ephemeral : undefined))
      }
      for (const message of request.messages.filter(message => message.role === 'assistant')) {
        assert.ok(message.content.every(block => block.cache_control === undefined))
      }
      assert.equal(markedBlocks(request).length, 2 + Math.min(2, users.length))
      assert.ok(markedBlocks(request).length <= 4)
      if (index > 0) {
        const previous = requests[index - 1]
        const previousUsers = previous.messages.filter(message => message.role === 'user')
        assert.deepEqual(users.at(-2), previousUsers.at(-1), 'the previous tail breakpoint remains byte-for-byte equivalent')
        assert.deepEqual(withoutMarks(request.messages.slice(0, previous.messages.length)), withoutMarks(previous.messages))
      }
    }
    const tail = requests.at(-1)!.messages.at(-1)!
    assert.deepEqual(tail.content.map(block => block.type), ['tool_result', 'text', 'text'])
    assert.match(String(tail.content[1].text), /^<system-reminder>\nSession plan/)
    assert.match(String(tail.content[2].text), /^<system-reminder>\nActive Goal context/)
    assert.deepEqual(tools.list().map(({ name, description, inputSchema }) => ({ name, description, inputSchema })), definitionsBefore)
    assert.ok(tools.list().every(tool => !('cache_control' in tool)))
    assert.ok(history.every(message => !('cache_control' in message)))
    const last = history.at(-1)
    assert.ok(last?.role === 'assistant')
    assert.deepEqual(last.providerUsage, { inputTokens: 60, cachedInputTokens: 30, outputTokens: 5, totalTokens: 65, source: 'anthropic' })
    assert.equal(tokenCountWithEstimation(history).totalTokens, 65)
    goal.dispose()
  })

  it('marks only the last per-request tool without mutating definitions or provider thinking blocks', async t => {
    const { adapter, requests } = fixture(t)
    const tools: ModelToolDefinition[] = [
      Object.freeze({ name: 'first', description: 'First tool', inputSchema: Object.freeze({ type: 'object' }) }),
      Object.freeze({ name: 'last', description: 'Last tool', inputSchema: Object.freeze({ type: 'object' }) }),
    ]
    const thinking = Object.freeze({ type: 'thinking' as const, thinking: 'Reason', signature: 'signed' })
    const redacted = Object.freeze({ type: 'redacted_thinking' as const, data: 'opaque' })
    const messages: ChatMessage[] = [
      { role: 'user', content: 'Start' },
      { role: 'assistant_thinking', blocks: [thinking, redacted] },
      { role: 'assistant_tool_call', toolUseId: 't', toolName: 'last', input: {} },
      { role: 'tool_result', toolUseId: 't', toolName: 'last', content: '', isError: false },
      { role: 'user', content: '' },
    ]
    const original = structuredClone(messages)
    messages.forEach(Object.freeze)
    await adapter.next(messages, { tools })
    assert.deepEqual(requests[0].tools.map(tool => tool.cache_control), [undefined, ephemeral])
    const assistant = requests[0].messages[1]
    assert.deepEqual(assistant.content.slice(0, 2), [thinking, redacted])
    assert.deepEqual(requests[0].messages.at(-1)!.content, [
      { type: 'tool_result', tool_use_id: 't', content: '', is_error: false, cache_control: ephemeral },
      { type: 'text', text: '' },
    ])
    assert.deepEqual(messages, original)
    assert.ok(tools.every(tool => !('cache_control' in tool)))
    assert.equal('cache_control' in thinking, false)
    assert.equal('cache_control' in redacted, false)
  })

  it('omits empty system blocks and never marks empty text or thinking, even in assistant-only fallback', async t => {
    const { adapter, requests } = fixture(t)
    const thinking = { type: 'thinking' as const, thinking: 'Reason', signature: 'signed' }
    const redacted = { type: 'redacted_thinking' as const, data: 'opaque' }
    const cases: ChatMessage[][] = [
      [],
      [{ role: 'system', content: '' }, { role: 'user', content: '' }],
      [{ role: 'assistant_thinking', blocks: [thinking, redacted] }, { role: 'assistant', content: '' }],
      [{ role: 'user', content: '' }, { role: 'assistant', content: 'No assistant fallback when a user exists' }],
    ]
    for (const messages of cases) {
      await adapter.next(messages, { tools: [] })
      const request = requests.at(-1)!
      assert.equal('system' in request, false)
      assert.deepEqual(request.tools, [])
      assert.equal(markedBlocks(request).length, 0)
    }
    await adapter.next([
      { role: 'assistant', content: 'Cache this text' },
      { role: 'assistant_thinking', blocks: [thinking, redacted] },
      { role: 'assistant', content: '' },
    ])
    assert.deepEqual(requests.at(-1)!.messages[0].content, [
      { type: 'text', text: 'Cache this text', cache_control: ephemeral }, thinking, redacted, { type: 'text', text: '' },
    ])
    await adapter.next([
      { role: 'assistant_tool_call', toolUseId: 't', toolName: 'read', input: {} },
      { role: 'assistant_thinking', blocks: [thinking, redacted] },
    ])
    assert.deepEqual(requests.at(-1)!.messages[0].content, [
      { type: 'tool_use', id: 't', name: 'read', input: {}, cache_control: ephemeral }, thinking, redacted,
    ])
    assert.equal(markedBlocks(requests.at(-1)!).length, 1)
  })

  it('selects only the last two user messages even when the newest has no cacheable block', async t => {
    const { adapter, requests } = fixture(t)
    await adapter.next([
      { role: 'user', content: 'Old' }, { role: 'assistant', content: 'First' },
      { role: 'user', content: 'Recent' }, { role: 'user', content: '' }, { role: 'assistant', content: 'Second' },
      { role: 'user', content: '' },
    ])
    const users = requests[0].messages.filter(message => message.role === 'user')
    assert.deepEqual(users.map(message => message.content.map(block => block.cache_control)), [
      [undefined], [ephemeral, undefined], [undefined],
    ])
    assert.equal(markedBlocks(requests[0]).length, 1)
  })

  it('distinguishes absent and zero cache reads while retaining the total-token accounting', async t => {
    const usages = [
      { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 5 },
      { input_tokens: 10, cache_read_input_tokens: 0, output_tokens: 5 },
      { input_tokens: 10, output_tokens: 5 },
      { cache_read_input_tokens: 30 },
    ]
    const { adapter } = fixture(t, undefined, step => ({ ...done, usage: usages[step - 1] }))
    const expected = [
      { inputTokens: 60, cachedInputTokens: 30, outputTokens: 5, totalTokens: 65, source: 'anthropic' },
      { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, totalTokens: 15, source: 'anthropic' },
      { inputTokens: 10, outputTokens: 5, totalTokens: 15, source: 'anthropic' },
      { inputTokens: 30, cachedInputTokens: 30, outputTokens: 0, totalTokens: 30, source: 'anthropic' },
    ]
    for (const usage of expected) {
      const step = await adapter.next([{ role: 'user', content: 'Hello' }])
      assert.deepEqual(step.usage, usage)
    }
  })
})
