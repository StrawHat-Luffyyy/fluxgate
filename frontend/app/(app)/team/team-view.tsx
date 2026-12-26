"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Link2, Plus, Trash2, Users } from "lucide-react";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Button, IconButton } from "@/components/ui/button";
import { ConfirmDialog, Modal } from "@/components/ui/dialog";
import {
  FormError,
  InlineSelect,
  SelectField,
  TextField,
  useFocusFirstInvalid,
} from "@/components/ui/field";
import {
  Badge,
  EmptyState,
  ErrorState,
  PageHeader,
  Panel,
  ReadOnlyNote,
  TableSkeleton,
} from "@/components/ui/primitives";
import { SecretDialog } from "@/components/ui/secret-dialog";
import { TableWrap } from "@/components/ui/table";
import { api, ApiError, errorMessage, fieldErrorFrom } from "@/lib/api";
import { formatDate, formatRelative } from "@/lib/format";
import { queryKeys, useInvites, useMe, useTeam } from "@/lib/queries";
import type { Invite, Role, TeamMember } from "@/lib/types";
import { validateEmail } from "@/lib/validate";

/** A link whose token only exists here, until the dialog that shows it closes. */
interface IssuedLink {
  kind: "invite" | "password_reset";
  email: string;
  url: string;
}

const linkUrl = (token: string) => `${window.location.origin}/accept#${token}`;

const createInvite = async (email: string, role: Role): Promise<IssuedLink> => {
  const { invite, token } = await api<{ invite: Invite; token: string }>("/team/invites", {
    method: "POST",
    body: { email, role },
  });
  return { kind: "invite", email: invite.email, url: linkUrl(token) };
};

function InviteDialog({
  onClose,
  onIssued,
}: {
  onClose: () => void;
  onIssued: (link: IssuedLink) => void;
}) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("viewer");
  const [errors, setErrors] = useState<{ email?: string }>({});
  const [formError, setFormError] = useState<string>();
  useFocusFirstInvalid(errors);

  const invite = useMutation({
    // Handed over here rather than returned, so that the link never becomes mutation
    // data, which the query cache would hold on to.
    mutationFn: async () => onIssued(await createInvite(email.trim(), role)),
    onError: (err) => {
      if (err instanceof ApiError && err.code === "USER_EXISTS") {
        setErrors({ email: err.message });
        return;
      }
      const { field, message } = fieldErrorFrom(err, ["email"]);
      if (field) setErrors({ [field]: message });
      else setFormError(message);
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const found = { email: validateEmail(email) };
    setErrors(found);
    setFormError(undefined);
    if (!found.email) invite.mutate();
  };

  return (
    <Modal
      open
      title="Invite a team member"
      description="You get a link to send them yourself. They choose their own password when they open it."
      onClose={onClose}
      onSubmit={submit}
      footer={
        <>
          <Button onClick={onClose} disabled={invite.isPending}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={invite.isPending}>
            Create invite link
          </Button>
        </>
      }
    >
      <FormError>{formError}</FormError>
      <TextField
        label="Email"
        type="email"
        autoComplete="off"
        data-autofocus
        value={email}
        error={errors.email}
        onChange={(event) => setEmail(event.target.value)}
      />
      <SelectField
        label="Role"
        value={role}
        hint={role === "admin" ? "Can change everything in this workspace." : "Can see everything but change nothing."}
        onChange={(event) => setRole(event.target.value as Role)}
      >
        <option value="viewer">Viewer</option>
        <option value="admin">Admin</option>
      </SelectField>
    </Modal>
  );
}

function PendingInvites({ onIssued }: { onIssued: (link: IssuedLink) => void }) {
  const client = useQueryClient();
  const { data: invites, error, refetch } = useInvites(true);

  const onSettled = () => client.invalidateQueries({ queryKey: queryKeys.invites });
  const renew = useMutation({
    mutationFn: async (invite: Invite) => onIssued(await createInvite(invite.email, invite.role)),
    onError: (err) => toast.error(errorMessage(err)),
    onSettled,
  });
  const revoke = useMutation({
    mutationFn: (invite: Invite) => api(`/team/invites/${invite.id}`, { method: "DELETE" }),
    onSuccess: (_data, invite) => toast.success(`Invite for ${invite.email} revoked`),
    onError: (err) => toast.error(errorMessage(err)),
    onSettled,
  });

  // Nothing pending is the usual state, and not worth a panel.
  if (!error && !invites?.length) return null;
  return (
    <Panel title="Pending invites" flush>
      {error ? (
        <ErrorState error={error} onRetry={() => refetch()} />
      ) : (
        <TableWrap label="Pending invites">
          <thead>
            <tr>
              <th scope="col">Email</th>
              <th scope="col">Role</th>
              <th scope="col" className="hidden sm:table-cell">Expires</th>
              <th scope="col" className="w-0"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {invites?.map((invite) => (
              <tr key={invite.id} data-testid={`invite-${invite.email}`}>
                <td className="break-all">{invite.email}</td>
                <td>
                  <Badge icon={false}>{invite.role === "admin" ? "Admin" : "Viewer"}</Badge>
                </td>
                <td className="hidden whitespace-nowrap text-fg-2 sm:table-cell">
                  {formatRelative(invite.expiresAt)}
                </td>
                <td>
                  <div className="flex justify-end gap-0.5">
                    <IconButton
                      label={`Replace the link for ${invite.email}`}
                      disabled={renew.isPending}
                      onClick={() => renew.mutate(invite)}
                    >
                      <Link2 aria-hidden className="size-3.5" />
                    </IconButton>
                    <IconButton
                      label={`Revoke the invite for ${invite.email}`}
                      disabled={revoke.isPending}
                      onClick={() => revoke.mutate(invite)}
                    >
                      <Trash2 aria-hidden className="size-3.5" />
                    </IconButton>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </TableWrap>
      )}
    </Panel>
  );
}

export function TeamView() {
  const client = useQueryClient();
  const { data: me } = useMe();
  const canEdit = me?.role === "admin";
  const { data: members, error, isPending, refetch } = useTeam();
  const [inviting, setInviting] = useState(false);
  const [resetting, setResetting] = useState<TeamMember>();
  const [issued, setIssued] = useState<IssuedLink>();
  const [removing, setRemoving] = useState<TeamMember>();

  const adminCount = members?.filter((member) => member.role === "admin").length ?? 0;

  const setRole = useMutation({
    mutationFn: ({ member, role }: { member: TeamMember; role: Role }) =>
      api(`/team/${member.id}`, { method: "PATCH", body: { role } }),
    onMutate: async ({ member, role }) => {
      await client.cancelQueries({ queryKey: queryKeys.team });
      const previous = client.getQueryData<TeamMember[]>(queryKeys.team);
      client.setQueryData<TeamMember[]>(queryKeys.team, (rows) =>
        rows?.map((row) => (row.id === member.id ? { ...row, role } : row)),
      );
      return { previous };
    },
    onError: (err, _vars, context) => {
      client.setQueryData(queryKeys.team, context?.previous);
      if (!(err instanceof ApiError && err.status === 401)) toast.error(errorMessage(err));
    },
    onSuccess: (_data, { member, role }) => toast.success(`${member.email} is now ${role === "admin" ? "an admin" : "a viewer"}`),
    onSettled: (_data, _err, { member }) => {
      client.invalidateQueries({ queryKey: queryKeys.team });
      // Demoting yourself takes effect now, so the rest of the UI has to follow.
      if (member.id === me?.id) client.invalidateQueries({ queryKey: queryKeys.me });
    },
  });

  const remove = useMutation({
    mutationFn: (member: TeamMember) => api(`/team/${member.id}`, { method: "DELETE" }),
    onMutate: async (member) => {
      await client.cancelQueries({ queryKey: queryKeys.team });
      const previous = client.getQueryData<TeamMember[]>(queryKeys.team);
      client.setQueryData<TeamMember[]>(queryKeys.team, (rows) =>
        rows?.filter((row) => row.id !== member.id),
      );
      return { previous };
    },
    onError: (err, _member, context) => {
      client.setQueryData(queryKeys.team, context?.previous);
      toast.error(errorMessage(err));
    },
    onSuccess: (_data, member) => toast.success(`${member.email} removed`),
    onSettled: () => client.invalidateQueries({ queryKey: queryKeys.team }),
  });

  const createResetLink = useMutation({
    mutationFn: async (member: TeamMember) => {
      const { token } = await api<{ token: string }>(`/team/${member.id}/reset-link`, { method: "POST" });
      setIssued({ kind: "password_reset", email: member.email, url: linkUrl(token) });
    },
    onError: (err) => toast.error(errorMessage(err)),
    onSettled: () => setResetting(undefined),
  });

  return (
    <>
      <PageHeader
        title="Team"
        description="Admins can change anything in this workspace. Viewers can see everything but change nothing."
        actions={
          canEdit ? (
            <Button variant="primary" onClick={() => setInviting(true)}>
              <Plus aria-hidden className="size-3.5" />
              Invite member
            </Button>
          ) : me ? (
            <ReadOnlyNote />
          ) : undefined
        }
      />
      <div className="flex flex-col gap-3">
        <Panel flush>
          {isPending ? (
            <TableSkeleton rows={2} />
          ) : error ? (
            <ErrorState error={error} onRetry={() => refetch()} />
          ) : members.length === 0 ? (
            <EmptyState icon={Users} title="No members">
              This workspace has no members.
            </EmptyState>
          ) : (
            <TableWrap label="Team members">
              <thead>
                <tr>
                  <th scope="col">Member</th>
                  <th scope="col">Role</th>
                  <th scope="col" className="hidden sm:table-cell">Added</th>
                  {canEdit && <th scope="col" className="w-0"><span className="sr-only">Actions</span></th>}
                </tr>
              </thead>
              <tbody>
                {members.map((member) => {
                  const isSelf = member.id === me?.id;
                  // The gateway refuses to leave a workspace without an admin.
                  const lastAdmin = member.role === "admin" && adminCount === 1;
                  return (
                    <tr key={member.id} data-testid={`member-${member.email}`}>
                      <td className="break-all">
                        {member.email}
                        {isSelf && (
                          <span className="ml-2 inline-block align-middle">
                            <Badge icon={false}>You</Badge>
                          </span>
                        )}
                      </td>
                      <td>
                        {canEdit ? (
                          <InlineSelect
                            label={`Role for ${member.email}`}
                            value={member.role}
                            disabled={lastAdmin}
                            title={lastAdmin ? "A workspace must keep at least one admin" : undefined}
                            onChange={(event) =>
                              setRole.mutate({ member, role: event.target.value as Role })
                            }
                          >
                            <option value="admin">Admin</option>
                            <option value="viewer">Viewer</option>
                          </InlineSelect>
                        ) : (
                          <Badge icon={false}>{member.role === "admin" ? "Admin" : "Viewer"}</Badge>
                        )}
                      </td>
                      <td className="hidden whitespace-nowrap text-fg-2 sm:table-cell">
                        {formatDate(member.createdAt)}
                      </td>
                      {canEdit && (
                        <td>
                          <div className="flex justify-end gap-0.5">
                            {/* Removing yourself would end your own session mid-task, and your
                                own password is changed on the account page. */}
                            {!isSelf && (
                              <>
                                <IconButton
                                  label={`Reset the password for ${member.email}`}
                                  onClick={() => setResetting(member)}
                                >
                                  <KeyRound aria-hidden className="size-3.5" />
                                </IconButton>
                                <IconButton
                                  label={lastAdmin ? "A workspace must keep at least one admin" : `Remove ${member.email}`}
                                  disabled={lastAdmin}
                                  onClick={() => setRemoving(member)}
                                >
                                  <Trash2 aria-hidden className="size-3.5" />
                                </IconButton>
                              </>
                            )}
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </TableWrap>
          )}
        </Panel>
        {canEdit && <PendingInvites onIssued={setIssued} />}
      </div>

      {inviting && (
        <InviteDialog
          onClose={() => setInviting(false)}
          onIssued={(link) => {
            setInviting(false);
            setIssued(link);
            client.invalidateQueries({ queryKey: queryKeys.invites });
          }}
        />
      )}
      <SecretDialog
        secret={issued?.url ?? null}
        title={issued?.kind === "invite" ? "Invite link" : "Password reset link"}
        description={
          issued?.kind === "invite"
            ? `Send this to ${issued.email} yourself. It works once, within 7 days.`
            : `Send this to ${issued?.email} yourself. It works once, within 24 hours.`
        }
        onClose={() => setIssued(undefined)}
      />
      <ConfirmDialog
        open={Boolean(resetting)}
        title={`Reset the password for ${resetting?.email}?`}
        body="You get a link to send them, and an earlier one stops working. Their password and sessions stay as they are until they use it."
        confirmLabel="Create reset link"
        pending={createResetLink.isPending}
        onClose={() => setResetting(undefined)}
        onConfirm={() => {
          if (resetting) createResetLink.mutate(resetting);
        }}
      />
      <ConfirmDialog
        open={Boolean(removing)}
        danger
        title={`Remove ${removing?.email}?`}
        body="They lose access on their next request. This deletes their account."
        confirmLabel="Remove member"
        onClose={() => setRemoving(undefined)}
        onConfirm={() => {
          if (removing) remove.mutate(removing);
          setRemoving(undefined);
        }}
      />
    </>
  );
}
