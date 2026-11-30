import * as XLSX from "xlsx";
import { afterEach, describe, expect, it, vi } from "vitest";
import { exportPayrollExcel } from "./payroll-export.service";
import type { PayrollPeriod } from "../types";

vi.mock("xlsx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("xlsx")>();
  return { ...actual, writeFile: vi.fn() };
});

const period = { id: "period-1", reference_month: "2026-11-01" } as PayrollPeriod;
const collaborator = { id: "collab-1", name: "Pessoa Fictícia", cpf: "00000000000", regime: "clt" };

function entry(type: string, value: number) {
  return { id: `${type}-${value}`, type, value, collaborator } as unknown as Parameters<
    typeof exportPayrollExcel
  >[0]["entries"][number];
}

afterEach(() => {
  vi.mocked(XLSX.writeFile).mockClear();
});

describe("exportPayrollExcel", () => {
  it("deixa o 13º fora do arquivo mensal da contabilidade", () => {
    const count = exportPayrollExcel({
      period,
      companyName: "Empresa",
      entries: [entry("salario_base", 3000), entry("inss", 250), entry("decimo_terceiro", 2750.1)],
    });

    expect(count).toBe(1);
    const workbook = vi.mocked(XLSX.writeFile).mock.calls[0][0];
    const rows = XLSX.utils.sheet_to_json<unknown[]>(workbook.Sheets[workbook.SheetNames[0]], { header: 1 });
    const flat = rows.flat().map(String);
    expect(flat).not.toContain("13º Salário");
    expect(flat).not.toContain("2750.1");
    expect(flat).toContain("3000");
  });

  it("não gera arquivo quando a folha só tem 13º", () => {
    const count = exportPayrollExcel({
      period,
      companyName: "Empresa",
      entries: [entry("decimo_terceiro", 2750.1)],
    });

    expect(count).toBe(0);
    expect(XLSX.writeFile).not.toHaveBeenCalled();
  });
});
