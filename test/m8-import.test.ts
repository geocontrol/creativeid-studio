import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AddressInfo } from "node:net";
import { Server } from "node:http";

import {
  createStudioServer,
  getWorks,
  isTid,
  PersonaLibrary,
  personaFromAccount,
  planPublish,
  readAccount,
  toAtprotoRecords,
  updateWork,
  toWorkInput,
} from "../src/index.js";

const DID = "did:plc:webartist111";
const PDS = "https://pds.example";
const WORK_TID = "3l4qkxyz2bc2a";
const CONN_TID = "3l4qm2abcd22a";
const BAD_CONN_TID = "3l4qm2abcd23a";

const profile = {
  $type: "com.cultureblocs.creative.profile",
  name: "Ada Ferrous",
  bio: "Paintings about tides.",
  disciplines: ["painting", "printmaking"],
  based: { name: "Margate", geo: { lat: "51.39", lng: "1.38", precision: "city" } },
  links: [{ uri: "https://ada.example/" }],
  createdAt: "2026-10-26T18:02:16.385Z",
};
const work = {
  $type: "com.cultureblocs.creative.work",
  title: "Tide Room",
  completionDate: "spring 2024",
  images: [{ image: { $type: "blob", ref: { $link: "bafkreiimg" }, mimeType: "image/jpeg", size: 1000 }, alt: "A blue room" }],
  createdAt: "2026-05-01T10:00:00.000Z",
};
const connection = {
  $type: "com.cultureblocs.creative.connection",
  subject: { $type: "com.cultureblocs.defs#didRef", did: "did:plc:gallery222", name: "Turner Contemporary" },
  relationship: "exhibited",
  createdAt: "2026-06-01T10:00:00.000Z",
};

function network(opts: { profile?: boolean } = {}): typeof fetch {
  return async (input) => {
    const url = String(input);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (url.endsWith("/.well-known/atproto-did")) return new Response("nope", { status: 404 });
    if (url.includes("resolveHandle?handle=ada.bsky.social")) return json({ did: DID });
    if (url.includes("resolveHandle?handle=empty.bsky.social")) return json({ did: "did:plc:empty333" });
    if (url === `https://plc.directory/${DID}` || url === "https://plc.directory/did:plc:empty333") {
      const did = url.slice("https://plc.directory/".length);
      return json({
        alsoKnownAs: [`at://${did === DID ? "ada" : "empty"}.bsky.social`],
        service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: `${PDS}/` }],
      });
    }
    const u = new URL(url);
    const repo = u.searchParams.get("repo");
    const has = repo === DID && opts.profile !== false;
    if (u.pathname === "/xrpc/com.atproto.repo.getRecord") {
      return has
        ? json({ uri: `at://${DID}/com.cultureblocs.creative.profile/self`, cid: "bafyprofile", value: profile })
        : json({ error: "RecordNotFound" }, 400);
    }
    if (u.pathname === "/xrpc/com.atproto.repo.listRecords") {
      const c = u.searchParams.get("collection");
      if (!has) return json({ records: [] });
      if (c === "com.cultureblocs.creative.work") {
        return json({
          records: [
            { uri: `at://${DID}/${c}/${WORK_TID}`, cid: "bafywork", value: work },
            { uri: `at://${DID}/${c}/jox7cmxrmd7cbo4u`, cid: "bafyeasel", value: { ...work, title: "From Easel", images: undefined } },
            { uri: `at://${DID}/${c}/..`, cid: "bafyodd", value: { ...work, title: "Bad key" } },
          ],
        });
      }
      if (c === "com.cultureblocs.creative.connection") {
        return json({
          records: [
            { uri: `at://${DID}/${c}/${CONN_TID}`, cid: "bafyconn", value: connection },
            { uri: `at://${DID}/${c}/${BAD_CONN_TID}`, cid: "bafybad", value: { ...connection, relationship: "" } },
          ],
        });
      }
    }
    return json({ error: "unexpected", url }, 500);
  };
}

describe("M8 · importing a persona published elsewhere", () => {
  it("test keys are TIDs", () => {
    assert.ok(isTid(WORK_TID) && isTid(CONN_TID) && isTid(BAD_CONN_TID));
  });

  it("reads profile, works and connections by handle", async () => {
    const acc = await readAccount("@ada.bsky.social", { fetchImpl: network() });
    assert.equal(acc.did, DID);
    assert.equal(acc.pds, PDS);
    assert.equal(acc.handle, "ada.bsky.social");
    assert.equal(acc.profile?.cid, "bafyprofile");
    assert.equal(acc.works.length, 3);
    assert.equal(acc.connections.length, 2);
  });

  it("builds a persona bound to the account, keeping keys and createdAt", async () => {
    const acc = await readAccount("ada.bsky.social", { fetchImpl: network() });
    const now = new Date("2026-10-26T19:30:00.000Z");
    const { document, report } = personaFromAccount(acc, { now });

    assert.deepEqual(report.imported, { profile: true, works: 2, connections: 1 });
    assert.deepEqual(report.skipped.map((s) => s.uri.split("/").pop()), ["..", BAD_CONN_TID]);
    assert.deepEqual(report.skipped.map((s) => s.label), ["the work “Bad key”", "your connection to Turner Contemporary"]);
    assert.deepEqual(
      report.notKept.map((n) => [n.uri.split("/").pop(), n.fields]),
      [["self", ["based.geo"]], [WORK_TID, ["images"]]]
    );

    const pubs = document["creativeid:publications"].atproto!;
    assert.equal(pubs.did, DID);
    assert.equal(pubs.pdsUrl, PDS);
    assert.deepEqual(Object.keys(pubs.records).sort(), [CONN_TID, WORK_TID, "jox7cmxrmd7cbo4u", "me"].sort());
    assert.equal(pubs.records.jox7cmxrmd7cbo4u.rkey, "jox7cmxrmd7cbo4u"); // an Easel-style key is kept as it is
    assert.equal(pubs.records[WORK_TID].cid, "bafywork");

    const byId = Object.fromEntries(toAtprotoRecords(document).map((r) => [r.rkey, r.record]));
    assert.equal(byId.self.createdAt, profile.createdAt);
    assert.equal(byId[WORK_TID].createdAt, work.createdAt);
    assert.equal(byId[CONN_TID].createdAt, connection.createdAt);
    assert.deepEqual(byId.self.disciplines, profile.disciplines);
    assert.deepEqual((byId[CONN_TID].subject as { did: string }).did, "did:plc:gallery222");
  });

  it("publishing straight after an import changes nothing; an edit updates that one record in place", async () => {
    const acc = await readAccount("ada.bsky.social", { fetchImpl: network() });
    const { document } = personaFromAccount(acc, { now: new Date("2026-10-26T19:30:00.000Z") });
    const first = planPublish(document);
    assert.equal(first.create.length + first.update.length + first.delete.length, 0);
    assert.equal(first.unchanged.length, 4);

    const w = getWorks(document)[0];
    const edited = updateWork(document, WORK_TID, { ...toWorkInput(w), description: "Now with a description." }, new Date("2026-10-27T09:00:00.000Z"));
    const next = planPublish(edited);
    assert.deepEqual(next.update.map((r) => r.rkey), [WORK_TID]);
    assert.equal(next.update[0].record.createdAt, work.createdAt);
    assert.equal(next.create.length, 0);
  });

  it("an account with no creative profile can't be imported", async () => {
    const acc = await readAccount("empty.bsky.social", { fetchImpl: network() });
    assert.throws(() => personaFromAccount(acc), /no CultureBlocs creative profile/);
  });
});

describe("M8 · POST /api/personas/import", () => {
  let server: Server;
  let base: string;
  let dataDir: string;

  before(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "creativeid-import-"));
    server = createStudioServer({
      library: new PersonaLibrary(join(dataDir, "personas")),
      legacyV1Path: join(dataDir, "persona.jsonld"),
      exportDir: join(dataDir, "exports"),
      fetchImpl: network(),
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await rm(dataDir, { recursive: true, force: true });
  });

  const post = (body: unknown) =>
    fetch(`${base}/api/personas/import`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  it("imports, then refuses the same account twice", async () => {
    const res = await post({ account: "ada.bsky.social" });
    assert.equal(res.status, 201);
    const body = (await res.json()) as any;
    assert.equal(body.persona.profile.name, "Ada Ferrous");
    assert.equal(body.persona.works.length, 2);
    assert.equal(body.persona.publications.atproto.did, DID);
    assert.equal(body.report.skipped.length, 2);

    const again = await post({ account: DID });
    assert.equal(again.status, 409);
    assert.equal(((await again.json()) as any).personaId, body.persona.personaId);
  });

  it("explains an empty account and a missing handle", async () => {
    const empty = await post({ account: "empty.bsky.social" });
    assert.equal(empty.status, 404);
    assert.match(((await empty.json()) as any).error, /no CultureBlocs creative profile/);
    assert.equal((await post({})).status, 400);
  });
});
