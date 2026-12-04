# Radio OS

ESP32-S3 (**ATS-Mini N16R8**) 위에서 돌아가는 **다기능 스마트 미니 라디오 OS**.
바닥은 **Apache NuttX**를 쓰고, 그 위에 라디오 데몬 · 홈 런처 · 테마 관리 · 앱(WASM) 로더를 얹는다.

> **상태: 초기 스캐폴딩.** 이 저장소에는 아직 동작하는 코드가 없다.
> NuttX 빌드·부팅은 확인되지 않았고, `apps/` 아래 `.c` 파일은 전부 `TODO` 스텁이다.
> 각 단계는 "완료 기준"을 실제로 확인한 뒤에만 체크한다.

## 핵심 원칙

1. **필요한 것만 쓰는 모듈형 구조**
   OS 코어에는 라디오·화면·파일시스템·통신만 남기고, 스캐너·디코더·시계 같은 기능은
   LittleFS에 올리는 앱(`/mnt/lfs/apps/*.wasm`)으로 분리한다. 안 쓰는 기능은 지우면 된다.

2. **펌웨어 재빌드 없는 유저 커스터마이징**
   색상·폰트·홈 화면 배치·버튼 동작은 `/mnt/lfs/theme.json`과 설정 파일로 바꾼다.
   테마를 갈아 끼우는 데 `make`도, 시리얼 케이블도 필요 없게 만드는 것이 목표다.

3. **예쁜 LVGL UI + BSOD**
   작은 화면에서도 카드형 UI·애니메이션·커스텀 폰트가 매끄럽게 돌아가야 한다.
   커널 패닉/크래시에서는 화면이 멈추는 대신 **BSOD(블루스크린)**에 원인·앱 이름·에러 코드와
   재부팅/안전모드 안내를 띄운다.

## 개발 로드맵

| 단계 | 목표 | 완료 기준 | 상태 |
| --- | --- | --- | --- |
| **1** | `nsh>` 시리얼 부팅 | NuttX `nuttx.bin`을 올려 `nsh>` 프롬프트가 뜨고 `uname -a`가 xtensa esp32s3로 나옴 (DBFM OTA 슬롯 호환은 별도 검증 — `docs/decisions.md` D5) | ☐ |
| **2** | LVGL UI + 인코더/버튼 + BSOD | LCD에 LVGL 화면이 뜨고, 엔코더 회전·버튼 입력이 화면에 반영됨. 의도적 크래시에서 BSOD가 뜸 | ☐ |
| **3** | `radiod` + SI4732 + 앱 로더 | `/dev/i2c0`로 SI4732를 제어해 주파수/모드/볼륨이 동작하고, LittleFS의 `.wasm` 앱을 WAMR이 실행함 | ☐ |
| **4** | BLE / Wi-Fi 확장 | BLE 2M PHY로 폰 앱(`miniradio-app`)과 주파수 제어·파일 전송, Wi-Fi 웹라디오 추가 | ☐ |

각 단계의 상세와 위험 요소는 [`docs/architecture.md`](docs/architecture.md),
설계 선택의 근거는 [`docs/decisions.md`](docs/decisions.md)에 있다.

## 저장소 구조

```
radio-os/
├─ docs/
│  ├─ architecture.md      계층 구조, 부팅 흐름, DBFM OTA 호환 주의점, 하드웨어 확인 목록
│  ├─ build-windows.md     윈도우(WSL2/Docker) 빌드 → USB 플래시 → 115200 nsh> 확인
│  └─ decisions.md         설계 결정과 그 근거 (NuttX 선택, WASM 앱, LittleFS 등)
├─ apps/                   NuttX 빌트인 앱 스켈레톤 (Makefile + Kconfig + 스텁 C)
│  ├─ radiod/              라디오 데몬: SI4732를 붙들고 주파수·모드·볼륨·RDS 유지
│  ├─ launcher/            LVGL 홈 런처: 앱 아이콘·테마·상태바
│  ├─ bsod/                패닉/크래시 시 블루스크린
│  └─ wasm_runner/         LittleFS의 .wasm 앱을 WAMR로 실행
├─ scripts/
│  ├─ setup-wsl.sh         WSL2/리눅스에 NuttX + nuttx-apps + 툴체인 세팅
│  ├─ build.sh             esp32s3-devkit:nsh 구성 → nuttx.bin 빌드
│  └─ flash.sh             esptool 백업/굽기/모니터
├─ Dockerfile              Ubuntu 기반 빌드 이미지 (툴체인 + 필수 패키지)
├─ boards/ats-mini-s3/     보드 스펙과 핀맵 템플릿
├─ fs_skeleton/            LittleFS에 그대로 넣을 초기 파일 (theme.json 등)
└─ .gitignore
```

NuttX 소스는 이 저장소에 넣지 않는다(서브모듈도 아님). `scripts/setup-wsl.sh`가
`~/nuttx-workspace`에 `nuttx` + `nuttx-apps`를 클론한다.

## 빌드 환경

윈도우 PC에서 **WSL2 Ubuntu** 또는 **Docker Desktop**으로 빌드하고, USB 굽기는 윈도우
네이티브 `esptool`로 한다. 단계별 안내: **[`docs/build-windows.md`](docs/build-windows.md)**

```bash
bash scripts/setup-wsl.sh
source ~/nuttx-workspace/env.sh
bash scripts/build.sh
```

- 툴체인: Espressif `xtensa-esp-elf` (NuttX CI가 쓰는 GCC 14.2.0 계열)
- `scripts/build.sh` 기본 구성은 `esp32s3-devkit:nsh` — ATS-Mini 전용 보드 설정은 1단계에서 핀맵 확정 후 추가
- 소스·툴체인·산출물 합쳐 대략 3GB 내외 (WSL을 새로 깔면 4~5GB 여유)

> ⚠️ NuttX simple boot는 이미지를 플래시 **0x0**에 씁니다. 기존 ESP-IDF 부트로더/DBFM이
> 덮어써지므로 전체 플래시 백업이 먼저입니다. 경고와 절차는 `docs/build-windows.md` 상단.

## 하드웨어

ATS-Mini (ESP32-S3 N16R8, 16MB Flash, 8MB OPI PSRAM) 기준.
핀맵과 오디오 배선은 아직 확정되지 않았다 → [`boards/ats-mini-s3/README.md`](boards/ats-mini-s3/README.md)

## 라이선스

미정 (TBD).
