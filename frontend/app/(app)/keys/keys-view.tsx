"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Ban, Gauge, KeyRound, Plus, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";
import { Button, IconButton } from "@/components/ui/button";
import {
  Badge,
  EmptyState,
  ErrorState,
  PageHeader,
  Panel,
  ReadOnlyNote,
  StaleBanner,
  TableSkeleton,
} from "@/components/ui/primitives";
import { CurlSnippet } from "@/components/curl-snippet";
import { SecretDialog } from "@/components/ui/secret-dialog";
import { TableWrap } from "@/components/ui/table";
import { api, errorMessage } from "@/lib/api";
import { formatDate, formatDateTime, formatRelative } from "@/lib/format";
import { arrangeKeys, isWorking } from "@/lib/keys";
import { queryKeys, useKeys, useMe, useRoutes } from "@/lib/queries";
import { summarizeRateLimit } from "@/lib/rate-limit";
import type { ApiKey } from "@/lib/types";
import { useCreateDialog } from "@/lib/use-create-dialog";
import { CreateKeyDialog } from "./create-key-dialog";
import { KeyLimitDialog } from "./key-limit-dialog";
import { LastUsed } from "./last-used";
import { RevokeKeyDialog } from "./revoke-key-dialog";
import { RotateKeyDialog } from "./rotate-key-dialog";

const STATE_BADGE = {
  active: <Badge tone="ok">Active</Badge>,
  replaced: <Badge tone="warn">Replaced</Badge>,
  expired: <Badge tone="warn">Expired</Badge>,
  revoked: <Badge>Revoked</Badge>,
};

const Hint = ({ children }: { children: string }) => (
  <span className="font-mono whitespace-nowrap">{children}</span>
);

export function KeysView() {
  const client = useQueryClient();
  const { data: me } = useMe();
  const canEdit = me?.role === "admin";
  // Keys stop working, and are used, while nobody touches this page.
  const { data: keys, error, isPending, refetch, dataUpdatedAt } = useKeys(true, 30_000);
  const { data: routes } = useRoutes();
  const { creating, setCreating } = useCreateDialog(canEdit);
  const [action, setAction] = useState<{ kind: "limit" | "rotate" | "revoke"; id: string }>();
  const [secret, setSecret] = useState<{ value: string; oldKey?: string } | null>(null);

  // Not memoized: the state of a key depends on the time as well as on the data.
  const rows = arrangeKeys(keys ?? []);
  // Looked up again on each render, so that an open dialog shows the latest use of its key.
  const target = rows.find((row) => row.key.id === action?.id);
  const closeAction = () => setAction(undefined);

  const revoke = useMutation({
    mutationFn: (key: ApiKey) => api(`/keys/${key.id}`, { method: "DELETE" }),
    onMutate: async (key) => {
      await client.cancelQueries({ queryKey: queryKeys.keys });
      const previous = client.getQueryData<ApiKey[]>(queryKeys.keys);
      const revokedAt = new Date().toISOString();
      client.setQueryData<ApiKey[]>(queryKeys.keys, (current) =>
        current?.map((row) => (row.id === key.id ? { ...row, revokedAt } : row)),
      );
      return { previous };
    },
    onError: (err, _key, context) => {
      client.setQueryData(queryKeys.keys, context?.previous);
      toast.error(errorMessage(err));
    },
    onSuccess: (_data, key) => toast.success(`Key "${key.name}" revoked`),
    onSettled: () => client.invalidateQueries({ queryKey: queryKeys.keys }),
  });

  return (
    <>
      <PageHeader
        title="API keys"
        description="Authenticate clients calling the gateway. FluxGate stores only a hash of each key."
        actions={
          canEdit ? (
            <Button variant="primary" onClick={() => setCreating(true)}>
              <Plus aria-hidden className="size-3.5" />
              Create key
            </Button>
          ) : me ? (
            <ReadOnlyNote />
          ) : undefined
        }
      />
      {error && keys && (
        <div className="mb-3">
          <StaleBanner error={error} updatedAt={dataUpdatedAt} />
        </div>
      )}
      <Panel flush>
        {isPending ? (
          <TableSkeleton />
        ) : !keys ? (
          <ErrorState error={error} onRetry={() => refetch()} />
        ) : rows.length === 0 ? (
          <EmptyState
            icon={KeyRound}
            title="No API keys yet"
            action={
              canEdit && (
                <Button variant="primary" onClick={() => setCreating(true)}>
                  Create your first key
                </Button>
              )
            }
          >
            The gateway rejects requests without a valid key, so a client needs one before it can
            send traffic.
          </EmptyState>
        ) : (
          <>
            <TableWrap label="API keys">
              <thead>
                <tr>
                  <th scope="col">Key</th>
                  <th scope="col">Status</th>
                  <th scope="col" className="hidden sm:table-cell">Last used</th>
                  <th scope="col" className="hidden xl:table-cell">Key limit</th>
                  <th scope="col" className="hidden xl:table-cell">Created</th>
                  <th scope="col" className="hidden md:table-cell">Expires</th>
                  {canEdit && <th scope="col" className="w-0"><span className="sr-only">Actions</span></th>}
                </tr>
              </thead>
              <tbody>
                {rows.map(({ key, state, replacement, replaces }) => {
                  const act = (kind: "limit" | "rotate" | "revoke") => () => setAction({ kind, id: key.id });
                  return (
                    <tr key={key.id} data-testid={`key-${key.name}`} data-state={state}>
                      <td>
                        <div className={`font-medium break-words ${isWorking(state) ? "" : "text-fg-3"}`}>
                          {key.name}
                        </div>
                        <div className="text-xs text-fg-3"><Hint>{key.hint}</Hint></div>
                        {replacement && (
                          <div className="text-xs text-fg-2">Replaced by <Hint>{replacement.hint}</Hint></div>
                        )}
                        {replaces && (
                          <div className="text-xs text-fg-2">Replaces <Hint>{replaces.hint}</Hint></div>
                        )}
                        {/* These stand in for columns hidden at narrow widths. */}
                        {key.rateLimit && (
                          <div className="text-xs text-fg-2 xl:hidden">
                            Limit: {summarizeRateLimit(key.rateLimit)}
                          </div>
                        )}
                        <div className="text-xs text-fg-2 sm:hidden">
                          <LastUsed at={key.lastUsedAt} prefix="Used" />
                        </div>
                      </td>
                      <td>
                        {STATE_BADGE[state]}
                        {state === "replaced" && key.expiresAt && (
                          <div className="mt-1 text-xs text-fg-2">
                            Works until{" "}
                            <time dateTime={key.expiresAt} className="sm:whitespace-nowrap">
                              {formatDateTime(key.expiresAt)}
                            </time>
                          </div>
                        )}
                      </td>
                      <td className="hidden text-fg-2 sm:table-cell">
                        <LastUsed at={key.lastUsedAt} />
                      </td>
                      <td className="hidden text-fg-2 xl:table-cell">
                        {key.rateLimit ? summarizeRateLimit(key.rateLimit) : "None"}
                      </td>
                      <td className="hidden whitespace-nowrap text-fg-2 xl:table-cell">
                        {formatRelative(key.createdAt)}
                      </td>
                      <td className="hidden whitespace-nowrap text-fg-2 md:table-cell">
                        {key.expiresAt ? formatDate(key.expiresAt) : "Never"}
                      </td>
                      {canEdit && (
                        <td>
                          {!key.revokedAt && (
                            <div className="flex flex-col justify-end gap-0.5 sm:flex-row">
                              {isWorking(state) && (
                                <IconButton label={`Limit ${key.name}`} onClick={act("limit")}>
                                  <Gauge aria-hidden className="size-3.5" />
                                </IconButton>
                              )}
                              {/* The gateway replaces a key only once. And a new key inherits the
                                  expiry, so rotating an expired one would issue a dead one. */}
                              {state === "active" && (
                                <IconButton label={`Rotate ${key.name}`} onClick={act("rotate")}>
                                  <RefreshCw aria-hidden className="size-3.5" />
                                </IconButton>
                              )}
                              <IconButton label={`Revoke ${key.name}`} onClick={act("revoke")}>
                                <Ban aria-hidden className="size-3.5" />
                              </IconButton>
                            </div>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </TableWrap>
            <div className="border-t border-line px-4 py-3 text-xs text-fg-3">
              <p className="max-w-[90ch]">
                Last used is saved about once a minute, and counts every request sent with the key,
                limited ones too. Requests from before FluxGate recorded this are not counted. A key
                limit applies on top of the{" "}
                <Link href="/rate-limit" className="underline">
                  workspace&apos;s rate limit
                </Link>
                .
              </p>
            </div>
          </>
        )}
      </Panel>

      {creating && (
        <CreateKeyDialog
          onClose={() => setCreating(false)}
          onCreated={(value) => {
            setCreating(false);
            setSecret({ value });
          }}
        />
      )}
      {target && action?.kind === "limit" && <KeyLimitDialog apiKey={target.key} onClose={closeAction} />}
      {target && action?.kind === "rotate" && (
        <RotateKeyDialog
          apiKey={target.key}
          onClose={closeAction}
          onRotated={(value, oldKey) => {
            closeAction();
            setSecret({ value, oldKey });
          }}
        />
      )}
      {target && action?.kind === "revoke" && (
        <RevokeKeyDialog
          row={target}
          onClose={closeAction}
          onConfirm={() => {
            revoke.mutate(target.key);
            closeAction();
          }}
        />
      )}
      <SecretDialog
        secret={secret?.value ?? null}
        title="Your new API key"
        description="Send it as: Authorization: Bearer <key>"
        onClose={() => setSecret(null)}
      >
        {secret?.oldKey && <p className="text-sm text-fg-2">{secret.oldKey}</p>}
        {secret && routes?.[0] && (
          <section aria-label="Try it" className="border-t border-line pt-4">
            <h3 className="text-sm font-semibold">Try it now</h3>
            <p className="mt-0.5 mb-2 text-sm text-fg-2">
              This command has the key in it and calls your {routes[0].pathPrefix} route.
            </p>
            <CurlSnippet prefix={routes[0].pathPrefix} apiKey={secret.value} />
          </section>
        )}
      </SecretDialog>
    </>
  );
}
