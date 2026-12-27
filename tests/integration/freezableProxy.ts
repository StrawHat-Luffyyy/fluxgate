import { connect, createServer, type AddressInfo, type Socket } from "node:net";

/**
 * Stands between a client and a real service. Frozen, it is a service that hangs: it still
 * accepts connections and reads what it is sent, but nothing ever comes back.
 */
export const startFreezableProxy = async (serviceUrl: string) => {
  const service = new URL(serviceUrl);
  let frozen = false;
  let accepted = 0;
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    accepted += 1;
    sockets.add(client);
    client.on("error", () => {});
    client.on("close", () => sockets.delete(client));
    if (frozen) {
      client.resume();
      return;
    }
    const upstream = connect(Number(service.port), service.hostname);
    let dead = false; // What was lost while frozen is not made up for afterwards.
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
    client.on("data", (chunk) => {
      dead ||= frozen;
      if (!dead) upstream.write(chunk);
    });
    upstream.on("data", (chunk) => {
      dead ||= frozen;
      if (!dead) client.write(chunk);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = new URL(service);
  url.hostname = "127.0.0.1";
  url.port = String((server.address() as AddressInfo).port);
  return {
    url: url.toString(),
    freeze: () => (frozen = true),
    thaw: () => (frozen = false),
    accepted: () => accepted,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
};
