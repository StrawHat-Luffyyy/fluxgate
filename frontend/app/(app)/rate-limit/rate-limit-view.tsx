"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { RateLimitFields } from "@/components/rate-limit-fields";
import { Button } from "@/components/ui/button";
import { ChoiceCards } from "@/components/ui/choice-cards";
import { FormError, useFocusFirstInvalid } from "@/components/ui/field";
import {
  ErrorState,
  PageHeader,
  Panel,
  ReadOnlyNote,
  Skeleton,
  StaleBanner,
} from "@/components/ui/primitives";
import { api, fieldErrorFrom } from "@/lib/api";
import { queryKeys, useMe, useRateLimit } from "@/lib/queries";
import {
  configOf,
  describeRateLimit,
  draftOf,
  STRATEGIES,
  strategyOf,
  validateRateLimit,
  type RateLimitErrors,
} from "@/lib/rate-limit";
import type { RateLimitConfig } from "@/lib/types";

function RateLimitForm({ config, canEdit }: { config: RateLimitConfig; canEdit: boolean }) {
  const client = useQueryClient();
  const [draft, setDraft] = useState(() => draftOf(config));
  const [errors, setErrors] = useState<RateLimitErrors>({});
  const [formError, setFormError] = useState<string>();
  useFocusFirstInvalid(errors);

  const next = configOf(draft, config);
  const dirty =
    next.strategy !== config.strategy ||
    next.capacity !== config.capacity ||
    next.refillRate !== config.refillRate ||
    next.windowMs !== config.windowMs;

  const save = useMutation({
    mutationFn: (body: RateLimitConfig) =>
      api<{ config: RateLimitConfig }>("/admin/rate-limit", { method: "PUT", body }),
    onSuccess: ({ config: saved }) => {
      // Changing the cached value remounts this form with the saved settings.
      client.setQueryData(queryKeys.rateLimit, saved);
      toast.success("Rate limit saved");
    },
    onError: (err) => {
      const { field, message } = fieldErrorFrom(err, ["capacity", "refillRate", "windowMs"]);
      if (field) setErrors({ [field]: message });
      else setFormError(message);
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const found = validateRateLimit(draft);
    setErrors(found);
    setFormError(undefined);
    if (!Object.values(found).some(Boolean)) save.mutate(next);
  };

  const reset = () => {
    setDraft(draftOf(config));
    setErrors({});
    setFormError(undefined);
  };

  const hasErrors = Object.values(validateRateLimit(draft)).some(Boolean);

  return (
    <form noValidate onSubmit={submit} className="grid items-start gap-3 lg:grid-cols-[1fr_20rem]">
      <Panel
        title="Policy"
        description="One limit, shared by every key and route in this workspace. A key can have a limit of its own as well."
      >
        <div className="flex flex-col gap-5">
          <FormError>{formError}</FormError>
          <ChoiceCards
            legend="Strategy"
            className="sm:grid-cols-3"
            disabled={!canEdit}
            value={draft.strategy}
            options={STRATEGIES}
            onChange={(strategy) => setDraft({ ...draft, strategy })}
          />
          <RateLimitFields draft={draft} errors={errors} disabled={!canEdit} onChange={setDraft} />

          {canEdit && (
            <div className="flex items-center justify-end gap-2 border-t border-line pt-4">
              <Button onClick={reset} disabled={!dirty || save.isPending}>
                Discard
              </Button>
              <Button type="submit" variant="primary" loading={save.isPending} disabled={!dirty}>
                Save changes
              </Button>
            </div>
          )}
        </div>
      </Panel>

      <Panel title={dirty ? "If you save" : "In effect now"}>
        <div className="flex flex-col gap-3 text-sm">
          <p className="font-medium">{strategyOf(draft.strategy).label}</p>
          <p className="text-fg-2" data-testid="rate-limit-summary">
            {hasErrors ? "Fix the highlighted values to see what this would do." : describeRateLimit(next)}
          </p>
          <p className="border-t border-line pt-3 text-xs text-fg-3">
            Over the limit, the gateway answers 429. A saved change reaches other gateway instances
            within 5 seconds, or 60 if cache invalidation fails.
          </p>
        </div>
      </Panel>
    </form>
  );
}

export function RateLimitView() {
  const { data: me } = useMe();
  const { data: config, error, isPending, refetch, dataUpdatedAt } = useRateLimit();
  return (
    <>
      <PageHeader
        title="Rate limit"
        description="How much traffic this workspace may send through the gateway."
        actions={me && me.role !== "admin" ? <ReadOnlyNote /> : undefined}
      />
      {isPending ? (
        <div className="grid items-start gap-3 lg:grid-cols-[1fr_20rem]">
          <Panel title="Policy" description="Loading">
            <Skeleton className="h-60 w-full" />
          </Panel>
          <Panel title="In effect now">
            <Skeleton className="h-28 w-full" />
          </Panel>
        </div>
      ) : !config ? (
        <Panel flush>
          <ErrorState error={error} onRetry={() => refetch()} />
        </Panel>
      ) : (
        <>
          {error && (
            <div className="mb-3">
              <StaleBanner error={error} updatedAt={dataUpdatedAt} retrying={false} />
            </div>
          )}
          <RateLimitForm
            key={JSON.stringify(config)}
            config={config}
            canEdit={me?.role === "admin"}
          />
        </>
      )}
    </>
  );
}
