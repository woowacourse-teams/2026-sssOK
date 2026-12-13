package com.sssok.renewal.application.notification.send;

import static org.assertj.core.api.Assertions.assertThat;

import com.sssok.renewal.outgoing.config.UploadNotificationProperties;
import java.time.Duration;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.Test;

class UploadNotificationCooldownTest {

    private static final Duration COOLDOWN = Duration.ofMinutes(10);

    private final AtomicLong nanos = new AtomicLong();
    private final UploadNotificationCooldown cooldown =
        new UploadNotificationCooldown(new UploadNotificationProperties(COOLDOWN), nanos::get);

    @Test
    void 같은_방_같은_업로더는_정해진_시간_안에_한_번만_통과한다() {
        assertThat(cooldown.tryAcquire(1L, 10L)).isTrue();

        assertThat(cooldown.tryAcquire(1L, 10L)).isFalse();
        elapse(COOLDOWN.minusSeconds(1));
        assertThat(cooldown.tryAcquire(1L, 10L)).isFalse();
    }

    @Test
    void 다른_업로더나_다른_방은_따로_센다() {
        assertThat(cooldown.tryAcquire(1L, 10L)).isTrue();

        assertThat(cooldown.tryAcquire(1L, 20L)).isTrue();
        assertThat(cooldown.tryAcquire(2L, 10L)).isTrue();
    }

    @Test
    void 정해진_시간이_지나면_다시_통과한다() {
        assertThat(cooldown.tryAcquire(1L, 10L)).isTrue();

        elapse(COOLDOWN);

        assertThat(cooldown.tryAcquire(1L, 10L)).isTrue();
        assertThat(cooldown.tryAcquire(1L, 10L)).isFalse();
    }

    @Test
    void 등록이_이어지는_동안은_처음_알림부터_정해진_시간이_지나도_다시_통과하지_않는다() {
        assertThat(cooldown.tryAcquire(1L, 10L)).isTrue();

        elapse(COOLDOWN.minusMinutes(1));
        assertThat(cooldown.tryAcquire(1L, 10L)).isFalse();
        elapse(COOLDOWN.minusMinutes(1));
        assertThat(cooldown.tryAcquire(1L, 10L)).isFalse();
    }

    @Test
    void 마지막_등록부터_정해진_시간이_지나면_다시_통과한다() {
        assertThat(cooldown.tryAcquire(1L, 10L)).isTrue();
        elapse(COOLDOWN.minusMinutes(1));
        assertThat(cooldown.tryAcquire(1L, 10L)).isFalse();

        elapse(COOLDOWN);

        assertThat(cooldown.tryAcquire(1L, 10L)).isTrue();
    }

    private void elapse(Duration duration) {
        nanos.addAndGet(duration.toNanos());
    }
}
