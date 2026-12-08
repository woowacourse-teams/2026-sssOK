package com.sssok.infrastructure.realtime;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sssok.application.port.out.EventPublisherPort;
import com.sssok.application.port.out.EventSubscriberPort;
import com.sssok.application.port.out.RoomMemberRepository;
import com.sssok.application.room.exception.RoomMembershipRequiredException;
import com.sssok.domain.room.RoomMember;
import com.sssok.renewal.outgoing.monitoring.SsePublishMetrics;
import com.sssok.renewal.outgoing.monitoring.SsePublishMetrics.SendKind;
import java.io.IOException;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.TreeSet;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import org.springframework.context.event.ContextClosedEvent;
import org.springframework.context.event.EventListener;
import org.springframework.scheduling.annotation.Scheduled;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

// EventPublisherPort의 인메모리 SSE 구현체.
// 구독 중인 SseEmitter를 이 JVM의 힙 메모리(Map)에만 들고 있으므로 단일 인스턴스 전제다
// (스케일 아웃 시 Redis Pub/Sub 등으로 교체 필요 — 스케줄 배치들과 같은 전제).
@Slf4j
@Component
public class InMemorySseEventPublisher implements EventPublisherPort, EventSubscriberPort {

    private final RoomEventJpaRepository roomEventJpaRepository;
    private final ObjectMapper objectMapper;
    private final RoomMemberRepository roomMemberRepository;
    private final SsePublishMetrics metrics;

    private final Map<Long, List<SseEmitter>> emittersByRoom = new ConcurrentHashMap<>();
    private final Map<SseEmitter, Long> membershipIdByEmitter = new ConcurrentHashMap<>();
    // 회원 전용 이벤트를 그 회원의 연결에만 보내기 위해 연결마다 회원 ID 를 기억한다.
    private final Map<SseEmitter, Long> memberIdByEmitter = new ConcurrentHashMap<>();
    // 방마다 아직 보내지 못한 이벤트의 순서 정보. 방 락(emitters) 안에서만 쓴다.
    private final Map<Long, RoomEventOrder> ordersByRoom = new ConcurrentHashMap<>();

    public InMemorySseEventPublisher(RoomEventJpaRepository roomEventJpaRepository, ObjectMapper objectMapper,
                                     RoomMemberRepository roomMemberRepository, SsePublishMetrics metrics) {
        this.roomEventJpaRepository = roomEventJpaRepository;
        this.objectMapper = objectMapper;
        this.roomMemberRepository = roomMemberRepository;
        this.metrics = metrics;
        metrics.registerConnections(() -> emittersByRoom.values().stream().mapToInt(List::size).sum());
    }

    // room_events 저장 + 브로드캐스트(publish)와, 구독 등록 + replay 조회(subscribe)가
    // 같은 방에 대해 겹치면 같은 이벤트가 두 번 전달되거나 순서가 뒤바뀔 수 있다.
    // 그래서 이 둘을 방 단위로(같은 emitters 리스트 객체에 synchronized) 직렬화해서,
    // "구독 시점 이후에 생긴 이벤트"는 항상 live broadcast로만, "구독 이전 이벤트"는 항상 replay로만 오게 한다.
    @Override
    public void publish(Long roomId, String eventType, Object payload, Long recipientMemberId) {
        boolean published = false;
        try {
            String json = serialize(payload);
            List<SseEmitter> emitters = getOrCreateEmitters(roomId);
            long requested = System.nanoTime();
            synchronized (emitters) {
                long entered = System.nanoTime();
                metrics.recordLockWait(eventType, entered - requested);
                try {
                    RoomEventJpaEntity saved = roomEventJpaRepository.save(
                        new RoomEventJpaEntity(roomId, eventType, json, Instant.now(), recipientMemberId));
                    metrics.recordSave(System.nanoTime() - entered);
                    RoomEventOrder order = orderOf(roomId);
                    order.ready.put(saved.getId(),
                        new ReadyEvent(saved.getId(), eventType, json, recipientMemberId, requested));
                    sendInOrder(emitters, roomId, order);
                } finally {
                    metrics.recordLockHold(eventType, System.nanoTime() - entered);
                }
            }
            published = true;
        } finally {
            metrics.recordPublish(eventType, published);
        }
    }

    // 기록은 호출한 트랜잭션의 커넥션으로 하고, 커밋 뒤에는 메모리에서 보내기만 한다(#924).
    // AFTER_COMMIT 리스너에서 REQUIRES_NEW 로 기록하면 원래 커넥션을 반납하기 전에 하나를 더 잡아,
    // 동시 요청이 풀 크기 가까이 몰리면 서로 두 번째 커넥션을 기다리다 타임아웃으로 이벤트가 빠졌다.
    // 기록 실패는 호출한 트랜잭션을 롤백시킨다. 커밋된 변경에는 언제나 room_events 기록이 함께 있다.
    //
    // ID 는 기록할 때 정해지지만 커밋 순서는 트랜잭션마다 다르다. 커밋된 순서대로 보내면 구독자가 큰 ID 를
    // 먼저 받고 끊긴 사이 작은 ID 가 나가, 재연결 replay(Last-Event-ID 이후)로도 받지 못한다. 그래서 기록과
    // 동시에 "끝나지 않은 ID" 로 걸어 두고, 그보다 큰 이벤트는 그 트랜잭션이 끝날 때까지 붙잡아 ID 순서로 보낸다.
    //
    // 한 요청이 여러 건을 내면 락을 한 번만 잡고 모두 기록한다. 건마다 락을 다시 기다리면 첫 건을 걸어 둔 채
    // 오래 머물러, 그동안 같은 방의 다른 이벤트가 모두 붙잡힌다.
    @Override
    public void publishAllOnCommit(Long roomId, String eventType, List<?> payloads) {
        if (!TransactionSynchronizationManager.isActualTransactionActive()
            || !TransactionSynchronizationManager.isSynchronizationActive()) {
            throw new IllegalStateException("publishOnCommit 은 트랜잭션 안에서만 부를 수 있다: " + eventType);
        }
        if (payloads.isEmpty()) {
            return;
        }
        List<String> jsons = payloads.stream().map(this::serialize).toList();
        List<SseEmitter> emitters = getOrCreateEmitters(roomId);
        List<Long> eventIds = new ArrayList<>(jsons.size());
        long requested = System.nanoTime();
        // 기록과 걸어 두기를 한 번에 해야 그 사이 다른 발행이 더 큰 ID 를 먼저 내보내지 않는다.
        // 이 트랜잭션이 이미 쥔 커넥션으로 INSERT 하므로 락 안에서 커넥션을 새로 기다리지 않는다.
        synchronized (emitters) {
            long entered = System.nanoTime();
            metrics.recordLockWait(eventType, entered - requested);
            try {
                Instant now = Instant.now();
                for (String json : jsons) {
                    eventIds.add(roomEventJpaRepository.save(
                        new RoomEventJpaEntity(roomId, eventType, json, now, null)).getId());
                }
                metrics.recordSave(System.nanoTime() - entered);
                orderOf(roomId).pending.addAll(eventIds);
            } finally {
                metrics.recordLockHold(eventType, System.nanoTime() - entered);
            }
        }
        TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
            @Override
            public void afterCompletion(int status) {
                long completed = System.nanoTime();
                List<ReadyEvent> events = new ArrayList<>(eventIds.size());
                for (int i = 0; i < eventIds.size(); i++) {
                    events.add(new ReadyEvent(eventIds.get(i), eventType, jsons.get(i), null, completed));
                }
                finish(roomId, eventType, events, status == STATUS_COMMITTED);
            }
        });
    }

    // 커밋은 이미 끝났으므로 여기서 던지면 안 된다. 실패는 지표와 로그로만 남기고, 구독자는 재연결 때 replay 로 받는다.
    // 롤백이면 걸어 둔 ID 만 풀어 붙잡혀 있던 다음 이벤트들을 내보낸다.
    private void finish(Long roomId, String eventType, List<ReadyEvent> events, boolean committed) {
        boolean published = false;
        try {
            List<SseEmitter> emitters = getOrCreateEmitters(roomId);
            long requested = System.nanoTime();
            synchronized (emitters) {
                long entered = System.nanoTime();
                metrics.recordLockWait(eventType, entered - requested);
                try {
                    RoomEventOrder order = orderOf(roomId);
                    for (ReadyEvent event : events) {
                        order.pending.remove(event.id());
                        if (committed) {
                            order.ready.put(event.id(), event);
                        }
                    }
                    sendInOrder(emitters, roomId, order);
                } finally {
                    metrics.recordLockHold(eventType, System.nanoTime() - entered);
                }
            }
            published = true;
        } catch (RuntimeException e) {
            log.warn("커밋된 SSE 이벤트를 보내지 못했습니다. roomId={}, eventIds={}, eventType={}",
                roomId, events.stream().map(ReadyEvent::id).toList(), eventType, e);
        } finally {
            if (committed) {
                for (int i = 0; i < events.size(); i++) {
                    metrics.recordPublish(eventType, published);
                }
            }
        }
    }

    // 끝나지 않은 가장 작은 ID 보다 앞선 이벤트만 ID 순서로 보낸다. 방 락 안에서만 부른다.
    private void sendInOrder(List<SseEmitter> emitters, Long roomId, RoomEventOrder order) {
        while (!order.ready.isEmpty()
            && (order.pending.isEmpty() || order.ready.firstKey() < order.pending.first())) {
            ReadyEvent event = order.ready.pollFirstEntry().getValue();
            broadcast(emitters, roomId, event.id(), event.eventType(), event.json(), event.recipientMemberId(),
                event.requested());
        }
    }

    private RoomEventOrder orderOf(Long roomId) {
        return ordersByRoom.computeIfAbsent(roomId, id -> new RoomEventOrder());
    }

    // 방 락 안에서만 읽고 쓴다.
    private static final class RoomEventOrder {
        // 기록했지만 트랜잭션이 아직 끝나지 않은 ID
        private final TreeSet<Long> pending = new TreeSet<>();
        // 보낼 수 있지만 더 작은 pending 을 기다리는 이벤트
        private final TreeMap<Long, ReadyEvent> ready = new TreeMap<>();
    }

    private record ReadyEvent(Long id, String eventType, String json, Long recipientMemberId, long requested) {
    }

    // 컨트롤러가 구독을 등록할 때 호출한다. lastEventId가 있으면 놓친 이벤트부터 먼저 재전송한다.
    @Override
    public SseEmitter subscribe(Long roomId, Long memberId, Long lastEventId) {
        SseEmitter emitter = new SseEmitter();
        List<SseEmitter> emitters = getOrCreateEmitters(roomId);
        synchronized (emitters) {
            // 나가기의 연결 종료와 같은 모니터 안에서 검증·등록해 뒤늦게 구독이 남지 않게 한다.
            RoomMember membership = roomMemberRepository.findByRoomIdAndMemberId(roomId, memberId)
                .orElseThrow(RoomMembershipRequiredException::new);
            membershipIdByEmitter.put(emitter, membership.getId());
            memberIdByEmitter.put(emitter, memberId);
            emitters.add(emitter);

            emitter.onCompletion(() -> removeEmitter(roomId, emitter));
            emitter.onTimeout(() -> removeEmitter(roomId, emitter));
            emitter.onError(e -> removeEmitter(roomId, emitter));

            if (lastEventId != null) {
                replayMissedEvents(roomId, lastEventId, memberId, emitter);
            }
        }
        return emitter;
    }

    @Override
    public void disconnectMembership(Long roomId, Long membershipId) {
        List<SseEmitter> emitters = getOrCreateEmitters(roomId);
        synchronized (emitters) {
            for (SseEmitter emitter : new ArrayList<>(emitters)) {
                if (membershipId.equals(membershipIdByEmitter.get(emitter))) {
                    completeEmitter(roomId, emitter);
                }
            }
        }
    }

    private List<SseEmitter> getOrCreateEmitters(Long roomId) {
        return emittersByRoom.computeIfAbsent(roomId, id -> new CopyOnWriteArrayList<>());
    }

    // 타임아웃 없는(-1) 스트림은 저절로 끝나지 않아 종료·테스트 정리 시 직접 닫는다.
    public void completeAll(Long roomId) {
        List<SseEmitter> emitters = emittersByRoom.getOrDefault(roomId, List.of());
        for (SseEmitter emitter : new ArrayList<>(emitters)) {
            completeEmitter(roomId, emitter);
        }
    }

    // 브라우저는 Last-Event-ID 로 재구독해 놓친 이벤트를 replay 로 받는다.
    @EventListener(ContextClosedEvent.class)
    public void completeAllOnShutdown() {
        emittersByRoom.keySet().forEach(this::completeAll);
    }

    @Scheduled(fixedRate = 15_000)
    public void sendHeartbeat() {
        long roundStarted = System.nanoTime();
        emittersByRoom.forEach((roomId, emitters) -> {
            for (SseEmitter emitter : emitters) {
                long started = System.nanoTime();
                try {
                    emitter.send(SseEmitter.event().comment("heartbeat"));
                    metrics.recordSend(SendKind.HEARTBEAT, true, System.nanoTime() - started);
                } catch (IOException | IllegalStateException e) {
                    metrics.recordSend(SendKind.HEARTBEAT, false, System.nanoTime() - started);
                    removeEmitter(roomId, emitter);
                }
            }
        });
        metrics.recordHeartbeatRound(System.nanoTime() - roundStarted);
    }

    private void replayMissedEvents(Long roomId, Long lastEventId, Long memberId, SseEmitter emitter) {
        List<RoomEventJpaEntity> missed = roomEventJpaRepository.findVisibleAfter(roomId, lastEventId, memberId);
        RoomEventOrder order = orderOf(roomId);
        for (RoomEventJpaEntity event : missed) {
            // 아직 보내지 않은 이벤트는 이 연결이 등록된 뒤 실시간으로 순서대로 받는다.
            if (!order.pending.isEmpty() && event.getId() >= order.pending.first()) {
                break;
            }
            sendTo(emitter, roomId, event.getId(), event.getEventType(), event.getPayload(), SendKind.REPLAY);
        }
    }

    private void broadcast(List<SseEmitter> emitters, Long roomId, Long eventId, String eventType, String json,
                           Long recipientMemberId, long requested) {
        for (SseEmitter emitter : emitters) {
            if (recipientMemberId == null || recipientMemberId.equals(memberIdByEmitter.get(emitter))) {
                if (sendTo(emitter, roomId, eventId, eventType, json, SendKind.EVENT)) {
                    metrics.recordDelivery(eventType, System.nanoTime() - requested);
                }
            }
        }
    }

    private boolean sendTo(SseEmitter emitter, Long roomId, Long eventId, String eventType, String json, SendKind kind) {
        long started = System.nanoTime();
        try {
            emitter.send(SseEmitter.event()
                .id(String.valueOf(eventId))
                .name(eventType)
                .data(json));
            metrics.recordSend(kind, true, System.nanoTime() - started);
            return true;
        } catch (IOException | IllegalStateException e) {
            metrics.recordSend(kind, false, System.nanoTime() - started);
            removeEmitter(roomId, emitter);
            return false;
        }
    }

    private void completeEmitter(Long roomId, SseEmitter emitter) {
        removeEmitter(roomId, emitter);
        emitter.complete();
    }

    private void removeEmitter(Long roomId, SseEmitter emitter) {
        membershipIdByEmitter.remove(emitter);
        memberIdByEmitter.remove(emitter);
        List<SseEmitter> emitters = emittersByRoom.get(roomId);
        if (emitters != null) {
            emitters.remove(emitter);
        }
    }

    // 직렬화에 실패하면 "{}" 같은 임시값으로 얼버무리지 않고 여기서 바로 중단시킨다.
    // publish()가 이 예외로 실패하면 room_events 저장·브로드캐스트 모두 일어나지 않는다.
    private String serialize(Object payload) {
        try {
            return objectMapper.writeValueAsString(payload);
        } catch (JsonProcessingException e) {
            throw new IllegalStateException("SSE payload 직렬화 실패: " + payload, e);
        }
    }
}
