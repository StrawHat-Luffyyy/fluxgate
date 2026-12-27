import type { ReactNode } from "react";

export const REPOSITORY = "https://github.com/StrawHat-Luffyyy/fluxgate";

/** Where a claim can be checked. A browser test fails if the file does not exist. */
export function SourceLink({ path, children }: { path: string; children: ReactNode }) {
  return (
    <a
      href={`${REPOSITORY}/blob/main/${path}`}
      className="inline-flex min-h-6 items-center text-accent underline decoration-1 touch:min-h-11"
    >
      {children}
    </a>
  );
}
