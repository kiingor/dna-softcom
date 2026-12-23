// Testes do insights-dna com dados 100% sintéticos (nomes e ids inventados).
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { READ_TIMEOUT_MS } from "../../supabase/functions/insights-dna/areas/run.ts";
import type { Area } from "../../supabase/functions/insights-dna/areas/types.ts";
import { DailySnapshotCache } from "../../supabase/functions/insights-dna/cache.ts";
import {
  createInsightsHandler,
  digestsEqual,
  FORBIDDEN_TOKEN_SOURCES,
  LOAD_TIMEOUT_MS,
  type Logger,
  parseBearer,
  readCacheTtlMs,
  MAX_SCOPE_COMPANIES,
  readCompanyId,
  readScope,
  readTokenDigest,
} from "../../supabase/functions/insights-dna/handler.ts";
import {
  computeSnapshot,
  firstName,
  fullMonthsBetween,
  LIST_LIMIT,
  parseIsoDate,
  saoPauloDay,
} from "../../supabase/functions/insights-dna/metrics.ts";
import {
  createPostgrestPageFetcher,
  fetchAllBounded,
  type Filter,
  type PageFetcher,
  type PageRequest,
  type PostgrestClientLike,
  SourceError,
} from "../../supabase/functions/insights-dna/source.ts";

const TOKEN = "tok_sintetico_insights_0123456789abcdef0123456789";
const TOKEN_SHA = createHash("sha256").update(TOKEN).digest("hex");
const COMPANY = "11111111-2222-4333-8444-555555555555";
const OTHER_COMPANY = "99999999-8888-4777-8666-555555555555";
// 2026-12-18 15:00 UTC = 12:00 em São Paulo.
const NOW = new Date("2026-12-18T15:00:00.000Z");

type Row = Record<string, unknown>;

interface FakeDb {
  companies: Row[];
  collaborators: Row[];
  vacation_requests: Row[];
  vacation_periods?: Row[];
}

function matches(row: Row, filter: Filter): boolean {
  const value = row[filter.column];
  switch (filter.op) {
    case "eq":
      return value === filter.value;
    case "in":
      return filter.value.includes(String(value));
    case "lte":
      return String(value) <= filter.value;
    case "gte":
      return String(value) >= filter.value;
    case "null":
      return value == null;
    case "not_null":
      return value != null;
  }
}

/** PostgREST em memória: aplica filtros, ordena por id, devolve página e total. */
function fakeFetcher(db: FakeDb, opts: { serverMaxRows?: number } = {}) {
  const calls: PageRequest[] = [];
  const fetcher: PageFetcher = async (request) => {
    calls.push(request);
    const filtered = (db[request.table as keyof FakeDb] ?? [])
      .filter((row) => request.filters.every((f) => matches(row, f)))
      .sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const columns = request.columns.split(",");
    let page = filtered.slice(request.from, request.to + 1);
    if (opts.serverMaxRows) page = page.slice(0, opts.serverMaxRows);
    return {
      rows: page.map((row) => Object.fromEntries(columns.map((c) => [c, row[c] ?? null]))),
      count: filtered.length,
    };
  };
  return { fetcher, calls };
}

function collaborator(id: string, name: string, birth: string | null, admission: string | null, extra: Row = {}): Row {
  return {
    id,
    company_id: COMPANY,
    status: "ativo",
    regime: "clt",
    name,
    birth_date: birth,
    admission_date: admission,
    cpf: "000.000.000-00",
    current_salary: 9999,
    ...extra,
  };
}

function baseDb(): FakeDb {
  return {
    companies: [{ id: COMPANY }, { id: OTHER_COMPANY }],
    collaborators: [
      // aniversário hoje (18/12) e admissão no mês com 3 anos
      collaborator("c01", "Ana Teste Sobrenome", "1990-12-18", "2023-12-05"),
      // aniversário no mês (02/12); admitida hoje: entra em hiredMonth, não em aniversário de casa
      collaborator("c02", "bruno exemplo", "1985-12-02", "2026-12-18", { regime: "pj" }),
      // estagiária, aniversário de casa hoje (5 anos)
      collaborator("c03", "Carla Fictícia", "2001-03-10", "2021-12-18", { regime: "estagiario" }),
      // admissão futura no mês: fora de hiredMonth, tempo de casa e aniversário
      collaborator("c04", "Davi Futuro", null, "2026-12-25"),
      // admitido no mês passado: 0 anos, fora de aniversários; em férias agora
      collaborator("c05", "Eva Ferias", "1970-01-01", "2026-11-18"),
      // sem datas; férias futuras dentro da janela
      collaborator("c06", "Fábio SemData", null, null),
      // dados inválidos não quebram
      collaborator("c07", "   ", "1990-02-30", "lixo"),
      // inativa: não aparece em nada
      collaborator("c08", "Gil Inativo", "1990-12-18", "2000-12-18", { status: "inativo" }),
      // outra empresa: não aparece em nada
      collaborator("c09", "Hugo OutraEmpresa", "1990-12-18", "2000-12-18", { company_id: OTHER_COMPANY }),
      // em validação: não é ativo
      collaborator("c10", "Iris Pendente", "1990-12-18", "2000-12-18", { status: "validacao_pendente" }),
    ],
    vacation_requests: [
      { id: "v1", company_id: COMPANY, collaborator_id: "c05", status: "approved", start_date: "2026-12-10", end_date: "2026-12-18" },
      // duplicata da mesma pessoa: conta uma vez
      { id: "v2", company_id: COMPANY, collaborator_id: "c05", status: "in_progress", start_date: "2026-12-15", end_date: "2026-12-30" },
      // início hoje: atual, não "próxima"
      { id: "v3", company_id: COMPANY, collaborator_id: "c01", status: "approved", start_date: "2026-12-18", end_date: "2027-01-02" },
      // próximas: dentro dos 30 dias (limite inclusivo 2027-01-17)
      { id: "v4", company_id: COMPANY, collaborator_id: "c06", status: "approved", start_date: "2027-01-17", end_date: "2027-01-31" },
      // fora da janela
      { id: "v5", company_id: COMPANY, collaborator_id: "c03", status: "approved", start_date: "2027-01-18", end_date: "2027-01-31" },
      // não confirmadas
      { id: "v6", company_id: COMPANY, collaborator_id: "c02", status: "pending", start_date: "2026-12-01", end_date: "2026-12-31" },
      { id: "v7", company_id: COMPANY, collaborator_id: "c02", status: "completed", start_date: "2026-12-01", end_date: "2026-12-31" },
      { id: "v8", company_id: COMPANY, collaborator_id: "c02", status: "cancelled", start_date: "2026-12-01", end_date: "2026-12-31" },
      // já terminou ontem
      { id: "v9", company_id: COMPANY, collaborator_id: "c03", status: "approved", start_date: "2026-12-01", end_date: "2026-12-17" },
      // pessoa inativa e de outra empresa
      { id: "v10", company_id: COMPANY, collaborator_id: "c08", status: "approved", start_date: "2026-12-01", end_date: "2026-12-31" },
      { id: "v11", company_id: OTHER_COMPANY, collaborator_id: "c09", status: "approved", start_date: "2026-12-01", end_date: "2026-12-31" },
    ],
  };
}

const BASE_ENV: Record<string, string> = {
  INSIGHTS_DNA_TOKEN_SHA256: TOKEN_SHA,
  INSIGHTS_DNA_COMPANY_ID: COMPANY,
  INSIGHTS_DNA_LISTS: "true",
  SUPABASE_URL: "http://supabase.local",
  SUPABASE_SERVICE_ROLE_KEY: "chave-servico-sintetica",
  SOFTHOUSE_API_KEY: "chave-escrita-sintetica-0123456789abcdef",
};

function setup(options: { env?: Record<string, string | undefined>; db?: FakeDb; fetcher?: PageFetcher; now?: () => Date; areas?: readonly Area[]; loadTimeoutMs?: number } = {}) {
  const env = { ...BASE_ENV, ...options.env };
  const fake = fakeFetcher(options.db ?? baseDb());
  const logs: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = [];
  const log: Logger = (level, event, fields) => logs.push({ level, event, fields });
  const createFetcher = vi.fn(() => options.fetcher ?? fake.fetcher);
  const handler = createInsightsHandler({
    env: (name) => env[name],
    createFetcher,
    now: options.now ?? (() => NOW),
    log,
    loadTimeoutMs: options.loadTimeoutMs ?? 200,
    areas: options.areas ?? [], // as áreas têm testes próprios em insights-dna-areas/
  });
  return { handler, calls: fake.calls, logs, createFetcher };
}

function get(headers: Record<string, string> = {}, url = "http://localhost/insights-dna") {
  return new Request(url, { method: "GET", headers: { Authorization: `Bearer ${TOKEN}`, ...headers } });
}

describe("metrics: datas e nomes", () => {
  it("valida datas ISO estritamente", () => {
    expect(parseIsoDate("2024-02-29")).toEqual({ y: 2024, m: 2, d: 29 });
    expect(parseIsoDate("2026-02-29")).toBeNull();
    expect(parseIsoDate("2026-13-01")).toBeNull();
    expect(parseIsoDate("2026-12-18T00:00:00Z")).toBeNull();
    expect(parseIsoDate(null)).toBeNull();
  });

  it("usa o dia civil de America/Sao_Paulo", () => {
    expect(saoPauloDay(new Date("2026-12-19T02:59:59Z"))).toBe("2026-12-18");
    expect(saoPauloDay(new Date("2026-12-19T03:00:00Z"))).toBe("2026-12-19");
    expect(saoPauloDay(new Date("2027-01-01T01:00:00Z"))).toBe("2026-12-31");
  });

  it("conta meses completos, inclusive fim de mês", () => {
    expect(fullMonthsBetween({ y: 2026, m: 1, d: 31 }, { y: 2026, m: 2, d: 28 })).toBe(1);
    expect(fullMonthsBetween({ y: 2026, m: 1, d: 31 }, { y: 2026, m: 2, d: 27 })).toBe(0);
    expect(fullMonthsBetween({ y: 2020, m: 12, d: 19 }, { y: 2026, m: 12, d: 18 })).toBe(71);
    expect(fullMonthsBetween({ y: 2026, m: 12, d: 18 }, { y: 2026, m: 12, d: 18 })).toBe(0);
  });

  it("devolve só o primeiro nome, sem controle e com limite", () => {
    expect(firstName("  Maria  da Silva ")).toBe("Maria");
    expect(firstName("Zé\u0000Ninguém")).toBe("Zé");
    expect(firstName("   ")).toBeNull();
    expect(firstName("123 456")).toBeNull();
    expect(firstName("exemplo@example.invalid")).toBeNull();
    expect(firstName("Pessoa123")).toBeNull();
    expect(firstName("<div>")).toBeNull();
    expect(firstName("Ana-Clara Silva")).toBe("Ana-Clara");
    expect(firstName("D'Ávila")).toBe("D'Ávila");
    expect(firstName("A".repeat(80))).toHaveLength(40);
    expect(firstName(42)).toBeNull();
  });
});

describe("metrics: computeSnapshot", () => {
  const db = baseDb();
  const active = db.collaborators
    .filter((c) => c.company_id === COMPANY && c.status === "ativo")
    .map((c) => ({ id: String(c.id), name: c.name as string, birth_date: c.birth_date as string | null, admission_date: c.admission_date as string | null }));
  const vacations = db.vacation_requests
    .filter((v) => v.company_id === COMPANY && ["approved", "in_progress"].includes(String(v.status)))
    .map((v) => ({ collaborator_id: String(v.collaborator_id), start_date: String(v.start_date), end_date: String(v.end_date) }));

  it("calcula as métricas do contrato", () => {
    const { metrics, lists } = computeSnapshot({ day: "2026-12-18", collaborators: active, vacations, includeLists: false });
    expect(lists).toBeNull();
    expect(metrics).toEqual({
      active: 7,
      onVacation: 2, // c05 (2 pedidos, distinta) + c01 (começa hoje)
      upcomingVacation: 1, // c06 em 2027-01-17; c03 em 2027-01-18 fica fora
      birthdaysToday: 1, // c01
      birthdaysMonth: 2, // c01, c02
      anniversariesToday: 1, // c03 (5 anos)
      anniversariesMonth: 2, // c01 (3 anos), c03; c02 tem 0 anos
      // c01=36, c02=0, c03=60, c05=1 → 97/4 = 24.25 → 24.3
      averageTenureMonths: 24.3,
      hiredMonth: 1, // c02 hoje; c04 é futura
    });
  });

  it("monta listas ordenadas por dia/nome só com primeiro nome", () => {
    const { lists } = computeSnapshot({ day: "2026-12-18", collaborators: active, vacations, includeLists: true });
    expect(lists).toEqual({
      vacations: [{ name: "Ana" }, { name: "Eva" }],
      birthdays: [{ name: "bruno", day: 2 }, { name: "Ana", day: 18 }],
      anniversaries: [{ name: "Ana", day: 5, years: 3 }, { name: "Carla", day: 18, years: 5 }],
    });
    const serialized = JSON.stringify(lists);
    for (const forbidden of ["Sobrenome", "exemplo", "Fictícia", "1990", "c01", "000.000", "9999", COMPANY]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("trata 29/02 em ano não bissexto como 28/02", () => {
    const people = [
      { id: "p1", name: "Leap Um", birth_date: "2000-02-29", admission_date: "2024-02-29" },
      { id: "p2", name: "Leap Dois", birth_date: "1999-02-28", admission_date: null },
    ];
    const { metrics, lists } = computeSnapshot({ day: "2027-02-28", collaborators: people, vacations: [], includeLists: true });
    expect(metrics.birthdaysToday).toBe(2);
    expect(metrics.anniversariesToday).toBe(1);
    expect(lists?.anniversaries).toEqual([{ name: "Leap", day: 28, years: 3 }]);
    const leap = computeSnapshot({ day: "2028-02-28", collaborators: people, vacations: [], includeLists: false });
    expect(leap.metrics.birthdaysToday).toBe(1);
  });

  it("limita listas a 500 sem truncar totais", () => {
    const many = Array.from({ length: 620 }, (_, i) => ({
      id: `p${String(i).padStart(4, "0")}`,
      name: `Pessoa${String.fromCharCode(97 + Math.floor(i / 26), 97 + i % 26)} Sobrenome`,
      birth_date: `1990-12-${String((i % 28) + 1).padStart(2, "0")}`,
      admission_date: `2010-12-${String((i % 28) + 1).padStart(2, "0")}`,
    }));
    const vac = many.map((p) => ({ collaborator_id: p.id, start_date: "2026-12-01", end_date: "2026-12-31" }));
    const { metrics, lists } = computeSnapshot({ day: "2026-12-18", collaborators: many, vacations: vac, includeLists: true });
    expect(metrics.birthdaysMonth).toBe(620);
    expect(metrics.anniversariesMonth).toBe(620);
    expect(metrics.onVacation).toBe(620);
    expect(lists?.birthdays).toHaveLength(LIST_LIMIT);
    expect(lists?.anniversaries).toHaveLength(LIST_LIMIT);
    expect(lists?.vacations).toHaveLength(LIST_LIMIT);
    const days = lists!.birthdays.map((b) => b.day);
    expect([...days].sort((a, b) => a - b)).toEqual(days);
    expect(lists!.birthdays.every((b) => Number.isInteger(b.day) && b.day >= 1 && b.day <= 31)).toBe(true);
  });

  it("devolve null para férias indisponíveis e média sem base", () => {
    const { metrics } = computeSnapshot({ day: "2026-12-18", collaborators: [], vacations: null, includeLists: false });
    expect(metrics.active).toBe(0);
    expect(metrics.onVacation).toBeNull();
    expect(metrics.upcomingVacation).toBeNull();
    expect(metrics.averageTenureMonths).toBeNull();
  });
});

describe("source: paginação limitada", () => {
  const base = { table: "collaborators" as const, columns: "id", filters: [], orderBy: "id", signal: new AbortController().signal };
  const rows = (n: number) => ({ companies: [], vacation_requests: [], collaborators: Array.from({ length: n }, (_, i) => ({ id: `r${String(i).padStart(5, "0")}` })) });

  it("lê todas as páginas até o total", async () => {
    const { fetcher, calls } = fakeFetcher(rows(1234));
    const result = await fetchAllBounded(fetcher, base, { pageSize: 500 });
    expect(result).toHaveLength(1234);
    expect(calls.map((c) => [c.from, c.to])).toEqual([[0, 499], [500, 999], [1000, 1499]]);
  });

  it("continua do ponto certo quando o servidor corta a página", async () => {
    const { fetcher, calls } = fakeFetcher(rows(250), { serverMaxRows: 100 });
    const result = await fetchAllBounded(fetcher, base, { pageSize: 500 });
    expect(result).toHaveLength(250);
    expect(calls.map((c) => c.from)).toEqual([0, 100, 200]);
  });

  it("falha em vez de truncar acima do teto de linhas", async () => {
    const { fetcher, calls } = fakeFetcher(rows(5001));
    await expect(fetchAllBounded(fetcher, base)).rejects.toMatchObject({ code: "row_cap_exceeded" });
    expect(calls).toHaveLength(1);
  });

  it("falha ao estourar o teto de páginas", async () => {
    const { fetcher } = fakeFetcher(rows(300), { serverMaxRows: 10 });
    await expect(fetchAllBounded(fetcher, base, { maxPages: 5 })).rejects.toMatchObject({ code: "page_cap_exceeded" });
  });

  it("sem total, para na primeira página curta e respeita os tetos", async () => {
    let served = 0;
    const endless: PageFetcher = async (req) => {
      served += 1;
      return { rows: Array.from({ length: req.to - req.from + 1 }, (_, i) => ({ id: req.from + i })), count: null };
    };
    await expect(fetchAllBounded(endless, base, { pageSize: 100, maxRows: 350 })).rejects.toMatchObject({ code: "row_cap_exceeded" });
    expect(served).toBe(4);
    const short: PageFetcher = async (req) => ({ rows: req.from === 0 ? [{ id: 1 }] : [], count: null });
    expect(await fetchAllBounded(short, base)).toHaveLength(1);
  });

  it("recusa página maior que a pedida", async () => {
    const liar: PageFetcher = async () => ({ rows: Array.from({ length: 11 }, () => ({})), count: 11 });
    await expect(fetchAllBounded(liar, base, { pageSize: 10 })).rejects.toMatchObject({ code: "invalid_page" });
  });
});

describe("source: adaptador PostgREST", () => {
  it("monta só SELECT com filtros, ordem e faixa, sem repassar texto de erro", async () => {
    const ops: unknown[] = [];
    const builder = {
      eq: (c: string, v: string) => (ops.push(["eq", c, v]), builder),
      in: (c: string, v: readonly string[]) => (ops.push(["in", c, [...v]]), builder),
      lte: (c: string, v: string) => (ops.push(["lte", c, v]), builder),
      gte: (c: string, v: string) => (ops.push(["gte", c, v]), builder),
      order: (c: string, o: { ascending: boolean }) => (ops.push(["order", c, o.ascending]), builder),
      range: (f: number, t: number) => (ops.push(["range", f, t]), builder),
      abortSignal: vi.fn(async () => ({ data: [{ id: "x" }], error: null, count: 1 })),
    };
    const client: PostgrestClientLike = {
      from: (table: string) => ({ select: (cols: string, o: { count: "exact" }) => (ops.push(["from", table, cols, o.count]), builder) }),
    };
    const fetcher = createPostgrestPageFetcher(client);
    const signal = new AbortController().signal;
    const page = await fetcher({
      table: "vacation_requests",
      columns: "collaborator_id,start_date,end_date",
      filters: [{ op: "eq", column: "company_id", value: COMPANY }, { op: "in", column: "status", value: ["approved", "in_progress"] }],
      orderBy: "id",
      from: 0,
      to: 499,
      signal,
    });
    expect(page).toEqual({ rows: [{ id: "x" }], count: 1 });
    expect(ops).toEqual([
      ["from", "vacation_requests", "collaborator_id,start_date,end_date", "exact"],
      ["eq", "company_id", COMPANY],
      ["in", "status", ["approved", "in_progress"]],
      ["order", "id", true],
      ["range", 0, 499],
    ]);
    expect(builder.abortSignal).toHaveBeenCalledWith(signal);

    builder.abortSignal.mockResolvedValueOnce({ data: null, error: { code: "42501", message: "detalhe com Fulano" } as never, count: null });
    const error = await fetcher({ table: "companies", columns: "id", filters: [], orderBy: "id", from: 0, to: 0, signal }).catch((e) => e);
    expect(error).toBeInstanceOf(SourceError);
    expect(error.code).toBe("query_failed");
    expect(error.pgCode).toBe("42501");
    expect(String(error.message)).not.toContain("Fulano");
  });
});

describe("cache diário", () => {
  it("coalesce chamadas em voo e não guarda falha", async () => {
    const cache = new DailySnapshotCache<number>(4);
    let resolve!: (n: number) => void;
    const compute = vi.fn(() => new Promise<number>((r) => { resolve = r; }));
    const a = cache.get("k", "2026-12-18", 0, 1000, compute);
    const b = cache.get("k", "2026-12-18", 0, 1000, compute);
    resolve(7);
    expect((await a).source).toBe("miss");
    expect(await b).toEqual({ value: 7, source: "coalesced" });
    expect(compute).toHaveBeenCalledTimes(1);
    expect((await cache.get("k", "2026-12-18", 500, 1000, compute)).source).toBe("hit");

    const failing = vi.fn(async () => { throw new Error("x"); });
    await expect(cache.get("f", "2026-12-18", 0, 1000, failing)).rejects.toThrow();
    await expect(cache.get("f", "2026-12-18", 0, 1000, failing)).rejects.toThrow();
    expect(failing).toHaveBeenCalledTimes(2);
    expect(cache.inflightSize).toBe(0);
  });

  it("expira por TTL, descarta outro dia e respeita o tamanho máximo", async () => {
    const cache = new DailySnapshotCache<string>(2);
    await cache.get("a", "2026-12-18", 0, 1000, async () => "a1");
    expect((await cache.get("a", "2026-12-18", 1000, 1000, async () => "a2")).value).toBe("a2");
    await cache.get("b", "2026-12-18", 1000, 1000, async () => "b");
    await cache.get("c", "2026-12-18", 1000, 1000, async () => "c");
    expect(cache.size).toBe(2);
    expect((await cache.get("a", "2026-12-19", 1001, 1000, async () => "novo-dia")).value).toBe("novo-dia");
    expect(cache.size).toBe(1);
  });
});

describe("handler: configuração e credencial", () => {
  beforeEach(() => vi.useRealTimers());
  afterEach(() => vi.restoreAllMocks());

  it("helpers de configuração falham fechado", () => {
    expect(readTokenDigest(undefined)).toBeNull();
    expect(readTokenDigest("abc")).toBeNull();
    expect(readTokenDigest("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")).toBeNull();
    expect(readTokenDigest(` ${TOKEN_SHA.toUpperCase()} `)).toBe(TOKEN_SHA);
    expect(readCompanyId("00000000-0000-0000-0000-000000000000")).toBeNull();
    expect(readCompanyId("not-a-uuid")).toBeNull();
    expect(readCompanyId(COMPANY.toUpperCase())).toBe(COMPANY);
    expect(readCacheTtlMs(undefined)).toBe(300_000);
    expect(readCacheTtlMs("0")).toBe(0);
    expect(readCacheTtlMs("99999")).toBe(600_000); // o Insights recusa leitura com mais de 15 min
    expect(readCacheTtlMs("-1")).toBe(300_000);
    expect(parseBearer(`Bearer ${TOKEN}`)).toBe(TOKEN);
    expect(parseBearer(`bearer ${TOKEN}`)).toBeNull();
    expect(parseBearer("Bearer curto")).toBeNull();
    expect(parseBearer(`Bearer ${TOKEN} extra`)).toBeNull();
    expect(parseBearer(`Bearer ${"x".repeat(2000)}`)).toBeNull();
    expect(digestsEqual(new Uint8Array(32), new Uint8Array(32))).toBe(true);
    expect(digestsEqual(new Uint8Array(32), new Uint8Array(31))).toBe(false);
  });

  it("responde OPTIONS sem CORS e recusa outros métodos", async () => {
    const { handler, calls } = setup();
    const options = await handler(new Request("http://localhost/insights-dna", { method: "OPTIONS" }));
    expect(options.status).toBe(204);
    expect(options.headers.get("access-control-allow-origin")).toBeNull();
    const post = await handler(new Request("http://localhost/insights-dna", { method: "POST", body: "{}" }));
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, OPTIONS");
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["sem header", {}],
    ["token errado", { Authorization: `Bearer ${TOKEN}x` }],
    ["esquema errado", { Authorization: `Basic ${TOKEN}` }],
    ["chave de escrita existente", { Authorization: `Bearer ${BASE_ENV.SOFTHOUSE_API_KEY}` }],
  ])("401 sem consultar o banco: %s", async (_label, headers) => {
    const { handler, calls } = setup();
    const request = new Request("http://localhost/insights-dna", { headers });
    const response = await handler(request);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
    expect(response.headers.get("www-authenticate")).toBe("Bearer");
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["sem digest", { INSIGHTS_DNA_TOKEN_SHA256: undefined }],
    ["digest inválido", { INSIGHTS_DNA_TOKEN_SHA256: "xyz" }],
    ["sem escopo", { INSIGHTS_DNA_COMPANY_ID: undefined }],
    ["escopo inválido", { INSIGHTS_DNA_COMPANY_ID: "todas" }],
    ["sem URL do banco", { SUPABASE_URL: undefined }],
  ])("503 e nenhum dado: %s", async (_label, env) => {
    const { handler, calls, logs } = setup({ env });
    const response = await handler(get());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "unavailable" });
    expect(calls).toHaveLength(0);
    expect(logs[0]).toMatchObject({ level: "error", event: "not_configured" });
  });

  it.each(FORBIDDEN_TOKEN_SOURCES.map((name) => [name]))("recusa digest igual ao de %s", async (name) => {
    const reused = `segredo-sintetico-${name}-0123456789abcdef`;
    const { handler, calls, logs } = setup({
      env: { [name]: reused, INSIGHTS_DNA_TOKEN_SHA256: createHash("sha256").update(reused).digest("hex") },
    });
    const response = await handler(new Request("http://localhost/insights-dna", { headers: { Authorization: `Bearer ${reused}` } }));
    expect(response.status).toBe(503);
    expect(calls).toHaveLength(0);
    expect(logs).toEqual([{ level: "error", event: "not_configured", fields: { code: "token_reuses_known_secret" } }]);
  });

  it("503 quando a empresa do escopo não existe", async () => {
    const db = baseDb();
    db.companies = [];
    const { handler, logs } = setup({ db });
    const response = await handler(get());
    expect(response.status).toBe(503);
    expect(logs[0]).toMatchObject({ event: "load_failed", fields: { code: "scope_not_found" } });
  });
});

describe("handler: resposta do contrato", () => {
  it("devolve o contrato v1 sem listas por padrão e sem ler nomes", async () => {
    const { handler, calls } = setup();
    const response = await handler(get({}, "http://localhost/insights-dna?company_id=" + OTHER_COMPANY + "&status=inativo"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store, private");
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    const body = await response.json();
    expect(Object.keys(body)).toEqual(["schema", "generatedAt", "day", "metrics", "tables", "lists"]);
    expect(body).toMatchObject({ schema: 1, generatedAt: NOW.toISOString(), day: "2026-12-18", lists: null });
    expect(body.metrics).toEqual({
      active: 7,
      onVacation: 2,
      upcomingVacation: 1,
      birthdaysToday: 1,
      birthdaysMonth: 2,
      anniversariesToday: 1,
      anniversariesMonth: 2,
      averageTenureMonths: 24.3,
      hiredMonth: 1,
    });
    const collabCall = calls.find((c) => c.table === "collaborators")!;
    expect(collabCall.columns).toBe("id,birth_date,admission_date");
    expect(collabCall.filters).toEqual([
      { op: "in", column: "company_id", value: [COMPANY] },
      { op: "eq", column: "status", value: "ativo" },
    ]);
    const vacationCall = calls.find((c) => c.table === "vacation_requests")!;
    expect(vacationCall.columns).toBe("collaborator_id,start_date,end_date");
    const periodCall = calls.find((c) => c.table === "vacation_periods")!;
    expect(periodCall.columns).toBe("collaborator_id,gozo_start_date,gozo_end_date");
    expect(periodCall.filters).toEqual([
      { op: "in", column: "company_id", value: [COMPANY] },
      { op: "lte", column: "gozo_start_date", value: "2027-01-17" },
      { op: "gte", column: "gozo_end_date", value: "2026-12-18" },
    ]);
    // Confirmadas = approved/in_progress; pending, rejected, cancelled e completed ficam fora.
    expect(vacationCall.filters).toEqual([
      { op: "in", column: "company_id", value: [COMPANY] },
      { op: "in", column: "status", value: ["approved", "in_progress"] },
      { op: "lte", column: "start_date", value: "2027-01-17" },
      { op: "gte", column: "end_date", value: "2026-12-18" },
    ]);
    for (const call of calls.filter((c) => c.table !== "companies")) {
      expect(call.filters).toContainEqual({ op: "in", column: "company_id", value: [COMPANY] });
    }
    expect(JSON.stringify(calls)).not.toContain(OTHER_COMPANY);
  });

  it("só monta listas com INSIGHTS_DNA_LISTS=true E X-Insights-Lists: 1", async () => {
    const on = setup();
    const withLists = await (await on.handler(get({ "X-Insights-Lists": "1" }))).json();
    expect(withLists.lists.birthdays).toEqual([{ name: "bruno", day: 2 }, { name: "Ana", day: 18 }]);
    expect(on.calls.find((c) => c.table === "collaborators")!.columns).toBe("id,name,birth_date,admission_date");

    const headerOnly = setup({ env: { INSIGHTS_DNA_LISTS: "false" } });
    expect((await (await headerOnly.handler(get({ "X-Insights-Lists": "1" }))).json()).lists).toBeNull();
    expect(headerOnly.calls.find((c) => c.table === "collaborators")!.columns).not.toContain("name");

    const envOnly = setup();
    expect((await (await envOnly.handler(get({ "X-Insights-Lists": "true" }))).json()).lists).toBeNull();
  });

  it("segrega cache por listas e reaproveita dentro do TTL", async () => {
    const { handler, calls } = setup();
    await handler(get());
    await handler(get());
    expect(calls.filter((c) => c.table === "collaborators")).toHaveLength(1);
    const withLists = await (await handler(get({ "X-Insights-Lists": "1" }))).json();
    expect(withLists.lists).not.toBeNull();
    const withoutLists = await (await handler(get())).json();
    expect(withoutLists.lists).toBeNull();
    expect(calls.filter((c) => c.table === "collaborators")).toHaveLength(2);
  });

  it("coalesce pedidos simultâneos numa única leitura", async () => {
    const { handler, calls } = setup();
    const responses = await Promise.all(Array.from({ length: 10 }, () => handler(get())));
    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(calls.filter((c) => c.table === "collaborators")).toHaveLength(1);
  });

  it("refaz a leitura na virada do dia em São Paulo", async () => {
    let now = new Date("2026-12-19T02:59:00Z");
    const { handler, calls } = setup({ now: () => now });
    expect((await (await handler(get())).json()).day).toBe("2026-12-18");
    now = new Date("2026-12-19T03:01:00Z");
    expect((await (await handler(get())).json()).day).toBe("2026-12-19");
    expect(calls.filter((c) => c.table === "collaborators")).toHaveLength(2);
  });

  it("conta o gozo lançado no período, sem repetir pessoa e sem as datas impossíveis", async () => {
    let id = 0;
    const gozo = (collaborator_id: string, gozo_start_date: string, gozo_end_date: string, extra: Row = {}): Row => ({
      id: `p${++id}`, company_id: COMPANY, collaborator_id, gozo_start_date, gozo_end_date, ...extra,
    });
    const db = baseDb();
    db.vacation_periods = [
      gozo("c02", "2026-12-01", "2026-12-30"),
      gozo("c03", "2027-01-10", "2027-02-08"), // sai em 30 dias
      gozo("c04", "2026-12-18", "2027-01-31"), // 45 dias, o máximo aceito
      gozo("c05", "2026-12-10", "2026-12-30"), // também tem pedido: conta uma vez
      gozo("c06", "2026-12-18", "2027-02-01"), // 46 dias: ano ou mês digitado errado
      gozo("c07", "2026-12-01", "20236-01-31"),
      gozo("c07", "2025-12-10", "2029-01-08"),
      gozo("c08", "2026-12-01", "2026-12-30"), // inativa
      gozo("c09", "2026-12-01", "2026-12-30", { company_id: OTHER_COMPANY }),
    ];
    const { handler } = setup({ db });
    const body = await (await handler(get({ "X-Insights-Lists": "1" }))).json();
    expect(body.metrics).toMatchObject({ onVacation: 4, upcomingVacation: 2 });
    expect(body.lists.vacations.map((row: Row) => row.name)).toEqual(["Ana", "bruno", "Davi", "Eva"]);
  });

  it.each(["vacation_requests", "vacation_periods"])("sem %s as férias viram null, nunca um total menor", async (broken) => {
    const fake = fakeFetcher(baseDb());
    const { handler, logs } = setup({
      fetcher: async (request) => {
        if (request.table === broken) throw new SourceError("query_failed", "57014");
        return fake.fetcher(request);
      },
    });
    const body = await (await handler(get())).json();
    expect(body.metrics).toMatchObject({ active: 7, onVacation: null, upcomingVacation: null });
    expect(logs).toEqual([{ level: "warn", event: "vacations_unavailable", fields: { code: "query_failed", pgCode: "57014" } }]);
  });

  it("férias indisponíveis viram null, com cache curto e sem vazar texto do banco", async () => {
    const db = baseDb();
    const fake = fakeFetcher(db);
    let vacationCalls = 0;
    const fetcher: PageFetcher = async (req) => {
      if (req.table === "vacation_requests") {
        vacationCalls += 1;
        throw new SourceError("query_failed", "PGRST301");
      }
      return fake.fetcher(req);
    };
    let now = NOW;
    const { handler, logs } = setup({ fetcher, now: () => now });
    const body = await (await handler(get({ "X-Insights-Lists": "1" }))).json();
    expect(body.metrics.onVacation).toBeNull();
    expect(body.metrics.upcomingVacation).toBeNull();
    expect(body.metrics.active).toBe(7);
    expect(body.lists.vacations).toEqual([]);
    expect(logs).toContainEqual({ level: "warn", event: "vacations_unavailable", fields: { code: "query_failed", pgCode: "PGRST301" } });
    now = new Date(NOW.getTime() + 44_000);
    await handler(get({ "X-Insights-Lists": "1" }));
    expect(vacationCalls).toBe(1);
    now = new Date(NOW.getTime() + 45_000);
    await handler(get({ "X-Insights-Lists": "1" }));
    expect(vacationCalls).toBe(2);
  });

  describe("com as áreas", () => {
    const area: Area = {
      name: "teste",
      metrics: ["examsDuePeople", "examsOverdue"],
      tables: [],
      lists: [],
      load: async (ctx) => {
        const [stores, teams] = await Promise.all([
          ctx.attempt("lojas", () => ctx.count({ table: "stores", columns: "id" })),
          ctx.attempt("setores", () => ctx.count({ table: "teams", columns: "id" })),
        ]);
        return { metrics: { examsDuePeople: stores, examsOverdue: teams }, tables: {} };
      },
    };
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const never = () => new Promise<never>(() => {});
    /** A base responde pelo banco falso; `other` decide as demais tabelas e pode atrasar a base. */
    function setupAreas(other: (request: PageRequest) => ReturnType<PageFetcher> | undefined, options: Parameters<typeof setup>[0] = {}) {
      const fake = fakeFetcher(baseDb());
      const tables: string[] = [];
      let started = 0;
      const fetcher: PageFetcher = (request) => {
        if (tables.push(request.table) === 1) started = Date.now();
        return other(request) ?? (request.table in baseDb() ? fake.fetcher(request) : Promise.resolve({ rows: [], count: 3 }));
      };
      const made = setup({ fetcher, areas: [area], loadTimeoutMs: LOAD_TIMEOUT_MS, ...options });
      /** Resposta e tempo desde a primeira leitura, no relógio falso. */
      const timed = async () => {
        let took = -1;
        const pending = made.handler(get()).then((response) => ((took = Date.now() - started), response));
        while (took < 0) await vi.advanceTimersByTimeAsync(10);
        const response = await pending;
        return { took, status: response.status, body: await response.json() };
      };
      return { ...made, tables, timed };
    }
    afterEach(() => vi.useRealTimers());

    it("falha de área fica guardada por 45 s e a leitura inteira, pelo TTL normal", async () => {
      let broken = true;
      let now = NOW;
      const { handler, tables } = setupAreas(({ table }) =>
        broken && table === "stores" ? Promise.reject(new SourceError("query_failed", "57014")) : undefined, { now: () => now });
      const read = async (seconds: number) => {
        now = new Date(NOW.getTime() + seconds * 1000);
        const { metrics } = await (await handler(get())).json();
        return [metrics.examsDuePeople, metrics.examsOverdue, tables.filter((table) => table === "stores").length];
      };
      expect(await read(0)).toEqual([null, 3, 1]);
      broken = false;
      expect(await read(44)).toEqual([null, 3, 1]);
      expect(await read(45)).toEqual([3, 3, 2]);
      expect(await read(344)).toEqual([3, 3, 2]);
      expect(await read(345)).toEqual([3, 3, 3]);
    });

    it("o prazo curto não passa do TTL configurado", async () => {
      const { handler, tables } = setupAreas(({ table }) =>
        table === "stores" ? Promise.reject(new SourceError("query_failed")) : undefined, { env: { INSIGHTS_DNA_CACHE_TTL_SECONDS: "0" } });
      await handler(get());
      await handler(get());
      expect(tables.filter((table) => table === "stores")).toHaveLength(2);
    });

    it.each(["companies", "collaborators"])("503 por %s não lê as áreas nem registra falha delas", async (broken) => {
      const { handler, tables, logs } = setupAreas(({ table }) =>
        table === broken ? Promise.reject(new SourceError("query_failed", "57014")) : undefined);
      expect((await handler(get())).status).toBe(503);
      expect([...tables].sort()).toEqual(["collaborators", "companies", "vacation_periods", "vacation_requests"]);
      expect(logs).toEqual([{ level: "error", event: "load_failed", fields: { code: "query_failed", pgCode: "57014" } }]);
    });

    it("férias que nunca respondem não derrubam a base nem atrasam as áreas", async () => {
      vi.useFakeTimers();
      const { timed, logs } = setupAreas(({ table }) =>
        table === "vacation_requests" ? never() : table === "stores" ? wait(2000).then(() => ({ rows: [], count: 3 })) : undefined);
      const { status, body, took } = await timed();
      expect(status).toBe(200);
      expect(body.metrics).toMatchObject({ active: 7, onVacation: null, upcomingVacation: null, examsDuePeople: 3 });
      expect(took).toBeLessThanOrEqual(READ_TIMEOUT_MS + 20);
      expect(logs).toEqual([{ level: "warn", event: "vacations_unavailable", fields: { code: "timeout" } }]);
    });

    it("base lenta e tabela travada ainda cabem na espera de 10 s do Insights", async () => {
      vi.useFakeTimers();
      const { timed } = setupAreas((request) =>
        request.table === "collaborators"
          ? wait(6500).then(() => fakeFetcher(baseDb()).fetcher(request))
          : request.table === "stores" ? never() : undefined);
      const { status, body, took } = await timed();
      expect(status).toBe(200);
      expect(body.metrics).toMatchObject({ active: 7, examsDuePeople: null, examsOverdue: 3 });
      expect(took).toBeLessThanOrEqual(LOAD_TIMEOUT_MS + 20);
      expect(LOAD_TIMEOUT_MS).toBeLessThanOrEqual(8000); // sobra para a rede e o início do isolate
    });
  });

  it("503 genérico em falha da leitura principal, com log só de código", async () => {
    const fetcher: PageFetcher = async () => {
      throw new Error("conexão recusada para Fulano de Tal 123.456.789-00");
    };
    const { handler, logs } = setup({ fetcher });
    const response = await handler(get());
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(text).toBe('{"error":"unavailable"}');
    expect(JSON.stringify(logs)).not.toMatch(/Fulano|123\.456|tok_/);
  });

  it("respeita o prazo de leitura", async () => {
    const hanging: PageFetcher = () => new Promise(() => {});
    const { handler, logs } = setup({ fetcher: hanging });
    const response = await handler(get());
    expect(response.status).toBe(503);
    expect(logs[0]).toMatchObject({ event: "load_failed", fields: { code: "timeout" } });
  });

  it("cria o leitor do banco uma vez por isolate", async () => {
    const { handler, createFetcher } = setup();
    await handler(get());
    await handler(get({ "X-Insights-Lists": "1" }));
    expect(createFetcher).toHaveBeenCalledTimes(1);
    expect(createFetcher).toHaveBeenCalledWith("http://supabase.local", "chave-servico-sintetica");
  });
});

describe("escopo do grupo (INSIGHTS_DNA_COMPANY_IDS)", () => {
  const GROUP_A = "aaaaaaaa-0000-4000-8000-00000000000a";
  const GROUP_B = "bbbbbbbb-0000-4000-8000-00000000000b";
  const OUTSIDE = "cccccccc-0000-4000-8000-00000000000c";

  function groupDb(): FakeDb {
    const person = (id: string, company: string, name: string, birth: string | null, admission: string | null, extra: Row = {}) =>
      collaborator(id, name, birth, admission, { company_id: company, ...extra });
    return {
      companies: [{ id: GROUP_A }, { id: GROUP_B }, { id: OUTSIDE }],
      collaborators: [
        // A: 1 pessoa com 120 meses de casa, aniversário hoje
        person("a1", GROUP_A, "Alice Matriz", "1980-12-18", "2016-12-18"),
        // B: 3 pessoas com 0 meses (admitidas neste mês) — a média do grupo é 120/4 = 30,
        // não a média das médias (120 + 0) / 2 = 60.
        person("b1", GROUP_B, "Beto Filial", "1991-12-01", "2026-12-01"),
        person("b2", GROUP_B, "Bia Filial", null, "2026-12-02", { regime: "pj" }),
        person("b3", GROUP_B, "Bel Filial", "1993-06-01", "2026-12-03", { regime: "estagiario" }),
        // B inativo
        person("b4", GROUP_B, "Bob Inativo", "1990-12-18", "2000-12-18", { status: "inativo" }),
        // Fora do grupo: nada pode vazar
        person("x1", OUTSIDE, "Xavier Terceiro", "1990-12-18", "2000-12-18"),
        person("x2", OUTSIDE, "Xena Terceira", "1990-12-05", "1999-12-05"),
      ],
      vacation_requests: [
        { id: "va1", company_id: GROUP_A, collaborator_id: "a1", status: "approved", start_date: "2026-12-15", end_date: "2026-12-20" },
        { id: "vb1", company_id: GROUP_B, collaborator_id: "b2", status: "in_progress", start_date: "2026-12-18", end_date: "2026-12-28" },
        { id: "vb2", company_id: GROUP_B, collaborator_id: "b3", status: "approved", start_date: "2026-12-26", end_date: "2027-01-05" },
        { id: "vx1", company_id: OUTSIDE, collaborator_id: "x1", status: "approved", start_date: "2026-12-01", end_date: "2026-12-31" },
        { id: "vx2", company_id: OUTSIDE, collaborator_id: "x2", status: "approved", start_date: "2026-12-20", end_date: "2026-12-31" },
      ],
    };
  }

  const groupEnv = { INSIGHTS_DNA_COMPANY_ID: undefined, INSIGHTS_DNA_COMPANY_IDS: ` ${GROUP_B} , ${GROUP_A.toUpperCase()} ` };

  it("valida a lista explícita e o uso exclusivo das duas variáveis", () => {
    expect(readScope(COMPANY, undefined)).toEqual({ ok: true, companyIds: [COMPANY] });
    expect(readScope(undefined, `${GROUP_B},${GROUP_A}`)).toEqual({ ok: true, companyIds: [GROUP_A, GROUP_B] });
    expect(readScope(COMPANY, GROUP_A)).toEqual({ ok: false, code: "scope_ambiguous" });
    expect(readScope(undefined, undefined)).toEqual({ ok: false, code: "scope_missing" });
    expect(readScope("  ", " ")).toEqual({ ok: false, code: "scope_missing" });
    expect(readScope(undefined, "*")).toEqual({ ok: false, code: "company_ids" });
    expect(readScope(undefined, `${GROUP_A},*`)).toEqual({ ok: false, code: "company_ids" });
    expect(readScope(undefined, `${GROUP_A},`)).toEqual({ ok: false, code: "company_ids" });
    expect(readScope(undefined, `${GROUP_A},,${GROUP_B}`)).toEqual({ ok: false, code: "company_ids" });
    expect(readScope(undefined, `${GROUP_A},${GROUP_A.toUpperCase()}`)).toEqual({ ok: false, code: "company_ids" });
    expect(readScope(undefined, `${GROUP_A};${GROUP_B}`)).toEqual({ ok: false, code: "company_ids" });
    expect(readScope("*", undefined)).toEqual({ ok: false, code: "company_id" });
    const many = Array.from({ length: MAX_SCOPE_COMPANIES + 1 }, (_, i) => `aaaaaaaa-0000-4000-8000-${String(i).padStart(12, "0")}`);
    expect(readScope(undefined, many.slice(0, MAX_SCOPE_COMPANIES).join(","))).toMatchObject({ ok: true });
    expect(readScope(undefined, many.join(","))).toEqual({ ok: false, code: "company_ids_limit" });
  });

  it("soma duas empresas permitidas, combina listas e ignora a de fora", async () => {
    const { handler, calls } = setup({ db: groupDb(), env: groupEnv });
    const response = await handler(get({ "X-Insights-Lists": "1" }, `http://localhost/insights-dna?company_id=${OUTSIDE}`));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.metrics).toEqual({
      active: 4,
      onVacation: 2, // a1 e b2; x1/x2 são de fora
      upcomingVacation: 1, // b3
      birthdaysToday: 1, // a1
      birthdaysMonth: 2, // a1, b1
      anniversariesToday: 1, // a1 (10 anos)
      anniversariesMonth: 1,
      averageTenureMonths: 30, // (120 + 0 + 0 + 0) / 4, média por pessoa do grupo
      hiredMonth: 3, // b1, b2, b3
    });
    expect(body.lists).toEqual({
      vacations: [{ name: "Alice" }, { name: "Bia" }],
      birthdays: [{ name: "Beto", day: 1 }, { name: "Alice", day: 18 }],
      anniversaries: [{ name: "Alice", day: 18, years: 10 }],
    });
    const serialized = JSON.stringify(body);
    for (const forbidden of ["Xavier", "Xena", "Bob", GROUP_A, GROUP_B, OUTSIDE, "Matriz", "Filial"]) {
      expect(serialized).not.toContain(forbidden);
    }
    for (const call of calls) {
      const scopeFilter = call.filters.find((f) => f.column === (call.table === "companies" ? "id" : "company_id"));
      expect(scopeFilter).toEqual({ op: "in", column: scopeFilter!.column, value: [GROUP_A, GROUP_B] });
    }
    expect(JSON.stringify(calls)).not.toContain(OUTSIDE);
  });

  it("falha fechado se uma empresa do grupo não existir", async () => {
    const db = groupDb();
    db.companies = [{ id: GROUP_A }, { id: OUTSIDE }];
    const { handler, logs } = setup({ db, env: groupEnv });
    expect((await handler(get())).status).toBe(503);
    expect(logs[0]).toMatchObject({ event: "load_failed", fields: { code: "scope_not_found" } });
  });

  it.each([
    ["as duas variáveis", { INSIGHTS_DNA_COMPANY_ID: COMPANY, INSIGHTS_DNA_COMPANY_IDS: COMPANY }, "scope_ambiguous"],
    ["lista vazia", { INSIGHTS_DNA_COMPANY_ID: undefined, INSIGHTS_DNA_COMPANY_IDS: " " }, "scope_missing"],
    ["curinga", { INSIGHTS_DNA_COMPANY_ID: undefined, INSIGHTS_DNA_COMPANY_IDS: "*" }, "company_ids"],
  ])("503 sem consultar o banco: %s", async (_label, env, code) => {
    const { handler, calls, logs } = setup({ db: groupDb(), env });
    expect((await handler(get())).status).toBe(503);
    expect(calls).toHaveLength(0);
    expect(logs).toEqual([{ level: "error", event: "not_configured", fields: { code } }]);
  });

  it("segrega o cache por escopo", async () => {
    const env: Record<string, string | undefined> = { ...groupEnv };
    const db = groupDb();
    const fake = fakeFetcher(db);
    const handler = createInsightsHandler({
      env: (name) => (name in env ? env[name] : BASE_ENV[name]),
      createFetcher: () => fake.fetcher,
      now: () => NOW,
      log: () => {},
      areas: [],
    });
    expect((await (await handler(get())).json()).metrics.active).toBe(4);
    env.INSIGHTS_DNA_COMPANY_IDS = GROUP_A;
    expect((await (await handler(get())).json()).metrics.active).toBe(1);
    expect(fake.calls.filter((c) => c.table === "collaborators")).toHaveLength(2);
  });
});

describe("index.ts: ligação com o runtime", () => {
  const mocks = vi.hoisted(() => ({ createClient: vi.fn(), serve: vi.fn() }));
  vi.mock("https://esm.sh/@supabase/supabase-js@2.49.0", () => ({ createClient: mocks.createClient }));

  afterEach(() => vi.unstubAllGlobals());

  it("registra o handler com Deno.serve e cria o cliente sem sessão", async () => {
    vi.stubGlobal("Deno", { serve: mocks.serve, env: { get: (name: string) => BASE_ENV[name] } });
    const db = baseDb();
    const fake = fakeFetcher(db);
    // Cliente supabase-js simulado sobre o PostgREST em memória.
    mocks.createClient.mockImplementation(() => ({
      from: (table: string) => ({
        select: (columns: string) => {
          const filters: Filter[] = [];
          let from = 0;
          let to = 0;
          const builder = {
            eq: (column: string, value: string) => (filters.push({ op: "eq", column, value }), builder),
            in: (column: string, value: string[]) => (filters.push({ op: "in", column, value }), builder),
            lte: (column: string, value: string) => (filters.push({ op: "lte", column, value }), builder),
            gte: (column: string, value: string) => (filters.push({ op: "gte", column, value }), builder),
            order: () => builder,
            range: (f: number, t: number) => ((from = f), (to = t), builder),
            abortSignal: async (signal: AbortSignal) => {
              const page = await fake.fetcher({ table: table as never, columns, filters, orderBy: "id", from, to, signal });
              return { data: page.rows, error: null, count: page.count };
            },
          };
          return builder;
        },
      }),
    }));
    await import("../../supabase/functions/insights-dna/index.ts");
    expect(mocks.serve).toHaveBeenCalledTimes(1);
    const handler = mocks.serve.mock.calls[0][0] as (r: Request) => Promise<Response>;
    const response = await handler(get());
    expect(response.status).toBe(200);
    expect((await response.json()).metrics.active).toBe(7);
    expect(mocks.createClient).toHaveBeenCalledWith(
      "http://supabase.local",
      "chave-servico-sintetica",
      expect.objectContaining({ auth: expect.objectContaining({ persistSession: false }) }),
    );
  });
});
