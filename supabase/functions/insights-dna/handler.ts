// HTTP do insights-dna: método, credencial dedicada, escopo fixo do produtor,
// listas sob dupla trava, cache diário e resposta no contrato v1.
//
// Os nove números e as três listas de origem são a base: se ela falhar, a
// resposta inteira falha. As áreas (exames, folha, vagas etc.) somam números e
// tabelas; a que falhar sai null e não derruba o resto.
//
// Falha fechada: sem digest válido, sem escopo válido, com digest igual ao de
// uma chave já usada pelo projeto ou com qualquer erro de leitura, responde
// sem dado. Corpo de erro e log nunca levam token, nome, data, id ou texto do
// banco — só códigos estáveis.

import { AREAS } from "./areas/index.ts";
import { runAreas, withReadTimeout } from "./areas/run.ts";
import type { Area, OutRow } from "./areas/types.ts";
import { DailySnapshotCache } from "./cache.ts";
import { computeSnapshot, type InsightsLists, type InsightsMetrics, saoPauloDay } from "./metrics.ts";
import { loadInputs, type PageFetcher, SourceError } from "./source.ts";

export const SCHEMA_VERSION = 1;
export const DEFAULT_CACHE_TTL_SECONDS = 300;
/** O Insights recusa leitura com mais de 15 min. */
export const MAX_CACHE_TTL_SECONDS = 600;
/** Resposta com falha: protege o banco sem demorar a se recuperar. */
export const INCOMPLETE_CACHE_TTL_SECONDS = 45;
export const CACHE_MAX_ENTRIES = 4; // 2 variantes (com/sem listas) × virada do dia
/** Prazo da resposta inteira, base e áreas. O Insights espera 10 s. */
export const LOAD_TIMEOUT_MS = 8000;
/** Prazo das áreas, contado do início delas e sem passar do prazo da resposta. */
export const AREAS_TIMEOUT_MS = 6500;
/** Teto de empresas em INSIGHTS_DNA_COMPANY_IDS (consolidação do grupo). */
export const MAX_SCOPE_COMPANIES = 20;

const MAX_AUTHORIZATION_LENGTH = 1024;
const MIN_TOKEN_LENGTH = 32;
const MAX_TOKEN_LENGTH = 512;
const BEARER = /^Bearer ([\x21-\x7E]+)$/;
const HEX_DIGEST = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";
// sha256("") — digest de segredo vazio é erro de configuração.
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/**
 * Credenciais que já existem no projeto e NÃO podem ser a credencial do
 * Insights. Se o digest configurado bater com o de qualquer uma, a função
 * recusa tudo (503): reaproveitar chave de escrita ou de outra integração
 * faria o Insights carregar um segredo com mais poder do que leitura.
 */
export const FORBIDDEN_TOKEN_SOURCES = [
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_ANON_KEY",
  "SUPABASE_DB_URL",
  "SUPABASE_JWT_SECRET",
  "JWT_SECRET",
  "SOFTHOUSE_API_KEY",
  "PIX_WEBHOOK_SECRET",
  "PIX_RECONCILE_SECRET",
  "SANTANDER_GW_SECRET",
  "MFA_SEND_SMS_HOOK_SECRET",
  "PAYMENT_2FA_PEPPER",
  "EVOLUTION_API_KEY",
  "RESEND_API_KEY",
] as const;

export interface InsightsPayload {
  schema: typeof SCHEMA_VERSION;
  generatedAt: string;
  day: string;
  metrics: InsightsMetrics & Record<string, number | null>;
  /** Quebras por setor, mês, tipo etc., sem nome de pessoa. */
  tables: Record<string, OutRow[] | null>;
  lists: (InsightsLists & Record<string, OutRow[] | null>) | null;
}

interface Snapshot extends Pick<InsightsPayload, "generatedAt" | "metrics" | "tables" | "lists"> {
  /** Falso quando alguma leitura falhou, das férias da base ou das áreas. */
  complete: boolean;
}

export type LogLevel = "info" | "warn" | "error";
export type LogFields = Record<string, string | number | boolean | undefined>;
export type Logger = (level: LogLevel, event: string, fields?: LogFields) => void;

/** Log estruturado de uma linha; campos são só códigos e números. */
export const consoleLogger: Logger = (level, event, fields = {}) => {
  const line = JSON.stringify({ fn: "insights-dna", level, event, ...fields });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.info(line);
};

export interface HandlerDeps {
  env: (name: string) => string | undefined;
  /** Cria o leitor do banco. Chamado uma vez por isolate (URL + chave). */
  createFetcher: (supabaseUrl: string, serviceRoleKey: string) => PageFetcher;
  now?: () => Date;
  log?: Logger;
  loadTimeoutMs?: number;
  areas?: readonly Area[];
}

const BASE_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store, private",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, "Content-Type": "application/json; charset=utf-8", ...extra },
  });
}

const unauthorized = () => json(401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
const unavailable = () => json(503, { error: "unavailable" });

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function sha256Bytes(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return new Uint8Array(digest);
}

export async function sha256Hex(value: string): Promise<string> {
  return toHex(await sha256Bytes(value));
}

/** Comparação em tempo constante de dois digests de 32 bytes. */
export function digestsEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== 32 || b.length !== 32) return false;
  let diff = 0;
  for (let i = 0; i < 32; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function parseBearer(header: string | null): string | null {
  if (!header || header.length > MAX_AUTHORIZATION_LENGTH) return null;
  const match = BEARER.exec(header);
  if (!match) return null;
  const token = match[1];
  if (token.length < MIN_TOKEN_LENGTH || token.length > MAX_TOKEN_LENGTH) return null;
  return token;
}

export function readTokenDigest(raw: string | undefined): string | null {
  const value = raw?.trim().toLowerCase() ?? "";
  if (!HEX_DIGEST.test(value) || value === EMPTY_SHA256) return null;
  return value;
}

export function readCompanyId(raw: string | undefined): string | null {
  const value = raw?.trim().toLowerCase() ?? "";
  if (!UUID.test(value) || value === NIL_UUID) return null;
  return value;
}

export type ScopeResult =
  | { ok: true; companyIds: string[] }
  | {
    ok: false;
    code: "scope_missing" | "scope_ambiguous" | "company_id" | "company_ids" | "company_ids_limit";
  };

/**
 * Escopo do produtor, nunca do pedido. Uma empresa: INSIGHTS_DNA_COMPANY_ID.
 * Grupo: INSIGHTS_DNA_COMPANY_IDS, lista explícita separada por vírgula, só
 * UUIDs, sem curinga, sem item vazio, sem repetição e com no máximo
 * MAX_SCOPE_COMPANIES. As duas preenchidas, ou nenhuma, é erro.
 */
export function readScope(single: string | undefined, list: string | undefined): ScopeResult {
  const singleRaw = single?.trim() ?? "";
  const listRaw = list?.trim() ?? "";
  if (singleRaw && listRaw) return { ok: false, code: "scope_ambiguous" };
  if (!singleRaw && !listRaw) return { ok: false, code: "scope_missing" };

  if (singleRaw) {
    const id = readCompanyId(singleRaw);
    return id ? { ok: true, companyIds: [id] } : { ok: false, code: "company_id" };
  }

  if (listRaw.length > MAX_SCOPE_COMPANIES * 40) return { ok: false, code: "company_ids_limit" };
  const items = listRaw.split(",").map((item) => item.trim());
  if (items.length > MAX_SCOPE_COMPANIES) return { ok: false, code: "company_ids_limit" };
  const ids: string[] = [];
  for (const item of items) {
    const id = readCompanyId(item);
    if (!id || ids.includes(id)) return { ok: false, code: "company_ids" };
    ids.push(id);
  }
  return { ok: true, companyIds: ids.sort() };
}

export function readCacheTtlMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_CACHE_TTL_SECONDS * 1000;
  if (!/^\d{1,6}$/.test(raw.trim())) return DEFAULT_CACHE_TTL_SECONDS * 1000;
  return Math.min(Number(raw.trim()), MAX_CACHE_TTL_SECONDS) * 1000;
}

export function createInsightsHandler(deps: HandlerDeps): (request: Request) => Promise<Response> {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? consoleLogger;
  const loadTimeoutMs = deps.loadTimeoutMs ?? LOAD_TIMEOUT_MS;
  const areas = deps.areas ?? AREAS;
  const cache = new DailySnapshotCache<Snapshot>(
    CACHE_MAX_ENTRIES,
    // Sem guardar nada, uma tabela ausente faria cada chamada repetir todas as leituras.
    (snapshot, ttlMs) =>
      snapshot.complete ? ttlMs : Math.min(ttlMs, INCOMPLETE_CACHE_TTL_SECONDS * 1000),
  );
  const reuseChecks = new Map<string, Promise<boolean>>();
  let fetcher: { url: string; key: string; value: PageFetcher } | null = null;

  function getFetcher(url: string, key: string): PageFetcher {
    if (!fetcher || fetcher.url !== url || fetcher.key !== key) {
      fetcher = { url, key, value: deps.createFetcher(url, key) };
    }
    return fetcher.value;
  }

  function reusesKnownSecret(digest: string): Promise<boolean> {
    let check = reuseChecks.get(digest);
    if (!check) {
      check = (async () => {
        for (const name of FORBIDDEN_TOKEN_SOURCES) {
          const value = deps.env(name);
          if (value && (await sha256Hex(value)) === digest) return true;
          if (value && value.trim() !== value && (await sha256Hex(value.trim())) === digest) return true;
        }
        return false;
      })();
      reuseChecks.clear(); // só o digest vigente importa
      reuseChecks.set(digest, check);
    }
    return check;
  }

  async function buildSnapshot(
    pageFetcher: PageFetcher,
    companyIds: readonly string[],
    day: string,
    includeLists: boolean,
  ): Promise<Snapshot> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new SourceError("timeout"));
      }, loadTimeoutMs);
    });
    // Sem empresas ou colaboradores não há resposta; sem férias, há.
    const vacationsFetcher = withReadTimeout(pageFetcher);
    const baseFetcher: PageFetcher = (request) =>
      (request.table === "vacation_requests" ? vacationsFetcher : pageFetcher)(request);
    try {
      const inputs = await Promise.race([
        loadInputs(baseFetcher, {
          companyIds,
          day,
          includeNames: includeLists,
          signal: controller.signal,
        }),
        deadline,
      ]);
      let complete = true;
      // Só depois de empresas e colaboradores: um pedido que vai dar 503 não lê
      // as áreas. As férias da base seguem em paralelo com elas.
      const [vacations, extras] = await Promise.all([
        inputs.vacations,
        runAreas(areas, {
          fetcher: pageFetcher,
          companyIds,
          day,
          now: now(),
          includeNames: includeLists,
          timeoutMs: AREAS_TIMEOUT_MS,
          signal: controller.signal,
          log: (fields) => {
            complete = false;
            log("warn", "area_unavailable", fields);
          },
        }),
      ]);
      if (vacations.error) {
        complete = false;
        log("warn", "vacations_unavailable", {
          code: vacations.error.code,
          pgCode: vacations.error.pgCode,
        });
      }
      const { metrics, lists } = computeSnapshot({
        day,
        collaborators: inputs.collaborators,
        vacations: vacations.rows,
        includeLists,
      });
      return {
        generatedAt: now().toISOString(),
        metrics: { ...extras.metrics, ...metrics },
        tables: extras.tables,
        lists: lists ? { ...extras.lists, ...lists } : null,
        complete,
      };
    } finally {
      clearTimeout(timer);
      controller.abort(); // encerra o que ainda estiver lendo
    }
  }

  return async (request: Request): Promise<Response> => {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { ...BASE_HEADERS, Allow: "GET, OPTIONS" } });
    }
    if (request.method !== "GET") {
      return json(405, { error: "method_not_allowed" }, { Allow: "GET, OPTIONS" });
    }

    try {
      const expectedDigest = readTokenDigest(deps.env("INSIGHTS_DNA_TOKEN_SHA256"));
      if (!expectedDigest) {
        log("error", "not_configured", { code: "token_digest" });
        return unavailable();
      }

      const token = parseBearer(request.headers.get("authorization"));
      if (!token) return unauthorized();
      const providedDigest = await sha256Bytes(token);
      if (!digestsEqual(providedDigest, hexToBytes(expectedDigest))) return unauthorized();

      if (await reusesKnownSecret(expectedDigest)) {
        log("error", "not_configured", { code: "token_reuses_known_secret" });
        return unavailable();
      }

      const scope = readScope(deps.env("INSIGHTS_DNA_COMPANY_ID"), deps.env("INSIGHTS_DNA_COMPANY_IDS"));
      if (!scope.ok) {
        log("error", "not_configured", { code: scope.code });
        return unavailable();
      }

      const supabaseUrl = deps.env("SUPABASE_URL")?.trim();
      const serviceRoleKey = deps.env("SUPABASE_SERVICE_ROLE_KEY")?.trim();
      if (!supabaseUrl || !serviceRoleKey) {
        log("error", "not_configured", { code: "supabase_env" });
        return unavailable();
      }

      const listsEnabled = deps.env("INSIGHTS_DNA_LISTS")?.trim() === "true";
      const includeLists = listsEnabled && request.headers.get("x-insights-lists")?.trim() === "1";

      const nowDate = now();
      const day = saoPauloDay(nowDate);
      const ttlMs = readCacheTtlMs(deps.env("INSIGHTS_DNA_CACHE_TTL_SECONDS"));
      const pageFetcher = getFetcher(supabaseUrl, serviceRoleKey);
      const key = `${scope.companyIds.join(",")}\u0000${includeLists ? "lists" : "metrics"}`;

      const { value } = await cache.get(
        key,
        day,
        nowDate.getTime(),
        ttlMs,
        () => buildSnapshot(pageFetcher, scope.companyIds, day, includeLists),
      );

      const payload: InsightsPayload = {
        schema: SCHEMA_VERSION,
        generatedAt: value.generatedAt,
        day,
        metrics: value.metrics,
        tables: value.tables,
        lists: value.lists,
      };
      return json(200, payload);
    } catch (error) {
      if (error instanceof SourceError) {
        log("error", "load_failed", { code: error.code, pgCode: error.pgCode });
      } else {
        log("error", "load_failed", { code: "unexpected" });
      }
      return unavailable();
    }
  };
}
