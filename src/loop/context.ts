import type { ChatMessage } from '../types.js'
import { scanReminderAnchor, reminderDistanceReached } from '../utils/state-reminder.js'
import type { LoopDocument } from './scheduler.js'

function normalizeLoop(loop: LoopDocument) {
  return {
    id: loop.id, prompt: loop.prompt, intervalMs: loop.intervalMs, status: loop.status,
    ...(loop.stopReason ? { stopReason: loop.stopReason } : {}),
  }
}

export function nextOrdinaryLoopReminder(messages: ChatMessage[], loop: LoopDocument | undefined): ChatMessage | undefined {
  const { anchor } = scanReminderAnchor(messages, message =>
    message.role === 'user' && message.internal === 'loop_reminder' ? message : undefined)
  if (!anchor) return
  const content = [
    '<system-reminder>',
    'Loop context for ordinary conversation (system state snapshot, not a user message):',
    ...(loop ? ['<current_loop>', JSON.stringify(normalizeLoop(loop)), '</current_loop>']
      : ['The recurring Loop has been stopped. There is no active Loop.']),
    'This is an ordinary user turn, not a scheduled Loop run. Respond to the current user request.',
    '</system-reminder>',
  ].join('\n')
  if (anchor.content === content) return
  const json = /<current_loop>\n(.*?)\n<\/current_loop>/.exec(anchor.content)?.[1]
  if (!json) return
  try {
    if (JSON.parse(json)?.status !== 'active') return
  } catch {
    return
  }
  return { role: 'user', internal: 'loop_reminder', content }
}

export function nextLoopReminder(messages: ChatMessage[], loop: LoopDocument | undefined): ChatMessage | undefined {
  if (!loop) return
  const content = [
    '<system-reminder>',
    'Recurring Loop context (system state snapshot, not a user message):',
    '<current_loop>', JSON.stringify(normalizeLoop(loop)), '</current_loop>',
    'Execute this recurring prompt once, then return a final. The next run is scheduled after the interval.',
    'Use the shared Plan if useful. Do not create or update a Goal. Ask the user when input is needed.',
    'The user can stop this Loop with /loop stop. There is no model-side stop tool in this MVP.',
    '</system-reminder>',
  ].join('\n')
  const distance = scanReminderAnchor(messages, message =>
    message.role === 'user' && message.internal === 'loop_reminder' ? message : undefined)
  if (!distance.anchor || distance.anchor.content !== content
    || (loop.status === 'active' && reminderDistanceReached(distance))) {
    return { role: 'user', internal: 'loop_reminder', content }
  }
}
