import type { Media } from "@/entities/media";
import type { RegisterMediaResponse } from "../api/types";
import type { RegisterBatcher } from "./createRegisterBatcher";
import { createRegisterBatcher } from "./createRegisterBatcher";

const mediaOf = (mediaId: number): Media => ({
  mediaId,
  type: "IMAGE",
  fileName: `${mediaId}.jpg`,
  mimeType: "image/jpeg",
  size: 3,
  thumbnailUrl: null,
  displayUrl: null,
  width: null,
  height: null,
  duration: null,
  folderIds: [],
  uploaderId: 1,
  uploaderName: "나",
  status: "PROCESSING",
  uploadedAt: "2026-12-13T00:00:00Z",
});

/** 받은 mediaId 를 전부 등록했다고 답한다. */
const registerAll = (): jest.Mock<Promise<RegisterMediaResponse>, [number[]]> =>
  jest.fn(async (mediaIds: number[]) => ({ registered: mediaIds.map(mediaOf), failed: [] }));

const create = (
  register: (mediaIds: number[]) => Promise<RegisterMediaResponse>,
): RegisterBatcher => createRegisterBatcher({ register, batchSize: 3, intervalMs: 2_000 });

/** 대기 중인 프로미스 콜백을 비운다. 가짜 시계를 쓰면 저절로 돌지 않는다. */
const flushPromises = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe("createRegisterBatcher", () => {
  it("묶음 크기만큼 모이면 시간을 기다리지 않고 바로 등록한다", async () => {
    const register = registerAll();
    const batcher = create(register);

    batcher.add(1);
    batcher.add(2);
    expect(register).not.toHaveBeenCalled();

    batcher.add(3);
    await flushPromises();

    expect(register).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledWith([1, 2, 3]);
  });

  it("묶음이 덜 차도 첫 장이 들어오고 정한 시간이 지나면 등록한다", async () => {
    const register = registerAll();
    const batcher = create(register);

    batcher.add(1);
    jest.advanceTimersByTime(1_000);
    batcher.add(2);
    jest.advanceTimersByTime(999);
    await flushPromises();
    expect(register).not.toHaveBeenCalled();

    // 두 번째 장이 아니라 첫 장을 기준으로 잰다. 먼저 올라간 사진이 계속 밀리지 않는다.
    jest.advanceTimersByTime(1);
    await flushPromises();

    expect(register).toHaveBeenCalledWith([1, 2]);
  });

  it("등록 요청은 한 번에 하나씩, 묶인 순서대로 보낸다", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const register = jest.fn(async (mediaIds: number[]) => {
      if (mediaIds.includes(1)) await held;
      return { registered: mediaIds.map(mediaOf), failed: [] };
    });
    const batcher = create(register);

    [1, 2, 3, 4, 5, 6, 7].forEach((id) => batcher.add(id));
    await flushPromises();
    // 한 번에 하나씩만 보낸다.
    expect(register).toHaveBeenCalledTimes(1);

    release();
    const summary = await batcher.finish();

    expect(register.mock.calls).toEqual([[[1, 2, 3]], [[4, 5, 6]], [[7]]]);
    expect(summary.registered.map(({ mediaId }) => mediaId)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it("끝낼 때 남은 것을 등록하고 여러 응답을 합쳐 돌려준다", async () => {
    const register = jest.fn(async (mediaIds: number[]) => ({
      registered: mediaIds.filter((id) => id !== 2).map(mediaOf),
      failed: mediaIds
        .filter((id) => id === 2)
        .map((mediaId) => ({
          mediaId,
          code: "UPLOAD_ALREADY_COMPLETED" as const,
          message: "이미 등록됐습니다",
        })),
    }));
    const batcher = create(register);

    [1, 2, 3, 4].forEach((id) => batcher.add(id));
    const summary = await batcher.finish();

    expect(register.mock.calls).toEqual([[[1, 2, 3]], [[4]]]);
    expect(summary.registered.map(({ mediaId }) => mediaId)).toEqual([1, 3, 4]);
    expect(summary.failed).toEqual([expect.objectContaining({ mediaId: 2 })]);
    expect(summary.unregisteredIds).toEqual([]);
  });

  it("끝낸 뒤에는 남은 시계가 등록을 다시 부르지 않는다", async () => {
    const register = registerAll();
    const batcher = create(register);

    batcher.add(1);
    await batcher.finish();
    jest.advanceTimersByTime(10_000);
    await flushPromises();

    expect(register).toHaveBeenCalledTimes(1);
  });

  it("아무것도 올라가지 않았으면 등록하지 않는다", async () => {
    const register = registerAll();

    const summary = await create(register).finish();

    expect(register).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ registered: [], failed: [], unregisteredIds: [] });
  });

  it("등록 요청이 깨지면 그 묶음을 다음 등록에 다시 싣는다", async () => {
    const register = jest
      .fn<Promise<RegisterMediaResponse>, [number[]]>()
      .mockRejectedValueOnce(new Error("network"))
      .mockImplementation(async (mediaIds) => ({ registered: mediaIds.map(mediaOf), failed: [] }));
    const batcher = create(register);

    [1, 2, 3].forEach((id) => batcher.add(id));
    await flushPromises();
    batcher.add(4);
    const summary = await batcher.finish();

    // 깨진 묶음이 뒤로 밀리지 않고 먼저 실린다.
    expect(register.mock.calls).toEqual([[[1, 2, 3]], [[1, 2, 3, 4]]]);
    expect(summary.registered.map(({ mediaId }) => mediaId)).toEqual([1, 2, 3, 4]);
    expect(summary.unregisteredIds).toEqual([]);
  });

  it("마지막 등록까지 깨지면 못 실은 것과 이유를 돌려준다", async () => {
    const error = new Error("network");
    const register = jest
      .fn<Promise<RegisterMediaResponse>, [number[]]>()
      .mockImplementationOnce(async (mediaIds) => ({
        registered: mediaIds.map(mediaOf),
        failed: [],
      }))
      .mockRejectedValue(error);
    const batcher = create(register);

    [1, 2, 3, 4].forEach((id) => batcher.add(id));
    const summary = await batcher.finish();

    expect(summary.registered.map(({ mediaId }) => mediaId)).toEqual([1, 2, 3]);
    expect(summary.unregisteredIds).toEqual([4]);
    expect(summary.error).toBe(error);
  });

  it("지금 바로 보내면 앞 요청을 기다리지 않고 모인 것을 보낸다", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const register = jest.fn(async (mediaIds: number[]) => {
      if (mediaIds.includes(1)) await held;
      return { registered: mediaIds.map(mediaOf), failed: [] };
    });
    const batcher = create(register);

    [1, 2, 3].forEach((id) => batcher.add(id));
    batcher.add(4);
    await flushPromises();
    // 첫 묶음이 아직 안 끝났지만, 페이지가 가려지면 기다리지 않는다.
    batcher.flushNow();
    await flushPromises();
    expect(register.mock.calls).toEqual([[[1, 2, 3]], [[4]]]);

    release();
    const summary = await batcher.finish();

    expect(register).toHaveBeenCalledTimes(2);
    expect(summary.registered.map(({ mediaId }) => mediaId).sort()).toEqual([1, 2, 3, 4]);
    expect(summary.unregisteredIds).toEqual([]);
  });

  it("다시 보내도 소용없는 오류를 받으면 더 보내지 않고 멈춘다", async () => {
    const fatal = new Error("room gone");
    const register = jest
      .fn<Promise<RegisterMediaResponse>, [number[]]>()
      .mockImplementationOnce(async (mediaIds) => ({
        registered: mediaIds.map(mediaOf),
        failed: [],
      }))
      .mockRejectedValue(fatal);
    const batcher = createRegisterBatcher({
      register,
      batchSize: 3,
      intervalMs: 2_000,
      isFatal: (error) => error === fatal,
    });

    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].forEach((id) => batcher.add(id));
    const summary = await batcher.finish();

    // 두 번째 묶음에서 막힌 뒤로는 요청이 더 나가지 않는다.
    expect(register).toHaveBeenCalledTimes(2);
    expect(summary.stopped).toBe(true);
    expect(summary.error).toBe(fatal);
    expect(summary.registered.map(({ mediaId }) => mediaId)).toEqual([1, 2, 3]);
    expect([...summary.unregisteredIds].sort((a, b) => a - b)).toEqual([4, 5, 6, 7, 8, 9, 10]);
  });
});
