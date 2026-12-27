import type { Metadata } from "next";
import { IncidentsView } from "./incidents-view";

export const metadata: Metadata = { title: "Anomalies" };

// No Suspense boundary, although the view reads the URL, for the reason in requests/page.tsx.
export default function AnomaliesPage() {
  return <IncidentsView />;
}
