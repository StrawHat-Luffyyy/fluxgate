import { createHmac, timingSafeEqual } from "node:crypto";

const DEFAULT_TOLERANCE_SECONDS = 300;

const computeDigest = (secret: string, timestamp: number, body: string) =>
  createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");

/**
 * Builds `t=<unix>,v1=<hex>`, with one v1 per secret while a secret is being rotated. The
 * timestamp is inside the signed material, so a captured request cannot be replayed
 * outside the tolerance window.
 */
export const signPayload = (
  secrets: string | string[],
  body: string,
  timestamp = Math.floor(Date.now() / 1000),
) =>
  [
    `t=${timestamp}`,
    ...[secrets].flat().map((secret) => `v1=${computeDigest(secret, timestamp, body)}`),
  ].join(",");

export const verifySignature = (
  header: string | undefined,
  secret: string,
  body: string,
  toleranceSeconds = DEFAULT_TOLERANCE_SECONDS,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean => {
  if (!header) return false;

  const parts = header.split(",").map((part) => {
    const index = part.indexOf("=");
    return { name: part.slice(0, index).trim(), value: part.slice(index + 1).trim() };
  });
  const timestamp = Number(parts.find((part) => part.name === "t")?.value);
  const provided = parts.filter((part) => part.name === "v1");

  if (!Number.isInteger(timestamp) || provided.length === 0) return false;
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) return false;

  const expected = Buffer.from(computeDigest(secret, timestamp, body), "hex");
  return provided.some(({ value }) => {
    const received = Buffer.from(value, "hex");
    return received.length === expected.length && timingSafeEqual(received, expected);
  });
};
