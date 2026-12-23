import { describe, expect, it } from "vitest";
import { hiring } from "../../../supabase/functions/insights-dna/areas/hiring.ts";
import { COMPANY, type Db, OTHER_COMPANY, type Row, run, SECOND_COMPANY } from "./harness.ts";

// Hoje = 2026-12-18 12:00 em São Paulo. Meia-noite de SP = 03:00Z.
const job = (id: string, extra: Row = {}): Row => ({
  id, company_id: COMPANY, title: `Vaga ${id}`, regime: "clt", status: "open", vacancies_count: 1,
  description: "texto interno", ...extra,
});
let sequence = 0;
const application = (vacancy: Row, stage: string, extra: Row = {}): Row => ({
  id: `a${++sequence}`, company_id: vacancy.company_id, job_id: vacancy.id, stage,
  applied_at: "2026-10-10T12:00:00Z", rejected_reason: "motivo interno",
  job_openings: { status: vacancy.status }, ...extra,
});
const candidate = (extra: Row = {}): Row => ({
  id: `c${++sequence}`, company_id: COMPANY, name: "Candidata Sigilosa", email: "x@exemplo.test",
  is_active: true, source: "form_publico", created_at: "2026-12-10T12:00:00Z", ...extra,
});
const test = (status: string, app: Row, extra: Row = {}): Row => ({
  id: `t${++sequence}`, company_id: app.company_id, application_id: app.id, status,
  candidate_applications: { job_id: app.job_id, stage: app.stage }, ...extra,
});

const analyst = job("analista", { title: " Analista  de Suporte ", vacancies_count: 3, opened_at: "2026-12-08T15:00:00Z" });
const seller = job("vendedor", { regime: "pj", opened_at: "2026-12-13T18:00:00Z" });
const noDate = job("sem-data", { title: "rh@exemplo.test", regime: "temporario" });
const paused = job("pausada", { status: "paused" });
const filled = (id: string, opened_at: string | null, closed_at: string) => job(id, { status: "filled", opened_at, closed_at });
const outside = job("fora", { company_id: OTHER_COMPANY, opened_at: "2026-12-01T12:00:00Z" });

const db: Db = {
  job_openings: [
    seller, noDate, analyst, paused, outside,
    filled("no-mes", "2026-11-01T03:00:00Z", "2026-12-01T03:00:00Z"), // 30 dias
    filled("mes-passado", "2026-11-11T02:59:59Z", "2026-12-01T02:59:59Z"), // 20 dias, 30/11 em SP
    filled("limite-180", "2026-06-12T03:00:00Z", "2026-06-22T03:00:00Z"), // 10 dias
    filled("antiga", "2026-01-01T03:00:00Z", "2026-06-22T02:59:59Z"),
    filled("sem-abertura", null, "2026-12-02T12:00:00Z"),
    job("nova-situacao", { status: "arquivada" }),
  ],
  candidate_applications: [
    application(analyst, "new", { applied_at: "2026-12-11T03:00:00Z" }), // 7 dias completos
    application(analyst, "new", { applied_at: "2026-12-11T03:00:01Z" }),
    application(analyst, "interview_hr"),
    application(analyst, "interview_manager"),
    application(analyst, "accepted", { id: "aceito-com-admissao" }),
    application(analyst, "rejected"),
    application(analyst, "withdrawn"),
    application(analyst, "estudo_de_caso"),
    application(seller, "accepted"),
    application(seller, "accepted"),
    application(paused, "interview_hr"),
    application(paused, "accepted"),
    application(outside, "new", { applied_at: "2026-12-18T12:00:00Z" }),
  ],
  admission_journeys: [
    { id: "j1", company_id: COMPANY, status: "cancelled", application_id: "aceito-com-admissao" },
    { id: "j2", company_id: COMPANY, status: "docs_pending", application_id: null },
  ],
};

describe("insights-dna: vagas e candidatos", () => {
  it("vagas: situação, posições, dias e preenchimento", async () => {
    const out = await run(hiring, db);
    expect(out.logs).toEqual([]);
    expect(out.metrics).toMatchObject({
      jobsOpen: 3,
      jobPositionsOpen: 5,
      jobPositionsRemaining: 3, // 3-1, 1-2 não fica negativo, 1-0
      jobsOpenAverageDays: 7, // 10 e 4 dias completos; a vaga sem data fica fora
      jobsWithoutApplicants: 1,
      jobsFilledMonth: 2,
      jobsAverageDaysToFill: 20,
    });
    expect(out.tables.jobsByStatus).toEqual([
      { name: "Rascunho", count: 0 },
      { name: "Aberta", count: 3 },
      { name: "Pausada", count: 1 },
      { name: "Preenchida", count: 5 },
      { name: "Cancelada", count: 0 },
      { name: "Outra situação", count: 1 },
    ]);
    expect(out.tables.jobsOpenList).toEqual([
      { name: "Analista de Suporte", regime: "CLT", positions: 3, days: 10, candidates: 6 },
      { name: "Vaga vendedor", regime: "PJ", positions: 1, days: 4, candidates: 2 },
      { name: "Vaga sem título", regime: "Outro", positions: 1, days: null, candidates: 0 },
    ]);
  });

  it("funil: só vagas abertas, etapa do RH em Outras etapas e encerrados à parte", async () => {
    const out = await run(hiring, db);
    expect(out.metrics).toMatchObject({
      applicationsInInterview: 2,
      applicationsWaitingScreening: 1,
      applicationsAccepted: 3, // inclui a vaga pausada; admissão cancelada já conta como iniciada
    });
    expect(out.tables.applicationsByStage).toEqual([
      { name: "Inscritos", count: 2 },
      { name: "Triagem", count: 0 },
      { name: "Entrevista RH", count: 1 },
      { name: "Testes", count: 0 },
      { name: "Entrevista Gestor", count: 1 },
      { name: "Proposta", count: 0 },
      { name: "Aceito", count: 3 },
      { name: "Outras etapas", count: 1 },
      { name: "Encerrados", count: 2 },
    ]);
  });

  it("candidaturas recebidas: dia civil de São Paulo e mês de 31 dias", async () => {
    const received = (applied_at: string, extra: Row = {}) => application(paused, "rejected", { applied_at, ...extra });
    const out = await run(hiring, {
      candidate_applications: [
        received("2026-12-01T03:00:00Z"), // dia 1: no mês, fora dos 30 dias
        received("2026-12-01T02:59:59Z"), // 30/11
        received("2026-12-02T03:00:00Z"), // primeiro dia da série
        received("2026-12-31T03:00:00Z"),
        received("2026-12-31T14:00:00Z", { company_id: SECOND_COMPANY }),
        received("2026-12-31T14:00:00Z", { company_id: OTHER_COMPANY }),
      ],
    }, { day: "2026-12-31", now: new Date("2026-12-31T15:00:00Z"), companyIds: [COMPANY, SECOND_COMPANY] });
    expect(out.metrics).toMatchObject({ applicationsMonth: 4, applicationsToday: 2 });
    const days = out.tables.applicationsByDay ?? [];
    expect(days).toHaveLength(30);
    expect(days.slice(0, 2)).toEqual([{ day: "2026-12-02", count: 1 }, { day: "2026-12-03", count: 0 }]);
    expect(days.at(-1)).toEqual({ day: "2026-12-31", count: 2 });
  });

  it("banco de talentos: só contagens, sem ler nome nem a origem digitada", async () => {
    const out = await run(hiring, {
      candidates: [
        candidate(), candidate(),
        candidate({ created_at: "2026-12-01T02:59:59Z", source: "Indicação da Fulana" }),
        candidate({ created_at: "2026-09-20T03:00:00Z", source: "linkedin", is_active: false }), // há 89 dias
        candidate({ created_at: "2026-09-20T03:00:00Z", source: "site" }),
        candidate({ created_at: "2026-09-20T02:59:59Z", source: "api_migracao" }),
        candidate({ source: null }),
        candidate({ company_id: OTHER_COMPANY }),
      ],
    }, { includeNames: true });
    expect(out.metrics).toMatchObject({ talentPool: 6, candidatesNewMonth: 3 });
    expect(out.tables.candidatesBySource).toEqual([
      { name: "Outras origens", count: 3 },
      { name: "Formulário do site", count: 2 },
      { name: "Não informada", count: 1 },
    ]);
    const reads = out.requests.filter((request) => request.table === "candidates");
    expect(new Set(reads.map((request) => request.columns))).toEqual(new Set(["id"]));
    expect(reads.every((request) => request.to === 0)).toBe(true);
  });

  it("testes: pendentes só de candidatura viva em vaga aberta", async () => {
    const [alive, rejected, closed] = [application(analyst, "tests"), application(analyst, "rejected"), application(paused, "tests")];
    const out = await run(hiring, {
      job_openings: [analyst, paused],
      application_tests: [
        test("not_started", alive), test("in_progress", alive),
        test("not_started", rejected), test("not_started", closed),
        test("completed", alive, { completed_at: "2026-12-01T03:00:00Z" }),
        test("reviewed", closed, { completed_at: "2026-12-05T12:00:00Z" }),
        test("completed", alive, { completed_at: "2026-12-01T02:59:59Z" }),
      ],
    });
    expect(out.metrics).toMatchObject({ testsAwaiting: 2, testsCompletedMonth: 2 });
  });

  it("sem vaga: zero é zero, média sem amostra é null", async () => {
    const out = await run(hiring, {});
    expect(out.metrics).toMatchObject({
      jobsOpen: 0, jobPositionsRemaining: 0, talentPool: 0, jobsOpenAverageDays: null, jobsAverageDaysToFill: null,
    });
    expect(out.tables.jobsOpenList).toEqual([]);
  });

  it("tabela que falha derruba só os números dela", async () => {
    const noApplications = await run(hiring, db, { fail: ["candidate_applications"] });
    expect(noApplications.metrics).toMatchObject({
      jobsOpen: 3, jobsFilledMonth: 2, talentPool: 0, testsAwaiting: 0,
      jobPositionsRemaining: null, jobsWithoutApplicants: null, applicationsMonth: null, applicationsToday: null,
      applicationsInInterview: null, applicationsWaitingScreening: null, applicationsAccepted: null,
    });
    expect(noApplications.tables).toMatchObject({ applicationsByStage: null, applicationsByDay: null });
    expect(noApplications.tables.jobsOpenList?.map((row) => row.candidates)).toEqual([null, null, null]);

    const noJobs = await run(hiring, db, { fail: ["job_openings", "candidates"] });
    expect(noJobs.metrics).toMatchObject({
      jobsOpen: null, jobPositionsOpen: null, jobPositionsRemaining: null, jobsWithoutApplicants: null,
      jobsFilledMonth: null, testsAwaiting: null, talentPool: null, candidatesNewMonth: null,
      applicationsInInterview: 2, applicationsAccepted: 3,
    });
    expect(noJobs.tables).toMatchObject({ jobsByStatus: null, jobsOpenList: null, candidatesBySource: null });
  });
});
