import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { PlanManager } from '../src/plan/manager.js'
import { formatPlan, nextPlanReminder, PLAN_REMINDER_DISTANCE_TOKENS, PLAN_REMINDER_DISTANCE_ROUNDS, PLAN_REMINDER_MIN_ROUNDS } from '../src/plan/context.js'
import { createUpdatePlanTool } from '../src/tools/plan.js'
import { ToolRegistry } from '../src/tool.js'
import { tryHandleLocalCommand, completeSlashCommand } from '../src/cli-commands.js'
import { renderTranscriptLines } from '../src/tui/transcript.js'
import { stringDisplayWidth } from '../src/tui/chrome.js'
import type { TodoInput } from '../src/plan/types.js'
import type { ChatMessage } from '../src/types.js'

describe('PlanManager', () => {
  it('adds, edits, reorders, removes, completes and reopens Todos with stable IDs', () => {
    const plan = new PlanManager('session-a')
    const initial = plan.getSnapshot()
    const created = plan.update([
      { title: ' Inspect code ', status: 'in_progress' },
      { title: 'Run tests', status: 'pending' },
    ])
    assert.equal(created.id, initial.id)
    assert.equal(created.sessionId, 'session-a')
    const [inspect, tests] = created.todos
    assert.ok(inspect.id)
    assert.notEqual(inspect.id, tests.id)
    assert.equal(inspect.title, 'Inspect code')

    const reordered = plan.update([
      { ...tests, title: 'Run regression tests', status: 'in_progress' },
      { ...inspect, status: 'completed' },
    ])
    assert.deepEqual(reordered.todos, [
      { id: tests.id, title: 'Run regression tests', status: 'in_progress' },
      { id: inspect.id, title: 'Inspect code', status: 'completed' },
    ])
    const completed = plan.update(reordered.todos.map(todo => ({ ...todo, status: 'completed' })))
    assert.equal(completed.todos.length, 2, 'completed lists remain visible')
    assert.deepEqual(plan.update([{ ...inspect, status: 'pending' }]).todos, [
      { ...inspect, status: 'pending' },
    ])
    assert.deepEqual(plan.update([]).todos, [])
    assert.equal(plan.getSnapshot().id, initial.id)
  })

  it('rejects invalid replacements without changing or notifying the plan', () => {
    const plan = new PlanManager('session-a')
    const before = plan.update([{ title: 'Keep me', status: 'pending' }])
    let updates = 0
    plan.subscribe(() => { updates++ })
    const todo = before.todos[0]
    const invalid: TodoInput[][] = [
      [{ title: 'One', status: 'in_progress' }, { title: 'Two', status: 'in_progress' }],
      [todo, todo],
      [{ ...todo, id: 'unknown' }],
      [{ ...todo, title: ' \n ' }],
      [{ ...todo, status: 'active' as TodoInput['status'] }],
    ]
    for (const todos of invalid) {
      assert.throws(() => plan.update(todos))
      assert.deepEqual(plan.getSnapshot(), before)
    }
    assert.equal(updates, 0)
  })

  it('isolates snapshots and notifies subscribers only until unsubscribe', () => {
    const plan = new PlanManager('session-a')
    let updates = 0
    const unsubscribe = plan.subscribe(() => { updates++ })
    const input: TodoInput[] = [{ title: 'Original', status: 'pending' }]
    const saved = plan.update(input)
    input[0].title = 'Mutated input'
    saved.todos[0].title = 'Mutated result'
    plan.getSnapshot().todos.splice(0)
    assert.equal(plan.getSnapshot().todos[0].title, 'Original')
    assert.equal(updates, 1)
    unsubscribe()
    plan.update([])
    assert.equal(updates, 1)
  })

  it('starts fresh on session changes and does not accept IDs from the previous plan', () => {
    const plan = new PlanManager('session-a')
    const old = plan.update([{ title: 'Old session', status: 'in_progress' }])
    for (const sessionId of ['session-new', 'session-resumed', 'session-forked']) {
      plan.reset(sessionId)
      assert.equal(plan.getSnapshot().sessionId, sessionId)
      assert.notEqual(plan.getSnapshot().id, old.id)
      assert.deepEqual(plan.getSnapshot().todos, [])
      assert.throws(() => plan.update(old.todos), /Unknown Todo ID/)
    }
    assert.deepEqual(new PlanManager('session-a').getSnapshot().todos, [])
  })
})

describe('Plan tool and display', () => {
  it('returns the current list and IDs, validates input, and shares state with /plan', async () => {
    const plan = new PlanManager('session-a')
    const tools = new ToolRegistry([createUpdatePlanTool(plan)])
    const result = await tools.execute('update_plan', {
      todos: [{ title: 'Inspect code', status: 'in_progress' }],
      explanation: 'Start with the entry point',
    }, { cwd: process.cwd() })
    assert.equal(result.ok, true)
    assert.deepEqual(JSON.parse(result.output), {
      ...plan.getSnapshot(), explanation: 'Start with the entry point',
    })
    assert.equal(await tryHandleLocalCommand('/plan', { plan }), formatPlan(plan.getSnapshot()))
    const before = plan.getSnapshot()
    const invalid = await tools.execute('update_plan', {
      todos: [{ title: 'One', status: 'in_progress' }, { title: 'Two', status: 'in_progress' }],
    }, { cwd: process.cwd() })
    assert.equal(invalid.ok, false)
    assert.match(invalid.output, /at most one/)
    assert.deepEqual(plan.getSnapshot(), before)
    const unknown = await tools.execute('update_plan', {
      todos: [{ id: 'stale', title: 'Old item', status: 'pending' }],
    }, { cwd: process.cwd() })
    assert.equal(unknown.ok, false)
    assert.match(unknown.output, /Unknown Todo ID/)
    assert.deepEqual(plan.getSnapshot(), before)
  })

  it('shows an empty plan and keeps manual edit commands out of this stage', async () => {
    const plan = new PlanManager('session-a')
    assert.equal(await tryHandleLocalCommand('/plan', { plan }), 'Plan is empty.')
    assert.match((await tryHandleLocalCommand('/plan add work', { plan }))!, /view only/)
    assert.deepEqual(plan.getSnapshot().todos, [])
    assert.ok(completeSlashCommand('/pl')[0].includes('/plan'))
  })

  it('renders all three markers and wraps long CJK titles in the existing transcript', () => {
    const plan = new PlanManager('session-a')
    const snapshot = plan.update([
      { title: '等待执行的任务'.repeat(12), status: 'pending' },
      { title: 'Working', status: 'in_progress' },
      { title: 'Finished', status: 'completed' },
    ])
    const body = formatPlan(snapshot)
    const width = Object.getOwnPropertyDescriptor(process.stdout, 'columns')
    Object.defineProperty(process.stdout, 'columns', { value: 60, configurable: true })
    try {
      const lines = renderTranscriptLines([{ id: 1, kind: 'assistant', body }])
        .map(line => line.replace(/\u001b\[[\d;]*[A-Za-z]/g, ''))
      const rendered = lines.join('\n')
      assert.match(rendered, /Plan: 1\/3 completed/)
      for (const marker of ['[ ]', '[>]', '[x]']) assert.ok(rendered.includes(marker))
      assert.ok(lines.every(line => stringDisplayWidth(line) <= 56))
    } finally {
      if (width) Object.defineProperty(process.stdout, 'columns', width)
      else delete process.stdout.columns
    }
  })

})

describe('Plan reminders', () => {
  const result = (content: string, isError = false): ChatMessage => ({
    role: 'tool_result', toolUseId: 'plan', toolName: 'update_plan', content, isError,
  })
  const round = (): ChatMessage[] => [
    { role: 'assistant_thinking', blocks: [{ type: 'thinking', thinking: 'Think' }] },
    { role: 'assistant_progress', content: 'Working' },
    { role: 'assistant', content: 'Next' },
    ...Array.from({ length: 6 }, (_, i): ChatMessage => ({
      role: 'assistant_tool_call', toolUseId: String(i), toolName: 'read_file', input: {},
    })),
    { role: 'tool_result', toolUseId: '0', toolName: 'read_file', content: 'ok', isError: false },
  ]
  const longOutput: ChatMessage = {
    role: 'tool_result', toolUseId: 'read', toolName: 'read_file', isError: false,
    content: 'a'.repeat(2 * PLAN_REMINDER_DISTANCE_TOKENS),
  }

  it('does not inject into a fresh empty session and emits a clear only once', () => {
    const plan = new PlanManager('session')
    assert.equal(nextPlanReminder([], plan.getSnapshot()), undefined)
    assert.equal(nextPlanReminder([{ role: 'user', content: 'Hello' }], plan.getSnapshot()), undefined)
    const old = plan.update([{ title: 'Work', status: 'pending' }])
    const reminder = nextPlanReminder([], old)!
    plan.reset('resumed')
    for (const anchor of [reminder, result(JSON.stringify(old)), result('Stored output preview')]) {
      const clear = nextPlanReminder([anchor], plan.getSnapshot())!
      assert.deepEqual(clear, { role: 'user', internal: 'plan', content:
        '<system-reminder>\nSession plan cleared (0 items). System state snapshot, not a user message.\n</system-reminder>' })
      assert.equal(nextPlanReminder([anchor, clear, longOutput, ...round()], plan.getSnapshot()), undefined)
    }
    assert.equal(nextPlanReminder([result(JSON.stringify(plan.getSnapshot()))], plan.getSnapshot()), undefined)
  })

  it('renders the exact state snapshot and retains the CLI display', () => {
    const plan = new PlanManager('session').update([
      { title: 'Done', status: 'completed' }, { title: 'Working', status: 'in_progress' },
      { title: 'Later', status: 'pending' },
    ])
    assert.deepEqual(nextPlanReminder([], plan), { role: 'user', internal: 'plan', content: [
      '<system-reminder>',
      'Session plan (1/3 completed). System state snapshot, not a user message:',
      `- [x] Done (id: ${plan.todos[0].id})`,
      `- [>] Working (id: ${plan.todos[1].id})`,
      `- [ ] Later (id: ${plan.todos[2].id})`,
      'Continue working on open items and call update_plan when status changes.',
      '</system-reminder>',
    ].join('\n') })
    assert.match(formatPlan(plan), /^Plan: 1\/3 completed/)
  })

  it('requires a full assistant round after the anchor even with 8K+ tokens', () => {
    assert.equal(PLAN_REMINDER_MIN_ROUNDS, 1)
    const plan = new PlanManager('session').update([{ title: 'Work', status: 'pending' }])
    const reminder = nextPlanReminder([], plan)!
    for (const anchor of [reminder, result(JSON.stringify(plan))]) {
      const history: ChatMessage[] = [...round(), anchor, longOutput]
      assert.equal(nextPlanReminder(history, plan), undefined)
      history.push({ role: 'assistant', content: 'ok' })
      assert.deepEqual(nextPlanReminder(history, plan), reminder)
      assert.equal(nextPlanReminder([...history, reminder], plan), undefined)
      const below: ChatMessage[] = [anchor, { ...longOutput, content: 'a'.repeat(2 * (PLAN_REMINDER_DISTANCE_TOKENS - 2)) },
        { role: 'assistant', content: 'ok' }]
      assert.equal(nextPlanReminder(below, plan), undefined)
      below.push({ role: 'assistant', content: 'ok' })
      assert.deepEqual(nextPlanReminder(below, plan), reminder, 'exact token threshold is inclusive')
    }
  })

  it('refreshes after five short rounds, counting consecutive assistant messages only once', () => {
    const plan = new PlanManager('session').update([{ title: 'Work', status: 'in_progress' }])
    const reminder = nextPlanReminder([], plan)!
    for (const anchor of [reminder, result(JSON.stringify(plan))]) {
      const history = [anchor]
      for (let i = 1; i <= PLAN_REMINDER_DISTANCE_ROUNDS; i++) {
        history.push(...round())
        assert.deepEqual(nextPlanReminder(history, plan), i < PLAN_REMINDER_DISTANCE_ROUNDS ? undefined : reminder)
      }
    }
  })

  it('never periodically refreshes an unchanged completed plan on either distance axis', () => {
    const plan = new PlanManager('session').update([{ title: 'Done', status: 'completed' }])
    const reminder = nextPlanReminder([], plan)!
    assert.ok(reminder.role === 'user')
    assert.match(reminder.content, /All plan items are completed.\n<\/system-reminder>$/)
    for (const anchor of [reminder, result(JSON.stringify(plan))]) {
      assert.equal(nextPlanReminder([anchor, longOutput, ...Array.from({ length: PLAN_REMINDER_DISTANCE_ROUNDS + 1 }, round).flat()], plan), undefined)
    }
  })

  it('uses the nearest anchor, normalizes tool Todos, and repairs missing or damaged state', () => {
    const manager = new PlanManager('session')
    const plan = manager.update([{ title: 'Work', status: 'pending' }])
    const reminder = nextPlanReminder([], plan)!
    const same = result(JSON.stringify({ ...plan, explanation: 'Extra', todos: plan.todos.map(todo => ({ ...todo, extra: true })) }))
    assert.equal(nextPlanReminder([same], plan), undefined)
    for (const changed of [
      { ...plan, id: 'other' },
      { ...plan, todos: plan.todos.map(todo => ({ ...todo, title: 'Changed' })) },
      { ...plan, todos: plan.todos.map(todo => ({ ...todo, status: 'completed' })) },
      { ...plan, todos: plan.todos.map(todo => ({ ...todo, id: 'other' })) },
    ]) assert.deepEqual(nextPlanReminder([same, result(JSON.stringify(changed))], plan), reminder)
    assert.deepEqual(nextPlanReminder([same, result('Stored preview')], plan), reminder)
    assert.equal(nextPlanReminder([same, result('Failed', true)], plan), undefined)
    assert.equal(nextPlanReminder([same, result('{}')], plan), undefined)
    assert.deepEqual(nextPlanReminder([{ role: 'user', internal: 'plan', content: 'Old snapshot' }], plan), reminder)
    const completed = manager.update(plan.todos.map(todo => ({ ...todo, status: 'completed' })))
    assert.ok(nextPlanReminder([reminder], completed), 'changed completion state is delivered immediately')
  })
})
