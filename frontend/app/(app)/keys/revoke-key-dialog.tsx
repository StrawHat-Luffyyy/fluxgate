"use client";

import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/dialog";
import { formatDateTime } from "@/lib/format";
import type { ArrangedKey } from "@/lib/keys";
import { LastUsedNote } from "./last-used";

export function RevokeKeyDialog({
  row: { key, state, replacement },
  onClose,
  onConfirm,
}: {
  row: ArrangedKey;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      open
      title={`Revoke "${key.name}"?`}
      description="Requests using this key will be refused straight away. This cannot be undone."
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="danger" onClick={onConfirm}>
            Revoke key
          </Button>
        </>
      }
    >
      <LastUsedNote at={key.lastUsedAt} />
      {state === "replaced" && key.expiresAt && (
        <p className="text-sm text-fg-2">
          This key was replaced
          {replacement && (
            <>
              {" "}
              by <span className="font-mono text-xs whitespace-nowrap">{replacement.hint}</span>
            </>
          )}{" "}
          and stops by itself on {formatDateTime(key.expiresAt)}. Revoke it sooner if it has leaked, or
          once its clients have changed over.
        </p>
      )}
    </Modal>
  );
}
