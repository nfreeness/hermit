/**
 * Supervised Runner role entry (F2b).
 *
 * Requires `--role=runner`, `HERMIT_SUPERVISED=1`, `HERMIT_RUNNER_PROCESS` on
 * and a positive safe integer `HERMIT_RUNNER_GENERATION` (never falls back to
 * 1). The frozen startup order is:
 *   1. write `runner/<gen>/owner.json` (non-authoritative self check);
 *   2. bind `run/runner-<gen>-<hash>.sock` via `listenWithIpcFallback`; a bind
 *      failure logs `runner_start_failed` (reason `runner_socket_failed`) and
 *      exits with `RUNNER_EXIT_SOCKET_FAILED` (71) without handshaking;
 *   3. connect to the Supervisor IPC socket and send hello with the actually
 *      bound `socketPath` (no second ready frame after hello);
 *   4. the Supervisor registers the runner as `trial`, then marks it `active`.
 */
import net from 'node:net';
import path from 'node:path';
import { parseEntryArgs } from '../entry-plan.js';
import { parseBooleanFlag, runnerProcessOn, RUNNER_PROCESS_ENV } from '../feature-flags.js';
import { setProcessLogRole } from '../logging/role.js';
import { parseRunnerGeneration, RUNNER_GENERATION_ENV } from '../runner/generation.js';
import { ROLE_KEY_ENV } from '../supervisor/role-keys.js';
import { RUNNER_EXIT_SOCKET_FAILED } from '../supervisor/runner-spawn.js';

function defaultStateDir(env: NodeJS.ProcessEnv): string {
  if (env.HERMIT_STATE_DIR) return env.HERMIT_STATE_DIR;
  return path.join(process.env.HOME ?? '', '.hermit-ai');
}

const args = parseEntryArgs(process.argv.slice(2));

if (args.role !== 'runner') {
  console.error(`[hermit] unknown_role: runner-main 需要 --role=runner（收到 ${args.role ?? '(无)'}）`);
  process.exit(1);
} else if (process.env.HERMIT_SUPERVISED !== '1') {
  console.error('[hermit] role_requires_supervised: 角色 runner 需要 HERMIT_SUPERVISED=1');
  process.exit(1);
} else if (!runnerProcessOn(process.env)) {
  const invalid = parseBooleanFlag(process.env[RUNNER_PROCESS_ENV]).invalidValue;
  console.error(
    `[hermit] runner_role_not_enabled: 角色 runner 需要 HERMIT_RUNNER_PROCESS=1${invalid !== undefined ? `（收到非法值）` : ''}`,
  );
  process.exit(1);
} else {
  const generation = parseRunnerGeneration(process.env[RUNNER_GENERATION_ENV]);
  if (generation === null) {
    console.error('[hermit] runner_generation_required: 角色 runner 需要正整数 HERMIT_RUNNER_GENERATION');
    process.exit(1);
  } else {
    setProcessLogRole('runner');
    await runRunner(generation);
  }
}

async function runRunner(generation: number): Promise<void> {
  const env = process.env;
  const stateDir = defaultStateDir(env);
  const supervisorBootId = env.HERMIT_SUPERVISOR_BOOT_ID ?? '';
  const buildKey = env[ROLE_KEY_ENV.runnerBuildKey] ?? '';
  const { createLogger, flushLogs, BOOT_ID } = await import('../logging/index.js');
  const log = createLogger({}, 'server');
  const { writeJsonAtomicAsync } = await import('../config.js');
  const { runnerGenerationDir } = await import('../runner/paths.js');
  const { listenWithIpcFallback } = await import('../ipc/paths.js');
  const { processIdentityOf } = await import('../process/tree.js');
  const generationDir = runnerGenerationDir(generation, stateDir);
  const processStart = processIdentityOf(process.pid)?.startToken;

  try {
    // 1. owner.json is a non-authoritative self check; the Supervisor's
    //    supervisor.json.runners[] is the registration source of truth.
    await writeJsonAtomicAsync(path.join(generationDir, 'owner.json'), {
      version: 1,
      generation,
      pid: process.pid,
      ...(processStart ? { processStart } : {}),
      startedAt: new Date().toISOString(),
      buildKey,
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? 'owner_write_failed';
    log.error('runner_start_failed', { reason: 'runner_handshake_failed', code, result: 'failed' });
    await flushLogs();
    console.error(`[hermit] runner_start_failed: ${code}: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  // 2. Bind the runner socket before the handshake: hello reports the actual
  //    bound path, so a bind failure can only be reported via the log file and
  //    the stable exit code (never a second ready frame).
  const server = net.createServer();
  let bound: Awaited<ReturnType<typeof listenWithIpcFallback>>;
  try {
    bound = await listenWithIpcFallback(server, { kind: 'runner', bootId: supervisorBootId, generation }, { stateDir });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? 'runner_socket_failed';
    log.error('runner_start_failed', { reason: 'runner_socket_failed', code, result: 'failed' });
    await flushLogs();
    console.error(`[hermit] runner_start_failed: runner_socket_failed (${code})`);
    process.exit(RUNNER_EXIT_SOCKET_FAILED);
  }

  let client: Awaited<ReturnType<typeof import('../ipc/client.js')['IpcClient']['connect']>> | null = null;
  let exitCode = 0;
  try {
    const { IpcClient } = await import('../ipc/client.js');
    try {
      // 3. Handshake with the Supervisor; hello carries the actual bound
      //    socket path (recorded form, resolved against STATE_DIR or absolute
      //    fallback/pipe). No extra ready frame is sent after hello_ok.
      client = await IpcClient.connect({
        stateDir,
        supervisorBootId,
        role: 'runner',
        bootId: BOOT_ID,
        pid: process.pid,
        socketPath: env.HERMIT_IPC_SOCKET ?? '',
        ...(processStart ? { processStart } : {}),
        ...(buildKey ? { buildKey } : {}),
        generation,
        capabilities: [],
        runnerSocketPath: bound.recorded,
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code ?? 'ipc_handshake_rejected';
      const reason = (error as { reason?: string } | undefined)?.reason;
      log.error('runner_start_failed', {
        reason: 'runner_handshake_failed',
        code,
        ...(reason ? { handshakeReason: reason } : {}),
        result: 'failed',
      });
      console.error(
        `[hermit] runner_start_failed: ${code}${reason ? ` (${reason})` : ''}: ${error instanceof Error ? error.message : String(error)}`,
      );
      exitCode = 1;
      return;
    }

    // 4/5. Trial registration and activation are Supervisor-driven; B1's
    //      execution skeleton rejects explicitly until B2 fills it in.
    const { runSupervisedRunner } = await import('./supervised-runner.js');
    await runSupervisedRunner();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? 'runner_start_failed';
    console.error(`[hermit] ${code}: ${error instanceof Error ? error.message : String(error)}`);
    exitCode = 1;
  } finally {
    client?.destroy();
    try {
      server.close();
    } catch {
      /* ignore */
    }
    if (bound.level !== 'pipe') {
      try {
        const { unlink } = await import('node:fs/promises');
        await unlink(bound.actual);
      } catch {
        /* socket already gone */
      }
    }
    await flushLogs();
  }
  if (exitCode !== 0) process.exit(exitCode);
}
