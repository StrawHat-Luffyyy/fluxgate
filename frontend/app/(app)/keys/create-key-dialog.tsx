"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/dialog";
import { FormError, TextField, useFocusFirstInvalid } from "@/components/ui/field";
import { api, fieldErrorFrom } from "@/lib/api";
import { queryKeys } from "@/lib/queries";
import type { RateLimitErrors } from "@/lib/rate-limit";
import type { ApiKey } from "@/lib/types";
import { validateNumber } from "@/lib/validate";
import { KeyLimitFields, useKeyLimit } from "./key-limit-fields";

export interface IssuedKey {
  key: ApiKey;
  apiKey: string;
}

const FIELDS = [
  "name",
  "expiresInDays",
  "rateLimit.capacity",
  "rateLimit.refillRate",
  "rateLimit.windowMs",
];

export function CreateKeyDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (rawKey: string) => void;
}) {
  const client = useQueryClient();
  const [name, setName] = useState("");
  const [days, setDays] = useState("");
  const limit = useKeyLimit(null);
  const [errors, setErrors] = useState<{ name?: string; expiresInDays?: string } & RateLimitErrors>({});
  const [formError, setFormError] = useState<string>();
  useFocusFirstInvalid(errors);

  const create = useMutation({
    // The secret is handed over here rather than returned, so that it never becomes
    // mutation data, which the query cache would hold on to.
    mutationFn: async () => {
      const issued = await api<IssuedKey>("/keys", {
        method: "POST",
        body: {
          name: name.trim(),
          ...(days.trim() ? { expiresInDays: Number(days) } : {}),
          ...(limit.config ? { rateLimit: limit.config } : {}),
        },
      });
      onCreated(issued.apiKey);
    },
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.keys }),
    onError: (err) => {
      const { field, message } = fieldErrorFrom(err, FIELDS);
      if (field) setErrors({ [field.replace("rateLimit.", "")]: message });
      else setFormError(message);
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    const found = {
      name: !trimmed
        ? "Name the key after the client that will use it."
        : trimmed.length > 80
          ? "Use 80 characters or fewer."
          : undefined,
      expiresInDays: days.trim()
        ? validateNumber(days, { min: 1, max: 3650, integer: true, label: "Expiry" })
        : undefined,
      ...limit.validate(),
    };
    setErrors(found);
    setFormError(undefined);
    if (!Object.values(found).some(Boolean)) create.mutate();
  };

  return (
    <Modal
      open
      title="Create API key"
      description="Clients send this as a bearer token on requests to the gateway."
      onClose={onClose}
      onSubmit={submit}
      footer={
        <>
          <Button onClick={onClose} disabled={create.isPending}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={create.isPending}>
            Create key
          </Button>
        </>
      }
    >
      <FormError>{formError}</FormError>
      <TextField
        label="Name"
        data-autofocus
        placeholder="billing-service"
        value={name}
        error={errors.name}
        onChange={(event) => setName(event.target.value)}
      />
      <TextField
        label="Expires after (days)"
        type="number"
        inputMode="numeric"
        min={1}
        max={3650}
        value={days}
        error={errors.expiresInDays}
        hint="Optional. Leave empty for a key that does not expire."
        onChange={(event) => setDays(event.target.value)}
      />
      <KeyLimitFields limit={limit} errors={errors} />
    </Modal>
  );
}
