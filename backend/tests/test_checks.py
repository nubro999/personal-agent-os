"""매뉴얼 빠짐 검사."""

import json

from app.ontology.checks import check_tree


def step(uuid: str, number: int, kind: str = "regular", gotos: tuple[str, ...] = (), refs=()):
    parts = [
        {"type": "on_goal_achieved", "data": {"goto": 0, "$link": {"goto": {"to": t}}}}
        for t in gotos
    ]
    parts += [
        {"type": "ref.ment_strong", "data": {"ref_id": key, "identifier": name}}
        for key, name in refs
    ]
    return {
        "uuid": uuid,
        "type": f"step.{kind}",
        "data": {"step": number, "uid": uuid},
        "children": {"parts": parts},
    }


def tree(description: str = "", required: bool = False) -> dict:
    ments = {"raw": json.dumps({"m-key": {"tag": "[있는 멘트]", "content": "x"}})}
    manual = {
        "type": "channel_manual",
        "data": {"channelName": "chat", "manualDescription": "", "$ments": ments},
        "children": {
            "steps": [
                step("s1", 1, gotos=("s2",)),
                step("s2", 2, refs=[("m-key", "[있는 멘트]"), ("old", "[있는 멘트]")]),
                step("s3", 3, gotos=("s4",), refs=[("gone", "[없는 멘트]")]),
                step("s4", 4),
                step("s999", 999, kind="manager"),
                step("s13", 13, kind="manager"),
            ]
        },
    }
    category = {
        "type": "category",
        "data": {"category": "소분류", "manualDescription": description, "required": required},
        "children": {"manuals": [manual]},
    }
    big = {"type": "big_category", "data": {"name": "대분류"}, "children": {"c": [category]}}
    return {"companyId": 1, "root": {"type": "company", "children": {"b": [big]}}}


def checks(found):
    return sorted((f.check, f.step, f.note) for f in found)


def test_finds_orphans_but_not_the_default_manager_step() -> None:
    found = checks(check_tree(tree("설명"), "봇"))
    orphans = [row for row in found if row[0] == "orphan"]
    assert orphans == [
        ("orphan", "step13", "들어오는 연결 없음 (manager)"),
        ("orphan", "step3", "들어오는 연결 없음 (regular)"),
        ("orphan", "step4", "고아에만 매달림 (regular)"),
    ]


def test_ref_counts_as_dangling_only_when_the_name_is_gone() -> None:
    found = checks(check_tree(tree("설명"), "봇"))
    assert ("dangling_ref", "step3", "[없는 멘트]") in found
    assert ("ref_key_mismatch", "step2", "[있는 멘트]") in found
    assert not [row for row in found if row[1] == "step2" and row[0] == "dangling_ref"]


def test_manager_in_normal_number_range() -> None:
    found = checks(check_tree(tree("설명"), "봇"))
    assert ("manager_low_number", "step13", "번호 13") in found


def test_description_falls_back_and_required_is_skipped() -> None:
    assert [f for f in check_tree(tree(""), "봇") if f.check == "no_description"]
    assert not [f for f in check_tree(tree("설명"), "봇") if f.check == "no_description"]
    assert not [f for f in check_tree(tree("", required=True), "봇") if f.check == "no_description"]
