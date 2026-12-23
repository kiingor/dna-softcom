import { describe, expect, it } from "vitest";
import { payroll } from "../../../supabase/functions/insights-dna/areas/payroll.ts";
import { COMPANY, type Db, OTHER_COMPANY, person, type Row, run, SECOND_COMPANY } from "./harness.ts";

const GROUP = { companyIds: [COMPANY, SECOND_COMPANY] };
const DEZ = { month: 12, year: 2026 };

const period = (id: string, extra: Row = {}): Row => ({
  id, company_id: COMPANY, reference_month: "2026-12-01", status: "open", archived_at: null,
  created_at: "2026-12-02T12:00:00Z", closed_at: null, companies: { company_name: "Matriz" }, ...extra,
});
let sequence = 0;
const entry = (collaborator_id: string, type: string, extra: Row = {}): Row => ({
  id: `e${++sequence}`, company_id: COMPANY, collaborator_id, type, ...DEZ, value: 1234.56,
  external_id: null, archived_period_id: null, ...extra,
});
const review = (period_id: string, collaborator_id: string, extra: Row = {}): Row => ({
  id: `r${++sequence}`, period_id, collaborator_id, is_reviewed: false, director_status: null, ...extra,
});

/** Matriz aprovada pela diretoria e filial ainda em rascunho, na mesma competência. */
const folha = (): Db => ({
  collaborators: [
    person("ana"), person("bia"), person("caio"),
    person("temp", { is_temp: true }),
    person("fora", { admission_date: "2026-12-31" }),
    person("futuro", { admission_date: "2027-01-01" }),
    person("filial", { company_id: SECOND_COMPANY }),
    person("saiu", { status: "inativo" }),
  ],
  payroll_periods: [
    period("p1", { status: "aprovado_diretoria" }),
    period("p2", { company_id: SECOND_COMPANY, companies: { company_name: "Filial" } }),
    period("teste", { status: "closed", archived_at: "2026-12-10T12:00:00Z" }),
    period("nov", { reference_month: "2026-11-01", status: "exported" }),
    period("alheio", { company_id: OTHER_COMPANY }),
  ],
  payroll_entries: [
    entry("ana", "salario_base"), entry("ana", "hora_extra"), entry("ana", "hora_extra"),
    entry("bia", "salario_base"), entry("bia", "falta"),
    entry("caio", "bonificacao"),
    entry("temp", "bonificacao", { external_id: "ferias-1" }),
    entry("saiu", "tipo_novo"),
    entry("filial", "salario_base", { company_id: SECOND_COMPANY }),
    // Bia mudou de empresa no mês: está nas duas folhas.
    entry("bia", "hora_extra", { company_id: SECOND_COMPANY }),
    // Não contam: folha arquivada, outro mês, outro ano e empresa de fora.
    entry("fora", "falta", { archived_period_id: "teste" }),
    entry("fora", "falta", { month: 11 }),
    entry("fora", "falta", { year: 2025 }),
    entry("alheio", "falta", { company_id: OTHER_COMPANY }),
  ],
  payroll_collaborator_reviews: [
    review("p1", "ana", { is_reviewed: true, director_status: "aprovado" }),
    review("p1", "bia", { is_reviewed: true, director_status: "aprovado" }),
    review("p2", "bia", { director_status: "atencao" }),
    review("p1", "caio", { is_reviewed: true, director_status: "novo" }),
    review("nov", "temp", { is_reviewed: true, director_status: "aprovado" }),
    review("p1", "sem-lancamento", { is_reviewed: true, director_status: "atencao" }),
  ],
  payroll_period_notes: [
    { id: "n1", period_id: "p1", is_resolved: false }, { id: "n2", period_id: "p2", is_resolved: false },
    { id: "n3", period_id: "p1", is_resolved: true }, { id: "n4", period_id: "nov", is_resolved: false },
  ],
  payroll_alerts: [
    { id: "a1", period_id: "p1", severity: "warning", resolved_at: null },
    { id: "a2", period_id: "p2", severity: "warning", resolved_at: null },
    { id: "a3", period_id: "p2", severity: "novidade", resolved_at: null },
    { id: "a4", period_id: "p1", severity: "critical", resolved_at: "2026-12-05T12:00:00Z" },
    { id: "a5", period_id: "teste", severity: "critical", resolved_at: null },
  ],
  payroll_validations: [
    { id: "v1", company_id: COMPANY, reference_month: "2026-12-01", items_total: 10, items_resolved: 1, created_at: "2026-12-10T12:00:00Z" },
    { id: "v2", company_id: COMPANY, reference_month: "2026-12-01", items_total: 8, items_resolved: 7, created_at: "2026-12-11T12:00:00Z" },
    { id: "v3", company_id: SECOND_COMPANY, reference_month: "2026-12-01", items_total: 4, items_resolved: 1, created_at: "2026-12-09T12:00:00Z" },
    { id: "v4", company_id: SECOND_COMPANY, reference_month: "2026-11-01", items_total: 90, items_resolved: 0, created_at: "2026-12-12T12:00:00Z" },
  ],
  payslips: [
    { id: "s1", company_id: COMPANY, collaborator_id: "ana", ...DEZ },
    { id: "s2", company_id: COMPANY, collaborator_id: "ana", ...DEZ },
    { id: "s3", company_id: COMPANY, collaborator_id: "saiu", ...DEZ },
    { id: "s4", company_id: COMPANY, collaborator_id: "bia", month: 11, year: 2026 },
  ],
  payroll_payable_lines: ["pago", "recusado", "enviando", "conferindo", "sem-chave", "recusado-pago"].map((id) => ({
    id: `l-${id}`, period_id: "p1", company_id: COMPANY, entry_id: id,
    payee_pix_key_type: id === "sem-chave" ? null : "cpf", payroll_entries: { type: "salario_base", year: 2026 },
  })).concat([
    // Folha devolvida ao RH guarda as linhas antigas, mas nada está liberado.
    { id: "l-antiga", period_id: "p2", company_id: SECOND_COMPANY, entry_id: "antiga", payee_pix_key_type: null, payroll_entries: { type: "salario_base", year: 2026 } },
  ]),
  payroll_payments: [
    { id: "g1", period_id: "p1", company_id: COMPANY, entry_id: "pago", paid_at: "2026-12-15T12:00:00Z" },
    { id: "g2", period_id: "p1", company_id: COMPANY, entry_id: "recusado-pago", paid_at: "2026-12-15T12:00:00Z" },
    { id: "g3", period_id: "p1", company_id: COMPANY, entry_id: "recusado", paid_at: null },
    { id: "g4", period_id: "p1", company_id: COMPANY, entry_id: "sem-linha", paid_at: "2026-12-15T12:00:00Z" },
  ],
  payroll_pix_transfers: [
    ["pago", 2, "settled"], ["pago", 1, "failed"], ["recusado", 1, "unknown"], ["recusado", 2, "failed"],
    ["enviando", 1, "estado_novo"], ["conferindo", 1, "unknown"], ["recusado-pago", 1, "failed"], ["sem-linha", 1, "failed"],
  ].map(([entry_id, attempt, status], i) => ({ id: `t${i}`, period_id: "p1", entry_id, attempt, status })),
});

describe("insights-dna: folha", () => {
  it("resume a folha atual das empresas do grupo, sem arquivados nem outra competência", async () => {
    const out = await run(payroll, folha(), GROUP);
    expect(out.logs).toEqual([]);
    expect(out.metrics).toEqual({
      payrollPeople: 6, // ana, bia (duas folhas), caio, temp, saiu e filial
      payrollReviewed: 1, // ana; bia falta na filial e caio só tem custo de setor
      payrollReviewPending: 4,
      payrollOpenNotes: 2,
      payrollAlertsOpen: 3,
      payrollValidation: 66.7, // (7 + 1) de (8 + 4), só a mais recente de cada empresa
      payrollPaid: 2,
      payrollUnpaid: 4,
      payrollPaidRate: 33.3,
      payrollPixFailed: 1,
      payrollPixInFlight: 1,
      payrollPixChecking: 1,
      payrollMissingPix: 1,
      payrollActiveMissing: 1, // fora; futuro só entra em janeiro
      payrollOvertimePeople: 2,
      payrollAbsencePeople: 1,
      payslipsDelivered: 2,
      payslipsPending: 4, // bia, caio, fora e filial; avulso não conta
      payrollDaysToClose: 7,
      benefitsPeople: 0,
    });
    expect(out.tables.payrollDirector).toEqual([
      { name: "Aprovado", people: 1 }, { name: "Com atenção", people: 1 },
      { name: "Sem parecer", people: 3 }, { name: "Outra situação", people: 1 },
    ]);
    expect(out.tables.payrollAlerts).toEqual([
      { name: "Crítico", count: 0 }, { name: "Atenção", count: 2 }, { name: "Aviso", count: 0 }, { name: "Outros", count: 1 },
    ]);
  });

  describe("na virada do mês, com cada empresa em uma competência", () => {
    // A segue em dezembro; B e C abriram janeiro; D parou em novembro e E em outubro.
    const [A, B, C, D, E] = [COMPANY, SECOND_COMPANY, ...["c", "d", "e"].map((x) => `${x.repeat(8)}-1111-4111-8111-111111111111`)];
    const at = { companyIds: [A, B, C, D, E], day: "2027-01-04", now: new Date("2027-01-04T15:00:00Z") };
    const [OUT, NOV, JAN] = [{ month: 10, year: 2026 }, { month: 11, year: 2026 }, { month: 1, year: 2027 }];
    const month = (id: string, company_id: string, reference_month: string, status: string) => period(id, { company_id, reference_month, status });
    const line = (id: string, period_id: string, company_id: string, payee_pix_key_type: string | null = "cpf"): Row =>
      ({ id, period_id, company_id, entry_id: id, payee_pix_key_type, payroll_entries: { type: "salario_base", year: 2026 } });
    const alert = (period_id: string, severity: string): Row => ({ id: `a${++sequence}`, period_id, severity, resolved_at: null });
    const validation = (company_id: string, reference_month: string, items_total: number, items_resolved: number): Row =>
      ({ id: `v${++sequence}`, company_id, reference_month, items_total, items_resolved, created_at: "2026-12-20T12:00:00Z" });
    const paid = (entry_id: string, period_id: string): Row => ({ id: `g-${entry_id}`, entry_id, period_id, paid_at: "2027-01-02T12:00:00Z" });
    const virada = (extraPayments: Row[] = []): Db => ({
      collaborators: [
        person("ana"), person("aldo"),
        person("bia", { company_id: B }), person("bruno", { company_id: B, admission_date: "2027-01-31" }),
        person("caio", { company_id: C }), person("davi", { company_id: D }),
        person("dora", { company_id: D, admission_date: "2026-12-01" }), person("eva", { company_id: E }),
      ],
      payroll_periods: [
        month("a-dez", A, "2026-12-01", "aprovado_diretoria"), month("a-nov", A, "2026-11-01", "closed"),
        month("b-jan", B, "2027-01-01", "open"), month("b-dez", B, "2026-12-01", "closed"), month("b-nov", B, "2026-11-01", "closed"),
        month("c-jan", C, "2027-01-01", "open"), month("c-dez", C, "2026-12-01", "exported"),
        month("d-nov", D, "2026-11-01", "open"), month("e-out", E, "2026-10-01", "aprovado_diretoria"),
      ],
      payroll_entries: [
        entry("ana", "salario_base"), entry("ana", "falta", NOV),
        entry("bia", "salario_base", { company_id: B }), entry("bia", "hora_extra", { company_id: B, ...JAN }),
        entry("antigo", "falta", { company_id: B, ...NOV }), entry("ano-passado", "falta", { company_id: B, ...JAN, year: 2026 }),
        entry("caio", "falta", { company_id: C }), entry("davi", "salario_base", { company_id: D, ...NOV }),
        entry("eva", "falta", { company_id: E, ...OUT }),
        // Lançado pela agenda antes de a empresa abrir janeiro.
        entry("aldo", "hora_extra", JAN),
      ],
      payroll_collaborator_reviews: [
        review("a-dez", "ana", { is_reviewed: true, director_status: "aprovado" }),
        review("b-dez", "bia", { is_reviewed: true, director_status: "aprovado" }),
        review("d-nov", "davi", { is_reviewed: true, director_status: "atencao" }),
      ],
      payroll_period_notes: ["a-dez", "b-dez", "c-dez", "e-out"].map((id) => ({ id: `n-${id}`, period_id: id, is_resolved: false })),
      payroll_alerts: [alert("a-dez", "warning"), alert("b-dez", "critical"), alert("b-jan", "info"), alert("c-dez", "critical"), alert("e-out", "critical")],
      payroll_validations: [
        validation(A, "2026-12-01", 10, 5), validation(B, "2026-12-01", 10, 10),
        validation(A, "2026-11-01", 100, 0), validation(B, "2026-11-01", 100, 0), validation(C, "2026-12-01", 100, 0),
      ],
      payslips: [
        { id: "s1", company_id: A, collaborator_id: "ana", ...DEZ }, { id: "s2", company_id: B, collaborator_id: "bia", ...DEZ },
        { id: "s3", company_id: A, collaborator_id: "aldo", ...NOV }, { id: "s4", company_id: C, collaborator_id: "caio", ...DEZ },
      ],
      payroll_payable_lines: [
        line("a0", "a-nov", A), line("a1", "a-dez", A), line("a2", "a-dez", A), line("b1", "b-dez", B), line("b2", "b-dez", B, null),
        line("b3", "b-nov", B), line("c1", "c-dez", C), line("e1", "e-out", E),
      ],
      payroll_payments: [paid("a1", "a-dez"), paid("b1", "b-dez"), paid("c1", "c-dez"), ...extraPayments],
      payroll_pix_transfers: ["b2", "b3", "e1"].map((entry_id, i) => ({
        id: `t${i}`, period_id: ["b-dez", "b-nov", "e-out"][i], entry_id, attempt: 1, status: "failed",
      })),
    });

    it("uma empresa abrir o mês não apaga as outras nem o que ela ainda deve do anterior", async () => {
      const out = await run(payroll, virada(), at);
      expect(out.logs).toEqual([]);
      expect(out.metrics).toMatchObject({
        payrollPeople: 3, // ana, bia e davi, cada um na folha da empresa dele
        payrollActiveMissing: 3, // aldo, bruno e caio; dora entrou depois da folha dela e E está parada
        payrollReviewed: 2,
        payrollReviewPending: 1, // bia: a conferência de dezembro não vale em janeiro
        payrollOvertimePeople: 1,
        payrollAbsencePeople: 0,
        payrollOpenNotes: 1,
        payrollAlertsOpen: 2,
        payrollValidation: 50,
        payslipsDelivered: 1,
        payslipsPending: 5, // aldo, bia, bruno, caio e davi
        // Dezembro das três: A está nele, e B e C ainda não liberaram janeiro. A sobra
        // de novembro em A não entra, para a mesma pessoa não contar em dois meses.
        payrollPaid: 3,
        payrollUnpaid: 2,
        payrollPaidRate: 60,
        payrollMissingPix: 1,
        payrollPixFailed: 1,
      });
      expect(out.tables.payrollDirector).toEqual([
        { name: "Aprovado", people: 1 }, { name: "Com atenção", people: 1 }, { name: "Sem parecer", people: 1 },
      ]);
      expect(out.tables.payrollAlerts).toEqual([
        { name: "Crítico", count: 0 }, { name: "Atenção", count: 1 }, { name: "Aviso", count: 1 },
      ]);
    });

    it("a competência anterior sai quando todas as empresas a pagaram, sem mexer no resto", async () => {
      const [before, partial, done] = await Promise.all(
        [[], [paid("b2", "b-dez")], [paid("b2", "b-dez"), paid("a2", "a-dez")]].map((extra) => run(payroll, virada(extra), at)),
      );
      // B terminou de pagar e A não: pagar nunca diminui o total nem o percentual.
      expect(partial.metrics).toEqual({
        ...before.metrics, payrollPaid: 4, payrollUnpaid: 1, payrollPaidRate: 80, payrollMissingPix: 0, payrollPixFailed: 0,
      });
      // Tudo pago: fica só A, que ainda não abriu janeiro.
      expect(done.metrics).toEqual({ ...partial.metrics, payrollPaid: 2, payrollUnpaid: 0, payrollPaidRate: 100 });
      expect(done.tables).toEqual(before.tables);
    });

    it("abrir o mês não muda os pagamentos do grupo; liberar o mês novo muda", async () => {
      const payments = async (january: string | null) => {
        const db = virada();
        // Todas em dezembro; sem E, que sairia pela janela de dois meses.
        db.payroll_periods = db.payroll_periods.filter((row) => row.company_id !== E && row.reference_month !== "2027-01-01");
        if (january) db.payroll_periods.push(month("a-jan", A, "2027-01-01", january));
        db.payroll_payable_lines.push(line("a3", "a-jan", A));
        const { payrollPaid, payrollUnpaid, payrollPaidRate } = (await run(payroll, db, at)).metrics;
        return { payrollPaid, payrollUnpaid, payrollPaidRate };
      };
      const before = await payments(null);
      expect(before).toEqual({ payrollPaid: 3, payrollUnpaid: 2, payrollPaidRate: 60 });
      expect(await payments("open")).toEqual(before);
      // Em A valem só as linhas de janeiro: a3. B e C seguem em dezembro.
      expect(await payments("aprovado_diretoria")).toEqual({ payrollPaid: 2, payrollUnpaid: 2, payrollPaidRate: 50 });
    });
  });

  it.each([
    ["6 empresas: os 12 meses inteiros", 6, 72, "2026-01"],
    ["17 empresas: sai o mês mais antigo inteiro", 17, 187, "2026-02"],
  ])("tabela de folhas não corta mês pela metade, %s", async (_case, companies, rows, oldest) => {
    const companyIds = Array.from({ length: companies }, (_, i) => `${String(i).padStart(8, "0")}-1111-4111-8111-111111111111`);
    const months = Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}`);
    const out = await run(payroll, {
      payroll_periods: companyIds.flatMap((company_id, i) =>
        months.map((name) => period(`${name}-${i}`, { company_id, reference_month: `${name}-01`, companies: { company_name: `Empresa ${i}` } }))),
    }, { companyIds });
    const table = out.tables.payrollPeriods!;
    expect(table).toHaveLength(rows);
    expect([table[0].month, table.at(-1)!.month]).toEqual(["2026-12", oldest]);
    for (const name of new Set(table.map((row) => row.month))) {
      expect(table.filter((row) => row.month === name)).toHaveLength(companies);
    }
  });

  it("não lê valor, texto livre nem chave Pix", async () => {
    const out = await run(payroll, folha(), { ...GROUP, includeNames: true });
    expect(out.lists).toEqual({});
    for (const { table, columns } of out.requests) {
      if (table !== "collaborators") expect(columns.split(",")).not.toContain("name");
      expect(columns, table).not.toMatch(/\b(value|amount|net_amount|gross|salary|components|discounts|observation|body|message|context|reason|notes|description|payee_\w*(?<!pix_key_type)|cpf|file_url)\b/);
    }
  });

  it("lista as folhas de 12 meses e usa a mais nova até o mês corrente", async () => {
    const db: Db = {
      collaborators: [person("ana")],
      payroll_periods: [
        period("a", { reference_month: "2026-01-01", status: "estado_novo", companies: null }),
        period("velha", { reference_month: "2025-12-01" }),
        period("janeiro", { reference_month: "2027-01-01" }),
        period("b", { reference_month: "2026-11-01", status: "closed", created_at: "2026-11-02T01:00:00Z", closed_at: "2026-12-01T02:00:00Z" }),
        period("c", { reference_month: "2026-11-01", status: "aprovado_rh", company_id: SECOND_COMPANY, companies: { company_name: "Filial" } }),
      ],
    };
    const out = await run(payroll, db, { ...GROUP, day: "2026-12-25" });
    expect(out.tables.payrollPeriods).toEqual([
      { month: "2026-11", company: "Filial", status: "Aprovado RH", openedOn: "2026-12-02", closedOn: null },
      { month: "2026-11", company: "Matriz", status: "Fechado", openedOn: "2026-11-01", closedOn: "2026-11-30" },
      { month: "2026-01", company: "Empresa sem nome", status: "Outra situação", openedOn: "2026-12-02", closedOn: null },
    ]);
    // Folha de novembro aberta e vazia: zero de verdade; sem validação não há percentual.
    expect(out.metrics).toMatchObject({
      payrollPeople: 0, payrollReviewed: 0, payrollActiveMissing: 1, payslipsPending: 1,
      payrollValidation: null, payrollDaysToClose: 0,
    });
  });

  it("sem folha ou sem aprovação da diretoria responde null, não zero", async () => {
    const none = await run(payroll, { collaborators: [person("ana")] }, { day: "2026-12-26" });
    const { benefitsPeople, ...rest } = none.metrics;
    expect(benefitsPeople).toBe(0);
    expect(Object.values(rest).every((value) => value === null)).toBe(true);
    expect(none.tables).toEqual({ payrollPeriods: [], payrollDirector: null, payrollAlerts: null, bonus13: null, benefits: [] });

    const draft = await run(payroll, {
      payroll_periods: [period("p1", { status: "aprovado_rh" })],
      payroll_validations: [{ id: "v1", company_id: COMPANY, reference_month: "2026-12-01", items_total: 0, items_resolved: 0, created_at: "2026-12-10T12:00:00Z" }],
    });
    expect(draft.metrics).toMatchObject({
      payrollPeople: 0, payrollOpenNotes: 0, payrollAlertsOpen: 0, payrollValidation: 100,
      payrollPaid: null, payrollUnpaid: null, payrollPaidRate: null, payrollPixFailed: null,
      payrollPixInFlight: null, payrollPixChecking: null, payrollMissingPix: null,
    });

    // Fechada direto do rascunho: sem linha congelada, o que foi pago à mão não aparece em lugar nenhum.
    const closed = await run(payroll, {
      payroll_periods: [period("p1", { status: "closed" })],
      payroll_payments: [{ id: "g1", period_id: "p1", entry_id: "e1", paid_at: "2026-12-15T12:00:00Z" }],
    });
    expect(closed.logs).toEqual([]);
    expect(closed.metrics).toMatchObject({
      payrollPeople: 0, payrollPaid: null, payrollUnpaid: null, payrollPaidRate: null, payrollPixFailed: null,
      payrollPixInFlight: null, payrollPixChecking: null, payrollMissingPix: null,
    });
  });

  it("soma o 13º do ano por parcela e separa o que foi lançado na folha", async () => {
    const line = (id: string, extra: Row = {}, own: Row = {}): Row => ({
      id, company_id: COMPANY, entry_id: id,
      payroll_entries: { type: "decimo_terceiro", year: 2026, archived_period_id: null, ...extra }, ...own,
    });
    const parcel = (id: string, installment: string, paid_at: string | null, period_id = "b1"): Row =>
      ({ id, installment, paid_at, bonus_entries: { period_id } });
    const lines = [
      line("x1"), line("x2"), line("x3", { type: "salario_base" }), line("x4", { year: 2025 }),
      line("x5", { archived_period_id: "teste" }), line("x6", {}, { company_id: OTHER_COMPANY }),
    ];
    const db: Db = {
      bonus_periods: [
        { id: "b1", company_id: COMPANY, year: 2026 }, { id: "b2", company_id: COMPANY, year: 2025 },
        { id: "b3", company_id: OTHER_COMPANY, year: 2026 },
      ],
      bonus_payments: [
        parcel("q1", "second", null), parcel("q2", "first", "2026-11-30T12:00:00Z"), parcel("q3", "first", null),
        parcel("q4", "extra", null), parcel("q5", "first", null, "b2"), parcel("q6", "first", null, "b3"),
      ],
      payroll_payable_lines: lines,
      payroll_payments: lines.map((row) => ({ ...row, paid_at: row.id === "x2" ? null : "2026-12-01T12:00:00Z" })),
    };
    expect((await run(payroll, db)).tables.bonus13).toEqual([
      { name: "1ª parcela", paid: 1, total: 2 }, { name: "2ª parcela", paid: 0, total: 1 },
      { name: "Outros", paid: 0, total: 1 }, { name: "Lançado na folha", paid: 1, total: 2 },
    ]);
    expect((await run(payroll, { bonus_periods: db.bonus_periods })).tables.bonus13).toEqual([]);
    for (const table of ["bonus_payments", "payroll_payments"]) {
      const out = await run(payroll, db, { fail: [table] });
      expect(out.tables.bonus13).toBeNull();
      expect(out.logs).toEqual([{ area: "payroll", part: "decimo_terceiro", code: "unexpected" }]);
    }
  });

  it("conta cada ativo uma vez por categoria de benefício", async () => {
    const has = (collaborator_id: string, category: string, extra: Row = {}): Row => ({
      id: `${collaborator_id}-${category}-${++sequence}`, collaborator_id, benefits: { category },
      collaborators: { company_id: COMPANY, status: "ativo", ...extra },
    });
    const out = await run(payroll, {
      benefits_assignments: [
        has("ana", "transport"), has("bia", "transport"), has("ana", "meal"), has("ana", "meal"),
        has("bia", "other"), has("caio", "novidade"), has("saiu", "meal", { status: "inativo" }),
        has("alheio", "meal", { company_id: OTHER_COMPANY }),
      ],
    });
    expect(out.metrics.benefitsPeople).toBe(3);
    expect(out.tables.benefits).toEqual([
      { name: "Outros", people: 2 }, { name: "Transporte (VT)", people: 2 }, { name: "Alimentação (VR/VA)", people: 1 },
    ]);
  });

  it.each([
    ["payroll_collaborator_reviews", "conferencia", ["payrollReviewed", "payrollReviewPending"], ["payrollDirector"]],
    ["payroll_entries", "lancamentos", ["payrollPeople", "payrollReviewed", "payrollReviewPending", "payrollActiveMissing", "payrollOvertimePeople", "payrollAbsencePeople"], ["payrollDirector"]],
    ["payroll_period_notes", "observacoes", ["payrollOpenNotes"], []],
    ["payroll_alerts", "alertas", ["payrollAlertsOpen"], ["payrollAlerts"]],
    ["payroll_validations", "conciliacao", ["payrollValidation"], []],
    ["payslips", "contracheques", ["payslipsDelivered", "payslipsPending"], []],
    ["payroll_pix_transfers", "pix", ["payrollPixFailed", "payrollPixInFlight", "payrollPixChecking"], []],
    ["collaborators", "ativos", ["payrollActiveMissing", "payslipsPending", "payrollDaysToClose"], []],
    ["benefits_assignments", "beneficios", ["benefitsPeople"], ["benefits"]],
  ])("falha em %s só apaga os números dela", async (table, part, metrics, tables) => {
    const [whole, out] = await Promise.all([run(payroll, folha(), GROUP), run(payroll, folha(), { ...GROUP, fail: [table] })]);
    const nulls = (keys: readonly string[]) => Object.fromEntries(keys.map((key) => [key, null]));
    expect(out.logs).toEqual([{ area: "payroll", part, code: "unexpected" }]);
    expect(out.metrics).toEqual({ ...whole.metrics, ...nulls(metrics) });
    expect(out.tables).toEqual({ ...whole.tables, ...nulls(tables) });
  });

  it("falha nos pagamentos não vira zero pago", async () => {
    const out = await run(payroll, folha(), { ...GROUP, fail: ["payroll_payments"] });
    expect(out.metrics).toMatchObject({ payrollPeople: 6, payrollPaid: null, payrollUnpaid: null, payrollPaidRate: null, payrollPixFailed: null, payrollMissingPix: null });
  });
});
