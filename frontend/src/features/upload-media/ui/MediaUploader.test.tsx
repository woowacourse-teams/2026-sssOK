import type { RenderResult } from "@testing-library/react";
import { screen, waitFor } from "@testing-library/react";
import { render } from "../../../../test/renderWithToast";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { createContext, type ReactNode, useContext, useRef, useState } from "react";
import { createMemoryRouter, Link, RouterProvider } from "react-router-dom";

import { MOCK_ROOM_CODES, MOCK_ROOM_ID } from "@/mocks/handlers/room";
import { MOCK_R2_BASE_URL } from "@/mocks/handlers/upload";
import { server } from "@/mocks/server";
import { API_BASE_URL } from "@/shared/config";
import { MAX_IMAGE_BYTES } from "../lib/mediaFileRules";
import {
  loadUnfinishedFiles,
  resetUnfinishedFilesForTest,
  saveUnfinishedFiles,
} from "../model/unfinishedFiles";
import { MediaUploader, type MediaUploaderHandle } from "./MediaUploader";
import { UPLOAD_BUTTON_LABEL } from "./UploadButton";

// 백오프를 실제로 기다리면 실패 한 건마다 2초씩 잡아먹는다. 기다림 자체는 따로 확인한다.
jest.mock("../config", () => ({
  ...jest.requireActual("../config"),
  RETRY_BACKOFF_MS: [0, 0],
}));

const TOKEN = "mock-token-10234";

/** 고른 파일이 실제로 올라가므로, 발급이 403 으로 막히지 않게 먼저 방에 들어간다. */
const enterRoom = (): Promise<Response> =>
  fetch(`${API_BASE_URL}/rooms/${MOCK_ROOM_ID}/members`, {
    body: JSON.stringify({ code: MOCK_ROOM_CODES.active }),
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}` },
  });

/**
 * 업로드 중 이탈을 라우터에서 막으므로(#947) 데이터 라우터 안에서 그린다.
 * `rerender` 로 넘긴 새 요소가 라우터를 다시 만들지 않고 그대로 들어가도록 문맥으로 흘린다.
 */
const RoutedChildren = createContext<ReactNode>(null);
const Slot = () => <>{useContext(RoutedChildren)}</>;
const RouterWrapper = ({ children }: { children: ReactNode }) => {
  const [router] = useState(() => createMemoryRouter([{ path: "*", element: <Slot /> }]));
  return (
    <RoutedChildren.Provider value={children}>
      <RouterProvider router={router} />
    </RoutedChildren.Provider>
  );
};

const renderUploader = (
  props: {
    onRegistered?: () => void;
    onLeaveRoom?: () => void;
    hideButton?: boolean;
    canUpload?: boolean;
  } = {},
): RenderResult<typeof import("@testing-library/dom/types/queries"), HTMLElement, HTMLElement> =>
  render(<MediaUploader roomId={MOCK_ROOM_ID} token={TOKEN} canUpload {...props} />, {
    wrapper: RouterWrapper,
  });

/** 발급을 배치 전체 실패로 답하게 한다. 방·권한·회선 문제가 전부 이 모양으로 온다. */
const failIssueWith = (status: number, code: string, message: string): void =>
  server.use(
    http.post(`${API_BASE_URL}/rooms/:roomId/media/upload-urls`, () =>
      HttpResponse.json({ code, message }, { status }),
    ),
  );

/**
 * 스토리지 키는 파일명을 버리지만 확장자는 남긴다. 그래서 확장자로 "이 파일만 깨진다" 를 만든다.
 *
 * 응답을 돌려주지 않으면 기본 핸들러로 넘어가 정상 업로드가 된다 — 가로채기만 하고
 * 목의 기록은 그대로 두려는 것이다. 목이 바이트를 기록해야 완료 등록이 통과한다.
 */
const failUploadsOf = (extension: string): string[] => {
  const keys: string[] = [];

  server.use(
    http.put(`${MOCK_R2_BASE_URL}/*`, ({ request }) => {
      const key = new URL(request.url).pathname;

      keys.push(key);

      if (!key.endsWith(extension)) return undefined;

      return new HttpResponse(null, { status: 500 });
    }),
  );

  return keys;
};

/** 다음 PUT 들을 붙잡아 둔다. 목이 즉시 답하면 "올라가는 중" 인 화면을 볼 수가 없다. */
const holdUploads = (): (() => void) => {
  let release = (): void => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  server.use(
    http.put(`${MOCK_R2_BASE_URL}/*`, async () => {
      await held;

      return new HttpResponse(null, { status: 200 });
    }),
  );

  return () => release();
};

const failureHeading = (): HTMLElement | null =>
  screen.queryByRole("heading", { name: /못 올렸어요/ });

const settled = (): Promise<void> =>
  waitFor(() => expect(screen.queryByRole("progressbar")).not.toBeInTheDocument());

const fileOf = (name: string, size = 1024, type = "image/jpeg"): File => {
  const file = new File(["x"], name, { type });
  Object.defineProperty(file, "size", { value: size });

  return file;
};

const getUploadButton = (): HTMLElement =>
  screen.getByRole("button", { name: UPLOAD_BUTTON_LABEL });

/** 선택기는 접근성 트리에 없다. 버튼이 열어주는 자리라 DOM 에서 직접 집는다. */
const getFileInput = (): HTMLInputElement => {
  const input = queryFileInput();

  if (input === null) throw new Error("파일 입력을 찾지 못했다");

  return input;
};

const queryFileInput = (): HTMLInputElement | null =>
  document.querySelector<HTMLInputElement>('input[type="file"]');

describe("MediaUploader", () => {
  beforeEach(enterRoom);

  it("올리기 버튼은 숨겨도 파일 입력을 유지하고 다시 표시할 수 있다", () => {
    const { rerender } = renderUploader();
    const input = getFileInput();

    expect(getUploadButton()).toHaveTextContent("올리기");

    rerender(<MediaUploader roomId={MOCK_ROOM_ID} token={TOKEN} canUpload hideButton />);

    expect(screen.queryByRole("button", { name: UPLOAD_BUTTON_LABEL })).not.toBeInTheDocument();
    expect(getFileInput()).toBe(input);

    rerender(<MediaUploader roomId={MOCK_ROOM_ID} token={TOKEN} canUpload />);

    expect(getUploadButton()).toBeInTheDocument();
  });

  /**
   * 방장만 올리는 방의 참여자다. 서버는 발급을 403(`UPLOAD_NOT_ALLOWED`)으로 막는데,
   * 버튼을 내주면 눌러 고르는 수고 끝에 실패만 돌려받게 된다 (#148).
   */
  it("올릴 수 없으면 버튼도 선택기도 내주지 않는다", () => {
    renderUploader({ canUpload: false });

    expect(screen.queryByRole("button", { name: UPLOAD_BUTTON_LABEL })).not.toBeInTheDocument();
    // `hideButton` 과 다른 점이다 — 그건 자리만 비우고 입력은 남긴다.
    expect(queryFileInput()).toBeNull();
  });

  /**
   * 올리는 중에 방장이 정책을 "방장만" 으로 바꾸면 이 화면이 된다.
   * 재시도를 남겨두면 눌러도 아무 일이 없거나 403 으로 되돌아온다.
   */
  it("올리는 도중에 권한을 잃으면 실패 모달의 재시도를 거둔다", async () => {
    const user = userEvent.setup();

    failUploadsOf(".png");

    const { rerender } = renderUploader();

    await user.upload(getFileInput(), [fileOf("둘째.png", 1024, "image/png")]);
    await screen.findByRole("heading", { name: "앗, 1장을 못 올렸어요" });

    rerender(<MediaUploader roomId={MOCK_ROOM_ID} token={TOKEN} canUpload={false} />);

    // 무엇이 깨졌는지는 그대로 보여준다. 다시 올릴 길만 사라진다.
    expect(failureHeading()).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "실패만 재시도" })).not.toBeInTheDocument();
    expect(screen.getByText("닫기")).toBeInTheDocument();
  });

  /**
   * 이 이슈의 증상 그 자체다 (#148). 발급이 막히면 진행 바가 잠깐 떴다 사라지기만 하고
   * 아무 말도 남지 않았다 — 이제 그 자리를 이유가 대신한다.
   */
  it("배치 전체가 못 올라가면 이유를 알린다", async () => {
    const user = userEvent.setup();

    failIssueWith(403, "UPLOAD_NOT_ALLOWED", "방장만 업로드할 수 있는 방입니다");
    renderUploader();
    await user.upload(getFileInput(), fileOf("a.jpg"));

    expect(await screen.findByRole("alert")).toHaveTextContent("방장만 사진을 올릴 수 있어요.");
    // 파일이 깨진 게 아니라 방·권한 문제다. 파일 이름을 늘어놓는 모달은 할 말이 없다.
    expect(failureHeading()).not.toBeInTheDocument();
    await settled();
  });

  it("회선이 끊겨도 말없이 끝나지 않는다", async () => {
    const user = userEvent.setup();

    server.use(
      http.post(`${API_BASE_URL}/rooms/:roomId/media/upload-urls`, () => HttpResponse.error()),
    );
    renderUploader();
    await user.upload(getFileInput(), fileOf("a.jpg"));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "네트워크가 끊겼어요.\n연결을 확인하고 다시 올려 주세요.",
      // 두 줄로 나눈 문구라 줄바꿈까지 그대로 본다.
      { normalizeWhitespace: false },
    );
  });

  /** 방이 사라졌으면 알릴 게 아니라 내보내야 한다. 남겨두면 눌러도 같은 실패만 돌아온다. */
  it("방이 사라졌으면 알리는 대신 방을 떠난다", async () => {
    const user = userEvent.setup();
    const onLeaveRoom = jest.fn();

    failIssueWith(410, "ROOM_EXPIRED", "이미 사라진 방입니다");
    renderUploader({ onLeaveRoom });
    await user.upload(getFileInput(), fileOf("a.jpg"));

    await waitFor(() => expect(onLeaveRoom).toHaveBeenCalled());
    // 곧 화면이 바뀐다. 토스트는 이동하면서 같이 사라져 읽히지 않는다.
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("다시 올리기 시작하면 지난 판의 이유를 지운다", async () => {
    const user = userEvent.setup();

    failIssueWith(403, "UPLOAD_NOT_ALLOWED", "방장만 업로드할 수 있는 방입니다");
    renderUploader();
    await user.upload(getFileInput(), fileOf("a.jpg"));
    await screen.findByRole("alert");

    // 목을 원래대로 돌려 이번 판은 올라가게 둔다.
    server.resetHandlers();
    await enterRoom();
    await user.upload(getFileInput(), fileOf("b.jpg"));

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await settled();
  });

  it("업로드 진행 중에는 올리기 버튼을 숨기고 완료 후 다시 표시한다", async () => {
    const user = userEvent.setup();
    const release = holdUploads();
    renderUploader();

    try {
      await user.upload(getFileInput(), fileOf("a.jpg"));
      expect(await screen.findByRole("progressbar")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: UPLOAD_BUTTON_LABEL })).not.toBeInTheDocument();
    } finally {
      release();
    }

    await settled();
    expect(getUploadButton()).toBeInTheDocument();
  });

  it("사진과 영상을 여러 장 고를 수 있는 선택기를 둔다", () => {
    renderUploader();

    const input = getFileInput();

    expect(input).toHaveAttribute("accept", "image/*,video/*");
    expect(input).toHaveAttribute("multiple");
  });

  it("업로드 버튼을 누르면 기기 기본 사진 선택기가 열린다", async () => {
    const user = userEvent.setup();

    renderUploader();

    const openPicker = jest.spyOn(getFileInput(), "click");
    await user.click(getUploadButton());

    expect(openPicker).toHaveBeenCalled();
  });

  it("고르기 전에는 안내 모달이 없다", () => {
    renderUploader();

    expect(screen.queryByRole("heading", { name: /올릴 수 없|너무 커/ })).not.toBeInTheDocument();
  });

  /**
   * 올라갈 장수는 진행 바가 `0 / 3` 으로 말한다. 모달이 같은 말을 또 할 이유가 없고,
   * 아무 문제 없이 고른 사람의 앞을 막아서도 안 된다.
   */
  it("전부 올릴 수 있으면 모달 없이 바로 올라간다", async () => {
    const user = userEvent.setup();

    renderUploader();
    await user.upload(getFileInput(), [fileOf("a.jpg"), fileOf("b.png"), fileOf("c.mov")]);

    expect(screen.queryByRole("heading", { name: /올릴 수 없|너무 커/ })).not.toBeInTheDocument();
    await settled();
  });

  /**
   * 브라우저는 선택기가 직전과 같은 값을 돌려주면 change 를 보내지 않는다.
   * 그래서 고른 직후 입력을 비우는지를 본다 — jsdom 은 그 생략을 흉내내지 않아서,
   * 두 번 고르는 것만으로는 이 회귀를 잡지 못한다.
   */
  it("고른 직후 입력을 비워, 같은 사진을 두 번 골라도 선택 이벤트가 다시 발생한다", async () => {
    const user = userEvent.setup();

    renderUploader();
    await user.upload(getFileInput(), [fileOf("a.jpg"), fileOf("b.jpg")]);

    expect(getFileInput()).toHaveValue("");
    await settled();
  });

  it("확인을 누르면 모달이 사라진다", async () => {
    const user = userEvent.setup();

    renderUploader();
    await user.upload(getFileInput(), [fileOf("IMG_0001.DNG")]);
    await user.click(screen.getByRole("button", { name: "확인" }));

    expect(screen.queryByRole("heading", { name: /올릴 수 없|너무 커/ })).not.toBeInTheDocument();
  });

  it("걸러진 파일이 있으면 파일마다 이름·크기·사유를 보여준다", async () => {
    const user = userEvent.setup();

    renderUploader();
    await user.upload(getFileInput(), [
      fileOf("a.jpg"),
      fileOf("IMG_0001.DNG"),
      fileOf("big.png", MAX_IMAGE_BYTES + 1, "image/png"),
    ]);

    // 사유가 섞였으므로 제목은 어느 한쪽으로 단정하지 않는다.
    expect(screen.getByRole("heading", { name: "2장은 올릴 수 없어요" })).toBeInTheDocument();
    expect(screen.getByText(/IMG_0001\.DNG/)).toBeInTheDocument();
    expect(screen.getByText("지원 안 함")).toBeInTheDocument();
    expect(screen.getByText("용량 초과")).toBeInTheDocument();

    await settled();
  });

  /**
   * 사유별로 접어서 "2장" 이라고만 하면 **어느 사진이 빠졌는지** 알 수 없다.
   * 다시 고를 때 같은 실수를 반복하게 되므로 파일마다 따로 보여준다 (시안 07d).
   */
  it("같은 사유로 걸러져도 파일을 각각 보여준다", async () => {
    const user = userEvent.setup();

    renderUploader();
    await user.upload(getFileInput(), [fileOf("IMG_0001.DNG"), fileOf("IMG_0002.DNG")]);

    expect(screen.getByRole("heading", { name: "올릴 수 없는 형식이에요" })).toBeInTheDocument();
    expect(screen.getByText(/IMG_0001\.DNG/)).toBeInTheDocument();
    expect(screen.getByText(/IMG_0002\.DNG/)).toBeInTheDocument();
  });

  it("용량만 넘었으면 제목이 그 사유를 그대로 말한다", async () => {
    const user = userEvent.setup();

    renderUploader();
    await user.upload(getFileInput(), [fileOf("big.png", MAX_IMAGE_BYTES + 1, "image/png")]);

    expect(screen.getByRole("heading", { name: "파일이 너무 커요" })).toBeInTheDocument();
  });

  // 한도는 파일마다 반복하지 않고 부제에서 한 번만 말한다.
  it("올릴 수 있는 한도를 함께 보여준다", async () => {
    const user = userEvent.setup();

    renderUploader();
    await user.upload(getFileInput(), [fileOf("big.png", MAX_IMAGE_BYTES + 1, "image/png")]);

    expect(screen.getByText(/이미지 20MB · 영상 1GB 까지 올릴 수 있어요/)).toBeInTheDocument();
  });

  it("accept 를 통과한 파일도 확장자로 다시 거른다", async () => {
    // accept 는 선택기의 권고일 뿐이라, 데스크톱에서 "모든 파일" 로 바꾸면 그대로 넘어온다
    const user = userEvent.setup({ applyAccept: false });

    renderUploader();
    await user.upload(getFileInput(), [fileOf("note.txt", 10, "text/plain")]);

    expect(screen.getByRole("heading", { name: "올릴 수 없는 형식이에요" })).toBeInTheDocument();
    expect(screen.getByText(/note\.txt/)).toBeInTheDocument();
  });

  it("전부 올라가면 실패 모달이 뜨지 않는다", async () => {
    const user = userEvent.setup();

    renderUploader();
    await user.upload(getFileInput(), [fileOf("첫째.jpg"), fileOf("둘째.jpg")]);
    await settled();

    expect(failureHeading()).not.toBeInTheDocument();
  });

  it("전부 올라가면 올린 장수를 토스트로 알린다", async () => {
    const user = userEvent.setup();

    renderUploader();
    await user.upload(getFileInput(), [fileOf("첫째.jpg"), fileOf("둘째.jpg")]);

    expect(await screen.findByText("2장을 올렸어요.")).toBeInTheDocument();
  });

  it("깨진 파일이 있으면 그 장수로 실패 모달이 뜬다", async () => {
    const user = userEvent.setup();

    failUploadsOf(".png");
    renderUploader();
    await user.upload(getFileInput(), [fileOf("첫째.jpg"), fileOf("둘째.png", 1024, "image/png")]);

    // 고른 건 두 장인데 깨진 건 한 장이다. 장수는 실패분만 센다.
    expect(
      await screen.findByRole("heading", { name: "앗, 1장을 못 올렸어요" }),
    ).toBeInTheDocument();
    // 실패 모달이 설명하므로 완료 토스트를 겹쳐 띄우지 않는다.
    expect(screen.queryByText(/장을 올렸어요\./)).not.toBeInTheDocument();
  });

  it("재시도를 누르면 깨진 파일만 다시 올라간다", async () => {
    const user = userEvent.setup();

    const keys = failUploadsOf(".png");

    renderUploader();
    await user.upload(getFileInput(), [fileOf("첫째.jpg"), fileOf("둘째.png", 1024, "image/png")]);
    await screen.findByRole("heading", { name: "앗, 1장을 못 올렸어요" });

    // 첫 판의 기록은 지우고, 재시도가 새로 쏘는 것만 본다.
    keys.length = 0;

    await user.click(screen.getByRole("button", { name: "실패만 재시도" }));
    await screen.findByRole("heading", { name: "앗, 1장을 못 올렸어요" });

    // 멀쩡히 올라간 첫째.jpg 를 또 올리면 갤러리에 같은 사진이 두 장 생긴다.
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.every((key) => key.endsWith(".png"))).toBe(true);
  });

  it("재시도하는 동안에는 모달 대신 진행 바가 보인다", async () => {
    const user = userEvent.setup();

    failUploadsOf(".png");
    renderUploader();
    await user.upload(getFileInput(), [fileOf("둘째.png", 1024, "image/png")]);
    await screen.findByRole("heading", { name: "앗, 1장을 못 올렸어요" });

    const release = holdUploads();

    await user.click(screen.getByRole("button", { name: "실패만 재시도" }));

    expect(screen.getByRole("progressbar")).toBeInTheDocument();
    expect(failureHeading()).not.toBeInTheDocument();

    release();
    await settled();
  });

  it("모달을 닫으면 사라진다", async () => {
    const user = userEvent.setup();

    failUploadsOf(".png");
    renderUploader();
    await user.upload(getFileInput(), [fileOf("둘째.png", 1024, "image/png")]);
    await screen.findByRole("heading", { name: "앗, 1장을 못 올렸어요" });

    await user.click(screen.getByText("닫기"));

    expect(failureHeading()).not.toBeInTheDocument();
  });

  /**
   * 등록이 "이미 끝났다"고만 답하면 registered 가 빈 배열로 온다 (응답에 Media 가 없다).
   * 그래도 서버에는 올라가 있으므로 목록을 다시 불러와야 화면에 나타난다.
   */
  it("이미 등록된 것만 돌아와도 목록을 다시 불러온다", async () => {
    const user = userEvent.setup();

    await enterRoom();

    server.use(
      http.post(`${API_BASE_URL}/rooms/:roomId/media`, () =>
        HttpResponse.json(
          {
            data: {
              registered: [],
              failed: [
                { mediaId: 5013, code: "UPLOAD_ALREADY_COMPLETED", message: "이미 등록됐습니다" },
              ],
            },
          },
          { status: 201 },
        ),
      ),
    );

    const onRegistered = jest.fn();

    renderUploader({ onRegistered });
    await user.upload(getFileInput(), [fileOf("한라산.jpg")]);

    await waitFor(() => expect(onRegistered).toHaveBeenCalled());
  });
});

it("새 업로드를 시작하면 이전 업로드 오류 안내를 닫는다", async () => {
  await enterRoom();
  const user = userEvent.setup();
  failIssueWith(500, "INTERNAL_SERVER_ERROR", "오류");
  renderUploader();
  await user.upload(getFileInput(), fileOf("첫째.jpg"));
  expect(await screen.findByRole("alert")).toBeInTheDocument();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.use(
    http.post(API_BASE_URL + "/rooms/:roomId/media/upload-urls", async () => {
      await held;
      return HttpResponse.json({ code: "INTERNAL_SERVER_ERROR", message: "오류" }, { status: 500 });
    }),
  );
  await user.upload(getFileInput(), fileOf("둘째.jpg"));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.getByRole("progressbar")).toBeInTheDocument();
  release();
  expect(await screen.findByRole("alert")).toBeInTheDocument();
});

describe("끝내지 못한 업로드 (#947)", () => {
  /** 이전 페이지가 남긴 기록. 기본은 원본을 맡기지 못했거나 시간이 지난 판이다. */
  const leftOver = (
    total: number,
    registered: number,
    { filesSaved = false, lastActiveAt = 0 }: { filesSaved?: boolean; lastActiveAt?: number } = {},
  ): void =>
    localStorage.setItem(
      `sssok:unfinished-upload:${MOCK_ROOM_ID}`,
      JSON.stringify({
        runKey: "이전 페이지",
        total,
        registered,
        startedAt: 0,
        reported: true,
        room: null,
        filesSaved,
        lastActiveAt,
      }),
    );

  /** 10분 안에 돌아온 판. 남은 원본을 기기에 맡겨 두었다. */
  const leftOverWithFiles = async (names: string[]): Promise<void> => {
    await saveUnfinishedFiles(
      MOCK_ROOM_ID,
      names.map((name) => ({ id: name, file: fileOf(name) })),
    );
    leftOver(names.length + 3, 3, { filesSaved: true, lastActiveAt: Date.now() });
  };

  const storedNames = async (): Promise<string[]> =>
    (await loadUnfinishedFiles(MOCK_ROOM_ID)).map(({ file }) => file.name);

  afterEach(() => {
    localStorage.clear();
    resetUnfinishedFilesForTest();
  });

  it("갤러리에 돌아오면 남은 장수를 보여 준다", () => {
    leftOver(30, 10);
    renderUploader();

    expect(screen.getByText("20장 업로드가 멈췄어요")).toBeInTheDocument();
    // 안내가 올리기 버튼 자리를 대신한다
    expect(screen.queryByRole("button", { name: UPLOAD_BUTTON_LABEL })).not.toBeInTheDocument();
  });

  it("10분 안에 돌아오면 사진을 다시 고르지 않고 남은 것만 이어 올린다", async () => {
    await enterRoom();
    const user = userEvent.setup();
    await leftOverWithFiles(["a.jpg", "b.jpg"]);
    renderUploader();
    const click = jest.spyOn(getFileInput(), "click");

    await user.click(await screen.findByRole("button", { name: "이어 올리기" }));
    await settled();

    expect(click).not.toHaveBeenCalled();
    expect(await screen.findByText("2장을 올렸어요.")).toBeInTheDocument();
    expect(screen.queryByText(/업로드가 멈췄어요/)).not.toBeInTheDocument();
    expect(await storedNames()).toEqual([]);
  });

  it("맡긴 원본을 찾지 못하면 다시 고르라고 알리고, 버튼도 다시 고르기로 바뀐다", async () => {
    const user = userEvent.setup();
    leftOver(30, 10, { filesSaved: true, lastActiveAt: Date.now() });
    renderUploader();

    await user.click(screen.getByRole("button", { name: "이어 올리기" }));

    expect(
      await screen.findByRole("dialog", { name: "사진을 다시 골라 주세요" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "다시 고르기" })).toBeInTheDocument();
  });

  it("10분이 지나 돌아오면 맡긴 원본을 지우고 사진을 다시 고르게 한다", async () => {
    await saveUnfinishedFiles(MOCK_ROOM_ID, [{ id: "a", file: fileOf("a.jpg") }]);
    leftOver(30, 10, { filesSaved: true, lastActiveAt: Date.now() - 10 * 60 * 1000 });
    renderUploader();

    expect(screen.getByRole("button", { name: "다시 고르기" })).toBeInTheDocument();
    await waitFor(async () => expect(await storedNames()).toEqual([]));
  });

  it("다시 고르기는 이미 올라간 사진을 빼라고 먼저 알리고, 사진 고르기를 누르면 선택기를 연다", async () => {
    const user = userEvent.setup();
    leftOver(30, 10);
    renderUploader();
    const click = jest.spyOn(getFileInput(), "click");

    await user.click(screen.getByRole("button", { name: "다시 고르기" }));

    // 곧장 선택기를 열지 않는다
    expect(click).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog", { name: "사진을 다시 골라 주세요" });
    expect(dialog).toHaveTextContent("멈춘 20장은 이어 올릴 수 없어요.");
    expect(dialog).toHaveTextContent("이미 올라간 10장은 빼고 골라 주세요.");

    await user.click(screen.getByRole("button", { name: "사진 고르기" }));

    expect(click).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("올라간 사진이 없으면 빼라는 말은 하지 않는다", async () => {
    const user = userEvent.setup();
    leftOver(30, 0);
    renderUploader();

    await user.click(screen.getByRole("button", { name: "다시 고르기" }));

    const dialog = screen.getByRole("dialog", { name: "사진을 다시 골라 주세요" });
    expect(dialog).toHaveTextContent("멈춘 30장은 이어 올릴 수 없어요.");
    expect(dialog).not.toHaveTextContent("빼고 골라 주세요");
  });

  it("다시 고르기 모달을 닫으면 선택기를 열지 않고 안내는 남는다", async () => {
    const user = userEvent.setup();
    leftOver(30, 10);
    renderUploader();
    const click = jest.spyOn(getFileInput(), "click");

    await user.click(screen.getByRole("button", { name: "다시 고르기" }));
    await user.click(screen.getByRole("button", { name: "닫기" }));

    expect(click).not.toHaveBeenCalled();
    expect(screen.getByText("20장 업로드가 멈췄어요")).toBeInTheDocument();
  });

  it("다시 골라 올리기 시작하면 안내가 사라진다", async () => {
    await enterRoom();
    const user = userEvent.setup();
    leftOver(30, 10);
    renderUploader();

    await user.upload(getFileInput(), fileOf("a.jpg"));
    await settled();

    expect(screen.queryByText(/업로드가 멈췄어요/)).not.toBeInTheDocument();
    expect(getUploadButton()).toBeInTheDocument();
  });

  it("닫으면 다시 뜨지 않는다", async () => {
    const user = userEvent.setup();
    leftOver(30, 10);
    const { unmount } = renderUploader();

    await user.click(screen.getByRole("button", { name: "안내 닫기" }));
    expect(screen.queryByText("20장 업로드가 멈췄어요")).not.toBeInTheDocument();
    expect(await storedNames()).toEqual([]);
    expect(getUploadButton()).toBeInTheDocument();

    unmount();
    renderUploader();
    expect(screen.queryByText("20장 업로드가 멈췄어요")).not.toBeInTheDocument();
  });

  it("올릴 수 없는 사람에게는 안내하지 않는다", () => {
    leftOver(30, 10);
    renderUploader({ canUpload: false });

    expect(screen.queryByText("20장 업로드가 멈췄어요")).not.toBeInTheDocument();
  });

  it("선택 바가 자리를 차지하면 물러난다", () => {
    leftOver(30, 10);
    renderUploader({ hideButton: true });

    expect(screen.queryByText("20장 업로드가 멈췄어요")).not.toBeInTheDocument();
  });
});

describe("업로드 중 화면 벗어나기 (#947)", () => {
  /** 갤러리 밖으로 나가는 길을 하나 둔 라우터에서 그린다. */
  const renderWithExit = (): void => {
    const router = createMemoryRouter([
      {
        path: "/gallery",
        element: (
          <>
            <MediaUploader roomId={MOCK_ROOM_ID} token={TOKEN} canUpload />
            <Link to="/rooms">내 방 목록</Link>
            <Link to="/gallery?media=1">사진 열기</Link>
          </>
        ),
      },
      { path: "/rooms", element: <h1>방 목록 화면</h1> },
    ]);
    router.navigate("/gallery");
    render(<RouterProvider router={router} />);
  };

  afterEach(() => localStorage.clear());

  it("나가려 하면 남은 장수를 말하며 붙잡고, 계속 올리기를 고르면 머문다", async () => {
    await enterRoom();
    const user = userEvent.setup();
    const release = holdUploads();
    renderWithExit();

    try {
      await user.upload(getFileInput(), [fileOf("a.jpg"), fileOf("b.jpg")]);
      expect(await screen.findByRole("progressbar")).toBeInTheDocument();

      await user.click(screen.getByRole("link", { name: "내 방 목록" }));
      expect(
        screen.getByRole("heading", { name: "아직 사진을 올리는 중이에요" }),
      ).toBeInTheDocument();
      expect(screen.getByText(/남은 2장은 올라가지 않아요/)).toBeInTheDocument();
      expect(screen.getByText(/나중에 갤러리에서 다시 올릴 수 있어요/)).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "계속 올리기" }));
      expect(screen.queryByText("방 목록 화면")).not.toBeInTheDocument();
      expect(screen.getByRole("progressbar")).toBeInTheDocument();
    } finally {
      release();
    }
    await settled();
  });

  it("나가기를 고르면 떠나고, 못 올린 장수를 기억해 둔다", async () => {
    await enterRoom();
    const user = userEvent.setup();
    const release = holdUploads();
    renderWithExit();

    await user.upload(getFileInput(), [fileOf("a.jpg"), fileOf("b.jpg")]);
    expect(await screen.findByRole("progressbar")).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "내 방 목록" }));
    await user.click(screen.getByRole("button", { name: "나가기" }));
    release();

    expect(await screen.findByText("방 목록 화면")).toBeInTheDocument();
    await waitFor(() =>
      expect(
        JSON.parse(localStorage.getItem(`sssok:unfinished-upload:${MOCK_ROOM_ID}`) ?? "null"),
      ).toMatchObject({ total: 2, registered: 0 }),
    );
  });

  it("갤러리 안에서 주소만 바뀌는 이동은 붙잡지 않는다", async () => {
    await enterRoom();
    const user = userEvent.setup();
    const release = holdUploads();
    renderWithExit();

    try {
      await user.upload(getFileInput(), fileOf("a.jpg"));
      expect(await screen.findByRole("progressbar")).toBeInTheDocument();
      await user.click(screen.getByRole("link", { name: "사진 열기" }));

      expect(
        screen.queryByRole("heading", { name: "아직 사진을 올리는 중이에요" }),
      ).not.toBeInTheDocument();
    } finally {
      release();
    }
    await settled();
  });

  it("탭을 닫거나 새로고침하려 하면 브라우저 경고를 띄운다", async () => {
    await enterRoom();
    const user = userEvent.setup();
    const release = holdUploads();
    renderWithExit();

    try {
      await user.upload(getFileInput(), fileOf("a.jpg"));
      expect(await screen.findByRole("progressbar")).toBeInTheDocument();
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);

      expect(event.defaultPrevented).toBe(true);
    } finally {
      release();
    }
    await settled();

    const after = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
  });
});

describe("라우터 밖으로 나가는 길 (#947)", () => {
  /** 게스트의 나가기처럼 `location` 을 바꾸는 이동. 라우터가 붙잡지 못해 손잡이로 묻는다. */
  const renderWithHandle = (go: () => void): void => {
    const Gallery = () => {
      const handle = useRef<MediaUploaderHandle>(null);
      return (
        <>
          <MediaUploader roomId={MOCK_ROOM_ID} token={TOKEN} canUpload handleRef={handle} />
          <button type="button" onClick={() => handle.current?.confirmLeave(go)}>
            홈으로
          </button>
        </>
      );
    };
    render(<Gallery />, { wrapper: RouterWrapper });
  };

  afterEach(() => localStorage.clear());

  it("올리는 중이 아니면 묻지 않고 곧바로 나간다", async () => {
    const user = userEvent.setup();
    const go = jest.fn();
    renderWithHandle(go);

    await user.click(screen.getByRole("button", { name: "홈으로" }));

    expect(go).toHaveBeenCalledTimes(1);
  });

  it("올리는 중이면 묻고, 나가기를 고를 때만 나간다", async () => {
    await enterRoom();
    const user = userEvent.setup();
    const go = jest.fn();
    const release = holdUploads();
    renderWithHandle(go);

    try {
      await user.upload(getFileInput(), fileOf("a.jpg"));
      expect(await screen.findByRole("progressbar")).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "홈으로" }));
      expect(go).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "계속 올리기" }));
      expect(go).not.toHaveBeenCalled();

      await user.click(screen.getByRole("button", { name: "홈으로" }));
      await user.click(screen.getByRole("button", { name: "나가기" }));
      expect(go).toHaveBeenCalledTimes(1);

      // 이미 나가기로 했다. 브라우저가 한 번 더 묻지 않는다.
      const unload = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(unload);
      expect(unload.defaultPrevented).toBe(false);
    } finally {
      release();
    }
    await settled();
  });
});
