# 04. JWT 서명 키를 로그아웃 없이 바꾸기: `kid` 로 두 키를 함께 받고, 받아 주는 기간은 서버 쪽 상태로 정한다

회원 MSA 가 발급하는 JWT 두 종류의 서명 키를 모두 바꿔야 했다. 조건은 하나, **로그인된 사용자가 로그아웃되면 안 된다.**
키를 그냥 바꾸면 이미 발급된 토큰이 전부 서명 오류가 되어 모두 로그아웃된다. 업계 표준인 **`kid` 헤더 + 여러 검증 키(JWKS
회전)** 를 따르되, 기존 키를 **얼마나 오래 받아 줘도 되는지**는 토큰마다 다르게 정했다. 기준은 "위조 토큰을 서버가 가려낼 수
있는가"다.

## 1. 상황

### 토큰 두 개

| | Access token | Refresh token |
|---|---|---|
| 서명 | ES512 (공개키·개인키) | HS512 (대칭 시크릿) |
| 수명 | 60분 | 60일 |
| 검증하는 곳 | 이 서비스 + **공개키를 들고 있는 다른 MSA 여러 개** | 이 서비스만 |
| 서버 쪽 상태 | 없음. 서명과 `exp` 만 본다 | 발급할 때마다 Redis 에 `refresh:{user}:{uuid}` 를 남긴다 |

- 클라이언트는 access token 이 401 이면 refresh token 으로 새 access token 을 받고 같은 요청을 다시 보낸다. 60분마다 이미 겪는
  흐름이다.
- refresh token 이 401 이면 앱은 로그인 화면으로 간다. **로그아웃은 refresh token 이 거절될 때만 생긴다.**

### 문제

- 키를 한 번에 바꾸면: 기존 access token 은 401 → 재발급 시도 → refresh token 도 서명 오류 401 → **전원 로그아웃.**
- 기존 키를 오래 받아 주면: 기존 키가 새어 나갔다면 그동안 **아무 사용자의 토큰이나 위조할 수 있다.**

### 그 전에 고친 것: refresh token 을 서버가 실제로 확인하게

교체 전에 refresh token 검증부터 바로잡았다. 이게 있어야 아래 "기존 키를 60일 받아 줘도 안전하다"가 성립한다.

- Redis 의 `refresh:{user}:{uuid}` 를 읽는 코드가 주석 처리돼 있었다. 되살려서 **키가 없으면 401**.
- 새 access token 발급 경로가 refresh token 의 `exp` 를 보지 않았다(`verify_exp=False`). 만료 확인을 넣었다.
- 되살리자 새 문제가 보였다. 갱신하면 옛 키를 바로 지우는데, 같은 토큰으로 **동시에 두 번** 갱신하거나(앱 동시 요청) **응답을
  못 받고 재시도**하면 두 번째가 401 → 로그아웃. 운영 로그에도 같은 토큰으로 겹친 갱신이 있었다.
  - 옛 키를 지우지 않고 `EXPIRE key 60 LT` 로 **60초 뒤 만료**시킨다. Auth0 의 Reuse Interval, Okta 의 grace period 와 같은 것이다.
  - `LT`: 이미 60초보다 짧게 남았으면 늘리지 않는다. 겹친 요청이 서로 유예를 연장하지 않는다(Redis 7.0+).
  - 갱신마다 uuid 가 새로 생기므로 겹친 요청은 각자 다른 새 토큰을 받는다. 클라이언트는 마지막에 받은 것을 쓰고, 나머지는 60일
    TTL 로 사라진다.

## 2. Python에서는

스택: FastAPI + PyJWT + Redis.

```mermaid
flowchart LR
  subgraph A["Access token: 기존 키 즉시 제거"]
    A1["1. 모든 검증기에<br/>v2 공개키 추가<br/>(각 서비스 배포)"] --> A2["2. v2 개인키 + kid=v2<br/>로 서명<br/>(발급 서비스 배포)"] --> A3["3. 모든 검증기에서<br/>기존 공개키 제거<br/>(각 서비스 배포)"]
  end
  subgraph B["Refresh token: 60일 동안 기존 키도 허용"]
    B1["kid=v2 → 새 시크릿<br/>kid 없음 → 기존 시크릿"] --> B2["서명 → exp → Redis 키"] --> B3["60일 뒤<br/>기존 시크릿 삭제"]
  end
```

### ① 두 토큰 모두 `kid` 로 키를 고른다

```python
kid = jwt.get_unverified_header(token).get("kid")
key = KEYS[kid]          # {"v2": NEW_KEY, None: OLD_KEY}. 모르는 kid → KeyError → 401
payload = jwt.decode(token, key, algorithms=["ES512"], options={"require": ["exp"]})
```

- `kid` 는 표준 헤더라 모르는 검증기는 무시한다. 새 토큰을 옛 검증기가 받아도 하위 호환이 깨지지 않는다.
- `algorithms` 는 코드에 고정한다. 헤더의 `alg` 를 믿으면 알고리즘 바꿔치기 공격에 열린다.
- 헤더는 서명 검증 **전에** 읽지만 키를 고르는 데만 쓴다. 공격자가 `kid=v2` 를 붙여도 v2 키로는 서명이 맞지 않는다.

### ② Access token: 서버가 위조를 가려낼 수 없으니 기존 키를 바로 없앤다

1. 모든 검증기에 새 공개키를 **먼저** 배포한다(기존 키와 둘 다 받음).
2. 발급 서비스가 새 개인키 + `kid=v2` 로 서명한다.
3. **곧바로** 모든 검증기에서 기존 공개키를 지운다.

- 3단계에서 기존 토큰을 든 사용자는 401 을 받는다. 서명 오류도 만료와 **같은 401** 을 주므로(모든 예외를 하나로 감쌈) 클라이언트는
  평소처럼 재발급받는다. refresh token 이 살아 있으니 로그아웃은 없다.
- 위조할 수 있는 시간은 1~3단계 배포 시간뿐이다.
- 다른 MSA 가 서명 오류에 403·500 을 주면 사용자에게 오류로 보인다. **다른 팀에 요청할 것은 "두 번 배포"와 "만료와 같은 401"** 이다.
- access token 에도 Redis 확인을 넣는 방안은 버렸다. 토큰에 uuid 를 넣어야 하고, 모든 MSA 가 요청마다 Redis 를 조회해야 해서
  상태 없는 검증이라는 장점이 사라진다.

### ③ Refresh token: Redis 키가 관문이라 기존 키를 60일 받아 줘도 된다

- 정상 토큰은 발급할 때 항상 Redis 에 키를 남겼다. 공격자는 유출된 시크릿으로 서명과 `exp` 는 만들 수 있지만 **Redis 에 키를 쓸 수
  없다.** 그래서 기존 시크릿을 받아 줘도 위조는 막힌다.
- 앱은 남은 수명 30일 이하, 웹은 20일 미만이면 refresh token 을 갱신한다. 그때 새 키 토큰으로 바뀐다. 60일이 지나면 기존 키 토큰은
  모두 만료되고, 그때 기존 시크릿 코드를 지운다.

### ④ 디코딩을 한 곳으로

- refresh token 을 시크릿으로 디코딩하는 곳이 두 군데였다. 생성자에서 `verify_exp=False` 로 한 번, 만료 확인 함수에서 `exp` 를
  보려고 한 번 더. 두 번째는 서명을 다시 검증할 이유가 없다.
- 키 회전 때 `kid` 선택을 한쪽에만 넣으면 새 키 토큰이 다른 쪽에서 서명 오류가 난다. 그래서 만료 확인은 이미 검증된 payload 의
  `exp` 를 PyJWT 와 같은 규칙(없으면 거절, `exp <= now` 면 만료)으로 보게 바꿨다. 에러 응답(title)은 그대로 뒀다.

## 3. Java에서는 (공부할 것 — 아직 코드로 안 돌려 봄)

1. **Spring Security Resource Server 의 키 선택**: `NimbusJwtDecoder` 에 여러 키를 가진 `JWKSource` 를 주면
   `JWSVerificationKeySelector` 가 `kid` 로 키를 고른다. `jwk-set-uri` 로 공개키를 URL 에서 받으면 다른 MSA 에 "공개키 배포"가
   필요 없어진다. 이 경우 **1단계와 3단계가 배포가 아니라 JWKS 응답 변경**이 된다. 대신 JWKS 캐시 시간만큼 3단계가 늦어진다.
   모르는 `kid` 가 오면 Nimbus 가 JWKS 를 다시 받는데, 이걸 공격자가 일부러 일으키면?
2. **`kid` 없는 토큰**: 기존 토큰엔 `kid` 가 없다. Nimbus 의 기본 선택기는 `kid` 가 없을 때 알고리즘이 맞는 후보 키를 모두 시도하나?
   3단계 뒤 후보가 v2 하나뿐일 때 기존 토큰이 401 이 되는지 테스트로 고정하려면?
3. **jjwt 로 HS512 검증**: `Jwts.parser().keyLocator(header -> KEYS.get(header.getKeyId()))`. `Locator` 가 `null` 을 돌려줄 때와
   예외를 던질 때 응답이 어떻게 달라지나. 시크릿 길이 검사(HS512 는 512비트 이상) 때문에 기존 시크릿이 거절되진 않나?
4. **401 을 하나로**: Spring Security 는 `AuthenticationEntryPoint` 하나로 만료·서명 오류를 모두 401 로 보낼 수 있다.
   `BearerTokenAuthenticationEntryPoint` 의 `WWW-Authenticate` 헤더에 `error_description` 으로 이유가 실리는데, 이게 공격자에게
   단서가 되나?
5. **Redis 60초 유예**: Lettuce 는 `ExpireArgs.Builder.lt()` 로 `EXPIRE ... LT` 를 보낼 수 있다. Spring Data Redis 의
   `RedisTemplate.expire` 로는 조건을 못 주면 어떻게 하나(`execute` 로 커넥션 직접, 또는 Lua). `GET` 확인과 `EXPIRE` 사이에 다른
   요청이 끼면?
6. **시간 테스트**: 60초 유예와 `exp` 판정을 `Clock` 주입으로 테스트한다. Python 은 테스트에서 가짜 Redis 의 `datetime` 을 바꿔
   61초 뒤를 만들었다.

## 4. 확인 (PR 기록 기준)

- refresh token 재사용: 갱신 직후 옛 토큰으로 다시 갱신 → 60초 안에는 200, 61초 뒤에는 401(Redis 키 없음). 새 access token
  발급 경로도 같은 테스트.
- 만료된 refresh token(`exp=1`)으로 새 access token 요청 → 401(만료).
- 테스트용 가짜 Redis 에 `EXPIRE ... LT` 를 같은 의미(이미 더 짧으면 안 늘림, 키 없으면 실패)로 구현했다. 운영 Redis 는 7.0 이라
  `LT` 를 지원한다.
- 디코딩을 한 곳으로 합친 뒤에도 전체 테스트 329건 통과, 기존 테스트는 지우지 않았다.
- 운영 Redis 에서 refresh 키가 실제로 쌓이고 있는지(키 수, TTL 샘플)를 먼저 봤다. 키가 없는데 Redis 확인을 켜면 그 순간 전원
  로그아웃이다.
