#!/usr/bin/env python3
"""Валідатор технологічної карти Сі (ci.techmap.v1).

1) Перевіряє YAML за JSON Schema (ci.techmap.schema.json).
2) Перевіряє посилальну цілісність: кроки потоків, інтерфейси, залежності,
   прогалини й невідоме мають посилатися на наявні id компонентів.
3) Перевіряє узгодженість класифікатора (9 ознак, клітинки, шари).
4) Сканує текст на схожість із секретами (у карті мають бути лише імена змінних).

Використання (з кореня репозиторію): python3 scripts/validate-techmap.py [docs/ci/ci.techmap.v1.yaml] [docs/ci/ci.techmap.schema.json]
Код виходу: 0 — усе гаразд, 1 — є помилки.
"""
import json
import re
import sys
from pathlib import Path

try:
    import yaml
    from jsonschema import Draft202012Validator
except ImportError:
    print("Потрібні пакети: pip install pyyaml jsonschema")
    sys.exit(2)

REPO_ROOT = Path(__file__).resolve().parent.parent
DOCS = REPO_ROOT / "docs" / "ci"
yaml_path = Path(sys.argv[1]) if len(sys.argv) > 1 else DOCS / "ci.techmap.v1.yaml"
schema_path = Path(sys.argv[2]) if len(sys.argv) > 2 else DOCS / "ci.techmap.schema.json"

errors: list[str] = []
warnings: list[str] = []


def err(msg: str) -> None:
    errors.append(msg)


def warn(msg: str) -> None:
    warnings.append(msg)


raw = yaml_path.read_text(encoding="utf-8")
doc = yaml.safe_load(raw)
schema = json.loads(schema_path.read_text(encoding="utf-8"))

# 1. Схема
Draft202012Validator.check_schema(schema)
for e in sorted(Draft202012Validator(schema).iter_errors(doc), key=lambda e: list(e.absolute_path)):
    loc = "/".join(str(p) for p in e.absolute_path) or "<корінь>"
    err(f"схема: {loc}: {e.message}")

if not errors:
    # 2. Унікальність id
    def ids(section: str) -> list[str]:
        return [x["id"] for x in doc.get(section, [])]

    for section in ("components", "interfaces", "flows", "dependencies", "gaps", "unknowns"):
        seen: set[str] = set()
        for i in ids(section):
            if i in seen:
                err(f"{section}: дубль id {i}")
            seen.add(i)

    comp = {c["id"]: c for c in doc["components"]}
    ifaces = {i["id"]: i for i in doc["interfaces"]}
    deps = {d["id"]: d for d in doc["dependencies"]}

    # 3. Класифікатор
    feats = {f["id"]: f for f in doc["classifier"]["features"]}
    layers = {l["id"]: l for l in doc["classifier"]["layers"]}
    cells = [f["cell"] for f in feats.values()]
    if len(set(cells)) != 9:
        err("класифікатор: 9 ознак мають займати 9 різних клітинок")
    layer_cells = [c for l in layers.values() for c in l["cells"]]
    if sorted(layer_cells) != sorted(cells):
        err("класифікатор: клітинки шарів не збігаються з клітинками ознак")
    for l in layers.values():
        if len(l["cells"]) != l["width"]:
            err(f"шар {l['id']}: width {l['width']} ≠ кількість клітинок {len(l['cells'])}")
    if [l["width"] for l in doc["classifier"]["layers"]] != [1, 2, 3, 2, 1]:
        err("класифікатор: ширини шарів мають бути 1·2·3·2·1 (1·11·111·11·1)")
    for f in feats.values():
        if f["cell"] not in layers[f["layer"]]["cells"]:
            err(f"ознака {f['id']}: клітинка {f['cell']} не належить шару {f['layer']}")
    axis = {f["cell"] for f in feats.values() if f.get("axis")}
    if axis != {"(1,1)", "(2,2)", "(3,3)"}:
        err("класифікатор: вісь має бути головною діагоналлю (1,1),(2,2),(3,3)")

    # 4. Компоненти
    for c in comp.values():
        cid = c["id"]
        if c["feature"] not in feats:
            err(f"{cid}: невідома ознака {c['feature']}")
        else:
            if feats[c["feature"]]["layer"] != c["layer"]:
                err(f"{cid}: шар {c['layer']} не збігається з шаром ознаки {c['feature']} ({feats[c['feature']]['layer']})")
        for sf in c.get("secondary_features", []):
            if sf not in feats:
                err(f"{cid}: невідома додаткова ознака {sf}")
        if "part_of" in c and c["part_of"] not in comp:
            err(f"{cid}: part_of → неіснуючий компонент {c['part_of']}")
        if c["status"]["state"] in ("ok", "degraded", "down") and not c["status"]["evidence"].strip():
            err(f"{cid}: статус без доказів")

    # 5. Інтерфейси
    for i in ifaces.values():
        if i["component"] not in comp:
            err(f"{i['id']}: компонент {i['component']} не існує")
        if i.get("reconstructed") and i["verified"] == "confirmed":
            err(f"{i['id']}: відновлена (reconstructed) схема не може бути 'confirmed'")
    if not any(i.get("reconstructed") and i.get("schema_id") == "ci.field.exchange.v1" for i in ifaces.values()):
        err("ci.field.exchange.v1 має бути позначена reconstructed: true")
    required_schemas = {"ci.operator.command/v1", "ci-link/v1", "ci-link/supabase-v1", "ci.field.exchange.v1"}
    present = {i.get("schema_id") for i in ifaces.values()}
    for s in sorted(required_schemas - present):
        err(f"немає інтерфейсу зі schema_id {s}")
    if not any(i.get("kind") == "webhook" and "paddle" in str(i.get("path", "")).lower() for i in ifaces.values()):
        err("немає інтерфейсу вебхука Paddle")

    # 6. Потоки
    step_dep_pairs: set[tuple[str, str]] = set()
    for fl in doc["flows"]:
        ns = [s["n"] for s in fl["steps"]]
        if ns != list(range(1, len(ns) + 1)):
            err(f"{fl['id']}: номери кроків мають бути 1..N по порядку, зараз {ns}")
        for s in fl["steps"]:
            where = f"{fl['id']} крок {s['n']}"
            if s["component"] not in comp:
                err(f"{where}: компонент {s['component']} не існує")
            if "interface" in s:
                if s["interface"] not in ifaces:
                    err(f"{where}: інтерфейс {s['interface']} не існує")
                elif ifaces[s["interface"]]["component"] != s["component"]:
                    warn(f"{where}: інтерфейс {s['interface']} належить {ifaces[s['interface']]['component']}, крок виконує {s['component']}")
            if "dependency" in s:
                d = s["dependency"]
                if d not in deps:
                    err(f"{where}: залежність {d} не існує")
                else:
                    step_dep_pairs.add((s["component"], d))
                    if s["component"] not in deps[d]["used_by"]:
                        err(f"{where}: {s['component']} не вказано в used_by залежності {d}")

    # 7. Залежності
    for d in deps.values():
        for u in d["used_by"]:
            if u not in comp:
                err(f"{d['id']}: used_by → неіснуючий компонент {u}")

    # 8. Прогалини й невідоме
    for g in doc["gaps"]:
        for c in g["components"]:
            if c not in comp:
                err(f"{g['id']}: компонент {c} не існує")
    gap_ids = [g["id"] for g in doc["gaps"]]
    if gap_ids != [f"G{n}" for n in range(1, len(gap_ids) + 1)]:
        err("gaps: id мають іти підряд G1, G2, ...")
    for u in doc["unknowns"]:
        for c in u["components"]:
            if c not in comp:
                err(f"{u['id']}: компонент {c} не існує")

    # 9. Кожен компонент має бути десь використаний
    used = set()
    for fl in doc["flows"]:
        used |= {s["component"] for s in fl["steps"]}
    used |= {i["component"] for i in ifaces.values()}
    for c in comp:
        if c not in used:
            warn(f"{c}: компонент не згадується в жодному потоці чи інтерфейсі")

# 10. Сканування секретів і заборонених слів (по всьому тексту)
patterns = {
    "довгий hex (схоже на ключ)": r"\b[0-9a-fA-F]{40,}\b",
    "токен live_/test_": r"\b(?:live|test)_[A-Za-z0-9]{20,}\b",
    "Bearer-токен": r"Bearer\s+[A-Za-z0-9._\-]{20,}",
    "ghp_/gho_/sk-": r"\b(?:ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{20,}|\bsk-[A-Za-z0-9]{20,}",
    "JWT": r"\beyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.",
    "PEM": r"-----BEGIN [A-Z ]*PRIVATE KEY-----",
    "пароль у URL": r"://[^/\s:@]+:[^/\s@]+@",
}
for name, rx in patterns.items():
    for m in re.finditer(rx, raw):
        err(f"секрети: знайдено {name}: {m.group(0)[:12]}…")
if re.search(r"feet", raw, re.IGNORECASE):
    err("заборонене слово у тексті карти")

for w in warnings:
    print("УВАГА:", w)
if errors:
    print(f"\nНЕ ПРОЙШЛО: {len(errors)} помилок")
    for e in errors:
        print(" -", e)
    sys.exit(1)

print(
    "ПРОЙШЛО: схема ок; посилальна цілісність ок; секретів не знайдено.\n"
    f"  компонентів: {len(doc['components'])}, інтерфейсів: {len(doc['interfaces'])}, "
    f"потоків: {len(doc['flows'])}, залежностей: {len(doc['dependencies'])}, "
    f"прогалин: {len(doc['gaps'])}, невідомого: {len(doc['unknowns'])}"
)
