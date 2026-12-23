import { describe, expect, it } from "vitest";
import { vacations } from "../../../supabase/functions/insights-dna/areas/vacations.ts";
import { COMPANY, type Db, OTHER_COMPANY, person, type Row, run, SECOND_COMPANY } from "./harness.ts";

// Hoje: 2026-12-18. +15 = 02/01, +30 = 17/01/2027, +60 = 16/02/2027.
let sequence = 0;
const request = (collaborator_id: string, start_date: string, end_date: string, extra: Row = {}): Row => ({
  id: `r${++sequence}`,
  company_id: COMPANY,
  collaborator_id,
  start_date,
  end_date,
  status: "approved",
  sell_days: 0,
  posted_to_payroll: true,
  created_at: "2026-10-01T12:00:00+00:00",
  paid_value: 1234.56,
  ...extra,
});
const period = (collaborator_id: string, status: string, end_date: string, extra: Row = {}): Row => ({
  id: `p${++sequence}`,
  company_id: COMPANY,
  collaborator_id,
  collaborators: { status: "ativo" },
  start_date: "2025-01-01",
  end_date,
  status,
  ...extra,
});

describe("insights-dna: férias", () => {
  it("retorno, baixa, folha, pagamento e pedidos, com bordas, inativos e outra empresa", async () => {
    const out = await run(vacations, {
      collaborators: [
        person("a"), person("b"), person("c", { company_id: SECOND_COMPANY }), person("saiu", { status: "inativo" }),
      ],
      vacation_requests: [
        request("a", "2026-12-01", "2026-12-24"), // volta em 25/12
        request("a", "2026-12-18", "2026-12-20", { status: "in_progress" }), // mesma pessoa
        request("b", "2026-12-10", "2026-12-25"), // volta em 26/12
        request("c", "2026-12-18", "2026-12-18", { company_id: SECOND_COMPANY }), // volta amanhã
        request("a", "2026-11-01", "2026-12-17"), // terminou ontem
        request("saiu", "2026-05-01", "2026-05-30", { posted_to_payroll: false, payment_date: "2026-12-20" }),
        request("a", "2027-03-01", "2027-03-10", { posted_to_payroll: false, payment_date: "2026-12-18", sell_days: 10 }),
        request("b", "2027-01-04", "2027-01-20", { status: "in_progress", posted_to_payroll: false, payment_date: "2027-01-02" }),
        request("b", "2027-02-04", "2027-02-20", { payment_date: "2026-12-30", paid_by: "rh" }), // já pago
        request("b", "2027-01-05", "2027-01-20", { payment_date: "2027-01-03" }),
        request("a", "2026-01-01", "2026-01-20", { status: "completed", sell_days: 10 }),
        request("saiu", "2026-12-31", "2027-01-05", { status: "completed", sell_days: 5 }),
        request("a", "2026-02-01", "2026-02-10", { status: "rejected", sell_days: 7 }),
        request("a", "2027-06-01", "2027-06-10", { status: "pending" }),
        request("saiu", "2026-08-01", "2026-08-10", { status: "pending" }),
        request("a", "2026-09-01", "2026-09-10", { status: "suspensa" }),
        request("x", "2026-01-01", "2026-01-02", { status: "pending", company_id: OTHER_COMPANY }),
      ],
    }, { companyIds: [COMPANY, SECOND_COMPANY] });
    expect(out.logs).toEqual([]);
    expect(out.lists).toEqual({});
    expect(out.metrics).toMatchObject({
      vacationRequestsPending: 2,
      vacationReturning7: 2,
      vacationToClose: 2,
      vacationAwaitingPayroll: 1,
      vacationPaymentsDue15: 2,
      vacationSoldDaysYear: 15,
    });
    expect(out.tables.vacationRequests).toEqual([
      { name: "Aprovada", count: 5 },
      { name: "Concluída", count: 2 },
      { name: "Em Gozo", count: 1 },
      { name: "Outra situação", count: 1 },
      { name: "Pendente", count: 1 },
      { name: "Rejeitada", count: 1 },
    ]);
  });

  it("férias emendadas em dois pedidos não contam como retorno; um dia de volta no meio conta", async () => {
    const out = await run(vacations, {
      collaborators: [person("emenda"), person("intervalo"), person("sem-aprovar")],
      vacation_requests: [
        request("emenda", "2026-12-01", "2026-12-20"), request("emenda", "2026-12-21", "2027-01-10"),
        request("intervalo", "2026-12-01", "2026-12-20"), request("intervalo", "2026-12-22", "2027-01-10"),
        request("sem-aprovar", "2026-12-01", "2026-12-20"),
        request("sem-aprovar", "2026-12-21", "2027-01-10", { status: "pending" }),
      ],
    });
    expect(out.metrics.vacationReturning7).toBe(2);
  });

  it("por mês conta a pessoa em cada mês que as férias tocam, e o início só uma vez", async () => {
    const out = await run(vacations, {
      collaborators: [person("a"), person("b")],
      vacation_requests: [
        request("a", "2026-12-20", "2027-01-10"),
        request("a", "2027-01-20", "2027-01-25"),
        request("b", "2026-11-25", "2026-12-05"),
        request("b", "2027-11-30", "2027-12-10"),
        request("b", "2027-05-10", "2027-05-01"), // datas invertidas
        request("saiu", "2027-02-01", "2027-02-10"),
      ],
    });
    const byMonth = out.tables.vacationByMonth!;
    expect(byMonth).toHaveLength(12);
    expect(byMonth.filter((row) => row.people || row.starts)).toEqual([
      { month: "2026-12", people: 2, starts: 1 },
      { month: "2027-01", people: 1, starts: 1 },
      { month: "2027-11", people: 1, starts: 1 },
    ]);
  });

  it("por setor soma férias de hoje e saídas em 30 dias, sem os setores vazios", async () => {
    const out = await run(vacations, {
      teams: [
        { id: "t1", company_id: COMPANY, name: "Suporte" }, { id: "t2", company_id: SECOND_COMPANY, name: "SUPORTE" },
        { id: "t3", company_id: COMPANY, name: "Vendas" },
      ],
      collaborators: [
        person("a", { team_id: "t1" }), person("b", { team_id: "t2", company_id: SECOND_COMPANY }),
        person("c"), person("d", { team_id: "t3" }),
      ],
      vacation_requests: [
        request("a", "2026-12-18", "2026-12-31"),
        request("b", "2027-01-17", "2027-01-31", { company_id: SECOND_COMPANY }),
        request("c", "2026-12-19", "2026-12-31"),
        request("d", "2027-01-18", "2027-01-31"),
      ],
    }, { companyIds: [COMPANY, SECOND_COMPANY] });
    expect(out.tables.vacationByTeam).toEqual([
      { name: "Suporte", onVacation: 1, upcoming: 1, active: 2 },
      { name: "Sem setor definido", onVacation: 0, upcoming: 1, active: 1 },
    ]);
  });

  it("o gozo que o RH lança no período vale como férias marcadas, com ou sem pedido", async () => {
    const gozo = (id: string, gozo_start_date: string, gozo_end_date: string) =>
      period(id, "used", "2026-06-01", { gozo_start_date, gozo_end_date });
    const out = await run(vacations, {
      teams: [{ id: "t1", company_id: COMPANY, name: "Suporte" }],
      collaborators: [
        person("a", { name: "Ana Silva", team_id: "t1" }), person("b", { name: "Bruno Lima", team_id: "t1" }),
        person("c", { name: "Caio Dias", team_id: "t1" }), person("d", { name: "Davi Reis", team_id: "t1" }),
      ],
      vacation_requests: [request("a", "2026-12-01", "2026-12-20")],
      vacation_periods: [
        gozo("a", "2026-12-21", "2026-12-30"), // emenda com o pedido: não volta em 7 dias
        gozo("b", "2026-11-23", "2026-12-22"),
        gozo("c", "2027-01-04", "2027-02-02"),
        gozo("d", "2025-12-10", "2029-01-08"), // ano digitado errado
      ],
    }, { includeNames: true });
    expect(out.logs).toEqual([]);
    expect(out.metrics).toMatchObject({ vacationReturning7: 1, vacationToClose: 0 });
    expect(out.tables.vacationByMonth!.filter((row) => row.people || row.starts)).toEqual([
      { month: "2026-12", people: 2, starts: 1 },
      { month: "2027-01", people: 1, starts: 1 },
      { month: "2027-02", people: 1, starts: 0 },
    ]);
    expect(out.tables.vacationByTeam).toEqual([{ name: "Suporte", onVacation: 2, upcoming: 2, active: 4 }]);
    // Como na base, todo início à frente conta, também o que emenda com as férias de hoje.
    expect(out.lists.vacationUpcoming).toEqual([
      { name: "Ana", start: "2026-12-21", end: "2026-12-30" },
      { name: "Caio", start: "2027-01-04", end: "2027-02-02" },
    ]);
  });

  it("situação igual à da tela Férias, uma por ativo", async () => {
    const cases: Array<[id: string, situation: string, periods: Row[], requests?: Row[]]> = [
      ["limite-hoje", "Vencido", [period("limite-hoje", "available", "2025-01-01", { data_limite: "2026-12-18" })]],
      ["sem-limite", "Vencido", [period("sem-limite", "partially_used", "2025-12-18")]], // +365 = hoje
      ["expirado", "Vencido", [period("expirado", "expired", "2024-01-01")]],
      ["amanha", "Vencendo", [period("amanha", "available", "2025-01-01", { data_limite: "2026-12-19" })]],
      ["em-60", "Vencendo", [period("em-60", "available", "2025-01-01", { data_limite: "2027-02-16" })]],
      ["em-61", "Disponível", [period("em-61", "available", "2025-01-01", { data_limite: "2027-02-17" })]],
      ["invalida", "Disponível", [period("invalida", "available", "2020-01-01", { data_limite: "20236-01-31" })]],
      // Vale o período liberado mais recente, mesmo com um antigo vencido.
      ["mais-novo", "Disponível", [
        period("mais-novo", "available", "2024-01-01"), period("mais-novo", "available", "2026-10-01"),
      ]],
      ["adquirindo", "Adquirindo", [period("adquirindo", "used", "2026-01-01"), period("adquirindo", "pending", "2027-01-01")]],
      ["usado", "Utilizado", [period("usado", "expired", "2024-01-01"), period("usado", "used", "2025-01-01")]],
      ["pago", "Utilizado", [period("pago", "paid", "2025-01-01")]],
      ["novo-status", "Sem período", [period("novo-status", "congelado", "2025-01-01")]],
      ["nenhum", "Sem período", []],
      ["agendada", "Férias Agendadas", [period("agendada", "available", "2020-01-01")], [
        request("agendada", "2027-01-01", "2027-01-10"),
        request("agendada", "2026-01-01", "2026-01-10", { status: "in_progress", created_at: "2026-01-01T12:00:00+00:00" }),
      ]],
      ["gozo", "Em Gozo", [], [request("gozo", "2026-12-01", "2026-12-30", { status: "in_progress" })]],
      ["concluida", "Vencido", [period("concluida", "available", "2020-01-01")], [
        request("concluida", "2026-01-01", "2026-01-10", { status: "completed" }),
      ]],
    ];
    const expected: Record<string, number> = {};
    for (const [, situation] of cases) expected[situation] = (expected[situation] ?? 0) + 1;
    const out = await run(vacations, {
      collaborators: [...cases.map(([id]) => person(id)), person("saiu", { status: "inativo" })],
      vacation_periods: [
        ...cases.flatMap(([, , periods]) => periods),
        period("saiu", "available", "2020-01-01", { collaborators: { status: "inativo" } }),
      ],
      vacation_requests: cases.flatMap(([, , , requests]) => requests ?? []),
    });
    const rows = out.tables.vacationSituation!;
    expect(Object.fromEntries(rows.map(({ name, people }) => [name, people]))).toEqual(expected);
    expect(rows[0]).toEqual({ name: "Vencido", people: 4 });
    expect(out.metrics).toMatchObject({ vacationOverdue: 4, vacationDueSoon: 2 });
  });

  it("próximas férias só com a trava de listas: primeiro nome e o início mais próximo", async () => {
    const db: Db = {
      collaborators: [
        person("a", { name: "Bruna Sobrenome" }), person("b", { name: "Ana Clara Sobrenome" }),
        person("c", { name: "12345" }), person("d", { name: "Davi Sobrenome" }),
      ],
      vacation_requests: [
        request("a", "2027-01-10", "2027-01-15"), request("a", "2026-12-28", "2027-01-05"),
        request("b", "2026-12-28", "2027-01-10"), request("c", "2026-12-28", "2027-01-10"),
        request("d", "2026-12-18", "2027-01-10"), request("d", "2027-01-18", "2027-01-30"),
      ],
    };
    expect((await run(vacations, db)).lists).toEqual({});
    expect((await run(vacations, db, { includeNames: true })).lists.vacationUpcoming).toEqual([
      { name: "Ana", start: "2026-12-28", end: "2027-01-10" },
      { name: "Bruna", start: "2026-12-28", end: "2027-01-05" },
    ]);
  });

  it("a tabela que falha só apaga os próprios números", async () => {
    const db: Db = {
      collaborators: [person("a")],
      vacation_requests: [request("a", "2026-12-18", "2026-12-20")],
      vacation_periods: [period("a", "available", "2020-01-01")],
    };
    const noPeriods = await run(vacations, db, { fail: ["vacation_periods", "teams"] });
    expect(noPeriods.metrics).toMatchObject({
      vacationOverdue: null, vacationDueSoon: null, vacationReturning7: null, vacationToClose: 0, vacationRequestsPending: 0,
    });
    expect(noPeriods.tables).toMatchObject({ vacationSituation: null, vacationByTeam: null, vacationByMonth: null });

    const noTeams = await run(vacations, db, { fail: ["teams"] });
    expect(noTeams.metrics.vacationReturning7).toBe(1);
    expect(noTeams.tables.vacationByTeam).toBeNull();
    expect(noTeams.tables.vacationByMonth).toHaveLength(12);

    const noRequests = await run(vacations, db, { fail: ["vacation_requests"], includeNames: true });
    expect(Object.values(noRequests.metrics).every((value) => value === null)).toBe(true);
    expect(Object.values(noRequests.tables).every((value) => value === null)).toBe(true);
    expect(noRequests.lists).toEqual({ vacationUpcoming: null });
  });
});
