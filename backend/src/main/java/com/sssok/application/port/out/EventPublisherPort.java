package com.sssok.application.port.out;

import java.util.List;

// 실시간 이벤트 발행 출력
public interface EventPublisherPort {

    // roomId를 구독 중인 클라이언트들에게 eventType/payload를 즉시 전달하고,
    // 재연결 시 재전송(Last-Event-ID)을 위해 기록도 남긴다.
    default void publish(Long roomId, String eventType, Object payload) {
        publish(roomId, eventType, payload, null);
    }

    // recipientMemberId 가 있으면 그 회원에게만 전달한다. 재연결 때 다시 보내는 이벤트도 같은 조건으로 거른다.
    // null 이면 방 전체에 전달한다.
    void publish(Long roomId, String eventType, Object payload, Long recipientMemberId);

    // 진행 중인 트랜잭션 안에서 기록을 남기고, 그 트랜잭션이 커밋된 뒤에 구독자에게 전달한다.
    // 롤백되면 기록도 전달도 남지 않는다. 커밋 뒤에는 DB 를 쓰지 않으므로 호출한 쪽이 커넥션을
    // 하나 더 잡지 않는다. 트랜잭션 밖에서 부르면 예외를 던진다.
    default void publishOnCommit(Long roomId, String eventType, Object payload) {
        publishAllOnCommit(roomId, eventType, List.of(payload));
    }

    // 한 트랜잭션이 같은 종류의 이벤트를 여러 건 낼 때 한 번에 기록한다. 순서는 목록 순서를 따른다.
    void publishAllOnCommit(Long roomId, String eventType, List<?> payloads);
}
