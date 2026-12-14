import type { MediaItem, MediaList } from "./types";
import {
  PROCESSING_FAST_WINDOW_MS,
  PROCESSING_REFRESH_INTERVAL_MS,
  PROCESSING_SLOW_REFRESH_INTERVAL_MS,
  PROCESSING_SLOW_WINDOW_MS,
  photosRefetchInterval,
  processingMediaIds,
  shouldRefetchOnFocus,
  trackNewestProcessingSince,
  untilThumbnailsExpire,
} from "./usePhotosQuery";

const NOW = Date.parse("2026-09-25T12:00:00Z");

const listOf = (...expiries: (string | null | undefined)[]): MediaList => ({
  items: expiries.map(
    (thumbnailUrlExpiresAt, index) => ({ mediaId: index + 1, thumbnailUrlExpiresAt }) as MediaItem,
  ),
});

describe("untilThumbnailsExpire", () => {
  it("가장 먼저 끊기는 썸네일보다 1분 앞서 다시 받는다", () => {
    const data = listOf("2026-09-25T12:30:00Z", "2026-09-25T12:10:00Z");

    expect(untilThumbnailsExpire(data, NOW)).toBe(9 * 60 * 1000);
  });

  it("만료가 코앞이어도 30초보다 자주 부르지 않는다", () => {
    expect(untilThumbnailsExpire(listOf("2026-09-25T12:00:10Z"), NOW)).toBe(30 * 1000);
  });

  it("만료 시각을 모르면 주기적으로 부르지 않는다", () => {
    expect(untilThumbnailsExpire(listOf(null, undefined), NOW)).toBe(false);
    expect(untilThumbnailsExpire(undefined, NOW)).toBe(false);
  });
});

describe("shouldRefetchOnFocus", () => {
  it("썸네일이 아직 넉넉하면 화면에 돌아와도 다시 받지 않는다", () => {
    expect(shouldRefetchOnFocus(listOf("2026-09-25T12:10:00Z"), NOW)).toBe(false);
  });

  it("가장 먼저 끊기는 썸네일이 1분 안에 끊기면 다시 받는다", () => {
    expect(shouldRefetchOnFocus(listOf("2026-09-25T12:30:00Z", "2026-09-25T12:00:30Z"), NOW)).toBe(
      true,
    );
  });

  it("이미 끊긴 뒤에 돌아와도 다시 받는다", () => {
    expect(shouldRefetchOnFocus(listOf("2026-09-25T11:50:00Z"), NOW)).toBe(true);
  });

  it("만료 시각을 모르면 다시 받지 않는다", () => {
    expect(shouldRefetchOnFocus(listOf(null), NOW)).toBe(false);
    expect(shouldRefetchOnFocus(undefined, NOW)).toBe(false);
  });
});

describe("photosRefetchInterval", () => {
  const processing = {
    mediaId: 99,
    status: "PROCESSING",
    thumbnailUrl: null,
    thumbnailUrlExpiresAt: null,
  } as unknown as MediaItem;

  it("처리 중인 사진이 있으면 3~5초 주기로 다시 받는다", () => {
    const list = listOf("2026-09-25T13:00:00Z");
    const interval = photosRefetchInterval({ items: [...list.items, processing] }, NOW);

    expect(interval).toBe(PROCESSING_REFRESH_INTERVAL_MS);
    expect(PROCESSING_REFRESH_INTERVAL_MS).toBeGreaterThanOrEqual(3000);
    expect(PROCESSING_REFRESH_INTERVAL_MS).toBeLessThanOrEqual(5000);
  });

  it("만료 시각을 모르는 처리 중 사진만 있어도 짧은 주기로 부른다", () => {
    expect(photosRefetchInterval({ items: [processing] }, NOW)).toBe(
      PROCESSING_REFRESH_INTERVAL_MS,
    );
  });

  it("처리 중인 사진이 없으면 썸네일 만료 기준 주기로 돌아간다", () => {
    const list = listOf("2026-09-25T13:00:00Z");

    expect(photosRefetchInterval(list, NOW)).toBe(untilThumbnailsExpire(list, NOW));
    expect(photosRefetchInterval(listOf(null), NOW)).toBe(false);
  });

  it("썸네일이 이미 나온 PROCESSING 항목은 짧은 주기 대상이 아니다", () => {
    const withThumbnail = { ...processing, thumbnailUrl: "/thumbnail.jpg" } as MediaItem;

    expect(photosRefetchInterval({ items: [withThumbnail] }, NOW)).toBe(false);
  });
});

describe("처리가 길어질 때 재조회 간격", () => {
  const list = listOf("2026-09-25T13:00:00Z");

  it("처음 30초는 4초, 2분까지는 15초로 부른다", () => {
    expect(photosRefetchInterval(list, NOW, NOW)).toBe(PROCESSING_REFRESH_INTERVAL_MS);
    expect(photosRefetchInterval(list, NOW, NOW - PROCESSING_FAST_WINDOW_MS)).toBe(
      PROCESSING_SLOW_REFRESH_INTERVAL_MS,
    );
  });

  it("2분 넘게 기다리면 썸네일 만료 기준으로 돌아간다", () => {
    expect(photosRefetchInterval(list, NOW, NOW - PROCESSING_SLOW_WINDOW_MS)).toBe(
      untilThumbnailsExpire(list, NOW),
    );
  });

  it("썸네일이 하나도 없는 방이면 2분 뒤에도 재조회를 아주 멈추지는 않는다", () => {
    expect(photosRefetchInterval({ items: [] }, NOW, NOW - PROCESSING_SLOW_WINDOW_MS)).toBe(
      30 * 1000,
    );
  });

  it("오래 막힌 사진이 있어도 새로 들어온 사진은 4초로 부른다", () => {
    const firstSeenAt = new Map<number, number>();
    trackNewestProcessingSince(firstSeenAt, [1], NOW - 5 * 60 * 1000);

    const since = trackNewestProcessingSince(firstSeenAt, [1, 2], NOW);

    expect(since).toBe(NOW);
    expect(photosRefetchInterval(list, NOW, since)).toBe(PROCESSING_REFRESH_INTERVAL_MS);
  });

  it("처리가 끝난 사진은 기억에서 지운다", () => {
    const firstSeenAt = new Map<number, number>([[1, NOW - 1000]]);

    expect(trackNewestProcessingSince(firstSeenAt, [], NOW)).toBeNull();
    expect(firstSeenAt.size).toBe(0);
  });
});

describe("processingMediaIds", () => {
  const processingOf = (mediaId: number): MediaItem =>
    ({ mediaId, status: "PROCESSING", thumbnailUrl: null }) as unknown as MediaItem;
  const readyOf = (mediaId: number): MediaItem =>
    ({ mediaId, status: "READY", thumbnailUrl: `/t/${mediaId}` }) as unknown as MediaItem;

  it("실시간 알림으로만 들어와 서버 목록에 없는 사진도 기다리는 사진에 넣는다", () => {
    expect(processingMediaIds({ items: [readyOf(1)] }, [7])).toEqual([7]);
  });

  it("재조회로 썸네일이 생긴 사진은 목록 밖에서 기다리던 사진이어도 뺀다", () => {
    expect(processingMediaIds({ items: [readyOf(7)] }, [7])).toEqual([]);
  });

  it("서버 목록의 처리 중 사진과 목록 밖 사진을 겹치지 않게 합친다", () => {
    expect(processingMediaIds({ items: [processingOf(3)] }, [3, 4])).toEqual([3, 4]);
  });
});
