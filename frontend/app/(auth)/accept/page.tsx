import type { Metadata } from "next";
import { AcceptForm } from "./accept-form";

export const metadata: Metadata = { title: "Set your password" };

export default function AcceptPage() {
  return <AcceptForm />;
}
