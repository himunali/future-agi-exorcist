/**
 * job.ts — Resumable "cleanup job" agent layer (Future AGI Hacks).
 *
 * A job runs analyze -> plan -> patch -> verify -> report over a GitHub
 * repo URL or a local path, reusing the existing engine functions.
 * After every step a checkpoint JSON is persisted (atomically) to a
 * caller-provided directory, so a job that is stopped/killed mid-run
 * can be resumed with resumeJob(jobId) and continues from the first
 * unfinished step without redoing completed steps. Re-running a step
 * is idempotent: every step is a pure function of the checkpointed
 * outputs of the steps before it.
 *
 * Guardrails: dry-run is the default. The job only opens a PR when
 * the caller explicitly confirms (confirmPr) AND supplies a token at
 * runtime. Tokens are never written to checkpoints, logs, or reports.
 * Inputs that are neither a valid GitHub URL nor an existing local
 * directory are refused before any work starts.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Ghost, Report } from './types.js';
import { analyze } from './analyze.js';
import { buildPatch, type PatchResult } from './patch.js';
import { openPr, type PrOutcome } from './pr.js';
import { parseGithubRepoUrl, analyzeGithubRepoWithPatch } from './github.js';

export const JOB_STEPS = ['analyze', 'plan', 'patch', 'verify', 'report'] as const;
export type JobStep = (typeof JOB_STEPS)[number];
export type JobStatus = 'running' | 'stopped' | 'completed' | 'failed';

export interface JobInput {
  kind: 'github' | 'local';
  /** GitHub URL or absolute local path, as supplied (local paths resolved). */
  source: string;
  /** "owner/name" for GitHub inputs. */
  repo?: string;
}

export interface PlanOutput {
  safeGhostIds: string[];
  manualGhostIds: string[];
  actions: string[];
}

export interface PatchOutput {
  diff: string;
  fileDeletions: string[];
  fileEdits: Record<string, string>;
}

export interface VerifyOutput {
  ok: boolean;
  checks: { name: string; ok: boolean; detail: string }[];
}

/** Final report. Volatile fields (job id, timestamps) are excluded so a
 *  resumed run's report equals an uninterrupted run's report. */
export interface JobReport {
  input: JobInput;
  score: number;
  filesAnalyzed: number;
  loc: number;
  counts: Report['counts'];
  ghosts: Ghost[];
  plan: PlanOutput;
  patch: PatchOutput;
  verify: VerifyOutput;
  pr: PrOutcome;
  dryRun: boolean;
}

export interface JobCheckpoint {
  jobId: string;
  input: JobInput;
  status: JobStatus;
  createdAt: string;
  updatedAt: string;
  /** Step name -> ISO timestamp when the step completed. */
  completedSteps: Partial<Record<JobStep, string>>;
  outputs: {
    analyze?: Report;
    plan?: PlanOutput;
    patch?: PatchOutput;
    verify?: VerifyOutput;
    report?: JobReport;
  };
  error?: string;
}

export interface RunJobOptions {
  /** GitHub repo URL or existing local directory path. */
  input: string;
  /** Directory checkpoints are written to (created if missing). */
  checkpointDir: string;
  jobId?: string;
  /** Explicit confirmation to open a PR. Default false = dry-run. */
  confirmPr?: boolean;
  /** Runtime-only GitHub token. Never persisted. */
  token?: string;
  /** Test/demo hook: stop cleanly after this step's checkpoint. */
  stopAfterStep?: JobStep;
}

export interface ResumeJobOptions {
  checkpointDir: string;
  confirmPr?: boolean;
  token?: string;
  stopAfterStep?: JobStep;
}

export class JobInputError extends Error {}
export class JobStoppedError extends Error {
  constructor(public readonly jobId: string, public readonly afterStep: JobStep) {
    super(`Job ${jobId} stopped after step "${afterStep}" (checkpoint saved; resume to continue).`);
  }
}

// ---------------------------------------------------------------------------
// Input validation (guardrail)
// ---------------------------------------------------------------------------

export function validateJobInput(input: string): JobInput {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new JobInputError('Job input must be a GitHub repo URL or an existing local path.');
  }
  const parsed = parseGithubRepoUrl(input.trim());
  if (!('error' in parsed)) {
    return { kind: 'github', source: input.trim(), repo: `${parsed.owner}/${parsed.repo}` };
  }
  const resolved = path.resolve(input.trim());
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new JobInputError(
      `Refusing input "${input}": not a valid GitHub URL and not an existing local path.`,
    );
  }
  if (!stat.isDirectory()) {
    throw new JobInputError(`Refusing input "${input}": local path exists but is not a directory.`);
  }
  return { kind: 'local', source: resolved };
}

// ---------------------------------------------------------------------------
// Checkpoint persistence
// ---------------------------------------------------------------------------

function checkpointPath(dir: string, jobId: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(jobId)) throw new JobInputError(`Invalid job id "${jobId}".`);
  return path.join(dir, `${jobId}.json`);
}

function saveCheckpoint(dir: string, cp: JobCheckpoint): void {
  fs.mkdirSync(dir, { recursive: true });
  cp.updatedAt = new Date().toISOString();
  const file = checkpointPath(dir, cp.jobId);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(cp, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file); // atomic on the same filesystem
}

export function loadCheckpoint(dir: string, jobId: string): JobCheckpoint {
  const file = checkpointPath(dir, jobId);
  if (!fs.existsSync(file)) throw new JobInputError(`No checkpoint for job "${jobId}" in ${dir}.`);
  return JSON.parse(fs.readFileSync(file, 'utf8')) as JobCheckpoint;
}

// ---------------------------------------------------------------------------
// Steps (each a pure function of prior checkpointed outputs)
// ---------------------------------------------------------------------------

async function stepAnalyze(input: JobInput): Promise<Report> {
  if (input.kind === 'local') return analyze({ repoRoot: input.source });
  const { report } = await analyzeGithubRepoWithPatch(input.source);
  return report;
}

function stepPlan(report: Report): PlanOutput {
  const safe = report.ghosts.filter(g => g.safeToRemove);
  const manual = report.ghosts.filter(g => !g.safeToRemove);
  return {
    safeGhostIds: safe.map(g => g.id),
    manualGhostIds: manual.map(g => g.id),
    actions: safe.map(g => `remove ${g.type} ${g.symbol ?? g.file} (${g.file})`),
  };
}

function stepPatch(input: JobInput, report: Report): PatchOutput {
  if (input.kind === 'github') {
    // Patch was built while the extracted temp dir still existed.
    return { diff: report.patchDiff ?? '', fileDeletions: [], fileEdits: {} };
  }
  const patch: PatchResult = buildPatch(report, input.source);
  return {
    diff: patch.diff,
    fileDeletions: patch.fileDeletions,
    fileEdits: Object.fromEntries(patch.fileEdits),
  };
}

function stepVerify(report: Report, plan: PlanOutput, patch: PatchOutput): VerifyOutput {
  const checks: VerifyOutput['checks'] = [];
  const counted = Object.values(report.counts).reduce((a, b) => a + b, 0);
  checks.push({
    name: 'counts-match-ghosts',
    ok: counted === report.ghosts.length,
    detail: `counts sum ${counted}, ghosts ${report.ghosts.length}`,
  });
  checks.push({
    name: 'score-in-range',
    ok: report.score >= 0 && report.score <= 100,
    detail: `score ${report.score}`,
  });
  checks.push({
    name: 'plan-covers-all-ghosts',
    ok: plan.safeGhostIds.length + plan.manualGhostIds.length === report.ghosts.length,
    detail: `safe ${plan.safeGhostIds.length}, manual ${plan.manualGhostIds.length}`,
  });
  checks.push({
    name: 'patch-consistent-with-plan',
    ok: plan.safeGhostIds.length === 0 ? patch.diff.trim() === '' : patch.diff.trim() !== '',
    detail: plan.safeGhostIds.length === 0 ? 'no safe ghosts, empty patch' : 'safe ghosts have a patch',
  });
  return { ok: checks.every(c => c.ok), checks };
}

async function stepReport(
  cp: JobCheckpoint,
  opts: { confirmPr?: boolean; token?: string },
): Promise<JobReport> {
  const report = cp.outputs.analyze!;
  const plan = cp.outputs.plan!;
  const patch = cp.outputs.patch!;
  const verify = cp.outputs.verify!;
  const dryRun = !(opts.confirmPr && opts.token);
  let pr: PrOutcome;
  if (dryRun) {
    pr = {
      status: 'skipped',
      reason: opts.confirmPr
        ? 'PR confirmed but no runtime token supplied; staying dry-run.'
        : 'Dry-run (default): PR not opened. Confirm explicitly with a runtime token to open one.',
    };
  } else if (cp.input.kind !== 'github' || !cp.input.repo) {
    pr = { status: 'skipped', reason: 'PRs can only be opened for GitHub URL inputs.' };
  } else {
    pr = await openPr({
      repo: cp.input.repo,
      patch: {
        diff: patch.diff,
        fileDeletions: patch.fileDeletions,
        fileEdits: new Map(Object.entries(patch.fileEdits)),
      },
      token: opts.token,
    });
  }
  return {
    input: cp.input,
    score: report.score,
    filesAnalyzed: report.filesAnalyzed,
    loc: report.loc,
    counts: report.counts,
    ghosts: report.ghosts,
    plan,
    patch,
    verify,
    pr,
    dryRun,
  };
}

// ---------------------------------------------------------------------------
// Runner / resume
// ---------------------------------------------------------------------------

async function execute(
  cp: JobCheckpoint,
  dir: string,
  opts: { confirmPr?: boolean; token?: string; stopAfterStep?: JobStep },
): Promise<JobReport> {
  cp.status = 'running';
  delete cp.error;
  try {
    for (const step of JOB_STEPS) {
      if (cp.completedSteps[step]) continue; // resume: never redo a finished step
      switch (step) {
        case 'analyze': cp.outputs.analyze = await stepAnalyze(cp.input); break;
        case 'plan': cp.outputs.plan = stepPlan(cp.outputs.analyze!); break;
        case 'patch': cp.outputs.patch = stepPatch(cp.input, cp.outputs.analyze!); break;
        case 'verify':
          cp.outputs.verify = stepVerify(cp.outputs.analyze!, cp.outputs.plan!, cp.outputs.patch!);
          break;
        case 'report': cp.outputs.report = await stepReport(cp, opts); break;
      }
      cp.completedSteps[step] = new Date().toISOString();
      if (step === 'report') cp.status = 'completed';
      saveCheckpoint(dir, cp); // checkpoint after every step
      if (opts.stopAfterStep === step && cp.status !== 'completed') {
        cp.status = 'stopped';
        saveCheckpoint(dir, cp);
        throw new JobStoppedError(cp.jobId, step);
      }
    }
  } catch (err) {
    if (err instanceof JobStoppedError) throw err;
    cp.status = 'failed';
    cp.error = err instanceof Error ? err.message : String(err);
    saveCheckpoint(dir, cp);
    throw err;
  }
  return cp.outputs.report!;
}

/** Start a new cleanup job. Dry-run unless confirmPr + runtime token. */
export async function runJob(options: RunJobOptions): Promise<JobReport> {
  const input = validateJobInput(options.input);
  const now = new Date().toISOString();
  const cp: JobCheckpoint = {
    jobId: options.jobId ?? randomUUID(),
    input,
    status: 'running',
    createdAt: now,
    updatedAt: now,
    completedSteps: {},
    outputs: {},
  };
  saveCheckpoint(options.checkpointDir, cp);
  return execute(cp, options.checkpointDir, options);
}

/** Resume a stopped/killed job from its checkpoint. Completed steps are
 *  not redone; a step interrupted mid-flight is re-run idempotently. */
export async function resumeJob(jobId: string, options: ResumeJobOptions): Promise<JobReport> {
  const cp = loadCheckpoint(options.checkpointDir, jobId);
  if (cp.status === 'completed' && cp.outputs.report) return cp.outputs.report;
  // Re-validate the input still exists / is still a GitHub URL.
  validateJobInput(cp.input.source);
  return execute(cp, options.checkpointDir, options);
}
