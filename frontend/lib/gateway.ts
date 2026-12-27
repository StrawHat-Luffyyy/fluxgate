import { API_BASE_URL } from "./api";

/** The only place that turns the gateway's address into something to show or copy. */
export const gatewayUrl = (prefix: string) => `${API_BASE_URL}/gateway${prefix}`;

export const curlCommand = (prefix = "/<prefix>", key = "<your API key>") =>
  `curl -H "Authorization: Bearer ${key}" ${gatewayUrl(prefix)}/`;
