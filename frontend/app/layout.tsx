import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { headers } from "next/headers";
import type { ReactNode } from "react";
import { API_BASE_URL } from "@/lib/api";
import { THEME_INIT_SCRIPT } from "@/lib/theme-script";
import "./globals.css";
import Providers from "./providers";

const geistSans = Geist({ variable: "--font-geist-sans", subsets: ["latin"] });
const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

export const metadata: Metadata = {
  title: { default: "FluxGate", template: "%s · FluxGate" },
  description:
    "Operate a multi-tenant API gateway: routes, keys, rate limits, anomalies and webhooks.",
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Set by proxy.ts. Reading it also makes every page render per request, as a nonce needs.
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    // data-theme is set by the inline script before React hydrates.
    <html
      lang="en"
      // Where the browser finds the gateway: lib/api.ts reads it from here.
      data-api-url={API_BASE_URL}
      className={`${geistSans.variable} ${geistMono.variable}`}
      suppressHydrationWarning
    >
      <head>
        {/* Browsers hide the nonce from scripts, which React would report as a mismatch. */}
        <script
          nonce={nonce}
          suppressHydrationWarning
          dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }}
        />
      </head>
      <body suppressHydrationWarning>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
