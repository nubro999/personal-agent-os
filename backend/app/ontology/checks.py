"""매뉴얼 빠짐 검사. ai-admin 운영본 config_tree(source/admin/*_prod.json)를 직접 읽는다.

온톨로지 사례 그래프는 여러 출처를 합친 것이라 step 이 겹치거나(S3 맥락과 ai-admin) 묵을 수 있다.
검사는 봇이 실제로 읽는 운영본 하나만 본다.
먼저 `python -m app.ontology.source_admin` 으로 새로 받는다.

검사(규칙의 근거는 2325 rules/관계.md 와 형섭 님 매뉴얼 step 규칙):
- no_description: 매뉴얼 고르기가 볼 설명이 없는 매뉴얼판. 채널 설명 → common 채널 설명 →
  환경별 설명 → 카테고리 설명 순으로 첫 번째 비지 않은 것을 쓴다. 필수 매뉴얼은 고르지 않으니 뺀다.
- orphan: step1 에서 이동(goto)으로 닿지 못하는 step. 들어오는 연결이 아예 없는 것과,
  고아에만 매달려 같이 못 닿는 것을 가른다. 아무도 가리키지 않는 step999 는 매뉴얼판마다 기본으로
  있는 담당자연결 step 이라 뺀다(12-01 표본: 374건 중 330건이 이것).
- dangling_goto: 이동할 step 이 그 매뉴얼판에 없다.
- dangling_ref: 참조하는 정보나 멘트가 이름(태그)까지 없다. 이름은 있고 키(ref_id)만 어긋난 것은
  ref_key_mismatch 로 따로 센다. 매뉴얼 글에는 이름만 들어가 응대에는 영향이 없다.
  멘트 참조의 키는 대개 매뉴얼판의 멘트 표($ments)를 가리킨다.
- manager_low_number: 담당자연결 step 이 일반 번호대(900 아래)에 있다. 가져오기 미리보기가
  995~998 번호 겹침으로 거절할 수 있다. 977~989 처럼 내려 매긴 특수 담당자는 정상이다.

담당자연결 step 의 표시 이름(label)은 export 에 칸이 없어 이 검사로는 못 본다.

실행: uv run python -m app.ontology.checks
결과: <PAO_ONTOLOGY_DIR>/검사/<날짜>.md (사람이 읽는 판), <날짜>.json (표본 뽑기용 전체 목록)
"""

import contextlib
import json
import logging
from collections import Counter, defaultdict
from collections.abc import Iterator
from dataclasses import asdict, dataclass
from datetime import date
from pathlib import Path
from typing import Any

from app.config import get_settings

log = logging.getLogger(__name__)

MANAGER_FLOOR = 900
DEFAULT_MANAGER = 999
CHECKS = {
    "no_description": "매뉴얼 고르기가 볼 설명이 없는 매뉴얼판",
    "orphan": "step1 에서 닿지 못하는 step (고아)",
    "dangling_goto": "이동할 step 이 없는 연결",
    "dangling_ref": "참조하는 정보나 멘트가 이름까지 없는 참조",
    "manager_low_number": "일반 번호대(900 아래)의 담당자연결 step",
    "ref_key_mismatch": "(참고) 이름은 있고 키만 어긋난 참조. 응대 영향 없음",
}


@dataclass(frozen=True)
class Finding:
    check: str
    company_id: int
    bot: str
    category: str
    channel: str
    step: str
    uid: str
    note: str


def walk(node: dict[str, Any]) -> Iterator[dict[str, Any]]:
    yield node
    kids = node.get("children") or {}
    groups = kids.values() if isinstance(kids, dict) else [kids]
    for group in groups:
        for child in group if isinstance(group, list) else [group]:
            if isinstance(child, dict):
                yield from walk(child)


def children(node: dict[str, Any], kind: str) -> list[dict[str, Any]]:
    kids = node.get("children") or {}
    groups = kids.values() if isinstance(kids, dict) else [kids]
    found = []
    for group in groups:
        for child in group if isinstance(group, list) else [group]:
            if isinstance(child, dict) and str(child.get("type", "")).startswith(kind):
                found.append(child)
    return found


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def _goto_link(data: dict[str, Any]) -> str | None:
    return ((data.get("$link") or {}).get("goto") or {}).get("to")


def known_refs(root: dict[str, Any]) -> tuple[set[str], set[str]]:
    """참조가 가리킬 수 있는 정보와 멘트의 (키, 이름). 키는 노드 uuid, uid, 옛 uuid.

    이름은 정보, 멘트의 태그와 모든 매뉴얼판 멘트 표의 태그다.
    """
    keys: set[str] = set()
    names: set[str] = set()
    for node in walk(root):
        data = node.get("data") or {}
        if node.get("type") in ("info", "ment"):
            keys.add(node.get("uuid", ""))
            if data.get("uid"):
                keys.add(data["uid"])
            keys.update(data.get("$aliases") or [])
            names.add(_text(data.get("tag")))
        elif node.get("type") == "channel_manual":
            with contextlib.suppress(TypeError, ValueError, AttributeError):
                raw = json.loads(((data.get("$ments") or {}).get("raw")) or "{}")
                names.update(_text(v.get("tag")) for v in raw.values())
    return keys, names


def manual_ments(manual: dict[str, Any]) -> set[str]:
    """매뉴얼판의 멘트 표($ments). 멘트 참조의 ref_id 는 대개 이 표의 키를 가리킨다."""
    ments = (manual.get("data") or {}).get("$ments") or {}
    keys: set[str] = set()
    with contextlib.suppress(TypeError, ValueError):
        keys.update(json.loads(ments.get("raw") or "{}").keys())
    for use in ments.get("uses") or []:
        keys.update(str(v) for v in (use.get("key"), use.get("ment")) if v)
    return keys


def check_manual(
    company_id: int,
    bot: str,
    category: str,
    manual: dict[str, Any],
    refs: set[str],
    names: set[str],
) -> list[Finding]:
    channel = _text((manual.get("data") or {}).get("channelName"))
    refs = refs | manual_ments(manual)
    steps = children(manual, "step.")
    by_uuid = {s["uuid"]: s for s in steps}
    number = {s["uuid"]: str((s.get("data") or {}).get("step")) for s in steps}
    found: list[Finding] = []

    def finding(check: str, step: dict[str, Any] | None, note: str) -> Finding:
        uid = (step or {}).get("data", {}).get("uid") or (step or {}).get("uuid", "")
        label = f"step{number[step['uuid']]}" if step else ""
        return Finding(check, company_id, bot, category, channel, label, uid, note)

    edges: dict[str, set[str]] = defaultdict(set)
    incoming: Counter[str] = Counter()
    for step in steps:
        for part in walk(step):
            if part is step:
                continue
            kind, data = str(part.get("type", "")), part.get("data") or {}
            target = _goto_link(data)
            if target:
                if target in by_uuid:
                    if target != step["uuid"]:
                        edges[step["uuid"]].add(target)
                        incoming[target] += 1
                elif kind != "instance_output" or data.get("goto") is not None:
                    found.append(finding("dangling_goto", step, f"{kind} → {target}"))
            elif data.get("goto") is not None:
                found.append(finding("dangling_goto", step, f"{kind} → step{data['goto']}"))
            if kind.startswith("ref.") and data.get("ref_id") and data["ref_id"] not in refs:
                name = _text(data.get("identifier"))
                check = "ref_key_mismatch" if name in names else "dangling_ref"
                found.append(finding(check, step, name))
        if step.get("type") == "step.manager":
            raw = (step.get("data") or {}).get("step")
            if isinstance(raw, int) and raw < MANAGER_FLOOR:
                found.append(finding("manager_low_number", step, f"번호 {raw}"))

    if steps:
        starts = [s["uuid"] for s in steps if number[s["uuid"]] == "1"] or [
            min(steps, key=lambda s: (s.get("data") or {}).get("step") or 0)["uuid"]
        ]
        reached, frontier = set(starts), list(starts)
        while frontier:
            current = frontier.pop()
            for target in edges[current] - reached:
                reached.add(target)
                frontier.append(target)
        for step in steps:
            if step["uuid"] in reached:
                continue
            raw = (step.get("data") or {}).get("step")
            if raw == DEFAULT_MANAGER and incoming[step["uuid"]] == 0:
                continue
            note = "들어오는 연결 없음" if incoming[step["uuid"]] == 0 else "고아에만 매달림"
            kind = str(step.get("type", "")).removeprefix("step.")
            found.append(finding("orphan", step, f"{note} ({kind})"))
    return found


def check_tree(tree: dict[str, Any], bot: str) -> list[Finding]:
    company_id = int(tree.get("companyId") or 0)
    root = tree["root"]
    refs, names = known_refs(root)
    found: list[Finding] = []
    for big in (n for n in walk(root) if n.get("type") == "big_category"):
        for category in children(big, "category"):
            if category.get("type") != "category":
                continue
            data = category.get("data") or {}
            name = f"{_text((big.get('data') or {}).get('name'))} - {_text(data.get('category'))}"
            manuals = children(category, "channel_manual")
            env_desc = next(
                (
                    _text((env.get("data") or {}).get("manualDescription"))
                    for env in children(category, "category_env")
                ),
                "",
            )
            common = next(
                (
                    _text((m.get("data") or {}).get("manualDescription"))
                    for m in manuals
                    if _text((m.get("data") or {}).get("channelName")) == "common"
                ),
                "",
            )
            for manual in manuals:
                own = _text((manual.get("data") or {}).get("manualDescription"))
                effective = own or common or env_desc or _text(data.get("manualDescription"))
                if not effective and not data.get("required"):
                    channel = _text((manual.get("data") or {}).get("channelName"))
                    found.append(
                        Finding("no_description", company_id, bot, name, channel, "", "", "")
                    )
                found += check_manual(company_id, bot, name, manual, refs, names)
    return found


def bot_names(instances: Path) -> dict[int, str]:
    data = json.loads(instances.read_text(encoding="utf-8"))
    names: dict[int, str] = {}
    for node in data["nodes"]:
        key = node["id"].removeprefix("bot_config:")
        if node["concept"] == "bot_config" and key.isdigit():
            names[int(key)] = node["label"]
    return names


def run(ontology_dir: Path) -> list[Finding]:
    names = bot_names(ontology_dir / "build" / "instances.json")
    found: list[Finding] = []
    for path in sorted((ontology_dir / "source" / "admin").glob("*_prod.json")):
        tree = json.loads(path.read_text(encoding="utf-8"))
        company_id = int(tree.get("companyId") or 0)
        found += check_tree(tree, names.get(company_id, str(company_id)))
    return found


LIST_LIMIT = 80


def report(found: list[Finding], exported: str) -> str:
    """요약 표, 그리고 검사마다 실제 목록(많으면 봇별 건수만)."""
    lines = [
        f"# 매뉴얼 빠짐 검사 {date.today().isoformat()}",
        "",
        f"ai-admin 운영본 config_tree({exported} 받음)를 읽었다.",
        "만든 곳: `app/ontology/checks.py`. 규칙과 뺀 것은 그 파일 머리에 있다.",
        "",
        "| 검사 | 뜻 | 건수 | 봇 수 |",
        "|---|---|---|---|",
    ]
    for check, meaning in CHECKS.items():
        rows = [f for f in found if f.check == check]
        lines.append(f"| {check} | {meaning} | {len(rows)} | {len({f.bot for f in rows})} |")
    for check, meaning in CHECKS.items():
        rows = [f for f in found if f.check == check]
        if not rows:
            continue
        lines += ["", f"## {meaning}", ""]
        if len(rows) > LIST_LIMIT:
            lines += ["| 봇 | 건수 |", "|---|---|"]
            lines += [f"| {b} | {n} |" for b, n in Counter(f.bot for f in rows).most_common()]
            continue
        lines += ["| 봇 | 카테고리 | 채널 | step | 메모 |", "|---|---|---|---|---|"]
        for f in sorted(rows, key=lambda r: (r.bot, r.category, r.channel)):
            lines.append(f"| {f.bot} | {f.category} | {f.channel} | {f.step} | {f.note} |")
    return "\n".join(lines) + "\n"


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    root = get_settings().ontology_dir
    found = run(root)
    stamps = sorted(
        json.loads(p.read_text(encoding="utf-8")).get("exportedAt", "")[:10]
        for p in (root / "source" / "admin").glob("*_prod.json")
    )
    exported = f"{stamps[0]}~{stamps[-1]}" if stamps and stamps[0] != stamps[-1] else stamps[0]
    out = root / "검사"
    out.mkdir(exist_ok=True)
    today = date.today().isoformat()
    (out / f"{today}.md").write_text(report(found, exported), encoding="utf-8")
    (out / f"{today}.json").write_text(
        json.dumps([asdict(f) for f in found], ensure_ascii=False, indent=1), encoding="utf-8"
    )
    log.info("checks: %s", dict(Counter(f.check for f in found)))


if __name__ == "__main__":
    main()
