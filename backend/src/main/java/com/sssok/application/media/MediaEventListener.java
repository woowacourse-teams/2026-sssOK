package com.sssok.application.media;

import static com.sssok.renewal.outgoing.monitoring.UploadRegistrationMetrics.Stage.CREATED_PUBLISH;

import com.sssok.application.port.out.EventPublisherPort;
import com.sssok.renewal.outgoing.monitoring.SsePublishMetrics;
import com.sssok.renewal.outgoing.monitoring.UploadRegistrationMetrics;
import java.util.concurrent.atomic.AtomicBoolean;
import lombok.extern.slf4j.Slf4j;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.event.TransactionPhase;
import org.springframework.transaction.event.TransactionalEventListener;
import org.springframework.transaction.support.TransactionTemplate;

// 등록·삭제 트랜잭션이 실제로 커밋된 뒤에만 SSE 로 내보낸다.
// 커밋 전에 보내면 이후 롤백돼도 클라이언트는 이미 사진이 올라간 것으로 알고 목록에 그린다.
@Slf4j
@Component
public class MediaEventListener {

    private static final String MEDIA_READY = "media.ready";

    private final UploadRegistrationMetrics metrics;
    private final SsePublishMetrics sseMetrics;
    private final EventPublisherPort eventPublisher;
    private final ReadyMediaReader readyMediaReader;
    private final TransactionTemplate requiresNew;

    public MediaEventListener(UploadRegistrationMetrics metrics, SsePublishMetrics sseMetrics,
                              EventPublisherPort eventPublisher, ReadyMediaReader readyMediaReader,
                              PlatformTransactionManager transactionManager) {
        this.metrics = metrics;
        this.sseMetrics = sseMetrics;
        this.eventPublisher = eventPublisher;
        this.readyMediaReader = readyMediaReader;
        this.requiresNew = new TransactionTemplate(transactionManager);
        this.requiresNew.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
    }

    // 등록 트랜잭션 안에서 기록하고 커밋 뒤에 보낸다(#924). 기록에 실패하면 등록도 롤백된다.
    // 한 요청의 사진은 사진마다 한 건씩, 목록 순서대로 나간다.
    @EventListener
    public void handle(MediaCreatedEvent event) {
        metrics.measure(CREATED_PUBLISH, () ->
            eventPublisher.publishAllOnCommit(event.roomId(), "media.created", event.media()));
    }

    // 썸네일이 붙어 목록에 실제로 그릴 수 있게 된 시점. 프론트는 media.created 로 자리를 잡아두고
    // 이 이벤트로 같은 mediaId 의 항목을 통째로 갈아끼운다. payload 를 커밋 뒤에 다시 읽어 만드는
    // 이유는 MediaReadyEvent 참고. 그 사이 지워졌다면 행이 없어 아무것도 내보내지 않는다.
    // 다시 읽으려면 커밋 뒤에 새 트랜잭션이 필요하다. 썸네일 워커 수만큼만 동시에 생기므로 등록처럼
    // 요청 수에 비례해 커넥션을 잡지는 않는다. 새 트랜잭션을 못 열어도 조용히 빠지지 않게 직접 센다.
    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)
    public void handle(MediaReadyEvent event) {
        AtomicBoolean publishing = new AtomicBoolean();
        try {
            requiresNew.executeWithoutResult(status -> readyMediaReader.read(event.mediaId())
                .ifPresent(media -> {
                    publishing.set(true);
                    eventPublisher.publish(event.roomId(), MEDIA_READY, media);
                }));
        } catch (RuntimeException e) {
            // publish 안에서 난 실패는 발행기가 이미 셌다.
            if (!publishing.get()) {
                sseMetrics.recordPublish(MEDIA_READY, false);
            }
            log.warn("media.ready 를 보내지 못했습니다. roomId={}, mediaId={}", event.roomId(), event.mediaId(), e);
        }
    }

    // 등록과 같은 이유로 삭제 트랜잭션 안에서 기록하고 커밋 뒤에 보낸다(#924).
    @EventListener
    public void handle(MediaDeletedEvent event) {
        eventPublisher.publishOnCommit(event.roomId(), "media.deleted", event);
    }
}
