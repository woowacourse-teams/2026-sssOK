import type { AnalyticsRoomContext } from "@/shared/lib";

import { RESUME_WINDOW_MS } from "../config";

/**
 * 끝내지 못한 업로드의 기록 (#947). 방마다 하나씩 기기에 남긴다.
 *
 * 업로드 상태는 메모리에만 있어서, 화면을 벗어나거나 탭을 닫으면 몇 장이 못 올라갔는지
 * 아무도 모른 채 사라진다. 그래서 한 판을 시작할 때 적어 두고, 등록될 때마다 갱신하고,
 * 끝까지 돌았거나 사용자가 스스로 취소했을 때만 지운다. 지워지지 않고 남은 기록이
 * 곧 "끝내지 못한 판" 이다 — 갤러리에 돌아오면 이것을 보고 다시 올리기를 권한다.
 */
export interface UnfinishedUpload {
  /** 어느 판의 기록인지. 밀려난 판이 새 판의 기록을 지우지 못하게 한다. */
  runKey: string;
  /** 올리려던 장수. 발급이 거절한 파일은 빠진다 — 다시 올려도 또 거절된다. */
  total: number;
  /** 등록까지 끝난 장수. 이것만 다른 기기에 보인다. */
  registered: number;
  startedAt: number;
  /** 분석 이벤트로 결말을 남겼는지. 한 판의 결말은 한 번만 남긴다. */
  reported: boolean;
  /** 시작할 때의 방. 결말을 늦게 남길 때 이 방으로 보낸다. */
  room: AnalyticsRoomContext | null;
  /**
   * 등록된 사진의 포맷별 장수. 끊긴 판의 `Photo Uploaded` 가 `trackUpload` 와 같은 기준으로
   * 포맷을 세려면 등록될 때 적어 둬야 한다 — 판이 끝나지 않으면 올라간 사진 목록이 남지 않는다.
   * 이 칸이 생기기 전의 기록에는 없다.
   */
  formatCounts?: Record<string, number>;
  /** 원본을 기기에 다 맡겼는지. 참이어야 사진을 다시 고르지 않고 이어 올린다. */
  filesSaved: boolean;
  /**
   * 판이 마지막으로 움직인 때. 시작·등록·페이지를 닫을 때 갱신한다. 이어 올리기 시간
   * (`RESUME_WINDOW_MS`)을 여기서부터 센다 — 화면을 벗어난 때와 거의 같다.
   */
  lastActiveAt: number;
}

const KEY_PREFIX = "sssok:unfinished-upload:";

const keyOf = (roomId: number): string => `${KEY_PREFIX}${roomId}`;

/**
 * 이 페이지에서 아직 돌고 있는 판. 기기 기록만으로는 "다른 화면에서 아직 도는 판" 과
 * "탭이 닫혀 끊긴 판" 을 가를 수 없다 — 이 페이지가 들고 있는 판만 살아 있는 것이다.
 */
const liveRuns = new Set<string>();
const listeners = new Set<() => void>();

const notify = (): void => listeners.forEach((listener) => listener());

const read = (roomId: number): UnfinishedUpload | null => {
  try {
    const raw = localStorage.getItem(keyOf(roomId));
    return raw === null ? null : (JSON.parse(raw) as UnfinishedUpload);
  } catch {
    return null;
  }
};

const write = (roomId: number, entry: UnfinishedUpload | null): void => {
  try {
    if (entry === null) localStorage.removeItem(keyOf(roomId));
    else localStorage.setItem(keyOf(roomId), JSON.stringify(entry));
  } catch {
    // 저장소를 못 쓰는 환경(사생활 보호 모드 등)이면 안내만 빠진다. 업로드는 그대로 돈다.
  }
  notify();
};

/** 같은 판의 기록일 때만 고친다. 새 판이 시작됐으면 밀려난 판은 손대지 않는다. */
const update = (
  roomId: number,
  runKey: string,
  next: (entry: UnfinishedUpload) => UnfinishedUpload | null,
): void => {
  const entry = read(roomId);
  if (entry === null || entry.runKey !== runKey) return;
  write(roomId, next(entry));
};

export const beginUnfinishedUpload = (
  roomId: number,
  entry: Omit<UnfinishedUpload, "registered" | "reported" | "lastActiveAt">,
): void => {
  liveRuns.add(entry.runKey);
  write(roomId, {
    ...entry,
    registered: 0,
    formatCounts: {},
    reported: false,
    lastActiveAt: Date.now(),
  });
};

export const markUnfinishedFilesSaved = (roomId: number, runKey: string): void =>
  update(roomId, runKey, (entry) => ({ ...entry, filesSaved: true }));

/** 판이 아직 움직이고 있다고 적는다. 페이지를 닫는 순간에도 부른다. */
export const touchUnfinishedUpload = (roomId: number, runKey: string): void =>
  update(roomId, runKey, (entry) => ({ ...entry, lastActiveAt: Date.now() }));

export const setUnfinishedTotal = (roomId: number, runKey: string, total: number): void =>
  update(roomId, runKey, (entry) => ({ ...entry, total }));

/** 등록 묶음 하나가 통과했다. 등록된 사진마다 포맷 하나씩 받는다. */
export const addUnfinishedRegistered = (roomId: number, runKey: string, formats: string[]): void =>
  update(roomId, runKey, (entry) => {
    const formatCounts = { ...entry.formatCounts };
    formats.forEach((format) => {
      formatCounts[format] = (formatCounts[format] ?? 0) + 1;
    });
    return {
      ...entry,
      registered: entry.registered + formats.length,
      formatCounts,
      lastActiveAt: Date.now(),
    };
  });

/**
 * 이 페이지에서 판이 끝났다. `keep` 이 `null` 이면 기록을 지우고, 있으면 고쳐서 남긴다.
 * 고친 뒤에도 남은 장수가 없으면 지운다 — 안내할 것이 없다.
 *
 * 이 판의 기록을 지웠으면 참이다. 그때는 맡겨 둔 파일도 지워야 한다.
 */
export const endUnfinishedUpload = (
  roomId: number,
  runKey: string,
  keep: Partial<Pick<UnfinishedUpload, "total" | "registered" | "reported">> | null,
): boolean => {
  liveRuns.delete(runKey);
  let removed = false;
  update(roomId, runKey, (entry) => {
    const next = keep === null ? null : { ...entry, ...keep };
    removed = next === null || next.registered >= next.total;
    return removed ? null : next;
  });
  return removed;
};

export const getUnfinishedUploadOf = (roomId: number, runKey: string): UnfinishedUpload | null => {
  const entry = read(roomId);
  return entry?.runKey === runKey ? entry : null;
};

export const markUnfinishedReported = (roomId: number, runKey: string): void =>
  update(roomId, runKey, (entry) => ({ ...entry, reported: true }));

/** 맡겨 둔 원본을 찾지 못했다. 이제부터 다시 올리기는 사진을 다시 고르게 한다. */
export const markUnfinishedFilesLost = (roomId: number): void => {
  const entry = read(roomId);
  if (entry === null) return;
  write(roomId, { ...entry, filesSaved: false });
};

/** 이어 올리기 시간이 지나 화면을 다시 그려야 할 때. 기록은 그대로지만 읽는 값이 바뀐다. */
export const refreshUnfinishedUpload = (): void => notify();

/** 사용자가 안내를 닫았거나 다시 올리기 시작했다. */
export const clearUnfinishedUpload = (roomId: number): void => {
  if (read(roomId) === null) return;
  write(roomId, null);
};

/**
 * 갤러리가 보여 줄 기록. 이 페이지에서 아직 도는 판이거나 남은 장수가 없으면 없는 것으로 본다.
 */
export const readUnfinishedUpload = (roomId: number): UnfinishedUpload | null => {
  const entry = read(roomId);
  if (entry === null || liveRuns.has(entry.runKey)) return null;
  if (entry.total - entry.registered <= 0) return null;
  return entry;
};

/** 사진을 다시 고르지 않고 이어 올릴 수 있는지. 원본을 다 맡겼고 시간이 남아 있어야 한다. */
export const isResumable = (entry: UnfinishedUpload, now: number = Date.now()): boolean =>
  entry.filesSaved === true && now - entry.lastActiveAt < RESUME_WINDOW_MS;

/** 이 방에 맡긴 파일을 아직 둘 이유가 있는지. 이 페이지에서 도는 판이거나 이어 올릴 수 있어야 한다. */
export const keepsUnfinishedFiles = (roomId: number, now: number = Date.now()): boolean => {
  const entry = read(roomId);
  if (entry === null) return false;
  return liveRuns.has(entry.runKey) || isResumable(entry, now);
};

export const subscribeUnfinishedUpload = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
