// Banco em memória para as áreas do insights-dna. Dados 100% sintéticos.
//
// Recusa o que o banco real recusaria (tabela ou coluna que não existe nos
// tipos gerados) e o que a função não pode fazer: ler sem o escopo de empresas.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect } from "vitest";
import { runAreas } from "../../../supabase/functions/insights-dna/areas/run.ts";
import type { Area, OutRow } from "../../../supabase/functions/insights-dna/areas/types.ts";
import type { Filter, PageFetcher, PageRequest } from "../../../supabase/functions/insights-dna/source.ts";
import contract from "../../fixtures/insights-dna-contract.json";

export const COMPANY = "11111111-2222-4333-8444-555555555555";
export const SECOND_COMPANY = "22222222-3333-4444-8555-666666666666";
export const OTHER_COMPANY = "99999999-8888-4777-8666-555555555555";
/** 2026-12-18 15:00 UTC = 12:00 em São Paulo (sexta-feira). */
export const NOW = new Date("2026-12-18T15:00:00.000Z");
export const DAY = "2026-12-18";

export type Row = Record<string, unknown>;
export type Db = Record<string, Row[]>;

const types = readFileSync(resolve(process.cwd(), "src/integrations/supabase/types.ts"), "utf8");
const schema = new Map<string, Set<string>>();
/** "tabela.coluna" → valores do enum. Outro valor no filtro é erro no Postgres. */
const enums = new Map<string, Set<string>>();
for (const [, table, body] of types.matchAll(/\n {6}(\w+): \{\n {8}Row: \{([\s\S]*?)\n {8}\}/g)) {
  schema.set(table, new Set([...body.matchAll(/^ {10}(\w+)\??:/gm)].map(([, column]) => column)));
  for (const [, column, name] of body.matchAll(/^ {10}(\w+)\??:[^\n]*(?:\n {12,}[^\n]*)*?\["Enums"\]\["(\w+)"\]/gm)) {
    const values = new RegExp(`\\n {6}${name}: ([^:]*?)(?=\\n {6}\\w+:|\\n {4}\\})`).exec(types)?.[1] ?? "";
    enums.set(`${table}.${column}`, new Set([...values.matchAll(/"([^"]+)"/g)].map(([, value]) => value)));
  }
}

function assertColumn(table: string, column: string) {
  const columns = schema.get(table);
  if (!columns) throw new Error(`tabela ausente nos tipos: ${table}`);
  if (!columns.has(column)) throw new Error(`coluna ausente nos tipos: ${table}.${column}`);
}

/** "id,name,collaborators!inner(company_id)" → colunas próprias e relações. */
function parseColumns(columns: string): { own: string[]; relations: Map<string, string[]> } {
  const relations = new Map<string, string[]>();
  const own = columns
    .replace(/(\w+)(?:!\w+)*\(([^()]*)\)/g, (_all, table: string, inner: string) => {
      relations.set(table, inner.split(",").map((c) => c.trim()));
      return "";
    })
    .split(",").map((c) => c.trim()).filter(Boolean);
  return { own, relations };
}

const valueAt = (row: Row, path: string): unknown =>
  path.split(".").reduce<unknown>((value, key) => (value as Row | null | undefined)?.[key], row);

/** Comparação como a do Postgres: instantes por tempo, o resto por texto. */
function compare(a: unknown, b: unknown): number {
  const left = String(a);
  const right = String(b);
  if (left.includes("T") || right.includes("T")) {
    const diff = Date.parse(left) - Date.parse(right);
    if (Number.isFinite(diff)) return diff;
  }
  if (typeof a === "number") return a - Number(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

function matches(row: Row, filter: Filter): boolean {
  const value = valueAt(row, filter.column);
  if (filter.op === "null") return value == null;
  if (value == null) return false; // no SQL, comparação com null nunca passa
  switch (filter.op) {
    case "eq":
      return String(value) === filter.value;
    case "in":
      return filter.value.includes(String(value));
    case "lte":
      return compare(value, filter.value) <= 0;
    case "gte":
      return compare(value, filter.value) >= 0;
    case "not_null":
      return true;
  }
}

export interface RunOptions {
  companyIds?: readonly string[];
  day?: string;
  now?: Date;
  includeNames?: boolean;
  /** Tabelas que respondem com erro. */
  fail?: readonly string[];
}

export async function run(areas: Area | readonly Area[], db: Db, options: RunOptions = {}) {
  const companyIds = options.companyIds ?? [COMPANY];
  const requests: PageRequest[] = [];
  const returnedIds = new Set<string>();
  const problems: string[] = [];
  const fetcher: PageFetcher = async (request) => {
    requests.push(request);
    try {
      const { own, relations } = parseColumns(request.columns);
      if (request.columns.includes("*")) throw new Error(`select * em ${request.table}`);
      for (const column of [...own, request.orderBy]) assertColumn(request.table, column);
      for (const [table, columns] of relations) columns.forEach((c) => assertColumn(table, c));
      for (const { column } of request.filters) {
        const [relation, field] = column.split(".");
        if (!field) assertColumn(request.table, column);
        else if (!relations.has(relation)) throw new Error(`filtro em relação fora do select: ${column}`);
        else if (!request.columns.includes(`${relation}!inner`)) throw new Error(`relação sem !inner: ${column}`);
        else assertColumn(relation, field);
      }
      for (const filter of request.filters) {
        const known = enums.get(filter.column.includes(".") ? filter.column : `${request.table}.${filter.column}`);
        if (!known || filter.op === "null" || filter.op === "not_null") continue;
        for (const value of [filter.value].flat()) {
          if (!known.has(value)) throw new Error(`valor fora do enum: ${request.table}.${filter.column} = ${value}`);
        }
      }
      const scoped = request.filters.some((f) =>
        f.op === "in" && f.value.length > 0 &&
        (/(^|\.)company_id$/.test(f.column)
          ? f.value.every((v) => companyIds.includes(v))
          : f.value.every((v) => returnedIds.has(v)))
      );
      if (!scoped) throw new Error(`leitura sem escopo de empresa: ${request.table}`);
    } catch (error) {
      problems.push((error as Error).message);
      throw error;
    }
    if (options.fail?.includes(request.table)) throw new Error("falha simulada");
    const rows = (db[request.table] ?? []).filter((row) => request.filters.every((f) => matches(row, f)));
    rows.sort((a, b) => {
      const left = valueAt(a, request.orderBy);
      const right = valueAt(b, request.orderBy);
      const order = left == null || right == null ? Number(left == null) - Number(right == null) : compare(left, right);
      return request.descending ? -order : order;
    });
    const { own, relations } = parseColumns(request.columns);
    const page = rows.slice(request.from, request.to + 1).map((row) => {
      if (typeof row.id === "string") returnedIds.add(row.id);
      const out: Row = {};
      for (const column of own) out[column] = row[column] ?? null;
      for (const [table, columns] of relations) {
        const inner = row[table] as Row | undefined;
        out[table] = inner ? Object.fromEntries(columns.map((c) => [c, inner[c] ?? null])) : null;
      }
      return out;
    });
    return { rows: page, count: rows.length };
  };
  const list = Array.isArray(areas) ? (areas as readonly Area[]) : [areas as Area];
  const logs: Array<{ area: string; part?: string; code: string }> = [];
  const out = await runAreas(list, {
    fetcher,
    companyIds,
    day: options.day ?? DAY,
    now: options.now ?? NOW,
    includeNames: options.includeNames ?? false,
    timeoutMs: 2000,
    log: (fields) => logs.push(fields),
  });
  expect(problems).toEqual([]);
  assertContract(out);
  return { ...out, logs, requests };
}

const TYPES: Record<string, (value: unknown) => boolean> = {
  texto: (v) => typeof v === "string" && v.length > 0 && v.length <= 80,
  number: (v) => Number.isInteger(v) && (v as number) >= 0,
  inteiro: (v) => Number.isInteger(v),
  mes: (v) => typeof v === "string" && /^\d{4}-\d{2}$/.test(v),
  dia: (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v),
};

function assertRows(kind: string, key: string, rows: OutRow[] | null, columns: Record<string, string>) {
  if (rows === null) return;
  // O Insights recusa a quebra ou a lista inteira acima de 200 linhas.
  expect(rows.length, `${kind}.${key}`).toBeLessThanOrEqual(200);
  for (const row of rows) {
    if (kind === "lists") {
      // Sem nome, o Insights recusa a lista inteira; exame e ausência nunca saem com nome.
      expect(row.name, `${kind}.${key}.name`).toEqual(expect.stringMatching(/\p{L}/u));
      expect(JSON.stringify(row), `${kind}.${key}`).not.toMatch(/exame|atestado|afasta/i);
    }
    expect(Object.keys(row).sort(), `${kind}.${key}`).toEqual(Object.keys(columns).sort());
    for (const [field, type] of Object.entries(columns)) {
      const value = row[field];
      expect(value === null || TYPES[type](value), `${kind}.${key}.${field} = ${JSON.stringify(value)}`).toBe(true);
    }
  }
}

/** Toda saída respeita chaves, colunas e tipos combinados com o Insights. */
export function assertContract(out: {
  metrics: Record<string, number | null>;
  tables: Record<string, OutRow[] | null>;
  lists: Record<string, OutRow[] | null>;
}) {
  const metrics = contract.metrics as Record<string, string>;
  for (const [key, value] of Object.entries(out.metrics)) {
    expect(metrics, `número fora do contrato: ${key}`).toHaveProperty(key);
    if (value === null) continue;
    const ok = metrics[key] === "%"
      ? value >= 0 && value <= 100 && Math.abs(value * 10 - Math.round(value * 10)) < 1e-6
      : Number.isInteger(value) && value >= 0;
    expect(ok, `${key} = ${value}`).toBe(true);
  }
  for (const kind of ["tables", "lists"] as const) {
    const shapes = contract[kind] as unknown as Record<string, Record<string, string>>;
    for (const [key, rows] of Object.entries(out[kind])) {
      expect(shapes, `${kind} fora do contrato: ${key}`).toHaveProperty(key);
      assertRows(kind, key, rows, shapes[key]);
    }
  }
}

let sequence = 0;
/** Colaborador ativo com o mínimo; passe só o que interessa ao teste. */
export const person = (id: string, extra: Row = {}): Row => ({
  id,
  company_id: COMPANY,
  status: "ativo",
  regime: "clt",
  name: `Pessoa${++sequence} Sobrenome Sigiloso`,
  cpf: "000.000.000-00",
  current_salary: 9999,
  ...extra,
});

export { enums as enumColumns };
