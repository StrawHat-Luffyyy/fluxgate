import type { Metadata } from "next";
import { RoutesView } from "./routes-view";

export const metadata: Metadata = { title: "Routes" };

// No Suspense boundary, although the view reads the URL. Every page is rendered per request,
// so it needs none, and with one the shell could load shared data before the view hydrates,
// which React then reports as a mismatch.
export default function RoutesPage() {
  return <RoutesView />;
}
