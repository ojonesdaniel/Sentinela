# Publicação: Vercel + Render + Azure SQL

Arquitetura gratuita para a demonstração:

| Parte | Onde | Observação |
| --- | --- | --- |
| Painel (Angular) | Vercel | `vercel.json` na raiz repassa `/api/*` para o Render, então o cookie de login continua no mesmo site |
| API (NestJS) | Render, plano gratuito, Node sem Docker | `render.yaml` na raiz; dorme após 15 min sem acesso e leva ~1 min para acordar |
| Banco (SQL Server) | Azure SQL Database, camada gratuita | 100.000 vCore-segundos e 32 GB por mês |
| API de teste | Notebook | Envia erros para a API no Render, como uma aplicação em produção |

## 1. Banco no Azure SQL

1. No portal da Azure, crie um **Azure SQL Database** e aplique a oferta gratuita ("Apply free offer").
2. Em "Comportamento ao atingir o limite", escolha **pausar até o próximo mês** (nunca gera cobrança).
3. Anote: servidor (`<nome>.database.windows.net`), banco, usuário e senha do administrador do servidor.
4. Em **Rede > Regras de firewall**, adicione o IP do seu computador. Depois de criar o serviço no Render (passo 3), adicione também os IPs de saída que ele mostra em **Connect > Outbound**.

## 2. Preparar o banco a partir do seu computador

No PowerShell, na raiz do projeto. As variáveis da sessão têm prioridade sobre o `.env`:

```powershell
$env:DB_HOST="<nome>.database.windows.net"
$env:DB_NAME="<banco>"
$env:DB_USER="<usuario>"
$env:DB_PASSWORD="<senha>"
$env:DB_TRUST_CERTIFICATE="false"
$env:SENTINELA_INGESTION_KEY="<chave nova com 32+ caracteres aleatórios>"
npm run migration:run
npm run seed
```

**Crie o administrador antes de publicar.** Com as mesmas variáveis no terminal, rode `npm run dev`, abra http://localhost:4200 e cadastre o administrador. Assim ninguém consegue fazer esse primeiro cadastro na URL pública.

## 3. API no Render

1. No Render: **New > Blueprint** e escolha o repositório. Ele lê o `render.yaml`.
2. Preencha os valores pedidos: `DB_HOST`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` e `OPENAI_API_KEY` (uma chave **nova** do Groq).
3. Depois do deploy, anote a URL (`https://<servico>.onrender.com`) e libere os IPs de saída no firewall do Azure (passo 1.4).
4. Teste: `https://<servico>.onrender.com/health/live` deve responder `{"status":"ok"}`, e `/health` confirma o acesso ao banco.

O Render verifica `/health/live`, que não consulta o banco. Assim o Azure SQL pode pausar quando ninguém usa o sistema e não gasta a cota gratuita.

## 4. Painel na Vercel

1. No `vercel.json`, troque `https://SEU-SERVICO.onrender.com` pela URL do passo 3, faça o commit e o push.
2. Na Vercel: **Add New > Project**, escolha o repositório e mantenha a raiz do projeto como diretório. As configurações vêm do `vercel.json`.
3. Abra a URL da Vercel e entre com o administrador criado no passo 2.

## 5. Enviar erros do notebook

No `.env` do projeto, aponte `SENTINELA_URL` para `https://<servico>.onrender.com`, use a mesma `SENTINELA_INGESTION_KEY` do passo 2 e defina `APPLICATION_ENVIRONMENT=production`, para os erros chegarem como vindos de produção. Depois rode `npm run dev -w sentinela-test-api` e dispare os cenários.

## No dia da banca

- Abra o painel uns 2 minutos antes, para o Render acordar e o banco sair da pausa.
- O painel atualiza a cada 15 s enquanto está aberto, o que mantém o banco ligado e consome a cota. Feche a aba quando não estiver usando.

## Segurança

- Use chaves novas (Groq e ingestão): as antigas foram expostas durante o desenvolvimento.
- `COOKIE_SECURE=true` e `TRUST_PROXY=true` já estão no `render.yaml`.
- Além do limite por IP, o login bloqueia uma conta por 5 minutos após 20 senhas erradas em 15 minutos. Isso protege mesmo que alguém acesse o Render diretamente e forje o IP.
