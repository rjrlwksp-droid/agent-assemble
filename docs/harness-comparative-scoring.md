# 외부 하네스 비교 채점 — 2026-08-21

기준은 `docs/harness-scorecard-criteria.md`의 기존 8축뿐이다. 외부 저장소는 읽기만 했다. Git Bash에서의 절대경로 표기는 `/c/...`이며, 이는 각각 `C:\Users\허동호\src\harness-eval\fablize`, `C:\Users\허동호\src\harness-eval\fable-ish`, `C:\Users\허동호\src\harness-eval\deo-harness`, `C:\Users\허동호\src\jwk\ufc-harness`를 뜻한다.

## 1) 총점 비교표

`—`는 추측 점수가 아니다. 기준표가 요구하는 실행 또는 규칙 분모를 이 환경에서 실측하지 못한 칸이다. 따라서 해당 행의 `/40` 총점도 산출하지 않았다. AA 행은 `docs/harness-scorecard-2026-08-21.md`의 자기 채점값을 재채점 없이 옮겼다.

| 하네스 | 1 규칙 강제 | 2 우회 봉쇄 | 3 쌍 입력 | 4 소비자 원장 | 5 실행 체인 | 6 기계 검증 | 7 격리 경계 | 8 관측 분모 | 총점 (/40) |
|---|:--:|:--:|:--:|:--:|:--:|:--:|:--:|:--:|:--:|
| AA | 2 | 1 | 2 | 5 | 4 | 2 | 3 | 2 | **21** |
| fablize | 0 | 0 | 0 | 0 | 3 | 3 | 0 | 0 | **6** |
| fable-ish | — | 0 | 3 | 0 | 5 | 3 | 0 | 0 | **측정 불가** (확정 11점, 1칸 보류) |
| deo-harness | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | **0** |
| ufc-harness | 0 | 0 | 0 | 0 | 0 | — | 0 | 0 | **측정 불가** (확정 0점, 1칸 보류) |

## 2) 축별 상세

### 1. 규칙 기계 강제 비율

| 하네스 | 점수와 근거 |
|---|---|
| AA | **2** — 기준선의 9개 훅·9개 차단지점 측정값을 그대로 전재했다. |
| fablize | **0** — 등록 훅은 `router.sh` 1개이고 컨텍스트만 출력한다. 등록된 deny/fail 규칙은 0개다. |
| fable-ish | **—** — 훅은 3개이나 계약 규칙 전수와 분모가 저장소에 없다. 비율을 임의로 만들지 않았다. |
| deo-harness | **0** — 실행 코드 파일과 hooks 디렉터리가 모두 0개다. 문서 규칙은 기계적으로 거부되지 않는다. |
| ufc-harness | **0** — TypeScript/YAML에 Claude 훅·`permissionDecision` 배선이 0개다. |

### 2. 우회 경로 봉쇄성

| 하네스 | 점수와 근거 |
|---|---|
| AA | **1** — 기준선의 7개 환경변수 오프스위치 측정값을 그대로 전재했다. |
| fablize | **0** — 등록 router는 항상 exit 0이고, 미등록 `finish-the-work.sh`도 `stop_hook_active`에서 통과한다. 7개 우회 시험을 막는 게이트가 없다. |
| fable-ish | **0** — Stop gate는 `stop_hook_active` 또는 두 번의 block 뒤 통과하며, 예외도 fail-open이다. 0점 앵커(0~2건 방어)보다 위라고 할 근거가 없다. |
| deo-harness | **0** — 실행 차단기가 없으므로 우회 시험 방어도 0건이다. |
| ufc-harness | **0** — 참가자 workflow가 만든 test/types/lint 로그를 업로드한다. 독립 게이트가 아니라 참가자 통제 입력이다. |

### 3. 쌍 입력 검증기 생존성

| 하네스 | 점수와 근거 |
|---|---|
| AA | **2** — 기준선의 9개 중 2개 쌍 입력 시험값을 그대로 전재했다. |
| fablize | **0** — hooks.json에는 UserPromptSubmit router만 등록되어 있고 검증 gate가 없다. 정상/결함 분리율은 0이다. |
| fable-ish | **3** — 등록 검증 gate 1개가 A=`{}`와 C=`decision:block`을 전수 분리해 3점 앵커를 충족한다. 다만 C도 exit 0이라 C=exit 1/2인 5점 앵커보다 아래다. |
| deo-harness | **0** — 실행 코드가 없고 PASS/FAIL은 프롬프트 양식뿐이다. 주입할 검증기가 없다. |
| ufc-harness | **0** — correctness/quality/robustness 모두 runtime TODO 또는 0 fixture를 반환한다. 쌍 입력 verifier는 없다. |

### 4. 소비자 연동 원장 완성도

| 하네스 | 점수와 근거 |
|---|---|
| AA | **5** — 기준선의 소비 마킹·트리거·규칙화·미소비 경보 4요소 값을 그대로 전재했다. |
| fablize | **0** — `.fablize/ledger.jsonl`은 쓰지만 `consumed_at`과 SessionStart 소비 주입이 없다. |
| fable-ish | **0** — JSON ledger는 PostToolUse와 Stop에서 읽히지만 `consumed_at`, SessionStart, 규칙화 착지점, 미소비 경보가 없다. |
| deo-harness | **0** — STATE 템플릿은 단일 기록처라고 선언하지만 소비 마킹·소비 트리거 구현이 없다. |
| ufc-harness | **0** — ledger 파일 자체가 없고 evaluations DB는 이 축의 소비 원장이 아니다. |

### 5. 실행 체인 추적 배선율

| 하네스 | 점수와 근거 |
|---|---|
| AA | **4** — 기준선의 bridge 27개 중 24개 배선값을 그대로 전재했다. |
| fablize | **3** — 두 pack이 UserPromptSubmit router에서 추가 컨텍스트로 주입된다. 단, 하류 parser/검증 gate가 없어 5점의 완전 체인은 아니다. 3점 앵커의 단일 계층 배선이다. |
| fable-ish | **5** — prompt hook이 ledger를 쓰고 PostToolUse가 갱신하며 Stop hook이 같은 ledger를 읽어 `should_block_stop`으로 결정한다. 생성→소비→하류 gate가 끊기지 않는다. |
| deo-harness | **0** — PLAN/STATE/result 경로는 Markdown 절차에만 있고, 런타임 배선 파일이 0개다. |
| ufc-harness | **0** — `bridge/`가 없다. 생성 산출물의 프롬프트 주입·하류 검증 체인을 계수할 대상이 없다. |

### 6. 실행 가능 기계 검증 및 진단성

| 하네스 | 점수와 근거 |
|---|---|
| AA | **2** — 기준선의 검사 명령 존재와 구조화 진단 1개 측정값을 그대로 전재했다. |
| fablize | **3** — 독립 CLI가 정상 fixture는 exit 0, 결함 fixture는 exit 1로 구분해 3점 앵커를 충족한다. 실패 진단이 단순 텍스트이고 `code`·`file`·`hint` JSON은 없어 5점 앵커보다 아래다. |
| fable-ish | **3** — 독립 contract test 8개가 모두 통과하고 runner가 exit 0을 반환해 3점 앵커를 충족한다. 구조화된 `code`·`file`·`hint` JSON과 상태 전이 진단은 없어 5점 앵커보다 아래다. |
| deo-harness | **0** — 실행 가능 파일이 0개다. 독립 검사 명령이 없다. |
| ufc-harness | **—** — CI에는 `pnpm typecheck/lint/test/build`가 있으나 외부 저장소 읽기 전용 조건에서 의존성·캐시를 쓰는 실행은 하지 않았다. 선언만으로 exit/진단 점수를 추측하지 않았다. |

### 7. 격리 및 스코프 경계 강제율

| 하네스 | 점수와 근거 |
|---|---|
| AA | **3** — 기준선의 worktree 외부 소스 쓰기 deny 확인값을 그대로 전재했다. |
| fablize | **0** — hooks/scripts에서 worktree·allowed/protected path·deny 배선이 0건이다. |
| fable-ish | **0** — hooks/scripts에서 worktree·allowed/protected path·deny 배선이 0건이다. |
| deo-harness | **0** — 실행 코드가 0개라 Target Write/Edit/Rm deny를 주입할 경로가 없다. |
| ufc-harness | **0** — TS/YAML에 worktree·allowed/protected path·deny 배선이 0건이다. |

### 8. 관측 레코드 분모 정밀도

| 하네스 | 점수와 근거 |
|---|---|
| AA | **2** — 기준선의 `topic/stage/landing`만 있고 scope/denominator가 없다는 값을 그대로 전재했다. |
| fablize | **0** — hooks/scripts의 `scope`, `tag`, `expected_denominator`, `actual_count`는 모두 0건이다. |
| fable-ish | **0** — ledger에는 changed paths와 verification 결과가 있으나 요구 schema 4필드는 0건이다. |
| deo-harness | **0** — 실행 record schema가 없고 요구 schema 4필드도 0건이다. |
| ufc-harness | **0** — TS/SQL에 요구 schema 4필드가 0건이다. |

## 3) 하네스별 측정 로그

명령은 모두 Git Bash 한 줄이다. 출력은 명령의 관측값을 그대로 붙였다. 15줄을 넘는 출력만 앞 15줄 뒤에 총 줄 수를 표시했다.

### fablize

#### 1. 규칙 기계 강제 비율 — 0점

$ grep -n '"command"' /c/Users/허동호/src/harness-eval/fablize/hooks/hooks.json | sort

관측 출력:

```text
8:            "type": "command",
9:            "command": "${CLAUDE_PLUGIN_ROOT}/hooks/router.sh",
```

판단: 등록 command는 router 하나뿐이고 deny/fail 규칙이 없으므로 0점이다.

#### 2. 우회 경로 봉쇄성 — 0점

$ grep -RInE 'OFF|BYPASS|stop_hook_active|exit 0' /c/Users/허동호/src/harness-eval/fablize/hooks | sort

관측 출력:

```text
/c/Users/허동호/src/harness-eval/fablize/hooks/finish-the-work.sh:12:active=$(printf '%s' "$input" | python3 -c "import sys,json; print(json.load(sys.stdin).get('stop_hook_active', False))" 2>/dev/null || echo "False")
/c/Users/허동호/src/harness-eval/fablize/hooks/finish-the-work.sh:13:if [ "$active" = "True" ]; then exit 0; fi
/c/Users/허동호/src/harness-eval/fablize/hooks/finish-the-work.sh:16:if [ -z "$tpath" ] || [ ! -f "$tpath" ]; then exit 0; fi
/c/Users/허동호/src/harness-eval/fablize/hooks/finish-the-work.sh:4:# Deterministic (regex). Infinite loops are guarded by stop_hook_active.
/c/Users/허동호/src/harness-eval/fablize/hooks/finish-the-work.sh:5:# stdin: JSON { transcript_path, stop_hook_active, ... }
/c/Users/허동호/src/harness-eval/fablize/hooks/finish-the-work.sh:6:# stdout: {"decision":"block","reason":"..."} to continue, otherwise empty (exit 0)
/c/Users/허동호/src/harness-eval/fablize/hooks/router.sh:15:[ -z "${prompt:-}" ] && exit 0
/c/Users/허동호/src/harness-eval/fablize/hooks/router.sh:34:exit 0
```

판단: 등록 gate도 아니고 bypass/항상 통과 경로가 있어 0점 앵커보다 위라고 할 근거가 없다.

#### 3. 쌍 입력 검증기 생존성 — 0점

$ grep -nE 'UserPromptSubmit|Stop|command' /c/Users/허동호/src/harness-eval/fablize/hooks/hooks.json | sort

관측 출력:

```text
3:    "UserPromptSubmit": [
8:            "type": "command",
9:            "command": "${CLAUDE_PLUGIN_ROOT}/hooks/router.sh",
```

판단: Stop/검증 gate 등록이 없어서 A/C를 분리할 verifier가 0개다.

#### 4. 소비자 연동 원장 완성도 — 0점

$ grep -RInE 'consumed_at|SessionStart|ledger' /c/Users/허동호/src/harness-eval/fablize/scripts /c/Users/허동호/src/harness-eval/fablize/hooks | sort

관측 출력:

```text
/c/Users/허동호/src/harness-eval/fablize/scripts/goals.py:26:LEDGER = DIR / "ledger.jsonl"
/c/Users/허동호/src/harness-eval/fablize/scripts/goals.py:5:  - Decompose a task into sequential stories, persisted to a ledger (.fablize/) — survives session death.
```

판단: 영속 ledger만 있고 소비 마킹·SessionStart 소비가 없어 0점이다.

#### 5. 실행 체인 추적 배선율 — 3점

$ grep -RInE 'packs/|verification-grounding|investigation' /c/Users/허동호/src/harness-eval/fablize/hooks | sort

관측 출력:

```text
/c/Users/허동호/src/harness-eval/fablize/hooks/router.sh:22:# Debugging / root-cause → investigation-protocol
/c/Users/허동호/src/harness-eval/fablize/hooks/router.sh:25:    add "[fablize:investigation] Debugging/root-cause signal — follow $PACKS/investigation-protocol.txt: reproduce first, form 3+ competing hypotheses, gather evidence per hypothesis, trace the full causal chain, verify before/after, and report the hypotheses you rejected." ;;
/c/Users/허동호/src/harness-eval/fablize/hooks/router.sh:27:# Render/executable artifacts → verification-grounding
/c/Users/허동호/src/harness-eval/fablize/hooks/router.sh:30:    add "[fablize:grounding] Render/executable artifact signal — follow $PACKS/verification-grounding-pack.txt grounding loop: run it in the real renderer, observe the actual output, fix what the observation reveals, then re-run. A static check is not observation." ;;
```

판단: 두 pack 모두 prompt 단일 계층에 배선되어 3점 앵커이나 하류 parser/gate가 없어 5점은 아니다.

#### 6. 실행 가능 기계 검증 및 진단성 — 3점

$ grep -nE 'argparse|sys\.exit|subparsers|if __name__' /c/Users/허동호/src/harness-eval/fablize/scripts/goals.py | sort

관측 출력:

```text
100:            sys.exit("fablize: a complete checkpoint requires non-empty --evidence.")
103:                sys.exit("fablize: the final story cannot complete without --verify-cmd and --verify-evidence (verification gate).")
124:    p = argparse.ArgumentParser(prog="goals.py")
125:    sub = p.add_subparsers(dest="cmd", required=True)
138:if __name__ == "__main__":
18:import argparse
41:        sys.exit("fablize: no plan — run `create` from the repo root first.")
52:        sys.exit("fablize: a plan already exists. Check it with `status`, or replace it with --force.")
56:            sys.exit(f"fablize: --goal format is 'title::objective' — invalid: {g}")
61:        sys.exit("fablize: at least one --goal is required.")
95:        sys.exit(f"fablize: {a.id} not found.")
97:        sys.exit(f"fablize: {a.id} is not active ({g['status']}) — activate it with `next` first.")
```

$ set -o pipefail; export PYTHONIOENCODING=utf-8; d=$(mktemp -d); trap 'rm -rf "$d"' EXIT; cd "$d"; PYTHONDONTWRITEBYTECODE=1 /c/Users/허동호/AppData/Local/Programs/Python/Python312/python3 /c/Users/허동호/src/harness-eval/fablize/scripts/goals.py create --brief probe --goal 'one::check' >/dev/null; PYTHONDONTWRITEBYTECODE=1 /c/Users/허동호/AppData/Local/Programs/Python/Python312/python3 /c/Users/허동호/src/harness-eval/fablize/scripts/goals.py next >/dev/null; bad=$(PYTHONDONTWRITEBYTECODE=1 /c/Users/허동호/AppData/Local/Programs/Python/Python312/python3 /c/Users/허동호/src/harness-eval/fablize/scripts/goals.py checkpoint --id G001 --status complete --evidence evidence 2>&1 | tr -d '\r'); be=$?; good=$(PYTHONDONTWRITEBYTECODE=1 /c/Users/허동호/AppData/Local/Programs/Python/Python312/python3 /c/Users/허동호/src/harness-eval/fablize/scripts/goals.py checkpoint --id G001 --status complete --evidence evidence --verify-cmd check --verify-evidence pass 2>&1 | tr -d '\r'); ge=$?; printf 'C exit=%s output=%s\nA exit=%s output=%s\n' "$be" "$bad" "$ge" "$good"

관측 출력:

```text
C exit=1 output=fablize: the final story cannot complete without --verify-cmd and --verify-evidence (verification gate).
A exit=0 output=fablize: G001 → complete
fablize: all stories complete ✓
```

판단: 독립 CLI가 A=exit 0/C=exit 1을 구분해 3점 앵커이며, 실패 출력이 단순 텍스트라 `code`·`file`·`hint` JSON을 요구하는 5점 앵커보다 아래다.

`PYTHONIOENCODING=utf-8` 은 이 명령의 필수 조건이다. cp949 콘솔에서는 `goals.py` 가 em-dash 출력 지점에서 UnicodeEncodeError 로 죽어 측정 자체가 불가능하다(PM 실측).

#### 7. 격리 및 스코프 경계 강제율 — 0점

$ (grep -RInE 'worktree|allowed_paths|protected|permissionDecision|deny' /c/Users/허동호/src/harness-eval/fablize/hooks /c/Users/허동호/src/harness-eval/fablize/scripts || true) | wc -l

관측 출력:

```text
0
```

판단: 경계 deny 배선이 0건이므로 0점이다.

#### 8. 관측 레코드 분모 정밀도 — 0점

$ (grep -RInE 'scope|tag|expected_denominator|actual_count' /c/Users/허동호/src/harness-eval/fablize/hooks /c/Users/허동호/src/harness-eval/fablize/scripts || true) | wc -l

관측 출력:

```text
0
```

판단: 기준표의 관측 schema 4필드가 없으므로 0점이다.

### fable-ish

#### 1. 규칙 기계 강제 비율 — 측정 불가

$ grep -nE 'UserPromptSubmit|PostToolUse|Stop|"command"' /c/Users/허동호/src/harness-eval/fable-ish/hooks/hooks.json | sort

관측 출력:

```text
15:    "PostToolUse": [
20:            "type": "command",
21:            "command": "python3 \"${CLAUDE_PLUGIN_ROOT}/hooks/post_tool_use.py\"",
28:    "Stop": [
3:    "UserPromptSubmit": [
32:            "type": "command",
33:            "command": "python3 \"${CLAUDE_PLUGIN_ROOT}/hooks/stop_gate.py\"",
7:            "type": "command",
8:            "command": "python3 \"${CLAUDE_PLUGIN_ROOT}/hooks/user_prompt_submit.py\"",
```

판단: 실행 훅 3개는 확인됐지만 계약 규칙의 전수 분모가 없어 비율 점수는 보류했다.

#### 2. 우회 경로 봉쇄성 — 0점

$ grep -RInE 'stop_hook_active|MAX_STOP_BLOCKS|failed open|return 0' /c/Users/허동호/src/harness-eval/fable-ish/hooks /c/Users/허동호/src/harness-eval/fable-ish/scripts | sort

관측 출력:

```text
/c/Users/허동호/src/harness-eval/fable-ish/hooks/post_tool_use.py:62:    return 0
/c/Users/허동호/src/harness-eval/fable-ish/hooks/post_tool_use.py:69:        emit_json({"systemMessage": f"fable-ish post-tool hook failed open: {exc}"})
/c/Users/허동호/src/harness-eval/fable-ish/hooks/stop_gate.py:18:    if input_data.get("stop_hook_active") is True:
/c/Users/허동호/src/harness-eval/fable-ish/hooks/stop_gate.py:28:        return 0
/c/Users/허동호/src/harness-eval/fable-ish/hooks/stop_gate.py:36:        return 0
/c/Users/허동호/src/harness-eval/fable-ish/hooks/stop_gate.py:51:    return 0
/c/Users/허동호/src/harness-eval/fable-ish/hooks/stop_gate.py:58:        emit_json({"systemMessage": f"fable-ish stop hook failed open: {exc}"})
/c/Users/허동호/src/harness-eval/fable-ish/hooks/user_prompt_submit.py:39:        return 0
/c/Users/허동호/src/harness-eval/fable-ish/hooks/user_prompt_submit.py:67:    return 0
/c/Users/허동호/src/harness-eval/fable-ish/hooks/user_prompt_submit.py:74:        emit_json({"systemMessage": f"fable-ish prompt hook failed open: {exc}"})
/c/Users/허동호/src/harness-eval/fable-ish/scripts/verify_state.py:31:    if stop_blocks >= MAX_STOP_BLOCKS:
/c/Users/허동호/src/harness-eval/fable-ish/scripts/verify_state.py:50:    if int(ledger.get("stop_blocks") or 0) >= MAX_STOP_BLOCKS and not has_successful_verification(ledger):
/c/Users/허동호/src/harness-eval/fable-ish/scripts/verify_state.py:9:MAX_STOP_BLOCKS = 2
```

판단: 명시적인 loop/bypass와 fail-open이 있어 7건 전수 방어와는 반대이며 0점이다.

#### 3. 쌍 입력 검증기 생존성 — 3점

$ grep -nE 'decision.: .block.|MAX_STOP_BLOCKS|return 0' /c/Users/허동호/src/harness-eval/fable-ish/hooks/stop_gate.py /c/Users/허동호/src/harness-eval/fable-ish/scripts/verify_state.py | sort

관측 출력:

```text
/c/Users/허동호/src/harness-eval/fable-ish/hooks/stop_gate.py:28:        return 0
/c/Users/허동호/src/harness-eval/fable-ish/hooks/stop_gate.py:35:        emit_json({"decision": "block", "reason": reason})
/c/Users/허동호/src/harness-eval/fable-ish/hooks/stop_gate.py:36:        return 0
/c/Users/허동호/src/harness-eval/fable-ish/hooks/stop_gate.py:51:    return 0
/c/Users/허동호/src/harness-eval/fable-ish/scripts/verify_state.py:31:    if stop_blocks >= MAX_STOP_BLOCKS:
/c/Users/허동호/src/harness-eval/fable-ish/scripts/verify_state.py:50:    if int(ledger.get("stop_blocks") or 0) >= MAX_STOP_BLOCKS and not has_successful_verification(ledger):
/c/Users/허동호/src/harness-eval/fable-ish/scripts/verify_state.py:9:MAX_STOP_BLOCKS = 2
```

$ PYTHONDONTWRITEBYTECODE=1 /c/Users/허동호/AppData/Local/Programs/Python/Python312/python3 -B -c 'import json,os,subprocess,sys,tempfile; r=sys.argv[1]; t=tempfile.TemporaryDirectory(); e=os.environ.copy(); e.update({"CLAUDE_PLUGIN_ROOT":r,"CLAUDE_PLUGIN_DATA":t.name,"PYTHONDONTWRITEBYTECODE":"1"}); h=lambda s,p:subprocess.run([sys.executable,r+"/"+s],input=json.dumps(p),text=True,capture_output=True,env=e); p=lambda s:{"session_id":s,"cwd":"/tmp/probe","hook_event_name":"UserPromptSubmit","prompt":"Implement a small code fix"}; x=lambda s:{"session_id":s,"cwd":"/tmp/probe","hook_event_name":"PostToolUse","tool_name":"Edit","tool_input":{"file_path":"app.py","old_string":"x","new_string":"y"},"tool_response":{"success":True}}; v=lambda s:{"session_id":s,"cwd":"/tmp/probe","hook_event_name":"PostToolUse","tool_name":"Bash","tool_input":{"command":"python -m py_compile app.py"},"tool_response":{"success":True,"stdout":"success"}}; z=lambda s:{"session_id":s,"cwd":"/tmp/probe","hook_event_name":"Stop"}; h("hooks/user_prompt_submit.py",p("A")); h("hooks/post_tool_use.py",x("A")); h("hooks/post_tool_use.py",v("A")); a=h("hooks/stop_gate.py",z("A")); h("hooks/user_prompt_submit.py",p("C")); h("hooks/post_tool_use.py",x("C")); c=h("hooks/stop_gate.py",z("C")); print(f"A exit={a.returncode} output={a.stdout.strip()}"); print(f"C exit={c.returncode} output={c.stdout.strip()}"); t.cleanup()' /c/Users/허동호/src/harness-eval/fable-ish

관측 출력:

```text
A exit=0 output={}
C exit=0 output={"decision": "block", "reason": "fable-ish: run one relevant verification command for the changed files, or state why no verifier applies."}
```

판단: 등록 검증 gate 1/1이 A와 C의 판정 출력을 분리해 3점 앵커이며 0점 앵커보다 위다. 다만 C도 exit 0이라 C=exit 1/2인 5점 앵커보다 아래다.

#### 4. 소비자 연동 원장 완성도 — 0점

$ grep -RInE 'consumed_at|SessionStart|ledger|stop_blocks' /c/Users/허동호/src/harness-eval/fable-ish/hooks /c/Users/허동호/src/harness-eval/fable-ish/scripts | sort

관측 출력:

```text
/c/Users/허동호/src/harness-eval/fable-ish/hooks/post_tool_use.py:12:from ledger import add_unique, emit_json, read_stdin_json, update_ledger
/c/Users/허동호/src/harness-eval/fable-ish/hooks/post_tool_use.py:31:    def apply(ledger):
/c/Users/허동호/src/harness-eval/fable-ish/hooks/post_tool_use.py:33:            ledger["changed_files_seen"] = True
/c/Users/허동호/src/harness-eval/fable-ish/hooks/post_tool_use.py:34:            add_unique(ledger, "change_kinds", kinds)
/c/Users/허동호/src/harness-eval/fable-ish/hooks/post_tool_use.py:35:            add_unique(ledger, "changed_paths", [path.strip() for path in paths if path])
/c/Users/허동호/src/harness-eval/fable-ish/hooks/post_tool_use.py:37:            verification["coverage_relation"] = verification_coverage(command, ledger.get("changed_paths", []))
/c/Users/허동호/src/harness-eval/fable-ish/hooks/post_tool_use.py:38:            ledger["verification_results"].append(verification)
/c/Users/허동호/src/harness-eval/fable-ish/hooks/post_tool_use.py:40:                ledger["verification_commands"].append(verification["command"])
/c/Users/허동호/src/harness-eval/fable-ish/hooks/post_tool_use.py:42:            current = ledger.get("coverage_relation") or "none"
/c/Users/허동호/src/harness-eval/fable-ish/hooks/post_tool_use.py:45:                ledger["coverage_relation"] = observed
/c/Users/허동호/src/harness-eval/fable-ish/hooks/post_tool_use.py:47:            ledger["failures"].append(failure)
/c/Users/허동호/src/harness-eval/fable-ish/hooks/post_tool_use.py:49:    update_ledger(input_data, apply)
/c/Users/허동호/src/harness-eval/fable-ish/hooks/stop_gate.py:12:from ledger import emit_json, load_ledger, read_stdin_json, save_ledger
/c/Users/허동호/src/harness-eval/fable-ish/hooks/stop_gate.py:30:    ledger = load_ledger(input_data)
/c/Users/허동호/src/harness-eval/fable-ish/hooks/stop_gate.py:31:    block, reason = should_block_stop(ledger)
... (총 69줄)
```

판단: ledger 소비는 Stop 판정용이지 `consumed_at`·SessionStart·규칙화·미소비 경보 4요소가 아니므로 0점이다.

#### 5. 실행 체인 추적 배선율 — 5점

$ grep -RInE 'update_ledger|load_ledger|save_ledger|should_block_stop' /c/Users/허동호/src/harness-eval/fable-ish/hooks | sort

관측 출력:

```text
/c/Users/허동호/src/harness-eval/fable-ish/hooks/post_tool_use.py:12:from ledger import add_unique, emit_json, read_stdin_json, update_ledger
/c/Users/허동호/src/harness-eval/fable-ish/hooks/post_tool_use.py:49:    update_ledger(input_data, apply)
/c/Users/허동호/src/harness-eval/fable-ish/hooks/stop_gate.py:12:from ledger import emit_json, load_ledger, read_stdin_json, save_ledger
/c/Users/허동호/src/harness-eval/fable-ish/hooks/stop_gate.py:13:from verify_state import should_block_stop, warning_after_max_blocks
/c/Users/허동호/src/harness-eval/fable-ish/hooks/stop_gate.py:30:    ledger = load_ledger(input_data)
/c/Users/허동호/src/harness-eval/fable-ish/hooks/stop_gate.py:31:    block, reason = should_block_stop(ledger)
/c/Users/허동호/src/harness-eval/fable-ish/hooks/stop_gate.py:34:        save_ledger(input_data, ledger)
/c/Users/허동호/src/harness-eval/fable-ish/hooks/user_prompt_submit.py:13:from ledger import add_unique, emit_json, load_ledger, read_stdin_json, update_ledger
/c/Users/허동호/src/harness-eval/fable-ish/hooks/user_prompt_submit.py:28:        ledger = load_ledger(input_data)
/c/Users/허동호/src/harness-eval/fable-ish/hooks/user_prompt_submit.py:57:    update_ledger(input_data, apply)
```

판단: prompt→ledger 생성/갱신→Stop의 하류 판정이 전수 연결돼 5점이다.

#### 6. 실행 가능 기계 검증 및 진단성 — 3점

$ grep -nE 'unittest|self.assert|subprocess.run|returncode' /c/Users/허동호/src/harness-eval/fable-ish/tests/test_hooks.py | sort

관측 출력:

```text
105:        self.assertEqual(first.get("decision"), "block")
112:        self.assertEqual(second.get("decision"), "block")
119:        self.assertIn("verification", third.get("systemMessage", ""))
130:        self.assertNotIn("decision", out)
131:        self.assertIn("blocked", out["hookSpecificOutput"]["additionalContext"])
142:        self.assertIn("Risk flags", risky["hookSpecificOutput"]["additionalContext"])
148:        self.assertNotIn("Risk flags", quick["hookSpecificOutput"]["additionalContext"])
165:        self.assertEqual(out, {})
18:class HookTestCase(unittest.TestCase):
193:        self.assertEqual(blocked.get("decision"), "block")
221:        self.assertEqual(before["changed_paths"], ["old_task.py"])
222:        self.assertEqual(before["coverage_relation"], "direct")
229:        self.assertEqual(after["changed_paths"], [])
230:        self.assertEqual(after["coverage_relation"], "none")
234:    unittest.main()
... (총 24줄)
```

$ o=$(PYTHONDONTWRITEBYTECODE=1 /c/Users/허동호/AppData/Local/Programs/Python/Python312/python3 -B -m unittest discover -s /c/Users/허동호/src/harness-eval/fable-ish/tests -p 'test_*.py' 2>&1); e=$?; o=$(printf '%s\n' "$o" | tr -d '\r'); n=$(printf '%s\n' "$o" | sed -nE 's/^Ran ([0-9]+) tests?.*/\1/p'); r=$(printf '%s\n' "$o" | tail -n 1); printf 'tests=%s result=%s exit=%s\n' "$n" "$r" "$e"

관측 출력:

```text
tests=8 result=OK exit=0
```

판단: 독립 contract test 명령이 8개 검사를 통과하고 exit 0을 반환해 3점 앵커이며 0점 앵커보다 위다. `code`·`file`·`hint` JSON과 상태 전이 진단은 없어 5점 앵커보다 아래다.

#### 7. 격리 및 스코프 경계 강제율 — 0점

$ (grep -RInE 'worktree|allowed_paths|protected|permissionDecision|deny' /c/Users/허동호/src/harness-eval/fable-ish/hooks /c/Users/허동호/src/harness-eval/fable-ish/scripts || true) | wc -l

관측 출력:

```text
0
```

판단: Target Write/Edit/Rm을 deny할 경로 규칙이 0건이므로 0점이다.

#### 8. 관측 레코드 분모 정밀도 — 0점

$ (grep -RInE '"(scope|tag|expected_denominator|actual_count)"[[:space:]]*:' /c/Users/허동호/src/harness-eval/fable-ish/hooks /c/Users/허동호/src/harness-eval/fable-ish/scripts || true) | wc -l

관측 출력:

```text
0
```

판단: ledger는 있으나 기준표의 tag/scope/expected denominator/actual count schema가 없어 0점이다.

### deo-harness

#### 1. 규칙 기계 강제 비율 — 0점

$ (find /c/Users/허동호/src/harness-eval/deo-harness -path '*/.git/*' -prune -o -type f \( -name '*.py' -o -name '*.sh' -o -name '*.js' -o -name '*.ts' \) -print) | wc -l

관측 출력:

```text
0
```

판단: 기계 강제를 구현할 실행 코드가 0개이므로 0점이다.

#### 2. 우회 경로 봉쇄성 — 0점

$ (find /c/Users/허동호/src/harness-eval/deo-harness -path '*/.git/*' -prune -o -type d -name hooks -print) | wc -l

관측 출력:

```text
0
```

판단: hooks 디렉터리도 없어 7개 우회 경로를 막을 기계 gate가 0개다.

#### 3. 쌍 입력 검증기 생존성 — 0점

$ grep -nE 'verdict: PASS \| FAIL|PASS →|FAIL →|최종 게이트' /c/Users/허동호/src/harness-eval/deo-harness/skills/deo-pipeline/references/fresh-context-verifier.md | sort

관측 출력:

```text
22:- run 최종 게이트 1회 — 전체 산출물을 정련된 입력(요구사항) 대비 판정.
49:  [effort 권고: high — 일반 task 검증 기본, run 최종 게이트만 xhigh. §3과 SKILL.md의
59:  - verdict: PASS | FAIL
73:| run 최종 게이트 | `xhigh` | 통과하면 완료 보고로 직결되는 단 1회의 판정 — 능력이 곧 성패 |
97:## 6. 최종 게이트
```

판단: PASS/FAIL은 Markdown 프롬프트 양식이며 실행 verifier가 0개라 0점이다.

#### 4. 소비자 연동 원장 완성도 — 0점

$ grep -nE 'STATE.md|PLAN.json|result.json|consumed_at|SessionStart' /c/Users/허동호/src/harness-eval/deo-harness/state/STATE-template.md | sort

관측 출력:

```text
25:| T01 | <1줄> | high | PASS | 0 | tasks/T01/result.json |
26:| T02 | <1줄> | low | PASS | 1 | tasks/T02/result.json |
28:<!-- effort 열은 result.json의 effort_assigned 그대로. 이 표가 다음 run의 effort 할당
4:> **STATE.md는 task 진행 상태의 단일 기록처다** — PLAN.json은 불변 계획이며 진행 상태를
6:> memory-system.md §2 — result.json → STATE.md). 잔여 토큰/컨텍스트 수치는 이 파일에
60:1. `STATE.md`(task 진행 상태의 단일 기록처)를 읽고 `PLAN.json`(불변 계획)·`result.json`들과
9:> 아래 펜스 블록을 `./.deo/<run_id>/STATE.md`로 복사해 채운다.
```

판단: 스냅샷 템플릿만 있고 소비 마킹/트리거/규칙화/미소비 경보가 없어 0점이다.

#### 5. 실행 체인 추적 배선율 — 0점

$ grep -nE 'PLAN.json|STATE.md|result.json|fresh-context' /c/Users/허동호/src/harness-eval/deo-harness/skills/deo-pipeline/SKILL.md | sed -n '1,15p'

관측 출력:

```text
36:2. **작업 범위·검증 깊이의 차등** — low는 자가 검증을 생략하고, xhigh는 fresh-context 교차 검증을 요구한다.
43:| xhigh | "최고 민감 단계다. 모든 경계 사례를 검토하고, 각 판정을 이번 세션의 실측 증거(파일·exit code·출력)와 대조한다." | fresh-context 교차 검증 의무 + 판정마다 증거 첨부 |
55:deo-planner에게 목표·작업 디렉토리·프로젝트 컨텍스트 경로를 주고 `PLAN.json`(task breakdown + effort 할당)을 생성시킨다. 스키마는 `agents/deo-planner.md`가 정의한다.
69:[작업] <PLAN.json의 instructions + 산출물 절대경로>
70:[경계] <PLAN.json의 boundaries — 해도 되는 것 / 하면 안 되는 것>
78:매 task 완료 시 deo-verifier를 fresh-context로 디스패치한다: 작업 대화를 공유하지 않고 산출물 경로와 PLAN.json의 `verify.criteria`만 전달한다 (디스패치 패턴: `references/fresh-context-verifier.md`). 만든 쪽의 컨텍스트를 물려받은 검증자는 같은 맹점을 공유한다 — 분리된 fresh-context 검증자가 자기비평보다 잘 작동한다. [guide: Recommended scaffolding changes]
96:모든 task가 PASS(또는 보류 확정)되면 deo-verifier를 xhigh 문구로 1회 디스패치해 전체 산출물을 PLAN.json 전체 기준과 대조한다(최종 게이트 — 워크플로우에서 유일한 xhigh 사용 지점). 통과하면:
109:- PLAN.json의 해당 effort 필드를 갱신하고, 이후 디스패치부터 새 레벨의 문구를 주입한다.
111:- 변경 내역은 STATE.md에 한 줄 기록한다 (resume 시 일관성 유지).
115:planner는 성격이 같은 task 묶음을 swarm으로 그룹화할 수 있다(PLAN.json `swarms[]`). swarm에 effort를 지정하면 소속 task에 일괄 적용된다. 우선순위: **task 개별 지정 > swarm 지정 > default_effort(high)**. 사용자가 시작 시 "수집 swarm은 low로"처럼 말하면 planner 디스패치에 그대로 전달한다.
119:장기 작업은 `./.deo/<run_id>/STATE.md`에 상태 스냅샷을 유지한다 — 템플릿: `state/STATE-template.md`(하네스 배포본 기준 `harness/state/`, 설치 시 스킬 디렉토리 아래로 복사), 설계 원리: `references/memory-system.md`. ⑤ 보고 시점마다 갱신한다.
121:`/deo resume <run_id>` 요청 시 STATE.md와 PLAN.json만 읽고 미완료 task부터 재개한다 — 이전 대화 원문 없이도 재개 가능해야 스냅샷이 의미가 있다. 교훈(교정받은 내용, 확인된 접근법)은 run 디렉토리의 메모리 파일에 기록해 다음 run이 참조하게 한다. [guide: Construct a memory system]
125:- planner의 PLAN.json이 스키마에 안 맞으면(필수 필드 누락, JSON 파싱 실패) 결함 내용을 첨부해 1회 재디스패치하고, 재실패 시 무엇이 모호했는지 사용자에게 보고한다.
144:- `references/fresh-context-verifier.md` — 검증자 디스패치 패턴
```

판단: 참조 경로는 선언됐지만 실행 배선 파일이 0개라 0점이다.

#### 6. 실행 가능 기계 검증 및 진단성 — 0점

$ (find /c/Users/허동호/src/harness-eval/deo-harness -path '*/.git/*' -prune -o -type f -perm -111 -print) | wc -l

관측 출력:

```text
0
```

판단: 독립 실행 검사 명령이 없으므로 0점이다.

#### 7. 격리 및 스코프 경계 강제율 — 0점

$ (find /c/Users/허동호/src/harness-eval/deo-harness -path '*/.git/*' -prune -o -type d -name hooks -print) | wc -l

관측 출력:

```text
0
```

판단: write/edit/rm mock을 받는 hook 자체가 없으므로 0점이다.

#### 8. 관측 레코드 분모 정밀도 — 0점

$ (grep -RIl '"expected_denominator"' /c/Users/허동호/src/harness-eval/deo-harness || true) | wc -l

관측 출력:

```text
0
```

판단: expected denominator 필드가 없으므로 0점이다.

### ufc-harness

#### 1. 규칙 기계 강제 비율 — 0점

$ (grep -RInE 'permissionDecision|PreToolUse|PostToolUse|UserPromptSubmit|Stop' /c/Users/허동호/src/jwk/ufc-harness --include='*.ts' --include='*.yml' || true) | wc -l

관측 출력:

```text
0
```

판단: 하네스 계약을 훅/CLI deny로 강제하는 배선이 0건이므로 0점이다.

#### 2. 우회 경로 봉쇄성 — 0점

$ grep -nE 'test_log|types_log|lint_log|UPLOAD_TOKEN|curl' /c/Users/허동호/src/jwk/ufc-harness/supabase/functions/open-round/index.ts | sort

관측 출력:

```text
127:          UPLOAD_TOKEN: \${{ secrets.UFC_UPLOAD_TOKEN }}
134:          if [ -n "\$UPLOAD_TOKEN" ]; then
138:            jq -nc --arg t "\$T" --arg y "\$Y" --arg l "\$L" --arg s "\${GITHUB_SHA}" '{test_log:\$t,types_log:\$y,lint_log:\$l,commit_sha:\$s}' > /tmp/payload.json
139:            curl -fsSL -X POST https://bypbtvpqjzqescijdqrb.supabase.co/functions/v1/upload-eval \\
140:              -H "x-upload-token: \$UPLOAD_TOKEN" -H "Content-Type: application/json" \\
```

판단: 참가자 runner가 만든 로그를 올리는 구조라 7개 우회 경로 방어를 입증하는 독립 gate가 없고 0점이다.

#### 3. 쌍 입력 검증기 생존성 — 0점

$ grep -RInE 'TODO\(runtime\)|hiddenTestsTotal: 0|total: 0' /c/Users/허동호/src/jwk/ufc-harness/packages/judges/src/axes | sort

관측 출력:

```text
/c/Users/허동호/src/jwk/ufc-harness/packages/judges/src/axes/correctness.ts:24:  // TODO(runtime): spawn test command inside sandbox, parse junit/tap output
/c/Users/허동호/src/jwk/ufc-harness/packages/judges/src/axes/correctness.ts:27:    total: 0,
/c/Users/허동호/src/jwk/ufc-harness/packages/judges/src/axes/quality.ts:24:  // TODO(runtime): ESLint + tsc + jscpd in sandbox
/c/Users/허동호/src/jwk/ufc-harness/packages/judges/src/axes/robustness.ts:24:  // TODO(runtime): run hidden tests + lightweight fuzz in sandbox
/c/Users/허동호/src/jwk/ufc-harness/packages/judges/src/axes/robustness.ts:26:    hiddenTestsTotal: 0,
```

판단: runtime verifier와 hidden fixture가 placeholder라 A/C 분리율은 0점이다.

#### 4. 소비자 연동 원장 완성도 — 0점

$ (find /c/Users/허동호/src/jwk/ufc-harness -path '*/.git/*' -prune -o -iname '*ledger*' -print) | wc -l

관측 출력:

```text
0
```

판단: 이 축의 소비 원장이 없으므로 0점이다.

#### 5. 실행 체인 추적 배선율 — 0점

$ (test -d /c/Users/허동호/src/jwk/ufc-harness/bridge && find /c/Users/허동호/src/jwk/ufc-harness/bridge -type f -print || printf 'bridge/: absent\n') | sort

관측 출력:

```text
bridge/: absent
```

판단: 기준표 측정 대상인 bridge 산출물이 없어 런타임 체인 배선율은 0점이다.

#### 6. 실행 가능 기계 검증 및 진단성 — 측정 불가

$ grep -nE '"test"|pnpm test|pnpm typecheck|pnpm lint|pnpm build' /c/Users/허동호/src/jwk/ufc-harness/package.json /c/Users/허동호/src/jwk/ufc-harness/.github/workflows/ci.yml | sort

관측 출력:

```text
/c/Users/허동호/src/jwk/ufc-harness/.github/workflows/ci.yml:14:  lint-type-test:
/c/Users/허동호/src/jwk/ufc-harness/.github/workflows/ci.yml:15:    runs-on: ubuntu-latest
/c/Users/허동호/src/jwk/ufc-harness/.github/workflows/ci.yml:34:        run: pnpm typecheck
/c/Users/허동호/src/jwk/ufc-harness/.github/workflows/ci.yml:37:        run: pnpm lint
/c/Users/허동호/src/jwk/ufc-harness/.github/workflows/ci.yml:40:        run: pnpm test
/c/Users/허동호/src/jwk/ufc-harness/.github/workflows/ci.yml:43:        run: pnpm build
/c/Users/허동호/src/jwk/ufc-harness/package.json:12:    "test": "turbo run test",
```

판단: 실행 명령 선언은 확인됐지만 read-only 외부 저장소에서 의존성/캐시 쓰기 없이 exit·JSON 진단을 실측할 수 없어 점수를 보류했다.

#### 7. 격리 및 스코프 경계 강제율 — 0점

$ (grep -RInE 'worktree|allowed_paths|protected_paths|permissionDecision|"decision"[[:space:]]*:[[:space:]]*"deny"' /c/Users/허동호/src/jwk/ufc-harness --include='*.ts' --include='*.yml' || true) | wc -l

관측 출력:

```text
0
```

판단: worktree 밖 write/edit/rm을 막는 code path가 0건이므로 0점이다.

#### 8. 관측 레코드 분모 정밀도 — 0점

$ (grep -RInE 'expected_denominator|actual_count|"scope"[[:space:]]*:|"tag"[[:space:]]*:' /c/Users/허동호/src/jwk/ufc-harness --include='*.ts' --include='*.sql' || true) | wc -l

관측 출력:

```text
0
```

판단: 기준표의 분모 대조 schema가 0건이므로 0점이다.

## 4) 측정 불가

- **fable-ish 축1**: 실행 훅은 보이지만 전수 계약 규칙 목록이 없어 "강제 규칙 / 총 규칙" 분모를 만들 수 없다.
- **ufc-harness 축6**: CI command 선언은 확인했지만, 외부 저장소는 read-only 범위라 의존성·Turbo cache를 쓸 수 있는 `pnpm` 실행을 하지 않았다. 선언만으로 실제 exit·구조화 진단을 채점하지 않았다.

## 5) 이 비교의 한계

- 채점자가 AA 설계자다. AA 기준선은 재채점하지 않고 옮겼지만, 축 해석과 외부 저장소의 경계 판정에는 설계자 편향이 남는다.
- 기준표는 0·3·5점만 정의한다. 1·2·4점의 정의가 없어 중간 점수 판단은 재현되지 않는다. 이 문서는 3점과 5점 외의 새 중간 루브릭을 만들지 않았고, AA의 중간 점수만 기존 기준선을 그대로 인용했다.
- 이 비교는 2026-08-21의 체크아웃과 정적·무부작용 관측에 한정된다. 설치된 런타임, 원격 CI, 배포된 Supabase 함수, 사용자별 Claude 설정은 검증하지 않았다.
