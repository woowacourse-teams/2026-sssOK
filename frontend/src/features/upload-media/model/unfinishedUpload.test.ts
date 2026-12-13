import {
  addUnfinishedRegistered,
  beginUnfinishedUpload,
  clearUnfinishedUpload,
  endUnfinishedUpload,
  readUnfinishedUpload,
  setUnfinishedTotal,
} from "./unfinishedUpload";

const ROOM_ID = 7;
const begin = (runKey: string, total = 5): void =>
  beginUnfinishedUpload(ROOM_ID, { runKey, total, startedAt: 0, room: null });

afterEach(() => localStorage.clear());

describe("끝내지 못한 업로드 기록 (#947)", () => {
  it("이 페이지에서 아직 도는 판은 안내하지 않는다", () => {
    begin("run");

    expect(readUnfinishedUpload(ROOM_ID)).toBeNull();
  });

  it("화면을 벗어나 끝난 판은 못 올린 장수와 함께 남는다", () => {
    begin("run");
    setUnfinishedTotal(ROOM_ID, "run", 4);
    addUnfinishedRegistered(ROOM_ID, "run", 1);
    endUnfinishedUpload(ROOM_ID, "run", { reported: true });

    expect(readUnfinishedUpload(ROOM_ID)).toMatchObject({
      total: 4,
      registered: 1,
      reported: true,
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
    addUnfinishedRegistered(ROOM_ID, "old", 3);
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
      }),
    );

    expect(readUnfinishedUpload(ROOM_ID)).toMatchObject({ total: 30, registered: 10 });
  });
});
