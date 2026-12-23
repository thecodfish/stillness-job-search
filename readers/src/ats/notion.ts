// Notion careers pages (AZI-298). Plenty of startups publish their openings
// as a public Notion page on <workspace>.notion.site. The page's own app reads
// two same-origin, no-auth endpoints, which this reader calls too:
//
//   1. POST https://<ws>.notion.site/api/v3/loadPageChunk
//      { pageId, limit: 100, cursor: { stack: [] }, chunkNumber: 0, verticalColumns: false }
//      -> { recordMap: { block, collection_view? } }
//   2. Only when the board is a database:
//      POST https://<ws>.notion.site/api/v3/queryCollection?src=initial_load
//      -> { result: { reducerResults: { collection_group_results: { blockIds } } }, recordMap }
//
// A board is either a database (one posting per row; the view's saved filter
// is sent so rows the board hides stay hidden; a "Location" column fills the
// location) or a plain page whose child pages are the postings. Records come
// wrapped as { role, value } or { spaceId, value: { role, value } }.
//
// Slug: "<workspace>/<page-id hex>" or "<workspace>/<page-id hex>/<view-id hex>".
// Posting links are https://<ws>.notion.site/<page-id hex>. Notion keeps no
// publish date, so postedAt is the page's created_time; there is no JD in
// these payloads, so Notion roles are listed but not scored. These endpoints
// are undocumented: every shape is checked, and a mismatch throws rather than
// reading as an empty board.
//
// Endpoints and record shapes learned from career-ops (providers/notion.mjs,
// MIT, (c) 2026 Santiago Fernández de Valderrama); see THIRD_PARTY_NOTICES.md.
// This is a fresh implementation.
//
// SSRF: only <ws>.notion.site is fetched, with redirects refused.

import { dateOf, joinLocations, vendorJson } from "./http-helpers";
import { type AtsAdapter, type AtsRole, type AtsRoleList, type AtsUrlParts, AtsFetchError, markTruncated } from "./types";

const VENDOR = "notion";
const SUFFIX = ".notion.site";
const WS_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const HEX_RE = /^[0-9a-f]{32}$/;
const ID_IN_PATH = /[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}/gi;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CHUNK_LIMIT = 100;
const ROW_LIMIT = 200;
const MAX_ROLES = 300;
const MAX_DEPTH = 3;
const COLLECTION_TYPES = new Set(["collection_view_page", "collection_view"]);

type Rec = Record<string, unknown>;
type Page = { ws: string; pageHex: string; viewHex: string | null };

function hex(raw: string): string | null {
  const h = raw.replace(/-/g, "").toLowerCase();
  return HEX_RE.test(h) ? h : null;
}

function uuid(h: string): string {
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function readSlug(slug: string): Page | null {
  const [ws, page, view, extra] = slug.split("/");
  if (extra !== undefined || !ws || !WS_RE.test(ws) || !page || !HEX_RE.test(page)) return null;
  if (view !== undefined && !HEX_RE.test(view)) return null;
  return { ws, pageHex: page, viewHex: view ?? null };
}

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  if (!host.endsWith(SUFFIX)) return null;
  const ws = host.slice(0, -SUFFIX.length);
  if (!WS_RE.test(ws) || ws === "www") return null;
  const ids = url.pathname.match(ID_IN_PATH);
  const pageHex = ids ? hex(ids[ids.length - 1]) : null;
  if (!pageHex) return null;
  const v = url.searchParams.get("v");
  const viewHex = v ? hex(v) : null;
  return { slug: viewHex ? `${ws}/${pageHex}/${viewHex}` : `${ws}/${pageHex}`, jobId: null };
}

function boardUrl(slug: string): string {
  const p = readSlug(slug);
  if (!p) return `https://${slug}`;
  return `https://${p.ws}${SUFFIX}/${p.pageHex}${p.viewHex ? `?v=${p.viewHex}` : ""}`;
}

function unwrap(rec: unknown): Rec | null {
  const v = rec && typeof rec === "object" ? (rec as Rec).value : null;
  if (v && typeof v === "object") {
    const inner = (v as Rec).value;
    if (inner && typeof inner === "object" && "role" in (v as Rec)) return inner as Rec;
    return v as Rec;
  }
  return null;
}

function richText(prop: unknown): string {
  if (!Array.isArray(prop)) return "";
  return prop
    .map((seg) => (Array.isArray(seg) && typeof seg[0] === "string" ? seg[0] : ""))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

function mentioned(prop: unknown): string[] {
  if (!Array.isArray(prop)) return [];
  const ids: string[] = [];
  for (const seg of prop) {
    const ann = Array.isArray(seg) && Array.isArray(seg[1]) ? seg[1] : [];
    for (const a of ann) if (Array.isArray(a) && a[0] === "p" && typeof a[1] === "string") ids.push(a[1]);
  }
  return ids;
}

function toRole(block: Rec | null, ws: string, location: string | null): AtsRole | null {
  if (!block || block.alive === false) return null;
  const title = richText((block.properties as Rec | undefined)?.title);
  const id = typeof block.id === "string" && UUID_RE.test(block.id) ? block.id.replace(/-/g, "") : null;
  if (!title || !id) return null;
  return {
    externalRoleId: id,
    title,
    location,
    departments: [],
    absoluteUrl: `https://${ws}${SUFFIX}/${id}`,
    jdText: "",
    postedAt: dateOf(block.created_time),
  };
}

export type NotionCollection = { collectionId: string; viewId: string; spaceId: string; view: Rec };

/** Read a loadPageChunk response. Exported for tests. */
export function parseNotionChunk(
  json: unknown,
  page: Page,
): { roles: AtsRole[]; collection: NotionCollection | null; missing: number } {
  const recordMap = (json as { recordMap?: Rec } | null)?.recordMap;
  const blocks = recordMap?.block as Record<string, unknown> | undefined;
  if (!blocks || typeof blocks !== "object") throw new AtsFetchError("notion: response has no recordMap.block", VENDOR);
  const pageId = uuid(page.pageHex);
  const root = unwrap(blocks[pageId]);
  if (!root) throw new AtsFetchError(`notion: page ${page.pageHex} is not public or does not exist`, VENDOR);
  const content = Array.isArray(root.content) ? (root.content as string[]) : [];
  const db = COLLECTION_TYPES.has(String(root.type))
    ? root
    : content.map((id) => unwrap(blocks[id])).find((b) => b && COLLECTION_TYPES.has(String(b.type)));
  if (db) {
    const format = db.format as Rec | undefined;
    const collectionId = db.collection_id ?? (format?.collection_pointer as Rec | undefined)?.id;
    const viewIds = Array.isArray(db.view_ids) ? (db.view_ids as string[]) : [];
    const wanted = page.viewHex ? uuid(page.viewHex) : null;
    const viewId = wanted && viewIds.includes(wanted) ? wanted : viewIds[0];
    const spaceId = db.space_id ?? (blocks[pageId] as Rec | undefined)?.spaceId;
    if (typeof collectionId !== "string" || typeof viewId !== "string" || typeof spaceId !== "string") {
      throw new AtsFetchError("notion: database block has no collection, view or space id", VENDOR);
    }
    const view = unwrap((recordMap?.collection_view as Rec | undefined)?.[viewId]);
    // Without the view its saved filter is unknown, and an unfiltered query
    // would list rows the board hides.
    if (!view) throw new AtsFetchError("notion: the board's view is missing, so its filter is unknown", VENDOR);
    return { roles: [], collection: { collectionId, viewId, spaceId, view }, missing: 0 };
  }
  if (root.type !== "page") throw new AtsFetchError(`notion: ${page.pageHex} is not a page or database`, VENDOR);

  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  let missing = 0;
  const add = (b: Rec | null) => {
    if (!b || b.type !== "page" || seen.has(String(b.id))) return;
    seen.add(String(b.id));
    const r = toRole(b, page.ws, null);
    if (r) roles.push(r);
  };
  const walk = (ids: unknown[], depth: number) => {
    for (const id of ids) {
      if (typeof id !== "string") continue;
      const rec = blocks[id];
      if (!rec) {
        missing++;
        continue;
      }
      const b = unwrap(rec);
      if (!b || b.alive === false) continue;
      if (b.type === "page") {
        add(b);
        continue;
      }
      if (b.type === "alias") {
        const ptr = ((b.format as Rec | undefined)?.alias_pointer as Rec | undefined)?.id;
        if (typeof ptr === "string") add(unwrap(blocks[ptr]));
        continue;
      }
      for (const m of mentioned((b.properties as Rec | undefined)?.title)) add(unwrap(blocks[m]));
      if (depth < MAX_DEPTH && Array.isArray(b.content)) walk(b.content, depth + 1);
    }
  };
  walk(content, 0);
  return { roles, collection: null, missing };
}

/** Read a queryCollection response. Exported for tests. */
export function parseNotionRows(json: unknown, ws: string, collectionId: string): { roles: AtsRole[]; rows: number } {
  const j = json as { result?: Rec; recordMap?: Rec } | null;
  const groups = ((j?.result?.reducerResults as Rec | undefined)?.collection_group_results ?? null) as Rec | null;
  const blockIds = groups?.blockIds;
  if (!Array.isArray(blockIds)) throw new AtsFetchError("notion: query response has no blockIds", VENDOR);
  const blocks = (j?.recordMap?.block ?? {}) as Rec;
  const schema = (unwrap((j?.recordMap?.collection as Rec | undefined)?.[collectionId])?.schema ?? {}) as Record<
    string,
    Rec
  >;
  const locKey = Object.keys(schema).find((k) => /^locations?$/i.test(String(schema[k]?.name ?? "").trim()));
  const multi = locKey ? schema[locKey]?.type === "multi_select" : false;
  const roles: AtsRole[] = [];
  for (const id of blockIds) {
    if (typeof id !== "string") continue;
    const b = unwrap(blocks[id]);
    const raw = locKey ? richText((b?.properties as Rec | undefined)?.[locKey]) : "";
    const location = multi ? joinLocations(raw.split(",")) : raw || null;
    const r = toRole(b, ws, location);
    if (r) roles.push(r);
  }
  return { roles, rows: blockIds.length };
}

async function post(ws: string, path: string, body: unknown, label: string): Promise<unknown> {
  return vendorJson<unknown>(VENDOR, `https://${ws}${SUFFIX}/api/v3/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    label,
  });
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  const page = readSlug(slug);
  if (!page) throw new AtsFetchError(`notion slug malformed: ${slug}`, VENDOR);
  const chunk = await post(
    page.ws,
    "loadPageChunk",
    { pageId: uuid(page.pageHex), limit: CHUNK_LIMIT, cursor: { stack: [] }, chunkNumber: 0, verticalColumns: false },
    `${page.ws} page`,
  );
  const { roles, collection, missing } = parseNotionChunk(chunk, page);
  if (!collection) {
    const capped = roles.slice(0, MAX_ROLES);
    return missing > 0 || roles.length > MAX_ROLES ? markTruncated(capped) : capped;
  }
  const query2 = (collection.view.query2 ?? {}) as Rec;
  const result = await post(
    page.ws,
    "queryCollection?src=initial_load",
    {
      source: { type: "collection", id: collection.collectionId, spaceId: collection.spaceId },
      collectionView: { id: collection.viewId, spaceId: collection.spaceId },
      loader: {
        type: "reducer",
        reducers: { collection_group_results: { type: "results", limit: ROW_LIMIT } },
        sort: Array.isArray(query2.sort) ? query2.sort : [],
        ...(query2.filter && typeof query2.filter === "object" ? { filter: query2.filter } : {}),
        searchQuery: "",
        userTimeZone: "UTC",
      },
    },
    `${page.ws} rows`,
  );
  const { roles: rows, rows: count } = parseNotionRows(result, page.ws, collection.collectionId);
  return count >= ROW_LIMIT ? markTruncated(rows.slice(0, MAX_ROLES)) : rows.slice(0, MAX_ROLES);
}

export const notionAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["materialdepot/ec6f2724646d4dbc8ed546f60c23f703", "rotatedigital/ed82282a268440ffafc331b570c98ca8"],
  vendor: VENDOR,
  displayName: "Notion",
  parseUrl,
  fetchJobs,
  boardUrl,
};
