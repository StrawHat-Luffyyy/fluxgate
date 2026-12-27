"use client";

import { formatMinute, formatRelative, isOlderThan } from "@/lib/format";

/**
 * The gateway writes this once a minute, and the page asks twice a minute, so a key in constant
 * use is always a little behind. "30 seconds ago" would claim to know better.
 */
const ago = (at: string) => (isOlderThan(at, 120_000) ? formatRelative(at) : "under 2 minutes ago");

/**
 * Relative, and the time itself on hover or focus, in the same place so that nothing moves.
 * `prefix` is for where no column header says what the time is about.
 */
export function LastUsed({ at, prefix }: { at: string | null; prefix?: string }) {
  if (!at) return <span className="text-fg-3">No use recorded</span>;
  const layer = "col-start-1 row-start-1";
  return (
    <span
      tabIndex={0}
      // The target for a finger is taller than the line, and overlaps the text around it.
      className="group inline-grid items-center rounded-sm whitespace-nowrap touch:-my-3 touch:min-h-11"
    >
      <span className={`${layer} group-hover:invisible group-focus:invisible`}>
        {prefix} {ago(at)}
      </span>
      <time dateTime={at} className={`${layer} invisible group-hover:visible group-focus:visible`}>
        {prefix} {formatMinute(at)}
      </time>
    </span>
  );
}

/** For a dialog, where it decides whether stopping the key is safe. */
export function LastUsedNote({ at }: { at: string | null }) {
  return (
    <p className="rounded-md bg-sunken px-3 py-2 text-sm text-fg" data-testid="last-used-note">
      {at ? (
        <>
          <span className="font-medium">Last used {ago(at)}</span>, on {formatMinute(at)}. This can
          be a minute behind.
        </>
      ) : (
        <>
          <span className="font-medium">No use recorded.</span> A request in the last minute may be
          missing, and so is any from before FluxGate recorded this.
        </>
      )}
    </p>
  );
}
