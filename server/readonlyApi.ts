// Read-only API for the management dashboard's server (contract v1; core in server/readonly-api.mjs).
//
//   GET /api/readonly/v1[/datasets/:name[/:id]]   Authorization: Bearer <READONLY_API_TOKEN>
//
// Separate from the marketing-dashboard reporting endpoint (/api/reporting/v1/tasks), which records exposures and
// credential use while it reads. This path writes nothing: it runs the app's own GET route handlers (the same
// queries, filters, effective-dated ownership and counting rules the UI uses) as a view-only Management session,
// then returns allowlisted fields. Notes, emails, creators, Slack details, permissions and audit history are never
// returned. Management is already view-only in this app (the router refuses to register any mutation for it), and
// only GET handlers listed below are reachable.
import { buildRouter } from "./app";
import type { Session } from "./auth";
import { HttpError } from "./http";
import { appOrigin } from "./config";
import { connectionLost, withReadonlyScope, ReadonlyAbandoned } from "./db";
import { createReadonlyApi, ApiError, invalid, notFound, unavailable, encodeCursor, type Ctx } from "./readonly-api.mjs";

export const READONLY_APP = { id: "sb-task-tracker", name: "Task Tracker", url: "https://sb-task-tracker.netlify.app/",
  notes: ["Task notes, emails, creators, Slack details and history are not returned.", "Dates use Vietnam time (Asia/Ho_Chi_Minh)."] };
const TZ = "Asia/Ho_Chi_Minh";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A view-only Management reader that is not a person and has no session row. */
export const READONLY_SESSION: Session = Object.freeze({
  sessionId: "readonly-integration", userId: "00000000-0000-0000-0000-000000000000", email: "", displayName: "Read-only integration",
  role: "management", brandIds: new Set<string>(), allBrands: true,
}) as Session;

let router: ReturnType<typeof buildRouter> | null = null;
/** Runs one of the app's own GET handlers as the view-only reader. */
async function viaRoute(path: string, params: Record<string, string | undefined>): Promise<any> {
  const url = new URL(`https://readonly.invalid/api${path}`);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, v);
  router ??= buildRouter();
  const found = router.match("GET", path);
  if (!found || found === "method" || !found.route.roles.includes("management")) throw notFound();
  try {
    const out = await found.route.h({ req: new Request(url, { method: "GET" }), url, params: found.params, session: READONLY_SESSION });
    if (out instanceof Response) throw new Error("unexpected response");
    return out;
  } catch (e) {
    if ((e as any)?.code === "57014" || e instanceof ReadonlyAbandoned) throw e; // timeouts: reported as 504 by inReadonlyScope
    if (e instanceof ApiError) throw e;
    if (e instanceof HttpError) {
      if (e.status === 400 || e.status === 422) throw invalid(e.message);
      if (e.status === 404) throw notFound();
      if (e.status === 503) throw unavailable();
    }
    if (connectionLost(e) || /DATABASE_URL|ECONNREFUSED|timeout/i.test(String((e as any)?.message))) throw unavailable("The database could not be read.");
    throw e;
  }
}

const person = (p: any) => (p ? { id: p.id ?? null, name: p.name ?? null, archived: !!p.archived } : null);
function task(t: any) {
  return {
    id: t.id, title: t.title, type: t.type,
    brand: t.brand ? { id: t.brand.id, name: t.brand.name, archived: !!t.brand.archived } : null,
    assignee: person(t.assignee),
    due_date: t.due_date ?? null, recurrence: t.recurrence ?? null, recurrence_days: t.recurrence_days ?? null, recurrence_until: t.recurrence_until ?? null,
    schedule: t.schedule ?? null, status: t.status, overdue: !!t.overdue, completed_on: t.completed_on ?? null, created_on: t.operational_date ?? null,
    kpi: t.kpi ? { id: t.kpi.id, metric: t.kpi.metric, sub_metric: t.kpi.sub_metric ?? null, archived: !!t.kpi.archived } : null,
    current_occurrence: t.occurrence ? { date: t.occurrence.date ?? null, done: !!t.occurrence.done, overdue: !!t.occurrence.overdue, owner: person(t.occurrence.owner) } : null,
    open_url: `${safeOrigin()}/#/tasks/${t.id}`,
  };
}
function safeOrigin() { try { return appOrigin(); } catch { return READONLY_APP.url.replace(/\/$/, ""); } }
const counts = (c: any) => ({ done: c.done, pending: c.pending, routine: { done: c.routine?.done, pending: c.routine?.pending }, one_time: { done: c.one_time?.done, pending: c.one_time?.pending } });

/**
 * Every dataset read runs inside withReadonlyScope (server/db.ts): one connection, a READ ONLY transaction and a
 * statement timeout, so the database refuses writes and stops slow statements even after the API stops waiting.
 */
function inReadonlyScope(datasets: Record<string, any>): Record<string, any> {
  const run = async (fn: () => Promise<any>, signal?: AbortSignal) => {
    try { return await withReadonlyScope(fn, signal); } catch (e: any) {
      if (e instanceof ReadonlyAbandoned || e?.code === "57014") throw new ApiError(504, "source_timeout", "The source did not answer in time.");
      throw e;
    }
  };
  for (const d of Object.values(datasets)) {
    const list = d.list, detail = d.detail;
    d.list = (ctx: Ctx) => run(() => list(ctx), ctx.signal);
    if (detail) d.detail = (ctx: Ctx, id: string) => run(() => detail(ctx, id), ctx.signal);
  }
  return datasets;
}

export const readonlyHandler = createReadonlyApi({
  app: READONLY_APP,
  otherSecrets: ["APP_SECRET", "GOOGLE_CLIENT_SECRET"],
  maxConcurrent: 1, // one read-only database read per instance: the pool is small and the app comes first
  datasets: inReadonlyScope({
    brands: {
      description: "Brands (active and archived).", pollMinutes: 1440, cacheMs: 60_000, timezone: TZ, query: {},
      list: async () => {
        const out = await viaRoute("/brands", { include_archived: "1" });
        return { data: out.items.map((b: any) => ({ id: b.id, name: b.display_name, color: b.color ?? null, archived: b.status === "archived" })) };
      },
    },
    tasks: {
      description: "Tasks with their current status, newest first, as listed in the app. Recurring tasks show their current occurrence.",
      pollMinutes: 30, cacheMs: 30_000, timezone: TZ,
      query: {
        params: { brand: { re: /^(all|unassigned|[0-9a-f-]{36})$/ }, brand_status: { values: ["active", "archived", "all"] }, person: { re: /^(all|[0-9a-f-]{36})$/ }, type: { values: ["all", "routine", "adhoc", "video"] } },
        page: { default: 100, max: 200 },
      },
      list: async ({ query }: Ctx) => {
        const offset = query.cursor ? Number(query.cursor.o) : 0;
        if (!Number.isInteger(offset) || offset < 0 || offset > 100_000) throw invalid("Invalid cursor.");
        const out = await viaRoute("/tasks", { ...query.filters, limit: String(query.limit), offset: String(offset) });
        const next = offset + query.limit! < out.total ? encodeCursor({ o: offset + query.limit! }) : null;
        return { data: out.items.map(task), pagination: { limit: query.limit!, next_cursor: next, has_more: !!next, total: out.total }, filters: { operational_date: out.today } };
      },
      idRe: UUID,
      detail: async (_c: Ctx, id: string) => {
        const out = await viaRoute(`/tasks/${id}`, {});
        return { data: { ...task(out.task), ownership: (out.assignments ?? []).map((a: any) => ({ from: a.effective_from, assignee: { id: a.assignee_id, name: a.assignee_name, archived: !!a.archived } })) } };
      },
    },
    summary: {
      description: "Done and pending work for a period (the app's own counting rules), team totals and per person.",
      pollMinutes: 60, cacheMs: 60_000, timezone: TZ,
      query: { params: { period: { values: ["today", "yesterday", "mtd", "lm", "custom"] }, brand: { re: /^(all|unassigned|[0-9a-f-]{36})$/ }, include_archived: { values: ["0", "1"] } }, dates: { maxDays: 400 } },
      list: async ({ query }: Ctx) => {
        const period = query.from ? "custom" : query.filters.period ?? "today";
        if (period === "custom" && !query.from) throw invalid("A custom period needs from and to.");
        const out = await viaRoute("/summaries", { period, brand: query.filters.brand, include_archived: query.filters.include_archived, from: query.from ?? undefined, to: query.to ?? undefined });
        return {
          data: { ...counts(out), by_person: (out.by_person ?? []).map((p: any) => ({ id: p.id, name: p.name, archived: !!p.archived, ...counts(p) })) },
          period: { from: out.range.from, to: out.range.to, label: out.range.period }, filters: { operational_date: out.today },
        };
      },
    },
    "kpi-scorecards": {
      optIn: true, // individual people's figures: off until READONLY_API_DATASETS names it (open decision)
      description: "One person's KPI scorecard for a week (owner required; week = any date in the week). Values as entered in the app.",
      pollMinutes: 1440, cacheMs: 60_000, timezone: TZ,
      query: { params: { owner: { re: UUID }, brand: { re: /^(all|[0-9a-f-]{36})$/ }, week: { re: /^\d{4}-\d{2}-\d{2}$/ } } },
      list: async ({ query }: Ctx) => {
        if (!query.filters.owner) throw invalid("owner is required.");
        const out = await viaRoute("/kpis", query.filters);
        return {
          data: { owner: person(out.owner ? { id: out.owner.id, name: out.owner.display_name, archived: out.owner.archived } : null), week_start: out.week_start,
            items: (out.items ?? []).map((k: any) => ({ id: k.id, metric: k.metric, sub_metric: k.sub_metric ?? null, target: k.target ?? null, value: k.value ?? null,
              brand: { id: k.brand_id, name: k.brand_name, archived: k.brand_status === "archived" } })) },
          period: { from: out.week_start, to: null },
        };
      },
    },
    "kpi-owners": {
      optIn: true, // only useful with kpi-scorecards; off until READONLY_API_DATASETS names it
      description: "People who have a KPI scorecard (ids for the kpi-scorecards dataset).", pollMinutes: 1440, cacheMs: 60_000, timezone: TZ, query: {},
      list: async () => {
        const out = await viaRoute("/kpis", {});
        return { data: (out.owners ?? []).map((o: any) => ({ id: o.id, name: o.display_name, archived: !!o.archived })) };
      },
    },
  }),
});

export async function handleReadonly(req: Request): Promise<Response> {
  return readonlyHandler(req, process.env);
}
