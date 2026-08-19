#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""fanout 매니페스트 검증기 (PM 소유 채점 하네스).

bridge/fanout.schema.json 에 대해 draft-07의 필요한 부분집합만 직접 검사한다.
외부 의존성 없음(jsonschema 미설치 환경에서도 돌아야 한다).

사용법:
    python bridge/tools/validate_manifests.py <manifest.json> [...]
    python bridge/tools/validate_manifests.py bridge/manifests/*.json

종료코드: 0 = 전부 통과, 1 = 하나라도 실패.
"""
import io
import json
import os
import sys

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

HERE = os.path.dirname(os.path.abspath(__file__))
SCHEMA_PATH = os.path.join(os.path.dirname(HERE), "fanout.schema.json")

TYPES = {
    "object": dict,
    "array": list,
    "string": str,
    "integer": int,
    "boolean": bool,
    "null": type(None),
}


def type_ok(value, expected):
    names = expected if isinstance(expected, list) else [expected]
    for n in names:
        t = TYPES.get(n)
        if t is None:
            continue
        if n == "integer":
            if isinstance(value, int) and not isinstance(value, bool):
                return True
        elif n == "boolean":
            if isinstance(value, bool):
                return True
        elif isinstance(value, t) and not (n == "string" and isinstance(value, bool)):
            return True
    return False


def validate(node, schema, path, errors):
    if "type" in schema and not type_ok(node, schema["type"]):
        errors.append("%s: 타입 불일치 — 기대 %s, 실제 %s"
                      % (path, schema["type"], type(node).__name__))
        return

    if "const" in schema and node != schema["const"]:
        errors.append("%s: const 위반 — 반드시 %r 여야 함 (실제 %r)"
                      % (path, schema["const"], node))

    if "enum" in schema and node not in schema["enum"]:
        errors.append("%s: enum 위반 — 허용값 %s, 실제 %r"
                      % (path, schema["enum"], node))

    if isinstance(node, dict):
        props = schema.get("properties", {})
        for req in schema.get("required", []):
            if req not in node:
                errors.append("%s: 필수 필드 누락 — '%s'" % (path or "(root)", req))
        if schema.get("additionalProperties") is False:
            for key in node:
                if key not in props:
                    errors.append("%s: 스키마에 없는 필드 — '%s' "
                                  "(additionalProperties:false)" % (path or "(root)", key))
        for key, val in node.items():
            if key in props:
                validate(val, props[key], "%s.%s" % (path, key) if path else key, errors)

    elif isinstance(node, list):
        item_schema = schema.get("items")
        if item_schema:
            for i, item in enumerate(node):
                validate(item, item_schema, "%s[%d]" % (path, i), errors)

    elif isinstance(node, int) and not isinstance(node, bool):
        if "minimum" in schema and node < schema["minimum"]:
            errors.append("%s: minimum 위반 — %s < %s" % (path, node, schema["minimum"]))
        if "maximum" in schema and node > schema["maximum"]:
            errors.append("%s: maximum 위반 — %s > %s" % (path, node, schema["maximum"]))


def main(argv):
    if not argv:
        print("사용법: validate_manifests.py <manifest.json> [...]")
        return 2

    with io.open(SCHEMA_PATH, encoding="utf-8") as f:
        schema = json.load(f)

    total = 0
    for target in argv:
        if not os.path.exists(target):
            print("[FAIL] %s — 파일 없음" % target)
            total += 1
            continue
        try:
            with io.open(target, encoding="utf-8") as f:
                data = json.load(f)
        except ValueError as e:
            print("[FAIL] %s — JSON 파싱 실패: %s" % (target, e))
            total += 1
            continue

        errors = []
        validate(data, schema, "", errors)

        # 스키마로 표현 못 하는 계약 규칙 (CLAUDE.md 불변식)
        oracle = data.get("oracle") or {}
        if oracle.get("authored_by_coder") is True:
            errors.append("oracle.authored_by_coder: true 금지 — 검증자와 피검증자가 같으면 검증이 아니다")
        pin = ((data.get("slot_plan") or {}).get("pin") or {})
        if pin.get("effort") == "ultra":
            errors.append("slot_plan.pin.effort: 'ultra' 금지 (CLAUDE.md)")
        out = data.get("output_path") or ""
        if "*" in out or "?" in out:
            errors.append("output_path: glob 금지 — 단위당 정확히 하나의 경로여야 한다 (%r)" % out)

        if errors:
            print("[FAIL] %s (%d)" % (target, len(errors)))
            for e in errors:
                print("    - %s" % e)
            total += len(errors)
        else:
            print("[ OK ] %s" % target)

    print("")
    print("%d errors" % total)
    return 0 if total == 0 else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
