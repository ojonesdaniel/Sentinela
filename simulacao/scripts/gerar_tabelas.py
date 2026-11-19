"""Preenche as tabelas da seção de resultados a partir dos diagnósticos reais do agente.

Entradas (geradas pelos outros scripts):
  dados/gabarito_incidentes.csv, dados/gabarito_eventos.csv, dados/eventos.jsonl
  resultados/ingestao_*.csv                    (issueId atribuído pelo Sentinela a cada evento)
  resultados/avaliacao/janelas.jsonl            (diagnósticos por incidente, Tabela 1)
  resultados/avaliacao/issues.jsonl             (diagnósticos por issue, Tabela 2)
  resultados/avaliacao/avaliacao_recomendacoes.csv  (preenchido por avaliadores humanos)

Critérios:
  Serviço de origem correto  = serviço da causa raiz apontado pelo agente igual ao do gabarito.
  Causa raiz correta         = categoria apontada pelo agente igual à do gabarito.
  Recomendação compatível    = julgamento humano (coluna "compativel" com S ou N).
  Diagnóstico assertivo      = os três critérios acima verdadeiros.
  Tabela 2: um evento é previsto como incidente se a issue dele foi diagnosticada com incidente=true.
            Positivo real = evento pertence a um incidente injetado (gabarito_eventos.csv).
            A regra de referência (status HTTP >= 500 ou sem status) é calculada sobre os mesmos eventos.

Uso: python gerar_tabelas.py
"""
import csv
import glob
import json
import os
from collections import defaultdict

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DADOS = os.path.join(BASE, "dados")
RES = os.path.join(BASE, "resultados")
AVAL = os.path.join(RES, "avaliacao")

ROTULOS = {
    "indisponibilidade_recurso": "Indisponibilidade de recurso", "integracao_externa": "Integração externa",
    "configuracao": "Configuração", "banco_de_dados": "Banco de dados", "excecao_aplicacao": "Exceção de aplicação",
    "autenticacao": "Autenticação", "concorrencia": "Concorrência", "rede": "Rede",
}
ORDEM = list(ROTULOS)


def ler_csv(caminho):
    with open(caminho, encoding="utf-8-sig", newline="") as fh:
        return list(csv.DictReader(fh))


def escrever_csv(caminho, linhas, colunas):
    with open(caminho, "w", encoding="utf-8-sig", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=colunas)
        w.writeheader()
        w.writerows(linhas)


def ultimos(caminho):
    """Último registro de cada id (permite refazer diagnósticos que falharam)."""
    registros = {}
    if os.path.exists(caminho):
        with open(caminho, encoding="utf-8") as fh:
            for linha in fh:
                if linha.strip():
                    r = json.loads(linha)
                    registros[r["id"]] = r
    return registros


def pct(a, b):
    return f"{100 * a / b:.1f}%".replace(".", ",") if b else "—"


def mesmo_servico(previsto, esperado):
    p = (previsto or "").strip().lower()
    return bool(p) and (p == esperado.lower() or esperado.lower() in p)


def tabela1():
    gabarito = {i["incident_id"]: i for i in ler_csv(os.path.join(DADOS, "gabarito_incidentes.csv"))}
    janelas = ultimos(os.path.join(AVAL, "janelas.jsonl"))
    caminho_humano = os.path.join(AVAL, "avaliacao_recomendacoes.csv")
    humano = {r["incident_id"]: r for r in ler_csv(caminho_humano)} if os.path.exists(caminho_humano) else {}

    detalhe, para_avaliar = [], []
    for inc_id, r in sorted(janelas.items()):
        g = gabarito[inc_id]
        res = r.get("resultado") or {}
        servico_ok = mesmo_servico(res.get("rootCauseService"), g["root_service"])
        causa_ok = res.get("category") == g["category"]
        compat = (humano.get(inc_id, {}).get("compativel") or "").strip().upper()[:1]
        recomendacoes = " | ".join(res.get("recommendations") or [])
        detalhe.append({
            "incident_id": inc_id, "fault_code": g["fault_code"], "categoria_esperada": g["category"],
            "servico_esperado": g["root_service"], "componente_esperado": g["root_component"],
            "status_diagnostico": "concluído" if r.get("resultado") else f"falhou: {r.get('erro')}",
            "categoria_agente": res.get("category") or "", "servico_agente": res.get("rootCauseService") or "",
            "componente_agente": res.get("rootCauseComponent") or "", "hipotese_agente": res.get("hypothesis") or "",
            "confianca_agente": res.get("confidence") if res.get("confidence") is not None else "",
            "servico_correto": "S" if servico_ok else "N", "causa_raiz_correta": "S" if causa_ok else "N",
            "recomendacao_compativel": compat, "remediacao_esperada": g["expected_remediation"],
            "recomendacoes_agente": recomendacoes, "latencia_ms": r.get("latencia_ms"),
            "tokens_entrada": r.get("tokens_entrada"), "tokens_saida": r.get("tokens_saida"),
            "passos": len(r.get("passos") or []), "modelo": r.get("modelo"), "prompt_versao": r.get("prompt_versao"),
        })
        para_avaliar.append({
            "incident_id": inc_id, "descricao_falha": g["description"], "remediacao_esperada": g["expected_remediation"],
            "hipotese_agente": res.get("hypothesis") or "", "recomendacoes_agente": recomendacoes,
            "compativel": humano.get(inc_id, {}).get("compativel", ""), "avaliador": humano.get(inc_id, {}).get("avaliador", ""),
            "observacao": humano.get(inc_id, {}).get("observacao", ""),
        })
    if para_avaliar:
        escrever_csv(caminho_humano, para_avaliar, list(para_avaliar[0].keys()))
    if detalhe:
        escrever_csv(os.path.join(AVAL, "detalhe_incidentes.csv"), detalhe, list(detalhe[0].keys()))

    por_cat = defaultdict(list)
    for d in detalhe:
        por_cat[d["categoria_esperada"]].append(d)
    linhas = []
    tot = defaultdict(int)
    for cat in ORDEM:
        itens = por_cat.get(cat)
        if not itens:
            continue
        n = len(itens)
        s = sum(d["servico_correto"] == "S" for d in itens)
        c = sum(d["causa_raiz_correta"] == "S" for d in itens)
        avaliados = [d for d in itens if d["recomendacao_compativel"] in ("S", "N")]
        rcomp = sum(d["recomendacao_compativel"] == "S" for d in itens)
        assert_ = sum(d["servico_correto"] == "S" and d["causa_raiz_correta"] == "S" and d["recomendacao_compativel"] == "S" for d in itens)
        completo = len(avaliados) == n
        linhas.append({"Categoria": ROTULOS[cat], "Incidentes": n, "Serviço de origem correto": s, "Causa raiz correta": c,
                       "Recomendação compatível": rcomp if completo else f"{rcomp} (avaliados {len(avaliados)}/{n})",
                       "Diagnóstico assertivo (%)": pct(assert_, n) if completo else "pendente"})
        for k, v in (("n", n), ("s", s), ("c", c), ("r", rcomp), ("a", assert_), ("av", len(avaliados))):
            tot[k] += v
    if linhas:
        completo = tot["av"] == tot["n"]
        linhas.append({"Categoria": "Total", "Incidentes": tot["n"], "Serviço de origem correto": tot["s"],
                       "Causa raiz correta": tot["c"],
                       "Recomendação compatível": tot["r"] if completo else f"{tot['r']} (avaliados {tot['av']}/{tot['n']})",
                       "Diagnóstico assertivo (%)": pct(tot["a"], tot["n"]) if completo else "pendente"})
        escrever_csv(os.path.join(AVAL, "tabela1_por_categoria.csv"), linhas, list(linhas[0].keys()))
    return linhas


def metricas(nome, pares):
    vp = sum(1 for real, prev in pares if real and prev)
    fp = sum(1 for real, prev in pares if not real and prev)
    fn = sum(1 for real, prev in pares if real and not prev)
    vn = sum(1 for real, prev in pares if not real and not prev)
    return {"Abordagem": nome, "VP": vp, "FP": fp, "FN": fn, "VN": vn,
            "Precisão": pct(vp, vp + fp), "Revocação": pct(vp, vp + fn), "Taxa de FP": pct(fp, fp + vn)}


def tabela2():
    issues = ultimos(os.path.join(AVAL, "issues.jsonl"))
    ingestoes = sorted(glob.glob(os.path.join(RES, "ingestao_*.csv")))
    if not issues or not ingestoes:
        return []
    issue_do_evento = {r["seq"]: r["issueId"] for r in ler_csv(ingestoes[-1])}
    real = {r["seq"]: bool(r["incident_id"]) for r in ler_csv(os.path.join(DADOS, "gabarito_eventos.csv"))}
    status = {}
    with open(os.path.join(DADOS, "eventos.jsonl"), encoding="utf-8") as fh:
        for linha in fh:
            e = json.loads(linha)
            status[str(e["seq"])] = e["payload"].get("httpStatus")
    regra = lambda seq: status[seq] is None or status[seq] >= 500  # noqa: E731

    previsao_issue, sem_resposta = {}, []
    for issue_id, r in issues.items():
        valor = (r.get("resultado") or {}).get("isIncident")
        if valor is None:
            sem_resposta.append(issue_id)
        previsao_issue[issue_id] = bool(valor)
    amostra = [seq for seq, iid in issue_do_evento.items() if iid in issues]
    linhas = [
        metricas("Regra por classe de status HTTP (referência, todos os eventos)", [(real[s], regra(s)) for s in real]),
        metricas(f"Regra por classe de status HTTP (referência, mesma amostra: {len(amostra)} eventos)", [(real[s], regra(s)) for s in amostra]),
        metricas(f"Sentinela ({len(issues)} issues, {len(amostra)} eventos)", [(real[s], previsao_issue[issue_do_evento[s]]) for s in amostra]),
    ]
    escrever_csv(os.path.join(AVAL, "tabela2_classificacao.csv"), linhas, list(linhas[0].keys()))
    detalhe = []
    for issue_id, r in issues.items():
        seqs = [s for s, iid in issue_do_evento.items() if iid == issue_id]
        res = r.get("resultado") or {}
        detalhe.append({"issueId": issue_id, "eventos": len(seqs), "eventos_de_incidente": sum(real[s] for s in seqs),
                        "eventos_de_ruido": sum(not real[s] for s in seqs),
                        "incidente_agente": "" if res.get("isIncident") is None else ("S" if res["isIncident"] else "N"),
                        "categoria_agente": res.get("category") or "", "servico_agente": res.get("rootCauseService") or "",
                        "status_diagnostico": "concluído" if r.get("resultado") else f"falhou: {r.get('erro')}",
                        "latencia_ms": r.get("latencia_ms"), "tokens_entrada": r.get("tokens_entrada"), "tokens_saida": r.get("tokens_saida")})
    escrever_csv(os.path.join(AVAL, "detalhe_issues.csv"), detalhe, list(detalhe[0].keys()))
    if sem_resposta:
        print(f"Atenção: {len(sem_resposta)} issue(s) sem resposta de incidente; contadas como 'não incidente'.")
    return linhas


def main():
    os.makedirs(AVAL, exist_ok=True)
    t1, t2 = tabela1(), tabela2()
    for titulo, linhas in (("Tabela 1", t1), ("Tabela 2", t2)):
        print(f"\n{titulo}")
        for l in linhas:
            print(" | ".join(str(v) for v in l.values()))
    try:
        from openpyxl import Workbook
        from openpyxl.styles import Font
        wb = Workbook()
        wb.remove(wb.active)
        for nome in ("tabela1_por_categoria", "tabela2_classificacao", "detalhe_incidentes", "detalhe_issues", "avaliacao_recomendacoes"):
            caminho = os.path.join(AVAL, f"{nome}.csv")
            if not os.path.exists(caminho):
                continue
            ws = wb.create_sheet(nome[:31])
            with open(caminho, encoding="utf-8-sig", newline="") as fh:
                for i, row in enumerate(csv.reader(fh)):
                    ws.append([int(v) if v.isdigit() else v for v in row])
                    if i == 0:
                        for cell in ws[1]:
                            cell.font = Font(bold=True)
            for col in ws.columns:
                ws.column_dimensions[col[0].column_letter].width = min(60, max(10, *(len(str(c.value or "")) for c in col)))
        wb.save(os.path.join(AVAL, "resultados_avaliacao.xlsx"))
        print(f"\nPlanilha: {os.path.join(AVAL, 'resultados_avaliacao.xlsx')}")
    except ImportError:
        print("\nopenpyxl não instalado: use os arquivos CSV em", AVAL)


if __name__ == "__main__":
    main()
