import type { RenderResult } from "@testing-library/react";
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render as testingRender, screen } from "@testing-library/react";

import type { GalleryItem, MediaItem } from "@/entities/media";
import { GalleryMediaCard } from "./GalleryMediaCard";

const media: MediaItem = {
  mediaId: 1,
  type: "IMAGE",
  fileName: "photo.jpg",
  mimeType: "image/jpeg",
  size: 100,
  thumbnailUrl: "https://cdn.example.com/photo-thumbnail.jpg",
  displayUrl: "https://cdn.example.com/photo.jpg",
  width: 100,
  height: 100,
  duration: null,
  folderIds: [10],
  uploaderId: 1,
  uploaderName: "사용자",
  status: "READY",
  uploadedAt: "2026-09-28T00:00:00Z",
  likeCount: 7,
  likedByMe: true,
};

const localItem: GalleryItem = {
  type: "local",
  mediaId: media.mediaId,
  file: new File(["photo"], media.fileName, { type: media.mimeType }),
  folderIds: media.folderIds,
};

const serverItem: GalleryItem = {
  type: "server",
  mediaId: media.mediaId,
  media,
  folderIds: media.folderIds,
};

const render = (
  ui: ReactNode,
): RenderResult<typeof import("@testing-library/dom/types/queries"), HTMLElement, HTMLElement> => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );

  return testingRender(ui, { wrapper: Wrapper });
};

describe("GalleryMediaCard", () => {
  it("목록에서 받은 좋아요 수와 상태를 표시한다", () => {
    render(
      <GalleryMediaCard
        item={serverItem}
        roomId={1}
        userId={2}
        token="token"
        isSelected={false}
        onToggle={jest.fn()}
      />,
    );

    const likeButton = screen.getByRole("button", { name: "photo.jpg 좋아요 취소" });
    expect(likeButton).toHaveAttribute("aria-pressed", "true");
    expect(likeButton).toHaveTextContent("7");
  });

  it("업로드 중인 로컬 아이템에는 좋아요 버튼을 표시하지 않는다", () => {
    const localVideoItem: GalleryItem = {
      ...localItem,
      file: new File(["video"], "video.mp4", { type: "video/mp4" }),
    };

    render(
      <GalleryMediaCard
        item={localVideoItem}
        roomId={1}
        userId={1}
        token="token"
        isSelected={false}
        onToggle={jest.fn()}
      />,
    );

    expect(screen.queryByRole("button", { name: /좋아요/ })).not.toBeInTheDocument();
  });

  it("처리 중 사진은 원본 displayUrl 을 받지 않고 로딩 칸으로 표시한다", () => {
    const processingItem: GalleryItem = {
      type: "server",
      mediaId: media.mediaId,
      media: {
        ...media,
        thumbnailUrl: null,
        width: null,
        height: null,
        status: "PROCESSING",
      },
      folderIds: media.folderIds,
    };

    render(
      <GalleryMediaCard
        item={processingItem}
        roomId={1}
        userId={2}
        token="token"
        isSelected={false}
        onToggle={jest.fn()}
      />,
    );

    expect(screen.getByLabelText("미디어 미리보기 생성 중")).toHaveTextContent("사진 준비 중");
    expect(screen.queryByRole("img", { name: media.fileName })).not.toBeInTheDocument();
  });

  it("처리 중인 영상 칸에는 영상 준비 중이라고 적는다", () => {
    render(
      <GalleryMediaCard
        item={{
          ...serverItem,
          media: {
            ...media,
            type: "VIDEO",
            mimeType: "video/mp4",
            thumbnailUrl: null,
            width: null,
            height: null,
            status: "PROCESSING",
          },
        }}
        roomId={1}
        userId={2}
        token="token"
        isSelected={false}
        onToggle={jest.fn()}
      />,
    );

    expect(screen.getByLabelText("미디어 미리보기 생성 중")).toHaveTextContent("영상 준비 중");
  });

  it("처리 중이던 카드는 썸네일을 미리 받은 뒤 같은 카드에서 이미지로 바뀐다", () => {
    const originalImage = globalThis.Image;
    const thumbnailImage: { onload: (() => void) | null; src: string } = {
      onload: null,
      src: "",
    };

    class MockImage {
      get src() {
        return thumbnailImage.src;
      }

      set src(value: string) {
        thumbnailImage.src = value;
      }

      get onload() {
        return thumbnailImage.onload;
      }

      set onload(handler: (() => void) | null) {
        thumbnailImage.onload = handler;
      }
    }

    Object.defineProperty(globalThis, "Image", { configurable: true, value: MockImage });

    const processingItem: GalleryItem = {
      ...serverItem,
      media: { ...media, thumbnailUrl: null, width: null, height: null, status: "PROCESSING" },
    };
    const { rerender, container } = render(
      <GalleryMediaCard
        item={processingItem}
        roomId={1}
        userId={1}
        token="token"
        isSelected={false}
        onToggle={jest.fn()}
      />,
    );
    const card = container.querySelector('[data-media-id="1"]');

    rerender(
      <GalleryMediaCard
        item={serverItem}
        roomId={1}
        userId={1}
        token="token"
        isSelected={false}
        onToggle={jest.fn()}
      />,
    );

    expect(thumbnailImage.src).toBe(media.thumbnailUrl);
    expect(screen.getByLabelText("미디어 미리보기 생성 중")).toBeInTheDocument();

    act(() => thumbnailImage.onload?.());

    expect(container.querySelector('[data-media-id="1"]')).toBe(card);
    expect(screen.getByRole("img", { name: media.fileName })).toHaveAttribute(
      "src",
      media.thumbnailUrl,
    );

    Object.defineProperty(globalThis, "Image", { configurable: true, value: originalImage });
  });

  it("이미 썸네일을 보여 주던 카드는 URL이 갱신돼도 미리 받지 않고 src만 바꾼다", () => {
    const originalImage = globalThis.Image;
    const imageConstructor = jest.fn();

    class MockImage {
      src = "";
      onload: (() => void) | null = null;

      constructor() {
        imageConstructor();
      }
    }

    Object.defineProperty(globalThis, "Image", { configurable: true, value: MockImage });

    const refreshedUrl = "https://cdn.example.com/photo-thumbnail.jpg?signature=refreshed";
    const { rerender } = render(
      <GalleryMediaCard
        item={serverItem}
        roomId={1}
        userId={1}
        token="token"
        isSelected={false}
        onToggle={jest.fn()}
      />,
    );
    const thumbnail = screen.getByRole("img", { name: media.fileName });

    rerender(
      <GalleryMediaCard
        item={{ ...serverItem, media: { ...media, thumbnailUrl: refreshedUrl } }}
        roomId={1}
        userId={1}
        token="token"
        isSelected={false}
        onToggle={jest.fn()}
      />,
    );

    expect(imageConstructor).not.toHaveBeenCalled();
    expect(screen.getByRole("img", { name: media.fileName })).toBe(thumbnail);
    expect(thumbnail).toHaveAttribute("src", refreshedUrl);
    expect(thumbnail).toHaveAttribute("loading", "lazy");

    Object.defineProperty(globalThis, "Image", { configurable: true, value: originalImage });
  });

  it("서버 썸네일이 준비될 때까지 같은 카드에서 로컬 미리보기를 유지한다", () => {
    const originalImage = globalThis.Image;
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    const thumbnailImage: { onload: (() => void) | null } = { onload: null };

    class MockImage {
      src = "";

      get onload() {
        return thumbnailImage.onload;
      }

      set onload(handler: (() => void) | null) {
        thumbnailImage.onload = handler;
      }
    }

    Object.defineProperty(globalThis, "Image", { configurable: true, value: MockImage });
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: jest.fn(() => "blob:local-preview"),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: jest.fn(),
    });

    const { rerender, unmount } = render(
      <GalleryMediaCard
        item={localItem}
        roomId={1}
        userId={1}
        token="token"
        isSelected={false}
        onToggle={jest.fn()}
      />,
    );
    const preview = screen.getByRole("img", { name: media.fileName });

    rerender(
      <GalleryMediaCard
        item={serverItem}
        roomId={1}
        userId={1}
        token="token"
        isSelected={false}
        onToggle={jest.fn()}
      />,
    );

    expect(screen.getByRole("img", { name: media.fileName })).toBe(preview);
    expect(preview).toHaveAttribute("src", "blob:local-preview");

    act(() => thumbnailImage.onload?.());

    expect(screen.getByRole("img", { name: media.fileName })).toBe(preview);
    expect(preview).toHaveAttribute("src", media.thumbnailUrl);

    unmount();
    Object.defineProperty(globalThis, "Image", { configurable: true, value: originalImage });
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: originalCreateObjectURL,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: originalRevokeObjectURL,
    });
  });
});

it("목록은 로컬 썸네일을 사용하고 실패 시 원본으로 대체하며 URL을 정리한다", () => {
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const blob = new Blob(["small"], { type: "image/webp" });
  const create = jest.fn((value) => (value === blob ? "blob:thumbnail" : "blob:original"));
  const revoke = jest.fn();
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: create });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revoke });
  try {
    const { unmount } = render(
      <GalleryMediaCard
        item={{ ...localItem, previewBlob: blob }}
        roomId={1}
        userId={1}
        token="token"
        isSelected={false}
        onToggle={jest.fn()}
      />,
    );
    const image = screen.getByRole("img", { name: "photo.jpg" });
    expect(image).toHaveAttribute("src", "blob:thumbnail");
    fireEvent.error(image);
    expect(image).toHaveAttribute("src", "blob:original");
    expect(revoke).toHaveBeenCalledWith("blob:thumbnail");
    unmount();
    expect(revoke).toHaveBeenCalledWith("blob:original");
  } finally {
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: originalCreate });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: originalRevoke });
  }
});
