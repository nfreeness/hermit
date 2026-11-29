/**
 * Project ids are the URL form of a project directory: base64url of the path.
 *
 * They live in their own module because three layers need them and must not
 * depend on each other for it: the parser stamps every summary with its
 * project id, the read model builds project lists, and the HTTP/cost layers
 * resolve ids back to paths.
 */

export function projectIdFor(projectPath: string): string {
  return Buffer.from(projectPath).toString('base64url');
}

export function projectPathFromId(id: string): string | null {
  try {
    const decoded = Buffer.from(id, 'base64url').toString('utf8');
    return decoded.startsWith('/') ? decoded : null;
  } catch {
    return null;
  }
}
