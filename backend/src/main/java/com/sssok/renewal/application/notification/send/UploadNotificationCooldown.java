package com.sssok.renewal.application.notification.send;

import com.github.benmanes.caffeine.cache.Cache;
import com.github.benmanes.caffeine.cache.Caffeine;
import com.github.benmanes.caffeine.cache.Ticker;
import com.sssok.renewal.outgoing.config.UploadNotificationProperties;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;

// 사진을 나눠서 등록하면 등록 API 가 여러 번 불리므로, 같은 방·같은 업로더의 업로드 알림은 한 번만 보낸다.
// 등록할 때마다 시간을 다시 재서, 업로드가 이어지는 동안은 한 번만 가고 마지막 등록 후 정해진 시간이 지나야 다시 간다.
// UploadRequestCooldown 과 같이 서버 메모리에만 두므로 단일 인스턴스 전제다. 재기동하면 초기화된다.
@Component
public class UploadNotificationCooldown {
    private final Cache<String, Boolean> lastNotifications;

    @Autowired
    public UploadNotificationCooldown(UploadNotificationProperties properties) {
        this(properties, Ticker.systemTicker());
    }

    UploadNotificationCooldown(UploadNotificationProperties properties, Ticker ticker) {
        this.lastNotifications = Caffeine.newBuilder()
            .expireAfterWrite(properties.cooldown())
            .ticker(ticker)
            .build();
    }

    // put 으로 확인과 기록을 한 번에 해, 등록이 동시에 끝나도 하나만 통과한다.
    // 걸려도 기록을 새로 써서 만료 시간이 마지막 등록부터 다시 시작된다.
    public boolean tryAcquire(Long roomId, Long uploaderId) {
        return lastNotifications.asMap().put(roomId + ":" + uploaderId, Boolean.TRUE) == null;
    }
}
