import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.ObjectInputStream;
import java.io.ObjectOutputStream;
import java.io.Serializable;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Function;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

// LLM 에이전트의 실행 루프를 라이브러리 없이 흉내 낸다. 모델은 정해진 규칙으로 답하는 가짜라서 네트워크가 필요 없다.
// 1) 거절 사유를 읽고 고쳐 부르기  2) 앞 대화 다시 만들기  3) 멈췄다 이어 가기  4) 호출 상한
public class AgentLoopDemo {
    static final int MAX_CALLS = 3;
    static final int RECORD_CHARS = 60;

    sealed interface Message extends Serializable permits User, Ai, ToolResult {}
    record User(String text) implements Message {}
    record Ai(String text, Call call) implements Message {}
    record ToolResult(String tool, String content) implements Message {}
    record Call(String tool, String argument) implements Serializable {}

    record Tool(boolean needsApproval, Function<String, String> body) {}

    // 도구가 일부러 거절할 때. 메시지는 모델이 읽고 고쳐 부르라고 쓴 문장이다.
    static class ToolRejected extends RuntimeException {
        private static final long serialVersionUID = 1L;
        ToolRejected(String message) { super(message); }
    }

    sealed interface Outcome permits Done, Paused {}
    record Done(String answer, List<Message> messages) implements Outcome {}
    record Paused(Call call) implements Outcome {}

    interface Model { Ai next(List<Message> messages, boolean toolsAllowed); }

    // 권한은 도구 인자가 아니라 실행 문맥으로 넘긴다. 모델은 이 값을 보지도 바꾸지도 못한다.
    static final ThreadLocal<String> CURRENT_USER = new ThreadLocal<>();

    static final Map<String, byte[]> CHECKPOINTS = new HashMap<>();
    static int confirmRuns = 0;
    static int refunds = 0;

    static final Map<String, Tool> TOOLS = Map.of(
        "sum_orders", new Tool(false, date -> {
            if (!date.matches("\\d{4}-\\d{2}-\\d{2}")) throw new ToolRejected("날짜는 YYYY-MM-DD 로 넣어 주세요: " + date);
            return "user=" + CURRENT_USER.get() + " total=70000 largest=A-102 orders=[A-101:20000, A-102:50000]";
        }),
        "refund_order", new Tool(true, id -> {
            refunds++;
            return "refunded=" + id;
        }));

    // --- 실행 루프 ---

    static Outcome ask(String thread, Model model, List<Message> history, String question) {
        List<Message> messages = new ArrayList<>(history);
        messages.add(new User(question));
        return drive(thread, model, messages, null);
    }

    static Outcome resume(String thread, Model model, boolean approve) {
        return drive(thread, model, load(thread), approve);
    }

    static Outcome drive(String thread, Model model, List<Message> messages, Boolean decision) {
        int calls = 0;
        while (true) {
            // 마지막이 아직 실행하지 않은 도구 호출이면(멈췄다 돌아온 경우) 모델을 다시 부르지 않는다.
            if (!(messages.getLast() instanceof Ai ai && ai.call() != null)) {
                messages.add(model.next(List.copyOf(messages), calls < MAX_CALLS));
            }
            Ai last = (Ai) messages.getLast();
            if (last.call() == null) {
                CHECKPOINTS.remove(thread);
                return new Done(last.text(), messages);
            }
            Tool tool = TOOLS.get(last.call().tool());
            if (tool.needsApproval()) {
                confirmRuns++; // 멈추는 지점보다 앞에 있는 코드는 이어 갈 때 한 번 더 돈다.
                if (decision == null) {
                    save(thread, messages);
                    return new Paused(last.call());
                }
            }
            messages.add(new ToolResult(last.call().tool(), execute(tool, last.call(), decision)));
            decision = null; // 승인은 한 번만 쓴다.
            calls++;
        }
    }

    static String execute(Tool tool, Call call, Boolean decision) {
        if (tool.needsApproval() && !decision) return "ERROR 사용자가 거절했습니다";
        try {
            return tool.body().apply(call.argument());
        } catch (ToolRejected e) {
            return "ERROR " + e.getMessage();
        }
    }

    // --- 체크포인트: 실제로는 DB 에 둔다 ---

    static void save(String thread, List<Message> messages) {
        try (var bytes = new ByteArrayOutputStream(); var out = new ObjectOutputStream(bytes)) {
            out.writeObject(new ArrayList<>(messages));
            out.flush();
            CHECKPOINTS.put(thread, bytes.toByteArray());
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
    }

    static List<Message> load(String thread) {
        try (var in = new ObjectInputStream(new ByteArrayInputStream(CHECKPOINTS.get(thread)))) {
            List<Message> messages = new ArrayList<>();
            for (Object o : (List<?>) in.readObject()) messages.add((Message) o);
            return messages;
        } catch (IOException | ClassNotFoundException e) {
            throw new IllegalStateException(e);
        }
    }

    // --- 다음 질문의 맥락: 질문, 답, 조회 기록의 앞부분만 남긴다 ---

    static List<Message> historyOf(Done done) {
        StringBuilder record = new StringBuilder();
        String question = "";
        for (Message m : done.messages()) {
            if (m instanceof User u) question = u.text();
            if (m instanceof ToolResult r && !r.content().startsWith("ERROR")) {
                String c = r.content();
                record.append("\n[조회 기록] ").append(r.tool()).append(" -> ")
                    .append(c.length() > RECORD_CHARS ? c.substring(0, RECORD_CHARS) + "...(생략)" : c);
            }
        }
        return List.of(new User(question), new Ai(done.answer() + record, null));
    }

    // --- 가짜 모델 ---

    static final Pattern LARGEST = Pattern.compile("largest=(A-\\d+)");

    static Ai fakeModel(List<Message> messages, boolean toolsAllowed) {
        Message last = messages.getLast();
        if (last instanceof User u && u.text().contains("합계")) return new Ai("", new Call("sum_orders", "어제"));
        if (last instanceof User) {
            for (Message m : messages) {
                Matcher found = LARGEST.matcher(m instanceof Ai ai ? ai.text() : "");
                if (found.find()) return new Ai("", new Call("refund_order", found.group(1)));
            }
            return new Ai("어느 주문인지 알 수 없어요.", null);
        }
        String result = ((ToolResult) last).content();
        if (result.contains("YYYY-MM-DD")) return new Ai("", new Call("sum_orders", "2026-01-01"));
        if (result.startsWith("ERROR")) return new Ai("환불하지 않았어요.", null);
        if (result.startsWith("refunded=")) return new Ai("환불했어요: " + result.substring(9), null);
        return new Ai("합계는 70000원이에요.", null);
    }

    // 도구를 쓸 수 있는 한 끝없이 부르는 모델
    static Ai greedyModel(List<Message> messages, boolean toolsAllowed) {
        return toolsAllowed ? new Ai("", new Call("sum_orders", "2026-01-01")) : new Ai("받은 결과로 답할게요.", null);
    }

    public static void main(String[] args) {
        CURRENT_USER.set("user-7");

        System.out.println("== 1. 거절 사유를 읽고 고쳐 부르기");
        Done first = (Done) ask("t1", AgentLoopDemo::fakeModel, List.of(), "어제 주문 합계 알려줘");
        for (Message m : first.messages()) System.out.println("  " + m);

        System.out.println("== 2. 다음 질문: 앞 대화를 넣지 않으면 / 넣으면");
        String next = "그중 제일 큰 주문 환불해줘";
        System.out.println("  없음: " + ((Done) ask("t2", AgentLoopDemo::fakeModel, List.of(), next)).answer());
        Outcome paused = ask("t3", AgentLoopDemo::fakeModel, historyOf(first), next);
        System.out.println("  있음: " + paused);

        System.out.println("== 3. 멈췄다 이어 가기");
        System.out.printf("  멈춘 동안: 환불 %d번, 체크포인트 %d개%n", refunds, CHECKPOINTS.size());
        System.out.println("  승인: " + ((Done) resume("t3", AgentLoopDemo::fakeModel, true)).answer());
        System.out.printf("  끝난 뒤: 환불 %d번, 확인 코드 %d번, 체크포인트 %d개%n", refunds, confirmRuns, CHECKPOINTS.size());
        ask("t4", AgentLoopDemo::fakeModel, historyOf(first), next);
        System.out.println("  거절: " + ((Done) resume("t4", AgentLoopDemo::fakeModel, false)).answer() + " (환불 " + refunds + "번)");

        System.out.println("== 4. 호출 상한 " + MAX_CALLS + "번");
        Done capped = (Done) ask("t5", AgentLoopDemo::greedyModel, List.of(), "계속 조회해줘");
        long used = capped.messages().stream().filter(m -> m instanceof ToolResult).count();
        System.out.println("  도구 " + used + "번 뒤: " + capped.answer());
    }
}
