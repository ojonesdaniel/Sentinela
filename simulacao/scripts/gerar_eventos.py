"""Gerador de eventos sintéticos de um marketplace simulado para o Sentinela.

Produz registros de erro brutos (contrato POST /events), um gabarito separado
com a causa conhecida de cada incidente injetado e os parâmetros usados.
Não calcula indicadores nem interpreta resultados.

Uso: python gerar_eventos.py [--seed 20261110] [--incidentes 50] [--saida ../dados]
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import random
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path

VERSAO_GERADOR = "1.0.0"
INICIO = datetime(2026, 11, 3, 0, 0, tzinfo=timezone.utc)
FIM = datetime(2026, 11, 10, 0, 0, tzinfo=timezone.utc)
AMBIENTE = "production"
MARGEM_JANELA = timedelta(minutes=2)

SERVICOS = [
    "api-gateway", "auth-service", "catalog-service", "search-service", "cart-service",
    "checkout-service", "order-service", "payment-service", "inventory-service",
    "shipping-service", "promotion-service", "notification-service",
]

CATEGORIAS = {
    "integracao_externa": "Falha em serviço externo (PSP, transportadora, provedor)",
    "banco_de_dados": "Falha de acesso ou capacidade do banco de dados",
    "autenticacao": "Falha na validação de identidade ou credenciais",
    "indisponibilidade_recurso": "Recurso de infraestrutura indisponível ou esgotado (cache, fila, índice, memória)",
    "excecao_aplicacao": "Defeito de código que gera exceção não tratada",
    "concorrencia": "Conflito entre operações simultâneas",
    "configuracao": "Configuração, regra ou certificado inválido",
    "rede": "Falha de resolução de nomes ou conectividade",
}

# ---------------------------------------------------------------------------
# Catálogo de falhas. Cada salto ("hop") é um serviço que registra erro quando
# uma requisição afetada passa por ele. O primeiro salto com raiz=True é a causa.
# ---------------------------------------------------------------------------

@dataclass
class Hop:
    servico: str
    tipo: str
    mensagem: str
    status: int | None
    origem: str
    endpoint: str | None
    metodo: str | None
    arquivo: str
    prob: float = 1.0
    raiz: bool = False
    atraso_ms: tuple[int, int] = (2, 40)
    codigo: str | None = None
    nivel: str = "error"
    correlacionado: bool = True


@dataclass
class Falha:
    codigo: str
    categoria: str
    servico_raiz: str
    componente_raiz: str
    descricao: str
    remediacao: str
    peso: float
    duracao_min: tuple[float, float]
    taxa_pico: tuple[float, float]  # requisições afetadas por minuto no pico
    hops: list[Hop]
    versao: str | None = None
    cenario_tipo: str = ""


CHECKOUT_EP = "/api/v1/checkout/orders"

FALHAS: list[Falha] = [
    Falha("PSP_TIMEOUT", "integracao_externa", "payment-service", "PSP externo de cartão",
          "Provedor de pagamento externo deixa de responder dentro do timeout.",
          "Acionar o PSP, ativar PSP secundário ou circuit breaker, reprocessar pedidos pendentes.",
          1.3, (8, 45), (4, 14), [
              Hop("payment-service", "PaymentProviderTimeoutError", "Timeout de {timeout}ms ao autorizar transação {txid} no provedor de cartão",
                  504, "CardAuthorizationClient.authorize", "/internal/payments/authorize", "POST", "clients/card-authorization.client",
                  raiz=True, codigo="ETIMEDOUT", atraso_ms=(5000, 5050)),
              Hop("checkout-service", "UpstreamServiceError", "payment-service respondeu 504 ao autorizar pedido {order}",
                  502, "CheckoutService.placeOrder", CHECKOUT_EP, "POST", "checkout/checkout.service", prob=0.95),
              Hop("api-gateway", "GatewayTimeoutError", "Upstream checkout-service excedeu o tempo limite",
                  504, "ProxyHandler.forward", CHECKOUT_EP, "POST", "proxy/proxy.handler", prob=0.8),
          ]),
    Falha("PSP_RATE_LIMIT", "integracao_externa", "payment-service", "Cota de requisições do PSP externo",
          "PSP passa a rejeitar chamadas por excesso de requisições (HTTP 429).",
          "Reduzir concorrência de chamadas, aplicar backoff e solicitar aumento de cota ao PSP.",
          0.8, (5, 25), (6, 18), [
              Hop("payment-service", "PaymentProviderRateLimitError", "Provedor de cartão retornou 429 Too Many Requests (retry-after={retry}s)",
                  429, "CardAuthorizationClient.authorize", "/internal/payments/authorize", "POST", "clients/card-authorization.client",
                  raiz=True, codigo="PSP_429", atraso_ms=(80, 250)),
              Hop("checkout-service", "UpstreamServiceError", "payment-service respondeu 429 ao autorizar pedido {order}",
                  502, "CheckoutService.placeOrder", CHECKOUT_EP, "POST", "checkout/checkout.service", prob=0.9),
          ]),
    Falha("CARRIER_API_DOWN", "integracao_externa", "shipping-service", "API da transportadora parceira",
          "API externa de cotação de frete fica indisponível (HTTP 503).",
          "Ativar tabela de frete de contingência e acompanhar status da transportadora.",
          1.0, (10, 60), (3, 10), [
              Hop("shipping-service", "CarrierUnavailableError", "Transportadora parceira retornou 503 na cotação para CEP {cep}",
                  503, "FreightQuoteClient.quote", "/internal/shipping/quote", "POST", "clients/freight-quote.client",
                  raiz=True, codigo="CARRIER_503", atraso_ms=(300, 1200)),
              Hop("checkout-service", "UpstreamServiceError", "Falha ao calcular frete do carrinho {cart}: shipping-service respondeu 503",
                  502, "CheckoutService.quoteShipping", "/api/v1/checkout/shipping-quote", "POST", "checkout/checkout.service", prob=0.9),
              Hop("api-gateway", "BadGatewayError", "Upstream checkout-service respondeu 502",
                  502, "ProxyHandler.forward", "/api/v1/checkout/shipping-quote", "POST", "proxy/proxy.handler", prob=0.6),
          ]),
    Falha("DB_POOL_EXHAUSTED", "banco_de_dados", "inventory-service", "Pool de conexões do banco de estoque",
          "Pool de conexões do banco do estoque se esgota após consultas lentas.",
          "Identificar consultas lentas, ajustar tamanho do pool e timeouts, reiniciar instâncias afetadas.",
          1.2, (6, 35), (5, 16), [
              Hop("inventory-service", "ConnectionPoolTimeoutError", "Não foi possível obter conexão do pool em {timeout}ms (ativas={active}/{active})",
                  503, "StockRepository.reserve", "/internal/inventory/reservations", "POST", "inventory/stock.repository",
                  raiz=True, codigo="POOL_TIMEOUT", atraso_ms=(3000, 3100)),
              Hop("checkout-service", "UpstreamServiceError", "inventory-service respondeu 503 ao reservar itens do pedido {order}",
                  502, "CheckoutService.reserveStock", CHECKOUT_EP, "POST", "checkout/checkout.service", prob=0.85),
              Hop("cart-service", "UpstreamServiceError", "inventory-service indisponível ao validar disponibilidade do SKU {sku}",
                  502, "CartService.addItem", "/api/v1/cart/items", "POST", "cart/cart.service", prob=0.35),
              Hop("api-gateway", "BadGatewayError", "Upstream checkout-service respondeu 502",
                  502, "ProxyHandler.forward", CHECKOUT_EP, "POST", "proxy/proxy.handler", prob=0.5),
          ]),
    Falha("ORDER_DB_DEADLOCK", "concorrencia", "order-service", "Transações concorrentes na tabela de pedidos",
          "Transações concorrentes de criação de pedido entram em deadlock.",
          "Revisar ordem de bloqueio das tabelas, reduzir escopo da transação e aplicar retry idempotente.",
          0.8, (5, 20), (2, 7), [
              Hop("order-service", "DeadlockDetectedError", "Transação {txid} escolhida como vítima de deadlock ao gravar pedido {order}",
                  500, "OrderRepository.create", "/internal/orders", "POST", "orders/order.repository",
                  raiz=True, codigo="SQL_1205", atraso_ms=(150, 900)),
              Hop("checkout-service", "UpstreamServiceError", "order-service respondeu 500 ao criar pedido {order}",
                  502, "CheckoutService.placeOrder", CHECKOUT_EP, "POST", "checkout/checkout.service", prob=0.9),
          ]),
    Falha("STOCK_OPTIMISTIC_LOCK", "concorrencia", "inventory-service", "Atualização concorrente do saldo de estoque",
          "Picos de compra do mesmo SKU geram conflitos de versão na reserva de estoque.",
          "Aplicar reserva atômica ou fila por SKU e retry com backoff.",
          0.9, (5, 25), (4, 12), [
              Hop("inventory-service", "OptimisticLockError", "Versão do saldo do SKU {sku} alterada durante a reserva (esperada {v}, atual {v2})",
                  409, "StockService.reserve", "/internal/inventory/reservations", "POST", "inventory/stock.service",
                  raiz=True, codigo="VERSION_CONFLICT", atraso_ms=(20, 120)),
              Hop("checkout-service", "StockReservationError", "Não foi possível reservar o SKU {sku} para o pedido {order}",
                  409, "CheckoutService.reserveStock", CHECKOUT_EP, "POST", "checkout/checkout.service", prob=0.9),
          ]),
    Falha("JWKS_FETCH_FAIL", "autenticacao", "auth-service", "Chaves públicas (JWKS) do provedor de identidade",
          "auth-service não consegue atualizar as chaves de assinatura e passa a rejeitar tokens válidos.",
          "Restabelecer acesso ao endpoint JWKS, estender cache das chaves e invalidar cache incorreto.",
          1.0, (5, 30), (10, 30), [
              Hop("auth-service", "JwksRefreshError", "Falha ao atualizar JWKS do provedor de identidade: HTTP 500",
                  500, "JwksCache.refresh", None, None, "auth/jwks.cache",
                  raiz=True, codigo="JWKS_REFRESH", prob=0.12, correlacionado=False, atraso_ms=(1, 5)),
              Hop("auth-service", "TokenValidationError", "Assinatura do token não verificável: kid {kid} não encontrado",
                  401, "TokenService.verify", "/internal/auth/verify", "POST", "auth/token.service", atraso_ms=(1, 10)),
              Hop("api-gateway", "UnauthorizedError", "Token rejeitado pelo auth-service para {endpoint}",
                  401, "AuthMiddleware.authenticate", "{endpoint}", "{metodo}", "middleware/auth.middleware", prob=0.95),
          ]),
    Falha("IDP_CLIENT_SECRET", "autenticacao", "auth-service", "Credencial do cliente no provedor de identidade",
          "Segredo do cliente OAuth foi rotacionado no provedor e não atualizado no auth-service.",
          "Atualizar o segredo no cofre de configuração e reiniciar o auth-service.",
          0.6, (10, 40), (3, 9), [
              Hop("auth-service", "OAuthClientAuthError", "Provedor de identidade rejeitou a credencial do cliente: invalid_client",
                  401, "OAuthClient.exchangeCode", "/internal/auth/token", "POST", "auth/oauth.client",
                  raiz=True, codigo="INVALID_CLIENT", atraso_ms=(100, 400)),
              Hop("api-gateway", "UnauthorizedError", "Falha no login: auth-service respondeu 401",
                  401, "AuthMiddleware.login", "/api/v1/auth/login", "POST", "middleware/auth.middleware", prob=0.85),
          ]),
    Falha("REDIS_DOWN", "indisponibilidade_recurso", "cart-service", "Cluster Redis de sessões e carrinho",
          "Cluster Redis usado pelo carrinho deixa de aceitar conexões.",
          "Restabelecer o nó Redis, verificar failover e habilitar fallback de leitura no banco.",
          1.0, (5, 30), (8, 22), [
              Hop("cart-service", "CacheConnectionError", "Conexão com Redis recusada (ECONNREFUSED) ao ler carrinho {cart}",
                  503, "CartCache.get", "/api/v1/cart", "GET", "cart/cart.cache",
                  raiz=True, codigo="ECONNREFUSED", atraso_ms=(1, 30)),
              Hop("api-gateway", "ServiceUnavailableError", "Upstream cart-service respondeu 503",
                  503, "ProxyHandler.forward", "/api/v1/cart", "GET", "proxy/proxy.handler", prob=0.7),
          ]),
    Falha("SEARCH_CLUSTER_RED", "indisponibilidade_recurso", "search-service", "Cluster do índice de busca",
          "Cluster do índice de busca entra em estado vermelho e rejeita consultas.",
          "Recuperar shards primários, reduzir carga de indexação e redirecionar para réplica.",
          0.9, (8, 50), (8, 25), [
              Hop("search-service", "SearchClusterUnavailableError", "Consulta rejeitada: shards primários indisponíveis no índice products-v{v}",
                  503, "ProductSearchRepository.query", "/internal/search/products", "GET", "search/product-search.repository",
                  raiz=True, codigo="CLUSTER_RED", atraso_ms=(20, 200)),
              Hop("catalog-service", "UpstreamServiceError", "search-service respondeu 503 para a busca do usuário",
                  502, "CatalogController.search", "/api/v1/catalog/search", "GET", "catalog/catalog.controller", prob=0.9),
              Hop("api-gateway", "BadGatewayError", "Upstream catalog-service respondeu 502",
                  502, "ProxyHandler.forward", "/api/v1/catalog/search", "GET", "proxy/proxy.handler", prob=0.5),
          ]),
    Falha("SEARCH_OOM", "indisponibilidade_recurso", "search-service", "Memória do processo search-service",
          "Instâncias do search-service esgotam a memória e reiniciam em ciclo.",
          "Aumentar limite de memória, investigar vazamento na versão atual e limitar tamanho das respostas.",
          0.6, (10, 40), (5, 15), [
              Hop("search-service", "FatalHeapOutOfMemory", "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory",
                  None, "ProductSearchService.aggregateFacets", None, None, "search/product-search.service",
                  raiz=True, codigo="OOM", nivel="fatal", prob=0.08, correlacionado=False, atraso_ms=(1, 5)),
              Hop("catalog-service", "UpstreamConnectionError", "socket hang up ao chamar search-service",
                  502, "SearchClient.query", "/api/v1/catalog/search", "GET", "clients/search.client", codigo="ECONNRESET"),
              Hop("api-gateway", "BadGatewayError", "Upstream catalog-service respondeu 502",
                  502, "ProxyHandler.forward", "/api/v1/catalog/search", "GET", "proxy/proxy.handler", prob=0.5),
          ], versao="3.8.0"),
    Falha("BROKER_UNREACHABLE", "indisponibilidade_recurso", "notification-service", "Broker de mensagens (AMQP)",
          "Broker de mensagens fica inacessível; eventos de pedido não são publicados nem consumidos.",
          "Restabelecer o broker, reprocessar a outbox de eventos e verificar filas com mensagens pendentes.",
          0.7, (10, 45), (3, 10), [
              Hop("notification-service", "BrokerConnectionError", "Conexão AMQP perdida com o broker (ECONNREFUSED); consumidor order.created parado",
                  None, "AmqpConsumer.connect", None, None, "messaging/amqp.consumer",
                  raiz=True, codigo="ECONNREFUSED", prob=0.15, correlacionado=False, atraso_ms=(1, 5)),
              Hop("order-service", "EventPublishError", "Falha ao publicar evento order.created do pedido {order}: canal AMQP fechado",
                  500, "OrderEventsPublisher.publish", "/internal/orders", "POST", "orders/order-events.publisher", atraso_ms=(5, 50)),
          ]),
    Falha("NULL_PRODUCT_ATTR", "excecao_aplicacao", "catalog-service", "Código da versão recém-implantada do catalog-service",
          "Nova versão do catalog-service não trata produtos sem atributo de variação.",
          "Reverter para a versão anterior e corrigir o tratamento de atributos opcionais.",
          1.0, (10, 60), (4, 14), [
              Hop("catalog-service", "TypeError", "Cannot read properties of undefined (reading 'variants') no produto {product}",
                  500, "ProductMapper.toDetail", "/api/v1/catalog/products/{product}", "GET", "catalog/product.mapper",
                  raiz=True, atraso_ms=(5, 40)),
              Hop("api-gateway", "InternalServerError", "Upstream catalog-service respondeu 500",
                  500, "ProxyHandler.forward", "/api/v1/catalog/products/{product}", "GET", "proxy/proxy.handler", prob=0.6),
          ], versao="2.14.0"),
    Falha("PRICE_CALC_RANGE", "excecao_aplicacao", "checkout-service", "Código de cálculo de parcelas do checkout-service",
          "Nova versão do checkout calcula parcelas com divisão por zero para um meio de pagamento.",
          "Reverter a versão e adicionar validação do número de parcelas.",
          0.7, (8, 40), (3, 9), [
              Hop("checkout-service", "RangeError", "Valor de parcela inválido (Infinity) para pedido {order} em {inst}x",
                  500, "InstallmentCalculator.compute", CHECKOUT_EP, "POST", "checkout/installment.calculator",
                  raiz=True, atraso_ms=(5, 30)),
              Hop("api-gateway", "InternalServerError", "Upstream checkout-service respondeu 500",
                  500, "ProxyHandler.forward", CHECKOUT_EP, "POST", "proxy/proxy.handler", prob=0.6),
          ], versao="5.2.1"),
    Falha("COUPON_RULE_INVALID", "configuracao", "promotion-service", "Regra de cupom cadastrada com formato inválido",
          "Campanha publicada com regra de cupom malformada quebra a avaliação de descontos.",
          "Desativar a campanha, corrigir a regra e validar o esquema no cadastro.",
          0.8, (10, 60), (3, 10), [
              Hop("promotion-service", "CouponRuleParseError", "Regra da campanha {campaign} inválida: campo 'minOrderValue' ausente",
                  500, "CouponRuleEngine.evaluate", "/internal/promotions/evaluate", "POST", "promotions/coupon-rule.engine",
                  raiz=True, codigo="RULE_SCHEMA", atraso_ms=(5, 40)),
              Hop("checkout-service", "UpstreamServiceError", "promotion-service respondeu 500 ao aplicar cupom no carrinho {cart}",
                  502, "CheckoutService.applyCoupon", "/api/v1/checkout/coupon", "POST", "checkout/checkout.service", prob=0.9),
          ]),
    Falha("CARRIER_TLS_EXPIRED", "configuracao", "shipping-service", "Certificado TLS do cliente para a transportadora",
          "Certificado usado na conexão mTLS com a transportadora expira.",
          "Renovar e implantar o certificado; configurar alerta de expiração.",
          0.5, (15, 60), (3, 9), [
              Hop("shipping-service", "TlsHandshakeError", "Handshake TLS falhou com a transportadora: certificate has expired",
                  502, "FreightQuoteClient.quote", "/internal/shipping/quote", "POST", "clients/freight-quote.client",
                  raiz=True, codigo="CERT_HAS_EXPIRED", atraso_ms=(30, 120)),
              Hop("checkout-service", "UpstreamServiceError", "Falha ao calcular frete do carrinho {cart}: shipping-service respondeu 502",
                  502, "CheckoutService.quoteShipping", "/api/v1/checkout/shipping-quote", "POST", "checkout/checkout.service", prob=0.9),
          ]),
    Falha("PSP_DNS_FAIL", "rede", "payment-service", "Resolução DNS do domínio do PSP",
          "payment-service não consegue resolver o nome do host do provedor de pagamento.",
          "Verificar resolvedor DNS do cluster e a zona do provedor; usar cache DNS com TTL adequado.",
          0.6, (5, 25), (4, 12), [
              Hop("payment-service", "DnsResolutionError", "getaddrinfo ENOTFOUND api.psp-cartoes.example",
                  502, "CardAuthorizationClient.authorize", "/internal/payments/authorize", "POST", "clients/card-authorization.client",
                  raiz=True, codigo="ENOTFOUND", atraso_ms=(10, 60)),
              Hop("checkout-service", "UpstreamServiceError", "payment-service respondeu 502 ao autorizar pedido {order}",
                  502, "CheckoutService.placeOrder", CHECKOUT_EP, "POST", "checkout/checkout.service", prob=0.9),
          ]),
]

# Erros de fundo, sem relação com incidentes injetados.
RUIDO = [
    (3.0, Hop("checkout-service", "CouponExpiredError", "Cupom {coupon} expirado", 400, "CouponValidator.validate", "/api/v1/checkout/coupon", "POST", "checkout/coupon.validator")),
    (2.5, Hop("shipping-service", "InvalidPostalCodeError", "CEP {cep} inválido para cotação", 400, "PostalCodeValidator.validate", "/internal/shipping/quote", "POST", "shipping/postal-code.validator")),
    (2.0, Hop("payment-service", "CardDeclinedError", "Transação {txid} recusada pelo emissor (código 51)", 402, "CardAuthorizationClient.authorize", "/internal/payments/authorize", "POST", "clients/card-authorization.client", codigo="ISSUER_51")),
    (1.5, Hop("api-gateway", "ClientClosedRequestError", "Cliente encerrou a conexão antes da resposta", 499, "ProxyHandler.forward", "{endpoint}", "{metodo}", "proxy/proxy.handler")),
    (1.0, Hop("catalog-service", "ProductNotFoundError", "Produto {product} não encontrado", 404, "ProductService.findById", "/api/v1/catalog/products/{product}", "GET", "catalog/product.service")),
    (0.8, Hop("cart-service", "CartItemLimitError", "Carrinho {cart} excede o limite de 50 itens", 422, "CartService.addItem", "/api/v1/cart/items", "POST", "cart/cart.service")),
    (0.6, Hop("order-service", "OrderNotFoundError", "Pedido {order} não encontrado para o cliente", 404, "OrderService.findForCustomer", "/api/v1/orders/{order}", "GET", "orders/order.service")),
    (0.5, Hop("payment-service", "PaymentProviderTimeoutError", "Timeout de {timeout}ms ao autorizar transação {txid} no provedor de cartão", 504, "CardAuthorizationClient.authorize", "/internal/payments/authorize", "POST", "clients/card-authorization.client", codigo="ETIMEDOUT")),
    (0.4, Hop("notification-service", "EmailDeliveryError", "Provedor de e-mail rejeitou envio para destinatário inválido", None, "EmailSender.send", None, None, "email/email.sender", correlacionado=False, codigo="SMTP_550")),
    (0.4, Hop("inventory-service", "ConnectionPoolTimeoutError", "Não foi possível obter conexão do pool em {timeout}ms (ativas={active}/{active})", 503, "StockRepository.reserve", "/internal/inventory/reservations", "POST", "inventory/stock.repository", codigo="POOL_TIMEOUT")),
]
RUIDO_POR_HORA = 6.0
ESCALA_TAXA = 0.12  # ajusta o volume total para a escala reduzida
MINIMO_POR_FALHA = 2
ENDPOINTS_GERAIS = [("/api/v1/catalog/products", "GET"), ("/api/v1/cart", "GET"), ("/api/v1/cart/items", "POST"),
                    (CHECKOUT_EP, "POST"), ("/api/v1/orders", "GET"), ("/api/v1/catalog/search", "GET")]


def trafego_relativo(t: datetime) -> float:
    """Curva diária de tráfego (horário de Brasília = UTC-3), entre 0,15 e 1,0."""
    h = ((t.hour - 3) % 24) + t.minute / 60
    base = 0.15 + 0.85 * max(0.0, math.sin(math.pi * (h - 6) / 18)) if 6 <= h <= 24 else 0.15
    pico_noite = 0.25 * math.exp(-((h - 21) ** 2) / 4)
    return min(1.0, base + pico_noite)


class Gerador:
    def __init__(self, seed: int):
        self.rng = random.Random(seed)

    def uid(self) -> str:
        return str(uuid.UUID(int=self.rng.getrandbits(128), version=4))

    def vars(self) -> dict[str, str]:
        r = self.rng
        endpoint, metodo = r.choice(ENDPOINTS_GERAIS)
        return {
            "timeout": str(r.choice([3000, 5000])), "txid": f"tx_{r.getrandbits(40):010x}",
            "order": f"PED-{r.randint(100000, 999999)}", "cep": f"{r.randint(10000, 99999)}-{r.randint(0, 999):03d}",
            "cart": self.uid(), "sku": f"SKU-{r.randint(10000, 99999)}", "active": str(r.choice([20, 30, 50])),
            "v": str(r.randint(3, 9)), "v2": str(r.randint(10, 14)), "kid": f"k{r.getrandbits(24):06x}",
            "product": str(r.randint(1000000, 9999999)), "inst": str(r.choice([0, 0, 1, 10, 12])),
            "campaign": f"BLACK{r.randint(1, 40):02d}", "coupon": f"CUPOM{r.randint(100, 999)}",
            "retry": str(r.choice([1, 2, 5, 10])), "endpoint": endpoint, "metodo": metodo,
        }

    def pilha(self, hop: Hop, tipo: str, msg: str) -> str:
        r = self.rng
        classe, metodo = hop.origem.split(".", 1)
        linhas = [f"{tipo}: {msg}",
                  f"    at {classe}.{metodo} (/app/dist/{hop.arquivo}.js:{r.randint(20, 400)}:{r.randint(5, 40)})",
                  f"    at async {classe}.{r.choice(['handle', 'execute', 'run'])} (/app/dist/{hop.arquivo}.js:{r.randint(20, 400)}:{r.randint(5, 40)})",
                  "    at async /app/node_modules/@nestjs/core/router/router-execution-context.js:46:28"]
        return "\n".join(linhas)

    def evento(self, hop: Hop, quando: datetime, correlacao: str | None, v: dict[str, str], versao: str | None) -> dict:
        msg = hop.mensagem.format(**v)
        payload = {
            "environment": AMBIENTE, "level": hop.nivel, "type": hop.tipo, "message": msg,
            "occurredAt": quando.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "origin": hop.origem, "stackTrace": self.pilha(hop, hop.tipo, msg),
        }
        if hop.endpoint:
            payload["endpoint"] = hop.endpoint.format(**v)
            payload["httpMethod"] = (hop.metodo or "GET").format(**v)
        if hop.status is not None:
            payload["httpStatus"] = hop.status
        if correlacao and hop.correlacionado:
            payload["correlationId"] = correlacao
        meta = {"service": hop.servico, "operation": hop.origem}
        if hop.codigo:
            meta["code"] = hop.codigo
        meta["version"] = versao or "1.0.0"
        payload["metadata"] = meta
        return payload


def sortear_inicio(g: Gerador) -> datetime:
    total = (FIM - INICIO - timedelta(hours=2)).total_seconds()
    while True:
        t = INICIO + timedelta(seconds=g.rng.uniform(0, total))
        if g.rng.random() < trafego_relativo(t):
            return t


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--seed", type=int, default=20261110)
    ap.add_argument("--incidentes", type=int, default=50)
    ap.add_argument("--saida", default=str(Path(__file__).resolve().parent.parent / "dados"))
    a = ap.parse_args()
    g = Gerador(a.seed)
    saida = Path(a.saida)
    saida.mkdir(parents=True, exist_ok=True)

    eventos: list[dict] = []  # {"app", "payload", "incident_id", "is_root", "request_id"}
    incidentes: list[dict] = []
    pesos = [f.peso for f in FALHAS]

    sorteio = [f for f in FALHAS for _ in range(MINIMO_POR_FALHA)][:a.incidentes]
    sorteio += g.rng.choices(FALHAS, weights=pesos, k=max(0, a.incidentes - len(sorteio)))
    g.rng.shuffle(sorteio)
    for n, f in enumerate(sorteio, 1):
        inicio = sortear_inicio(g)
        dur = timedelta(minutes=round(g.rng.uniform(*f.duracao_min), 2))
        fim = inicio + dur
        inc_id = f"INC-{n:03d}"
        intensidade = g.rng.uniform(*f.taxa_pico) * ESCALA_TAXA
        t = inicio
        n_req = 0
        evs_inc = []
        forcou_raiz = False
        while t < fim:
            taxa = max(0.15, intensidade * trafego_relativo(t))
            t += timedelta(seconds=g.rng.expovariate(taxa / 60))
            if t >= fim:
                break
            n_req += 1
            req = g.uid()
            v = g.vars()
            atraso = 0
            for hop in f.hops:
                incluir = g.rng.random() < hop.prob
                if hop.raiz and not forcou_raiz:
                    incluir, forcou_raiz = True, True
                if not incluir:
                    continue
                atraso += g.rng.randint(*hop.atraso_ms)
                quando = t + timedelta(milliseconds=atraso)
                ev = g.evento(hop, quando, req, v, f.versao if hop.servico == f.servico_raiz else None)
                evs_inc.append({"app": hop.servico, "payload": ev, "incident_id": inc_id,
                                "is_root": hop.raiz, "request_id": req if hop.correlacionado else ""})
        eventos.extend(evs_inc)
        incidentes.append({
            "incident_id": inc_id, "fault_code": f.codigo, "category": f.categoria,
            "root_service": f.servico_raiz, "root_component": f.componente_raiz,
            "description": f.descricao, "expected_remediation": f.remediacao,
            "deployed_version": f.versao or "",
            "injected_at": inicio.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "restored_at": fim.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "simulated_duration_s": round(dur.total_seconds(), 3),
            "affected_requests": n_req, "events": len(evs_inc),
            "root_events": sum(1 for e in evs_inc if e["is_root"]),
            "services_with_events": ";".join(sorted({e["app"] for e in evs_inc})),
        })

    # Ruído de fundo (processo de Poisson modulado pelo tráfego)
    t = INICIO
    pesos_r = [p for p, _ in RUIDO]
    while True:
        t += timedelta(seconds=g.rng.expovariate(RUIDO_POR_HORA / 3600))
        if t >= FIM:
            break
        if g.rng.random() > trafego_relativo(t):
            continue
        hop = g.rng.choices([h for _, h in RUIDO], weights=pesos_r)[0]
        req = g.uid()
        eventos.append({"app": hop.servico, "payload": g.evento(hop, t, req, g.vars(), None),
                        "incident_id": "", "is_root": False, "request_id": req if hop.correlacionado else ""})

    eventos.sort(key=lambda e: e["payload"]["occurredAt"])
    for i, e in enumerate(eventos, 1):
        e["seq"] = i

    # 1) Eventos no formato do contrato POST /events (sem gabarito)
    with open(saida / "eventos.jsonl", "w", encoding="utf-8", newline="\n") as fh:
        for e in eventos:
            fh.write(json.dumps({"seq": e["seq"], "application": e["app"], "payload": e["payload"]}, ensure_ascii=False) + "\n")

    # 2) Eventos em CSV (sem gabarito)
    cols = ["seq", "application", "environment", "level", "type", "message", "occurredAt", "origin", "endpoint",
            "httpMethod", "httpStatus", "correlationId", "meta_service", "meta_operation", "meta_code", "meta_version", "stackTrace"]
    with open(saida / "eventos.csv", "w", encoding="utf-8-sig", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=cols)
        w.writeheader()
        for e in eventos:
            p = e["payload"]
            m = p.get("metadata", {})
            w.writerow({"seq": e["seq"], "application": e["app"], **{k: p.get(k, "") for k in cols if k in p},
                        "meta_service": m.get("service", ""), "meta_operation": m.get("operation", ""),
                        "meta_code": m.get("code", ""), "meta_version": m.get("version", "")})

    # 3) Gabarito por evento e por incidente (separado, para permitir avaliação às cegas)
    with open(saida / "gabarito_eventos.csv", "w", encoding="utf-8-sig", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(["seq", "incident_id", "is_root_cause_event", "request_id"])
        for e in eventos:
            w.writerow([e["seq"], e["incident_id"], "true" if e["is_root"] else "false", e["request_id"]])
    with open(saida / "gabarito_incidentes.csv", "w", encoding="utf-8-sig", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=list(incidentes[0].keys()))
        w.writeheader()
        w.writerows(incidentes)
    with open(saida / "gabarito_incidentes.json", "w", encoding="utf-8") as fh:
        json.dump(incidentes, fh, ensure_ascii=False, indent=2)

    # 4) Janelas de análise (sem rótulos): início/fim de cada incidente com margem
    with open(saida / "janelas_analise.csv", "w", encoding="utf-8-sig", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(["window_id", "start", "end"])
        for inc in incidentes:
            ini = datetime.fromisoformat(inc["injected_at"].replace("Z", "+00:00")) - MARGEM_JANELA
            fim = datetime.fromisoformat(inc["restored_at"].replace("Z", "+00:00")) + MARGEM_JANELA
            w.writerow([inc["incident_id"], ini.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
                        fim.isoformat(timespec="milliseconds").replace("+00:00", "Z")])

    # 5) Parâmetros para reprodução
    parametros = {
        "gerador_versao": VERSAO_GERADOR, "seed": a.seed, "incidentes": a.incidentes,
        "periodo_utc": [INICIO.isoformat(), FIM.isoformat()], "ambiente": AMBIENTE,
        "margem_janela_min": MARGEM_JANELA.total_seconds() / 60, "ruido_por_hora_no_pico": RUIDO_POR_HORA, "escala_taxa": ESCALA_TAXA, "minimo_incidentes_por_falha": MINIMO_POR_FALHA,
        "servicos": SERVICOS, "categorias": CATEGORIAS,
        "falhas": [{"codigo": f.codigo, "categoria": f.categoria, "servico_raiz": f.servico_raiz,
                    "componente_raiz": f.componente_raiz, "peso_sorteio": f.peso,
                    "duracao_min": f.duracao_min, "requisicoes_afetadas_por_min_no_pico": f.taxa_pico,
                    "saltos": [{"servico": h.servico, "tipo": h.tipo, "status": h.status, "probabilidade": h.prob,
                                "raiz": h.raiz, "correlacionado": h.correlacionado} for h in f.hops]} for f in FALHAS],
        "ruido": [{"peso": p, "servico": h.servico, "tipo": h.tipo, "status": h.status} for p, h in RUIDO],
        "totais": {"eventos": len(eventos), "eventos_de_incidente": sum(1 for e in eventos if e["incident_id"]),
                   "eventos_de_ruido": sum(1 for e in eventos if not e["incident_id"])},
    }
    with open(saida / "parametros_simulacao.json", "w", encoding="utf-8") as fh:
        json.dump(parametros, fh, ensure_ascii=False, indent=2)
    print(f"{len(eventos)} eventos e {len(incidentes)} incidentes gravados em {saida}")


if __name__ == "__main__":
    main()
