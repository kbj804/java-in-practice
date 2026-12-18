# 01. LLM 에이전트는 어떻게 도나: 실행 루프, 도구, 대화 기억, 멈춤

Python(FastAPI + LangChain)으로 만든 "질문하면 데이터를 조회해 답하는" 에이전트의 구조를 공부하고, 같은 원리를 Java로 옮겨 본 노트입니다. LangGraph가 무엇을 해 주는지, 대화는 어디에 기억되는지가 헷갈려서 라이브러리 없이 직접 만들어 봤습니다.

> 예제 코드: [agent-loop-demo/AgentLoopDemo.java](agent-loop-demo/AgentLoopDemo.java). 모델은 정해진 규칙으로 답하는 가짜라서 API 키와 네트워크가 필요 없습니다.

## 한 줄 요약

**에이전트는 "모델 호출 → 도구 실행 → 결과를 붙여 다시 모델 호출"을 반복하는 while 문입니다.** 모델은 어떤 도구를 부를지 고르기만 하고, 실행, 권한 검사, 기억, 중단은 모두 서버 코드가 합니다.

```mermaid
flowchart LR
  Q["앞 대화 + 새 질문"] --> M["모델 호출"]
  M --> D{"도구를 골랐나?"}
  D -->|"아니오"| A["답"]
  D -->|"예"| C{"확인이 필요한가?"}
  C -->|"아니오"| T["도구 실행"]
  C -->|"예"| S["상태 저장 후 멈춤"]
  S -->|"사용자가 답함"| T
  T -->|"결과 또는 거절 사유"| M
```

## LangGraph는 무엇인가

위 그림 같은 순서를 **그래프로 실행하고, 단계마다 상태를 저장하는 라이브러리**입니다. 모델이 아닙니다.

| 개념 | 뜻 | 이 예제에서 |
|---|---|---|
| 노드 | 일을 하는 한 단계 | `model.next`, `execute` |
| 엣지 | 다음 단계로 가는 길 | `drive`의 `while`과 `if` |
| 상태 | 단계 사이에 넘기는 값 | `List<Message>` |
| 체크포인트 | 저장해 둔 상태. `thread_id`로 찾음 | `CHECKPOINTS` |
| `interrupt` | 멈추고 사람의 답을 기다림 | `Paused` |

LangChain은 모델과 도구를 같은 모양으로 다루게 해 주고, LangGraph는 그 실행 순서와 멈춤을 맡습니다.

## 실행 결과

```bash
java study/ai-agent/agent-loop-demo/AgentLoopDemo.java   # JDK 21
```

```text
== 1. 거절 사유를 읽고 고쳐 부르기
  User[text=어제 주문 합계 알려줘]
  Ai[text=, call=Call[tool=sum_orders, argument=어제]]
  ToolResult[tool=sum_orders, content=ERROR 날짜는 YYYY-MM-DD 로 넣어 주세요: 어제]
  Ai[text=, call=Call[tool=sum_orders, argument=2026-01-01]]
  ToolResult[tool=sum_orders, content=user=user-7 total=70000 largest=A-102 orders=[A-101:20000, A-102:50000]]
  Ai[text=합계는 70000원이에요., call=null]
== 2. 다음 질문: 앞 대화를 넣지 않으면 / 넣으면
  없음: 어느 주문인지 알 수 없어요.
  있음: Paused[call=Call[tool=refund_order, argument=A-102]]
== 3. 멈췄다 이어 가기
  멈춘 동안: 환불 0번, 체크포인트 1개
  승인: 환불했어요: A-102
  끝난 뒤: 환불 1번, 확인 코드 2번, 체크포인트 0개
  거절: 환불하지 않았어요. (환불 1번)
== 4. 호출 상한 3번
  도구 3번 뒤: 받은 결과로 답할게요.
```

아래에서 네 가지를 하나씩 봅니다.

## 1. 도구: 거절 사유는 모델이 읽는 글이다

도구는 **설명, 입력 형식, 함수**로 이루어집니다. 모델은 설명과 입력 형식을 읽고 도구와 인자를 고릅니다.

모델이 날짜에 "어제"를 넣자 도구가 "날짜는 YYYY-MM-DD 로 넣어 주세요"라고 거절했고, 모델은 이 글을 읽고 고쳐 불렀습니다. 그래서 에러 메시지를 사람이 아니라 **모델이 고칠 수 있게** 씁니다.

- 예제는 일부러 거절한 `ToolRejected`만 모델에 보냅니다. 모든 예외를 보내면 SQL이나 내부 주소 같은 것이 모델과 답으로 새어 나갈 수 있습니다.
- 합계와 비율은 도구가 계산해서 줍니다. 모델이 직접 더하면 틀릴 수 있습니다.

**권한은 인자로 받지 않습니다.** `user_id`를 도구 인자로 두면 모델이 남의 id를 넣을 수 있습니다. 실행 문맥으로 넘기면 모델은 그 값을 바꿀 수 없습니다.

| | 실행 문맥으로 넘기는 방법 |
|---|---|
| Python | `ContextVar`. `async` 작업을 따라간다 |
| Java | `ThreadLocal`. 다른 스레드로 일을 넘기면 따라가지 않는다 |
| Spring AI | `ToolContext`. 모델에 보내지 않는다고 문서에 적혀 있다 |
| LangChain4j | `InvocationParameters`. 모델은 이 값을 모른다 |

## 2. 대화 기억: 모델은 아무것도 기억하지 않는다

모델 API는 매번 처음부터 시작합니다. "그중 제일 큰 주문"을 알아들으려면 **서버가 앞 대화를 다시 넣어 줘야** 합니다. 예제에서 앞 대화를 빼면 "어느 주문인지 알 수 없어요"가 나옵니다.

무엇을 넣을지가 설계입니다.

| 넣는 것 | 이유 |
|---|---|
| 앞 질문과 답 | 무슨 이야기를 하던 중인지 알려 준다 |
| 도구 결과의 **앞부분** | 답에 쓰지 않은 id와 조건을 다음 질문에서 이어 쓴다 |
| 최근 것만, 토큰 상한까지 | 전부 넣으면 비용과 응답 시간이 대화 길이만큼 는다 |
| 끝난 답만 | 실패하거나 멈춘 질문이 섞이면 모델이 헷갈린다 |

잘라 내면 잃는 것도 있습니다. 예제는 결과를 60자까지만 남기므로, `largest=A-102`가 그 뒤에 있었다면 다음 질문은 실패합니다. 중요한 값을 결과 앞쪽에 두는 이유입니다.

## 3. 멈췄다 이어 가기: 체크포인트는 대화 기억이 아니다

환불처럼 되돌리기 어려운 일은 실행 직전에 멈추고 사람에게 묻습니다. 답이 몇 분 뒤에, 다른 서버로 올 수도 있으니 스레드를 붙잡고 기다리면 안 됩니다. **상태를 저장하고 요청을 끝낸 뒤, 답이 오면 다시 읽어 이어 갑니다.**

| | 대화 기억 | 체크포인트 |
|---|---|---|
| 담는 것 | 질문, 답, 조회 기록 | 실행 도중의 메시지 전부 |
| 쓰는 때 | 다음 질문을 시작할 때 | 멈춘 질문을 이어 갈 때 |
| 수명 | 대화를 지울 때까지 | 그 질문이 끝날 때까지 |

둘을 한곳에 둘 수도 있습니다. 공부한 구조는 나눠 두었습니다. 대화는 일반 테이블에 있어 조회와 집계가 쉽고, 체크포인트는 끝나면 지웁니다.

### 함정: 멈춘 지점 앞의 코드는 두 번 돈다

출력에서 환불은 1번인데 **확인 코드는 2번** 돌았습니다. LangGraph도 이어 갈 때 `interrupt`를 부른 줄이 아니라 **그 노드의 처음부터** 다시 실행합니다.

- 결제, 차감, 메시지 발송은 `interrupt` **뒤에** 둡니다.
- 앞에 둬야 한다면 두 번 해도 결과가 같게(멱등) 만듭니다.
- 뒤에 둬도 실행 도중 서버가 죽으면 재시도 때 또 돌 수 있습니다. 돈이 걸린 일에는 멱등 키가 따로 필요합니다([Spring 05. inbox 와 리스](../spring/05-rabbitmq-inbox.md)).

## 4. 상한: 모델이 스스로 멈춘다고 믿지 않는다

모델이 같은 도구를 계속 부르면 비용과 시간이 끝없이 늘어납니다. 예제는 3번을 넘으면 도구를 막고 **받은 결과로 답하게** 합니다. 에러로 끝내지 않는 것이 핵심입니다. 실제 서비스에서는 호출 횟수와 함께 입력 토큰 합계, 사용자별 하루 사용량에도 상한을 둡니다.

## Java에서는 무엇을 쓰나

| 하는 일 | Python | Java |
|---|---|---|
| 도구 정의 | 함수 + 데코레이터 | `@Tool`을 붙인 메서드(Spring AI, LangChain4j) |
| 실행 루프 | LangChain `create_agent` | Spring AI `ChatClient`(`ToolCallingAdvisor`), LangChain4j AI Services |
| 도구 예외 처리 | 도구 설정으로 정함 | Spring AI `ToolExecutionExceptionProcessor`, LangChain4j `ToolExecutionErrorHandler` |
| 그래프, 멈춤, 체크포인트 | LangGraph | LangGraph4j. Postgres, MySQL, Redis 저장소 모듈이 있다 |

- Spring AI는 2.0부터 `ChatModel`이 도구를 알아서 실행하던 방식을 폐기 예정으로 바꿨습니다. `ChatClient`를 쓰면 루프가 자동으로 돕니다.
- Spring AI는 기본으로 `RuntimeException`의 메시지를 모델에 보냅니다. 내부 정보가 담긴 예외가 섞이지 않게 확인해야 합니다.
- LangGraph4j는 LangGraph에서 영감을 받은 별도 프로젝트라서 API가 똑같지 않습니다.

멈췄다 이어 갈 일이 없다면 Spring AI나 LangChain4j만으로 충분하고, 사람의 확인이 필요할 때 그래프 라이브러리를 더하면 됩니다.

## 확인한 것과 아닌 것

- JDK 21(Temurin 21.0.13.1)에서 예제를 컴파일하고 실행했습니다. 위 출력은 실행 결과 그대로입니다.
- Spring AI, LangChain4j, LangGraph4j는 공식 문서만 읽었고 코드로 돌려 보지는 않았습니다.
- 예제는 원리만 보여 줍니다. 한 번에 도구 여러 개 부르기, 스트리밍, 체크포인트의 동시 접근은 다루지 않습니다.

## 출처

- [LangGraph: Interrupts](https://docs.langchain.com/oss/python/langgraph/interrupts), [LangChain: Agents](https://docs.langchain.com/oss/python/langchain/agents)
- [Spring AI 2.0: Tool Calling](https://docs.spring.io/spring-ai/reference/2.0/api/tools.html)
- [LangChain4j: Tools](https://docs.langchain4j.dev/tutorials/tools)
- [LangGraph4j](https://github.com/langgraph4j/langgraph4j)
