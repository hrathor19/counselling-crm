import { timingSafeEqual } from 'crypto';

/**
 * Shared-secret check for the DialShree webhooks (post-call and call-start).
 *
 * The dialer is not a browser and has no session, so both endpoints are
 * authenticated by `DIALSHREE_WEBHOOK_SECRET`, sent as `?token=` on the URL or
 * an `x-webhook-secret` header. Constant-time, so a wrong secret cannot be
 * found byte by byte.
 */
export function dialshreeSecretMatches(provided: string | null): boolean {
  const expected = process.env.DIALSHREE_WEBHOOK_SECRET;
  if (!expected || !provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  // timingSafeEqual throws on a length mismatch; unequal lengths simply fail.
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function isDialshreeWebhookConfigured(): boolean {
  return Boolean(process.env.DIALSHREE_WEBHOOK_SECRET);
}
