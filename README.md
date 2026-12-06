# ATS-Mini Web Emulator — stage 3

ATS-Mini(ESP32-S3 + SI4732)를 브라우저에서 흉내내는 에뮬레이터입니다.
순수 ES Modules + Canvas + Web Audio로만 되어 있어 **빌드 도구가 필요 없습니다.**
`index.html`을 정적 서버로 열면 바로 실행됩니다.

- 대상 보드: **ATS-Mini V4 실기 회로**(ESP32-S3 N16R8, ST7789 320×170 8-bit 8080 병렬, SI4732)
- 실행되는 것: 실제 `.bin` 안의 **Xtensa LX7 명령어**를 인터프리터가 한 개씩 실행
- 1단계: 부팅(이미지 로드) · CPU · 메모리/플래시 MMU · UART0 · ST7789 · 가상 SI4732 · 가상 Wi-Fi/BLE · 커스텀 핀맵
- 2단계: MAP/디코더 정합성 · 실제 MMU 테이블/캐시 컨트롤러(EXTMEM) · RTC/TIMG0/SYSTIMER · 인터럽트 디스패치 · V4 실기 핀맵 · 실기 `.bin` 부팅 트레이스
- 3단계(이번 작업): **윈도우 레지스터 모델 교체 · 디코더 정정(MOVI.N/SLLI/SRLI/SALTU) · ROM libgcc(64비트 연산)·regi2c·OPI 플래시 실행기 스텁 · RTC 슬로우시계/타임 레지스터 · TIMG 실레지스터 맵 · `LCD_CAM`(0x60041000) 8비트 8080 병렬 LCD + `GDMA`(0x6003F000) 디스크립터 체인**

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
| Xtensa LX7 CPU | ✅ 정수 명령어 서브셋(24-bit + 16-bit 코드 밀도), 슬라이딩 레지스터 윈도우, `LOOP`, MAP16(NSA/MIN/MAX), MUL32/DIV32, `S32C1I`, `L32E/S32E`, `SALTU`, `RSIL`, `RFE/RFI/RFWO/RFWU` | 202개 인코딩/디코딩 검사 |
| 메모리 | ✅ IRAM/DRAM(512 KiB alias), RTC slow, DROM `0x3C000000`·IROM `0x42000000` 64 KiB 페이지 MMU, 주변장치 MMIO | — |
| UART0 | ✅ FIFO TX/RX, STATUS, INT 레지스터 | 샘플 부팅 로그 |
| ST7789 | ✅ SPI2 **와** 병렬(i80) 두 경로의 명령 파서, CASET/RASET/RAMWR/MADCTL/INVON 등, 320×170 RGB565 프레임버퍼 → Canvas | 54,528픽셀 렌더 |
| SI4732 | ✅ I2C0(주소 0x11/0x63) `POWER_UP`/`GET_REV`/`SET_PROPERTY`/`FM/AM_TUNE_FREQ`/`*_STATUS`/`GET_FREQ` 응답 | 보드에서 리비전·RSSI 읽음 |
| Mask ROM | ⚠️ 2,223개 심볼 테이블(ESP-IDF v5.2.3 `esp32s3.rom*.ld`) + 주요 함수 HLE 스텁(`ets_printf`, `uart_tx_one_char`, `Cache_*`, libc, **libgcc 64비트 연산**, **regi2c**, `esp_rom_opiflash_exec_cmd` …) | `src/chips/esp32s3/rom-table.js`, `src/soc/esp32s3.js` |
| 병렬 LCD | ✅ `LCD_CAM` 8비트 8080(명령/데이터 위상) + `GDMA` IN 디스크립터 체인 → ST7789 프레임버퍼. GPIO 토글(bit-bang) 경로도 같은 패널로 연결 | `tests/lcd-i80-test.mjs` (16×8 스트립 0픽셀 오차) |
| Wi-Fi / BLE | ⚠️ 가상 상태 머신(스캔·연결·광고·IP). 실제 드라이버/PHY 없음 | UI 패널 |
| 오디오 | ⚠️ 브라우저 합성음(방송/CW/RTTY/SSTV/MP3). 펌웨어가 만든 PCM이 아님 | `src/peripherals/audio.js` |

### 실제 펌웨어로 확인한 결과 (정직한 범위)

| 이미지 | 2단계 | 3단계 | 멈춘 곳 |
|---|---|---|---|
| `ats-mini-recovery-4.3.6.bin` (1,358,352 B, entry `0x40375DB0`) | 819 명령, 첫 assert(`rtc_time.c:163`) | **13,184 명령**, PSRAM 모드레지스터 읽기/쓰기·타이밍 튜닝 통과 | `s_psram_mapping`의 `assert(ret == ESP_OK)` (PSRAM MMU 매핑) |
| `GNBD_miniradio_1.2.33_app.bin` (1,775,152 B, entry `0x4037560C`) | 825 명령, 동일 지점 | **13,615 명령**, UART 로그 **700 B** | PSRAM 매핑 직후 panic (`ESP_ERR_…` → abort) |

miniradio 실행 로그(`tests/real-firmware-boot.mjs`)에 실제로 찍히는 UART:

```
I (0) octal_psram: vendor id    : 0xd (AP)
I (0) octal_psram: dev id       : 0x0 (generation 1)
I (0) octal_psram: density      : 0x3 (64 Mbit)
I (0) octal_psram: good-die     : 0x1 (Pass)
I (0) octal_psram: Latency      : 0x1 (Fixed)
I (0) octal_psram: VCC          : 0x1 (3V)
I (0) octal_psram: SRF          : 0x0 (Slow Refresh)
I (0) octal_psram: BurstType    : 0x0 ( Wrap)
I (0) octal_psram: BurstLen     : 0x0 (16 Byte)
I (0) octal_psram: Readlatency  : 0x2 (10 cycles@)
I (0) octal_psram: DriveStrength: 0x0 (1/1)
I (0) MSPI Timing: Enter psram timing tuning
W MSPI Timing: tuning fail, best point is fallen back to index 5
I (0) esp_psram: Found 8MB PSRAM device
I (0) esp_psram: Speed: 80MHz
```

3단계에서 뚫은 것(막힌 순서대로):

1. **윈도우 레지스터 오염** — 16개 윈도우가 한 바퀴 돌면 호스트 스필이 살아있는 호출자의 `a2`를 덮어써 `spinlock_release()`가 카운트 0에서 언더플로 → `assert(lock->count < 0x100)`. 물리 레지스터 파일을 **슬라이딩 윈도우**(필요할 때 커지는 배열, 되감기 없음)로 바꿔 원천 차단.
2. **`MOVI.N` 부호 확장** — 7비트 필드는 -32..95 범위인데 -64..63으로 읽어 `80`이 `-48`이 됐습니다(플래시 클럭이 -48 MHz가 되어 `assert(freqdiv > 0)`). `SLLI`(즉치가 `32-sa`로 저장됨)·`SRLI`(5번째 비트가 op2)도 함께 정정.
3. **ROM libgcc** — `rtc_clk_cal()`이 64비트 나눗셈을 ROM `__udivdi3`(0x40002544)로 부르는데 스텁이 0을 돌려줘 `period = 0` → `assert(period)`. `__udivdi3`/`__umoddi3`/`__ashldi3`/`__muldi3`/`__cmpdi2` 등 구현.
4. **RTC 슬로우 클럭/XTAL 인계** — `RTC_CNTL` TIME_UPDATE(0x0C)→TIME_LOW0/HIGH0(0x10/0x14) 래치를 실제로 구현(사이클 → 150 kHz), `RTC_XTAL_FREQ_REG`(STORE4=0xC0)에 부트로더가 남기는 `0x00280028`(40 MHz 두 벌)을 시드.
5. **TIMG0 실레지스터 맵** — S3 TRM대로 T1을 0x24로 옮기고 RTCCALICFG(0x68)/RTCCALICFG1(0x6C)/RTCCALICFG2(0x80)/INT(0x70..0x7C)를 채움 → `rtc_clk_cal(RTC_SLOW, 100)`이 40 MHz/150 kHz 측정값(≈26,667)을 반환.
6. **regi2c** — ROM의 아날로그 I²C(`rom_i2c_readReg_Mask` 등)를 블록/레지스터 바이트 배열로 모델. 미기록 레지스터는 0xFF(모든 상태 비트 준비됨)라 BBPLL 캘리브레이션 대기가 즉시 끝납니다.
7. **SALTU** — `esp_ptr_in_dram()`이 쓰는 주소 변환 프로브. MMU 테이블을 보고 mapped/not-mapped를 1/0으로 반환.
8. **OPI PSRAM** — ROM `esp_rom_opiflash_exec_cmd`의 **7번째 이후 인자는 호출자 스택에 있다**는 점(윈도우 회전 뒤에는 보이지 않음)을 고치고, xccela OPI 명령(`0x40` 모드레지스터 읽기 / `0xC0` 쓰기 / `0x80` 메모리 쓰기 / `0x00` 읽기)을 8 MB PSRAM 배열 + MR0~MR8에 연결. 그 결과 **APS6408L 8 MB가 실제로 인식**됩니다.

아직 막는 것(다음 단계):

- **PSRAM MMU 매핑** — `esp_mmu_map()` 계열이 `EXTMEM_DCACHE_CTRL_REG`(0x600C4000)를 읽고 실패를 돌려줍니다(`s_psram_mapping: assert(ret == ESP_OK)`). 캐시 크기/모드 필드와 `mmu_hal`의 페이지 사이즈 규칙을 채워야 합니다.
- **듀얼 코어** — ESP32-S3는 2코어이고 ESP-IDF는 CPU1이 캐시/플래시 락에 응답하기를 기다립니다(`s_flash_op_can_start` 핸드셰이크). 지금은 1코어라 `esp_restart_noos()` 계열이 그 대기에서 멈춥니다.
- 그 뒤: SPI0/1 플래시 컨트롤러(플래시 쓰기/MMU 리맵), NVS, FreeRTOS 태스크 전환, Wi-Fi/BLE, 그리고 앱의 LCD/버튼.

## 3. 검증

```bash
node tests/unit-encoding.mjs          # 명령어 인코딩/디코딩 202건
node tests/boot-test.mjs              # 내장 샘플 부팅 (이미지→UART→LCD→SI4732)
node tests/lcd-i80-test.mjs           # LCD_CAM + GDMA 8비트 병렬 LCD (샘플 스트립)
node tests/ui-smoke.mjs               # DOM 셰임으로 index.html UI 배선 검사
node tests/real-firmware-boot.mjs path/to/app.bin [maxInsns]
                                      # 실기 .bin 실행 트레이스(도달 범위·정지 지점·UART·ROM 호출)
```

`boot-test`가 확인하는 것:

- 이미지 magic/세그먼트/체크섬, entry 적용
- UART0 문자열(`ESP-ROM:esp32s3…`, `[lcd] …`, `SI4732 revision: 800D09…`, `BOOT OK`)
- ST7789: `displayOn`, 54,528픽셀 기록(SPI 스플래시 54,400 + 병렬 스트립 128), 색상 다양성/타이틀바/상태 텍스트 픽셀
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
src/chips/esp32s3/rom-table.js  ESP32-S3 ROM 심볼 2,223개(주소→이름, IDF v5.2.3 .ld)
src/peripherals/lcd-cam.js   LCD_CAM 8비트 8080 + GDMA 디스크립터 체인 → 패널
src/soc/image.js             ESP32-S3 이미지/파티션 파서
src/peripherals/st7789.js    ST7789 명령 파서 + 프레임버퍼
src/peripherals/si4732.js    SI4732 I2C 슬레이브 모델
src/peripherals/wireless.js  가상 Wi-Fi / BLE 상태 머신
src/peripherals/pinmap.js    V3/V4 프리셋 + 커스텀 핀맵(블록2)
src/peripherals/audio.js     Web Audio 합성(방송/CW/RTTY/SSTV/MP3)
src/tools/asm.js             미니 Xtensa 어셈블러(샘플 펌웨어 생성용)
src/tools/firmware-gen.js    내장 샘플 .bin 생성기
src/tools/splash.js          샘플 부팅 화면 렌더러(호스트 측)
tests/…                      인코딩 코퍼스 + 부팅 테스트 + UI 스모크 + 실기 .bin 트레이스
tools/frame-dump.mjs         프레임버퍼 → PPM
```

### 레지스터/주소 요약 (구현된 것)

| 주소 | 장치 | 구현 |
|---|---|---|
| `0x6000_0000` | UART0 | FIFO(0x00), INT, CLKDIV(0x14), STATUS(0x1C: RXFIFO_CNT 0..7, TXFIFO_CNT 16..23) |
| `0x6000_4000` | GPIO | OUT/OUT_W1TS/W1TC, OUT1, ENABLE, IN, FUNC_OUT_SEL (V4 핀맵이 이 GPIO를 따라감) |
| `0x6002_4000` | SPI2 | CMD.USR, MS_DLEN, USER, W0..W15 (패널 스트림) |
| `0x6001_3000` | I2C0 | CTR.TRANS_START, DATA, SLAVE_ADDR, COMD0.. (SI4732) |
| `0x6000_8000` | RTC_CNTL | 클럭/슬로우클럭 설정, STORE 레지스터, 리셋 이유 |
| `0x6001_F000` | TIMG0 | T0/T1 카운터·알람·INT_RAW/ENA/CLR + **RTC 캘리브레이션**(RTCCALICFG/1) |
| `0x6002_3000` | SYSTIMER | UNIT0/1 64비트 카운터(16 MHz), TARGET0–2 비교·주기 모드, INT_ENA/RAW/CLR |
| `0x600C_0000` | SYSTEM | CPU/APB 클럭 설정 레지스터 |
| `0x600C_2000` | 인터럽트 매트릭스 | 31개 주변장치 → CPU 인터럽트 번호 매핑 (`0xC8` TG0_T0, `0xE4` SYSTIMER0 …) |
| `0x600C_4000` | EXTMEM(캐시) | CACHE_STATE(항상 idle), MMU fault 레지스터 |
| `0x600C_5000` | MMU 테이블 | 1024×4B: D-bus 0–511, I-bus 512–1023 (bit14=invalid, bit15=PSRAM) |
| `0x6004_1000` | LCD_CAM | LCD_CLOCK(0x00)/LCD_CMD(0x04)/LCD_CTRL(0x08)/LCD_USER(0x18: START=bit24)/MISC(0x1C)/AFIFO(0x20)/LCD_MEM(0x60)/DMA INT(0x64–0x70) |
| `0x6003_F000` | GDMA | IN 채널 n(0x60 간격): CONF0(0x00), INT_RAW/ENA/CLR(0x08/0x10/0x14), **IN_LINK(0x20)**. DMADESC=size[11:0]·length[23:12]·err_eof[28], buf addr, next |

ROM 주소는 ESP-IDF `esp32s3.rom.ld`·`esp32s3.rom.libc.ld`의 실제 주소를 사용합니다.
`ets_printf 0x400005d0`, `uart_tx_one_char 0x40000648`, `memset 0x400011e8`, `memcpy 0x400011f4`,
`strlen 0x40001248`, `Cache_Disable_ICache 0x4000186c`, `rtc_get_reset_reason 0x4000057c`,
`spi_flash_read 0x40000b70` 등. 목록에 없는 ROM 주소는 "unknown"으로 0을 돌려주고 로그에 남깁니다.
`src/soc/esp32s3.js`의 `romStubs` 맵에 항목을 추가하면 바로 확장됩니다.

명령 길이는 `op0`(비트 3:0)이 `0x8..0xD`이면 16비트, 그 외는 24비트로 판정합니다(Xtensa ISA 규칙).

## 5. 한계

- **인터럽트는 1단계(레벨1)만** — `INTENABLE`/`INTERRUPT`/`INTCLEAR`, `PS.INTLEVEL`, 벡터(`VECBASE+0x300`)·`RFE`/`RFI`를 구현했고 SYSTIMER·TIMG0 알람을 CPU 인터럽트로 올립니다. 다중 레벨·NMI·디버그 예외는 아직 없습니다.
- **윈도우는 슬라이딩** — 실리콘의 16윈도우 링 + `WindowOverflow/Underflow` 벡터 대신 윈도우 베이스를 단조 증가시키고 레지스터 파일을 늘립니다(호출자가 덮어써지지 않음). `ROTW`/`RSR.WINDOWBASE`를 쓰는 스필 벡터는 실행되지 않습니다.
- **ESP-IDF 완전 부팅은 아직** — OPI PSRAM 칩(타이밍 튜닝 포함)과 듀얼 코어 핸드셰이크가 없어 `PSRAM enabled but initialization failed` 다음에서 멈춥니다(위 표 참고).
- **병렬 LCD 검증 범위** — `LCD_CAM`+`GDMA` 경로는 이 저장소가 생성한 샘플 펌웨어로 검증했습니다(실기 `.bin`은 아직 그 지점에 도달하지 못함). RGB/YUV 변환, 카메라, AFIFO 백프레셔는 모델링하지 않습니다.
- **Xtensa 확장 미구현** — 부동소수점, MAC16, ESP32-S3 벡터(`ee.*`) 명령은 만나면 `Illegal instruction`으로 정지하고 PC/명령/이유를 표시합니다.
- **Wi-Fi/BLE는 드라이버가 아님** — UI가 조작하는 가상 상태 머신이며, 펌웨어는 `0x600A0000` 가상 제어 블록으로 켜고 끌 수만 있습니다.
- **오디오는 합성음** — SI4732/DAC에서 나온 실제 PCM이 아닙니다.
- **PSRAM 메모리만 있음** — MMU로 매핑 가능한 8 MB 배열과 모드레지스터(MR0~MR8) 응답은 있지만, 실기 타이밍 튜닝/SPI1 전송까지는 아닙니다.

## 6. 참고 자료

- Xtensa ISA 명령 인코딩은 LLVM의 MC 테스트(`llvm/test/MC/Xtensa/*.s`, Apache-2.0 WITH LLVM-exception)와 ESP-IDF 레지스터 헤더(`components/soc/esp32s3/register/soc/*.h`, Apache-2.0/MIT)를 기준으로 대조했습니다. 테스트 코퍼스(`tests/encoding-corpus.mjs`)에 출처를 적어 두었습니다.
- ESP32-S3 메모리 맵/파티션/이미지 포맷은 Espressif TRM과 `esp_image_format` 규칙을 따랐습니다.

## 7. 라이선스

이 저장소의 코드는 프로젝트 라이선스를 따릅니다. 샘플 펌웨어/스플래시는 이 저장소에서 생성한 것이고, 실기 펌웨어 바이너리는 포함하지 않습니다.
