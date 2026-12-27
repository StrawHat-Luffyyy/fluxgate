"use client";

import { TextField } from "@/components/ui/field";
import type { RateLimitDraft, RateLimitErrors } from "@/lib/rate-limit";

/** The numbers of a rate limit. The strategy, which decides which ones, is chosen beside this. */
export function RateLimitFields({
  draft,
  errors,
  disabled,
  onChange,
}: {
  draft: RateLimitDraft;
  errors: RateLimitErrors;
  disabled?: boolean;
  onChange: (draft: RateLimitDraft) => void;
}) {
  const { strategy } = draft;
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <TextField
        label="Capacity"
        type="number"
        inputMode="numeric"
        min={1}
        max={1_000_000}
        disabled={disabled}
        value={draft.capacity}
        error={errors.capacity}
        hint={
          strategy === "sliding_window"
            ? "Requests allowed per window."
            : strategy === "leaky_bucket"
              ? "The most the meter can hold."
              : "The largest burst allowed."
        }
        onChange={(event) => onChange({ ...draft, capacity: event.target.value })}
      />
      {strategy === "sliding_window" ? (
        <TextField
          label="Window (seconds)"
          type="number"
          inputMode="numeric"
          min={1}
          max={86_400}
          disabled={disabled}
          value={draft.windowSeconds}
          error={errors.windowMs}
          hint="Between 1 second and 1 day."
          onChange={(event) => onChange({ ...draft, windowSeconds: event.target.value })}
        />
      ) : (
        <TextField
          label={strategy === "leaky_bucket" ? "Drain rate (per second)" : "Refill rate (per second)"}
          type="number"
          inputMode="decimal"
          step="any"
          min={0.001}
          max={1_000_000}
          disabled={disabled}
          value={draft.refillRate}
          error={errors.refillRate}
          hint="Sustained requests per second."
          onChange={(event) => onChange({ ...draft, refillRate: event.target.value })}
        />
      )}
    </div>
  );
}
