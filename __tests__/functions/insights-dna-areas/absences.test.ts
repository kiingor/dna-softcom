import { describe, expect, it } from "vitest";
import { absences } from "../../../supabase/functions/insights-dna/areas/absences.ts";
import { COMPANY, type Db, OTHER_COMPANY, person, type Row, run } from "./harness.ts";

// Hoje: 2026-12-18. +30 = 17/01/2027, +60 = 16/02/2027.
let sequence = 0;
const row = (collaborator_id: string, extra: Row): Row => ({
  id: `x${++sequence}`, company_id: COMPANY, collaborator_id, reason: "motivo sigiloso", description: "sigiloso", ...extra,
});
const absent = (occurred_on: string | null, days: unknown, extra: Row = {}) => row("a", { occurred_on, days, ...extra });
const leave = (id: string, start_date: string, end_date: string | null, extra: Row = {}) =>
  row(id, { start_date, end_date, ...extra });
const contract = (id: string, start_date: string | null, end_date: string | null) => row(id, { start_date, end_date });

describe("insights-dna: ausências, afastamentos, estágios e planos", () => {
  it("ausências: do dia 1 até hoje, com desligados, meio dia e mês vazio zerado", async () => {
    const out = await run(absences, {
      collaborators: [person("a")],
      collaborator_absences: [
        absent("2026-12-01", "0.50"), absent("2026-12-18", 1), absent("2026-12-18", null),
        row("saiu", { occurred_on: "2026-12-02", days: 1 }),
        absent("2026-12-19", 5), absent("2026-01-01", 2), absent("2025-12-31", 9), absent(null, 3),
        absent("2026-12-10", 9, { company_id: OTHER_COMPANY }),
      ],
    });
    expect(out.metrics).toMatchObject({ absencesMonth: 4, absenceDaysMonth: 3 }); // 2,5 dias
    expect(out.tables.absencesByMonth).toHaveLength(12);
    expect(out.tables.absencesByMonth!.filter(({ count }) => count)).toEqual([
      { month: "2026-01", count: 1, days: 2 },
      { month: "2026-12", count: 4, days: 3 },
    ]);
  });

  it("afastados: ativos distintos, sem viagem; retorno só com fim previsto para todos os registros", async () => {
    const out = await run(absences, {
      collaborators: ["hoje", "aberto", "limite", "depois", "dois", "viagem", "volta", "futuro"].map((id) => person(id)),
      collaborator_leaves: [
        leave("hoje", "2026-12-18", "2026-12-18"), leave("hoje", "2026-12-01", "2026-12-20", { trip_id: 0 }),
        leave("aberto", "2026-01-01", null),
        leave("limite", "2026-12-01", "2027-01-17"), leave("depois", "2026-12-01", "2027-01-18"),
        leave("dois", "2026-12-01", "2026-12-20"), leave("dois", "2026-12-10", null),
        leave("viagem", "2026-12-01", "2026-12-20", { trip_id: 12 }),
        leave("volta", "2026-12-01", "2026-12-17"), leave("futuro", "2026-12-19", "2026-12-30"),
        leave("saiu", "2026-12-01", null),
      ],
    });
    expect(out.metrics).toMatchObject({ leavesToday: 5, leavesReturning30: 2 });
  });

  it("prorrogação já lançada não é retorno; novo afastamento depois de voltar é", async () => {
    const out = await run(absences, {
      collaborators: [person("prorrogado"), person("sem-fim"), person("voltou"), person("futuro")],
      collaborator_leaves: [
        leave("prorrogado", "2026-12-01", "2026-12-31"), leave("prorrogado", "2027-01-01", "2027-03-31"),
        leave("sem-fim", "2026-12-01", "2026-12-31"), leave("sem-fim", "2027-01-01", null),
        leave("voltou", "2026-12-01", "2026-12-20"), leave("voltou", "2027-01-10", "2027-03-31"),
        leave("futuro", "2026-12-19", null),
      ],
    });
    expect(out.metrics).toMatchObject({ leavesToday: 3, leavesReturning30: 1 });
  });

  it("estágios pelo regime atual e pelo último contrato", async () => {
    const intern = (id: string) => person(id, { regime: "estagiario" });
    const out = await run(absences, {
      collaborators: [
        intern("hoje"), intern("limite"), intern("renovado"), intern("vencido"), intern("sem-fim"), person("efetivado"),
      ],
      collaborator_internships: [
        contract("hoje", "2026-01-01", "2026-12-18"), contract("limite", "2026-12-18", "2027-02-16"),
        contract("renovado", "2026-01-01", "2026-12-31"), contract("renovado", "2027-01-01", "2027-06-30"),
        contract("vencido", "2025-01-01", "2026-12-17"), contract("sem-fim", "2026-01-01", null),
        contract("efetivado", "2026-01-01", "2027-01-10"), contract("saiu", "2026-01-01", "2027-01-10"),
      ],
    });
    expect(out.metrics).toMatchObject({ internshipsActive: 3, internshipsEnding60: 2 });
  });

  it("plano de saúde conta pessoas, não vidas nem planos desativados", async () => {
    const out = await run(absences, {
      collaborators: [person("a"), person("b"), person("c")],
      collaborator_health_plans: [
        row("a", { is_disabled: false }), row("a", { is_disabled: false }),
        row("b", { is_disabled: true }), row("saiu", { is_disabled: false }),
      ],
    });
    expect(out.metrics).toMatchObject({ healthPlanPeople: 1, healthPlanCoverage: 33.3 });
  });

  it("tabela sem registro ou com falha é null; com registro e ninguém no momento é zero", async () => {
    const empty = await run(absences, { collaborators: [person("a")] });
    expect(Object.values(empty.metrics).every((value) => value === null)).toBe(true);
    expect(empty.tables.absencesByMonth).toBeNull();

    const db: Db = {
      collaborators: [person("a")],
      collaborator_absences: [absent("2026-03-01", 1)],
      collaborator_leaves: [leave("a", "2025-01-01", "2025-01-10")],
      collaborator_health_plans: [row("saiu", { is_disabled: false })],
    };
    expect((await run(absences, db)).metrics).toMatchObject({
      absencesMonth: 0, absenceDaysMonth: 0, leavesToday: 0, leavesReturning30: 0, healthPlanPeople: 0, healthPlanCoverage: 0,
    });
    const failed = await run(absences, db, { fail: ["collaborator_leaves"] });
    expect(failed.metrics).toMatchObject({ leavesToday: null, leavesReturning30: null, absencesMonth: 0 });
    expect(failed.logs).toEqual([{ area: "absences", part: "afastamentos", code: "unexpected" }]);
  });
});
