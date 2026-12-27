"use client";

import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { api, errorMessage } from "./api";

let signingOut = false;

/** From the click on, a refused request is no reason to offer the way back after login. */
export const isSigningOut = () => signingOut;

export const useSignOut = () =>
  useMutation({
    mutationFn: () => api("/auth/logout", { method: "POST" }),
    onMutate: () => {
      signingOut = true;
    },
    // A full navigation, so no cached data survives into another session.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    onSuccess: () => window.location.assign("/login"),
    onError: (err) => {
      signingOut = false;
      toast.error(errorMessage(err));
    },
  });
