// O motor das áreas diante de uma tabela lenta ou que nunca responde.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AREAS } from "../../../supabase/functions/insights-dna/areas/index.ts";
import {
  MAX_PARALLEL_PER_TABLE,
  READ_TIMEOUT_MS,
  runAreas,
} from "../../../supabase/functions/insights-dna/areas/run.ts";
import type { Area, AreaContext } from "../../../supabase/functions/insights-dna/areas/types.ts";
import { AREAS_TIMEOUT_MS } from "../../../supabase/functions/insights-dna/handler.ts";
import type { PageFetcher, PageRequest, Table } from "../../../supabase/functions/insights-dna/source.ts";
import { COMPANY, DAY, NOW } from "./harness.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const never = () => new Promise<never>(() => {});
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Uma linha por tabela, para as leituras que dependem de outra também acontecerem. */
const page = { rows: [{ id: "x1" }], count: 1 };

async function runWith(areas: readonly Area[], fetcher: PageFetcher) {
  const logs: Array<{ area: string; part?: string; code: string }> = [];
  const started = Date.now();
  let took = 0;
  const pending = runAreas(areas, {
    fetcher,
    companyIds: [COMPANY],
    day: DAY,
    now: NOW,
    includeNames: true,
    timeoutMs: AREAS_TIMEOUT_MS,
    log: (fields) => logs.push(fields),
  }).then((out) => {
    took = Date.now() - started;
    return out;
  });
  await vi.runAllTimersAsync();
  return { ...(await pending), logs, took };
}

const area = (name: string, metrics: string[], load: Area["load"]): Area => ({ name, metrics, tables: [], lists: [], load });
/** Leituras diferentes da mesma tabela, para nenhuma aproveitar a resposta da outra. */
const countOf = (ctx: AreaContext, table: Table, n: number) =>
  ctx.count({ table, columns: "id", filters: [{ op: "eq", column: "id", value: String(n) }] });

describe("insights-dna: prazo por leitura", () => {
  it("a tabela travada devolve as vagas: só as partes dela saem null", async () => {
    const signals: AbortSignal[] = [];
    const fetcher: PageFetcher = ({ table, signal }) => {
      if (table !== "candidates") return wait(300).then(() => page);
      signals.push(signal);
      return never();
    };
    const hiring = area("vagas", ["abertas", ...Array.from({ length: 6 }, (_, i) => `c${i}`)], async (ctx) => {
      const [open, ...counts] = await Promise.all([
        ctx.attempt("vagas", () => countOf(ctx, "job_openings", 0)),
        ...Array.from({ length: 6 }, (_, i) => ctx.attempt(`c${i}`, () => countOf(ctx, "candidates", i))),
      ]);
      return { metrics: { abertas: open, ...Object.fromEntries(counts.map((n, i) => [`c${i}`, n])) }, tables: {} };
    });
    let othersReady = 0;
    const others = area("folha", ["lidas"], async (ctx) => {
      const started = Date.now();
      const tables = ["payslips", "stores", "teams", "badges"] as const;
      const counts = await Promise.all(tables.flatMap((table) => [0, 1, 2].map((n) => countOf(ctx, table, n))));
      othersReady = Date.now() - started;
      return { metrics: { lidas: counts.length }, tables: {} };
    });
    const out = await runWith([hiring, others], fetcher);
    expect(out.metrics).toEqual({ abertas: 1, c0: null, c1: null, c2: null, c3: null, c4: null, c5: null, lidas: 12 });
    expect(othersReady).toBeLessThan(READ_TIMEOUT_MS);
    expect(out.took).toBeLessThanOrEqual(AREAS_TIMEOUT_MS + 10);
    expect(out.logs).toHaveLength(6);
    expect(out.logs.every(({ area, code }) => area === "vagas" && code === "timeout")).toBe(true);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it("o prazo conta depois de pegar a vaga", async () => {
    const queued = area("fila", ["lidas"], async (ctx) => {
      const counts = await Promise.all([0, 1, 2, 3, 4, 5].map((n) => countOf(ctx, "stores", n)));
      return { metrics: { lidas: counts.length }, tables: {} };
    });
    const out = await runWith([queued], () => wait(2000).then(() => page));
    expect(out).toMatchObject({ metrics: { lidas: 6 }, logs: [], took: (6 / MAX_PARALLEL_PER_TABLE) * 2000 });
  });

  it("no prazo da área, a parte pendente sai null e a já lida fica", async () => {
    const chained = area("encadeada", ["lida", "pendente"], async (ctx) => {
      const done = await ctx.attempt("lida", () => countOf(ctx, "stores", 0));
      const late = await ctx.attempt("pendente", async () => {
        for (let n = 0; n < 9; n += 1) await countOf(ctx, "teams", n);
        return 9;
      });
      return { metrics: { lida: done, pendente: late }, tables: {} };
    });
    const out = await runWith([chained], ({ table }) => wait(table === "teams" ? 1000 : 1).then(() => page));
    expect(out.metrics).toEqual({ lida: 1, pendente: null });
    expect(out.logs).toEqual([{ area: "encadeada", part: "pendente", code: "timeout" }]);
    expect(out.took).toBeLessThanOrEqual(AREAS_TIMEOUT_MS + 10);
  });

  it("em todas as áreas, tabela que nunca responde dá o mesmo que tabela com erro", async () => {
    const read = new Set<Table>();
    const answer = async ({ table }: PageRequest) => (read.add(table), page);
    await runWith(AREAS, answer);
    expect(read.size).toBeGreaterThan(30);
    for (const broken of read) {
      const failed = await runWith(AREAS, async (request) => {
        if (request.table === broken) throw new Error("falha simulada");
        return answer(request);
      });
      const hung = await runWith(AREAS, (request) => (request.table === broken ? never() : answer(request)));
      expect(hung.took, broken).toBeLessThanOrEqual(AREAS_TIMEOUT_MS + 10);
      for (const kind of ["metrics", "tables", "lists"] as const) expect(hung[kind], broken).toEqual(failed[kind]);
      const parts = (logs: typeof hung.logs) => logs.map(({ area, part }) => `${area}.${part}`).sort();
      expect(parts(hung.logs), broken).toEqual(parts(failed.logs));
    }
  });
});
