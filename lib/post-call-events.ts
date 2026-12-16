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
