import { useId } from "react";

import { Modal } from "@/shared/ui/modal";
import {
  Actions,
  CloseAction,
  Content,
  Description,
  PrimaryAction,
  Title,
} from "./FailureDialog.styles";

export interface ReselectUploadModalProps {
  /** 멈춘 장수 */
  remainingCount: number;
  /** 그 판에서 이미 방에 올라간 장수 */
  uploadedCount: number;
  onClose: () => void;
  /** 사진 선택기를 연다. 사용자가 누른 그 자리에서 불러야 브라우저가 선택기를 띄운다. */
  onPick: () => void;
}

/**
 * 멈춘 사진을 이어 올릴 수 없어 직접 다시 골라야 할 때 (#947).
 *
 * 이어 올리기 시간이 지났거나 원본을 기기에 맡기지 못했다. 그러면 할 일이 "버튼 한 번" 에서
 * "사진을 직접 다시 고르기" 로 바뀌는데, 곧장 선택기를 열면 왜 다시 골라야 하는지 모른다.
 * 무엇보다 이미 올라간 사진까지 고르면 같은 사진이 두 장씩 올라간다 — 그것을 고르기 전에 말한다.
 *
 * 이유(시간이 지났다, 공간이 모자랐다)는 적지 않는다. 사용자가 할 일은 어느 쪽이든 같다.
 */
export const ReselectUploadModal = ({
  remainingCount,
  uploadedCount,
  onClose,
  onPick,
}: ReselectUploadModalProps) => {
  const titleId = useId();
  const descriptionId = useId();

  return (
    <Modal onClose={onClose} showClose={false} labelledBy={titleId} describedBy={descriptionId}>
      <Content>
        <Title id={titleId}>사진을 다시 골라 주세요</Title>
        <Description id={descriptionId}>
          멈춘 {remainingCount}장은 이어 올릴 수 없어요.
          {uploadedCount > 0 && (
            <>
              <br />
              이미 올라간 {uploadedCount}장은 빼고 골라 주세요.
            </>
          )}
        </Description>
        <Actions>
          <CloseAction variant="default" size="sm" onClick={onClose}>
            닫기
          </CloseAction>
          <PrimaryAction variant="primary" size="sm" onClick={onPick}>
            사진 고르기
          </PrimaryAction>
        </Actions>
      </Content>
    </Modal>
  );
};
