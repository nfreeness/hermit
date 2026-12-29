/**
 * Whether a pid names a live process (`EPERM` still means alive). The single
 * platform implementation is shared with the rest of the repo.
 */
export { isAlive as processAlive } from '@hermit/platform';
