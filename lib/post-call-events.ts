import { EventEmitter } from 'events';

/**
 * "Something changed in this agent's after-call popup queue" — a nudge, not a
 * payload. Listeners re-read the queue from the database, so the event never
 * has to carry (or agree with) the data it announces.
 *
 * Why an in-process emitter: the DialShree webhook and the agent's popup
 * stream are two requests to the same Node process (pm2 runs one fork), so
 * this is the difference between the popup appearing the instant the call
 * ends and appearing on the stream's next poll. The stream still polls as a
 * safety net (see app/api/post-call/stream), so a second instance or a missed
 * event costs a few seconds, never a lost popup.
 *
 * Held on globalThis because Next.js can compile the webhook route and the
 * stream route into separate bundles; a plain module-level emitter could be
 * two different objects that never hear each other. Same pattern as the
 * Prisma client singleton.
 */
const globalForEvents = globalThis as unknown as { postCallEvents?: EventEmitter };

const emitter = globalForEvents.postCallEvents ?? new EventEmitter();
// One listener per open tab of an inbound agent — well past the default 10
// on a busy floor, and a leak warning there would be noise, not signal.
emitter.setMaxListeners(0);
globalForEvents.postCallEvents = emitter;

const channel = (userId: string) => `post-call:${userId}`;

export function notifyPostCallChanged(userId: string): void {
  emitter.emit(channel(userId));
}

/** Returns the unsubscribe function. */
export function onPostCallChanged(userId: string, listener: () => void): () => void {
  emitter.on(channel(userId), listener);
  return () => {
    emitter.off(channel(userId), listener);
  };
}

// ─── Call start: open the lead on the agent's screen ─────────────────────────

/**
 * "The dialer has just put this call through to the agent." Unlike the
 * after-call nudge this carries its payload: nothing is written to the
 * database at call start (the call is stored once, by the post-call webhook,
 * so call counts and talk-time reports never see a half-finished row), so
 * there is nothing for a listener to re-read.
 */
export interface CallStartEvent {
  /** The dialer's call id when sent, so a dialer retry opens nothing twice. */
  id: string;
  /** ISO time the CRM heard about the call. */
  at: string;
  leadId: string | null;
  leadName: string | null;
  /** False when the lead exists but this agent may not open it. */
  accessible: boolean;
  /** Who holds the lead, when it is not this agent's — for the notice. */
  assignedToName: string | null;
  /** Already masked for the agent's role. */
  phone: string | null;
  matchedBy: 'lead_code' | 'phone' | null;
}

/**
 * How long a call start is held for a tab that connects just after it fired —
 * the agent reloading, or the stream reconnecting, as the call comes through.
 * Long enough to cover a reload, short enough that an old call never pops
 * open a lead the agent has already moved past.
 */
const REPLAY_WINDOW_MS = 20_000;
/** A dialer retry of the same call within this window is ignored. */
const DEDUPE_WINDOW_MS = 10 * 60_000;

const globalForCallStart = globalThis as unknown as {
  callStartState?: { latest: Map<string, CallStartEvent>; seen: Map<string, number> };
};
const callStartState = globalForCallStart.callStartState ?? { latest: new Map(), seen: new Map() };
globalForCallStart.callStartState = callStartState;

const callStartChannel = (userId: string) => `call-start:${userId}`;

/**
 * Announce a call start to every open tab of the agent. Returns false (and
 * announces nothing) when the same dialer call id was already announced.
 */
export function publishCallStart(userId: string, event: CallStartEvent): boolean {
  const now = Date.now();
  // Prune as we go — one entry per call, so the map stays small.
  callStartState.seen.forEach((t, k) => {
    if (now - t > DEDUPE_WINDOW_MS) callStartState.seen.delete(k);
  });
  const key = `${userId}:${event.id}`;
  if (callStartState.seen.has(key)) return false;
  callStartState.seen.set(key, now);
  callStartState.latest.set(userId, event);
  emitter.emit(callStartChannel(userId), event);
  return true;
}

/** Returns the unsubscribe function. */
export function onCallStart(userId: string, listener: (event: CallStartEvent) => void): () => void {
  emitter.on(callStartChannel(userId), listener);
  return () => {
    emitter.off(callStartChannel(userId), listener);
  };
}

/** The agent's latest call start, if it is recent enough to still act on. */
export function recentCallStart(userId: string): CallStartEvent | null {
  const event = callStartState.latest.get(userId);
  if (!event) return null;
  if (Date.now() - new Date(event.at).getTime() > REPLAY_WINDOW_MS) {
    callStartState.latest.delete(userId);
    return null;
  }
  return event;
}
