#!/usr/bin/env node
/**
 * Eval runner (Future AGI Hacks): runs the resumable cleanup job on
 * every case in cases.json and prints pass/fail per case plus a
 * summary. Works with no API keys.
 *
 * TODO(future-agi): when FI_API_KEY/FI_SECRET_KEY are present, log each
 * case result through the Future AGI SDK for evaluate/observe. The SDK
 * is not yet a dependency and its API is unverified, so this adapter is
 * intentionally a marked stub — do not invent SDK calls here; wire it
 * from the official Future AGI docs/participant guide before submit.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runJob } from '../packages/engine/dist/index.js';

const evalDir = path.dirname(new URL(import.meta.url).pathname);
const cases = JSON.parse(fs.readFileSync(path.join(evalDir, 'cases.json'), 'utf8'));
const checkpointDir = fs.mkdtempSync(path.join(os.tmpdir(), 'exorcist-eval-'));
delete process.env.OPENROUTER_API_KEY; // deterministic epitaphs

async function logToFutureAgi(result) {
  if (!process.env.FI_API_KEY || !process.env.FI_SECRET_KEY) return;
  // TODO(future-agi): SDK adapter — see header. Result shape: {name, ok, score, ghosts}.
  console.log(`  [future-agi] keys present; adapter TODO, would log: ${JSON.stringify(result)}`);
}

let passed = 0;
for (const c of cases) {
  const input = path.resolve(evalDir, c.path);
  try {
    const report = await runJob({ input, checkpointDir, jobId: `eval-${c.name}` });
    const ok = report.score === c.expectedScore
      && report.ghosts.length === c.expectedGhosts
      && report.verify.ok;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${c.name}: score ${report.score} (expected ${c.expectedScore}), ghosts ${report.ghosts.length} (expected ${c.expectedGhosts}), verify ${report.verify.ok ? 'ok' : 'FAILED'}`);
    if (ok) passed++;
    await logToFutureAgi({ name: c.name, ok, score: report.score, ghosts: report.ghosts.length });
  } catch (err) {
    console.log(`FAIL ${c.name}: ${err.message}`);
  }
}
console.log(`\nEval summary: ${passed}/${cases.length} cases passed`);
process.exit(passed === cases.length ? 0 : 1);
