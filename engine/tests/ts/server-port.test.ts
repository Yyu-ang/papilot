import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { expect, it } from "vitest";
import { Fixture } from "./helpers.ts";
import { listenWithFallback } from "../../src/server.ts";
import { connect, serverHome, stop } from "../../src/client.ts";
import { realPath, writeJson } from "../../src/core/files.ts";

// A fake listener failing with the given error codes in order, then
// succeeding. Windows refuses ports in a reserved range with EACCES, which
// cannot be reproduced on other platforms, so that path is injected here.
function listener(failures: string[]) {
  const ports: number[] = [];
  return {
    ports,
    async listen({ port }: { host: string; port: number }) {
      ports.push(port);
      const code = failures[ports.length - 1];
      if (code)
        throw Object.assign(new Error(`listen ${code}: 127.0.0.1:${port}`), { code });
    },
  };
}

it.each(["EADDRINUSE", "EACCES"])(
  "a recorded port refused with %s falls back once to a random port",
  async (code) => {
    const server = listener([code]);
    await listenWithFallback(server, 59996);
    expect(server.ports).toEqual([59996, 0]);
  },
);

it("a random port failing too reports both causes and stops", async () => {
  const server = listener(["EACCES", "EADDRINUSE"]);
  await expect(listenWithFallback(server, 59996)).rejects.toThrow(
    /59996.*EACCES.*random port.*EADDRINUSE/s,
  );
  expect(server.ports).toEqual([59996, 0]);
});

it("no fallback for a random port or an unrelated listen error", async () => {
  const random = listener(["EACCES"]);
  await expect(listenWithFallback(random, 0)).rejects.toMatchObject({ code: "EACCES" });
  expect(random.ports).toEqual([0]);
  const other = listener(["EADDRNOTAVAIL"]);
  await expect(listenWithFallback(other, 59996)).rejects.toMatchObject({
    code: "EADDRNOTAVAIL",
  });
  expect(other.ports).toEqual([59996]);
});

// The recorded port now belongs to another program. Starting must move to a
// free port and record it, so the next start offers the new port rather
// than failing on the old one again.
it("connect moves off an occupied recorded port and records the new one", async () => {
  const f = new Fixture();
  const occupier = http.createServer((_req, res) => {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not papilot" }));
  });
  await new Promise<void>((resolve) => occupier.listen(0, "127.0.0.1", resolve));
  const taken = (occupier.address() as { port: number }).port;
  const home = serverHome(f.root);
  writeJson(path.join(home, "connection.json"), {
    url: `http://127.0.0.1:${taken}`,
    port: taken,
    pid: 0,
  });
  writeJson(path.join(home, "last.json"), { port: taken });
  try {
    const client = await connect(f.root);
    const connection = JSON.parse(
      fs.readFileSync(path.join(home, "connection.json"), "utf8"),
    );
    const last = JSON.parse(fs.readFileSync(path.join(home, "last.json"), "utf8"));
    expect(connection.port).not.toBe(taken);
    expect(last.port).toBe(connection.port);
    expect(client.url).toBe(connection.url);
    expect((await client.get<{ root: string }>("/api/info")).root).toBe(realPath(f.root));
  } finally {
    await stop(f.root, true).catch(() => undefined);
    occupier.close();
    await f.close();
  }
}, 60000);
