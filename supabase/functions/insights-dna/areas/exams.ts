import {
  addYears,
  type Area,
  type AreaResult,
  groupBy,
  iso,
  lastOfMonth,
  mergeSmall,
  MIN_HEALTH_GROUP,
  monthOf,
  months,
  type Person,
  rate,
  type ReadSpec,
  type Row,
  shift,
} from "./types.ts";

// A regra é a da tela Exames (ExamesPage.tsx e lib/examStatus.ts): só ativos, e
// "vencido" é calculado pela data limite, qualquer que seja o status em aberto.
const OPEN = ["pendente", "agendado", "vencido"];

// O tipo é texto livre: a importação da Agenda grava o nome original. Demissional
// e retorno ao trabalho ficam em "Outros" porque revelam saída e afastamento.
const TYPES = [
  ["admiss", "Admissional"],
  ["period", "Periódico"],
  ["mudanca", "Mudança de Função"],
  ["avuls", "Avulso"],
] as const;
function typeOf(exam: Row): string {
  const type = String(exam.exam_type).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  return TYPES.find(([part]) => type.includes(part))?.[1] ?? "Outros";
}

const due = (exam: Row) => String(exam.due_date);
const completed = (exam: Row) => String(exam.completed_date);
/** Todos pendentes (quem está vencido também está): o número diz a situação de cada um. */
const everyone = (row: Record<string, number | string>) => row.due === row.active;
const peopleOf = (exams: readonly Row[]) => new Set(exams.map((exam) => String(exam.collaborator_id)));

export const exams: Area = {
  name: "exams",
  metrics: [
    "examsDuePeople",
    "examsOverduePeople",
    "examsOverdue",
    "examsNext30",
    "examsPending",
    "examsScheduled",
    "examsScheduledNext7",
    "examsDoneMonth",
    "examsDoneWithoutAso",
    "examsCompliance",
    "examsDoneOnTime",
    "examsNoneOpen",
    "examsNewHires",
    "examsAutoOverdue",
  ],
  tables: [
    "examsByUrgency",
    "examsByType",
    "examsByTeam",
    "examsByStore",
    "examsByMonth",
  ],
  lists: [],
  async load(ctx) {
    const { day, today } = ctx;
    const in7 = shift(today, 7);
    const in30 = shift(today, 30);
    const yearAgo = iso(addYears(today, -1));
    const people = ctx.people();
    const readExams = (part: string, columns: string, filters: NonNullable<ReadSpec["filters"]>) =>
      ctx.attempt(part, async () => {
        const [active, rows] = await Promise.all([
          people,
          ctx.read({
            table: "occupational_exams",
            columns: `${columns},collaborators!inner(status)`,
            filters: [{ op: "eq", column: "collaborators.status", value: "ativo" }, ...filters],
          }),
        ]);
        const ids = new Set(active.map(({ id }) => id));
        return rows.filter((exam) => ids.has(String(exam.collaborator_id)));
      });
    const done = { op: "eq", column: "status", value: "realizado" } as const;
    const [active, open, recent, history, documents, teams, stores] = await Promise.all([
      people,
      readExams(
        "abertos",
        "collaborator_id,exam_type,status,due_date,scheduled_date,auto_generated,external_id",
        [{ op: "in", column: "status", value: OPEN }],
      ),
      readExams("realizados", "id,collaborator_id,due_date,completed_date,external_id", [
        done,
        { op: "gte", column: "completed_date", value: yearAgo },
        { op: "lte", column: "completed_date", value: lastOfMonth(today) },
      ]),
      readExams("historico", "collaborator_id", [done]),
      ctx.attempt("documentos", () =>
        ctx.read({
          table: "exam_documents",
          columns: "exam_id,occupational_exams!inner(completed_date)",
          filters: [{ op: "gte", column: "occupational_exams.completed_date", value: yearAgo }],
        })),
      ctx.attempt("setores", ctx.teams),
      ctx.attempt("unidades", ctx.stores),
    ]);

    const metrics: Record<string, number | null> = {};
    const tables: AreaResult["tables"] = {};

    if (open) {
      const overdue = open.filter((exam) => due(exam) < day);
      const onTime = open.filter((exam) => due(exam) >= day);
      const next30 = onTime.filter((exam) => due(exam) <= in30);
      const scheduled = onTime.filter((exam) =>
        exam.status === "agendado" || (exam.status === "vencido" && exam.scheduled_date)
      );
      const overduePeople = peopleOf(overdue);
      const duePeople = peopleOf([...overdue, ...next30]);
      const openPeople = peopleOf(open);
      const entry = open.filter((exam) => typeOf(exam) === "Admissional");
      const entryPeople = peopleOf(entry);
      const since = shift(today, -60);

      metrics.examsDuePeople = duePeople.size;
      metrics.examsOverduePeople = overduePeople.size;
      metrics.examsOverdue = overdue.length;
      metrics.examsNext30 = next30.length;
      metrics.examsPending = onTime.length - scheduled.length;
      metrics.examsScheduled = scheduled.length;
      metrics.examsScheduledNext7 = open.filter((exam) =>
        exam.status !== "pendente" && exam.scheduled_date &&
        String(exam.scheduled_date) >= day && String(exam.scheduled_date) <= in7
      ).length;
      metrics.examsNoneOpen = active.filter((person) => !openPeople.has(person.id)).length;
      const newHires = active.filter(({ admission }) =>
        admission && iso(admission) >= since && iso(admission) <= day
      );
      const newHiresOpen = newHires.filter(({ id }) => entryPeople.has(id)).length;
      // Os admitidos do mês saem com o primeiro nome em outra lista: com poucos,
      // ou com todos na conta, o número diria de quem é o exame em aberto.
      metrics.examsNewHires = newHires.length >= MIN_HEALTH_GROUP && newHiresOpen < newHires.length
        ? newHiresOpen
        : null;
      metrics.examsAutoOverdue = entry.filter((exam) =>
        due(exam) < day && exam.auto_generated === true && !exam.external_id
      ).length;
      if (history) {
        const registered = new Set([...openPeople, ...peopleOf(history)]);
        metrics.examsCompliance = rate(
          active.filter(({ id }) => registered.has(id) && !overduePeople.has(id)).length,
          active.length,
        );
      }

      tables.examsByUrgency = ([
        ["Vencido", overdue],
        ["Até 7 dias", next30.filter((exam) => due(exam) <= in7)],
        ["De 8 a 30 dias", next30.filter((exam) => due(exam) > in7)],
        ["Mais de 30 dias", onTime.filter((exam) => due(exam) > in30)],
      ] as const).map(([name, rows]) => ({ name, exams: rows.length, people: peopleOf(rows).size }));
      tables.examsByType = groupBy(
        open,
        typeOf,
        (exam) => ({ open: 1, overdue: Number(due(exam) < day) }),
        "open",
        "Outros",
      );
      const byGroup = (nameOf: (person: Person) => string, others: string) => {
        const rows = mergeSmall(
          groupBy(active, nameOf, ({ id }) => ({
            due: Number(duePeople.has(id)),
            overdue: Number(overduePeople.has(id)),
            active: 1,
          }), "due"),
          "active",
          MIN_HEALTH_GROUP,
          others,
          everyone,
        ).filter((row) => Number(row.due) > 0);
        // Sem mais linhas para juntar, o grupo que ainda aponta as pessoas não sai.
        // Fica null porque a quebra vazia diria que não há exame pendente.
        return rows.some((row) => Number(row.active) < MIN_HEALTH_GROUP || everyone(row)) ? null : rows;
      };
      if (teams) {
        tables.examsByTeam = byGroup(
          ({ teamId }) => teams.get(teamId ?? "") ?? "Sem setor definido",
          "Outros setores",
        );
      }
      if (stores) {
        tables.examsByStore = byGroup(
          ({ storeId }) => stores.get(storeId ?? "") ?? "Sem unidade definida",
          "Outras unidades",
        );
      }
      if (recent) {
        tables.examsByMonth = months(today, -11, 11).map((month) => ({
          month,
          done: recent.filter((exam) => monthOf(completed(exam)) === month).length,
          due: onTime.filter((exam) => monthOf(due(exam)) === month).length,
        }));
      }
    }

    if (recent) {
      // No mês vale a data de realização futura, como na tela; em 12 meses, até hoje.
      metrics.examsDoneMonth = recent.filter((exam) => monthOf(completed(exam)) === monthOf(day)).length;
      const untilToday = recent.filter((exam) => completed(exam) <= day);
      if (documents) {
        const withAso = new Set(documents.map((row) => row.exam_id));
        metrics.examsDoneWithoutAso = untilToday.filter((exam) => !withAso.has(exam.id)).length;
      }
      // Na importação da Agenda a data limite pode ser a própria realização.
      const own = untilToday.filter((exam) => !exam.external_id);
      metrics.examsDoneOnTime = rate(own.filter((exam) => completed(exam) <= due(exam)).length, own.length);
    }

    return { metrics, tables };
  },
};
