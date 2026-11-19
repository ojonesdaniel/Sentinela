# Simulação de incidentes de um marketplace

Dados sintéticos de erros de um marketplace com 12 microsserviços, gerados para os experimentos do Sentinela. A pasta contém os eventos brutos, o gabarito de cada incidente injetado e os scripts para enviar os eventos ao Sentinela e a um LLM real. Nenhum indicador foi calculado: a análise fica com vocês.

## Como declarar no artigo

Os eventos são **sintéticos**: foram gerados por `scripts/gerar_eventos.py` com semente fixa (`20261110`), não por aplicações reais em execução. O texto da seção de resultados precisa dizer isso e citar os parâmetros de `dados/parametros_simulacao.json`.

Os dados que vêm de medição real só existem depois que vocês rodarem os scripts:

- `ingerir_sentinela.ts`: agrupamento feito pelo Sentinela e latência de ingestão, medidos no computador de vocês.
- `classificar_llm.mjs`: respostas de um modelo real da OpenAI.

Os tempos de diagnóstico manual e a avaliação humana das sugestões precisam ser coletados por vocês com avaliadores. Não há dados desse tipo nesta pasta.

## Arquivos

| Arquivo | Conteúdo |
| --- | --- |
| `dados/eventos.jsonl` | 2.762 eventos, um por linha: `seq`, `application` (serviço) e `payload` no formato exato do `POST /events` |
| `dados/eventos.csv` | Os mesmos eventos em tabela (UTF-8, abre no Excel e no Pandas) |
| `dados/gabarito_incidentes.csv` / `.json` | 50 incidentes: código da falha, categoria, serviço e componente de causa raiz, início e fim da injeção, duração simulada, remediação esperada |
| `dados/gabarito_eventos.csv` | Para cada `seq`: incidente a que pertence (vazio = erro de fundo), se é evento da causa raiz e o ID da requisição |
| `dados/janelas_analise.csv` | Início e fim de cada incidente com margem de 2 minutos, sem rótulos. É o que o script do LLM usa |
| `dados/parametros_simulacao.json` | Semente, período, catálogo de falhas, probabilidades e totais, para reproduzir ou descrever o experimento |
| `dados/logs/<serviço>.log` | Os mesmos eventos como arquivos de log em texto, um por serviço, com a pilha de chamadas em linhas seguintes |
| `dados/logs/todos-os-servicos.log` | Todos os serviços num único arquivo, em ordem de horário |
| `prompts/v1_sistema.txt` | Instrução fixa enviada ao LLM (versão v1) |

Formato de cada linha de log (gerada por `scripts/exportar_logs.py`):

```text
<horário UTC> <NÍVEL> [<serviço>] <origem> seq=<n> env=<ambiente> version=<versão> correlationId=<id> http=<método> <endpoint> status=<código> code=<código interno> - <Tipo>: <mensagem>
    at ... (pilha de chamadas)
```

O campo `seq` liga cada linha de log ao gabarito (`gabarito_eventos.csv`). Para uma avaliação manual às cegas, é só não entregar o gabarito ao avaliador.

O gabarito fica separado dos eventos para permitir avaliação às cegas: quem diagnostica manualmente recebe só `eventos.csv` e `janelas_analise.csv`.

## Cenário simulado

- **Período:** 03/11/2026 00:00 a 10/11/2026 00:00 (UTC), ambiente `production`, tráfego com curva diária no horário de Brasília.
- **Serviços:** api-gateway, auth-service, catalog-service, search-service, cart-service, checkout-service, order-service, payment-service, inventory-service, shipping-service, promotion-service, notification-service.
- **17 tipos de falha em 8 categorias**, cada tipo com pelo menos 2 incidentes:

  | Categoria | Falhas |
  | --- | --- |
  | `integracao_externa` | timeout e limite de requisições do PSP, transportadora fora do ar |
  | `banco_de_dados` | pool de conexões esgotado |
  | `concorrencia` | deadlock em pedidos, conflito de versão no estoque |
  | `autenticacao` | falha no JWKS, segredo OAuth rotacionado |
  | `indisponibilidade_recurso` | Redis fora, cluster de busca vermelho, falta de memória, broker AMQP inacessível |
  | `excecao_aplicacao` | `TypeError` e `RangeError` após deploy |
  | `configuracao` | regra de cupom inválida, certificado TLS expirado |
  | `rede` | DNS do PSP |

- **Cascata:** uma requisição afetada gera eventos na causa raiz e nos serviços que dependem dela, com o mesmo `correlationId`. Em algumas falhas (JWKS, falta de memória, broker), a causa raiz registra poucos eventos e os sintomas aparecem mais nos outros serviços.
- **Ruído:** erros de fundo sem relação com incidentes, como cupom expirado, CEP inválido, cartão recusado e timeouts isolados.
- **Sobreposição:** 7 incidentes se sobrepõem no tempo a outro incidente.

## Como rodar

Copiem a pasta `simulacao` para a raiz do projeto que vocês executam e rodem os comandos a partir da raiz.

**1. Regenerar os dados (opcional, o resultado é o mesmo com a mesma semente)**

```powershell
python simulacao/scripts/gerar_eventos.py
```

**2. Enviar ao Sentinela** (banco e `npm run dev` rodando)

```powershell
npx tsx simulacao/scripts/ingerir_sentinela.ts --rebase
```

- **`--rebase`:** desloca todas as datas para que o último evento fique a 1 minuto de agora. Sem ele, as datas originais são mantidas.
- **No dashboard:** use o período de 30 dias, porque a janela de 7 dias pode cortar o começo.
- **Aplicações:** o script cadastra os 12 serviços como aplicações no Sentinela, com chaves novas a cada execução.
- **Resultado:** `simulacao/resultados/ingestao_<data>.csv`, com, por evento, o horário de envio, a latência, o status HTTP, o `eventId` e o `issueId` devolvidos pelo Sentinela.

Rodar duas vezes duplica os eventos no banco. Para repetir do zero, use outro banco ou reverta a migration.

**3. Classificar com LLM**

```powershell
node simulacao/scripts/classificar_llm.mjs --dry-run
$env:OPENAI_API_KEY = "sk-..."
$env:OPENAI_MODEL = "<modelo>"
node simulacao/scripts/classificar_llm.mjs
```

- **`--dry-run`:** só grava os contextos de cada janela em `resultados/`, sem chamar a API e sem custo. Usem para conferir o que o modelo vai receber.
- **Execução real:** grava `resultados/llm_<data>.jsonl` (resposta bruta da API, parâmetros, hash do prompt e do contexto, horários e latência) e `resultados/llm_<data>.csv` (campos da resposta: categoria, serviço, hipótese, evidências, recomendações e confiança).
- **`OPENAI_TEMPERATURE` e `OPENAI_SEED`:** o padrão é `0` e `42`. Se o modelo recusar algum desses parâmetros, defina o valor como `none`.
- **`LLM_JANELAS=INC-001,INC-002`:** roda só algumas janelas, útil para testar antes da execução completa.

O contexto enviado ao modelo é um resumo determinístico da janela: grupos de erro por serviço, tipo, origem e status, e até 3 requisições com eventos em mais de um serviço. Ele não inclui o ID do incidente nem nenhum campo do gabarito.

## Limitações a registrar

- **Eventos sintéticos:** mensagens, pilhas de chamada e tempos vêm de modelos de geração, não de falhas reais. A distribuição de falhas e volumes foi definida por parâmetros, não medida.
- **Janelas pré-recortadas:** o LLM recebe janelas já delimitadas pelo início e fim de cada incidente (com 2 minutos de margem). Num ambiente real, essa delimitação também teria de ser feita.
- **Duração simulada:** `simulated_duration_s` é um parâmetro da simulação, não um tempo de reparo medido.
- **Só erros:** o Sentinela aceita apenas os níveis `error` e `fatal`, então não há avisos nem logs informativos.
- **Um ambiente:** todos os eventos usam o ambiente `production`.

## Avaliação do agente (amostra dos itens mais comuns)

Para caber na cota gratuita do Groq, a avaliação usa uma amostra determinística:

- **Tabela 1:** os 4 tipos de falha com mais incidentes (ORDER_DB_DEADLOCK, BROKER_UNREACHABLE, REDIS_DOWN, CARRIER_API_DOWN), com os 2 primeiros incidentes de cada, ou seja, 8 janelas. O agente do Sentinela analisa cada janela com as mesmas ferramentas do produto.
- **Tabela 2:** as 10 issues com mais eventos (52% dos eventos, incluindo 2 issues só de ruído). O agente responde se cada issue é incidente; a resposta vale para todos os eventos da issue. A regra de referência é recalculada sobre os mesmos eventos.

```powershell
npm run build -w sentinela-api
npx tsx simulacao/scripts/avaliar_sentinela.ts --plano
npx tsx simulacao/scripts/avaliar_sentinela.ts
python simulacao/scripts/gerar_tabelas.py
```

O script de avaliação retoma de onde parou se o provedor responder HTTP 429. As recomendações são julgadas por pessoas: preencha a coluna `compativel` (S ou N) de `resultados/avaliacao/avaliacao_recomendacoes.csv` e rode `gerar_tabelas.py` de novo.
