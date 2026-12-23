import { describe, expect, it } from "vitest";
import { system } from "../../../supabase/functions/insights-dna/areas/system.ts";
import { COMPANY, type Db, OTHER_COMPANY, person, type Row, run, SECOND_COMPANY } from "./harness.ts";

const rows = (table: string, list: Row[]): Row[] =>
  list.map((row, i) => ({ id: `${table}${i}`, company_id: COMPANY, ...row }));
const second = { company_id: SECOND_COMPANY };
const other = { company_id: OTHER_COMPANY };
const start = "2026-12-01T03:00:00+00:00"; // 00:00 em São Paulo
const before = "2026-12-01T02:59:59+00:00";
const job = (finished_at: string | null, extra: Row = {}): Row => ({
  resource: "collaborators", status: "completed", finished_at, ...extra,
});
const user = (user_id: string | null, extra: Row = {}): Row => ({
  user_id, accepted_at: "2026-01-01T00:00:00Z", is_active: true, companies: { owner_id: "dono" }, ...extra,
});

const db: Db = {
  collaborators: [person("c1", { user_id: "portal" }), person("c2", { user_id: "ex", status: "inativo" })],
  notification_logs: rows("n", [
    { status: "sent", created_at: start }, { status: "sent", created_at: before },
    { status: "sent", created_at: start, ...other }, { status: "failed", created_at: start },
    { status: "no_phone", created_at: start, ...second }, { status: "pending", created_at: start },
  ]),
  agent_runs: rows("r", [
    { user_id: "u1", created_at: start }, { user_id: "u1", created_at: "2026-12-10T12:00:00+00:00" },
    { user_id: "u2", created_at: "2026-12-10T12:00:00+00:00", ...second }, { user_id: "u3", created_at: before },
  ]),
  sync_jobs: rows("j", [
    job("2026-11-01T12:00:00+00:00"),
    job("2026-12-15T02:00:00+00:00"), // 14/12 em São Paulo
    job("2026-12-17T12:00:00+00:00", second),
    job(null),
    job("2026-12-18T12:00:00+00:00", { status: "failed" }),
    job("2026-12-18T12:00:00+00:00", { resource: "stores" }),
  ]),
  audit_log: rows("l", [
    { created_at: "2026-12-11T00:00:00+00:00" }, { created_at: "2026-12-10T23:59:59+00:00" },
    { created_at: "2026-12-18T14:00:00+00:00", ...second }, { created_at: "2026-12-18T14:00:00+00:00", ...other },
  ]),
  company_users: rows("u", [
    user("u1"), user("u1", second), user("u2", { is_active: null }),
    user("portal"), user("ex"), user(null), user("convidado", { accepted_at: null }), user("bloqueado", { is_active: false }),
  ]),
};
const options = { companyIds: [COMPANY, SECOND_COMPANY] };

describe("insights-dna: sistema", () => {
  it("conta o mês de São Paulo e o grupo inteiro", async () => {
    const { metrics, requests } = await run(system, db, options);
    expect(metrics).toEqual({
      whatsappSentMonth: 1, whatsappFailedMonth: 2, aiQuestionsMonth: 3, aiUsersMonth: 2,
      syncDays: 4, auditChanges7Days: 2, panelUsers: 3,
    });
    // Tabelas que só crescem: conta no banco, sem trazer linha.
    for (const { table, to } of requests) if (/audit_log|notification_logs/.test(table)) expect(to).toBe(0);
  });

  it("o dono conta uma vez, mesmo com login de colaborador ou vínculo próprio", async () => {
    const panel = async (company_users: Row[]) =>
      (await run(system, { ...db, company_users: rows("u", company_users) }, options)).metrics.panelUsers;
    const owner = { companies: { owner_id: "portal" } };
    expect(await panel([user("portal", owner), user("u1", owner)])).toBe(2);
    expect(await panel([user("dono"), user("u1", second)])).toBe(2);
  });

  it("sem sincronização ou sem nenhum acesso é null; o resto zerado é zero", async () => {
    expect((await run(system, {})).metrics).toEqual({
      whatsappSentMonth: 0, whatsappFailedMonth: 0, aiQuestionsMonth: 0, aiUsersMonth: 0,
      syncDays: null, auditChanges7Days: 0, panelUsers: null,
    });
  });

  it.each([
    ["notification_logs", ["whatsappSentMonth", "whatsappFailedMonth"]],
    ["agent_runs", ["aiQuestionsMonth", "aiUsersMonth"]],
    ["sync_jobs", ["syncDays"]],
    ["audit_log", ["auditChanges7Days"]],
    ["company_users", ["panelUsers"]],
    ["collaborators", ["panelUsers"]],
  ])("falha em %s só apaga os números dela", async (table, keys) => {
    const { metrics } = await run(system, db, { ...options, fail: [table] });
    expect(Object.keys(metrics).filter((key) => metrics[key] === null).sort()).toEqual([...keys].sort());
  });
});
