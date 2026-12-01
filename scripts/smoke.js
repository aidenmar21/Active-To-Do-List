#!/usr/bin/env node
'use strict';
/**
 * Live smoke test: runs the mixed sample task list against the REAL Wajo API and prints how each
 * task was categorized and what came back. Run after adding WAJO_API_KEY to .env:
 *     npm run smoke
 */
const { loadConfig } = require('../lib/config');
const { createProvider } = require('../lib/provider');
const { processTask } = require('../lib/agent');
const SAMPLES = require('../lib/samples');

const LABEL = { ai_do: 'Wajo does it', ai_assist: 'Wajo helps', you_do: 'On you' };
const pad = (s, n) => (String(s).length > n ? String(s).slice(0, n - 1) + '…' : String(s).padEnd(n));

async function main() {
  const config = loadConfig();
  if (!config.wajo.apiKey) {
    console.error('No WAJO_API_KEY found. Copy .env.example to .env, add your key, then run `npm run smoke` again.');
    process.exit(1);
  }
  if (!config.wajo.baseUrl) {
    console.error('WAJO_BASE_URL is empty. Set it in .env to the API address from Wajo\'s docs, then run `npm run smoke` again.');
    process.exit(1);
  }
  const provider = createProvider(config.wajo);
  console.log(`Wajo API: ${config.wajo.baseUrl}${config.wajo.path}  model=${config.wajo.model}\n`);

  process.stdout.write('1) Connection test… ');
  try {
    const t0 = Date.now();
    const text = await provider.complete({ system: 'Reply with the JSON {"ok": true}.', user: 'Connection test.', json: true });
    console.log(`OK in ${Date.now() - t0} ms → ${JSON.stringify(text.slice(0, 80))}\n`);
  } catch (err) {
    console.log(`FAILED\n   ${err.message}`);
    console.log('\nCheck WAJO_BASE_URL / WAJO_CHAT_PATH / WAJO_AUTH_HEADER / WAJO_MODEL in .env against Wajo\'s docs.');
    process.exit(1);
  }

  console.log(`2) Running ${SAMPLES.length} mixed tasks (concurrency ${config.concurrency})…\n`);
  const results = new Array(SAMPLES.length);
  let next = 0;
  async function worker() {
    while (next < SAMPLES.length) {
      const i = next++;
      const s = SAMPLES[i];
      const t0 = Date.now();
      try {
        const out = await processTask(provider, { title: s.title });
        results[i] = { ...s, ...out, ms: Date.now() - t0 };
      } catch (err) {
        results[i] = { ...s, error: err.message, ms: Date.now() - t0 };
      }
      process.stdout.write('.');
    }
  }
  await Promise.all(Array.from({ length: config.concurrency }, worker));
  console.log('\n');

  console.log(`${pad('Task', 46)} ${pad('Expected', 13)} ${pad('Wajo chose', 13)} ${pad('Match', 6)} ${pad('Output', 22)} Time`);
  console.log('-'.repeat(112));
  let agree = 0, errors = 0, empty = 0;
  for (const r of results) {
    if (r.error) {
      errors++;
      console.log(`${pad(r.title, 46)} ${pad(LABEL[r.expected], 13)} ${pad('ERROR', 13)} ${pad('', 6)} ${r.error}`);
      continue;
    }
    const match = r.category === r.expected;
    if (match) agree++;
    const d = r.result.deliverable.length;
    const hasOutput = r.category === 'you_do' || d > 0;
    if (!hasOutput) empty++;
    const out = `${d} chars, ${r.result.steps.length} steps${r.fallback ? ' (fallback)' : ''}`;
    console.log(`${pad(r.title, 46)} ${pad(LABEL[r.expected], 13)} ${pad(LABEL[r.category], 13)} ${pad(match ? '✓' : '✗', 6)} ${pad(out, 22)} ${(r.ms / 1000).toFixed(1)}s`);
  }
  console.log('-'.repeat(112));
  console.log(`Agreement with expected bucket: ${agree}/${results.length}   Errors: ${errors}   Missing deliverables: ${empty}`);

  const showcase = ['ai_do', 'ai_assist'].map((c) => results.find((r) => r.category === c && !r.error)).filter(Boolean);
  for (const r of showcase) {
    console.log(`\n=== Sample output — ${LABEL[r.category]}: "${r.title}" ===`);
    console.log(r.result.summary);
    console.log(r.result.deliverable.slice(0, 900) + (r.result.deliverable.length > 900 ? '\n…' : ''));
    if (r.result.steps.length) console.log('\nSteps:\n' + r.result.steps.map((s, i) => `  ${i + 1}. ${s}`).join('\n'));
  }
  console.log('\nNote: a few tasks are genuinely borderline, so a mismatch is not always wrong — read the reasons in the app.');
  process.exit(errors ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
