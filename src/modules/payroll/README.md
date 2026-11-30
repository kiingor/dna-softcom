# `payroll/` — Folha (Controle, NÃO Cálculo)

**Fase 4** (2-3 semanas no plano).

## Princípio não-negociável

> **Não calculamos folha CLT.** Nada de INSS, IRRF, FGTS, encargos, eSocial. Cálculo CLT = projeto de 9-15 meses, fora do escopo.

O que fazemos: **controle de lançamentos** + **exportação organizada pro contador** que faz o cálculo.

## Escopo

Cada CNPJ tem o próprio fechamento de folha. Lançamentos são alimentados ao longo do mês (alguns automatizados, outros manuais), e no fechamento exportamos o pacote pro escritório contábil.

## Tabelas

- `payroll_periods` — um período por (CNPJ × mês). Status: aberto/fechado/exportado.
- `payroll_entries` — lançamentos do período (referência a colaborador + tipo + valor + observação)
- `payroll_alerts` — alertas pendentes que precisam atenção do RH (atraso, divergência, falta de aprovação)

## Tipos de lançamento (v1)

| Tipo | Origem | Quem cria |
|---|---|---|
| Salário base | Cadastro do colaborador | Automático |
| Hora extra | Manual ou integração ponto | RH/Gestor |
| Falta | Manual | RH/Gestor |
| Atestado | Manual | RH |
| Benefício (VR/VA) | Cadastro de benefícios | Automático |
| Adiantamento | Manual | RH |
| Bonificação | Manual | Gestor (com aprovação) |
| Desconto | Manual | RH (com justificativa) |

## Funcionalidades v1

- Listagem de períodos por CNPJ
- CRUD de lançamentos no período aberto
- Alertas: colaborador sem lançamento, divergência de valor, falta sem atestado
- Fechamento de período (vira read-only)
- Exportação Excel por regime/CNPJ pro contador
- Histórico de exportações (quem, quando, hash do arquivo)

## Diferenciação por regime

| | CLT | PJ | Estagiário |
|---|---|---|---|
| Salário | Base + HE + faltas + benefícios | Valor NF mensal | Bolsa + recesso |
| Lançamentos | Todos | NF + reembolso | Bolsa + auxílio |
| Exportação | Por regime separado | Por regime separado | Por regime separado |

## Edge Functions

- `payroll-export` — gera Excel do período pro contador (formato negociado)

## Relatórios por PDV

A tela **Relatórios** reúne os lançamentos da empresa e competência selecionadas
numa tabela por PDV e tipo de pagamento, acima do extrato por colaborador.
Salário base, FGTS, Agregado (`carro_agregado`), Custo setor (`bonificacao`) e
Gratificação são colunas permanentes. Outros tipos aparecem quando têm lançamentos
nos filtros atuais; valores ausentes aparecem como zero.

O agrupamento e o filtro usam primeiro o PDV do lançamento (`store_id`), com o PDV
atual do colaborador como alternativa para registros sem essa informação.
Lançamentos sem nenhum vínculo aparecem em **Sem PDV**. Os filtros de competência,
PDV e colaborador também se aplicam aos totais e às exportações.

Os totais seguem a classificação do módulo: líquido = proventos − descontos;
custo total = proventos + FGTS, com custo setor já incluído nos proventos.
Estornos compensam os respectivos tipos. O resumo usa valores já lançados, sem
recalcular encargos. Excel inclui a aba **Resumo por PDV** e PDF começa com a mesma
tabela, em paisagem, antes dos extratos individuais.

## Pagamentos e férias programadas

O pagamento mensal soma salário base, gratificação, veículo (`carro_agregado`),
salário-família, periculosidade e demais proventos pagáveis, incluindo o recibo de
férias programado para a competência. Apenas custo setor (`bonificacao` fora do
recibo) fica separado. Os impostos já calculados do mês e das férias são
descontados uma vez, com os componentes discriminados no detalhe.

Ao abrir ou repopular, férias aprovadas pendentes são incluídas sem duplicação.
Vale a competência escolhida no adiantamento ou, quando não informada, o mês do
gozo. O snapshot aprovado preserva o valor; solicitações antigas sem snapshot
consideram também a gratificação e a bonificação cadastradas.

Folhas já aprovadas usam os pagamentos congelados pelo servidor, preservando
valores, favorecidos e agrupamento anteriores. Se a consulta falhar ou não houver
pagamentos aprovados, a aba informa essa situação sem exibir uma simulação local
como valor autorizado. As migrations
`20260908160000_consolidate_payroll_payments.sql` e
`20260908160100_reclassify_vehicle_entries.sql` devem ser aplicadas antes da
publicação do frontend. A segunda corrige bonificações explicitamente descritas
como veículo nas folhas editáveis sem pagamentos/congelamento e na ficha fixa;
não recalcula encargos. Seus identificadores são guardados em tabela privada
para rollback. Ambas incluem o SQL de reversão comentado.

Na VPS, o frontend é publicado pelo serviço `web` de `deploy/frontend.yml`, com
as variáveis de `deploy/frontend.env` do servidor. A API de produção é
`https://api.dnasoftcom.com`; a configuração local do antigo Supabase Cloud não
deve ser usada nesse build. Preserve os ajustes de produção: salário retroativo
vem após salário base na mescla. Visualizar e executar pagamentos exigem as
permissões explícitas dos respectivos módulos, inclusive para `admin_gc`.

Após `20260928193000_refresh_unpaid_payroll_on_approval.sql`, a reaprovação
materializa os lançamentos atuais dos pagamentos pendentes, incluindo avulsos e
remoções manuais de descontos. A aprovação não recalcula tabelas de encargos.
Pagamentos já realizados ou com tentativa PIX não falha mantêm o snapshot
inteiro; isso não impede corrigir os demais pagamentos da competência. Mensal
mais férias formam um grupo protegido; custo setor continua independente.
Componentes já pagos não reaparecem sob uma nova âncora. Tentativas recusadas
preservam o histórico, e linhas pendentes existentes mantêm sua identidade.
O builder e a marcação manual usam o mesmo lock por lançamento da abertura de
PIX, inclusive quando ainda não há uma linha em `payroll_payments`.
Não há atualização de competências existentes na migration; correções em uma
folha já aprovada exigem operação específica e comparação dos pagamentos.
As assinaturas públicas permanecem iguais, sem mudança nos tipos do cliente.

O PIX das linhas pendentes acompanha alterações de chave/CPF no cadastro após
`20260928180000_sync_pending_payroll_pix.sql`. Somente chave, tipo e normalização
são atualizados, com a auditoria existente; valores e nome/documento aprovado
continuam congelados. Linhas pagas, arquivadas ou com qualquer tentativa PIX
não falha preservam seu destino, inclusive tentativas `created` com código 2FA.
Quando a tentativa falha ou um pagamento manual é desmarcado, a linha disponível
recebe o PIX atual. A tela invalida o cache ao salvar o cadastro/cancelar uma
tentativa e consulta novamente a cada 30 segundos enquanto estiver visível.
Não há atualização global de chaves históricas na migration.

Validação: `npm test -- src/modules/payroll src/lib/payroll`. Os testes com
PGlite executam as funções SQL e comparam os valores com o agrupamento do
frontend, além de verificar reclassificação e rollback, sem acessar produção.

### 13º Salário na folha

O tipo `decimo_terceiro` (migration `20261130180000_folha_decimo_terceiro.sql`) paga o
13º pela folha da competência:

- Cada lançamento vira um pagamento próprio (linha avulsa, PIX separado), fora do
  pagamento mensal.
- O valor lançado é o **líquido** calculado pela contabilidade (tributação exclusiva
  do 13º), sem recálculo. O tipo fica fora das bases de INSS/IRPF do mês.
- O tipo não entra no arquivo mensal exportado para a contabilidade.

Quando a folha já foi paga, a Diretoria a devolve para rascunho, os lançamentos entram
e RH e Diretoria reaprovam. A reaprovação mantém os pagamentos já feitos e cria apenas
as linhas novas.

### Retenção mensal de IRPF

O cálculo em `src/lib/payroll/cltCalc.ts` e seu espelho Deno
`supabase/functions/_shared/clt-calc.ts` comparam INSS + dependentes com o
**desconto simplificado mensal de R$ 607,20**, usando a maior dedução sem somar
os regimes. Após a redução de 2026, retenções mensais de até R$ 10,00 são
zeradas. A base do redutor continua sendo o rendimento tributável bruto.

Fontes: [Receita Federal — tabelas de 2026](https://www.gov.br/receitafederal/pt-br/assuntos/meu-imposto-de-renda/tabelas/2026),
[exemplos da Receita](https://www.gov.br/receitafederal/pt-br/assuntos/meu-imposto-de-renda/tabelas/exemplos-de-aplicacao-da-lei-15-270-2025)
e [Lei 9.430/1996, art. 67](https://www.planalto.gov.br/ccivil_03/leis/l9430compilada.htm).

`applyMonthlyRules` permite separar a dedução/dispensa mensal do redutor. Por
compatibilidade, o padrão acompanha `applyRedutor`; os fluxos separados que
já passam `false` permanecem como estavam. Não há recálculo automático de
folhas aprovadas: correções históricas exigem revisão e atualização específica.
Testes cobrem o limite de retenção inclusivo, deduções mais favoráveis,
exemplo oficial, proventos adicionais e paridade frontend/Deno.
