"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/dialog";
import { FormError, useFocusFirstInvalid } from "@/components/ui/field";
import { api, fieldErrorFrom } from "@/lib/api";
import { keyErrorMessage } from "@/lib/keys";
import { queryKeys } from "@/lib/queries";
import type { RateLimitErrors } from "@/lib/rate-limit";
import type { ApiKey, RateLimitConfig } from "@/lib/types";
import { KeyLimitFields, useKeyLimit } from "./key-limit-fields";

export function KeyLimitDialog({ apiKey, onClose }: { apiKey: ApiKey; onClose: () => void }) {
  const client = useQueryClient();
  const limit = useKeyLimit(apiKey.rateLimit);
  const [errors, setErrors] = useState<RateLimitErrors>({});
  const [formError, setFormError] = useState<string>();
  useFocusFirstInvalid(errors);

  const save = useMutation({
    mutationFn: (rateLimit: RateLimitConfig | null) =>
      api(`/keys/${apiKey.id}`, { method: "PATCH", body: { rateLimit } }),
    onSuccess: (_data, rateLimit) => {
      toast.success(`${rateLimit ? "Limit saved for" : "Limit removed from"} "${apiKey.name}"`);
      onClose();
    },
    onError: (err) => {
      const { field } = fieldErrorFrom(err, ["rateLimit.capacity", "rateLimit.refillRate", "rateLimit.windowMs"]);
      if (field) setErrors({ [field.replace("rateLimit.", "")]: fieldErrorFrom(err, [field]).message });
      else setFormError(keyErrorMessage(err));
    },
    onSettled: () => client.invalidateQueries({ queryKey: queryKeys.keys }),
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const found = limit.validate();
    setErrors(found);
    setFormError(undefined);
    if (!Object.values(found).some(Boolean)) save.mutate(limit.config);
  };

  return (
    <Modal
      open
      title={`Rate limit for "${apiKey.name}"`}
      description={<span className="font-mono text-xs">{apiKey.hint}</span>}
      onClose={onClose}
      onSubmit={submit}
      footer={
        <>
          <Button onClick={onClose} disabled={save.isPending}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={save.isPending}>
            {apiKey.rateLimit && !limit.limited ? "Remove limit" : "Save limit"}
          </Button>
        </>
      }
    >
      <FormError>{formError}</FormError>
      <KeyLimitFields limit={limit} errors={errors} />
    </Modal>
  );
}
