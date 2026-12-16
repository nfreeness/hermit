import type { ClientMsg, PermissionMode, TermClientMsg } from '@hermit/protocol';
import { isEffortLevel } from '@hermit/protocol';

/**
 * Runtime validation for frames arriving on a WebSocket.
 *
 * The protocol is TypeScript, which stops the compiler but not a socket: an
 * authenticated page is still a source of arbitrary JSON, and a missing field
 * reaches the run manager as `undefined`. TypeScript trusts a typed
 * same-process boundary; a wire boundary is exactly where that trust stops.
 *
 * Validation covers the fields the handlers read, not every optional field
 * ever emitted: unknown extras are ignored by the handlers, and rejecting them
 * would make a newer client's harmless addition fail against an older server.
 */
type Obj = Record<string, unknown>;

/** Ids reach logs, files and map keys; they are short by construction. */
const ID_MAX = 512;
const PATH_MAX = 4096;
const TEXT_MAX = 10 * 1024 * 1024;
const IMAGES_MAX = 64;
const IMAGE_URL_MAX = 1024;
const ANSWERS_MAX = 64;

const PERMISSION_MODES: readonly PermissionMode[] = [
  'default',
  'acceptEdits',
  'plan',
  'bypassPermissions',
  'dontAsk',
  'auto',
];

function isObj(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStr(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

/**
 * Payload text and paths: type and size are the wire's business, emptiness is
 * the handler's. A message of images only carries `text: ''`, and an empty cwd
 * means "the home directory" — dropping those frames here would look like a
 * hung send.
 */
function isText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max;
}

function isOptStr(value: unknown, max: number): boolean {
  // An absent optional field and an explicitly empty one both mean "not set";
  // an approval note, a title, or a model choice can legitimately be blank.
  return value === undefined || isText(value, max);
}

function isNullableStr(value: unknown, max: number): value is string | null {
  return value === null || isStr(value, max);
}

function isBool(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function isOptBool(value: unknown): boolean {
  return value === undefined || isBool(value);
}

function isNum(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isOptNum(value: unknown): boolean {
  return value === undefined || isNum(value);
}

function isId(value: unknown): value is string {
  return isStr(value, ID_MAX);
}

function isOptId(value: unknown): boolean {
  return value === undefined || isId(value);
}

function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === 'string' && (PERMISSION_MODES as readonly string[]).includes(value);
}

function isEffort(value: unknown): value is string | null {
  return value === null || isEffortLevel(value);
}

function isImages(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= IMAGES_MAX && value.every((entry) => isStr(entry, IMAGE_URL_MAX));
}

function isOptImages(value: unknown): boolean {
  return value === undefined || isImages(value);
}

function isAnswers(value: unknown, nullable: boolean): boolean {
  if (value === null) return nullable;
  if (!isObj(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > ANSWERS_MAX) return false;
  return entries.every(
    ([key, answer]) => isText(key, TEXT_MAX) && typeof answer === 'string' && answer.length <= TEXT_MAX,
  );
}

function isAnnotations(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isObj(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > ANSWERS_MAX) return false;
  return entries.every(([key, annotation]) => {
    if (!isText(key, TEXT_MAX) || !isObj(annotation)) return false;
    return (
      (annotation.preview === undefined ||
        (typeof annotation.preview === 'string' && annotation.preview.length <= TEXT_MAX)) &&
      (annotation.notes === undefined || (typeof annotation.notes === 'string' && annotation.notes.length <= TEXT_MAX))
    );
  });
}

function isSessionRef(value: unknown): value is string | null {
  return isNullableStr(value, ID_MAX);
}

function isClientMessageBody(message: Obj): boolean {
  switch (message.type) {
    case 'run':
      return (
        isId(message.runId) &&
        isSessionRef(message.sessionId) &&
        isText(message.cwd, PATH_MAX) &&
        isText(message.text, TEXT_MAX) &&
        isOptStr(message.uuid, ID_MAX) &&
        isPermissionMode(message.permissionMode) &&
        (message.planBaseMode === undefined ||
          message.planBaseMode === null ||
          isPermissionMode(message.planBaseMode)) &&
        isOptImages(message.images) &&
        isOptStr(message.model, ID_MAX) &&
        (message.effort === undefined || isEffort(message.effort)) &&
        isOptStr(message.systemPromptId, ID_MAX) &&
        isOptStr(message.resumeSessionAt, ID_MAX) &&
        isOptStr(message.editFrom, ID_MAX) &&
        isOptStr(message.editFromAt, ID_MAX)
      );
    case 'side_question':
      return (
        isId(message.requestId) &&
        isId(message.sessionId) &&
        isText(message.cwd, PATH_MAX) &&
        isText(message.text, TEXT_MAX)
      );
    case 'permission_answer':
      return (
        isId(message.requestId) &&
        isBool(message.allow) &&
        isOptBool(message.remember) &&
        isOptStr(message.message, TEXT_MAX)
      );
    case 'question_answer':
      return isId(message.requestId) && isAnswers(message.answers, true) && isAnnotations(message.annotations);
    case 'question_reject':
      return (
        isId(message.requestId) &&
        (message.kind === undefined || message.kind === 'chat') &&
        (message.answers === undefined || isAnswers(message.answers, true)) &&
        isAnnotations(message.annotations)
      );
    case 'approval_answer':
      return (
        isId(message.approvalId) &&
        isBool(message.approved) &&
        isOptStr(message.message, TEXT_MAX) &&
        isOptStr(message.optionId, ID_MAX)
      );
    case 'set_permission_mode':
      return isId(message.runId) && isPermissionMode(message.permissionMode);
    case 'set_session_mode':
      return isId(message.sessionId) && isPermissionMode(message.permissionMode);
    case 'exit_plan':
      return (
        (message.sessionId === undefined || isId(message.sessionId)) &&
        (message.runId === undefined || isId(message.runId)) &&
        (message.sessionId !== undefined || message.runId !== undefined)
      );
    case 'set_model':
      return isId(message.runId) && isStr(message.model, ID_MAX);
    case 'set_effort':
      return isId(message.runId) && message.effort !== undefined && isEffort(message.effort);
    case 'refresh_capabilities':
      return isOptId(message.runId) && isText(message.cwd, PATH_MAX);
    case 'abort':
      return isId(message.runId) && isOptBool(message.hard);
    case 'stop_task':
      return isId(message.runId) && isId(message.taskId);
    case 'interject':
      return (
        isId(message.clientId) &&
        isSessionRef(message.sessionId) &&
        isOptId(message.runId) &&
        isText(message.cwd, PATH_MAX) &&
        isText(message.text, TEXT_MAX) &&
        isOptImages(message.images) &&
        isPermissionMode(message.permissionMode) &&
        (message.planBaseMode === undefined ||
          message.planBaseMode === null ||
          isPermissionMode(message.planBaseMode)) &&
        isOptStr(message.model, ID_MAX) &&
        (message.effort === undefined || isEffort(message.effort)) &&
        isOptStr(message.systemPromptId, ID_MAX) &&
        (message.mode === 'now' || message.mode === 'queue')
      );
    case 'queue_edit':
      return (
        isSessionRef(message.sessionId) &&
        isOptId(message.runId) &&
        isId(message.itemId) &&
        isText(message.text, TEXT_MAX)
      );
    case 'queue_remove':
      return isSessionRef(message.sessionId) && isOptId(message.runId) && isId(message.itemId);
    case 'queue_send_now':
      return (
        isSessionRef(message.sessionId) &&
        isOptId(message.runId) &&
        (message.itemId === undefined || isId(message.itemId))
      );
    case 'queue_resume':
    case 'queue_clear':
      return isSessionRef(message.sessionId) && isOptId(message.runId);
    case 'client_state':
      return (
        isBool(message.visible) &&
        isOptBool(message.viewingOnly) &&
        (message.sessionId === undefined || isSessionRef(message.sessionId))
      );
    case 'ping':
    case 'pong':
      return isOptNum(message.t);
    default:
      return false;
  }
}

function isTerminalMessageBody(message: Obj): boolean {
  switch (message.type) {
    case 'terminal_create':
      return (
        isId(message.terminalId) &&
        isText(message.cwd, PATH_MAX) &&
        isNum(message.cols) &&
        isNum(message.rows) &&
        isOptStr(message.title, ID_MAX)
      );
    case 'terminal_attach':
    case 'terminal_detach':
    case 'terminal_terminate':
      return isId(message.terminalId);
    case 'terminal_input':
      return isId(message.terminalId) && isStr(message.data, TEXT_MAX);
    case 'terminal_resize':
    case 'terminal_restart':
      return isId(message.terminalId) && isNum(message.cols) && isNum(message.rows);
    case 'terminal_list':
      return true;
    case 'client_state':
      return isBool(message.visible);
    case 'ping':
    case 'pong':
      return isOptNum(message.t);
    default:
      return false;
  }
}

function parse(raw: string, accepts: (message: Obj) => boolean): Obj | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObj(value) || typeof value.type !== 'string') return null;
  return accepts(value) ? value : null;
}

export function parseClientMessage(raw: string): ClientMsg | null {
  return parse(raw, isClientMessageBody) as ClientMsg | null;
}

export function parseTermClientMessage(raw: string): TermClientMsg | null {
  return parse(raw, isTerminalMessageBody) as TermClientMsg | null;
}
