import { track, trackConfirmed } from "@/shared/lib/analytics";
import type { Media, RejectedFile } from "../api/types";
import { trackUpload, trackUploadError, trackUploadInterrupted } from "./trackUpload";
import type { FailedUpload, UploadResult } from "./types";
import type { UnfinishedUpload } from "./unfinishedUpload";

jest.mock("@/shared/lib/analytics", () => ({
  track: jest.fn(),
  trackConfirmed: jest.fn(() => true),
}));

const media = (
  mediaId: number,
  fileName = `${mediaId}.jpg`,
  mimeType = "image/jpeg",
): {
  mediaId: number;
  type: "IMAGE" | "VIDEO";
  fileName: string;
  mimeType: string;
  size: number;
  thumbnailUrl: string | null;
  displayUrl: string | null;
  width: number | null;
  height: number | null;
  duration: number | null;
  folderIds: number[];
  uploaderId: number;
  uploaderName: string;
  status: "RESERVED" | "PROCESSING" | "READY" | "FAILED";
  uploadedAt: string;
  thumbnailUrlExpiresAt?: string | null | undefined;
  displayUrlExpiresAt?: string | null | undefined;
  likeCount?: number | undefined;
  likedByMe?: boolean | undefined;
} => ({ mediaId, fileName, mimeType }) as Media;
const failed = (mediaId: number): FailedUpload =>
  ({ mediaId, fileName: `IMG_${mediaId}.jpg`, code: "UPLOAD_FAILED", message: "" }) as FailedUpload;
const rejected = (
  fileName: string,
): {
  fileName: string;
  code: "FILE_TOO_LARGE" | "UNSUPPORTED_MEDIA_TYPE" | "INVALID_PARAM";
  message: string;
} => ({ fileName }) as RejectedFile;

const ROOM = { room_code: "7K93QX2S", role: "guest" } as const;

const resultOf = (overrides: Partial<UploadResult>): UploadResult => ({
  registered: [],
  failed: [],
  rejected: [],
  alreadyRegistered: 0,
  ...overrides,
});

describe("trackUpload", () => {
  it("한 장이라도 올라가면 올린 장수·실패 장수·걸린 시간을 남긴다", () => {
    trackUpload(
      resultOf({ registered: [media(1), media(2)], alreadyRegistered: 1, failed: [failed(4)] }),
      1234.6,
      ROOM,
    );

    expect(track).toHaveBeenCalledWith(
      "Photo Uploaded",
      {
        photo_count: 3,
        failed_count: 1,
        duration_ms: 1235,
        uploaded_format_counts: { jpeg: 2, webp: 0, avif: 0, unknown: 1 },
      },
      ROOM,
    );
  });

  it("성공 파일만 포맷별로 세고 확장자가 없으면 MIME 타입을 사용한다", () => {
    trackUpload(
      resultOf({
        registered: [
          media(1, "photo.WEBP", ""),
          media(2, "photo.webp", "image/webp"),
          media(3, "clipboard", "image/avif"),
          media(4, "photo", ""),
          media(5, "IMG_0001.HEIC", "image/jpeg"),
          media(6, "shared", "image/heif"),
        ],
        failed: [failed(7)],
      }),
      100,
      ROOM,
    );

    expect(track).toHaveBeenCalledWith(
      "Photo Uploaded",
      {
        photo_count: 6,
        failed_count: 1,
        duration_ms: 100,
        uploaded_format_counts: { webp: 2, avif: 1, heic: 1, heif: 1, unknown: 1 },
      },
      ROOM,
    );
  });

  it("한 장도 못 올렸으면 실패로 남기고 첫 실패 사유를 붙인다", () => {
    trackUpload(resultOf({ failed: [failed(1), failed(2)] }), 500, ROOM);

    expect(track).toHaveBeenCalledTimes(1);
    expect(track).toHaveBeenCalledWith(
      "Photo Upload Failed",
      { reason: "UPLOAD_FAILED", failed_count: 2 },
      ROOM,
    );
  });

  it("발급 단계에서 전부 거절됐어도 실패로 센다", () => {
    trackUpload(resultOf({ rejected: [rejected("big.mov")] }), 100, ROOM);

    expect(track).toHaveBeenCalledWith(
      "Photo Upload Failed",
      { reason: "REJECTED", failed_count: 1 },
      ROOM,
    );
  });

  it("올린 것도 실패한 것도 없으면 아무것도 남기지 않는다", () => {
    trackUpload(resultOf({}), 100, ROOM);

    expect(track).not.toHaveBeenCalled();
  });
});

describe("trackUploadError", () => {
  it("판 전체가 무너지면 고른 장수만큼 실패로 남긴다", () => {
    trackUploadError(5, ROOM);

    expect(track).toHaveBeenCalledWith(
      "Photo Upload Failed",
      { reason: "REQUEST_FAILED", failed_count: 5 },
      ROOM,
    );
  });
});

describe("trackUploadInterrupted (#947)", () => {
  const entry = (registered: number): UnfinishedUpload => ({
    runKey: "run",
    total: 30,
    registered,
    startedAt: Date.now() - 1000,
    reported: false,
    room: ROOM,
    filesSaved: false,
    lastActiveAt: Date.now() - 1000,
  });

  it("탭을 닫을 때 한 장이라도 등록됐으면 성공으로, 남은 장수는 실패 수로 비콘에 싣는다", () => {
    trackUploadInterrupted(entry(10), "page_left");

    expect(trackConfirmed).toHaveBeenCalledWith(
      "Photo Uploaded",
      expect.objectContaining({
        photo_count: 10,
        failed_count: 20,
        uploaded_format_counts: { webp: 0, avif: 0, unknown: 10 },
        interrupted: "page_left",
      }),
      ROOM,
      { beacon: true },
    );
  });

  it("등록될 때 적어 둔 포맷으로 세고, 적지 못한 장수만 unknown 으로 센다", () => {
    trackUploadInterrupted({ ...entry(10), formatCounts: { jpeg: 6, heic: 2 } }, "found_later");

    expect(trackConfirmed).toHaveBeenCalledWith(
      "Photo Uploaded",
      expect.objectContaining({
        uploaded_format_counts: { webp: 0, avif: 0, jpeg: 6, heic: 2, unknown: 2 },
      }),
      ROOM,
      { beacon: false },
    );
  });

  it("포맷을 모두 적어 뒀으면 unknown 을 붙이지 않는다", () => {
    trackUploadInterrupted({ ...entry(3), formatCounts: { jpeg: 3 } }, "page_left");

    expect(trackConfirmed).toHaveBeenCalledWith(
      "Photo Uploaded",
      expect.objectContaining({ uploaded_format_counts: { webp: 0, avif: 0, jpeg: 3 } }),
      ROOM,
      { beacon: true },
    );
  });

  it("다음 방문 때 찾은 판은 한 장도 없으면 실패로, 비콘 없이 남긴다", () => {
    trackUploadInterrupted(entry(0), "found_later");

    expect(trackConfirmed).toHaveBeenCalledWith(
      "Photo Upload Failed",
      { reason: "INTERRUPTED", failed_count: 30, interrupted: "found_later" },
      ROOM,
      { beacon: false },
    );
  });
});
