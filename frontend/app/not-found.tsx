import { ButtonLink } from "@/components/ui/button";

export default function NotFound() {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-3 p-6 text-center">
      <h1 className="text-xl font-semibold tracking-tight">Page not found</h1>
      <p className="text-fg-2">There is nothing at this address.</p>
      <div className="mt-2 flex flex-wrap justify-center gap-2">
        <ButtonLink href="/overview">Open the dashboard</ButtonLink>
        <ButtonLink href="/">Go to the home page</ButtonLink>
      </div>
    </main>
  );
}
