// Teste de runtime do insights-dna no Deno real (não roda no vitest).
//
// Sobe um PostgREST FALSO em 127.0.0.1 com dados 100% sintéticos, carrega o
// index.ts verdadeiro (supabase-js do esm.sh, crypto.subtle, Intl) e serve o
// handler por HTTP local. Nada sai da máquina além do download público do
// supabase-js; nenhum banco real, segredo real ou .env é usado.
//
// Rodar:
//   npx deno test --allow-net=127.0.0.1 --allow-env --allow-read --allow-import \
//     __tests__/deno/insights_dna_runtime_test.ts

import contract from "../fixtures/insights-dna-contract.json" with { type: "json" };
import { saoPauloDay } from "../../supabase/functions/insights-dna/metrics.ts";

const GROUP_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const GROUP_B = "bbbbbbbb-0000-4000-8000-00000000000b";
const OUTSIDE = "cccccccc-0000-4000-8000-00000000000c";
const SERVICE_KEY = "chave-servico-sintetica-runtime";
const TOKEN = "tok_sintetico_runtime_" + "0123456789abcdef".repeat(3);
const BASE_METRICS = [
  "active",
  "onVacation",
  "upcomingVacation",
  "birthdaysToday",
  "birthdaysMonth",
  "anniversariesToday",
  "anniversariesMonth",
  "averageTenureMonths",
  "hiredMonth",
];
const SERVER_MAX_ROWS = 300; // menor que a página da função: força continuação por offset

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`falhou: ${message}`);
}
function assertEquals(actual: unknown, expected: unknown, message: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`falhou: ${message}\n  recebido: ${a}\n  esperado: ${e}`);
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ── Dados sintéticos relativos ao dia corrente em São Paulo ──────────────────
const today = saoPauloDay(new Date());
const [ty, tm, td] = today.split("-").map(Number);
const iso = (y: number, m: number, d: number) =>
  `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
const shift = (days: number) => {
  const d = new Date(Date.UTC(ty, tm - 1, td + days));
  return iso(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
};
const safeDay = Math.min(td, 28);
// Meses completos até hoje (referência independente da implementação).
const months = (y: number, m: number, d: number) => (ty - y) * 12 + (tm - m) - (td < d ? 1 : 0);

type Row = Record<string, string | null>;
const collaborators: Row[] = [];
const vacations: Row[] = [];

// 1200 ativos sintéticos na empresa A, admitidos há 2 anos no dia 1 de um mês
// diferente do atual (não entram em aniversário de casa nem em admissão do mês).
const otherMonth = tm === 1 ? 2 : 1;
for (let i = 0; i < 1200; i += 1) {
  collaborators.push({
    id: `a-${String(i).padStart(5, "0")}`,
    company_id: GROUP_A,
    status: "ativo",
    name: `Sintetico Sobrenome${i}`,
    birth_date: iso(1990, otherMonth, 1),
    admission_date: iso(ty - 2, otherMonth, 1),
  });
}
// Pessoas com marcos de hoje (empresa B) e terceiros fora do grupo.
collaborators.push(
  { id: "b-1", company_id: GROUP_B, status: "ativo", name: "Aniversariante Sigiloso", birth_date: iso(1991, tm, safeDay), admission_date: iso(ty - 5, tm, safeDay) },
  { id: "b-2", company_id: GROUP_B, status: "ativo", name: "Ferista Sigiloso", birth_date: null, admission_date: iso(ty - 1, otherMonth, 1) },
  { id: "b-3", company_id: GROUP_B, status: "inativo", name: "Inativo Sigiloso", birth_date: iso(1991, tm, safeDay), admission_date: iso(ty - 5, tm, safeDay) },
  { id: "x-1", company_id: OUTSIDE, status: "ativo", name: "Terceiro Externo", birth_date: iso(1991, tm, safeDay), admission_date: iso(ty - 5, tm, safeDay) },
);
vacations.push(
  { id: "v-1", company_id: GROUP_B, collaborator_id: "b-2", status: "in_progress", start_date: shift(-2), end_date: shift(5) },
  { id: "v-2", company_id: GROUP_A, collaborator_id: "a-00001", status: "approved", start_date: shift(10), end_date: shift(20) },
  { id: "v-3", company_id: GROUP_A, collaborator_id: "a-00002", status: "pending", start_date: shift(-1), end_date: shift(3) },
  { id: "v-4", company_id: OUTSIDE, collaborator_id: "x-1", status: "approved", start_date: shift(-1), end_date: shift(3) },
);
// O RH lança quase todas as férias direto no período, sem pedido.
const periods: Row[] = [
  { id: "p-1", company_id: GROUP_B, collaborator_id: "b-2", gozo_start_date: shift(-2), gozo_end_date: shift(5) }, // já tem pedido
  { id: "p-2", company_id: GROUP_A, collaborator_id: "a-00003", gozo_start_date: shift(4), gozo_end_date: shift(33) },
  { id: "p-3", company_id: GROUP_A, collaborator_id: "a-00004", gozo_start_date: shift(-1), gozo_end_date: shift(400) }, // ano errado
  { id: "p-4", company_id: OUTSIDE, collaborator_id: "x-1", gozo_start_date: shift(-1), gozo_end_date: shift(20) },
];
const companies: Row[] = [{ id: GROUP_A }, { id: GROUP_B }, { id: OUTSIDE }];
const tables: Record<string, Row[]> = { companies, collaborators, vacation_requests: vacations, vacation_periods: periods };

// ── PostgREST falso ───────────────────────────────────────────────────────────
interface Seen {
  table: string;
  params: Record<string, string>;
  apikey: string | null;
  prefer: string | null;
}
const seen: Seen[] = [];
// A base pede sempre estas colunas; as outras leituras são das áreas.
const BASE_SELECT = ["id,birth_date,admission_date", "id,name,birth_date,admission_date"];
const baseReads = () => seen.filter((s) => s.table === "collaborators" && BASE_SELECT.includes(s.params.select));
const baseVacations = () => seen.filter((s) => s.table === "vacation_requests" && s.params.select === "collaborator_id,start_date,end_date");
let failVacations = false;

function applyFilter(rows: Row[], column: string, expr: string): Row[] {
  const dot = expr.indexOf(".");
  const op = expr.slice(0, dot);
  const value = expr.slice(dot + 1);
  if (op === "eq") return rows.filter((r) => r[column] === value);
  if (op === "lte") return rows.filter((r) => (r[column] ?? "") <= value);
  if (op === "gte") return rows.filter((r) => (r[column] ?? "") >= value);
  if (op === "is") return rows.filter((r) => (r[column] ?? null) === null);
  if (op === "not") return rows.filter((r) => (r[column] ?? null) !== null);
  if (op === "in") {
    const list = value.replace(/^\(|\)$/g, "").split(",").map((v) => v.replace(/^"|"$/g, ""));
    return rows.filter((r) => list.includes(String(r[column])));
  }
  throw new Error(`operador inesperado ${op}`);
}

const postgrest = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, (req) => {
  const url = new URL(req.url);
  const table = url.pathname.replace(/^\/rest\/v1\//, "");
  const params = Object.fromEntries(url.searchParams.entries());
  seen.push({ table, params, apikey: req.headers.get("apikey"), prefer: req.headers.get("prefer") });
  if (req.method !== "GET") return new Response("{}", { status: 405 });
  if (table === "stores") return Response.json({ code: "42P01", message: "erro com Nome Sensivel" }, { status: 404 });
  if (table === "vacation_requests" && failVacations) {
    return Response.json({ code: "PGRST301", message: "erro com Nome Sensivel 123.456.789-00" }, { status: 500 });
  }
  let rows = [...(tables[table] ?? [])]; // as outras tabelas das áreas ficam vazias
  for (const [key, value] of url.searchParams) {
    if (["select", "order", "offset", "limit"].includes(key)) continue;
    rows = applyFilter(rows, key, value);
  }
  rows.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const offset = Number(params.offset ?? 0);
  const limit = Math.min(Number(params.limit ?? rows.length), SERVER_MAX_ROWS);
  const page = rows.slice(offset, offset + limit);
  const columns = (params.select ?? "*").split(",");
  const body = page.map((r) => Object.fromEntries(columns.map((c) => [c, r[c] ?? null])));
  const range = page.length ? `${offset}-${offset + page.length - 1}/${rows.length}` : `*/${rows.length}`;
  return Response.json(body, { status: page.length || offset === 0 ? 200 : 416, headers: { "Content-Range": range } });
});
const postgrestUrl = `http://127.0.0.1:${postgrest.addr.port}`;

// ── Carrega o index.ts verdadeiro, capturando o handler do Deno.serve ────────
Deno.env.set("SUPABASE_URL", postgrestUrl);
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", SERVICE_KEY);
Deno.env.set("SOFTHOUSE_API_KEY", "chave-escrita-sintetica-runtime-0123456789");
Deno.env.set("INSIGHTS_DNA_TOKEN_SHA256", await sha256Hex(TOKEN));
Deno.env.set("INSIGHTS_DNA_COMPANY_IDS", `${GROUP_B},${GROUP_A}`);
Deno.env.set("INSIGHTS_DNA_LISTS", "true");
Deno.env.set("INSIGHTS_DNA_CACHE_TTL_SECONDS", "300");

type Handler = (request: Request) => Response | Promise<Response>;
let captured: Handler | null = null;
const originalServe = Deno.serve;
(Deno as unknown as { serve: unknown }).serve = (handler: Handler) => {
  captured = handler;
  return { finished: Promise.resolve(), shutdown: async () => {}, ref() {}, unref() {} };
};
await import("../../supabase/functions/insights-dna/index.ts");
(Deno as unknown as { serve: unknown }).serve = originalServe;
assert(captured, "index.ts registrou o handler com Deno.serve");

const fn = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, captured!);
const fnUrl = `http://127.0.0.1:${fn.addr.port}/insights-dna`;

const logs: string[] = [];
const originalWarn = console.warn;
const originalError = console.error;
console.warn = (...args: unknown[]) => logs.push(args.map(String).join(" "));
console.error = (...args: unknown[]) => logs.push(args.map(String).join(" "));

const call = (headers: Record<string, string> = {}, init: RequestInit = {}, query = "") =>
  fetch(fnUrl + query, { ...init, headers: { Authorization: `Bearer ${TOKEN}`, ...headers } });

Deno.test({
  name: "insights-dna no runtime Deno: contrato, escopo de grupo, cache e paginação",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn(t) {
    try {
      await t.step("OPTIONS responde 204 sem CORS e sem tocar o banco", async () => {
        const res = await fetch(fnUrl, { method: "OPTIONS" });
        await res.body?.cancel();
        assertEquals(res.status, 204, "status OPTIONS");
        assertEquals(res.headers.get("access-control-allow-origin"), null, "sem CORS");
        assertEquals(seen.length, 0, "nenhuma consulta");
      });

      await t.step("401 sem credencial, com credencial errada ou com chave de escrita", async () => {
        for (const headers of [
          { Authorization: "" },
          { Authorization: `Bearer ${TOKEN.slice(0, -1)}x` },
          { Authorization: `Bearer ${SERVICE_KEY}-0123456789abcdef` },
          { Authorization: "Bearer chave-escrita-sintetica-runtime-0123456789" },
        ]) {
          const res = await call(headers);
          assertEquals(res.status, 401, `401 para ${headers.Authorization.slice(0, 12)}…`);
          assertEquals(await res.json(), { error: "unauthorized" }, "corpo do 401");
        }
        const post = await call({}, { method: "POST", body: "{}" });
        await post.body?.cancel();
        assertEquals(post.status, 405, "POST recusado");
        assertEquals(seen.length, 0, "nenhuma consulta antes de autenticar");
      });

      await t.step("10 pedidos simultâneos viram uma leitura paginada e limitada", async () => {
        const started = performance.now();
        const responses = await Promise.all(Array.from({ length: 10 }, () => call({}, {}, `?company_id=${OUTSIDE}`)));
        const bodies = await Promise.all(responses.map((r) => r.json()));
        const elapsed = Math.round(performance.now() - started);
        assert(responses.every((r) => r.status === 200), "todos 200");
        const body = bodies[0];
        assertEquals(Object.keys(body), ["schema", "generatedAt", "day", "metrics", "tables", "lists"], "ordem das chaves");
        assertEquals(body.schema, 1, "schema");
        assertEquals(body.day, today, "dia em São Paulo");
        assert(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(body.generatedAt), "generatedAt ISO UTC");
        assertEquals(body.lists, null, "sem listas sem o header");
        const { metrics } = contract;
        assertEquals(
          Object.keys(body.metrics).sort(),
          [...BASE_METRICS, ...Object.keys(metrics)].sort(),
          "números combinados com o Insights",
        );
        assertEquals(Object.keys(body.tables).sort(), Object.keys(contract.tables).sort(), "quebras combinadas");
        assertEquals(Object.fromEntries(BASE_METRICS.map((key) => [key, body.metrics[key]])), {
          active: 1202,
          onVacation: 1,
          upcomingVacation: 2, // um pedido e um gozo lançado no período
          birthdaysToday: td <= 28 ? 1 : 0,
          birthdaysMonth: 1,
          anniversariesToday: td <= 28 ? 1 : 0,
          anniversariesMonth: 1,
          // média por pessoa do grupo: 1200 da empresa A + b-1 e b-2 da empresa B
          averageTenureMonths: Math.round(
            (1200 * months(ty - 2, otherMonth, 1) + months(ty - 5, tm, safeDay) + months(ty - 1, otherMonth, 1)) / 1202 * 10,
          ) / 10,
          hiredMonth: 0,
        }, "métricas do grupo");
        assertEquals(body.metrics.examsDuePeople, 0, "área com tabela vazia responde zero");
        const collab = baseReads();
        assertEquals(collab.map((s) => s.params.offset), ["0", "300", "600", "900", "1200"], "offsets com max-rows do servidor");
        assert(collab.every((s) => s.params.limit === "500"), "página pedida de 500");
        assert(collab.every((s) => s.params.select === "id,birth_date,admission_date"), "sem coluna name sem listas");
        assert(collab.every((s) => s.params.company_id === `in.(${GROUP_A},${GROUP_B})`), "escopo no banco");
        assert(collab.every((s) => s.params.status === "eq.ativo"), "só ativos");
        assert(collab.every((s) => s.prefer?.includes("count=exact")), "pede total exato");
        assert(seen.every((s) => s.apikey === SERVICE_KEY), "chave de servidor só do lado do produtor");
        const vac = baseVacations();
        assertEquals(vac.length, 1, "uma leitura de férias");
        assertEquals(vac[0].params.status, "in.(approved,in_progress)", "férias confirmadas");
        assertEquals(seen.filter((s) => s.table === "companies")[0].params.id, `in.(${GROUP_A},${GROUP_B})`, "empresas do escopo");
        assert(!JSON.stringify(seen).includes(OUTSIDE), "query string do cliente ignorada");
        const line = logs.find((l) => l.includes("area_unavailable"));
        assert(line && JSON.parse(line).pgCode === "42P01", "tabela ausente só anula a área, com o código no log");
        assert(!logs.join("\n").includes("Sensivel"), "log da área sem texto do banco");
        console.info(`  leitura coalescida: ${seen.length} consultas para 10 pedidos em ${elapsed} ms`);
      });

      await t.step("pedido seguinte vem do cache, sem nova consulta", async () => {
        const before = seen.length;
        const res = await call();
        assertEquals(res.status, 200, "200");
        await res.json();
        assertEquals(seen.length, before, "nenhuma consulta nova");
      });

      await t.step("listas só com o header e só com primeiro nome; cache segregado", async () => {
        const before = baseReads().length;
        const res = await call({ "X-Insights-Lists": "1" });
        const body = await res.json();
        const after = baseReads();
        assert(after.length > before, "listas fazem leitura própria");
        assert(after.slice(before).every((s) => s.params.select === "id,name,birth_date,admission_date"), "lê name só com listas");
        assertEquals(body.lists.vacations, [{ name: "Ferista" }], "quem está de férias");
        assertEquals(body.lists.birthdays, [{ name: "Aniversariante", day: safeDay }], "aniversários do mês");
        assertEquals(body.lists.anniversaries, [{ name: "Aniversariante", day: safeDay, years: 5 }], "tempo de casa");
        const text = JSON.stringify(body);
        for (const forbidden of ["Sobrenome", "Sigiloso", "Terceiro", "Inativo", GROUP_A, GROUP_B, "b-1", "1991"]) {
          assert(!text.includes(forbidden), `não expõe ${forbidden}`);
        }
      });

      await t.step("falha de férias vira null, com cache curto e sem texto do banco no log", async () => {
        Deno.env.set("INSIGHTS_DNA_COMPANY_IDS", GROUP_B); // novo escopo = nova chave de cache
        failVacations = true;
        const res = await call();
        const body = await res.json();
        assertEquals(res.status, 200, "200 com degradação");
        assertEquals([body.metrics.active, body.metrics.onVacation, body.metrics.upcomingVacation], [2, null, null], "férias null");
        const line = logs.find((l) => l.includes("vacations_unavailable"));
        assert(line, "log estruturado da falha");
        assertEquals(JSON.parse(line!), { fn: "insights-dna", level: "warn", event: "vacations_unavailable", code: "query_failed", pgCode: "PGRST301" }, "log só com códigos");
        assert(!logs.join("\n").match(/Sensivel|123\.456|tok_/), "log sem dado nem token");
        const again = baseVacations().length;
        await (await call()).json();
        assertEquals(baseVacations().length, again, "a resposta incompleta segura as leituras por 45 s");
        failVacations = false;
      });

      await t.step("escopo ambíguo ou com curinga falha fechado (503)", async () => {
        Deno.env.set("INSIGHTS_DNA_COMPANY_ID", GROUP_A);
        let res = await call();
        assertEquals([res.status, await res.json()], [503, { error: "unavailable" }], "ambíguo");
        Deno.env.delete("INSIGHTS_DNA_COMPANY_ID");
        Deno.env.set("INSIGHTS_DNA_COMPANY_IDS", "*");
        res = await call();
        assertEquals(res.status, 503, "curinga");
        await res.body?.cancel();
        Deno.env.set("INSIGHTS_DNA_COMPANY_IDS", `${GROUP_A},${GROUP_B}`);
      });
    } finally {
      console.warn = originalWarn;
      console.error = originalError;
      await fn.shutdown();
      await postgrest.shutdown();
    }
  },
});
