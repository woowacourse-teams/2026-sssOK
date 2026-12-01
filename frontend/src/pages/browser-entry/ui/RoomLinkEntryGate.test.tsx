import { render, screen, type RenderResult } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link, MemoryRouter, Route, Routes, useLocation } from "react-router-dom";

import { isAppWebView } from "@/shared/lib/isAppWebView";
import { isMobileBrowser, openInviteApp } from "../lib/browserEntry";
import { BrowserEntryPage } from "./BrowserEntryPage";
import { RoomLinkEntryGate } from "./RoomLinkEntryGate";

jest.mock("../lib/browserEntry", () => ({
  ...jest.requireActual("../lib/browserEntry"),
  openInviteApp: jest.fn(),
  isMobileBrowser: jest.fn(),
}));
jest.mock("@/shared/lib/isAppWebView", () => ({ isAppWebView: jest.fn() }));

const openInviteAppMock = openInviteApp as jest.MockedFunction<typeof openInviteApp>;
const isMobileBrowserMock = isMobileBrowser as jest.MockedFunction<typeof isMobileBrowser>;
const isAppWebViewMock = isAppWebView as jest.MockedFunction<typeof isAppWebView>;

const Room = () => {
  const { pathname } = useLocation();
  return (
    <>
      <p>화면 {pathname}</p>
      <Link to="/rooms/ABCDEF23/gallery">갤러리로</Link>
    </>
  );
};

const renderAt = (path: string): RenderResult =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/join/:code" element={<BrowserEntryPage />} />
        <Route element={<RoomLinkEntryGate />}>
          <Route path="/rooms/:code" element={<Room />} />
          <Route path="/rooms/:code/gallery" element={<Room />} />
          <Route path="/rooms/:code/media/:mediaId" element={<Room />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  jest.clearAllMocks();
  isMobileBrowserMock.mockReturnValue(true);
  isAppWebViewMock.mockReturnValue(false);
});

describe("RoomLinkEntryGate", () => {
  it.each(["/rooms/ABCDEF23", "/rooms/ABCDEF23/gallery", "/rooms/ABCDEF23/media/42"])(
    "모바일 브라우저로 %s 에 처음 들어오면 안내하고 같은 방의 초대 주소로 앱을 연다",
    (path) => {
      renderAt(path);
      expect(screen.getByRole("button", { name: "웹으로 참여하기" })).toBeInTheDocument();
      expect(screen.queryByText(`화면 ${path}`)).not.toBeInTheDocument();
      expect(openInviteAppMock).toHaveBeenCalledWith("sssok://localhost/join/ABCDEF23");
    },
  );

  it("웹으로 참여하기를 고르면 원래 화면을 보여 주고 같은 방에서는 다시 안내하지 않는다", async () => {
    const user = userEvent.setup();
    const { unmount } = renderAt("/rooms/ABCDEF23/gallery");
    await user.click(screen.getByRole("button", { name: "웹으로 참여하기" }));
    expect(screen.getByText("화면 /rooms/ABCDEF23/gallery")).toBeInTheDocument();
    unmount();

    sessionStorage.clear();
    renderAt("/rooms/ABCDEF23/media/42");
    expect(screen.getByText("화면 /rooms/ABCDEF23/media/42")).toBeInTheDocument();
    expect(openInviteAppMock).toHaveBeenCalledTimes(1);
  });

  it("초대 페이지에서 웹 참여를 고른 방도 다시 안내하지 않는다", async () => {
    const user = userEvent.setup();
    const { unmount } = renderAt("/join/ABCDEF23");
    await user.click(screen.getByRole("button", { name: "웹으로 참여하기" }));
    expect(screen.getByText("화면 /rooms/ABCDEF23")).toBeInTheDocument();
    unmount();

    renderAt("/rooms/ABCDEF23/gallery");
    expect(screen.getByText("화면 /rooms/ABCDEF23/gallery")).toBeInTheDocument();
  });

  it("앱 열기 버튼은 원래 경로와 상관없이 같은 방의 초대 주소로 앱을 연다", async () => {
    const user = userEvent.setup();
    renderAt("/rooms/ABCDEF23/media/42");
    await user.click(screen.getByRole("button", { name: "다시 열기" }));
    expect(openInviteAppMock).toHaveBeenCalledTimes(2);
    expect(openInviteAppMock).toHaveBeenLastCalledWith("sssok://localhost/join/ABCDEF23");
  });

  it("Android에서 앱이 없으면 초대 주소가 아니라 들어온 방 화면으로 돌아온다", () => {
    const userAgent = jest
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue("Mozilla/5.0 (Linux; Android 14)");
    renderAt("/rooms/ABCDEF23/media/42?from=share");
    userAgent.mockRestore();
    const appUrl = openInviteAppMock.mock.calls[0][0];
    expect(appUrl).toContain("intent://localhost/join/ABCDEF23?from=share#Intent;");
    expect(appUrl).toContain(
      `S.browser_fallback_url=${encodeURIComponent("http://localhost/rooms/ABCDEF23/media/42?from=share")};`,
    );
  });

  it("다른 방 링크는 따로 안내한다", () => {
    localStorage.setItem("sssok:browser-entry-web:ABCDEF23", "1");
    renderAt("/rooms/ZZZZZZZZ/gallery");
    expect(screen.getByRole("button", { name: "웹으로 참여하기" })).toBeInTheDocument();
  });

  it("사이트 안에서 방 화면으로 옮겨 가면 안내하지 않는다", async () => {
    const user = userEvent.setup();
    localStorage.setItem("sssok:browser-entry-web:ABCDEF23", "1");
    renderAt("/rooms/ABCDEF23");
    localStorage.clear();
    await user.click(screen.getByRole("link", { name: "갤러리로" }));
    expect(screen.getByText("화면 /rooms/ABCDEF23/gallery")).toBeInTheDocument();
  });

  it("PC 브라우저에서는 안내 없이 바로 보여 준다", () => {
    isMobileBrowserMock.mockReturnValue(false);
    renderAt("/rooms/ABCDEF23/gallery");
    expect(screen.getByText("화면 /rooms/ABCDEF23/gallery")).toBeInTheDocument();
    expect(openInviteAppMock).not.toHaveBeenCalled();
  });

  it("앱 웹뷰 안에서는 안내 없이 바로 보여 준다", () => {
    isAppWebViewMock.mockReturnValue(true);
    renderAt("/rooms/ABCDEF23/gallery");
    expect(screen.getByText("화면 /rooms/ABCDEF23/gallery")).toBeInTheDocument();
    expect(openInviteAppMock).not.toHaveBeenCalled();
  });

  it("방 코드 형식이 아니면 안내하지 않는다", () => {
    renderAt("/rooms/abc/gallery");
    expect(screen.getByText("화면 /rooms/abc/gallery")).toBeInTheDocument();
  });
});
