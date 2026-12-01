# Slot Management — Verification Status

> Worktree: `t_20260917_094303_5_4108`
> Base candidate: `5e4a769` (PM fail candidate corrected)
> Test command: `node --test quota-widget/slot-manager.test.mjs`
> Test result: **31 pass / 0 fail** (All widget tests: **62 pass / 0 fail**)

---

## Verified (by self-audit test execution)

| # | Area | Test name | Status |
|---|------|-----------|--------|
| 1 | Identity parse | `parseManagedAuthFile extracts identity, never tokens` | ✅ |
| 2 | Identity parse | `parseManagedAuthFile rejects malformed auth.json or missing canonical parser` | ✅ |
| 3 | Login | `successful login: registers account, calls reload with correct contract, cleans up pending dir` | ✅ |
| 4 | Login | `duplicate accountUuid is rejected and pending home is cleaned up` | ✅ |
| 5 | Login/cancel | `cancel during awaiting_auth kills the process and never registers an account` | ✅ |
| 6 | Login/lock | `a second login cannot start while one is in progress` | ✅ |
| 7 | Remove | `removeSlot refuses without explicit confirm, refuses the currently routed account, and refuses the last enabled slot` | ✅ |
| 8 | Remove | `removeSlot success path: removes from config, confirms reload, logs out home, never deletes home` | ✅ |
| 9 | Remove | `removeSlot rejects invalid authFile (missing, non-absolute, non-auth.json)` | ✅ |
| 10 | Remove | `removeSlot reports removed_reload_pending when reload confirmation fails, config change stays applied` | ✅ |
| 11 | Remove | `concurrent removeSlot calls for the same account do not double-process` | ✅ |
| 12 | Auth cancel | `auth cancel before mkdir prevents spawn and leaves no pending home` | ✅ |
| 13 | URL parse | `URL parser: only accepts https://auth.openai.com/authorize URL, ignores localhost/informational chunks` | ✅ |
| 14 | Old slot | `old-slot (codex-2) logout invoked via removeSlot using account codexBin override without home rm` | ✅ |
| 15 | Last active | `last-active protection: refuses to remove the last usable slot per status` | ✅ |
| 16 | Status error | `status unavailable → removeSlot refuses (fail-closed)` | ✅ |
| 17 | Reload failure | `reload failure after login → state is registered_reload_failed with retry` | ✅ |
| 18 | Retry | `retry after registered_reload_failed succeeds and clears state and lock` | ✅ |
| 19 | Logout failure | `logout failure during removeSlot → retryable error, durable state persisted` | ✅ |
| 20 | Reload failure | `reload failure during disable step → retryable disabled_reload_failed state` | ✅ |
| 21 | Retry | `retry of disabled_reload_failed re-runs removeSlot from current state` | ✅ |
| 22 | Retry | `retry of removed_reload_pending succeeds without config entry` | ✅ |
| 23 | Live enabled guard | `enabledfalse-but-liveenabled retry 거절: refuses removal when target is only live usable account` | ✅ |
| 24 | Drain | `drain requires both target enabled===false and finite inflight===0` | ✅ |
| 25 | 5+ slots | `5+ slots: login assigns sequential codex-N names with no gaps` | ✅ |
| 26 | Protected | `protected .codex home is explicitly refused with PROTECTED_ACCOUNT, not silent skip` | ✅ |
| 27 | Timeout | `login timeout transitions to failed, not to success on late close` | ✅ |
| 28 | Close | `close() during active login kills process and waits before releasing` | ✅ |
| 29 | Cancel race | `cancelled child close race prevents concurrent spawn until child actually exits` | ✅ |
| 30 | Multi-op lock | `multioperations locks: concurrent retry and removeSlot cannot overlap` | ✅ |
| 31–51 | Widget server / view / activity / reset | (pre-existing tests, all pass) | ✅ |

---

## Source fixes applied (slot-manager.mjs)

1. **RemoveSlot logout & home protection**:
   - Removed the `isManagedHome-only` skip logic in `removeSlot`. All accounts (including existing `.codex-2/3/4`) now execute CLI logout via `CODEX_HOME = dirname(resolve(account.authFile))`.
   - Explicitly protects shared `.codex` home with `PROTECTED_ACCOUNT`.
   - Strictly validates `account.authFile`: missing, relative, or basename not `auth.json` is rejected with `INVALID_AUTH_FILE`.
   - CLI logout success is strictly required before config removal (`LOGOUT_FAILED` state persisted).
   - Completely eliminated `cleanupHome(managedHome)` on existing accounts. Only newly spawned pending directories (`pending-<id>`) are cleaned up.

2. **Unconditional status validation & drain contract**:
   - Eliminated the conditional fail-open check (`if (fetchRawStatus || (statusUrl && statusRes.data?.accounts))`). Unconditional `statusRes.ok` AND `Array.isArray(statusRes.data.accounts)` validation is enforced, failing closed with `STATUS_UNAVAILABLE`.
   - Drain requires both `target.enabled === false` AND `Number.isFinite(target.inflight) && target.inflight === 0`.
   - Step 1 disable confirmation reload ACK (`callReload()`) is always executed, even if `config.enabled` was already false from a previous attempt.
   - Usable active accounts check ensures other usable accounts exist without assuming `unknown`, `error`, `unusable`, or `exhausted` accounts are usable.
   - Refuses removal when target is the only live-usable account even if `config.enabled` is false (`enabledfalse-but-liveenabled retry 거절`).

3. **Canonical adapter & identity parsing**:
   - Removed dead fallback JSON writing and `releasesDir` scanning. `resolveTeamCodexSrc` resolves only explicit path, `TEAMCODEX_SRC_DIR`, and known trusted release candidate `ba40c6e77135/src`.
   - Removed duplicated JWT decoding from `slot-manager.mjs`. `parseManagedAuthFile` now accepts canonical parser injection, extracting only safe identity metadata (never tokens).
   - Reverted default slot naming to canonical `codex-N` (`codex-1`, `codex-2`, etc.), correcting erroneous `widget-slot-N` naming in code and tests.
   - Retained PM fail-closed guard `TEST_ADAPTER_REQUIRED` and `CONFIG_PATH_MISMATCH` check.

4. **Mutual exclusion locks & durable retry recovery**:
   - Unified `currentOperation` mutual exclusion lock covering `login`, `remove`, and `retry`.
   - Internal helper `internalRemoveSlot` allows `retrySlot` to execute removal without locking deadlocks.
   - Retry of `disabled_reload_failed` re-acknowledges reload to upstream.
   - Retry of `removed_reload_pending` can succeed and clear durable state even when the account is already removed from `config.json`.
   - When `registered_reload_failed` recovery succeeds, `activeLogin`, state, and lock are all released.
   - State persistence failures throw `STATE_PERSIST_FAILED` so persistence failures are never masked as success.

5. **Cancel, timeout, child process lifecycle & URL parsing**:
   - Login cancellation before spawn prevents child creation and cleans pending home.
   - Timeout prevents late exit code 0 from transitioning failed state to success.
   - When a running login child process is cancelled, the lock is held until the process emits `close`, preventing concurrent child spawns.
   - Finalize checks for cancellation/close at every async step before modifying configuration.
   - URL parsing strictly enforces origin `https://auth.openai.com` and path `/authorize`, tolerating chunk splitting while ignoring informational localhost URLs.
   - Error messages sanitized with `sanitizeErrorMessage` to prevent leakage of raw tokens, file paths, or system internals.

---

## PM guard retained

The 3-line fail-closed guard in `getAdapter()` in `slot-manager.mjs` is **strictly retained**:
```js
if (readFile !== fsReadFile || writeFile !== fsWriteFile || spawnFn !== defaultSpawn) {
  throw new SlotError('TEST_ADAPTER_REQUIRED', '테스트에는 격리된 adapter가 필요합니다');
}
```
All unit tests inject an isolated in-memory adapter (`makeInMemoryAdapter`) and fake network (`makeFakeFetch`), satisfying the guard without loosening production safeguards.

---

## Production facts verified by PM (read-only, 2026-09-17)

- **라이브 프록시**: listener `127.0.0.1:3457`, supervisor pid `12744`, worker pid `19108`, `<TEAMCODEX_ROOT>/src/index.js`로 기동.
- **`GET /teamcodex/status`의 `runtime.source.fingerprint`** = `2ac2ca9e46c256a4324ee47dfedce3c87bc7f2a9b9f1315fea3d8d9495384af7`. 이는 릴리스 `ba40c6e77135/src`의 `['index.js','server.js','runtime-control.js','codex-quota.js','account-manager.js','reset-credits.js','activity.js']` sha256 지문과 **일치**한다. 즉 실행 중인 워커는 그 릴리스 빌드이며, `runtime-control.js`의 acknowledged reload 라우트(`POST /teamcodex/config/reload`, 헤더 `x-teamcodex-reload:1`, 본문 `{}`)를 **가지고 있다**. `resolveTeamCodexSrc`가 `ba40c6e77135/src`로 핀한 것은 실행 중 코드와 일치하므로 올바르다. (디스크의 `teamcodex-aa/src`는 기동 후 갈라진 상태라 `runtime-control.js`가 없지만, 로드된 코드가 아니므로 무관하다.)
- **라이브 status**는 계정마다 정수 `inflight` 필드를 노출한다(codex-1 기준 `inflight:0` 관측). 따라서 drain 계약(`enabled===false && inflight===0`)은 프로덕션에서 충족 가능하다.
- **미검증**: `runtime.config.revision`은 여전히 `0`, `appliedAt` `2026-09-16T15:32:29.875Z`. 실제 reload POST는 사용자 판단으로 수행하지 않았다. 따라서 reload 왕복(revision `0→1`)은 end-to-end 미검증으로 남아 있다. 배포 후 최초 add/remove가 이 경로를 처음 실행하게 된다.

---

## 에러 계정 재로그인 (2026-09-18)

- 대상: status가 `error`이거나 `credentialLoaded:false`인 계정 카드에 "다시 로그인" 버튼이 표시된다. 버튼은 원시 config 이름(`codex-N`)을 보낸다.
- 흐름: `POST /api/slots/relogin/start {accountId}` → `startRelogin(accountId)`. CLI 로그인은 대상 홈이 아닌 `homesDir/pending-<id>`에서 실행하므로, 성공 전에는 대상 `auth.json`이 바뀌지 않는다.
- 신원 검증: config에 저장된 식별자(accountUuid/accountId)나 현재 auth.json의 신원과 달라야 할 이유가 있으면 `IDENTITY_MISMATCH`로 거절하고, 다른 계정과 같은 신원이면 `DUPLICATE_IDENTITY`로 거절한다. 거절 시 대상 파일은 그대로 두고 pending 홈만 정리한다.
- 교체: config 락 안에서 기존 파일을 `auth.json.bak-<ms>`로 백업한 뒤 tmp→rename으로 원자 교체한다. name/priority/enabled/authFile/codexBin은 유지하고, 빠진 식별자만 채운다. 이후 reload를 호출하며, 실패하면 `relogin_reload_failed`(durable) 상태가 되고 retry는 reload만 다시 한다.
- 거절 조건: 계정 없음, 공유 `.codex` 홈(`PROTECTED_ACCOUNT`), 다른 작업 진행 중.
- 검증됨(주입 adapter 단위 테스트): 성공 시 교체·백업·reload, IDENTITY_MISMATCH·DUPLICATE_IDENTITY·취소 시 대상 무변경, reload 실패 후 retry, PROTECTED_ACCOUNT, 엔드포인트 가드, UI 버튼 표시 조건과 원시 id 전달.
- 미검증: 실제 codex CLI로 에러 계정(codex-2/3)을 재로그인하는 end-to-end 흐름. 참고로 config에 저장된 식별자와 현재 auth.json 신원이 서로 다르면, 새 로그인이 현재 auth.json과 일치하는 경우에 한해 허용된다.

---

## 계정 신원 확인 및 리로드 실패 데드락 해소 (2026-09-18)

### 1. 실제 로그인 계정 신원 조회 (`getSlotIdentities` & `GET /api/slots/identities`)
- **API 시그니처**: `getSlotIdentities()`
  - 반환형: `Promise<{ ok: true, identities: Array<{ name: string, expectedEmail: string | null, loggedInEmail: string | null, match: 'ok' | 'mismatch' | 'unknown' }> }>`
  - 보안/격리: 토큰, secret, auth.json 전문 등 민감정보는 반환 객체에 일체 노출되지 않음. 특정 슬롯 파일 누락/손상 시 해당 계정만 `unknown` 처리되며 전체 조회가 실패하지 않음.
  - 캐싱: 파일 mtime 기반 및 5초 TTL 인메모리 캐시 적용.
- **엔드포인트**: `GET /api/slots/identities`
  - `isTrustedResetRequest` (호스트/Origin 검증) 보호.
- **UI 반영**:
  - 카드에 "로그인: <이메일>" 또는 "로그인: 확인 불가" 표시.
  - 불일치(`match === 'mismatch'`) 시 경고문구(`⚠ 로그인된 계정이 설정과 다름 (설정: <expectedEmail>) — 다시 로그인 필요`) 및 "다시 로그인" 버튼 표시.
  - 재로그인 모달에 `이 계정으로 로그인하세요: <expectedEmail>` 안내 노출.

### 2. 리로드 실패 데드락 방지 및 비차단 내구성 마커
- **비차단 내구성 마커**: `registered_reload_failed` 및 `relogin_reload_failed`는 UI 재시도용 마커일 뿐, 배타적 연산 락(`currentOperation`)이 아님. 다른 계정의 로그인/재로그인/제거 작업을 가로막지 않음(`isLoginInProgress` 판정 수정).
- **자동 해소**: 어느 작업이든 이후 `callReload()`가 성공(200 OK)하면 모든 계정의 리로드 실패 마커가 인메모리 및 영구 상태에서 즉시 정리됨(`clearAllReloadFailed`).
- **커밋 후 취소 보호**: 파일 교체 커밋(`session.committed === true`) 이후의 `cancelLogin`은 상태를 `cancelled`로 덮어쓰지 않음.
