import type { UseQueryResult } from "@tanstack/react-query";
import { useQuery } from "@tanstack/react-query";
import { useRef } from "react";

import { getPhotos } from "../api/getPhotos";
import type { MediaList } from "./types";

interface UsePhotosQueryParams {
  roomId: number;
  token: string;
  userId: number;
  /**
   * 서버 목록 밖에서 썸네일을 기다리는 사진 id. 실시간 알림(media.created)으로만 들어와
   * 아직 목록에 없는 다른 사람 사진이 여기 해당한다. 이것도 짧은 주기 재조회 대상이다.
   */
  pendingProcessingIds?: readonly number[];
}

/** 서명 URL 이 실제로 끊기기 전에 여유를 두고 새로 받는다. */
const THUMBNAIL_REFRESH_MARGIN_MS = 60 * 1000;
/** 만료가 코앞이어도 이보다 자주 부르지는 않는다. */
const MIN_REFRESH_INTERVAL_MS = 30 * 1000;
/**
 * 썸네일을 만드는 중인 사진이 있으면 이 주기로 다시 받는다.
 * 실시간 알림(media.ready)을 놓쳐도 썸네일이 생기면 곧 로딩 칸이 이미지로 바뀐다.
 */
export const PROCESSING_REFRESH_INTERVAL_MS = 4 * 1000;
/**
 * 처리가 길어지면 이 주기로 늦춘다. 서버는 썸네일 작업이 실패하면 몇 분에 걸쳐 다시 시도하는데,
 * 그동안 방 안 모두가 4초마다 전체 목록을 부르면 목록 API 부담이 커진다.
 */
export const PROCESSING_SLOW_REFRESH_INTERVAL_MS = 15 * 1000;
/** 가장 최근에 들어온 처리 중 사진을 이만큼 기다리는 동안은 4초로 부른다. */
export const PROCESSING_FAST_WINDOW_MS = 30 * 1000;
/** 이만큼 넘게 기다리면 짧은 주기를 멈추고 썸네일 만료 기준으로 돌아간다. */
export const PROCESSING_SLOW_WINDOW_MS = 2 * 60 * 1000;

/**
 * 목록을 다시 불러와야 하는 쪽(업로드 직후 등)도 같은 키를 써야 한다.
 * 키를 손으로 다시 적으면 한쪽만 바뀌었을 때 갱신이 조용히 안 먹는다.
 */
export const photosQueryKey = (roomId: number, userId: number): (string | number)[] => [
  "photos",
  roomId,
  userId,
];

/**
 * 썸네일 서명 URL 중 가장 먼저 끊기는 것에 맞춰 다음 조회 시점을 잡는다.
 * 목록을 한 번에 받으니 페이지를 넘기며 새 URL 을 받던 기회가 없다.
 * 그대로 두면 오래 켜 둔 갤러리의 썸네일이 한꺼번에 깨진다.
 */
const untilThumbnailRefresh = (data: MediaList | undefined, now: number): number | null => {
  const expiries = (data?.items ?? [])
    .map((item) => (item.thumbnailUrlExpiresAt ? Date.parse(item.thumbnailUrlExpiresAt) : NaN))
    .filter((time) => Number.isFinite(time));

  if (expiries.length === 0) return null;

  return Math.min(...expiries) - now - THUMBNAIL_REFRESH_MARGIN_MS;
};

export const untilThumbnailsExpire = (
  data: MediaList | undefined,
  now = Date.now(),
): number | false => {
  const remaining = untilThumbnailRefresh(data, now);
  if (remaining === null) return false;

  return Math.max(remaining, MIN_REFRESH_INTERVAL_MS);
};

/**
 * 썸네일을 기다리는 사진 id. 서버 목록의 처리 중 사진에, 목록 밖에서 기다리는 사진을 더한다.
 * 목록 밖 사진이라도 재조회로 목록에 썸네일이 생겼으면 뺀다.
 */
export const processingMediaIds = (
  data: MediaList | undefined,
  pendingIds: readonly number[] = [],
): number[] => {
  const items = data?.items ?? [];
  const readyIds = new Set(
    items.filter((item) => item.thumbnailUrl?.trim()).map((item) => item.mediaId),
  );
  const ids = new Set(
    items
      .filter((item) => item.status === "PROCESSING" && !readyIds.has(item.mediaId))
      .map((item) => item.mediaId),
  );
  for (const id of pendingIds) {
    if (!readyIds.has(id)) ids.add(id);
  }

  return [...ids];
};

/**
 * 사진마다 처음 처리 중으로 본 시각을 기억하고, 가장 최근에 들어온 사진의 시각을 돌려준다.
 * 오래 막힌 사진 하나 때문에 새로 올라온 사진까지 느리게 부르지 않도록 사진별로 센다.
 */
export const trackNewestProcessingSince = (
  firstSeenAt: Map<number, number>,
  ids: readonly number[],
  now: number,
): number | null => {
  const current = new Set(ids);
  for (const id of firstSeenAt.keys()) {
    if (!current.has(id)) firstSeenAt.delete(id);
  }
  for (const id of ids) {
    if (!firstSeenAt.has(id)) firstSeenAt.set(id, now);
  }
  if (ids.length === 0) return null;

  return Math.max(...ids.map((id) => firstSeenAt.get(id) ?? now));
};

/**
 * 처리 중인 사진이 있으면 처음 30초는 4초, 2분까지는 15초로 부른다.
 * 처리 중 사진이 없거나 2분 넘게 기다리면 썸네일 만료 기준으로 돌아간다.
 */
export const photosRefetchInterval = (
  data: MediaList | undefined,
  now = Date.now(),
  newestProcessingSince: number | null = processingMediaIds(data).length > 0 ? now : null,
): number | false => {
  if (newestProcessingSince === null) return untilThumbnailsExpire(data, now);

  const waited = now - newestProcessingSince;
  if (waited < PROCESSING_FAST_WINDOW_MS) return PROCESSING_REFRESH_INTERVAL_MS;
  if (waited < PROCESSING_SLOW_WINDOW_MS) return PROCESSING_SLOW_REFRESH_INTERVAL_MS;

  // 썸네일이 하나도 없는 방이면 만료 기준이 없다. 그래도 아주 멈추지는 않는다.
  return untilThumbnailsExpire(data, now) || MIN_REFRESH_INTERVAL_MS;
};

export const shouldRefetchOnFocus = (data: MediaList | undefined, now = Date.now()): boolean => {
  const remaining = untilThumbnailRefresh(data, now);

  return remaining !== null && remaining <= 0;
};

export const usePhotosQuery = ({
  roomId,
  token,
  userId,
  pendingProcessingIds,
}: UsePhotosQueryParams): UseQueryResult<NoInfer<MediaList>, Error> => {
  const processingFirstSeenAt = useRef(new Map<number, number>());

  // userId로 사용자별 캐시를 나누므로 인증 정보인 token은 queryKey에 노출하지 않는다.
  // eslint-disable-next-line @tanstack/query/exhaustive-deps -- 인증 토큰은 캐시 식별자가 아니며 세션 변경 시 별도로 캐시를 정리한다
  return useQuery({
    queryKey: photosQueryKey(roomId, userId),
    queryFn: () => getPhotos({ roomId, token }),
    refetchInterval: (query) => {
      const now = Date.now();
      const ids = processingMediaIds(query.state.data, pendingProcessingIds);
      const since = trackNewestProcessingSince(processingFirstSeenAt.current, ids, now);

      return photosRefetchInterval(query.state.data, now, since);
    },
    refetchOnWindowFocus: (query) => shouldRefetchOnFocus(query.state.data),
  });
};
