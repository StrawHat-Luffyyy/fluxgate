"use client";

import { useState } from "react";
import { RateLimitFields } from "@/components/rate-limit-fields";
import { SelectField } from "@/components/ui/field";
import { useRateLimit } from "@/lib/queries";
import {
  configOf,
  describeRateLimit,
  draftOf,
  STRATEGIES,
  strategyOf,
  validateRateLimit,
  type RateLimitDraft,
  type RateLimitErrors,
} from "@/lib/rate-limit";
import type { RateLimitConfig, RateLimitStrategy } from "@/lib/types";

const EMPTY: RateLimitDraft = { strategy: "token_bucket", capacity: "", refillRate: "", windowSeconds: "" };
// The API wants a value for the setting that the chosen strategy ignores.
const IGNORED = { refillRate: 1, windowMs: 60_000 };

/** A key's own limit while it is being edited. Choosing "none" keeps the numbers, in case of a slip. */
export const useKeyLimit = (saved: RateLimitConfig | null) => {
  const [draft, setDraft] = useState(() => (saved ? draftOf(saved) : EMPTY));
  const [limited, setLimited] = useState(saved !== null);
  return {
    draft,
    limited,
    setDraft,
    setLimited,
    config: limited ? configOf(draft, saved ?? IGNORED) : null,
    validate: (): RateLimitErrors => (limited ? validateRateLimit(draft) : {}),
  };
};

export function KeyLimitFields({
  limit,
  errors,
}: {
  limit: ReturnType<typeof useKeyLimit>;
  errors: RateLimitErrors;
}) {
  const { draft, limited, config } = limit;
  const { data: workspace } = useRateLimit();
  const valid = !Object.values(limit.validate()).some(Boolean);
  return (
    <>
      <SelectField
        label="Rate limit for this key"
        value={limited ? draft.strategy : "none"}
        hint={limited ? strategyOf(draft.strategy).summary : "Only the workspace's limit applies."}
        onChange={(event) => {
          const chosen = event.target.value;
          limit.setLimited(chosen !== "none");
          if (chosen !== "none") limit.setDraft({ ...draft, strategy: chosen as RateLimitStrategy });
        }}
      >
        <option value="none">None</option>
        {STRATEGIES.map(({ value, label }) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </SelectField>
      {limited && <RateLimitFields draft={draft} errors={errors} onChange={limit.setDraft} />}
      {config && (
        <div className="flex flex-col gap-1.5 text-xs text-fg-2">
          {valid && (
            <p className="text-sm font-medium text-fg" data-testid="key-limit-summary">
              {describeRateLimit(config)}
            </p>
          )}
          <p>
            Both limits apply. A request has to pass this one first, and one that it turns away does
            not count towards the workspace&apos;s. It cannot let the key send more than the workspace
            may.
          </p>
          {workspace && <p>The workspace&apos;s limit now: {describeRateLimit(workspace)}</p>}
        </div>
      )}
    </>
  );
}
