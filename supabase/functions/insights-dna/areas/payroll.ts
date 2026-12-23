// Folha, contracheques, 13º e benefícios: só andamento e quantidade de pessoas.
// Nenhum valor em R$ é lido nem devolvido.

import {
  amount,
  type Area,
  type AreaContext,
  type AreaResult,
  byName,
  dayOfInstant,
  firstOfMonth,
  iso,
  label,
  lastOfMonth,
  monthOf,
  monthStart,
  type OutRow,
  parseDay,
  type Person,
  rate,
  type ReadSpec,
  type Row,
  text,
} from "./types.ts";

const STATUS: Record<string, string> = {
  open: "Rascunho",
  aprovado_rh: "Aprovado RH",
  aprovado_diretoria: "Aprovado Diretoria",
  closed: "Fechado",
  exported: "Exportado",
};
/** Só depois da diretoria as linhas de pagamento existem com valor definitivo. */
const RELEASED = ["aprovado_diretoria", "closed", "exported"];
const OPINION: Record<string, string> = { aprovado: "Aprovado", atencao: "Com atenção" };
/** Quem está na folha de duas empresas fica com o parecer que mais pede ação. */
const OPINION_PRIORITY = ["Com atenção", "Sem parecer", "Outra situação", "Aprovado"];
const SEVERITY: Record<string, string> = { critical: "Crítico", warning: "Atenção", info: "Aviso" };
const INSTALLMENT: Record<string, string> = {
  first: "1ª parcela",
  second: "2ª parcela",
  single: "Pagamento único",
};
const BENEFIT: Record<string, string> = {
  meal: "Alimentação (VR/VA)",
  transport: "Transporte (VT)",
  health: "Saúde (Plano/Odonto)",
  daycare: "Auxílio Creche",
  bonus: "Bônus / PLR",
  adicional: "Adicional (pago em folha)",
};
/** Dia sugerido pela tela inicial do DNA para fechar a folha. */
const CLOSING_DAY = 25;
/** O Insights recusa a quebra inteira acima disso. */
const MAX_PERIOD_ROWS = 200;
/** Até quantas competências antes da mais nova do escopo uma folha ainda é atual. */
const MONTHS_BACK = 2;

interface Period {
  id: string;
  companyId: string;
  /** Primeiro dia da competência, YYYY-MM-DD. */
  month: string;
  status: string;
  row: OutRow;
}

const personOf = (row: Row): string => String(row.collaborator_id);
const distinct = (rows: readonly Row[]): number => new Set(rows.map(personOf)).size;

/** Quantos de cada nome, na ordem dada; nome fora dela só aparece se existir. */
function tally(names: Iterable<string>, order: readonly string[]): Array<[string, number]> {
  const counts = new Map(order.map((name) => [name, 0]));
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts];
}

/** Folhas dos últimos 12 meses, da mais nova para a mais antiga. */
async function loadPeriods(ctx: AreaContext): Promise<Period[]> {
  const rows = await ctx.read({
    table: "payroll_periods",
    columns: "id,company_id,reference_month,status,created_at,closed_at,companies(company_name)",
    filters: [
      // As telas não veem folha arquivada por causa do RLS, que aqui não vale.
      { op: "null", column: "archived_at" },
      { op: "gte", column: "reference_month", value: iso(monthStart(ctx.today, -11)) },
      { op: "lte", column: "reference_month", value: firstOfMonth(ctx.today) },
    ],
  });
  const periods = rows.map((row): Period => {
    const month = String(row.reference_month);
    const status = String(row.status);
    return {
      id: String(row.id),
      companyId: String(row.company_id),
      month,
      status,
      row: {
        month: monthOf(month),
        company: label((row.companies as Row | null)?.company_name, "Empresa sem nome"),
        status: STATUS[status] ?? "Outra situação",
        openedOn: dayOfInstant(row.created_at),
        closedOn: dayOfInstant(row.closed_at),
      },
    };
  });
  return periods.sort((a, b) =>
    a.month === b.month
      ? byName(String(a.row.company), String(b.row.company))
      : a.month < b.month ? 1 : -1
  );
}

/** Folhas da tabela. Acima do limite sai o mês mais antigo inteiro, nunca pela metade. */
function listed(periods: readonly Period[]): OutRow[] {
  const cut = periods[MAX_PERIOD_ROWS]?.month;
  return periods.filter(({ month }) => !cut || month > cut).map(({ row }) => row);
}

/**
 * Folha atual de cada empresa: a competência mais nova dela. O RH abre uma
 * empresa por vez: com um mês só para o grupo, a primeira a virar a folha
 * apagaria os números das outras. `previous` é a competência anterior das que ainda
 * não têm pagamento liberado na atual e só entra nos pagamentos. `periods` vem da
 * mais nova para a mais antiga.
 */
function currentPeriods(ctx: AreaContext, periods: readonly Period[]) {
  // Empresa parada não fica presa numa folha velha.
  const since = iso(monthStart(parseDay(periods[0].month) ?? ctx.today, -MONTHS_BACK));
  const byCompany = new Map<string, Period[]>();
  for (const period of periods.filter(({ month }) => month >= since)) {
    byCompany.set(period.companyId, [...(byCompany.get(period.companyId) ?? []), period]);
  }
  const companies = [...byCompany.values()];
  return {
    current: companies.map(([newest]) => newest),
    previous: companies.flatMap(([newest, before]) =>
      before && !RELEASED.includes(newest.status) ? [before] : []
    ),
  };
}

/** Pagamentos congelados na aprovação da diretoria, com baixa por Pix ou à mão. */
async function loadPayments(
  ctx: AreaContext,
  spec: Pick<ReadSpec, "scope" | "filters">,
  relation = "",
) {
  const { scope, filters = [] } = spec;
  const [lines, payments] = await Promise.all([
    ctx.read({
      table: "payroll_payable_lines",
      columns: "period_id,entry_id,payee_pix_key_type" + relation,
      scope,
      filters,
    }),
    ctx.read({
      table: "payroll_payments",
      columns: "entry_id" + relation,
      scope,
      filters: [...filters, { op: "not_null", column: "paid_at" }],
    }),
  ]);
  const paid = new Set(payments.map((row) => row.entry_id));
  return lines.map((row) => ({
    periodId: String(row.period_id),
    entryId: row.entry_id,
    paid: paid.has(row.entry_id),
    hasKey: text(row.payee_pix_key_type) !== null,
  }));
}

/** Conferência do RH e parecer da diretoria, por pessoa. */
function reviewSummary(entries: readonly Row[], reviews: readonly Row[], current: readonly Period[]) {
  const periodOf = new Map(current.map((period) => [period.companyId, period.id]));
  const reviewOf = new Map(reviews.map((row) => [`${row.period_id} ${row.collaborator_id}`, row]));
  const listed = new Set<string>();
  const pending = new Set<string>();
  const opinions = new Map<string, string>();
  for (const entry of entries) {
    const person = personOf(entry);
    const review = reviewOf.get(`${periodOf.get(String(entry.company_id))} ${person}`);
    // A aba Lançamentos esconde custo de setor: quem só tem isso não se confere.
    if (entry.type !== "bonificacao" || text(entry.external_id)?.startsWith("ferias-")) {
      listed.add(person);
      if (review?.is_reviewed !== true) pending.add(person);
    }
    const status = text(review?.director_status);
    const opinion = status ? OPINION[status] ?? "Outra situação" : "Sem parecer";
    const known = opinions.get(person);
    if (!known || OPINION_PRIORITY.indexOf(opinion) < OPINION_PRIORITY.indexOf(known)) {
      opinions.set(person, opinion);
    }
  }
  return {
    reviewed: listed.size - pending.size,
    pending: pending.size,
    director: tally(opinions.values(), ["Aprovado", "Com atenção", "Sem parecer"])
      .map(([name, people]) => ({ name, people })),
  };
}

/** Soma da validação mais recente da folha de cada empresa; `rows` vem da mais nova. */
function validationRate(rows: readonly Row[], current: readonly Period[]): number | null {
  const monthOfCompany = new Map(current.map(({ companyId, month }) => [companyId, month]));
  const latest = new Map<string, Row>();
  for (const row of rows) {
    const company = String(row.company_id);
    if (row.reference_month === monthOfCompany.get(company) && !latest.has(company)) latest.set(company, row);
  }
  if (!latest.size) return null;
  const sum = (field: string) =>
    [...latest.values()].reduce((total, row) => total + (amount(row[field]) ?? 0), 0);
  // Validação sem nenhuma divergência conta como 100%, como na tela.
  return rate(sum("items_resolved"), sum("items_total")) ?? 100;
}

async function loadCurrent(
  ctx: AreaContext,
  periods: readonly Period[],
  people: readonly Person[] | null,
): Promise<AreaResult> {
  const { current, previous } = currentPeriods(ctx, periods);
  const inPeriods = { column: "period_id", values: current.map((period) => period.id) };
  const inReleased = {
    column: "period_id",
    values: [...current, ...previous].filter((p) => RELEASED.includes(p.status)).map((p) => p.id),
  };
  const currentMonths = [...new Set(current.map((period) => period.month))];
  /** Lê cada competência só nas empresas que estão nela. */
  const readByMonth = async (spec: Omit<ReadSpec, "scope">) => {
    const rows = await Promise.all(currentMonths.map((month) =>
      ctx.read({
        ...spec,
        scope: {
          column: "company_id",
          values: current.filter((period) => period.month === month).map((period) => period.companyId),
        },
        filters: [
          { op: "eq", column: "month", value: String(Number(month.slice(5, 7))) },
          { op: "eq", column: "year", value: month.slice(0, 4) },
          ...(spec.filters ?? []),
        ],
      })
    ));
    return rows.flat();
  };

  const [entries, reviews, openNotes, alerts, validation, payslips, payments, transfers] =
    await Promise.all([
      ctx.attempt("lancamentos", () =>
        readByMonth({
          table: "payroll_entries",
          columns: "company_id,collaborator_id,type,external_id",
          filters: [{ op: "null", column: "archived_period_id" }],
          maxRows: 10_000, // vários lançamentos por pessoa, em todas as empresas
        })),
      ctx.attempt("conferencia", () =>
        ctx.read({
          table: "payroll_collaborator_reviews",
          columns: "period_id,collaborator_id,is_reviewed,director_status",
          scope: inPeriods,
        })),
      ctx.attempt("observacoes", () =>
        ctx.count({
          table: "payroll_period_notes",
          columns: "id",
          scope: inPeriods,
          filters: [{ op: "eq", column: "is_resolved", value: "false" }],
        })),
      ctx.attempt("alertas", () =>
        ctx.read({
          table: "payroll_alerts",
          columns: "severity",
          scope: inPeriods,
          filters: [{ op: "null", column: "resolved_at" }],
        })),
      ctx.attempt("conciliacao", async () =>
        validationRate(
          await ctx.read({
            table: "payroll_validations",
            columns: "company_id,reference_month,items_total,items_resolved",
            scope: { column: "company_id", values: current.map((period) => period.companyId) },
            filters: [{ op: "in", column: "reference_month", value: currentMonths }],
            orderBy: "created_at",
            descending: true,
          }),
          current,
        )),
      ctx.attempt("contracheques", () =>
        readByMonth({ table: "payslips", columns: "collaborator_id" })),
      ctx.attempt("pagamentos", () => loadPayments(ctx, { scope: inReleased })),
      ctx.attempt("pix", () =>
        ctx.read({
          table: "payroll_pix_transfers",
          columns: "entry_id,attempt,status",
          scope: inReleased,
        })),
    ]);

  const lastDayOf = new Map(
    current.map(({ companyId, month }) => [companyId, lastOfMonth(parseDay(month) ?? ctx.today)]),
  );
  const expected = people?.filter(({ companyId, admission }) => {
    const lastDay = lastDayOf.get(companyId ?? "");
    return lastDay !== undefined && !(admission && iso(admission) > lastDay);
  });
  const missingFrom = (rows: readonly Row[], list: readonly Person[]) => {
    const present = new Set(rows.map(personOf));
    return list.filter((person) => !present.has(person.id)).length;
  };
  const withType = (type: string) => entries && distinct(entries.filter((row) => row.type === type));
  const review = entries && reviews && reviewSummary(entries, reviews, current);

  // A competência anterior conta inteira enquanto alguma empresa dever pagamento
  // dela: abrir o mês novo não faz sumir o que falta pagar, e uma empresa terminar
  // de pagar não derruba o total nem o percentual do grupo.
  const unpaidIn = new Set(payments?.filter((line) => !line.paid).map((line) => line.periodId));
  const owing = new Set([...current, ...previous].filter(({ id }) => unpaidIn.has(id)).map(({ month }) => month));
  const settled = new Set(previous.filter(({ month }) => !owing.has(month)).map(({ id }) => id));
  const lines = payments?.filter((line) => !settled.has(line.periodId));
  // Folha fechada sem passar pela diretoria não tem linhas congeladas: não se
  // sabe o que foi pago, então é null, não zero.
  const released = lines?.length ? lines : null;
  const unpaid = released && released.filter((line) => !line.paid);
  const paid = released && unpaid && released.length - unpaid.length;
  const lastTransfer = new Map<unknown, Row>();
  for (const row of transfers ?? []) {
    const known = lastTransfer.get(row.entry_id);
    if (!known || Number(row.attempt) > Number(known.attempt)) lastTransfer.set(row.entry_id, row);
  }
  const pix = (lines: typeof released, matches: (status: string) => boolean) =>
    lines && transfers &&
    lines.filter(({ entryId }) => {
      const status = text(lastTransfer.get(entryId)?.status);
      return status !== null && matches(status);
    }).length;

  return {
    metrics: {
      payrollPeople: entries && distinct(entries),
      payrollReviewed: review && review.reviewed,
      payrollReviewPending: review && review.pending,
      payrollOpenNotes: openNotes,
      payrollAlertsOpen: alerts && alerts.length,
      payrollValidation: validation,
      payrollPaid: paid,
      payrollUnpaid: unpaid && unpaid.length,
      payrollPaidRate: released && paid !== null ? rate(paid, released.length) : null,
      payrollPixFailed: pix(unpaid, (status) => status === "failed"),
      payrollPixInFlight:
        pix(released, (status) => !["settled", "failed", "unknown"].includes(status)),
      payrollPixChecking: pix(released, (status) => status === "unknown"),
      payrollMissingPix: unpaid && unpaid.filter((line) => !line.hasKey).length,
      payrollActiveMissing: entries && expected ? missingFrom(entries, expected) : null,
      payrollOvertimePeople: withType("hora_extra"),
      payrollAbsencePeople: withType("falta"),
      payslipsDelivered: payslips && distinct(payslips),
      payslipsPending: payslips && expected
        ? missingFrom(payslips, expected.filter((person) => !person.temporary))
        : null,
    },
    tables: {
      payrollDirector: review && review.director,
      payrollAlerts: alerts &&
        tally(
          alerts.map((row) => SEVERITY[String(row.severity)] ?? "Outros"),
          Object.values(SEVERITY),
        ).map(([name, count]) => ({ name, count })),
    },
  };
}

/** Campanha do 13º por parcela e, desde 11/2026, o 13º lançado na própria folha. */
async function loadBonus(ctx: AreaContext): Promise<OutRow[] | null> {
  const year = String(ctx.today.y);
  const [campaign, payroll] = await Promise.all([
    (async () => {
      const periods = await ctx.read({
        table: "bonus_periods",
        columns: "id",
        filters: [{ op: "eq", column: "year", value: year }],
      });
      if (!periods.length) return null;
      return await ctx.read({
        table: "bonus_payments",
        columns: "installment,paid_at,bonus_entries!inner(period_id)",
        scope: { column: "bonus_entries.period_id", values: periods.map((row) => String(row.id)) },
      });
    })(),
    loadPayments(ctx, {
      filters: [
        { op: "eq", column: "payroll_entries.type", value: "decimo_terceiro" },
        { op: "eq", column: "payroll_entries.year", value: year },
        { op: "null", column: "payroll_entries.archived_period_id" },
      ],
    }, ",payroll_entries!inner(type,year)"),
  ]);
  if (!campaign && !payroll.length) return null;
  const all = [
    ...(campaign ?? []).map((row) => ({
      name: INSTALLMENT[String(row.installment)] ?? "Outros",
      paid: text(row.paid_at) !== null,
    })),
    ...payroll.map(({ paid }) => ({ name: "Lançado na folha", paid })),
  ];
  const paid = new Map(tally(all.filter((row) => row.paid).map((row) => row.name), []));
  return tally(all.map((row) => row.name), Object.values(INSTALLMENT))
    .filter(([, total]) => total > 0)
    .map(([name, total]) => ({ name, paid: paid.get(name) ?? 0, total }));
}

async function loadBenefits(ctx: AreaContext) {
  const rows = await ctx.read({
    table: "benefits_assignments",
    columns: "collaborator_id,benefits(category),collaborators!inner(company_id,status)",
    scope: { column: "collaborators.company_id" },
    filters: [{ op: "eq", column: "collaborators.status", value: "ativo" }],
  });
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const name = BENEFIT[String((row.benefits as Row | null)?.category)] ?? "Outros";
    groups.set(name, [...(groups.get(name) ?? []), row]);
  }
  return {
    people: distinct(rows),
    table: [...groups].map(([name, list]) => ({ name, people: distinct(list) }))
      .sort((a, b) => b.people - a.people || byName(a.name, b.name)),
  };
}

export const payroll: Area = {
  name: "payroll",
  metrics: [
    "payrollPeople",
    "payrollReviewed",
    "payrollReviewPending",
    "payrollOpenNotes",
    "payrollAlertsOpen",
    "payrollValidation",
    "payrollPaid",
    "payrollUnpaid",
    "payrollPaidRate",
    "payrollPixFailed",
    "payrollPixInFlight",
    "payrollPixChecking",
    "payrollMissingPix",
    "payrollActiveMissing",
    "payrollOvertimePeople",
    "payrollAbsencePeople",
    "payslipsDelivered",
    "payslipsPending",
    "payrollDaysToClose",
    "benefitsPeople",
  ],
  tables: [
    "payrollPeriods",
    "payrollDirector",
    "payrollAlerts",
    "bonus13",
    "benefits",
  ],
  lists: [],
  async load(ctx) {
    const [periods, people, bonus13, benefits] = await Promise.all([
      ctx.attempt("folhas", () => loadPeriods(ctx)),
      ctx.attempt("ativos", () => ctx.people()),
      ctx.attempt("decimo_terceiro", () => loadBonus(ctx)),
      ctx.attempt("beneficios", () => loadBenefits(ctx)),
    ]);
    const folha = periods?.length ? await loadCurrent(ctx, periods, people) : null;
    const daysToClose = CLOSING_DAY - ctx.today.d;
    return {
      metrics: {
        ...folha?.metrics,
        payrollDaysToClose: people?.length && daysToClose >= 0 ? daysToClose : null,
        benefitsPeople: benefits && benefits.people,
      },
      tables: {
        ...folha?.tables,
        payrollPeriods: periods && listed(periods),
        bonus13,
        benefits: benefits && benefits.table,
      },
    };
  },
};
