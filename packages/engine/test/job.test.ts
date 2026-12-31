/**
 * job.test.ts — resumable cleanup job layer (Future AGI Hacks).
 * Kill-resume proof: stop after the plan checkpoint, resume, and the
 * final report must equal an uninterrupted run's report.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  runJob, resumeJob, loadCheckpoint, validateJobInput,
  JobInputError, JobStoppedError, JOB_STEPS,
} from '../src/job.js';
import { HAUNTED_ROOT, ensureHauntedGit } from './fixtures.js';

let dir: string;
beforeAll(() => {
  ensureHauntedGit();
  delete process.env['OPENROUTER_API_KEY']; // deterministic epitaphs
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-test-'));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('cleanup job', () => {
  it('dry-run on haunted fixture: score 36, 12 ghosts, checkpoint every step', async () => {
    const report = await runJob({ input: HAUNTED_ROOT, checkpointDir: dir, jobId: 'dry-run' });
    expect(report.score).toBe(36);
    expect(report.ghosts).toHaveLength(12);
    expect(report.dryRun).toBe(true);
    expect(report.pr.status).toBe('skipped');
    expect(report.verify.ok).toBe(true);
    const cp = loadCheckpoint(dir, 'dry-run');
    expect(cp.status).toBe('completed');
    for (const step of JOB_STEPS) expect(cp.completedSteps[step]).toBeTruthy();
  });

  it('kill-resume: stop after plan, resume, report equals uninterrupted', async () => {
    await expect(
      runJob({ input: HAUNTED_ROOT, checkpointDir: dir, jobId: 'killed', stopAfterStep: 'plan' }),
    ).rejects.toBeInstanceOf(JobStoppedError);
    const mid = loadCheckpoint(dir, 'killed');
    expect(mid.status).toBe('stopped');
    expect(Object.keys(mid.completedSteps).sort()).toEqual(['analyze', 'plan']);

    const resumed = await resumeJob('killed', { checkpointDir: dir });
    const uninterrupted = await runJob({ input: HAUNTED_ROOT, checkpointDir: dir, jobId: 'straight' });
    expect(resumed).toEqual(uninterrupted);
    expect(loadCheckpoint(dir, 'killed').status).toBe('completed');
    // Resuming a completed job returns the same report, no rework.
    expect(await resumeJob('killed', { checkpointDir: dir })).toEqual(resumed);
  });

  it('guardrails: refuses invalid input; token never reaches checkpoint', async () => {
    expect(() => validateJobInput('not a url or path!!')).toThrow(JobInputError);
    expect(() => validateJobInput('/definitely/not/here')).toThrow(JobInputError);
    expect(validateJobInput('https://github.com/owner/repo')).toEqual({
      kind: 'github', source: 'https://github.com/owner/repo', repo: 'owner/repo',
    });
    await runJob({
      input: HAUNTED_ROOT, checkpointDir: dir, jobId: 'token-check',
      confirmPr: true, token: 'SECRET-TOKEN-VALUE',
    });
    const raw = fs.readFileSync(path.join(dir, 'token-check.json'), 'utf8');
    expect(raw).not.toContain('SECRET-TOKEN-VALUE');
  });
});
