'use strict';
const { parseJsonLoose } = require('./provider');

const CATEGORIES = ['ai_do', 'ai_assist', 'you_do'];

const CATEGORY_GUIDE = `
Categories:
- "ai_do": The outcome of the task IS text or information, so an AI can produce the finished result itself.
  Writing, drafting, summarizing, explaining, brainstorming, planning, outlining, researching from general
  knowledge, calculating, converting, translating, making lists, recipes, itineraries, study guides, code snippets.
  Examples: "Write a haiku about autumn", "Plan a 3-day workout split", "Explain compound interest",
  "Brainstorm names for my bakery", "Convert 72°F to Celsius", "Make a packing list for a beach trip".
- "ai_assist": The task ends in a real-world action only the person can take (send, submit, book, pay, buy,
  call, sign, schedule, apply, file, cancel, return, negotiate, meet), but the AI can prepare most of it:
  drafts, scripts, checklists, comparisons, templates, questions to ask, what to bring.
  Examples: "Email my landlord about the broken heater" (AI drafts, person sends), "Book a dentist appointment"
  (AI writes a call script + checklist), "File my taxes", "Apply for the marketing job", "Return the shoes to Amazon",
  "Ask my boss for a raise".
- "you_do": Physical, personal or presence-based tasks where AI preparation adds little.
  Exercise, chores, errands, eating, sleeping, caring for people/pets, attending things, personal moments.
  Examples: "Walk the dog", "Take out the trash", "Go for a run", "Water the plants", "Call mom to say happy birthday",
  "Pick up the kids at 3pm".
Rules: An AI cannot send, book, buy, pay, call, sign or physically do anything. If doing the task requires one of those,
it is at most "ai_assist". If the task is purely producing text/information, it is "ai_do" even if long.
`.trim();

const SYSTEM_BASE = `You are Wajo, an assistant built into a to-do list app. You are practical, concise and honest.
You never claim to have sent, booked, bought, called or physically done anything — you only produce text.
Always reply with a single JSON object and nothing else (no markdown fences, no commentary).`;

function categorizePrompt(task) {
  return {
    system: `${SYSTEM_BASE}\n\nYour job: classify a to-do item into exactly one category.\n\n${CATEGORY_GUIDE}\n\n` +
      `Reply with JSON: {"category": "ai_do" | "ai_assist" | "you_do", "reason": "<one short sentence, addressed to the user>", "confidence": <0..1>}`,
    user: taskContext(task),
  };
}

function taskContext(task) {
  return `To-do item: ${JSON.stringify(task.title)}` +
    (task.due ? `\nDue: ${task.due}` : '') +
    (task.notes ? `\nExtra details from the user: ${JSON.stringify(task.notes)}` : '');
}

const EXECUTE_INSTRUCTIONS = {
  ai_do: `The task is something you can complete fully. Produce the COMPLETE finished result in "deliverable" —
not an outline of what you would do, the actual thing. Use markdown (headings, lists, tables) when it helps.
"steps" should be empty or hold at most 2 optional follow-ups for the user (e.g. "Review and personalise").
"needs_from_you" lists any assumptions the user should check (may be empty).`,
  ai_assist: `The task needs the user to take the final real-world action, but you should prepare as much as possible.
"deliverable": everything ready to use — e.g. a ready-to-send email/message draft (with subject line), a phone script,
a filled-in template, comparisons, questions to ask. Use [brackets] for details you don't know.
"steps": the remaining concrete actions the USER must take, in order, each short and specific (3–7 items).
"needs_from_you": information or items the user must supply/gather (may be empty).`,
  you_do: `This is a task the user has to do themselves. Keep it short and genuinely useful.
"deliverable": one or two sentences — a practical tip, or an empty string if nothing useful to add.
"steps": empty, or at most 3 very short sub-steps if the task naturally has them.
"needs_from_you": empty, or items to bring/remember.`,
};

function executePrompt(task, category) {
  const today = new Date().toISOString().slice(0, 10);
  return {
    system: `${SYSTEM_BASE}\n\nToday's date is ${today}.\n\n${EXECUTE_INSTRUCTIONS[category]}\n\n` +
      `Reply with JSON: {"summary": "<one sentence on what you did/prepared, addressed to the user>", ` +
      `"deliverable": "<markdown string>", "steps": ["..."], "needs_from_you": ["..."]}`,
    user: taskContext(task),
  };
}

const RETRY_NUDGE = '\n\nIMPORTANT: Your previous reply was not valid JSON in the required shape. Reply with ONLY the JSON object.';

/** Call the provider and parse JSON, retrying once with a nudge if the output is unusable. */
async function askJson(provider, prompt, meta, validate) {
  let lastText = '';
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    const user = attempt === 0 ? prompt.user : prompt.user + RETRY_NUDGE;
    lastText = await provider.complete({ system: prompt.system, user, json: true, ...meta });
    try {
      const obj = parseJsonLoose(lastText);
      const v = validate(obj);
      if (v) return { ok: true, value: v };
      lastErr = new Error('Response JSON had the wrong shape');
    } catch (e) {
      lastErr = e;
    }
  }
  return { ok: false, error: lastErr, raw: lastText };
}

const str = (v, max = 20000) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const strList = (v, max = 12) => (Array.isArray(v) ? v.map((x) => str(typeof x === 'string' ? x : x?.text ?? '', 400)).filter(Boolean).slice(0, max) : []);

function normalizeCategory(c) {
  const s = String(c || '').toLowerCase().replace(/[\s-]+/g, '_');
  if (CATEGORIES.includes(s)) return s;
  if (/assist|help|prep/.test(s)) return 'ai_assist';
  if (/you|user|human|manual/.test(s)) return 'you_do';
  if (/ai|do|complete|auto/.test(s)) return 'ai_do';
  return null;
}

async function categorize(provider, task) {
  const res = await askJson(provider, categorizePrompt(task), { phase: 'categorize', task }, (o) => {
    const category = normalizeCategory(o?.category);
    if (!category) return null;
    const conf = Number(o.confidence);
    return {
      category,
      reason: str(o.reason, 300) || 'Categorized automatically.',
      confidence: Number.isFinite(conf) ? Math.min(1, Math.max(0, conf)) : null,
    };
  });
  if (res.ok) return res.value;
  // Safe fallback: "assist" means the AI prepares but the user stays in control.
  return { category: 'ai_assist', reason: "Couldn't classify this confidently, so Wajo will prepare what it can and leave the final step to you.", confidence: null, fallback: true };
}

async function execute(provider, task, category) {
  const res = await askJson(provider, executePrompt(task, category), { phase: 'execute', task, category }, (o) => {
    if (!o || typeof o !== 'object') return null;
    const deliverable = str(o.deliverable ?? o.result ?? o.output ?? '');
    const steps = strList(o.steps);
    if (!deliverable && !steps.length && category !== 'you_do') return null;
    return { summary: str(o.summary, 400), deliverable, steps, needs_from_you: strList(o.needs_from_you ?? o.needsFromYou) };
  });
  if (res.ok) return res.value;
  // Model answered but not in JSON: the text itself is still useful, keep it.
  if (res.raw && res.raw.trim()) {
    return { summary: 'Wajo replied in free text.', deliverable: res.raw.trim().slice(0, 20000), steps: [], needs_from_you: [] };
  }
  throw res.error || new Error('Empty response');
}

/** Full pipeline. onStage is called with 'categorizing' | 'working' so the UI can show progress. */
async function processTask(provider, task, { forcedCategory, onStage } = {}) {
  let cat;
  if (forcedCategory && CATEGORIES.includes(forcedCategory)) {
    cat = { category: forcedCategory, reason: 'You moved this task here.', confidence: 1, manual: true };
  } else {
    onStage?.('categorizing');
    cat = await categorize(provider, task);
  }
  onStage?.('working', cat);
  const result = await execute(provider, task, cat.category);
  return { ...cat, result };
}

module.exports = { processTask, categorize, execute, categorizePrompt, executePrompt, normalizeCategory, CATEGORIES };
