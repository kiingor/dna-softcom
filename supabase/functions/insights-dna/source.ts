// Leitura do banco para o insights-dna: só SELECT, colunas explícitas, filtro
// por company_id aplicado no banco e paginação com teto rígido.
//
// O adaptador PostgREST fica separado do laço de paginação para que o teste
// rode com um fetcher em memória (vitest) e com o supabase-js real contra um
// PostgREST falso (Deno).

import {
  type ActiveCollaboratorRow,
  addDays,
  CONFIRMED_VACATION_STATUSES,
  formatIsoDate,
  parseIsoDate,
  UPCOMING_WINDOW_DAYS,
  vacationFromPeriod,
  type VacationRow,
} from "./metrics.ts";

export const PAGE_SIZE = 500; // abaixo do max-rows padrão do PostgREST (1000)
export const MAX_ROWS = 5000; // teto por consulta; acima disso falha em vez de truncar
export const MAX_PAGES = 20; // teto de idas ao banco por consulta

/** Tabelas que a função pode ler. O que não está aqui não sai do banco. */
export type Table =
  | "admission_documents"
  | "admission_journeys"
  | "agent_runs"
  | "application_tests"
  | "audit_log"
  | "badges"
  | "benefits_assignments"
  | "bonus_payments"
  | "bonus_periods"
  | "candidate_applications"
  | "candidates"
  | "collaborator_absences"
  | "collaborator_badges"
  | "collaborator_dependents"
  | "collaborator_health_plans"
  | "collaborator_internships"
  | "collaborator_leaves"
  | "collaborator_timeline_events"
  | "collaborators"
  | "companies"
  | "company_users"
  | "exam_documents"
  | "feedback_campaigns"
  | "feedback_classifications"
  | "feedback_cultures"
  | "job_openings"
  | "journey_milestones"
  | "notification_logs"
  | "occupational_exams"
  | "payroll_alerts"
  | "payroll_collaborator_reviews"
  | "payroll_entries"
  | "payroll_payable_lines"
  | "payroll_payments"
  | "payroll_period_notes"
  | "payroll_periods"
  | "payroll_pix_transfers"
  | "payroll_validations"
  | "payslips"
  | "positions"
  | "store_holidays"
  | "stores"
  | "sync_jobs"
  | "teams"
  | "vacation_periods"
  | "vacation_requests";

export type Filter =
  | { op: "eq"; column: string; value: string }
  | { op: "in"; column: string; value: readonly string[] }
  | { op: "lte"; column: string; value: string }
  | { op: "gte"; column: string; value: string }
  | { op: "null"; column: string }
  | { op: "not_null"; column: string };

export interface PageRequest {
  table: Table;
  columns: string;
  filters: readonly Filter[];
  orderBy: string;
  /** Ordem decrescente. Sem o campo, a leitura é crescente. */
  descending?: boolean;
  from: number;
  to: number;
  signal: AbortSignal;
}

export interface Page {
  rows: unknown[];
  /** Total informado pelo banco (Prefer: count=exact) ou null. */
  count: number | null;
}

export type PageFetcher = (request: PageRequest) => Promise<Page>;

/** Erro com código estável e sem texto vindo do banco (pode conter dado). */
export class SourceError extends Error {
  constructor(
    readonly code:
      | "query_failed"
      | "row_cap_exceeded"
      | "page_cap_exceeded"
      | "invalid_page"
      | "scope_not_found"
      | "timeout",
    readonly pgCode?: string,
  ) {
    super(code);
    this.name = "SourceError";
  }
}

const SAFE_PG_CODE = /^(?:[0-9A-Z]{5}|PGRST\d{3})$/;

export function safePgCode(code: unknown): string | undefined {
  return typeof code === "string" && SAFE_PG_CODE.test(code) ? code : undefined;
}

export interface BoundedOptions {
  pageSize?: number;
  maxRows?: number;
  maxPages?: number;
}

/**
 * Lê todas as linhas da consulta em páginas de `pageSize`, com no máximo
 * `maxPages` idas ao banco e `maxRows` linhas. Usa o total do banco para
 * detectar página curta (max-rows do servidor menor que a página) e continuar
 * do ponto certo; se o total passar do teto, falha antes de ler o resto.
 */
export async function fetchAllBounded(
  fetcher: PageFetcher,
  base: Omit<PageRequest, "from" | "to">,
  options: BoundedOptions = {},
): Promise<unknown[]> {
  const pageSize = options.pageSize ?? PAGE_SIZE;
  const maxRows = options.maxRows ?? MAX_ROWS;
  const maxPages = options.maxPages ?? MAX_PAGES;

  const rows: unknown[] = [];
  let expected: number | null = null;

  for (let page = 0; page < maxPages; page += 1) {
    const from = rows.length;
    const result = await fetcher({ ...base, from, to: from + pageSize - 1 });
    if (!result || !Array.isArray(result.rows) || result.rows.length > pageSize) {
      throw new SourceError("invalid_page");
    }
    if (expected === null && typeof result.count === "number" && result.count >= 0) {
      expected = result.count;
      if (expected > maxRows) throw new SourceError("row_cap_exceeded");
    }
    rows.push(...result.rows);
    if (rows.length > maxRows) throw new SourceError("row_cap_exceeded");

    if (result.rows.length === 0) return rows;
    if (expected !== null) {
      if (rows.length >= expected) return rows;
    } else if (result.rows.length < pageSize) {
      return rows;
    }
  }
  throw new SourceError("page_cap_exceeded");
}

/** Só o total de linhas, sem trazer nenhuma. Serve às tabelas grandes. */
export async function countRows(
  fetcher: PageFetcher,
  base: Omit<PageRequest, "from" | "to">,
): Promise<number> {
  const result = await fetcher({ ...base, from: 0, to: 0 });
  if (!result || typeof result.count !== "number" || result.count < 0) {
    throw new SourceError("invalid_page");
  }
  return result.count;
}

export interface LoadOptions {
  /** Empresas do escopo, já validadas pelo produtor (nunca vindas do pedido). */
  companyIds: readonly string[];
  day: string;
  includeNames: boolean;
  signal: AbortSignal;
  bounded?: BoundedOptions;
}

export interface LoadedVacations {
  /** null quando a leitura falhou: as métricas de férias viram null. */
  rows: VacationRow[] | null;
  /** Código da falha, para log estruturado (sem dado). */
  error?: SourceError;
}

export interface LoadedInputs {
  collaborators: ActiveCollaboratorRow[];
  /** Pode ainda estar em leitura quando o resto chega. Nunca rejeita. */
  vacations: Promise<LoadedVacations>;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function vacationRows(raws: readonly unknown[]): VacationRow[] {
  const vacations: VacationRow[] = [];
  for (const raw of raws) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    const collaboratorId = asString(row.collaborator_id);
    const start = asString(row.start_date);
    const end = asString(row.end_date);
    if (collaboratorId && start && end) {
      vacations.push({ collaborator_id: collaboratorId, start_date: start, end_date: end });
    }
  }
  return vacations;
}

export async function loadInputs(fetcher: PageFetcher, options: LoadOptions): Promise<LoadedInputs> {
  const today = parseIsoDate(options.day);
  if (!today) throw new SourceError("query_failed");
  const todayIso = formatIsoDate(today);
  const windowEndIso = formatIsoDate(addDays(today, UPCOMING_WINDOW_DAYS));
  const companyIds = [...new Set(options.companyIds)];
  if (companyIds.length === 0) throw new SourceError("scope_not_found");
  const scope: Filter = { op: "in", column: "company_id", value: companyIds };

  // Toda empresa do escopo precisa existir; uma ausente invalida o escopo todo.
  const companyPromise = fetcher({
    table: "companies",
    columns: "id",
    filters: [{ op: "in", column: "id", value: companyIds }],
    orderBy: "id",
    from: 0,
    to: companyIds.length - 1,
    signal: options.signal,
  });

  const collaboratorsPromise = fetchAllBounded(fetcher, {
    table: "collaborators",
    columns: options.includeNames ? "id,name,birth_date,admission_date" : "id,birth_date,admission_date",
    filters: [scope, { op: "eq", column: "status", value: "ativo" }],
    orderBy: "id",
    signal: options.signal,
  }, options.bounded);

  const requests = fetchAllBounded(fetcher, {
    table: "vacation_requests",
    columns: "collaborator_id,start_date,end_date",
    filters: [
      scope,
      { op: "in", column: "status", value: CONFIRMED_VACATION_STATUSES },
      { op: "lte", column: "start_date", value: windowEndIso },
      { op: "gte", column: "end_date", value: todayIso },
    ],
    orderBy: "id",
    signal: options.signal,
  }, options.bounded);

  // O RH lança quase todas as férias direto no período, sem abrir pedido.
  const periods = fetchAllBounded(fetcher, {
    table: "vacation_periods",
    columns: "collaborator_id,gozo_start_date,gozo_end_date",
    filters: [
      scope,
      { op: "lte", column: "gozo_start_date", value: windowEndIso },
      { op: "gte", column: "gozo_end_date", value: todayIso },
    ],
    orderBy: "id",
    signal: options.signal,
  }, options.bounded);

  // Faltando uma das duas leituras, o total sairia menor sem ninguém notar.
  const vacations = Promise.all([requests, periods]).then(
    ([requested, taken]): LoadedVacations => ({
      rows: [
        ...vacationRows(requested),
        ...taken.flatMap((row) => vacationFromPeriod((row ?? {}) as Record<string, unknown>) ?? []),
      ],
    }),
    (error: unknown): LoadedVacations => ({
      rows: null,
      error: error instanceof SourceError ? error : new SourceError("query_failed"),
    }),
  );

  const [company, collaboratorsRaw] = await Promise.all([companyPromise, collaboratorsPromise]);

  const foundCompanies = new Set(
    (Array.isArray(company?.rows) ? company.rows : [])
      .map((row) => (row && typeof row === "object" ? asString((row as Record<string, unknown>).id) : null))
      .filter((id): id is string => id !== null),
  );
  if (foundCompanies.size !== companyIds.length || !companyIds.every((id) => foundCompanies.has(id))) {
    throw new SourceError("scope_not_found");
  }

  const collaborators: ActiveCollaboratorRow[] = [];
  for (const raw of collaboratorsRaw) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    const id = asString(row.id);
    if (!id) continue;
    collaborators.push({
      id,
      name: options.includeNames ? asString(row.name) : null,
      birth_date: asString(row.birth_date),
      admission_date: asString(row.admission_date),
    });
  }
  return { collaborators, vacations };
}

// ── Adaptador supabase-js / PostgREST ────────────────────────────────────────

interface PostgrestResponseLike {
  data: unknown;
  error: { code?: unknown } | null;
  count: number | null;
}

export interface FilterBuilderLike {
  eq(column: string, value: string): FilterBuilderLike;
  in(column: string, values: readonly string[]): FilterBuilderLike;
  lte(column: string, value: string): FilterBuilderLike;
  gte(column: string, value: string): FilterBuilderLike;
  is(column: string, value: null): FilterBuilderLike;
  not(column: string, operator: "is", value: null): FilterBuilderLike;
  order(column: string, options: { ascending: boolean }): FilterBuilderLike;
  range(from: number, to: number): FilterBuilderLike;
  abortSignal(signal: AbortSignal): PromiseLike<PostgrestResponseLike>;
}

export interface PostgrestClientLike {
  from(table: string): {
    select(columns: string, options: { count: "exact" }): FilterBuilderLike;
  };
}

export function createPostgrestPageFetcher(client: PostgrestClientLike): PageFetcher {
  return async (request) => {
    let query = client.from(request.table).select(request.columns, { count: "exact" });
    for (const filter of request.filters) {
      switch (filter.op) {
        case "eq":
          query = query.eq(filter.column, filter.value);
          break;
        case "in":
          query = query.in(filter.column, filter.value);
          break;
        case "lte":
          query = query.lte(filter.column, filter.value);
          break;
        case "gte":
          query = query.gte(filter.column, filter.value);
          break;
        case "null":
          query = query.is(filter.column, null);
          break;
        case "not_null":
          query = query.not(filter.column, "is", null);
          break;
      }
    }
    let response: PostgrestResponseLike;
    try {
      response = await query
        .order(request.orderBy, { ascending: !request.descending })
        .range(request.from, request.to)
        .abortSignal(request.signal);
    } catch {
      throw new SourceError("query_failed");
    }
    if (response.error) throw new SourceError("query_failed", safePgCode(response.error.code));
    if (!Array.isArray(response.data)) throw new SourceError("invalid_page");
    return { rows: response.data, count: typeof response.count === "number" ? response.count : null };
  };
}
