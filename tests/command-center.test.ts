// Command Center task integration (server/commandCenter.ts). All people, brands and tasks are fictional.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { freshDb, q, app, person, brand, login, task, call, closePool, ORIGIN, type Who } from "./helpers";

const TOKEN = "cc-test-token-0123456789-abcdefghijklmnop";
let sb: string, other: string;
let admin: Who, mgmt: string, lead: string, thao: string, mai: string, outsider: string, archivedMember: string;

function setMapping(extra: Record<string, unknown> = {}) {
  process.env.COMMAND_CENTER_TASK_ACTORS = JSON.stringify({
    members: [lead, thao, mai, archivedMember],
    actors: {
      "cc-mgmt-01": { user: mgmt, capability: "management" },
      "cc-lead-01": { user: lead, capability: "marketing_lead" },
      "cc-thao-01": { user: thao, capability: "self" },
      "cc-mai-001": { user: mai, capability: "self" },
      "cc-out-001": { user: outsider, capability: "self" },        // not a Marketing member: refused
      "cc-mgmt-st": { user: outsider, capability: "management" },  // staff cannot hold the management capability
      "cc-arch-01": { user: archivedMember, capability: "self" },
      ...extra,
    },
  });
}

async function cc(actor: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const h: Record<string, string> = { authorization: `Bearer ${TOKEN}`, ...headers };
  if (actor) h["x-command-center-actor"] = actor;
  if (body !== undefined) h["content-type"] = "application/json";
  const r = await app(new Request(`${ORIGIN}/api/command-center/v1${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }));
  return { status: r.status, body: await r.json() as any };
}
const key = (n: string) => `test-key-${n}-0000000000`;

beforeAll(async () => {
  await freshDb();
  sb = await brand("Fictional Plants");
  other = await brand("Other Brand");
  admin = await login(await person("admin@example.test", "Avery Admin", "administrator"));
  mgmt = await person("boss@example.test", "Morgan Manager", "management");
  lead = await person("lead@example.test", "Lena Lead", "staff", "active", [sb]);
  thao = await person("thao@example.test", "Thao Test", "staff", "active", [sb]);
  mai = await person("mai@example.test", "Mai Member", "staff", "active", [sb, other]);
  outsider = await person("seo@example.test", "Sam Seo", "staff", "active", [sb]);
  archivedMember = await person("gone@example.test", "Gail Gone", "staff", "archived", [sb]);
  Object.assign(process.env, { COMMAND_CENTER_TASKS_ENABLED: "true", COMMAND_CENTER_TASKS_TOKEN: TOKEN });
  setMapping();
});
afterAll(async () => { await closePool(); });
beforeEach(() => {
  Object.assign(process.env, { COMMAND_CENTER_TASKS_ENABLED: "true", COMMAND_CENTER_TASKS_TOKEN: TOKEN });
  delete process.env.COMMAND_CENTER_TASKS_TOKEN_NEXT; delete process.env.READONLY_API_TOKEN;
  setMapping();
});

describe("credential, switch and identity", () => {
  it("is off unless switched on, and refuses missing or wrong credentials", async () => {
    process.env.COMMAND_CENTER_TASKS_ENABLED = "false";
    expect((await cc("cc-thao-01", "GET", "/context")).status).toBe(503);
    process.env.COMMAND_CENTER_TASKS_ENABLED = "true";
    const none = await app(new Request(`${ORIGIN}/api/command-center/v1/context`, { headers: { "x-command-center-actor": "cc-thao-01" } }));
    expect(none.status).toBe(401);
    const wrong = await app(new Request(`${ORIGIN}/api/command-center/v1/context`, { headers: { authorization: `Bearer ${"x".repeat(40)}`, "x-command-center-actor": "cc-thao-01" } }));
    expect(wrong.status).toBe(401);
  });
  it("fails closed when the token equals another secret or the mapping is malformed", async () => {
    process.env.READONLY_API_TOKEN = TOKEN;
    expect((await cc("cc-thao-01", "GET", "/context")).body.error.code).toBe("integration_misconfigured");
    delete process.env.READONLY_API_TOKEN;
    process.env.COMMAND_CENTER_TASK_ACTORS = "{\"members\":[\"not-an-id\"],\"actors\":{}}";
    expect((await cc("cc-thao-01", "GET", "/context")).status).toBe(503);
  });
  it("never accepts a browser session instead of the credential", async () => {
    const r = await app(new Request(`${ORIGIN}/api/command-center/v1/context`, { headers: { cookie: admin.cookie, "x-command-center-actor": "cc-thao-01" } }));
    expect(r.status).toBe(401);
  });
  it("refuses unmapped accounts, archived people and roles that do not fit the capability", async () => {
    expect((await cc("cc-unknown", "GET", "/context")).body.error.code).toBe("actor_not_mapped");
    expect((await cc(null, "GET", "/context")).body.error.code).toBe("actor_not_mapped");
    expect((await cc("cc-out-001", "GET", "/context")).body.error.code).toBe("actor_not_permitted");
    expect((await cc("cc-mgmt-st", "GET", "/context")).body.error.code).toBe("actor_not_permitted");
    expect((await cc("cc-arch-01", "GET", "/context")).body.error.code).toBe("actor_not_permitted");
  });
  it("context: Thao sees only herself; management sees the active Marketing team", async () => {
    const t = await cc("cc-thao-01", "GET", "/context");
    expect(t.status).toBe(200);
    expect(t.body.actor).toMatchObject({ user_id: thao, capability: "self" });
    expect(t.body.members.map((m: any) => m.id)).toEqual([thao]);
    expect(t.body.can).toEqual({ create: false, edit: true, reassign: false, complete: true });
    const m = await cc("cc-mgmt-01", "GET", "/context");
    expect(m.body.members.map((x: any) => x.name)).toEqual(["Lena Lead", "Mai Member", "Thao Test"]); // archived member left out
    expect(m.body.members.find((x: any) => x.id === mai).brands.map((b: any) => b.name)).toEqual(["Fictional Plants", "Other Brand"]);
  });
});

describe("creating Marketing tasks", () => {
  it("the Marketing lead creates a task for Thao; a retried request returns the same task", async () => {
    const body = { title: "Write the December newsletter", brand_id: sb, assignee_id: thao, due_date: "2030-01-10" };
    const a = await cc("cc-lead-01", "POST", "/tasks", body, { "idempotency-key": key("lead1") });
    expect(a.status).toBe(201);
    expect(a.body.task).toMatchObject({ title: body.title, assignee: { id: thao }, due_date: "2030-01-10", actions: { edit: true, reassign: true, complete: false } });
    const b = await cc("cc-lead-01", "POST", "/tasks", body, { "idempotency-key": key("lead1") });
    expect(b.status).toBe(200);
    expect(b.body).toMatchObject({ id: a.body.id, replay: true });
    expect((await q("select count(*)::int n from tasks where title = $1", [body.title]))[0].n).toBe(1);
    const h = await q("select actor_id, action from task_history where task_id = $1", [a.body.id]);
    expect(h).toEqual([{ actor_id: lead, action: "created" }]);
    const au = await q("select actor_id, actor_label, action, details from audit_events where target_id = $1", [a.body.id]);
    expect(au).toHaveLength(1);
    expect(au[0]).toMatchObject({ actor_id: lead, actor_label: "command_center", action: "cc_task_created", details: { command_center_account: "cc-lead-01", capability: "marketing_lead" } });
  });
  it("concurrent retries with one key create one task", async () => {
    const body = { title: "Concurrent creation", brand_id: sb, assignee_id: mai };
    const rs = await Promise.all([1, 2, 3, 4].map(() => cc("cc-mgmt-01", "POST", "/tasks", body, { "idempotency-key": key("race") })));
    expect(new Set(rs.map((r) => r.body.id)).size).toBe(1);
    expect(rs.filter((r) => r.status === 201)).toHaveLength(1);
    expect((await q("select count(*)::int n from tasks where title = $1", [body.title]))[0].n).toBe(1);
  });
  it("a reused key with a different request is refused", async () => {
    await cc("cc-lead-01", "POST", "/tasks", { title: "First", brand_id: sb, assignee_id: thao }, { "idempotency-key": key("reuse") });
    const r = await cc("cc-lead-01", "POST", "/tasks", { title: "Second", brand_id: sb, assignee_id: thao }, { "idempotency-key": key("reuse") });
    expect(r.status).toBe(409);
    expect((await q("select count(*)::int n from tasks where title = 'Second'"))[0].n).toBe(0);
  });
  it("requires a key; refuses non-Marketing assignees, Thao creating, and the editor's own rules still apply", async () => {
    expect((await cc("cc-lead-01", "POST", "/tasks", { title: "No key", brand_id: sb, assignee_id: thao })).status).toBe(400);
    expect((await cc("cc-lead-01", "POST", "/tasks", { title: "To SEO", brand_id: sb, assignee_id: outsider }, { "idempotency-key": key("seo") })).status).toBe(403);
    expect((await cc("cc-thao-01", "POST", "/tasks", { title: "Mine", brand_id: sb, assignee_id: thao }, { "idempotency-key": key("thao") })).status).toBe(403);
    // Thao has no access to the other brand: the editor's assignability rule refuses it.
    expect((await cc("cc-mgmt-01", "POST", "/tasks", { title: "Wrong brand", brand_id: other, assignee_id: thao }, { "idempotency-key": key("brand") })).body.error.code).toBe("assignee_lacks_brand_access");
    // Body fields cannot name an actor or role.
    expect((await cc("cc-lead-01", "POST", "/tasks", { title: "Spoof", brand_id: sb, assignee_id: thao, creator_id: mgmt }, { "idempotency-key": key("spoof") })).status).toBe(400);
    expect((await q("select count(*)::int n from tasks where title in ('No key','To SEO','Mine','Wrong brand','Spoof')"))[0].n).toBe(0);
  });
});

describe("Thao's own tasks", () => {
  let mine: any, notMine: any;
  beforeEach(async () => {
    mine = (await cc("cc-lead-01", "POST", "/tasks", { title: "Thao task " + Math.random(), brand_id: sb, assignee_id: thao, due_date: "2030-02-01" }, { "idempotency-key": key("m" + Math.random().toString(36).slice(2, 10)) })).body.task;
    notMine = (await cc("cc-lead-01", "POST", "/tasks", { title: "Mai task " + Math.random(), brand_id: sb, assignee_id: mai }, { "idempotency-key": key("n" + Math.random().toString(36).slice(2, 10)) })).body.task;
  });
  it("edits her task, changes the deadline and marks it done and not done", async () => {
    const e = await cc("cc-thao-01", "PATCH", `/tasks/${mine.id}`, { version: mine.version, due_date: "2030-02-15", title: "Renamed by Thao" });
    expect(e.status).toBe(200);
    expect(e.body.task).toMatchObject({ due_date: "2030-02-15", title: "Renamed by Thao", actions: { edit: true, complete: true, reassign: false } });
    const d = await cc("cc-thao-01", "POST", `/tasks/${mine.id}/completion`, { done: true, version: e.body.task.version });
    expect(d.body.task.status).toBe("done");
    const u = await cc("cc-thao-01", "POST", `/tasks/${mine.id}/completion`, { done: false, version: d.body.task.version });
    expect(u.body.task.status).toBe("open");
    const h = await q("select actor_id, action from task_history where task_id = $1 order by id", [mine.id]);
    expect(h.map((x) => x.action)).toEqual(["created", "edited", "completed", "reopened"]);
    expect(h.slice(1).every((x) => x.actor_id === thao)).toBe(true);
  });
  it("cannot read or change someone else's task by changing the id", async () => {
    expect((await cc("cc-thao-01", "GET", `/tasks/${notMine.id}`)).status).toBe(404);
    expect((await cc("cc-thao-01", "PATCH", `/tasks/${notMine.id}`, { version: notMine.version, due_date: "2031-01-01" })).status).toBe(404);
    expect((await cc("cc-thao-01", "POST", `/tasks/${notMine.id}/completion`, { done: true, version: notMine.version })).status).toBe(404);
    expect((await q("select due_date, completed_on from tasks where id = $1", [notMine.id]))[0]).toEqual({ due_date: null, completed_on: null });
  });
  it("cannot reassign, delete or change brand", async () => {
    expect((await cc("cc-thao-01", "PATCH", `/tasks/${mine.id}`, { version: mine.version, assignee_id: mai })).status).toBe(400);
    expect((await cc("cc-thao-01", "PATCH", `/tasks/${mine.id}`, { version: mine.version, brand_id: other })).status).toBe(400);
    expect((await cc("cc-thao-01", "DELETE", `/tasks/${mine.id}`)).status).toBe(405);
    expect((await q("select assignee_id, deleted_at from tasks where id = $1", [mine.id]))[0]).toEqual({ assignee_id: thao, deleted_at: null });
  });
  it("a stale version is refused instead of overwriting another change", async () => {
    const lead1 = await cc("cc-lead-01", "PATCH", `/tasks/${mine.id}`, { version: mine.version, title: "Lead's title" });
    expect(lead1.status).toBe(200);
    const stale = await cc("cc-thao-01", "PATCH", `/tasks/${mine.id}`, { version: mine.version, title: "Thao's title" });
    expect(stale.status).toBe(409);
    expect((await q("select title from tasks where id = $1", [mine.id]))[0].title).toBe("Lead's title");
  });
  it("reassignment removes her access at once", async () => {
    const r = await cc("cc-lead-01", "PATCH", `/tasks/${mine.id}`, { version: mine.version, assignee_id: mai });
    expect(r.status).toBe(200);
    expect(r.body.task.assignee.id).toBe(mai);
    expect((await cc("cc-thao-01", "GET", `/tasks/${mine.id}`)).status).toBe(404);
    expect((await cc("cc-thao-01", "PATCH", `/tasks/${mine.id}`, { version: r.body.task.version, due_date: "2031-01-01" })).status).toBe(404);
    expect((await cc("cc-mai-001", "GET", `/tasks/${mine.id}`)).status).toBe(200);
    const au = await q("select action from audit_events where target_id = $1 order by id", [mine.id]);
    expect(au.map((x) => x.action)).toContain("cc_task_reassigned");
  });
  it("completes one occurrence of her repeating task", async () => {
    const rep = (await cc("cc-lead-01", "POST", "/tasks", { title: "Daily stories", brand_id: sb, assignee_id: thao, type: "routine", due_date: "2026-01-01", recurrence: "daily" }, { "idempotency-key": key("daily") })).body.task;
    const occ = rep.occurrence.date;
    const d = await cc("cc-thao-01", "POST", `/tasks/${rep.id}/completion`, { done: true, occurrence_date: occ });
    expect(d.status).toBe(200);
    expect((await q("select count(*)::int n from task_occurrences where task_id = $1 and occurrence_date = $2", [rep.id, occ]))[0].n).toBe(1);
  });
});

describe("management and the Marketing lead", () => {
  it("edit and reassign only Marketing tasks, only to Marketing members, and do not complete", async () => {
    const seoTask = await task(admin, { title: "SEO only", brand_id: sb, assignee_id: outsider });
    expect((await cc("cc-lead-01", "GET", `/tasks/${seoTask.id}`)).status).toBe(404);
    expect((await cc("cc-mgmt-01", "PATCH", `/tasks/${seoTask.id}`, { version: seoTask.version, assignee_id: thao })).status).toBe(404);
    const t = (await cc("cc-mgmt-01", "POST", "/tasks", { title: "Plan the launch", brand_id: sb, assignee_id: lead }, { "idempotency-key": key("mg1") })).body.task;
    expect((await cc("cc-mgmt-01", "PATCH", `/tasks/${t.id}`, { version: t.version, assignee_id: outsider })).status).toBe(403);
    expect((await q("select assignee_id from tasks where id = $1", [t.id]))[0].assignee_id).toBe(lead);
    const r = await cc("cc-mgmt-01", "PATCH", `/tasks/${t.id}`, { version: t.version, assignee_id: thao, due_date: "2030-03-01" });
    expect(r.status).toBe(200);
    expect(r.body.task).toMatchObject({ assignee: { id: thao }, due_date: "2030-03-01" });
    expect((await cc("cc-mgmt-01", "POST", `/tasks/${t.id}/completion`, { done: true, version: r.body.task.version })).status).toBe(403);
    const h = await q("select actor_id, action from task_history where task_id = $1 order by id", [t.id]);
    expect(h.map((x) => [x.actor_id, x.action])).toEqual([[mgmt, "created"], [mgmt, "reassigned"]]);
  });
  it("a task reassigned out of Marketing in Task Tracker is no longer reachable", async () => {
    const t = (await cc("cc-lead-01", "POST", "/tasks", { title: "Moves out", brand_id: sb, assignee_id: mai }, { "idempotency-key": key("out") })).body.task;
    const moved = await (await import("./helpers")).call(admin, "PATCH", `/tasks/${t.id}`, { version: t.version, assignee_id: outsider });
    expect(moved.status).toBe(200);
    expect((await cc("cc-lead-01", "PATCH", `/tasks/${t.id}`, { version: moved.body.task.version, title: "x" })).status).toBe(404);
  });
});

describe("actor-scoped task list (live permissions, nothing cached)", () => {
  it("Thao lists only her own current tasks; done tasks only when asked", async () => {
    const a = (await cc("cc-lead-01", "POST", "/tasks", { title: "List: Thao open", brand_id: sb, assignee_id: thao }, { "idempotency-key": key("l1") })).body.task;
    const b = (await cc("cc-lead-01", "POST", "/tasks", { title: "List: Mai open", brand_id: sb, assignee_id: mai }, { "idempotency-key": key("l2") })).body.task;
    const l = await cc("cc-thao-01", "GET", "/tasks");
    expect(l.status).toBe(200);
    const ids = l.body.tasks.map((t: any) => t.id);
    expect(ids).toContain(a.id);
    expect(ids).not.toContain(b.id);
    expect(l.body.tasks.every((t: any) => t.assignee.id === thao && t.status !== "done")).toBe(true);
    await cc("cc-thao-01", "POST", `/tasks/${a.id}/completion`, { done: true, version: a.version });
    expect((await cc("cc-thao-01", "GET", "/tasks")).body.tasks.map((t: any) => t.id)).not.toContain(a.id);
    expect((await cc("cc-thao-01", "GET", "/tasks?include_done=1")).body.tasks.map((t: any) => t.id)).toContain(a.id);
  });
  it("revoking Thao's brand access removes her tasks from the list and detail at once, and restoring it brings them back", async () => {
    const t = (await cc("cc-lead-01", "POST", "/tasks", { title: "List: brand access", brand_id: sb, assignee_id: thao }, { "idempotency-key": key("l3") })).body.task;
    expect((await cc("cc-thao-01", "GET", "/tasks")).body.tasks.map((x: any) => x.id)).toContain(t.id);
    await q("delete from user_brand_access where user_id = $1 and brand_id = $2", [thao, sb]);
    try {
      expect((await cc("cc-thao-01", "GET", "/tasks")).body.tasks.map((x: any) => x.id)).not.toContain(t.id);
      expect((await cc("cc-thao-01", "GET", `/tasks/${t.id}`)).status).toBe(404);
      expect((await cc("cc-thao-01", "PATCH", `/tasks/${t.id}`, { version: t.version, due_date: "2031-01-01" })).status).toBe(404);
    } finally {
      await q("insert into user_brand_access (user_id, brand_id) values ($1,$2)", [thao, sb]);
    }
    expect((await cc("cc-thao-01", "GET", "/tasks")).body.tasks.map((x: any) => x.id)).toContain(t.id);
  });
  it("a reassigned task leaves Thao's list at once", async () => {
    const t = (await cc("cc-lead-01", "POST", "/tasks", { title: "List: reassigned", brand_id: sb, assignee_id: thao }, { "idempotency-key": key("l4") })).body.task;
    await cc("cc-lead-01", "PATCH", `/tasks/${t.id}`, { version: t.version, assignee_id: mai });
    expect((await cc("cc-thao-01", "GET", "/tasks")).body.tasks.map((x: any) => x.id)).not.toContain(t.id);
  });
  it("the Marketing lead stays within the brands their own account can access; management sees every brand", async () => {
    // The lead has Fictional Plants only; Mai also has Other Brand.
    expect((await cc("cc-lead-01", "POST", "/tasks", { title: "Lead other brand", brand_id: other, assignee_id: mai }, { "idempotency-key": key("l5") })).status).toBe(403);
    const m = await cc("cc-mgmt-01", "POST", "/tasks", { title: "Mgmt other brand", brand_id: other, assignee_id: mai }, { "idempotency-key": key("l6") });
    expect(m.status).toBe(201);
    expect((await cc("cc-lead-01", "GET", "/tasks")).body.tasks.map((x: any) => x.id)).not.toContain(m.body.id);
    expect((await cc("cc-lead-01", "GET", `/tasks/${m.body.id}`)).status).toBe(404);
    expect((await cc("cc-lead-01", "PATCH", `/tasks/${m.body.id}`, { version: m.body.task.version, title: "x" })).status).toBe(404);
    expect((await cc("cc-mgmt-01", "GET", "/tasks")).body.tasks.map((x: any) => x.id)).toContain(m.body.id);
    const ctx = await cc("cc-lead-01", "GET", "/context");
    expect(ctx.body.members.find((x: any) => x.id === mai).brands.map((b: any) => b.name)).toEqual(["Fictional Plants"]);
  });
  it("lists never include non-Marketing tasks", async () => {
    const seoTask = await task(admin, { title: "List: SEO", brand_id: sb, assignee_id: outsider });
    for (const who of ["cc-mgmt-01", "cc-lead-01", "cc-thao-01"])
      expect((await cc(who, "GET", "/tasks")).body.tasks.map((x: any) => x.id)).not.toContain(seoTask.id);
  });
});

describe("completed-work feed for Command Center Log work", () => {
  const feed = (qs: string) => cc(null, "GET", `/work-log?${qs}`);
  const head = async () => { let c = ""; for (;;) { const r = await feed(`after=${c}&limit=1000`); c = r.body.next_after; if (!r.body.has_more) return c; } };
  let thaoCookie: Who;
  beforeAll(async () => { thaoCookie = await login(thao); });

  it("needs the credential only (no actor), is read-only and off when switched off", async () => {
    expect((await cc(null, "GET", "/work-log?after=")).status).toBe(200);
    const none = await app(new Request(`${ORIGIN}/api/command-center/v1/work-log?after=`));
    expect(none.status).toBe(401);
    expect((await cc(null, "POST", "/work-log?after=", {})).status).toBe(405);
    expect((await cc(null, "GET", "/work-log?after=12")).status).toBe(400);
    expect((await cc(null, "GET", "/work-log?from=2026-12-01&page=x")).status).toBe(400);
    process.env.COMMAND_CENTER_TASKS_ENABLED = "false";
    expect((await cc(null, "GET", "/work-log?after=")).status).toBe(503);
  });

  it("a completion made directly in Task Tracker appears once, keyed by task id; reopening and completing again update the same key", async () => {
    const start = await head();
    const t = await task(admin, { title: "Feed: direct completion", brand_id: sb, assignee_id: thao });
    const d = await call(thaoCookie, "POST", `/tasks/${t.id}/completion`, { done: true, version: t.version });
    expect(d.status).toBe(200);
    const a = await feed(`after=${start}`);
    const mine = a.body.items.filter((i: any) => i.task_id === t.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ key: t.id, occurrence_date: null, in_scope: true, done: true, title: "Feed: direct completion", owner_id: thao,
      url: expect.stringMatching(new RegExp(`/#/tasks/${t.id}$`)) });
    expect(mine[0].completed_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // the same cursor again gives the same answer (retries are safe); the next cursor gives nothing new
    expect((await feed(`after=${start}`)).body.items.filter((i: any) => i.task_id === t.id)).toEqual(mine);
    expect((await feed(`after=${a.body.next_after}`)).body.items.filter((i: any) => i.task_id === t.id)).toEqual([]);
    const r = await call(thaoCookie, "POST", `/tasks/${t.id}/completion`, { done: false, version: d.body.task.version });
    const b = await feed(`after=${a.body.next_after}`);
    expect(b.body.items.filter((i: any) => i.task_id === t.id)).toEqual([expect.objectContaining({ key: t.id, in_scope: true, done: false, completed_on: null })]);
    await call(thaoCookie, "POST", `/tasks/${t.id}/completion`, { done: true, version: r.body.task.version });
    const c = await feed(`after=${b.body.next_after}`);
    expect(c.body.items.filter((i: any) => i.task_id === t.id)).toEqual([expect.objectContaining({ key: t.id, done: true })]);
  });

  it("a change committed late, with a lower row id, is never skipped: the cursor waits for running transactions", async () => {
    const start = await head();
    const slow = await task(admin, { title: "Feed: slow reopening", brand_id: sb, assignee_id: thao });
    const slowDone = await call(thaoCookie, "POST", `/tasks/${slow.id}/completion`, { done: true, version: slow.version });
    const fast = await task(admin, { title: "Feed: fast completion", brand_id: sb, assignee_id: thao });
    const mid = await head();
    // Transaction A writes a history row for "slow" first (lower id) but does not commit yet. (It writes history only:
    // task updates queue on the reporting trigger's counter row, so they cannot interleave like this.)
    const pg = (await import("pg")).default;
    const a = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL }); await a.connect(); // a separate writer, outside the app's pool
    try {
      await a.query("begin");
      await a.query("insert into task_history (task_id, actor_id, action) values ($1,$2,'reopened')", [slow.id, thao]);
      const aRow = (await a.query("select max(id)::text id from task_history")).rows[0].id;
      // Transaction B completes "fast" and commits (higher id).
      const fd = await call(thaoCookie, "POST", `/tasks/${fast.id}/completion`, { done: true, version: fast.version });
      expect(fd.status).toBe(200);
      const fastRow = (await q("select max(id)::text id from task_history where task_id = $1", [fast.id]))[0].id;
      expect(BigInt(aRow)).toBeLessThan(BigInt(fastRow)); // A's row has the lower id but commits later
      const held = await feed(`after=${mid}`);
      expect(held.body.items.map((i: any) => i.task_id)).not.toContain(fast.id); // held behind the running transaction
      expect(held.body.items.map((i: any) => i.task_id)).not.toContain(slow.id);
      await a.query("commit");
      const after = await feed(`after=${held.body.next_after}`);
      expect(after.body.items.find((i: any) => i.task_id === slow.id)).toMatchObject({ in_scope: true, key: slow.id });
      expect(after.body.items.find((i: any) => i.task_id === fast.id)).toMatchObject({ done: true });
    } finally { await a.end(); }
    expect(slowDone.status).toBe(200);
    expect(start).toBeTruthy();
  });

  it("each occurrence of a repeating task is its own key (task id + occurrence date)", async () => {
    const start = await head();
    const rep = await task(admin, { title: "Feed: daily", brand_id: sb, assignee_id: thao, type: "routine", due_date: "2026-01-01", recurrence: "daily" });
    const today = (await q("select (now() at time zone 'Asia/Ho_Chi_Minh')::date::text d"))[0].d as string;
    const yest = (await q("select ((now() at time zone 'Asia/Ho_Chi_Minh')::date - 1)::text d"))[0].d as string;
    for (const d of [yest, today]) expect((await call(thaoCookie, "POST", `/tasks/${rep.id}/completion`, { done: true, occurrence_date: d })).status).toBe(200);
    const a = await feed(`after=${start}`);
    const items = a.body.items.filter((i: any) => i.task_id === rep.id);
    expect(items.map((i: any) => i.key).sort()).toEqual([`${rep.id}:${today}`, `${rep.id}:${yest}`].sort());
    expect(items.every((i: any) => i.done && i.title === "Feed: daily")).toBe(true);
    await call(thaoCookie, "POST", `/tasks/${rep.id}/completion`, { done: false, occurrence_date: yest });
    const b = await feed(`after=${a.body.next_after}`);
    expect(b.body.items.filter((i: any) => i.task_id === rep.id)).toEqual([expect.objectContaining({ key: `${rep.id}:${yest}`, done: false })]);
  });

  it("an edit of done work re-sends it with the new title", async () => {
    const t = await task(admin, { title: "Feed: before edit", brand_id: sb, assignee_id: thao });
    const d = await call(thaoCookie, "POST", `/tasks/${t.id}/completion`, { done: true, version: t.version });
    const start = await head();
    await call(admin, "PATCH", `/tasks/${t.id}`, { version: d.body.task.version, title: "Feed: after edit" });
    expect((await feed(`after=${start}`)).body.items.filter((i: any) => i.task_id === t.id)).toEqual([expect.objectContaining({ done: true, title: "Feed: after edit" })]);
  });

  it("work outside the mapped Marketing members is answered without details, also after a reassignment or deletion", async () => {
    const start = await head();
    const seo = await task(admin, { title: "Feed: SEO secret", brand_id: sb, assignee_id: outsider });
    await call(admin, "POST", `/tasks/${seo.id}/completion`, { done: true, version: seo.version });
    const moved = await task(admin, { title: "Feed: moved", brand_id: sb, assignee_id: thao });
    const md = await call(thaoCookie, "POST", `/tasks/${moved.id}/completion`, { done: true, version: moved.version });
    const gone = await task(admin, { title: "Feed: deleted", brand_id: sb, assignee_id: thao });
    await call(thaoCookie, "POST", `/tasks/${gone.id}/completion`, { done: true, version: gone.version });
    const mid = await feed(`after=${start}`);
    expect(mid.body.items.find((i: any) => i.task_id === seo.id)).toEqual({ key: seo.id, task_id: seo.id, occurrence_date: null, in_scope: false });
    expect(JSON.stringify(mid.body)).not.toContain("SEO secret");
    await call(admin, "POST", `/tasks/${moved.id}/reassign`, { assignee_id: outsider, version: md.body.task.version });
    const g = (await q("select version from tasks where id = $1", [gone.id]))[0].version;
    expect((await call(admin, "DELETE", `/tasks/${gone.id}?version=${g}`)).status).toBe(200);
    const after = await feed(`after=${mid.body.next_after}`);
    expect(after.body.items.find((i: any) => i.task_id === moved.id)).toMatchObject({ in_scope: false });
    expect(after.body.items.find((i: any) => i.task_id === gone.id)).toMatchObject({ in_scope: false });
  });

  it("reconciliation is paged in key order with no gaps between pages, and refuses long windows", async () => {
    const today = (await q("select (now() at time zone 'Asia/Ho_Chi_Minh')::date::text d"))[0].d as string;
    for (let i = 0; i < 5; i++) {
      const t = await task(admin, { title: `Feed: reconcile ${i}`, brand_id: sb, assignee_id: mai });
      await call(admin, "POST", `/tasks/${t.id}/completion`, { done: true, version: t.version });
    }
    const all = await feed(`from=${today}&limit=1000`);
    expect(all.body).toMatchObject({ mode: "reconcile", has_more: false, next_page: null, range_start: null, range_end: null });
    expect(all.body.cursor).toMatch(/^\d+\.0$/);
    const want = all.body.items.map((i: any) => i.key);
    expect(want.length).toBeGreaterThanOrEqual(5);
    expect(all.body.items.every((i: any) => i.in_scope && i.done)).toBe(true);
    // the same set, read two keys at a time
    const got: string[] = []; let page = ""; let pages = 0; let lastEnd: string | null = null;
    for (;;) {
      const r = await feed(`from=${today}&limit=2${page ? `&page=${page}` : ""}`);
      expect(r.body.range_start).toBe(page || null);
      for (const i of r.body.items) { expect(!lastEnd || i.key > lastEnd).toBe(true); expect(!r.body.range_end || i.key <= r.body.range_end).toBe(true); got.push(i.key); }
      pages++;
      if (!r.body.has_more) break;
      lastEnd = page = r.body.next_page;
    }
    expect(pages).toBeGreaterThan(1);
    expect(got).toEqual(want);
    expect((await cc(null, "GET", "/work-log?from=2020-01-01")).status).toBe(400);
  });
});
