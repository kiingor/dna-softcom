// Áreas do insights-dna. Cada arquivo declara as chaves que devolve; a chave
// nova precisa existir também no Softcom Insights (server/dados/dna.mjs).

import { absences } from "./absences.ts";
import { admissions } from "./admissions.ts";
import { exams } from "./exams.ts";
import { general } from "./general.ts";
import { hiring } from "./hiring.ts";
import { holidays } from "./holidays.ts";
import { journey } from "./journey.ts";
import { payroll } from "./payroll.ts";
import { people } from "./people.ts";
import { system } from "./system.ts";
import { vacations } from "./vacations.ts";
import type { Area } from "./types.ts";

export const AREAS: readonly Area[] = [
  exams,
  vacations,
  absences,
  people,
  hiring,
  admissions,
  payroll,
  journey,
  holidays,
  system,
  general,
];
