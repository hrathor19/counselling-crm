import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { notifyPostCallChanged } from '@/lib/post-call-events';

/**
 * Dismiss one after-call popup without giving feedback.
 *
 * Recorded as SKIPPED rather than deleted, so "calls that went without
 * feedback" stays countable. Scoped to the caller's own calls in the query
 * itself — a skip can never close somebody else's popup.
 */
export async function POST(_req: Request, { params }: { params: { callLogId: string } }) {
  const session = await getServerSession(authOptions);
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { count } = await prisma.callLog.updateMany({
    where: { id: params.callLogId, agentId: session.user.id, feedbackPromptClosedAt: null },
    data: { feedbackPromptClosedAt: new Date(), feedbackPromptOutcome: 'SKIPPED' },
  });

  // Already closed (another tab got there first) is success, not an error —
  // the agent wanted it gone and it is gone.
  if (count > 0) notifyPostCallChanged(session.user.id);
  return NextResponse.json({ success: true });
}
