/**
 * Whether a command line belongs to a Hermit server process. The single
 * implementation lives in `@hermit/platform`; desktop and build scripts share
 * it through the same package.
 */
export { isHermitServerCommand } from '@hermit/platform';
