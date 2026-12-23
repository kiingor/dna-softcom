import { amount, type Area, type AreaResult, iso, monthOf, months, monthStart, rate, type Row, shift } from "./types.ts";

// Estas tabelas dependem de lançamento no cadastro do colaborador ou da importação
// da Agenda. Sem nenhum registro o número é desconhecido, não zero.

export const absences: Area = {
  name: "absences",
  metrics: [
    "absencesMonth",
    "absenceDaysMonth",
    "leavesToday",
    "leavesReturning30",
    "internshipsActive",
    "internshipsEnding60",
    "healthPlanPeople",
    "healthPlanCoverage",
  ],
  tables: [
    "absencesByMonth",
  ],
  lists: [],
  async load(ctx) {
    const { day, today } = ctx;
    const leaves = { table: "collaborator_leaves", columns: "collaborator_id,start_date,end_date,trip_id" } as const;
    const [active, absent, away, internships, plans] = await Promise.all([
      ctx.people(),
      ctx.attempt("ausencias", () =>
        ctx.read({
          table: "collaborator_absences",
          columns: "occurred_on,days",
          filters: [
            { op: "gte", column: "occurred_on", value: iso(monthStart(today, -11)) },
            { op: "lte", column: "occurred_on", value: day },
          ],
        })),
      ctx.attempt("afastamentos", async () => {
        const [dated, endless, total] = await Promise.all([
          ctx.read({ ...leaves, filters: [{ op: "gte", column: "end_date", value: day }] }),
          ctx.read({ ...leaves, filters: [{ op: "null", column: "end_date" }] }),
          ctx.count({ table: "collaborator_leaves", columns: "id" }),
        ]);
        // Com viagem vinculada não é afastamento.
        return total ? [...dated, ...endless].filter((leave) => leave.start_date && !leave.trip_id) : null;
      }),
      ctx.attempt("estagios", () =>
        ctx.read({ table: "collaborator_internships", columns: "collaborator_id,start_date,end_date" })),
      ctx.attempt("planos", () =>
        ctx.read({
          table: "collaborator_health_plans",
          columns: "collaborator_id",
          filters: [{ op: "eq", column: "is_disabled", value: "false" }],
        })),
    ]);
    const rowsOf = (rows: readonly Row[], id: string) => rows.filter((row) => row.collaborator_id === id);

    const metrics: Record<string, number | null> = {};
    const tables: AreaResult["tables"] = {};

    if (absent?.length) {
      const byMonth = months(today, -11, 0).map((month) => {
        const rows = absent.filter((row) => monthOf(String(row.occurred_on)) === month);
        return {
          month,
          count: rows.length,
          days: Math.round(rows.reduce((sum, row) => sum + (amount(row.days) ?? 0), 0)),
        };
      });
      const current = byMonth[byMonth.length - 1];
      metrics.absencesMonth = current.count;
      metrics.absenceDaysMonth = current.days;
      tables.absencesByMonth = byMonth;
    }

    if (away) {
      const awayOn = (rows: readonly Row[], date: string) =>
        rows.some((leave) =>
          String(leave.start_date) <= date && (!leave.end_date || String(leave.end_date) >= date)
        );
      const mine = active.map(({ id }) => rowsOf(away, id)).filter((rows) => awayOn(rows, day));
      metrics.leavesToday = mine.length;
      // Fim em até 30 dias = algum dia livre até o 31º. Prorrogação já lançada não é retorno.
      const next = Array.from({ length: 31 }, (_, i) => shift(today, i + 1));
      metrics.leavesReturning30 = mine.filter((rows) => next.some((date) => !awayOn(rows, date))).length;
    }

    if (internships?.length) {
      // Quem foi efetivado continua com o contrato antigo: vale o regime atual.
      const contracts = active
        .filter(({ regime }) => regime === "estagiario")
        .map(({ id }) => rowsOf(internships, id).filter((row) => row.start_date && row.end_date));
      metrics.internshipsActive = contracts.filter((rows) =>
        rows.some((row) => String(row.start_date) <= day && String(row.end_date) >= day)
      ).length;
      const in60 = shift(today, 60);
      metrics.internshipsEnding60 = contracts.filter((rows) =>
        rows.some((row) => String(row.end_date) >= day) && rows.every((row) => String(row.end_date) <= in60)
      ).length;
    }

    if (plans?.length) {
      const covered = active.filter(({ id }) => rowsOf(plans, id).length).length;
      metrics.healthPlanPeople = covered;
      metrics.healthPlanCoverage = rate(covered, active.length);
    }

    return { metrics, tables };
  },
};
