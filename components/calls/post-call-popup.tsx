'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useSession } from 'next-auth/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  PhoneIncoming, PhoneOutgoing, Phone, ChevronLeft, ChevronRight, ExternalLink,
  Search, Loader2, UserRound, AlertTriangle, MessageSquareText, Minimize2, SkipForward,
} from 'lucide-react';
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/use-toast';
import { ToastAction } from '@/components/ui/toast';
import { LeadDetailDrawer } from '@/components/leads/lead-detail-drawer';
import { usePermissions } from '@/lib/usePermissions';
import { cn } from '@/lib/utils';
import { formatIstDateTime } from '@/lib/ist-time';
import { LeadFeedbackForm, type FeedbackOptionItem } from '@/components/leads/lead-feedback-form';
import { playChime } from '@/components/notifications/notification-bell';
import type { PostCallPrompt } from '@/lib/post-call-prompts';
import type { CallStartEvent } from '@/lib/post-call-events';

/** Shown in the background tab's title while a popup is waiting. */
const ATTENTION_TITLE = 'Call ended · feedback needed';

/**
 * How recent a call must be to announce itself. A call that ended moments ago
 * chimes and re-opens a minimised popup; one that has been waiting since
 * before a page reload just shows quietly — reloading should not ring.
 */
const JUST_ENDED_MS = 2 * 60_000;

/**
 * Puts a message in the tab title until the agent looks at the tab, so a call
 * that arrives while they are in another tab or app is not missed.
 */
function flagTab(message: string) {
  if (document.visibilityState !== 'hidden') return;
  const original = document.title.replace(/^.* — /, '');
  document.title = `${message} — ${original}`;
  const restore = () => {
    if (document.visibilityState === 'visible') {
      document.title = original;
      document.removeEventListener('visibilitychange', restore);
    }
  };
  document.addEventListener('visibilitychange', restore);
}

/** "3:41" — the same clock the drawer's call history uses. */
function clock(seconds: number | null): string | null {
  if (seconds === null || seconds === undefined) return null;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

interface SearchHit {
  id: string;
  name: string;
  phone: string;
  city: string | null;
  course: string | null;
  assignedTo: { name: string } | null;
}

/**
 * The after-call feedback popup.
 *
 * Mounted once for the whole app (see app/providers.tsx), because an inbound
 * agent can be anywhere — All Leads, a lead's profile page, their KPI screen —
 * when the call on their headset ends.
 *
 * Does nothing at all for a user who does not have the popup switched on in
 * Manage Users: one cheap request a minute to notice if that changes, and no
 * stream held open.
 */
export function PostCallPopup() {
  const { status } = useSession();
  if (status !== 'authenticated') return null;
  return <PostCallPopupInner />;
}

function PostCallPopupInner() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const { can } = usePermissions();
  const canSubmit = can('SUBMIT_FEEDBACK');

  const [prompts, setPrompts] = useState<PostCallPrompt[]>([]);
  const [streamOpen, setStreamOpen] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [minimized, setMinimized] = useState(false);
  const [skipping, setSkipping] = useState(false);
  // Prompts answered in this tab — hidden immediately, before the server's
  // next snapshot confirms it, so the popup never flickers back.
  const [resolved, setResolved] = useState<Set<string>>(() => new Set());
  const seenIds = useRef<Set<string>>(new Set());

  /**
   * The lead the dialer has just put through to this agent, shown in the same
   * side panel All Leads uses. Keyed per call so each one opens fresh on
   * Overview. See /api/webhooks/dialshree/call-start.
   */
  const [screenPop, setScreenPop] = useState<{ leadId: string; callId: string } | null>(null);
  const screenPopRef = useRef<HTMLDivElement>(null);
  const handledCallStarts = useRef<Set<string>>(new Set());
  // The stream effect below is set up once; this always points at the
  // current render's handler so it sees the current popup state.
  const onCallStartRef = useRef<(event: CallStartEvent) => void>(() => {});

  /**
   * Is the popup on for me? Re-asked every minute while the stream is closed,
   * so an admin switching it on takes effect without the agent signing out.
   * The same request delivers whatever is already waiting.
   */
  const { data: pending } = useQuery<{ enabled: boolean; prompts: PostCallPrompt[] }>({
    queryKey: ['post-call-pending'],
    queryFn: () => fetch('/api/post-call/pending').then((r) => (r.ok ? r.json() : { enabled: false, prompts: [] })),
    refetchInterval: streamOpen ? false : 60_000,
    refetchOnWindowFocus: !streamOpen,
  });
  const enabled = pending?.enabled ?? false;

  useEffect(() => {
    if (pending?.enabled) setPrompts(pending.prompts);
    else if (pending && !pending.enabled) setPrompts([]);
  }, [pending]);

  // The live queue. EventSource reconnects by itself after a drop or the
  // server's 30-minute cap, and the server re-sends the full queue on connect.
  useEffect(() => {
    if (!enabled) return;
    const es = new EventSource('/api/post-call/stream');
    es.addEventListener('open', () => setStreamOpen(true));
    es.addEventListener('prompts', (e) => {
      try {
        setPrompts(JSON.parse((e as MessageEvent).data) as PostCallPrompt[]);
      } catch { /* malformed frame — the next one replaces it */ }
    });
    es.addEventListener('call-start', (e) => {
      try {
        onCallStartRef.current(JSON.parse((e as MessageEvent).data) as CallStartEvent);
      } catch { /* malformed frame — nothing to open */ }
    });
    es.addEventListener('disabled', () => {
      es.close();
      setStreamOpen(false);
      setPrompts([]);
      qc.invalidateQueries({ queryKey: ['post-call-pending'] });
    });
    es.addEventListener('error', () => setStreamOpen(false));
    return () => {
      es.close();
      setStreamOpen(false);
    };
  }, [enabled, qc]);

  const queue = useMemo(() => prompts.filter((p) => !resolved.has(p.callLogId)), [prompts, resolved]);

  /**
   * A call that has just ended: bring the popup up (even if the agent had
   * minimised it), chime, and flag the tab if they are looking at another one.
   */
  useEffect(() => {
    const fresh = queue.filter((p) => !seenIds.current.has(p.callLogId));
    queue.forEach((p) => seenIds.current.add(p.callLogId));
    const justEnded = fresh.some((p) => Date.now() - new Date(p.promptedAt).getTime() < JUST_ENDED_MS);
    if (justEnded) {
      setMinimized(false);
      playChime();
      if (document.visibilityState === 'hidden' && !document.title.startsWith(ATTENTION_TITLE)) {
        const original = document.title;
        document.title = `${ATTENTION_TITLE} — ${original}`;
        const restore = () => {
          if (document.visibilityState === 'visible') {
            document.title = original;
            document.removeEventListener('visibilitychange', restore);
          }
        };
        document.addEventListener('visibilitychange', restore);
      }
    }
  }, [queue]);

  // Keep the agent on the call they are writing about. A new call arriving
  // only bumps the counter; the active one changes only when it is answered.
  useEffect(() => {
    if (queue.length === 0) { setActiveId(null); return; }
    if (!activeId || !queue.some((p) => p.callLogId === activeId)) setActiveId(queue[0].callLogId);
  }, [queue, activeId]);

  /**
   * A call has just been put through to this agent.
   *
   * Opens the lead straight away, unless doing so would get in the agent's way
   * or throw away their work — then it offers the lead in a notice instead:
   * - the after-call popup is up (the dialer often connects the next call
   *   before the last one's feedback is in);
   * - the panel already open from an earlier call has unsaved remarks.
   */
  onCallStartRef.current = (event: CallStartEvent) => {
    if (handledCallStarts.current.has(event.id)) return;
    handledCallStarts.current.add(event.id);

    const who = event.leadName ?? event.phone ?? 'Unknown number';
    flagTab(`Call connected · ${who}`);

    if (!event.leadId) {
      toast({
        title: 'Call connected',
        description: `${event.phone ?? 'This number'} is not a lead in the CRM. You can pick the lead when the call ends.`,
        duration: 15_000,
      });
      return;
    }
    if (!event.accessible) {
      toast({
        title: `Call connected: ${who}`,
        description: `This lead is assigned to ${event.assignedToName ?? 'another counsellor'}, so it can't open here. You can add feedback when the call ends.`,
        duration: 15_000,
      });
      return;
    }

    const leadId = event.leadId;
    const open = () => {
      setMinimized(true);
      setScreenPop({ leadId, callId: event.id });
    };
    const popupShowing = queue.length > 0 && !minimized;
    const unsavedRemarks = Array.from(screenPopRef.current?.querySelectorAll('textarea') ?? [])
      .some((t) => t.value.trim() !== '');

    if (popupShowing || unsavedRemarks) {
      toast({
        title: `Call connected: ${who}`,
        description: popupShowing
          ? 'Finish the feedback for your last call, then open this lead.'
          : 'Your unsaved remarks are still open. Open this lead when you are ready.',
        action: <ToastAction altText={`Open ${who}`} onClick={open}>Open</ToastAction>,
        duration: 60_000,
      });
      return;
    }
    setScreenPop({ leadId, callId: event.id });
  };

  const { data: feedbackOptions = [] } = useQuery<FeedbackOptionItem[]>({
    queryKey: ['feedback-options'],
    queryFn: () =>
      fetch('/api/feedback-options').then(async (r) => {
        const d = await r.json();
        return Array.isArray(d) ? d : [];
      }),
    enabled: canSubmit && queue.length > 0,
  });

  const drawer = screenPop ? (
    <div ref={screenPopRef}>
      <LeadDetailDrawer
        key={screenPop.callId}
        leadId={screenPop.leadId}
        onClose={() => setScreenPop(null)}
        canSubmitFeedback={canSubmit}
      />
    </div>
  ) : null;

  if (!enabled || queue.length === 0) return drawer;

  const index = Math.max(0, queue.findIndex((p) => p.callLogId === activeId));
  const active = queue[index];

  function markResolved(id: string) {
    setResolved((prev) => new Set(prev).add(id));
  }

  async function skip() {
    if (!active || skipping) return;
    setSkipping(true);
    try {
      await fetch(`/api/post-call/${active.callLogId}/skip`, { method: 'POST' });
      markResolved(active.callLogId);
      toast({ title: 'Call skipped', description: 'You can still add feedback from the lead.' });
    } catch {
      toast({ variant: 'destructive', title: 'Could not skip', description: 'Check your connection and try again.' });
    } finally {
      setSkipping(false);
    }
  }

  function afterSaved(callLogId: string, leadId: string) {
    markResolved(callLogId);
    qc.invalidateQueries({ queryKey: ['lead-detail', leadId] });
    qc.invalidateQueries({ queryKey: ['lead-calls', leadId] });
    qc.invalidateQueries({ queryKey: ['lead-schedule', leadId] });
    qc.invalidateQueries({ queryKey: ['my-leads'] });
    qc.invalidateQueries({ queryKey: ['all-leads'] });
    qc.invalidateQueries({ queryKey: ['feedback-category-counts'] });
  }

  if (minimized) {
    return (
      <>
      {drawer}
      <button
        type="button"
        onClick={() => setMinimized(false)}
        className="fixed bottom-5 right-5 z-[60] flex items-center gap-3 rounded-full border border-emerald-500/30 bg-card py-2 pl-2 pr-4 text-sm shadow-lg ring-1 ring-black/5 transition hover:-translate-y-0.5 hover:shadow-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={`${queue.length} call${queue.length === 1 ? '' : 's'} waiting for feedback — open`}
      >
        <span className="relative flex h-8 w-8 items-center justify-center rounded-full bg-emerald-600 text-white">
          <Phone className="h-4 w-4" />
          <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-500 px-1 text-[10px] font-bold leading-none text-white tabular-nums">
            {queue.length}
          </span>
        </span>
        <span className="text-left leading-tight">
          <span className="block font-semibold">{queue.length === 1 ? 'Call needs feedback' : `${queue.length} calls need feedback`}</span>
          <span className="block text-xs text-muted-foreground">Click to continue</span>
        </span>
      </button>
      </>
    );
  }

  return (
    <>
    {drawer}
    <Dialog open onOpenChange={(open) => { if (!open) setMinimized(true); }}>
      <DialogContent
        className="max-h-[92dvh] max-w-3xl gap-0 overflow-y-auto p-0"
        // A stray click beside the dialog must not throw away a half-typed
        // remark. Escape and the X both minimise — deliberate, and reversible.
        onInteractOutside={(e) => e.preventDefault()}
      >
        <CallHeader
          prompt={active}
          index={index}
          total={queue.length}
          onPrev={() => setActiveId(queue[(index - 1 + queue.length) % queue.length].callLogId)}
          onNext={() => setActiveId(queue[(index + 1) % queue.length].callLogId)}
        />
        {/* Keyed per call so the form and the lead search start fresh for each. */}
        <PromptBody
          key={active.callLogId}
          prompt={active}
          canSubmit={canSubmit}
          feedbackOptions={feedbackOptions}
          onSaved={afterSaved}
        />
        <div className="flex flex-wrap items-center justify-between gap-2 border-t bg-muted/30 px-5 py-3">
          <p className="text-[11px] text-muted-foreground">
            Press <kbd className="rounded border bg-background px-1 font-mono text-[10px]">Enter</kbd> in Remarks to save.
          </p>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" onClick={() => setMinimized(true)}>
              <Minimize2 className="mr-1.5 h-3.5 w-3.5" /> Later
            </Button>
            <Button variant="outline" size="sm" onClick={skip} disabled={skipping}>
              {skipping
                ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                : <SkipForward className="mr-1.5 h-3.5 w-3.5" />}
              Skip this call
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
    </>
  );
}

// ─── Header: what the call was ───────────────────────────────────────────────

function CallHeader({
  prompt, index, total, onPrev, onNext,
}: {
  prompt: PostCallPrompt;
  index: number;
  total: number;
  onPrev: () => void;
  onNext: () => void;
}) {
  const { call } = prompt;
  const DirectionIcon = call.direction === 'outbound' ? PhoneOutgoing : PhoneIncoming;
  const talked = clock(call.talkTimeSeconds);
  const facts = [
    call.direction === 'inbound' ? 'Inbound call' : call.direction === 'outbound' ? 'Outbound call' : 'Call',
    talked ? `Talked ${talked}` : null,
    call.endedAt ? `ended ${formatIstDateTime(call.endedAt)}` : null,
  ].filter(Boolean);

  return (
    <DialogHeader className="flex-row items-center gap-3 space-y-0 border-b px-5 py-4 pr-14 text-left">
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
        <DirectionIcon className="h-5 w-5" />
      </span>
      <div className="min-w-0 flex-1">
        <DialogTitle className="text-base">Call ended — add feedback</DialogTitle>
        <DialogDescription className="mt-0.5 truncate text-xs">{facts.join(' · ')}</DialogDescription>
      </div>
      {total > 1 && (
        <div className="flex shrink-0 items-center gap-1 rounded-full border bg-muted/40 p-0.5">
          <button
            type="button"
            onClick={onPrev}
            className="flex h-6 w-6 items-center justify-center rounded-full text-muted-foreground hover:bg-background hover:text-foreground"
            aria-label="Previous call"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
          <span className="px-1 text-xs font-medium tabular-nums">
            {index + 1} of {total}
          </span>
          <button
            type="button"
            onClick={onNext}
            className="flex h-6 w-6 items-center justify-center rounded-full text-muted-foreground hover:bg-background hover:text-foreground"
            aria-label="Next call"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </DialogHeader>
  );
}

// ─── Body: who it was with, and the form ─────────────────────────────────────

function PromptBody({
  prompt, canSubmit, feedbackOptions, onSaved,
}: {
  prompt: PostCallPrompt;
  canSubmit: boolean;
  feedbackOptions: FeedbackOptionItem[];
  onSaved: (callLogId: string, leadId: string) => void;
}) {
  // An unknown caller the agent has identified from the search.
  const [picked, setPicked] = useState<SearchHit | null>(null);
  const leadId = prompt.lead?.id ?? picked?.id ?? null;
  const leadName = prompt.lead?.name ?? picked?.name ?? '';

  return (
    <div className="grid gap-0 md:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
      <div className="border-b px-5 py-4 md:border-b-0 md:border-r">
        {prompt.lead ? (
          <LeadCard lead={prompt.lead} />
        ) : (
          <UnknownCaller phone={prompt.call.phoneNumber} picked={picked} onPick={setPicked} />
        )}
      </div>
      <div className="px-5 py-4">
        {leadId ? (
          <LeadFeedbackForm
            leadId={leadId}
            callLogId={prompt.callLogId}
            feedbackOptions={feedbackOptions}
            canSubmit={canSubmit}
            autoFocusFeedback
            submitLabel="Save feedback"
            successTitle={(scheduled) =>
              scheduled ? `Feedback saved for ${leadName} · Call scheduled` : `Feedback saved for ${leadName}`
            }
            onSubmitted={() => onSaved(prompt.callLogId, leadId)}
          />
        ) : (
          <div className="flex h-full min-h-[200px] flex-col items-center justify-center rounded-lg border border-dashed px-6 text-center">
            <MessageSquareText className="h-6 w-6 text-muted-foreground/60" />
            <p className="mt-2 text-sm font-medium">Find the lead to add feedback</p>
            <p className="mt-1 text-xs text-muted-foreground">
              Search on the left. If this is a new enquiry, skip the call and add the lead first.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

function Detail({ label, value }: { label: string; value: string | null | undefined }) {
  return (
    <div className="min-w-0">
      <dt className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">{label}</dt>
      <dd className="truncate text-sm text-foreground" title={value ?? undefined}>{value || '—'}</dd>
    </div>
  );
}

function LeadCard({ lead }: { lead: NonNullable<PostCallPrompt['lead']> }) {
  const place = [lead.city, lead.state].filter(Boolean).join(', ');
  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-lg font-semibold leading-tight">{lead.name}</p>
          <p className="mt-0.5 font-mono text-xs text-muted-foreground">{lead.id}</p>
        </div>
        <a
          href={`/leads/${lead.id}/profile`}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-primary hover:bg-primary/10"
        >
          Profile <ExternalLink className="h-3 w-3" />
        </a>
      </div>

      {lead.assignedElsewhere && lead.assignedTo && (
        <p className="flex items-start gap-2 rounded-md border border-amber-300/50 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            Assigned to <span className="font-semibold">{lead.assignedTo.name}</span>. You took this call, so your
            feedback is saved on the lead under your name.
          </span>
        </p>
      )}

      <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
        <Detail label="Phone" value={lead.phone} />
        <Detail label="Course" value={lead.course} />
        <div className="col-span-2"><Detail label="College" value={lead.college} /></div>
        <Detail label="City / State" value={place} />
        <Detail label="Lead code" value={lead.campaign} />
      </dl>

      <div className="rounded-lg border bg-muted/30 p-3">
        <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
          Latest feedback{lead.followUpCount > 0 ? ` · ${lead.followUpCount} so far` : ''}
        </p>
        {lead.latestFeedback ? (
          <div className="mt-1.5 space-y-1">
            <span className="inline-flex rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-[11px] font-semibold text-primary">
              {lead.latestFeedback.label}
            </span>
            {lead.latestFeedback.remarks && (
              <p className="line-clamp-3 text-sm text-foreground/90">{lead.latestFeedback.remarks}</p>
            )}
            <p className="text-[11px] text-muted-foreground">
              {lead.latestFeedback.agentName} · {formatIstDateTime(lead.latestFeedback.createdAt)}
            </p>
          </div>
        ) : (
          <p className="mt-1 text-sm text-muted-foreground">No feedback yet — fresh lead.</p>
        )}
      </div>
    </div>
  );
}

/**
 * A number the CRM has no lead for. The agent spoke to them, so offer a quick
 * search — the student often rings from a parent's or a second phone. The
 * search only lists leads this user can already see (/api/leads/search
 * applies the usual visibility rules), and saving feedback attaches the call
 * to the chosen lead.
 */
function UnknownCaller({
  phone, picked, onPick,
}: {
  phone: string;
  picked: SearchHit | null;
  onPick: (hit: SearchHit | null) => void;
}) {
  const [q, setQ] = useState('');
  const [debounced, setDebounced] = useState('');

  useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);

  const { data: hits = [], isFetching } = useQuery<SearchHit[]>({
    queryKey: ['post-call-lead-search', debounced],
    queryFn: () =>
      fetch(`/api/leads/search?q=${encodeURIComponent(debounced)}`).then(async (r) => {
        const d = await r.json();
        return Array.isArray(d) ? d : [];
      }),
    enabled: debounced.length >= 2 && !picked,
  });

  if (picked) {
    return (
      <div className="space-y-3">
        <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Call from {phone}</p>
        <div className="flex items-start justify-between gap-3 rounded-lg border bg-muted/30 p-3">
          <div className="min-w-0">
            <p className="truncate font-semibold">{picked.name}</p>
            <p className="font-mono text-xs text-muted-foreground">{picked.id}</p>
            <p className="mt-1 truncate text-xs text-muted-foreground">
              {[picked.course, picked.city].filter(Boolean).join(' · ') || '—'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => onPick(null)}
            className="shrink-0 text-xs font-medium text-primary hover:underline"
          >
            Change
          </button>
        </div>
        <p className="text-[11px] text-muted-foreground">Saving feedback will link this call to {picked.name}.</p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2.5">
        <span className="flex h-9 w-9 items-center justify-center rounded-full bg-muted text-muted-foreground">
          <UserRound className="h-4 w-4" />
        </span>
        <div>
          <p className="font-mono text-sm font-semibold">{phone}</p>
          <p className="text-xs text-muted-foreground">No lead in the CRM has this number.</p>
        </div>
      </div>
      <div className="relative">
        <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search by name, LID or phone…"
          className="h-9 w-full rounded-md border border-input bg-background pl-8 pr-8 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
          aria-label="Search leads"
        />
        {isFetching && <Loader2 className="absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 animate-spin text-muted-foreground" />}
      </div>
      {debounced.length >= 2 && (
        <ul className="max-h-56 divide-y overflow-y-auto rounded-md border">
          {hits.length === 0 && !isFetching ? (
            <li className="px-3 py-3 text-center text-xs text-muted-foreground">No matching leads.</li>
          ) : (
            hits.map((h) => (
              <li key={h.id}>
                <button
                  type="button"
                  onClick={() => onPick(h)}
                  className={cn('flex w-full items-center justify-between gap-3 px-3 py-2 text-left hover:bg-muted/50')}
                >
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium">{h.name}</span>
                    <span className="block truncate text-[11px] text-muted-foreground">
                      {h.id}{h.course ? ` · ${h.course}` : ''}{h.city ? ` · ${h.city}` : ''}
                    </span>
                  </span>
                  <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{h.phone}</span>
                </button>
              </li>
            ))
          )}
        </ul>
      )}
    </div>
  );
}
