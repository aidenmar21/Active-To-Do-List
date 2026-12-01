'use strict';
/**
 * Decides how Fo handles a new task:
 *   'auto'    — Fo starts on its own after the delay (default 15 min)
 *   'confirm' — potentially sensitive, or likely to need more from the person: wait for their OK
 *   'off'     — physical/personal things Fo can't do (the person can still switch Fo on)
 *
 * Deliberately cautious: when in doubt, confirm. Checked in order; the first rule that matches wins.
 */

const RULES = [
  { mode: 'confirm', reason: 'It involves money or a purchase.',
    re: /\b(pay|paying|payment|buy|purchase|order|checkout|transfer|send money|venmo|paypal|zelle|wire|invoice|bill|rent|subscribe|subscription|donate|tip|refund|deposit|withdraw|tickets?|flight|hotel|airbnb|reservation|reserve|rent a|lease)\b|[$€£]\s?\d/i },
  { mode: 'confirm', reason: 'It touches a financial, legal, medical or account matter.',
    re: /\b(bank|tax(es)?|irs|insurance|loan|mortgage|credit|debit|card|invest|stock|crypto|contract|sign|signature|legal|lawyer|attorney|court|lease|doctor|dentist|medical|prescription|pharmacy|therapy|hospital|password|login|account|ssn|passport|license|visa)\b/i },
  { mode: 'confirm', reason: 'It cancels, deletes or changes something that may be hard to undo.',
    re: /\b(cancel|delete|remove|close|unsubscribe|terminate|quit|resign|return|dispute|end my)\b/i },
  { mode: 'confirm', reason: 'Fo would be speaking for you to someone else.',
    re: /\b(e-?mail|text|message|msg|dm|call|phone|reply|respond|invite|rsvp|post|tweet|publish|apply|complain|negotiate|contact|ask|tell|remind \w+ (to|about)|follow up|book|schedule|appointment|meeting)\b/i },
  { mode: 'off', reason: 'This is something you do in person, so Fo stays out of it unless you switch it on.',
    re: /\b(walk|run|jog|gym|work ?out|exercise|swim|yoga|stretch|meditate|clean|tidy|wash|laundry|dishes|vacuum|mop|take out|trash|garbage|water the|feed|mow|pick up|drop off|go to|grocery shopping|cook|bake|sleep|nap|shower|visit|attend|hug|play with|drive|paint|fold|iron|charge my)\b/i },
];

function vague(title) {
  const words = title.trim().split(/\s+/).filter(Boolean);
  return words.length <= 2 || /\b(something|stuff|thing|things|someone|somewhere|etc)\b/i.test(title);
}

function classifyForFo(title, notes = '') {
  const text = `${title} ${notes || ''}`;
  // "Plan a workout" / "Write about walking" are things Fo can do, unlike "Go for a walk".
  const producesText = /^\s*(please\s+)?(write|draft|plan|make (a|an) (list|plan|schedule)|create|research|find|look up|summari[sz]e|explain|compare|brainstorm|outline|translate|calculate|figure out|come up with|list)\b/i.test(title);
  for (const r of RULES) {
    if (r.mode === 'off' && producesText) continue;
    if (r.re.test(text)) return { mode: r.mode, reason: r.reason };
  }
  if (vague(title) && !notes) return { mode: 'confirm', reason: 'It’s short on details, so Fo will wait until you add more or say go.' };
  return { mode: 'auto', reason: 'Fo will start this on its own.' };
}

module.exports = { classifyForFo };
