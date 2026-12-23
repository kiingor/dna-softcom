import { describe, expect, it } from "vitest";
import { exams } from "../../../supabase/functions/insights-dna/areas/exams.ts";
import { COMPANY, type Db, OTHER_COMPANY, person, type Row, run, SECOND_COMPANY } from "./harness.ts";

// Hoje: 2026-12-18. +7 = 25/12, +30 = 17/01/2027, um ano atrás = 18/12/2025.
let sequence = 0;
const exam = (collaborator_id: string, due_date: string, extra: Row = {}): Row => ({
  id: `e${++sequence}`,
  company_id: COMPANY,
  collaborator_id,
  collaborators: { status: "ativo" },
  exam_type: "periodico",
  status: "pendente",
  due_date,
  auto_generated: false,
  notes: "texto sigiloso",
  ...extra,
});
const done = (collaborator_id: string, completed_date: string | null, extra: Row = {}): Row =>
  exam(collaborator_id, "2026-06-30", { status: "realizado", completed_date, ...extra });

describe("insights-dna: exames", () => {
  it("segue a tela Exames: vencido pela data, prazos inclusivos e só ativos", async () => {
    const out = await run(exams, {
      collaborators: [
        person("a"), person("b"), person("c"), person("d", { company_id: SECOND_COMPANY }), person("sem"),
        person("saiu", { status: "inativo" }), person("fora", { company_id: OTHER_COMPANY }),
      ],
      occupational_exams: [
        exam("a", "2026-12-17", { status: "agendado", scheduled_date: "2026-12-25" }), // vencido, marcado p/ +7
        exam("a", "2026-12-18"), // hoje ainda não venceu
        exam("b", "2026-12-25", { status: "agendado", scheduled_date: "2026-12-18" }),
        exam("b", "2026-12-26", { status: "vencido", scheduled_date: "2026-12-26" }), // volta a agendado
        exam("c", "2027-01-17", { status: "vencido" }), // volta a pendente
        exam("d", "2027-01-18", { company_id: SECOND_COMPANY }),
        ...["realizado", "cancelado", "arquivado"].map((status) => exam("sem", "2026-01-01", { status })),
        exam("saiu", "2026-01-01", { collaborators: { status: "inativo" } }),
        exam("fora", "2026-01-01", { company_id: OTHER_COMPANY }),
      ],
    }, { companyIds: [COMPANY, SECOND_COMPANY] });
    expect(out.logs).toEqual([]);
    expect(out.metrics).toMatchObject({
      examsDuePeople: 3, // a, b, c
      examsOverduePeople: 1,
      examsOverdue: 1,
      examsNext30: 4,
      examsPending: 3,
      examsScheduled: 2,
      examsScheduledNext7: 2,
      examsNoneOpen: 1,
      examsCompliance: 80, // 5 ativos, 1 com vencido
    });
    expect(out.tables.examsByUrgency).toEqual([
      { name: "Vencido", exams: 1, people: 1 },
      { name: "Até 7 dias", exams: 2, people: 2 },
      { name: "De 8 a 30 dias", exams: 2, people: 2 },
      { name: "Mais de 30 dias", exams: 1, people: 1 },
    ]);
  });

  it("exames em dia não conta como em dia quem nunca teve exame", async () => {
    const out = await run(exams, {
      collaborators: [person("antigo"), person("nunca"), person("cancelado")],
      occupational_exams: [
        done("antigo", "2020-01-10"),
        exam("cancelado", "2026-01-01", { status: "cancelado" }),
      ],
    });
    expect(out.metrics.examsCompliance).toBe(33.3);
    expect(out.metrics.examsNoneOpen).toBe(3);
    expect((await run(exams, {})).metrics.examsCompliance).toBeNull();
  });

  it("junta em Outros os tipos que revelam saída ou afastamento e os desconhecidos", async () => {
    const types = [
      "admissional", "PERIÓDICO", "Exame periodico", "mudanca_funcao", "Mudança de Função", "avulso",
      "demissional", "retorno_trabalho", "Retorno ao Trabalho", "outra coisa",
    ];
    const out = await run(exams, {
      collaborators: [person("a")],
      occupational_exams: types.map((exam_type, i) => exam("a", i % 2 ? "2026-12-01" : "2027-06-01", { exam_type })),
    });
    expect(out.tables.examsByType).toEqual([
      { name: "Mudança de Função", open: 2, overdue: 1 },
      { name: "Periódico", open: 2, overdue: 1 },
      { name: "Admissional", open: 1, overdue: 0 },
      { name: "Avulso", open: 1, overdue: 1 },
      { name: "Outros", open: 4, overdue: 2 },
    ]);
  });

  it("junta setores e unidades com menos de 5 ativos e omite quem não tem pendência", async () => {
    const team = (id: string, size: number, extra: Row) =>
      Array.from({ length: size }, (_, i) => person(`${id}${i}`, { team_id: id, ...extra }));
    const out = await run(exams, {
      teams: ["Suporte", "Vendas", "RH", "Jurídico"].map((name, i) => ({ id: `t${i}`, company_id: COMPANY, name })),
      stores: [{ id: "s1", company_id: COMPANY, store_name: "Matriz" }, { id: "s2", company_id: COMPANY, store_name: "Filial" }],
      collaborators: [
        ...team("t0", 6, { store_id: "s1" }), ...team("t1", 5, { store_id: "s1" }),
        ...team("t2", 4, { store_id: "s2" }), ...team("t3", 1, { store_id: null }), person("solto"),
      ],
      occupational_exams: [
        exam("t00", "2026-12-20"), exam("t00", "2026-12-21"), exam("t01", "2026-12-01"),
        exam("t20", "2026-12-01"), exam("t30", "2027-01-01"), exam("solto", "2026-12-01"),
        exam("t10", "2027-05-01"),
      ],
    });
    expect(out.tables.examsByTeam).toEqual([
      { name: "Suporte", due: 2, overdue: 1, active: 6 },
      { name: "Outros setores", due: 3, overdue: 2, active: 6 },
    ]);
    expect(out.tables.examsByStore).toEqual([
      { name: "Matriz", due: 2, overdue: 1, active: 11 },
      { name: "Outras unidades", due: 3, overdue: 2, active: 6 },
    ]);
  });

  it("realizados: mês inteiro, 12 meses até hoje, ASO uma vez por exame e prazo sem importados", async () => {
    const link = (exam_id: string, completed_date: string) =>
      ({ id: `d${++sequence}`, company_id: COMPANY, exam_id, file_name: "x", occupational_exams: { completed_date } });
    const out = await run(exams, {
      collaborators: [person("a")],
      occupational_exams: [
        done("a", "2025-12-17"), // fora dos 12 meses
        done("a", "2025-12-18", { id: "limite" }), // dentro, mas o mês não está na tabela
        done("a", "2026-12-01", { id: "com-aso" }), // depois do prazo
        done("a", "2026-12-31"), // futuro no mês corrente
        done("a", "2026-06-30", { external_id: "77" }), // importado
        done("a", null),
        done("a", "2026-12-02", { collaborators: { status: "inativo" }, collaborator_id: "saiu" }),
        exam("a", "2026-12-17"), exam("a", "2026-12-18"), exam("a", "2027-11-30"), exam("a", "2027-12-01"),
      ],
      exam_documents: [link("com-aso", "2026-12-01"), link("com-aso", "2026-12-01")],
    });
    expect(out.metrics).toMatchObject({ examsDoneMonth: 2, examsDoneWithoutAso: 2, examsDoneOnTime: 50 });
    const byMonth = out.tables.examsByMonth!;
    expect(byMonth).toHaveLength(23);
    expect([byMonth[0].month, byMonth[22].month]).toEqual(["2026-01", "2027-11"]);
    expect(byMonth.filter((row) => row.done || row.due)).toEqual([
      { month: "2026-06", done: 1, due: 0 },
      { month: "2026-12", done: 2, due: 1 },
      { month: "2027-11", done: 0, due: 1 },
    ]);
  });

  it("novos com admissional em aberto (até 60 dias) e automáticos vencidos sem os importados", async () => {
    const hired = (id: string, admission_date: string | null) => person(id, { admission_date });
    const auto = { exam_type: "admissional", auto_generated: true };
    const out = await run(exams, {
      collaborators: [
        hired("limite", "2026-10-19"), hired("velho", "2026-10-18"), hired("futuro", "2026-12-19"),
        hired("hoje", "2026-12-18"), hired("feito", "2026-12-01"), hired("sem-data", null),
        hired("sem-exame", "2026-12-02"), hired("outro-sem-exame", "2026-12-03"),
      ],
      occupational_exams: [
        exam("limite", "2026-11-03", auto),
        exam("velho", "2026-11-02", auto),
        exam("futuro", "2027-01-03", auto),
        exam("hoje", "2027-01-02", { exam_type: "Admissional" }),
        exam("feito", "2027-12-01"),
        exam("sem-data", "2026-01-01", { ...auto, external_id: "9" }),
        exam("sem-data", "2026-01-01", { exam_type: "admissional" }),
      ],
    });
    expect(out.metrics).toMatchObject({ examsNewHires: 2, examsAutoOverdue: 2 });
  });

  it.each([
    ["4 admitidos, 1 em aberto", 4, 1, null],
    ["5 admitidos, 4 em aberto", 5, 4, 4],
    ["5 admitidos, nenhum em aberto", 5, 0, 0],
    ["5 admitidos, todos em aberto", 5, 5, null],
  ])("novos sem admissional não apontam ninguém: %s", async (_case, hired, open, expected) => {
    const ids = Array.from({ length: hired }, (_, i) => `n${i}`);
    const out = await run(exams, {
      collaborators: [person("antigo", { admission_date: "2020-01-01" }), ...ids.map((id) => person(id, { admission_date: "2026-12-01" }))],
      occupational_exams: ids.slice(0, open).map((id) => exam(id, "2026-12-30", { exam_type: "admissional" })),
    });
    expect(out.metrics.examsNewHires).toBe(expected);
  });

  it("junta o setor em que todos estão pendentes ou vencidos e omite o que ainda aponta as pessoas", async () => {
    const teams = ["Financeiro", "RH", "Suporte", "Vendas"].map((name, i) => ({ id: `t${i}`, company_id: COMPANY, name }));
    const team = (id: string, size: number) =>
      Array.from({ length: size }, (_, i) => person(`${id}${i}`, { team_id: id, store_id: id === "t2" ? "s1" : "s2" }));
    const stores = [{ id: "s1", company_id: COMPANY, store_name: "Matriz" }, { id: "s2", company_id: COMPANY, store_name: "Filial" }];
    const late = (id: string, size: number, due = "2026-12-01") => Array.from({ length: size }, (_, i) => exam(`${id}${i}`, due));

    const out = await run(exams, {
      teams, stores,
      collaborators: [...team("t0", 5), ...team("t1", 6), ...team("t2", 9), ...team("t3", 7)],
      // Financeiro: todos vencidos. RH: todos a vencer, um vencido. Vendas: quase todos vencidos.
      occupational_exams: [...late("t0", 5), ...late("t1", 1), ...late("t1", 6, "2026-12-20"), ...late("t2", 1), ...late("t3", 6)],
    });
    expect(out.tables.examsByTeam).toEqual([
      { name: "Suporte", due: 1, overdue: 1, active: 9 },
      // Financeiro e RH juntos seguem com todos pendentes, então levam Vendas.
      { name: "Outros setores", due: 17, overdue: 12, active: 18 },
    ]);
    expect(out.tables.examsByStore).toEqual([
      { name: "Filial", due: 17, overdue: 12, active: 18 }, { name: "Matriz", due: 1, overdue: 1, active: 9 },
    ]);

    // Sem outra linha para juntar, nada sai: nem o grupo pequeno, nem o de todos.
    // Quebra vazia só quando não há mesmo exame pendente.
    const few = await run(exams, { teams, stores, collaborators: team("t0", 4), occupational_exams: late("t0", 1) });
    expect(few.tables).toMatchObject({ examsByTeam: null, examsByStore: null });
    expect(few.metrics.examsOverduePeople).toBe(1);
    const all = await run(exams, { teams, stores, collaborators: [...team("t0", 5), ...team("t1", 5)], occupational_exams: [...late("t0", 5), ...late("t1", 5)] });
    expect(all.tables).toMatchObject({ examsByTeam: null, examsByStore: null });
    const none = await run(exams, { teams, stores, collaborators: team("t0", 4) });
    expect(none.tables).toMatchObject({ examsByTeam: [], examsByStore: [] });
  });

  it("a parte que falha sai null, sem zerar nem derrubar o resto", async () => {
    const db: Db = { collaborators: ["a", "b", "c", "d", "e"].map((id) => person(id)), occupational_exams: [exam("a", "2026-12-01"), done("a", "2026-12-02")] };
    const noDocs = await run(exams, db, { fail: ["exam_documents", "teams"] });
    expect(noDocs.metrics).toMatchObject({ examsDoneWithoutAso: null, examsDoneMonth: 1, examsOverdue: 1 });
    expect(noDocs.tables.examsByTeam).toBeNull();
    expect(noDocs.tables.examsByStore).not.toBeNull();
    expect(noDocs.logs.map(({ part }) => part).sort()).toEqual(["documentos", "setores"]);

    const noExams = await run(exams, db, { fail: ["occupational_exams"] });
    expect(Object.values(noExams.metrics).every((value) => value === null)).toBe(true);
    expect(Object.values(noExams.tables).every((value) => value === null)).toBe(true);
  });
});
