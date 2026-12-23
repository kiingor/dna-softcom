import type { CivilDate } from "../metrics.ts";
import {
  addYears,
  type Area,
  average,
  byName,
  daysBetween,
  firstOfMonth,
  fullYears,
  groupBy,
  iso,
  label,
  lastOfMonth,
  mergeSmall,
  monthOf,
  months,
  monthStart,
  type OutRow,
  parseDay,
  type Person,
  rate,
  type Row,
  shift,
} from "./types.ts";

const NO_TEAM = "Sem setor definido";
const NO_STORE = "Sem unidade definida";
const NO_POSITION = "Sem cargo";
const MAX_GROUPS = 60;

const REGIMES: Record<string, string> = { clt: "CLT", pj: "PJ", estagiario: "Estagiário" };
const GENDERS: Record<string, string> = { F: "Feminino", M: "Masculino" };
const AGE_BANDS: ReadonlyArray<[string, number]> = [
  ["Até 17 anos", 17],
  ["18 a 24 anos", 24],
  ["25 a 34 anos", 34],
  ["35 a 44 anos", 44],
  ["45 a 54 anos", 54],
  ["55 anos ou mais", Infinity],
];
// O dia em que a pessoa completa o ano ainda conta na faixa de baixo, como no
// filtro de tempo de casa da tela Feedback.
const TENURE_BANDS: ReadonlyArray<[string, number]> = [
  ["Até 1 ano", 1],
  ["1 a 3 anos", 3],
  ["3 a 5 anos", 5],
  ["5 a 10 anos", 10],
  ["Mais de 10 anos", Infinity],
];
// Rótulos da linha do tempo do colaborador.
const MOVES: Record<string, string> = {
  position_change: "Mudou de cargo",
  team_change: "Mudou de time",
  store_change: "Mudou de loja",
  regime_change: "Mudou de regime",
  migration: "Migrou de empresa",
  reactivation: "Reativação",
};
const REQUIRED: ReadonlyArray<[string, (person: Person) => boolean]> = [
  ["Setor", (p) => !p.teamId],
  ["Cargo", (p) => !p.positionId && !p.positionText],
  ["Unidade", (p) => !p.storeId],
  ["Data de admissão", (p) => !p.admission],
  ["Data de nascimento", (p) => !p.birth],
];

type Named = { name: string } & Record<string, number | string>;

/** Uma linha por nome, da maior para a menor; `last` fica no fim. */
const tally = (names: readonly string[], last?: string): Named[] =>
  groupBy(names, (name) => name, () => ({ count: 1 }), "count", last);

/** Uma linha por nome de `order`, com zero; `missing` só aparece se houver. */
function tallyIn(order: readonly string[], names: readonly string[], missing: string): OutRow[] {
  const count = (name: string) => names.filter((other) => other === name).length;
  return [...order, ...(names.includes(missing) ? [missing] : [])]
    .map((name) => ({ name, count: count(name) }));
}

/** Junta o que passa do limite de linhas, sem esconder a linha de quem falta. */
function capped(rows: Named[], last: string, others: string): Named[] {
  const known = rows.filter((row) => row.name !== last);
  if (known.length <= MAX_GROUPS) return rows;
  const rest = known.slice(MAX_GROUPS - 1).reduce((sum, row) => sum + Number(row.count), 0);
  return [
    ...known.slice(0, MAX_GROUPS - 1),
    { name: others, count: rest },
    ...rows.filter((row) => row.name === last),
  ];
}

/**
 * Entradas, saídas e quadro por mês, com `n` contado a partir do mês atual.
 * O DNA não guarda o quadro antigo: ele sai das datas de admissão e de
 * desligamento. Inativo sem data de desligamento fica fora do quadro passado,
 * porque não dá para saber até quando ficou.
 */
function movement(day: string, today: CivilDate, people: Person[], leavers: Row[], hiredOn: string[]) {
  const month = (n: number) => monthStart(today, n);
  const inMonth = (days: string[], n: number) =>
    days.filter((date) => date <= day && monthOf(date) === monthOf(iso(month(n)))).length;
  const hired = (n: number) => inMonth(hiredOn, n);
  const left = (n: number) => inMonth(leavers.map((row) => String(row.termination_date)), n);
  const headcount = (n: number) => {
    if (n === 0) return people.length;
    const end = lastOfMonth(month(n));
    const joined = (admission: CivilDate | null) => !admission || iso(admission) <= end;
    return people.filter((person) => joined(person.admission)).length +
      leavers.filter((row) => String(row.termination_date) > end && joined(parseDay(row.admission_date))).length;
  };
  /** Média de entradas e saídas sobre a média dos quadros, do início ao fim. */
  const turnover = (from: number, to: number) => {
    let flow = 0;
    let size = headcount(from - 1);
    for (let n = from; n <= to; n += 1) {
      flow += hired(n) + left(n);
      size += headcount(n);
    }
    const value = rate(flow / 2, size / (to - from + 2));
    return value !== null && value <= 100 ? value : null; // o contrato só aceita até 100%
  };
  return {
    turnoverMonth: turnover(0, 0),
    turnover12Months: turnover(-12, -1),
    byMonth: months(today, -11, 0).map((name, i) => ({
      month: name,
      hired: hired(i - 11),
      left: left(i - 11),
      balance: hired(i - 11) - left(i - 11),
      headcount: headcount(i - 11),
    })),
  };
}

export const people: Area = {
  name: "people",
  metrics: [
    "birthdaysNext7",
    "temporaryActive",
    "apprenticesActive",
    "pcdActive",
    "homeOfficeActive",
    "leadersActive",
    "hired30Days",
    "hiredYear",
    "terminationsMonth",
    "terminationsYear",
    "turnoverMonth",
    "turnover12Months",
    "firstYearExits",
    "averageAge",
    "dependentsTotal",
    "incompleteRecords",
    "portalAccess",
    "missingPixKey",
  ],
  tables: [
    "headcountByTeam",
    "headcountByStore",
    "headcountByPosition",
    "headcountByRegime",
    "headcountByCompany",
    "headcountByTenure",
    "headcountByAge",
    "headcountByGender",
    "movementByMonth",
    "leftByTeam",
    "recordGaps",
    "moves",
  ],
  lists: [
    "newHires",
    "birthdaysNext",
  ],
  async load(ctx) {
    const { day, today } = ctx;
    const monthFirst = firstOfMonth(today);
    const yearFirst = `${today.y}-01-01`;
    const active = { op: "eq", column: "status", value: "ativo" } as const;
    // Do início dos 12 meses fechados do turnover; o ano corrente cabe dentro.
    const formerSince = (column: "admission_date" | "termination_date") =>
      ctx.read({
        table: "collaborators",
        columns: "id,team_id,admission_date,termination_date",
        filters: [
          { op: "eq", column: "status", value: "inativo" },
          { op: "gte", column, value: iso(monthStart(today, -12)) },
        ],
      });

    const [
      people, leavers, hiredAndLeft, hired30Days, withoutContractStore,
      teams, stores, positions, companies, dependents, events,
    ] = await Promise.all([
      ctx.attempt("ativos", () => ctx.people()),
      ctx.attempt("desligados", () => formerSince("termination_date")),
      ctx.attempt("admitidos_desligados", () => formerSince("admission_date")),
      ctx.attempt("novos_30_dias", () =>
        ctx.count({
          table: "collaborators",
          columns: "id",
          filters: [
            { op: "gte", column: "admission_date", value: shift(today, -30) },
            { op: "lte", column: "admission_date", value: day },
          ],
        })),
      ctx.attempt("empresa_contratante", () =>
        ctx.count({
          table: "collaborators",
          columns: "id",
          filters: [active, { op: "null", column: "contracted_store_id" }],
        })),
      ctx.attempt("setores", () => ctx.teams()),
      ctx.attempt("unidades", () => ctx.stores()),
      ctx.attempt("cargos", () => ctx.positions()),
      ctx.attempt("empresas", () =>
        ctx.read({ table: "collaborators", columns: "id,companies(company_name)", filters: [active] })),
      ctx.attempt("dependentes", () =>
        ctx.read({ table: "collaborator_dependents", columns: "id,collaborator_id" })),
      ctx.attempt("movimentacoes", () =>
        ctx.read({
          table: "collaborator_timeline_events",
          columns: "id,collaborator_id,event_type,from_value",
          filters: [
            { op: "in", column: "event_type", value: Object.keys(MOVES) },
            { op: "gte", column: "effective_date", value: monthFirst },
            { op: "lte", column: "effective_date", value: day },
          ],
        })),
    ]);

    const countActive = (test: (person: Person) => boolean) => people && people.filter(test).length;
    const teamOf = (names: Map<string, string>, id: unknown) => names.get(String(id)) ?? NO_TEAM;

    const hiredOn = people && hiredAndLeft &&
      [...people.map((p) => p.admission), ...hiredAndLeft.map((row) => parseDay(row.admission_date))]
        .flatMap((date) => (date ? [iso(date)] : []));
    const flow = people && leavers && hiredOn && movement(day, today, people, leavers, hiredOn);
    const leftSince = (from: string) =>
      leavers && leavers.filter((row) => String(row.termination_date) >= from && String(row.termination_date) <= day);
    const leftYear = leftSince(yearFirst);
    const exits = leftYear && leftYear.flatMap((row) => {
      const admission = parseDay(row.admission_date);
      const end = String(row.termination_date);
      return admission && iso(admission) <= end ? [{ early: end <= iso(addYears(admission, 1)) }] : [];
    });

    const births = people && people.flatMap((person) =>
      person.birth && iso(person.birth) <= day ? [{ person, birth: person.birth }] : []
    );
    const ages = births && births.map(({ birth }) => fullYears(birth, today));
    const birthdays = births && births.map(({ person, birth }) => {
      const thisYear = addYears(birth, today.y - birth.y);
      const date = iso(thisYear) >= day ? thisYear : addYears(birth, today.y + 1 - birth.y);
      return { name: person.name, date, days: daysBetween(today, date) };
    });

    const activeIds = people && new Set(people.map((person) => person.id));
    const gaps = people && withoutContractStore !== null && [
      ...[
        ...REQUIRED,
        ["Gênero", (p: Person) => !p.gender] as const,
        ["Chave Pix", (p: Person) => !p.pixKeyType] as const,
      ].map(([name, missing]) => ({ name, count: people.filter(missing).length })),
      { name: "Empresa contratante", count: withoutContractStore },
    ].sort((a, b) => b.count - a.count);
    // Sem valor anterior é preenchimento do cadastro, não mudança. Excluir um
    // setor grava "Mudou de time" em cada inativo dele: só ativos contam.
    const moved = activeIds && events && events.filter((row) =>
      activeIds.has(String(row.collaborator_id)) &&
      Object.values((row.from_value ?? {}) as Row).some((value) => value !== null)
    );

    return {
      metrics: {
        birthdaysNext7: birthdays && birthdays.filter(({ days }) => days <= 7).length,
        temporaryActive: countActive((p) => p.temporary),
        apprenticesActive: countActive((p) => p.apprentice),
        pcdActive: countActive((p) => p.disability),
        homeOfficeActive: countActive((p) => p.homeOffice),
        leadersActive: countActive((p) => p.leader),
        hired30Days,
        hiredYear: hiredOn && hiredOn.filter((date) => date >= yearFirst && date <= day).length,
        terminationsMonth: leftSince(monthFirst)?.length ?? null,
        terminationsYear: leftYear && leftYear.length,
        turnoverMonth: flow && flow.turnoverMonth,
        turnover12Months: flow && flow.turnover12Months,
        firstYearExits: exits && rate(exits.filter(({ early }) => early).length, exits.length),
        averageAge: ages && average(ages),
        dependentsTotal: activeIds && dependents &&
          dependents.filter((row) => activeIds.has(String(row.collaborator_id))).length,
        incompleteRecords: countActive((p) => REQUIRED.some(([, missing]) => missing(p))),
        portalAccess: people && rate(people.filter((p) => p.portal).length, people.length),
        missingPixKey: countActive((p) => !p.pixKeyType),
      },
      tables: {
        headcountByTeam: people && teams &&
          capped(tally(people.map((p) => teamOf(teams, p.teamId)), NO_TEAM), NO_TEAM, "Outros setores"),
        headcountByStore: people && stores &&
          capped(
            tally(people.map((p) => stores.get(String(p.storeId)) ?? NO_STORE), NO_STORE),
            NO_STORE,
            "Outras unidades",
          ),
        headcountByPosition: people && positions &&
          capped(
            tally(
              people.map((p) => positions.get(String(p.positionId))?.name ?? label(p.positionText, NO_POSITION)),
              NO_POSITION,
            ),
            NO_POSITION,
            "Outros cargos",
          ),
        headcountByRegime: people && tally(people.map((p) => REGIMES[p.regime ?? ""] ?? "Outros"), "Outros"),
        headcountByCompany: companies &&
          tally(companies.map((row) => label((row.companies as Row | null)?.company_name, "Empresa sem nome"))),
        headcountByTenure: people && tallyIn(
          TENURE_BANDS.map(([name]) => name),
          people.map(({ admission }) => {
            if (!admission || iso(admission) > day) return "Sem data válida";
            return TENURE_BANDS.find(([, max]) => max === Infinity || day <= iso(addYears(admission, max)))![0];
          }),
          "Sem data válida",
        ),
        headcountByAge: people && ages && tallyIn(
          AGE_BANDS.map(([name]) => name),
          [
            ...ages.map((age) => AGE_BANDS.find(([, max]) => age <= max)![0]),
            ...Array<string>(people.length - ages.length).fill("Não informado"),
          ],
          "Não informado",
        ),
        headcountByGender: people && tally(
          people.map((p) => (p.gender ? GENDERS[p.gender] ?? "Outros" : "Não informado")),
          "Não informado",
        ),
        movementByMonth: flow && flow.byMonth,
        leftByTeam: leftYear && teams &&
          mergeSmall(tally(leftYear.map((row) => teamOf(teams, row.team_id)), NO_TEAM), "count", 3, "Outros setores"),
        recordGaps: gaps || null,
        moves: moved && Object.entries(MOVES)
          .map(([type, name]) => ({ name, count: moved.filter((row) => row.event_type === type).length }))
          .sort((a, b) => b.count - a.count),
      },
      lists: ctx.includeNames && people && birthdays
        ? {
          newHires: people
            .flatMap(({ name, admission, teamId }) =>
              name && admission && iso(admission) >= monthFirst && iso(admission) <= day
                ? [{ name, day: admission.d, team: teams && teamOf(teams, teamId) }]
                : []
            )
            .sort((a, b) => a.day - b.day || byName(a.name, b.name)),
          birthdaysNext: birthdays
            .filter(({ name, days }) => name && days <= 30)
            .sort((a, b) => a.days - b.days || byName(a.name!, b.name!))
            .map(({ name, date }) => ({ name, day: date.d, month: date.m })),
        }
        : undefined,
    };
  },
};
