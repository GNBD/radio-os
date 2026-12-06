# 구조 — 칩 · 보드 · SoC · 주변장치

이 문서는 `radio-os` 에뮬레이터가 어떤 층으로 나뉘어 있고, `.bin` 한 개가 화면 픽셀이
되기까지 데이터가 어디를 지나는지 정리합니다. 각 층의 계약(contract)은
`tests/profiles.mjs`가 검사합니다.

```
index.html + src/main.js            ← 브라우저 UI (글루)
        │  loadBinary / loadFlashSlots / run
        ▼
src/soc/esp32s3.js                  ← SoC: 버스·메모리·MMIO·플래시·인터럽트·ROM HLE
        │  profile 주입                     │
        ├──────────────┐                    │
        ▼              ▼                    ▼
src/chips/esp32s3/profile.js   src/boards/ats-mini.js   src/peripherals/*
(칩: 주소·기능 플래그)          (보드: 핀·부품 배선)      (ST7789, SI4732, LCD_CAM,
                                                        GPIO, UART, I2C, SPI, 무선)
        │
        ▼
src/cpu/xtensa.js                   ← Xtensa LX7 명령 해석기 (16/24비트)
src/soc/image.js                    ← ESP 이미지 / 파티션 테이블 파서
```

## 1. 층별 책임

| 층 | 파일 | 아는 것 | 모르는 것 |
|---|---|---|---|
| 칩 프로필 | `src/chips/esp32s3/profile.js` | 메모리 맵(DRAM/IRAM/ROM/DROM/IROM/PSRAM/RTC), 주변장치 베이스 주소, 코어 수, `caps`(병렬 LCD 유무 등), ROM 심볼 테이블 | 어떤 보드에 꽂혔는지, 패널/라디오 종류 |
| 보드 프로필 | `src/boards/ats-mini.js` | 핀맵(I2C·LCD 8080·엔코더·전원), 부품(`display: st7789/i80`, `radio: si4732`), 프리셋 이름 | 주소 공간, CPU 동작 |
| SoC | `src/soc/esp32s3.js` | 버스 디코드, DRAM/PSRAM/RTC/플래시 윈도우, MMU 테이블, 캐시 컨트롤러, 인터럽트 매트릭스, MMIO 블록, ROM HLE 스텁, 플래시 슬롯 로더 | UI, 렌더링 |
| CPU | `src/cpu/xtensa.js` | 명령 디코드/실행, 윈도우 레지스터, `LOOP`, 트랩 | 메모리 맵(버스에 위임) |
| 주변장치 | `src/peripherals/*` | ST7789 명령 파서·프레임버퍼, SI4732 I2C 상태 머신, LCD_CAM+GDMA, 가상 Wi-Fi/BLE, Web Audio | CPU 내부 |

핵심 규칙: **SoC는 패널도 라디오도 직접 만들지 않습니다.** 보드 프로필이
`parts.display.driver = 'st7789'` 처럼 선언하면 SoC가 그 드라이버만 인스턴스화하고,
선언에 없는 드라이버는 보드 오류로 throw 합니다. 덕분에 같은 SoC로 LilyGO T-Embed
같은 다른 배선의 보드를 얹을 수 있습니다.

## 2. 부팅 경로 두 가지

### (a) 앱 직부팅 (`boot: 'app'`)

플래시에 앱 이미지를 쓰고, **부트로더가 만들어 두었을 상태를 시드**합니다.

1. `parseImage()`로 헤더·세그먼트·체크섬 확인.
2. DROM/IROM 세그먼트마다 64 KiB 페이지 단위로 `mmuTable` 엔트리를 채움
   (physical page 번호, valid 비트).
3. DRAM/IRAM 세그먼트는 버스를 통해 실제 RAM에 기록.
4. `cpu.reset(entry)` — 앱 entry로 점프.

부트로더·ROM이 하는 일을 건너뛰므로 빠르고 결정적입니다. 4~5단계의 실기
펌웨어 추적은 모두 이 경로입니다.

### (b) 2차 부트로더부터 (`boot: 'bootloader'`)

1. 플래시 `0x0`의 이미지 헤더를 읽어(RAM 세그먼트만) RAM에 적재하고 그 entry로 점프
   — Mask ROM이 하는 로더 역할만 에뮬레이터가 대신합니다.
2. 이후는 **실제 부트로더 코드**가 실행됩니다: 플래시 탐지(JEDEC `0x9F`, SFDP `0x5A`),
   파티션 테이블 스캔, MMU 페이지 매핑, 앱 체크섬 검증, 앱 entry 점프.
3. MMU 테이블은 비어 있는 상태로 시작합니다(실리콘과 동일).

## 3. 메모리 · 플래시

- **플래시**: 16 MB `Uint8Array`, 초기값 `0xFF`. 지우기는 배열 전체를 `0xFF`로.
- **가상 주소 → 물리**:
  - `0x3FC88000..0x3FD00000` 내부 DRAM (SRAM alias 포함, `sramOffset()`가 계산)
  - `0x3C000000..` DROM 윈도우, `0x42000000..` IROM 윈도우 → MMU 엔트리를 보고
    플래시 또는 PSRAM에서 읽기(쓰기는 PSRAM 매핑일 때만)
  - `0x3C1A0000..` PSRAM 8 MB (OPI 모델), `0x600FE000..` RTC fast RAM
  - `0x60000000..0x60100000` MMIO (블록별 모델 또는 일반 레지스터 뱅크)
- **MMU**: `mmuTable[1024]` — D-bus 0..511, I-bus 512..1023.
  `MMU_ENTRY_INVALID = 1<<14`, `MMU_ENTRY_PSRAM = 1<<15`.

## 4. SPI 플래시 경로 (중요)

플래시를 읽는 방법이 **두 가지**입니다.

1. **메모리 맵 읽기** — MMU가 매핑된 뒤 `0x3C…`/`0x42…` 윈도우에서 읽기. 앱 코드가
   쓰는 경로.
2. **USR 명령 엔진** — MMU 매핑 전(ROM·2차 부트로더·`spi_flash` 드라이버)에 쓰는 경로.
   `SPI_MEM_CMD(0x00)`에 USR 비트를 쓰면 `_spiFlashCommand()`가 실행됩니다.

```
USER2[7:0]  = 명령 (0x9F JEDEC, 0x5A SFDP, 0x03/0x0B/0xEB… 읽기)
ADDR   (0x04) = 플래시 바이트 주소
MISO_DLEN(0x28) = 받을 비트 수 - 1
→ W0..W15 (0x98…) 에 4바이트씩 빅엔디언으로 채움
```

## 5. 시간과 인터럽트

- `clockCycles` = CPU0 + CPU1 사이클 합. 주변장치는 이 시계를 봅니다.
- `SYSTIMER`는 16 MHz(80 MHz / 5)로 카운트하고, `UNITn_OP.UPDATE`(bit30)를 쓰면
  `VALUE_VALID`(bit29)를 세웁니다. 64비트 값은 `0x40=LO`, `0x44=HI`(unit0).
- 인터럽트는 매트릭스(`intrRegs`) → `pending[core]` → CPU `checkInterrupts()` 순서.
- 두 코어는 64명령 단위로 교차 실행되며, 코어별 pending/PRID를 따로 가집니다.

## 6. 어디를 고치면 무엇이 바뀌나

| 증상 | 보는 곳 |
|---|---|
| 부팅이 특정 폴링에서 멈춤 | `_systimerWrite`, `_rtcCntlWrite`, SPI USR, `plainRegs` 읽기 값 |
| `ILLEGAL 0x…` | `src/cpu/xtensa.js`의 해당 op0/op1/op2 분기, `tests/unit-encoding.mjs`에 케이스 추가 |
| 힙/TLSF가 이상하게 동작 | 먼저 `SSAI`, `SRL/SLL`(SAR), `SALT` 디코드 확인 — 산술이 틀리면 힙이 먼저 깨집니다 |
| 화면이 안 나옴 | `pixelsWritten`, `lcdCam`/`st7789` 모델, 핀맵 `lcd.*` |
| 엔코더가 안 먹음 | `pinmap.encoder.*`, `setGpioInput` 경로, 펌웨어의 디바운스/인터럽트 설정 |
