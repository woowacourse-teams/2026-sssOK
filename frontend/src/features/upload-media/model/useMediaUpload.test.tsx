import type { UploadProgressSnapshot } from "@/features/upload-media/model/uploadProgress";
import type { RenderHookResult } from "@testing-library/react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";

import { MOCK_ROOM_CODES, MOCK_ROOM_ID } from "@/mocks/handlers/room";
import { MOCK_R2_BASE_URL } from "@/mocks/handlers/upload";
import { server } from "@/mocks/server";
import { API_BASE_URL } from "@/shared/config";
import { setAnalyticsRoom, track, trackConfirmed } from "@/shared/lib/analytics";
import {
  loadUnfinishedFiles,
  resetUnfinishedFilesForTest,
  saveUnfinishedFiles,
} from "./unfinishedFiles";
import { readUnfinishedUpload } from "./unfinishedUpload";
import { useMediaUpload } from "./useMediaUpload";

jest.mock("@/shared/lib/analytics", () => ({
  ...jest.requireActual("@/shared/lib/analytics"),
  track: jest.fn(),
  trackConfirmed: jest.fn(() => true),
}));

const TOKEN = "mock-token-10234";

const fileOf = (fileName: string, byteLength: number, type = "image/jpeg"): File =>
  new File(["x".repeat(byteLength)], fileName, { type });

const enterRoom = (): Promise<Response> =>
  fetch(`${API_BASE_URL}/rooms/${MOCK_ROOM_ID}/members`, {
    body: JSON.stringify({ code: MOCK_ROOM_CODES.active }),
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}` },
  });

/**
 * PUT 을 붙잡아 둔다. 목은 즉시 응답해서 그냥 두면 시작하자마자 끝나 버려,
 * "올라가는 중" 의 화면을 볼 수가 없다.
 *
 * 가로챈 PUT 은 목이 업로드 바이트를 기록하지 못해 완료 등록이 실패로 떨어진다.
 * 그래서 이 헬퍼를 쓰는 검사는 등록 결과가 아니라 **진행 상태**만 본다.
 */
const holdPuts = (shouldHold: (key: string) => boolean = () => true): { open: () => void } => {
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });

  server.use(
    http.put(`${MOCK_R2_BASE_URL}/*`, async ({ request }) => {
      if (shouldHold(new URL(request.url).pathname)) {
        await opened;
      }

      return new HttpResponse(null, { status: 200 });
    }),
  );

  return { open: () => open() };
};

const renderUpload = (
  options: Partial<Parameters<typeof useMediaUpload>[0]> = {},
): RenderHookResult<
  {
    progress: UploadProgressSnapshot | null;
    start: ReturnType<typeof useMediaUpload>["start"];
    cancel: () => void;
  },
  unknown
> => renderHook(() => useMediaUpload({ roomId: MOCK_ROOM_ID, token: TOKEN, ...options }));

/** `start` 는 판이 끝나야 풀린다. 도는 중을 보려면 기다리지 않고 손잡이만 받아둬야 한다. */
const startUpload = (
  result: { current: ReturnType<typeof useMediaUpload> },
  files: File[],
): Promise<void> => {
  let running: Promise<void>;

  act(() => {
    running = result.current.start(files);
  });

  return running!;
};

describe("useMediaUpload", () => {
  it("업로드 전에는 진행 상태가 없다 — 바를 띄울 이유가 없다", () => {
    const { result } = renderUpload();

    expect(result.current.progress).toBeNull();
  });

  it("파일을 넘기면 발급을 기다리지 않고 곧바로 진행 상태가 생긴다", async () => {
    await enterRoom();
    const hold = holdPuts();
    const { result } = renderUpload();

    const running = startUpload(result, [fileOf("첫째.jpg", 3), fileOf("둘째.jpg", 7)]);

    // 발급 왕복 전이라 아직 잠정값이다. 그래도 바는 이미 떠 있어야 한다.
    expect(result.current.progress).toEqual({ completedCount: 0, totalCount: 2, percent: 0 });

    hold.open();
    await act(async () => {
      await running;
    });
  });

  it("발급이 거절한 파일은 전체 장수에서 빠진다", async () => {
    await enterRoom();
    const hold = holdPuts();
    const { result } = renderUpload();

    const running = startUpload(result, [
      fileOf("첫째.jpg", 3),
      fileOf("메모.txt", 5, "text/plain"),
    ]);

    await waitFor(() => expect(result.current.progress?.totalCount).toBe(1));

    hold.open();
    await act(async () => {
      await running;
    });
  });

  it("PUT 이 끝날 때마다 완료 장수가 오르고, 퍼센트는 바이트로 센다", async () => {
    await enterRoom();
    // 영상만 붙잡아 둔다. 사진은 그대로 끝난다.
    const hold = holdPuts((key) => key.endsWith(".mp4"));
    const { result } = renderUpload();

    const running = startUpload(result, [
      fileOf("사진.jpg", 3),
      fileOf("영상.mp4", 97, "video/mp4"),
    ]);

    // 2장 중 1장이 끝났지만 회선으로는 3%밖에 안 나갔다. 50% 가 아니다.
    await waitFor(() =>
      expect(result.current.progress).toEqual({ completedCount: 1, totalCount: 2, percent: 3 }),
    );

    hold.open();
    await act(async () => {
      await running;
    });
  });

  it("업로드가 끝나면 진행 상태가 사라진다 — 바가 저절로 사라진다", async () => {
    await enterRoom();
    const onSettled = jest.fn();
    const { result } = renderUpload({ onSettled });

    await act(async () => {
      await result.current.start([fileOf("첫째.jpg", 3)]);
    });

    expect(result.current.progress).toBeNull();
    expect(onSettled).toHaveBeenCalledWith(
      expect.objectContaining({ registered: [expect.objectContaining({ fileName: "첫째.jpg" })] }),
      { superseded: false },
    );
  });

  it("취소하면 등록 왕복을 기다리지 않고 곧바로 사라진다", async () => {
    await enterRoom();
    const hold = holdPuts();
    const { result } = renderUpload();

    const running = startUpload(result, [fileOf("첫째.jpg", 3), fileOf("둘째.jpg", 3)]);

    await waitFor(() => expect(result.current.progress).not.toBeNull());

    act(() => {
      result.current.cancel();
    });

    expect(result.current.progress).toBeNull();

    hold.open();
    await act(async () => {
      await running;
    });
  });

  it("취소한 판도 결과는 그대로 알린다 — 이미 올라간 파일이 등록돼야 한다", async () => {
    await enterRoom();
    const hold = holdPuts();
    const onSettled = jest.fn();
    const { result } = renderUpload({ onSettled });

    const running = startUpload(result, [fileOf("첫째.jpg", 3)]);

    await waitFor(() => expect(result.current.progress).not.toBeNull());

    act(() => {
      result.current.cancel();
    });

    hold.open();
    await act(async () => {
      await running;
    });

    // 무엇이 등록되고 무엇이 실패했는지는 uploadFiles 가 가른다. 여기서는 결과가 온다는 것만 본다.
    expect(onSettled).toHaveBeenCalledTimes(1);
    // 다만 이미 밀려난 판이라고 알려줘야 한다 — 부르는 쪽이 지금 떠 있는 모달을 지우면 안 된다.
    expect(onSettled).toHaveBeenCalledWith(expect.anything(), { superseded: true });
  });

  it("취소한 판이 뒤늦게 끝나도 사라진 바를 되살리지 않는다", async () => {
    await enterRoom();
    const hold = holdPuts();
    const { result } = renderUpload();

    const running = startUpload(result, [fileOf("첫째.jpg", 3)]);

    await waitFor(() => expect(result.current.progress).not.toBeNull());

    act(() => {
      result.current.cancel();
    });

    hold.open();
    await act(async () => {
      await running;
    });

    expect(result.current.progress).toBeNull();
  });

  it("도는 중에 또 시작해도 판이 겹치지 않는다", async () => {
    await enterRoom();
    const hold = holdPuts();
    let issueCount = 0;

    server.events.on("request:start", ({ request }) => {
      if (new URL(request.url).pathname.endsWith("/media/upload-urls")) {
        issueCount += 1;
      }
    });

    const { result } = renderUpload();
    const running = startUpload(result, [fileOf("첫째.jpg", 3)]);

    await waitFor(() => expect(result.current.progress).not.toBeNull());

    const ignored = startUpload(result, [fileOf("둘째.jpg", 3), fileOf("셋째.jpg", 3)]);

    await act(async () => {
      await ignored;
    });

    // 두 번째 호출은 아무 일도 하지 않는다. 첫 판의 장수가 그대로여야 한다.
    expect(result.current.progress?.totalCount).toBe(1);

    hold.open();
    await act(async () => {
      await running;
    });

    expect(issueCount).toBe(1);
  });

  it("빈 목록으로 시작하면 바를 띄우지 않는다", async () => {
    await enterRoom();
    const { result } = renderUpload();

    await act(async () => {
      await result.current.start([]);
    });

    expect(result.current.progress).toBeNull();
  });

  it("방·권한 문제로 배치 전체가 막히면 바를 치우고 알린다", async () => {
    const onError = jest.fn();
    const { result } = renderUpload({ onError });

    // 입장하지 않은 방이라 발급부터 403 이다.
    await act(async () => {
      await result.current.start([fileOf("첫째.jpg", 3)]);
    });

    expect(result.current.progress).toBeNull();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: "NOT_ROOM_MEMBER" }));
  });

  /**
   * `onSettled` 는 갤러리 갱신과 실패 모달을 부른다. 그쪽이 던진 것을 `onError` 가 받으면
   * **멀쩡히 다 올라간 판이 업로드 실패로 둔갑한다** — 사용자는 올라간 사진을 두고
   * "못 올렸다" 를 읽는다.
   */
  it("onSettled 가 던져도 업로드 실패로 바꿔 부르지 않는다", async () => {
    await enterRoom();

    const onError = jest.fn();
    const { result } = renderUpload({
      onError,
      onSettled: () => {
        throw new Error("갤러리 갱신이 깨졌다");
      },
    });

    let thrown: unknown = null;

    await act(async () => {
      await result.current.start([fileOf("첫째.jpg", 3)]).catch((error: unknown) => {
        thrown = error;
      });
    });

    // 던진 것은 그대로 밖으로 나간다. 삼키면 화면 쪽 사고가 조용히 묻힌다.
    expect(thrown).toEqual(new Error("갤러리 갱신이 깨졌다"));

    expect(onError).not.toHaveBeenCalled();
    // 던진 쪽과 상관없이 바는 치워져 있어야 한다. 남으면 끝나지 않은 판으로 보인다.
    expect(result.current.progress).toBeNull();
  });

  it("올리는 도중 갤러리를 떠나도 올리기를 시작한 방으로 결과를 남긴다", async () => {
    await enterRoom();
    const room = { room_code: "7K93QX2S", role: "guest" } as const;
    setAnalyticsRoom(room);
    const hold = holdPuts();
    const { result } = renderUpload();

    const running = startUpload(result, [fileOf("a.jpg", 10)]);
    await waitFor(() => expect(result.current.progress).not.toBeNull());
    // 올라가는 동안 갤러리를 떠나 방 정보가 지워졌다
    setAnalyticsRoom(null);
    hold.open();
    await act(() => running);

    expect(track).toHaveBeenCalledWith(expect.any(String), expect.anything(), room);
  });
});

afterEach(() => server.events.removeAllListeners());

it.each([false, true])(
  "취소한 업로드의 늦은 오류를 알리지 않는다 (새 업로드: %s)",
  async (restart) => {
    await enterRoom();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let requested = false;
    server.use(
      http.post(API_BASE_URL + "/rooms/:roomId/media/upload-urls", async () => {
        if (requested) return undefined;
        requested = true;
        await held;
        return HttpResponse.json(
          { code: "NOT_ROOM_MEMBER", message: "권한 없음" },
          { status: 403 },
        );
      }),
    );
    const onError = jest.fn();
    const onSettled = jest.fn();
    const { result } = renderUpload({ onError, onSettled });
    const running = startUpload(result, [fileOf("이전.jpg", 3)]);
    await waitFor(() => expect(requested).toBe(true));
    act(() => result.current.cancel());
    if (restart) {
      await act(async () => {
        await result.current.start([fileOf("새.jpg", 3)]);
      });
      expect(onSettled).toHaveBeenCalledWith(expect.anything(), { superseded: false });
    }
    release();
    await act(async () => {
      await running;
    });
    expect(onError).not.toHaveBeenCalled();
  },
);

it("여러 번 나눠 등록돼도 Photo Uploaded 는 업로드 한 번에 한 번만 남긴다 (#946)", async () => {
  await enterRoom();
  const registerRequests = { count: 0 };
  server.events.on("request:start", ({ request }) => {
    if (request.method === "POST" && new URL(request.url).pathname.endsWith("/media")) {
      registerRequests.count += 1;
    }
  });
  const onSettled = jest.fn();
  const { result } = renderUpload({ onSettled });
  jest.mocked(track).mockClear();

  await act(async () => {
    await result.current.start(
      Array.from({ length: 12 }, (_, index) => fileOf(`사진${index}.jpg`, 3)),
    );
  });

  expect(registerRequests.count).toBeGreaterThan(1);
  const uploaded = jest.mocked(track).mock.calls.filter(([name]) => name === "Photo Uploaded");
  expect(uploaded).toHaveLength(1);
  expect(uploaded[0][1]).toMatchObject({ photo_count: 12 });
  expect(onSettled).toHaveBeenCalledTimes(1);
});

describe("등록되지 못한 미리보기 거두기 (#946)", () => {
  const registerPath = `${API_BASE_URL}/rooms/:roomId/media`;
  const photos = (count: number): File[] =>
    Array.from({ length: count }, (_, index) => fileOf(`사진${index}.jpg`, 3));

  it("앞 묶음만 등록되고 남은 것이 실패하면 그 미리보기만 거둔다", async () => {
    await enterRoom();
    let calls = 0;
    server.use(
      http.post(registerPath, () => {
        calls += 1;
        // 첫 등록은 기본 목으로 넘기고, 그다음부터는 연결이 끊긴 것처럼 실패한다.
        return calls === 1 ? undefined : HttpResponse.error();
      }),
    );
    const onPreviewReady = jest.fn();
    const onPreviewDiscarded = jest.fn();
    const onSettled = jest.fn();
    const { result } = renderUpload({ onPreviewReady, onPreviewDiscarded, onSettled });

    await act(async () => {
      await result.current.start(photos(7));
    });

    const settled = onSettled.mock.calls[0][0];
    const failedIds = settled.failed.map(({ mediaId }: { mediaId: number }) => mediaId);
    expect(settled.registered).toHaveLength(5);
    expect(failedIds).toHaveLength(2);
    expect(onPreviewReady).toHaveBeenCalledTimes(7);
    expect(onPreviewDiscarded).toHaveBeenCalledTimes(1);
    expect([...onPreviewDiscarded.mock.calls[0][0]].sort()).toEqual([...failedIds].sort());
  });

  it("등록이 한 번도 통하지 않으면 띄운 미리보기를 모두 거둔다", async () => {
    await enterRoom();
    server.use(http.post(registerPath, () => HttpResponse.error()));
    const onPreviewReady = jest.fn();
    const onPreviewDiscarded = jest.fn();
    const onError = jest.fn();
    const { result } = renderUpload({ onPreviewReady, onPreviewDiscarded, onError });

    await act(async () => {
      await result.current.start(photos(3));
    });

    const previewedIds = onPreviewReady.mock.calls.map(([media]) => media.mediaId);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(previewedIds).toHaveLength(3);
    expect(onPreviewDiscarded).toHaveBeenCalledWith(previewedIds);
  });

  it("전부 등록되면 거둘 것이 없다", async () => {
    await enterRoom();
    const onPreviewDiscarded = jest.fn();
    const { result } = renderUpload({ onPreviewReady: jest.fn(), onPreviewDiscarded });

    await act(async () => {
      await result.current.start(photos(7));
    });

    expect(onPreviewDiscarded).not.toHaveBeenCalled();
  });
});

describe("끝내지 못한 업로드 기록 (#947)", () => {
  /**
   * `.png` 만 붙잡고 나머지는 목이 정상으로 받는다. 받은 것만 등록이 통과한다.
   * 붙잡은 요청은 목 안에서 끊기지 않으므로, 판을 끝내려면 마지막에 풀어 줘야 한다.
   */
  const holdPngs = (): { release: () => void } => {
    let release = (): void => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.put(`${MOCK_R2_BASE_URL}/*`, async ({ request }) => {
        if (!new URL(request.url).pathname.endsWith(".png")) return undefined;
        await released;
        return new HttpResponse(null, { status: 500 });
      }),
    );
    return { release: () => release() };
  };

  afterEach(() => {
    localStorage.clear();
    resetUnfinishedFilesForTest();
  });

  /** 보관소에 남은 원본의 이름 */
  const storedNames = async (): Promise<string[]> =>
    (await loadUnfinishedFiles(MOCK_ROOM_ID)).map(({ file }) => file.name);

  it("올리는 도중 화면을 벗어나면 못 올린 장수를 남긴다", async () => {
    await enterRoom();
    const hold = holdPngs();
    const { result, unmount } = renderUpload();

    const running = startUpload(result, [
      fileOf("a.jpg", 3),
      fileOf("b.jpg", 3),
      fileOf("c.png", 3),
    ]);
    await waitFor(() => expect(result.current.progress?.completedCount).toBe(2));
    // 도는 판은 이 페이지가 들고 있어 아직 안내하지 않는다
    expect(readUnfinishedUpload(MOCK_ROOM_ID)).toBeNull();

    unmount();
    hold.release();
    await act(() => running);

    expect(readUnfinishedUpload(MOCK_ROOM_ID)).toMatchObject({
      total: 3,
      registered: 2,
      reported: true,
      filesSaved: true,
      formatCounts: { jpeg: 2 },
    });
    // 방에 올라간 원본은 지우고, 못 올린 것만 이어 올리려고 남긴다
    expect(await storedNames()).toEqual(["c.png"]);
  });

  it("사용자가 취소한 판은 남기지 않는다", async () => {
    await enterRoom();
    const hold = holdPngs();
    const { result, unmount } = renderUpload();

    const running = startUpload(result, [fileOf("a.jpg", 3), fileOf("c.png", 3)]);
    await waitFor(() => expect(result.current.progress?.completedCount).toBe(1));
    act(() => result.current.cancel());
    // 등록이 끝나기 전에 화면을 벗어나도 다시 올리라고 권하지 않는다
    unmount();
    hold.release();
    await act(() => running);

    expect(readUnfinishedUpload(MOCK_ROOM_ID)).toBeNull();
    expect(await storedNames()).toEqual([]);
  });

  it("화면에 남아 끝까지 돈 판은 남기지 않는다 — 실패는 실패 모달이 알린다", async () => {
    await enterRoom();
    const { result } = renderUpload();

    await act(() => result.current.start([fileOf("a.jpg", 3)]));

    expect(readUnfinishedUpload(MOCK_ROOM_ID)).toBeNull();
    expect(localStorage.getItem(`sssok:unfinished-upload:${MOCK_ROOM_ID}`)).toBeNull();
    // 사진 원본이 기기에 남지 않는다
    expect(await storedNames()).toEqual([]);
  });

  it("맡겨 둔 원본으로 이어 올리면 다시 맡기지 않고, 올라가는 대로 지운다", async () => {
    await enterRoom();
    const stored = [
      { id: "kept-a", file: fileOf("a.jpg", 3) },
      { id: "kept-b", file: fileOf("b.jpg", 3) },
    ];
    await saveUnfinishedFiles(MOCK_ROOM_ID, stored);
    const { result } = renderUpload();
    jest.mocked(track).mockClear();

    await act(() =>
      result.current.start(
        stored.map(({ file }) => file),
        { storedIds: stored.map(({ id }) => id) },
      ),
    );

    expect(track).toHaveBeenCalledWith(
      "Photo Upload Started",
      expect.objectContaining({ photo_count: 2, resumed: true }),
      null,
    );
    expect(await storedNames()).toEqual([]);
    expect(readUnfinishedUpload(MOCK_ROOM_ID)).toBeNull();
  });

  it("탭이 닫히면 그때까지의 결말을 비콘으로 남기고, 판이 끝나도 다시 남기지 않는다", async () => {
    await enterRoom();
    const hold = holdPngs();
    const { result, unmount } = renderUpload();
    jest.mocked(track).mockClear();
    jest.mocked(trackConfirmed).mockClear();

    const running = startUpload(result, [fileOf("a.jpg", 3), fileOf("c.png", 3)]);
    await waitFor(() => expect(result.current.progress?.completedCount).toBe(1));

    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });

    expect(trackConfirmed).toHaveBeenCalledTimes(1);
    expect(trackConfirmed).toHaveBeenCalledWith(
      "Photo Upload Failed",
      { reason: "INTERRUPTED", failed_count: 2, interrupted: "page_left" },
      null,
      { beacon: true },
    );

    unmount();
    hold.release();
    await act(() => running);

    const settled = jest
      .mocked(track)
      .mock.calls.filter(([name]) => name === "Photo Uploaded" || name === "Photo Upload Failed");
    expect(settled).toHaveLength(0);
  });
});
