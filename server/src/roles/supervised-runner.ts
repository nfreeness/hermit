/**
 * Supervised Runner startup (P2c F2b).
 *
 * B1 only fixes the entry contract and startup order in `runner-main.ts`; the
 * execution-domain migration and IPC server land in B2. Until then the default
 * path rejects explicitly instead of pretending to run.
 */
export async function runSupervisedRunner(): Promise<void> {
  throw Object.assign(new Error('Runner 执行域尚未实现（P2c B2）'), { code: 'runner_not_implemented' });
}
