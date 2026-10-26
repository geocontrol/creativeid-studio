/**
 * Import a persona that was published elsewhere (`src/atproto/import.ts`).
 *
 * Reads an account's com.cultureblocs.creative.{profile,work,connection}
 * records, written by the CultureBlocs web page, another studio or any other
 * tool, and turns them into a local persona that is already bound to that
 * account. The local file becomes the original from then on, and publishing
 * updates the same records in place (same rkeys, same createdAt) instead of
 * replacing them.
 *
 * Read-only: it uses public XRPC reads, needs no password, and writes nothing
 * to the account.
 */

import {
  addConnection,
  addWork,
  ConnectionInput,
  createPersonaDocument,
  getConnections,
  getProfile,
  getWorks,
  isRecordKey,
  localIdOf,
  PersonaDocument,
  PersonaValidationError,
  ProfileInput,
  PublishedRecord,
  WorkInput,
} from "../model/index.js";
import { resolveDid, resolveHandle, ResolveOptions } from "../resolve.js";
import { NSID, PROFILE_LOCAL_ID, PROFILE_RKEY, toConnectionRecord, toProfileRecord, toWorkRecord } from "./records.js";

export interface AccountRecord {
  uri: string;
  cid: string;
  value: Record<string, unknown>;
}

export interface AccountContents {
  did: string;
  handle?: string;
  pds: string;
  profile: AccountRecord | null;
  works: AccountRecord[];
  connections: AccountRecord[];
}

export interface ImportReport {
  did: string;
  handle?: string;
  pds: string;
  imported: { profile: boolean; works: number; connections: number };
  /** Records that couldn't become part of the persona, and why. They stay on the account untouched. */
  skipped: { uri: string; label: string; reason: string }[];
  /**
   * Fields the studio doesn't hold (e.g. images on a work). The account keeps
   * them until that record is edited and published from the studio.
   */
  notKept: { uri: string; label: string; fields: string[] }[];
}

export class ImportError extends Error {
  constructor(message: string, public readonly status = 400) {
    super(message);
    this.name = "ImportError";
  }
}

const MAX_PER_COLLECTION = 1000;

// ---------------------------------------------------------------------------
// Reading the account
// ---------------------------------------------------------------------------

async function getJson(fetchImpl: typeof fetch, url: string, timeoutMs: number): Promise<{ status: number; body: any }> {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: "application/json" } });
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    /* empty or not JSON */
  }
  return { status: res.status, body };
}

/** Every public CultureBlocs creative record in an account. */
export async function readAccount(account: string, options: ResolveOptions = {}): Promise<AccountContents> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10000;
  const q = account.trim();
  if (!q) throw new ImportError("Add the handle or DID of the account to import from.");
  const did = q.startsWith("did:") ? q : await resolveHandle(q, options);
  const party = await resolveDid(did, options);
  if (!party.pds) throw new ImportError(`${did} doesn't list a PDS, so its records can't be read.`, 404);
  const pds = party.pds.replace(/\/+$/, "");
  const xrpc = `${pds}/xrpc`;

  const profileRes = await getJson(
    fetchImpl,
    `${xrpc}/com.atproto.repo.getRecord?${new URLSearchParams({ repo: did, collection: NSID.profile, rkey: PROFILE_RKEY })}`,
    timeoutMs
  );
  const profile =
    profileRes.status === 200 && profileRes.body?.value ? (profileRes.body as AccountRecord) : null;
  if (!profile && profileRes.status !== 400 && profileRes.status !== 404) {
    throw new ImportError(`The account's server answered ${profileRes.status} when asked for the profile.`, 502);
  }

  const list = async (collection: string): Promise<AccountRecord[]> => {
    const out: AccountRecord[] = [];
    let cursor: string | undefined;
    do {
      const params = new URLSearchParams({ repo: did, collection, limit: "100", ...(cursor ? { cursor } : {}) });
      const { status, body } = await getJson(fetchImpl, `${xrpc}/com.atproto.repo.listRecords?${params}`, timeoutMs);
      if (status !== 200) throw new ImportError(`The account's server answered ${status} when listing ${collection}.`, 502);
      for (const r of body?.records ?? []) if (r?.uri && r?.value) out.push(r as AccountRecord);
      cursor = body?.records?.length ? body?.cursor : undefined;
    } while (cursor && out.length < MAX_PER_COLLECTION);
    return out;
  };
  const [works, connections] = await Promise.all([list(NSID.work), list(NSID.connection)]);
  return { did, ...(party.handle ? { handle: party.handle } : {}), pds, profile, works, connections };
}

// ---------------------------------------------------------------------------
// Records -> inputs (lenient: anything of the wrong shape is left out)
// ---------------------------------------------------------------------------

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);
const strs = (v: unknown): string[] | undefined => {
  const a = Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()) : [];
  return a.length ? a : undefined;
};
const objs = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : [];
const some = <T>(a: T[]): T[] | undefined => (a.length ? a : undefined);

function drop<T extends Record<string, unknown>>(o: T): T {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

const links = (v: unknown) =>
  some(objs(v).filter((l) => str(l.uri)).map((l) => drop({ uri: l.uri as string, title: str(l.title) })));
const externalIds = (v: unknown) =>
  some(
    objs(v)
      .filter((x) => str(x.scheme) && str(x.id))
      .map((x) => drop({ scheme: x.scheme as string, id: x.id as string, uri: str(x.uri) }))
  );

export function profileInputFrom(v: Record<string, unknown>): ProfileInput {
  const based = v.based && typeof v.based === "object" ? (v.based as Record<string, unknown>) : undefined;
  const place = based && drop({ name: str(based.name), did: str(based.did) });
  return drop({
    name: str(v.name) ?? "",
    bio: str(v.bio),
    disciplines: strs(v.disciplines),
    based: place && Object.keys(place).length ? place : undefined,
    links: links(v.links),
    externalIds: externalIds(v.externalIds),
  }) as ProfileInput;
}

export function workInputFrom(v: Record<string, unknown>): WorkInput {
  return drop({
    title: str(v.title) ?? "",
    referenceUrl: str(v.referenceUrl),
    completionDate: str(v.completionDate),
    description: str(v.description),
    credits: some(
      objs(v.credits).filter((c) => str(c.name)).map((c) => drop({ name: c.name as string, did: str(c.did), role: str(c.role) }))
    ),
    tags: strs(v.tags),
    links: links(v.links),
    externalIds: externalIds(v.externalIds),
  }) as WorkInput;
}

export function connectionInputFrom(v: Record<string, unknown>): ConnectionInput {
  const s = v.subject && typeof v.subject === "object" ? (v.subject as Record<string, unknown>) : {};
  const subject = str(s.did)
    ? drop({ did: s.did as string, name: str(s.name) })
    : drop({ uri: str(s.uri) ?? "", cid: str(s.cid) });
  return drop({
    subject: subject as ConnectionInput["subject"],
    relationship: str(v.relationship) ?? "",
    role: str(v.role),
    note: str(v.note),
  }) as ConnectionInput;
}

const rkeyOf = (uri: string) => uri.slice(uri.lastIndexOf("/") + 1);

/** A name a person recognises: "your profile", "the work “Tide Room”", "your connection to The Arches". */
function labelOf(r: AccountRecord): string {
  const v = r.value;
  if (r.uri.includes(`/${NSID.profile}/`)) return "your profile";
  if (r.uri.includes(`/${NSID.work}/`)) return str(v.title) ? `the work “${v.title}”` : "a work with no title";
  const s = v.subject && typeof v.subject === "object" ? (v.subject as Record<string, unknown>) : {};
  const to = str(s.name) ?? str(s.did) ?? str(s.uri);
  return to ? `your connection to ${to}` : "a connection";
}
const datetime = (v: unknown, fallback: string) =>
  typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v : fallback;

/** Top-level fields (and based.*) of the original that the studio's version of the record lacks or changes. */
function fieldsNotKept(original: Record<string, unknown>, rebuilt: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(original)) {
    if (k === "$type") continue;
    if (k === "based" && v && typeof v === "object" && rebuilt.based && typeof rebuilt.based === "object") {
      for (const sub of Object.keys(v as object)) {
        if (JSON.stringify((v as any)[sub]) !== JSON.stringify((rebuilt.based as any)[sub])) out.push(`based.${sub}`);
      }
      continue;
    }
    if (JSON.stringify(v) !== JSON.stringify(rebuilt[k])) out.push(k);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Account -> persona
// ---------------------------------------------------------------------------

export function personaFromAccount(
  account: AccountContents,
  options: { now?: Date } = {}
): { document: PersonaDocument; report: ImportReport } {
  if (!account.profile) {
    throw new ImportError(
      `${account.handle ?? account.did} has no CultureBlocs creative profile yet, so there's nothing to import. Make a new persona instead and publish it to this account.`,
      404
    );
  }
  const now = options.now ?? new Date();
  const ts = now.toISOString();
  const report: ImportReport = {
    did: account.did,
    ...(account.handle ? { handle: account.handle } : {}),
    pds: account.pds,
    imported: { profile: true, works: 0, connections: 0 },
    skipped: [],
    notKept: [],
  };

  let doc: PersonaDocument;
  try {
    doc = createPersonaDocument(profileInputFrom(account.profile.value), { now });
  } catch (err) {
    const why = err instanceof PersonaValidationError ? err.issues.map((i) => i.message).join(" ") : (err as Error).message;
    throw new ImportError(`The profile on ${account.handle ?? account.did} can't be imported: ${why}`, 422);
  }

  const records: Record<string, PublishedRecord> = {
    [PROFILE_LOCAL_ID]: { uri: account.profile.uri, cid: account.profile.cid, rkey: PROFILE_RKEY, publishedAt: ts },
  };
  const created = new Map<string, string>([[PROFILE_LOCAL_ID, datetime(account.profile.value.createdAt, ts)]]);
  const originals = new Map<string, AccountRecord>([[PROFILE_LOCAL_ID, account.profile]]);

  const take = (
    r: AccountRecord,
    kind: "work" | "connection",
    add: (d: PersonaDocument, id: string) => PersonaDocument
  ) => {
    const rkey = rkeyOf(r.uri);
    if (!isRecordKey(rkey)) {
      report.skipped.push({ uri: r.uri, label: labelOf(r), reason: `Its record key (${rkey}) isn't valid.` });
      return;
    }
    try {
      doc = add(doc, rkey);
    } catch (err) {
      const why = err instanceof PersonaValidationError ? err.issues.map((i) => i.message).join(" ") : (err as Error).message;
      report.skipped.push({ uri: r.uri, label: labelOf(r), reason: `This ${kind} doesn't fit the studio's rules: ${why}` });
      return;
    }
    records[rkey] = { uri: r.uri, cid: r.cid, rkey, publishedAt: ts };
    created.set(rkey, datetime(r.value.createdAt, ts));
    originals.set(rkey, r);
    report.imported[kind === "work" ? "works" : "connections"]++;
  };
  for (const r of account.works) take(r, "work", (d, id) => addWork(d, workInputFrom(r.value), { now, id }).document);
  for (const r of account.connections) {
    take(r, "connection", (d, id) => addConnection(d, connectionInputFrom(r.value), { now, id }).document);
  }

  // Keep each record's own createdAt (it's the one immutable field), and mark
  // everything as published now, so the next publish changes only what's edited.
  for (const node of doc["@graph"]) {
    const id = node["@id"] === "#me" ? PROFILE_LOCAL_ID : localIdOf(node as never);
    node.dateCreated = created.get(id) ?? node.dateCreated;
    node.dateModified = ts;
  }
  doc["creativeid:publications"] = { atproto: { did: account.did, pdsUrl: account.pds, records } };

  // What the studio would write for each record if it were edited, against what's there now.
  const rebuilt: [string, Record<string, unknown>][] = [
    [PROFILE_LOCAL_ID, toProfileRecord(getProfile(doc))],
    ...getWorks(doc).map((w) => [localIdOf(w), toWorkRecord(w)] as [string, Record<string, unknown>]),
    ...getConnections(doc).map((c) => [localIdOf(c), toConnectionRecord(c)] as [string, Record<string, unknown>]),
  ];
  for (const [id, rec] of rebuilt) {
    const original = originals.get(id)!;
    const fields = fieldsNotKept(original.value, rec);
    if (fields.length) report.notKept.push({ uri: original.uri, label: labelOf(original), fields });
  }
  return { document: doc, report };
}

