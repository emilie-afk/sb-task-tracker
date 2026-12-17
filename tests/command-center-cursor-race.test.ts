import { afterEach, beforeEach, expect, it, vi } from "vitest";

const race = vi.hoisted(() => ({ committed: false }));
const TASK = "11111111-1111-4111-8111-111111111111";
const PERSON = "22222222-2222-4222-8222-222222222222";

vi.mock("../server/db", async (original) => ({
  ...await original<typeof import("../server/db")>(),
  one: vi.fn(async (sql: string) => {
    if (sql.includes("pg_snapshot_xmin")) return { x: race.committed ? "101" : "100" };
    throw new Error("Unexpected single-row query");
  }),
  query: vi.fn(async (sql: string, params: unknown[]) => {
    if (sql.includes("select tx::text tx")) {
      // Transaction 100 was running at this SELECT's snapshot. It commits immediately after the SELECT.
      const boundary = params[4] ?? "100";
      const visible = race.committed && (BigInt(String(params[0])) < 100n || (BigInt(String(params[0])) === 100n && BigInt(String(params[1])) < 1n)) && BigInt(String(boundary)) > 100n;
      race.committed = true;
      return visible ? [{ tx: "100", id: "1", task_id: TASK, d: null }] : [];
    }
    if (sql.includes("select id, title, assignee_id")) return [{ id: TASK, title: "Fictional completion", assignee_id: PERSON,
      recurrence: null, completed_on: "2026-12-17", completed_at: new Date("2026-12-17T03:00:00Z"), deleted_at: null }];
    if (sql.includes("task_occurrences") || sql.includes("task_assignments")) return [];
    throw new Error("Unexpected multi-row query");
  }),
}));
vi.mock("../server/ownership", async (original) => ({
  ...await original<typeof import("../server/ownership")>(),
  loadAssignments: vi.fn(async () => new Map()),
}));

import { handleCommandCenter } from "../server/commandCenter";

beforeEach(() => {
  race.committed = false;
  vi.stubEnv("APP_BASE_URL", "https://tracker.example.test");
  vi.stubEnv("COMMAND_CENTER_TASKS_ENABLED", "true");
  vi.stubEnv("COMMAND_CENTER_TASKS_TOKEN", "fictional-cursor-race-token-0123456789");
  vi.stubEnv("COMMAND_CENTER_TASKS_TOKEN_NEXT", "");
  vi.stubEnv("READONLY_API_TOKEN", "");
  vi.stubEnv("COMMAND_CENTER_TASK_ACTORS", JSON.stringify({ members: [PERSON], actors: {} }));
});
afterEach(() => vi.unstubAllEnvs());

it("does not advance past a transaction that commits between selecting history and answering", async () => {
  const feed = async (after: string) => {
    const req = new Request(`https://tracker.example.test/api/command-center/v1/work-log?after=${after}`, {
      headers: { authorization: "Bearer fictional-cursor-race-token-0123456789" },
    });
    const response = await handleCommandCenter(req, "/command-center/v1/work-log");
    expect(response.status).toBe(200);
    return response.json();
  };
  const first = await feed("99.0");
  expect(first.items).toEqual([]);
  expect(first.next_after).toBe("100.0");
  const second = await feed(first.next_after);
  expect(second.items).toEqual([expect.objectContaining({ task_id: TASK, done: true })]);
});
