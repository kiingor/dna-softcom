import { describe, expect, it } from "vitest";
import { admissions } from "../../../supabase/functions/insights-dna/areas/admissions.ts";
import { COMPANY, type Db, enumColumns, OTHER_COMPANY, type Row, run } from "./harness.ts";

// Etapa que o banco venha a ganhar antes de a função conhecer o rótulo.
enumColumns.get("admission_journeys.status")?.add("etapa_nova");

// Hoje = 2026-12-18 12:00 em São Paulo. Meia-noite de SP = 03:00Z.
const journey = (id: string, status: string, extra: Row = {}): Row => ({
  id, company_id: COMPANY, status, regime: "clt", candidate_name: `Candidato${id} Sobrenome`,
  created_at: "2026-12-16T12:00:00Z", status_entered_at: null, token_expires_at: "2027-01-10T12:00:00Z",
  position_id: null, candidate_cpf: "000", ...extra,
});
let sequence = 0;
const doc = (of: Row, doc_type: string, status: string, uploaded_at: string | null = null): Row => ({
  id: `d${++sequence}`, company_id: of.company_id, journey_id: of.id, doc_type, status, uploaded_at,
  notes: "texto livre", admission_journeys: { status: of.status },
});

const stuck = journey("a", "docs_pending", {
  created_at: "2026-12-13T03:00:00Z", position_id: "p1", status_entered_at: "2026-12-13T03:00:00Z",
  token_expires_at: "2026-12-18T14:59:59Z",
});
const almost = journey("b", "docs_pending", {
  created_at: "2026-12-13T03:00:01Z", position_id: "p2", status_entered_at: "2026-12-08T15:00:00Z", regime: "pj",
});
const ready = journey("c", "docs_in_review", { created_at: "2026-11-30T12:00:00Z", token_expires_at: "2026-12-01T12:00:00Z" });
const returned = journey("d", "docs_in_review", { position_id: "p1", token_expires_at: "2026-12-17T12:00:00Z" });
const newStage = journey("e", "etapa_nova", { regime: "temporario", candidate_name: "123", token_expires_at: null });
const admitted = journey("f", "admitted", { created_at: "2026-11-21T12:00:00Z", status_entered_at: "2026-12-01T12:00:00Z" });
const outside = journey("z", "docs_pending", { company_id: OTHER_COMPANY, created_at: "2026-01-01T12:00:00Z" });

const db: Db = {
  admission_journeys: [
    newStage, returned, ready, almost, stuck, admitted, outside,
    journey("g", "admitted", { created_at: "2026-09-12T03:00:00Z", status_entered_at: "2026-09-20T03:00:00Z" }), // 90º dia
    journey("h", "admitted", { created_at: "2026-01-12T03:00:00Z", status_entered_at: "2026-09-20T02:59:59Z" }),
    journey("i", "cancelled", { created_at: "2026-12-01T03:00:00Z" }),
  ],
  admission_documents: [
    doc(stuck, "rg", "pending"), doc(stuck, "outro", "pending"), doc(stuck, "outro", "pending"),
    doc(stuck, "atestado_exame", "pending"), doc(stuck, "atestado_exame", "submitted", "2026-12-17T15:00:00Z"),
    doc(almost, "rg", "pending"), doc(almost, "formulario_novo", "pending"),
    doc(almost, "cpf", "ai_validating", "2026-12-15T14:00:00Z"),
    doc(ready, "rg", "approved"), doc(ready, "atestado_exame", "approved"),
    doc(returned, "rg", "needs_adjustment", "2026-12-01T12:00:00Z"), doc(returned, "cpf", "approved"),
    doc(newStage, "rg", "situacao_nova"),
    doc(admitted, "rg", "submitted", "2026-01-01T12:00:00Z"), doc(outside, "rg", "pending"),
  ],
  positions: [
    { id: "p1", company_id: COMPANY, name: "Analista", team_id: "t1", salary: 9999 },
    { id: "p2", company_id: COMPANY, name: "Vendedor", team_id: null },
  ],
  teams: [{ id: "t1", company_id: COMPANY, name: "Suporte" }],
};

describe("insights-dna: admissões", () => {
  it("andamento, paradas, mês e prazos", async () => {
    const out = await run(admissions, db);
    expect(out.logs).toEqual([]);
    expect(out.metrics).toEqual({
      admissionsInProgress: 5,
      admissionsStuck: 1, // 5 dias completos até a meia-noite, como na tela inicial
      admissionsReady: 1,
      admissionsStartedMonth: 5, // inclui a cancelada
      admissionsCompletedMonth: 1,
      admissionsAverageDays: 9, // 10 e 8 dias
      admissionsExpiredLinks: 2, // aguardando documentos e documento devolvido
      admissionDocsToReview: 2,
      admissionDocsOldestDays: 3,
      admissionsExamPending: 1,
    });
  });

  it.each([
    ["documento por enviar", "docs_pending", ["approved", "pending"], 1],
    ["RH anexou o que faltava e a etapa não mudou", "docs_pending", ["approved", "submitted"], 0],
    ["documento devolvido depois da entrega", "docs_in_review", ["approved", "needs_adjustment"], 1],
    ["tudo entregue", "docs_in_review", ["ai_validating"], 0],
    ["admissão ainda sem documentos", "docs_pending", [], 1],
    ["testes por fazer, documentos entregues", "tests_pending", ["submitted"], 1],
  ])("link vencido, %s", async (_case, status, documents, expected) => {
    const expired = journey("v", status, { token_expires_at: "2026-12-18T14:59:59Z" });
    const out = await run(admissions, {
      admission_journeys: [expired],
      admission_documents: documents.map((situation) => doc(expired, "rg", situation)),
    });
    expect(out.metrics.admissionsExpiredLinks).toBe(expected);
  });

  it("quebras por etapa, setor e documento", async () => {
    const out = await run(admissions, db);
    expect(out.tables).toEqual({
      admissionsByStage: [
        { name: "Aguardando docs", count: 2, days: 8 }, // 5 e 10 dias
        { name: "Em revisão", count: 2, days: null },
        { name: "Outras etapas", count: 1, days: null },
      ],
      admissionsByTeam: [{ name: "Suporte", count: 2 }, { name: "Sem setor", count: 3 }],
      admissionDocs: [
        { name: "Pendente", documents: 5, exams: 1 },
        { name: "Enviado", documents: 0, exams: 1 },
        { name: "Validando IA", documents: 1, exams: 0 },
        { name: "Aprovado", documents: 2, exams: 1 },
        { name: "Pedir ajuste", documents: 1, exams: 0 },
        { name: "Outra situação", documents: 1, exams: 0 },
      ],
      admissionDocsMissing: [{ name: "RG", count: 2 }, { name: "Outros", count: 2 }],
    });
  });

  it("lista só com a trava, só com o primeiro nome e da mais antiga para a mais nova", async () => {
    const closed = await run(admissions, db);
    expect(closed.lists).toEqual({});
    expect(closed.requests.some((request) => request.columns.includes("candidate_name"))).toBe(false);

    const out = await run(admissions, db, { includeNames: true });
    expect(out.lists.admissionsList).toEqual([
      { name: "Candidatoc", position: "Cargo não informado", regime: "CLT", stage: "Em revisão", days: 18 },
      { name: "Candidatoa", position: "Analista", regime: "CLT", stage: "Aguardando docs", days: 5 },
      { name: "Candidatob", position: "Vendedor", regime: "PJ", stage: "Aguardando docs", days: 5 },
      { name: "Candidatod", position: "Analista", regime: "CLT", stage: "Em revisão", days: 2 },
      // Sem primeiro nome legível a linha sai da lista; o total continua com ela.
    ]);
    expect(out.metrics.admissionsInProgress).toBe(5);
    // O nome é pedido só de quem aparece na lista.
    const names = out.requests.filter((request) => request.columns.includes("candidate_name"));
    expect(names.map((request) => request.filters)).toEqual([
      [{ op: "in", column: "id", value: ["c", "a", "b", "d", "e"] }],
    ]);
  });

  it("nem a lista nem a contagem por etapa dizem que alguém está na etapa de exame", async () => {
    const statuses = [...enumColumns.get("admission_journeys.status")!].filter((status) => status !== "admitted" && status !== "cancelled");
    const out = await run(admissions, {
      admission_journeys: statuses.map((status, i) => journey(String.fromCharCode(97 + i), status)),
    }, { includeNames: true });
    const list = out.lists.admissionsList!;
    expect(list).toHaveLength(statuses.length);
    expect(JSON.stringify(list)).not.toMatch(/exame/i);
    // O rótulo do exame é o mesmo de etapas sem exame.
    expect(list.filter((row) => row.stage === "Em finalização")).toHaveLength(4);
    expect(JSON.stringify(out.tables.admissionsByStage)).not.toMatch(/exame/i);
    expect(out.tables.admissionsByStage).toContainEqual({ name: "Em finalização", count: 4, days: null });
  });

  it.each([
    ["4 em andamento, 1 com exame pendente", 4, 1, false],
    ["5 em andamento, 4 com exame pendente", 5, 4, true],
    ["5 em andamento, todas com exame pendente", 5, 5, false],
  ])("exame da admissão não aponta ninguém: %s", async (_case, total, pending, shown) => {
    const journeys = Array.from({ length: total }, (_, i) => journey(`j${i}`, "docs_in_review"));
    const out = await run(admissions, {
      admission_journeys: journeys,
      admission_documents: journeys.flatMap((row, i) => [
        doc(row, "rg", "approved"), doc(row, "atestado_exame", i < pending ? "needs_adjustment" : "approved"),
      ]),
    });
    expect(out.metrics.admissionsExamPending).toBe(shown ? pending : null);
    const approvedExams = total - pending;
    expect(out.tables.admissionDocs).toEqual([
      { name: "Aprovado", documents: total + (shown ? 0 : approvedExams), exams: shown ? approvedExams : null },
      { name: "Pedir ajuste", documents: shown ? 0 : pending, exams: shown ? pending : null },
    ]);
  });

  it("com poucas admissões, o exame pendente não sai pela diferença entre as quebras", async () => {
    const only = journey("marta", "docs_pending");
    const out = await run(admissions, {
      admission_journeys: [only],
      admission_documents: [doc(only, "rg", "approved"), doc(only, "cpf", "pending"), doc(only, "atestado_exame", "pending")],
    });
    expect(out.tables.admissionDocs).toEqual([
      { name: "Pendente", documents: 2, exams: null }, { name: "Aprovado", documents: 1, exams: null },
    ]);
    expect(out.tables.admissionDocsMissing).toEqual([{ name: "CPF", count: 1 }, { name: "Outros", count: 1 }]);
  });

  it("documento de admissão de outra empresa não entra, mesmo gravado com a empresa do escopo", async () => {
    const stray = { ...doc(outside, "atestado_exame", "submitted", "2026-12-01T12:00:00Z"), company_id: COMPANY };
    const [clean, mixed] = await Promise.all([
      run(admissions, db),
      run(admissions, { ...db, admission_documents: [...db.admission_documents, stray] }),
    ]);
    expect(mixed.metrics).toEqual(clean.metrics);
    expect(mixed.tables).toEqual(clean.tables);
  });

  it("sem admissão em andamento não lê documentos e a espera é null", async () => {
    const out = await run(admissions, { admission_journeys: [admitted] }, { includeNames: true });
    expect(out.metrics).toMatchObject({
      admissionsInProgress: 0, admissionsReady: 0, admissionDocsToReview: 0, admissionDocsOldestDays: null,
      admissionsExamPending: null,
    });
    expect(out.lists.admissionsList).toEqual([]);
    expect(out.requests.some((request) => request.table === "admission_documents")).toBe(false);
  });

  it("tabela que falha derruba só os números dela", async () => {
    const out = await run(admissions, db, { fail: ["admission_documents", "positions"], includeNames: true });
    expect(out.metrics).toMatchObject({
      admissionsInProgress: 5, admissionsStuck: 1, admissionsStartedMonth: 5,
      admissionsReady: null, admissionsExpiredLinks: null, admissionDocsToReview: null,
      admissionDocsOldestDays: null, admissionsExamPending: null,
    });
    expect(out.tables).toMatchObject({ admissionsByTeam: null, admissionDocs: null, admissionDocsMissing: null });
    expect(out.tables.admissionsByStage).toHaveLength(3);
    expect(out.lists.admissionsList?.[1]).toMatchObject({ name: "Candidatoa", position: null });
  });
});
