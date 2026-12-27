"use client";

import { useEffect } from "react";
import { api } from "@/lib/api";

/**
 * Sends someone who is signed in on to their workspace. The session is an HttpOnly cookie of
 * the gateway's host, which this server may never see, so only the browser can ask. The page
 * is already readable by then, and stays if the gateway says no or does not answer.
 *
 * Not a query: a 401 to one of those sends the visitor to the sign-in page.
 */
export function SignedInRedirect() {
  useEffect(() => {
    const controller = new AbortController();
    const check = () =>
      api("/auth/me", { signal: controller.signal }).then(
        // Replaced, or the back button would lead here and straight on again.
        () => window.location.replace("/overview"),
        () => {},
      );
    // Going back can restore this page as it was, from before a sign-in.
    const onPageShow = (event: PageTransitionEvent) => event.persisted && void check();
    void check();
    window.addEventListener("pageshow", onPageShow);
    return () => {
      controller.abort();
      window.removeEventListener("pageshow", onPageShow);
    };
  }, []);
  return null;
}
