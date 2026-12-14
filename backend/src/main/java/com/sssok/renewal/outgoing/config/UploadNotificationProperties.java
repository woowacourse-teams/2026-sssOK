package com.sssok.renewal.outgoing.config;

import java.time.Duration;
import org.springframework.boot.context.properties.ConfigurationProperties;

@ConfigurationProperties(prefix = "notification.media-uploaded")
public record UploadNotificationProperties(Duration cooldown) {
}
