"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { FormError, TextField, useFocusFirstInvalid } from "@/components/ui/field";
import { Badge, ErrorState, PageHeader, Panel, TableSkeleton } from "@/components/ui/primitives";
import { TableWrap } from "@/components/ui/table";
import { api, errorMessage, fieldErrorFrom } from "@/lib/api";
import { describeDevice, formatDateTime, formatRelative } from "@/lib/format";
import { queryKeys, useMe, useSessions } from "@/lib/queries";
import type { AccountSession } from "@/lib/types";
import { validateNewPassword } from "@/lib/validate";

type PasswordErrors = { currentPassword?: string; newPassword?: string };

function PasswordPanel({ email }: { email: string | undefined }) {
  const client = useQueryClient();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [errors, setErrors] = useState<PasswordErrors>({});
  const [formError, setFormError] = useState<string>();
  useFocusFirstInvalid(errors);

  const change = useMutation({
    mutationFn: () => api("/auth/password", { method: "POST", body: { currentPassword, newPassword } }),
    onSuccess: () => {
      setCurrentPassword("");
      setNewPassword("");
      toast.success("Password changed. Your other sessions have ended.");
      client.invalidateQueries({ queryKey: queryKeys.sessions });
    },
    onError: (err) => {
      const { field, message } = fieldErrorFrom(err, ["currentPassword", "newPassword"]);
      if (field) setErrors({ [field]: message });
      else setFormError(message);
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const found: PasswordErrors = {
      currentPassword: currentPassword ? undefined : "Enter your current password.",
      newPassword: validateNewPassword(newPassword),
    };
    setErrors(found);
    setFormError(undefined);
    if (!found.currentPassword && !found.newPassword) change.mutate();
  };

  return (
    <Panel title="Password" description="Changing it signs you out everywhere else.">
      <form noValidate onSubmit={submit} className="flex max-w-sm flex-col gap-4">
        <FormError>{formError}</FormError>
        {/* Tells a password manager which saved login to update. */}
        <input type="email" autoComplete="username" value={email ?? ""} readOnly hidden />
        <TextField
          label="Current password"
          type="password"
          autoComplete="current-password"
          value={currentPassword}
          error={errors.currentPassword}
          onChange={(event) => setCurrentPassword(event.target.value)}
        />
        <TextField
          label="New password"
          type="password"
          autoComplete="new-password"
          hint="At least 10 characters."
          value={newPassword}
          error={errors.newPassword}
          onChange={(event) => setNewPassword(event.target.value)}
        />
        <div>
          <Button type="submit" variant="primary" loading={change.isPending}>
            Change password
          </Button>
        </div>
      </form>
    </Panel>
  );
}

function SessionsPanel() {
  const client = useQueryClient();
  const { data: sessions, error, isPending, refetch } = useSessions();
  const [endingOthers, setEndingOthers] = useState(false);
  const others = sessions?.filter((session) => !session.current).length ?? 0;

  const onSettled = () => client.invalidateQueries({ queryKey: queryKeys.sessions });
  const end = useMutation({
    mutationFn: (session: AccountSession) => api(`/auth/sessions/${session.id}`, { method: "DELETE" }),
    onSuccess: () => toast.success("Session ended"),
    onError: (err) => toast.error(errorMessage(err)),
    onSettled,
  });
  const endOthers = useMutation({
    mutationFn: () => api("/auth/sessions", { method: "DELETE" }),
    onSuccess: () => toast.success("Signed out everywhere else"),
    onError: (err) => toast.error(errorMessage(err)),
    onSettled,
  });

  return (
    <Panel
      title="Sessions"
      description="Browsers signed in to your account. A session ends by itself after 24 hours."
      flush
      actions={
        others > 0 && (
          <Button size="sm" loading={endOthers.isPending} onClick={() => setEndingOthers(true)}>
            Sign out everywhere else
          </Button>
        )
      }
    >
      {isPending ? (
        <TableSkeleton rows={2} />
      ) : error ? (
        <ErrorState error={error} onRetry={() => refetch()} />
      ) : (
        <TableWrap label="Sessions">
          <thead>
            <tr>
              <th scope="col">Browser</th>
              <th scope="col" className="hidden sm:table-cell">IP address</th>
              <th scope="col" className="hidden sm:table-cell">Signed in</th>
              <th scope="col" className="hidden sm:table-cell">Last active</th>
              <th scope="col" className="w-0"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {sessions.map((session) => {
              const device = describeDevice(session.userAgent);
              return (
                <tr key={session.id} data-testid="session-row">
                  <td>
                    <div title={session.userAgent ?? undefined}>{device}</div>
                    {/* Stands in for the columns hidden at this width. */}
                    <div className="text-xs text-fg-3 sm:hidden">
                      {session.ip ?? "Unknown address"}, active {formatRelative(session.lastSeenAt)}
                    </div>
                  </td>
                  <td className="hidden font-mono text-xs sm:table-cell">{session.ip ?? "Unknown"}</td>
                  <td className="hidden whitespace-nowrap text-fg-2 sm:table-cell">
                    {formatDateTime(session.createdAt)}
                  </td>
                  <td className="hidden whitespace-nowrap text-fg-2 sm:table-cell">
                    {formatRelative(session.lastSeenAt)}
                  </td>
                  <td>
                    <div className="flex justify-end">
                      {session.current ? (
                        <Badge icon={false}>This browser</Badge>
                      ) : (
                        <Button
                          size="sm"
                          aria-label={`End the session on ${device}, signed in ${formatDateTime(session.createdAt)}`}
                          disabled={end.isPending}
                          onClick={() => end.mutate(session)}
                        >
                          End session
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </TableWrap>
      )}
      <ConfirmDialog
        open={endingOthers}
        title="Sign out everywhere else?"
        body={`This ends ${others === 1 ? "1 other session" : `${others} other sessions`} now. You stay signed in here.`}
        confirmLabel="Sign out others"
        onClose={() => setEndingOthers(false)}
        onConfirm={() => {
          endOthers.mutate();
          setEndingOthers(false);
        }}
      />
    </Panel>
  );
}

export function AccountView() {
  const { data: me } = useMe();
  return (
    <>
      <PageHeader title="Account" description={me ? `Signed in as ${me.email}.` : "Your password and sessions."} />
      <div className="flex flex-col gap-3">
        <PasswordPanel email={me?.email} />
        <SessionsPanel />
      </div>
    </>
  );
}
