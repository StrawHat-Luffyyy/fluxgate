import type { Metadata } from "next";
import { IncidentView } from "./incident-view";

export const metadata: Metadata = { title: "Incident" };

export default async function IncidentPage({ params }: PageProps<"/anomalies/[id]">) {
  const { id } = await params;
  return <IncidentView id={id} />;
}
