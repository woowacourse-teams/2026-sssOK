import { FiLink } from "react-icons/fi";
import { FaApple, FaGooglePlay } from "react-icons/fa";

import mascot from "@/shared/assets/mascot-invite.png";
import { Badge } from "@/shared/ui/badge";
import { Button } from "@/shared/ui/button";
import { Stack } from "@/shared/ui/stack";
import {
  Actions,
  Content,
  Description,
  Image,
  InstallLabel,
  Page,
  RetryApp,
  RetryAppButton,
  StoreLinks,
  StoreLink,
  Title,
} from "./BrowserEntryPage.styles";

interface BrowserEntryViewProps {
  onOpenApp: () => void;
  onContinueWeb: () => void;
}

export const BrowserEntryView = ({ onOpenApp, onContinueWeb }: BrowserEntryViewProps) => (
  <Page>
    <Content>
      <Image src={mascot} alt="초대 링크를 안내하는 쏙 캐릭터" />
      <Stack gap={8} align="center">
        <Title>쏙 방에 초대됐어요</Title>
        <Description>{"앱이나 웹에서 참여하고\n함께한 사진을 모아보세요"}</Description>
      </Stack>
    </Content>
    <Actions>
      <InstallLabel>
        <Badge variant="soft">추천</Badge>앱으로 더 편하게 이용해 보세요
      </InstallLabel>
      <StoreLinks>
        <StoreLink href="https://play.google.com/store/apps/details?id=com.ssssok.app&pcampaignid=web_share">
          <FaGooglePlay aria-hidden="true" />
          Google Play
        </StoreLink>
        <StoreLink href="https://apps.apple.com/kr/app/%EC%8F%99-%ED%95%A8%EA%BB%98-%EB%AA%A8%EC%9C%BC%EB%8A%94-%EC%82%AC%EC%A7%84/id6828711923">
          <FaApple aria-hidden="true" />
          App Store
        </StoreLink>
      </StoreLinks>
      <Button variant="primary" size="lg" onClick={onContinueWeb}>
        <FiLink aria-hidden="true" />
        웹으로 참여하기
      </Button>
      {/* 자동 열기 팝업을 취소했거나 놓친 사람도 다시 앱으로 갈 수 있게 둔다 */}
      <RetryApp>
        앱이 열리지 않았나요?
        <RetryAppButton type="button" onClick={onOpenApp}>
          다시 열기
        </RetryAppButton>
      </RetryApp>
    </Actions>
  </Page>
);
