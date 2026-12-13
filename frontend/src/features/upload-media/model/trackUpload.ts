import { type AnalyticsRoomContext, track, trackConfirmed } from "@/shared/lib";
import type { RejectedSelection, SelectionRejectionCode } from "./selectMediaFiles";
import type { UploadResult } from "./types";
import type { UnfinishedUpload } from "./unfinishedUpload";

const UPLOAD_FORMATS = ["jpeg", "png", "gif", "webp", "heic", "heif", "avif", "mp4", "webm", "mov"];

/** 서버의 포맷 판별과 같이 확장자를 우선한다. 파일명 자체는 이벤트로 보내지 않는다. */
export const formatOf = (fileName: string, mimeType: string): string => {
  const extension = fileName
    ?.match(/\.([^.]+)$/)?.[1]
    .trim()
    .toLowerCase();
  const format = extension === "jpg" ? "jpeg" : extension;
  if (format && UPLOAD_FORMATS.includes(format)) return format;

  const mimeFormat = mimeType?.split(";")[0].trim().toLowerCase();
  const byMime: Record<string, string> = {
    "image/jpeg": "jpeg",
    "image/png": "png",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/heic": "heic",
    "image/heif": "heif",
    "image/avif": "avif",
    "video/mp4": "mp4",
    "video/webm": "webm",
    "video/quicktime": "mov",
  };
  return byMime[mimeFormat] ?? "unknown";
};

/** 전송 전에 걸러진 파일도 실패에 포함한다. 전송 결과에는 이 파일들이 들어가지 않는다. */
export const trackUploadSelectionRejected = (rejected: RejectedSelection[]): void => {
  const counts = new Map<SelectionRejectionCode, number>();
  rejected.forEach(({ code }) => counts.set(code, (counts.get(code) ?? 0) + 1));

  counts.forEach((failedCount, reason) => {
    track("Photo Upload Failed", {
      reason,
      failed_count: failedCount,
      stage: "selection",
    });
  });
};

/**
 * 올리기 한 판의 결말을 이벤트로 남긴다.
 *
 * 한 장이라도 올라갔으면 활성 행동이다 — 실패한 장수는 `failed_count` 로 함께 남긴다.
 * 한 장도 못 올렸을 때만 실패로 센다. 발급 단계에서 거절된 파일도 못 올린 것이라 실패에 넣는다.
 */
export const trackUpload = (
  result: UploadResult,
  durationMs: number,
  room: AnalyticsRoomContext | null,
): void => {
  const uploadedCount = result.registered.length + result.alreadyRegistered;
  const failedCount = result.failed.length + result.rejected.length;

  if (uploadedCount > 0) {
    const formatCounts: Record<string, number> = { webp: 0, avif: 0 };
    result.registered.forEach(({ fileName, mimeType }) => {
      const format = formatOf(fileName, mimeType);
      formatCounts[format] = (formatCounts[format] ?? 0) + 1;
    });
    if (result.alreadyRegistered > 0) {
      formatCounts.unknown = (formatCounts.unknown ?? 0) + result.alreadyRegistered;
    }

    track(
      "Photo Uploaded",
      {
        photo_count: uploadedCount,
        failed_count: failedCount,
        duration_ms: Math.round(durationMs),
        uploaded_format_counts: formatCounts,
      },
      room,
    );
    return;
  }

  if (failedCount > 0) {
    track(
      "Photo Upload Failed",
      { reason: result.failed[0]?.code ?? "REJECTED", failed_count: failedCount },
      room,
    );
  }
};

/** 결말을 만들지도 못하고 판 전체가 무너진 경우 (방·권한 문제 등) */
export const trackUploadError = (fileCount: number, room: AnalyticsRoomContext | null): void => {
  track("Photo Upload Failed", { reason: "REQUEST_FAILED", failed_count: fileCount }, room);
};

/**
 * 끝나기 전에 페이지를 떠난 판의 결말 (#947).
 *
 * 판이 끝나야 남기는 `trackUpload` 는 탭을 닫거나 앱이 꺼지면 영영 불리지 않는다 — 그러면
 * 그 판은 시작만 있고 결말이 없다. 남은 기록에서 등록된 장수와 못 올린 장수를 읽어 같은
 * 이벤트로 남긴다. 한 장이라도 등록됐으면 성공, 아니면 실패로 세는 기준도 `trackUpload` 와 같다.
 * 포맷은 등록될 때마다 기록에 적어 둔 것을 쓴다. 적어 두지 못한 장수(포맷 칸이 없던 예전 기록)만
 * `unknown` 으로 센다.
 */
export const trackUploadInterrupted = (
  { total, registered, startedAt, room, formatCounts = {} }: UnfinishedUpload,
  interrupted: "page_left" | "found_later",
): boolean => {
  const failedCount = Math.max(total - registered, 0);
  // 다음 방문 때 남기는 판은 끝난 시각을 모른다. 떠난 시각이 아니라는 걸 길이로 오해하지 않게 비운다.
  const durationMs = interrupted === "page_left" ? Math.round(Date.now() - startedAt) : 0;

  if (registered > 0) {
    const counted = Object.values(formatCounts).reduce((sum, count) => sum + count, 0);
    const uploadedFormatCounts: Record<string, number> = { webp: 0, avif: 0, ...formatCounts };
    if (registered > counted) {
      uploadedFormatCounts.unknown = (uploadedFormatCounts.unknown ?? 0) + registered - counted;
    }

    return trackConfirmed(
      "Photo Uploaded",
      {
        photo_count: registered,
        failed_count: failedCount,
        duration_ms: durationMs,
        uploaded_format_counts: uploadedFormatCounts,
        interrupted,
      },
      room,
      { beacon: interrupted === "page_left" },
    );
  }

  return trackConfirmed(
    "Photo Upload Failed",
    { reason: "INTERRUPTED", failed_count: failedCount, interrupted },
    room,
    { beacon: interrupted === "page_left" },
  );
};
