/**
 * Redaction for everything the logger writes.
 *
 * A log line is a copy of data that already exists elsewhere: an Authorization
 * header, an attachment URL whose query string is a capability, an environment
 * assignment a chatty child echoed. None of those may end up on disk, so the
 * check runs before serialization — a value is redacted whether it arrives as
 * a field name or as text inside a larger string.
 */

/** Keys whose value is never logged, compared with punctuation removed. */
const SECRET_KEYS = new Set([
  'authorization',
  'proxyauthorization',
  'cookie',
  'setcookie',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'bearertoken',
  'apikey',
  'secret',
  'clientsecret',
  'password',
  'passwd',
  'signature',
  'sig',
  'privatekey',
  'credential',
  'credentials',
  'sessiontoken',
]);

const REDACTED = '[redacted]';

const MAX_DEPTH = 6;
const MAX_ARRAY = 100;
const MAX_STRING = 4000;

/**
 * Query parameters that grant access: an attachment signature, a token in a
 * pasted URL. Redact the value but keep the parameter name, so the line still
 * shows what kind of URL it was.
 */
const QUERY_SECRET = /([?&](?:sig|signature|token|access_token|api_key|key|secret|password)=)[^&#\s"']+/gi;
/** The userinfo part of a URL (the text before the host's `@`) is a credential. */
const URL_USERINFO = /(\b[a-z][a-z0-9+.-]*:\/\/)[^/@\s"'<>]+@/gi;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/-]{8,}/gi;
const API_KEY = /\bsk-[A-Za-z0-9_-]{8,}/g;
const ENV_ASSIGN =
  /\b([A-Z0-9_]*(?:API_?KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET_?KEY|PASSWORD|PASSWD|SECRET)[A-Z0-9_]*=)\S+/gi;
/** Serialized JSON or header-like text, e.g. `"token":"abc"` or `token=abc`. */
const KEY_VALUE =
  /((?:"?(?:authorization|token|access[_-]?token|refresh[_-]?token|api[_-]?key|secret|password|signature|sig|private[_-]?key)"?\s*[:=]\s*"?))([^"&,}\s]+)/gi;

function isSecretKey(key: string): boolean {
  return SECRET_KEYS.has(key.toLowerCase().replace(/[^a-z0-9]/g, ''));
}

/** Redact credentials inside free text (a stderr tail, a URL, a message). */
export function redactText(text: string): string {
  return text
    .replace(API_KEY, 'sk-[redacted]')
    .replace(BEARER, 'Bearer [redacted]')
    .replace(URL_USERINFO, '$1[redacted]@')
    .replace(QUERY_SECRET, '$1[redacted]')
    .replace(ENV_ASSIGN, '$1[redacted]')
    .replace(KEY_VALUE, '$1[redacted]');
}

function redactString(value: string): string {
  const clipped = value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  return redactText(clipped);
}

/**
 * Deep-copy a value with secrets removed. Cycles, deep nesting and huge arrays
 * are bounded: a diagnostic write must never turn into a memory problem or a
 * serialization error.
 */
export function redact(value: unknown, key?: string, depth = 0, seen = new WeakSet<object>()): unknown {
  if (key !== undefined && isSecretKey(key)) return REDACTED;
  if (value === null || value === undefined) return value;
  const type = typeof value;
  if (type === 'string') return redactString(value as string);
  if (type === 'number' || type === 'boolean') return value;
  if (type === 'bigint') return String(value);
  if (type === 'function' || type === 'symbol') return undefined;
  if (depth >= MAX_DEPTH) return '[deep]';
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
    };
  }
  if (Array.isArray(value)) {
    const list = value.slice(0, MAX_ARRAY).map((item) => redact(item, undefined, depth + 1, seen));
    if (value.length > MAX_ARRAY) list.push(`[${value.length - MAX_ARRAY} more]`);
    return list;
  }
  if (type === 'object') {
    const object = value as Record<string, unknown>;
    if (seen.has(object)) return '[circular]';
    seen.add(object);
    const result: Record<string, unknown> = {};
    for (const [entryKey, entryValue] of Object.entries(object)) {
      if (entryValue === undefined) continue;
      const next = redact(entryValue, entryKey, depth + 1, seen);
      if (next !== undefined) result[entryKey] = next;
    }
    seen.delete(object);
    return result;
  }
  return String(value);
}

/** Redact a bindings/data object, dropping anything that cannot be serialized. */
export function redactRecord(record: Record<string, unknown>): Record<string, unknown> {
  const redacted = redact(record, undefined, 0);
  return redacted && typeof redacted === 'object' && !Array.isArray(redacted)
    ? (redacted as Record<string, unknown>)
    : {};
}
