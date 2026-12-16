import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { needsCheckIn } from '@/lib/attendance-gate';
import { ATTENDANCE_REQUIRED_CODE, ATTENDANCE_REQUIRED_MESSAGE } from '@/lib/attendance-required';
import { z } from 'zod';
import { authOptions } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { hasPermission } from '@/lib/permissions';
import { canAccessLead } from '@/lib/lead-access';
import { istWallClockToInstant } from '@/lib/ist-time';
import { Feature } from '@prisma/client';
import { closePromptsForFeedback, announcePromptChange, PROMPT_WINDOW_HOURS } from '@/lib/post-call-prompts';

const feedbackSchema = z.object({
  feedbackOptionId: z.string().min(1, 'Please select a feedback option'),
  remarks:     z.string().trim().min(1, 'Remarks are required').max(1000),
  scheduledAt: z.string().nullable().optional(),
  // Set by the after-call popup: the call this feedback is about. See the
  // assignment exception below and lib/post-call-prompts.ts.
  callLogId:   z.string().nullable().optional(),
});

export async function GET(req: NextRequest, { params }: { params: { id: string } }) {
  const session = await getServerSession(authOptions);
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  try {
    const allowed = await canAccessLead(session.user, params.id);
    if (!allowed) return NextResponse.json({ error: 'Lead not found' }, { status: 404 });

    const feedbacks = await prisma.leadFeedback.findMany({
      where: { leadId: params.id },
      include: {
        agent: { select: { id: true, name: true } },
        feedbackOption: { select: { id: true, label: true } },
      },
      orderBy: { followUpNumber: 'asc' },
    });
    return NextResponse.json(feedbacks);
  } catch (err) {
    console.error('[lead-feedback GET]', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  const session = await getServerSession(authOptions);
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const canSubmit = await hasPermission(session.user.role, Feature.SUBMIT_FEEDBACK);
  if (!canSubmit) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

  // An agent works on the clock or not at all. Carries its own code so the
  // browser can offer to check them in rather than showing a bare error.
  if (await needsCheckIn(prisma, session.user)) {
    return NextResponse.json(
      { error: ATTENDANCE_REQUIRED_MESSAGE, code: ATTENDANCE_REQUIRED_CODE },
      { status: 403 },
    );
  }

  const lead = await prisma.lead.findUnique({
    where: { id: params.id },
    include: { _count: { select: { feedbacks: true } } },
  });

  if (!lead) return NextResponse.json({ error: 'Lead not found' }, { status: 404 });

  const body = await req.json();
  const parsed = feedbackSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  /**
   * The call the after-call popup is answering, if any — and only if it is
   * genuinely this agent's, still open, recent, and about this lead (or about
   * no lead yet: an unknown caller the agent has just identified).
   */
  const promptCall = parsed.data.callLogId
    ? await prisma.callLog.findFirst({
        where: {
          id: parsed.data.callLogId,
          agentId: session.user.id,
          feedbackPromptClosedAt: null,
          feedbackPromptAt: { gte: new Date(Date.now() - PROMPT_WINDOW_HOURS * 3600_000) },
          OR: [{ leadId: params.id }, { leadId: null }],
        },
        select: { id: true, leadId: true },
      })
    : null;

  /**
   * Agents may only log feedback on their own leads — with one exception.
   *
   * On inbound calling the dialer hands a call to whichever agent is free, so
   * the agent who spoke to a student is often not the one the lead is assigned
   * to. Refusing them would throw away the only first-hand account of the call.
   * The exception is narrow: the dialer itself must have attributed THIS call,
   * to THIS lead, to THIS agent (promptCall.leadId === lead). An unknown-caller
   * call grants nothing — the agent picked the lead from a search that only
   * lists leads they can already see, so the ordinary rule applies.
   */
  const spokeOnThisCall = promptCall?.leadId === params.id;
  if (
    session.user.role === 'COUNSELLING_AGENT' &&
    lead.assignedToId !== session.user.id &&
    !spokeOnThisCall
  ) {
    return NextResponse.json({ error: 'This lead is not assigned to you' }, { status: 403 });
  }

  const currentCount = lead._count.feedbacks;

  try {
    const { feedbackOptionId, remarks, scheduledAt } = parsed.data;

    const option = await prisma.feedbackOption.findFirst({
      where: { id: feedbackOptionId, isActive: true },
    });
    if (!option) {
      return NextResponse.json({ error: 'Invalid or inactive feedback option' }, { status: 400 });
    }

    const feedback = await prisma.$transaction(async (tx) => {
      const fb = await tx.leadFeedback.create({
        data: {
          leadId:          params.id,
          agentId:         session.user.id,
          feedbackOptionId,
          remarks:         remarks ?? null,
          followUpNumber:  currentCount + 1,
        },
        include: {
          agent:          { select: { id: true, name: true } },
          feedbackOption: { select: { id: true, label: true } },
        },
      });

      // Keep Lead.currentFeedbackOptionId in sync with the latest feedback.
      // This is the ONLY place Lead.updatedAt is advanced — see the note on the
      // field in schema.prisma. It is stamped by hand because the field is not
      // `@updatedAt`, so that reassignments and other incidental writes leave
      // the lead's "last activity" time alone.
      await tx.lead.update({
        where: { id: params.id },
        data:  { currentFeedbackOptionId: feedbackOptionId, updatedAt: new Date() },
      });

      if (scheduledAt) {
        // Reads an offset-less wall clock as IST rather than as the server's
        // local time; a value that already carries a zone passes through.
        const scheduledDate = istWallClockToInstant(scheduledAt);
        if (scheduledDate && scheduledDate > new Date()) {
          // Cancel previous pending scheduled calls for this lead + agent
          await tx.scheduledCall.updateMany({
            where: { leadId: params.id, agentId: session.user.id, status: 'PENDING' },
            data:  { status: 'CANCELLED' },
          });
          await tx.scheduledCall.create({
            data: {
              leadId:      params.id,
              agentId:     session.user.id,
              scheduledAt: scheduledDate,
              status:      'PENDING',
            },
          });
        }
      }

      // An unknown caller the agent has now identified: attach the call to
      // the lead, so it shows in that lead's call history and reports from
      // here on. Only ever fills an empty link — never re-points a call the
      // dialer already matched.
      if (promptCall && promptCall.leadId === null) {
        await tx.callLog.updateMany({
          where: { id: promptCall.id, leadId: null },
          data: { leadId: params.id },
        });
      }

      // Feedback answers any after-call popup waiting on this lead for this
      // agent, wherever it was given from — see closePromptsForFeedback.
      const closedPrompt = await closePromptsForFeedback(tx, {
        agentId: session.user.id,
        leadId: params.id,
        callLogId: promptCall?.id ?? null,
      });

      return { fb, closedPrompt };
    });

    // After commit, so the agent's other tabs re-read a queue that already
    // reflects it.
    if (feedback.closedPrompt) announcePromptChange(session.user.id);

    return NextResponse.json({ success: true, ...feedback.fb }, { status: 201 });
  } catch (err) {
    console.error('[lead-feedback POST]', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
