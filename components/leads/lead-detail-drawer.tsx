'use client';

import { useState, useMemo, useRef, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useSession } from 'next-auth/react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { LeadScoreLink } from '@/components/call-analysis/score-views';
import { failIfAttendanceBlock, isAttendanceError } from '@/lib/attendance-required';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { MultiSelectFilter } from '@/components/shared/multi-select-filter';
import { MAX_COLLEGE_PREFERENCES } from '@/lib/college-attributes';
import {
  X, Phone, PhoneOff, Mail, PhoneCall, CalendarClock, PhoneIncoming,
  LayoutList, CheckCircle2, Loader2, PlusCircle, UserCheck,
  UserCircle2, ChevronDown, Search, Check, ExternalLink,
  GitBranch, UserPlus, FileCheck, Receipt, Clock3, PlayCircle, GraduationCap, Send, Sparkles,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/use-toast';
import { useClickToCall } from '@/lib/hooks/use-click-to-call';
import { cn } from '@/lib/utils';
import { triggerCelebration, isCelebrationFeedback } from '@/lib/celebrate';
import { WhatsAppButton } from '@/components/shared/whatsapp-button';
import { ApplicationFormButton } from '@/components/shared/application-form-button';
import { computeProfilingScore, profilingScoreTone } from '@/lib/lead-profiling';
import { istWallClockToInstant, instantToIstWallClock, formatIstDateTime, IST_TIMEZONE } from '@/lib/ist-time';

// ─── Types ────────────────────────────────────────────────────────────────────

interface FeedbackOptionItem {
  id: string;
  label: string;
  description?: string | null;
}

interface Feedback {
  id: string;
  followUpNumber: number;
  remarks?: string | null;
  createdAt: string;
  agent: { id: string; name: string };
  feedbackOption: { id: string; label: string };
}

interface ArchivedFeedback extends Feedback {
  cycle: number;
  archivedBy?: { id: string; name: string } | null;
}

interface LeadProfile {
  id: string;
  budget?: string | null;
  preferredCourseIds?: number[] | null;
  preferredCollegeIds?: number[] | null;
  preferredCityNames?: string[] | null;
  preferredStateNames?: string[] | null;
  courseType?: string | null;
  collegeType?: string | null;
  specialisation?: string | null;
  entranceExam?: string[] | null;
  scholarshipAwareness?: string | null;
  loanRequirement?: string | null;
  loanAmount?: string | null;
  paymentModePreference?: string | null;
  stayPreference?: string | null;
  monthlyAccommodationBudget?: string | null;
  roomSharing?: string | null;
  mealsPreference?: string | null;
  keyAmenities?: string[] | null;
  distanceWillingness?: string | null;
  genderHostelRequirement?: string | null;
  class10Percentage?: string | null;
  class12Percentage?: string | null;
  board?: string | null;
  gapYearReason?: string | null;
  mediumOfInstruction?: string | null;
}

interface LeadDetail {
  id: string;
  name: string;
  email: string;
  phone: string;
  city?: string | null;
  state?: string | null;
  course?: string | null;
  college?: string | null;
  campaign?: string | null;
  leadType?: string | null;
  leadOrigin?: string | null;
  leadZone?: string | null;
  primaryApplicationConfirm?: string | null;
  primaryAdmissionConfirm?: string | null;
  leadConfirmation?: string | null;
  leadStage?: string | null;
  stageHistory?: { id: string; stage: string; source?: string | null; createdAt: string }[];
  leadVerification?: string | null;
  dataCallingType?: string | null;
  dealType?: string | null;
  status: string;
  createdAt: string;
  uploadedBy?: { name: string };
  assignedTo?:    { name: string } | null;
  assignedBy?:    { name: string } | null;
  assignedFrom?:  { name: string } | null;
  prevAssignee2?: { name: string } | null;
  altEmail1?:   string | null;
  altEmail2?:   string | null;
  altPhone1?:   string | null;
  altPhone2?:   string | null;
  correctCity?:  string | null;
  correctState?: string | null;
  classYear?:    string | null;
  category?:     string | null;
  parentName?:   string | null;
  parentMobile?: string | null;
  gender?:       string | null;
  feedbacks: Feedback[];
  archivedFeedbacks?: ArchivedFeedback[];
  profile?: LeadProfile | null;
  _count?: { feedbacks: number };
}

interface LeadDetailDrawerProps {
  leadId: string | null;
  onClose: () => void;
  canSubmitFeedback?: boolean;
}

interface StaticOption {
  id: number | string;
  name: string;
}

const OTHERS_VALUE = '__OTHERS__';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function displayLeadId(id: string) {
  return id;
}

const TABS = [
  { key: 'overview',  label: 'Overview',     Icon: LayoutList    },
  { key: 'followups', label: 'Follow-Ups',   Icon: CalendarClock },
  { key: 'calls',     label: 'Calls',        Icon: PhoneIncoming },
  { key: 'timeline',  label: 'Timeline',     Icon: GitBranch     },
  { key: 'preferences', label: 'Preferences', Icon: GraduationCap },
] as const;
type TabKey = typeof TABS[number]['key'];

// ─── Follow-up slot schema ────────────────────────────────────────────────────

const followUpSchema = z.object({
  feedbackOptionId: z.string().min(1, 'Please select a feedback option'),
  remarks: z.string().trim().min(1, 'Remarks are required').max(1000),
});
type FollowUpForm = z.infer<typeof followUpSchema>;

// ─── Multi-select component ───────────────────────────────────────────────────

interface MultiSelectOption {
  value: string;
  label: string;
}

function MultiSelect({
  options,
  selected,
  onChange,
  placeholder,
  disabled,
}: {
  options: MultiSelectOption[];
  selected: string[];
  onChange: (v: string[]) => void;
  placeholder?: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [otherText, setOtherText] = useState('');
  const containerRef = useRef<HTMLDivElement>(null);
  const otherInputRef = useRef<HTMLInputElement>(null);

  // Values in `selected` that don't match any option (custom / "Others" entries)
  const optionValueSet = useMemo(() => new Set(options.map((o) => o.value)), [options]);
  const customValues = selected.filter((v) => v !== OTHERS_VALUE && !optionValueSet.has(v));
  const othersChecked = selected.includes(OTHERS_VALUE);
  // Show the others text input whenever the sentinel is selected or there are already custom values
  const showOtherInput = othersChecked || customValues.length > 0;

  useEffect(() => {
    if (!open) return;
    function handle(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener('mousedown', handle);
    return () => document.removeEventListener('mousedown', handle);
  }, [open]);

  // Auto-focus the Others input when it becomes visible
  useEffect(() => {
    if (showOtherInput && othersChecked) {
      setTimeout(() => otherInputRef.current?.focus(), 50);
    }
  }, [showOtherInput, othersChecked]);

  const filtered = useMemo(() => {
    const q = query.toLowerCase().trim();
    if (!q) return options.slice(0, 200);

    const matches = options.filter((o) => o.label.toLowerCase().includes(q));

    // Sort: exact match → starts-with → substring; alphabetical within each tier
    matches.sort((a, b) => {
      const aL = a.label.toLowerCase();
      const bL = b.label.toLowerCase();
      const aExact = aL === q;
      const bExact = bL === q;
      if (aExact !== bExact) return aExact ? -1 : 1;
      const aPrefix = aL.startsWith(q);
      const bPrefix = bL.startsWith(q);
      if (aPrefix !== bPrefix) return aPrefix ? -1 : 1;
      return aL.localeCompare(bL);
    });

    return matches.slice(0, 200);
  }, [options, query]);

  function toggle(value: string) {
    if (value === OTHERS_VALUE) {
      if (othersChecked) {
        onChange(selected.filter((v) => v !== OTHERS_VALUE));
      } else {
        onChange([...selected, OTHERS_VALUE]);
      }
      return;
    }
    if (selected.includes(value)) {
      onChange(selected.filter((v) => v !== value));
    } else {
      onChange([...selected, value]);
    }
  }

  function addCustom() {
    const text = otherText.trim();
    if (!text || selected.includes(text)) { setOtherText(''); return; }
    // Add the custom value; keep the sentinel so input stays visible for more entries
    onChange([...selected, text]);
    setOtherText('');
  }

  function removeValue(v: string) {
    onChange(selected.filter((x) => x !== v));
  }

  function getLabel(v: string) {
    if (v === OTHERS_VALUE) return 'Others';
    return options.find((o) => o.value === v)?.label ?? v;
  }

  // Count for display: exclude the __OTHERS__ sentinel
  const displaySelected = selected.filter((v) => v !== OTHERS_VALUE);

  return (
    <div ref={containerRef} className="relative space-y-1.5">
      {/* ── Trigger ── */}
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
        className={cn(
          'flex h-9 w-full items-center justify-between rounded-md border border-input bg-background px-3 py-1 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring',
          disabled && 'opacity-50 cursor-not-allowed',
        )}
      >
        <span className={displaySelected.length === 0 ? 'text-muted-foreground' : ''}>
          {displaySelected.length === 0
            ? (placeholder ?? 'Select…')
            : `${displaySelected.length} selected`}
        </span>
        <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0 ml-2" />
      </button>

      {/* ── Dropdown ── */}
      {open && (
        <div className="absolute z-50 mt-1 w-full rounded-md border border-border bg-background shadow-lg">
          <div className="flex items-center gap-1.5 border-b border-border px-2 py-1.5">
            <Search className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            <input
              autoFocus
              className="flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
              placeholder="Search…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>

          <ul className="max-h-48 overflow-y-auto py-1">
            {filtered.length === 0 && (
              <li className="px-3 py-2 text-xs text-muted-foreground">No results</li>
            )}
            {filtered.map((opt) => {
              const checked = selected.includes(opt.value);
              return (
                <li
                  key={opt.value}
                  onClick={() => toggle(opt.value)}
                  className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm hover:bg-muted/50"
                >
                  <span className={cn(
                    'flex h-4 w-4 shrink-0 items-center justify-center rounded border border-input',
                    checked && 'bg-primary border-primary',
                  )}>
                    {checked && <Check className="h-3 w-3 text-primary-foreground" />}
                  </span>
                  <span className="truncate">{opt.label}</span>
                </li>
              );
            })}
            {options.length > 200 && !query && (
              <li className="px-3 py-1.5 text-xs text-muted-foreground italic">
                Type to search all {options.length} options
              </li>
            )}
          </ul>

          {/* Others — always pinned at the bottom */}
          <div className="border-t border-border">
            <div
              onClick={() => toggle(OTHERS_VALUE)}
              className="flex cursor-pointer items-center gap-2 px-3 py-2 text-sm hover:bg-muted/50"
            >
              <span className={cn(
                'flex h-4 w-4 shrink-0 items-center justify-center rounded border border-input',
                othersChecked && 'bg-primary border-primary',
              )}>
                {othersChecked && <Check className="h-3 w-3 text-primary-foreground" />}
              </span>
              <span className="text-muted-foreground italic">Others (custom)</span>
            </div>
          </div>

          {/* Chips footer */}
          {displaySelected.length > 0 && (
            <div className="border-t border-border px-3 py-1.5 flex flex-wrap gap-1">
              {displaySelected.map((v) => (
                <span
                  key={v}
                  className={cn(
                    'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs border',
                    customValues.includes(v)
                      ? 'bg-amber-500/10 border-amber-400/40 text-amber-700'
                      : 'bg-primary/15 border-primary/30 text-primary',
                  )}
                >
                  {customValues.includes(v) && <span className="opacity-60">custom:</span>}
                  {getLabel(v)}
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); removeValue(v); }}
                    className="hover:text-destructive"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                </span>
              ))}
              <button
                type="button"
                onClick={() => onChange([])}
                className="text-xs text-muted-foreground hover:text-destructive ml-auto"
              >
                Clear
              </button>
            </div>
          )}
        </div>
      )}

      {/* ── Others custom text input (shown outside the dropdown) ── */}
      {showOtherInput && (
        <div className="flex gap-2 items-center">
          <input
            ref={otherInputRef}
            type="text"
            value={otherText}
            onChange={(e) => setOtherText(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addCustom(); } }}
            placeholder="Type custom value and press Enter…"
            className="flex h-8 flex-1 rounded-md border border-amber-300 bg-amber-50 px-3 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-amber-400 placeholder:text-muted-foreground"
          />
          <button
            type="button"
            onClick={addCustom}
            disabled={!otherText.trim()}
            className="flex h-8 items-center rounded-md border border-amber-300 bg-amber-100 px-3 text-xs font-medium text-amber-800 hover:bg-amber-200 disabled:opacity-40"
          >
            Add
          </button>
        </div>
      )}

      {/* Custom values already added — shown as removable chips below the input */}
      {customValues.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {customValues.map((v) => (
            <span
              key={v}
              className="inline-flex items-center gap-1 rounded-full bg-amber-100 border border-amber-200 px-2.5 py-0.5 text-xs text-amber-800"
            >
              {v}
              <button
                type="button"
                onClick={() => removeValue(v)}
                className="hover:text-destructive ml-0.5"
              >
                <X className="h-2.5 w-2.5" />
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Student Details Section ──────────────────────────────────────────────────

function StudentDetailsSection({ lead }: { lead: LeadDetail }) {
  const { toast } = useToast();
  const qc = useQueryClient();

  const [altEmail1,   setAltEmail1]   = useState(lead.altEmail1   ?? '');
  const [altEmail2,   setAltEmail2]   = useState(lead.altEmail2   ?? '');
  const [altPhone1,   setAltPhone1]   = useState(lead.altPhone1   ?? '');
  const [altPhone2,   setAltPhone2]   = useState(lead.altPhone2   ?? '');
  const [correctCity,  setCorrectCity]  = useState(lead.correctCity  ?? '');
  const [correctState, setCorrectState] = useState(lead.correctState ?? '');

  const saveMutation = useMutation({
    mutationFn: () =>
      fetch(`/api/leads/${lead.id}/student-details`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          altEmail1:   altEmail1.trim()   || null,
          altEmail2:   altEmail2.trim()   || null,
          altPhone1:   altPhone1.trim()   || null,
          altPhone2:   altPhone2.trim()   || null,
          correctCity:  correctCity.trim()  || null,
          correctState: correctState.trim() || null,
        }),
      }).then(async (r) => {
        const json = await r.json();
        if (json.error) throw new Error(typeof json.error === 'string' ? json.error : 'Failed to save');
        return json;
      }),
    onSuccess: () => {
      toast({ title: 'Student details saved' });
      qc.invalidateQueries({ queryKey: ['lead-detail', lead.id] });
    },
    onError: (err: Error) => {
      toast({ variant: 'destructive', title: 'Error', description: err.message });
    },
  });

  const fieldClass =
    'flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring placeholder:text-muted-foreground';
  const labelClass = 'text-[10px] font-bold uppercase tracking-wider text-muted-foreground';

  return (
    <div className="px-5 py-4 space-y-5">
      <div className="rounded-lg border border-border/60 p-4 space-y-1">
        <p className="text-xs font-bold text-muted-foreground">Original Details</p>
        <p className="text-sm font-medium">{lead.phone}</p>
        <p className="text-sm text-muted-foreground">{lead.email}</p>
        {(lead.city || lead.state) && (
          <p className="text-sm text-muted-foreground">{[lead.city, lead.state].filter(Boolean).join(', ')}</p>
        )}
      </div>

      <div className="space-y-4">
        <p className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground">
          Corrected / Alternate Details
        </p>

        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <label className={labelClass}>Alt. Email 1</label>
            <input type="email" className={fieldClass} placeholder="email@example.com"
              value={altEmail1} onChange={(e) => setAltEmail1(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <label className={labelClass}>Alt. Email 2</label>
            <input type="email" className={fieldClass} placeholder="email@example.com"
              value={altEmail2} onChange={(e) => setAltEmail2(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <label className={labelClass}>Alt. Phone 1</label>
            <input type="tel" className={fieldClass} placeholder="10-digit number"
              value={altPhone1} onChange={(e) => setAltPhone1(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <label className={labelClass}>Alt. Phone 2</label>
            <input type="tel" className={fieldClass} placeholder="10-digit number"
              value={altPhone2} onChange={(e) => setAltPhone2(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <label className={labelClass}>Correct City</label>
            <input type="text" className={fieldClass} placeholder="City name"
              value={correctCity} onChange={(e) => setCorrectCity(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <label className={labelClass}>Correct State</label>
            <input type="text" className={fieldClass} placeholder="State name"
              value={correctState} onChange={(e) => setCorrectState(e.target.value)} />
          </div>
        </div>
      </div>

      <Button
        className="w-full"
        onClick={() => saveMutation.mutate()}
        disabled={saveMutation.isPending}
      >
        {saveMutation.isPending
          ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
          : <CheckCircle2 className="mr-1.5 h-4 w-4" />}
        Save Details
      </Button>
    </div>
  );
}

// ─── Follow-up slot ───────────────────────────────────────────────────────────

function FollowUpSlot({
  slotNumber,
  existing,
  canSubmit,
  leadId,
  isLocked,
  feedbackOptions,
  onSubmitted,
}: {
  slotNumber: number;
  existing?: Feedback;
  canSubmit: boolean;
  leadId: string;
  isLocked: boolean;
  feedbackOptions: FeedbackOptionItem[];
  onSubmitted: () => void;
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
        body: JSON.stringify({ ...data, scheduledAt: scheduledInstant?.toISOString() ?? null }),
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
      toast({ title: scheduledAt ? `Follow-up ${slotNumber} saved · Call scheduled` : `Follow-up ${slotNumber} saved` });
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

  if (existing) {
    return (
      <div className="rounded-lg border border-border/60 overflow-hidden">
        <div className="flex items-center justify-between px-4 py-2.5 bg-muted/20 border-b border-border/60">
          <span className="text-xs font-bold tracking-wider text-muted-foreground uppercase">
            Follow-up {slotNumber}
          </span>
          <span className="text-[10px] font-bold px-2.5 py-0.5 rounded-full uppercase bg-green-500/20 text-green-400 border border-green-500/30">
            ● Completed
          </span>
        </div>
        <div className="px-4 py-3 space-y-2 text-sm">
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-primary/15 text-primary border border-primary/30">
              {existing.feedbackOption.label}
            </span>
            <span className="text-xs text-muted-foreground">{new Date(existing.createdAt).toLocaleDateString('en-GB')}</span>
          </div>
          {existing.remarks && (
            <p className="text-sm text-foreground">{existing.remarks}</p>
          )}
          <p className="text-xs text-muted-foreground">By {existing.agent.name}</p>
        </div>
      </div>
    );
  }

  if (isLocked) {
    return (
      <div className="rounded-lg border border-border/40 overflow-hidden opacity-50 select-none">
        <div className="flex items-center justify-between px-4 py-2.5 bg-muted/10 border-b border-border/40">
          <span className="text-xs font-bold tracking-wider text-muted-foreground uppercase">
            Follow-up {slotNumber}
          </span>
          <span className="text-[10px] font-bold px-2.5 py-0.5 rounded-full uppercase bg-muted/30 text-muted-foreground">
            ● Pending
          </span>
        </div>
        <div className="px-4 py-3 text-xs text-muted-foreground">
          Unlocks after Follow-up {slotNumber - 1} is completed.
        </div>
      </div>
    );
  }

  return (
    <div className="rounded-lg border border-border/60 overflow-hidden">
      <div className="flex items-center justify-between px-4 py-2.5 bg-muted/20 border-b border-border/60">
        <span className="text-xs font-bold tracking-wider text-muted-foreground uppercase">
          Follow-up {slotNumber}
        </span>
        <span className="text-[10px] font-bold px-2.5 py-0.5 rounded-full uppercase bg-amber-500/20 text-amber-400 border border-amber-500/30">
          ● Pending
        </span>
      </div>

      <form onSubmit={submitFollowUp} className="px-4 py-3 space-y-3">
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
              onChange={(e) => setValue('feedbackOptionId', e.target.value)}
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
            Save &amp; Mark Complete
          </Button>
        ) : (
          <p className="text-xs text-muted-foreground text-center py-1">No permission to submit feedback.</p>
        )}
      </form>
    </div>
  );
}

// ─── Calls tab ───────────────────────────────────────────────────────────────

interface ScheduledCallItem {
  id: string;
  scheduledAt: string;
  note?: string | null;
  status: 'PENDING' | 'DONE' | 'CANCELLED';
}

interface DialerCall {
  id: string;
  startedAt: string | null;
  endedAt: string | null;
  durationSeconds: number | null;
  talkTimeSeconds: number | null;
  ringTimeSeconds: number | null;
  callType: string | null;
  callStatus: string | null;
  connected: boolean | null;
  calledCount: number | null;
  hasRecording: boolean;
  /** Null until the call-analytics tool calls back — the normal state for a
   *  fresh call, so every reader of this must treat absence as "not yet". */
  analysis?: {
    score: number | null;
    maxScore: number | null;
    summary: string | null;
    feedback: string | null;
    metrics: unknown;
    receivedAt: string;
  } | null;
  agentFullName: string | null;
  agentSeat: string | null;
  receivedAt: string;
  agent: { id: string; name: string } | null;
}

/** "0:12" from 12 seconds; "1:05:03" once it passes an hour. */
function formatSeconds(total: number | null | undefined): string {
  if (total === null || total === undefined) return '—';
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

/**
 * One call's recording, loaded only when asked for.
 *
 * The audio is streamed through the CRM rather than linked to the dialer — the
 * dialer serves recordings as `application/forcedownload`, which browsers refuse
 * to play, and its URLs need no authentication. Mounting the <audio> element
 * only after a click keeps a lead with twenty calls from opening twenty
 * connections to the dialer on render.
 */
function CallRow({ leadId, call }: { leadId: string; call: DialerCall }) {
  const [playing, setPlaying] = useState(false);

  // The dialer's own verdict is authoritative: it reports NOT CONNECTED on
  // calls that still carry a few seconds of "talk time", so the clock alone
  // would overstate how many actually got through.
  const connected = call.connected === true;

  return (
    <div className="rounded-md border border-border/40 px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        {connected ? (
          <PhoneCall className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
        ) : (
          <PhoneOff className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="font-semibold">{formatIstDateTime(call.startedAt ?? call.receivedAt)}</span>
        {connected ? (
          <span className="font-medium text-emerald-700 dark:text-emerald-400">
            Talked {formatSeconds(call.talkTimeSeconds)}
          </span>
        ) : (
          <span className="text-muted-foreground">Not connected</span>
        )}
        {call.calledCount != null && (
          <span className="text-[10px] text-muted-foreground">attempt #{call.calledCount}</span>
        )}
        {call.hasRecording && !playing && (
          <button
            type="button"
            onClick={() => setPlaying(true)}
            className="ml-auto inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[10px] font-medium text-primary transition-colors hover:bg-muted"
          >
            <PlayCircle className="h-3 w-3" /> Play
          </button>
        )}
      </div>

      <p className="mt-0.5 text-[11px] text-muted-foreground">
        {call.agent?.name ?? (call.agentSeat ? `Seat ${call.agentSeat}` : 'Unknown agent')}
      </p>

      {/* Its own row: the native control needs real width, and squeezing it into
          the header row alongside the timestamp collapses it to nothing. Mounted
          only after a click, so a lead with twenty calls does not open twenty
          connections to the dialer on render. */}
      {playing && (
        <audio
          controls
          autoPlay
          preload="none"
          className="mt-1.5 h-8 w-full"
          src={`/api/leads/${leadId}/calls/${call.id}/recording`}
        >
          Your browser cannot play this recording.
        </audio>
      )}

      {/* Analysis, when the tool has returned one. Absent rather than "pending"
          for calls it has not scored: most calls will never be scored, and a
          permanent "pending" on all of them would read as a broken pipeline. */}
      {call.analysis && (
        <div className="mt-1.5 rounded-lg border border-border/60 bg-muted/20 px-2.5 py-2">
          <div className="flex items-center gap-2">
            <Sparkles className="h-3 w-3 shrink-0 text-muted-foreground" />
            <span className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground">
              Call Analysis
            </span>
            {call.analysis.score != null && (
              <span
                className={cn(
                  'ml-auto rounded-full px-2 py-0.5 text-[11px] font-bold tabular-nums',
                  scoreTone(call.analysis.score, call.analysis.maxScore),
                )}
              >
                {call.analysis.score}
                {/* The scale, always — a bare 7 means nothing without knowing
                    whether the tool scored out of 10 or out of 100. */}
                {call.analysis.maxScore != null && (
                  <span className="font-medium opacity-70">/{call.analysis.maxScore}</span>
                )}
              </span>
            )}
          </div>
          {call.analysis.summary && (
            <p className="mt-1.5 text-[11px] leading-relaxed text-foreground">{call.analysis.summary}</p>
          )}
          {call.analysis.feedback && (
            <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">{call.analysis.feedback}</p>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Colour by proportion of the scale, not by raw number — 7 is good out of 10
 * and poor out of 100. Falls back to neutral when the tool sent no maxScore,
 * since there is then no way to know which end of the range 7 sits at.
 */
function scoreTone(score: number, maxScore: number | null): string {
  if (maxScore == null || maxScore <= 0) return 'bg-muted text-foreground';
  const pct = (score / maxScore) * 100;
  if (pct >= 75) return 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400';
  if (pct >= 50) return 'bg-amber-500/15 text-amber-600 dark:text-amber-400';
  return 'bg-red-500/15 text-red-600 dark:text-red-400';
}

/**
 * What actually happened on the phone, from the dialer's post-call webhook —
 * as opposed to the feedback the counsellor typed afterwards.
 *
 * Deliberately narrow: when, whether it connected, how long they talked, which
 * attempt it was, and the recording. Ring time, campaign, disposition and
 * hang-up reason are all stored but left off the card — a counsellor scanning a
 * lead's history does not need them, and they crowd out what matters.
 */
function DialerCallHistory({ leadId }: { leadId: string }) {
  const { data: calls = [], isLoading } = useQuery<DialerCall[]>({
    queryKey: ['lead-calls', leadId],
    queryFn: () =>
      fetch(`/api/leads/${leadId}/calls`)
        .then((r) => r.json())
        .then((d) => (Array.isArray(d) ? d : [])),
  });

  if (isLoading) return <div className="h-16 animate-pulse rounded-lg bg-muted" />;

  const talked = calls.filter((c) => c.connected).length;

  /**
   * The lead's overall QA score: the mean of every call the analyser scored.
   *
   * Calls it declined to score contribute nothing — they are not zeros, and
   * averaging them in would punish a lead for having had a short call. Scored
   * out of each call's own scale, so a mixed set still averages correctly.
   */
  const scored = calls
    .map((c) => c.analysis)
    .filter((a): a is NonNullable<DialerCall['analysis']> => Boolean(a) && a!.score !== null);
  const overall = scored.length
    ? scored.reduce((sum, a) => sum + (a.score! / (a.maxScore && a.maxScore > 0 ? a.maxScore : 100)) * 100, 0) / scored.length
    : null;

  return (
    <div>
      {overall !== null && (
        <div className="mb-3 flex items-center justify-between gap-3 rounded-lg border border-border/60 bg-muted/30 p-3">
          <div className="min-w-0">
            <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
              Overall Call Score
            </p>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              Average of {scored.length} scored call{scored.length === 1 ? '' : 's'}
              {scored.length < calls.length && ` of ${calls.length}`} · tap to open the analysis
            </p>
          </div>
          <LeadScoreLink
            leadId={leadId}
            score={Math.round(overall * 10) / 10}
            maxScore={100}
            grade={null}
            scoredCalls={scored.length}
            size={46}
            label="Overall call score"
          />
        </div>
      )}

      <div className="mb-2 flex flex-wrap items-baseline gap-x-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Dialer Calls</p>
        {calls.length > 0 && (
          <p className="text-[10px] text-muted-foreground">
            <span className="font-semibold text-foreground">{calls.length}</span> attempt{calls.length > 1 ? 's' : ''}
            {' · '}
            <span className="font-semibold text-emerald-700 dark:text-emerald-400">{talked}</span> connected
          </p>
        )}
      </div>

      {calls.length === 0 ? (
        <div className="flex items-center gap-2 rounded-lg border border-dashed border-border/60 p-3 text-xs text-muted-foreground">
          <PhoneIncoming className="h-4 w-4 opacity-50 shrink-0" />
          No calls recorded by the dialer for this lead yet.
        </div>
      ) : (
        <div className="space-y-1.5">
          {calls.map((c) => (
            <CallRow key={c.id} leadId={leadId} call={c} />
          ))}
        </div>
      )}
    </div>
  );
}

function CallsTab({ leadId }: { leadId: string }) {
  const qc = useQueryClient();
  const { toast } = useToast();

  const { data: schedules = [], isLoading } = useQuery<ScheduledCallItem[]>({
    queryKey: ['lead-schedule', leadId],
    queryFn: () =>
      fetch(`/api/leads/${leadId}/schedule`).then((r) => r.json()).then((d) => Array.isArray(d) ? d : []),
  });

  const updateSchedule = useMutation({
    mutationFn: ({ scheduleId, status }: { scheduleId: string; status: string }) =>
      fetch(`/api/leads/${leadId}/schedule`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scheduleId, status }),
      }).then((r) => r.json()),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['lead-schedule', leadId] }),
    onError: () => toast({ variant: 'destructive', title: 'Failed to update schedule' }),
  });

  const pending = schedules.filter((s) => s.status === 'PENDING');
  const past    = schedules.filter((s) => s.status !== 'PENDING');

  return (
    <div className="px-5 py-4 space-y-4">
      {/* Scheduled call */}
      {isLoading ? (
        <div className="h-20 animate-pulse rounded-lg bg-muted" />
      ) : pending.length > 0 ? (
        <div>
          <p className="mb-2 text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Upcoming Scheduled Call</p>
          {pending.map((s) => (
            <div key={s.id} className="rounded-lg border border-amber-300/60 bg-amber-50/50 dark:border-amber-700/40 dark:bg-amber-950/20 p-3 space-y-2">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  <CalendarClock className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                  <div>
                    <p className="text-sm font-semibold text-amber-800 dark:text-amber-300">
                      {new Date(s.scheduledAt).toLocaleDateString('en-GB', { timeZone: IST_TIMEZONE, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}
                    </p>
                    <p className="text-xs text-amber-700 dark:text-amber-400">
                      {new Date(s.scheduledAt).toLocaleTimeString('en-GB', { timeZone: IST_TIMEZONE, hour: '2-digit', minute: '2-digit' })}
                    </p>
                  </div>
                </div>
                <span className="shrink-0 text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-200/60 text-amber-800 dark:bg-amber-900/60 dark:text-amber-300">
                  SCHEDULED
                </span>
              </div>
              {s.note && <p className="text-xs text-muted-foreground">{s.note}</p>}
              <div className="flex gap-2 pt-1">
                <button
                  onClick={() => updateSchedule.mutate({ scheduleId: s.id, status: 'DONE' })}
                  disabled={updateSchedule.isPending}
                  className="flex-1 rounded-md bg-green-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-green-700 disabled:opacity-50 transition-colors"
                >
                  Mark Done
                </button>
                <button
                  onClick={() => updateSchedule.mutate({ scheduleId: s.id, status: 'CANCELLED' })}
                  disabled={updateSchedule.isPending}
                  className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted/50 disabled:opacity-50 transition-colors"
                >
                  Cancel
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="flex items-center gap-2 rounded-lg border border-dashed border-border/60 p-3 text-xs text-muted-foreground">
          <CalendarClock className="h-4 w-4 opacity-50 shrink-0" />
          No upcoming scheduled call. Schedule one via Follow-Ups.
        </div>
      )}

      {/* Dialer call history. Feedback/follow-up history is intentionally kept
          out of this tab; it's still on the Follow-Ups and Timeline tabs. */}
      <DialerCallHistory leadId={leadId} />

      <div>
        {/* Past schedules */}
        {past.length > 0 && (
          <div className="mt-3 space-y-1.5">
            <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Past Schedules</p>
            {past.map((s) => (
              <div key={s.id} className="flex items-center justify-between rounded-md border border-border/40 px-3 py-2 text-xs text-muted-foreground">
                <span>{new Date(s.scheduledAt).toLocaleDateString('en-GB', { timeZone: IST_TIMEZONE, day: 'numeric', month: 'short' })} {new Date(s.scheduledAt).toLocaleTimeString('en-GB', { timeZone: IST_TIMEZONE, hour: '2-digit', minute: '2-digit' })}</span>
                <span className={cn('font-semibold', s.status === 'DONE' ? 'text-green-500' : 'text-red-400')}>
                  {s.status}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ─── Main drawer ──────────────────────────────────────────────────────────────

export function LeadDetailDrawer({ leadId, onClose, canSubmitFeedback = false }: LeadDetailDrawerProps) {
  const [activeTab, setActiveTab] = useState<TabKey>('overview');
  const qc = useQueryClient();
  const { data: session } = useSession();
  const agentName = session?.user?.name ?? 'Your Counsellor';
  // Counselling Agents shouldn't see lead-source info they have no use for.
  const showLeadType = session?.user?.role !== 'COUNSELLING_AGENT';
  // Timeline shows who uploaded/approved/assigned the lead — team-management
  // history an agent has no reason to see. Every other role keeps it.
  const visibleTabs = session?.user?.role === 'COUNSELLING_AGENT'
    ? TABS.filter((t) => t.key !== 'timeline')
    : TABS;

  const { toast: drawerToast } = useToast();

  // Click-to-call, shared with the lead profile page — see useClickToCall. The
  // button flips to Disconnect so the agent can drop the line from the CRM.
  const { onCall, isDialing, isHangingUp, call, hangup } = useClickToCall(leadId);

  // Open on Overview for every lead. The drawer is not remounted between leads —
  // only its `leadId` prop changes — so without this the tab the agent last used
  // carries over, and clicking a fresh lead lands them on Timeline or Calls
  // instead of the details they actually opened it for.
  useEffect(() => {
    setActiveTab('overview');
  }, [leadId]);

  /**
   * Hanging up drops the agent straight into Follow-Ups.
   *
   * The moment a call ends is exactly when the feedback needs writing, and
   * making the agent find the tab themselves is the wasted step. Switched on
   * click rather than when the dialer answers: the call is over either way, and
   * waiting on a round trip just to move a tab would feel broken.
   */
  function hangUpAndLogFeedback() {
    setActiveTab('followups');
    hangup();
  }

  const { data: lead, isLoading } = useQuery<LeadDetail>({
    queryKey: ['lead-detail', leadId],
    queryFn: () => fetch(`/api/leads/${leadId}`).then((r) => r.json()),
    enabled: !!leadId,
  });

  const { data: feedbackOptions = [] } = useQuery<FeedbackOptionItem[]>({
    queryKey: ['feedback-options'],
    queryFn: () =>
      fetch('/api/feedback-options').then(async (r) => {
        const d = await r.json();
        return Array.isArray(d) ? d : [];
      }),
    enabled: canSubmitFeedback,
  });

  const profilingScore = useMemo(() => (lead ? computeProfilingScore(lead) : null), [lead]);

  const feedbacks = lead?.feedbacks ?? [];
  const feedbackCount = feedbacks.length;

  const handleFeedbackSubmitted = () => {
    qc.invalidateQueries({ queryKey: ['lead-detail', leadId] });
    qc.invalidateQueries({ queryKey: ['my-leads'] });
    qc.invalidateQueries({ queryKey: ['all-leads'] });
    qc.invalidateQueries({ queryKey: ['feedback-category-counts'] });
  };


  return (
    <AnimatePresence>
      {leadId && (
        <>
          <motion.div
            key="drawer-backdrop"
            className="fixed inset-0 z-30 bg-black/20 md:hidden"
            onClick={onClose}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
          />

          <motion.div
            key="drawer-panel"
            className="fixed right-0 top-0 z-40 h-dvh w-full max-w-[500px] border-l border-border bg-background shadow-2xl flex flex-col"
            initial={{ x: '100%' }}
            animate={{ x: 0 }}
            exit={{ x: '100%' }}
            transition={{ type: 'spring', damping: 32, stiffness: 300 }}
          >

        {/* ── Header ─────────────────────────────────────────────── */}
        <div className="flex items-start justify-between border-b border-border px-5 py-4 shrink-0">
          {isLoading || !lead ? (
            <div className="space-y-1.5">
              <div className="h-5 w-40 rounded bg-muted animate-pulse" />
              <div className="h-3.5 w-28 rounded bg-muted animate-pulse" />
            </div>
          ) : (
            <div>
              <h2 className="text-lg font-bold leading-tight">{lead.name}</h2>
              <p className="text-xs text-muted-foreground mt-0.5">
                {displayLeadId(lead.id)}
                {lead.leadZone && ` · ${lead.leadZone} Zone`}
              </p>
            </div>
          )}
          <div className="flex items-center gap-2 shrink-0">
          {profilingScore && (() => {
            const tone = profilingScoreTone(profilingScore.percentage);
            const radius = 19;
            const circumference = 2 * Math.PI * radius;
            const offset = circumference - (profilingScore.percentage / 100) * circumference;
            return (
              <div
                title={`Profile ${profilingScore.percentage}% complete — ${profilingScore.filled}/${profilingScore.total} fields filled`}
                className="relative flex h-11 w-11 shrink-0 items-center justify-center"
              >
                <svg width="44" height="44" viewBox="0 0 44 44" className="-rotate-90">
                  <circle cx="22" cy="22" r={radius} fill="none" stroke="currentColor" strokeWidth="3" className="text-muted/40" />
                  <circle
                    cx="22" cy="22" r={radius} fill="none" stroke={tone.ring} strokeWidth="3" strokeLinecap="round"
                    strokeDasharray={circumference}
                    strokeDashoffset={offset}
                    style={{ transition: 'stroke-dashoffset 0.6s cubic-bezier(0.22, 1, 0.36, 1)' }}
                  />
                </svg>
                <span className={cn('absolute font-extrabold tabular-nums leading-none', tone.text, profilingScore.percentage === 100 ? 'text-[10px]' : 'text-[11px]')}>
                  {profilingScore.percentage}
                  <span className="text-[8px] font-bold">%</span>
                </span>
              </div>
            );
          })()}
          <button
            onClick={onClose}
            className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
          </div>
        </div>

        {/* ── Tabs ───────────────────────────────────────────────── */}
        <div className="flex border-b border-border shrink-0 overflow-x-auto scrollbar-none [&::-webkit-scrollbar]:hidden [-ms-overflow-style:none] [scrollbar-width:none]">
          {visibleTabs.map(({ key, label, Icon }) => (
            <button
              key={key}
              onClick={() => setActiveTab(key)}
              className={cn(
                'relative flex items-center gap-1.5 px-3 py-2.5 text-xs font-medium whitespace-nowrap border-b-2 transition-colors',
                activeTab === key
                  ? 'border-primary text-primary'
                  : 'border-transparent text-muted-foreground hover:text-foreground'
              )}
            >
              <Icon className="h-3.5 w-3.5 shrink-0" />
              {label}
            </button>
          ))}
          {lead && (
            <button
              onClick={() => window.open(`/leads/${lead.id}/profile`, '_blank')}
              className="relative flex items-center gap-1.5 px-3 py-2.5 text-xs font-medium whitespace-nowrap border-b-2 border-transparent text-primary hover:text-primary/80 transition-colors ml-auto"
            >
              <UserCircle2 className="h-3.5 w-3.5 shrink-0" />
              View Lead Profile
              <ExternalLink className="h-3 w-3 shrink-0" />
            </button>
          )}
        </div>

        {/* ── Tab content ────────────────────────────────────────── */}
        <div className="flex-1 overflow-y-auto">
          {isLoading || !lead ? (
            <div className="flex justify-center py-16">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : (
            <>
              {/* ── OVERVIEW ─────────────────────────────────────── */}
              {activeTab === 'overview' && (
                <div className="px-5 py-4 space-y-5">
                  <div className="space-y-3">
                    <div className="flex items-center gap-2">
                      <PhoneCall className="h-5 w-5 text-[#e90000] dark:text-white" />
                      <span className="text-2xl font-bold tracking-wide text-[#e90000] dark:text-white">
                        {lead.phone}
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" variant="outline" className="gap-1.5 text-xs" asChild>
                        <a href={`mailto:${lead.email}`}>
                          <Mail className="h-3.5 w-3.5" /> Email
                        </a>
                      </Button>
                      {onCall ? (
                        <Button
                          size="sm"
                          variant="destructive"
                          className="gap-1.5 text-xs"
                          onClick={hangUpAndLogFeedback}
                          disabled={isHangingUp}
                        >
                          {isHangingUp
                            ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            : <PhoneOff className="h-3.5 w-3.5" />}
                          Disconnect Call
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          className="gap-1.5 bg-[#0e4164] hover:bg-[#0c3755] text-white text-xs"
                          onClick={call}
                          disabled={isDialing}
                        >
                          {isDialing
                            ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            : <Phone className="h-3.5 w-3.5" />}
                          {isDialing ? 'Connecting…' : 'Call'}
                        </Button>
                      )}
                      <WhatsAppButton
                        leadId={lead.id}
                        phone={lead.phone}
                        leadName={lead.name}
                        agentName={agentName}
                        course={lead.course}
                      />
                      <ApplicationFormButton college={lead.college} />
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <span className="inline-flex items-center gap-1 text-xs font-medium rounded-full border px-2.5 py-0.5 text-emerald-600 border-emerald-300/50 bg-emerald-500/10">
                        ● {feedbackCount === 0 ? 'Fresh Lead' : 'Active Lead'}
                      </span>
                      {feedbackCount > 0 && (
                        <span className="inline-flex items-center gap-1 text-xs font-medium rounded-full border px-2.5 py-0.5 text-amber-600 border-amber-300/50 bg-amber-500/10">
                          ● Follow-Up
                        </span>
                      )}
                    </div>
                  </div>

                  <IntroScriptAccordion lead={lead} agentName={agentName} />

                  <div>
                    <p className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground mb-2">
                      Lead Information
                    </p>
                    <dl className="space-y-0">
                      <InfoRow label="Email" value={lead.email} />
                      <InfoRow label="College" value={lead.college} />
                      <InfoRow label="Course" value={lead.course} />
                      <InfoRow label="State / City" value={[lead.state, lead.city].filter(Boolean).join(' / ')} />
                      <InfoRow label="Zone" value={lead.leadZone} />
                      <InfoRow label="Lead Code" value={lead.campaign} />
                      {showLeadType && <InfoRow label="Lead Type" value={lead.leadType} />}
                      <InfoRow
                        label="Date Added"
                        value={lead.createdAt ? new Date(lead.createdAt).toLocaleDateString('en-CA') : undefined}
                      />
                    </dl>
                  </div>

                  {(lead.primaryApplicationConfirm || lead.primaryAdmissionConfirm ||
                    lead.leadConfirmation || lead.leadStage ||
                    lead.leadVerification || lead.dataCallingType || lead.dealType) && (
                    <div>
                      <p className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground mb-2">
                        Lead Tracking
                      </p>
                      <dl className="space-y-0">
                        <InfoRow label="Primary App. Confirm"  value={lead.primaryApplicationConfirm} />
                        <InfoRow label="Primary Adm. Confirm"  value={lead.primaryAdmissionConfirm} />
                        <InfoRow label="Lead Confirmation"     value={lead.leadConfirmation} />
                        <InfoRow label="Lead Stage"            value={lead.leadStage} />
                        <InfoRow label="Lead Verification"     value={lead.leadVerification} />
                        <InfoRow label="Data Calling Type"     value={lead.dataCallingType} />
                        <InfoRow label="Deal Type"              value={lead.dealType} />
                      </dl>
                    </div>
                  )}

                  {/* Stage history — the ingestion API re-sends a lead as its
                      stage advances, and each new stage is recorded here with
                      when it arrived.
                      Shown from the first entry onwards, not just when there
                      are two. A lead that predates this table has no recorded
                      past, so its first API stage change produces exactly one
                      entry — hiding that made a change that HAD been recorded
                      look like it was missing. One entry still adds the date
                      and source, which the Lead Stage row above does not. */}
                  {(lead.stageHistory?.length ?? 0) > 0 && (
                    <div>
                      <p className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground mb-2">
                        Lead Stage History
                      </p>
                      <ol className="relative space-y-3 pl-4">
                        {/* the connecting rail */}
                        <span aria-hidden className="absolute left-[3px] top-1.5 bottom-1.5 w-px bg-border" />
                        {lead.stageHistory!.map((h, i) => (
                          <li key={h.id} className="relative">
                            <span
                              aria-hidden
                              className={cn(
                                'absolute -left-4 top-1.5 h-[7px] w-[7px] rounded-full ring-2 ring-background',
                                i === 0 ? 'bg-primary' : 'bg-muted-foreground/40',
                              )}
                            />
                            <div className="flex items-baseline justify-between gap-2">
                              <span className={cn('text-xs', i === 0 ? 'font-semibold text-foreground' : 'text-foreground/70')}>
                                {h.stage}
                                {i === 0 && <span className="ml-1.5 text-[10px] font-normal text-muted-foreground">current</span>}
                              </span>
                              <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
                                {formatIstDateTime(h.createdAt)}
                              </span>
                            </div>
                            {h.source && (
                              <span className="text-[10px] text-muted-foreground/70">via {h.source}</span>
                            )}
                          </li>
                        ))}
                      </ol>
                    </div>
                  )}

                  <div>
                    <p className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground mb-2">
                      Calling Info
                    </p>
                    <dl className="space-y-0">
                      <InfoRow label="Assigned To"     value={lead.assignedTo?.name}     valueClassName="text-green-600 dark:text-green-400" />
                      <InfoRow label="Assigned From"   value={lead.assignedFrom?.name}   valueClassName="text-red-600 dark:text-red-400" />
                      <InfoRow label="Prev Assignee 1" value={lead.assignedBy?.name}     valueClassName="text-green-600 dark:text-green-400" />
                      <InfoRow label="Prev Assignee 2" value={lead.prevAssignee2?.name}  valueClassName="text-red-600 dark:text-red-400" />
                    </dl>
                  </div>
                </div>
              )}

              {/* ── FOLLOW-UPS ────────────────────────────────────── */}
              {activeTab === 'followups' && (
                <div className="px-5 py-4 space-y-3">
                  <p className="text-xs text-muted-foreground">
                    Unlimited follow-ups per lead. Each new slot unlocks after the previous one is completed.
                  </p>
                  {Array.from({ length: feedbackCount + 1 }).map((_, i) => {
                    const slotNum = i + 1;
                    const existing = feedbacks.find((f) => f.followUpNumber === slotNum);
                    const isLocked = !existing && slotNum > feedbackCount + 1;
                    return (
                      <FollowUpSlot
                        key={slotNum}
                        slotNumber={slotNum}
                        existing={existing}
                        canSubmit={canSubmitFeedback}
                        leadId={lead.id}
                        isLocked={isLocked}
                        feedbackOptions={feedbackOptions}
                        onSubmitted={handleFeedbackSubmitted}
                      />
                    );
                  })}
                </div>
              )}

              {/* ── CALLS ─────────────────────────────────────────── */}
              {activeTab === 'calls' && (
                <CallsTab leadId={lead.id} />
              )}

              {/* ── TIMELINE ──────────────────────────────────────── */}
              {activeTab === 'timeline' && (
                <TimelineTab leadId={lead.id} />
              )}

              {activeTab === 'preferences' && (
                <CollegePreferencesTab leadId={lead.id} profile={lead.profile ?? null} />
              )}

            </>
          )}
        </div>
      </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}

// ─── Timeline Tab ─────────────────────────────────────────────────────────────

interface TimelineEvent {
  id: string;
  type: 'CREATED' | 'APPROVED' | 'ASSIGNED' | 'FEEDBACK' | 'ARCHIVED_FEEDBACK' | 'SCHEDULED_CALL' | 'RECEIPT';
  timestamp: string;
  title: string;
  subtitle?: string;
  badge?: string;
}

const TIMELINE_ICON: Record<TimelineEvent['type'], React.ReactNode> = {
  CREATED:        <PlusCircle   className="h-4 w-4 text-emerald-500" />,
  APPROVED:       <FileCheck    className="h-4 w-4 text-blue-500" />,
  ASSIGNED:       <UserPlus     className="h-4 w-4 text-violet-500" />,
  FEEDBACK:       <PhoneIncoming className="h-4 w-4 text-primary" />,
  ARCHIVED_FEEDBACK: <PhoneIncoming className="h-4 w-4 text-muted-foreground" />,
  SCHEDULED_CALL: <Clock3       className="h-4 w-4 text-amber-500" />,
  RECEIPT:        <Receipt      className="h-4 w-4 text-green-600" />,
};

const TIMELINE_DOT: Record<TimelineEvent['type'], string> = {
  CREATED:        'bg-emerald-500',
  APPROVED:       'bg-blue-500',
  ASSIGNED:       'bg-violet-500',
  FEEDBACK:       'bg-primary',
  ARCHIVED_FEEDBACK: 'bg-muted-foreground/50',
  SCHEDULED_CALL: 'bg-amber-500',
  RECEIPT:        'bg-green-600',
};

const SCHEDULE_STATUS_BADGE: Record<string, string> = {
  PENDING:   'bg-amber-500/15 text-amber-600 border-amber-300/50',
  DONE:      'bg-green-500/15 text-green-600 border-green-300/50',
  CANCELLED: 'bg-muted text-muted-foreground border-border',
};

function TimelineTab({ leadId }: { leadId: string }) {
  const { data: events = [], isLoading } = useQuery<TimelineEvent[]>({
    queryKey: ['lead-timeline', leadId],
    queryFn: () => fetch(`/api/leads/${leadId}/timeline`).then((r) => r.json()).then((d) => Array.isArray(d) ? d : []),
  });

  if (isLoading) {
    return (
      <div className="px-5 py-4 space-y-4">
        {Array.from({ length: 5 }).map((_, i) => (
          <div key={i} className="flex gap-3 animate-pulse">
            <div className="h-8 w-8 rounded-full bg-muted shrink-0" />
            <div className="flex-1 space-y-1.5 pt-1">
              <div className="h-3 w-48 rounded bg-muted" />
              <div className="h-2.5 w-32 rounded bg-muted" />
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (events.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-16 text-center text-muted-foreground">
        <GitBranch className="mb-2 h-8 w-8 opacity-30" />
        <p className="text-sm">No timeline events yet</p>
      </div>
    );
  }

  return (
    <div className="px-5 py-4">
      <div className="relative">
        {/* Vertical line */}
        <div className="absolute left-[15px] top-2 bottom-2 w-px bg-border/60" />

        <div className="space-y-0">
          {events.map((event, idx) => (
            <div key={event.id} className={cn('relative flex gap-3', idx !== events.length - 1 && 'pb-5')}>
              {/* Dot */}
              <div className={cn('relative z-10 mt-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-full border-2 border-background', TIMELINE_DOT[event.type])}>
                <div className="text-white [&>svg]:h-3.5 [&>svg]:w-3.5">
                  {TIMELINE_ICON[event.type]}
                </div>
              </div>

              {/* Content */}
              <div className="flex-1 min-w-0 pt-0.5">
                <div className="flex items-start justify-between gap-2 flex-wrap">
                  <p className="text-sm font-medium text-foreground leading-snug">{event.title}</p>
                  {event.badge && (event.type === 'SCHEDULED_CALL') && (
                    <span className={cn(
                      'shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold',
                      SCHEDULE_STATUS_BADGE[event.badge] ?? 'bg-muted text-muted-foreground border-border'
                    )}>
                      {event.badge}
                    </span>
                  )}
                  {event.badge && (event.type === 'RECEIPT') && (
                    <span className="shrink-0 rounded-full border border-green-300/50 bg-green-500/10 px-2 py-0.5 text-[10px] font-semibold text-green-700 dark:text-green-400">
                      {event.badge}
                    </span>
                  )}
                  {event.badge && (event.type === 'ASSIGNED') && (
                    <span className="shrink-0 rounded-full border border-violet-300/50 bg-violet-500/10 px-2 py-0.5 text-[10px] font-semibold text-violet-700 dark:text-violet-400">
                      {event.badge}
                    </span>
                  )}
                  {event.badge && (event.type === 'ARCHIVED_FEEDBACK') && (
                    <span className="shrink-0 rounded-full border border-border bg-muted px-2 py-0.5 text-[10px] font-semibold text-muted-foreground">
                      {event.badge}
                    </span>
                  )}
                </div>
                {event.subtitle && (
                  <p className="mt-0.5 text-xs text-muted-foreground truncate">{event.subtitle}</p>
                )}
                <p className="mt-1 text-[10px] text-muted-foreground/70">
                  {new Date(event.timestamp).toLocaleString('en-IN', {
                    day: '2-digit', month: 'short', year: 'numeric',
                    hour: '2-digit', minute: '2-digit', hour12: true,
                  })}
                </p>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ─── Small helpers ────────────────────────────────────────────────────────────

function IntroScriptAccordion({ lead, agentName }: { lead: LeadDetail; agentName: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-xl border border-amber-300/50 bg-amber-500/10 overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between px-4 py-2.5 text-left"
      >
        <p className="text-[10px] font-bold uppercase tracking-widest text-amber-600">Intro Script</p>
        <ChevronDown className={cn('h-3.5 w-3.5 text-amber-600 transition-transform duration-200', open && 'rotate-180')} />
      </button>
      {open && (
        <div className="px-4 pb-4">
          <p className="text-sm leading-relaxed text-amber-900 dark:text-amber-200">
            &ldquo;Hello, am I speaking with {lead.name}? This is {agentName} calling from {lead.college || '[College]'}.
            You recently showed interest in Our University.
            Is this a good time to chat for 5–7 minutes about your admission journey?&rdquo;
          </p>
        </div>
      )}
    </div>
  );
}

function InfoRow({ label, value, valueClassName }: { label: string; value?: string | null; valueClassName?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1.5 border-b border-border/40 last:border-0">
      <dt className="text-xs text-muted-foreground shrink-0">{label}</dt>
      <dd className={cn('text-sm font-medium text-right', value ? valueClassName : '')}>{value || '—'}</dd>
    </div>
  );
}

// ─── College Preferences ──────────────────────────────────────────────────────

interface CollegeOption { id: number | string; name: string }

/**
 * The student's college shortlist, captured mid-call.
 *
 * Saving and pushing are one action deliberately. The counsellor's mental model
 * is "these are the colleges he wants" — a save that did not reach the LMS, or
 * a push of a shortlist that was not stored, would both be worse than useless.
 * The endpoint does them in that order and reports the push's outcome.
 *
 * The ids ARE the KAPP College IDs the LMS expects (LPU is 7042725 in both the
 * college list and kapp_id), so nothing is translated on the way out.
 */
function CollegePreferencesTab({ leadId, profile }: { leadId: string; profile: LeadProfile | null }) {
  const { toast } = useToast();
  const qc = useQueryClient();

  const savedRaw = profile?.preferredCollegeIds;
  const saved = useMemo(
    () => (Array.isArray(savedRaw) ? savedRaw.map(String) : []),
    [savedRaw],
  );
  const [selected, setSelected] = useState<string[]>(saved);
  // Re-sync when the drawer is pointed at a different lead, but never while the
  // counsellor is mid-edit on this one.
  useEffect(() => { setSelected(saved); }, [leadId]); // eslint-disable-line react-hooks/exhaustive-deps

  // ~9,700 colleges, cached hard: a 2.6 MB list that does not change within a
  // session, and the picker renders only the first 250 until you search.
  const { data: colleges = [], isLoading } = useQuery<CollegeOption[]>({
    queryKey: ['colleges'],
    queryFn: () => fetch('/api/colleges').then((r) => r.json()).then((d) => (Array.isArray(d) ? d : [])),
    staleTime: Infinity,
  });

  const options = useMemo(
    () => colleges.map((c) => ({ value: String(c.id), label: c.name })),
    [colleges],
  );
  const nameOf = useMemo(() => new Map(options.map((o) => [o.value, o.label])), [options]);

  const savedSet = useMemo(() => new Set(saved), [saved]);
  const added = selected.filter((v) => !savedSet.has(v));
  const removed = saved.filter((v) => !selected.includes(v));
  const dirty = added.length > 0 || removed.length > 0;
  const tooMany = selected.length > MAX_COLLEGE_PREFERENCES;

  const submit = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/leads/${leadId}/college-preferences`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collegeIds: selected }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(json?.error?.collegeIds?.[0] ?? json?.error ?? `Failed (HTTP ${res.status})`);
      return json;
    },
    onSuccess: (d: { collegeIds: number[] }) => {
      toast({
        title: 'Preferences saved',
        description: `${d.collegeIds.length} college${d.collegeIds.length === 1 ? '' : 's'} saved and pushed to the LMS.`,
      });
      qc.invalidateQueries({ queryKey: ['lead-detail', leadId] });
    },
    onError: (e: Error) =>
      toast({ variant: 'destructive', title: 'Could not save preferences', description: e.message }),
  });

  const disabledReason =
    tooMany ? `At most ${MAX_COLLEGE_PREFERENCES} colleges`
    : selected.length === 0 && saved.length === 0 ? 'Select at least one college'
    : !dirty ? 'No changes to submit'
    : undefined;

  return (
    // Same wrapper every other tab uses, so the Preferences tab sits on the
    // drawer's grid rather than flush against its edge.
    <div className="px-5 py-4 space-y-5">
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          <GraduationCap className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">College Preferences</h3>
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">
          Colleges this student is interested in. Submitting saves the shortlist and pushes the
          lead to the LMS with every selected college in a single request.
        </p>
      </div>

      {/* Picker and action, as a panel — a bare row of controls reads as
          unfinished next to the cards the other tabs use. */}
      <div className="rounded-xl border bg-muted/10 p-3 space-y-2.5">
        <div className="flex items-center gap-2">
          {/*
            MultiSelectFilter's own root is `sm:flex-none`, so it sizes to its
            content and ignores a flex-1 passed to the trigger — which left the
            picker stranded beside a wide gap. Growing this wrapper instead and
            forcing the component's root to fill it keeps the shared component
            untouched, where `sm:flex-none` is wanted: the All Leads filter bar
            packs a dozen of these and needs them compact.
          */}
          <div className="min-w-0 flex-1 [&>div]:w-full">
            <MultiSelectFilter
              placeholder={isLoading ? 'Loading colleges…' : 'Search and select colleges…'}
              options={options}
              selected={selected}
              onChange={setSelected}
              loading={isLoading}
              triggerClassName="h-9 w-full"
            />
          </div>
          <Button
            size="sm"
            className="h-9 shrink-0 gap-1.5"
            onClick={() => submit.mutate()}
            disabled={submit.isPending || !!disabledReason}
            title={disabledReason}
          >
            {submit.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
            {submit.isPending ? 'Submitting…' : 'Submit'}
          </Button>
        </div>

        {/* Says what WILL change, not just how many are ticked — the difference
            between the shortlist and what is stored is the thing Submit acts on. */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          {tooMany && (
            <span className="font-medium text-destructive">
              {selected.length} selected — {MAX_COLLEGE_PREFERENCES} maximum
            </span>
          )}
          {added.length > 0 && (
            <span className="text-emerald-600 dark:text-emerald-400">+{added.length} to add</span>
          )}
          {removed.length > 0 && (
            <span className="text-amber-600 dark:text-amber-400">−{removed.length} to remove</span>
          )}
          {!dirty && saved.length > 0 && (
            <span className="inline-flex items-center gap-1 text-muted-foreground">
              <CheckCircle2 className="h-3 w-3" /> Up to date
            </span>
          )}
          {!dirty && saved.length === 0 && (
            <span className="text-muted-foreground">Select colleges to build this student&rsquo;s shortlist.</span>
          )}
        </div>
      </div>

      <div>
        <div className="mb-2 flex items-center justify-between">
          <p className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground">
            Interested In
          </p>
          {saved.length > 0 && (
            <span className="rounded-full bg-muted/40 px-2 py-0.5 text-[10px] font-bold text-muted-foreground">
              {saved.length}
            </span>
          )}
        </div>

        {saved.length === 0 ? (
          // A centred, bordered empty state rather than a sentence floating in a
          // box — the tab is tall and mostly empty until a shortlist exists.
          <div className="flex flex-col items-center justify-center rounded-xl border border-dashed py-10 text-center">
            <GraduationCap className="mb-2 h-7 w-7 text-muted-foreground/40" />
            <p className="text-sm font-medium text-muted-foreground">No preferences saved yet</p>
            <p className="mt-0.5 max-w-[260px] text-xs text-muted-foreground/70">
              Select the colleges this student is considering, then press Submit.
            </p>
          </div>
        ) : (
          <ul className="space-y-1.5">
            {saved.map((id, i) => {
              const pending = !selected.includes(id);
              return (
                <li
                  key={id}
                  className={cn(
                    'flex items-center gap-2.5 rounded-lg border px-3 py-2 text-sm transition-colors',
                    pending ? 'border-amber-300/50 bg-amber-500/5' : 'bg-background',
                  )}
                >
                  <span className="w-5 shrink-0 text-center text-[11px] font-semibold tabular-nums text-muted-foreground">
                    {i + 1}
                  </span>
                  <span className="min-w-0 flex-1 truncate">
                    {/* Falls back to the id when the list has not loaded, or when
                        a saved college is no longer in the LMS list — better than
                        a blank row that reads as data loss. */}
                    {nameOf.get(id) ?? `College ${id}`}
                  </span>
                  <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{id}</span>
                  {pending && (
                    <span className="shrink-0 rounded-full border border-amber-300/50 bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-600">
                      removing
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
