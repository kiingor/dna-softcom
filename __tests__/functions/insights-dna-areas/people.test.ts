import { describe, expect, it } from "vitest";
import { people } from "../../../supabase/functions/insights-dna/areas/people.ts";
import { COMPANY, type Db, OTHER_COMPANY, person, type Row, run, SECOND_COMPANY } from "./harness.ts";

// Hoje no harness: 2026-12-18.
const former = (id: string, extra: Row) => person(id, { status: "inativo", ...extra });
const event = (id: string, event_type: string, from_value: Row | null, extra: Row = {}): Row => ({
  id, company_id: COMPANY, collaborator_id: "a1", event_type, from_value, effective_date: "2026-12-10", ...extra,
});
const byMonth = (rows: Row[] | null, month: string) => rows?.find((row) => row.month === month);

const complete = {
  team_id: "t1", store_id: "s1", position_id: "p1", contracted_store_id: "s1", gender: "F", pix_key_type: "cpf",
  user_id: "u1", birth_date: "1990-06-15", admission_date: "2020-01-10", companies: { company_name: "Matriz" },
};
const names: Db = {
  teams: [
    { id: "t1", company_id: COMPANY, name: "Suporte" },
    { id: "t2", company_id: SECOND_COMPANY, name: "SUPORTE" },
    { id: "t3", company_id: COMPANY, name: "Financeiro" },
    { id: "t4", company_id: COMPANY, name: "Vazio" },
  ],
  stores: [{ id: "s1", company_id: COMPANY, store_name: "Centro" }],
  positions: [{ id: "p1", company_id: COMPANY, name: "Analista", team_id: "t1" }],
};

describe("insights-dna: quadro", () => {
  it("quadro atual: marcações, quebras e cadastro que falta, só com ativos do escopo", async () => {
    const out = await run(people, {
      ...names,
      collaborators: [
        person("a1", { ...complete, is_temp: true, is_manager_leader: true, is_manager_support: true }),
        person("a2", {
          ...complete, company_id: SECOND_COMPANY, team_id: "t2", companies: { company_name: "Filial" },
          position_id: null, position: "Motorista", regime: "pj", gender: "M", is_apprentice: true, is_pcd: true,
        }),
        person("a3", { ...complete, team_id: "t3", regime: "estagiario", gender: "X", is_homeoffice: true, is_manager_director: true }),
        // Sem nada preenchido e com regime que o código não conhece.
        person("a4", { regime: "cooperado", companies: { company_name: "Matriz" } }),
        former("i1", { ...complete, is_temp: true }),
        person("x1", { ...complete, company_id: OTHER_COMPANY, is_temp: true }),
      ],
      collaborator_dependents: [
        { id: "d1", company_id: COMPANY, collaborator_id: "a1", kinship: "filho" },
        { id: "d2", company_id: COMPANY, collaborator_id: "a1", kinship: "conjuge" },
        { id: "d3", company_id: COMPANY, collaborator_id: "i1", kinship: "filho" },
      ],
    }, { companyIds: [COMPANY, SECOND_COMPANY] });

    expect(out.logs).toEqual([]);
    expect(out.metrics).toMatchObject({
      temporaryActive: 1, apprenticesActive: 1, pcdActive: 1, homeOfficeActive: 1, leadersActive: 2,
      dependentsTotal: 2, incompleteRecords: 1, portalAccess: 75, missingPixKey: 1,
    });
    // Setores de mesmo nome em CNPJs diferentes somam; setor sem ativos não aparece.
    expect(out.tables.headcountByTeam).toEqual([
      { name: "Suporte", count: 2 }, { name: "Financeiro", count: 1 }, { name: "Sem setor definido", count: 1 },
    ]);
    expect(out.tables.headcountByStore).toEqual([{ name: "Centro", count: 3 }, { name: "Sem unidade definida", count: 1 }]);
    expect(out.tables.headcountByPosition).toEqual([
      { name: "Analista", count: 2 }, { name: "Motorista", count: 1 }, { name: "Sem cargo", count: 1 },
    ]);
    expect(out.tables.headcountByRegime).toEqual([
      { name: "CLT", count: 1 }, { name: "Estagiário", count: 1 }, { name: "PJ", count: 1 }, { name: "Outros", count: 1 },
    ]);
    expect(out.tables.headcountByCompany).toEqual([{ name: "Matriz", count: 3 }, { name: "Filial", count: 1 }]);
    expect(out.tables.headcountByGender).toEqual([
      { name: "Feminino", count: 1 }, { name: "Masculino", count: 1 }, { name: "Outros", count: 1 },
      { name: "Não informado", count: 1 },
    ]);
    // O cargo em texto livre vale como cargo preenchido.
    expect(out.tables.recordGaps).toEqual(
      ["Setor", "Cargo", "Unidade", "Data de admissão", "Data de nascimento", "Gênero", "Chave Pix", "Empresa contratante"]
        .map((name) => ({ name, count: 1 })),
    );
  });

  it("idade, tempo de casa e aniversários nas bordas", async () => {
    const out = await run(people, {
      ...names,
      collaborators: [
        person("b1", { birth_date: "1990-12-18", admission_date: "2025-12-18" }), // 36 hoje; 1 ano hoje
        person("b2", { birth_date: "2008-12-19", admission_date: "2025-12-17" }), // 17 até amanhã
        person("b3", { birth_date: "1971-12-25", admission_date: "2016-12-18" }), // 7 dias; 10 anos hoje
        person("b4", { birth_date: "1971-12-26", admission_date: "2016-12-17" }), // 8 dias
        person("b5", { birth_date: "2000-01-17", admission_date: "2027-01-04" }), // 30 dias, já em 2027
        person("b6", { birth_date: "2000-01-18" }), // 31 dias
        person("b7", { birth_date: "2027-01-01" }), // nascimento no futuro
      ].map((row) => ({ ...row, name: "Ana Sigilo" })),
    }, { includeNames: true });

    expect(out.metrics.birthdaysNext7).toBe(3);
    expect(out.metrics.averageAge).toBe(Math.round((36 + 17 + 54 + 54 + 26 + 26) / 6));
    expect(out.tables.headcountByAge).toEqual([
      { name: "Até 17 anos", count: 1 }, { name: "18 a 24 anos", count: 0 }, { name: "25 a 34 anos", count: 2 },
      { name: "35 a 44 anos", count: 1 }, { name: "45 a 54 anos", count: 2 }, { name: "55 anos ou mais", count: 0 },
      { name: "Não informado", count: 1 },
    ]);
    expect(out.tables.headcountByTenure).toEqual([
      { name: "Até 1 ano", count: 1 }, { name: "1 a 3 anos", count: 1 }, { name: "3 a 5 anos", count: 0 },
      { name: "5 a 10 anos", count: 1 }, { name: "Mais de 10 anos", count: 1 }, { name: "Sem data válida", count: 3 },
    ]);
    expect(out.lists.birthdaysNext?.map(({ day, month }) => [day, month])).toEqual([[18, 12], [19, 12], [25, 12], [26, 12], [17, 1]]);

    const leap = { collaborators: [person("b1", { birth_date: "2000-02-29", name: "Ana Sigilo" })] };
    const common = await run(people, leap, { day: "2027-02-28", includeNames: true });
    expect(common.lists.birthdaysNext).toEqual([{ name: "Ana", day: 28, month: 2 }]);
    const next = await run(people, leap, { day: "2028-02-28", includeNames: true });
    expect(next.lists.birthdaysNext).toEqual([{ name: "Ana", day: 29, month: 2 }]);
  });

  it("entradas, saídas, quadro reconstruído e turnover", async () => {
    const out = await run(people, {
      ...names,
      collaborators: [
        ...Array.from({ length: 8 }, (_, i) => person(`a${i}`, { admission_date: "2015-03-02" })),
        person("a8"), // sem admissão: conta no quadro, nunca como entrada
        person("a9", { admission_date: "2026-12-01" }),
        person("a10", { admission_date: "2026-12-18" }),
        person("a11", { admission_date: "2026-12-19" }), // só começa amanhã
        person("a12", { admission_date: "2026-01-01" }),
        former("l1", { admission_date: "2025-12-01", termination_date: "2026-12-01" }), // 1 ano exato
        former("l2", { admission_date: "2025-11-30", termination_date: "2026-12-18" }),
        former("l3", { admission_date: "2026-11-18", termination_date: "2026-11-30" }),
        former("l4", { admission_date: "2010-01-01", termination_date: "2026-01-01" }),
        former("l5", { admission_date: "2010-01-01", termination_date: "2025-12-31" }), // ano passado
        former("l6", { admission_date: "2010-01-01", termination_date: "2026-12-19" }), // gravado em UTC à noite
        former("l7", { admission_date: "2026-05-05" }), // inativo sem data de saída
        former("l8", { termination_date: "2026-06-10" }), // saída sem admissão registrada
        person("r1", { status: "reprovado", admission_date: "2026-12-10", termination_date: "2026-12-10" }),
        person("x1", { company_id: OTHER_COMPANY, status: "inativo", admission_date: "2026-12-02", termination_date: "2026-12-03" }),
      ],
    });

    expect(out.metrics).toMatchObject({
      hired30Days: 4, // de 18/11 a 18/12, em qualquer situação: a9, a10, l3 e r1
      hiredYear: 5, // a9, a10, a12, l3 e l7
      terminationsMonth: 2,
      terminationsYear: 5,
      firstYearExits: 50, // l1 e l3, entre as 4 saídas com as duas datas
    });
    const rows = out.tables.movementByMonth;
    expect(rows?.map((row) => row.month)).toEqual([
      "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06",
      "2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12",
    ]);
    // Janeiro: 8 antigos + a8 + a12 + l1, l2, l6 e l8.
    expect(byMonth(rows, "2026-01")).toEqual({ month: "2026-01", hired: 1, left: 1, balance: 0, headcount: 14 });
    expect(byMonth(rows, "2026-05")).toEqual({ month: "2026-05", hired: 1, left: 0, balance: 1, headcount: 14 });
    expect(byMonth(rows, "2026-06")).toEqual({ month: "2026-06", hired: 0, left: 1, balance: -1, headcount: 13 });
    expect(byMonth(rows, "2026-11")).toEqual({ month: "2026-11", hired: 1, left: 1, balance: 0, headcount: 13 });
    // O mês corrente fecha com os ativos de hoje.
    expect(byMonth(rows, "2026-12")).toEqual({ month: "2026-12", hired: 2, left: 2, balance: 0, headcount: 13 });
    // Mês: (2 + 2) / 2 sobre (13 + 13) / 2.
    expect(out.metrics.turnoverMonth).toBe(15.4);
    // 12 meses fechados (dez/25 a nov/26): 4 entradas e 4 saídas; quadros de nov/25 a nov/26.
    const sizes = [14, 14, 14, 14, 14, 14, 14, 13, 13, 13, 13, 13, 13];
    expect(out.metrics.turnover12Months).toBe(Math.round((1000 * 4 * 13) / sizes.reduce((a, b) => a + b)) / 10);
  });

  it("desligamentos do ano por setor: uma ou duas saídas não aparecem sozinhas", async () => {
    const teams = ["t1", "t1", "t1", "t3", "t3", null];
    const out = await run(people, {
      ...names,
      collaborators: teams.map((team_id, i) => former(`l${i}`, { team_id, termination_date: "2026-04-10" })),
    });
    expect(out.tables.leftByTeam).toEqual([{ name: "Suporte", count: 3 }, { name: "Outros setores", count: 3 }]);
  });

  it("turnover sem base ou acima de 100% sai null", async () => {
    const empty = await run(people, {});
    expect(empty.metrics).toMatchObject({
      turnoverMonth: null, turnover12Months: null, firstYearExits: null, averageAge: null, portalAccess: null,
      terminationsYear: 0, hiredYear: 0, incompleteRecords: 0,
    });
    expect(empty.tables.movementByMonth).toHaveLength(12);
    const swap = await run(people, {
      collaborators: [
        person("a1", { admission_date: "2026-12-02" }),
        ...["l1", "l2", "l3"].map((id) => former(id, { admission_date: "2026-12-01", termination_date: "2026-12-03" })),
      ],
    });
    expect(swap.metrics.turnoverMonth).toBeNull();
    expect(swap.metrics.terminationsMonth).toBe(3);
  });

  it("movimentações: só mudança de verdade de ativos, deste mês e dos tipos conhecidos", async () => {
    const out = await run(people, {
      collaborators: [person("a1"), former("i1", { termination_date: "2025-03-10" })],
      collaborator_timeline_events: [
        event("e1", "team_change", { team_id: "t1" }, { effective_date: "2026-12-01" }),
        event("e2", "team_change", { team_id: "t3" }, { effective_date: "2026-12-18" }),
        event("e3", "team_change", { team_id: null }), // primeiro preenchimento
        event("e4", "store_change", { store_id: "s1" }, { effective_date: "2026-11-30" }),
        event("e5", "reactivation", { status: "inativo" }),
        event("e6", "manual", { evento: "texto livre" }),
        event("e7", "position_change", null),
        event("e8", "team_change", { team_id: "t1" }, { company_id: OTHER_COMPANY }),
        event("e9", "team_change", { team_id: "t1" }, { collaborator_id: "i1" }), // setor excluído no DNA
      ],
    });
    expect(out.tables.moves).toEqual([
      { name: "Mudou de time", count: 2 }, { name: "Reativação", count: 1 }, { name: "Mudou de cargo", count: 0 },
      { name: "Mudou de loja", count: 0 }, { name: "Mudou de regime", count: 0 }, { name: "Migrou de empresa", count: 0 },
    ]);
  });

  it("junta os cargos além de 60 linhas e mantém quem está sem cargo", async () => {
    const out = await run(people, {
      collaborators: [
        ...Array.from({ length: 70 }, (_, i) => person(`a${i}`, { position: `Cargo ${String(i).padStart(2, "0")}` })),
        person("b1", { position: "Cargo 05" }), person("b2"),
      ],
    });
    const rows = out.tables.headcountByPosition!;
    expect(rows).toHaveLength(61);
    expect(rows[0]).toEqual({ name: "Cargo 05", count: 2 });
    expect(rows.slice(-2)).toEqual([{ name: "Outros cargos", count: 11 }, { name: "Sem cargo", count: 1 }]);
  });

  it("listas só com a trava, com o primeiro nome", async () => {
    const db: Db = {
      ...names,
      collaborators: [
        person("a1", { name: "Bruno Lima Sigiloso", admission_date: "2026-12-01", team_id: "t1" }),
        person("a2", { name: "Ágata Sigilosa", admission_date: "2026-12-01" }),
        person("a3", { name: "carla@exemplo.test", admission_date: "2026-12-05" }),
        person("a4", { name: "Davi Sigiloso", admission_date: "2026-11-30" }),
        person("a5", { name: "Eva Sigilosa", admission_date: "2026-12-19" }),
        former("i1", { name: "Fábio Sigiloso", admission_date: "2026-12-02", termination_date: "2026-12-04" }),
      ],
    };
    const out = await run(people, db, { includeNames: true });
    expect(out.lists).toEqual({
      newHires: [
        { name: "Ágata", day: 1, team: "Sem setor definido" },
        { name: "Bruno", day: 1, team: "Suporte" },
      ],
      birthdaysNext: [],
    });
    const closed = await run(people, db);
    expect(closed.lists).toEqual({});
    expect(JSON.stringify(closed)).not.toMatch(/Sigilos|Bruno/);
  });

  it("falha de uma tabela apaga só os números dela", async () => {
    const db: Db = {
      ...names,
      collaborators: [
        person("a1", { ...complete, name: "Ana Sigilo", admission_date: "2026-12-01" }),
        former("l1", { admission_date: "2020-01-01", termination_date: "2026-12-02", team_id: "t1" }),
      ],
    };
    const small = await run(people, db, {
      includeNames: true,
      fail: ["teams", "stores", "positions", "collaborator_dependents", "collaborator_timeline_events"],
    });
    expect(small.tables).toMatchObject({
      headcountByTeam: null, headcountByStore: null, headcountByPosition: null, leftByTeam: null, moves: null,
      headcountByRegime: [{ name: "CLT", count: 1 }],
    });
    expect(small.metrics).toMatchObject({ dependentsTotal: null, terminationsMonth: 1, portalAccess: 100 });
    expect(small.lists.newHires).toEqual([{ name: "Ana", day: 1, team: null }]);
    expect(small.logs.map(({ part }) => part).sort()).toEqual(["cargos", "dependentes", "movimentacoes", "setores", "unidades"]);

    const all = await run(people, db, { includeNames: true, fail: ["collaborators"] });
    expect(new Set(Object.values(all.metrics))).toEqual(new Set([null]));
    expect(new Set(Object.values(all.tables))).toEqual(new Set([null]));
    expect(all.lists).toEqual({ newHires: null, birthdaysNext: null });
  });
});
