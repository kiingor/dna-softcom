import { CONFIRMED_VACATION_STATUSES } from "../metrics.ts";
import { loadHolidays } from "./holidays.ts";
import { addYears, type Area, type AreaResult, iso, shift, startOf } from "./types.ts";
import { PERIODS_READ, takenVacations } from "./vacations.ts";

const WAITING_CANDIDATE = ["docs_pending", "tests_pending", "docs_needs_adjustment"];
const PAYROLL_DAY = 25; // fechamento sugerido na tela inicial do DNA
const PAYROLL_ALERT_DAY = 20; // antes disso a folha vazia não é alerta

export const general: Area = {
  name: "general",
  metrics: [],
  tables: [
    "attention",
    "agenda",
  ],
  lists: [],
  async load(ctx): Promise<AreaResult> {
    const { day: today } = ctx;
    const in7 = shift(ctx.today, 7);
    const in30 = shift(ctx.today, 30);
    // Exames, férias e admissões repetem palavra por palavra a leitura da área
    // deles: assim as duas áreas usam a mesma resposta do banco.
    const [people, exams, vacations, periods, admissions, unstarted, holidays] = await Promise.all([
      ctx.attempt("pessoas", () => ctx.people()),
      ctx.attempt("exames", () =>
        ctx.read({
          table: "occupational_exams",
          columns:
            "collaborator_id,exam_type,status,due_date,scheduled_date,auto_generated,external_id,collaborators!inner(status)",
          filters: [
            { op: "eq", column: "collaborators.status", value: "ativo" },
            { op: "in", column: "status", value: ["pendente", "agendado", "vencido"] },
          ],
        })),
      ctx.attempt("ferias", () =>
        ctx.read({
          table: "vacation_requests",
          columns:
            "collaborator_id,start_date,end_date,status,created_at,payment_date,paid_by,posted_to_payroll",
          filters: [{ op: "in", column: "status", value: CONFIRMED_VACATION_STATUSES }],
        })),
      ctx.attempt("gozos", () => ctx.read(PERIODS_READ)),
      ctx.attempt("admissoes", () =>
        ctx.read({
          table: "admission_journeys",
          columns: "id,status,regime,position_id,created_at,status_entered_at,token_expires_at",
        })),
      // Empresas com ativos e nenhum lançamento no mês, como a tela mostra em cada uma.
      ctx.attempt("folha", async () => {
        if (ctx.today.d < PAYROLL_ALERT_DAY) return 0;
        const companies = new Set((await ctx.people()).flatMap((person) => person.companyId ?? []));
        const entries = await Promise.all([...companies].map((id) =>
          ctx.count({
            table: "payroll_entries",
            columns: "id",
            scope: { column: "company_id", values: [id] },
            filters: [
              { op: "eq", column: "month", value: String(ctx.today.m) },
              { op: "eq", column: "year", value: String(ctx.today.y) },
              { op: "null", column: "archived_period_id" },
            ],
          })
        ));
        return entries.filter((count) => count === 0).length;
      }),
      ctx.attempt("feriados", () => loadHolidays(ctx)),
    ]);
    // Faltando uma leitura comum, a tabela sairia incompleta sem ninguém notar.
    if (!people || !vacations || !periods) return { metrics: {}, tables: {} };

    const active = new Set(people.map((person) => person.id));
    const examDays = (exams ?? [])
      .filter((exam) => active.has(String(exam.collaborator_id)))
      .map((exam) => String(exam.due_date));
    // Um início por pessoa e dia, mesmo com pedido repetido ou também lançado no período.
    const vacationStarts = [
      ...new Set(
        [...vacations, ...takenVacations(periods)]
          .filter((row) => active.has(String(row.collaborator_id)))
          .map((row) => `${row.start_date} ${row.collaborator_id}`),
      ),
    ].map((start) => start.split(" ")).filter(([day]) => day >= today && day <= in30);
    const leavingSoon = new Set(vacationStarts.filter(([day]) => day <= in7).map(([, id]) => id));
    const birthdays = people
      .flatMap(({ birth }) =>
        birth && birth.y <= ctx.today.y
          ? [0, 1].map((n) => iso(addYears(birth, ctx.today.y - birth.y + n)))
          : []
      )
      .filter((day) => day >= today && day <= in30);
    const stuckSince = Date.parse(startOf(shift(ctx.today, -5)));
    const stuck = (admissions ?? []).filter((row) =>
      WAITING_CANDIDATE.includes(String(row.status)) && Date.parse(String(row.created_at)) <= stuckSince
    );
    const between = (days: string[], from: string, to: string) =>
      days.filter((day) => day >= from && day <= to).length;

    const alerts: Array<[string, string, number]> = [
      ["Exames vencidos", "Crítica", examDays.filter((day) => day < today).length],
      ["Exames que vencem em até 7 dias", "Crítica", between(examDays, today, in7)],
      ["Exames que vencem em 8 a 30 dias", "Atenção", between(examDays, shift(ctx.today, 8), in30)],
      ["Admissões paradas há 5 dias", "Atenção", stuck.length],
      ["Folha do mês não iniciada", "Atenção", unstarted ?? 0],
      ["Entram de férias em até 7 dias", "Informativa", leavingSoon.size],
      ["Aniversariantes de hoje", "Informativa", between(birthdays, today, today)],
    ];

    // Exame não entra na agenda: por dia, a data limite aponta o recém-admitido.
    const events = [
      ...vacationStarts.map(([day]) => `${day} Início de férias`),
      ...birthdays.map((day) => `${day} Aniversários`),
      ...(holidays?.days ?? []).filter((day) => day <= in30).map((day) => `${day} Feriado`),
      ...(people.length && ctx.today.d <= PAYROLL_DAY
        ? [`${iso({ ...ctx.today, d: PAYROLL_DAY })} Fechamento da folha`]
        : []),
    ];
    const agenda = new Map<string, number>();
    for (const event of events) agenda.set(event, (agenda.get(event) ?? 0) + 1);

    return {
      metrics: {},
      tables: {
        attention: !exams || !admissions || unstarted === null ? null : alerts
          .filter(([, , count]) => count > 0)
          .map(([name, level, count]) => ({ name, level, count })),
        agenda: holidays && [...agenda]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([event, count]) => ({ day: event.slice(0, 10), kind: event.slice(11), count })),
      },
    };
  },
};
