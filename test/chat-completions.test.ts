import assert from 'node:assert/strict'
import { it } from 'node:test'
import { z } from 'zod'
import { runAgentTurn } from '../src/agent-loop.js'
import { HttpModelAdapter } from '../src/anthropic-adapter.js'
import { PlanManager } from '../src/plan/manager.js'
import { createUpdatePlanTool } from '../src/tools/plan.js'
import { ToolRegistry } from '../src/tool.js'
import type { ChatMessage } from '../src/types.js'

it('preserves the wire prefix across plan creation, long tool output and a subsequent turn', async t => {
  const baseUrl = 'https://api.siliconflow.cn/v1/chat/completions'
  const modelName = 'deepseek-ai/DeepSeek-V4.1-Flash'
  const plan = new PlanManager('session')
  const tools = new ToolRegistry([createUpdatePlanTool(plan), {
    name: 'long_output', description: 'Return a long result', inputSchema: { type: 'object' },
    schema: z.object({}), async run() { return { ok: true, output: 'a'.repeat(17000) } },
  }])
  const model = new HttpModelAdapter(tools, async () => ({
    model: modelName, baseUrl, apiKey: 'fixture', mcpServers: {}, sourceSummary: 'test',
  }))
  const requests: { role: string; content: string; tool_call_id?: string }[][] = []
  const calls = [
    { type: 'function', id: 'p', function: { name: 'update_plan',
      arguments: JSON.stringify({ todos: [{ title: 'Review result', status: 'pending' }] }) } },
    { type: 'function', id: 'r', function: { name: 'long_output', arguments: '{}' } },
  ]
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    assert.equal(url, baseUrl)
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer fixture')
    assert.equal(body.model, modelName)
    assert.equal(body.tools[0].function.name, 'update_plan')
    assert.deepEqual(body.tools[0].function.parameters, tools.list()[0].inputSchema)
    requests.push(body.messages)
    const message = requests.length === 1
      ? { role: 'assistant', content: '<progress>Checking</progress>', reasoning_content: 'Inspect first.', tool_calls: calls }
       : requests.length === 2
        ? { role: 'assistant', tool_calls: [{ ...calls[1], id: 'r2' }] }
        : { role: 'assistant', content: '<final>Done</final>' }
    return Response.json({ choices: [{ message }], usage: {
      prompt_tokens: 90, completion_tokens: 10, total_tokens: 100, prompt_cache_hit_tokens: 40,
    } })
  })

  const messages: ChatMessage[] = [{ role: 'system', content: 'Base' }, { role: 'user', content: 'Review' }]
  const args = { model, tools, plan, cwd: process.cwd() }
  const history = await runAgentTurn({ ...args, messages })
  await runAgentTurn({ ...args, messages: [...history, { role: 'user', content: 'Continue' }] })
  assert.equal(requests.length, 4)
  const [first, second, third, fourth] = requests
  assert.deepEqual(second.slice(0, first.length), first)
  assert.deepEqual(third.slice(0, second.length), second)
  assert.deepEqual(fourth.slice(0, third.length), third)
  assert.deepEqual(first.map(m => m.role), ['system', 'user'])
  const appended = second.slice(first.length)
  assert.deepEqual(appended.map(m => m.role), ['assistant', 'tool', 'tool'])
  assert.deepEqual(appended[0], { role: 'assistant', content: '<progress>\nChecking\n</progress>',
    reasoning_content: 'Inspect first.', tool_calls: calls })
  assert.deepEqual(appended.slice(1, 3).map(m => m.tool_call_id), ['p', 'r'])
  assert.deepEqual(third.slice(second.length).map(m => m.role), ['assistant', 'tool', 'user'])
  assert.match(third.at(-1)!.content, /^<system-reminder>\nSession plan \(0\/1 completed\)/)
  assert.match(third.at(-1)!.content, /Review result/)
  assert.deepEqual(fourth.slice(third.length).map(m => m.role), ['assistant', 'user'])
  const final = history.at(-1)
  assert.ok(final?.role === 'assistant')
  assert.equal(final.content, 'Done')
  assert.equal(final.providerUsage?.cachedInputTokens, 40)
})

it('passes empty and truncated tool arguments to registry validation instead of throwing SyntaxError', async t => {
  let runs = 0
  const tools = new ToolRegistry([{
    name: 'needs_x', description: 'Requires x', inputSchema: { type: 'object', required: ['x'], properties: { x: { type: 'string' } } },
    schema: z.object({ x: z.string() }),
    async run() { runs++; return { ok: true, output: 'Unexpected execution' } },
  }])
  const model = new HttpModelAdapter(tools, async () => ({
    model: 'fixture', baseUrl: 'https://example.test/v1/chat/completions', apiKey: 'fixture', mcpServers: {}, sourceSummary: 'test',
  }))
  const requests: { role: string; content: string }[][] = []
  t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)).messages)
    return Response.json({ choices: [{ message: requests.length === 1
      ? { role: 'assistant', tool_calls: ['', '{"x":'].map((args, i) => ({
        type: 'function', id: `invalid-${i}`, function: { name: 'needs_x', arguments: args },
      })) }
      : { role: 'assistant', content: '<final>Handled tool errors.</final>' } }] })
  })
  const history = await runAgentTurn({ model, tools, cwd: process.cwd(), messages: [{ role: 'user', content: 'Read x' }] })
  assert.equal(requests.length, 2)
  assert.equal(runs, 0)
  const errors = history.filter(message => message.role === 'tool_result')
  assert.equal(errors.length, 2)
  assert.ok(errors.every(message => message.isError && message.content.includes('invalid_type')))
  assert.ok(requests[1].filter(message => message.role === 'tool').every(message => message.content.startsWith('Error: ')))
  assert.deepEqual(history.at(-1), { role: 'assistant', content: 'Handled tool errors.' })
})
