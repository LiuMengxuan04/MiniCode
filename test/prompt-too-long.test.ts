import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import type { AgentStep, ChatMessage, ModelAdapter } from '../src/types.js'
import { ModelRequestError } from '../src/utils/errors.js'
import { requestWithPromptTooLongRecovery } from '../src/prompt-too-long.js'
import { runAgentTurn, runAgentTurnWithOutcome } from '../src/agent-loop.js'
import { PlanManager } from '../src/plan/manager.js'
import { ToolRegistry } from '../src/tool.js'
import type { PermissionManager } from '../src/permissions.js'
import { computeContextStats } from '../src/utils/token-estimator.js'
import { SNIP_COMPACT_THRESHOLD } from '../src/compact/constants.js'

function makeMessages(count: number): ChatMessage[] {
  const messages: ChatMessage[] = [
    { role: 'system', content: 'You are a helpful assistant.' },
  ]
  for (let i = 0; i < count; i++) {
    messages.push({ role: 'user', content: `User message ${i}`.repeat(400) })
    messages.push({
      role: 'assistant',
      content: `Assistant response ${i}`.repeat(600),
    })
    if (i % 2 === 0) {
      messages.push({
        role: 'assistant_tool_call',
        toolUseId: `tool-${i}`,
        toolName: 'read_file',
        input: { path: `file-${i}.txt` },
      } as ChatMessage)
      messages.push({
        role: 'tool_result',
        toolUseId: `tool-${i}`,
        toolName: 'read_file',
        content: `file content ${i} `.repeat(900),
        isError: false,
      } as ChatMessage)
    }
  }
  return messages
}

const okStep: AgentStep = { type: 'assistant', content: 'ok' }

function makeAdapter(
  calls: Array<{ messages: ChatMessage[]; step: AgentStep | Error }>,
): { adapter: ModelAdapter; seen: ChatMessage[][] } {
  const seen: ChatMessage[][] = []
  const adapter: ModelAdapter = {
    async next(messages) {
      seen.push(messages)
      const entry = calls[seen.length - 1]!
      if (entry.step instanceof Error) {
        throw entry.step
      }
      return entry.step
    },
  }
  return { adapter, seen }
}

describe('requestWithPromptTooLongRecovery', () => {
  let messages: ChatMessage[]

  beforeEach(() => {
    messages = makeMessages(12)
  })

  afterEach(() => {})

  it('returns the step directly when the request succeeds', async () => {
    const { adapter, seen } = makeAdapter([
      { messages, step: okStep },
    ])
    const result = await requestWithPromptTooLongRecovery({
      model: adapter,
      modelName: 'test-model',
      messages,
    })
    assert.equal(result.step, okStep)
    assert.equal(seen.length, 1)
    assert.equal(result.messages, messages)
  })

  it('compacts and retries once on a prompt-too-long error', async () => {
    const ptl = new ModelRequestError('prompt is too long: 123 tokens > 100', 400)
    const { adapter, seen } = makeAdapter([
      { messages, step: ptl },
      { messages, step: okStep },
    ])
    const result = await requestWithPromptTooLongRecovery({
      model: adapter,
      modelName: 'test-model',
      messages,
    })
    assert.equal(seen.length, 2, 'should call the model twice')
    assert.equal(result.step, okStep)
    // second attempt must use compacted (different) messages
    assert.notEqual(result.messages, messages)
    assert.ok(result.messages.length < messages.length)
  })

  it('recovers even when the local utilization is below the snip threshold', async () => {
    // The provider rejected the request, so the transcript has to shrink even
    // though the local estimate sits far below the proactive threshold.
    const ptl = new ModelRequestError('prompt is too long', 400)
    const small = makeMessages(6)
    const { adapter, seen } = makeAdapter([
      { messages: small, step: ptl },
      { messages: small, step: okStep },
    ])

    const stats = computeContextStats(small, 'test-model')
    assert.ok(
      stats.utilization < SNIP_COMPACT_THRESHOLD,
      `expected utilization below the threshold, got ${stats.utilization}`,
    )

    const result = await requestWithPromptTooLongRecovery({
      model: adapter,
      modelName: 'test-model',
      messages: small,
    })

    assert.equal(seen.length, 2, 'should retry after the provider rejected the request')
    assert.equal(result.step, okStep)
    assert.ok(result.messages.length < small.length)
    assert.notEqual(result.messages, small)
  })

  it('awaits the full snip callback before retrying', async () => {
    const ptl = new ModelRequestError('prompt is too long', 400)
    let calls = 0
    let callbackFinished = false
    const adapter: ModelAdapter = {
      async next() {
        calls += 1
        if (calls === 1) throw ptl
        assert.equal(callbackFinished, true)
        return okStep
      },
    }

    await requestWithPromptTooLongRecovery({
      model: adapter,
      modelName: 'test-model',
      messages,
      async onCompacted(result) {
        await Promise.resolve()
        assert.equal(result.didSnip, true)
        assert.ok(result.boundaryMessage)
        assert.ok(result.removedMessageIds.length > 0)
        callbackFinished = true
      },
    })

    assert.equal(calls, 2)
  })

  it('routes recovery snips through the agent-loop persistence callback', async () => {
    const ptl = new ModelRequestError('prompt is too long', 400)
    let calls = 0
    let persistedSnips = 0
    const adapter: ModelAdapter = {
      async next() {
        calls += 1
        if (calls === 1) throw ptl
        if (calls === 2) {
          assert.equal(persistedSnips, 1)
          return { type: 'assistant', content: 'still working', kind: 'progress' }
        }
        return { type: 'assistant', content: 'done', kind: 'final' }
      },
    }

    await runAgentTurn({
      model: adapter,
      tools: new ToolRegistry([]),
      messages,
      cwd: process.cwd(),
      permissions: {} as PermissionManager,
      modelName: '',
      maxSteps: 3,
      async onSnipCompact(result) {
        await Promise.resolve()
        assert.equal(result.didSnip, true)
        assert.ok(result.boundaryMessage)
        persistedSnips += 1
      },
    })

    assert.equal(calls, 3)
    assert.equal(persistedSnips, 1)
  })

  it('keeps current plan and runtime reminders on retries without mutating persisted system prompt', async () => {
    const plan = new PlanManager('recovery-test')
    const initial = plan.update([{ title: 'First plan', status: 'pending' }])
    let calls = 0
    const result = await runAgentTurnWithOutcome({
      model: {
        async next(request) {
          calls += 1
          const system = request.find(message => message.role === 'system')
          assert.ok(system?.role === 'system')
          assert.ok(!system.content.includes('First plan') && !system.content.includes('Updated plan'))
          const reminders = request.filter(message => message.role === 'user' && message.internal)
          assert.ok(reminders.some(message => message.content.includes(`runtime-${calls}`)))
          assert.ok(reminders.some(message => message.content.includes(calls === 1 ? 'First plan' : 'Updated plan')))
          if (calls === 1) {
            plan.update([{ id: initial.todos[0]!.id, title: 'Updated plan', status: 'in_progress' }])
            throw new ModelRequestError('prompt is too long', 400)
          }
          return { type: 'assistant', content: 'done', kind: 'final' }
        },
      },
      tools: new ToolRegistry([]), messages, cwd: process.cwd(), plan,
      runtimeReminder: () => ({ role: 'user', internal: 'goal', content: `<system-reminder>\nruntime-${calls + 1}\n</system-reminder>` }),
      onSnipCompact(snip) {
        assert.deepEqual(snip.messages.filter(message => message.role === 'system'), [messages[0]])
        assert.ok(!snip.messages.some(message => message.role === 'user' && message.content.includes('First plan')))
      },
    })
    assert.equal(calls, 2)
    assert.equal(result.outcome, 'final')
    assert.deepEqual(result.messages.filter(message => message.role === 'system'), [messages[0]])
    assert.ok(result.messages.some(message => message.role === 'user' && message.content.includes('Updated plan')))
    assert.ok(!result.messages.some(message => message.role === 'user' && message.content.includes('First plan')))
  })

  it('aborts a recovered request even when the adapter ignores the signal', async () => {
    const controller = new AbortController()
    let calls = 0
    const result = await runAgentTurnWithOutcome({
      model: {
        async next() {
          calls += 1
          if (calls === 1) throw new ModelRequestError('prompt is too long', 400)
          queueMicrotask(() => controller.abort(new Error('user cancelled')))
          return new Promise<AgentStep>(() => {})
        },
      },
      tools: new ToolRegistry([]), messages, cwd: process.cwd(),
      signal: controller.signal,
    })
    assert.equal(calls, 2)
    assert.equal(result.outcome, 'aborted')
    assert.equal(result.error, 'user cancelled')
    assert.ok(result.messages.length < messages.length)
  })

  it('rethrows non-prompt-too-long errors without retrying', async () => {
    const err = new ModelRequestError('server exploded', 500)
    const { adapter, seen } = makeAdapter([
      { messages, step: err },
    ])
    await assert.rejects(
      requestWithPromptTooLongRecovery({
        model: adapter,
        modelName: 'test-model',
        messages,
      }),
      (e: unknown) => e === err,
    )
    assert.equal(seen.length, 1)
  })

  it('rethrows when a retried request still fails and nothing more can be freed', async () => {
    const ptl = new ModelRequestError('prompt is too long', 400)
    // The provider keeps rejecting every attempt. The recovery compacts and
    // retries until the retry budget is exhausted, then surfaces the error.
    const long = makeMessages(40)
    const { adapter, seen } = makeAdapter([
      { messages: long, step: ptl },
      { messages: long, step: ptl },
      { messages: long, step: ptl },
      { messages: long, step: ptl },
    ])
    await assert.rejects(
      requestWithPromptTooLongRecovery({
        model: adapter,
        modelName: 'test-model',
        messages: long,
      }),
      (e: unknown) => e === ptl,
    )
    // The retry budget is bounded, so the model is not called indefinitely.
    assert.ok(seen.length <= 3, `expected at most 3 attempts, got ${seen.length}`)
    assert.ok(seen.length >= 2, `expected at least one retry, got ${seen.length}`)
  })

  it('rethrows the original error when compaction cannot free anything', async () => {
    // A tiny transcript that snip-compact leaves untouched
    const tiny: ChatMessage[] = [
      { role: 'system', content: 'hi' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'world' },
    ]
    const ptl = new ModelRequestError('prompt is too long', 400)
    const { adapter, seen } = makeAdapter([
      { messages: tiny, step: ptl },
    ])
    await assert.rejects(
      requestWithPromptTooLongRecovery({
        model: adapter,
        modelName: 'test-model',
        messages: tiny,
      }),
      (e: unknown) => e === ptl,
    )
    assert.equal(seen.length, 1, 'no retry when nothing can be freed')
  })
})
