#!/usr/bin/env node
/**
 * Cleanup-job CLI (Future AGI Hacks layer).
 *   node scripts/job.mjs run <github-url|local-path> [--dir checkpoints] [--stop-after plan]
 *   node scripts/job.mjs resume <jobId> [--dir checkpoints]
 * Dry-run by default; PRs require --confirm-pr plus GITHUB_TOKEN in env.
 */
import { runJob, resumeJob, JobStoppedError } from '../packages/engine/dist/index.js';

const [cmd, arg, ...rest] = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = rest.indexOf(name);
  return i >= 0 ? rest[i + 1] : fallback;
};
const checkpointDir = opt('--dir', '.job-checkpoints');
const common = {
  checkpointDir,
  confirmPr: rest.includes('--confirm-pr'),
  token: process.env.GITHUB_TOKEN,
  stopAfterStep: opt('--stop-after', undefined),
};

try {
  const report = cmd === 'run'
    ? await runJob({ input: arg, ...common })
    : cmd === 'resume'
      ? await resumeJob(arg, common)
      : (() => { throw new Error('Usage: job.mjs run <input> | resume <jobId>'); })();
  console.log(JSON.stringify({
    score: report.score, ghosts: report.ghosts.length, counts: report.counts,
    verifyOk: report.verify.ok, dryRun: report.dryRun, pr: report.pr,
  }, null, 2));
} catch (err) {
  if (err instanceof JobStoppedError) {
    console.log(`${err.message}\nResume with: node scripts/job.mjs resume ${err.jobId} --dir ${checkpointDir}`);
    process.exit(0);
  }
  console.error(err.message);
  process.exit(1);
}
