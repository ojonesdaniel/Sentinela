"""Exporta os eventos simulados (dados/eventos.jsonl) como arquivos de log em texto,
um por serviço e um combinado, no formato típico de aplicações Node.js.

Não cria eventos novos: cada linha corresponde a um evento de eventos.jsonl, e o campo
seq permite cruzar com gabarito_eventos.csv.

Uso: python exportar_logs.py
"""
import json
from collections import defaultdict
from pathlib import Path

DADOS = Path(__file__).resolve().parent.parent / "dados"
SAIDA = DADOS / "logs"


def linha(seq: int, servico: str, p: dict) -> str:
    m = p.get("metadata") or {}
    campos = [f"seq={seq}", f"env={p['environment']}", f"version={m.get('version', '')}"]
    if p.get("correlationId"):
        campos.append(f"correlationId={p['correlationId']}")
    if p.get("httpMethod"):
        campos.append(f"http={p['httpMethod']} {p['endpoint']}")
    if p.get("httpStatus") is not None:
        campos.append(f"status={p['httpStatus']}")
    if m.get("code"):
        campos.append(f"code={m['code']}")
    cab = (f"{p['occurredAt']} {p['level'].upper():5} [{servico}] {p['origin']} "
           f"{' '.join(campos)} - {p['type']}: {p['message']}")
    pilha = p.get("stackTrace", "").split("\n")[1:]  # 1ª linha da pilha repete tipo e mensagem
    return "\n".join([cab, *pilha])


def main() -> None:
    SAIDA.mkdir(parents=True, exist_ok=True)
    por_servico: dict[str, list[str]] = defaultdict(list)
    todos: list[str] = []
    with open(DADOS / "eventos.jsonl", encoding="utf-8") as fh:
        for l in fh:
            if not l.strip():
                continue
            e = json.loads(l)
            texto = linha(e["seq"], e["application"], e["payload"])
            por_servico[e["application"]].append(texto)
            todos.append(texto)
    for servico, linhas in sorted(por_servico.items()):
        (SAIDA / f"{servico}.log").write_text("\n".join(linhas) + "\n", encoding="utf-8", newline="\n")
    (SAIDA / "todos-os-servicos.log").write_text("\n".join(todos) + "\n", encoding="utf-8", newline="\n")
    print(f"{len(todos)} eventos exportados em {len(por_servico)} arquivos de serviço + 1 combinado em {SAIDA}")


if __name__ == "__main__":
    main()
