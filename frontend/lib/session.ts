"use client";

import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { api, errorMessage } from "./api";

export const useSignOut = () =>
  useMutation({
    mutationFn: () => api("/auth/logout", { method: "POST" }),
    // A full navigation, so no cached data survives into another session.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    onSuccess: () => window.location.assign("/login"),
    onError: (err) => toast.error(errorMessage(err)),
  });
