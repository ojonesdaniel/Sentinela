# Segurança

O Sentinela foi desenvolvido como trabalho de conclusão de curso e está configurado para **uso local**.

## Configuração padrão

- As aplicações e a porta do SQL Server ficam vinculadas a `127.0.0.1`.
- O banco usa o login `sa` e um certificado local confiado; o cookie de sessão não usa `Secure` porque o acesso local é por HTTP.
- Segredos (senha do banco, chave de ingestão, chave do modelo de linguagem, usuário dos testes) ficam apenas no `.env`, que não é versionado. O `.env.example` traz somente valores de exemplo.

## Antes de expor a plataforma fora do computador local

- Sirva a API e o dashboard por HTTPS e defina `COOKIE_SECURE=true`.
- Crie um login de banco próprio, com permissões mínimas, no lugar de `sa`, e use um certificado válido.
- Gere novas chaves para todas as aplicações e para o provedor do modelo de linguagem.
- Lembre que, com o agente ligado, mensagens e pilhas de erro (já sanitizadas) são enviadas ao provedor do modelo.

## Como relatar uma vulnerabilidade

Não abra uma issue pública. Use a opção **Report a vulnerability** na aba *Security* deste repositório, descrevendo o problema e como reproduzi-lo.
