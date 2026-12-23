import { describe, expect, it } from "vitest";
import { admissions } from "../../../supabase/functions/insights-dna/areas/admissions.ts";
import { exams } from "../../../supabase/functions/insights-dna/areas/exams.ts";
import { general } from "../../../supabase/functions/insights-dna/areas/general.ts";
import { holidays } from "../../../supabase/functions/insights-dna/areas/holidays.ts";
import { vacations } from "../../../supabase/functions/insights-dna/areas/vacations.ts";
import { COMPANY, type Db, OTHER_COMPANY, person, type Row, run, SECOND_COMPANY } from "./harness.ts";

const rows = (table: string, list: Row[]): Row[] =>
  list.map((row, i) => ({ id: `${table}${i}`, company_id: COMPANY, ...row }));
const exam = (due_date: string, extra: Row = {}): Row => ({
  collaborator_id: "c1", status: "pendente", due_date, collaborators: { status: "ativo" }, ...extra,
});
const vacation = (collaborator_id: string, start_date: string, status = "approved"): Row => ({
  collaborator_id, start_date, status,
});
const admission = (created_at: string, status = "docs_pending"): Row => ({ created_at, status });
const entry = (extra: Row = {}): Row => ({ month: 12, year: 2026, archived_period_id: null, ...extra });

const db: Db = {
  collaborators: [
    person("c1", { birth_date: "1990-12-18" }), person("c2", { birth_date: "1992-01-17", company_id: SECOND_COMPANY }),
    person("c3", { birth_date: "1995-01-18" }), person("saiu", { status: "inativo", birth_date: "1990-12-18" }),
  ],
  occupational_exams: rows("e", [
    exam("2026-12-17"), exam("2026-12-17", { status: "agendado" }), exam("2026-12-17", { collaborator_id: "saiu", collaborators: { status: "inativo" } }),
    exam("2026-12-17", { status: "realizado" }), exam("2026-12-17", { status: "cancelado" }),
    exam("2026-12-18", { status: "vencido" }), exam("2026-12-25"), exam("2026-12-26"),
    exam("2027-01-17"), exam("2027-01-18"),
    exam("2026-12-01", { company_id: OTHER_COMPANY }),
  ]),
  vacation_requests: rows("v", [
    vacation("c1", "2026-12-18"), vacation("c1", "2026-12-18"), vacation("c2", "2026-12-25", "in_progress"),
    vacation("c3", "2026-12-26"), vacation("c3", "2026-12-20", "pending"), vacation("saiu", "2026-12-20"),
    vacation("c2", "2026-12-17"), vacation("c2", "2027-01-18"),
  ]),
  admission_journeys: rows("d", [
    admission("2026-12-13T03:00:00+00:00"), admission("2026-12-13T03:00:01+00:00"),
    admission("2026-12-01T12:00:00+00:00", "docs_in_review"), admission("2026-12-01T12:00:00+00:00", "tests_pending"),
  ]),
  stores: [{ id: "s1", company_id: COMPANY, is_active: true }, { id: "s2", company_id: COMPANY, is_active: true }],
  store_holidays: rows("h", ["s1", "s2"].flatMap((store_id) => [
    { store_id, date: "2026-12-25", name: "Natal", type: "national" },
    { store_id, date: "2027-02-09", name: "Carnaval", type: "manual" },
  ])),
};
const options = { companyIds: [COMPANY, SECOND_COMPANY] };

describe("insights-dna: resumo geral", () => {
  it("alertas da tela inicial, do mais urgente para o menos", async () => {
    const { tables } = await run(general, db, options);
    expect(tables.attention).toEqual([
      { name: "Exames vencidos", level: "Crítica", count: 2 },
      { name: "Exames que vencem em até 7 dias", level: "Crítica", count: 2 },
      { name: "Exames que vencem em 8 a 30 dias", level: "Atenção", count: 2 },
      { name: "Admissões paradas há 5 dias", level: "Atenção", count: 2 },
      { name: "Entram de férias em até 7 dias", level: "Informativa", count: 2 },
      { name: "Aniversariantes de hoje", level: "Informativa", count: 1 },
    ]);
  });

  it("agenda soma por dia e tipo, de hoje até 30 dias, sem dizer o dia de nenhum exame", async () => {
    const { tables } = await run(general, db, options);
    expect(tables.agenda).toEqual([
      { day: "2026-12-18", kind: "Aniversários", count: 1 },
      { day: "2026-12-18", kind: "Início de férias", count: 1 },
      { day: "2026-12-25", kind: "Fechamento da folha", count: 1 },
      { day: "2026-12-25", kind: "Feriado", count: 1 },
      { day: "2026-12-25", kind: "Início de férias", count: 1 },
      { day: "2026-12-26", kind: "Início de férias", count: 1 },
      { day: "2027-01-17", kind: "Aniversários", count: 1 },
    ]);
  });

  it("conta a pessoa uma vez e o feriado uma vez por dia", async () => {
    const { tables } = await run(general, {
      ...db,
      vacation_requests: rows("v", [vacation("c1", "2026-12-19"), vacation("c1", "2026-12-23")]),
      store_holidays: rows("h", [
        { store_id: "s1", date: "2026-12-25", name: "Natal", type: "national" },
        { store_id: "s2", date: "2026-12-25", name: "Dia de Natal", type: "manual" },
      ]),
    }, options);
    expect(tables.attention).toContainEqual({ name: "Entram de férias em até 7 dias", level: "Informativa", count: 1 });
    expect(tables.agenda?.filter((row) => row.kind === "Início de férias")).toEqual([
      { day: "2026-12-19", kind: "Início de férias", count: 1 },
      { day: "2026-12-23", kind: "Início de férias", count: 1 },
    ]);
    expect(tables.agenda).toContainEqual({ day: "2026-12-25", kind: "Feriado", count: 1 });
  });

  it("folha vazia só vira alerta a partir do dia 20, por empresa com ativos", async () => {
    const alert = async (day: string, payroll_entries: Row[]) => {
      const now = new Date(`${day}T15:00:00Z`);
      const { tables } = await run(general, { collaborators: db.collaborators, payroll_entries }, { ...options, day, now });
      return tables.attention?.find((row) => row.name === "Folha do mês não iniciada");
    };
    const level = "Atenção";
    expect(await alert("2026-12-19", [])).toBeUndefined();
    expect(await alert("2026-12-20", [])).toEqual({ name: "Folha do mês não iniciada", level, count: 2 });
    const old = [entry({ month: 11 }), entry({ year: 2025 }), entry({ archived_period_id: "p1" })];
    expect(await alert("2026-12-20", rows("p", [...old, entry({ company_id: SECOND_COMPANY })]))).toMatchObject({ count: 1 });
    expect(await alert("2026-12-20", rows("p", [entry(), entry({ company_id: SECOND_COMPANY })]))).toBeUndefined();
  });

  it("29/02 vira 28/02 e a folha sai da agenda depois do dia 25", async () => {
    const leap = { collaborators: [person("c1", { birth_date: "2000-02-29" })] };
    const { tables } = await run(general, leap, { day: "2027-01-29", now: new Date("2027-01-29T15:00:00Z") });
    expect(tables.agenda).toEqual([{ day: "2027-02-28", kind: "Aniversários", count: 1 }]);
  });

  it("usa a mesma resposta das outras áreas e chega aos mesmos números", async () => {
    const areas = [exams, vacations, admissions, holidays];
    const alone = await run(areas, db, options);
    const { metrics, tables, requests } = await run([...areas, general], db, options);
    expect(requests).toHaveLength(alone.requests.length);
    const alert = (name: string) => tables.attention?.find((row) => row.name === name)?.count;
    expect(alert("Exames vencidos")).toBe(metrics.examsOverdue);
    expect(alert("Admissões paradas há 5 dias")).toBe(metrics.admissionsStuck);
  });

  it("o gozo lançado no período entra uma vez, mesmo repetindo o pedido", async () => {
    const gozo = (collaborator_id: string, gozo_start_date: string, gozo_end_date: string) =>
      ({ collaborator_id, collaborators: { status: "ativo" }, gozo_start_date, gozo_end_date });
    const { tables } = await run(general, {
      collaborators: [person("c1"), person("c2")],
      vacation_requests: rows("v", [vacation("c1", "2026-12-21")]),
      vacation_periods: rows("p", [
        gozo("c1", "2026-12-21", "2027-01-19"), gozo("c2", "2026-12-21", "2027-01-19"),
        gozo("c2", "2026-12-22", "2029-01-20"), // ano digitado errado
      ]),
    });
    expect(tables.attention).toContainEqual({ name: "Entram de férias em até 7 dias", level: "Informativa", count: 2 });
    expect(tables.agenda!.filter((row) => row.kind === "Início de férias")).toEqual([
      { day: "2026-12-21", kind: "Início de férias", count: 2 },
    ]);
  });

  it("sem nada a fazer as tabelas vêm vazias", async () => {
    expect((await run(general, {})).tables).toEqual({ attention: [], agenda: [] });
  });

  it.each([
    ["collaborators", { attention: null, agenda: null }],
    ["occupational_exams", { attention: null }],
    ["vacation_requests", { attention: null, agenda: null }],
    ["vacation_periods", { attention: null, agenda: null }],
    ["admission_journeys", { attention: null }],
    ["store_holidays", { agenda: null }],
  ])("falha em %s não deixa tabela pela metade", async (table, expected) => {
    const { tables } = await run(general, db, { ...options, fail: [table] });
    expect(tables).toMatchObject(expected);
    expect(Object.values(tables).filter((value) => value === null)).toHaveLength(Object.keys(expected).length);
  });
});
