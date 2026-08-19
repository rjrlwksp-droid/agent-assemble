# Incident ledger contract

사고 원장은 `INCIDENTS_PATH`가 있으면 그 경로를, 없으면 `~/.claude/incidents.jsonl`을 사용한다. 한 줄에 한 이벤트를 추가하며 기존 줄을 수정·이동·삭제하지 않는다. Node.js 24 표준 라이브러리만 사용한다.

## 다섯 구성요소

| 구성요소 | 코드 대응 | 계약 |
|---|---|---|
| 발행 | `cli.mjs add`, `cli.mjs recur`, `ledger.mjs appendEvent()` | 사고와 재발을 JSONL 이벤트로 추가한다. |
| 소비 트리거 | `hooks/incident-brief.mjs`, `cli.mjs brief` | SessionStart 때 미소비 사고와 승격 후보를 최대 15줄로 노출한다. |
| 소비 완료 마킹 | `cli.mjs consume`, `cli.mjs reject` | 규칙화 완료 또는 검토 후 기각을 새 이벤트로 남긴다. |
| 규칙화 경로 | `add/consume --landing 판단층\|강제층`, `consume --ref` | 문서·헌장과 게이트·훅 중 착지 계층 및 실제 참조를 추적한다. |
| 소비 측정기 | `ledger.mjs status()`, `cli.mjs status` | 미소비 수·노후도·승격 정체를 측정하며 단순 로그 증가를 건강 신호로 보지 않는다. |

## 왜 파일 이동을 하지 않는가

1. “원장에 먼저 기록하고 archive로 옮길까 반대로 할까를 다섯 번 뒤집었다. 어느 순서든 그 사이에 죽으면 신호가 사라지거나 두 번 처리된다. 답은 순서를 고르는 게 아니라 중간에 죽어도 되돌릴 수 있게 만드는 것이었다.”
2. 따라서 archive 이동, 삭제, 기존 레코드 수정 없이 단일 append-only 로그에 상태 전이를 추가한다.
3. 현재 상태는 처음부터 `fold()`하여 재생하므로 어느 쓰기 사이에 죽어도 역연산 없이 결정론적으로 복구된다.

## 공개 함수

- `getLedgerPath(): string`
- `appendEvent(ev: object): Promise<void>`
- `fold(): Promise<{ incidents: Map, malformed: number, total: number }>`
- `promotable(snapshot?): Promise<object[]>`
- `status(now?): Promise<object>`
- `brief(now?): Promise<string>`
- `isValidLanding(value: string): boolean`
- `run(argv?): Promise<void>` (`cli.mjs`)

## CLI

```text
node bridge/incidents/cli.mjs add --id ID --stage STAGE --type TYPE --what TEXT --evidence TEXT --damage TEXT --rule TEXT --landing 판단층|강제층
node bridge/incidents/cli.mjs recur --id ID --evidence TEXT
node bridge/incidents/cli.mjs consume --id ID --rule TEXT --landing 판단층|강제층 --ref COMMIT_OR_PATH
node bridge/incidents/cli.mjs reject --id ID --reason TEXT
node bridge/incidents/cli.mjs status
node bridge/incidents/cli.mjs brief
```

`status`의 `alarm`은 미소비 5건 이상, 최장 미소비 14일 이상, 또는 승격 후보가 있으나 최근 30일 consume 이벤트가 없을 때만 켜진다. 사유는 `alarm_reasons`에 기록한다. `brief`는 미소비가 없으면 바이트 하나도 출력하지 않는다. `INCIDENTS_OFF=1`이면 SessionStart 훅은 즉시 빈 출력으로 성공한다.
