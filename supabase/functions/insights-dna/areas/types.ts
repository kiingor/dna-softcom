// Peças comuns das áreas do insights-dna (exames, férias, folha, vagas etc.).
//
// Cada área lê o que precisa por `ctx.read`, que já aplica o escopo de empresas,
// e devolve só números, quebras sem nome e, com a trava de listas, primeiros
// nomes. Uma área que falha vira null e não derruba as outras.

import {
  addDays,
  type CivilDate,
  daysInMonth,
  firstName,
  formatIsoDate,
  parseIsoDate,
  saoPauloDay,
} from "../metrics.ts";
import type { Filter, Table } from "../source.ts";

export type Row = Record<string, unknown>;
export type OutRow = Record<string, string | number | null>;

export interface ReadSpec {
  table: Table;
  /** Colunas explícitas, nunca "*". */
  columns: string;
  filters?: readonly Filter[];
  /**
   * Recorte obrigatório. Sem o campo, `company_id in (<escopo>)`. Tabela sem
   * company_id usa a relação ("collaborators.company_id", com !inner nas
   * colunas) ou ids que já vieram de uma leitura com escopo ("period_id").
   */
  scope?: { column: string; values?: readonly string[] };
  orderBy?: string;
  descending?: boolean;
  maxRows?: number;
}

/** Colaborador ativo, só com o que as áreas usam. */
export interface Person {
  id: string;
  companyId: string | null;
  teamId: string | null;
  storeId: string | null;
  positionId: string | null;
  positionText: string | null;
  regime: string | null;
  gender: string | null;
  birth: CivilDate | null;
  admission: CivilDate | null;
  temporary: boolean;
  apprentice: boolean;
  disability: boolean;
  homeOffice: boolean;
  leader: boolean;
  portal: boolean;
  pixKeyType: string | null;
  /** Primeiro nome; null sem a trava de listas. */
  name: string | null;
}

export interface AreaContext {
  /** Dia civil em America/Sao_Paulo. */
  day: string;
  today: CivilDate;
  now: Date;
  companyIds: readonly string[];
  /** Verdadeiro só com as duas travas de listas. Sem ele, não peça `name`. */
  includeNames: boolean;
  read(spec: ReadSpec): Promise<Row[]>;
  count(spec: ReadSpec): Promise<number>;
  /** Parte opcional de uma área: a falha vira null e fica no log. */
  attempt<T>(part: string, run: () => Promise<T>): Promise<T | null>;
  people(): Promise<Person[]>;
  /** id → nome já tratado para exibição. */
  teams(): Promise<Map<string, string>>;
  stores(): Promise<Map<string, string>>;
  positions(): Promise<Map<string, { name: string; teamId: string | null }>>;
}

export interface AreaResult {
  metrics: Record<string, number | null>;
  tables: Record<string, OutRow[] | null>;
  lists?: Record<string, OutRow[] | null>;
}

export interface Area {
  name: string;
  metrics: readonly string[];
  tables: readonly string[];
  /** Só com primeiro nome; calculada apenas quando `ctx.includeNames`. */
  lists: readonly string[];
  load(ctx: AreaContext): Promise<AreaResult>;
}

// ── Leitura de campos ────────────────────────────────────────────────────────

export const text = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;
/** numeric do Postgres pode chegar como texto. */
export function amount(value: unknown): number | null {
  const parsed = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : null;
}

/**
 * Texto cadastrado pelo RH (setor, cargo, vaga) pronto para a tela: sem
 * controle, com até 60 caracteres. E-mail, link, número longo ou valor em
 * dinheiro cai no `fallback`: o campo foi preenchido com outra coisa, e nenhum
 * valor em R$ sai do DNA.
 */
export function label(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const clean = raw.normalize("NFC").replace(/\p{C}/gu, " ").replace(/\s+/gu, " ").trim();
  if (!/\p{L}/u.test(clean) || /[@<>]|https?:|www\./i.test(clean)) return fallback;
  if (clean.replace(/\D/g, "").length >= 7) return fallback;
  if (/\$|\breais\b|\d,\d{2}(?!\d)/i.test(clean)) return fallback;
  const chars = Array.from(clean);
  return chars.length > 60 ? chars.slice(0, 59).join("").trimEnd() + "…" : clean;
}
export { firstName };

// ── Datas ────────────────────────────────────────────────────────────────────

export const iso = formatIsoDate;
export const parseDay = parseIsoDate;
/** Dia `n` dias depois (ou antes) de `date`, em YYYY-MM-DD. */
export const shift = (date: CivilDate, n: number): string => formatIsoDate(addDays(date, n));
/** Começo do dia em São Paulo, para filtrar colunas com hora. */
export const startOf = (day: string): string => `${day}T00:00:00-03:00`;
/** Dia civil em São Paulo de uma coluna com hora. */
export function dayOfInstant(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? saoPauloDay(new Date(time)) : null;
}
/** Dias inteiros de 24 h entre um instante e agora; null sem data. */
export function elapsedDays(value: unknown, now: Date): number | null {
  if (typeof value !== "string") return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? Math.max(0, Math.floor((now.getTime() - time) / 86_400_000)) : null;
}
/** Dias corridos entre duas datas civis (b - a). */
export function daysBetween(a: CivilDate, b: CivilDate): number {
  return Math.round((Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / 86_400_000);
}
export const monthOf = (day: string): string => day.slice(0, 7);
export const firstOfMonth = (date: CivilDate): string => formatIsoDate({ ...date, d: 1 });
export const lastOfMonth = (date: CivilDate): string =>
  formatIsoDate({ ...date, d: daysInMonth(date.y, date.m) });
/** Primeiro dia do mês `n` meses depois (ou antes) do mês de `date`. */
export function monthStart(date: CivilDate, n: number): CivilDate {
  const total = date.y * 12 + (date.m - 1) + n;
  return { y: Math.floor(total / 12), m: (total % 12) + 1, d: 1 };
}
/** Meses AAAA-MM de `from` a `to`, contados a partir do mês de `date`. */
export const months = (date: CivilDate, from: number, to: number): string[] =>
  Array.from({ length: to - from + 1 }, (_, i) => monthOf(iso(monthStart(date, from + i))));
/** Mesmo dia `n` anos depois; 29/02 vira 28/02 em ano comum. */
export const addYears = (date: CivilDate, n: number): CivilDate => ({
  y: date.y + n,
  m: date.m,
  d: Math.min(date.d, daysInMonth(date.y + n, date.m)),
});
/** Idade ou tempo em anos completos. */
export function fullYears(from: CivilDate, to: CivilDate): number {
  const before = to.m < from.m || (to.m === from.m && to.d < from.d);
  return to.y - from.y - (before ? 1 : 0);
}

// ── Contas ───────────────────────────────────────────────────────────────────

export const rate = (part: number, total: number): number | null =>
  total > 0 ? Math.round((1000 * part) / total) / 10 : null;
export const average = (values: readonly number[]): number | null =>
  values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : null;
const collator = new Intl.Collator("pt-BR", { sensitivity: "base" });
export const byName = (a: string, b: string): number => collator.compare(a, b);
const fold = (name: string): string =>
  name.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase("pt-BR");

/**
 * Agrupa somando os campos numéricos. Nomes iguais em CNPJs diferentes viram
 * uma linha só. Ordem decrescente por `sortBy`; `last` fica sempre no fim.
 */
export function groupBy<T>(
  rows: Iterable<T>,
  nameOf: (row: T) => string,
  valuesOf: (row: T) => Record<string, number>,
  sortBy: string,
  last?: string,
): Array<{ name: string } & Record<string, number | string>> {
  const groups = new Map<string, { name: string } & Record<string, number | string>>();
  for (const row of rows) {
    const name = nameOf(row);
    const key = fold(name);
    const values = valuesOf(row);
    const group = groups.get(key) ?? { name };
    for (const [field, value] of Object.entries(values)) {
      group[field] = Number(group[field] ?? 0) + value;
    }
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) =>
    Number(a.name === last) - Number(b.name === last) ||
    Number(b[sortBy]) - Number(a[sortBy]) ||
    byName(a.name, b.name)
  );
}

/** Menor grupo de pessoas que sai com contagem de exame. */
export const MIN_HEALTH_GROUP = 5;

/**
 * Junta os grupos que não podem aparecer sozinhos: os menores que `minimum`, em
 * que `size` diz quantas pessoas há, e os que `exposed` apontar. Se o grupo
 * juntado ainda não puder, leva mais uma linha, para a diferença com o total não
 * revelar quem é.
 */
export function mergeSmall(
  rows: ReadonlyArray<{ name: string } & Record<string, number | string>>,
  size: string,
  minimum: number,
  name: string,
  exposed: (row: Record<string, number | string>) => boolean = () => false,
): Array<{ name: string } & Record<string, number | string>> {
  const hidden = (row: Record<string, number | string>) => Number(row[size]) < minimum || exposed(row);
  const small = rows.filter(hidden);
  if (!small.length) return [...rows];
  const large = rows.filter((row) => !hidden(row));
  const joined = (list: typeof small) =>
    list.reduce<{ name: string } & Record<string, number | string>>((sum, row) => {
      for (const [field, value] of Object.entries(row)) {
        if (field !== "name") sum[field] = Number(sum[field] ?? 0) + Number(value);
      }
      return sum;
    }, { name });
  let merged = joined(small);
  while (hidden(merged) && large.length) {
    const next = large.reduce((least, row) => (Number(row[size]) < Number(least[size]) ? row : least));
    large.splice(large.indexOf(next), 1);
    small.push(next);
    merged = joined(small);
  }
  return [...large, merged];
}
