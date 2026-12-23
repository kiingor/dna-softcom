// Roda as áreas em paralelo, com escopo, limite de leituras simultâneas, prazo
// por leitura e por área e isolamento de falha.

import { parseIsoDate, firstName } from "../metrics.ts";
import {
  countRows,
  fetchAllBounded,
  type Filter,
  type PageFetcher,
  SourceError,
  type Table,
} from "../source.ts";
import {
  type Area,
  type AreaContext,
  type AreaResult,
  label,
  type OutRow,
  type Person,
  type ReadSpec,
  type Row,
  text,
} from "./types.ts";

/** O PostgREST divide poucas conexões com o próprio DNA: não ocupar todas. */
export const MAX_PARALLEL_READS = 6;
/** Uma tabela travada não pode segurar as vagas das outras. */
export const MAX_PARALLEL_PER_TABLE = 2;
/** Prazo de cada ida ao banco, sem contar a espera por vaga. */
export const READ_TIMEOUT_MS = 2500;

export type AreaLog = (fields: { area: string; part?: string; code: string; pgCode?: string }) => void;

export interface RunOptions {
  fetcher: PageFetcher;
  companyIds: readonly string[];
  day: string;
  now: Date;
  includeNames: boolean;
  timeoutMs: number;
  /** Cancela junto com a leitura da base. */
  signal?: AbortSignal;
  log: AreaLog;
}

export interface AreasSnapshot {
  metrics: Record<string, number | null>;
  tables: Record<string, OutRow[] | null>;
  lists: Record<string, OutRow[] | null>;
}

/** A leitura que passa do prazo falha sozinha, mesmo que o banco nunca responda. */
export function withReadTimeout(fetcher: PageFetcher): PageFetcher {
  return async (request) => {
    if (request.signal.aborted) throw new SourceError("timeout");
    const controller = new AbortController();
    let expire = () => {};
    const expired = new Promise<never>((_, reject) => {
      expire = () => {
        reject(new SourceError("timeout"));
        controller.abort();
      };
    });
    const timer = setTimeout(expire, READ_TIMEOUT_MS);
    request.signal.addEventListener("abort", expire, { once: true });
    try {
      return await Promise.race([fetcher({ ...request, signal: controller.signal }), expired]);
    } finally {
      clearTimeout(timer);
      request.signal.removeEventListener("abort", expire);
    }
  };
}

function limited(fetcher: PageFetcher): PageFetcher {
  let running = 0;
  const byTable = new Map<Table, number>();
  const waiting: Array<{ table: Table; start: () => void }> = [];
  const free = (table: Table) =>
    running < MAX_PARALLEL_READS && (byTable.get(table) ?? 0) < MAX_PARALLEL_PER_TABLE;
  const occupy = (table: Table, change: 1 | -1) => {
    running += change;
    byTable.set(table, (byTable.get(table) ?? 0) + change);
  };
  return async (request) => {
    const { table } = request;
    if (free(table)) occupy(table, 1);
    else await new Promise<void>((start) => waiting.push({ table, start }));
    try {
      return await fetcher(request);
    } finally {
      occupy(table, -1);
      const next = waiting.findIndex((read) => free(read.table));
      if (next >= 0) {
        const [read] = waiting.splice(next, 1);
        occupy(read.table, 1);
        read.start();
      }
    }
  };
}

const failure = (error: unknown): { code: string; pgCode?: string } =>
  error instanceof SourceError ? { code: error.code, pgCode: error.pgCode } : { code: "unexpected" };

// Colunas dos ativos usadas pelas áreas. `name` só entra com a trava de listas.
const PERSON_COLUMNS =
  "id,company_id,team_id,store_id,position_id,position,regime,gender,birth_date,admission_date," +
  "is_temp,is_apprentice,is_pcd,is_homeoffice,is_manager_director,is_manager_leader," +
  "is_manager_support,user_id,pix_key_type";

function personOf(row: Row): Person | null {
  const id = text(row.id);
  if (!id) return null;
  return {
    id,
    companyId: text(row.company_id),
    teamId: text(row.team_id),
    storeId: text(row.store_id),
    positionId: text(row.position_id),
    positionText: text(row.position),
    regime: text(row.regime),
    gender: text(row.gender),
    birth: parseIsoDate(row.birth_date),
    admission: parseIsoDate(row.admission_date),
    temporary: row.is_temp === true,
    apprentice: row.is_apprentice === true,
    disability: row.is_pcd === true,
    homeOffice: row.is_homeoffice === true,
    leader: row.is_manager_director === true || row.is_manager_leader === true ||
      row.is_manager_support === true,
    portal: text(row.user_id) !== null,
    pixKeyType: text(row.pix_key_type),
    name: firstName(row.name),
  };
}

function contextFor(options: RunOptions, signal: AbortSignal, fetcher: PageFetcher) {
  const today = parseIsoDate(options.day);
  if (!today) throw new SourceError("query_failed");
  // Duas áreas que pedem a mesma leitura usam a mesma resposta.
  const reads = new Map<string, Promise<unknown>>();
  const once = <T>(key: string, run: () => Promise<T>): Promise<T> => {
    let found = reads.get(key) as Promise<T> | undefined;
    if (!found) {
      found = run();
      reads.set(key, found);
    }
    return found;
  };
  const request = (spec: ReadSpec) => {
    const column = spec.scope?.column ?? "company_id";
    // Só o próprio escopo pode ficar sem valores; ids vazios não leem nada.
    const values = spec.scope?.values ?? options.companyIds;
    const scope: Filter = { op: "in", column, value: [...values] };
    return {
      table: spec.table,
      columns: spec.columns,
      filters: [scope, ...(spec.filters ?? [])],
      orderBy: spec.orderBy ?? "id",
      ...(spec.descending ? { descending: true } : {}),
      signal,
    };
  };
  const empty = (spec: ReadSpec) => spec.scope?.values?.length === 0;
  const read = (spec: ReadSpec): Promise<Row[]> =>
    empty(spec)
      ? Promise.resolve([])
      : once("r" + JSON.stringify(spec), async () => {
        const rows = await fetchAllBounded(
          fetcher,
          request(spec),
          spec.maxRows ? { maxRows: spec.maxRows } : {},
        );
        return rows.filter((row): row is Row => row !== null && typeof row === "object");
      });
  const count = (spec: ReadSpec): Promise<number> =>
    empty(spec)
      ? Promise.resolve(0)
      : once("c" + JSON.stringify(spec), () => countRows(fetcher, request(spec)));
  const named = (table: "teams" | "stores", column: string, fallback: string) => async () => {
    const rows = await read({ table, columns: `id,${column}` });
    return new Map(rows.map((row) => [String(row.id), label(row[column], fallback)]));
  };
  const base: Omit<AreaContext, "attempt"> = {
    day: options.day,
    today,
    now: options.now,
    companyIds: options.companyIds,
    includeNames: options.includeNames,
    read,
    count,
    people: () =>
      once("people", async () => {
        const rows = await read({
          table: "collaborators",
          columns: PERSON_COLUMNS + (options.includeNames ? ",name" : ""),
          filters: [{ op: "eq", column: "status", value: "ativo" }],
        });
        return rows.map(personOf).filter((person): person is Person => person !== null);
      }),
    teams: named("teams", "name", "Setor sem nome"),
    stores: named("stores", "store_name", "Unidade sem nome"),
    positions: async () => {
      const rows = await read({ table: "positions", columns: "id,name,team_id" });
      return new Map(
        rows.map((row) => [
          String(row.id),
          { name: label(row.name, "Cargo sem nome"), teamId: text(row.team_id) },
        ]),
      );
    },
  };
  return base;
}

const number = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

export async function runAreas(areas: readonly Area[], options: RunOptions): Promise<AreasSnapshot> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // As leituras pendentes falham já, e cada área ainda devolve o que leu.
      controller.abort();
      timer = setTimeout(() => reject(new SourceError("timeout")), 0);
    }, options.timeoutMs);
  });
  deadline.catch(() => {}); // pode vencer depois que todas as áreas terminaram
  options.signal?.addEventListener("abort", () => controller.abort(), { once: true });
  const out: AreasSnapshot = { metrics: {}, tables: {}, lists: {} };
  try {
    const base = contextFor(options, controller.signal, limited(withReadTimeout(options.fetcher)));
    await Promise.all(areas.map(async (area) => {
      const missed = (error: unknown, part?: string) => {
        options.log({ area: area.name, ...(part ? { part } : {}), ...failure(error) });
      };
      const ctx: AreaContext = {
        ...base,
        attempt: async (part, run) => {
          try {
            return await run();
          } catch (error) {
            missed(error, part);
            return null;
          }
        },
      };
      let result: AreaResult | null = null;
      try {
        result = await Promise.race([area.load(ctx), deadline]);
      } catch (error) {
        missed(error);
      }
      // Só as chaves declaradas saem, e nenhuma falta: sem dado é null.
      for (const key of area.metrics) out.metrics[key] = number(result?.metrics[key]);
      for (const key of area.tables) out.tables[key] = result?.tables[key] ?? null;
      if (options.includeNames) {
        for (const key of area.lists) out.lists[key] = result?.lists?.[key] ?? null;
      }
    }));
  } finally {
    clearTimeout(timer);
  }
  return out;
}
