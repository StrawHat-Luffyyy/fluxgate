"use client";

import { useSearchParams } from "next/navigation";
import { useState } from "react";
import { setSearchParams } from "./search-params";

/**
 * A create dialog that a link can open, as `?new=1`, so that the setup checklist and the
 * command palette can go straight to the form.
 */
export const useCreateDialog = (canEdit: boolean) => {
  const requested = useSearchParams().get("new") === "1";
  // Stays true after a demotion: the open form must be able to say why saving it failed.
  const [allowed, setAllowed] = useState(false);
  if (canEdit && !allowed) setAllowed(true);
  return {
    creating: requested && allowed,
    setCreating: (open: boolean) => setSearchParams(new URLSearchParams(open ? { new: "1" } : {})),
  };
};
