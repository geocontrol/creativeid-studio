import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AddressInfo } from "node:net";
import { request, Server } from "node:http";

import { createStudioServer, PersonaLibrary } from "../src/index.js";
import { allowedHosts } from "../src/localguard.js";

/**
 * Localhost is not a security boundary: the user's own browser sends requests
 * to 127.0.0.1 for any page they have open. node:http is used here rather than
 * fetch so the tests can set Host and Origin the way a hostile page's browser would.
 */
describe("M9 · local API guard", () => {
  let dir: string;
  let server: Server;
  let port: number;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "creativeid-guard-"));
    server = createStudioServer({
      library: new PersonaLibrary(join(dir, "personas")),
      legacyV1Path: join(dir, "none.jsonld"),
      exportDir: join(dir, "exports"),
      fetchImpl: (async () => {
        throw new Error("network is switched off in this test");
      }) as typeof fetch,
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    port = (server.address() as AddressInfo).port;
  });

  after(async () => {
    await new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r())));
    await rm(dir, { recursive: true, force: true });
  });

  function send(
    method: string,
    path: string,
    headers: Record<string, string> = {},
    body?: string
  ): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port, method, path, headers: { host: `127.0.0.1:${port}`, ...headers } },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
        }
      );
      req.on("error", reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  }

  const json = { "content-type": "application/json" };
  const persona = JSON.stringify({ name: "Guarded Artist" });

  it("serves the studio UI and reads the API on every local name", async () => {
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `LOCALHOST:${port}`, `[::1]:${port}`]) {
      const page = await send("GET", "/", { host });
      assert.equal(page.status, 200, host);
      assert.match(page.text, /<html/i);
    }
    assert.equal((await send("GET", "/app.js")).status, 200);
    assert.equal((await send("GET", "/api/personas")).status, 200);
  });

  it("refuses a rebound hostname (DNS rebinding), even for a read", async () => {
    for (const path of ["/", "/api/personas"]) {
      const r = await send("GET", path, { host: `evil.example.com:${port}` });
      assert.equal(r.status, 400, path);
      assert.doesNotMatch(r.text, /personas"\s*:/);
    }
  });

  it("refuses the right name on the wrong port, and a bare name off port 80", async () => {
    assert.equal((await send("GET", "/", { host: "127.0.0.1:1" })).status, 400);
    assert.equal((await send("GET", "/", { host: "localhost" })).status, 400);
    assert.ok(allowedHosts(80).has("localhost"));
    assert.ok(!allowedHosts(3400).has("localhost"));
  });

  it("refuses a cross-origin POST, even with a JSON body", async () => {
    for (const origin of ["https://evil.example.com", "null", `http://127.0.0.1:${port + 1}`]) {
      const r = await send("POST", "/api/personas", { ...json, origin }, persona);
      assert.equal(r.status, 403, origin);
    }
  });

  it("refuses an unsafe method the browser calls cross-site", async () => {
    const r = await send("POST", "/api/personas", { ...json, "sec-fetch-site": "cross-site" }, persona);
    assert.equal(r.status, 403);
  });

  it("refuses form and text bodies (simple-request CSRF)", async () => {
    for (const type of ["application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "text/plain"]) {
      const r = await send("POST", "/api/personas", { "content-type": type }, persona);
      assert.equal(r.status, 415, type);
    }
    // A body with no declared type is not JSON either.
    assert.equal((await send("POST", "/api/personas", {}, persona)).status, 415);
  });

  it("accepts a same-origin JSON request, as the studio UI sends it", async () => {
    const created = await send(
      "POST",
      "/api/personas",
      { ...json, origin: `http://127.0.0.1:${port}`, "sec-fetch-site": "same-origin" },
      persona
    );
    assert.equal(created.status, 201);
    const viaLocalhost = await send(
      "POST",
      "/api/personas",
      { ...json, host: `localhost:${port}`, origin: `http://localhost:${port}` },
      persona
    );
    assert.equal(viaLocalhost.status, 201);
  });

  it("still lets the Solid sandbox take Turtle from the studio itself", async () => {
    const r = await send("PUT", "/sandbox/solid/me/card", { "content-type": "text/turtle" }, "<#me> a <#Person> .");
    assert.equal(r.status, 201);
  });
});
