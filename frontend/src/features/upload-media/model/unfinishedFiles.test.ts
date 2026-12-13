import {
  clearUnfinishedFiles,
  loadUnfinishedFiles,
  purgeUnfinishedFiles,
  removeUnfinishedFiles,
  resetUnfinishedFilesForTest,
  saveUnfinishedFiles,
} from "./unfinishedFiles";

const ROOM_ID = 7;
const fileOf = (name: string): File => new File(["x"], name, { type: "image/jpeg" });
const names = async (roomId = ROOM_ID): Promise<string[]> =>
  (await loadUnfinishedFiles(roomId)).map(({ file }) => file.name);

afterEach(() => resetUnfinishedFilesForTest());

describe("끝내지 못한 업로드의 원본 보관소 (#947)", () => {
  it("맡긴 순서대로 꺼낸다", async () => {
    await saveUnfinishedFiles(ROOM_ID, [
      { id: "b", file: fileOf("1.jpg") },
      { id: "a", file: fileOf("2.jpg") },
    ]);

    expect(await names()).toEqual(["1.jpg", "2.jpg"]);
  });

  it("등록된 파일을 지우면 남은 것만 꺼낸다", async () => {
    await saveUnfinishedFiles(ROOM_ID, [
      { id: "a", file: fileOf("1.jpg") },
      { id: "b", file: fileOf("2.jpg") },
    ]);
    await removeUnfinishedFiles(ROOM_ID, ["a"]);

    expect(await names()).toEqual(["2.jpg"]);
  });

  it("저장이 끝나기 전에 온 지우기도 저장 뒤에 돈다 — 올라간 사진이 되살아나지 않는다", async () => {
    const saving = saveUnfinishedFiles(ROOM_ID, [{ id: "a", file: fileOf("1.jpg") }]);
    const removing = removeUnfinishedFiles(ROOM_ID, ["a"]);
    await Promise.all([saving, removing]);

    expect(await names()).toEqual([]);
  });

  it("새 판을 맡기면 그 방의 이전 판 파일은 지운다", async () => {
    await saveUnfinishedFiles(ROOM_ID, [{ id: "a", file: fileOf("old.jpg") }]);
    await saveUnfinishedFiles(ROOM_ID, [{ id: "b", file: fileOf("new.jpg") }]);

    expect(await names()).toEqual(["new.jpg"]);
  });

  it("다른 방의 파일과 섞이지 않는다", async () => {
    await saveUnfinishedFiles(ROOM_ID, [{ id: "a", file: fileOf("1.jpg") }]);
    await saveUnfinishedFiles(ROOM_ID + 1, [{ id: "a", file: fileOf("2.jpg") }]);
    await clearUnfinishedFiles(ROOM_ID + 1);

    expect(await names()).toEqual(["1.jpg"]);
    expect(await names(ROOM_ID + 1)).toEqual([]);
  });

  it("더는 이어 올릴 수 없는 방의 파일만 지운다", async () => {
    await saveUnfinishedFiles(ROOM_ID, [{ id: "a", file: fileOf("keep.jpg") }]);
    await saveUnfinishedFiles(ROOM_ID + 1, [{ id: "a", file: fileOf("drop.jpg") }]);
    await purgeUnfinishedFiles((roomId) => roomId === ROOM_ID);

    expect(await names()).toEqual(["keep.jpg"]);
    expect(await names(ROOM_ID + 1)).toEqual([]);
  });
});
