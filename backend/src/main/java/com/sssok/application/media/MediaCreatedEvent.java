package com.sssok.application.media;

import java.util.List;

// 등록 요청 한 건에서 새로 등록된 사진들. 한 번에 기록해야 방 이벤트 순서 대기가 짧다(#924).
public record MediaCreatedEvent(Long roomId, List<MediaDetail> media) {
}
