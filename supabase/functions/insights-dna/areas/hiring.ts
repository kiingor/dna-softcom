import {
  amount,
  type Area,
  average,
  byName,
  dayOfInstant,
  elapsedDays,
  firstOfMonth,
  label,
  monthOf,
  type ReadSpec,
  type Row,
  shift,
  startOf,
} from "./types.ts";

export const REGIMES = new Map([["clt", "CLT"], ["pj", "PJ"], ["estagiario", "Estagiário"]]);
/** Teto de linhas das tabelas que têm uma linha por registro. */
export const TABLE_ROWS = 60;

const JOB_STATUS = new Map([
  ["draft", "Rascunho"],
  ["open", "Aberta"],
  ["paused", "Pausada"],
  ["filled", "Preenchida"],
  ["cancelled", "Cancelada"],
]);
// O RH cria etapas próprias por vaga; elas somam em "Outras etapas".
const STAGES = new Map([
  ["new", "Inscritos"],
  ["screening", "Triagem"],
  ["interview_hr", "Entrevista RH"],
  ["tests", "Testes"],
  ["interview_manager", "Entrevista Gestor"],
  ["offer", "Proposta"],
  ["accepted", "Aceito"],
]);
const inProcess = (row: Row) => row.stage !== "rejected" && row.stage !== "withdrawn";

/** Uma linha por nome conhecido, na ordem do DNA; o resto soma em `other`. */
function tally(names: Map<string, string>, values: unknown[], other: string) {
  const known = [...names].map(([value, name]) => ({
    name,
    count: values.filter((v) => v === value).length,
  }));
  const rest = values.length - known.reduce((sum, row) => sum + row.count, 0);
  return rest ? [...known, { name: other, count: rest }] : known;
}

export const hiring: Area = {
  name: "hiring",
  metrics: [
    "jobsOpen",
    "jobPositionsOpen",
    "jobPositionsRemaining",
    "jobsOpenAverageDays",
    "jobsWithoutApplicants",
    "jobsFilledMonth",
    "jobsAverageDaysToFill",
    "applicationsMonth",
    "applicationsToday",
    "applicationsInInterview",
    "applicationsWaitingScreening",
    "applicationsAccepted",
    "talentPool",
    "candidatesNewMonth",
    "testsAwaiting",
    "testsCompletedMonth",
  ],
  tables: [
    "jobsByStatus",
    "jobsOpenList",
    "applicationsByStage",
    "applicationsByDay",
    "candidatesBySource",
  ],
  lists: [],
  async load(ctx) {
    const month = startOf(firstOfMonth(ctx.today));
    const last30 = shift(ctx.today, -29);
    const receivedFrom = firstOfMonth(ctx.today) < last30 ? firstOfMonth(ctx.today) : last30;
    const count = (part: string, spec: Omit<ReadSpec, "columns">) =>
      ctx.attempt(part, () => ctx.count({ ...spec, columns: "id" }));

    const [
      jobs,
      applications,
      received,
      applicationsAccepted,
      pendingTests,
      testsCompletedMonth,
      talentPool,
      candidatesNewMonth,
      candidatesBySource,
    ] = await Promise.all([
      ctx.attempt("vagas", () =>
        ctx.read({
          table: "job_openings",
          columns: "id,title,regime,status,vacancies_count,opened_at,closed_at",
        })),
      ctx.attempt("candidaturas", () =>
        ctx.read({
          table: "candidate_applications",
          columns: "job_id,stage,applied_at,job_openings!inner(status)",
          filters: [{ op: "eq", column: "job_openings.status", value: "open" }],
        })),
      ctx.attempt("recebidas", () =>
        ctx.read({
          table: "candidate_applications",
          columns: "applied_at",
          filters: [{ op: "gte", column: "applied_at", value: startOf(receivedFrom) }],
        })),
      // Vaga em qualquer situação: ela costuma ser fechada quando alguém aceita.
      ctx.attempt("aceitos", async () => {
        const [candidates, journeys] = await Promise.all([
          ctx.read({
            table: "candidate_applications",
            columns: "id",
            filters: [{ op: "eq", column: "stage", value: "accepted" }],
          }),
          ctx.read({
            table: "admission_journeys",
            columns: "application_id",
            filters: [{ op: "not_null", column: "application_id" }],
          }),
        ]);
        const started = new Set(journeys.map((row) => row.application_id));
        return candidates.filter((row) => !started.has(row.id)).length;
      }),
      ctx.attempt("testes", () =>
        ctx.read({
          table: "application_tests",
          columns: "id,candidate_applications!inner(job_id,stage)",
          filters: [{ op: "in", column: "status", value: ["not_started", "in_progress"] }],
        })),
      count("testes_concluidos", {
        table: "application_tests",
        filters: [
          { op: "in", column: "status", value: ["completed", "reviewed"] },
          { op: "gte", column: "completed_at", value: month },
        ],
      }),
      count("banco_de_talentos", {
        table: "candidates",
        filters: [{ op: "eq", column: "is_active", value: "true" }],
      }),
      count("candidatos_novos", {
        table: "candidates",
        filters: [{ op: "gte", column: "created_at", value: month }],
      }),
      // A origem é texto livre e pode trazer o nome de quem indicou: só contagens.
      ctx.attempt("origem", async () => {
        const by = (...filters: NonNullable<ReadSpec["filters"]>) =>
          ctx.count({
            table: "candidates",
            columns: "id",
            filters: [
              { op: "gte", column: "created_at", value: startOf(shift(ctx.today, -89)) },
              ...filters,
            ],
          });
        const [total, form, imported, missing] = await Promise.all([
          by(),
          by({ op: "eq", column: "source", value: "form_publico" }),
          by({ op: "eq", column: "source", value: "api_migracao" }),
          by({ op: "null", column: "source" }),
        ]);
        return [
          { name: "Formulário do site", count: form },
          { name: "Importação", count: imported },
          { name: "Não informada", count: missing },
          { name: "Outras origens", count: Math.max(0, total - form - imported - missing) },
        ].filter((row) => row.count > 0).sort((a, b) => b.count - a.count);
      }),
    ]);

    const open = jobs?.filter((job) => job.status === "open") ?? null;
    const openIds = new Set(open?.map((job) => job.id));
    const positionsOf = (job: Row) => amount(job.vacancies_count) ?? 1;
    const active = applications?.filter(inProcess);
    const accepted = active?.filter((row) => row.stage === "accepted");
    const countIn = (job: Row, rows: Row[]) => rows.filter((row) => row.job_id === job.id).length;

    const filled = jobs?.filter((job) => job.status === "filled");
    const daysToFill = filled
      ?.filter((job) =>
        (dayOfInstant(job.closed_at) ?? "") >= shift(ctx.today, -179) &&
        Date.parse(String(job.closed_at)) >= Date.parse(String(job.opened_at))
      )
      .map((job) => elapsedDays(job.opened_at, new Date(String(job.closed_at))) ?? 0);

    const receivedDays = received?.map((row) => dayOfInstant(row.applied_at));
    const receivedOn = (day: string) => receivedDays?.filter((d) => d === day).length ?? 0;
    const midnight = new Date(startOf(ctx.day));

    return {
      metrics: {
        jobsOpen: open && open.length,
        jobPositionsOpen: open && open.reduce((sum, job) => sum + positionsOf(job), 0),
        jobPositionsRemaining: open && accepted
          ? open.reduce((sum, job) => sum + Math.max(0, positionsOf(job) - countIn(job, accepted)), 0)
          : null,
        jobsOpenAverageDays: average(
          open?.map((job) => elapsedDays(job.opened_at, ctx.now)).filter((d) => d !== null) ?? [],
        ),
        jobsWithoutApplicants: open && applications &&
          open.filter((job) => countIn(job, applications) === 0).length,
        jobsFilledMonth: filled
          ?.filter((job) => dayOfInstant(job.closed_at)?.startsWith(monthOf(ctx.day))).length ?? null,
        jobsAverageDaysToFill: average(daysToFill ?? []),
        applicationsMonth: receivedDays
          ?.filter((day) => day?.startsWith(monthOf(ctx.day))).length ?? null,
        applicationsToday: received && receivedOn(ctx.day),
        applicationsInInterview: active
          ?.filter((row) => row.stage === "interview_hr" || row.stage === "interview_manager")
          .length ?? null,
        applicationsWaitingScreening: active
          ?.filter((row) => row.stage === "new" && (elapsedDays(row.applied_at, midnight) ?? 0) >= 7)
          .length ?? null,
        applicationsAccepted,
        talentPool,
        candidatesNewMonth,
        testsAwaiting: open && pendingTests &&
          pendingTests
            .map((row) => row.candidate_applications as Row | null)
            .filter((row) => row && openIds.has(row.job_id) && inProcess(row)).length,
        testsCompletedMonth,
      },
      tables: {
        jobsByStatus: jobs && tally(JOB_STATUS, jobs.map((job) => job.status), "Outra situação"),
        jobsOpenList: open && open
          .map((job) => ({
            name: label(job.title, "Vaga sem título"),
            regime: REGIMES.get(String(job.regime)) ?? "Outro",
            positions: positionsOf(job),
            days: elapsedDays(job.opened_at, ctx.now),
            candidates: active ? countIn(job, active) : null,
          }))
          .sort((a, b) => (b.days ?? -1) - (a.days ?? -1) || byName(a.name, b.name))
          .slice(0, TABLE_ROWS),
        applicationsByStage: applications && active
          ? [
            ...tally(STAGES, active.map((row) => row.stage), "Outras etapas"),
            { name: "Encerrados", count: applications.length - active.length },
          ]
          : null,
        applicationsByDay: received && Array.from({ length: 30 }, (_, i) => {
          const day = shift(ctx.today, i - 29);
          return { day, count: receivedOn(day) };
        }),
        candidatesBySource,
      },
    };
  },
};
