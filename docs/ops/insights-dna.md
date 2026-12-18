# insights-dna — leitura agregada para o Softcom Insights

Edge Function de **só leitura** que entrega ao Softcom Insights os indicadores de
pessoas do DNA (contrato v1). Código em `supabase/functions/insights-dna/`, sem
dependência de `_shared` e sem migration.

> Este guia é para o operador. A ativação em produção exige autorização do Filipe.

## 1. Contrato v1

```
GET https://<api>/functions/v1/insights-dna
Authorization: Bearer <credencial dedicada e opaca do Insights>
X-Insights-Lists: 1          (opcional; só vale com INSIGHTS_DNA_LISTS=true)
```

Resposta `200` (`Cache-Control: no-store, private`). Os números abaixo são de exemplo:

```json
{
  "schema": 1,
  "generatedAt": "2026-12-18T15:00:00.000Z",
  "day": "2026-12-18",
  "metrics": {
    "active": 7, "onVacation": 2, "upcomingVacation": 1,
    "birthdaysToday": 1, "birthdaysMonth": 2,
    "anniversariesToday": 1, "anniversariesMonth": 2,
    "averageTenureMonths": 24.3, "hiredMonth": 1
  },
  "lists": null
}
```

Com listas liberadas, `lists` vira:

```json
{
  "vacations": [{ "name": "Ana" }],
  "birthdays": [{ "name": "Ana", "day": 18 }],
  "anniversaries": [{ "name": "Carla", "day": 18, "years": 5 }]
}
```

| Situação | Status | Corpo |
|---|---|---|
| `OPTIONS` | 204 | vazio, `Allow: GET, OPTIONS`, **sem CORS** |
| Método diferente de GET | 405 | `{"error":"method_not_allowed"}` |
| Sem credencial ou credencial errada | 401 | `{"error":"unauthorized"}` |
| Configuração ausente ou inválida, ou leitura falhou | 503 | `{"error":"unavailable"}` |

- `generatedAt`: instante UTC em que os dados foram lidos do banco. Dentro do
  TTL do cache, pedidos seguintes devolvem o mesmo valor.
- `day`: data civil em `America/Sao_Paulo`.
- Query string, corpo e outros headers são **ignorados**. O cliente não escolhe
  empresa, período nem filtro.
- Sem CORS de propósito: a credencial fica no **servidor** do Insights. A TV
  nunca chama esta função nem guarda o token.

## 2. Regras de cálculo

Tudo é calculado sobre o escopo configurado (ver §4), somando as empresas do grupo.

| Métrica | Regra |
|---|---|
| `active` | Colaboradores com `status = 'ativo'`, todos os regimes (CLT, PJ, estagiário) |
| `onVacation` | Ativos **distintos** com férias confirmadas cobrindo hoje (`start_date ≤ hoje ≤ end_date`, inclusivo) |
| `upcomingVacation` | Ativos distintos com início confirmado de amanhã até hoje + 30 dias |
| `birthdaysToday` / `birthdaysMonth` | Ativos com aniversário hoje / no mês corrente (o mês inteiro) |
| `anniversariesToday` / `anniversariesMonth` | Ativos que completam **≥ 1 ano** de casa hoje / no mês corrente |
| `averageTenureMonths` | Média, **por pessoa**, dos meses completos de casa dos ativos já admitidos, com 1 casa decimal. Fica `null` se ninguém tem admissão |
| `hiredMonth` | Ativos admitidos do dia 1 do mês até hoje |

- **Férias confirmadas** = `vacation_requests.status` em `approved` (agendada)
  ou `in_progress` (em gozo), como no calendário e na coluna Situação da tela de
  Férias. `pending`, `rejected`, `cancelled` e `completed` (encerrada
  manualmente pelo RH) ficam fora. O período de gozo que vem da agenda
  (`vacation_periods.gozo_*`) **não** é usado, porque não tem estado de
  confirmação.
- Se a leitura de férias falhar, `onVacation` e `upcomingVacation` vêm `null`,
  `lists.vacations` vem `[]`, o resto é entregue e a resposta **não** fica em cache.
- 29/02: em ano não bissexto, aniversário e tempo de casa caem em 28/02.
- Admissão futura não entra em média, admissões do mês nem aniversário de casa.
- Datas inválidas no cadastro são ignoradas só na métrica afetada. A pessoa
  continua contada em `active`.
- A média do grupo considera cada cadastro ativo com admissão válida até hoje.
  Cada cadastro tem o mesmo peso, independentemente do tamanho da empresa.

### Listas

- Só saem com **as duas travas**: `INSIGHTS_DNA_LISTS=true` no produtor **e**
  `X-Insights-Lists: 1` no pedido. Caso contrário, `lists: null`, e a consulta
  nem lê a coluna `name`.
- `vacations`: quem está de férias hoje. `birthdays` e `anniversaries`: o mês
  corrente, incluindo quem está de férias.
- Cada item traz só o **primeiro nome** (primeiro termo, sem sobrenome, até 40
  caracteres). Não traz ano de nascimento, id, salário, empresa ou outro dado.
- `day` é o dia (1..31) no mês corrente. `years` é o número de anos completos
  no aniversário de casa deste mês.
- Cada lista tem no máximo **500** itens, ordenados por dia e nome (`vacations`
  por nome). As métricas sempre contam todos.

## 3. Segurança

- **Credencial dedicada.** O produtor guarda só o digest SHA-256 (hex) do
  segredo em `INSIGHTS_DNA_TOKEN_SHA256`, e a comparação é em tempo constante.
  O token tem de 32 a 512 caracteres ASCII visíveis.
- **Não reaproveita chave.** Se o digest configurado for o de uma chave que o
  projeto já usa (`SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY`,
  `SOFTHOUSE_API_KEY`, que é a chave de escrita da API externa, segredos PIX,
  MFA, Evolution, Resend e outros listados em `FORBIDDEN_TOKEN_SOURCES` no
  `handler.ts`), a função responde 503 para tudo.
- **Falha fechada.** Sem digest válido, sem escopo, com escopo ambíguo ou
  inválido, com empresa do escopo inexistente no banco ou com erro de leitura:
  503 sem dado.
- **Só leitura e escopo no banco.** Consultas `SELECT` com colunas fixas e
  `company_id in (<escopo>)` aplicados pelo PostgREST. Por isso não há
  migration. A chave de serviço do runtime só é usada dentro da função para
  essas consultas e nunca é aceita como credencial de entrada.
- **Paginação limitada.** Páginas de 500 linhas, no máximo 20 idas e 5.000
  linhas por consulta. Com `count=exact`, se o total passar do teto, a função
  falha antes de ler o resto, sem entregar total truncado. Se o servidor cortar
  a página (`max-rows` menor que 500), a leitura continua do ponto certo. Toda a
  leitura tem prazo de 8 s.
- **Cache.** Fica em memória, por isolate, com TTL padrão de 300 s (máximo
  3.600). A chave é dia + escopo + com/sem listas. Nada atravessa a virada do
  dia em São Paulo, e o cache guarda no máximo 4 entradas. Pedidos simultâneos
  compartilham a mesma leitura, e falha não fica em cache.
- **Logs.** Uma linha JSON com `fn`, `event`, `code` e, quando houver,
  `pgCode`. O log nunca leva token, nome, data, id, empresa ou texto vindo do
  banco. Só falhas e configuração inválida são registradas.

## 4. Configuração

| Variável | Obrigatória | Valor |
|---|---|---|
| `INSIGHTS_DNA_TOKEN_SHA256` | sim | 64 hex: SHA-256 do token dedicado |
| `INSIGHTS_DNA_COMPANY_ID` | uma das duas | UUID de **uma** empresa |
| `INSIGHTS_DNA_COMPANY_IDS` | uma das duas | Grupo: UUIDs separados por vírgula, até 20, sem curinga, sem repetição, sem item vazio |
| `INSIGHTS_DNA_LISTS` | não | `true` libera listas; qualquer outro valor (ou ausência) desliga |
| `INSIGHTS_DNA_CACHE_TTL_SECONDS` | não | 0..3600 (padrão 300; 0 desliga o cache, mantendo a coalescência) |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | runtime | Já existem no edge-runtime |

Preencher `INSIGHTS_DNA_COMPANY_ID` **e** `INSIGHTS_DNA_COMPANY_IDS` ao mesmo
tempo é erro (503). Para consolidar o grupo Softcom, use só
`INSIGHTS_DNA_COMPANY_IDS` com os ids dos CNPJs do grupo. Empresa de fora da
lista nunca entra na conta. A configuração leva só UUIDs, sem nome, CNPJ ou
dado pessoal.

Identifique a matriz e as empresas vinculadas em `public.companies`. Confira o
escopo aprovado antes de preencher a lista no servidor. Atualize-a ao incluir
um CNPJ. Não envie os identificadores para a TV, chat, ticket ou logs.

## 5. Gerar a credencial

Use um gerenciador de segredos ou o provisionador do Insights para gerar 32 bytes
aleatórios e codificá-los em base64url. Guarde a credencial original apenas no
servidor consumidor, em arquivo privado ou cofre, fora do Git. Envie para o
produtor apenas o SHA-256 dos bytes UTF-8 da credencial, sem quebra de linha
nem prefixo `Bearer `, por um canal autenticado. Mantenha o digest fora de
logs, da linha de comando e do histórico.

## 6. Ativação no Supabase hospedado pela Softcom

O gateway encaminha `/functions/v1/insights-dna` para o dispatcher em
`volumes/functions/main/index.ts` no diretório do Compose. Esse arquivo fica
fora do repositório (SEGURANCA.md §10.6). O `verify_jwt = false` do
`supabase/config.toml` por si só não altera esse dispatcher.

1. Verifique a versão e a saúde do runtime, o caminho do volume e os arquivos
   Compose ativos. Registre a revisão atual e prepare a reversão das duas linhas
   de configuração. Preserve os arquivos de segredos das outras funções.
2. Publique apenas os cinco arquivos TypeScript de
   `supabase/functions/insights-dna/` em `volumes/functions/insights-dna/`.
   A função não requer `_shared`, alterações de esquema ou publicação do frontend.
3. Registre o arquivo dedicado `./insights-dna.runtime.env` no `env_file` do
   serviço `functions`. Restrinja o arquivo ao operador (modo 0600). Preencha
   o digest, a lista de empresas e a permissão de listas da §4. Somente ative
   as listas quando estiverem autorizadas para as telas de destino.
4. Inclua exclusivamente `"insights-dna"` em `FUNCTIONS_PUBLICAS` no dispatcher.
   O Bearer opaco será autenticado pela própria função. As demais rotas mantêm
   as mesmas regras de JWT.
5. Confira com `docker compose --dry-run` que só o serviço de funções será
   recriado. Use os mesmos arquivos Compose da instalação para executar
   `up -d --no-deps --no-build --pull never --wait functions`. Confirme a saúde.
6. Valide por HTTPS o GET sem credencial e com credencial inválida (401). Pelo
   servidor do Insights, confirme status 200, contrato v1, dia vigente, totais
   e ausência de listas sem o cabeçalho. Com as listas habilitadas, confirme
   o formato dos itens sem registrar a resposta nem expor nomes.

## 7. Rotação, corte e reversão

- Para rotacionar, gere uma nova credencial, atualize o digest do produtor e
  recrie o serviço de funções. Troque a credencial no consumidor e valide o GET.
- Para suspender, retire o digest e recrie o serviço. A função retornará 503.
- Para reverter, remova somente a entrada de `FUNCTIONS_PUBLICAS` e a referência
  ao arquivo dedicado, restaure a revisão anterior da função quando houver e
  recrie apenas `functions`. Confira a saúde do gateway e o bloqueio da rota.
  Não há migração a desfazer.

## 8. Testes locais

Dados 100% sintéticos, sem banco real e sem `.env`:

```bash
npx vitest run __tests__/functions/insights-dna.test.ts
npx deno test --allow-net=127.0.0.1 --allow-env --allow-read --allow-import \
  __tests__/deno/insights_dna_runtime_test.ts
npx deno check supabase/functions/insights-dna/index.ts
```

O teste Deno carrega o `index.ts` verdadeiro, com supabase-js do esm.sh, contra
um PostgREST falso em `127.0.0.1`. Ele cobre:

- credencial errada e chave de escrita (401);
- escopo de duas empresas com uma terceira de fora;
- `max-rows` do servidor menor que a página;
- coalescência de 10 pedidos simultâneos;
- cache segregado com e sem listas;
- falha parcial de férias sem texto do banco no log;
- escopo ambíguo e curinga (503).

## 9. Limitações conhecidas

- O cache vive em cada isolate. Se o edge-runtime reciclar o worker, a próxima
  chamada relê o banco. Não há cache compartilhado.
- A contagem é por cadastro (`collaborators.id`). Quem tiver dois cadastros
  ativos em CNPJs diferentes do grupo conta duas vezes: a função não lê CPF
  para deduplicar.
- Férias lançadas só na agenda (gozo sincronizado em `vacation_periods`), sem
  pedido aprovado no DNA, não aparecem.
- Endurecimento possível no futuro: trocar a chave de serviço por um papel de
  banco só de leitura com RPC agregada. Isso exige migration e credencial nova
  no runtime.
