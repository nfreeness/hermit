import { useLayoutEffect, useRef } from 'react';

/** Linear speed of the glow along the ring, in CSS pixels per second. */
const SPEED_PX_PER_SECOND = 42;
const MIN_DURATION_MS = 1200;
const MAX_DURATION_MS = 6000;
/** Share of the perimeter covered by the head and its tail. */
const ARC_SHARE = 0.3;
const MIN_ARC_LENGTH_PX = 22;
const CORNER_STEP_PX = 3;

interface RingTrack {
  width: number;
  height: number;
  radius: number;
  perimeter: number;
  duration: number;
  keyframes: Keyframe[];
}

interface BeadSpec {
  lag: number;
  diameter: number;
  opacity: number;
  head: boolean;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Clockwise rounded-rectangle path with offsets proportional to arc length. */
function buildTrack(width: number, height: number, radius: number): RingTrack | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  const r = clamp(Number.isFinite(radius) ? radius : 0, 0, Math.min(width, height) / 2);
  const top = Math.max(0, width - 2 * r);
  const side = Math.max(0, height - 2 * r);
  const arc = (Math.PI / 2) * r;
  const perimeter = 2 * top + 2 * side + 4 * arc;
  if (perimeter <= 0) return null;

  const frames: Keyframe[] = [];
  const push = (x: number, y: number, distance: number): void => {
    frames.push({
      offset: Math.min(1, distance / perimeter),
      transform: `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0)`,
    });
  };
  const pushCorner = (cx: number, cy: number, startRad: number, distance: number, skipEnd: boolean): void => {
    if (arc === 0) return;
    const segments = Math.max(1, Math.ceil(arc / CORNER_STEP_PX));
    const limit = skipEnd ? segments - 1 : segments;
    for (let step = 1; step <= limit; step += 1) {
      const t = step / segments;
      const angle = startRad + (Math.PI / 2) * t;
      push(cx + r * Math.cos(angle), cy + r * Math.sin(angle), distance + arc * t);
    }
  };

  let d = 0;
  push(r, 0, d);
  if (top > 0) {
    d += top;
    push(width - r, 0, d);
  }
  pushCorner(width - r, r, -Math.PI / 2, d, false);
  d += arc;
  if (side > 0) {
    d += side;
    push(width, height - r, d);
  }
  pushCorner(width - r, height - r, 0, d, false);
  d += arc;
  if (top > 0) {
    d += top;
    push(r, height, d);
  }
  pushCorner(r, height - r, Math.PI / 2, d, false);
  d += arc;
  if (side > 0) {
    d += side;
    push(0, r, d);
  }
  pushCorner(r, r, Math.PI, d, true);
  frames.push({ offset: 1, transform: `translate3d(${r.toFixed(2)}px, 0px, 0)` });

  return {
    width,
    height,
    radius: r,
    perimeter,
    duration: clamp((perimeter / SPEED_PX_PER_SECOND) * 1000, MIN_DURATION_MS, MAX_DURATION_MS),
    keyframes: frames,
  };
}

/** Paint-ordered beads (far tail first, solid head last) for one ring. */
function buildBeads(perimeter: number, minSide: number): BeadSpec[] {
  const totalLength = Math.max(MIN_ARC_LENGTH_PX, perimeter * ARC_SHARE);
  const headDiameter = clamp(totalLength * 0.2, 4, 9);
  const headRadius = headDiameter / 2;
  const minTailRadius = headDiameter * 0.92;
  const maxTailRadius = Math.max(minTailRadius, Math.min(minSide * 0.4, 12));
  const tailSpan = Math.max(1, totalLength - headDiameter);

  // The nearest tail bead is centered on the head's trailing edge and spans
  // across the head, so the solid head hands off to the fading tail without a
  // step. Farther beads overlap widely and telescope along the tail.
  const tail: { tipLag: number; radius: number; target: number; opacity: number }[] = [];
  let tipLag = headDiameter;
  let radius = Math.min(maxTailRadius, minTailRadius);
  tail.push({ tipLag, radius, target: 1, opacity: 1 });

  const targetAt = (lag: number): number => {
    const t = clamp((lag - headDiameter) / tailSpan, 0, 1);
    return (1 - t * 0.92) ** 1.5 * 0.92;
  };

  for (;;) {
    tipLag += radius * 0.82;
    radius = clamp(tipLag * 0.72, minTailRadius, maxTailRadius);
    if (tipLag + radius >= totalLength - 0.5) {
      const finalRadius = clamp(totalLength * (0.72 / 1.72), minTailRadius, maxTailRadius);
      const finalLag = totalLength - finalRadius;
      const previous = tail.at(-1);
      if (previous !== undefined && finalLag - previous.tipLag > finalRadius * 0.35) {
        tail.push({ tipLag: finalLag, radius: finalRadius, target: targetAt(finalLag), opacity: targetAt(finalLag) });
      } else if (previous !== undefined) {
        previous.tipLag = finalLag;
        previous.radius = finalRadius;
        previous.target = targetAt(finalLag);
        previous.opacity = targetAt(finalLag);
      }
      break;
    }
    tail.push({ tipLag, radius, target: targetAt(tipLag), opacity: targetAt(tipLag) });
  }

  // Fit each overlapping tail bead's opacity (nearest stays solid) so their
  // combined radial gradients match the smooth decay target at every center.
  for (let pass = 0; pass < 8; pass += 1) {
    for (const [index, bead] of tail.entries()) {
      if (index === 0) continue;
      let alpha = 0;
      for (const other of tail) {
        const weight = Math.max(0, 1 - Math.abs(bead.tipLag - other.tipLag) / other.radius);
        if (weight > 0) alpha += other.opacity * weight * (1 - alpha);
      }
      if (alpha > 0) bead.opacity = clamp(bead.opacity * (bead.target / alpha), 0.02, 1);
    }
  }

  const specs: BeadSpec[] = [...tail].reverse().map((bead) => ({
    lag: bead.tipLag - headRadius,
    diameter: bead.radius * 2,
    opacity: bead.opacity,
    head: false,
  }));
  specs.push({ lag: 0, diameter: headDiameter, opacity: 1, head: true });
  return specs;
}

/**
 * Live-work halo: a hairline ring with a running-colored head and fading tail
 * traveling around it at a constant pixel speed. The static ring mask lives on
 * this element; only bead transforms animate, so the compositor advances the
 * motion without repainting the ring. Under reduced motion no beads are
 * created and the stylesheet leaves a static arc.
 */
export function RunningRing({ className }: { className?: string }) {
  const ringRef = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const ring = ringRef.current;
    if (!ring) return;
    const doc = ring.ownerDocument;
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    let entries: { element: HTMLSpanElement; animation: Animation; spec: BeadSpec }[] = [];
    let current: RingTrack | null = null;
    let observer: ResizeObserver | null = null;
    let disposed = false;

    const clear = (): void => {
      for (const entry of entries) {
        entry.animation.cancel();
        entry.element.remove();
      }
      entries = [];
      current = null;
    };

    const applyBead = (element: HTMLSpanElement, spec: BeadSpec): void => {
      element.className = spec.head
        ? 'running-ring-bead running-ring-bead-head'
        : 'running-ring-bead running-ring-bead-tail';
      const radius = spec.diameter / 2;
      element.style.width = `${spec.diameter.toFixed(2)}px`;
      element.style.height = `${spec.diameter.toFixed(2)}px`;
      element.style.margin = `${(-radius).toFixed(2)}px`;
      element.style.opacity = spec.opacity === 1 ? '' : spec.opacity.toFixed(3);
    };

    const sync = (): void => {
      if (disposed || media.matches) return;
      const rect = ring.getBoundingClientRect();
      const radius = parseFloat(getComputedStyle(ring).borderTopLeftRadius) || 0;
      const next = buildTrack(rect.width, rect.height, radius);
      if (next === null) return;
      if (
        current !== null &&
        Math.abs(next.width - current.width) < 0.05 &&
        Math.abs(next.height - current.height) < 0.05 &&
        Math.abs(next.radius - current.radius) < 0.05
      ) {
        return;
      }

      const specs = buildBeads(next.perimeter, Math.min(next.width, next.height));
      let progress = 0;
      const headEntry = entries.at(-1);
      if (headEntry !== undefined && current !== null) {
        const elapsed = Number(headEntry.animation.currentTime ?? 0);
        progress = (((elapsed % current.duration) + current.duration) % current.duration) / current.duration;
      }

      for (const [index, spec] of specs.entries()) {
        const time = ((((progress - spec.lag / next.perimeter) % 1) + 1) % 1) * next.duration;
        const existing = entries[index];
        if (existing !== undefined) {
          applyBead(existing.element, spec);
          const effect = existing.animation.effect as KeyframeEffect;
          effect.setKeyframes(next.keyframes);
          effect.updateTiming({ duration: next.duration });
          existing.animation.currentTime = time;
          existing.spec = spec;
        } else {
          const element = doc.createElement('span');
          applyBead(element, spec);
          ring.append(element);
          const animation = element.animate(next.keyframes, {
            duration: next.duration,
            iterations: Infinity,
            easing: 'linear',
          });
          animation.currentTime = time;
          entries.push({ element, animation, spec });
        }
      }
      current = next;
    };

    const activate = (): void => {
      if (media.matches) {
        clear();
        return;
      }
      sync();
      if (observer === null && typeof ResizeObserver === 'function') {
        observer = new ResizeObserver(() => sync());
        observer.observe(ring);
      }
    };

    activate();
    media.addEventListener('change', activate);
    return () => {
      disposed = true;
      media.removeEventListener('change', activate);
      observer?.disconnect();
      clear();
    };
  }, []);

  const classes = className ? `running-ring ${className}` : 'running-ring';
  return <span ref={ringRef} className={classes} aria-hidden="true" />;
}
