package com.sssok.renewal.application.media.upload.complete;

import static com.sssok.support.UploadSizePolicyFixture.SIZE_POLICY;
import static org.assertj.core.api.Assertions.assertThat;

import com.sssok.application.room.CreateRoomService;
import com.sssok.domain.file.FileSize;
import com.sssok.domain.file.StoredFile;
import com.sssok.domain.room.Room;
import com.sssok.infrastructure.realtime.RoomEventJpaRepository;
import com.sssok.renewal.application.auth.AnonymousAuthService;
import com.sssok.renewal.outgoing.database.UploadFileRepository;
import com.sssok.support.H2IntegrationTest;
import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.MeterRegistry;
import java.time.Instant;
import java.util.List;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.test.context.TestPropertySource;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;

// 등록 트랜잭션이 롤백되면 SSE 도 나가면 안 된다.
// 커밋 전에 보내면 클라이언트는 서버에 없는 사진을 목록에 그린다.
// room_events 기록은 등록 트랜잭션 안에서 하므로(#924) 실제로 보냈는지는 발행 지표로 본다.
@H2IntegrationTest
@TestPropertySource(properties =
    "spring.datasource.url=jdbc:h2:mem:upload-events-contract;MODE=PostgreSQL;DB_CLOSE_DELAY=-1")
class MediaEventAfterCommitTest {

    @Autowired
    MediaRegistrationService mediaRegistrationService;

    @Autowired
    CreateRoomService createRoomService;

    @Autowired
    AnonymousAuthService anonymousAuthService;

    @Autowired
    UploadFileRepository fileRepository;

    @Autowired
    RoomEventJpaRepository roomEvents;

    @Autowired
    MeterRegistry meterRegistry;

    @Autowired
    PlatformTransactionManager transactionManager;

    private Long roomId;
    private StoredFile file;
    private double sentBefore;

    @BeforeEach
    void setUp() {
        Long hostId = anonymousAuthService.authenticate("가현").userId();
        Room room = createRoomService.create(hostId, "우테코 회식", null).room();
        roomId = room.getId();
        file = fileRepository.savePendingUploads(List.of(StoredFile.reserve(roomId, hostId, "a.jpg", "image/jpeg",
            new FileSize(1024L), Instant.now(), SIZE_POLICY))).getFirst();
        sentBefore = sentCreatedEvents();
    }

    // 이 메서드는 스프링 테스트 기본값에 따라 끝에 롤백된다. register 는 그 트랜잭션에 참여하므로
    // 커밋이 일어나지 않고, 따라서 기록은 트랜잭션 안에만 있고 전송은 일어나면 안 된다.
    @Test
    @Transactional
    void 커밋되지_않으면_이벤트가_나가지_않는다() {

        mediaRegistrationService.register(roomId, List.of(file), "가현");

        assertThat(createdEventsInRoom()).isEqualTo(1);
        assertThat(sentCreatedEvents() - sentBefore).isZero();
    }

    @Test
    void 저장에_성공하면_커밋된_뒤에_이벤트가_나간다() {

        mediaRegistrationService.register(roomId, List.of(file), "가현");

        assertThat(createdEventsInRoom()).isEqualTo(1);
        assertThat(sentCreatedEvents() - sentBefore).isEqualTo(1);
    }

    @Test
    void 이벤트를_등록한_뒤_롤백하면_기록도_전송도_남지_않는다() {
        new TransactionTemplate(transactionManager).executeWithoutResult(status -> {
            mediaRegistrationService.register(roomId, List.of(file), "가현");
            status.setRollbackOnly();
        });

        assertThat(createdEventsInRoom()).isZero();
        assertThat(sentCreatedEvents() - sentBefore).isZero();
    }

    private long createdEventsInRoom() {
        return roomEvents.findByRoomIdAndIdGreaterThanOrderById(roomId, 0L).stream()
            .filter(event -> event.getEventType().equals("media.created"))
            .count();
    }

    private double sentCreatedEvents() {
        Counter counter = meterRegistry.find("sssok.sse.publish")
            .tags("event_type", "media.created", "outcome", "success").counter();
        return counter == null ? 0 : counter.count();
    }
}
