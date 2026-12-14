import { act, renderHook } from "@testing-library/react";

import { useOnlineStatus } from "./useOnlineStatus";

describe("useOnlineStatus", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const setOnline = (online: boolean): void => {
    jest.spyOn(navigator, "onLine", "get").mockReturnValue(online);
  };

  it("오프라인·온라인 이벤트를 따라 바뀐다", () => {
    setOnline(true);
    const { result } = renderHook(() => useOnlineStatus());
    expect(result.current).toBe(true);

    act(() => {
      setOnline(false);
      window.dispatchEvent(new Event("offline"));
    });
    expect(result.current).toBe(false);

    act(() => {
      setOnline(true);
      window.dispatchEvent(new Event("online"));
    });
    expect(result.current).toBe(true);
  });
});
