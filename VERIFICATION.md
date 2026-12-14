# Verificação

## Atualização — 19/11/2026

Depois deste relatório foram adicionados o agente de diagnóstico com LLM, a simulação de marketplace, login e usuários, cadastro de aplicações, tema claro/escuro e o painel do agente.

| Verificação | Resultado |
| --- | --- |
| `npm test` | **15/15 testes unitários passaram** |
| `npm run migration:run` | Três migrations aplicadas no banco de desenvolvimento |
| `npm run test:integration` | **10/12** na última execução; as 2 falhas vinham da leitura das configurações do agente no `.env` do desenvolvedor e foram corrigidas no teste, aguardando nova execução |
| `npm run test:e2e` | Pendente (requer `E2E_EMAIL` e `E2E_PASSWORD` no `.env`) |

O relatório original, de 27/09/2026, segue abaixo.

## Relatório original — 27/09/2026

**Resultado: MVP local validado e pronto para commit.** O bloqueio anterior de espaço em disco foi resolvido; todas as verificações abaixo foram efetivamente executadas.

| Verificação | Resultado |
| --- | --- |
| `docker compose up -d --wait` | SQL Server 2022 iniciado e saudável, com volume persistente |
| `npm run db:create` | Banco de desenvolvimento criado |
| `npm run migration:run` | Migration aplicada; segunda execução sem duplicação |
| `npm run seed` | Aplicação de teste cadastrada; execução repetida sem duplicação |
| Builds das três aplicações | Passaram; APIs recompiladas após os ajustes finais e frontend com dependências finais |
| `npm test` | **6/6 testes unitários passaram** |
| `npm run test:integration` | **8/8 testes com SQL Server passaram** |
| `npm run test:e2e` | **3/3 testes Playwright/Chromium passaram** |
| Auditoria npm completa | **0 vulnerabilidades** após atualizar dependências e lockfile |
| `npm ls --depth=0` | Dependências válidas, sem conflitos de peer dependencies |
| Busca pelos valores das credenciais locais | Nenhum encontrado nos arquivos revisáveis ou no bundle do frontend |

## Fluxo comprovado

- Subir as três aplicações e chamar a rota de integração retorna HTTP 502 intencional e gera uma issue no dashboard.
- Repetir o cenário aumenta as ocorrências do mesmo grupo.
- Alternar 24 horas, 7 dias e 30 dias mantém a issue visível e preserva filtros na navegação.
- Abrir o detalhe apresenta stack trace e o correlation ID da requisição original.
- Resolver a issue altera seu estado; uma nova ocorrência a reabre.
- Os quatro cenários (inesperado, validação, integração e banco) entregam exatamente um evento por requisição, com correlation ID e status HTTP corretos.
- Carregamento, vazio, falha recuperável e ausência de overflow horizontal em viewport móvel foram verificados no navegador.

## Cobertura de integração

Autenticação, validação, JSON inválido, limite de payload, remoção da chave recebida de texto livre, criação concorrente de uma issue, associação sem perda de ocorrências, rollback transacional, reabertura, paginação, separação por aplicação/ambiente/tipo, primeira ocorrência retroativa, comparação temporal, filtros e limites semiabertos dos três períodos, precisão de milissegundos e API monitorada funcionando com Sentinela indisponível.

Os testes criaram e removeram um banco temporário isolado. Eventos gerados pelos testes E2E permanecem no banco de desenvolvimento como exemplos.

## Correções durante a verificação

- Atualização para NestJS **11.2.6**, Angular/CLI/build **21.2.24**, TypeORM **0.3.31**, concurrently **9.2.4** e dependências transitivas corrigidas, mantendo Node 22.14.0 e TypeScript 5.9.3.
- UUIDs normalizados para minúsculas tanto na assinatura quanto nos resultados do driver SQL Server.
- Parâmetros `datetime2(3)` e buckets calculados em milissegundos para preservar eventos junto ao limite final da janela.
- Encerramento do pool de conexões com o shutdown da API.
- Limite padrão de dois workers no build Angular para reduzir consumo de memória enquanto Docker/SQL Server estão ativos.

## Commit e limitações

Versionar os fontes das três aplicações, testes, scripts, configurações, `package-lock.json`, README e este relatório. `.env`, `node_modules`, builds, cache Angular e resultados Playwright estão no `.gitignore`.

O resultado atesta o MVP **local** como estava em 27/09, com dashboard sem login e entrega de eventos por melhor esforço. Não representa validação de implantação pública, escala ou carga prolongada. As limitações estão detalhadas no README.

## Migração para PostgreSQL (14/12/2026)

O banco passou de SQL Server para PostgreSQL, para permitir a publicação gratuita (Supabase). Verificado com PostgreSQL 16 local:

| Comando | Resultado |
| --- | --- |
| `npm run db:create`, `npm run migration:run`, `npm run seed` | Banco criado, uma migration aplicada (`PostgresSchema1810000000000`), aplicação de teste cadastrada |
| `npm test` | **15/15** testes unitários passaram |
| `npm run test:integration` | **12/12** testes de integração passaram (banco temporário, concorrência, rollback, filtros, paginação, agente com servidor falso) |
| `npm run test:e2e` | **4/4** testes de navegador passaram |

Principais adaptações: parâmetros `$1…`, `RETURNING` no lugar de `OUTPUT`, `LIMIT` no lugar de `TOP`, `LEFT JOIN LATERAL` no lugar de `OUTER APPLY`, ingestão com `SELECT … FOR UPDATE` e `INSERT … ON CONFLICT DO NOTHING` (sem duplicar issues sob concorrência), `timestamptz` e `jsonb`.

