import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import type { BackgroundTaskInfo, RunSnapshot, ServerMsg } from '@hermit/protocol';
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
  } = {},
): RunSnapshot {
  const now = isoNow();
  return {
    runId: options.runId ?? RUN_ID,
    sessionId: options.sessionId ?? SESSION_ID,
    cwd: CWD,
    startedAt: now,
    turnStartedAt: now,
    turnActiveMs: 1200,
    currentTurnId: options.turnId ?? TURN_ID,
    status: options.status ?? 'running',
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

async function openSession(page: Page, sessionId = SESSION_ID): Promise<void> {
  await page.goto(`/session/${sessionId}${TOKEN_QUERY}`);
  await expect(page.locator('.messages')).toBeVisible();
}

function focusGroup(turnId = TURN_ID) {
  return `.focus-group[data-turn-id="${turnId}"]`;
}

async function transcriptMetrics(page: Page) {
  return page.locator('.messages').evaluate((node) => ({
    scrollTop: node.scrollTop,
    scrollHeight: node.scrollHeight,
    clientHeight: node.clientHeight,
  }));
}

async function headerLayout(page: Page) {
  return page.locator(`${focusGroup()} .turn-running-block > button`).evaluate((node) => {
    const button = node as HTMLElement;
    const caret = button.querySelector<HTMLElement>('.turn-head-caret');
    const layers = button.querySelector<HTMLElement>('.turn-head-layers');
    if (!caret || !layers) throw new Error('header layers missing');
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
    return {
      layerClass: visible?.className ?? null,
      textRight,
      caretLeft: caretRect.left,
      caretGap: caretRect.left - textRight,
      layersGap: caretRect.left - layersRect.right,
      rowGap: buttonRect.right - caretRect.right,
      height: buttonRect.height,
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
});
