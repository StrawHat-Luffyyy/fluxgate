"use client";

import { useSyncExternalStore } from "react";
import { Flow } from "@/components/flow";
import { EXAMPLE_HOUR, EXAMPLE_INCIDENTS, exampleTime } from "./example-hour";

const never = () => () => {};

/**
 * Drawn in the browser only. The flow needs a width to draw to, and writes its figures in the
 * visitor's own number format, which would not match what the server wrote. The space is kept
 * for the tallest its readout gets, so nothing below moves.
 */
export function ExampleFlow() {
  const inBrowser = useSyncExternalStore(never, () => true, () => false);
  return (
    <div className="min-h-68 max-lg:min-h-75 touch:min-h-97 noscript:hidden" data-testid="example-flow">
      {inBrowser && (
        <Flow
          label="Example: one made-up hour of requests. The figures are in the table below."
          period="Example hour"
          points={EXAMPLE_HOUR}
          markers={EXAMPLE_INCIDENTS}
          markerName="Incidents"
          height={240}
          formatTime={exampleTime}
        />
      )}
    </div>
  );
}
