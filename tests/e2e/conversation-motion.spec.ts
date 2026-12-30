import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type Locator, type Page, type Route } from '@playwright/test';
import type {
  BackgroundTaskInfo,
  RunSnapshot,
  ServerMsg,
  SessionChanges,
  SessionControl,
  SessionDetail,
  SessionSummary,
} from '@hermit/protocol';
import { SESSION_IDS } from './corpus';
import { readToken } from './token';
import { setCompact } from './display';

/**
 * Conversation and composer motion, driven by synthetic websocket frames.
 * No model turn is spent: the real client tree is exercised over a proxied
 * socket whose hello carries synthetic runs and whose later frames are the
 * same wire messages a live runtime would send.
 */

const token = readToken();
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const artifacts = path.join(process.cwd(), 'artifacts');
fs.mkdirSync(artifacts, { recursive: true });
/** Runners can round text advances ~1px differently; keep the caret handoff
 *  assertion tight enough to catch real motion without failing on subpixels.
 *  Measured at the caret's horizontal centre: the fold rotates the caret
 *  during the handoff, shifting its bounding-box edge while its layout
 *  position stays put. */
const CARET_HANDOFF_TOLERANCE = 1.5;
const SESSION_ID = SESSION_IDS.short;
const RUN_ID = 'e2e-motion-run';
const TURN_ID = 'e2e-motion-turn';
const CWD = process.cwd();

function isoNow(): string {
  return new Date().toISOString();
}

function toolBlock(id: string, command: string) {
  return {
    kind: 'tool' as const,
    id,
    name: 'Bash',
    input: { command },
    running: true,
  };
}

function initialLiveEvents(turnId = TURN_ID): ServerMsg[] {
  const now = isoNow();
  return [
    {
      type: 'user_item',
      runId: RUN_ID,
      item: { kind: 'user', id: `user-${turnId}`, text: '跑两个命令看看', timestamp: now, turnId },
      turnStartedAt: now,
      turnActiveMs: 0,
      currentTurnId: turnId,
    },
    {
      type: 'assistant_started',
      runId: RUN_ID,
      itemId: 'e2e-live-a1',
      timestamp: now,
      turnId,
      currentTurnId: turnId,
    },
    {
      type: 'block_started',
      runId: RUN_ID,
      itemId: 'e2e-live-a1',
      blockId: 'e2e-live-a1:0',
      block: toolBlock('tool-live-1', 'sleep 1'),
    },
  ];
}

function makeTask(id: string, status: BackgroundTaskInfo['status'], description = id): BackgroundTaskInfo {
  const now = isoNow();
  return {
    taskId: id,
    taskType: 'local_bash',
    description,
    command: description,
    status,
    startedAt: now,
    durationMs: status === 'running' ? null : 1200,
    ...(status === 'running' ? {} : { endedAt: now }),
  };
}

function liveSnapshot(
  options: {
    runId?: string;
    sessionId?: string;
    turnId?: string;
    events?: ServerMsg[];
    tasks?: BackgroundTaskInfo[];
    status?: RunSnapshot['status'];
    paused?: boolean;
    turnActiveMs?: number;
    stage?: RunSnapshot['stage'];
  } = {},
): RunSnapshot {
  const now = isoNow();
  return {
    runId: options.runId ?? RUN_ID,
    sessionId: options.sessionId ?? SESSION_ID,
    cwd: CWD,
    startedAt: now,
    turnStartedAt: now,
    turnActiveMs: options.turnActiveMs ?? 1200,
    currentTurnId: options.turnId ?? TURN_ID,
    status: options.status ?? 'running',
    paused: options.paused,
    ...(options.stage ? { stage: options.stage } : {}),
    events: options.events ?? initialLiveEvents(options.turnId),
    tasks: options.tasks ?? [],
    seq: 1,
  };
}

interface SocketMock {
  send(frame: unknown): void;
  sent: Record<string, unknown>[];
  connected(): boolean;
}

function parseMessage(message: string | Buffer): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(typeof message === 'string' ? message : message.toString('utf8'));
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function installSocket(page: Page, helloRuns: RunSnapshot[] = []): Promise<SocketMock> {
  let sendRaw: ((payload: string) => void) | null = null;
  const sent: Record<string, unknown>[] = [];
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    sendRaw = (payload) => ws.send(payload);
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      const parsed = parseMessage(message);
      if (parsed) {
        sent.push(parsed);
        // A synthetic run has no server process; never let an abort reach the
        // real server or turn a guard check into an error frame.
        if (parsed.type === 'abort') return;
      }
      server.send(message);
    });
    server.onMessage((message) => {
      const parsed = parseMessage(message);
      if (parsed?.type === 'hello') {
        parsed.runs = [...((parsed.runs as RunSnapshot[] | undefined) ?? []), ...helloRuns];
        // Keep the socket on the snapshot path; there is no server-side run
        // to answer a resync request for.
        if (Array.isArray(parsed.capabilities)) {
          parsed.capabilities = (parsed.capabilities as unknown[]).filter((entry) => entry !== 'resync');
        }
        ws.send(JSON.stringify(parsed));
        return;
      }
      ws.send(message);
    });
  });
  return {
    send(frame) {
      if (!sendRaw) throw new Error('websocket mock is not connected');
      sendRaw(JSON.stringify(frame));
    },
    sent,
    connected: () => sendRaw !== null,
  };
}

function externalControl(
  phase: 'running' | 'waiting' | 'background' | 'idle' = 'running',
  revision = 'e2e-control-1',
): SessionControl {
  return { holder: 'external', phase, revision };
}

async function mockExternalControl(
  page: Page,
  sessionId: string,
  initial: SessionControl | null,
): Promise<{ control: SessionControl | null }> {
  const mock: { control: SessionControl | null } = { control: initial };
  const patchSummary = <T extends Pick<SessionSummary, 'control'>>(summary: T): T => {
    const next = { ...summary };
    if (mock.control) next.control = mock.control;
    else delete next.control;
    return next;
  };
  const fulfillJson = async (route: Route, response: Awaited<ReturnType<Route['fetch']>>, body: unknown) => {
    const headers: Record<string, string> = { ...response.headers(), 'content-type': 'application/json' };
    delete headers['content-length'];
    delete headers.etag;
    delete headers['content-encoding'];
    await route.fulfill({ status: response.status(), headers, body: JSON.stringify(body) });
  };
  await page.route(
    (url) =>
      url.pathname === '/api/sessions' ||
      url.pathname === '/api/sessions/changes' ||
      url.pathname === `/api/sessions/${sessionId}`,
    async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() === 'POST' && url.pathname === '/api/sessions/changes') {
        const response = await route.fetch();
        if (!response.ok()) return route.fulfill({ response });
        const changes = (await response.json()) as SessionChanges;
        changes.sessions = changes.sessions.map((session) =>
          session.id === sessionId ? patchSummary(session) : session,
        );
        await fulfillJson(route, response, changes);
        return;
      }
      if (request.method() !== 'GET') return route.continue();
      if (url.pathname === '/api/sessions') {
        const response = await route.fetch();
        if (!response.ok()) return route.fulfill({ response });
        const sessions = (await response.json()) as SessionSummary[];
        await fulfillJson(
          route,
          response,
          sessions.map((session) => (session.id === sessionId ? patchSummary(session) : session)),
        );
        return;
      }
      if (url.pathname === `/api/sessions/${sessionId}`) {
        const response = await route.fetch();
        if (!response.ok()) return route.fulfill({ response });
        const detail = (await response.json()) as SessionDetail;
        detail.summary = patchSummary(detail.summary);
        await fulfillJson(route, response, detail);
        return;
      }
      return route.continue();
    },
  );
  return mock;
}

interface MotionTarget {
  tag: string;
  className: string;
  timelineKey: string | null;
  taskId: string | null;
  processStatus: string | null;
}

interface MotionEvent {
  kind: 'animationstart' | 'animationend' | 'transitionrun' | 'transitionend';
  name: string;
  target: MotionTarget;
  ts: number;
}

interface MotionMutation {
  ts: number;
  type: 'class' | 'added' | 'removed' | 'attr';
  className?: string;
  oldValue?: string | null;
  attr?: string;
  value?: string | null;
  target?: MotionTarget;
  node?: MotionTarget;
}

interface GlyphSnapshot {
  ts: number;
  uploading: boolean;
  svgOpacity: string | null;
  spinnerOpacity: string | null;
  svgTransition: string | null;
  spinnerTransition: string | null;
  animations: string[];
}

interface HeaderLayoutMetrics {
  layerClass: string | null;
  textRight: number;
  caretLeft: number | null;
  caretCenter: number | null;
  caretGap: number | null;
  layersGap: number | null;
  rowGap: number | null;
  height: number;
  layersWidth: number | null;
  runningWidth: number | null;
  runningRight: number | null;
  runningPosition: string | null;
  runningOverflow: string | null;
  runningScrollWidth: number | null;
  runningClientWidth: number | null;
  digestWidth: number | null;
  digestPosition: string | null;
  digestOverflow: string | null;
  digestScrollWidth: number | null;
  digestClientWidth: number | null;
  buttonWidth: number;
  buttonClientWidth: number;
  buttonScrollWidth: number;
  viewportWidth: number;
  docScrollWidth: number;
  caretWithinButton: boolean;
}

interface MotionStore {
  events: MotionEvent[];
  mutations: MotionMutation[];
  glyphLog: GlyphSnapshot[];
  leave?: {
    ts: number;
    text: string;
    runningOpacity: string;
    digestOpacity: string;
    runningAnimations: string[];
    digestAnimations: string[];
    runningAriaHidden: string | null;
    digestAriaHidden: string | null;
    digestActive: boolean;
    height: number;
    sameButton: boolean;
    sameLayers: boolean;
    focused: boolean;
    ariaExpanded: string | null;
    liveRegions: number;
    layout: HeaderLayoutMetrics;
  };
  headerCleared?: {
    ts: number;
    runningText: string;
    runningAriaHidden: string | null;
    digestAriaHidden: string | null;
    digestActive: boolean;
    height: number;
    sameButton: boolean;
    sameLayers: boolean;
    focused: boolean;
    ariaExpanded: string | null;
    liveRegions: number;
    layout: HeaderLayoutMetrics;
  };
  stopLeave?: {
    ts: number;
    sameNode: boolean;
    isLeaving: boolean;
    disabledAttr: string | null;
    ariaDisabled: string | null;
    ariaHidden: string | null;
    tabIndex: string | null;
    pointerEvents: string;
    activeIsStop: boolean;
    animations: string[];
  };
  stopRemoved?: { ts: number; connected: boolean };
  refs?: {
    headButton?: Element | null;
    runningLayer?: Element | null;
    digestLayer?: Element | null;
    stopButton?: Element | null;
    sendButton?: Element | null;
  };
}

async function installMotionRecorder(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const RELEVANT_CLASS =
      /turn-enter|is-leaving|is-active|is-settling|send-btn|send-glyph|is-uploading|turn-head-layer|turn-running-layer|turn-digest-layer|turn-head-caret|process-row|process-status|process-kind|turn-segment|turn-tool/;
    const store = {
      events: [] as MotionEvent[],
      mutations: [] as MotionMutation[],
      glyphLog: [] as GlyphSnapshot[],
      refs: {} as MotionStore['refs'],
    } as MotionStore;
    const w = window as unknown as { __motion: MotionStore };
    w.__motion = store;

    const targetOf = (node: Element | null): MotionTarget | null => {
      if (!node) return null;
      const element = node as HTMLElement;
      const keyHost = element.closest('[data-timeline-key]');
      const taskHost = element.closest('[data-task-id]');
      const statusHost = element.closest('[data-process-status]');
      const className =
        typeof element.className === 'string' ? element.className : (element.getAttribute('class') ?? '');
      return {
        tag: element.tagName,
        className,
        timelineKey: keyHost?.getAttribute('data-timeline-key') ?? null,
        taskId: taskHost?.getAttribute('data-task-id') ?? null,
        processStatus: statusHost?.getAttribute('data-process-status') ?? null,
      };
    };

    const animationNameOf = (animation: Animation): string => {
      const effect = animation as Animation & { animationName?: string };
      return effect.animationName ?? '';
    };
    const transitionPropertyOf = (animation: Animation): string => {
      const effect = animation as Animation & { animationName?: string; transitionProperty?: string };
      return effect.transitionProperty ?? effect.animationName ?? '';
    };

    const recordAnimation = (kind: MotionEvent['kind'], nameOf: (event: Event) => string) => (event: Event) => {
      const element = event.target as Element | null;
      if (!element) return;
      // Transitions on the spinner/svg belong to the glyph host; describe the
      // host so a test can recognize the layer that is cross-fading.
      const host = element.closest('.send-glyph') ?? element;
      const target = targetOf(host);
      if (!target) return;
      if (!RELEVANT_CLASS.test(target.className)) return;
      store.events.push({
        kind,
        name: nameOf(event),
        target,
        ts: performance.now(),
      });
    };
    document.addEventListener(
      'animationstart',
      recordAnimation('animationstart', (event) => (event as AnimationEvent).animationName),
      true,
    );
    document.addEventListener(
      'animationend',
      recordAnimation('animationend', (event) => (event as AnimationEvent).animationName),
      true,
    );
    document.addEventListener(
      'transitionrun',
      recordAnimation('transitionrun', (event) => (event as TransitionEvent).propertyName),
      true,
    );
    document.addEventListener(
      'transitionend',
      recordAnimation('transitionend', (event) => (event as TransitionEvent).propertyName),
      true,
    );

    const measureHeaderLayout = (button: HTMLElement): HeaderLayoutMetrics => {
      const caret = button.querySelector<HTMLElement>('.turn-head-caret');
      const layers = button.querySelector<HTMLElement>('.turn-head-layers');
      const runningLayer = button.querySelector<HTMLElement>('.turn-running-layer');
      const digestLayer = button.querySelector<HTMLElement>('.turn-digest-layer');
      const visible =
        [...button.querySelectorAll<HTMLElement>('.turn-head-layer')].find(
          (layer) => layer.getAttribute('aria-hidden') !== 'true',
        ) ?? null;
      let textRight = -Infinity;
      if (visible) {
        const walker = document.createTreeWalker(visible, NodeFilter.SHOW_TEXT);
        let current = walker.nextNode();
        while (current) {
          if (current.textContent?.trim()) {
            const range = document.createRange();
            range.selectNodeContents(current);
            const rect = range.getBoundingClientRect();
            if (rect.width > 0) textRight = Math.max(textRight, rect.right);
          }
          current = walker.nextNode();
        }
      }
      const buttonRect = button.getBoundingClientRect();
      const caretRect = caret?.getBoundingClientRect() ?? null;
      const layersRect = layers?.getBoundingClientRect() ?? null;
      const runningRect = runningLayer?.getBoundingClientRect() ?? null;
      const digestRect = digestLayer?.getBoundingClientRect() ?? null;
      return {
        layerClass: visible?.className ?? null,
        textRight,
        caretLeft: caretRect?.left ?? null,
        caretCenter: caretRect ? caretRect.left + caretRect.width / 2 : null,
        caretGap: caretRect ? caretRect.left - textRight : null,
        layersGap: caretRect && layersRect ? caretRect.left - layersRect.right : null,
        rowGap: caretRect ? buttonRect.right - caretRect.right : null,
        height: buttonRect.height,
        layersWidth: layersRect?.width ?? null,
        runningWidth: runningRect?.width ?? null,
        runningRight: runningRect?.right ?? null,
        runningPosition: runningLayer ? getComputedStyle(runningLayer).position : null,
        runningOverflow: runningLayer ? getComputedStyle(runningLayer).overflow : null,
        runningScrollWidth: runningLayer?.scrollWidth ?? null,
        runningClientWidth: runningLayer?.clientWidth ?? null,
        digestWidth: digestRect?.width ?? null,
        digestPosition: digestLayer ? getComputedStyle(digestLayer).position : null,
        digestOverflow: digestLayer ? getComputedStyle(digestLayer).overflow : null,
        digestScrollWidth: digestLayer?.scrollWidth ?? null,
        digestClientWidth: digestLayer?.clientWidth ?? null,
        buttonWidth: buttonRect.width,
        buttonClientWidth: button.clientWidth,
        buttonScrollWidth: button.scrollWidth,
        viewportWidth: window.innerWidth,
        docScrollWidth: document.documentElement.scrollWidth,
        caretWithinButton: caretRect
          ? caretRect.left >= buttonRect.left - 0.5 && caretRect.right <= buttonRect.right + 0.5
          : true,
      };
    };

    const snapshotLeaving = () => {
      const refs = store.refs;
      if (!refs) return;
      const button = refs.headButton as HTMLElement | undefined;
      const running = refs?.runningLayer as HTMLElement | undefined;
      const digest = refs?.digestLayer as HTMLElement | undefined;
      if (button && running && digest && button.isConnected) {
        if (running.classList.contains('is-leaving') && !store.leave) {
          store.leave = {
            ts: performance.now(),
            text: running.textContent ?? '',
            runningOpacity: getComputedStyle(running).opacity,
            digestOpacity: getComputedStyle(digest).opacity,
            runningAnimations: running
              .getAnimations()
              .map((animation) => transitionPropertyOf(animation))
              .filter(Boolean),
            digestAnimations: digest
              .getAnimations()
              .map((animation) => transitionPropertyOf(animation))
              .filter(Boolean),
            runningAriaHidden: running.getAttribute('aria-hidden'),
            digestAriaHidden: digest.getAttribute('aria-hidden'),
            digestActive: digest.classList.contains('is-active'),
            height: button.getBoundingClientRect().height,
            sameButton: button === refs.headButton,
            sameLayers: running === refs.runningLayer && digest === refs.digestLayer,
            focused: document.activeElement === button,
            ariaExpanded: button.getAttribute('aria-expanded'),
            liveRegions: button.querySelectorAll('[role="status"]').length,
            layout: measureHeaderLayout(button),
          };
        }
        if (store.leave && !store.headerCleared && !running.classList.contains('is-leaving')) {
          store.headerCleared = {
            ts: performance.now(),
            runningText: running.textContent ?? '',
            runningAriaHidden: running.getAttribute('aria-hidden'),
            digestAriaHidden: digest.getAttribute('aria-hidden'),
            digestActive: digest.classList.contains('is-active'),
            height: button.getBoundingClientRect().height,
            sameButton: button === refs.headButton,
            sameLayers: running === refs.runningLayer && digest === refs.digestLayer,
            focused: document.activeElement === button,
            ariaExpanded: button.getAttribute('aria-expanded'),
            liveRegions: button.querySelectorAll('[role="status"]').length,
            layout: measureHeaderLayout(button),
          };
        }
      }
      const stop = refs.stopButton as HTMLElement | undefined | null;
      if (stop && !store.stopRemoved && !stop.isConnected) {
        store.stopRemoved = { ts: performance.now(), connected: stop.isConnected };
      }
      if (stop && stop.isConnected && stop.classList.contains('is-leaving') && !store.stopLeave) {
        store.stopLeave = {
          ts: performance.now(),
          sameNode: stop === refs.stopButton,
          isLeaving: stop.classList.contains('is-leaving'),
          disabledAttr: stop.getAttribute('disabled'),
          ariaDisabled: stop.getAttribute('aria-disabled'),
          ariaHidden: stop.getAttribute('aria-hidden'),
          tabIndex: stop.getAttribute('tabindex'),
          pointerEvents: getComputedStyle(stop).pointerEvents,
          activeIsStop: document.activeElement === stop,
          animations: stop.getAnimations().map((animation) => animationNameOf(animation)),
        };
      }
    };

    let lastGlyphUploading: boolean | null = null;
    const snapshotGlyph = () => {
      const glyph = document.querySelector('.send-glyph');
      if (!glyph) {
        lastGlyphUploading = null;
        return;
      }
      const uploading = glyph.classList.contains('is-uploading');
      if (uploading === lastGlyphUploading) return;
      lastGlyphUploading = uploading;
      const svg = glyph.querySelector(':scope > svg');
      const spinner = glyph.querySelector(':scope > .spinner');
      const animationsNow = () =>
        document
          .getAnimations()
          .filter((animation) => {
            const target = (animation.effect as KeyframeEffect | null)?.target as Element | null;
            return target !== null && (target === glyph || target.parentElement === glyph);
          })
          .map((animation) => transitionPropertyOf(animation))
          .filter((name) => name === 'opacity');
      const entry: GlyphSnapshot = {
        ts: performance.now(),
        uploading,
        svgOpacity: svg ? getComputedStyle(svg).opacity : null,
        spinnerOpacity: spinner ? getComputedStyle(spinner).opacity : null,
        svgTransition: svg ? getComputedStyle(svg).transition : null,
        spinnerTransition: spinner ? getComputedStyle(spinner).transition : null,
        animations: [],
      };
      store.glyphLog.push(entry);
      // Transitions are instantiated on the rendering update after the style
      // change; read them on the following frame while the 150ms cross-fade is
      // still in flight.
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          entry.animations = animationsNow();
          const liveSvg = glyph.querySelector(':scope > svg');
          const liveSpinner = glyph.querySelector(':scope > .spinner');
          entry.svgOpacity = liveSvg ? getComputedStyle(liveSvg).opacity : null;
          entry.spinnerOpacity = liveSpinner ? getComputedStyle(liveSpinner).opacity : null;
        });
      });
    };

    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === 'attributes') {
          const element = record.target as Element;
          const target = targetOf(element);
          if (!target) continue;
          if (record.attributeName === 'class') {
            const current = target.className;
            const old = record.oldValue ?? '';
            if (!RELEVANT_CLASS.test(current) && !RELEVANT_CLASS.test(old)) continue;
            store.mutations.push({
              ts: performance.now(),
              type: 'class',
              className: current,
              oldValue: old,
              target,
            });
          } else if (
            record.attributeName === 'aria-hidden' ||
            record.attributeName === 'aria-disabled' ||
            record.attributeName === 'tabindex'
          ) {
            if (!RELEVANT_CLASS.test(target.className)) continue;
            store.mutations.push({
              ts: performance.now(),
              type: 'attr',
              attr: record.attributeName,
              value: element.getAttribute(record.attributeName),
              target,
            });
          }
          continue;
        }
        if (record.type === 'childList') {
          const consider = (node: Node, kind: 'added' | 'removed') => {
            if (node.nodeType !== 1) return;
            const element = node as Element;
            const list = [element, ...element.querySelectorAll('*')];
            for (const candidate of list) {
              const target = targetOf(candidate);
              if (!target || !RELEVANT_CLASS.test(target.className)) continue;
              store.mutations.push({ ts: performance.now(), type: kind, node: target });
            }
          };
          for (const node of record.addedNodes) consider(node, 'added');
          for (const node of record.removedNodes) consider(node, 'removed');
        }
      }
      snapshotLeaving();
      snapshotGlyph();
    });
    observer.observe(document, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['class', 'aria-hidden', 'aria-disabled', 'tabindex'],
      attributeOldValue: true,
    });
    // Classes can also be set by a layout effect in a second synchronous commit
    // in the same task; a light frame check catches a state that the mutation
    // stream saw only at its end.
    const frameProbe = () => {
      snapshotLeaving();
      requestAnimationFrame(frameProbe);
    };
    requestAnimationFrame(frameProbe);
  });
}

async function resetMotion(page: Page): Promise<void> {
  await page.evaluate(() => {
    const store = (window as unknown as { __motion: MotionStore }).__motion;
    store.events = [];
    store.mutations = [];
    store.glyphLog = [];
    store.leave = undefined;
    store.headerCleared = undefined;
    store.stopLeave = undefined;
    store.stopRemoved = undefined;
  });
}

async function motionState(page: Page): Promise<MotionStore> {
  return page.evaluate(() => {
    const store = (window as unknown as { __motion: MotionStore }).__motion;
    return {
      events: store.events,
      mutations: store.mutations,
      glyphLog: store.glyphLog,
      ...(store.leave ? { leave: store.leave } : {}),
      ...(store.headerCleared ? { headerCleared: store.headerCleared } : {}),
      ...(store.stopLeave ? { stopLeave: store.stopLeave } : {}),
      ...(store.stopRemoved ? { stopRemoved: store.stopRemoved } : {}),
    };
  });
}

async function openSession(page: Page, sessionId: string = SESSION_ID): Promise<void> {
  await page.goto(`/session/${sessionId}${TOKEN_QUERY}`);
  await expect(page.locator('.messages')).toBeVisible();
}

function focusGroup(turnId = TURN_ID) {
  return `.focus-group[data-turn-id="${turnId}"]`;
}

const DEVICE_PREFS_KEY = 'hermit.prefs.v1';

/** Seeds device-local preferences before the app boots. */
async function seedDevice(page: Page, values: Record<string, unknown>): Promise<void> {
  await page.addInitScript(
    ({ key, values }) => {
      let existing: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(localStorage.getItem(key) ?? 'null') as {
          version?: unknown;
          values?: Record<string, unknown>;
        } | null;
        if (parsed?.version === 1 && parsed.values) existing = parsed.values;
      } catch {
        existing = {};
      }
      localStorage.setItem(key, JSON.stringify({ version: 1, values: { ...existing, ...values } }));
    },
    { key: DEVICE_PREFS_KEY, values },
  );
}

async function seedTimeline(page: Page, timeline: 'concise' | 'standard' | 'detailed'): Promise<void> {
  await seedDevice(page, {
    display: { timeline, foldedReplies: 'final', showInternalEvents: false, sidebarRuntimeIcons: true },
  });
}

interface WaitSurfaces {
  headerLabels: string[];
  segmentLabels: string[];
  hasWorked: boolean;
}

/** The visible waiting surfaces inside one turn: header label and segment heads. */
async function waitSurfaces(group: Locator): Promise<WaitSurfaces> {
  return group.evaluate((node) => {
    const headerLabels = [...node.querySelectorAll('.turn-running-label')]
      .filter((el) => el.closest('.turn-head-layer')?.getAttribute('aria-hidden') !== 'true')
      .map((el) => (el.textContent ?? '').trim())
      .filter(Boolean);
    const segmentLabels = [...node.querySelectorAll('.turn-segment-head')]
      .map((head) => {
        const live = [...head.querySelectorAll('.swap-line')].find(
          (line) => line.getAttribute('aria-hidden') !== 'true',
        );
        return (live?.querySelector('.swap-label')?.textContent ?? '').trim();
      })
      .filter(Boolean);
    return {
      headerLabels,
      segmentLabels,
      hasWorked: [...node.querySelectorAll('.message-worked')].some((el) => Boolean(el.textContent?.trim())),
    };
  });
}

function countWaitLabel(surfaces: WaitSurfaces, target: string): number {
  const matches = (text: string) => text === target || text.startsWith(`${target} ·`);
  return surfaces.headerLabels.filter(matches).length + surfaces.segmentLabels.filter(matches).length;
}

function userEvent(runId = RUN_ID, turnId = TURN_ID, text = '看看启动反馈'): ServerMsg {
  const now = isoNow();
  return {
    type: 'user_item',
    runId,
    item: { kind: 'user', id: `user-${turnId}`, text, timestamp: now, turnId },
    turnStartedAt: now,
    turnActiveMs: 0,
    currentTurnId: turnId,
  };
}

function assistantStarted(runId = RUN_ID, itemId = 'e2e-live-a1', turnId = TURN_ID): ServerMsg {
  return {
    type: 'assistant_started',
    runId,
    itemId,
    timestamp: isoNow(),
    turnId,
    currentTurnId: turnId,
  };
}

function blockStarted(
  blockId: string,
  block: Record<string, unknown>,
  itemId = 'e2e-live-a1',
  runId = RUN_ID,
): ServerMsg {
  return { type: 'block_started', runId, itemId, blockId, block: block as never };
}

async function transcriptMetrics(page: Page) {
  return page.locator('.messages').evaluate((node) => ({
    scrollTop: node.scrollTop,
    scrollHeight: node.scrollHeight,
    clientHeight: node.clientHeight,
  }));
}

async function headerLayout(page: Page): Promise<HeaderLayoutMetrics> {
  return headerLayoutFor(page.locator(focusGroup()));
}

async function headerLayoutFor(group: Locator): Promise<HeaderLayoutMetrics> {
  return group
    .locator('.turn-running-block > button')
    .first()
    .evaluate((node) => {
      const button = node as HTMLElement;
      const caret = button.querySelector<HTMLElement>('.turn-head-caret');
      const layers = button.querySelector<HTMLElement>('.turn-head-layers');
      if (!caret || !layers) throw new Error('header layers missing');
      const runningLayer = button.querySelector<HTMLElement>('.turn-running-layer');
      const digestLayer = button.querySelector<HTMLElement>('.turn-digest-layer');
      const visible =
        [...button.querySelectorAll<HTMLElement>('.turn-head-layer')].find(
          (layer) => layer.getAttribute('aria-hidden') !== 'true',
        ) ?? null;
      let textRight = -Infinity;
      if (visible) {
        const walker = document.createTreeWalker(visible, NodeFilter.SHOW_TEXT);
        let current = walker.nextNode();
        while (current) {
          if (current.textContent?.trim()) {
            const range = document.createRange();
            range.selectNodeContents(current);
            const rect = range.getBoundingClientRect();
            if (rect.width > 0) textRight = Math.max(textRight, rect.right);
          }
          current = walker.nextNode();
        }
      }
      const buttonRect = button.getBoundingClientRect();
      const caretRect = caret.getBoundingClientRect();
      const layersRect = layers.getBoundingClientRect();
      const runningRect = runningLayer?.getBoundingClientRect() ?? null;
      const digestRect = digestLayer?.getBoundingClientRect() ?? null;
      return {
        layerClass: visible?.className ?? null,
        textRight,
        caretLeft: caretRect.left,
        caretCenter: caretRect.left + caretRect.width / 2,
        caretGap: caretRect.left - textRight,
        layersGap: caretRect.left - layersRect.right,
        rowGap: buttonRect.right - caretRect.right,
        height: buttonRect.height,
        layersWidth: layersRect.width,
        runningWidth: runningRect?.width ?? null,
        runningRight: runningRect?.right ?? null,
        runningPosition: runningLayer ? getComputedStyle(runningLayer).position : null,
        runningOverflow: runningLayer ? getComputedStyle(runningLayer).overflow : null,
        runningScrollWidth: runningLayer?.scrollWidth ?? null,
        runningClientWidth: runningLayer?.clientWidth ?? null,
        digestWidth: digestRect?.width ?? null,
        digestPosition: digestLayer ? getComputedStyle(digestLayer).position : null,
        digestOverflow: digestLayer ? getComputedStyle(digestLayer).overflow : null,
        digestScrollWidth: digestLayer?.scrollWidth ?? null,
        digestClientWidth: digestLayer?.clientWidth ?? null,
        buttonWidth: buttonRect.width,
        buttonClientWidth: button.clientWidth,
        buttonScrollWidth: button.scrollWidth,
        viewportWidth: window.innerWidth,
        docScrollWidth: document.documentElement.scrollWidth,
        caretWithinButton: caretRect.left >= buttonRect.left - 0.5 && caretRect.right <= buttonRect.right + 0.5,
      };
    });
}

test.describe('with motion', () => {
  test.use({ reducedMotion: 'no-preference' });

  test('streaming rows enter once, while history and re-renders stay still', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await installMotionRecorder(page);
    const mock = await installSocket(page, [liveSnapshot()]);
    await openSession(page);
    const group = page.locator(focusGroup());
    await expect(group.locator('.turn-running')).toBeVisible();
    const firstTool = group.locator('.turn-segment .turn-tool').first();
    await expect(firstTool).toBeVisible();
    await expect(group.locator('.turn-segment')).toHaveClass(/open/);

    // Initial live content is seeded, not entered. Let two frames pass so any
    // late class would be visible in the event/mutation stores.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    );
    let state = await motionState(page);
    expect(await group.locator('.turn-enter').count()).toBe(0);
    expect(state.events.filter((event) => event.kind === 'animationstart' && event.name === 'turn-enter')).toEqual([]);

    // Opening and closing an already seen group remounts its body but does not
    // make its rows new.
    const segmentHead = group.locator('.turn-segment-head').first();
    await segmentHead.click();
    await expect(group.locator('.turn-segment')).not.toHaveClass(/open/);
    await resetMotion(page);
    await segmentHead.click();
    await expect(firstTool).toBeVisible();
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    );
    state = await motionState(page);
    expect(await group.locator('.turn-enter').count()).toBe(0);
    expect(state.events.filter((event) => event.kind === 'animationstart' && event.name === 'turn-enter')).toEqual([]);

    // Changing the detail level keeps the same rows and does not enter them.
    await resetMotion(page);
    await setCompact(page, false);
    await expect(group.locator('.turn-segment')).toHaveClass(/open/);
    await setCompact(page, true);
    await expect(group.locator('.turn-segment')).toHaveClass(/open/);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    );
    state = await motionState(page);
    expect(await group.locator('.turn-enter').count()).toBe(0);

    // A new call inside the existing group enters just its row.
    await resetMotion(page);
    const nextRowKey = 't:e2e-live-a1:1';
    mock.send({
      type: 'block_started',
      runId: RUN_ID,
      itemId: 'e2e-live-a1',
      blockId: 'e2e-live-a1:1',
      block: toolBlock('tool-live-2', 'echo second'),
    });
    const newRow = group.locator(`.turn-tool[data-timeline-key="${nextRowKey}"]`);
    await expect(newRow).toBeVisible();
    await expect(newRow).toHaveClass(/turn-enter/);
    // The group already existed, so only the row is marked.
    await expect(group.locator('.turn-segment.turn-enter')).toHaveCount(0);
    await expect
      .poll(async () => {
        const current = await motionState(page);
        return current.events.filter((event) => event.kind === 'animationstart' && event.name === 'turn-enter');
      })
      .toEqual([
        expect.objectContaining({
          target: expect.objectContaining({
            timelineKey: nextRowKey,
            className: expect.stringContaining('turn-enter'),
          }),
        }),
      ]);
    await expect(newRow).not.toHaveClass(/turn-enter/, { timeout: 2_000 });
    await expect(page.locator(`[data-timeline-key="${nextRowKey}"].turn-enter`)).toHaveCount(0);

    // A new group in the same live turn enters only its container. Prose
    // separates the groups, so start with a text block and then add its call.
    await resetMotion(page);
    mock.send({
      type: 'assistant_started',
      runId: RUN_ID,
      itemId: 'e2e-live-a2',
      timestamp: isoNow(),
      turnId: TURN_ID,
      currentTurnId: TURN_ID,
    });
    mock.send({
      type: 'block_started',
      runId: RUN_ID,
      itemId: 'e2e-live-a2',
      blockId: 'e2e-live-a2:0',
      block: { kind: 'text', text: '先看第一项输出' },
    });
    await expect(group.locator('.turn-text[data-timeline-key="x:e2e-live-a2:0"]')).toBeVisible();
    await expect(group.locator('.turn-enter')).toHaveCount(0, { timeout: 2_000 });
    await resetMotion(page);
    mock.send({
      type: 'block_started',
      runId: RUN_ID,
      itemId: 'e2e-live-a2',
      blockId: 'e2e-live-a2:1',
      block: toolBlock('tool-live-3', 'echo third'),
    });
    const newGroupKey = 'p:t:e2e-live-a2:1';
    const newGroup = group.locator(`.turn-segment[data-timeline-key="${newGroupKey}"]`);
    await expect(newGroup).toHaveClass(/turn-enter/);
    const duringScroll = await transcriptMetrics(page);
    await expect(newGroup.locator('.turn-tool.turn-enter')).toHaveCount(0);
    await expect
      .poll(async () => {
        const current = await motionState(page);
        return current.events.filter((event) => event.kind === 'animationstart' && event.name === 'turn-enter');
      })
      .toHaveLength(1);
    state = await motionState(page);
    const enterStarts = state.events.filter((event) => event.kind === 'animationstart' && event.name === 'turn-enter');
    expect(enterStarts).toHaveLength(1);
    expect(enterStarts[0]?.target.timelineKey).toBe(newGroupKey);
    // The class clears after the short entrance; no row keeps it.
    await expect(newGroup).not.toHaveClass(/turn-enter/, { timeout: 2_000 });
    const afterScroll = await transcriptMetrics(page);
    // The entrance only moves opacity/transform: it must not change the
    // transcript's scroll height or leave the tail unpinned.
    expect(afterScroll.scrollHeight).toBe(duringScroll.scrollHeight);
    if (afterScroll.scrollHeight > afterScroll.clientHeight) {
      expect(afterScroll.scrollTop + afterScroll.clientHeight).toBeGreaterThanOrEqual(afterScroll.scrollHeight - 1);
    }
    await expect(newGroup.locator('.turn-tool')).toHaveCount(1);

    await page.screenshot({ path: path.join(artifacts, 'conversation-motion-stream.png') });
    expect(errors).toEqual([]);
  });

  test('the running header hands off to the digest in the same 33px node', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await installMotionRecorder(page);
    const mock = await installSocket(page, [liveSnapshot()]);
    await openSession(page);
    const group = page.locator(focusGroup());
    const button = group.locator('.turn-running-block > button');
    await expect(button).toBeVisible();
    await expect(button).toContainText('工作中');
    const before = await button.evaluate((node) => {
      const buttonElement = node as HTMLButtonElement;
      const running = buttonElement.querySelector('.turn-running-layer');
      const digest = buttonElement.querySelector('.turn-digest-layer');
      const store = (window as unknown as { __motion: MotionStore }).__motion;
      store.refs = {
        headButton: buttonElement,
        runningLayer: running,
        digestLayer: digest,
      };
      buttonElement.focus();
      return {
        height: buttonElement.getBoundingClientRect().height,
        text: running?.textContent ?? '',
        ariaExpanded: buttonElement.getAttribute('aria-expanded'),
        focused: document.activeElement === buttonElement,
        runningHidden: running?.getAttribute('aria-hidden'),
        digestHidden: digest?.getAttribute('aria-hidden'),
        digestActive: digest?.classList.contains('is-active'),
        runningOpacity: getComputedStyle(running as Element).opacity,
        digestOpacity: getComputedStyle(digest as Element).opacity,
        runningRole: running?.querySelector('.turn-running-label')?.getAttribute('role'),
        runningLive: running?.querySelector('.turn-running-label')?.getAttribute('aria-live'),
        digestRole: digest?.querySelector('[role="status"]')?.getAttribute('role') ?? null,
      };
    });
    expect(before.height).toBe(33);
    expect(before.text).toContain('工作中');
    expect(before.focused).toBe(true);
    expect(before.runningHidden).toBeNull();
    expect(before.digestHidden).toBe('true');
    expect(before.digestActive).toBe(false);
    expect(before.runningOpacity).toBe('1');
    expect(before.digestOpacity).toBe('0');
    expect(before.runningRole).toBe('status');
    expect(before.runningLive).toBe('polite');
    expect(before.digestRole).toBeNull();
    const runningLayout = await headerLayout(page);
    expect(runningLayout.height).toBe(33);
    expect(runningLayout.caretGap).toBeGreaterThanOrEqual(4);
    expect(runningLayout.caretGap).toBeLessThanOrEqual(24);
    expect(runningLayout.rowGap).toBeGreaterThan(120);
    expect(runningLayout.buttonScrollWidth).toBeLessThanOrEqual(runningLayout.buttonClientWidth);
    expect(runningLayout.docScrollWidth).toBeLessThanOrEqual(runningLayout.viewportWidth);
    expect(runningLayout.caretWithinButton).toBe(true);

    await resetMotion(page);
    mock.send({ type: 'turn_end', runId: RUN_ID, sessionId: SESSION_ID, durationMs: 4200 });
    await expect(button).toHaveClass(/turn-digest/);
    await expect(button.locator('.turn-digest-layer')).toHaveClass(/is-active/);

    // The leaving snapshot is taken by the mutation observer in the commit
    // that starts the handoff, before the 150ms timer clears it.
    await expect.poll(async () => (await motionState(page)).leave !== undefined, { timeout: 2_000 }).toBe(true);
    const during = await motionState(page);
    expect(during.leave).toBeDefined();
    const leave = during.leave!;
    expect(leave.sameButton).toBe(true);
    expect(leave.sameLayers).toBe(true);
    expect(leave.text.trim().length).toBeGreaterThan(0);
    expect(leave.text).toContain('工作中');
    expect(leave.runningAriaHidden).toBe('true');
    expect(leave.digestAriaHidden).toBeNull();
    expect(leave.digestActive).toBe(true);
    expect(leave.liveRegions).toBe(0);
    expect(leave.height).toBe(33);
    expect(leave.focused).toBe(true);
    expect(leave.runningAnimations).toContain('opacity');
    expect(leave.digestAnimations).toContain('opacity');
    // Transition may start at 1 or 0 and progress; either way it is a real
    // in-flight opacity transition, not a missing style.
    expect([leave.runningOpacity, leave.digestOpacity].every((value) => value !== '')).toBe(true);
    expect(leave.layout.layerClass).toContain('turn-digest-layer');
    expect(leave.layout.height).toBe(33);
    expect(leave.layout.caretGap).toBeGreaterThanOrEqual(4);
    expect(leave.layout.caretGap).toBeLessThanOrEqual(24);
    expect(leave.layout.rowGap).toBeGreaterThan(120);
    expect(leave.layout.buttonScrollWidth).toBeLessThanOrEqual(leave.layout.buttonClientWidth);
    expect(leave.layout.docScrollWidth).toBeLessThanOrEqual(leave.layout.viewportWidth);
    expect(leave.layout.caretWithinButton).toBe(true);
    expect(leave.text).not.toBe('');

    // The same button, layers and caret survive; the timer clears leaving and
    // the running content but leaves the digest in place.
    await expect.poll(async () => (await motionState(page)).headerCleared !== undefined, { timeout: 2_000 }).toBe(true);
    const after = await motionState(page);
    const cleared = after.headerCleared!;
    expect(cleared.sameButton).toBe(true);
    expect(cleared.sameLayers).toBe(true);
    expect(cleared.runningText).toBe('');
    expect(cleared.runningAriaHidden).toBe('true');
    expect(cleared.digestAriaHidden).toBeNull();
    expect(cleared.digestActive).toBe(true);
    expect(cleared.liveRegions).toBe(0);
    expect(cleared.height).toBe(33);
    expect(cleared.focused).toBe(true);
    expect(cleared.ts - leave.ts).toBeGreaterThanOrEqual(100);
    expect(cleared.layout.layerClass).toContain('turn-digest-layer');
    expect(cleared.layout.height).toBe(33);
    expect(cleared.layout.caretGap).toBeGreaterThanOrEqual(4);
    expect(cleared.layout.caretGap).toBeLessThanOrEqual(24);
    expect(cleared.layout.rowGap).toBeGreaterThan(120);
    expect(cleared.layout.buttonScrollWidth).toBeLessThanOrEqual(cleared.layout.buttonClientWidth);
    expect(cleared.layout.docScrollWidth).toBeLessThanOrEqual(cleared.layout.viewportWidth);
    expect(cleared.layout.caretWithinButton).toBe(true);
    // The handoff window and the cleaned-up digest share the same geometry;
    // clearing the running snapshot must not move the caret.
    expect(Math.abs(cleared.layout.caretCenter! - leave.layout.caretCenter!)).toBeLessThanOrEqual(
      CARET_HANDOFF_TOLERANCE,
    );
    expect(Math.abs(cleared.layout.layersWidth! - leave.layout.layersWidth!)).toBeLessThanOrEqual(0.5);
    await expect(button).toContainText('已完成');
    await expect(button).toBeFocused();
    await expect(button).toHaveAttribute('aria-expanded', 'false');
    const digestLayout = await headerLayout(page);
    for (const [state, layout] of [
      ['running', runningLayout],
      ['digest', digestLayout],
    ] as const) {
      expect(layout.height, state).toBe(33);
      // The shared caret follows the visible status text (the button's 6px
      // gap), rather than being pushed to the far right of the whole row.
      expect(layout.caretGap, state).toBeGreaterThanOrEqual(4);
      expect(layout.caretGap, state).toBeLessThanOrEqual(24);
      expect(layout.rowGap, state).toBeGreaterThan(120);
      expect(layout.buttonScrollWidth, state).toBeLessThanOrEqual(layout.buttonClientWidth);
      expect(layout.docScrollWidth, state).toBeLessThanOrEqual(layout.viewportWidth);
      expect(layout.caretWithinButton, state).toBe(true);
    }
    expect(errors.filter((line) => !/Failed to load resource/.test(line))).toEqual([]);
    await page.screenshot({ path: path.join(artifacts, 'conversation-motion-digest.png') });
  });

  test('the header caret follows the digest while an external-source snapshot fades', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await installMotionRecorder(page);
    const sessionId = SESSION_IDS.group;
    const control = await mockExternalControl(page, sessionId, externalControl('running'));
    const mock = await installSocket(page, []);
    await openSession(page, sessionId);
    const group = page
      .locator('.focus-group')
      .filter({ has: page.locator('.turn-running-block') })
      .last();
    const button = group.locator('.turn-running-block > button');
    await expect(button).toBeVisible();
    await expect(button).toHaveClass(/turn-running/);
    await expect(button).toContainText('工作中');
    await expect(button.locator('.turn-running-source')).toHaveText('由 外部会话 发起');
    const before = await button.evaluate((node) => {
      const buttonElement = node as HTMLButtonElement;
      const running = buttonElement.querySelector('.turn-running-layer');
      const digest = buttonElement.querySelector('.turn-digest-layer');
      const store = (window as unknown as { __motion: MotionStore }).__motion;
      store.refs = { headButton: buttonElement, runningLayer: running, digestLayer: digest };
      buttonElement.focus();
      return {
        height: buttonElement.getBoundingClientRect().height,
        focused: document.activeElement === buttonElement,
        runningHidden: running?.getAttribute('aria-hidden'),
        digestHidden: digest?.getAttribute('aria-hidden'),
        runningRole: running?.querySelector('.turn-running-label')?.getAttribute('role') ?? null,
      };
    });
    expect(before.height).toBe(33);
    expect(before.focused).toBe(true);
    expect(before.runningHidden).toBeNull();
    expect(before.digestHidden).toBe('true');
    expect(before.runningRole).toBe('status');
    const runningLayout = await headerLayoutFor(group);
    expect(runningLayout.height).toBe(33);
    expect(runningLayout.caretGap).toBeGreaterThanOrEqual(4);
    expect(runningLayout.caretGap).toBeLessThanOrEqual(24);
    expect(runningLayout.rowGap).toBeGreaterThan(100);
    expect(runningLayout.buttonScrollWidth).toBeLessThanOrEqual(runningLayout.buttonClientWidth);
    expect(runningLayout.docScrollWidth).toBeLessThanOrEqual(runningLayout.viewportWidth);

    await resetMotion(page);
    // The external writer lets go of its active turn but still holds the
    // session (idle); the composer stays absent, so the focused header control
    // is the only interaction and must keep focus across the handoff.
    control.control = externalControl('idle', 'e2e-control-2');
    mock.send({ type: 'sessions_changed', revision: 0, ids: [sessionId] });
    await expect(button).toHaveClass(/turn-digest/);
    await expect(button.locator('.turn-digest-layer')).toHaveClass(/is-active/);
    await expect.poll(async () => (await motionState(page)).leave !== undefined, { timeout: 2_000 }).toBe(true);
    const during = await motionState(page);
    const leave = during.leave!;
    expect(leave.sameButton).toBe(true);
    expect(leave.sameLayers).toBe(true);
    expect(leave.text.trim().length).toBeGreaterThan(0);
    expect(leave.text).toContain('由 外部会话 发起');
    expect(leave.runningAriaHidden).toBe('true');
    expect(leave.digestAriaHidden).toBeNull();
    expect(leave.digestActive).toBe(true);
    expect(leave.liveRegions).toBe(0);
    expect(leave.height).toBe(33);
    expect(leave.focused).toBe(true);
    expect(leave.layout.layerClass).toContain('turn-digest-layer');
    expect(leave.layout.height).toBe(33);
    // The digest is visible now; the fading running snapshot is wider, so the
    // caret must already sit beside the digest rather than the old width.
    expect(leave.layout.caretGap).toBeGreaterThanOrEqual(4);
    expect(leave.layout.caretGap).toBeLessThanOrEqual(24);
    expect(leave.layout.rowGap).toBeGreaterThan(100);
    expect(leave.layout.buttonScrollWidth).toBeLessThanOrEqual(leave.layout.buttonClientWidth);
    expect(leave.layout.docScrollWidth).toBeLessThanOrEqual(leave.layout.viewportWidth);
    expect(leave.layout.runningRight).toBeLessThanOrEqual(leave.layout.caretLeft ?? Number.POSITIVE_INFINITY);
    expect(leave.layout.runningWidth ?? 0).toBeLessThanOrEqual((leave.layout.layersWidth ?? 0) + 0.5);
    await expect.poll(async () => (await motionState(page)).headerCleared !== undefined, { timeout: 2_000 }).toBe(true);
    const after = await motionState(page);
    const cleared = after.headerCleared!;
    expect(cleared.sameButton).toBe(true);
    expect(cleared.sameLayers).toBe(true);
    expect(cleared.runningText).toBe('');
    expect(cleared.height).toBe(33);
    expect(cleared.focused).toBe(true);
    expect(cleared.ts - leave.ts).toBeGreaterThanOrEqual(100);
    expect(cleared.layout.caretGap).toBeGreaterThanOrEqual(4);
    expect(cleared.layout.caretGap).toBeLessThanOrEqual(24);
    expect(cleared.layout.rowGap).toBeGreaterThan(100);
    expect(Math.abs(cleared.layout.caretCenter! - leave.layout.caretCenter!)).toBeLessThanOrEqual(
      CARET_HANDOFF_TOLERANCE,
    );
    expect(cleared.layout.buttonScrollWidth).toBeLessThanOrEqual(cleared.layout.buttonClientWidth);
    expect(cleared.layout.docScrollWidth).toBeLessThanOrEqual(cleared.layout.viewportWidth);
    await expect(button).toBeFocused();
    await expect(button).toContainText('已完成');
    await page.screenshot({ path: path.join(artifacts, 'conversation-motion-source-digest.png') });
    expect(errors.filter((line) => !/Failed to load resource/.test(line))).toEqual([]);
  });

  test('a frozen waiting header hands off to the digest without moving the caret', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await installMotionRecorder(page);
    const frozenTasks = [makeTask('task-frozen', 'running', '等待中的后台任务')];
    const mock = await installSocket(page, [liveSnapshot({ paused: true, tasks: frozenTasks, turnActiveMs: 62_000 })]);
    await openSession(page);
    const group = page.locator(focusGroup());
    const button = group.locator('.turn-running-block > button');
    await expect(button).toBeVisible();
    await expect(button).toHaveClass(/turn-running/);
    await expect(button).toContainText('等待后台任务');
    await expect(button).toContainText('已工作 1分02秒');
    const before = await button.evaluate((node) => {
      const buttonElement = node as HTMLButtonElement;
      const running = buttonElement.querySelector('.turn-running-layer');
      const digest = buttonElement.querySelector('.turn-digest-layer');
      const store = (window as unknown as { __motion: MotionStore }).__motion;
      store.refs = { headButton: buttonElement, runningLayer: running, digestLayer: digest };
      buttonElement.focus();
      return {
        height: buttonElement.getBoundingClientRect().height,
        focused: document.activeElement === buttonElement,
        runningHidden: running?.getAttribute('aria-hidden'),
        digestHidden: digest?.getAttribute('aria-hidden'),
        digestActive: digest?.classList.contains('is-active'),
        runningRole: running?.querySelector('.turn-running-label')?.getAttribute('role') ?? null,
        workedRole: running?.querySelector('.message-worked')?.getAttribute('role') ?? null,
      };
    });
    expect(before.height).toBe(33);
    expect(before.focused).toBe(true);
    expect(before.runningHidden).toBeNull();
    expect(before.digestHidden).toBe('true');
    expect(before.digestActive).toBe(false);
    expect(before.runningRole).toBe('status');
    expect(before.workedRole).toBeNull();
    const runningLayout = await headerLayout(page);
    expect(runningLayout.height).toBe(33);
    expect(runningLayout.caretGap).toBeGreaterThanOrEqual(4);
    expect(runningLayout.caretGap).toBeLessThanOrEqual(24);
    expect(runningLayout.rowGap).toBeGreaterThan(100);
    expect(runningLayout.buttonScrollWidth).toBeLessThanOrEqual(runningLayout.buttonClientWidth);
    expect(runningLayout.docScrollWidth).toBeLessThanOrEqual(runningLayout.viewportWidth);

    await resetMotion(page);
    mock.send({ type: 'turn_end', runId: RUN_ID, sessionId: SESSION_ID, durationMs: 62_000 });
    await expect(button).toHaveClass(/turn-digest/);
    await expect(button.locator('.turn-digest-layer')).toHaveClass(/is-active/);
    await expect.poll(async () => (await motionState(page)).leave !== undefined, { timeout: 2_000 }).toBe(true);
    const during = await motionState(page);
    const leave = during.leave!;
    expect(leave.sameButton).toBe(true);
    expect(leave.sameLayers).toBe(true);
    expect(leave.text.trim().length).toBeGreaterThan(0);
    expect(leave.text).toContain('等待后台任务');
    expect(leave.text).toContain('已工作 1分02秒');
    expect(leave.runningAriaHidden).toBe('true');
    expect(leave.digestAriaHidden).toBeNull();
    expect(leave.digestActive).toBe(true);
    expect(leave.liveRegions).toBe(0);
    expect(leave.height).toBe(33);
    expect(leave.focused).toBe(true);
    expect(leave.runningAnimations).toContain('opacity');
    expect(leave.digestAnimations).toContain('opacity');
    expect(leave.layout.layerClass).toContain('turn-digest-layer');
    expect(leave.layout.height).toBe(33);
    expect(leave.layout.caretGap).toBeGreaterThanOrEqual(4);
    expect(leave.layout.caretGap).toBeLessThanOrEqual(24);
    expect(leave.layout.rowGap).toBeGreaterThan(100);
    expect(leave.layout.buttonScrollWidth).toBeLessThanOrEqual(leave.layout.buttonClientWidth);
    expect(leave.layout.docScrollWidth).toBeLessThanOrEqual(leave.layout.viewportWidth);
    expect(leave.layout.caretWithinButton).toBe(true);
    expect(leave.layout.runningRight).toBeLessThanOrEqual(leave.layout.caretLeft ?? Number.POSITIVE_INFINITY);
    expect(leave.layout.runningWidth ?? 0).toBeLessThanOrEqual((leave.layout.layersWidth ?? 0) + 0.5);

    await expect.poll(async () => (await motionState(page)).headerCleared !== undefined, { timeout: 2_000 }).toBe(true);
    const after = await motionState(page);
    const cleared = after.headerCleared!;
    expect(cleared.sameButton).toBe(true);
    expect(cleared.sameLayers).toBe(true);
    expect(cleared.runningText).toBe('');
    expect(cleared.runningAriaHidden).toBe('true');
    expect(cleared.digestAriaHidden).toBeNull();
    expect(cleared.digestActive).toBe(true);
    expect(cleared.liveRegions).toBe(0);
    expect(cleared.height).toBe(33);
    expect(cleared.focused).toBe(true);
    expect(cleared.ts - leave.ts).toBeGreaterThanOrEqual(100);
    expect(cleared.layout.caretGap).toBeGreaterThanOrEqual(4);
    expect(cleared.layout.caretGap).toBeLessThanOrEqual(24);
    expect(cleared.layout.rowGap).toBeGreaterThan(100);
    expect(Math.abs(cleared.layout.caretCenter! - leave.layout.caretCenter!)).toBeLessThanOrEqual(
      CARET_HANDOFF_TOLERANCE,
    );
    expect(Math.abs(cleared.layout.layersWidth! - leave.layout.layersWidth!)).toBeLessThanOrEqual(0.5);
    expect(cleared.layout.buttonScrollWidth).toBeLessThanOrEqual(cleared.layout.buttonClientWidth);
    expect(cleared.layout.docScrollWidth).toBeLessThanOrEqual(cleared.layout.viewportWidth);
    await expect(button).toBeFocused();
    await expect(button).toContainText('已完成 1分02秒');
    await page.screenshot({ path: path.join(artifacts, 'conversation-motion-frozen-digest.png') });
    expect(errors.filter((line) => !/Failed to load resource/.test(line))).toEqual([]);
  });

  test('narrow headers truncate long status text and the leaving layer stays inside', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await installMotionRecorder(page);
    const sessionId = SESSION_IDS.group;
    const control = await mockExternalControl(page, sessionId, externalControl('running'));
    const mock = await installSocket(page, []);
    await page.setViewportSize({ width: 390, height: 800 });
    await openSession(page, sessionId);
    const group = page
      .locator('.focus-group')
      .filter({ has: page.locator('.turn-running-block') })
      .last();
    const button = group.locator('.turn-running-block > button');
    await expect(button).toHaveClass(/turn-running/);
    await expect(button).toContainText('工作中');
    await expect(button.locator('.turn-running-source')).toHaveText('由 外部会话 发起');

    const textClipping = (target: typeof button) =>
      target.evaluate((node) => {
        const elements = [
          ...node.querySelectorAll<HTMLElement>(
            '.turn-running-label, .turn-running-source, .message-worked, .turn-digest-label',
          ),
        ];
        return elements
          .filter((element) => element.getClientRects().length > 0 && element.clientWidth > 0)
          .map((element) => ({
            className: element.className,
            text: element.textContent ?? '',
            scrollWidth: element.scrollWidth,
            clientWidth: element.clientWidth,
          }));
      });

    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 800 });
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          }),
      );
      const layout = await headerLayoutFor(group);
      expect(layout.height, String(width)).toBe(33);
      expect(layout.runningPosition, String(width)).toBe('static');
      expect(layout.digestPosition, String(width)).toBe('absolute');
      expect(layout.layersGap, String(width)).toBeGreaterThanOrEqual(4);
      expect(layout.layersGap, String(width)).toBeLessThanOrEqual(24);
      expect(layout.rowGap, String(width)).toBeGreaterThanOrEqual(0);
      expect(layout.caretWithinButton, String(width)).toBe(true);
      expect(layout.buttonScrollWidth, String(width)).toBeLessThanOrEqual(layout.buttonClientWidth);
      expect(layout.docScrollWidth, String(width)).toBeLessThanOrEqual(layout.viewportWidth);
      const clipped = await textClipping(button);
      if (width === 390) {
        // Without the old rail the 390px chat keeps the whole status row.
        expect(
          clipped.every((entry) => entry.scrollWidth <= entry.clientWidth + 0.5),
          `width ${width} should fit every status segment`,
        ).toBe(true);
      } else {
        expect(
          clipped.some((entry) => entry.scrollWidth > entry.clientWidth + 0.5),
          `width ${width} should truncate at least one status segment`,
        ).toBe(true);
      }
    }

    await button.evaluate((node) => {
      const buttonElement = node as HTMLButtonElement;
      const running = buttonElement.querySelector('.turn-running-layer');
      const digest = buttonElement.querySelector('.turn-digest-layer');
      const store = (window as unknown as { __motion: MotionStore }).__motion;
      store.refs = { headButton: buttonElement, runningLayer: running, digestLayer: digest };
      buttonElement.focus();
    });
    expect(await button.evaluate((node) => document.activeElement === node)).toBe(true);
    await resetMotion(page);
    control.control = externalControl('idle', 'e2e-control-2');
    mock.send({ type: 'sessions_changed', revision: 0, ids: [sessionId] });
    await expect(button).toHaveClass(/turn-digest/);
    await expect(button.locator('.turn-digest-layer')).toHaveClass(/is-active/);
    await expect.poll(async () => (await motionState(page)).leave !== undefined, { timeout: 2_000 }).toBe(true);
    const during = await motionState(page);
    const leave = during.leave!;
    expect(leave.sameButton).toBe(true);
    expect(leave.sameLayers).toBe(true);
    expect(leave.focused).toBe(true);
    expect(leave.layout.height).toBe(33);
    expect(leave.layout.layerClass).toContain('turn-digest-layer');
    expect(leave.layout.digestPosition).toBe('static');
    expect(leave.layout.runningPosition).toBe('absolute');
    expect(leave.layout.runningOverflow).toBe('hidden');
    expect(leave.layout.digestOverflow).toBe('hidden');
    expect(leave.layout.runningWidth ?? 0).toBeLessThanOrEqual((leave.layout.layersWidth ?? 0) + 0.5);
    expect(leave.layout.runningRight ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
      leave.layout.caretLeft ?? Number.NEGATIVE_INFINITY,
    );
    expect(leave.layout.runningScrollWidth ?? 0).toBeGreaterThan(leave.layout.runningClientWidth ?? 0);
    expect(leave.layout.layersGap ?? Number.POSITIVE_INFINITY).toBeGreaterThanOrEqual(4);
    expect(leave.layout.layersGap ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(24);
    expect(leave.layout.caretWithinButton).toBe(true);
    expect(leave.layout.buttonScrollWidth).toBeLessThanOrEqual(leave.layout.buttonClientWidth);
    expect(leave.layout.docScrollWidth).toBeLessThanOrEqual(leave.layout.viewportWidth);

    await expect.poll(async () => (await motionState(page)).headerCleared !== undefined, { timeout: 2_000 }).toBe(true);
    const after = await motionState(page);
    const cleared = after.headerCleared!;
    expect(cleared.layout.height).toBe(33);
    expect(cleared.layout.caretWithinButton).toBe(true);
    expect(cleared.layout.layerClass).toContain('turn-digest-layer');
    expect(cleared.layout.digestPosition).toBe('static');
    expect(cleared.layout.runningPosition).toBe('absolute');
    expect(Math.abs(cleared.layout.caretCenter! - leave.layout.caretCenter!)).toBeLessThanOrEqual(
      CARET_HANDOFF_TOLERANCE,
    );
    expect(Math.abs(cleared.layout.layersWidth! - leave.layout.layersWidth!)).toBeLessThanOrEqual(0.5);
    expect(cleared.layout.buttonScrollWidth).toBeLessThanOrEqual(cleared.layout.buttonClientWidth);
    expect(cleared.layout.docScrollWidth).toBeLessThanOrEqual(cleared.layout.viewportWidth);
    await expect(button).toBeFocused();
    expect(errors.filter((line) => !/Failed to load resource/.test(line))).toEqual([]);
  });

  test('an aborted turn renders one static 33px digest row without a caret', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await installMotionRecorder(page);
    const mock = await installSocket(page, [liveSnapshot()]);
    await openSession(page);
    const group = page.locator(focusGroup());
    const button = group.locator('.turn-running-block > button');
    await expect(button).toContainText('工作中');
    expect(await button.evaluate((node) => node.getBoundingClientRect().height)).toBe(33);
    mock.send({ type: 'turn_end', runId: RUN_ID, sessionId: SESSION_ID, durationMs: 4200, aborted: true });
    await expect(button).toHaveClass(/turn-digest/);
    await expect(button).toHaveClass(/static/);
    await expect(button).toContainText('已取消 4秒');
    const staticDigest = await button.evaluate((node) => {
      const buttonElement = node as HTMLElement;
      const style = getComputedStyle(buttonElement);
      return {
        height: buttonElement.getBoundingClientRect().height,
        caret: buttonElement.querySelector('.turn-head-caret') !== null,
        ariaExpanded: buttonElement.getAttribute('aria-expanded'),
        tabIndex: buttonElement.getAttribute('tabindex'),
        scrollWidth: buttonElement.scrollWidth,
        clientWidth: buttonElement.clientWidth,
        cursor: style.cursor,
      };
    });
    expect(staticDigest.height).toBe(33);
    expect(staticDigest.caret).toBe(false);
    expect(staticDigest.ariaExpanded).toBeNull();
    expect(staticDigest.tabIndex).toBe('-1');
    expect(staticDigest.scrollWidth).toBeLessThanOrEqual(staticDigest.clientWidth);
    expect(errors.filter((line) => !/Failed to load resource/.test(line))).toEqual([]);
  });

  test('a plain external reply renders a static 33px running row without a caret', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await installMotionRecorder(page);
    const external = SESSION_IDS.pinnedOne;
    await mockExternalControl(page, external, externalControl('running'));
    await installSocket(page, []);
    await openSession(page, external);
    const group = page.locator('.focus-group.live').last();
    const button = group.locator('.turn-running-block > button');
    await expect(button).toHaveClass(/turn-running/);
    await expect(button).toHaveClass(/static/);
    await expect(button).toContainText('工作中');
    await expect(button.locator('.turn-running-source')).toHaveText('由 外部会话 发起');
    const staticRunning = await button.evaluate((node) => {
      const buttonElement = node as HTMLElement;
      return {
        height: buttonElement.getBoundingClientRect().height,
        caret: buttonElement.querySelector('.turn-head-caret') !== null,
        ariaExpanded: buttonElement.getAttribute('aria-expanded'),
        tabIndex: buttonElement.getAttribute('tabindex'),
        scrollWidth: buttonElement.scrollWidth,
        clientWidth: buttonElement.clientWidth,
        docScrollWidth: document.documentElement.scrollWidth,
        viewportWidth: window.innerWidth,
      };
    });
    expect(staticRunning.height).toBe(33);
    expect(staticRunning.caret).toBe(false);
    expect(staticRunning.ariaExpanded).toBeNull();
    expect(staticRunning.tabIndex).toBe('-1');
    expect(staticRunning.scrollWidth).toBeLessThanOrEqual(staticRunning.clientWidth);
    expect(staticRunning.docScrollWidth).toBeLessThanOrEqual(staticRunning.viewportWidth);
    expect(errors.filter((line) => !/Failed to load resource/.test(line))).toEqual([]);
  });

  test('the header flips to digest without a leaving frame under reduced motion', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await installMotionRecorder(page);
    const mock = await installSocket(page, [liveSnapshot()]);
    await openSession(page);
    const group = page.locator(focusGroup());
    const button = group.locator('.turn-running-block > button');
    await expect(button).toContainText('工作中');
    const before = await button.evaluate((node) => {
      const buttonElement = node as HTMLButtonElement;
      const running = buttonElement.querySelector('.turn-running-layer');
      const digest = buttonElement.querySelector('.turn-digest-layer');
      const store = (window as unknown as { __motion: MotionStore }).__motion;
      store.refs = { headButton: buttonElement, runningLayer: running, digestLayer: digest };
      buttonElement.focus();
      return {
        height: buttonElement.getBoundingClientRect().height,
        focused: document.activeElement === buttonElement,
        runningTransition: running ? getComputedStyle(running).transitionDuration : null,
        digestTransition: digest ? getComputedStyle(digest).transitionDuration : null,
      };
    });
    expect(before.height).toBe(33);
    expect(before.focused).toBe(true);
    expect(before.runningTransition).toBe('0s');
    expect(before.digestTransition).toBe('0s');
    await resetMotion(page);
    mock.send({ type: 'turn_end', runId: RUN_ID, sessionId: SESSION_ID, durationMs: 4200 });
    await expect(button).toHaveClass(/turn-digest/);
    await expect(button.locator('.turn-digest-layer')).toHaveClass(/is-active/);
    const after = await button.evaluate((node) => {
      const buttonElement = node as HTMLElement;
      const running = buttonElement.querySelector('.turn-running-layer');
      const digest = buttonElement.querySelector('.turn-digest-layer');
      return {
        runningText: running?.textContent ?? '',
        leaving: running?.classList.contains('is-leaving') ?? false,
        height: buttonElement.getBoundingClientRect().height,
        focused: document.activeElement === buttonElement,
        runningHidden: running?.getAttribute('aria-hidden') ?? null,
        digestHidden: digest?.getAttribute('aria-hidden') ?? null,
        runningOpacity: running ? getComputedStyle(running).opacity : null,
        digestOpacity: digest ? getComputedStyle(digest).opacity : null,
      };
    });
    expect(after.runningText).toBe('');
    expect(after.leaving).toBe(false);
    expect(after.height).toBe(33);
    expect(after.focused).toBe(true);
    expect(after.runningHidden).toBe('true');
    expect(after.digestHidden).toBeNull();
    expect(after.runningOpacity).toBe('0');
    expect(after.digestOpacity).toBe('1');
    await expect(button).toContainText('已完成');
    await page.waitForTimeout(220);
    const state = await motionState(page);
    expect(state.leave).toBeUndefined();
    expect(state.headerCleared).toBeUndefined();
    expect(
      state.events.filter((event) => /turn-head|turn-running-layer|turn-digest-layer/.test(event.target.className)),
    ).toEqual([]);
    expect(
      state.mutations.filter(
        (mutation) => mutation.className?.includes('is-leaving') || mutation.oldValue?.includes('is-leaving'),
      ),
    ).toEqual([]);
    expect((await button.evaluate((node) => node.querySelector('.turn-running-layer')?.textContent ?? '')).trim()).toBe(
      '',
    );
    expect(errors.filter((line) => !/Failed to load resource/.test(line))).toEqual([]);
  });

  test('tasks that were seen running settle once and only once', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    const tasks = [makeTask('task-fail', 'running', '失败命令'), makeTask('task-done', 'running', '完成命令')];
    await installMotionRecorder(page);
    const mock = await installSocket(page, [liveSnapshot({ tasks })]);
    await openSession(page);
    await expect(page.locator('.task-pill')).toHaveText('2');
    await page.locator('.task-pill').click();
    const sidebar = page.locator('.right-sidebar');
    await expect(sidebar).toContainText('失败命令');
    await expect(sidebar).toContainText('完成命令');
    await expect(sidebar.locator('.process-row.is-settling')).toHaveCount(0);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    );
    let state = await motionState(page);
    expect(state.events.filter((event) => event.kind === 'animationstart' && event.name === 'task-settle')).toEqual([]);
    expect(state.mutations.filter((mutation) => mutation.className?.includes('is-settling'))).toEqual([]);

    // Catch the first painted frame of the settled rows as well as the exact
    // animation starts; the row must already carry its class and animation.
    await page.evaluate(() => {
      const w = window as unknown as {
        __taskFirstFrame?: Promise<unknown>;
      };
      const started = performance.now();
      w.__taskFirstFrame = new Promise((resolve) => {
        const tick = () => {
          const rows = [...document.querySelectorAll<HTMLElement>('.process-list .process-row')];
          const settled = rows.filter((row) => row.dataset.processStatus !== 'running');
          if (settled.length >= 2) {
            resolve({
              ts: performance.now(),
              rows: rows.map((row) => {
                const status = row.querySelector<HTMLElement>('.process-status');
                const kind = row.querySelector<HTMLElement>('.process-kind');
                return {
                  taskId: row.closest<HTMLElement>('[data-task-id]')?.dataset.taskId ?? null,
                  className: row.className,
                  status: row.dataset.processStatus,
                  statusAnimation: status ? getComputedStyle(status).animationName : null,
                  kindAnimation: kind ? getComputedStyle(kind).animationName : null,
                };
              }),
            });
            return;
          }
          if (performance.now() - started > 3_000) {
            resolve({ timeout: true });
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
    });
    await resetMotion(page);
    const terminal = tasks.map((task) =>
      task.taskId === 'task-fail'
        ? { ...task, status: 'failed' as const, exitCode: 1, endedAt: isoNow() }
        : { ...task, status: 'completed' as const, exitCode: 0, endedAt: isoNow() },
    );
    mock.send({ type: 'background_tasks', runId: RUN_ID, sessionId: SESSION_ID, tasks: terminal });
    // An unrelated inventory update arrives while the 150ms timers are pending;
    // it must not cancel them and leave the settle class behind.
    mock.send({
      type: 'background_tasks',
      runId: RUN_ID,
      sessionId: SESSION_ID,
      tasks: [...terminal, makeTask('task-other', 'running', '另一个命令')],
    });
    const firstFrame = (await page.evaluate(
      () => (window as unknown as { __taskFirstFrame: Promise<unknown> }).__taskFirstFrame,
    )) as {
      timeout?: true;
      ts: number;
      rows: Array<{
        taskId: string | null;
        className: string;
        status: string;
        statusAnimation: string | null;
        kindAnimation: string | null;
      }>;
    };
    expect(firstFrame.timeout).toBeUndefined();
    const failedRow = firstFrame.rows.find((row) => row.taskId === 'task-fail');
    const doneRow = firstFrame.rows.find((row) => row.taskId === 'task-done');
    expect(failedRow).toMatchObject({ status: 'failed', statusAnimation: 'task-settle' });
    expect(failedRow?.className).toContain('is-settling');
    expect(doneRow).toMatchObject({ status: 'completed', kindAnimation: 'task-settle' });
    expect(doneRow?.className).toContain('is-settling');

    await expect
      .poll(
        async () => {
          const current = await motionState(page);
          return current.events.filter((event) => event.kind === 'animationstart' && event.name === 'task-settle');
        },
        { timeout: 2_000 },
      )
      .toHaveLength(2);
    state = await motionState(page);
    const starts = state.events.filter((event) => event.kind === 'animationstart' && event.name === 'task-settle');
    expect(starts).toHaveLength(2);
    expect(starts.map((event) => `${event.target.taskId}:${event.target.className}`).sort()).toEqual([
      'task-done:process-kind',
      'task-fail:process-status failed',
    ]);
    // The timers clear both classes despite the unrelated update.
    await expect(sidebar.locator('.process-row.is-settling')).toHaveCount(0, { timeout: 2_000 });
    await expect(sidebar.locator('.process-row[data-process-status="failed"]')).toBeVisible();
    await expect(sidebar.locator('.process-row[data-process-status="completed"]')).toBeVisible();
    expect(errors.filter((line) => !/Failed to load resource/.test(line))).toEqual([]);
    await page.screenshot({ path: path.join(artifacts, 'conversation-motion-tasks.png') });
  });

  test('tasks already terminal never settle across remounts or session switches', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    const shortTasks = [
      makeTask('task-old-fail', 'failed', '旧失败命令'),
      makeTask('task-old-done', 'completed', '旧完成命令'),
      makeTask('task-old-running', 'running', '仍在运行命令'),
    ];
    const pinnedTasks = [
      makeTask('task-pin-fail', 'failed', '置顶失败命令'),
      makeTask('task-pin-done', 'completed', '置顶完成命令'),
      makeTask('task-pin-running', 'running', '置顶运行命令'),
    ];
    await installMotionRecorder(page);
    await installSocket(page, [
      liveSnapshot({ events: [], tasks: shortTasks }),
      liveSnapshot({
        runId: 'e2e-motion-pin-run',
        sessionId: SESSION_IDS.pinnedOne,
        events: [],
        tasks: pinnedTasks,
      }),
    ]);
    await openSession(page);
    await expect(page.locator('.task-pill')).toHaveText('1');
    await page.locator('.task-pill').click();
    const sidebar = page.locator('.right-sidebar');
    await expect(sidebar).toContainText('旧失败命令');
    await expect(sidebar).toContainText('旧完成命令');

    const expectStill = async (label: string) => {
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          }),
      );
      const state = await motionState(page);
      expect(
        state.events.filter((event) => event.kind === 'animationstart' && event.name === 'task-settle'),
        label,
      ).toEqual([]);
      expect(
        state.mutations.filter((mutation) => mutation.className?.includes('is-settling')),
        label,
      ).toEqual([]);
      await expect(sidebar.locator('.process-row.is-settling'), label).toHaveCount(0);
    };

    // Initial mount seeds already terminal tasks without playing the settle.
    await expectStill('initial mount');

    // Switching to another right-sidebar tab unmounts TasksTab; switching back
    // mounts it again and must not replay settle on the same terminal rows.
    await resetMotion(page);
    const tabStrip = page.locator('.right-sidebar > .rsb-tabbar');
    await tabStrip.getByRole('button', { name: '新建标签页' }).click();
    await page.locator('.rsb-new-item').filter({ hasText: '变更' }).click();
    await expect(tabStrip.locator('.rsb-tab.active')).toContainText('变更');
    await expect(sidebar).not.toContainText('旧失败命令');
    await tabStrip.locator('.rsb-tab', { hasText: '后台任务' }).click();
    await expect(sidebar).toContainText('旧失败命令');
    await expectStill('tab remount');

    // A session switch feeds a different terminal list into the same tab.
    await resetMotion(page);
    await page.getByRole('button', { name: '置顶样本一', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(SESSION_IDS.pinnedOne));
    await expect(page.locator('.task-pill')).toHaveText('1');
    if (!(await sidebar.isVisible()) || !(await sidebar.textContent())?.includes('置顶失败命令')) {
      await page.locator('.task-pill').click();
    }
    await expect(sidebar).toContainText('置顶失败命令');
    await expect(sidebar).toContainText('置顶完成命令');
    await expectStill('session switch');

    // A full reload remounts the panel with the same already terminal tasks.
    await resetMotion(page);
    await page.reload();
    await expect(page.locator('.messages')).toBeVisible();
    await expect(page.locator('.task-pill')).toHaveText('1');
    if (!(await sidebar.isVisible()) || !(await sidebar.textContent())?.includes('置顶失败命令')) {
      await page.locator('.task-pill').click();
    }
    await expect(sidebar).toContainText('置顶失败命令');
    await expectStill('reload remount');
    expect(errors.filter((line) => !/Failed to load resource/.test(line))).toEqual([]);
  });

  test('composer Stop exits in place while Send and the upload glyph cross-fade', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await installMotionRecorder(page);
    // Hold the attachment upload so the spinner state stays observable while
    // the transition events are recorded.
    let releaseUpload: (() => void) | null = null;
    const uploadGate = new Promise<void>((resolve) => {
      releaseUpload = resolve;
    });
    await page.route('**/api/attachments*', async (route) => {
      await uploadGate;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          image: { id: 'e2e-upload', url: '/api/attachments/e2e-upload', mediaType: 'image/png', byteLength: 12 },
        }),
      });
    });
    const mock = await installSocket(page);
    await openSession(page);
    const input = page.locator('.composer-input');
    await input.fill('排队消息');
    await expect(input).toContainText('排队消息');
    await expect(page.locator('.composer-right .send-btn:not(.stop)')).toBeVisible();
    await expect(page.locator('.send-btn.stop')).toHaveCount(0);

    // Start a synthetic run: Stop mounts and animates in as its own node.
    await resetMotion(page);
    mock.send({ type: 'run_snapshot', runs: [liveSnapshot({ events: [], tasks: [] })] });
    const stop = page.locator('.send-btn.stop');
    const send = page.locator('.composer-right .send-btn:not(.stop)');
    await expect(stop).toBeVisible();
    await expect(send).toBeVisible();
    await expect
      .poll(async () => {
        const current = await motionState(page);
        return current.events.filter((event) => event.kind === 'animationstart' && event.name === 'send-stop-in')
          .length;
      })
      .toBe(1);

    // Upload turns the single Send button into its spinner layer through CSS
    // opacity transitions only.
    const fileInput = page.locator('.composer input[type="file"]');
    await resetMotion(page);
    await fileInput.setInputFiles([{ name: 'draft.png', mimeType: 'image/png', buffer: Buffer.alloc(12, 1) }]);
    await expect(page.locator('.send-glyph')).toHaveClass(/is-uploading/);
    await expect
      .poll(async () => {
        const current = await motionState(page);
        return current.glyphLog.filter((entry) => entry.uploading).length;
      })
      .toBe(1);
    await expect
      .poll(async () => {
        const current = await motionState(page);
        const entry = current.glyphLog.find((item) => item.uploading);
        return entry?.animations.length ?? 0;
      })
      .toBe(2);
    let state = await motionState(page);
    const toSpinner = state.glyphLog.find((item) => item.uploading)!;
    expect(toSpinner.svgTransition).toContain('opacity');
    expect(toSpinner.spinnerTransition).toContain('opacity');
    expect(toSpinner.animations).toEqual(['opacity', 'opacity']);
    const glyphState = await page.locator('.send-glyph').evaluate((node) => {
      const arrow = node.querySelector('svg');
      const spinner = node.querySelector('.spinner');
      return {
        arrowOpacity: arrow ? getComputedStyle(arrow).opacity : null,
        spinnerOpacity: spinner ? getComputedStyle(spinner).opacity : null,
        spinnerAnimation: spinner ? getComputedStyle(spinner).animationName : null,
      };
    });
    await expect(page.locator('.send-glyph > svg')).toHaveCSS('opacity', '0');
    await expect(page.locator('.send-glyph > .spinner')).toHaveCSS('opacity', '1');
    expect(glyphState.spinnerAnimation).not.toBe('none');
    if (releaseUpload) (releaseUpload as () => void)();
    await expect(page.locator('.send-glyph')).not.toHaveClass(/is-uploading/);
    await expect
      .poll(async () => {
        const current = await motionState(page);
        return current.glyphLog.filter((entry) => !entry.uploading).length;
      })
      .toBe(1);
    await expect
      .poll(async () => {
        const current = await motionState(page);
        const entry = current.glyphLog.find((item) => !item.uploading);
        return entry?.animations.length ?? 0;
      })
      .toBe(2);
    await expect(page.locator('.send-glyph > svg')).toHaveCSS('opacity', '1');
    await expect(page.locator('.send-glyph > .spinner')).toHaveCSS('opacity', '0');
    state = await motionState(page);
    const toArrow = state.glyphLog.find((entry) => !entry.uploading)!;
    expect(toArrow.animations).toEqual(['opacity', 'opacity']);

    // Stop and Send are distinct nodes; focus Stop before the turn ends so the
    // leaving commit must blur it before it becomes aria-hidden.
    const refs = await page.evaluate(() => {
      const store = (window as unknown as { __motion: MotionStore }).__motion;
      const stopButton = document.querySelector('.send-btn.stop');
      const sendButton = document.querySelector('.composer-right .send-btn:not(.stop)');
      store.refs = { ...store.refs, stopButton, sendButton };
      (stopButton as HTMLElement | null)?.focus();
      return {
        distinct: stopButton !== sendButton,
        stopTag: stopButton?.tagName,
        sendTag: sendButton?.tagName,
        stopFocused: document.activeElement === stopButton,
        stopClosestTipAnchor: stopButton?.closest('.ui-tip-anchor') !== null,
        stopHasDisabled: stopButton?.hasAttribute('disabled') ?? null,
      };
    });
    expect(refs).toMatchObject({
      distinct: true,
      stopTag: 'BUTTON',
      sendTag: 'BUTTON',
      stopFocused: true,
      stopClosestTipAnchor: false,
      stopHasDisabled: false,
    });

    await resetMotion(page);
    const sentBefore = mock.sent.length;
    mock.send({ type: 'turn_end', runId: RUN_ID, sessionId: SESSION_ID });
    await expect.poll(async () => (await motionState(page)).stopLeave !== undefined, { timeout: 2_000 }).toBe(true);
    const during = (await motionState(page)).stopLeave!;
    expect(during.sameNode).toBe(true);
    expect(during.isLeaving).toBe(true);
    expect(during.disabledAttr).toBeNull();
    expect(during.ariaDisabled).toBe('true');
    expect(during.ariaHidden).toBe('true');
    expect(during.tabIndex).toBe('-1');
    expect(during.pointerEvents).toBe('none');
    expect(during.activeIsStop).toBe(false);
    expect(during.animations).toContain('send-stop-out');
    // Remove the native disabled prop's absence and same tip anchor requirement.
    expect(refs.stopClosestTipAnchor).toBe(false);

    // Clicking the leaving node (programmatically, since pointer events are
    // off) must not invoke onStop and must not send an abort frame.
    await page.evaluate(() => {
      (document.querySelector('.send-btn.stop') as HTMLElement | null)?.click();
    });
    expect(mock.sent.filter((frame) => frame.type === 'abort')).toEqual([]);
    expect(mock.sent.length).toBe(sentBefore);
    // Send survives the Stop swap as the same node and never inherits the
    // leaving state.
    expect(
      await page.evaluate(() => {
        const store = (window as unknown as { __motion: MotionStore }).__motion;
        const currentSend = document.querySelector('.composer-right .send-btn:not(.stop)');
        const currentStop = document.querySelector('.send-btn.stop');
        return {
          sameSend: currentSend !== null && currentSend === store.refs?.sendButton,
          sendLeaving: currentSend?.classList.contains('is-leaving') ?? false,
          sameStop: currentStop !== null && currentStop === store.refs?.stopButton,
        };
      }),
    ).toEqual({ sameSend: true, sendLeaving: false, sameStop: true });

    await expect.poll(async () => (await motionState(page)).stopRemoved !== undefined, { timeout: 2_000 }).toBe(true);
    const removed = (await motionState(page)).stopRemoved!;
    expect(removed.connected).toBe(false);
    await expect(page.locator('.send-btn.stop')).toHaveCount(0);
    await expect(send).toBeVisible();
    expect(errors.filter((line) => !/Failed to load resource/.test(line))).toEqual([]);
    await page.screenshot({ path: path.join(artifacts, 'conversation-motion-composer.png') });
  });
});

test.describe('with reduced motion', () => {
  test.use({ reducedMotion: 'reduce' });

  test('no enter, header exit, settle, or stop animation runs under reduced motion', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    const tasks = [makeTask('task-reduce-fail', 'running', '减少动效命令')];
    await installMotionRecorder(page);
    const mock = await installSocket(page, [liveSnapshot({ tasks })]);
    await openSession(page);
    const group = page.locator(focusGroup());
    await expect(group.locator('.turn-running')).toBeVisible();
    await expect(group.locator('.turn-segment .turn-tool').first()).toBeVisible();

    // Streaming: a new row arrives without a class, animation start, or any
    // transition.
    mock.send({
      type: 'block_started',
      runId: RUN_ID,
      itemId: 'e2e-live-a1',
      blockId: 'e2e-live-a1:1',
      block: toolBlock('tool-live-reduce', 'echo reduced'),
    });
    const newRow = group.locator('.turn-tool[data-timeline-key="t:e2e-live-a1:1"]');
    await expect(newRow).toBeVisible();
    await expect(newRow).not.toHaveClass(/turn-enter/);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    );
    let state = await motionState(page);
    expect(state.events.filter((event) => event.name === 'turn-enter')).toEqual([]);
    expect(state.mutations.filter((mutation) => mutation.className?.includes('turn-enter'))).toEqual([]);

    // Tasks: terminal transition carries no class or animation; a mounted
    // panel never replays it.
    await page.locator('.task-pill').click();
    const sidebar = page.locator('.right-sidebar');
    await expect(sidebar).toContainText('减少动效命令');
    await resetMotion(page);
    mock.send({
      type: 'background_tasks',
      runId: RUN_ID,
      sessionId: SESSION_ID,
      tasks: [{ ...tasks[0]!, status: 'completed', exitCode: 0, endedAt: isoNow() }],
    });
    await expect(sidebar.locator('.process-row[data-process-status="completed"]')).toBeVisible();
    await expect(sidebar.locator('.process-row.is-settling')).toHaveCount(0);
    await page.waitForTimeout(220);
    await expect(sidebar.locator('.process-row.is-settling')).toHaveCount(0);
    state = await motionState(page);
    expect(state.events.filter((event) => event.name === 'task-settle')).toEqual([]);
    expect(state.mutations.filter((mutation) => mutation.className?.includes('is-settling'))).toEqual([]);
    await page.getByRole('button', { name: '收起辅助侧栏' }).click();

    // Header and composer both end with the same turn_end. The glyph's
    // transition duration is zero and there is no leaving phase at all.
    const header = await group.locator('.turn-running-block > button').evaluate((node) => {
      const store = (window as unknown as { __motion: MotionStore }).__motion;
      const running = node.querySelector('.turn-running-layer');
      const digest = node.querySelector('.turn-digest-layer');
      store.refs = { ...store.refs, headButton: node, runningLayer: running, digestLayer: digest };
      return {
        runningLayerConnected: running?.isConnected ?? false,
        transition: getComputedStyle(running as Element).transitionDuration,
      };
    });
    expect(header.runningLayerConnected).toBe(true);
    expect(header.transition).toBe('0s');
    const input = page.locator('.composer-input');
    await input.fill('减少动效');
    await expect(input).toContainText('减少动效');
    await expect(page.locator('.send-btn.stop')).toBeVisible();
    await expect(page.locator('.composer-right .send-btn:not(.stop)')).toBeVisible();
    const glyphTransition = await page.locator('.send-glyph').evaluate((node) => {
      const child = node.querySelector('svg') ?? node.firstElementChild;
      return child ? getComputedStyle(child).transitionDuration : null;
    });
    expect(glyphTransition).toBe('0s');
    await page.evaluate(() => {
      const stopButton = document.querySelector('.send-btn.stop');
      (stopButton as HTMLElement | null)?.focus();
      const store = (window as unknown as { __motion: MotionStore }).__motion;
      store.refs = { ...store.refs, stopButton };
    });
    await resetMotion(page);
    mock.send({ type: 'turn_end', runId: RUN_ID, sessionId: SESSION_ID, durationMs: 1500 });
    await expect(group.locator('.turn-running-block > button')).toHaveClass(/turn-digest/);
    await expect(page.locator('.send-btn.stop')).toHaveCount(0);
    state = await motionState(page);
    expect(state.leave).toBeUndefined();
    expect(state.stopLeave).toBeUndefined();
    expect(state.events.filter((event) => event.name === 'send-stop-out')).toEqual([]);
    expect(state.mutations.filter((mutation) => mutation.className?.includes('is-leaving'))).toEqual([]);
    await expect(group.locator('.turn-running-layer')).toHaveText('');
    await expect(group.locator('.turn-digest-layer')).toHaveClass(/is-active/);
    await page.waitForTimeout(220);
    await expect(group.locator('.turn-running-layer')).toHaveText('');
    await expect(group.locator('.turn-running-layer')).not.toHaveClass(/is-leaving/);
    const runningHidden = await group.locator('.turn-running-layer').getAttribute('aria-hidden');
    expect(runningHidden).toBe('true');
    await expect(page.locator('.send-btn.stop')).toHaveCount(0);
    expect(errors.filter((line) => !/Failed to load resource/.test(line))).toEqual([]);
  });
});

test.describe('dark narrow desktop motion layout', () => {
  test.use({
    colorScheme: 'dark',
    reducedMotion: 'no-preference',
    viewport: { width: 960, height: 900 },
  });

  test('the live header and Stop/Send pair stay in place at 960px and 720px', async ({ page, request }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    const headers = { authorization: `Bearer ${token}` };
    const before = (await (await request.get('/api/preferences', { headers })).json()) as {
      appearance?: Record<string, unknown>;
    };
    const original = before.appearance;
    try {
      await request.patch('/api/preferences', {
        headers,
        data: { appearance: { ...(original ?? {}), themeMode: 'dark' } },
      });
      await page.addInitScript(() => {
        localStorage.removeItem('hermit.prefs.v1');
        localStorage.removeItem('hermit.appearance.v1');
        localStorage.removeItem('hermit.theme');
      });
      await installMotionRecorder(page);
      await installSocket(page, [liveSnapshot()]);
      await openSession(page);
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      const headerButton = page.locator(`${focusGroup()} .turn-running-block > button`);
      await expect(headerButton).toBeVisible();
      await page.locator('.composer-input').fill('窄屏排队');
      const stop = page.locator('.send-btn.stop');
      const send = page.locator('.composer-right .send-btn:not(.stop)');
      await expect(stop).toBeVisible();
      await expect(send).toBeVisible();
      for (const width of [960, 720]) {
        await page.setViewportSize({ width, height: 900 });
        await expect(headerButton).toBeVisible();
        await expect(stop).toBeVisible();
        await expect(send).toBeVisible();
        expect(await headerButton.evaluate((node) => node.getBoundingClientRect().height)).toBe(33);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        await page.screenshot({ path: path.join(artifacts, `conversation-motion-dark-${width}.png`) });
      }
      expect(errors.filter((line) => !/Failed to load resource/.test(line))).toEqual([]);
    } finally {
      await request.patch('/api/preferences', {
        headers,
        data: { appearance: original ?? { themeMode: 'system' } },
      });
    }
  });
});

test.describe('phone shell motion layout', () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    reducedMotion: 'no-preference',
    viewport: { width: 390, height: 844 },
  });

  test('the phone shell shows the live header and Stop/Send controls', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await installMotionRecorder(page);
    await installSocket(page, [liveSnapshot()]);
    await openSession(page);
    await expect(page.locator('.mobile-shell')).toBeVisible();
    const headerButton = page.locator(`${focusGroup()} .turn-running-block > button`);
    await expect(headerButton).toBeVisible();
    expect(await headerButton.evaluate((node) => node.getBoundingClientRect().height)).toBe(33);
    await page.locator('.composer-input').fill('手机排队');
    await expect(page.locator('.send-btn.stop')).toBeVisible();
    await expect(page.locator('.composer-right .send-btn:not(.stop)')).toBeVisible();
    await expect(page.locator('.composer-right .send-btn:not(.stop)')).toBeInViewport();
    await page.screenshot({ path: path.join(artifacts, 'conversation-motion-mobile.png') });
    expect(errors.filter((line) => !/Failed to load resource/.test(line))).toEqual([]);
  });
});

test.describe('waiting feedback', () => {
  test('the turn header keeps 工作中 with the clock while the live group head names the phase', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await seedTimeline(page, 'standard');
    const mock = await installSocket(page, [liveSnapshot({ stage: 'starting', events: [userEvent()] })]);
    await openSession(page);
    const placeholder = page.locator('.focus-group[data-transcript-row="running"]');
    await expect(placeholder).toBeVisible();
    let surfaces = await waitSurfaces(placeholder);
    expect(surfaces.headerLabels).toEqual(['工作中']);
    expect(surfaces.hasWorked).toBe(true);
    expect(countWaitLabel(surfaces, '正在启动运行时')).toBe(0);

    mock.send({
      type: 'run_status',
      runId: RUN_ID,
      sessionId: SESSION_ID,
      state: 'running',
      stage: 'preparing',
    });
    await expect.poll(async () => (await waitSurfaces(placeholder)).headerLabels).toEqual(['工作中']);
    surfaces = await waitSurfaces(placeholder);
    expect(countWaitLabel(surfaces, '正在准备消息')).toBe(0);

    mock.send({
      type: 'run_status',
      runId: RUN_ID,
      sessionId: SESSION_ID,
      state: 'running',
      stage: 'running',
    });
    await expect.poll(async () => (await waitSurfaces(placeholder)).headerLabels).toEqual(['工作中']);
    surfaces = await waitSurfaces(placeholder);
    expect(countWaitLabel(surfaces, '已交给运行时，等待输出')).toBe(0);

    // The real turn entry takes over; an empty thinking block is not visible
    // content, so no process group exists yet and the header keeps its clock.
    mock.send(assistantStarted());
    const group = page.locator(focusGroup());
    await expect(group).toBeVisible();
    mock.send(blockStarted('e2e-live-a1:0', { kind: 'thinking', text: '', done: false }));
    await expect(group.locator('.turn-segment')).toHaveCount(0);
    surfaces = await waitSurfaces(group);
    expect(surfaces.headerLabels).toEqual(['工作中']);

    // First visible thinking: the live group head names the phase; the header
    // still shows 工作中 and its ticking clock.
    mock.send({
      type: 'block_delta',
      runId: RUN_ID,
      itemId: 'e2e-live-a1',
      blockId: 'e2e-live-a1:0',
      channel: 'thinking',
      text: '先看调用方',
    });
    await expect(group.locator('.turn-segment')).toHaveCount(1);
    await expect.poll(async () => (await waitSurfaces(group)).segmentLabels).toEqual(['正在思考']);
    surfaces = await waitSurfaces(group);
    expect(surfaces.headerLabels).toEqual(['工作中']);
    expect(countWaitLabel(surfaces, '正在思考')).toBe(1);

    // Folding the live group does not move its phase into the turn header.
    const headerButton = group.locator('.turn-running-block > button');
    await headerButton.click();
    await expect(group.locator('.turn-segment')).toHaveCount(0);
    await expect.poll(async () => (await waitSurfaces(group)).headerLabels).toEqual(['工作中']);
    surfaces = await waitSurfaces(group);
    expect(countWaitLabel(surfaces, '正在思考')).toBe(0);
    await headerButton.click();
    await expect(group.locator('.turn-segment')).toHaveCount(1);
    await expect.poll(async () => (await waitSurfaces(group)).segmentLabels).toEqual(['正在思考']);
    surfaces = await waitSurfaces(group);
    expect(surfaces.headerLabels).toEqual(['工作中']);

    // A running tool names the concrete step with its detail.
    mock.send(
      blockStarted('e2e-live-a1:1', {
        kind: 'tool',
        id: 'tool-live-stage',
        name: 'Bash',
        input: { command: 'echo hi', description: '跑测试' },
        running: true,
      }),
    );
    await expect.poll(async () => (await waitSurfaces(group)).segmentLabels).toEqual(['正在运行命令 · 跑测试']);
    surfaces = await waitSurfaces(group);
    expect(surfaces.headerLabels).toEqual(['工作中']);
    expect(countWaitLabel(surfaces, '正在运行命令')).toBe(1);

    // The tool settles: the gap before the next model message reads as the
    // waiting label on the still-live tail group.
    mock.send({
      type: 'tool_result',
      runId: RUN_ID,
      itemId: 'e2e-live-a1',
      blockId: 'e2e-live-a1:1',
      result: 'ok',
      isError: false,
    });
    await expect.poll(async () => (await waitSurfaces(group)).segmentLabels).toEqual(['等待模型响应']);
    surfaces = await waitSurfaces(group);
    expect(surfaces.headerLabels).toEqual(['工作中']);
    expect(countWaitLabel(surfaces, '等待模型响应')).toBe(1);

    mock.send({ type: 'turn_end', runId: RUN_ID, sessionId: SESSION_ID });
    await expect(group.locator('.turn-digest')).toBeVisible();
    surfaces = await waitSurfaces(group);
    expect(surfaces.headerLabels).toEqual([]);
    expect(countWaitLabel(surfaces, '等待模型响应')).toBe(0);
    expect(errors).toEqual([]);
  });

  test('concise folds the live group while the header stays 工作中', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await seedTimeline(page, 'concise');
    await installSocket(page, [
      liveSnapshot({
        stage: 'running',
        events: [
          userEvent(),
          assistantStarted(),
          blockStarted('e2e-live-a1:0', { kind: 'thinking', text: '先看调用方', done: false }),
        ],
      }),
    ]);
    await openSession(page);
    const group = page.locator(focusGroup());
    await expect(group).toBeVisible();
    await expect(group.locator('.turn-segment')).toHaveCount(0);
    let surfaces = await waitSurfaces(group);
    expect(surfaces.headerLabels).toEqual(['工作中']);
    expect(countWaitLabel(surfaces, '正在思考')).toBe(0);

    const headerButton = group.locator('.turn-running-block > button');
    await headerButton.click();
    await expect(group.locator('.turn-segment')).toHaveCount(1);
    await expect(group.locator('.turn-segment')).not.toHaveClass(/open/);
    await expect.poll(async () => (await waitSurfaces(group)).segmentLabels).toEqual(['正在思考']);
    surfaces = await waitSurfaces(group);
    expect(surfaces.headerLabels).toEqual(['工作中']);
    expect(countWaitLabel(surfaces, '正在思考')).toBe(1);

    await headerButton.click();
    await expect(group.locator('.turn-segment')).toHaveCount(0);
    await expect.poll(async () => (await waitSurfaces(group)).headerLabels).toEqual(['工作中']);
    surfaces = await waitSurfaces(group);
    expect(countWaitLabel(surfaces, '正在思考')).toBe(0);
    expect(errors).toEqual([]);
  });

  test('a non-live tail group keeps its closed title and the header stays 工作中', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await seedTimeline(page, 'standard');
    const notice: ServerMsg = {
      type: 'notice',
      runId: RUN_ID,
      item: {
        kind: 'notice',
        id: 'e2e-notice-tail',
        turnId: TURN_ID,
        timestamp: isoNow(),
        text: '记录提示',
        level: 'info',
      },
    };
    await installSocket(page, [
      liveSnapshot({
        stage: 'running',
        events: [
          userEvent(),
          assistantStarted(),
          blockStarted('e2e-live-a1:0', {
            kind: 'tool',
            id: 'tool-lived-tail',
            name: 'Bash',
            input: { command: 'echo hi', description: '跑测试' },
            running: true,
          }),
          {
            type: 'tool_result',
            runId: RUN_ID,
            itemId: 'e2e-live-a1',
            blockId: 'e2e-live-a1:0',
            result: 'ok',
            isError: false,
          },
          notice,
        ],
      }),
    ]);
    await openSession(page);
    const group = page.locator(focusGroup());
    await expect(group).toBeVisible();
    const surfaces = await waitSurfaces(group);
    expect(surfaces.headerLabels).toEqual(['工作中']);
    expect(countWaitLabel(surfaces, '等待模型响应')).toBe(0);
    expect(surfaces.segmentLabels.some((label) => label.includes('等待模型响应'))).toBe(false);
    expect(errors).toEqual([]);
  });

  test('pure streaming prose keeps 工作中 with the clock and no phase label', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await seedTimeline(page, 'standard');
    await installSocket(page, [
      liveSnapshot({
        stage: 'running',
        events: [userEvent(), assistantStarted(), blockStarted('e2e-live-a1:0', { kind: 'text', text: '正在写答案' })],
      }),
    ]);
    await openSession(page);
    const group = page.locator(focusGroup());
    await expect(group).toBeVisible();
    const surfaces = await waitSurfaces(group);
    expect(surfaces.headerLabels).toEqual(['工作中']);
    expect(surfaces.segmentLabels).toEqual([]);
    expect(surfaces.hasWorked).toBe(true);
    expect(countWaitLabel(surfaces, '等待模型响应')).toBe(0);
    expect(errors).toEqual([]);
  });

  test('paused frozen keeps its waiting label and worked time', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await seedTimeline(page, 'standard');
    await installSocket(page, [
      liveSnapshot({
        paused: true,
        tasks: [makeTask('e2e-paused-task', 'running', '后台命令')],
        events: initialLiveEvents(),
      }),
    ]);
    await openSession(page);
    const group = page.locator(focusGroup());
    await expect(group).toBeVisible();
    const surfaces = await waitSurfaces(group);
    expect(surfaces.headerLabels).toEqual(['等待后台任务']);
    expect(surfaces.hasWorked).toBe(true);
    expect(countWaitLabel(surfaces, '等待后台任务')).toBe(1);
    const worked = await group.locator('.message-worked').first().textContent();
    expect(worked).toContain('已工作');
    expect(errors).toEqual([]);
  });
});

test.describe('waiting feedback screenshots (zh-CN light)', () => {
  test.use({ locale: 'zh-CN', colorScheme: 'light' });

  test('captures a live thinking group head', async ({ page }) => {
    await seedDevice(page, {
      locale: 'zh-CN',
      appearance: { themeFamily: 'graphite', themeMode: 'light', uiFontSize: 14, codeFontSize: 12 },
      display: { timeline: 'standard', foldedReplies: 'final', showInternalEvents: false, sidebarRuntimeIcons: true },
    });
    await installSocket(page, [
      liveSnapshot({
        stage: 'running',
        events: [
          userEvent(),
          assistantStarted(),
          blockStarted('e2e-live-a1:0', { kind: 'thinking', text: '先看调用方，再确认输出', done: false }),
        ],
      }),
    ]);
    await openSession(page);
    const group = page.locator(focusGroup());
    await expect(group.locator('.turn-segment')).toHaveCount(1);
    await page.screenshot({ path: path.join(artifacts, 'waiting-feedback-zh-CN-light.png') });
  });
});

test.describe('waiting feedback screenshots (en dark narrow)', () => {
  test.use({ locale: 'en-US', colorScheme: 'dark', viewport: { width: 720, height: 900 } });

  test('captures the live header while preparing', async ({ page }) => {
    await seedDevice(page, {
      locale: 'en',
      appearance: { themeFamily: 'graphite', themeMode: 'dark', uiFontSize: 14, codeFontSize: 12 },
      display: { timeline: 'standard', foldedReplies: 'final', showInternalEvents: false, sidebarRuntimeIcons: true },
    });
    await installSocket(page, [liveSnapshot({ stage: 'preparing', events: [userEvent()] })]);
    await openSession(page);
    const placeholder = page.locator('.focus-group[data-transcript-row="running"]');
    await expect(placeholder).toBeVisible();
    await expect.poll(async () => (await waitSurfaces(placeholder)).headerLabels).toEqual(['Working']);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.screenshot({ path: path.join(artifacts, 'waiting-feedback-en-dark-narrow.png') });
  });
});

test.describe('waiting feedback screenshots (zh-TW light)', () => {
  test.use({ locale: 'zh-TW', colorScheme: 'light' });

  test('captures the live header while starting', async ({ page }) => {
    await seedDevice(page, {
      locale: 'zh-TW',
      appearance: { themeFamily: 'graphite', themeMode: 'light', uiFontSize: 14, codeFontSize: 12 },
      display: { timeline: 'standard', foldedReplies: 'final', showInternalEvents: false, sidebarRuntimeIcons: true },
    });
    await installSocket(page, [liveSnapshot({ stage: 'starting', events: [userEvent()] })]);
    await openSession(page);
    const placeholder = page.locator('.focus-group[data-transcript-row="running"]');
    await expect(placeholder).toBeVisible();
    await expect.poll(async () => (await waitSurfaces(placeholder)).headerLabels).toEqual(['工作中']);
    await page.screenshot({ path: path.join(artifacts, 'waiting-feedback-zh-TW-light.png') });
  });
});
