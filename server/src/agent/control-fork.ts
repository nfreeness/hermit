/** Worker/main protocol types for fork planning and verification. */

export interface ControlForkLiveTask {
  taskId: string;
  turnId?: string;
}

export interface ControlForkPlanInput {
  sessionId: string;
  file: string;
  backend?: string | null;
  allowFull: boolean;
  liveTasks: ControlForkLiveTask[];
  forceFull?: boolean;
}

export type ControlForkPlanResult =
  | {
      status: 'ok';
      mode: 'last-completed-turn';
      targetTurnId: string;
      snapshotKey: string;
      targetSegmentId?: string;
      cutRowUuid?: string;
      cutRowLine?: number;
      cutRowEndOffset?: number;
      prefixDigest?: string;
      prefixContentDigest?: string;
      prefixRowCount?: number;
    }
  | {
      status: 'ok';
      mode: 'full';
      fullDigest: string;
      fullSize: number;
      fullContentDigest: string;
      fullRowCount: number;
      snapshotKey: string;
    }
  | { status: 'ok'; mode: 'none'; reason: string; snapshotKey?: string }
  | { status: 'stale' };

export type ControlForkVerifyExpected =
  | { mode: 'last-completed-turn'; prefixContentDigest: string; prefixRowCount: number }
  | { mode: 'full'; fullContentDigest: string; fullRowCount: number };

export interface ControlForkVerifyInput {
  sessionId: string;
  file: string;
  backend?: string | null;
  expected: ControlForkVerifyExpected;
}

export type ControlForkVerifyResult = { ok: true } | { ok: false; reason: string };
