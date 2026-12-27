"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { ChoiceCards } from "@/components/ui/choice-cards";
import { Modal } from "@/components/ui/dialog";
import { FormError, SelectField } from "@/components/ui/field";
import { api } from "@/lib/api";
import { formatDate, formatMinute } from "@/lib/format";
import { expiresWithin, keyErrorMessage } from "@/lib/keys";
import { queryKeys } from "@/lib/queries";
import type { ApiKey } from "@/lib/types";
import type { IssuedKey } from "./create-key-dialog";
import { LastUsedNote } from "./last-used";

// A week is the most that the gateway accepts.
const GRACE_PERIODS = [
  { minutes: 60, label: "1 hour" },
  { minutes: 24 * 60, label: "24 hours" },
  { minutes: 3 * 24 * 60, label: "3 days" },
  { minutes: 7 * 24 * 60, label: "7 days" },
];

const CHOICES = [
  {
    value: "now",
    label: "At once",
    summary:
      "Right for a key that has leaked. Every client still using it is refused until it has the new key.",
  },
  {
    value: "later",
    label: "After a grace period",
    summary:
      "Both keys work until it ends, so clients can change over without an outage. Whoever has the current key can use it until then, or until you revoke it.",
  },
] as const;

export function RotateKeyDialog({
  apiKey,
  onClose,
  onRotated,
}: {
  apiKey: ApiKey;
  onClose: () => void;
  /** With what became of the old key. */
  onRotated: (rawKey: string, oldKey: string) => void;
}) {
  const client = useQueryClient();
  // Not preselected: one choice can cause an outage and the other leaves a leaked key working.
  const [choice, setChoice] = useState<(typeof CHOICES)[number]["value"]>();
  const [minutes, setMinutes] = useState(24 * 60);
  const [formError, setFormError] = useState<string>();

  const { label } = GRACE_PERIODS.find((period) => period.minutes === minutes)!;
  // The gateway never lets the old key outlive its own expiry, which the new key inherits.
  const cutShort = choice === "later" && expiresWithin(apiKey, minutes) ? apiKey.expiresAt : null;

  const rotate = useMutation({
    // The secret is handed over here, so that it never becomes mutation data in the query cache.
    mutationFn: async () => {
      const issued = await api<IssuedKey>(`/keys/${apiKey.id}/rotate`, {
        method: "POST",
        body: { gracePeriodMinutes: choice === "later" ? minutes : 0 },
      });
      onRotated(
        issued.apiKey,
        choice === "now"
          ? "The old key has stopped working."
          : cutShort
            ? `The old key works until ${formatMinute(cutShort)}, and this one expires then too.`
            : `The old key works for another ${label}. Give this one to its clients before then.`,
      );
    },
    onError: (err) => setFormError(keyErrorMessage(err)),
    onSettled: () => client.invalidateQueries({ queryKey: queryKeys.keys }),
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setFormError(choice ? undefined : "Choose when the current key stops working.");
    if (choice) rotate.mutate();
  };

  return (
    <Modal
      open
      title={`Rotate "${apiKey.name}"?`}
      description={`You get a new key with the same name${apiKey.rateLimit ? " and the same limit, counted separately" : ""}. ${
        apiKey.expiresAt
          ? `The new key keeps the same expiry: ${formatDate(apiKey.expiresAt)}.`
          : "The new key does not expire, like the current one."
      }`}
      onClose={onClose}
      onSubmit={submit}
      footer={
        <>
          <Button onClick={onClose} disabled={rotate.isPending}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={rotate.isPending}>
            Rotate key
          </Button>
        </>
      }
    >
      <FormError>{formError}</FormError>
      <LastUsedNote at={apiKey.lastUsedAt} />
      <ChoiceCards
        legend="When does the current key stop working?"
        value={choice}
        options={CHOICES}
        onChange={(value) => {
          setChoice(value);
          setFormError(undefined);
        }}
      />
      {choice === "later" && (
        <SelectField
          label="Grace period"
          value={minutes}
          hint={
            cutShort ? undefined : "The current key works for this long after you rotate, then stops by itself."
          }
          onChange={(event) => setMinutes(Number(event.target.value))}
        >
          {GRACE_PERIODS.map((period) => (
            <option key={period.minutes} value={period.minutes}>
              {period.label}
            </option>
          ))}
        </SelectField>
      )}
      {cutShort && (
        <p role="status" className="rounded-md bg-warn-soft px-3 py-2 text-sm text-warn">
          This key expires before that, on {formatMinute(cutShort)}. Both keys stop then, because the
          new one keeps the same expiry. To go on after it, create a new key instead.
        </p>
      )}
    </Modal>
  );
}
