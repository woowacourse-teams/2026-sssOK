import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { MemoryRouter, Route, Routes } from "react-router-dom";

import { MEMBER_SESSION_QUERY_KEY, type MemberSession } from "@/entities/member-session";
import { getRoomSession, saveRoomSession } from "@/entities/session";
import { MOCK_ROOM_CODES } from "@/mocks/handlers/room";
import { RoomClosedPage } from "@/pages/room-closed";
import { server } from "@/mocks/server";
import { API_BASE_URL, ROUTE_PATTERNS } from "@/shared/config";
import { track } from "@/shared/lib/analytics";
import { render } from "../../../../test/renderWithToast";
import { RoomEntryPage } from "./RoomEntryPage";

jest.mock("@/shared/lib/analytics", () => ({
  ...jest.requireActual("@/shared/lib/analytics"),
  track: jest.fn(),
}));

const FUTURE = "2099-01-01T00:00:00Z";
const PAST = "2020-01-01T00:00:00Z";

const session = (
  expiresAt: string,
): { accessToken: string; userId: number; nickname: string; expiresAt: string } => ({
  accessToken: "mock-token-99999",
  userId: 10234,
  nickname: "민수",
  expiresAt,
});

const GALLERY_TEXT = "갤러리 도착";

/** MSW 가 넘겨주는 request.url 은 언제나 절대 URL 이다. 베이스가 상대경로여도 맞춰 볼 수 있게 푼다. */
const absolute = (path: string): string => new URL(path, location.href).href;

const renderAt = (code: string, state?: unknown, member?: MemberSession): void => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  if (member) queryClient.setQueryData(MEMBER_SESSION_QUERY_KEY, member);

  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[{ pathname: `/rooms/${code}`, state }]}>
        <Routes>
          <Route path={ROUTE_PATTERNS.closedRoom} element={<RoomClosedPage />} />
          <Route path={ROUTE_PATTERNS.roomEntry} element={<RoomEntryPage />} />
          <Route path={ROUTE_PATTERNS.gallery} element={<div>{GALLERY_TEXT}</div>} />
          <Route path={ROUTE_PATTERNS.rooms} element={<div>방 목록 도착</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
};

const getSubmitButton = (): HTMLElement => screen.getByRole("button", { name: /^입장하기/ });

beforeEach(() => localStorage.clear());

describe("RoomEntryPage", () => {
  const member: MemberSession = {
    accessToken: "member-token",
    userId: 42,
    nickname: "회원",
    expiresAt: FUTURE,
    memberStatus: "REGISTERED",
    refreshExpiresAt: FUTURE,
  };

  it("방 정보 조회 실패 후 다시 시도하면 입장 화면을 보여준다", async () => {
    server.use(
      http.get(`${API_BASE_URL}/rooms/:code`, () => new HttpResponse(null, { status: 500 }), {
        once: true,
      }),
    );
    const user = userEvent.setup();
    renderAt(MOCK_ROOM_CODES.active);

    expect(
      await screen.findByRole("heading", { name: "방 정보를 불러오지 못했어요" }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "다시 시도" }));
    expect(await screen.findByRole("textbox")).toBeInTheDocument();
  });

  it.each([false, true])("회원 입장(joined=%s)은 회원 토큰을 사용한다", async (joined) => {
    const anonymous = jest.fn();
    const join = jest.fn();
    server.use(
      http.post(`${API_BASE_URL}/auth/anonymous`, () => {
        anonymous();
        return new HttpResponse(null, { status: 500 });
      }),
      http.get(`${API_BASE_URL}/rooms/:code`, ({ request }) => {
        expect(request.headers.get("Authorization")).toBe("Bearer member-token");
        return HttpResponse.json({
          data: {
            roomId: 5031,
            code: MOCK_ROOM_CODES.active,
            status: "ACTIVE",
            joined,
            name: "테스트 방",
            hostId: 10234,
            hostName: "호스트",
            createdAt: FUTURE,
            expiresAt: FUTURE,
            uploadPolicy: "everyone",
            photoCount: 0,
            folders: [],
          },
        });
      }),
      http.post(`${API_BASE_URL}/rooms/5031/members`, async ({ request }) => {
        join(request.headers.get("Authorization"), await request.json());
        return HttpResponse.json({
          data: {
            roomId: 5031,
            userId: 10234,
            displayName: "민수",
            hostId: 10234,
            joinedAt: FUTURE,
          },
        });
      }),
    );
    renderAt(MOCK_ROOM_CODES.active, undefined, member);
    if (!joined) {
      const user = userEvent.setup();
      await user.type(await screen.findByRole("textbox"), "방닉네임");
      await user.click(getSubmitButton());
    }
    expect(await screen.findByText(GALLERY_TEXT)).toBeInTheDocument();
    expect(anonymous).not.toHaveBeenCalled();
    if (joined) expect(join).not.toHaveBeenCalled();
    else
      expect(join).toHaveBeenCalledWith("Bearer member-token", {
        code: MOCK_ROOM_CODES.active,
        nickname: "방닉네임",
      });
    expect(getRoomSession(MOCK_ROOM_CODES.active)).toBeNull();
  });

  it("조회하는 동안 로딩 문구를 보여준다", () => {
    renderAt(MOCK_ROOM_CODES.active);

    expect(screen.getByText(/불러오는 중/)).toBeInTheDocument();
  });

  describe("토큰이 없을 때", () => {
    it("이름 입력 모달을 띄우고, 이름이 비어 있으면 입장하기가 비활성화된다", async () => {
      renderAt(MOCK_ROOM_CODES.active);

      expect(
        await screen.findByRole("heading", { name: "어떤 이름으로 들어갈까요?" }),
      ).toBeInTheDocument();
      expect(getSubmitButton()).toBeDisabled();
    });

    it("이름 입력 시트 뒤에 들어갈 방의 갤러리를 깐다", async () => {
      renderAt(MOCK_ROOM_CODES.active);

      await screen.findByRole("heading", { name: "어떤 이름으로 들어갈까요?" });
      const preview = await screen.findByTestId("room-entry-preview");

      expect(within(preview).getByText("제주 여행")).toBeInTheDocument();
      expect(within(preview).getByText("사진을 불러오는 중이에요.")).toBeInTheDocument();
    });

    it("시트 뒤 갤러리는 누르거나 읽을 수 없다", async () => {
      renderAt(MOCK_ROOM_CODES.active);

      await screen.findByRole("heading", { name: "어떤 이름으로 들어갈까요?" });
      const preview = await screen.findByTestId("room-entry-preview");

      expect(preview).toHaveAttribute("inert");
      expect(preview).toHaveAttribute("aria-hidden", "true");
      // 접근성 트리에 남는 버튼은 시트의 입장하기 하나뿐이다
      expect(screen.getAllByRole("button")).toEqual([getSubmitButton()]);
    });

    it("사진이 없는 방이면 시트 뒤에 사진 자리를 깔지 않는다", async () => {
      renderAt(MOCK_ROOM_CODES.second);

      await screen.findByRole("heading", { name: "어떤 이름으로 들어갈까요?" });
      const preview = await screen.findByTestId("room-entry-preview");

      expect(within(preview).queryByText("사진을 불러오는 중이에요.")).not.toBeInTheDocument();
    });

    it("이름을 넣고 입장하면 이 방 토큰으로 저장하고 갤러리로 이동한다", async () => {
      const user = userEvent.setup();
      renderAt(MOCK_ROOM_CODES.active);

      await user.type(await screen.findByRole("textbox"), "해니");
      await user.click(getSubmitButton());

      expect(await screen.findByText(GALLERY_TEXT)).toBeInTheDocument();
      const saved = getRoomSession(MOCK_ROOM_CODES.active);
      expect(saved?.accessToken).toBeTruthy();
      expect(saved?.nickname).toBe("해니");
    });

    it("인증 토큰으로 방 입장까지 마친다", async () => {
      let joinRequest: { url: string; authorization: string | null; body: unknown } | null = null;
      server.use(
        http.post(`${API_BASE_URL}/rooms/:roomId/members`, async ({ request }) => {
          joinRequest = {
            body: await request.json(),
            url: request.url,
            authorization: request.headers.get("Authorization"),
          };
          return HttpResponse.json(
            {
              data: {
                roomId: 5031,
                userId: 10234,
                displayName: "민수",
                hostId: 10234,
                joinedAt: FUTURE,
              },
            },
            { status: 201 },
          );
        }),
      );
      const user = userEvent.setup();
      renderAt(MOCK_ROOM_CODES.active);

      await user.type(await screen.findByRole("textbox"), "해니");
      await user.click(getSubmitButton());

      expect(await screen.findByText(GALLERY_TEXT)).toBeInTheDocument();
      expect(joinRequest).toEqual({
        // 입장 API 는 방 코드가 아니라 방 조회 응답의 roomId 를 쓴다
        url: absolute(`${API_BASE_URL}/rooms/5031/members`),
        authorization: "Bearer mock-token-10234",
        body: { code: MOCK_ROOM_CODES.active, nickname: "해니" },
      });
    });

    it("방 입장에 실패하면 저장한 세션을 도로 지우고 에러 화면을 보여준다", async () => {
      server.use(
        http.post(`${API_BASE_URL}/rooms/:roomId/members`, () =>
          HttpResponse.json({ code: "ROOM_JOIN_FAILED", message: "안돼요" }, { status: 500 }),
        ),
      );
      const user = userEvent.setup();
      renderAt(MOCK_ROOM_CODES.active);

      await user.type(await screen.findByRole("textbox"), "해니");
      await user.click(getSubmitButton());

      expect(await screen.findByText(/입장하지 못했어요/)).toBeInTheDocument();
      // 세션만 남으면 다음 방문 때 입장하지 않은 채 갤러리로 새어 들어간다
      expect(getRoomSession(MOCK_ROOM_CODES.active)).toBeNull();

      await user.click(screen.getByRole("button", { name: "다시 시도" }));
      expect(await screen.findByRole("textbox")).toBeInTheDocument();
      expect(screen.queryByText(/입장하지 못했어요/)).not.toBeInTheDocument();
    });

    it("인증에 실패하면 에러 화면을 보여준다", async () => {
      server.use(
        http.post(`${API_BASE_URL}/auth/anonymous`, () =>
          HttpResponse.json({ code: "INVALID_NICKNAME", message: "안돼요" }, { status: 400 }),
        ),
      );
      const user = userEvent.setup();
      renderAt(MOCK_ROOM_CODES.active);

      await user.type(await screen.findByRole("textbox"), "해니");
      await user.click(getSubmitButton());

      expect(await screen.findByText(/입장하지 못했어요/)).toBeInTheDocument();
    });
  });

  describe("토큰이 있을 때", () => {
    it("다른 방 세션은 그대로 두고 이 방 세션만 새 member 로 덧붙인다", async () => {
      saveRoomSession("ABCD2345", session(FUTURE));
      const user = userEvent.setup();
      renderAt(MOCK_ROOM_CODES.active);

      await user.type(await screen.findByRole("textbox"), "해니");
      await user.click(getSubmitButton());

      expect(await screen.findByText(GALLERY_TEXT)).toBeInTheDocument();
      // 방마다 인증을 새로 하므로 방마다 다른 member 가 방 코드별로 나란히 쌓인다
      expect(getRoomSession("ABCD2345")).toMatchObject({
        accessToken: "mock-token-99999",
        nickname: "민수",
      });
      expect(getRoomSession(MOCK_ROOM_CODES.active)).toMatchObject({
        accessToken: "mock-token-10234",
        nickname: "해니",
      });
    });

    it("다른 방 토큰만 있으면 이 방에서는 이름을 다시 묻는다", async () => {
      saveRoomSession("ABCD2345", session(FUTURE));

      renderAt(MOCK_ROOM_CODES.active);

      expect(
        await screen.findByRole("heading", { name: "어떤 이름으로 들어갈까요?" }),
      ).toBeInTheDocument();
    });

    it("유효한 토큰이면 이름 모달 없이 갤러리로 이동한다", async () => {
      saveRoomSession(MOCK_ROOM_CODES.active, session(FUTURE));

      renderAt(MOCK_ROOM_CODES.active);

      expect(await screen.findByText(GALLERY_TEXT)).toBeInTheDocument();
      expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    });

    it("만료된 토큰이면 지우고 이름 모달을 띄운다", async () => {
      saveRoomSession(MOCK_ROOM_CODES.active, session(PAST));

      renderAt(MOCK_ROOM_CODES.active);

      expect(
        await screen.findByRole("heading", { name: "어떤 이름으로 들어갈까요?" }),
      ).toBeInTheDocument();
      expect(getRoomSession(MOCK_ROOM_CODES.active)).toBeNull();
    });
  });

  describe("들어갈 수 없는 방", () => {
    it("만료된 방은 안내와 함께 그 방 토큰만 지운다", async () => {
      saveRoomSession(MOCK_ROOM_CODES.active, session(FUTURE));
      saveRoomSession(MOCK_ROOM_CODES.expired, session(FUTURE));

      renderAt(MOCK_ROOM_CODES.expired);

      expect(
        await screen.findByRole("heading", { name: "이 방은 사라졌어요" }),
      ).toBeInTheDocument();
      expect(getRoomSession(MOCK_ROOM_CODES.expired)).toBeNull();
      // 다른 방 토큰은 그 방에서 계속 쓴다
      expect(getRoomSession(MOCK_ROOM_CODES.active)).not.toBeNull();
    });

    it("삭제된 방은 삭제 안내를 보여준다", async () => {
      renderAt(MOCK_ROOM_CODES.deleted);

      expect(
        await screen.findByRole("heading", { name: "이 방은 사라졌어요" }),
      ).toBeInTheDocument();
      expect(screen.getByRole("img", { name: "닫힌 방을 안내하는 캐릭터" })).toBeInTheDocument();
      expect(screen.getByText(/삭제되었거나 보관 기간이 지나/)).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "새 방 만들기" })).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "홈으로 가기" })).toBeInTheDocument();
    });

    it("영구 삭제된 방도 동일한 삭제 안내를 보여준다", async () => {
      renderAt(MOCK_ROOM_CODES.purged);

      expect(
        await screen.findByRole("heading", { name: "이 방은 사라졌어요" }),
      ).toBeInTheDocument();
    });
  });

  describe("방 조회 실패", () => {
    it("존재하지 않는 방은 안내와 랜딩으로 가는 링크를 보여준다", async () => {
      renderAt(MOCK_ROOM_CODES.notFound);

      expect(await screen.findByText("존재하지 않는 방이에요.")).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "홈으로 돌아가기" })).toHaveAttribute("href", "/");
    });

    it("형식이 틀린 코드는 코드 형식 문제라고 안내한다", async () => {
      renderAt(MOCK_ROOM_CODES.invalid);

      expect(await screen.findByText("방 코드 형식이 올바르지 않아요.")).toBeInTheDocument();
    });

    it("로그인한 사람은 내 방 목록으로 돌아간다", async () => {
      const user = userEvent.setup();
      renderAt(MOCK_ROOM_CODES.notFound, undefined, member);

      await user.click(await screen.findByRole("link", { name: "내 방 목록으로 돌아가기" }));

      expect(screen.getByText("방 목록 도착")).toBeInTheDocument();
    });
  });

  describe("입장 퍼널 이벤트", () => {
    it("처음 온 사람이 이름을 넣고 들어가면 입장 시작과 입장 완료를 남긴다", async () => {
      const user = userEvent.setup();
      renderAt(MOCK_ROOM_CODES.active);

      await user.type(await screen.findByRole("textbox"), "해니");
      expect(track).toHaveBeenCalledWith("Room Join Started", {
        room_code: MOCK_ROOM_CODES.active,
        entry_src: "link",
      });

      await user.click(getSubmitButton());
      await screen.findByText(GALLERY_TEXT);

      expect(track).toHaveBeenCalledWith("Room Joined", {
        room_code: MOCK_ROOM_CODES.active,
        entry_src: "link",
      });
      expect(track).not.toHaveBeenCalledWith("Room Join Failed", expect.anything());
    });

    it("코드를 입력하는 화면에서 넘어오면 입장 경로를 code 로 남긴다", async () => {
      const user = userEvent.setup();
      renderAt(MOCK_ROOM_CODES.active, { entrySrc: "code" });

      await user.type(await screen.findByRole("textbox"), "해니");
      await user.click(getSubmitButton());
      await screen.findByText(GALLERY_TEXT);

      expect(track).toHaveBeenCalledWith("Room Join Started", {
        room_code: MOCK_ROOM_CODES.active,
        entry_src: "code",
      });
      expect(track).toHaveBeenCalledWith("Room Joined", {
        room_code: MOCK_ROOM_CODES.active,
        entry_src: "code",
      });
    });

    it("이미 세션이 있어 곧장 들어가는 재방문은 입장 시작으로 세지 않는다", async () => {
      saveRoomSession(MOCK_ROOM_CODES.active, session(FUTURE));
      renderAt(MOCK_ROOM_CODES.active);

      await screen.findByText(GALLERY_TEXT);

      expect(track).not.toHaveBeenCalledWith("Room Join Started", expect.anything());
    });

    it("만료된 방이면 방 상태를 사유로 입장 실패를 남긴다", async () => {
      renderAt(MOCK_ROOM_CODES.expired);

      await screen.findByRole("heading", { name: "이 방은 사라졌어요" });

      expect(track).toHaveBeenCalledWith("Room Join Failed", {
        room_code: MOCK_ROOM_CODES.expired,
        reason: "EXPIRED",
      });
    });

    it("없는 방이면 서버 에러 코드를 사유로 입장 실패를 남긴다", async () => {
      renderAt(MOCK_ROOM_CODES.notFound);

      await screen.findByText("존재하지 않는 방이에요.");

      expect(track).toHaveBeenCalledWith("Room Join Failed", {
        room_code: MOCK_ROOM_CODES.notFound,
        reason: "ROOM_NOT_FOUND",
      });
    });

    it("입장 요청이 실패하면 입장 실패를 남긴다", async () => {
      server.use(
        http.post(`${API_BASE_URL}/rooms/:roomId/members`, () =>
          HttpResponse.json({ code: "ROOM_JOIN_FAILED", message: "안돼요" }, { status: 500 }),
        ),
      );
      const user = userEvent.setup();
      renderAt(MOCK_ROOM_CODES.active);

      await user.type(await screen.findByRole("textbox"), "해니");
      await user.click(getSubmitButton());
      await screen.findByText(/입장하지 못했어요/);

      expect(track).toHaveBeenCalledWith("Room Join Failed", {
        room_code: MOCK_ROOM_CODES.active,
        reason: "JOIN_FAILED",
      });
      expect(track).not.toHaveBeenCalledWith("Room Joined", expect.anything());
    });
  });
});
