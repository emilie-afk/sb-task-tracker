// Command Center task integration (Command Center server -> Task Tracker). Server-to-server only.
//
//   GET   /api/command-center/v1/context                  who the acting person is here, what they may do, the Marketing team
//   GET   /api/command-center/v1/tasks                    the Marketing tasks the acting person may see now (their permissions)
//   GET   /api/command-center/v1/tasks/:id                one Marketing task the acting person may act on (with its version)
//   POST  /api/command-center/v1/tasks                    create a Marketing task (Idempotency-Key header required)
//   PATCH /api/command-center/v1/tasks/:id                edit / reschedule / reassign (version required)
//   POST  /api/command-center/v1/tasks/:id/completion     mark done or not done (the editor's completion rules)
//   GET   /api/command-center/v1/work-log                 completed-work feed for Command Center "Log work" (read-only,
//                                                          credential only; Marketing members' work only)
//
//   Authorization: Bearer <COMMAND_CENTER_TASKS_TOKEN>   (separate from the read-only reporting token)
//   X-Command-Center-Actor: <the signed-in Command Center account id>
//
// - Off unless COMMAND_CENTER_TASKS_ENABLED is exactly "true". Its own credential (32+ characters, plus
//   COMMAND_CENTER_TASKS_TOKEN_NEXT during a rotation), compared in constant time. A credential equal to another
//   secret of this app answers 503 for this integration only. Human sessions and cookies are never read here.
// - Identity: the Command Center server names its signed-in account; that account must appear in the explicit
//   mapping COMMAND_CENTER_TASK_ACTORS (server-side setting), which names the Task Tracker person it acts as and
//   what they may do. An unmapped account, an archived person or a person whose role does not fit the capability is
//   refused. Nothing in a request body can name the actor, their role or the Marketing team.
//     { "members": ["<task tracker user id>", ...],                         who counts as Marketing (staff accounts)
//       "actors":  { "<command center account id>": { "user": "<task tracker user id>",
//                                                     "capability": "management" | "marketing_lead" | "self" } } }
// - Capabilities:
//     management, marketing_lead   create Marketing tasks, edit them, reassign them between Marketing members.
//                                  Only tasks whose CURRENT assignee is a Marketing member, only Marketing members
//                                  as assignees. No completion, deletion, brand or KPI changes. The Marketing lead
//                                  also stays within the brands their own Task Tracker account can access.
//     self                         the person's own current tasks, with this app's existing staff rules: edit the
//                                  fields staff may edit (title, note, type, due date, repeat), mark done / not done.
//                                  No creation, reassignment or deletion.
// - Lists and details are read live through the task list's own handler with the acting person's permissions (brand
//   access, current assignment), on every request. Nothing is cached here, so a revoked assignment or brand access
//   takes effect at once.
// - Every change runs through the task editor's own handlers and checks (the same validation, assignment,
//   recurrence, completion and version rules, under a row lock). task_history records the mapped person as the
//   actor; audit_events records that the change came from the Command Center.
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { one, query, tx } from "./db";
import { HttpError, json, readJson, badRequest, forbidden, errorResponse } from "./http";
import { hit, clientKey, accountKey, RATE } from "./rateLimit";
import { parse, uuid, isoDate, line, text, taskType, rule, weekdays, version, UUID_RE } from "./validate";
import { prepareCreate, insertTask, loadTask } from "./routes/tasks";
import { canEditTask } from "./policy";
import { audit } from "./audit";
import { appOrigin } from "./config";
import { ownerOn, loadAssignments } from "./ownership";
import { addDays, todayVN, isIsoDate } from "../shared/dates";
import type { Session, IntegrationScope } from "./auth";

const PREFIX = "/command-center/v1";
const ACTOR_HEADER = "x-command-center-actor";
const ACTOR_RE = /^[A-Za-z0-9_-]{4,64}$/;
const KEY_RE = /^[A-Za-z0-9_-]{16,80}$/;
const MIN_TOKEN = 32;
const OTHER_SECRETS = ["APP_SECRET", "GOOGLE_CLIENT_SECRET", "READONLY_API_TOKEN", "READONLY_API_TOKEN_NEXT"];
type Capability = IntegrationScope["capability"];
type Mapping = { members: Set<string>; actors: Map<string, { user: string; capability: Capability }> };

const sha = (v: string) => createHash("sha256").update(v).digest();
function sameSecret(a: string, b: string) { return timingSafeEqual(sha(a), sha(b)); }

/** The mapping from the server setting. Any malformed entry makes the whole integration fail closed. */
export function readMapping(raw: string | undefined): Mapping | null {
  if (!raw) return null;
  let doc: any;
  try { doc = JSON.parse(raw); } catch { return null; }
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.members) || !doc.actors || typeof doc.actors !== "object") return null;
  const members = new Set<string>();
  for (const m of doc.members) { if (typeof m !== "string" || !UUID_RE.test(m)) return null; members.add(m); }
  const actors = new Map<string, { user: string; capability: Capability }>();
  for (const [k, v] of Object.entries<any>(doc.actors)) {
    if (!ACTOR_RE.test(k) || !v || typeof v.user !== "string" || !UUID_RE.test(v.user) || !["management", "marketing_lead", "self"].includes(v.capability)) return null;
    actors.set(k, { user: v.user, capability: v.capability });
  }
  return { members, actors };
}

/** Credential, switch and mapping. Throws the answer for any failure. */
async function authenticateCredential(req: Request): Promise<Mapping> {
  const env = process.env;
  if (env.COMMAND_CENTER_TASKS_ENABLED !== "true") throw new HttpError(503, "integration_disabled", "The Command Center task integration is switched off.");
  const tokens = [env.COMMAND_CENTER_TASKS_TOKEN, env.COMMAND_CENTER_TASKS_TOKEN_NEXT].filter((t): t is string => !!t && t.length >= MIN_TOKEN);
  const mapping = readMapping(env.COMMAND_CENTER_TASK_ACTORS);
  if (!tokens.length || !mapping) throw new HttpError(503, "integration_misconfigured", "The Command Center task integration is not configured.");
  for (const t of tokens) for (const k of OTHER_SECRETS) if (env[k] && sameSecret(t, env[k]!)) throw new HttpError(503, "integration_misconfigured", "The Command Center task integration is not configured.");
  const m = /^Bearer ([^\s]{1,300})$/.exec(req.headers.get("authorization") ?? "");
  let ok = false;
  if (m) for (const t of tokens) if (sameSecret(m[1], t)) ok = true;
  if (!ok) {
    await hit({ bucket: `cc-fail:${clientKey(req)}`, ...RATE.reportingAuthFail });
    throw new HttpError(401, "unauthorized", "Invalid integration credential.");
  }
  return mapping;
}

/** Credential, switch and mapping. Throws the answer for any failure. */
async function authenticate(req: Request): Promise<{ session: Session; capability: Capability; mapping: Mapping; ccActor: string }> {
  const mapping = await authenticateCredential(req);
  const ccActor = req.headers.get(ACTOR_HEADER) ?? "";
  const mapped = ACTOR_RE.test(ccActor) ? mapping.actors.get(ccActor) : undefined;
  if (!mapped) throw new HttpError(403, "actor_not_mapped", "This Command Center account is not linked to a Task Tracker person.");
  const u = await one<any>("select id, email, display_name, role, status from users where id = $1", [mapped.user]);
  if (!u || u.status !== "active") throw new HttpError(403, "actor_not_permitted", "The linked Task Tracker person is not active.");
  const fits = mapped.capability === "management" ? ["management", "administrator"].includes(u.role)
    : mapped.capability === "marketing_lead" ? u.role === "staff" && mapping.members.has(u.id)
    : u.role === "staff" && mapping.members.has(u.id);
  if (!fits) throw new HttpError(403, "actor_not_permitted", "The linked Task Tracker person's role does not allow this capability.");
  const integration: IntegrationScope = { kind: "command_center", capability: mapped.capability, members: mapping.members };
  let session: Session;
  if (mapped.capability === "self") {
    // The person's own permissions, exactly as when they use the task editor: staff, their assigned brands.
    const brands = await query<{ brand_id: string }>("select brand_id from user_brand_access where user_id = $1", [u.id]);
    session = { sessionId: "command-center", userId: u.id, email: u.email, displayName: u.display_name, role: "staff", brandIds: new Set(brands.map((b) => b.brand_id)), allBrands: false, integration };
  } else if (mapped.capability === "marketing_lead") {
    // Task-editor powers, narrowed by `integration` (policy.ts) to Marketing tasks and Marketing assignees, and to the
    // brands the lead's own account can access (read through taskReadScope / assertReadable, create through policy).
    const brands = await query<{ brand_id: string }>("select brand_id from user_brand_access where user_id = $1", [u.id]);
    session = { sessionId: "command-center", userId: u.id, email: u.email, displayName: u.display_name, role: "administrator", brandIds: new Set(brands.map((b) => b.brand_id)), allBrands: false, integration };
  } else {
    // Management reads every brand in Task Tracker; editing is narrowed by `integration` to Marketing tasks.
    session = { sessionId: "command-center", userId: u.id, email: u.email, displayName: u.display_name, role: "administrator", brandIds: new Set(), allBrands: true, integration };
  }
  return { session, capability: mapped.capability, mapping, ccActor };
}

/** May this actor see and act on this task at all? Same answer as "not found" otherwise. */
function inScope(capability: Capability, mapping: Mapping, userId: string, t: { assignee: { id: string } }) {
  return capability === "self" ? t.assignee.id === userId : mapping.members.has(t.assignee.id);
}

function view(capability: Capability, s: Session, t: any) {
  return {
    id: t.id, version: t.version, title: t.title, note: t.note ?? null, type: t.type,
    brand: t.brand ? { id: t.brand.id, name: t.brand.name, archived: !!t.brand.archived } : null,
    assignee: { id: t.assignee.id, name: t.assignee.name, archived: !!t.assignee.archived },
    due_date: t.due_date ?? null, recurrence: t.recurrence ?? null, recurrence_days: t.recurrence_days ?? null, recurrence_until: t.recurrence_until ?? null,
    schedule: t.schedule ?? null, status: t.status, overdue: !!t.overdue, completed_on: t.completed_on ?? null,
    occurrence: t.occurrence ? { date: t.occurrence.date, done: !!t.occurrence.done, overdue: !!t.occurrence.overdue, can_complete: !!t.occurrence.can_complete } : null,
    actions: capability === "self"
      ? { edit: canEditTask(s, { assignee_id: t.assignee.id, brand_id: t.brand?.id ?? null }) && t.status !== "closed", complete: !!t.can_complete, reassign: false }
      : { edit: t.status !== "closed", complete: false, reassign: t.status !== "closed" },
    open_url: `${appOrigin()}/#/tasks/${t.id}`,
  };
}

async function scopedTask(capability: Capability, mapping: Mapping, s: Session, id: string) {
  if (!UUID_RE.test(id)) throw new HttpError(404, "not_found", "Task not found.");
  let t: any;
  try { t = await loadTask(s, id); } catch (e) { if (e instanceof HttpError && e.status === 404) throw new HttpError(404, "not_found", "Task not found."); throw e; }
  if (!inScope(capability, mapping, s.userId, t)) throw new HttpError(404, "not_found", "Task not found.");
  return view(capability, s, t);
}

/** Runs one of the task editor's own handlers with the integration session (its checks, its transaction). */
async function viaEditor(method: string, path: string, s: Session, body?: unknown, params: Record<string, string> = {}) {
  const { buildRouter } = await import("./app");
  const found = buildRouter().match(method, path);
  if (!found || found === "method" || !found.route.roles.includes(s.role)) throw new HttpError(404, "not_found", "No such endpoint.");
  const url = new URL(`${appOrigin()}/api${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const req = method === "GET" ? new Request(url) : new Request(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return found.route.h({ req, url, params: found.params, session: s }) as Promise<any>;
}

const schedule = {
  due_date: isoDate.nullable().optional(), recurrence: rule.nullable().optional(), recurrence_days: weekdays.nullable().optional(), recurrence_until: isoDate.nullable().optional(),
};
const createSchema = z.object({ title: line(300), brand_id: uuid, assignee_id: uuid, type: taskType.default("adhoc"), note: text(2000).nullable().optional(), ...schedule }).strict();
const selfPatch = z.object({ version, title: line(300).optional(), note: text(2000).nullable().optional(), type: taskType.optional(), ...schedule }).strict();
const leadPatch = selfPatch.extend({ assignee_id: uuid.optional() }).strict();
const completionSchema = z.object({ done: z.boolean(), occurrence_date: isoDate.optional(), version: version.optional() }).strict();

async function record(s: Session, ccActor: string, capability: Capability, action: string, taskId: string, details: Record<string, unknown> = {}) {
  await audit(null, s.userId, action, "task", taskId, { via: "command_center", command_center_account: ccActor, capability, ...details }, "command_center");
}

// ------------------------------------------------------------------ completed-work feed (Command Center "Log work")
// GET /work-log?after=<cursor>                 changes after the cursor ("" or absent = from the start)
// GET /work-log?from=YYYY-MM-DD[&page=<key>]   reconciliation: every completion on or after the date (at most 62 days),
//                                              in key order, one page at a time; "page" resumes after a key
// Read-only; the integration credential only, no actor. Each item is the CURRENT state of one unit of completed work:
// a one-time task (key = task id) or one occurrence of a repeating task (key = task id + ":" + occurrence date).
// Work owned by anyone outside the mapped Marketing members is answered as { key, in_scope: false } with no details,
// so Command Center can withdraw an entry (for example after a reassignment) without learning anything else.
//
// Commit order: the change cursor is (transaction id, row id) of task_history. Only rows written by transactions below
// the oldest transaction still running (the snapshot's xmin) are read: every such transaction has finished, so no row
// can later appear behind the cursor. A transaction still running holds the feed at its position until it ends.
const FEED_ACTIONS = ["completed", "reopened", "occurrence_completed", "occurrence_reopened", "completed_from_slack", "occurrence_completed_from_slack",
  "edited", "reassigned", "deleted", "updated_from_slack"];
const CURSOR_RE = /^(\d{1,20})\.(\d{1,20})$/;
const KEY_PAGE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(:\d{4}-\d{2}-\d{2})?$/;

type FeedItem = { key: string; task_id: string; occurrence_date: string | null; in_scope: boolean; done?: boolean; completed_on?: string | null;
  completed_at?: string | null; title?: string; owner_id?: string; url?: string };

async function feedItems(mapping: Mapping, wanted: { task_id: string; dates: Set<string> | "all-completed" | null }[]): Promise<FeedItem[]> {
  const ids = [...new Set(wanted.map((w) => w.task_id))];
  if (!ids.length) return [];
  const tasks = new Map((await query<any>(
    `select id, title, assignee_id, recurrence, completed_on::text completed_on, completed_at, deleted_at from tasks where id = any($1::uuid[])`, [ids])).map((t) => [t.id, t]));
  const assigns = await loadAssignments(ids);
  const occ = new Map<string, Map<string, any>>();
  for (const o of await query<any>(
    `select task_id, occurrence_date::text d, completed_on::text completed_on, completed_at from task_occurrences where task_id = any($1::uuid[])`, [ids])) {
    if (!occ.has(o.task_id)) occ.set(o.task_id, new Map());
    occ.get(o.task_id)!.set(o.d, o);
  }
  const origin = appOrigin();
  const out: FeedItem[] = [];
  const push = (t: any, date: string | null, owner: string, row: { completed_on: string | null; completed_at: Date | null } | null) => {
    const key = date ? `${t.id}:${date}` : t.id;
    const inScope = !t.deleted_at && mapping.members.has(owner);
    if (!inScope) { out.push({ key, task_id: t.id, occurrence_date: date, in_scope: false }); return; }
    out.push({ key, task_id: t.id, occurrence_date: date, in_scope: true, done: !!row?.completed_on, completed_on: row?.completed_on ?? null,
      completed_at: row?.completed_at ? new Date(row.completed_at).toISOString() : null, title: t.title, owner_id: owner, url: `${origin}/#/tasks/${t.id}` });
  };
  for (const w of wanted) {
    const t = tasks.get(w.task_id); if (!t) continue;
    if (!t.recurrence) { push(t, null, t.assignee_id, t.completed_on ? t : null); continue; }
    const done = occ.get(t.id) ?? new Map();
    const dates = w.dates === "all-completed" || w.dates === null ? new Set(done.keys()) : w.dates;
    for (const d of dates) push(t, d, ownerOn(assigns.get(t.id) ?? [], d, t.assignee_id), done.get(d) ?? null);
  }
  return out;
}

/** The feed position every change before which is final: (oldest running transaction, 0). */
const watermark = async () => `${(await one<{ x: string }>("select pg_snapshot_xmin(pg_current_snapshot())::text x"))!.x}.0`;

async function workLogFeed(url: URL, mapping: Mapping) {
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 500, 1), 1000);
  const from = url.searchParams.get("from");
  if (from !== null) {
    if (!isIsoDate(from) || from < addDays(todayVN(), -62)) throw badRequest("from must be a date within the last 62 days.");
    const page = url.searchParams.get("page") ?? "";
    if (page && !KEY_PAGE_RE.test(page)) throw badRequest("page must be a key from an earlier answer.");
    // The position to follow changes from once this reconciliation is read: taken before the rows, so any change made
    // while the pages are read is also delivered by the change feed.
    const cursor = await watermark();
    // Every completion since the date, one-time and occurrences, in one key order ("C" collation = byte order, the same
    // order Command Center compares keys in). Occurrence owners depend on assignments, so the Marketing filter for them
    // is applied after reading; the page boundary is the last key READ, so nothing between pages is ever skipped.
    const rows = await query<{ k: string; task_id: string; d: string | null }>(
      `select k, task_id, d from (
         select t.id::text k, t.id task_id, null::text d from tasks t
          where t.recurrence is null and t.deleted_at is null and t.completed_on >= $1::date and t.assignee_id = any($2::uuid[])
         union all
         select o.task_id::text || ':' || o.occurrence_date::text, o.task_id, o.occurrence_date::text from task_occurrences o join tasks t on t.id = o.task_id
          where t.deleted_at is null and o.completed_on >= $1::date
       ) x where k collate "C" > $3 order by k collate "C" limit $4`, [from, [...mapping.members], page, limit + 1]);
    const more = rows.length > limit;
    const read = rows.slice(0, limit);
    const want = new Map<string, Set<string> | null>();
    for (const r of read) {
      if (!r.d) want.set(r.task_id, null);
      else { const cur = want.get(r.task_id); const set = cur instanceof Set ? cur : new Set<string>(); set.add(r.d); want.set(r.task_id, set); }
    }
    const items = (await feedItems(mapping, [...want].map(([task_id, dates]) => ({ task_id, dates }))))
      .filter((i) => i.in_scope && i.done && (i.completed_on ?? "") >= from)
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    // range_start (exclusive) .. range_end (inclusive): the keys this page answers for. A key in this range that is not
    // in items is not done (or not Marketing's) now. The last page's range ends at null = no upper bound.
    return json({ mode: "reconcile", from, items, range_start: page || null, range_end: more ? read[read.length - 1].k : null,
      next_page: more ? read[read.length - 1].k : null, has_more: more, cursor, read_at: new Date().toISOString() });
  }
  const raw = url.searchParams.get("after") ?? "";
  const m = raw === "" ? ["", "0", "0"] : CURSOR_RE.exec(raw);
  if (!m) throw badRequest("after must be a cursor from an earlier answer.");
  // Capture one boundary BEFORE selecting history and use it for both the query and the returned cursor.
  // A later snapshot could advance xmin past a transaction that committed just after this SELECT,
  // skipping its rows even though they were absent from this response.
  const upper = await watermark();
  const upperTx = upper.split(".")[0];
  const rows = await query<{ tx: string; id: string; task_id: string; d: string | null }>(
    `select tx::text tx, id::text id, task_id, changes->>'occurrence_date' d from task_history
      where (tx, id) > ($1::xid8, $2::bigint) and tx < $5::xid8 and action = any($3::text[])
      order by tx, id limit $4`, [m[1], m[2], FEED_ACTIONS, limit + 1, upperTx]);
  const more = rows.length > limit;
  const page = rows.slice(0, limit);
  const want = new Map<string, Set<string> | "all-completed" | null>();
  for (const r of page) {
    const cur = want.get(r.task_id);
    if (r.d && isIsoDate(r.d)) { if (cur === "all-completed") continue; const set = cur instanceof Set ? cur : new Set<string>(); set.add(r.d); want.set(r.task_id, set); }
    else want.set(r.task_id, "all-completed"); // one-time completion, or an edit/reassignment/deletion that can change every entry
  }
  const items = await feedItems(mapping, [...want].map(([task_id, dates]) => ({ task_id, dates })));
  // Caught up: move to the watermark (everything below it is final, including rows of other actions).
  let next = more ? `${page[page.length - 1].tx}.${page[page.length - 1].id}` : page.length ? `${page[page.length - 1].tx}.${page[page.length - 1].id}` : raw || "0.0";
  if (!more && cmpCursor(upper, next) > 0) next = upper;
  return json({ mode: "changes", after: raw || null, next_after: next, has_more: more, items, read_at: new Date().toISOString() });
}
function cmpCursor(a: string, b: string) {
  const [ax, ai] = a.split(".").map(BigInt), [bx, bi] = b.split(".").map(BigInt);
  return ax !== bx ? (ax > bx ? 1 : -1) : ai === bi ? 0 : ai > bi ? 1 : -1;
}

export async function handleCommandCenter(req: Request, path: string): Promise<Response> {
  try {
    const sub = path.slice(PREFIX.length) || "/";
    if (sub === "/work-log") {
      if (req.method !== "GET") throw new HttpError(405, "method_not_allowed", "Method not allowed.");
      const mapping = await authenticateCredential(req);
      return await workLogFeed(new URL(req.url), mapping);
    }
    const { session: s, capability, mapping, ccActor } = await authenticate(req);
    const write = !["GET", "HEAD"].includes(req.method);
    if (write) await hit({ bucket: `cc-writes:${accountKey(s.userId)}`, ...RATE.writes });

    if (sub === "/context" && req.method === "GET") {
      const ids = capability === "self" ? [s.userId] : [...mapping.members];
      const mayUse = (b: { id: string }) => s.allBrands || s.brandIds.has(b.id);
      const people = await query<any>(
        `select u.id, u.display_name name, coalesce(json_agg(json_build_object('id', b.id, 'name', b.display_name) order by lower(b.display_name))
                  filter (where b.id is not null), '[]') brands
           from users u left join user_brand_access a on a.user_id = u.id left join brands b on b.id = a.brand_id and b.status = 'active'
          where u.id = any($1::uuid[]) and u.status = 'active' and u.role = 'staff' group by u.id order by lower(u.display_name)`, [ids]);
      return json({
        actor: { user_id: s.userId, name: s.displayName, capability },
        can: capability === "self" ? { create: false, edit: true, reassign: false, complete: true } : { create: true, edit: true, reassign: true, complete: false },
        members: people.map((p) => ({ id: p.id, name: p.name, brands: (p.brands as { id: string; name: string }[]).filter(mayUse) })),
      });
    }

    if (sub === "/tasks" && req.method === "GET") {
      // The task list's own handler, as the acting person, one Marketing person at a time; then the actor's scope.
      const url = new URL(req.url);
      const includeDone = url.searchParams.get("include_done") === "1";
      const people = capability === "self" ? [s.userId] : [...mapping.members];
      const out: any[] = []; let truncated = false;
      for (const person of people) {
        for (let offset = 0; ; offset += 200) {
          const page = await viaEditor("GET", "/tasks", s, undefined, { person, brand: "all", brand_status: "active", limit: "200", offset: String(offset) });
          for (const t of page.items) if (inScope(capability, mapping, s.userId, t) && (includeDone || t.status !== "done")) out.push(view(capability, s, t));
          if (offset + 200 >= page.total) break;
          if (offset >= 800) { truncated = true; break; }
        }
      }
      return json({ tasks: out, truncated, include_done: includeDone, read_at: new Date().toISOString() });
    }

    const one_ = /^\/tasks\/([^/]+)$/.exec(sub);
    if (one_ && req.method === "GET") return json({ task: await scopedTask(capability, mapping, s, one_[1]) });

    if (sub === "/tasks" && req.method === "POST") {
      if (capability === "self") throw forbidden("Creating tasks here is for management and the Marketing lead.");
      const key = req.headers.get("idempotency-key") ?? "";
      if (!KEY_RE.test(key)) throw badRequest("An Idempotency-Key header (16-80 letters, digits, - or _) is required.");
      const b = parse(createSchema, await readJson(req));
      const hash = sha(JSON.stringify([s.userId, b.title, b.brand_id, b.assignee_id, b.type, b.note ?? null, b.due_date ?? null, b.recurrence ?? null, b.recurrence_days ?? null, b.recurrence_until ?? null]));
      const out = await tx(async (c) => {
        // A concurrent request with the same key waits here until the first one commits, then sees its row.
        const ins = await c.query("insert into command_center_requests (idempotency_key, actor_user_id, request_hash) values ($1,$2,$3) on conflict do nothing", [key, s.userId, hash]);
        if (!ins.rowCount) {
          const prev = (await c.query("select actor_user_id, request_hash, task_id from command_center_requests where idempotency_key = $1", [key])).rows[0];
          if (!prev || prev.actor_user_id !== s.userId || !Buffer.from(prev.request_hash).equals(hash))
            throw new HttpError(409, "idempotency_mismatch", "This request key was already used for a different request.");
          return { id: prev.task_id as string, replay: true };
        }
        const id = await insertTask(c, s, b.title, await prepareCreate(c, s, b as any), b);
        await c.query("update command_center_requests set task_id = $2 where idempotency_key = $1", [key, id]);
        return { id, replay: false };
      });
      if (!out.replay) await record(s, ccActor, capability, "cc_task_created", out.id, { assignee_id: b.assignee_id });
      // A replayed key answers with the task as it is now (it may have been edited or reassigned since).
      let task: any = null;
      try { task = await scopedTask(capability, mapping, s, out.id); } catch (e) { if (!(e instanceof HttpError && e.status === 404)) throw e; }
      return json({ id: out.id, replay: out.replay, task }, out.replay ? 200 : 201);
    }

    if (one_ && req.method === "PATCH") {
      const body = await readJson(req);
      const b = capability === "self" ? parse(selfPatch, body) : parse(leadPatch, body);
      await scopedTask(capability, mapping, s, one_[1]); // 404 outside the actor's scope; the editor re-checks under lock
      const out = await viaEditor("PATCH", `/tasks/${one_[1]}`, s, b);
      const reassigned = "assignee_id" in b && b.assignee_id !== undefined;
      await record(s, ccActor, capability, reassigned ? "cc_task_reassigned" : "cc_task_edited", out.id, { fields: Object.keys(b).filter((k) => k !== "version") });
      let task: any = null;
      try { task = await scopedTask(capability, mapping, s, out.id); } catch (e) { if (!(e instanceof HttpError && e.status === 404)) throw e; }
      // After a reassignment away from a "self" actor the task is no longer theirs: task is null.
      return json({ id: out.id, split_from: out.split_from ?? null, notices: out.notices ?? [], task });
    }

    const done = /^\/tasks\/([^/]+)\/completion$/.exec(sub);
    if (done && req.method === "POST") {
      if (capability !== "self") throw forbidden("Completion is done by the person who holds the task.");
      const b = parse(completionSchema, await readJson(req));
      await scopedTask(capability, mapping, s, done[1]);
      await viaEditor("POST", `/tasks/${done[1]}/completion`, s, b);
      await record(s, ccActor, capability, b.done ? "cc_task_completed" : "cc_task_reopened", done[1], b.occurrence_date ? { occurrence_date: b.occurrence_date } : {});
      return json({ task: await scopedTask(capability, mapping, s, done[1]) });
    }

    if (sub === "/tasks" || one_ || done || sub === "/context") throw new HttpError(405, "method_not_allowed", "Method not allowed.");
    throw new HttpError(404, "not_found", "No such endpoint.");
  } catch (e) {
    return errorResponse(e);
  }
}
