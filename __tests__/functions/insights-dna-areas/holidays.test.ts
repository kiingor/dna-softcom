import { describe, expect, it } from "vitest";
import { holidays } from "../../../supabase/functions/insights-dna/areas/holidays.ts";
import { COMPANY, type Db, OTHER_COMPANY, type Row, run, SECOND_COMPANY } from "./harness.ts";

const store = (id: string, extra: Row = {}): Row => ({ id, company_id: COMPANY, is_active: true, ...extra });
const holiday = (store_id: string, date: string, name: string, type = "national", extra: Row = {}): Row => ({
  id: `${store_id}-${date}`, company_id: COMPANY, store_id, date, name, type, ...extra,
});
const second = { company_id: SECOND_COMPANY };

// 4 unidades ativas: s1, s2 e s3 com cadastro, s4 sem nenhum.
const db: Db = {
  stores: [
    store("s1"), store("s2"), store("s3", second), store("s4"),
    store("fechada", { is_active: false }), store("fora", { company_id: OTHER_COMPANY }),
  ],
  store_holidays: [
    ...["s1", "s2", "s3"].flatMap((id) => {
      const extra = id === "s3" ? second : {};
      return [
        holiday(id, "2026-12-25", id === "s2" ? "NATAL" : "Natal", id === "s1" ? "manual" : "national", extra),
        holiday(id, "2027-01-01", "Confraternização Universal", "national", extra),
      ];
    }),
    holiday("s1", "2026-12-21", "Aniversário da cidade", "municipal"),
    holiday("s2", "2026-12-08", "Padroeira", "municipal"),
    holiday("s2", "2026-12-20", "Domingo", "tipo_novo"),
    holiday("s3", "2027-03-18", "Dentro dos 90 dias", "state", second),
    holiday("s3", "2027-03-19", "Fora dos 90 dias", "state", second),
    holiday("fechada", "2026-12-18", "Só na fechada"),
    holiday("fora", "2026-12-18", "Outra empresa", "national", { company_id: OTHER_COMPANY }),
  ],
};
const options = { companyIds: [COMPANY, SECOND_COMPANY] };

describe("insights-dna: feriados", () => {
  it("conta pelas unidades ativas do grupo", async () => {
    const { metrics, tables } = await run(holidays, db, options);
    // 23 dias de semana em dezembro; s1 e s2 descontam 2, s3 desconta 1.
    expect(metrics).toEqual({ daysToNextHoliday: 7, businessDaysMonth: 21, storesWithoutHolidays: 1 });
    expect(tables.holidays).toEqual([
      { day: "2026-12-20", name: "Domingo", kind: "Outro", stores: 1, totalStores: 4 },
      { day: "2026-12-21", name: "Aniversário da cidade", kind: "Municipal", stores: 1, totalStores: 4 },
      { day: "2026-12-25", name: "Natal", kind: "Nacional", stores: 3, totalStores: 4 },
      { day: "2027-01-01", name: "Confraternização Universal", kind: "Nacional", stores: 3, totalStores: 4 },
      { day: "2027-03-18", name: "Dentro dos 90 dias", kind: "Estadual", stores: 1, totalStores: 4 },
    ]);
  });

  it("feriado hoje é zero dias; metade das unidades não é maioria", async () => {
    const half: Db = { stores: [store("s1"), store("s2")], store_holidays: [holiday("s1", "2026-12-18", "Meio")] };
    expect((await run(holidays, half)).metrics).toMatchObject({ daysToNextHoliday: null, storesWithoutHolidays: 1 });
    half.store_holidays.push(holiday("s2", "2026-12-18", "Outro nome"));
    expect((await run(holidays, half)).metrics.daysToNextHoliday).toBe(0);
  });

  it("empate nos dias úteis fica com o que desconta menos", async () => {
    const tie: Db = {
      stores: [store("s1"), store("s2")],
      store_holidays: [holiday("s1", "2026-12-25", "Natal"), holiday("s2", "2026-05-01", "Dia do Trabalho")],
    };
    expect((await run(holidays, tie)).metrics.businessDaysMonth).toBe(23);
  });

  it("sem cadastro ou com falha não inventa número", async () => {
    const bare = await run(holidays, { stores: [store("s1")] });
    expect(bare.metrics).toEqual({ daysToNextHoliday: null, businessDaysMonth: null, storesWithoutHolidays: 1 });
    expect(bare.tables.holidays).toEqual([]);
    const nothing = { daysToNextHoliday: null, businessDaysMonth: null, storesWithoutHolidays: null };
    expect((await run(holidays, {})).metrics).toEqual(nothing);
    for (const table of ["stores", "store_holidays"]) {
      const failed = await run(holidays, db, { ...options, fail: [table] });
      expect(failed.metrics).toEqual(nothing);
      expect(failed.tables.holidays).toBeNull();
    }
  });
});
