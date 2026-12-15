// The read-only API's database scope (server/db.ts): writes refused by the database, slow statements stopped by the
// database, no new statement once the API gives up, and nothing changed for the app's own queries. Synthetic table.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { freshDb } from "./helpers";
import { query, one, tx, getPool, withReadonlyScope, ReadonlyAbandoned, _setReadonlyStatementTimeoutForTests } from "../server/db";

beforeAll(async () => {
  await freshDb();
  await query("drop table if exists readonly_scope_probe");
  await query("create table readonly_scope_probe (n int)");
  await query("insert into readonly_scope_probe values (1)");
});
afterAll(async () => { _setReadonlyStatementTimeoutForTests(7_000); await query("drop table if exists readonly_scope_probe"); });

describe("read-only database scope", () => {
  it("reads normally, on one connection, also through tx()", async () => {
    const pids = await withReadonlyScope(async () => {
      const a = await one<any>("select pg_backend_pid() pid, current_setting('transaction_read_only') ro, current_setting('statement_timeout') st");
      const b = await tx(async (c) => (await c.query("select pg_backend_pid() pid")).rows[0]);
      const n = await one<any>("select count(*)::int n from readonly_scope_probe");
      return { a, b, n };
    });
    expect(pids.a.ro).toBe("on"); expect(pids.a.st).toBe("7s");
    expect(pids.b.pid).toBe(pids.a.pid); expect(pids.n.n).toBe(1);
  });

  it("the database refuses writes inside the scope, including inside tx()", async () => {
    await expect(withReadonlyScope(() => query("insert into readonly_scope_probe values (2)"))).rejects.toMatchObject({ code: "25006" });
    await expect(withReadonlyScope(() => tx((c) => c.query("update readonly_scope_probe set n = 3")))).rejects.toMatchObject({ code: "25006" });
    expect((await one<any>("select count(*)::int n, max(n) m from readonly_scope_probe"))).toEqual({ n: 1, m: 1 });
  });

  it("a slow statement is stopped by the database, and the connection goes back usable", async () => {
    _setReadonlyStatementTimeoutForTests(150);
    const t0 = Date.now();
    await expect(withReadonlyScope(() => query("select pg_sleep(5)"))).rejects.toMatchObject({ code: "57014" });
    expect(Date.now() - t0).toBeLessThan(2_000);
    _setReadonlyStatementTimeoutForTests(7_000);
    expect((await one<any>("select count(*)::int n from readonly_scope_probe")).n).toBe(1);
    expect((await getPool().query("select 1 ok")).rows[0].ok).toBe(1);
  });

  it("once the API gives up, no further statement starts", async () => {
    const ac = new AbortController();
    let second = false;
    const p = withReadonlyScope(async () => {
      await query("select pg_sleep(0.05)");
      ac.abort();
      await query("select 1"); second = true;
    }, ac.signal);
    await expect(p).rejects.toBeInstanceOf(ReadonlyAbandoned);
    expect(second).toBe(false);
    await expect(withReadonlyScope(() => query("select 1"), ac.signal)).rejects.toBeInstanceOf(ReadonlyAbandoned);
  });

  it("outside the scope nothing changes: writes work and the session has no extra limit", async () => {
    await query("insert into readonly_scope_probe values (2)");
    await tx((c) => c.query("delete from readonly_scope_probe where n = 2"));
    const s = await one<any>("select current_setting('transaction_read_only') ro");
    expect(s.ro).toBe("off");
    expect((await one<any>("select count(*)::int n from readonly_scope_probe")).n).toBe(1);
  });
});
