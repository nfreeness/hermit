import { randomBytes } from 'node:crypto';

/**
 * Short-lived, single-use credentials for a WebSocket handshake.
 *
 * The browser cannot attach an `Authorization` header to `new WebSocket()`,
 * and a long-lived key in the query string ends up in histories, proxy logs and
 * screenshots. A ticket is minted over authenticated HTTP, names the identity
 * the handshake will carry, and dies on first use.
 */
export interface WsTicketIdentity {
  deviceId: string;
  legacy: boolean;
}

interface Ticket extends WsTicketIdentity {
  expiresAt: number;
}

/** Long enough for a reconnect to mint and spend one; short enough to leak safely. */
const TICKET_TTL_MS = 60_000;
/** A page holds one chat socket and one terminal socket; a burst is a reload. */
const MAX_TICKETS = 512;

const tickets = new Map<string, Ticket>();

function prune(now: number): void {
  for (const [ticket, entry] of tickets) {
    if (entry.expiresAt <= now) tickets.delete(ticket);
  }
  // A flood of valid clients must not turn the map into an unbounded queue.
  while (tickets.size >= MAX_TICKETS) {
    const oldest = tickets.keys().next().value;
    if (oldest === undefined) break;
    tickets.delete(oldest);
  }
}

export function issueWsTicket(identity: WsTicketIdentity): string {
  const now = Date.now();
  prune(now);
  const ticket = randomBytes(32).toString('base64url');
  tickets.set(ticket, { ...identity, expiresAt: now + TICKET_TTL_MS });
  return ticket;
}

/** Spend a ticket. The second call with the same value never succeeds. */
export function consumeWsTicket(ticket: unknown): WsTicketIdentity | null {
  if (typeof ticket !== 'string' || !ticket) return null;
  const entry = tickets.get(ticket);
  if (!entry) return null;
  tickets.delete(ticket);
  if (entry.expiresAt <= Date.now()) return null;
  return { deviceId: entry.deviceId, legacy: entry.legacy };
}

/**
 * Retire the owner key's outstanding tickets. A rotation makes the key itself
 * useless; a ticket minted before it must not outlive that decision for its
 * remaining TTL. Device tickets are left alone: rotation does not sign a
 * paired device out, and revocation is re-checked when a device ticket is spent.
 */
export function discardLegacyWsTickets(): void {
  for (const [ticket, entry] of tickets) {
    if (entry.legacy) tickets.delete(ticket);
  }
}
