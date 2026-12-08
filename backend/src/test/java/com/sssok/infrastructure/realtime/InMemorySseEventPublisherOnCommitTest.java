package com.sssok.infrastructure.realtime;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.mockingDetails;
import static org.mockito.Mockito.when;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sssok.application.port.out.RoomMemberRepository;
import com.sssok.domain.room.RoomMember;
import com.sssok.renewal.outgoing.monitoring.SsePublishMetrics;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.time.Instant;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicLong;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

// publishOnCommit(#924): 기록은 호출한 트랜잭션 안에서, 전송은 커밋 뒤에 메모리에서만 한다.
// 커밋 순서가 ID 순서와 달라도 방마다 ID 순서로 보내는지 본다.
// 트랜잭션 매니저 대신 동기화 콜백을 직접 불러 커밋·롤백 시점을 고정한다.
class InMemorySseEventPublisherOnCommitTest {
    private static final long ROOM_ID = 1L;
    private static final long MEMBER_ID = 2L;

    private final RoomEventJpaRepository roomEvents = mock(RoomEventJpaRepository.class);
    private final RoomMemberRepository roomMembers = mock(RoomMemberRepository.class);
    private final SimpleMeterRegistry registry = new SimpleMeterRegistry();
    private final InMemorySseEventPublisher publisher = new InMemorySseEventPublisher(
        roomEvents, new ObjectMapper(), roomMembers, new SsePublishMetrics(registry));
    private final AtomicLong ids = new AtomicLong(100);

    @BeforeEach
    void setUp() {
        when(roomEvents.save(any())).thenAnswer(invocation -> {
            RoomEventJpaEntity event = invocation.getArgument(0);
            ReflectionTestUtils.setField(event, "id", ids.incrementAndGet());
            return event;
        });
        when(roomMembers.findByRoomIdAndMemberId(ROOM_ID, MEMBER_ID))
            .thenReturn(Optional.of(RoomMember.reconstruct(10L, ROOM_ID, MEMBER_ID, Instant.now())));
        TransactionSynchronizationManager.initSynchronization();
        TransactionSynchronizationManager.setActualTransactionActive(true);
    }

    @AfterEach
    void tearDown() {
        TransactionSynchronizationManager.clearSynchronization();
        TransactionSynchronizationManager.setActualTransactionActive(false);
    }

    @Test
    void 커밋_전에는_기록만_하고_커밋된_뒤에_보낸다() {
        publisher.subscribe(ROOM_ID, MEMBER_ID, null);

        publisher.publishOnCommit(ROOM_ID, "media.created", Map.of("mediaId", 5));

        assertThat(sendCount("success")).isZero();
        commit();
        assertThat(sendCount("success")).isEqualTo(1);
        assertThat(publishCount("success")).isEqualTo(1);
        assertThat(publishCount("error")).isZero();
    }

    @Test
    void 롤백되면_보내지_않는다() {
        publisher.subscribe(ROOM_ID, MEMBER_ID, null);

        publisher.publishOnCommit(ROOM_ID, "media.created", Map.of("mediaId", 5));
        rollback();

        assertThat(sendCount("success")).isZero();
        assertThat(publishCount("success")).isZero();
    }

    @Test
    void 늦게_끝난_작은_ID_를_기다렸다가_ID_순서로_보낸다() {
        SseEmitter emitter = publisher.subscribe(ROOM_ID, MEMBER_ID, null);
        publisher.publishOnCommit(ROOM_ID, "media.created", Map.of("mediaId", 1));
        publisher.publishOnCommit(ROOM_ID, "media.created", Map.of("mediaId", 2));

        complete(1, TransactionSynchronization.STATUS_COMMITTED);
        assertThat(sentIds(emitter)).isEmpty();
        complete(0, TransactionSynchronization.STATUS_COMMITTED);

        assertThat(sentIds(emitter)).containsExactly(101L, 102L);
    }

    // 한 요청의 여러 건은 락 한 번에 기록해 연속된 ID 로 걸어 둔다. 사이에 다른 발행이 끼지 않는다.
    @Test
    void 여러_건을_한_번에_기록하면_한_번의_커밋으로_목록_순서대로_보낸다() {
        SseEmitter emitter = publisher.subscribe(ROOM_ID, MEMBER_ID, null);

        publisher.publishAllOnCommit(ROOM_ID, "media.created",
            List.of(Map.of("mediaId", 1), Map.of("mediaId", 2), Map.of("mediaId", 3)));

        assertThat(TransactionSynchronizationManager.getSynchronizations()).hasSize(1);
        assertThat(sentIds(emitter)).isEmpty();
        commit();
        assertThat(sentIds(emitter)).containsExactly(101L, 102L, 103L);
        assertThat(publishCount("success")).isEqualTo(3);
    }

    @Test
    void 앞선_트랜잭션이_롤백되면_기다리던_다음_이벤트를_보낸다() {
        SseEmitter emitter = publisher.subscribe(ROOM_ID, MEMBER_ID, null);
        publisher.publishOnCommit(ROOM_ID, "media.created", Map.of("mediaId", 1));
        publisher.publishOnCommit(ROOM_ID, "media.created", Map.of("mediaId", 2));

        complete(1, TransactionSynchronization.STATUS_COMMITTED);
        complete(0, TransactionSynchronization.STATUS_ROLLED_BACK);

        assertThat(sentIds(emitter)).containsExactly(102L);
    }

    @Test
    void 바로_보내는_발행도_끝나지_않은_앞선_ID_를_기다린다() {
        SseEmitter emitter = publisher.subscribe(ROOM_ID, MEMBER_ID, null);
        publisher.publishOnCommit(ROOM_ID, "media.created", Map.of("mediaId", 1));

        publisher.publish(ROOM_ID, "folder.created", Map.of("folderId", 9));
        assertThat(sentIds(emitter)).isEmpty();
        complete(0, TransactionSynchronization.STATUS_COMMITTED);

        assertThat(sentIds(emitter)).containsExactly(101L, 102L);
    }

    // 재연결 replay 가 끝나지 않은 ID 뒤의 기록까지 보내면, 그 뒤 끊겼을 때 Last-Event-ID 가 앞질러 작은 ID 를 놓친다.
    @Test
    void 재연결_replay_는_끝나지_않은_ID_앞까지만_보내고_나머지는_실시간으로_순서대로_보낸다() {
        RoomEventJpaEntity old = event(100L);
        publisher.publishOnCommit(ROOM_ID, "media.created", Map.of("mediaId", 1));
        publisher.publishOnCommit(ROOM_ID, "media.created", Map.of("mediaId", 2));
        complete(1, TransactionSynchronization.STATUS_COMMITTED);
        when(roomEvents.findVisibleAfter(eq(ROOM_ID), anyLong(), eq(MEMBER_ID)))
            .thenReturn(List.of(old, savedEvent(102L)));

        SseEmitter emitter = publisher.subscribe(ROOM_ID, MEMBER_ID, 0L);
        assertThat(sentIds(emitter)).containsExactly(100L);
        complete(0, TransactionSynchronization.STATUS_COMMITTED);

        assertThat(sentIds(emitter)).containsExactly(100L, 101L, 102L);
    }

    @Test
    void 커밋_뒤_전송이_실패하면_예외를_던지지_않고_실패로_센다() {
        @SuppressWarnings("unchecked")
        Map<Long, List<SseEmitter>> emittersByRoom =
            (Map<Long, List<SseEmitter>>) ReflectionTestUtils.getField(publisher, "emittersByRoom");
        emittersByRoom.put(ROOM_ID, failingList());

        publisher.publishOnCommit(ROOM_ID, "media.created", Map.of("mediaId", 5));
        commit();

        assertThat(publishCount("error")).isEqualTo(1);
        assertThat(publishCount("success")).isZero();
    }

    @Test
    void 트랜잭션_밖에서_부르면_기록하지_않고_예외를_던진다() {
        TransactionSynchronizationManager.setActualTransactionActive(false);

        assertThatThrownBy(() -> publisher.publishOnCommit(ROOM_ID, "media.created", Map.of("mediaId", 5)))
            .isInstanceOf(IllegalStateException.class);
    }

    private RoomEventJpaEntity savedEvent(Long id) {
        return mockingDetails(roomEvents).getInvocations().stream()
            .filter(invocation -> invocation.getMethod().getName().equals("save"))
            .map(invocation -> (RoomEventJpaEntity) invocation.getArgument(0))
            .filter(event -> event.getId().equals(id))
            .findFirst().orElseThrow();
    }

    private RoomEventJpaEntity event(Long id) {
        RoomEventJpaEntity event = new RoomEventJpaEntity(ROOM_ID, "room.updated", "{}", Instant.now(), null);
        ReflectionTestUtils.setField(event, "id", id);
        return event;
    }

    private void complete(int index, int status) {
        TransactionSynchronizationManager.getSynchronizations().get(index).afterCompletion(status);
    }

    // 연결 전 SseEmitter 는 send 를 내부에 쌓아 둔다. 쌓인 순서대로 이벤트 ID 를 읽는다.
    private static List<Long> sentIds(SseEmitter emitter) {
        Set<?> early = (Set<?>) ReflectionTestUtils.getField(emitter, "earlySendAttempts");
        String sent = early.stream()
            .map(data -> String.valueOf(ReflectionTestUtils.invokeGetterMethod(data, "data")))
            .collect(Collectors.joining());
        return Pattern.compile("(?m)^id:(\\d+)").matcher(sent).results()
            .map(match -> Long.valueOf(match.group(1))).toList();
    }

    // 순회하자마자 실패하는 목록. 메모리 전송 단계에서 예상 못 한 예외가 난 상황을 흉내 낸다.
    private static List<SseEmitter> failingList() {
        return new CopyOnWriteArrayList<>() {
            @Override
            public Iterator<SseEmitter> iterator() {
                throw new IllegalStateException("전송 실패");
            }
        };
    }

    private void commit() {
        TransactionSynchronizationManager.getSynchronizations()
            .forEach(sync -> sync.afterCompletion(TransactionSynchronization.STATUS_COMMITTED));
    }

    private void rollback() {
        TransactionSynchronizationManager.getSynchronizations()
            .forEach(sync -> sync.afterCompletion(TransactionSynchronization.STATUS_ROLLED_BACK));
    }

    private double sendCount(String outcome) {
        return sendCount(outcome, "event");
    }

    private double sendCount(String outcome, String kind) {
        var counter = registry.find("sssok.sse.send").tags("kind", kind, "outcome", outcome).counter();
        return counter == null ? 0 : counter.count();
    }

    private double publishCount(String outcome) {
        var counter = registry.find("sssok.sse.publish")
            .tags("event_type", "media.created", "outcome", outcome).counter();
        return counter == null ? 0 : counter.count();
    }
}
