import {
  type Area,
  type AreaContext,
  type AreaResult,
  daysBetween,
  firstOfMonth,
  groupBy,
  label,
  lastOfMonth,
  monthStart,
  parseDay,
  shift,
} from "./types.ts";

const KINDS: Record<string, string> = {
  national: "Nacional",
  state: "Estadual",
  municipal: "Municipal",
  manual: "Manual",
};

/** Feriados das unidades ativas, de 1º de janeiro até o fim do ano ou 90 dias à frente. */
export async function loadHolidays(ctx: AreaContext) {
  const yearEnd = `${ctx.today.y}-12-31`;
  const ahead = shift(ctx.today, 90);
  const [stores, all] = await Promise.all([
    ctx.read({ table: "stores", columns: "id", filters: [{ op: "eq", column: "is_active", value: "true" }] }),
    ctx.read({
      table: "store_holidays",
      columns: "store_id,date,name,type",
      filters: [
        { op: "gte", column: "date", value: `${ctx.today.y}-01-01` },
        { op: "lte", column: "date", value: ahead > yearEnd ? ahead : yearEnd },
      ],
    }),
  ]);
  const active = new Set(stores.map((row) => String(row.id)));
  const rows = all
    .map((row) => ({
      store: String(row.store_id),
      day: String(row.date),
      name: label(row.name, "Feriado"),
      kind: KINDS[String(row.type)] ?? "Outro",
    }))
    .filter((row) => active.has(row.store));
  const days = [...new Set(rows.map((row) => row.day))].filter((day) => day >= ctx.day).sort();
  return { active, rows, days };
}

const isWeekday = (day: string): boolean => {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  return weekday > 0 && weekday < 6;
};

export const holidays: Area = {
  name: "holidays",
  metrics: [
    "daysToNextHoliday",
    "businessDaysMonth",
    "storesWithoutHolidays",
  ],
  tables: [
    "holidays",
  ],
  lists: [],
  async load(ctx): Promise<AreaResult> {
    const { active, rows, days } = await loadHolidays(ctx);
    if (!active.size) return { metrics: {}, tables: { holidays: [] } };

    // Um feriado por unidade e dia: a mesma data pode ter nomes diferentes.
    const upcoming = days.filter((day) => day <= shift(ctx.today, 90)).flatMap((day) =>
      groupBy(
        rows.filter((row) => row.day === day),
        (row) => row.name,
        (row) => ({ stores: 1, [row.kind]: 1 }),
        "stores",
      ).map(({ name, stores, ...kinds }) => ({
        day,
        name,
        kind: Object.entries(kinds).sort((a, b) => Number(b[1]) - Number(a[1]))[0][0],
        stores,
        totalStores: active.size,
      }))
    );

    const next = parseDay(
      days.find((day) => 2 * rows.filter((row) => row.day === day).length > active.size),
    );

    // Feriados em dia de semana do mês, por unidade com cadastro no ano. Quem
    // não cadastrou nenhum não entra: não dá para saber os dias úteis dela.
    const first = firstOfMonth(ctx.today);
    const last = lastOfMonth(ctx.today);
    const off = new Map<string, number>();
    for (const { store, day } of rows) {
      if (day > `${ctx.today.y}-12-31`) continue;
      const counts = day >= first && day <= last && isWeekday(day);
      off.set(store, (off.get(store) ?? 0) + Number(counts));
    }
    const weekdays = Array.from({ length: Number(last.slice(8)) }, (_, i) => shift(monthStart(ctx.today, 0), i))
      .filter(isWeekday).length;
    // O valor mais comum entre elas; no empate, o que desconta menos.
    const [common] = groupBy(off.values(), String, () => ({ stores: 1 }), "stores");

    return {
      metrics: {
        daysToNextHoliday: next && daysBetween(ctx.today, next),
        businessDaysMonth: common ? weekdays - Number(common.name) : null,
        storesWithoutHolidays: active.size - off.size,
      },
      tables: { holidays: upcoming },
    };
  },
};
