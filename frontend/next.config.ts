import path from "node:path";
import type { NextConfig } from "next";

// The Content-Security-Policy needs a new nonce per response, so proxy.ts sets that one.
const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "same-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  // Browsers ignore this over plain HTTP, so it does nothing in local use.
  { key: "Strict-Transport-Security", value: "max-age=31536000" },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  headers: async () => [{ source: "/:path*", headers: securityHeaders }],
  // Self-contained server for the Docker image only, since `next start` does not
  // support it. Tracing starts at the repository
  // root because pnpm keeps the real packages in the root node_modules.
  output: process.env.NEXT_OUTPUT_STANDALONE === "true" ? "standalone" : undefined,
  outputFileTracingRoot: path.join(__dirname, ".."),
};

export default nextConfig;
