// Edge Function: insights-dna — leitura agregada para o Softcom Insights (contrato v1)
//
// GET /functions/v1/insights-dna
//   Authorization: Bearer <credencial dedicada e opaca do Insights>
//   X-Insights-Lists: 1   (opcional; só vale com INSIGHTS_DNA_LISTS=true)
//
// Devolve {schema:1, generatedAt, day, metrics, tables, lists}. Só leitura: a função não
// grava nada, não aceita filtro externo (query string e corpo são ignorados) e
// lê só as empresas de INSIGHTS_DNA_COMPANY_ID ou INSIGHTS_DNA_COMPANY_IDS no
// banco. Isolada: não importa nada de _shared.
//
// PÚBLICA no gateway (sem JWT do Supabase): verify_jwt=false no config.toml e,
// na VPS, o nome precisa entrar em FUNCTIONS_PUBLICAS do dispatcher main. A
// tranca é o digest SHA-256 da credencial dedicada (INSIGHTS_DNA_TOKEN_SHA256),
// comparado em tempo constante. Sem ele, ou sem escopo válido, responde 503.
//
// Secrets: INSIGHTS_DNA_TOKEN_SHA256, INSIGHTS_DNA_COMPANY_ID ou INSIGHTS_DNA_COMPANY_IDS,
//          INSIGHTS_DNA_LISTS (opcional), INSIGHTS_DNA_CACHE_TTL_SECONDS (opcional)
// Runtime: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (só para SELECT nesta função;
//          a credencial do Insights nunca pode ser essa chave nem outra do projeto)
//
// Guia de configuração e ativação: docs/ops/insights-dna.md

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.0";
import { createInsightsHandler } from "./handler.ts";
import { createPostgrestPageFetcher, type PostgrestClientLike } from "./source.ts";

const handler = createInsightsHandler({
  env: (name) => Deno.env.get(name) ?? undefined,
  createFetcher: (supabaseUrl, serviceRoleKey) => {
    const client = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
      global: { headers: { "X-Client-Info": "insights-dna/1" } },
    });
    return createPostgrestPageFetcher(client as unknown as PostgrestClientLike);
  },
});

Deno.serve(handler);
