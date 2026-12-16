import type { Prisma, Role } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { isMaskedRole } from '@/lib/permissions';
import { maskEmail, maskPhone } from '@/lib/data-masking';
import { notifyPostCallChanged } from '@/lib/post-call-events';

/**
 * How far back an unanswered popup is still worth asking about.
 *
 * An agent back from lunch should find the calls they took before it still
 * waiting; an agent logging in tomorrow should not be greeted by yesterday's.
 * Twelve hours covers any one shift without carrying anything into the next.
 */
export const PROMPT_WINDOW_HOURS = 12;

/** Plenty for back-to-back calls; a queue longer than this is a backlog, not a popup. */
const MAX_PROMPTS = 20;

export interface PostCallPrompt {
  callLogId: string;
  promptedAt: string;
  call: {
    direction: 'inbound' | 'outbound' | null;
    startedAt: string | null;
    endedAt: string | null;
    talkTimeSeconds: number | null;
    /** The dialer's number, masked for a masked role. Shown when no lead matched. */
    phoneNumber: string;
    hasRecording: boolean;
  };
  /** Null when the number matched no lead — the popup then offers a search. */
  lead: {
    id: string;
    name: string;
    phone: string;
    email: string;
    city: string | null;
    state: string | null;
    course: string | null;
    college: string | null;
    campaign: string | null;
    leadStage: string | null;
    assignedTo: { id: string; name: string } | null;
    /** True when the lead is assigned to somebody other than the viewer. */
    assignedElsewhere: boolean;
    followUpCount: number;
    latestFeedback: {
      label: string;
      remarks: string | null;
      createdAt: string;
      agentName: string;
    } | null;
  } | null;
}

/** Narrows a dialer call_type to the two values the popup labels. */
function directionOf(callType: string | null): 'inbound' | 'outbound' | null {
  const t = (callType ?? '').trim().toLowerCase();
  if (t.startsWith('in')) return 'inbound';
  if (t.startsWith('out')) return 'outbound';
  return null;
}

/** Calls still waiting on this agent, oldest first — the order they were taken in. */
export async function loadPendingPrompts(user: { id: string; role: Role }): Promise<PostCallPrompt[]> {
  const since = new Date(Date.now() - PROMPT_WINDOW_HOURS * 3600_000);

  const calls = await prisma.callLog.findMany({
    where: {
      agentId: user.id,
      feedbackPromptAt: { gte: since },
      feedbackPromptClosedAt: null,
    },
    orderBy: { feedbackPromptAt: 'asc' },
    take: MAX_PROMPTS,
    select: {
      id: true,
      feedbackPromptAt: true,
      callType: true,
      startedAt: true,
      endedAt: true,
      talkTimeSeconds: true,
      phoneNumber: true,
      recordingUrl: true,
      lead: {
        select: {
          id: true, name: true, phone: true, email: true, city: true, state: true,
          course: true, college: true, campaign: true, leadStage: true,
          assignedTo: { select: { id: true, name: true } },
          _count: { select: { feedbacks: true } },
          feedbacks: {
            take: 1,
            orderBy: { followUpNumber: 'desc' },
            select: {
              remarks: true, createdAt: true,
              feedbackOption: { select: { label: true } },
              agent: { select: { name: true } },
            },
          },
        },
      },
    },
  });

  if (calls.length === 0) return [];
  const masked = await isMaskedRole(user.role);

  return calls.map((c) => {
    const l = c.lead;
    const latest = l?.feedbacks[0];
    return {
      callLogId: c.id,
      promptedAt: (c.feedbackPromptAt ?? new Date()).toISOString(),
      call: {
        direction: directionOf(c.callType),
        startedAt: c.startedAt?.toISOString() ?? null,
        endedAt: c.endedAt?.toISOString() ?? null,
        talkTimeSeconds: c.talkTimeSeconds,
        phoneNumber: masked ? maskPhone(c.phoneNumber) : c.phoneNumber,
        hasRecording: Boolean(c.recordingUrl),
      },
      lead: l
        ? {
            id: l.id,
            name: l.name,
            phone: masked ? maskPhone(l.phone) : l.phone,
            email: masked ? maskEmail(l.email) : l.email,
            city: l.city,
            state: l.state,
            course: l.course,
            college: l.college,
            campaign: l.campaign,
            leadStage: l.leadStage,
            assignedTo: l.assignedTo,
            assignedElsewhere: !!l.assignedTo && l.assignedTo.id !== user.id,
            followUpCount: l._count.feedbacks,
            latestFeedback: latest
              ? {
                  label: latest.feedbackOption.label,
                  remarks: latest.remarks,
                  createdAt: latest.createdAt.toISOString(),
                  agentName: latest.agent.name,
                }
              : null,
          }
        : null,
    };
  });
}

/**
 * Resolve every popup that a just-saved feedback answers.
 *
 * Two ways in: the popup's own Save names its call explicitly, and feedback
 * given anywhere else (the drawer, the profile page) for a lead closes that
 * agent's open popups for the same lead — the question the popup was going to
 * ask has just been answered, so asking again would be a nag.
 *
 * Runs inside the feedback transaction so the feedback and the popup's state
 * can never disagree. Returns whether anything closed, so the caller knows to
 * nudge the agent's open tabs.
 */
export async function closePromptsForFeedback(
  tx: Prisma.TransactionClient,
  args: { agentId: string; leadId: string; callLogId?: string | null },
): Promise<boolean> {
  const now = new Date();
  const since = new Date(now.getTime() - PROMPT_WINDOW_HOURS * 3600_000);
  const { count } = await tx.callLog.updateMany({
    where: {
      agentId: args.agentId,
      feedbackPromptClosedAt: null,
      feedbackPromptAt: { gte: since },
      OR: [
        { leadId: args.leadId },
        ...(args.callLogId ? [{ id: args.callLogId }] : []),
      ],
    },
    data: { feedbackPromptClosedAt: now, feedbackPromptOutcome: 'FEEDBACK' },
  });
  return count > 0;
}

/** Nudge the agent's open tabs after a transaction that closed something commits. */
export function announcePromptChange(userId: string): void {
  notifyPostCallChanged(userId);
}
