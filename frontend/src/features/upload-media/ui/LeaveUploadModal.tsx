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

export interface LeaveUploadModalProps {
  /** 아직 다 못 올린 장수 */
  remainingCount: number;
  onStay: () => void;
  onLeave: () => void;
}

/**
 * 업로드 중에 갤러리를 벗어나려 할 때 묻는다 (#947).
 *
 * 나가면 진행 중인 전송이 끊긴다. 이미 올라간 사진은 그대로 등록되고, 못 올린 장수는 기억해
 * 뒀다가 돌아왔을 때 다시 올리라고 권한다 — 그래서 "사라진다" 가 아니라 "다시 올릴 수 있다" 고 말한다.
 * 바깥을 누르면 머무는 쪽으로 닫는다. 실수로 닫았는데 업로드가 끊기면 안 된다.
 */
export const LeaveUploadModal = ({ remainingCount, onStay, onLeave }: LeaveUploadModalProps) => {
  const titleId = useId();
  const descriptionId = useId();

  return (
    <Modal onClose={onStay} showClose={false} labelledBy={titleId} describedBy={descriptionId}>
      <Content>
        <Title id={titleId}>아직 사진을 올리는 중이에요</Title>
        <Description id={descriptionId}>
          지금 나가면 남은 {remainingCount}장은 올라가지 않아요.
          <br />
          갤러리에 돌아오면 다시 올릴 수 있어요.
        </Description>
        <Actions>
          <CloseAction variant="default" size="sm" onClick={onLeave}>
            나가기
          </CloseAction>
          <PrimaryAction variant="primary" size="sm" onClick={onStay}>
            계속 올리기
          </PrimaryAction>
        </Actions>
      </Content>
    </Modal>
  );
};
