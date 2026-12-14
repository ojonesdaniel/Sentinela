# Publicação: Vercel + Render + Supabase

Arquitetura gratuita:

| Parte | Onde | Observação |
| --- | --- | --- |
| Painel (Angular) | Vercel | `vercel.json` na raiz repassa `/api/*` para o Render, então o cookie de login continua no mesmo site |
| API (NestJS) | Render, plano gratuito, Node sem Docker | `render.yaml` na raiz; dorme após 15 min sem acesso e leva cerca de 1 min para acordar |
| Banco (PostgreSQL) | Supabase, plano gratuito | 500 MB; o projeto pausa após 7 dias sem uso e é reativado pelo painel |
| API de teste | Notebook | Envia erros para a API no Render, como uma aplicação em produção |

## 1. Banco no Supabase

1. Crie um projeto no [Supabase](https://supabase.com), de preferência na região São Paulo (`sa-east-1`). Guarde a senha do banco.
2. Em **Connect**, copie a string de conexão do **Session pooler** (porta **5432**). Ela tem o formato
   `postgresql://postgres.<ref>:<senha>@aws-0-sa-east-1.pooler.supabase.com:5432/postgres`.
   Use o pooler: a conexão direta do plano gratuito é só IPv6, e o Render precisa de IPv4.
3. Não acrescente `?sslmode=...` à URL. O SSL é configurado por `DB_SSL=no-verify`.

## 2. Preparar o banco a partir do seu computador

No PowerShell, na raiz do projeto. As variáveis da sessão têm prioridade sobre o `.env`:

```powershell
$env:DATABASE_URL="postgresql://postgres.<ref>:<senha>@aws-0-sa-east-1.pooler.supabase.com:5432/postgres"
$env:DB_SSL="no-verify"
$env:SENTINELA_INGESTION_KEY="<chave nova com 32+ caracteres aleatórios>"
npm run migration:run
npm run seed
```

No Supabase, o banco `postgres` já existe: não rode `npm run db:create`.

**Crie o administrador antes de publicar.** Com as mesmas variáveis no terminal, rode `npm run dev`, abra http://localhost:4200 e cadastre o administrador. Assim ninguém consegue fazer esse primeiro cadastro na URL pública.

## 3. API no Render

1. No Render: **New > Blueprint** e escolha o repositório. Ele lê o `render.yaml`.
2. Preencha os valores pedidos: `DATABASE_URL` (a do passo 1) e `OPENAI_API_KEY` (uma chave **nova** do Groq).
3. Depois do deploy, anote a URL (`https://<servico>.onrender.com`).
4. Teste: `https://<servico>.onrender.com/health/live` deve responder `{"status":"ok"}`, e `/health` confirma o acesso ao banco.

## 4. Painel na Vercel

1. Confira no `vercel.json` se o destino de `/api` é a URL do passo 3 (`https://sentinela-api-lqda.onrender.com`).
2. Na Vercel: **Add New > Project**, escolha o repositório e mantenha a raiz do projeto como diretório. As configurações vêm do `vercel.json`.
3. Abra a URL da Vercel e entre com o administrador criado no passo 2.

## 5. Enviar erros do notebook

No `.env` do projeto, aponte `SENTINELA_URL` para `https://<servico>.onrender.com`, use a mesma `SENTINELA_INGESTION_KEY` do passo 2 e defina `APPLICATION_ENVIRONMENT=production`, para os erros chegarem como vindos de produção. Depois rode `npm run dev -w sentinela-test-api` e dispare os cenários.

## No dia da banca

- Um dia antes, entre no painel do Supabase e confira se o projeto está ativo (ele pausa após 7 dias sem uso).
- Abra o painel do Sentinela uns 2 minutos antes, para o Render acordar.

## Segurança

- Use chaves novas (Groq e ingestão): as antigas foram expostas durante o desenvolvimento.
- `COOKIE_SECURE=true` e `TRUST_PROXY=true` já estão no `render.yaml`. As respostas da API saem com `Cache-Control: no-store`.
- Além do limite por IP, o login bloqueia uma conta por 5 minutos após 20 senhas erradas em 15 minutos. Isso protege mesmo que alguém acesse o Render diretamente e forje o IP.
- `DB_SSL=no-verify` cifra a conexão com o Supabase sem verificar o certificado. Para verificar, baixe o certificado do Supabase e configure o Node com `NODE_EXTRA_CA_CERTS`, usando `DB_SSL=true`.
