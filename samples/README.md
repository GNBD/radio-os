# 내장 샘플 이미지 (샘플 부팅 2)

페이지의 **샘플 부팅 2 (miniradio)** 버튼이 `fetch()` 로 그대로 불러와 16 MB 가상 플래시에 굽는
실기 릴리스 이미지입니다. 빌드 단계가 없으므로(`netlify.toml` 의 `publish = "."`) 이 폴더가
사이트에 정적 파일로 함께 배포됩니다.

| 파일 | 플래시 오프셋 | 크기 | SHA-256 |
|---|---|---|---|
| `GNBD_miniradio_1.2.33_app.bin` | `0x10000` (앱 `factory`) | 1,775,152 B | `07d6211e68476d202d18baef07e91eaed385c288a91b8552dd537ea61c4fd51d` |
| `ats-mini-partitions-v4.bin` | `0x8000` (파티션 테이블) | 3,072 B | `b143c29658b58b6d8681876d40ee89a3914d88aacf7f263151a33c2051f7de1c` |
| `ats-mini-bootloader-v4.bin` | `0x0` (2차 부트로더) | 20,000 B | `3db3ea06624394aa13a9aa319b56e740e62cc607b357883568b459e01f5a0d2b` |
| `ats-mini-recovery-4.3.6.bin` | `0x860000` (`recovery`) 또는 앱 직부팅 | 1,358,352 B | `—` |

- 출처: `GNBD/miniradio` 릴리스 `1.2.33` (`docs/download/`) 와 ATS-Mini V4 부트로더/파티션
  (`docs/download/bm/`). 이 저장소의 저자(@GNBD)가 배포하는 이미지입니다.
- 앱 이미지는 `0xE9` 로 시작하는 ESP-IDF 애플리케이션이고, 파티션 테이블은 `0xAA50` 매직으로
  시작합니다. `tests/ui-smoke.mjs` 가 두 매직과 파일 크기를 확인합니다.
- 부팅은 `loadFlashSlots({ boot: 'app', provision: true })` — 앱 직부팅 + 설정 마법사를 마친
  기기의 `settings`(NVS) 파티션을 함께 씁니다. 부트로더는 플래시 맵을 실기와 같게 두기 위해
  `0x0` 에 함께 기록합니다(부트로더부터 실행하려면 UI 의 부팅 방식을 바꾸면 됩니다).
- 실기 이미지는 첫 화면(스플래시)까지 약 1,700만 명령, 라디오 화면까지 약 3,000만 명령이 듭니다.
  브라우저에서는 10~40초 걸리므로 상태줄과 화면 아래 진행 막대가 명령 수·단계·경과 시간을 보여 줍니다.

- `ats-mini-recovery-4.3.6.bin`(DBFM 리커버리)은 **Arduino-ESP32 3.3.12 + IDF 5.5.5** 스케치라
  콘솔이 USB Serial/JTAG(0x60038000)이고 `setup()`이 코어 1의 `loopTask`에서 돕니다. 앱 직부팅으로
  부팅 화면(`DBFM` / `Current slot: App0` / `v4.3.6 (DES)`)까지 그립니다 — `tests/stage24.mjs`.
