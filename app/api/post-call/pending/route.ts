import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { loadPendingPrompts } from '@/lib/post-call-prompts';

export const dynamic = 'force-dynamic';

/**
 * The popup's starting point: is it switched on for me, and what is waiting.
 *
 * `enabled` is read from the database, not the session, so an admin flipping
 * the switch in Manage Users takes effect within a minute without the agent
 * signing out — the client re-asks on an interval while its stream is closed.
 */
export async function GET() {
  const session = await getServerSession(authOptions);
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const me = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { postCallPopup: true },
  });
  if (!me?.postCallPopup) return NextResponse.json({ enabled: false, prompts: [] });

  const prompts = await loadPendingPrompts(session.user);
  return NextResponse.json({ enabled: true, prompts });
}
