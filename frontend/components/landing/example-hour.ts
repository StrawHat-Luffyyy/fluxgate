import type { FlowMarker, FlowPoint } from "@/components/flow";

const at = (time: string) => `2026-01-01T${time}:00Z`;

/** Made up, and labelled so wherever it is shown. One hour on one route, every five minutes. */
export const EXAMPLE_HOUR: FlowPoint[] = [
  { time: at("14:00"), passed: 212, limited: 0, failed: 0 },
  { time: at("14:05"), passed: 431, limited: 0, failed: 1 },
  { time: at("14:10"), passed: 446, limited: 0, failed: 0 },
  { time: at("14:15"), passed: 452, limited: 0, failed: 2 },
  { time: at("14:20"), passed: 327, limited: 0, failed: 118 },
  { time: at("14:25"), passed: 246, limited: 0, failed: 197 },
  { time: at("14:30"), passed: 271, limited: 0, failed: 164 },
  { time: at("14:35"), passed: 418, limited: 0, failed: 21 },
  { time: at("14:40"), passed: 457, limited: 0, failed: 0 },
  { time: at("14:45"), passed: 503, limited: 142, failed: 0 },
  { time: at("14:50"), passed: 488, limited: 67, failed: 1 },
  { time: at("14:55"), passed: 449, limited: 0, failed: 0 },
  { time: at("15:00"), passed: 187, limited: 0, failed: 0 },
];

export const EXAMPLE_INCIDENTS: FlowMarker[] = [{ time: at("14:25"), count: 1 }];

/** The time in the data, whatever the visitor's zone: nothing really happened at another one. */
export const exampleTime = (iso: string) => iso.slice(11, 16);
