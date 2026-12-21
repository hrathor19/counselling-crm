import { NextRequest } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { loadPendingPrompts } from '@/lib/post-call-prompts';
import { onCallStart, onPostCallChanged, recentCallStart } from '@/lib/post-call-events';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Bounded like the notification stream; the browser reconnects on close. */
const MAX_CONNECTION_MS = 30 * 60 * 1000;
/**
 * The safety net, not the delivery path. The webhook nudges this stream the
 * instant a call lands (lib/post-call-events); this only matters if that nudge
 * was missed — a second server instance, or a reconnect that straddled the
 * call. One indexed query per inbound agent per interval.
 */
const SAFETY_POLL_MS = 15_000;

/**
 * Live after-call popup queue for one agent — and, on the same connection,
 * the dialer's call-start events that open a lead's side panel the moment a
 * call is put through (see /api/webhooks/dialshree/call-start). One stream per
 * tab carries both, rather than two held-open connections.
 *
 * Sends the WHOLE pending queue on every change rather than deltas: it is a
 * handful of rows, and a full snapshot means every open tab converges on the
 * same state — answer a popup in one tab and it closes in the others, with no
 * client-side bookkeeping to get wrong.
 */
export async function GET(req: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session) return new Response('Unauthorized', { status: 401 });
  const user = session.user;

  const encoder = new TextEncoder();
  let closed = false;
  let lastSent = '';
  let inFlight = false;
  let again = false;

  const stream = new ReadableStream({
    start(controller) {
      function send(event: string, data: unknown) {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          closed = true;
        }
      }

      /**
       * Re-read and push if anything changed. Coalesced: a burst of nudges
       * (the webhook, then a skip in another tab) runs one query and one
       * follow-up, never a pile of overlapping ones on a three-connection pool.
       */
      async function refresh() {
        if (closed) return;
        if (inFlight) { again = true; return; }
        inFlight = true;
        try {
          const me = await prisma.user.findUnique({
            where: { id: user.id },
            select: { postCallPopup: true },
          });
          if (!me?.postCallPopup) {
            // Switched off while open: clear the screen, then let the client
            // fall back to its slow "has it been switched back on?" check.
            send('prompts', []);
            send('disabled', {});
            teardown();
            return;
          }
          const prompts = await loadPendingPrompts(user);
          const body = JSON.stringify(prompts);
          if (body !== lastSent) {
            lastSent = body;
            send('prompts', prompts);
          } else {
            // Keeps proxies from timing out an idle stream.
            send('ping', { ts: Date.now() });
          }
        } catch {
          // DB hiccup — the next nudge or poll retries.
        } finally {
          inFlight = false;
          if (again && !closed) { again = false; void refresh(); }
        }
      }

      const unsubscribe = onPostCallChanged(user.id, () => { void refresh(); });
      // Forwarded as-is: the webhook already resolved and masked everything.
      const unsubscribeCallStart = onCallStart(user.id, (event) => send('call-start', event));

      function teardown() {
        if (closed) return;
        closed = true;
        unsubscribe();
        unsubscribeCallStart();
        clearInterval(interval);
        clearTimeout(maxLifetimeTimer);
        try { controller.close(); } catch { /* already closed */ }
      }

      void refresh();
      // A call that came through while this tab was (re)connecting — a reload
      // just as the dialer connects. The client ignores one it already acted on.
      const recent = recentCallStart(user.id);
      if (recent) send('call-start', recent);
      const interval = setInterval(() => { void refresh(); }, SAFETY_POLL_MS);
      const maxLifetimeTimer = setTimeout(teardown, MAX_CONNECTION_MS);
      req.signal.addEventListener('abort', teardown);
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
