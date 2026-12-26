"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useState, useSyncExternalStore, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { FormError, TextField, useFocusFirstInvalid } from "@/components/ui/field";
import { Skeleton } from "@/components/ui/primitives";
import { api, ApiError, errorMessage, fieldErrorFrom } from "@/lib/api";
import type { AccountLink } from "@/lib/types";
import { validateNewPassword } from "@/lib/validate";

const subscribe = (onChange: () => void) => {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
};

/**
 * The token is in the fragment, which browsers never send to a server, so it does not end
 * up in access logs. Null until the page runs in a browser.
 */
const useToken = () =>
  useSyncExternalStore(
    subscribe,
    () => window.location.hash.slice(1),
    () => null,
  );

function Message({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div role="alert" className="flex flex-col gap-4">
      <div>
        <h1 className="text-lg font-semibold tracking-tight">{title}</h1>
        <p className="mt-1 text-sm text-fg-2">{children}</p>
      </div>
    </div>
  );
}

function PasswordForm({ token, link }: { token: string; link: AccountLink }) {
  const [password, setPassword] = useState("");
  const [errors, setErrors] = useState<{ password?: string }>({});
  const [formError, setFormError] = useState<string>();
  useFocusFirstInvalid(errors);
  const invited = link.kind === "invite";

  const accept = useMutation({
    mutationFn: () => api("/auth/link/accept", { method: "POST", body: { token, password } }),
    // Replaces this page, so the used link is not left in the history. A full navigation,
    // so no cached data from another session can survive.
    onSuccess: () => window.location.replace("/overview"),
    onError: (err) => {
      const { field, message } = fieldErrorFrom(err, ["password"]);
      if (field) setErrors({ password: message });
      else setFormError(message);
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const found = validateNewPassword(password);
    setErrors({ password: found });
    setFormError(undefined);
    if (!found) accept.mutate();
  };

  return (
    <form noValidate onSubmit={submit} className="flex flex-col gap-4">
      <div>
        <h1 className="text-lg font-semibold tracking-tight break-words">
          {invited ? `Join ${link.tenantName}` : "Set a new password"}
        </h1>
        <p className="text-sm text-fg-2">
          {invited
            ? "Choose a password for your new account. Nobody else will know it."
            : "This signs you out everywhere you are signed in now."}
        </p>
      </div>
      <FormError>{formError}</FormError>
      <TextField label="Email" type="email" autoComplete="username" readOnly value={link.email} />
      <TextField
        label={invited ? "Password" : "New password"}
        type="password"
        autoComplete="new-password"
        autoFocus
        hint="At least 10 characters."
        value={password}
        error={errors.password}
        onChange={(event) => setPassword(event.target.value)}
      />
      <Button type="submit" variant="primary" loading={accept.isPending || accept.isSuccess}>
        {invited ? "Join workspace" : "Set password"}
      </Button>
    </form>
  );
}

export function AcceptForm() {
  const token = useToken();
  const { data: link, error, refetch, isFetching } = useQuery({
    queryKey: ["account-link", token],
    queryFn: ({ signal }) =>
      api<{ link: AccountLink }>("/auth/link/preview", { method: "POST", body: { token }, signal }).then(
        (r) => r.link,
      ),
    enabled: Boolean(token),
    // Once shown, it must not turn into an error because the link has been used.
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });

  if (token === "" || (error instanceof ApiError && [400, 404].includes(error.status))) {
    return (
      <Message title="This link does not work">
        It may have expired, been used already, or been replaced by a newer one. Ask an admin of
        your workspace for a new link. If you already set your password,{" "}
        <Link href="/login" className="text-accent underline">
          sign in
        </Link>
        .
      </Message>
    );
  }
  if (error) {
    return (
      <div className="flex flex-col items-start gap-4">
        <Message title="The link could not be checked">{errorMessage(error)}</Message>
        <Button loading={isFetching} onClick={() => refetch()}>
          Try again
        </Button>
      </div>
    );
  }
  if (!token || !link) {
    return (
      <div role="status" aria-label="Loading" className="flex flex-col gap-4">
        <Skeleton className="h-5 w-40" />
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-full" />
      </div>
    );
  }
  return <PasswordForm key={token} token={token} link={link} />;
}
