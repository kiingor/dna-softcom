// Cálculo puro dos indicadores do contrato v1 do Softcom Insights.
//
// Sem I/O e sem dependência de Deno: roda igual no edge-runtime, no Deno CLI e
// no vitest. Recebe só o que a consulta já trouxe filtrado por company_id e
// status 'ativo'; não sabe nada de HTTP, cache ou credencial.
//
// Regras (ver docs/ops/insights-dna.md):
// - "Dia" é a data civil em America/Sao_Paulo.
// - Férias confirmadas = vacation_requests em 'approved' ou 'in_progress', mais o
//   gozo que o RH lança em vacation_periods.
// - Aniversário em 29/02 cai em 28/02 nos anos não bissextos.
// - Tempo de casa conta só a partir de 1 ano completo no aniversário.
// - Listas só com o primeiro nome; totais nunca são truncados.

export const LIST_LIMIT = 500;
export const UPCOMING_WINDOW_DAYS = 30;
export const CONFIRMED_VACATION_STATUSES = ["approved", "in_progress"] as const;
/** Gozo mais longo é erro de digitação: há registros com anos de duração. */
export const GOZO_MAX_DAYS = 45;
export const SAO_PAULO_TIME_ZONE = "America/Sao_Paulo";

const FIRST_NAME_MAX_CHARS = 40;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface CivilDate {
  y: number;
  m: number;
  d: number;
}

export interface ActiveCollaboratorRow {
  id: string;
  name?: string | null;
  birth_date: string | null;
  admission_date: string | null;
}

export interface VacationRow {
  collaborator_id: string;
  start_date: string;
  end_date: string;
}

export interface InsightsMetrics {
  active: number;
  onVacation: number | null;
  upcomingVacation: number | null;
  birthdaysToday: number;
  birthdaysMonth: number;
  anniversariesToday: number;
  anniversariesMonth: number;
  averageTenureMonths: number | null;
  hiredMonth: number;
}

export interface InsightsLists {
  vacations: Array<{ name: string }>;
  birthdays: Array<{ name: string; day: number }>;
  anniversaries: Array<{ name: string; day: number; years: number }>;
}

export interface SnapshotInput {
  /** Dia de referência, YYYY-MM-DD em America/Sao_Paulo. */
  day: string;
  /** Colaboradores do escopo já filtrados por status 'ativo'. */
  collaborators: readonly ActiveCollaboratorRow[];
  /** Férias confirmadas do escopo; null quando a fonte falhou. */
  vacations: readonly VacationRow[] | null;
  includeLists: boolean;
}

export interface SnapshotResult {
  metrics: InsightsMetrics;
  lists: InsightsLists | null;
}

export function isLeapYear(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

export function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** Aceita só YYYY-MM-DD com dia válido no mês; qualquer outra coisa vira null. */
export function parseIsoDate(value: unknown): CivilDate | null {
  if (typeof value !== "string") return null;
  const match = ISO_DATE.exec(value);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (y < 1900 || m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m)) return null;
  return { y, m, d };
}

export function formatIsoDate(date: CivilDate): string {
  const mm = String(date.m).padStart(2, "0");
  const dd = String(date.d).padStart(2, "0");
  return `${String(date.y).padStart(4, "0")}-${mm}-${dd}`;
}

export function addDays(date: CivilDate, days: number): CivilDate {
  const shifted = new Date(Date.UTC(date.y, date.m - 1, date.d + days));
  return { y: shifted.getUTCFullYear(), m: shifted.getUTCMonth() + 1, d: shifted.getUTCDate() };
}

/**
 * Data civil de America/Sao_Paulo. Usa o banco de fusos do Intl; se o runtime
 * não tiver ICU com fusos, cai no deslocamento fixo de -03:00 (sem horário de
 * verão desde 2019).
 */
export function saoPauloDay(now: Date): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: SAO_PAULO_TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(now);
    const pick = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
    const candidate = `${pick("year")}-${pick("month")}-${pick("day")}`;
    if (parseIsoDate(candidate)) return candidate;
  } catch {
    // runtime sem dados de fuso: segue para o deslocamento fixo
  }
  return new Date(now.getTime() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** Dia do mês em que a data comemorativa cai no ano informado (29/02 → 28/02). */
export function observedDay(date: CivilDate, year: number): number {
  if (date.m === 2 && date.d === 29 && !isLeapYear(year)) return 28;
  return date.d;
}

/** Meses completos entre a admissão e o dia de referência (0 se ainda não completou 1). */
export function fullMonthsBetween(from: CivilDate, to: CivilDate): number {
  let months = (to.y - from.y) * 12 + (to.m - from.m);
  const anchorDay = Math.min(from.d, daysInMonth(to.y, to.m));
  if (to.d < anchorDay) months -= 1;
  return Math.max(0, months);
}

/**
 * Primeiro nome para exibição: primeiro termo do nome, sem sobrenome, sem
 * caracteres de controle e com no máximo 40 caracteres. Sem letra = null.
 */
export function firstName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.normalize("NFC").replace(/\p{C}/gu, " ").trim();
  const token = cleaned.split(/\s+/u)[0] ?? "";
  // Descarta campos preenchidos com e-mail, matrícula, telefone ou marcação.
  if (!/^\p{L}[\p{L}\p{M}'’-]*$/u.test(token)) return null;
  return Array.from(token).slice(0, FIRST_NAME_MAX_CHARS).join("");
}

const collator = (() => {
  try {
    return new Intl.Collator("pt-BR", { sensitivity: "base" });
  } catch {
    return null;
  }
})();

function compareNames(a: string, b: string): number {
  if (collator) {
    const primary = collator.compare(a, b);
    if (primary !== 0) return primary;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareIso(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Férias do gozo lançado no período, ou null quando as datas não servem. */
export function vacationFromPeriod(period: Record<string, unknown>): VacationRow | null {
  const { collaborator_id } = period;
  const start = parseIsoDate(period.gozo_start_date);
  const end = parseIsoDate(period.gozo_end_date);
  if (typeof collaborator_id !== "string" || !start || !end) return null;
  const start_date = formatIsoDate(start);
  const end_date = formatIsoDate(end);
  if (end_date < start_date || end_date > formatIsoDate(addDays(start, GOZO_MAX_DAYS - 1))) return null;
  return { collaborator_id, start_date, end_date };
}

export function computeSnapshot(input: SnapshotInput): SnapshotResult {
  const today = parseIsoDate(input.day);
  if (!today) throw new Error("invalid_day");
  const todayIso = formatIsoDate(today);
  const windowEndIso = formatIsoDate(addDays(today, UPCOMING_WINDOW_DAYS));

  const activeIds = new Set<string>();
  const namesById = new Map<string, string | null>();

  let birthdaysToday = 0;
  let birthdaysMonth = 0;
  let anniversariesToday = 0;
  let anniversariesMonth = 0;
  let hiredMonth = 0;
  let tenureSum = 0;
  let tenureCount = 0;

  const birthdays: InsightsLists["birthdays"] = [];
  const anniversaries: InsightsLists["anniversaries"] = [];

  for (const row of input.collaborators) {
    if (!row || typeof row.id !== "string" || activeIds.has(row.id)) continue;
    activeIds.add(row.id);
    const name = input.includeLists ? firstName(row.name) : null;
    if (input.includeLists) namesById.set(row.id, name);

    const birth = parseIsoDate(row.birth_date);
    if (birth && birth.y <= today.y && birth.m === today.m) {
      const day = observedDay(birth, today.y);
      birthdaysMonth += 1;
      if (day === today.d) birthdaysToday += 1;
      if (name) birthdays.push({ name, day });
    }

    const admission = parseIsoDate(row.admission_date);
    if (!admission) continue;
    const admissionIso = formatIsoDate(admission);
    if (compareIso(admissionIso, todayIso) > 0) continue; // admissão futura

    tenureSum += fullMonthsBetween(admission, today);
    tenureCount += 1;

    if (admission.y === today.y && admission.m === today.m) hiredMonth += 1;

    const years = today.y - admission.y;
    if (years >= 1 && admission.m === today.m) {
      const day = observedDay(admission, today.y);
      anniversariesMonth += 1;
      if (day === today.d) anniversariesToday += 1;
      if (name) anniversaries.push({ name, day, years });
    }
  }

  let onVacation: number | null = null;
  let upcomingVacation: number | null = null;
  const vacationNames: InsightsLists["vacations"] = [];

  if (input.vacations) {
    const current = new Set<string>();
    const upcoming = new Set<string>();
    for (const row of input.vacations) {
      if (!row || !activeIds.has(row.collaborator_id)) continue;
      const start = parseIsoDate(row.start_date);
      const end = parseIsoDate(row.end_date);
      if (!start || !end) continue;
      const startIso = formatIsoDate(start);
      const endIso = formatIsoDate(end);
      if (compareIso(endIso, startIso) < 0) continue;
      if (compareIso(startIso, todayIso) <= 0 && compareIso(endIso, todayIso) >= 0) {
        current.add(row.collaborator_id);
      }
      if (compareIso(startIso, todayIso) > 0 && compareIso(startIso, windowEndIso) <= 0) {
        upcoming.add(row.collaborator_id);
      }
    }
    onVacation = current.size;
    upcomingVacation = upcoming.size;
    if (input.includeLists) {
      for (const id of current) {
        const name = namesById.get(id);
        if (name) vacationNames.push({ name });
      }
    }
  }

  const metrics: InsightsMetrics = {
    active: activeIds.size,
    onVacation,
    upcomingVacation,
    birthdaysToday,
    birthdaysMonth,
    anniversariesToday,
    anniversariesMonth,
    averageTenureMonths: tenureCount > 0 ? Math.round((tenureSum / tenureCount) * 10) / 10 : null,
    hiredMonth,
  };

  if (!input.includeLists) return { metrics, lists: null };

  vacationNames.sort((a, b) => compareNames(a.name, b.name));
  birthdays.sort((a, b) => a.day - b.day || compareNames(a.name, b.name));
  anniversaries.sort((a, b) => a.day - b.day || compareNames(a.name, b.name) || a.years - b.years);

  return {
    metrics,
    lists: {
      vacations: vacationNames.slice(0, LIST_LIMIT),
      birthdays: birthdays.slice(0, LIST_LIMIT),
      anniversaries: anniversaries.slice(0, LIST_LIMIT),
    },
  };
}
