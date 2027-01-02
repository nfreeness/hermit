import type {
  ClientCapabilitiesIssue,
  ClientCapability,
  ClientMsg,
  PermissionMode,
  TermClientMsg,
} from '@hermit/protocol';
import {
  BASELINE_PROTOCOL_EPOCH,
  CAPABILITIES_LEGACY_MAX,
  clientNegotiableCapabilitiesAtEpoch,
  isEffortLevel,
  isOrder,
  normalizeClientCapabilitiesV2,
} from '@hermit/protocol';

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
/** Shared UTF-16 code-unit budget for a message's free-text fields. */
export const CLIENT_TEXT_MAX = 10 * 1024 * 1024;
const IMAGES_MAX = 64;
const IMAGE_URL_MAX = 1024;
const ANSWERS_MAX = 64;
/**
 * WebSocket frames above this are rejected by `ws` before JSON parsing.
 * Worst-case JSON escaping of a single code unit (control chars or lone
 * surrogates) is 6 ASCII bytes, so the shared free-text budget (including the
 * 64 KiB allowance for keys/answers) needs `(CLIENT_TEXT_MAX + 64 KiB) * 6`
 * bytes. Small fields (ids, paths, image URLs) have their own independent
 * caps and stay well inside the remaining 4 MiB even when every code unit is
 * escaped, so a legal maximum-size text frame is never cut off by `ws` with
 * 1009.
 */
export const WS_MAX_PAYLOAD_BYTES = CLIENT_TEXT_MAX * 6 + 4 * 1024 * 1024;
const CLIENT_CAPABILITY_SET: ReadonlySet<string> = new Set(
  clientNegotiableCapabilitiesAtEpoch(BASELINE_PROTOCOL_EPOCH),
);

export interface ParseClientMessageOptions {
  /**
   * P0 protocol v2 switch: validate `client_state.capabilities` with the v2
   * table (filter unknown, cap 32, structural hard limit 64) and accept the
   * optional `run_resync.cursor`/`reset` fields. Off keeps the 0.2.4 parser.
   */
  protocolV2?: boolean;
  /** Called when a capability list is truncated or rejected, for structured logging. */
  onCapabilityIssue?: (issue: ClientCapabilitiesIssue) => void;
}

interface ValidateContext {
  textUsed: number;
  protocolV2: boolean;
  capabilityIssue?: ClientCapabilitiesIssue;
  normalizedCapabilities?: ClientCapability[];
}

function createValidateContext(protocolV2: boolean): ValidateContext {
  return { textUsed: 0, protocolV2 };
}

/**
 * Shared free-text budget: one maximum-size payload plus 64 KiB for keys and
 * answers. Ids, paths and image URLs are bounded per field and do not consume
 * this budget, so a legitimate large text plus maximum metadata still parses.
 */
const FREE_TEXT_BUDGET = CLIENT_TEXT_MAX + 64 * 1024;

/** Charge `length` UTF-16 code units against the shared free-text budget. */
function consumeText(ctx: ValidateContext, length: number): boolean {
  ctx.textUsed += length;
  return ctx.textUsed <= FREE_TEXT_BUDGET;
}

function sharesTextBudget(max: number): boolean {
  return max >= CLIENT_TEXT_MAX;
}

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

function isStr(ctx: ValidateContext, value: unknown, max: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= max &&
    (!sharesTextBudget(max) || consumeText(ctx, value.length))
  );
}

/**
 * Payload text and paths: type and size are the wire's business, emptiness is
 * the handler's. A message of images only carries `text: ''`, and an empty cwd
 * means "the home directory" — dropping those frames here would look like a
 * hung send.
 */
function isText(ctx: ValidateContext, value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max && (!sharesTextBudget(max) || consumeText(ctx, value.length));
}

function isOptStr(ctx: ValidateContext, value: unknown, max: number): boolean {
  // An absent optional field and an explicitly empty one both mean "not set";
  // an approval note, a title, or a model choice can legitimately be blank.
  return value === undefined || isText(ctx, value, max);
}

function isNullableStr(ctx: ValidateContext, value: unknown, max: number): value is string | null {
  return value === null || isStr(ctx, value, max);
}

function isBool(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function isOptBool(value: unknown): boolean {
  return value === undefined || isBool(value);
}

function isOptNullableBool(value: unknown): boolean {
  return value === undefined || value === null || isBool(value);
}

function isNum(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isOptNum(value: unknown): boolean {
  return value === undefined || isNum(value);
}

function isId(ctx: ValidateContext, value: unknown): value is string {
  return isStr(ctx, value, ID_MAX);
}

function isOptId(ctx: ValidateContext, value: unknown): boolean {
  return value === undefined || isId(ctx, value);
}

function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === 'string' && (PERMISSION_MODES as readonly string[]).includes(value);
}

function isEffort(value: unknown): value is string | null {
  return value === null || isEffortLevel(value);
}

function isImages(ctx: ValidateContext, value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= IMAGES_MAX && value.every((entry) => isStr(ctx, entry, IMAGE_URL_MAX));
}

function isOptImages(ctx: ValidateContext, value: unknown): boolean {
  return value === undefined || isImages(ctx, value);
}

function isAnswers(ctx: ValidateContext, value: unknown, nullable: boolean): boolean {
  if (value === null) return nullable;
  if (!isObj(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > ANSWERS_MAX) return false;
  return entries.every(
    ([key, answer]) =>
      isText(ctx, key, CLIENT_TEXT_MAX) &&
      typeof answer === 'string' &&
      answer.length <= CLIENT_TEXT_MAX &&
      consumeText(ctx, answer.length),
  );
}

function isAnnotations(ctx: ValidateContext, value: unknown): boolean {
  if (value === undefined) return true;
  if (!isObj(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > ANSWERS_MAX) return false;
  return entries.every(([key, annotation]) => {
    if (!isText(ctx, key, CLIENT_TEXT_MAX) || !isObj(annotation)) return false;
    return (
      (annotation.preview === undefined || isText(ctx, annotation.preview, CLIENT_TEXT_MAX)) &&
      (annotation.notes === undefined || isText(ctx, annotation.notes, CLIENT_TEXT_MAX))
    );
  });
}

function isSessionRef(ctx: ValidateContext, value: unknown): value is string | null {
  return isNullableStr(ctx, value, ID_MAX);
}

function isClientCapabilities(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value) || value.length > CAPABILITIES_LEGACY_MAX) return false;
  return value.every((entry) => typeof entry === 'string' && CLIENT_CAPABILITY_SET.has(entry));
}

function isV2ClientCapabilities(ctx: ValidateContext, value: unknown): boolean {
  if (value === undefined) return true;
  const result = normalizeClientCapabilitiesV2(value);
  if (!result.ok) {
    ctx.capabilityIssue = result.issue;
    return false;
  }
  ctx.normalizedCapabilities = result.capabilities;
  if (result.issue) ctx.capabilityIssue = result.issue;
  return true;
}

function isResyncCursor(value: unknown): boolean {
  if (!isObj(value)) return false;
  return (
    typeof value.runnerGeneration === 'number' &&
    Number.isInteger(value.runnerGeneration) &&
    value.runnerGeneration >= 1 &&
    typeof value.seq === 'number' &&
    Number.isInteger(value.seq) &&
    value.seq >= 0
  );
}

const WATCH_IDS_MAX = 60;

function isStateWatchKnown(ctx: ValidateContext, value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value) || value.length > WATCH_IDS_MAX) return false;
  return value.every((entry) => isObj(entry) && isId(ctx, entry.id) && isOrder(entry.stateOrder));
}

function isWatchKnown(ctx: ValidateContext, value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value) || value.length > WATCH_IDS_MAX) return false;
  return value.every(
    (entry) =>
      isObj(entry) &&
      isId(ctx, entry.id) &&
      isOptStr(ctx, entry.metaVersion, ID_MAX) &&
      (entry.contentOrder === undefined || isOrder(entry.contentOrder)),
  );
}

function isClientMessageBody(message: Obj, ctx: ValidateContext): boolean {
  switch (message.type) {
    case 'run':
      return (
        isId(ctx, message.runId) &&
        isSessionRef(ctx, message.sessionId) &&
        isText(ctx, message.cwd, PATH_MAX) &&
        isText(ctx, message.text, CLIENT_TEXT_MAX) &&
        isOptStr(ctx, message.uuid, ID_MAX) &&
        isPermissionMode(message.permissionMode) &&
        (message.planBaseMode === undefined ||
          message.planBaseMode === null ||
          isPermissionMode(message.planBaseMode)) &&
        isOptImages(ctx, message.images) &&
        isOptStr(ctx, message.model, ID_MAX) &&
        (message.effort === undefined || isEffort(message.effort)) &&
        isOptNullableBool(message.fastMode) &&
        isOptNullableBool(message.ultracode) &&
        isOptStr(ctx, message.systemPromptId, ID_MAX) &&
        isOptStr(ctx, message.resumeSessionAt, ID_MAX) &&
        isOptStr(ctx, message.editFrom, ID_MAX) &&
        isOptStr(ctx, message.editFromAt, ID_MAX)
      );
    case 'side_question':
      return (
        isId(ctx, message.requestId) &&
        isId(ctx, message.sessionId) &&
        isText(ctx, message.cwd, PATH_MAX) &&
        isText(ctx, message.text, CLIENT_TEXT_MAX)
      );
    case 'permission_answer':
      return (
        isId(ctx, message.requestId) &&
        isBool(message.allow) &&
        isOptBool(message.remember) &&
        isOptStr(ctx, message.message, CLIENT_TEXT_MAX)
      );
    case 'question_answer':
      return (
        isId(ctx, message.requestId) && isAnswers(ctx, message.answers, true) && isAnnotations(ctx, message.annotations)
      );
    case 'question_reject':
      return (
        isId(ctx, message.requestId) &&
        (message.kind === undefined || message.kind === 'chat') &&
        (message.answers === undefined || isAnswers(ctx, message.answers, true)) &&
        isAnnotations(ctx, message.annotations)
      );
    case 'approval_answer':
      return (
        isId(ctx, message.approvalId) &&
        isBool(message.approved) &&
        isOptStr(ctx, message.message, CLIENT_TEXT_MAX) &&
        isOptStr(ctx, message.optionId, ID_MAX)
      );
    case 'set_permission_mode':
      return isId(ctx, message.runId) && isPermissionMode(message.permissionMode);
    case 'set_session_mode':
      return isId(ctx, message.sessionId) && isPermissionMode(message.permissionMode);
    case 'exit_plan':
      return (
        (message.sessionId === undefined || isId(ctx, message.sessionId)) &&
        (message.runId === undefined || isId(ctx, message.runId)) &&
        (message.sessionId !== undefined || message.runId !== undefined)
      );
    case 'set_model':
      return isId(ctx, message.runId) && isStr(ctx, message.model, ID_MAX);
    case 'set_effort':
      return isId(ctx, message.runId) && message.effort !== undefined && isEffort(message.effort);
    case 'set_fast_mode':
      return isId(ctx, message.runId) && (message.fastMode === null || isBool(message.fastMode));
    case 'set_ultracode':
      return isId(ctx, message.runId) && (message.ultracode === null || isBool(message.ultracode));
    case 'refresh_capabilities':
      return isOptId(ctx, message.runId) && isText(ctx, message.cwd, PATH_MAX);
    case 'abort':
      return isId(ctx, message.runId) && isOptBool(message.hard);
    case 'stop_task':
      return isId(ctx, message.runId) && isId(ctx, message.taskId);
    case 'interject':
      return (
        isId(ctx, message.clientId) &&
        isSessionRef(ctx, message.sessionId) &&
        isOptId(ctx, message.runId) &&
        isText(ctx, message.cwd, PATH_MAX) &&
        isText(ctx, message.text, CLIENT_TEXT_MAX) &&
        isOptImages(ctx, message.images) &&
        isPermissionMode(message.permissionMode) &&
        (message.planBaseMode === undefined ||
          message.planBaseMode === null ||
          isPermissionMode(message.planBaseMode)) &&
        isOptStr(ctx, message.model, ID_MAX) &&
        (message.effort === undefined || isEffort(message.effort)) &&
        isOptNullableBool(message.fastMode) &&
        isOptNullableBool(message.ultracode) &&
        isOptStr(ctx, message.systemPromptId, ID_MAX) &&
        (message.mode === 'now' || message.mode === 'queue')
      );
    case 'queue_edit':
      return (
        isSessionRef(ctx, message.sessionId) &&
        isOptId(ctx, message.runId) &&
        isId(ctx, message.itemId) &&
        isText(ctx, message.text, CLIENT_TEXT_MAX)
      );
    case 'queue_remove':
      return isSessionRef(ctx, message.sessionId) && isOptId(ctx, message.runId) && isId(ctx, message.itemId);
    case 'queue_send_now':
      return (
        isSessionRef(ctx, message.sessionId) &&
        isOptId(ctx, message.runId) &&
        (message.itemId === undefined || isId(ctx, message.itemId))
      );
    case 'queue_resume':
    case 'queue_clear':
      return isSessionRef(ctx, message.sessionId) && isOptId(ctx, message.runId);
    case 'run_resync':
      return (
        isId(ctx, message.runId) &&
        isOptId(ctx, message.resyncId) &&
        (!ctx.protocolV2 ||
          ((message.cursor === undefined || isResyncCursor(message.cursor)) && isOptBool(message.reset)))
      );
    case 'run_resync_cancel':
      return isId(ctx, message.resyncId);
    case 'client_state':
      return (
        isBool(message.visible) &&
        isOptBool(message.focused) &&
        isOptBool(message.viewingOnly) &&
        (message.sessionId === undefined || isSessionRef(ctx, message.sessionId)) &&
        (ctx.protocolV2
          ? isV2ClientCapabilities(ctx, message.capabilities)
          : isClientCapabilities(message.capabilities))
      );
    case 'session_watch':
      return (
        Array.isArray(message.ids) &&
        message.ids.length <= WATCH_IDS_MAX &&
        message.ids.every((id) => isId(ctx, id)) &&
        isWatchKnown(ctx, message.known) &&
        isOptBool(message.acceptMetadataPartial) &&
        (message.limit === undefined ||
          (isNum(message.limit) && Number.isInteger(message.limit) && message.limit > 0 && message.limit <= 400)) &&
        (message.maxBytes === undefined ||
          (isNum(message.maxBytes) &&
            Number.isInteger(message.maxBytes) &&
            message.maxBytes > 0 &&
            message.maxBytes <= 4 * 1024 * 1024))
      );
    case 'session_state_watch':
      return (
        Array.isArray(message.ids) &&
        message.ids.length <= WATCH_IDS_MAX &&
        message.ids.every((id) => isId(ctx, id)) &&
        isStateWatchKnown(ctx, message.known) &&
        (message.max === undefined ||
          (isNum(message.max) && Number.isInteger(message.max) && message.max > 0 && message.max <= WATCH_IDS_MAX))
      );
    case 'ping':
    case 'pong':
      return isOptNum(message.t);
    default:
      return false;
  }
}

function isTerminalMessageBody(message: Obj, ctx: ValidateContext): boolean {
  switch (message.type) {
    case 'terminal_create':
      return (
        isId(ctx, message.terminalId) &&
        isText(ctx, message.cwd, PATH_MAX) &&
        isNum(message.cols) &&
        isNum(message.rows) &&
        isOptStr(ctx, message.title, ID_MAX)
      );
    case 'terminal_attach':
    case 'terminal_detach':
    case 'terminal_terminate':
      return isId(ctx, message.terminalId);
    case 'terminal_input':
      return isId(ctx, message.terminalId) && isStr(ctx, message.data, CLIENT_TEXT_MAX);
    case 'terminal_resize':
    case 'terminal_restart':
      return isId(ctx, message.terminalId) && isNum(message.cols) && isNum(message.rows);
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

function notifyCapabilityIssue(options: ParseClientMessageOptions, issue: ClientCapabilitiesIssue): void {
  try {
    options.onCapabilityIssue?.(issue);
  } catch {
    /* diagnostics must never fail the parser */
  }
}

function parse(
  raw: string,
  accepts: (message: Obj, ctx: ValidateContext) => boolean,
  options: ParseClientMessageOptions = {},
): Obj | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObj(value) || typeof value.type !== 'string') return null;
  const ctx = createValidateContext(options.protocolV2 === true);
  const accepted = accepts(value, ctx);
  if (ctx.capabilityIssue) notifyCapabilityIssue(options, ctx.capabilityIssue);
  if (!accepted) return null;
  if (ctx.normalizedCapabilities !== undefined) {
    return { ...value, capabilities: ctx.normalizedCapabilities };
  }
  return value;
}

export function parseClientMessage(raw: string, options?: ParseClientMessageOptions): ClientMsg | null {
  return parse(raw, isClientMessageBody, options) as ClientMsg | null;
}

export function parseTermClientMessage(raw: string): TermClientMsg | null {
  return parse(raw, isTerminalMessageBody) as TermClientMsg | null;
}
