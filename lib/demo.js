'use strict';
/**
 * Offline demo provider. Used only when no WAJO_API_KEY is configured, so the whole app can be
 * explored before the key exists. It is RULE-BASED, not AI: categories come from keyword rules and
 * deliverables are clearly-labelled templates. It speaks the same complete() interface as the live
 * provider and returns JSON text, so it exercises the exact same parsing/validation pipeline.
 */

const AI_DO = /^(please\s+)?(write|draft|compose|summari[sz]e|explain|brainstorm|plan|outline|research|calculate|convert|translate|proofread|rewrite|edit|generate|create an? (list|plan|outline|itinerary|schedule|budget|template|agenda)|make an? (list|plan|outline|itinerary|schedule|budget|template|agenda|grocery list|packing list)|come up with|list|compare|figure out|design an? (plan|routine)|learn about|look up|find (ideas|out))\b/i;
const AI_ASSIST = /\b(e-?mail|send|reply|respond to|book|schedule|reserve|pay|buy|purchase|order|call|phone|apply|submit|file|cancel|return|renew|register|sign up|negotiate|ask|invite|text|message|contact|appointment|taxes|tax return|resume|cv|interview|dispute|refund|complain|follow up|rsvp)\b/i;
const YOU_DO = /\b(walk|run|jog|gym|work ?out|exercise|lift|swim|yoga|stretch|meditate|clean|tidy|wash|laundry|dishes|vacuum|mop|take out|trash|garbage|water|feed|mow|pick up|drop off|go to|go grocery|grocery shopping|shop for|cook|bake|sleep|nap|shower|visit|attend|hug|play with|drive|commute|fix the|repair|paint|declutter|fold|iron|charge|hang out|say happy|wish .* happy)\b/i;

function demoCategorize(title) {
  const t = title.trim();
  if (AI_DO.test(t)) return { category: 'ai_do', reason: 'The result is text or information, so Wajo can produce it directly.', confidence: 0.8 };
  // Personal calls ("call mom to say happy birthday") are on you; business calls get a script.
  if (/\bcall (mom|dad|grandma|grandpa|my (mom|dad|sister|brother|friend|partner|wife|husband))\b/i.test(t)) {
    return { category: 'you_do', reason: 'A personal call is something only you can do.', confidence: 0.75 };
  }
  if (AI_ASSIST.test(t)) return { category: 'ai_assist', reason: 'This ends in an action only you can take, but Wajo can prepare everything up to it.', confidence: 0.75 };
  if (YOU_DO.test(t)) return { category: 'you_do', reason: 'This is a physical or personal task that you need to do yourself.', confidence: 0.8 };
  return { category: 'ai_assist', reason: 'Not sure from the wording, so Wajo will prepare what it can and leave the final step to you.', confidence: 0.4 };
}

const DEMO_NOTE = '> **Demo mode** — this is a template from the offline demo engine. Connect your Wajo API key and the finished, task-specific result appears here instead.';

function demoExecute(title, category) {
  const t = title.trim();
  if (category === 'ai_do') {
    return {
      summary: `Prepared a finished draft for “${t}”.`,
      deliverable: `${DEMO_NOTE}\n\n## ${t}\n\n**Overview**\nA complete answer for this task would be written here, ready to use as-is.\n\n- Key point one\n- Key point two\n- Key point three\n\n| Item | Detail |\n|---|---|\n| Status | Done by Wajo |\n| Source | Demo engine |`,
      steps: ['Review the result and tweak anything personal'],
      needs_from_you: [],
    };
  }
  if (category === 'ai_assist') {
    const isMessage = /\b(e-?mail|reply|respond|text|message|contact|ask|invite|complain|follow up|rsvp|dispute|refund)\b/i.test(t);
    const isCall = /\b(call|phone|book|schedule|appointment|reserve)\b/i.test(t);
    let deliverable;
    let steps;
    if (isMessage) {
      deliverable = `${DEMO_NOTE}\n\n**Subject:** [Subject about: ${t}]\n\nHi [Name],\n\nI'm reaching out about [topic]. [One or two sentences with the specifics.]\n\nCould you [the specific thing you need] by [date]?\n\nThanks,\n[Your name]`;
      steps = ['Fill in the [bracketed] details', 'Read it through once', 'Send it', 'Set a reminder to follow up in 3 days'];
    } else if (isCall) {
      deliverable = `${DEMO_NOTE}\n\n**Call script**\n\n1. “Hi, my name is [Your name]. I'd like to [${t.toLowerCase()}].”\n2. “Do you have anything available on [preferred days/times]?”\n3. Confirm: date, time, address, cost, what to bring.\n4. “Could you send a confirmation to [email/phone]?”`;
      steps = ['Find the phone number or booking page', 'Check your calendar for free slots', 'Make the call / booking using the script', 'Add the confirmed time to your calendar'];
    } else {
      deliverable = `${DEMO_NOTE}\n\n**Prep checklist for: ${t}**\n\n- What you need to have ready\n- Information to look up beforehand\n- Questions to ask`;
      steps = ['Gather the items in the checklist', `Complete: ${t}`, 'Confirm it went through'];
    }
    return { summary: `Prepared everything up to the final step for “${t}”.`, deliverable, steps, needs_from_you: ['Any personal details shown in [brackets]'] };
  }
  return {
    summary: 'This one is on you.',
    deliverable: 'Tip: put it on your calendar with a specific time — tasks with a time slot get done far more often.',
    steps: [],
    needs_from_you: [],
  };
}

function createDemoProvider({ delayMs = 350 } = {}) {
  return {
    name: 'demo',
    live: false,
    model: 'demo (offline rules)',
    async complete({ phase, task, category }) {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      const title = task?.title || '';
      if (phase === 'categorize') return JSON.stringify(demoCategorize(title));
      if (phase === 'execute') return JSON.stringify(demoExecute(title, category));
      return JSON.stringify({ ok: true, message: 'Demo provider is working.' });
    },
  };
}

module.exports = { createDemoProvider, demoCategorize };
