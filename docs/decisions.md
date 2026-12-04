# 설계 결정과 근거

작게 기록해 두는 ADR 목록. "결정"은 확정, "가정"은 아직 검증되지 않은 전제다.

## D1. OS 바닥은 Apache NuttX (확정)

**결정**: ESP32-S3 위에서 FreeRTOS 대신 **Apache NuttX**를 쓴다.
(2026-12-05 성진님이 후보 3개 중 1번 NuttX 선택)

**검토한 대안과 탈락 이유**

| 대안 | 탈락/보류 이유 |
| --- | --- |
| noMMU 리눅스 (uClinux 계열) | ESP32-S3는 MMU가 없고 SRAM 512KB + PSRAM 8MB뿐. 커널이 PSRAM을 대부분 먹어 LCD·I2C·오디오·Wi-Fi를 올릴 여유가 없음. "셸에서 명령 몇 개" 수준 |
| ESP-IDF 최소 코어 + 자체 OS 레이어 | 완성도는 가장 빠르지만 "OS를 처음부터 만든다"는 목적과 다름. 나중에 필요하면 이 경로의 코드(드라이버)는 참고 가능 |
| 완전 베어메탈(자체 스케줄러) | ESP32-S3의 Wi-Fi 드라이버가 FreeRTOS에 묶여 있어 Wi-Fi를 포기해야 함 |

**NuttX를 고른 근거**: `/dev/i2c0`·`/dev/spi0`·`/dev/fb0` 같은 디바이스 파일, `nsh` 셸,
`menuconfig`, 커널/앱 분리 — 리눅스와 같은 구조를 MCU에서 쓸 수 있고 ESP32-S3 공식 포팅이 있다.

## D2. 앱은 LittleFS + WASM(WAMR) (확정)

**결정**: 사용자 앱은 `/mnt/lfs/apps/*.wasm`으로 두고 WAMR로 실행한다. NuttX의 `.elf` 동적
로딩은 ESP32-S3의 IRAM/PSRAM 제약 때문에 까다로워 기본 경로로 쓰지 않는다.
(런타임 후보는 WAMR과 toywasm — 위 "확인된 사실" 참고)

**남는 위험**: WAMR의 ESP32-S3/NuttX 조합에서 실제로 어느 정도 크기·속도의 앱이 도는지는
3단계에서 실측해야 한다. `.wasm`이 무거워지면 해석기(interpreter) 모드로만 돌아간다.

**확인된 사실(2026-12-05)**: NuttX 쪽에는 `nuttx-apps`의 WASM 인터프리터 **toywasm**이 있고,
`esp32s3-devkit` 보드 설정에도 `toywasm` 구성이 있다. 즉 WASM 실행 경로는 WAMR 외에
toywasm도 후보이며, 3단계에서 둘 중 무엇을 쓸지(크기·속도·API) 실측으로 고른다.

## D3. 저장소는 SD가 아니라 LittleFS (확정)

**결정**: 사용자 확인("SD는 구조적으로 불가능하고 남는 littlefs")에 따라 LittleFS를 쓴다.
`.wasm` 한 개가 보통 수십~100KB라 16MB 플래시의 1~2MB면 앱 여러 개가 들어간다.

## D4. BSOD (확정, 구현 방식 미정)

커널 패닉/크래시 시 파란 화면에 STOP 코드·원인 앱·재부팅/안전모드 안내를 띄운다.
NuttX의 어느 훅(`board_crashdump` 계열)이 ESP32-S3에서 실제로 불리는지는 2단계에서 확인.
LVGL이 죽은 상황에서는 시리얼 로그가 최종 수단이라는 전제를 유지한다.

## D5. DBFM 듀얼부트 (목표, 미검증 — 중요)

목표는 DBFM(`ats-mini-dualboot`)이 관리하는 OTA 슬롯 한쪽에 Radio OS를 넣고 기존
펌웨어와 번갈아 부팅하는 것. **다만 NuttX 문서를 확인한 결과 그냥 되는 일이 아니다:**

- NuttX ESP32-S3의 기본 부팅은 **Simple Boot**다. 외부 2nd-stage 부트로더 없이
  `nuttx.bin`을 플래시 **0x0000**에 올려 ROM 부트로더가 직접 실행한다.
- 선택적으로 `make bootloader`를 쓰면 **MCUboot** 기반 2nd-stage가 만들어지는데, 이는
  ESP-IDF 부트로더와 다른 물건이고 파티션 레이아웃도 MCUboot 기준이다.
- DBFM의 OTA 슬롯은 **ESP-IDF 앱 이미지**(ESP-IDF 2nd-stage 부트로더가 띄우는 것)를 넣는 자리다.

즉 "NuttX 산출물을 DBFM 슬롯에 그대로 넣으면 듀얼부트"는 **문서화된 기본 경로가 아니다.**

**확인된 사실(2026-12-05)**: `esp32s3-devkit` 보드 설정에 `nsh`(simple boot)와
`mcuboot_nsh`(MCUboot 2nd-stage) 두 구성이 실제로 존재한다. 둘 다 ESP-IDF 앱 이미지를
만드는 구성은 아니다. 보조 구성으로 `i2c`, `i2schar`, `spi`, `sotest`, `wifi`, `ble`도 있어
3단계 하드웨어 확인에 참고할 수 있다.
1단계에서 다음 순서로 확인한다.

1. 먼저 **Simple Boot로 0x0에 플래시**해 `nsh>`가 뜨는지만 확인한다. (이때 ESP-IDF
   2nd-stage 부트로더와 DBFM이 지워지므로 **플래시 전체 백업 필수**, 복구 이미지 준비)
2. 듀얼부트가 꼭 필요하면 (a) NuttX를 ESP-IDF 앱 이미지 포맷으로 만드는 방법이 있는지
   소스/커뮤니티 확인, (b) MCUboot 기반으로 양쪽을 통일하는 방법, (c) DBFM 쪽에
   NuttX 전용 슬롯을 추가하는 방법을 비교한다. **어느 것도 확정 전에는 "호환된다"고 쓰지 않는다.**

## D6. 빌드는 윈도우 + WSL2/Docker (확정)

NuttX는 리눅스식 `make`/`menuconfig` 빌드라 윈도우에서는 WSL2 Ubuntu 또는 Docker를 쓴다.
툴체인은 NuttX CI가 쓰는 Espressif `xtensa-esp-elf`(GCC 14.2.0)를 그대로 쓴다.
플래싱은 WSL의 USB 패스스루(`usbipd-win`)가 번거로우므로 **윈도우 네이티브 `esptool`**로
COM 포트에 굽는 쪽을 기본 안내로 한다.

## 열린 질문

- SI4732·LCD·엔코더 핀맵, S3로 들어오는 오디오 경로 (하드웨어 실물 확인)
- 앱 매니페스트(`apps/*.json`) 형식, 설정 파일 스키마
- 안전모드 진입·복귀 규칙
- `theme.json` 스키마 확정 (초안은 `fs_skeleton/theme.json`)
- DBFM 듀얼부트 방식 (D5)
