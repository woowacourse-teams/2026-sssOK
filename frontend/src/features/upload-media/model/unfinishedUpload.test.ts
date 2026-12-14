import {
  addUnfinishedRegistered,
  beginUnfinishedUpload,
  clearUnfinishedUpload,
  endUnfinishedUpload,
  isResumable,
  keepsUnfinishedFiles,
  markUnfinishedFilesSaved,
  readUnfinishedUpload,
  setUnfinishedTotal,
} from "./unfinishedUpload";
import { RESUME_WINDOW_MS } from "../config";

const ROOM_ID = 7;
const begin = (runKey: string, total = 5): void =>
  beginUnfinishedUpload(ROOM_ID, { runKey, total, startedAt: 0, room: null, filesSaved: false });

afterEach(() => localStorage.clear());

describe("끝내지 못한 업로드 기록 (#947)", () => {
  it("이 페이지에서 아직 도는 판은 안내하지 않는다", () => {
    begin("run");

    expect(readUnfinishedUpload(ROOM_ID)).toBeNull();
  });

  it("화면을 벗어나 끝난 판은 못 올린 장수와 함께 남는다", () => {
    begin("run");
    setUnfinishedTotal(ROOM_ID, "run", 4);
    addUnfinishedRegistered(ROOM_ID, "run", ["jpeg"]);
    endUnfinishedUpload(ROOM_ID, "run", { reported: true });

    expect(readUnfinishedUpload(ROOM_ID)).toMatchObject({
      total: 4,
      registered: 1,
      reported: true,
    });
  });

  it("등록된 사진의 포맷을 묶음마다 더해 적는다", () => {
    begin("run");
    addUnfinishedRegistered(ROOM_ID, "run", ["jpeg", "heic"]);
    addUnfinishedRegistered(ROOM_ID, "run", ["jpeg"]);
    endUnfinishedUpload(ROOM_ID, "run", {});

    expect(readUnfinishedUpload(ROOM_ID)).toMatchObject({
      registered: 3,
      formatCounts: { jpeg: 2, heic: 1 },
    });
  });

  it("남은 장수가 없으면 남기지 않는다", () => {
    begin("run", 2);
    endUnfinishedUpload(ROOM_ID, "run", { registered: 2 });

    expect(readUnfinishedUpload(ROOM_ID)).toBeNull();
  });

  it("밀려난 판은 새 판의 기록을 건드리지 못한다", () => {
    begin("old");
    begin("new", 3);
    addUnfinishedRegistered(ROOM_ID, "old", ["jpeg", "jpeg", "jpeg"]);
    endUnfinishedUpload(ROOM_ID, "old", null);
    endUnfinishedUpload(ROOM_ID, "new", {});

    expect(readUnfinishedUpload(ROOM_ID)).toMatchObject({ runKey: "new", registered: 0 });
  });

  it("안내를 닫으면 지운다", () => {
    begin("run");
    endUnfinishedUpload(ROOM_ID, "run", {});
    clearUnfinishedUpload(ROOM_ID);

    expect(readUnfinishedUpload(ROOM_ID)).toBeNull();
  });

  it("다른 방의 기록과 섞이지 않는다", () => {
    begin("run");
    endUnfinishedUpload(ROOM_ID, "run", {});

    expect(readUnfinishedUpload(ROOM_ID + 1)).toBeNull();
  });

  it("탭이 닫혀 끝을 못 본 판은 다음 페이지에서 그대로 남아 있다", () => {
    // 이전 페이지가 남긴 기록. 이 페이지는 그 판을 들고 있지 않다.
    localStorage.setItem(
      `sssok:unfinished-upload:${ROOM_ID}`,
      JSON.stringify({
        runKey: "gone",
        total: 30,
        registered: 10,
        startedAt: 0,
        reported: false,
        room: null,
        filesSaved: true,
        lastActiveAt: 0,
      }),
    );

    expect(readUnfinishedUpload(ROOM_ID)).toMatchObject({ total: 30, registered: 10 });
  });

  it("기록을 지운 판만 참을 돌려준다 — 그때만 맡긴 원본을 지운다", () => {
    begin("old");
    begin("new");

    expect(endUnfinishedUpload(ROOM_ID, "old", null)).toBe(false);
    expect(endUnfinishedUpload(ROOM_ID, "new", null)).toBe(true);
  });
});

describe("이어 올리기 시간 (#947)", () => {
  const leftAt = (): ReturnType<typeof readUnfinishedUpload> => {
    endUnfinishedUpload(ROOM_ID, "run", {});
    return readUnfinishedUpload(ROOM_ID);
  };

  it("원본을 다 맡겼고 10분이 지나지 않았으면 이어 올릴 수 있다", () => {
    begin("run");
    markUnfinishedFilesSaved(ROOM_ID, "run");
    const entry = leftAt()!;

    expect(isResumable(entry, entry.lastActiveAt + RESUME_WINDOW_MS - 1)).toBe(true);
    expect(keepsUnfinishedFiles(ROOM_ID, entry.lastActiveAt + RESUME_WINDOW_MS - 1)).toBe(true);
  });

  it("10분이 지나면 사진을 다시 고르게 하고 맡긴 원본은 둘 이유가 없다", () => {
    begin("run");
    markUnfinishedFilesSaved(ROOM_ID, "run");
    const entry = leftAt()!;

    expect(isResumable(entry, entry.lastActiveAt + RESUME_WINDOW_MS)).toBe(false);
    expect(keepsUnfinishedFiles(ROOM_ID, entry.lastActiveAt + RESUME_WINDOW_MS)).toBe(false);
  });

  it("원본을 다 맡기지 못했으면 시간 안이어도 사진을 다시 고르게 한다", () => {
    begin("run");
    const entry = leftAt()!;

    expect(isResumable(entry, entry.lastActiveAt)).toBe(false);
  });

  it("이 페이지에서 아직 도는 판의 원본은 시간이 지나도 남긴다", () => {
    begin("run");

    expect(keepsUnfinishedFiles(ROOM_ID, Date.now() + RESUME_WINDOW_MS * 2)).toBe(true);
  });

  it("등록이 오갈 때마다 시간을 다시 센다", () => {
    jest.useFakeTimers({ now: 1_000 });
    begin("run");
    jest.setSystemTime(5_000);
    addUnfinishedRegistered(ROOM_ID, "run", ["jpeg"]);
    jest.useRealTimers();

    expect(leftAt()?.lastActiveAt).toBe(5_000);
  });
});
