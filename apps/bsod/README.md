# bsod — 블루스크린 (BSOD)

## 역할

커널 패닉이나 태스크 크래시가 났을 때, 화면이 그냥 멈추는 대신 **파란 화면**에
원인을 보여 준다.

```
:(  Radio OS에 문제가 발생했습니다
    STOP CODE : 0x0000000F
    APP       : wasm_runner / scanner.wasm
    MESSAGE   : unhandled exception
    재부팅까지 3초 · 버튼을 누르면 안전모드
```

## 구성

- `bsod.h` — `bsod_show(stop_code, app, message)` 하나가 공개 API다.
- `bsod.c` — 지금은 콘솔(시리얼)에만 출력하는 스텁. 2단계에서 LVGL 파란 화면으로 그린다.

## 훅 지점 (확인 필요)

NuttX에서 fatal exception을 잡는 경로는 보드/아키텍처 설정에 따라 다르다.
ESP32-S3에서 실제로 불리는 훅(`board_crashdump` 계열, 태스크 종료 상태 등)을 2단계에서
확인한 뒤 연결한다. **확인 전에는 "패닉을 잡는다"고 단정하지 않는다.**

## 한계 (미리 적어 둔다)

커널이 완전히 죽어 LVGL 태스크도 못 도는 상황에서는 예쁜 화면을 그릴 수 없다.
그때의 최종 수단은 시리얼 로그다. BSOD는 "LVGL이 아직 살아 있는 실패"를 잘 보여 주는 것이
1차 목표다.
