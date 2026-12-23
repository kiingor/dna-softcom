import { CONFIRMED_VACATION_STATUSES, LIST_LIMIT, vacationFromPeriod } from "../metrics.ts";
import {
  amount,
  type Area,
  type AreaResult,
  byName,
  groupBy,
  monthOf,
  months,
  parseDay,
  type Row,
  shift,
  text,
} from "./types.ts";

const REQUEST_STATUS: Record<string, string> = {
  pending: "Pendente",
  approved: "Aprovada",
  in_progress: "Em Gozo",
  completed: "Concluída",
  rejected: "Rejeitada",
  cancelled: "Cancelada",
};
const PERIOD_STATUS: Record<string, string> = {
  pending: "Adquirindo",
  available: "Disponível",
  partially_used: "Disponível",
  used: "Utilizado",
  paid: "Utilizado",
};

/** Leitura única dos períodos: a área geral usa a mesma resposta do banco. */
export const PERIODS_READ = {
  table: "vacation_periods",
  columns:
    "collaborator_id,end_date,data_limite,status,gozo_start_date,gozo_end_date,collaborators!inner(status)",
  filters: [{ op: "eq", column: "collaborators.status", value: "ativo" }],
} as const;

/** Férias que o RH lançou direto no período, sem abrir pedido. */
export const takenVacations = (periods: readonly Row[]): Row[] =>
  periods.flatMap((period): Row[] => {
    const row = vacationFromPeriod(period);
    return row ? [{ ...row }] : [];
  });

const start = (request: Row) => String(request.start_date);
const end = (request: Row) => String(request.end_date);
const peopleOf = (rows: readonly Row[]) => new Set(rows.map((row) => String(row.collaborator_id)));

/** Limite para tirar as férias. Data limite inválida não ganha substituta. */
function deadline(period: Row): string | null {
  const limit = text(period.data_limite);
  if (limit) return parseDay(limit) && limit;
  const last = parseDay(period.end_date);
  return last && shift(last, 365);
}

/**
 * Coluna Situação da tela Férias (FeriasPage.tsx). `periods` vem do mais novo
 * para o mais antigo. No próprio dia do limite a tela já mostra vencido.
 */
function situationOf(request: Row | undefined, periods: readonly Row[], day: string, in60: string): string {
  if (request) return request.status === "in_progress" ? "Em Gozo" : "Férias Agendadas";
  const released = periods.find(({ status }) => status === "available" || status === "partially_used");
  const current = released ?? periods.find(({ status }) => status === "pending") ?? periods[0];
  const limit = released && deadline(released);
  if ((limit && limit <= day) || current?.status === "expired") return "Vencido";
  if (limit && limit <= in60) return "Vencendo";
  return PERIOD_STATUS[String(current?.status)] ?? "Sem período";
}

export const vacations: Area = {
  name: "vacations",
  metrics: [
    "vacationRequestsPending",
    "vacationReturning7",
    "vacationOverdue",
    "vacationDueSoon",
    "vacationToClose",
    "vacationAwaitingPayroll",
    "vacationPaymentsDue15",
    "vacationSoldDaysYear",
  ],
  tables: [
    "vacationByMonth",
    "vacationByTeam",
    "vacationRequests",
    "vacationSituation",
  ],
  lists: [
    "vacationUpcoming",
  ],
  async load(ctx) {
    const { day, today } = ctx;
    const [active, pending, confirmed, year, periods, teams] = await Promise.all([
      ctx.people(),
      ctx.attempt("pendentes", () =>
        ctx.count({
          table: "vacation_requests",
          columns: "id",
          filters: [{ op: "eq", column: "status", value: "pending" }],
        })),
      ctx.attempt("confirmadas", () =>
        ctx.read({
          table: "vacation_requests",
          columns:
            "collaborator_id,start_date,end_date,status,created_at,payment_date,paid_by,posted_to_payroll",
          filters: [{ op: "in", column: "status", value: CONFIRMED_VACATION_STATUSES }],
        })),
      ctx.attempt("ano", () =>
        ctx.read({
          table: "vacation_requests",
          columns: "status,sell_days",
          filters: [
            { op: "gte", column: "start_date", value: `${today.y}-01-01` },
            { op: "lte", column: "start_date", value: `${today.y}-12-31` },
          ],
        })),
      ctx.attempt("periodos", () =>
        ctx.read(PERIODS_READ)),
      ctx.attempt("setores", ctx.teams),
    ]);
    const activeIds = new Set(active.map((person) => person.id));

    const metrics: Record<string, number | null> = { vacationRequestsPending: pending };
    const tables: AreaResult["tables"] = {};
    const lists: typeof tables = {};

    if (confirmed) {
      const valid = confirmed.filter((request) =>
        parseDay(request.start_date) && parseDay(request.end_date) && start(request) <= end(request)
      );
      const mine = valid.filter((request) => activeIds.has(String(request.collaborator_id)));
      metrics.vacationToClose = valid.filter((request) => end(request) < day).length;
      metrics.vacationAwaitingPayroll = mine.filter((request) =>
        request.status === "approved" && request.posted_to_payroll === false
      ).length;
      // paid_by só é gravado quando o RH registra o pagamento feito.
      metrics.vacationPaymentsDue15 = mine.filter((request) =>
        request.payment_date && !request.paid_by &&
        String(request.payment_date) >= day && String(request.payment_date) <= shift(today, 15)
      ).length;
    }

    if (confirmed && periods) {
      const booked = [
        ...confirmed.filter((request) =>
          parseDay(request.start_date) && parseDay(request.end_date) && start(request) <= end(request)
        ),
        ...takenVacations(periods),
      ].filter((row) => activeIds.has(String(row.collaborator_id)));
      const current = booked.filter((row) => start(row) <= day && end(row) >= day);
      const upcoming = booked.filter((row) => start(row) > day && start(row) <= shift(today, 30));
      // O retorno é o primeiro dia sem férias: férias emendadas são uma ausência só.
      const week = Array.from({ length: 7 }, (_, i) => shift(today, i + 1));

      metrics.vacationReturning7 = [...peopleOf(current)].filter((id) => {
        const own = booked.filter((row) => row.collaborator_id === id);
        return week.some((date) => !own.some((row) => start(row) <= date && end(row) >= date));
      }).length;

      tables.vacationByMonth = months(today, 0, 11).map((month) => {
        const rows = booked.filter((request) => monthOf(start(request)) <= month && monthOf(end(request)) >= month);
        return {
          month,
          people: peopleOf(rows).size,
          starts: peopleOf(rows.filter((request) => monthOf(start(request)) === month)).size,
        };
      });
      if (teams) {
        const away = peopleOf(current);
        const leaving = peopleOf(upcoming);
        tables.vacationByTeam = groupBy(
          active,
          ({ teamId }) => teams.get(teamId ?? "") ?? "Sem setor definido",
          ({ id }) => ({ onVacation: Number(away.has(id)), upcoming: Number(leaving.has(id)), active: 1 }),
          "onVacation",
          "Sem setor definido",
        ).filter((row) => Number(row.onVacation) + Number(row.upcoming) > 0);
      }
      if (ctx.includeNames) {
        const next = new Map<string, Row>();
        for (const request of upcoming) {
          const id = String(request.collaborator_id);
          const first = next.get(id);
          if (!first || start(request) < start(first)) next.set(id, request);
        }
        lists.vacationUpcoming = active
          .flatMap(({ id, name }) => {
            const request = next.get(id);
            return name && request ? [{ name, start: start(request), end: end(request) }] : [];
          })
          .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : byName(a.name, b.name)))
          .slice(0, LIST_LIMIT);
      }
    }

    if (year) {
      metrics.vacationSoldDaysYear = year
        .filter(({ status }) => ["approved", "in_progress", "completed"].includes(String(status)))
        .reduce((sum, request) => sum + (amount(request.sell_days) ?? 0), 0);
      tables.vacationRequests = groupBy(
        year,
        ({ status }) => REQUEST_STATUS[String(status)] ?? "Outra situação",
        () => ({ count: 1 }),
        "count",
      );
    }

    if (confirmed && periods) {
      // Há data importada com ano de cinco dígitos: o zero à esquerda mantém a ordem do banco.
      const order = (period: Row) => end(period).padStart(12, "0");
      const newest = [...periods].sort((a, b) => (order(a) < order(b) ? 1 : order(a) > order(b) ? -1 : 0));
      const requests = [...confirmed].sort((a, b) =>
        Date.parse(String(b.created_at)) - Date.parse(String(a.created_at))
      );
      const situations = groupBy(
        active,
        ({ id }) =>
          situationOf(
            requests.find((request) => request.collaborator_id === id),
            newest.filter((period) => period.collaborator_id === id),
            day,
            shift(today, 60),
          ),
        () => ({ people: 1 }),
        "people",
      );
      const count = (name: string) => Number(situations.find((row) => row.name === name)?.people ?? 0);
      metrics.vacationOverdue = count("Vencido");
      metrics.vacationDueSoon = count("Vencendo");
      tables.vacationSituation = situations;
    }

    return { metrics, tables, lists };
  },
};
