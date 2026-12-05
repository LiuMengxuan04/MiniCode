import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { nextGoalReminder } from '../src/goal/context.js'
import { PLAN_INSTRUCTIONS } from '../src/plan/context.js'
import { REMINDER_DISTANCE_TOKENS, REMINDER_DISTANCE_ROUNDS } from '../src/utils/state-reminder.js'
import { compactConversation } from '../src/compact/compact.js'
import { GoalManager } from '../src/goal/manager.js'
import { SessionRuntime } from '../src/runtime/session-runtime.js'
import { PlanManager } from '../src/plan/manager.js'
import { createUpdatePlanTool } from '../src/tools/plan.js'
import { askUserTool } from '../src/tools/ask-user.js'
import { ToolRegistry } from '../src/tool.js'
import { runAgentTurnWithOutcome } from '../src/agent-loop.js'
import type { AgentStep, ChatMessage, ModelAdapter } from '../src/types.js'

const completedTodo = { title: 'Check the result', status: 'completed' as const }
const final: AgentStep = { type: 'assistant', content: 'One turn finished.' }
const call = (id: string, toolName: string, input: unknown): AgentStep => ({ type: 'tool_calls', calls: [{ id, toolName, input }] })

function harness(next: ModelAdapter['next'], failSave = false) {
  const plan = new PlanManager('goal-test')
  const tools = new ToolRegistry([createUpdatePlanTool(plan), askUserTool])
  let messages: ChatMessage[] = [{ role: 'system', content: 'Original instructions.' }]
  const notices: string[] = []
  const runtime: SessionRuntime = new SessionRuntime({
    plan, tools, notice: message => notices.push(message), settleWorkers: async () => {},
    async recordAnswer(input) { messages.push(input) },
    async execute(request) {
      messages = [...messages, request.input]
      const result = await runAgentTurnWithOutcome({
        model: { next }, messages, tools: runtime.toolsFor(request.mode), plan,
        runtimeReminder: messages => runtime.reminderFor(request.mode, messages), cwd: process.cwd(),
        signal: request.signal, maxSteps: request.mode ? 50 : undefined, stopOnFatalToolError: !!request.mode,
      })
      messages = result.messages
      return failSave ? { ...result, outcome: 'failed', error: 'Saving failed' } : result
    },
  })
  return { plan, tools, runtime, notices, messages: () => messages }
}

describe('Goal state and completion checks', () => {
  it('requires a fresh nonempty plan, criteria, all completed Todos, and matching checks', () => {
    const plan = new PlanManager('s')
    plan.update([completedTodo])
    const manager = new GoalManager(plan)
    const original = manager.create('Inspect the result')
    assert.throws(() => manager.create('replace'), /already exists/)
    assert.throws(() => manager.update({ action: 'set_criteria', criteria: ['Read the result'] }), /update_plan/)
    assert.throws(() => manager.update({ action: 'completed', summary: 'done', checks: ['read'] }), /planning/)
    plan.update([{ ...completedTodo, status: 'pending' }])
    manager.update({ action: 'set_criteria', criteria: ['Read the result'] })
    assert.throws(() => manager.update({ action: 'completed', summary: 'done', checks: ['read'] }), /every Todo/)
    plan.update(plan.getSnapshot().todos.map(todo => ({ ...todo, status: 'completed' })))
    assert.throws(() => manager.update({ action: 'completed', summary: 'done', checks: ['one', 'two'] }), /one check/)
    manager.update({ action: 'completed', summary: 'Checked', checks: ['Read the saved result and confirmed its contents'] })
    assert.equal(manager.getSnapshot()?.status, 'completed')
    assert.equal(manager.getSnapshot()?.description, original.description)
    assert.equal(manager.getSnapshot()?.planId, plan.getSnapshot().id)
    assert.throws(() => manager.resume(), /completed/)
    const snapshot = manager.getSnapshot()!
    snapshot.completionCriteria.length = 0
    assert.equal(manager.getSnapshot()?.completionCriteria.length, 1)
    plan.update([{ title: 'New task', status: 'pending' }])
    assert.equal(manager.getSnapshot()?.status, 'paused')
    assert.equal(manager.getSnapshot()?.needsReplan, true)
    assert.equal(manager.getSnapshot()?.completion, undefined)
    plan.reset('other-session')
    assert.equal(manager.getSnapshot(), undefined)
    manager.dispose()
  })

  it('rejects malformed tool actions and cannot change user-owned fields', async () => {
    const h = harness(async () => final)
    h.runtime.goal.manager.create('Original objective')
    for (const input of [
      { action: 'pause' }, { action: 'blocked', reason: ' ' },
      { action: 'set_criteria', criteria: [] },
      { action: 'blocked', reason: 'missing access', description: 'replace objective' },
    ]) {
      const result = await h.runtime.toolsFor('goal').execute('update_goal', input, { cwd: process.cwd() })
      assert.equal(result.ok, false)
    }
    assert.equal(h.runtime.goal.manager.getSnapshot()?.description, 'Original objective')
    assert.equal(h.runtime.toolsFor().find('update_goal'), undefined)
    assert.equal(h.runtime.toolsFor('loop').find('get_goal'), undefined)
    for (const mode of [undefined, 'goal', 'loop'] as const) assert.equal(h.runtime.contextFor(mode), '')
    assert.equal(h.runtime.reminderFor(undefined, []), undefined)
    await h.runtime.reset()
  })
})

describe('Goal execution through the root turn runner', () => {
  it('continues across ordinary finals and stops the batch immediately on explicit completion', async () => {
    let requests = 0
    let previous: ChatMessage[] = []
    const h = harness(async (messages, options) => {
      requests++
      assert.ok(options?.tools?.some(tool => tool.name === 'update_goal'))
      assert.deepEqual(messages[0], { role: 'system', content: `Original instructions.\n\n${PLAN_INSTRUCTIONS}` })
      assert.deepEqual(messages.slice(0, previous.length), previous)
      previous = structuredClone(messages)
      const reminders = messages.filter(message => message.role === 'user' && message.internal === 'goal_reminder')
      assert.equal(reminders.length, 1, 'successful update_goal anchors the new state without repeating the rules')
      assert.match((reminders[0] as { content: string }).content, /^<system-reminder>\nActive Goal context[\s\S]*<current_goal>/)
      if (requests === 3) assert.equal(messages.at(-1)?.role, 'tool_result')
      if (requests === 1) return call('plan', 'update_plan', { todos: [completedTodo] })
      if (requests === 2) return call('criteria', 'update_goal', { action: 'set_criteria', criteria: ['Inspect result'] })
      if (requests === 3) return final
      assert.ok(messages.some(message => message.role === 'user' && message.internal === 'goal'))
      return { type: 'tool_calls', calls: [
        { id: 'complete', toolName: 'update_goal', input: { action: 'completed', summary: 'Result inspected', checks: ['Read and confirmed result'] } },
        { id: 'must-not-run', toolName: 'update_plan', input: { todos: [] } },
      ] }
    })
    await h.runtime.command('/goal Inspect result')
    await h.runtime.goal.whenIdle()
    assert.equal(requests, 4)
    assert.equal(h.runtime.goal.manager.getSnapshot()?.status, 'completed')
    assert.equal(h.plan.getSnapshot().todos.length, 1)
    assert.ok(h.messages().some(message => message.role === 'tool_result' && message.toolUseId === 'must-not-run' && message.isError))
    assert.deepEqual(h.messages()[0], { role: 'system', content: 'Original instructions.' })
    await h.runtime.reset()
  })

  it('pauses after three automatic turns without tools and never marks the Goal complete from a final', async () => {
    let calls = 0
    const h = harness(async () => { calls++; return final })
    await h.runtime.command('/goal Keep going')
    await h.runtime.goal.whenIdle()
    assert.equal(calls, 4, 'the initial user-created turn is not an automatic turn')
    assert.equal(h.runtime.goal.manager.getSnapshot()?.status, 'paused')
    assert.match(h.runtime.goal.manager.getSnapshot()?.stopReason ?? '', /3 automatic turns/)
    await h.runtime.reset()
  })

  it('waits for ask_user, records a paused answer, and requires explicit resume', async () => {
    let calls = 0
    const h = harness(async () => {
      calls++
      return calls === 1 ? call('question', 'ask_user', { question: 'Which file?' })
        : call('blocked', 'update_goal', { action: 'blocked', reason: 'File unavailable' })
    })
    await h.runtime.command('/goal Inspect a file')
    await h.runtime.goal.whenIdle()
    assert.equal(calls, 1)
    assert.equal(h.runtime.goal.waitingForAnswer, true)
    await h.runtime.command('/goal pause')
    await assert.rejects(h.runtime.command('/goal resume'), /Answer/)
    await h.runtime.submit('README.md')
    assert.equal(calls, 1)
    assert.deepEqual(h.messages().at(-1), { role: 'user', content: 'README.md' })
    assert.equal(h.runtime.goal.manager.getSnapshot()?.status, 'paused')
    await h.runtime.command('/goal resume')
    await h.runtime.goal.whenIdle()
    assert.equal(calls, 2)
    assert.equal(h.runtime.goal.manager.getSnapshot()?.status, 'blocked')
    await h.runtime.reset()
  })

  it('does not restart after a save failure, including after a completion tool succeeds', async () => {
    const h = harness(async () => call('complete', 'update_goal', {
      action: 'completed', summary: 'Done', checks: ['Checked'],
    }), true)
    h.runtime.goal.manager.create('Check')
    h.plan.update([completedTodo])
    h.runtime.goal.manager.update({ action: 'set_criteria', criteria: ['Check'] })
    h.runtime.goal.resume()
    await h.runtime.goal.whenIdle()
    assert.equal(h.runtime.goal.manager.getSnapshot()?.status, 'paused')
    assert.equal(h.runtime.goal.manager.getSnapshot()?.completion, undefined)
    assert.match(h.runtime.goal.manager.getSnapshot()?.stopReason ?? '', /Saving failed/)
    await h.runtime.reset()
  })

  it('stops on a model exception, retaining preceding calls and results', async () => {
    let calls = 0
    const h = harness(async () => {
      if (++calls === 1) return call('plan', 'update_plan', { todos: [completedTodo] })
      throw new Error('Model unavailable')
    })
    await h.runtime.command('/goal Check')
    await h.runtime.goal.whenIdle()
    assert.equal(calls, 2)
    assert.equal(h.runtime.goal.manager.getSnapshot()?.status, 'paused')
    assert.ok(h.messages().some(message => message.role === 'tool_result' && message.toolUseId === 'plan' && !message.isError))
    await h.runtime.reset()
  })

  it('enforces 50 steps per automatic turn', async () => {
    let calls = 0
    const h = harness(async () => call(`read-${++calls}`, 'get_goal', {}))
    await h.runtime.command('/goal Keep inspecting')
    await h.runtime.goal.whenIdle()
    assert.equal(calls, 50)
    assert.equal(h.runtime.goal.manager.getSnapshot()?.status, 'paused')
    assert.match(h.runtime.goal.manager.getSnapshot()?.stopReason ?? '', /max_steps/)
    await h.runtime.reset()
  })

  it('reserves command names, preserves the objective, and clears only Goal state', async () => {
    const h = harness(async () => final)
    for (const input of ['/goal update changed', '/goal edit x', '/goal limit 5', '/goal resume extra']) {
      assert.ok(await h.runtime.command(input))
      assert.equal(h.runtime.goal.manager.getSnapshot(), undefined)
    }
    h.plan.update([completedTodo])
    await h.runtime.command('/goal Inspect')
    await h.runtime.goal.whenIdle()
    await assert.rejects(h.runtime.command('/goal Replace'), /already exists/)
    await h.runtime.command('/goal clear')
    assert.equal(h.runtime.goal.manager.getSnapshot(), undefined)
    assert.equal(h.plan.getSnapshot().todos.length, 1)
    await h.runtime.reset()
  })
})

const goalResult = (toolName: 'get_goal' | 'update_goal', content: string, isError = false): ChatMessage => ({
  role: 'tool_result', toolName, toolUseId: 'goal', content, isError,
})
const shortGoalRound = (): ChatMessage[] => [
  { role: 'assistant_thinking', blocks: [{ type: 'thinking', thinking: 'Inspect' }] },
  { role: 'assistant_progress', content: 'Checking' },
  ...Array.from({ length: 6 }, (_, i): ChatMessage => ({
    role: 'assistant_tool_call', toolName: 'read_file', toolUseId: String(i), input: {},
  })),
  { role: 'tool_result', toolName: 'read_file', toolUseId: '0', content: 'ok', isError: false },
]

describe('Goal incremental reminders', () => {
  it('normalizes timestamps, preserves semantic fields, and deduplicates successful tool anchors', () => {
    const manager = new GoalManager(new PlanManager('s'))
    assert.equal(nextGoalReminder([], manager), undefined)
    manager.create('Inspect')
    const first = nextGoalReminder([], manager)!
    assert.equal(nextGoalReminder([first], manager), undefined)
    manager.plan.update([completedTodo])
    manager.update({ action: 'set_criteria', criteria: ['Read result'] })
    const changed = nextGoalReminder([first], manager)!
    assert.ok(changed)
    for (const toolName of ['get_goal', 'update_goal'] as const) {
      const goal = { ...manager.getSnapshot()!, updatedAt: 'different timestamp' }
      const anchor = goalResult(toolName, JSON.stringify(toolName === 'get_goal' ? { goal } : goal))
      assert.equal(nextGoalReminder([first, anchor], manager), undefined)
      assert.deepEqual(nextGoalReminder([anchor], manager), changed, 'state alone cannot replace visible rules')
    }
    manager.update({ action: 'completed', summary: 'Inspected', checks: ['Read result successfully'] })
    const completed = nextGoalReminder([changed], manager)!
    assert.ok(completed.role === 'user')
    const normalized = JSON.parse(completed.content.split('<current_goal>\n')[1].split('\n</current_goal>')[0])
    const snapshot = manager.getSnapshot()!
    assert.deepEqual(normalized, {
      id: snapshot.id, sessionId: snapshot.sessionId, planId: snapshot.planId,
      description: 'Inspect', completionCriteria: ['Read result'], status: 'completed', needsReplan: false,
      completion: { summary: 'Inspected', checks: ['Read result successfully'] },
    })
    const timestampOnly = { ...snapshot, updatedAt: 'later', completion: { ...snapshot.completion!, checkedAt: 'later' } }
    assert.equal(nextGoalReminder([completed, goalResult('update_goal', JSON.stringify(timestampOnly))], manager), undefined)
    manager.dispose()
  })

  it('uses the nearest state, repairs damaged anchors, and restores rules after compaction', async () => {
    const manager = new GoalManager(new PlanManager('s'))
    manager.create('Inspect')
    const reminder = nextGoalReminder([], manager)!
    const matching = goalResult('get_goal', JSON.stringify({ goal: manager.getSnapshot() }))
    for (const content of ['Stored output preview', 'null', '{}', JSON.stringify({ goal: { ...manager.getSnapshot(), needsReplan: false } })]) {
      assert.deepEqual(nextGoalReminder([reminder, matching, goalResult('get_goal', content)], manager), reminder)
    }
    assert.equal(nextGoalReminder([reminder, goalResult('update_goal', 'failed', true)], manager), undefined)
    const history: ChatMessage[] = [{ role: 'system', content: 'Base' }, reminder]
    for (let i = 0; i < 20; i++) history.push({ role: 'user', content: 'Check' }, { role: 'assistant', content: 'Checked' })
    history.push({ role: 'assistant_tool_call', toolName: 'get_goal', toolUseId: 'goal', input: {} }, matching)
    const compacted = await compactConversation(history, {
      async next() { return { type: 'assistant', content: '<summary>Earlier work</summary>' } },
    })
    assert.ok(compacted)
    assert.ok(compacted.messages.includes(matching))
    assert.ok(!compacted.messages.some(message => message.role === 'user' && message.internal === 'goal_reminder'))
    assert.deepEqual(nextGoalReminder(compacted.messages, manager), reminder)
    manager.clear()
    manager.create('New objective')
    assert.notDeepEqual(nextGoalReminder([reminder], manager), reminder, 'old Goal rules do not cover a new Goal')
    manager.dispose()
  })

  it('refreshes active state on either distance axis with one-round cooldown and grouped assistant messages', () => {
    const manager = new GoalManager(new PlanManager('s'))
    manager.create('Inspect')
    const reminder = nextGoalReminder([], manager)!
    const matching = goalResult('update_goal', JSON.stringify(manager.getSnapshot()))
    const long: ChatMessage = { role: 'tool_result', toolName: 'read_file', toolUseId: 'read', isError: false,
      content: 'a'.repeat(2 * REMINDER_DISTANCE_TOKENS) }
    for (const anchor of [reminder, matching]) {
      const history = [reminder, anchor]
      assert.equal(nextGoalReminder([...history, long], manager), undefined)
      assert.deepEqual(nextGoalReminder([...history, long, ...shortGoalRound()], manager), reminder)
      for (let i = 1; i <= REMINDER_DISTANCE_ROUNDS; i++) {
        history.push(...shortGoalRound())
        assert.deepEqual(nextGoalReminder(history, manager), i < REMINDER_DISTANCE_ROUNDS ? undefined : reminder)
      }
    }
    manager.dispose()
  })

  it('reports pause, resume and blocked changes immediately but does not periodically refresh inactive Goals', () => {
    const manager = new GoalManager(new PlanManager('s'))
    manager.create('Inspect')
    const active = nextGoalReminder([], manager)!
    manager.pause('Wait')
    const paused = nextGoalReminder([active], manager)!
    assert.ok(paused)
    const far: ChatMessage[] = [...Array.from({ length: REMINDER_DISTANCE_ROUNDS + 1 }, shortGoalRound).flat(),
      { role: 'user', content: 'x'.repeat(3 * REMINDER_DISTANCE_TOKENS) }]
    assert.equal(nextGoalReminder([paused, ...far], manager), undefined)
    manager.resume()
    const resumed = nextGoalReminder([paused], manager)!
    assert.deepEqual(resumed, active)
    manager.update({ action: 'blocked', reason: 'Missing file' })
    const blocked = nextGoalReminder([resumed], manager)!
    assert.ok(blocked)
    assert.equal(nextGoalReminder([blocked, ...far], manager), undefined)
    manager.resume()
    manager.plan.update([completedTodo])
    manager.update({ action: 'set_criteria', criteria: ['Check'] })
    manager.update({ action: 'completed', summary: 'Checked', checks: ['Result confirmed'] })
    const completed = nextGoalReminder([blocked], manager)!
    assert.ok(completed)
    assert.equal(nextGoalReminder([completed, ...far], manager), undefined)
    manager.dispose()
  })

  it('appends refreshed rules after five short tool rounds without rewriting any sent prefix', async () => {
    let requests = 0
    let previous: ChatMessage[] = []
    const h = harness(async messages => {
      requests++
      assert.deepEqual(messages.slice(0, previous.length), previous)
      previous = structuredClone(messages)
      const count = messages.filter(message => message.role === 'user' && message.internal === 'goal_reminder').length
      assert.equal(count, requests <= REMINDER_DISTANCE_ROUNDS ? 1 : 2)
      return requests <= REMINDER_DISTANCE_ROUNDS
        ? call(`plan-${requests}`, 'update_plan', { todos: [completedTodo] })
        : call('blocked', 'update_goal', { action: 'blocked', reason: 'Need input' })
    })
    await h.runtime.command('/goal Inspect')
    await h.runtime.goal.whenIdle()
    assert.equal(requests, REMINDER_DISTANCE_ROUNDS + 1)
    assert.equal(h.runtime.goal.manager.getSnapshot()?.status, 'blocked')
    await h.runtime.reset()
  })

  it('waits one round after update_goal plus a parallel long result, then appends a refresh', async () => {
    let requests = 0
    let previous: ChatMessage[] = []
    const h = harness(async messages => {
      requests++
      assert.deepEqual(messages.slice(0, previous.length), previous)
      previous = structuredClone(messages)
      const count = messages.filter(message => message.role === 'user' && message.internal === 'goal_reminder').length
      assert.equal(count, requests < 4 ? 1 : 2)
      if (requests === 1) return call('plan', 'update_plan', { todos: [completedTodo] })
      if (requests === 2) return { type: 'tool_calls', calls: [
        { id: 'criteria', toolName: 'update_goal', input: { action: 'set_criteria', criteria: ['Read'] } },
        { id: 'long', toolName: 'read_result', input: {} },
      ] }
      if (requests === 3) return call('read-again', 'read_result', {})
      return call('blocked', 'update_goal', { action: 'blocked', reason: 'Need input' })
    })
    h.tools.addTools([{ name: 'read_result', description: 'Read result', inputSchema: { type: 'object' }, schema: z.object({}),
      async run() { return { ok: true, output: 'a'.repeat(2 * REMINDER_DISTANCE_TOKENS) } } }])
    await h.runtime.command('/goal Inspect')
    await h.runtime.goal.whenIdle()
    assert.equal(requests, 4)
    assert.equal(h.runtime.goal.manager.getSnapshot()?.status, 'blocked')
    await h.runtime.reset()
  })
})

describe('Goal exit reminders in ordinary conversation', () => {
  for (const command of ['pause', 'clear'] as const) {
    it(`appends one ordinary-turn reminder after /goal ${command}, using the nearest reminder or tool anchor`, async () => {
      for (const source of ['reminder', 'update_goal', 'get_goal'] as const) {
        const requests: ChatMessage[][] = []
        const toolNames: string[][] = []
        const h = harness(async (messages, options) => {
          requests.push(structuredClone(messages))
          toolNames.push(options?.tools?.map(tool => tool.name) ?? [])
          return final
        })
        h.runtime.goal.manager.create('Inspect')
        h.plan.update([completedTodo])
        const activeReminder = h.runtime.reminderFor('goal', h.messages())!
        h.messages().push(activeReminder)
        if (source !== 'reminder') {
          const result = await h.runtime.toolsFor('goal').execute(source,
            source === 'update_goal' ? { action: 'set_criteria', criteria: ['Read result'] } : {}, { cwd: process.cwd() })
          assert.equal(result.ok, true)
          h.messages().push(goalResult(source, result.output))
        }
        await h.runtime.command(`/goal ${command}`)
        await h.runtime.submit('Ordinary question')
        await h.runtime.submit('Another ordinary question')
        assert.equal(requests.length, 2)
        assert.deepEqual(requests[1].slice(0, requests[0].length), requests[0])
        assert.deepEqual(requests[0][0], { role: 'system', content: `Original instructions.\n\n${PLAN_INSTRUCTIONS}` })
        assert.ok(toolNames.every(names => !names.includes('get_goal') && !names.includes('update_goal')))
        for (const request of requests) {
          const reminders = request.filter(message => message.role === 'user' && message.internal === 'goal_reminder')
          assert.equal(reminders.length, 2)
          const ordinary = reminders[1]
          assert.ok(ordinary.role === 'user')
          assert.match(ordinary.content, /^<system-reminder>\nGoal context for ordinary conversation/)
          assert.match(ordinary.content, /not an automatic Goal turn/)
          assert.match(ordinary.content, /Do not call get_goal or update_goal/)
          if (command === 'clear') {
            assert.match(ordinary.content, /active Goal has been cleared/)
            assert.ok(!ordinary.content.includes('<current_goal>'))
          } else {
            const goal = JSON.parse(ordinary.content.split('<current_goal>\n')[1].split('\n</current_goal>')[0])
            assert.equal(goal.status, 'paused')
            assert.equal(goal.description, 'Inspect')
            assert.equal(goal.stopReason, 'Paused by user.')
            assert.equal('updatedAt' in goal, false)
            assert.deepEqual(goal.completionCriteria, source === 'update_goal' ? ['Read result'] : [])
          }
        }
        assert.equal(h.runtime.reminderFor(undefined, h.messages()), undefined)
        assert.equal(h.messages().filter(message => message.role === 'assistant').length, 2)
        await h.runtime.reset()
      }
    })
  }

  it('does not fall back to an old active Goal when the latest tool anchor is already inactive or damaged', async () => {
    const h = harness(async () => final)
    h.runtime.goal.manager.create('Inspect')
    const active = h.runtime.reminderFor('goal', [])!
    h.runtime.goal.manager.update({ action: 'blocked', reason: 'Unavailable' })
    const ordinary = h.runtime.reminderFor(undefined, [active])!
    assert.ok(ordinary.role === 'user')
    assert.match(ordinary.content, /"status":"blocked"/)
    for (const toolName of ['update_goal', 'get_goal'] as const) {
      const goal = h.runtime.goal.manager.getSnapshot()
      const latest = goalResult(toolName, JSON.stringify(toolName === 'get_goal' ? { goal } : goal))
      assert.equal(h.runtime.reminderFor(undefined, [active, latest]), undefined)
      assert.equal(h.runtime.reminderFor(undefined, [active, goalResult(toolName, 'Stored preview')]), undefined)
      assert.deepEqual(h.runtime.reminderFor(undefined, [active, goalResult(toolName, 'Failed', true)]), ordinary)
    }
    h.runtime.goal.manager.resume()
    h.plan.update([completedTodo])
    h.runtime.goal.manager.update({ action: 'set_criteria', criteria: ['Checked'] })
    h.runtime.goal.manager.update({ action: 'completed', summary: 'Finished', checks: ['Confirmed result'] })
    const completed = h.runtime.reminderFor(undefined, [active])!
    assert.ok(completed.role === 'user')
    assert.match(completed.content, /"status":"completed"/)
    assert.ok(!completed.content.includes('checkedAt'))
    assert.equal(h.runtime.reminderFor(undefined, [active, completed]), undefined)
    await h.runtime.reset()
  })
})
