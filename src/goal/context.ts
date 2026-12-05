import { isDeepStrictEqual } from 'node:util'
import type { ChatMessage } from '../types.js'
import { scanReminderAnchor, reminderDistanceReached } from '../utils/state-reminder.js'
import type { GoalDocument, GoalManager } from './manager.js'
import { formatPlan } from '../plan/context.js'

export function formatGoal(manager: GoalManager, waiting = false): string {
  const goal = manager.getSnapshot()
  if (!goal) return 'No Goal. Use /goal <description> to create one.'
  return [
    `Goal: ${goal.status}${waiting ? ' (waiting for your answer)' : ''}`,
    goal.description,
    ...goal.completionCriteria.map((criterion, i) => `${i + 1}. ${criterion}`),
    goal.needsReplan ? 'Planning required.' : '',
    goal.stopReason ?? '', goal.completion?.summary ?? '',
    formatPlan(manager.plan.getSnapshot()),
  ].filter(Boolean).join('\n')
}

function normalizeGoal(goal: GoalDocument) {
  return {
    id: goal.id, sessionId: goal.sessionId, planId: goal.planId,
    description: goal.description, completionCriteria: goal.completionCriteria,
    status: goal.status, needsReplan: goal.needsReplan, stopReason: goal.stopReason,
    completion: goal.completion ? { summary: goal.completion.summary, checks: goal.completion.checks } : undefined,
  }
}

function parseGoalReminder(content: string): GoalDocument | undefined {
  const json = /<current_goal>\n(.*?)\n<\/current_goal>/.exec(content)?.[1]
  if (!json) return undefined
  try { return JSON.parse(json) } catch { return undefined }
}

function goalAnchor(message: ChatMessage): { goal?: GoalDocument; damaged?: boolean } | undefined {
  if (message.role === 'user' && message.internal === 'goal_reminder') {
    return { goal: parseGoalReminder(message.content) }
  }
  if (message.role === 'tool_result' && !message.isError
    && (message.toolName === 'update_goal' || message.toolName === 'get_goal')) {
    try {
      const parsed = JSON.parse(message.content)
      return { goal: message.toolName === 'get_goal' ? parsed?.goal : parsed }
    } catch {
      return { damaged: true }
    }
  }
  return undefined
}

export function nextOrdinaryGoalReminder(messages: ChatMessage[], manager: GoalManager): ChatMessage | undefined {
  const goal = manager.getSnapshot()
  if (goal?.status === 'active') return
  const { anchor } = scanReminderAnchor(messages, goalAnchor)
  if (anchor?.goal?.status !== 'active') return
  const content = [
    '<system-reminder>',
    'Goal context for ordinary conversation (system state snapshot, not a user message):',
    ...(goal ? ['<current_goal>', JSON.stringify(normalizeGoal(goal)), '</current_goal>']
      : ['The active Goal has been cleared.']),
    'This is an ordinary user turn, not an automatic Goal turn. Respond to the current user request.',
    'The get_goal and update_goal tools are unavailable in this turn. Do not call get_goal or update_goal.',
    '</system-reminder>',
  ].join('\n')
  return { role: 'user', internal: 'goal_reminder', content }
}

export function nextGoalReminder(messages: ChatMessage[], manager: GoalManager): ChatMessage | undefined {
  const goal = manager.getSnapshot()
  if (!goal) return
  const normalized = normalizeGoal(goal)
  const content = [
    '<system-reminder>',
    'Active Goal context (system state snapshot, not a user message):',
    '<current_goal>', JSON.stringify(normalized), '</current_goal>',
    'This is a user-created Goal. Follow its original description and the latest Plan.',
    'If needsReplan is true, call update_plan with a nonempty plan, then update_goal set_criteria.',
    'An ordinary final ends this turn, not the Goal. Active Goals continue in another turn.',
    'Use ask_user for missing information. Use update_goal blocked with a reason when unable to proceed.',
    'When all Todos and criteria are satisfied, use update_goal completed with a summary and one concrete check explanation per criterion.',
    'Check explanations must describe actual results; this MVP checks structure, not evidence references.',
    'Never change the original objective, invent user approval, or treat Todo completion alone as Goal completion.',
    '</system-reminder>',
  ].join('\n')
  const reminder: ChatMessage = { role: 'user', internal: 'goal_reminder', content }
  // Tool results carry state, but do not carry the Goal execution rules.
  if (!messages.some(message => message.role === 'user' && message.internal === 'goal_reminder'
    && parseGoalReminder(message.content)?.id === goal.id)) return reminder

  const distance = scanReminderAnchor(messages, goalAnchor)
  if (!distance.anchor?.goal || distance.anchor.damaged
    || !isDeepStrictEqual(normalizeGoal(distance.anchor.goal), normalized)
    || (goal.status === 'active' && reminderDistanceReached(distance))) return reminder
}
