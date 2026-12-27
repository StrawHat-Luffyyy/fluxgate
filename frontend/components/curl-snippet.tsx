import { CopyButton } from "@/components/ui/secret-dialog";
import { curlCommand } from "@/lib/gateway";

export function CurlSnippet({ prefix, apiKey }: { prefix?: string; apiKey?: string }) {
  const command = curlCommand(prefix, apiKey);
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <code
          data-testid="curl-command"
          className="min-w-0 flex-1 basis-60 rounded-md border border-line bg-sunken px-3 py-2 font-mono text-xs break-all"
        >
          {command}
        </code>
        <CopyButton value={command} label="Copy command" />
      </div>
      <p className="mt-1.5 text-xs text-fg-3">
        In Windows PowerShell, write <code className="font-mono">curl.exe</code> instead of{" "}
        <code className="font-mono">curl</code>.
      </p>
    </div>
  );
}
