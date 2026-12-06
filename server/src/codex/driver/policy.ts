import type { PermissionMode } from '@hermit/protocol';

/**
 * Hermit's permission modes expressed in the runtime's two separate switches:
 * when to ask (`approvalPolicy`) and what the sandbox allows (`sandbox`).
 *
 * The two models do not line up one to one, so the mapping is explicit:
 *
 * - `default`: ask when the runtime wants to leave its workspace sandbox.
 * - `acceptEdits`: no approval prompts, but writes stay inside the workspace;
 *   this runtime has no separate "edits are fine, commands are not" switch.
 * - `bypassPermissions`: no prompts and no sandbox.
 * - `plan`: the runtime's experimental collaboration mode, with a read-only
 *   sandbox. The mode itself is carried per turn; the sandbox is what keeps
 *   the plan from touching files.
 * - `dontAsk`: the runtime's own request is turned into a decline; the user
 *   never sees a card and work the runtime would not run on its own does not
 *   run.
 * - `auto`: not offered by this harness (it has no classifier). Kept as a
 *   defensive fallback for a stored mode: it runs exactly like `default`, and
 *   the run boundary refuses it for new sessions.
 */
interface CodexPolicy {
  approvalPolicy: 'on-request' | 'never' | 'untrusted' | 'on-failure';
  /** The sandbox enum `thread/start` and `thread/resume` accept. */
  sandbox: 'workspace-write' | 'danger-full-access' | 'read-only';
  /** The per-turn policy object; the runtime keeps a separate shape here. */
  sandboxPolicy: Record<string, unknown>;
  /** No interactive approval: every request is declined without a card. */
  autoDecline: boolean;
  /** Run the turn in the runtime's plan collaboration mode. */
  plan: boolean;
}

export function policyForMode(mode: PermissionMode): CodexPolicy {
  switch (mode) {
    case 'acceptEdits':
      return {
        approvalPolicy: 'never',
        sandbox: 'workspace-write',
        sandboxPolicy: { type: 'workspaceWrite' },
        autoDecline: false,
        plan: false,
      };
    case 'bypassPermissions':
      return {
        approvalPolicy: 'never',
        sandbox: 'danger-full-access',
        sandboxPolicy: { type: 'dangerFullAccess' },
        autoDecline: false,
        plan: false,
      };
    case 'dontAsk':
      return {
        approvalPolicy: 'on-request',
        sandbox: 'workspace-write',
        sandboxPolicy: { type: 'workspaceWrite' },
        autoDecline: true,
        plan: false,
      };
    case 'plan':
      return {
        approvalPolicy: 'on-request',
        sandbox: 'read-only',
        sandboxPolicy: { type: 'readOnly' },
        autoDecline: false,
        plan: true,
      };
    case 'auto':
    case 'default':
    default:
      return {
        approvalPolicy: 'on-request',
        sandbox: 'workspace-write',
        sandboxPolicy: { type: 'workspaceWrite' },
        autoDecline: false,
        plan: false,
      };
  }
}
