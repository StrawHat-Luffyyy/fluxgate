// A stand-in upstream and webhook receiver for rehearsals. It answers with the headers it
// received, and logs each webhook. Paths: /status/<code>, /slow/<ms> up to a minute, anything
// else is 200.
import { createServer } from "node:http";

const MAX_DELAY_MS = 60_000;

createServer((req, res) => {
  const [, kind, value] = req.url.split("/");
  const delay = Number(value);
  let bytes = 0;
  req.on("data", (chunk) => (bytes += chunk.length));
  req.on("end", () => {
    const event = req.headers["x-fluxgate-event"];
    if (event) console.log(`webhook ${event} signed=${Boolean(req.headers["x-fluxgate-signature"])}`);
    setTimeout(
      () => {
        res.statusCode = kind === "status" ? Number(value) : 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ url: req.url, receivedBytes: bytes, headers: req.headers }));
      },
      kind === "slow" && delay <= MAX_DELAY_MS ? delay : 0,
    );
  });
}).listen(4000, () => console.log("Rehearsal upstream listening"));

process.on("SIGTERM", () => process.exit(0));
