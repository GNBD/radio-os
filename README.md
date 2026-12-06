# ATS-Mini Web Emulator — stage 1

ATS-Mini(ESP32-S3 + SI4732)를 브라우저에서 흉내내는 에뮬레이터입니다.
순수 ES Modules + Canvas + Web Audio로만 되어 있어 **빌드 도구가 필요 없습니다.**
`index.html`을 정적 서버로 열면 바로 실행됩니다.

- 대상 보드: ATS-Mini V3/V4 (ESP32-S3 N16R8, ST7789 320×170, SI4732)
- 실행되는 것: 실제 `.bin` 안의 **Xtensa LX7 정수 명령어**를 인터프리터가 한 개씩 실행
- 1단계 범위: 부팅(이미지 로드) · CPU · 메모리/플래시 MMU · UART0 · ST7789 · 가상 SI4732 · 가상 Wi-Fi/BLE · 커스텀 핀맵(블록2 마이크/ADC/I2S)

![부팅 화면](docs/screenshot.png)

---

## 1. 바로 실행

```bash
cd radio-os
python3 -m http.server 8000
# 브라우저에서 http://localhost:8000/index.html
```

페이지를 열면 내장 샘플 펌웨어가 자동으로 부팅합니다. 화면 위 **BOOT SAMPLE** 버튼으로 언제든 다시 부팅할 수 있습니다.

### 만든 사람이 쓰는 방법

1. **.bin 올리기** — 기기 아래 영역에 `.bin`을 끌어다 놓거나 `파일 선택`.
   - `merged` 이미지(부트로더 `0x0` + 파티션 테이블 `0x8000` + 앱)는 자동으로 파티션 테이블을 읽어 `factory`/`ota_0` 앱을 찾습니다.
   - 앱 이미지만 있으면 그대로 로드됩니다(오프셋 지정 가능).
2. **엔코더** — 드래그/휠/방향키로 회전(가상 SI4732 주파수 ±0.1 MHz + GPIO A/B 펄스), 클릭은 음소거, 길게 누르면 리셋.
3. **오디오 소스** — FM 방송 / CW / RTTY / SSTV / MP3 중 선택(Web Audio 합성). MP3는 로컬 파일을 고릅니다.
4. **가상 무선** — Wi-Fi 켬/끔·스캔·연결, BLE 켬/끔·광고. 상태는 CPU와 무관한 가상 상태 머신입니다(아래 한계 참고).
5. **커스텀 핀맵 · 블록2** — LCD/I2C/엔코더/오디오(ADC GPIO11 또는 I2S 12·13·14) 핀을 바꾸고 저장하면 가상 주변장치가 그 핀을 따라갑니다(localStorage).

## 2. 지금 실제로 되는 것

| 영역 | 상태 | 근거 |
|---|---|---|
| ESP32-S3 이미지 로더 | ✅ `0xE9` 헤더, 세그먼트, 체크섬, 확장 헤더, appended SHA-256, merged 파티션 테이블 | `tests/boot-test.mjs` |
| Xtensa LX7 CPU | ✅ 정수 명령어 서브셋(24-bit + 16-bit 코드 밀도), 64개 물리 레지스터 윈도우(`CALL0/4/8/12`, `ENTRY`, `RETW`), `LOOP` | 188개 인코딩/디코딩 검사 |
| 메모리 | ✅ IRAM/DRAM(512 KiB alias), RTC slow, DROM `0x3C000000`·IROM `0x42000000` 64 KiB 페이지 MMU, 주변장치 MMIO | — |
| UART0 | ✅ FIFO TX/RX, STATUS, INT 레지스터 | 샘플 부팅 로그 |
| ST7789 | ✅ SPI2 → D/C·CS(GPIO) 기반 명령 파서, CASET/RASET/RAMWR/MADCTL/INVON 등, 320×170 RGB565 프레임버퍼 → Canvas | 54,400픽셀 렌더 |
| SI4732 | ✅ I2C0(주소 0x11/0x63) `POWER_UP`/`GET_REV`/`SET_PROPERTY`/`FM/AM_TUNE_FREQ`/`*_STATUS`/`GET_FREQ` 응답 | 보드에서 리비전·RSSI 읽음 |
| Mask ROM | ⚠️ 주요 함수만 HLE 스텁(`ets_printf`, `uart_tx_one_char`, `Cache_*`, `memcpy`, `atoi` …) | `src/soc/esp32s3.js`의 `ROM_SYMBOLS` |
| Wi-Fi / BLE | ⚠️ 가상 상태 머신(스캔·연결·광고·IP). 실제 드라이버/PHY 없음 | UI 패널 |
| 오디오 | ⚠️ 브라우저 합성음(방송/CW/RTTY/SSTV/MP3). 펌웨어가 만든 PCM이 아님 | `src/peripherals/audio.js` |

### 실제 펌웨어로 확인한 결과 (정직한 범위)

- **내장 샘플 `.bin`**: 유효한 ESP32-S3 앱 이미지(2세그먼트, 체크섬 통과)이며, CPU가 끝까지 실행해 UART 로그 → ST7789 전체 프레임 → SI4732 리비전/RSSI까지 통과합니다. (아래 3절)
- **실기 DBFM 펌웨어** `ats-mini-recovery-4.3.6.bin`(1,358,352 B, 세그먼트 6개, entry `0x40375DB0`): 로더가 파싱하고 IROM/DROM을 MMU로 매핑한 뒤 **실제 명령 60여 개를 실행**(IRAM 진입 + ROM HLE 6회)합니다. 그 뒤 ESP-IDF 초기화가 요구하는 하드웨어(인터럽트·타이머·ROM 내부 동작)에서 멈춥니다. **1단계는 ESP-IDF를 끝까지 부팅하지 않습니다.** 로그에 마지막 PC와 명령을 표시합니다.
  - 이 이미지는 DBFM이 서명 후 헤더를 패치해 appended SHA-256이 원본과 다릅니다(체크섬 바이트는 ESP-IDF 규칙대로 미사용).

## 3. 검증

```bash
node tests/unit-encoding.mjs          # 명령어 인코딩/디코딩 188건
node tests/boot-test.mjs              # 내장 샘플 부팅 (이미지→UART→LCD→SI4732)
node tests/boot-test.mjs path/to/app.bin   # 실제 펌웨어 로드/실행 리포팅(선택)
node tests/ui-smoke.mjs               # DOM 셰임으로 index.html UI 배선 검사
```

`boot-test`가 확인하는 것:

- 이미지 magic/세그먼트/체크섬, entry 적용
- UART0 문자열(`ESP-ROM:esp32s3…`, `[lcd] …`, `SI4732 revision: 800D09…`, `BOOT OK`)
- ST7789: `displayOn`, 54,400픽셀 기록, 색상 다양성/타이틀바/상태 텍스트 픽셀
- SI4732: `powered`, `98.90 MHz`, `GET_REV`·`FM_TUNE_FREQ` I2C 트랜잭션, RSSI > 0
- 미매핑 MMIO 읽기 0회, 프레임 digest 출력(회귀 비교용)

브라우저 없이 화면을 파일로 뽑을 때:

```bash
node tools/frame-dump.mjs frame.ppm   # PPM(320x170) → PNG 변환은 아무 도구나
```

## 4. 구조

```
index.html, styles.css       기기 프레임 + 패널 UI
src/main.js                  UI ↔ 에뮬레이터 연결, 부팅/렌더 루프
src/cpu/xtensa.js            Xtensa LX7 인터프리터 (디코더 + 실행기 + 역어셈블)
src/soc/esp32s3.js           메모리 맵, 플래시/MMU, MMIO, UART/GPIO/SPI/I2C, ROM HLE
src/soc/image.js             ESP32-S3 이미지/파티션 파서
src/peripherals/st7789.js    ST7789 명령 파서 + 프레임버퍼
src/peripherals/si4732.js    SI4732 I2C 슬레이브 모델
src/peripherals/wireless.js  가상 Wi-Fi / BLE 상태 머신
src/peripherals/pinmap.js    V3/V4 프리셋 + 커스텀 핀맵(블록2)
src/peripherals/audio.js     Web Audio 합성(방송/CW/RTTY/SSTV/MP3)
src/tools/asm.js             미니 Xtensa 어셈블러(샘플 펌웨어 생성용)
src/tools/firmware-gen.js    내장 샘플 .bin 생성기
src/tools/splash.js          샘플 부팅 화면 렌더러(호스트 측)
tests/…                      인코딩 코퍼스 + 부팅 테스트 + UI 스모크
tools/frame-dump.mjs         프레임버퍼 → PPM
```

### 레지스터/주소 요약 (구현된 것)

| 주소 | 장치 | 구현 |
|---|---|---|
| `0x6000_0000` | UART0 | FIFO(0x00), INT, CLKDIV(0x14), STATUS(0x1C: RXFIFO_CNT 0..7, TXFIFO_CNT 16..23) |
| `0x6000_4000` | GPIO | OUT/OUT_W1TS/W1TC(0x04/08/0C), OUT1(0x10/14/18), ENABLE(0x20…), IN(0x3C), FUNC_OUT_SEL(0x530+) |
| `0x6002_4000` | SPI2 | CMD.USR(bit24), MS_DLEN(0x1C, 18-bit, 값=비트수-1), USER(0x10), W0..W15(0x98…) |
| `0x6001_3000` | I2C0 | CTR.TRANS_START(bit5), DATA(0x1C), SLAVE_ADDR(0x10), COMD0..(0x58+, opcode[13:11], byte_num[7:0]) |
| `0x6000_8000` 외 | RTC/TIMG/SYSTIMER/I2S/IO_MUX … | 쓰기 보관(무해 통과), 읽기 0 |

ROM 주소는 ESP-IDF `esp32s3.rom.ld`·`esp32s3.rom.libc.ld`의 실제 주소를 사용합니다.
`ets_printf 0x400005d0`, `uart_tx_one_char 0x40000648`, `memset 0x400011e8`, `memcpy 0x400011f4`,
`strlen 0x40001248`, `Cache_Disable_ICache 0x4000186c`, `rtc_get_reset_reason 0x4000057c`,
`spi_flash_read 0x40000b70` 등. 목록에 없는 ROM 주소는 "unknown"으로 0을 돌려주고 로그에 남깁니다.
`src/soc/esp32s3.js`의 `romStubs` 맵에 항목을 추가하면 바로 확장됩니다.

명령 길이는 `op0`(비트 3:0)이 `0x8..0xD`이면 16비트, 그 외는 24비트로 판정합니다(Xtensa ISA 규칙).

## 5. 한계 (1단계에서 하지 않은 것)

- **인터럽트/타이머/DMA 없음** — 폴링 코드는 돌지만 `vTaskDelay`, Wi-Fi 이벤트, LCD DMA는 동작하지 않습니다.
- **ESP-IDF 전체 부팅 불가** — 부트로더/`esp_system` 초기화가 요구하는 클럭·RTC·캐시·ROM 내부 동작을 모델링하지 않았습니다.
- **Xtensa 확장 미구현** — 부동소수점, MAC16, ESP32-S3 벡터(`ee.*`) 명령은 만나면 `Illegal instruction`으로 정지하고 PC/명령/이유를 표시합니다.
- **Wi-Fi/BLE는 드라이버가 아님** — UI가 조작하는 가상 상태 머신이며, 펌웨어는 `0x600A0000` 가상 제어 블록으로 켜고 끌 수만 있습니다.
- **오디오는 합성음** — SI4732/DAC에서 나온 실제 PCM이 아닙니다.
- **PSRAM 없음**(N16R8의 8 MB PSRAM 미구현).

## 6. 참고 자료

- Xtensa ISA 명령 인코딩은 LLVM의 MC 테스트(`llvm/test/MC/Xtensa/*.s`, Apache-2.0 WITH LLVM-exception)와 ESP-IDF 레지스터 헤더(`components/soc/esp32s3/register/soc/*.h`, Apache-2.0/MIT)를 기준으로 대조했습니다. 테스트 코퍼스(`tests/encoding-corpus.mjs`)에 출처를 적어 두었습니다.
- ESP32-S3 메모리 맵/파티션/이미지 포맷은 Espressif TRM과 `esp_image_format` 규칙을 따랐습니다.

## 7. 라이선스

이 저장소의 코드는 프로젝트 라이선스를 따릅니다. 샘플 펌웨어/스플래시는 이 저장소에서 생성한 것이고, 실기 펌웨어 바이너리는 포함하지 않습니다.
