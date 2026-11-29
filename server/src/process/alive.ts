/**
 * Whether a pid names a live process.
 *
 * `EPERM` means the process exists but belongs to another user, so the answer is
 * still yes; every other failure (ESRCH) means it is gone.
 */
export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}
