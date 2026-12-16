import { execFile } from 'node:child_process';
import path from 'node:path';
import { Router } from 'express';
import { sendError } from './errors.js';
import type { GitDiff, GitFile, GitStatus } from '@hermit/protocol';
import type { TranscriptSource } from '../agent/transcript.js';
import { projectRoot, resolveWithin } from './paths.js';
import { childProcessEnv } from '../process/host-env.js';

const MAX_DIFF = 1024 * 1024;

interface ExecResult {
  stdout: string;
  stderr: string;
  code: number;
}

function runGit(cwd: string, args: string[], timeout = 15_000): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', cwd, ...args],
      { maxBuffer: 4 * 1024 * 1024, timeout, encoding: 'utf8', env: childProcessEnv() },
      (error, stdout, stderr) => {
        let code = 0;
        if (error) {
          const rawCode = (error as { code?: unknown }).code;
          code = typeof rawCode === 'number' ? rawCode : 1;
        }
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '', code });
      },
    );
  });
}

function parseStatus(text: string): { status: GitStatus; branch?: string } {
  const files: GitFile[] = [];
  let branch: string | undefined;
  let upstream: string | undefined;
  let ahead: number | undefined;
  let behind: number | undefined;

  for (const line of text.split('\n')) {
    if (!line) continue;
    if (line.startsWith('## ')) {
      const header = line.slice(3);
      const upstreamMatch = /^([^.]+)\.\.\.([^\s[]+)(?:\s+\[([^\]]+)\])?/.exec(header);
      if (upstreamMatch) {
        branch = upstreamMatch[1];
        upstream = upstreamMatch[2];
        const flags = upstreamMatch[3] ?? '';
        const aheadMatch = /ahead (\d+)/.exec(flags);
        const behindMatch = /behind (\d+)/.exec(flags);
        if (aheadMatch) ahead = Number(aheadMatch[1]);
        if (behindMatch) behind = Number(behindMatch[1]);
      } else if (header.startsWith('No commits yet on ')) {
        branch = header.slice('No commits yet on '.length).trim();
      } else {
        branch = header.split('...')[0] || header;
      }
      continue;
    }
    const indexCode = line[0] ?? ' ';
    const worktreeCode = line[1] ?? ' ';
    const filePath = line.slice(3).trim();
    if (!filePath) continue;
    const staged = indexCode !== ' ' && indexCode !== '?';
    const status = (indexCode === '?' ? '?' : worktreeCode !== ' ' ? worktreeCode : indexCode).trim() || 'M';
    files.push({ path: filePath, status, staged });
  }

  return {
    status: {
      isRepo: true,
      ...(branch ? { branch } : {}),
      ...(upstream ? { upstream } : {}),
      ...(ahead !== undefined ? { ahead } : {}),
      ...(behind !== undefined ? { behind } : {}),
      files,
    },
    branch,
  };
}

function truncateDiff(diff: string): { diff: string; truncated: boolean } {
  if (diff.length <= MAX_DIFF) return { diff, truncated: false };
  return { diff: diff.slice(0, MAX_DIFF) + '\n…', truncated: true };
}

export function gitRouter(transcript: TranscriptSource): Router {
  const router = Router();
  const knownProjects = () => transcript.knownProjectPaths();

  router.get('/git/status', async (req, res) => {
    const cwd = projectRoot(req.query.cwd, knownProjects);
    if (!cwd) return sendError(res, 400, 'project_required', '请选择一个已添加的项目');

    const result = await runGit(cwd, ['status', '--porcelain=v1', '-b']);
    if (result.code !== 0) {
      // git's stderr is diagnostic, not the headline: the UI shows the code's
      // translated sentence and keeps the stderr as the tooltip.
      const stderr = result.stderr.trim();
      const status: GitStatus = {
        isRepo: false,
        files: [],
        error: stderr || '不是 git 仓库',
        code: 'not_git_repo',
        ...(stderr ? { detail: stderr } : {}),
      };
      return res.json(status);
    }
    res.json(parseStatus(result.stdout).status);
  });

  router.get('/git/diff', async (req, res) => {
    const cwd = projectRoot(req.query.cwd, knownProjects);
    if (!cwd) return sendError(res, 400, 'project_required', '请选择一个已添加的项目');
    const raw = typeof req.query.path === 'string' ? req.query.path : null;
    let relative: string | null = null;
    if (raw) {
      const target = resolveWithin(cwd, raw);
      if (!target) return sendError(res, 403, 'file_outside_project', '路径超出项目范围');
      relative = path.relative(cwd, target);
    }

    const args = ['diff', 'HEAD', '--no-color'];
    if (relative) args.push('--', relative);
    let result = await runGit(cwd, args);

    let diff = result.stdout;
    // No HEAD yet (fresh repo) — fall back to the worktree diff.
    if (result.code !== 0 && !diff) {
      const fallbackArgs = ['diff', '--no-color'];
      if (relative) fallbackArgs.push('--', relative);
      result = await runGit(cwd, fallbackArgs);
      diff = result.stdout;
    }

    if (!diff && relative) {
      const untracked = await runGit(cwd, ['diff', '--no-color', '--no-index', '--', '/dev/null', relative]);
      if (untracked.stdout) diff = untracked.stdout;
    }

    if (!diff && result.code !== 0 && result.stderr) {
      const payload: GitDiff = {
        path: relative,
        diff: '',
        truncated: false,
        error: result.stderr.trim(),
      };
      return res.json(payload);
    }

    const capped = truncateDiff(diff);
    const payload: GitDiff = { path: relative, ...capped };
    res.json(payload);
  });

  return router;
}
