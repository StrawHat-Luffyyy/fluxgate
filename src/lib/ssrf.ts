import { BlockList, isIP } from "node:net";
import { lookup as dnsLookup, promises as dns, type LookupAddress } from "node:dns";
import { Agent, fetch as undiciFetch, request as undiciRequest, type Dispatcher, type RequestInit } from "undici";
import { env } from "../config/env.js";
import { AppError } from "./AppError.js";

const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // includes the cloud metadata endpoint 169.254.169.254
  ["168.63.129.16", 32], // Azure platform DNS and metadata
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["::", 96], // Deprecated IPv4-compatible addresses
  // Transition mechanisms can embed a private IPv4 address.
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["2001::", 32],
  ["2002::", 16],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const) {
  blocked.addSubnet(network, prefix, "ipv6");
}

export const isPrivateAddress = (address: string): boolean => {
  const family = isIP(address);
  if (family === 0) return true; // Not an IP: refuse rather than guess.
  return blocked.check(address, family === 4 ? "ipv4" : "ipv6");
};

const invalid = (message: string) => AppError.badRequest(message, "UNSAFE_TARGET_URL");

const parseTarget = (rawUrl: string): URL => {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw invalid("URL is not valid");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw invalid("URL must use http or https");
  }
  if (url.username || url.password) {
    throw invalid("URL must not contain credentials");
  }
  return url;
};

const hostOf = (url: URL) => url.hostname.replace(/^\[|\]$/g, "");

/**
 * Config-time check used when a tenant saves a URL, so that mistakes fail with a
 * clear error. It cannot stop DNS rebinding on its own: see `guardedFetch`.
 */
export const assertPublicUrl = async (rawUrl: string): Promise<URL> => {
  const url = parseTarget(rawUrl);
  if (env.ALLOW_PRIVATE_TARGETS) return url;

  const host = hostOf(url);
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw invalid("URL resolves to a private address");
    return url;
  }
  let addresses: { address: string }[];
  try {
    addresses = await dns.lookup(host, { all: true });
  } catch {
    throw invalid("URL host could not be resolved");
  }
  if (addresses.some(({ address }) => isPrivateAddress(address))) {
    throw invalid("URL resolves to a private address");
  }
  return url;
};

export class BlockedTargetError extends Error {
  constructor(host: string) {
    super(`Blocked connection to private address for host ${host}`);
    this.name = "BlockedTargetError";
  }
}

/**
 * Resolves at connection time and refuses private addresses. Checking inside the
 * socket's own lookup closes the DNS-rebinding window between check and connect.
 */
export const guardedLookup = (
  hostname: string,
  options: { all?: boolean },
  callback: (
    err: NodeJS.ErrnoException | null,
    address: string | LookupAddress[],
    family?: number,
  ) => void,
) => {
  dnsLookup(hostname, { all: true }, (err, addresses) => {
    if (err) return callback(err, "");
    if (addresses.some(({ address }) => isPrivateAddress(address))) {
      return callback(new BlockedTargetError(hostname), "");
    }
    if (options.all) return callback(null, addresses);
    const [first] = addresses;
    return callback(null, first.address, first.family);
  });
};

const dispatcher = new Agent({
  headersTimeout: env.UPSTREAM_TIMEOUT_MS,
  bodyTimeout: env.UPSTREAM_TIMEOUT_MS,
  keepAliveTimeout: 10_000,
  connections: 256,
  connect: env.ALLOW_PRIVATE_TARGETS ? {} : { lookup: guardedLookup as never },
});

/** Socket lookup is skipped for literal IPs, so they are checked here. */
const isBlockedLiteral = (url: URL) => {
  const host = hostOf(url);
  return !env.ALLOW_PRIVATE_TARGETS && isIP(host) !== 0 && isPrivateAddress(host);
};

/**
 * All outbound requests to tenant-supplied URLs go through here or `guardedRequest`.
 * Redirects are never followed: a public URL could otherwise redirect to a private one.
 */
export const guardedFetch = (rawUrl: string, init: RequestInit = {}) => {
  const url = parseTarget(rawUrl);
  if (isBlockedLiteral(url)) return Promise.reject(new BlockedTargetError(hostOf(url)));
  return undiciFetch(url, { redirect: "manual", ...init, dispatcher });
};

// Ports of protocols that could take an HTTP request for commands of their own, such as
// SMTP. fetch() refuses them by itself: https://fetch.spec.whatwg.org/#port-blocking
const BAD_PORTS = new Set(
  [
    1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104,
    109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526,
    530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045,
    4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
  ].map(String),
);

/**
 * For the proxy. Same checks as `guardedFetch`, and redirects are not followed either, but
 * the body comes as the upstream sent it, still compressed, and without the cost of fetch.
 */
export const guardedRequest = async (
  rawUrl: string,
  options: Pick<Dispatcher.RequestOptions, "method" | "headers" | "body" | "signal">,
) => {
  const url = parseTarget(rawUrl);
  if (isBlockedLiteral(url) || BAD_PORTS.has(url.port)) throw new BlockedTargetError(url.host);
  return undiciRequest(url, { ...options, dispatcher });
};

export const closeOutboundConnections = () => dispatcher.close();
