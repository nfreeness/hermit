#!/usr/bin/env node
/**
 * Fake Claude Code CLI for Hermit's lifecycle acceptance tests.
 *
 * Implements the minimal stream-json subset the Agent SDK needs to start a run
 * without contacting a model: initialize / mcp_status / interrupt control
 * requests, a `system init` frame, one assistant message and, in `long` mode
 * (the default), an open turn that never emits `result` until interrupted.
 *
 * Observable markers live under `<CLAUDE_CONFIG_DIR>/fake-claude/`
 * (events.jsonl, running/<pid>.json, result-<sessionId>.json). The server's
 * baseline environment keeps only `CLAUDE_CONFIG_DIR` from the test harness, so
 * fixture options are read from `<CLAUDE_CONFIG_DIR>/fake-claude.json`:
 * `{ mode: 'long' | 'quick', label?, sessionId?, writeTranscript?: boolean,
 * interruptDelayMs?: number }`. A long turn finishes with `reason: 'complete'`
 * once `<stateDir>/finish-<sessionId>` appears, so tests can complete a task
 * while the run is live; `interruptDelayMs` keeps the turn open briefly after
 * an interrupt so a draining state can be observed.
 * When `CLAUDE_CONFIG_DIR` is usable, a minimal transcript is also written
 * under `<CLAUDE_CONFIG_DIR>/projects/<encoded cwd>/<sessionId>.jsonl` so
 * Hermit's read side can list and read the session.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const argValue = (name) => {
  const prefix = `--${name}=`;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith(prefix)) return argv[i].slice(prefix.length);
    if (argv[i] === `--${name}`) return argv[i + 1] ?? null;
  }
  return null;
};

const configDir = process.env.CLAUDE_CONFIG_DIR || '';
let config = {};
if (configDir) {
  try {
    config = JSON.parse(readFileSync(path.join(configDir, 'fake-claude.json'), 'utf8')) ?? {};
  } catch {
    config = {};
  }
}

const stateDir = configDir ? path.join(configDir, 'fake-claude') : '';
if (stateDir) mkdirSync(stateDir, { recursive: true });

const mode = config.mode || 'long';
const label = config.label || 'fake-claude';
const cwd = process.cwd();
const sessionId = config.sessionId || argValue('session-id') || argValue('resume') || randomUUID();

function record(event) {
  if (!stateDir) return;
  try {
    appendFileSync(
      path.join(stateDir, 'events.jsonl'),
      `${JSON.stringify({ event, pid: process.pid, at: new Date().toISOString(), ...(event === 'started' ? { mode, cwd, sessionId, argv } : {}) })}\n`,
    );
  } catch {
    /* marker is best effort */
  }
}

function writeMarker(name, value) {
  if (!stateDir) return;
  try {
    writeFileSync(path.join(stateDir, name), `${JSON.stringify(value)}\n`);
  } catch {
    /* best effort */
  }
}

function removeMarker(name) {
  if (!stateDir) return;
  try {
    rmSync(path.join(stateDir, name), { force: true });
  } catch {
    /* best effort */
  }
}

function encodedProjectDir(target) {
  return target.replace(/[^A-Za-z0-9]/g, '-');
}

function appendTranscript(row) {
  if (config.writeTranscript === false) return;
  if (!configDir) return;
  try {
    const dir = path.join(configDir, 'projects', encodedProjectDir(cwd));
    mkdirSync(dir, { recursive: true });
    appendFileSync(path.join(dir, `${sessionId}.jsonl`), `${JSON.stringify(row)}\n`);
  } catch {
    /* transcript is best effort */
  }
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResponse(requestId, response) {
  send({
    type: 'control_response',
    response: { subtype: 'success', request_id: requestId, response },
  });
}

let turnOpen = false;

function finishTurn(reason) {
  if (!turnOpen) return;
  turnOpen = false;
  record('result');
  writeMarker(`result-${sessionId}.json`, { sessionId, pid: process.pid, reason, label });
  send({
    type: 'result',
    subtype: 'success',
    is_error: false,
    duration_ms: 5,
    duration_api_ms: 1,
    num_turns: 1,
    result: `fake result: ${label}`,
    session_id: sessionId,
    total_cost_usd: 0,
    usage: { input_tokens: 0, output_tokens: 0 },
  });
}

function startTurn(userText) {
  record('user');
  const now = new Date().toISOString();
  appendTranscript({
    type: 'user',
    sessionId,
    cwd,
    uuid: randomUUID(),
    timestamp: now,
    message: { role: 'user', content: userText },
  });
  send({
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    cwd,
    model: 'fake-model',
    permissionMode: 'default',
    tools: [],
    mcp_servers: [],
    slash_commands: [],
    agents: [],
    skills: [],
    apiKeySource: 'none',
    claude_code_version: '0.0.0-fake',
  });
  record('init');
  const reply = `${label} reply to: ${userText}`;
  send({
    type: 'assistant',
    message: {
      id: `msg_${randomUUID()}`,
      type: 'message',
      role: 'assistant',
      model: 'fake-model',
      content: [{ type: 'text', text: reply }],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
    parent_tool_use_id: null,
    session_id: sessionId,
    uuid: randomUUID(),
  });
  appendTranscript({
    type: 'assistant',
    sessionId,
    cwd,
    uuid: randomUUID(),
    parentUuid: null,
    timestamp: new Date().toISOString(),
    message: {
      id: `msg_${randomUUID()}`,
      model: 'fake-model',
      content: [{ type: 'text', text: reply }],
    },
  });
  turnOpen = true;
  record('assistant');
  if (mode === 'quick') finishTurn('complete');
}

let selectedModel = null;

function handleControl(message) {
  const subtype = message.request?.subtype;
  const requestId = message.request_id;
  record(`control:${subtype}`);
  switch (subtype) {
    case 'initialize':
      sendResponse(requestId, {
        commands: [],
        models: Array.isArray(config.models)
          ? config.models
          : [
              {
                value: 'fake-model',
                displayName: 'Fake Model',
                description: 'test fixture model',
                supportsEffort: false,
              },
            ],
        agents: [],
        account: {},
        output_style: 'default',
      });
      return;
    case 'mcp_status':
      sendResponse(requestId, { mcpServers: [] });
      return;
    case 'interrupt':
      sendResponse(requestId, {});
      if (Number(config.interruptDelayMs) > 0) {
        setTimeout(() => finishTurn('interrupt'), Number(config.interruptDelayMs));
      } else {
        finishTurn('interrupt');
      }
      return;
    case 'set_model':
      if (typeof message.request?.model === 'string') selectedModel = message.request.model;
      sendResponse(requestId, {});
      return;
    case 'get_settings': {
      const availability = config.ultracodeAvailable;
      const available = availability && typeof availability === 'object' ? availability[selectedModel] : availability;
      sendResponse(requestId, {
        applied: {
          ...(selectedModel ? { model: selectedModel } : {}),
          ...(typeof available === 'boolean' ? { ultracodeAvailable: available } : {}),
        },
        effective: typeof config.fastMode === 'boolean' ? { fastMode: config.fastMode } : {},
      });
      return;
    }
    case 'set_permission_mode':
    case 'get_context_usage':
    case 'get_usage':
    case 'get_status':
      sendResponse(requestId, {});
      return;
    default:
      sendResponse(requestId, {});
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (message.type === 'control_request') {
    handleControl(message);
    return;
  }
  if (message.type === 'user') {
    const content = message.message?.content;
    const text =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content
              .map((block) => (block && typeof block === 'object' && block.type === 'text' ? block.text : ''))
              .filter(Boolean)
              .join(' ')
          : '';
    if (!turnOpen) startTurn(text);
  }
});

let exiting = false;
function shutdown(reason) {
  if (exiting) return;
  exiting = true;
  record(`exit:${reason}`);
  removeMarker(`running/${process.pid}.json`);
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
rl.on('close', () => shutdown('stdin_eof'));

if (stateDir && mode === 'long') {
  setInterval(() => {
    if (turnOpen && existsSync(path.join(stateDir, `finish-${sessionId}`))) {
      finishTurn('complete');
    }
  }, 50).unref();
}

record('started');
if (stateDir) {
  mkdirSync(path.join(stateDir, 'running'), { recursive: true });
  writeMarker(`running/${process.pid}.json`, {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    mode,
    cwd,
    sessionId,
  });
}
