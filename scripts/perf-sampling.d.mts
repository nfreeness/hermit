export interface RenderState {
  generation: number;
  published: { context: number; sessions: number; detail: number };
}

export interface StableRenderSampleInput<TStatus extends RenderState, TSample> {
  collectGarbage: () => Promise<void> | void;
  read: () => Promise<{ status: TStatus; sample: TSample }>;
  maxAttempts?: number;
  observerReady?: boolean;
}

export function sameRenderState(
  a: Partial<RenderState> | null | undefined,
  b: Partial<RenderState> | null | undefined,
): boolean;

export function collectStableRenderSample<TStatus extends RenderState, TSample>(input: {
  collectGarbage: () => Promise<void> | void;
  read: () => Promise<{ status: TStatus; sample: TSample }>;
  maxAttempts?: number;
  observerReady: false;
}): Promise<null>;

export function collectStableRenderSample<TStatus extends RenderState, TSample>(
  input: StableRenderSampleInput<TStatus, TSample>,
): Promise<TSample | null>;
