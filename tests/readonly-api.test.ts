// Read-only API for the management dashboard: credential, read-only behaviour, field allowlists and parity with the
// app's own Management view. All people, brands and records are fictional.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { freshDb, q, call, person, brand, login, task, app, ORIGIN, closePool, type Who } from "./helpers";
import { _setClockForTests } from "../shared/dates";

const TOKEN = "synthetic-readonly-token-aaaaaaaaaaaaaaaaaaaa";
let admin: Who, staff: Who, mgmt: Who, SB: string, OTHER: string, oneTime: any, routine: any;
const ro = (path: string, token: string | null = TOKEN, init: RequestInit = {}) =>
  app(new Request(`${ORIGIN}/api/readonly/v1${path}`, { ...init, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.headers ?? {}) } }));
const json = async (path: string) => { const r = await ro(path); return { status: r.status, body: await r.json() as any }; };
const counts = async () => (await q(`select (select count(*) from reporting_exposures) e, (select count(*) from rate_limits) r, (select count(*) from audit_events) a,
  (select count(*) from sessions) s, (select count(*) from tasks) t, (select count(*) from task_occurrences) o, (select max(updated_at) from tasks) u`))[0];

beforeAll(async () => {
  await freshDb();
  Object.assign(process.env, { READONLY_API_ENABLED: "true", READONLY_API_TOKEN: TOKEN,
    READONLY_API_DATASETS: "brands,tasks,summary,kpi-scorecards,kpi-owners" });
  _setClockForTests(() => Date.parse("2026-11-10T03:00:00Z"));
  SB = await brand("Alpha Plants"); OTHER = await brand("Beta Prints");
  admin = await login(await person("admin@example.test", "Ada Admin", "administrator"));
  staff = await login(await person("sam@example.test", "Sam Staff", "staff", "active", [SB, OTHER]));
  mgmt = await login(await person("mia@example.test", "Mia Management", "management"));
  oneTime = await task(admin, { title: "Synthetic one-time", brand_id: SB, assignee_id: staff.id, due_date: "2026-11-12", note: "SYNTHETIC PRIVATE NOTE" });
  routine = await task(admin, { title: "Synthetic weekly", brand_id: OTHER, assignee_id: staff.id, type: "routine", due_date: "2026-11-03", recurrence: "weekly", recurrence_days: [2] });
  await call(staff, "POST", `/tasks/${oneTime.id}/completion`, { done: true, version: oneTime.version });
});
afterAll(async () => { _setClockForTests(null); delete process.env.READONLY_API_ENABLED; delete process.env.READONLY_API_TOKEN; await closePool(); });

describe("credential", () => {
  it("fails closed when switched off or not configured", async () => {
    process.env.READONLY_API_ENABLED = "false";
    expect((await ro("/datasets/brands")).status).toBe(503);
    process.env.READONLY_API_ENABLED = "true";
    const t = process.env.READONLY_API_TOKEN; delete process.env.READONLY_API_TOKEN;
    expect((await ro("/datasets/brands", t!)).status).toBe(503);
    process.env.READONLY_API_TOKEN = t;
  });
  it("rejects missing, wrong and other-app credentials, sessions and the app secret", async () => {
    expect((await ro("/datasets/brands", null)).status).toBe(401);
    expect((await ro("/datasets/brands", "synthetic-readonly-token-for-another-app-000000")).status).toBe(401);
    expect((await ro("/datasets/brands", null, { headers: { cookie: mgmt.cookie } })).status).toBe(401);
    expect((await ro("/datasets/brands", process.env.APP_SECRET!)).status).toBe(401);
  });
  it("a revoked (replaced) token stops working", async () => {
    process.env.READONLY_API_TOKEN = "synthetic-readonly-token-rotated-bbbbbbbbbbbbbb";
    expect((await ro("/datasets/brands")).status).toBe(401);
    process.env.READONLY_API_TOKEN = TOKEN;
  });
  it("cannot write or reach other routes", async () => {
    for (const m of ["POST", "PATCH", "DELETE"]) expect((await ro(`/datasets/tasks/${oneTime.id}`, TOKEN, { method: m })).status).toBe(405);
    const r = await app(new Request(`${ORIGIN}/api/tasks`, { headers: { authorization: `Bearer ${TOKEN}` } }));
    expect(r.status).toBe(401);
    const w = await app(new Request(`${ORIGIN}/api/tasks`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, origin: ORIGIN, "content-type": "application/json" }, body: "{}" }));
    expect([401, 403]).toContain(w.status);
  });
});

describe("datasets", () => {
  it("reads write nothing (no exposures, rate-limit rows, audit, sessions or task changes)", async () => {
    const before = await counts();
    for (const p of ["/datasets/brands", "/datasets/tasks", `/datasets/tasks/${oneTime.id}`, "/datasets/summary?from=2026-11-01&to=2026-11-30", "/datasets/kpi-owners"]) expect((await ro(p)).status).toBe(200);
    expect(await counts()).toEqual(before);
  });
  it("tasks match the app's Management view and omit private fields", async () => {
    const mine = await call(mgmt, "GET", "/tasks");
    const { body } = await json("/datasets/tasks");
    expect(body.pagination.total).toBe(mine.body.total);
    expect(body.data.map((t: any) => [t.id, t.status])).toEqual(mine.body.items.map((t: any) => [t.id, t.status]));
    expect(JSON.stringify(body)).not.toContain("SYNTHETIC PRIVATE NOTE");
    expect(JSON.stringify(body)).not.toContain("@example.test");
    expect(Object.keys(body.data[0]).sort()).toEqual(["assignee", "brand", "completed_on", "created_on", "current_occurrence", "due_date", "id", "kpi", "open_url", "overdue", "recurrence", "recurrence_days", "recurrence_until", "schedule", "status", "title", "type"]);
    expect(body.timezone).toBe("Asia/Ho_Chi_Minh");
  });
  it("pagination and filters", async () => {
    const p1 = (await json("/datasets/tasks?limit=1")).body;
    expect(p1.data).toHaveLength(1); expect(p1.pagination.has_more).toBe(true);
    const p2 = (await json(`/datasets/tasks?limit=1&cursor=${p1.pagination.next_cursor}`)).body;
    expect(p2.data[0].id).not.toBe(p1.data[0].id); expect(p2.pagination.has_more).toBe(false);
    expect((await json(`/datasets/tasks?brand=${OTHER}`)).body.data.map((t: any) => t.id)).toEqual([routine.id]);
    expect((await ro("/datasets/tasks?limit=500")).status).toBe(400);
    expect((await ro("/datasets/tasks?nope=1")).status).toBe(400);
  });
  it("summary matches the app's own counting for the same period", async () => {
    const app_ = (await call(mgmt, "GET", "/summaries?period=custom&from=2026-11-01&to=2026-11-30")).body;
    const { body } = await json("/datasets/summary?from=2026-11-01&to=2026-11-30");
    expect(body.data.done).toBe(app_.done); expect(body.data.pending).toBe(app_.pending);
    expect(body.data.by_person.map((p: any) => [p.id, p.done, p.pending])).toEqual(app_.by_person.map((p: any) => [p.id, p.done, p.pending]));
    expect(body.period).toEqual({ from: "2026-11-01", to: "2026-11-30", label: "custom" });
  });
  it("detail, unknown record and brands", async () => {
    const d = (await json(`/datasets/tasks/${oneTime.id}`)).body;
    expect(d.data.status).toBe("done"); expect(d.data.ownership[0].assignee.name).toBe("Sam Staff");
    expect((await ro("/datasets/tasks/00000000-0000-4000-8000-000000000000")).status).toBe(404);
    expect((await json("/datasets/brands")).body.data.map((b: any) => b.name).sort()).toEqual(["Alpha Plants", "Beta Prints"]);
    expect((await ro("/datasets/kpi-scorecards")).status).toBe(400);
  });

  it("KPI scorecards and owners stay off until READONLY_API_DATASETS names them", async () => {
    const saved = process.env.READONLY_API_DATASETS;
    try {
      delete process.env.READONLY_API_DATASETS;
      for (const p of ["/datasets/kpi-scorecards", "/datasets/kpi-owners"]) {
        const r = await ro(p);
        expect(r.status).toBe(403); expect(((await r.json()) as any).error.code).toBe("dataset_disabled");
      }
      expect((await ro("/datasets/tasks")).status).toBe(200);
      const meta: any = await (await ro("")).json();
      expect(meta.data.datasets.filter((d: any) => !d.enabled).map((d: any) => d.name)).toEqual(["kpi-scorecards", "kpi-owners"]);
    } finally { process.env.READONLY_API_DATASETS = saved; }
  });
});
