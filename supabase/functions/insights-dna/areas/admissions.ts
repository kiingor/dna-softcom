import { REGIMES, TABLE_ROWS } from "./hiring.ts";
import {
  type Area,
  average,
  dayOfInstant,
  elapsedDays,
  firstName,
  groupBy,
  MIN_HEALTH_GROUP,
  monthOf,
  type Row,
  shift,
  startOf,
} from "./types.ts";

/**
 * O exame não tem etapa própria: com a lista de nomes ao lado, "Exame agendado: 1"
 * diria de quem ele é. As etapas dele saem com o mesmo rótulo das vizinhas.
 */
const STAGES = new Map([
  ["created", "Criada"],
  ["tests_pending", "Aguardando testes"],
  ["tests_in_review", "Testes em análise"],
  ["docs_pending", "Aguardando docs"],
  ["docs_in_review", "Em revisão"],
  ["docs_needs_adjustment", "Pedindo ajuste"],
  ["docs_approved", "Em finalização"],
  ["exam_scheduled", "Em finalização"],
  ["exam_done", "Em finalização"],
  ["contract_signed", "Em finalização"],
]);
const OTHER_STAGE = "Outras etapas";
const stageOf = (status: unknown) => STAGES.get(String(status)) ?? OTHER_STAGE;
/** Etapas em que o processo espera documentos ou testes do candidato. */
const WAITING = new Set<unknown>(["tests_pending", "docs_pending", "docs_needs_adjustment"]);

const DOC_STATUS = new Map([
  ["pending", "Pendente"],
  ["submitted", "Enviado"],
  ["ai_validating", "Validando IA"],
  ["approved", "Aprovado"],
  ["needs_adjustment", "Pedir ajuste"],
]);
const OTHER_STATUS = "Outra situação";
const DOC_TYPES = new Map([
  ["rg", "RG"],
  ["cpf", "CPF"],
  ["ctps", "CTPS"],
  ["comprovante_endereco", "Comprovante de endereço"],
  ["foto_3x4", "Foto 3x4"],
  ["contrato_social", "Contrato social"],
  ["cnpj_doc", "Comprovante CNPJ"],
  ["comprovante_matricula", "Comprovante de matrícula"],
  ["tce", "Termo de compromisso de estágio (TCE)"],
]);
const EXAM = "atestado_exame";

export const admissions: Area = {
  name: "admissions",
  metrics: [
    "admissionsInProgress",
    "admissionsStuck",
    "admissionsReady",
    "admissionsStartedMonth",
    "admissionsCompletedMonth",
    "admissionsAverageDays",
    "admissionsExpiredLinks",
    "admissionDocsToReview",
    "admissionDocsOldestDays",
    "admissionsExamPending",
  ],
  tables: [
    "admissionsByStage",
    "admissionsByTeam",
    "admissionDocs",
    "admissionDocsMissing",
  ],
  lists: [
    "admissionsList",
  ],
  async load(ctx) {
    const journeys = await ctx.read({
      table: "admission_journeys",
      columns: "id,status,regime,position_id,created_at,status_entered_at,token_expires_at",
    });
    const ongoing = journeys
      .filter((row) => row.status !== "admitted" && row.status !== "cancelled")
      .sort((a, b) => Date.parse(String(a.created_at)) - Date.parse(String(b.created_at)));
    const oldest = ongoing.slice(0, TABLE_ROWS);
    const ongoingIds = new Set(ongoing.map((row) => row.id));

    const [docs, positions, teams, names] = await Promise.all([
      ctx.attempt("documentos", async () => {
        if (!ongoing.length) return [];
        const rows = await ctx.read({
          table: "admission_documents",
          columns: "journey_id,doc_type,status,uploaded_at,admission_journeys!inner(status)",
          filters: [{
            op: "in",
            column: "admission_journeys.status",
            value: [...new Set(ongoing.map((row) => String(row.status)))],
          }],
        });
        // O exame é gravado com a empresa aberta no painel, que pode não ser a da
        // admissão: só valem documentos das admissões lidas com escopo.
        return rows.filter((row) => ongoingIds.has(row.journey_id));
      }),
      ctx.attempt("cargos", ctx.positions),
      ctx.attempt("setores", ctx.teams),
      ctx.includeNames
        ? ctx.attempt("nomes", () =>
          ctx.read({
            table: "admission_journeys",
            columns: "id,candidate_name",
            scope: { column: "id", values: oldest.map((row) => String(row.id)) },
          }))
        : null,
    ]);

    const inMonth = (value: unknown) => dayOfInstant(value)?.startsWith(monthOf(ctx.day)) ?? false;
    const midnight = new Date(startOf(ctx.day));
    const admitted = journeys.filter((row) => row.status === "admitted");
    const journeysWith = (test: (row: Row) => boolean) =>
      new Set(docs?.filter(test).map((row) => row.journey_id));
    const withDocs = journeysWith(() => true);
    // A etapa não muda quando o RH devolve um documento nem quando anexa o último
    // que faltava. Quem diz se o candidato ainda precisa do link são os documentos.
    const owes = journeysWith((row) => row.status === "pending" || row.status === "needs_adjustment");
    const needsLink = (row: Row) =>
      owes.has(row.id) || row.status === "tests_pending" ||
      (!withDocs.has(row.id) && (row.status === "created" || WAITING.has(row.status)));
    const toReview = docs?.filter((row) =>
      row.status === "submitted" || row.status === "ai_validating"
    );
    const waits = toReview?.map((row) => elapsedDays(row.uploaded_at, ctx.now)).filter((d) => d !== null);
    const nameById = new Map(names?.map((row) => [row.id, firstName(row.candidate_name)]));
    const examPending = journeysWith((row) => row.doc_type === EXAM && row.status !== "approved").size;
    // Com poucas admissões, ou com todas devendo o exame, a lista de nomes diria
    // de quem ele é.
    const showExams = ongoing.length >= MIN_HEALTH_GROUP && examPending < ongoing.length;
    // Escondido, o exame pendente conta em "Outros": fora daqui, a diferença para
    // os pendentes de `admissionDocs` seria ele.
    const missing = new Map(
      docs?.filter((row) => row.status === "pending" && !(showExams && row.doc_type === EXAM)).map((row) => {
        const name = DOC_TYPES.get(String(row.doc_type)) ?? "Outros";
        return [`${row.journey_id} ${name}`, name];
      }),
    );

    return {
      metrics: {
        admissionsInProgress: ongoing.length,
        // Conta da criação, como o alerta da tela inicial do DNA.
        admissionsStuck: ongoing.filter((row) =>
          WAITING.has(row.status) && (elapsedDays(row.created_at, midnight) ?? 0) >= 5
        ).length,
        admissionsReady: docs &&
          withDocs.size - journeysWith((row) => row.status !== "approved").size,
        admissionsStartedMonth: journeys.filter((row) => inMonth(row.created_at)).length,
        admissionsCompletedMonth: admitted.filter((row) => inMonth(row.status_entered_at)).length,
        admissionsAverageDays: average(
          admitted
            .filter((row) => (dayOfInstant(row.status_entered_at) ?? "") >= shift(ctx.today, -89))
            .map((row) => elapsedDays(row.created_at, new Date(String(row.status_entered_at))))
            .filter((d) => d !== null),
        ),
        admissionsExpiredLinks: docs && ongoing.filter((row) =>
          Date.parse(String(row.token_expires_at)) < ctx.now.getTime() && needsLink(row)
        ).length,
        admissionDocsToReview: toReview?.length ?? null,
        admissionDocsOldestDays: waits?.length ? Math.max(...waits) : null,
        admissionsExamPending: docs && showExams ? examPending : null,
      },
      tables: {
        admissionsByStage: [...new Set(STAGES.values()), OTHER_STAGE]
          .map((name) => {
            const rows = ongoing.filter((row) => stageOf(row.status) === name);
            const days = rows
              .map((row) => elapsedDays(row.status_entered_at, ctx.now))
              .filter((d) => d !== null);
            return { name, count: rows.length, days: average(days) };
          })
          .filter((row) => row.count > 0),
        admissionsByTeam: positions && teams && groupBy(
          ongoing,
          (row) => teams.get(positions.get(String(row.position_id))?.teamId ?? "") ?? "Sem setor",
          () => ({ count: 1 }),
          "count",
          "Sem setor",
        ),
        admissionDocs: docs && [...DOC_STATUS.values(), OTHER_STATUS]
          .map((name) => {
            const rows = docs.filter((row) =>
              (DOC_STATUS.get(String(row.status)) ?? OTHER_STATUS) === name
            );
            // Sem separar, o exame conta junto com os documentos.
            const exams = showExams ? rows.filter((row) => row.doc_type === EXAM).length : null;
            return { name, documents: rows.length - (exams ?? 0), exams };
          })
          .filter((row) => row.documents + (row.exams ?? 0) > 0),
        admissionDocsMissing: docs &&
          groupBy(missing.values(), (name) => name, () => ({ count: 1 }), "count", "Outros"),
      },
      lists: {
        admissionsList: names && oldest.flatMap((row) => {
          const name = nameById.get(row.id);
          // Uma linha sem nome faria o Insights recusar a lista inteira.
          return name
            ? [{
              name,
              position: positions &&
                (positions.get(String(row.position_id))?.name ?? "Cargo não informado"),
              regime: REGIMES.get(String(row.regime)) ?? "Outro",
              stage: stageOf(row.status),
              days: elapsedDays(row.created_at, ctx.now),
            }]
            : [];
        }),
      },
    };
  },
};
