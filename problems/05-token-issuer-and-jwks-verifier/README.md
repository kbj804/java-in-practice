# 05. 서명 키 사본을 없애고, 키 교체를 혼자 끝내기: 발급 API 와 JWKS 기준 검증

[04](../04-jwt-key-rotation-without-logout/README.md) 에서 `kid` 로 새 키와 기존 키를 함께 받는 순서를 정했다. 실제로 진행하려고
보니 더 큰 문제가 있었다. **access token 서명 개인키가 여러 서비스에 복사돼 있었다.** 그 서비스들은 필요할 때 아무 사용자의 토큰을
직접 만들었고, 소스에는 수십 년 뒤에 만료되는 토큰도 박혀 있었다. 키를 바꾸면 이 서비스들이 전부 깨지니 키를 바꿀 수가 없었다.

결론은 두 가지다.

1. **개인키는 발급 서비스 한 곳만 갖는다.** 토큰이 필요한 서비스는 발급 API 를 서비스별 API 키로 호출해서 받는다.
2. **검증기는 키 번호를 코드에 박지 않고 JWKS 에 있는 키만 믿는다.** 알고리즘은 코드에 고정한다. 그러면 다른 서비스는 한 번만
   배포하고, 이후의 키 폐기·교체는 발급 서비스가 JWKS 를 바꾸는 것으로 끝난다.

## 1. 상황

| | 이전 | 이후 |
|---|---|---|
| 개인키 | 발급 서비스 + 여러 레포에 사본 (설정 파일, 소스 하드코딩 포함) | 발급 서비스만 |
| 다른 서비스가 토큰을 얻는 법 | 사본으로 직접 서명, 또는 하드코딩된 무기한 토큰 | `POST /access-tokens` + `X-API-KEY` |
| 검증기의 공개키 | 코드·설정에 고정 | JWKS (`/.well-known/jwks.json`) 를 받아 캐시 |
| 키 교체 | 모든 사본을 동시에 바꿔야 함 → 사실상 불가 | 발급 서비스가 JWKS 를 바꿈 |

- 사본이 하나라도 있으면 그 사본이 새는 순간 **아무 사용자의 회원 토큰**을 만들 수 있다. access token 은 서버 쪽 상태가 없어서
  검증기는 위조를 구별할 수 없다. 어디까지 퍼졌는지 모르니 샜다고 보고 움직였다.
- 다른 서비스가 토큰을 만드는 이유를 모아 보니 대부분 **사용자가 그 자리에 없는** 경우였다: 포인트 받는 사람, 푸시 대상, 배치,
  QA. 요청한 사용자의 토큰이 이미 있으면 그걸 넘기면 되고, 호출 대상이 토큰을 아예 안 보는 경우도 있었다.

## 2. Python에서는

스택: FastAPI + PyJWT. 발급은 내부 API(사내망 전용)에, 검증 예시는 다른 팀에 나눠 준 코드다.

```mermaid
flowchart LR
  S["토큰이 필요한 서비스"] -- "POST /access-tokens<br/>X-API-KEY, {user_token, purpose}" --> I["발급 서비스<br/>(개인키는 여기만)"]
  I -- "sha256(키) → client_id<br/>(메모리 표)" --> I
  I -- "claim 은 DB 기준" --> DB[(회원 DB)]
  I -- "access_token:issued 로그" --> L[감사 로그]
  V["검증기들"] -- "GET /.well-known/jwks.json<br/>(1시간 캐시)" --> I
```

### ① 호출하는 서비스를 어떻게 확인하나: 서비스별 API 키, 해시만 코드에

검토한 순서대로 버린 것들:

- **v2 개인키를 나눠 준다**: 지금 문제를 그대로 반복한다.
- **mTLS / 서비스 메시의 호출자 식별**: 해당 네임스페이스에 사이드카가 없었다. NetworkPolicy 는 네임스페이스 단위라 서비스를
  구분하거나 감사 로그에 이름을 남길 수 없다.
- **사용자 자격증명으로 교환(RFC 8693 token exchange)**: 발급이 필요한 곳은 사용자가 없는 경우라 교환할 자격증명이 없다.

남은 것이 서비스별 API 키다.

```python
# CLIENTS[ENV_NAME][sha256(raw_key)] = client_id. 원문은 코드·DB 어디에도 없다
def authenticate_client(api_key: str | None) -> str:
    client = CLIENTS[ENV_NAME].get(hashlib.sha256(api_key.encode()).hexdigest()) if api_key else None
    if client is None:
        log("access_token:client_unauthorized")
        raise Unauthorized("client:unauthorized")
    return client
```

- 키는 발급 서비스가 `openssl rand -hex 32` 로 만들어 담당자에게 따로 전달하고, 담당자가 자기 시크릿 저장소에 넣는다. 발급 서비스는
  다른 팀의 시크릿 경로를 몰라도 된다.
- 요청마다 DB 를 보지 않는다. 등록 서비스가 몇 개뿐이라 배포로 키를 추가·회수해도 충분하다(추측성 관리 화면을 만들지 않음).
- 환경마다 다른 키. 다른 환경 키는 401 이다.
- **claim 은 호출자가 못 고른다.** `is_authenticated`·`is_verified` 는 갱신(refresh) 때와 같은 함수로 DB 에서 정한다. `purpose` 는
  감사 로그에만 남는다.
- 키 확인용 호출: 없는 `user_token` 으로 부르면 키가 맞을 때 404, 틀리면 401. 사용자도 토큰도 생기지 않는다.

### ② 검증기: 어떤 키를 믿을지는 JWKS 가, 알고리즘은 코드가

처음 나눠 준 예시는 이랬다.

```python
if kid is None: return decode_v1(token)      # A-6 에서 지운다
if kid == "v2": return decode(token, jwks["v2"], algorithms=["ES256"])
raise InvalidTokenError
```

문제는 **기존 키를 끊는 시점이 "마지막 검증기가 v1 분기를 지울 때"** 라는 것이다. 검증 서비스가 20개가 넘으니 두 번째 배포를
모으는 동안 위조 가능한 기간이 늘어난다. 다음 교체(v3) 때 또 모두 배포해야 하는 것도 같다. 그래서 바꿨다.

| 헤더 kid | 처리 |
|---|---|
| 있음 | JWKS 에서 그 kid 의 키를 찾아 **ES256 으로만** 검증. 없거나 키의 `alg` 가 ES256 이 아니면 거절 |
| 없음 (기존 토큰) | JWKS 에 `kid: "v1"` 이 **있을 때만** 기존 v1 검증 코드. 없으면 거절 |

```python
_jwks = PyJWKClient(JWKS_URL, lifespan=3600)

def decode_access_token(token: str) -> dict:
    keys = {key.key_id: key for key in _jwks.get_signing_keys()}  # 캐시된 목록
    kid = jwt.get_unverified_header(token).get("kid")
    if kid is None:
        if "v1" not in keys:
            raise jwt.InvalidTokenError("v1 token is retired")
        return decode_v1(token)  # 기존 코드 그대로
    key = keys.get(kid)
    if key is None or key.algorithm_name != "ES256":
        raise jwt.InvalidTokenError(f"unknown kid: {kid}")
    return jwt.decode(token, key.key, algorithms=["ES256"], options={"require": ["exp"]})
```

- 기존 키 폐기 = **JWKS 에서 v1 을 빼기.** 검증기 캐시(1시간)가 끝나면 다른 팀 배포 없이 닫힌다.
- 다음 교체 = JWKS 에 v3 추가 → 캐시 시간보다 오래 대기 → v3 로 서명 → 옛 토큰 만료 뒤 v2 제거. OIDC 제공자들이 키를 바꾸는 방식이다.
- `get_signing_key(kid)` 대신 `get_signing_keys()` 로 캐시된 목록에서 찾는다. 전자는 모르는 kid 마다 JWKS 를 다시 받으므로,
  아무 kid 나 붙인 토큰을 보내는 것만으로 JWKS 호출을 유발할 수 있다.
- **v1 검증 코드는 손대지 않는다.** 기존 토큰은 P-256 키에 `ES512` 헤더를 붙인 비표준 조합이라 최신 PyJWT(2.13)는
  `InvalidKeyError` 로 거절한다. JWKS 의 v1 항목은 "아직 받아도 되나" 신호로만 쓴다.
- 서명 실패는 만료와 **같은 401** (앱이 갱신 흐름을 탐), JWKS 를 못 받으면 **503** (401 이면 앱이 갱신을 반복한다).
- 함정: 검증기를 먼저 배포했는데 그 환경 JWKS 에 v1 이 없으면 기존 토큰이 전부 401 이다. 그래서 JWKS 에 v1 항목을 먼저 세 환경에
  배포했고, 안내 문서에 "배포 전 `curl ... | grep kid` 에서 v1·v2 가 둘 다 보여야 한다"를 넣었다.

### ③ 호출하는 쪽: 만료 60초 전까지 사용자별 캐시

```python
def get_access_token(user_token: str, purpose: str) -> str:
    cached = _cache.get(user_token)
    if cached and cached.exp - 60 > time.time():
        return cached.token
    r = httpx.post(f"{URL}/access-tokens", headers={"X-API-KEY": KEY},
                   json={"user_token": user_token, "purpose": purpose}, timeout=3)
    r.raise_for_status()  # 401·404 는 재시도하지 않는다
    ...
```

## 3. Java에서는 (공부할 것 — 아직 코드로 안 돌려 봄)

1. **API 키 필터**: `OncePerRequestFilter` 에서 해시를 `Map` 으로 찾고 `SecurityContext` 에 client_id 를 넣는다. 원문 비교가
   아니라 해시 조회라서 `MessageDigest.isEqual` 같은 상수 시간 비교가 필요 없나? 401 응답을 `AuthenticationEntryPoint` 하나로
   모으면 키 오류와 토큰 오류가 같은 형식이 되는데, 이 API 는 그래도 되나?
2. **서명**: Nimbus JOSE 의 `ECDSASigner` + `JWSHeader.Builder(JWSAlgorithm.ES256).keyID("v2")`. Spring Authorization Server
   없이 `JwtEncoder`(`NimbusJwtEncoder`) 만 써도 되나? `JWKSource` 에 키가 여러 개면 서명 키를 어떻게 하나로 고르나?
3. **JWKS 의 비표준 v1 항목**: `ECKey.Builder(Curve.P_256, ...).algorithm(JWSAlgorithm.ES512)` 를 Nimbus 가 받아 주나, 아니면
   곡선·알고리즘 불일치로 거절하나? 거절되면 v1 항목을 JWKS 에 두는 방식 자체가 Java 검증기에서 깨진다.
4. **JWKS 기준 검증**: `NimbusJwtDecoder.withJwkSetUri(...).jwsAlgorithm(SignatureAlgorithm.ES256)` 은 kid 로 키를 고른다.
   kid 없는 토큰을 "JWKS 에 v1 이 있을 때만 기존 검증기로" 보내려면 `JWTProcessor` 를 감싸야 하나, `JwtDecoder` 두 개를 앞에서
   나누면 되나?
5. **JWKS 캐시와 장애**: Nimbus 의 `JWKSourceBuilder` 는 캐시 TTL, 만료 전 미리 갱신, 갱신 속도 제한, 장애 시 옛 키 유지(outage
   tolerant)를 고를 수 있다. 04 에서 남긴 질문 "모르는 kid 로 JWKS 재요청을 일부러 일으키면?" 은 속도 제한으로 답이 되나?
   JWKS 를 못 받았을 때 나는 예외를 401 이 아니라 503 으로 보내려면 어디서 잡나?
6. **호출 쪽 캐시**: Caffeine `Expiry` 로 항목마다 `exp - 60s` 를 만료로 주고, `AsyncCache` 로 같은 사용자에 대한 동시 발급을 한 번으로
   합칠 수 있나(Python 예시는 락만 있고 single-flight 가 없다).

## 4. 확인

- 발급 서비스 전체 테스트 `360 passed`. e2e(실제 컨테이너): 발급 200·401·404, claim 이 DB 기준인지, 감사 로그 두 종류, JWKS 로 v2
  토큰 검증.
- 새 검증 예시(Python·Node)를 JWKS 두 상태로 돌렸다.

  | 토큰 | JWKS v1·v2 | JWKS v2 만 |
  |---|---|---|
  | 정상 v1 (kid 없음) | 통과 | 거절 |
  | 정상 v2 | 통과 | 통과 |
  | `kid=v9`, `kid=v1` 을 붙인 토큰, 만료 | 거절 | 거절 |

  서로 다른 kid 26개를 검증하는 동안 JWKS 호출은 1번.
- 개발 환경 실측: 발급 30회 p50 17.7ms · p95 19.1ms. 같은 호스트의 JWKS 조회 p50 5.8ms. 캐시하면 사용자당 한 시간에 한 번이다.
- JWKS 에 v1 을 넣은 뒤 개발 환경의 실제 기존 토큰이 JWKS 의 v1 키로 검증되고 v2 키로는 거절되는 것, 나머지 환경은 시크릿 저장소의
  v1 공개키와 JWKS v1 좌표의 해시가 같은 것을 확인했다(공개키만 비교).
- 남은 것: 다른 서비스들의 전환(발급 이전, 사본·하드코딩 토큰 삭제, 검증기 배포) → 모든 검증기 확인 뒤 v2 서명 → JWKS 에서 v1 제거.
