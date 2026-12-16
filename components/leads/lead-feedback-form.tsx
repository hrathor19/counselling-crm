'use client';

import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { CalendarClock, CheckCircle2, Loader2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/use-toast';
import { failIfAttendanceBlock, isAttendanceError } from '@/lib/attendance-required';
import { triggerCelebration, isCelebrationFeedback } from '@/lib/celebrate';
import { istWallClockToInstant, instantToIstWallClock } from '@/lib/ist-time';

export interface FeedbackOptionItem {
  id: string;
  label: string;
  description?: string | null;
}

const followUpSchema = z.object({
  feedbackOptionId: z.string().min(1, 'Please select a feedback option'),
  remarks: z.string().trim().min(1, 'Remarks are required').max(1000),
});
type FollowUpForm = z.infer<typeof followUpSchema>;

/**
 * The feedback form — outcome, remarks, optional next call — shared by the lead
 * drawer's follow-up slots and the after-call popup, so both save the same way:
 * Enter submits, the schedule is read as IST, an agent who has not checked in
 * is sent to the check-in dialog, and a win still sets off the celebration.
 *
 * `callLogId` is the after-call popup's: it tells the server which call this
 * feedback answers (see app/api/leads/[id]/feedback).
 */
export function LeadFeedbackForm({
  leadId,
  feedbackOptions,
  canSubmit,
  callLogId,
  successTitle,
  onSubmitted,
  submitLabel = 'Save & Mark Complete',
  autoFocusFeedback = false,
}: {
  leadId: string;
  feedbackOptions: FeedbackOptionItem[];
  canSubmit: boolean;
  callLogId?: string | null;
  successTitle: (scheduled: boolean) => string;
  onSubmitted: () => void;
  submitLabel?: string;
  autoFocusFeedback?: boolean;
}) {
  const { toast } = useToast();
  const [scheduledAt, setScheduledAt] = useState('');

  const { register, handleSubmit, setValue, reset, formState: { errors } } = useForm<FollowUpForm>({
    resolver: zodResolver(followUpSchema),
  });

  // Stated as an IST wall clock because that is the frame of reference the
  // input itself displays — deriving it from toISOString() compared a UTC
  // instant against a local-time input, leaving the bound 5h30m too loose.
  const minDateTime = instantToIstWallClock(new Date(Date.now() + 60_000));

  const mutation = useMutation({
    mutationFn: (data: FollowUpForm) => {
      // Send an absolute instant, not the picker's bare wall clock: an
      // offset-less string is parsed in the *server's* timezone, which put
      // every production schedule 5h30m late. See lib/ist-time.ts.
      const scheduledInstant = scheduledAt ? istWallClockToInstant(scheduledAt) : null;
      return fetch(`/api/leads/${leadId}/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...data,
          scheduledAt: scheduledInstant?.toISOString() ?? null,
          ...(callLogId ? { callLogId } : {}),
        }),
      }).then(async (r) => {
        const json = await r.json();
        if (json.error) {
          failIfAttendanceBlock(json);
          throw new Error(typeof json.error === 'string' ? json.error : 'Failed to save');
        }
        return json;
      });
    },
    onSuccess: (_, variables) => {
      const selectedLabel = feedbackOptions.find((o) => o.id === variables.feedbackOptionId)?.label ?? '';
      if (isCelebrationFeedback(selectedLabel)) {
        triggerCelebration();
      }
      toast({ title: successTitle(!!scheduledAt) });
      onSubmitted();
      reset();
      setScheduledAt('');
    },
    onError: (err: Error) => {
      // The check-in dialog is already open and says it better than a toast.
      if (isAttendanceError(err)) return;
      toast({ variant: 'destructive', title: 'Error', description: err.message });
    },
  });

  const submitFollowUp = handleSubmit((d) => mutation.mutate(d));

  /**
   * Enter saves the follow-up instead of adding a line to Remarks.
   *
   * An agent types a short remark and moves on, so the newline was almost never
   * what they wanted and the reach for the button cost a second on every call.
   * Shift+Enter still inserts a newline for the occasional longer note.
   *
   * Two guards: a keystroke while the save is already in flight is ignored, so
   * holding Enter cannot fire duplicate submissions; and an Enter that is
   * closing an IME composition is left alone, since for anyone typing in an
   * Indic script that key press is confirming a character, not finishing input.
   */
  function remarksKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    if (!mutation.isPending && feedbackOptions.length > 0) void submitFollowUp();
  }

  return (
    <form onSubmit={submitFollowUp} className="space-y-3">
      <div className="space-y-1.5">
        <label className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
          Feedback <span className="text-destructive">*</span>
        </label>
        {/*
          Only claim a missing configuration when the options fetch actually
          ran. The query is gated on canSubmit, so an empty list otherwise
          just means "not allowed to submit" — and reporting that as an admin
          config problem sends people looking in the wrong place entirely.
        */}
        {canSubmit && feedbackOptions.length === 0 ? (
          <p className="text-xs text-destructive">
            No feedback options configured. Ask your admin to add options first.
          </p>
        ) : (
          <select
            className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            defaultValue=""
            autoFocus={autoFocusFeedback}
            onChange={(e) => setValue('feedbackOptionId', e.target.value, { shouldValidate: !!errors.feedbackOptionId })}
          >
            <option value="" disabled>Select outcome…</option>
            {feedbackOptions.map((opt) => (
              <option key={opt.id} value={opt.id}>{opt.label}</option>
            ))}
          </select>
        )}
        {errors.feedbackOptionId && (
          <p className="text-xs text-destructive">{errors.feedbackOptionId.message}</p>
        )}
      </div>

      <div className="space-y-1.5">
        <label className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
          Remarks <span className="text-destructive normal-case font-semibold">*</span>
        </label>
        <textarea
          className="flex min-h-[72px] w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring placeholder:text-muted-foreground resize-none"
          placeholder="Describe the conversation outcome, then press Enter to save..."
          {...register('remarks')}
          onKeyDown={remarksKeyDown}
        />
        {errors.remarks && (
          <p className="text-xs text-destructive">{errors.remarks.message}</p>
        )}
      </div>

      {/* Schedule next call */}
      <div className="space-y-1.5 rounded-lg border border-dashed border-amber-300/60 bg-amber-50/40 dark:border-amber-700/40 dark:bg-amber-950/20 p-3">
        <label className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-amber-700 dark:text-amber-400">
          <CalendarClock className="h-3 w-3" />
          Schedule Next Call
          <span className="normal-case font-normal text-muted-foreground">(optional)</span>
        </label>
        <input
          type="datetime-local"
          value={scheduledAt}
          min={minDateTime}
          onChange={(e) => setScheduledAt(e.target.value)}
          // color-scheme drives the native calendar icon's color. `auto`
          // follows the OS preference rather than this app's own dark-mode
          // toggle, so a dark app theme on a light-OS machine rendered a
          // dark icon on a dark input — nearly invisible.
          className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring [color-scheme:light] dark:[color-scheme:dark]"
        />
        {scheduledAt && (
          <button
            type="button"
            onClick={() => setScheduledAt('')}
            className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-destructive transition-colors"
          >
            <X className="h-3 w-3" /> Clear schedule
          </button>
        )}
      </div>

      {canSubmit ? (
        <Button
          type="submit"
          className="w-full bg-green-600 hover:bg-green-700 text-white font-medium"
          disabled={mutation.isPending || feedbackOptions.length === 0}
        >
          {mutation.isPending
            ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
            : <CheckCircle2 className="mr-1.5 h-3.5 w-3.5" />}
          {submitLabel}
        </Button>
      ) : (
        <p className="text-xs text-muted-foreground text-center py-1">No permission to submit feedback.</p>
      )}
    </form>
  );
}
