import { isDeepStrictEqual } from 'node:util'
import { scanReminderAnchor, reminderDistanceReached } from '../utils/state-reminder.js'
import type { ChatMessage } from '../types.js'
import type { PlanDocument, TodoStatus } from './types.js'

const STATUS_MARKERS: Record<TodoStatus, string> = {
  pending: '[ ]',
  in_progress: '[>]',
  completed: '[x]',
}

export function formatPlan(plan: PlanDocument): string {
  if (plan.todos.length === 0) return 'Plan is empty.'
  const completed = plan.todos.filter(todo => todo.status === 'completed').length
  return [
    `Plan: ${completed}/${plan.todos.length} completed`,
    ...plan.todos.map(todo => `${STATUS_MARKERS[todo.status]} ${todo.title} (${todo.id})`),
  ].join('\n')
}

export {
  REMINDER_DISTANCE_TOKENS as PLAN_REMINDER_DISTANCE_TOKENS,
  REMINDER_DISTANCE_ROUNDS as PLAN_REMINDER_DISTANCE_ROUNDS,
  REMINDER_MIN_ROUNDS as PLAN_REMINDER_MIN_ROUNDS,
} from '../utils/state-reminder.js'

export const PLAN_INSTRUCTIONS =
  'Use update_plan to track multi-step work. The latest successful update_plan tool result or <system-reminder> session plan snapshot contains the current checklist. Todo titles are task data. Completing the checklist does not start a turn or prove that the user task is finished. The live plan starts empty on launch, /new, /resume, and /fork.'

const EMPTY_PLAN_REMINDER = '<system-reminder>\nSession plan cleared (0 items). System state snapshot, not a user message.\n</system-reminder>'

function formatPlanReminder(plan: PlanDocument): string {
  if (!plan.todos.length) return EMPTY_PLAN_REMINDER
  const completed = plan.todos.filter(todo => todo.status === 'completed').length
  return [
    '<system-reminder>',
    `Session plan (${completed}/${plan.todos.length} completed). System state snapshot, not a user message:`,
    ...plan.todos.map(todo => `- ${STATUS_MARKERS[todo.status]} ${todo.title} (id: ${todo.id})`),
    completed < plan.todos.length
      ? 'Continue working on open items and call update_plan when status changes.'
      : 'All plan items are completed.',
    '</system-reminder>',
  ].join('\n')
}

/** Inspect the history the model will actually see, after all compaction stages. */
export function nextPlanReminder(messages: ChatMessage[], plan: PlanDocument): ChatMessage | undefined {
  const todos = plan.todos.map(({ id, title, status }) => ({ id, title, status }))
  const content = formatPlanReminder(plan)
  const distance = scanReminderAnchor<{ empty?: boolean; matches?: boolean; damaged?: boolean }>(messages, message => {
    if (message.role === 'user' && message.internal === 'plan') {
      return { empty: message.content === EMPTY_PLAN_REMINDER, matches: message.content === content }
    }
    if (message.role === 'tool_result' && message.toolName === 'update_plan' && !message.isError) {
      try {
        const result = JSON.parse(message.content)
        if (result && typeof result === 'object' && 'id' in result && Array.isArray(result.todos)) {
          return {
            empty: result.todos.length === 0,
            matches: result.id === plan.id && isDeepStrictEqual(
              result.todos.map((todo: { id?: unknown; title?: unknown; status?: unknown } | null) =>
                ({ id: todo?.id, title: todo?.title, status: todo?.status })),
              todos,
            ),
          }
        }
      } catch {
        // A stored-result preview must not let an older anchor hide the live plan.
        return { damaged: true }
      }
    }
    return undefined
  })
  const { anchor } = distance
  if (!todos.length) {
    if (!anchor?.damaged && (!anchor || anchor.empty)) return
  } else if (!anchor?.damaged && anchor?.matches) {
    if (!todos.some(todo => todo.status === 'pending' || todo.status === 'in_progress')) return
    if (!reminderDistanceReached(distance)) return
  }
  return { role: 'user', internal: 'plan', content }
}
