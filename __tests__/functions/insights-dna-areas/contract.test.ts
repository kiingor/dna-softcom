import { describe, expect, it } from "vitest";
import { AREAS } from "../../../supabase/functions/insights-dna/areas/index.ts";
import { type Area, label } from "../../../supabase/functions/insights-dna/areas/types.ts";
import contract from "../../fixtures/insights-dna-contract.json";
import { COMPANY, person, run, SECOND_COMPANY } from "./harness.ts";

const keys = (field: "metrics" | "tables" | "lists") => AREAS.flatMap((area) => [...area[field]]);
const area = (extra: Partial<Area> & Pick<Area, "load">): Area => ({
  name: "teste", metrics: ["examsDuePeople"], tables: ["examsByType"], lists: ["newHires"], ...extra,
});

describe("insights-dna: contrato das áreas", () => {
  it.each(["metrics", "tables", "lists"] as const)("%s: uma área por chave, igual ao combinado", (field) => {
    expect([...keys(field)].sort()).toEqual(Object.keys(contract[field]).sort());
  });

  it("banco vazio responde todas as chaves, sem erro", async () => {
    const out = await run(AREAS, {}, { includeNames: true });
    expect(out.logs).toEqual([]);
    expect(Object.keys(out.metrics).sort()).toEqual(Object.keys(contract.metrics).sort());
    expect(Object.keys(out.tables).sort()).toEqual(Object.keys(contract.tables).sort());
    expect(Object.keys(out.lists).sort()).toEqual(Object.keys(contract.lists).sort());
  });

  it("sem a trava de listas não calcula lista nem lê nome de colaborador ou candidato", async () => {
    const out = await run(AREAS, { collaborators: [person("c1")] });
    expect(out.lists).toEqual({});
    for (const request of out.requests) {
      expect(request.columns).not.toMatch(/candidate_name|full_name/);
      if (request.table === "collaborators") expect(request.columns.split(",")).not.toContain("name");
    }
  });

  it("nunca lê documento, contato, valor nem texto livre", async () => {
    const out = await run(AREAS, {}, { includeNames: true });
    const banned = /\b(cpf|candidate_cpf|rg|pix_key|payee_pix_key|payee_document|payee_name|bank_account|email|candidate_email|phone|candidate_phone|address|current_salary|salary|amount|value|net_amount|gross|discounts|paid_value|plan_value|custom_value|notes|observation|resolution_notes|body|description|reason_code|cv_summary|ai_summary|message|message_sent|answers|access_token|tests_session_token|file_url)\b/;
    for (const request of out.requests) expect(request.columns, request.table).not.toMatch(banned);
  });
});

describe("insights-dna: textos cadastrados", () => {
  it.each([
    "Vendedor externo R$ 1.800,00 + comissão", "Vendedor r$ 2350", "Auxiliar 1.518,00", "Diarista 85,50",
    "Consultor 2 mil reais", "US$ 500",
  ])("valor em dinheiro não sai: %s", (raw) => {
    expect(label(raw, "Vaga sem título")).toBe("Vaga sem título");
  });

  it.each(["Vaga PCD Lei 8.213/91", "Turno 12x36", "Operador nível 2, manhã", "Resultados Irreais", "Loja 1,2 e 3"])(
    "texto comum continua: %s",
    (raw) => expect(label(raw, "reserva")).toBe(raw),
  );
});

describe("insights-dna: execução das áreas", () => {
  it("a área que falha sai null e não derruba as outras", async () => {
    const good = area({ name: "boa", metrics: ["examsOverdue"], tables: [], lists: [], load: async () => ({ metrics: { examsOverdue: 3 }, tables: {} }) });
    const bad = area({ name: "ruim", load: async (ctx) => { await ctx.read({ table: "stores", columns: "id" }); return { metrics: {}, tables: {} }; } });
    const out = await run([good, bad], {}, { fail: ["stores"], includeNames: true });
    expect(out.metrics).toEqual({ examsOverdue: 3, examsDuePeople: null });
    expect(out.tables).toEqual({ examsByType: null });
    expect(out.lists).toEqual({ newHires: null });
    expect(out.logs).toEqual([{ area: "ruim", code: "unexpected" }]);
  });

  it("parte opcional que falha vira null e fica no log", async () => {
    const out = await run(area({
      load: async (ctx) => {
        const rows = await ctx.attempt("lojas", () => ctx.read({ table: "stores", columns: "id" }));
        return { metrics: { examsDuePeople: rows ? rows.length : null }, tables: { examsByType: [] } };
      },
    }), {}, { fail: ["stores"] });
    expect(out.metrics.examsDuePeople).toBeNull();
    expect(out.tables.examsByType).toEqual([]);
    expect(out.logs).toEqual([{ area: "teste", part: "lojas", code: "unexpected" }]);
  });

  it("leituras iguais vão ao banco uma vez, sempre com todas as empresas do escopo", async () => {
    const one = area({ load: async (ctx) => ({ metrics: { examsDuePeople: (await ctx.people()).length }, tables: {} }) });
    const two = { ...one, name: "outra", metrics: ["examsOverduePeople"], tables: [], lists: [], load: async (ctx) => ({ metrics: { examsOverduePeople: (await ctx.people()).length }, tables: {} }) } satisfies Area;
    const out = await run([one, two], {
      collaborators: [person("c1"), person("c2", { company_id: SECOND_COMPANY }), person("c3", { status: "inativo" })],
    }, { companyIds: [COMPANY, SECOND_COMPANY] });
    expect(out.metrics).toEqual({ examsDuePeople: 2, examsOverduePeople: 2 });
    expect(out.requests).toHaveLength(1);
    expect(out.requests[0].filters[0]).toEqual({ op: "in", column: "company_id", value: [COMPANY, SECOND_COMPANY] });
  });

  it("chave não declarada, negativa ou inválida não sai", async () => {
    const out = await run(area({ load: async () => ({ metrics: { examsDuePeople: Number.NaN, segredo: 1 }, tables: { outra: [] } }) }), {});
    expect(out.metrics).toEqual({ examsDuePeople: null });
    expect(out.tables).toEqual({ examsByType: null });
  });

  it("não ocupa mais de seis leituras ao mesmo tempo, duas por tabela, e respeita o prazo", async () => {
    const { MAX_PARALLEL_PER_TABLE, MAX_PARALLEL_READS, runAreas } = await import("../../../supabase/functions/insights-dna/areas/run.ts");
    const tables = ["stores", "teams", "positions", "badges"] as const;
    const running: string[] = [];
    let peak = 0;
    let peakInTable = 0;
    const slow = area({
      load: async (ctx) => {
        await Promise.all(Array.from({ length: 20 }, (_, i) => ctx.count({ table: tables[i % 4], columns: "id", filters: [{ op: "eq", column: "id", value: String(i) }] })));
        return { metrics: { examsDuePeople: 1 }, tables: {} };
      },
    });
    const options = { companyIds: [COMPANY], day: "2026-12-18", now: new Date(), includeNames: false, log: () => {} };
    const out = await runAreas([slow], {
      ...options, timeoutMs: 1000,
      fetcher: async ({ table }) => {
        running.push(table);
        peak = Math.max(peak, running.length);
        peakInTable = Math.max(peakInTable, running.filter((other) => other === table).length);
        await new Promise((r) => setTimeout(r, 2));
        running.splice(running.indexOf(table), 1);
        return { rows: [], count: 0 };
      },
    });
    expect(out.metrics.examsDuePeople).toBe(1);
    expect([peak, peakInTable]).toEqual([MAX_PARALLEL_READS, MAX_PARALLEL_PER_TABLE]);
    const codes: string[] = [];
    const late = await runAreas([slow], { ...options, timeoutMs: 20, log: ({ code }) => codes.push(code), fetcher: () => new Promise(() => {}) });
    expect(late.metrics.examsDuePeople).toBeNull();
    expect(codes).toEqual(["timeout"]);
  });
});
