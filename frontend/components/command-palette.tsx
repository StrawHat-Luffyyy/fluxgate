"use client";

import {
  FileSearch,
  KeyRound,
  LogOut,
  Monitor,
  Moon,
  Plus,
  Route,
  Search,
  Sun,
  type LucideIcon,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { Fragment, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { navFor } from "@/lib/nav";
import { useKeys, useMe, useRoutes } from "@/lib/queries";
import { isUuid, requestsHref } from "@/lib/request-filters";
import { useSignOut } from "@/lib/session";
import { setTheme } from "@/lib/theme";

interface Command {
  id: string;
  group: string;
  label: string;
  /** Shown beside the label, and searched too. */
  hint?: string;
  icon: LucideIcon;
  run: () => void;
}

const matches = (command: Command, words: string[]) => {
  const text = `${command.label} ${command.hint ?? ""}`.toLowerCase();
  return words.every((word) => text.includes(word));
};

/** Rendered only while open, so it always starts empty and loads nothing until asked for. */
export function CommandPalette({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const { data: me } = useMe();
  const { data: routes } = useRoutes();
  const { data: keys } = useKeys();
  const { mutate: signOut } = useSignOut();
  const [text, setText] = useState("");
  const [active, setActive] = useState(0);
  const ref = useRef<HTMLDialogElement>(null);
  const listId = useId();
  const isAdmin = me?.role === "admin";

  useEffect(() => {
    const dialog = ref.current;
    const opener = document.activeElement;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  const query = text.trim().toLowerCase();
  const results = useMemo(() => {
    const go = (href: string) => () => router.push(href);
    const commands: Command[] = [
      ...navFor(isAdmin)
        .flatMap((group) => group.items)
        .map(({ href, label, icon }) => ({ id: href, group: "Pages", label, icon, run: go(href) })),
      ...(isAdmin
        ? [
            { id: "new-route", group: "Actions", label: "Create a route", icon: Plus, run: go("/routes?new=1") },
            { id: "new-key", group: "Actions", label: "Create an API key", icon: Plus, run: go("/keys?new=1") },
          ]
        : []),
      {
        id: "failed",
        group: "Actions",
        label: "Show failed requests",
        icon: FileSearch,
        run: go(requestsHref({ status: "5xx" })),
      },
      ...(routes ?? []).map((route) => ({
        id: `route-${route.id}`,
        group: "Requests by route",
        label: route.pathPrefix,
        icon: Route,
        run: go(requestsHref({ route: route.pathPrefix })),
      })),
      ...(keys ?? []).map((key) => ({
        id: `key-${key.id}`,
        group: "Requests by API key",
        label: key.name,
        hint: key.hint,
        icon: KeyRound,
        run: go(requestsHref({ key: key.id })),
      })),
      { id: "light", group: "Preferences", label: "Use the light theme", icon: Sun, run: () => setTheme("light") },
      { id: "dark", group: "Preferences", label: "Use the dark theme", icon: Moon, run: () => setTheme("dark") },
      { id: "system", group: "Preferences", label: "Use the system theme", icon: Monitor, run: () => setTheme("system") },
      { id: "sign-out", group: "Preferences", label: "Sign out", icon: LogOut, run: () => signOut() },
    ];
    if (isUuid(query)) {
      return [
        { id: "request", group: "Request", label: "Open request", hint: query, icon: FileSearch, run: go(requestsHref({}, query)) },
      ];
    }
    const words = query.split(/\s+/).filter(Boolean);
    // Routes and keys have no limit, so they only appear once there is something to match.
    return commands
      .filter((command) => (words.length > 0 ? matches(command, words) : !command.group.startsWith("Requests by")))
      .slice(0, 50);
  }, [isAdmin, keys, query, router, routes, signOut]);

  const current = Math.min(active, results.length - 1);
  const optionId = (index: number) => `${listId}-${index}`;
  const select = (index: number) => {
    setActive(index);
    document.getElementById(optionId(index))?.scrollIntoView({ block: "nearest" });
  };
  const run = (command: Command | undefined) => {
    if (!command) return;
    onClose();
    command.run();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing || results.length === 0) return;
    if (event.key === "ArrowDown") select((current + 1) % results.length);
    else if (event.key === "ArrowUp") select((current - 1 + results.length) % results.length);
    else if (event.key === "Enter") run(results[current]);
    else return;
    event.preventDefault();
  };

  return (
    <dialog
      ref={ref}
      aria-label="Command palette"
      className="fg-modal mx-auto mt-[max(1rem,12dvh)] mb-auto w-[min(34rem,calc(100vw-2rem))] overflow-hidden rounded-xl border border-line-strong bg-surface p-0 shadow-pop"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onMouseDown={(event) => {
        if (event.target === ref.current) onClose();
      }}
    >
      <div className="flex items-center gap-2 border-b border-line px-4">
        <Search aria-hidden className="size-4 shrink-0 text-fg-3" />
        <input
          type="text"
          role="combobox"
          aria-label="Find a page, action, route or key, or paste a request ID"
          aria-expanded={results.length > 0}
          aria-controls={listId}
          aria-activedescendant={results.length > 0 ? optionId(current) : undefined}
          aria-autocomplete="list"
          autoComplete="off"
          spellCheck={false}
          placeholder="Page, action, route, key or request ID"
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
          className="h-12 min-w-0 flex-1 bg-transparent text-base outline-none! placeholder:text-fg-3"
        />
      </div>
      {results.length === 0 ? (
        <p role="status" className="px-4 py-8 text-center text-sm text-fg-2">
          Nothing matches “{text.trim()}”.
        </p>
      ) : (
        <ul id={listId} role="listbox" aria-label="Results" className="max-h-[min(24rem,60dvh)] overflow-y-auto p-1.5">
          {results.map((command, index) => {
            const { icon: Icon } = command;
            const startsGroup = command.group !== results[index - 1]?.group;
            return (
              <Fragment key={command.id}>
                {/* Hidden from the listbox, which may only hold options: each option names its group. */}
                {startsGroup && (
                  <li aria-hidden className="px-2.5 pt-2.5 pb-1 text-xs font-medium text-fg-3">
                    {command.group}
                  </li>
                )}
                <li
                  id={optionId(index)}
                  role="option"
                  aria-selected={index === current}
                  aria-label={`${command.label}${command.hint ? ` ${command.hint}` : ""}, ${command.group}`}
                  onMouseMove={() => index !== current && setActive(index)}
                  onClick={() => run(command)}
                  className={`flex h-9 scroll-mt-9 cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-sm touch:h-11 ${
                    index === current ? "bg-neutral-soft text-fg" : "text-fg-2"
                  }`}
                >
                  <Icon aria-hidden className="size-4 shrink-0" />
                  <span className="truncate">{command.label}</span>
                  {command.hint && (
                    <span className="ml-auto truncate font-mono text-xs text-fg-3">{command.hint}</span>
                  )}
                </li>
              </Fragment>
            );
          })}
        </ul>
      )}
    </dialog>
  );
}
