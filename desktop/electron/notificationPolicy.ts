/**
 * Who gets told about a finished or blocked turn. Kept out of `main.ts` so the
 * rule can be tested without Electron.
 *
 * `front` must mean a window is actually in front of the user, not "a window
 * still exists": the app hides to the tray, and treating a hidden app as
 * focused would swallow every toast, chime and Dock bounce.
 */
export interface NotificationInput {
  allowSound: boolean;
  allowSystem: boolean;
  /** A test notification asks to be shown even while the user is reading. */
  force: boolean;
  /** Some Hermit window is in front of the user. */
  front: boolean;
  /** The window in front shows this conversation in its chat view. */
  watching: boolean;
}

export interface NotificationDecision {
  sound: boolean;
  system: boolean;
}

export function decideNotification(input: NotificationInput): NotificationDecision {
  if (input.force) {
    return { sound: input.allowSound, system: input.allowSystem };
  }
  // A window in front and already showing this conversation is the user
  // reading the result: no chime, no toast. A window in front but elsewhere
  // earns only the in-app chime; no window in front earns both.
  const quiet = input.front && input.watching;
  return {
    sound: input.allowSound && !quiet,
    system: input.allowSystem && !input.front,
  };
}
