# insights-dna — números e quebras das áreas

Complemento do [guia da função](insights-dna.md). As telas do DNA são a referência de
cada regra. As chaves, os tipos e as colunas estão em
`__tests__/fixtures/insights-dna-contract.json`.

Regras que valem para todas as áreas:

- **Exame, atestado e afastamento nunca saem ligados a uma pessoa.** As listas não
  citam nenhum deles. As contagens de exame por setor, por unidade, de recém-admitidos
  e de admissões em andamento só saem para grupos de pelo menos 5 pessoas em que nem
  todas estejam na conta.
- **Texto cadastrado** (setor, cargo, vaga, campanha) com e-mail, link, número longo
  ou valor em dinheiro (`$`, "reais" ou número como `1.800,00`) sai com o texto
  reserva, como "Vaga sem título".
- **Listas** só trazem quem tem primeiro nome legível. O total do número não muda.

### Exames ocupacionais (`areas/exams.ts`)

| Número | O que é |
|---|---|
| `examsDuePeople` | Colaboradores com exame pendente. Exame vencido ou que vence nos próximos 30 dias |
| `examsOverduePeople` | Colaboradores com exame vencido. Passaram da data limite sem fazer o exame |
| `examsOverdue` | Exames vencidos. Em aberto depois da data limite, inclusive agendados |
| `examsNext30` | Exames a vencer em 30 dias. Em aberto, com data limite de hoje até 30 dias |
| `examsPending` | Exames no prazo sem data marcada. O cartão Pendentes da tela Exames do DNA |
| `examsScheduled` | Exames agendados. No prazo e com data marcada |
| `examsScheduledNext7` | Exames marcados em 7 dias. Agendados de hoje até os próximos 7 dias |
| `examsDoneMonth` | Exames realizados no mês. Com data de realização neste mês |
| `examsDoneWithoutAso` | Exames sem ASO anexado. Realizados em 12 meses sem o documento no DNA |
| `examsCompliance` | Exames em dia (%). Ativos com exame registrado e nenhum vencido |
| `examsDoneOnTime` | Exames feitos no prazo (%). Realizados até a data limite nos últimos 12 meses |
| `examsNoneOpen` | Ativos sem exame programado. Sem nenhum exame em aberto no DNA |
| `examsNewHires` | Novos sem exame admissional. Admitidos há até 60 dias com o admissional em aberto |
| `examsAutoOverdue` | Admissionais automáticos vencidos. Criados sozinhos no cadastro; o RH deve conferir |

| Quebra | Conteúdo | Campos |
|---|---|---|
| `tables.examsByUrgency` | Exames em aberto por urgência (vencido, até 7 dias, 8 a 30 dias, mais de 30 dias). | `name`, `exams`, `people` |
| `tables.examsByType` | Exames em aberto por tipo. | `name`, `open`, `overdue` |
| `tables.examsByTeam` | Pessoas com exame pendente por setor. Setores com menos de 5 pessoas vêm juntos. | `name`, `due`, `overdue`, `active` |
| `tables.examsByStore` | Pessoas com exame pendente por unidade. Unidades com menos de 5 pessoas vêm juntas. | `name`, `due`, `overdue`, `active` |
| `tables.examsByMonth` | Exames realizados nos últimos 12 meses e a vencer nos próximos 12 (um mês por linha). | `month`, `done`, `due` |

- `examsNewHires` sai `null` com menos de 5 admitidos em 60 dias ou quando todos eles
  estão com o admissional em aberto.
- Em `examsByTeam` e `examsByStore`, o setor ou a unidade em que todos estão pendentes
  ou todos vencidos também vai para "Outros setores" ou "Outras unidades". Se nem assim
  sobrar um grupo de 5 pessoas com alguém fora da conta, a quebra sai `null`.

### Férias (`areas/vacations.ts`)

| Número | O que é |
|---|---|
| `vacationRequestsPending` | Férias aguardando aprovação. Pedidos de férias pendentes no DNA |
| `vacationReturning7` | Voltam de férias em 7 dias. Em férias hoje, com retorno nos próximos 7 dias |
| `vacationOverdue` | Férias vencidas. Ativos além do limite e sem férias marcadas |
| `vacationDueSoon` | Férias a vencer em 60 dias. Ativos perto do limite e sem férias marcadas |
| `vacationToClose` | Férias sem baixa. Já terminaram, mas seguem abertas no DNA |
| `vacationAwaitingPayroll` | Férias a lançar na folha. Aprovadas e ainda fora da folha |
| `vacationPaymentsDue15` | Férias a pagar em 15 dias. Com pagamento previsto de hoje até 15 dias |
| `vacationSoldDaysYear` | Dias de férias vendidos no ano. Abono das férias com início neste ano |

| Quebra | Conteúdo | Campos |
|---|---|---|
| `tables.vacationByMonth` | Férias confirmadas do mês atual aos próximos 11. | `month`, `people`, `starts` |
| `tables.vacationByTeam` | Férias de hoje e dos próximos 30 dias por setor. | `name`, `onVacation`, `upcoming`, `active` |
| `tables.vacationRequests` | Pedidos de férias com início neste ano, por situação. | `name`, `count` |
| `tables.vacationSituation` | Ativos por situação de férias, como na tela Férias do DNA. | `name`, `people` |
| `lists.vacationUpcoming` | Quem sai de férias nos próximos 30 dias (primeiro nome). | `name`, `start`, `end` |

Retorno, mês a mês, setor e próximas férias somam os pedidos confirmados e o gozo que
o RH lança no período, com a mesma regra da base. A baixa, o lançamento na folha, os
pagamentos e a situação seguem só os pedidos e os períodos, como na tela Férias.

### Ausências e afastamentos (`areas/absences.ts`)

| Número | O que é |
|---|---|
| `absencesMonth` | Ausências no mês. Ocorrências registradas no DNA até hoje |
| `absenceDaysMonth` | Dias de ausência no mês. Soma dos dias registrados, arredondada |
| `leavesToday` | Afastados hoje. Ativos com afastamento em aberto, só a contagem |
| `leavesReturning30` | Retornos de afastamento em 30 dias. Afastados hoje com fim previsto até 30 dias |
| `internshipsActive` | Estágios em vigor. Ativos com contrato de estágio válido hoje |
| `internshipsEnding60` | Estágios que terminam em 60 dias. Pelo último contrato de cada estagiário |
| `healthPlanPeople` | Colaboradores com plano de saúde. Ativos com plano registrado no DNA |
| `healthPlanCoverage` | Cobertura do plano de saúde (%). Ativos com plano registrado sobre o quadro |

| Quebra | Conteúdo | Campos |
|---|---|---|
| `tables.absencesByMonth` | Ausências registradas nos últimos 12 meses, sem motivo nem nome. | `month`, `count`, `days` |

### Quadro de pessoas (`areas/people.ts`)

| Número | O que é |
|---|---|
| `birthdaysNext7` | Aniversários em 7 dias. Ativos que fazem aniversário de hoje até 7 dias |
| `temporaryActive` | Avulsos ativos. Ativos marcados como avulsos no DNA |
| `apprenticesActive` | Jovens aprendizes. Ativos marcados como aprendizes |
| `pcdActive` | Pessoas com deficiência. Ativos marcados no DNA, só a contagem |
| `homeOfficeActive` | Em home office. Ativos marcados como home office |
| `leadersActive` | Lideranças. Ativos com papel de direção, liderança ou apoio |
| `hired30Days` | Novos nos últimos 30 dias. Admitidos em 30 dias, em qualquer situação |
| `hiredYear` | Admissões no ano. Ativos e desligados admitidos neste ano |
| `terminationsMonth` | Desligamentos no mês. Pela data registrada no DNA até hoje |
| `terminationsYear` | Desligamentos no ano. Pela data registrada no DNA até hoje |
| `turnoverMonth` | Turnover do mês (%). Média de entradas e saídas sobre o quadro médio |
| `turnover12Months` | Turnover em 12 meses (%). Média de entradas e saídas sobre o quadro médio |
| `firstYearExits` | Saídas no primeiro ano (%). Desligados no ano com até um ano de casa |
| `averageAge` | Idade média. Em anos completos, dos ativos com data registrada |
| `dependentsTotal` | Dependentes cadastrados. Dependentes dos ativos no DNA |
| `incompleteRecords` | Cadastros incompletos. Falta setor, cargo, unidade, admissão ou nascimento |
| `portalAccess` | Com acesso ao portal (%). Ativos com usuário criado no portal do DNA |
| `missingPixKey` | Ativos sem chave Pix. Só a contagem de quem falta cadastrar |

| Quebra | Conteúdo | Campos |
|---|---|---|
| `tables.headcountByTeam` | Ativos por setor. | `name`, `count` |
| `tables.headcountByStore` | Ativos por unidade de trabalho. | `name`, `count` |
| `tables.headcountByPosition` | Ativos por cargo. | `name`, `count` |
| `tables.headcountByRegime` | Ativos por regime (CLT, PJ, estagiário). | `name`, `count` |
| `tables.headcountByCompany` | Ativos por empresa do grupo. | `name`, `count` |
| `tables.headcountByTenure` | Ativos por faixa de tempo de casa. | `name`, `count` |
| `tables.headcountByAge` | Ativos por faixa de idade. | `name`, `count` |
| `tables.headcountByGender` | Ativos por gênero registrado. | `name`, `count` |
| `tables.movementByMonth` | Admissões, desligamentos e quadro dos últimos 12 meses. O quadro passado é reconstruído. | `month`, `hired`, `left`, `balance`, `headcount` |
| `tables.leftByTeam` | Desligamentos do ano por setor. Setores com uma ou duas saídas vêm juntos. | `name`, `count` |
| `tables.recordGaps` | O que falta no cadastro dos ativos. A mesma pessoa pode faltar em mais de uma linha. | `name`, `count` |
| `tables.moves` | Movimentações internas do mês, por tipo. | `name`, `count` |
| `lists.newHires` | Admitidos neste mês (primeiro nome). | `name`, `day`, `team` |
| `lists.birthdaysNext` | Aniversariantes de hoje até 30 dias (primeiro nome). | `name`, `day`, `month` |

### Vagas e candidatos (`areas/hiring.ts`)

| Número | O que é |
|---|---|
| `jobsOpen` | Vagas abertas. Vagas com situação Aberta no DNA |
| `jobPositionsOpen` | Posições em aberto. Soma das posições das vagas abertas |
| `jobPositionsRemaining` | Posições sem candidato aceito. Posições abertas menos os candidatos já aceitos |
| `jobsOpenAverageDays` | Dias médios das vagas abertas. Média de dias desde a abertura de cada vaga |
| `jobsWithoutApplicants` | Vagas sem candidatos. Vagas abertas sem nenhuma candidatura |
| `jobsFilledMonth` | Vagas preenchidas no mês. Fechadas como preenchidas neste mês |
| `jobsAverageDaysToFill` | Dias médios para preencher vaga. Vagas preenchidas nos últimos 180 dias |
| `applicationsMonth` | Candidaturas no mês. Inscrições recebidas neste mês |
| `applicationsToday` | Candidaturas hoje. Inscrições recebidas hoje |
| `applicationsInInterview` | Candidatos em entrevista. Na etapa de entrevista do RH ou do gestor |
| `applicationsWaitingScreening` | Inscritos sem triagem há 7 dias. Em vagas abertas, ainda na primeira etapa |
| `applicationsAccepted` | Aceitos sem admissão iniciada. Candidatos aceitos que ainda não viraram admissão |
| `talentPool` | Banco de talentos. Candidatos ativos no banco do DNA |
| `candidatesNewMonth` | Candidatos novos no mês. Primeiro cadastro neste mês |
| `testsAwaiting` | Testes aguardando candidato. Enviados e ainda não concluídos, em vagas abertas |
| `testsCompletedMonth` | Testes concluídos no mês. Testes de seleção entregues neste mês |

| Quebra | Conteúdo | Campos |
|---|---|---|
| `tables.jobsByStatus` | Vagas por situação, desde o início. | `name`, `count` |
| `tables.jobsOpenList` | Vagas abertas agora, da mais antiga para a mais nova. | `name`, `regime`, `positions`, `days`, `candidates` |
| `tables.applicationsByStage` | Candidaturas das vagas abertas por etapa do processo. | `name`, `count` |
| `tables.applicationsByDay` | Candidaturas recebidas em cada um dos últimos 30 dias. | `day`, `count` |
| `tables.candidatesBySource` | Candidatos cadastrados em 90 dias, por origem. | `name`, `count` |

### Admissões (`areas/admissions.ts`)

| Número | O que é |
|---|---|
| `admissionsInProgress` | Admissões em andamento. Processos ainda não concluídos nem cancelados |
| `admissionsStuck` | Admissões paradas há 5 dias. Aguardam documentos ou testes do candidato |
| `admissionsReady` | Admissões prontas para cadastrar. Com todos os documentos aprovados |
| `admissionsStartedMonth` | Admissões iniciadas no mês. Processos abertos neste mês |
| `admissionsCompletedMonth` | Admissões concluídas no mês. Processos encerrados como admitido neste mês |
| `admissionsAverageDays` | Dias médios para admitir. Processos concluídos nos últimos 90 dias |
| `admissionsExpiredLinks` | Links de admissão vencidos. Candidatos que precisam de um link novo |
| `admissionDocsToReview` | Documentos aguardando análise. Enviados pelos candidatos e ainda sem resposta |
| `admissionDocsOldestDays` | Dias do documento mais antigo. Maior espera por análise na admissão |
| `admissionsExamPending` | Admissões com exame pendente. Processos com exame ocupacional ainda sem aprovação |

| Quebra | Conteúdo | Campos |
|---|---|---|
| `tables.admissionsByStage` | Admissões em andamento por etapa, com a média de dias na etapa. | `name`, `count`, `days` |
| `tables.admissionsByTeam` | Admissões em andamento por setor do cargo. | `name`, `count` |
| `tables.admissionDocs` | Documentos e exames das admissões em andamento, por situação. | `name`, `documents`, `exams` |
| `tables.admissionDocsMissing` | Documentos que mais faltam nas admissões em andamento. | `name`, `count` |
| `lists.admissionsList` | Admissões em andamento (primeiro nome), da mais antiga para a mais nova. | `name`, `position`, `regime`, `stage`, `days` |

- Com menos de 5 admissões em andamento, ou quando todas têm exame pendente,
  `admissionsExamPending` sai `null`. Em `admissionDocs`, o exame conta junto com os
  documentos e a coluna `exams` vem `null` em todas as linhas. Em `admissionDocsMissing`,
  o exame que falta conta em "Outros".
- Docs aprovados, exame agendado, exame feito e contrato assinado saem como
  "Em finalização", na lista e em `admissionsByStage`: separada, a etapa do exame diria
  de quem ele é.
- Só contam documentos de admissões do escopo, mesmo que o documento tenha sido gravado
  com outra empresa.

### Folha (só o andamento) (`areas/payroll.ts`)

| Número | O que é |
|---|---|
| `payrollPeople` | Pessoas na folha. Com algum lançamento na folha atual |
| `payrollReviewed` | Conferidos na folha. Colaboradores já conferidos pelo RH |
| `payrollReviewPending` | Falta conferir na folha. Colaboradores ainda sem conferência do RH |
| `payrollOpenNotes` | Observações da folha em aberto. Notas ainda sem solução na folha atual |
| `payrollAlertsOpen` | Alertas da folha. Alertas em aberto na folha atual |
| `payrollValidation` | Conciliação com a contabilidade (%). Itens resolvidos na conferência mais recente |
| `payrollPaid` | Pagamentos feitos. Pagamentos da folha atual já realizados |
| `payrollUnpaid` | Pagamentos a fazer. Pagamentos liberados e ainda não feitos |
| `payrollPaidRate` | Folha paga (%). Pagamentos feitos sobre os liberados, em quantidade |
| `payrollPixFailed` | Pix recusados. Última tentativa recusada e ainda sem pagamento |
| `payrollPixInFlight` | Pix em envio. Enviados e ainda sem confirmação |
| `payrollPixChecking` | Pix em conferência. Resultado ainda não confirmado pelo banco |
| `payrollMissingPix` | Pagamentos sem chave Pix. Liberados, sem pagamento e sem chave registrada |
| `payrollActiveMissing` | Ativos fora da folha. Sem nenhum lançamento na folha atual |
| `payrollOvertimePeople` | Pessoas com hora extra. Com hora extra lançada na folha atual |
| `payrollAbsencePeople` | Pessoas com falta descontada. Com falta lançada na folha atual, só a contagem |
| `payslipsDelivered` | Contracheques importados. Pessoas com contracheque da folha atual |
| `payslipsPending` | Ativos sem contracheque. Sem contracheque da folha atual, fora os avulsos |
| `payrollDaysToClose` | Dias até o fechamento da folha. Até o dia 25, data sugerida pelo DNA |
| `benefitsPeople` | Ativos com benefício. Com ao menos um benefício atribuído |

| Quebra | Conteúdo | Campos |
|---|---|---|
| `tables.payrollPeriods` | Folhas dos últimos 12 meses, sem valores, da mais nova para a mais antiga. | `month`, `company`, `status`, `openedOn`, `closedOn` |
| `tables.payrollDirector` | Pessoas da folha atual por parecer da diretoria. | `name`, `people` |
| `tables.payrollAlerts` | Alertas em aberto na folha atual, por gravidade. | `name`, `count` |
| `tables.bonus13` | Pagamentos do 13º no ano, por parcela, sem valores. | `name`, `paid`, `total` |
| `tables.benefits` | Ativos por categoria de benefício, sem valores. | `name`, `people` |

**Folha atual** é a competência mais nova de cada empresa, até o mês corrente. O RH abre
uma empresa por vez: quando a primeira abre o mês novo, ela passa para ele e as outras
continuam na folha em que estão.

- Todos os números e quebras da folha atual usam esse mesmo conjunto, com uma folha por
  empresa. Quem está na folha de duas empresas conta uma vez.
- Nos pagamentos (`payrollPaid`, `payrollUnpaid`, `payrollPaidRate`, `payrollPix*` e
  `payrollMissingPix`), a empresa que abriu o mês novo e ainda não tem a aprovação da
  diretoria nele continua com a competência anterior, inteira, enquanto alguma empresa
  dever pagamento dela. Assim, abrir janeiro não esconde o que falta pagar de dezembro.
  Cada empresa entra com um mês só: a mesma pessoa não conta em dois. Sobra sem baixa de
  um mês já substituído por outro aprovado não aparece aqui, só na tela da folha.
- Folha com mais de dois meses de diferença para a mais nova do escopo não conta: a
  empresa parada sai dos números, inclusive de `payrollActiveMissing` e
  `payslipsPending`.
- `payrollPeriods` traz os 12 meses, com até 200 linhas, o limite do Insights. Acima
  disso (17 empresas ou mais) saem os meses mais antigos, sempre inteiros.

### Jornada e reconhecimento (`areas/journey.ts`)

| Número | O que é |
|---|---|
| `badgesMonth` | Insígnias do mês. Reconhecimentos entregues neste mês |
| `badgesTotal` | Insígnias entregues. Todos os reconhecimentos registrados |
| `badgesPeople` | Pessoas reconhecidas. Quem já recebeu ao menos uma insígnia |
| `badgesCoverage` | Ativos já reconhecidos (%). Ativos com ao menos uma insígnia |
| `milestonesNext30` | Marcos nos próximos 30 dias. Avaliações de 30, 60 e 90 dias, 6 meses e aniversário de casa |
| `milestonesOverdue` | Marcos atrasados. Avaliações marcadas como atrasadas no DNA |
| `milestonesDue` | Marcos para avaliar. Avaliações liberadas para o RH |
| `milestonesCompleted` | Marcos avaliados. Avaliações concluídas desde o início |
| `cultureFeedbackMonth` | Feedbacks de cultura no mês. Classificados no DNA neste mês |
| `cultureFeedbackTotal` | Feedbacks de cultura. Todos os feedbacks classificados por cultura |

| Quebra | Conteúdo | Campos |
|---|---|---|
| `tables.badgesByCategory` | Insígnias entregues por categoria. | `name`, `count` |
| `tables.badgesTop` | As 10 insígnias mais entregues. | `name`, `count` |
| `tables.badgesByMonth` | Insígnias entregues nos últimos 12 meses. | `month`, `count` |
| `tables.milestonesByKind` | Marcos da jornada por etapa e situação gravada no DNA. | `name`, `pending`, `due`, `completed`, `overdue` |
| `tables.cultures` | Feedbacks classificados por cultura. | `name`, `count` |
| `tables.campaigns` | Feedbacks classificados por campanha. | `name`, `count` |
| `lists.badgesRecent` | As 10 insígnias mais recentes de ativos (primeiro nome). | `name`, `badge`, `category`, `day`, `month` |

### Feriados (`areas/holidays.ts`)

| Número | O que é |
|---|---|
| `daysToNextHoliday` | Dias até o próximo feriado. Feriado da maioria das unidades ativas |
| `businessDaysMonth` | Dias úteis do mês. Segunda a sexta, menos os feriados cadastrados |
| `storesWithoutHolidays` | Unidades sem feriados. Ativas e sem nenhum feriado cadastrado no ano |

| Quebra | Conteúdo | Campos |
|---|---|---|
| `tables.holidays` | Feriados dos próximos 90 dias e em quantas unidades ativas valem. | `day`, `name`, `kind`, `stores`, `totalStores` |

### Uso do DNA (`areas/system.ts`)

| Número | O que é |
|---|---|
| `whatsappSentMonth` | Avisos por WhatsApp no mês. Enviados pelo DNA neste mês |
| `whatsappFailedMonth` | Avisos por WhatsApp com falha. Falharam ou ficaram sem telefone neste mês |
| `aiQuestionsMonth` | Perguntas à IA do DNA no mês. Analista e Recrutador, neste mês |
| `aiUsersMonth` | Pessoas usando a IA do DNA. Quem fez ao menos uma pergunta neste mês |
| `syncDays` | Dias desde a última sincronização. Colaboradores vindos da Agenda para o DNA |
| `auditChanges7Days` | Alterações no DNA em 7 dias. Registros da auditoria, só a contagem |
| `panelUsers` | Usuários do painel do DNA. Pessoas com acesso à gestão do DNA |

### Visão geral (`areas/general.ts`)

| Quebra | Conteúdo | Campos |
|---|---|---|
| `tables.attention` | O que pede atenção no RH agora, do mais urgente para o menos. | `name`, `level`, `count` |
| `tables.agenda` | Próximos 30 dias do RH por data: férias, aniversários, folha e feriados, só quantidades. | `day`, `kind`, `count` |

Exames não entram na agenda: o admissional vence 15 dias depois do cadastro, então o dia
diria de quem ele é. O total está em `examsNext30` e em `attention`.
