import type { StaticImageData } from "next/image";
import overviewDesktopDark from "./screenshots/overview-desktop-dark.webp";
import overviewDesktopLight from "./screenshots/overview-desktop-light.webp";
import overviewPhoneDark from "./screenshots/overview-phone-dark.webp";
import overviewPhoneLight from "./screenshots/overview-phone-light.webp";
import requestDesktopDark from "./screenshots/request-desktop-dark.webp";
import requestDesktopLight from "./screenshots/request-desktop-light.webp";
import requestPhoneDark from "./screenshots/request-phone-dark.webp";
import requestPhoneLight from "./screenshots/request-phone-light.webp";

/** The dashboard itself, captured by e2e/capture-screenshots.mjs. */
const SHOTS = {
  overview: {
    light: { desktop: overviewDesktopLight, phone: overviewPhoneLight },
    dark: { desktop: overviewDesktopDark, phone: overviewPhoneDark },
  },
  request: {
    light: { desktop: requestDesktopLight, phone: requestPhoneLight },
    dark: { desktop: requestDesktopDark, phone: requestPhoneDark },
  },
};

function Themed({
  shot,
  alt,
  className,
  priority,
}: {
  shot: { desktop: StaticImageData; phone: StaticImageData };
  alt: string;
  className: string;
  priority: boolean;
}) {
  return (
    <picture className={className}>
      <source
        media="(min-width: 40rem)"
        srcSet={shot.desktop.src}
        width={shot.desktop.width}
        height={shot.desktop.height}
      />
      <img
        src={shot.phone.src}
        width={shot.phone.width}
        height={shot.phone.height}
        alt={alt}
        // The theme is chosen in the browser, so both are in the page. A lazy image that is
        // not displayed is never fetched, and one on screen is fetched with the layout.
        loading="lazy"
        fetchPriority={priority ? "high" : undefined}
        className="h-auto w-full max-w-96 rounded-lg border border-line-strong sm:max-w-none"
      />
    </picture>
  );
}

export function Screenshot({
  name,
  alt,
  priority = false,
}: {
  name: keyof typeof SHOTS;
  alt: string;
  /** For the one that is on screen first. */
  priority?: boolean;
}) {
  return (
    <>
      <Themed shot={SHOTS[name].light} alt={alt} className="dark:hidden" priority={priority} />
      <Themed shot={SHOTS[name].dark} alt={alt} className="hidden dark:block" priority={priority} />
    </>
  );
}
