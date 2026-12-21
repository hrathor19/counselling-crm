import { randomUUID } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { getLeadWhereClause } from '@/lib/lead-access';
import { isMaskedRole } from '@/lib/permissions';
import { maskPhone } from '@/lib/data-masking';
import { isUnfilledPlaceholder, leadIdFromCode, phoneKeyOf } from '@/lib/dialshree-webhook';
import { dialshreeSecretMatches, isDialshreeWebhookConfigured } from '@/lib/dialshree-webhook-auth';
import { publishCallStart, type CallStartEvent } from '@/lib/post-call-events';

/**
 * DialShree's call-start URL: "this call has just been put through to an agent".
 *
 * The CRM opens that lead's side panel on the agent's screen, live, so an
 * inbound / one-way agent — who never clicks a Call button — sees who is on
 * their headset the moment the call connects.
 *
 * Called by the dialer as a GET with the call in the query string, Vicidial
 * style:
 *
 *   /api/webhooks/dialshree/call-start?token=SECRET
 *     &phone=--A--phone_number--B--&user=--A--user--B--
 *     &uniqueid=--A--uniqueid--B--&lead_code=--A--vendor_lead_code--B--
 *     &campaign=--A--campaign--B--
 *
 * POST is accepted too, with the same fields in the query string, a form or a
 * JSON body, so a change of mind on the provider's side needs no code change.
 *
 * **Nothing is stored.** The call is recorded once, by the post-call webhook
 * (../call), so reports never count a half-finished call. This route only
 * finds the agent and the lead and pushes the event to the agent's open tabs
 * (see lib/post-call-events). Who gets it is the same per-user switch as the
 * after-call popup: User.postCallPopup.
 *
 * **Always 200 once authenticated**, with `result` saying what happened. The
 * dialer must never retry or hold a live call because a lead was not found;
 * `result` is there for whoever is testing the URL.
 */

export const dynamic = 'force-dynamic';

type Result =
  | 'opened'
  | 'not_accessible'
  | 'lead_not_found'
  | 'duplicate'
  | 'agent_not_found'
  | 'popup_off'
  | 'missing_fields';

/** Query string, then (for POST) a JSON or form body; first non-empty wins. */
async function readFields(req: NextRequest): Promise<Record<string, string>> {
  const fields: Record<string, string> = {};
  new URL(req.url).searchParams.forEach((v, k) => { fields[k] = v; });

  if (req.method === 'POST') {
    const type = req.headers.get('content-type') ?? '';
    try {
      if (type.includes('application/json')) {
        const body = await req.json();
        if (body && typeof body === 'object') {
          for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
            if (v !== null && v !== undefined && !(k in fields)) fields[k] = String(v);
          }
        }
      } else if (type.includes('form')) {
        const form = await req.formData();
        form.forEach((v, k) => { if (typeof v === 'string' && !(k in fields)) fields[k] = v; });
      }
    } catch {
      // An unreadable body is no worse than an empty one — the query string
      // is the documented carrier.
    }
  }
  return fields;
}

/** The first of several names a field may come under, minus unfilled placeholders. */
function pick(fields: Record<string, string>, ...names: string[]): string | null {
  for (const n of names) {
    const v = fields[n]?.trim();
    if (v && !isUnfilledPlaceholder(v)) return v;
  }
  return null;
}

async function handle(req: NextRequest) {
  if (!isDialshreeWebhookConfigured()) {
    console.error('[dialshree call-start] DIALSHREE_WEBHOOK_SECRET is not set — rejecting');
    return NextResponse.json({ status: false, error: 'Webhook not configured' }, { status: 503 });
  }

  const fields = await readFields(req);
  const provided = fields.token ?? req.headers.get('x-webhook-secret');
  if (!dialshreeSecretMatches(provided)) {
    return NextResponse.json({ status: false, error: 'Unauthorized' }, { status: 401 });
  }

  const seat = pick(fields, 'user', 'agent_user', 'agent');
  const phoneRaw = pick(fields, 'phone', 'phone_number');
  const phoneKey = phoneRaw ? phoneKeyOf(phoneRaw) : null;
  const leadCodeRaw = pick(fields, 'lead_code', 'vendor_lead_code');
  const leadCode = leadIdFromCode(leadCodeRaw);
  const uniqueId = pick(fields, 'uniqueid', 'unique_id');
  const campaign = pick(fields, 'campaign');

  const reply = (result: Result, extra: Record<string, unknown> = {}) => {
    console.log(
      `[dialshree call-start] ${result} seat=${seat ?? '-'} lead_code=${leadCodeRaw ?? '-'}` +
        ` uniqueid=${uniqueId ?? '-'} campaign=${campaign ?? '-'}` +
        `${extra.lead_id ? ` lead=${extra.lead_id}` : ''}`,
    );
    return NextResponse.json({ status: true, result, ...extra });
  };

  if (!seat || (!leadCode && (!phoneKey || phoneKey.length < 10))) {
    return reply('missing_fields', {
      message: 'Send user (the agent seat) and lead_code or a 10-digit phone.',
    });
  }

  try {
    const agent = await prisma.user.findUnique({
      where: { dialshreeId: seat },
      select: { id: true, role: true, teamId: true, isActive: true, postCallPopup: true },
    });
    if (!agent || !agent.isActive) return reply('agent_not_found');
    if (!agent.postCallPopup) return reply('popup_off');

    const visible = getLeadWhereClause(agent);
    const leadSelect = { id: true, name: true, phone: true, assignedTo: { select: { name: true } } } as const;

    // 1. The exact lead the dialer called, when it was uploaded with our id.
    // 2. Otherwise this agent's own lead on that number — most recently
    //    worked, since one student is usually several leads (one per college).
    // 3. Otherwise anyone's, purely so the notice can say whose it is.
    const byCode = leadCode
      ? await prisma.lead.findUnique({ where: { id: leadCode }, select: leadSelect })
      : null;
    const byPhone = !byCode && phoneKey && phoneKey.length >= 10
      ? (await prisma.lead.findFirst({
          where: { AND: [{ phone: phoneKey }, visible] },
          orderBy: { updatedAt: 'desc' },
          select: leadSelect,
        })) ??
        (await prisma.lead.findFirst({
          where: { phone: phoneKey },
          orderBy: { updatedAt: 'desc' },
          select: leadSelect,
        }))
      : null;
    const lead = byCode ?? byPhone;

    if (byCode && phoneKey && phoneKey.length >= 10 && byCode.phone !== phoneKey) {
      // Trust the id — it is the whole point of sending it — but leave a trail:
      // a mismatch means the dialer list is out of step with the CRM.
      console.warn(`[dialshree call-start] ${byCode.id} phone differs from the dialled number`);
    }

    const accessible = lead
      ? (await prisma.lead.count({ where: { AND: [{ id: lead.id }, visible] } })) > 0
      : false;

    const masked = await isMaskedRole(agent.role);
    const shownPhone = phoneKey && phoneKey.length >= 10 ? phoneKey : lead?.phone ?? null;

    const event: CallStartEvent = {
      id: uniqueId ?? randomUUID(),
      at: new Date().toISOString(),
      leadId: lead?.id ?? null,
      leadName: lead?.name ?? null,
      accessible,
      // Only needed, and only shown, when the lead is someone else's.
      assignedToName: lead && !accessible ? lead.assignedTo?.name ?? null : null,
      phone: shownPhone ? (masked ? maskPhone(shownPhone) : shownPhone) : null,
      matchedBy: byCode ? 'lead_code' : byPhone ? 'phone' : null,
    };

    if (!publishCallStart(agent.id, event)) return reply('duplicate', { lead_id: event.leadId });

    if (!lead) return reply('lead_not_found');
    if (!accessible) return reply('not_accessible', { lead_id: lead.id });
    return reply('opened', { lead_id: lead.id, matched_by: event.matchedBy });
  } catch (err) {
    // Still a 200: the call is live on the agent's headset either way, and a
    // dialer retry would only arrive later than the panel is useful.
    console.error('[dialshree call-start] failed:', err);
    return NextResponse.json({ status: true, result: 'error' });
  }
}

export const GET = handle;
export const POST = handle;
