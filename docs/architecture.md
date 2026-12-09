# 구조 — 칩 · 보드 · SoC · 주변장치

이 문서는 `radio-os` 에뮬레이터가 어떤 층으로 나뉘어 있고, `.bin` 한 개가 화면 픽셀이
되기까지 데이터가 어디를 지나는지 정리합니다. 각 층의 계약(contract)은
`tests/profiles.mjs`가 검사합니다.

```
index.html + src/main.js            ← 브라우저 UI (글루)
        │  engine.loadFlashSlots / start / gpio / sync      (25단계)
        ▼
src/engine/engine-client.js         ← 페이지 쪽 손잡이: Worker 또는 같은 스레드 + 상태 미러
        │  postMessage / 직접 호출
        ▼
src/engine/soc-engine.js  (+ soc-worker.js)  ← 명령→메시지 코어, Worker 실행 루프
        │  loadFlashSlots / run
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
src/cpu/xtensa.js                   ← Xtensa LX7 명령 해석기 (16/24비트) + 디코드 캐시
src/soc/image.js                    ← ESP 이미지 / 파티션 테이블 파서
```

## 1. 층별 책임

| 층 | 파일 | 아는 것 | 모르는 것 |
|---|---|---|---|
| 칩 프로필 | `src/chips/esp32s3/profile.js` | 메모리 맵(DRAM/IRAM/ROM/DROM/IROM/PSRAM/RTC), 주변장치 베이스 주소, 코어 수, `caps`(병렬 LCD 유무 등), ROM 심볼 테이블 | 어떤 보드에 꽂혔는지, 패널/라디오 종류 |
| 보드 프로필 | `src/boards/ats-mini.js` | 핀맵(I2C·LCD 8080·엔코더·전원), 부품(`display: st7789/i80`, `radio: si4732`), 프리셋 이름 | 주소 공간, CPU 동작 |
| SoC | `src/soc/esp32s3.js` | 버스 디코드, DRAM/PSRAM/RTC/플래시 윈도우, MMU 테이블, 캐시 컨트롤러, 인터럽트 매트릭스, MMIO 블록, ROM HLE 스텁, 플래시 슬롯 로더 | UI, 렌더링 |
| CPU | `src/cpu/xtensa.js` | 명령 디코드/실행, 윈도우 레지스터, `LOOP`, 트랩 | 메모리 맵(버스에 위임) |
| 주변장치 | `src/peripherals/*` | ST7789 명령 파서·프레임버퍼, SI4732 I2C 상태 머신, LCD_CAM+GDMA, SHA 가속기, RF 프런트엔드(FE), Wi-Fi MAC 전원, 가상 Wi-Fi/BLE, Web Audio | CPU 내부 |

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
  - **`0x3C000000..0x3E000000` d-bus 창(32MB)**, **`0x42000000..0x44000000`
    i-bus 창(32MB)** → 주소의 `(addr-base)>>16` 번째 MMU 엔트리를 그대로 보고
    플래시 또는 PSRAM 페이지에서 읽기(쓰기는 PSRAM 매핑일 때만). `_extRead`/`_extWrite`.
  - `0x600FE000..` RTC fast RAM, `0x60000000..0x60100000` MMIO
    (블록별 모델 또는 일반 레지스터 뱅크)
- **MMU**: `mmuTable[512]` — **실리콘과 같이 테이블 하나를 두 창이 공유**합니다.
  엔트리 번호는 `(vaddr & SOC_MMU_VADDR_MASK) >> 16` 이고 `SOC_MMU_VADDR_MASK =
  0x1FFFFFF` 이므로, `0x3C010000`(d-bus)과 `0x42010000`(i-bus)은 **같은 엔트리 1**로
  번역됩니다. 레지스터는 `DR_REG_MMU_TABLE(0x600C5000)` 한 곳뿐이며(엔트리 0..511,
  0x600C5800 이상은 예약), ESP-IDF의 `mmu_ll_read_entry`도 이 한 곳만 읽습니다.
  `MMU_ENTRY_INVALID = 1<<14`, `MMU_ENTRY_PSRAM = 1<<15`.
  10단계 이전에는 ESP32(구형)처럼 d-bus 0..511 / i-bus 512..1023 두 뱅크를 두었고,
  그래서 `esp_mmu_vaddr_to_paddr()`이 **실행 중인 IROM 페이지를 invalid로 보아**
  `esp_partition_mmap`이 abort했습니다(README 10단계).
  창 안의 페이지는 **고정이 아닙니다**: 2차 부트로더는 512개 엔트리를 모두 무효로
  지우고 엔트리 511만 플래시 페이지 0에 매핑해 앱 헤더를 읽습니다. 7단계까지의
  고정 8MB DROM + 8MB PSRAM 창 모델은 이 매핑을 창 밖으로 밀어내 0을 읽었고,
  `mismatch chip ID, expected 9, found 0`의 원인이었습니다.

## 4. SPI 플래시 경로 (중요)

플래시를 읽는 방법이 **두 가지**입니다.

1. **메모리 맵 읽기** — MMU가 매핑된 뒤 `0x3C…`/`0x42…` 윈도우에서 읽기. 앱 코드가
   쓰는 경로.
2. **USR 명령 엔진** — MMU 매핑 전(ROM·2차 부트로더·`spi_flash` 드라이버)에 쓰는 경로.
   `SPI_MEM_CMD(0x00)`에 USR 비트를 쓰면 `_spiFlashCommand()`가 실행됩니다.

```
CMD    (0x00) 비트 뱅크 — 요청 비트는 완료되면 스스로 0으로 돌아갑니다(cmd.val == 0 = idle)
  bit18 USR   → 아래 USR 트랜잭션 한 번 실행
  bit30 WREN(0x06) · bit29 WRDI(0x04) · bit24 SE(0x20) · bit23 BE(0xD8) · bit22 CE(0xC7)
  bit25 PP(0x02) · bit27 RDSR(0x05) · bit28 RDID(0x9F) · bit26 WRSR(0x01)   ← IDF가 쓰는 경로
USER2[7:0]  = 명령 (0x9F JEDEC, 0x5A SFDP, 0x05/0x35/0x15 상태, 0x06 WREN, 0x01/0x31 상태 쓰기,
                     0x03/0x0B/0x3B/0x6B/0xEB/0xBB/0xE7/0x4B 읽기, 0x02 쓰기, 0x20/0xD8/0xC7 소거)
ADDR   (0x04) = 플래시 바이트 주소 (PP는 bit31:24에 바이트 길이)
MOSI_DLEN(0x24) / MISO_DLEN(0x28) = 보낼/받을 비트 수 - 1
→ W0..W15 (0x58..0x94): 첫 바이트가 bit7:0인 **리틀엔디언 워드**
```

주의 1: `W0`의 오프셋은 **0x58**입니다(ESP32-S3 `spi_mem_reg.h`).

주의 2(11단계): **수신 바이트는 리틀엔디언입니다.** `spimem_flash_ll_get_buffer_data()`가
`data_buf`를 memcpy하기 때문입니다. 10단계까지 빅엔디언(첫 바이트=bit31:24)으로 넣고 있었고,
그 탓에 준비된 칩의 RDSR1이 `0xFF`(바쁨)로 읽혀 소거가 `err 263`으로 실패했습니다.

주의 3(11단계): IDF의 `esp_flash`는 소거/쓰기를 **USR이 아니라 CMD 비트**로 겁니다
(`spimem_flash_ll_erase_sector` → `cmd.flash_se = 1`). 이 비트들을 모델링하지 않으면
`0x20`은 버스에 나가지도 않습니다. `flash_pp`는 `ADDR[31:24]`을 데이터 길이로 씁니다
(`spi_flash_hal_program_page`). 상태 레지스터는 SR1/SR2를 유지해서 `WRSR`로 쓴 QE 비트가
`RDSR2`로 다시 읽혀야 QIO 진입 검증이 통과합니다. 이 경로는 `tests/stage11.mjs`가
정식 littlefs 슈퍼블록 64B를 쓰고 읽어 CRC까지 확인합니다.

ROM 경로는 `esp_rom_opiflash_exec_cmd` HLE를 써서 드러나지 않다가 `esp_flash_init`(memspi)이
드라이버 레지스터로 ID를 읽으면서 `memspi: no response`로 막혔습니다. SFDP는 `_sfdpTable()`이
256바이트 최소 테이블로 응답합니다.

## 4-1. RTC/SENS 페이지 공유

`SENS`(SAR ADC)는 `0x60008800`으로 **RTC_CNTL(`0x60008000`)·RTC_IO(`0x60008400`)와
같은 4KB 페이지**에 있습니다. MMIO 맵이 페이지 단위라 `mmio.set()`을 한 번 더 하면
RTC_CNTL 핸들러가 통째로 덮여 RTC 시계/파워 레지스터가 망가집니다. 그래서 페이지
핸들러 하나가 오프셋으로 분배합니다(`o >= 0x800 ? SENS : RTC_CNTL`).

ADC는 `SAR_MEASn_CTRL2`에 `START_SAR`(bit17)를 쓰면 곧바로 `DONE_SAR`(bit16)와
12비트 샘플(중간값 `0x800`)을 돌려줍니다. 실기 보드의 분압비는 모델링하지 않습니다.

## 5. 시간과 인터럽트

- `clockCycles` = CPU0 + CPU1 사이클 합. 주변장치는 이 시계를 봅니다.
- `SYSTIMER`는 16 MHz(80 MHz / 5)로 카운트하고, `UNITn_OP.UPDATE`(bit30)를 쓰면
  `VALUE_VALID`(bit29)를 세웁니다. 64비트 값은 `0x40=LO`, `0x44=HI`(unit0).
- 인터럽트는 매트릭스(`intrRegs`) → `pending[core]` → CPU `checkInterrupts()` 순서.
- 소스 등록은 두 갈래입니다: ① `raisePeripheral()`(SYSTIMER 비교기) ②
  `_setLevelSource(src, level)` — TIMG0 T0/T1(소스 49/50)처럼 레벨 인터럽트는
  주변장치 raw 비트가 서고 지는 것을 따라 pending을 올리고 내립니다.
- 코어 자체 타이머(`CCOMPARE0/1/2`)도 인터럽트 소스입니다. `bit30`이 enable,
  `CCOUNT >= compare`면 내부 인터럽트 6(레벨1)을 올립니다(`_refreshCoreTimer`).
- FreeRTOS/IDF는 인터럽트를 `_xtos_ints_on/off`·`xthal_set_ccompare` 같은 ROM
  엔트리로 켜므로, 그 HLE 스텁이 `INTENABLE`/`CCOMPARE`를 실제로 갱신해야 합니다
  (5단계까지는 `_xtos_ints_on`이 0을 리턴만 해서 `INTENABLE`이 늘 0이었습니다).
- 두 코어는 64명령 단위로 교차 실행되며, 코어별 pending/PRID를 따로 가집니다.
- **코어 간 IPI**: `SYSTEM_CPU_INTR_FROM_CPU_0..3`(0x600C0030..3C). 값이 0이 아니면
  인터럽트 매트릭스 소스 `ETS_FROM_CPU_INTR0..3`(79..82)을 레벨로 올리고, 수신 코어가
  0을 쓰면 내립니다. IDF의 `crosscore_int_ll_trigger/clear_interrupt`와 FreeRTOS
  `portYIELD`·`esp_ipc`가 이 경로를 씁니다(소스 번호는 `src/soc/esp32s3.js`의 `INTR_SRC`).
### 5-1. 예외 복귀와 레벨1 벡터 (8단계)

- **레벨1 인터럽트**는 `PS.UM=1`이면 `VECBASE+0x340`(UserExceptionVector)로 가고
  `EXCCAUSE=4`가 섭니다. `PS.UM=0`(커널 모드)이면 `VECBASE+0x300`으로 갑니다 — IDF는
  그 자리를 `_xt_kernel_exc`의 `break 1,0` 패닉으로 채워 두므로, 커널 모드에서 레벨1을
  받으면 그 자리에서 멈추는 것이 정상 동작입니다. 레벨 n>1은 `0x100+n*0x40`
  (레벨2=0x180 … 레벨6=0x280)이고 `EPC[n]`/`EPS[n+1]`에 상태를 저장합니다.
- **`RFE`**는 `PS.EXCM`만 지우고 `EPC1`로 점프합니다. PS 복원은 소프트웨어가 먼저
  `wsr.ps`로 합니다. PS를 `EPS2`에서 복원하면 첫 태스크 복귀에서 `PS.UM=1`이 날아가
  이후 모든 레벨1 인터럽트가 커널 벡터로 가 버립니다(7단계의 `break 1,0`이 이것이었음).
- **`RFI n`**은 `EPC[n]`/`EPS[n+1]`로 복귀합니다. `RFE/RFI/RFWO/RFWU`는 모두 `r=3`이고
  `s`로 구분합니다(`0`/`1`/`4`/`5`).
- **윈도 레지스터**는 16 윈도 × 4레지스터 링입니다(`a[i] = AR[(WB*4+i) mod 64]`).
  `ENTRY`가 회전하고 `WindowStart` 비트를 세우며, 사용하려는 레지스터 블록이 살아 있는
  윈도에 걸리면 WindowOverflow(0x000/0x080/0x100)로 스필합니다. `RETW`가 스필된 윈도로
  돌아가면 WindowUnderflow(0x040/0x0C0/0x140)로 리필합니다. 두 경우 모두 `PS.OWB`에
  이전 베이스를, `EPC1`에 문제의 명령을 넣고 `RFWO`/`RFWU`가 이를 복원해 명령을 다시
  실행합니다. `EXCM=1`(핸들러 안)에서는 검사를 하지 않습니다(CWOE=0).
- **`CALLn`**은 `a0`(칼리 윈도)에 주소 하위 30비트와 호출 크기를 담고, `RETW`는
  `a0[31:30]`에서 회전량을, PC 상위 2비트는 자기 주소에서 가져옵니다. `CALL0`은 순수
  주소를 저장합니다. `L32E`/`S32E`는 레지스터 **하나**를 옮깁니다(스필 벡터가 네 번 씀).
- 아직 없음: NMI·디버그 예외, 다중 레벨 핸들러의 실제 사용(앱은 레벨1만 씀).

### 5-2. 명령의 원자성과 코어별 시작 상태 (9단계)

- **예외는 명령을 원자적으로 재실행합니다.** `rsil a_t, level`의 목적지 레지스터가 살아 있는
  다른 윈도의 블록에 있으면 윈도 오버플로가 나고, 코어는 `RFWO` 뒤에 그 명령을 **처음부터**
  다시 실행합니다. 그래서 `RSIL`은 목적지 레지스터 쓰기를 먼저 하고(실패하면 아무것도 커밋하지
  않고 빠져나감) `PS.INTLEVEL`을 나중에 커밋합니다. 이전 구현은 PS를 먼저 바꿨기 때문에
  재실행된 `RSIL`이 이미 올라간 INTLEVEL을 `a_t`에 저장했고, 태스크가 영원히 INTLEVEL=3으로
  돌아 printf가 ISR로 오인되어 newlib 재귀 뮤텍스에서 `abort()`했습니다.
- **코어1 시작 상태**: `PS.WOE=1`(윈도 추적 켜짐), `PRID=0x2000`, **자기 스택**. `WOE=0`이면
  윈도 검사가 꺼져 살아 있는 윈도로의 `CALLn`이 반환 주소를 제자리에서 덮어씁니다.
  두 코어가 같은 부트 스택을 쓰면 CPU1의 스필이 CPU0/CPU1의 프레임과 `.data`를 밟습니다
  (9단계에서 실제로 스핀락 assert가 났습니다).
- 이 두 가지를 고친 뒤 실기 앱은 `main_task: Started on CPU0` → `Calling app_main()`까지
  진행하고, 앱 자체 초기화(eibi · NVS · LittleFS)를 실행합니다.
- 아직 없음: 앱이 기다리는 타이머/큐(`ets_delay_us` 가상 시간 연동), LCD까지의 보드 GPIO 모델.

### 5-3. MMIO의 바이트·16비트 레인 (12단계)

- 주변장치 레지스터는 **32비트 하나**이고, 버스는 그 안의 네 바이트 레인을 주소로 구분합니다.
  `read8(0x60002058 + n)`은 `(word >>> (8n)) & 0xff`이고, `read16`은 `addr&3`이 0/2일 때
  하위/상위 16비트를 돌려줍니다. 쓰기도 마찬가지로 **해당 레인만** 갱신합니다(값을 시프트하고
  바이트 마스크를 블록에 넘깁니다).
- 왜 중요했나: IDF의 플래시 읽기는 `spimem_flash_ll_get_buffer_data()`가 SPI_MEM `W0..W15`에서
  **바이트 단위 `memcpy()`** 로 데이터를 꺼냅니다. 바이트 레인을 구분하지 않으면 4바이트 워드가
  한 바이트의 반복(`f0 0f ff f7` → `f0 f0 f0 f0`)이 되어 littlefs 태그·NVS 헤더·CRC가 모두
  깨지고, 프로그램(쓰기)은 워드 단위라 멀쩡합니다. “쓰기는 되고 읽기만 깨지는” 증상의 정체입니다.
- 이 한 곳을 고치자 LittleFS가 빈 플래시에서 **포맷→마운트**하고(`LittleFS mounted`,
  `total=5853184 used=8192`), 정식 littlefs 이미지도 `Corrupted dir pair` 없이 마운트합니다.
- 아직 없음: NVS 초기화(파티션에 아무것도 쓰지 않고 실패), 화면 전 `select`/타임아웃 재시도 루프.

### 5-4. 명령어 인코딩 두 곳: RRI8 오프셋과 제로오버헤드 `LOOP` (13단계)

두 버그 모두 “부팅이 특정 루프에서 멈춘다”로 나타났고, 실제 펌웨어를 돌리며 **실행된 명령**을
보고 찾았습니다. 원인은 SoC도 플래시도 아니라 **CPU 해석기**였습니다.

**1. RRI8 로드/스토어 오프셋은 unsigned입니다.**

`L8UI/L16UI/L32I/L16SI/L32AI/S8I/S16I/S32I/S32RI/S32C1I`의 imm8 필드는 **0..255(스케일 적용 시
최대 1020)** 이고, 부호확장되는 것은 ALU 계열 `ADDI`/`ADDMI`뿐입니다. GCC는 구조체 필드가
128바이트를 넘어도 한 명령으로 닿습니다 — 이 펌웨어의 `lua_newstate`에는
`s8i a4, a10, 196`(`g->currentwhite`), `s8i …, 197`(`g->gcstate`), `s32i a6, a10, 0x354`(852)가
그대로 들어 있습니다.

기존 해석기는 `const off = s8(imm8)` 하나를 모든 RRI8 형식에 썼기 때문에 이 명령들이 목적지보다
256~1020바이트 **앞**에 썼습니다. 결과: `global_State`의 `gcstate`가 PSRAM 테스트 패턴(`0xa8`)으로
남고, `singlestep()`의 `switch (g->gcstate)`가 `default:`로 떨어져 `luaC_step()`의
`do { work = singlestep(L); debt -= work; } while (debt > -stepsize && g->gcstate != GCSpause);`
가 영원히 돌았습니다. 12단계에서 “`0x4205c098` 타임아웃/재시도 루프”로 보였던 것이
실은 **`luaC_step`**, 그 안에서 호출되던 `0x4205bbf4`가 **`singlestep`** 입니다.

**2. 제로오버헤드 `LOOP`의 백엣지.**

ISA의 “Loopback semantics”는 `if LCOUNT ≠ 0 and nextPC = LEND then LCOUNT ← LCOUNT − 1; nextPC ← LBEG`
이고, `LOOP`은 `LCOUNT = aS − 1`로 무장합니다. 즉 바디(`LBEG..LEND−1`)가 정확히 **aS회** 돌고,
LEND에 있는 명령(= gcc가 붙이는 루프 **다음** 코드)은 마지막 한 번만 실행됩니다. 또 **분기로** LEND에
도착하면 루프로 되돌아가지 않습니다(early exit).

기존 구현은 (a) `LOOP` 진입 시 곧바로 LEND로 점프해 카운트를 한 번 소모하고, (b) 감소 후 0이면
점프하지 않아 바디가 **N−1회**만 돌았습니다. 그래서 `luaH_resize()`의 노드 초기화 루프가 7개 중
6개만 초기화 → 빈 노드가 `LUA_VEMPTY`가 아닌 쓰레기로 남아 `luaH_newkey()`의
`while (othern + gnext(othern) != mp)`가 무한 루프였습니다.

검증: `tests/stage13.mjs` — imm8 0xc4/0x96/0xd5가 base+196/+300/+852에 정확히 닿는지,
base 앞쪽에 아무것도 쓰이지 않는지, `ADDI`/`ADDMI`는 여전히 signed인지, `LOOP` 바디가 aS회·
LEND가 1회인지, `LOOPNEZ aS=0`이 바디를 건너뛰는지, LEND로 가는 분기가 루프를 빠져나가는지.

> 디버깅 메모: 두 수정을 찾는 데 쓴 관찰법은 “실행된 명령 추적(`cpu.trace`) + 특정 주소 쓰기 추적”
> 입니다. 정적 디스어셈블리(objdump)는 16/24비트가 섞인 구간에서 정렬이 틀어지므로, 명령 경계는
> `src/cpu/xtensa.js`가 실제로 실행한 `lastPc`/`lastInsn`을 기준으로 봐야 합니다.

## 5-14. setjmp/longjmp와 창(window) 정합성 (14단계)

Xtensa 윈도우드 ABI에서 `setjmp`/`longjmp`는 레지스터를 jmp_buf에 복사하는 대신 **창 스필 영역**을
주고받습니다. 두 함수의 계약(이미지에 링크된 `longjmp`, 0x420FD018 기준):

```
setjmp(env):                                  longjmp(env, val):
  syscall 0  (모든 창을 스택으로 플러시)         wsr WINDOWSTART = 1 << WINDOWBASE  (자기 창만 남김)
  env[0..15]  = [sp-16]   (자기 a0..a3)         [sp-16]    = env[0..15]
  env[16..47] = 호출자 오버플로 영역             [env[52]-n*16 ..] = env[16..47]
  env[48..63] = [sp]      (호출자 a0..a3)        [env[4]-16] = env[48..63]
  env[64]     = a0 (복귀주소+호출크기)           a0 = env[64]; retw → **윈도우 언더플로**로 a0..a3 복원
```

모델 쪽에서 필요한 것:

1. `wsr`/`rsr WINDOWSTART`·`WINDOWBASE`가 실제 `ws`/`wb`를 읽고 써야 합니다. 무효화가 없으면
   `RETW`가 언더플로를 타지 않아 “우연히” 복원됩니다(`_windowUnderflow` 경로가 검증되지 않음).
2. ROM `setjmp`(0x4000144C) HLE가 위 표의 바이트를 그대로 써야 합니다(`_installSetjmpStubs`).
   `longjmp`는 앱 코드이므로 jmp_buf 바이트가 곧 계약입니다.

**창 겹침(15단계에서 해결).** `WINDOWSTART`는 “살아 있는 창의 집합”이고, CALL8에서 창 *j*의 `a12..a15`는
창 *j+2*의 `a0..a3`과 **같은 물리 레지스터**입니다. 즉 창을 할당할 때 겹치는 살아 있는 창의 레지스터가
덮어써지지 않도록 스필 순서가 맞아야 합니다. 14단계에서 확인한 실패 모드:

- `ws`에 **구멍**이 생깁니다(예: 창 5는 살아 있는데 부모 창 3은 죽어 있음).
  원인 후보는 레지스터 접근 시점의 윈도우 오버플로 경로입니다: 막는 창을 스필한 뒤 `RFWO`가
  그 창의 `WINDOWSTART` 비트를 지우지만, 대응하는 ENTRY가 없으므로 “죽은 창”이 남습니다.
- 그 자리를 다음 ENTRY가 재사용하면 **살아 있는 창의 a4..a7이 덮어써지고**, 뒤이은 스필이 덮어써진
  값을 저장 영역에 기록해 언더플로가 그 값을 복원합니다. 실기 `GNBD_miniradio_1.2.33`에서는 이것이
  `luaY_parser`의 `buff` 인자(a4)를 `0x404`로 바꿔 `ls->buff`를 깨뜨렸고, 그 결과
  `luaO_str2num()`이 NULL 문자열을 받아 `malformed number near '(null)'`가 됐습니다.

해결은 5-15절에 있습니다(접근 차단 기준을 “살아 있는 창”에서 “연속으로 비어 있는 창 수”로).

## 5-15. 창 정합성: 자유 창 런(free run)과 레지스터 앨리어싱 (15단계)

14단계의 진단은 “`ws`에 구멍이 생긴다”까지는 맞았지만, 그 구멍을 **막는 규칙**이 틀렸습니다.

### 규칙

레지스터 `aN`(N≥4)은 블록 `b = N/4`에 있고, 그 블록은 창 `WB+b`의 `a0..a3`이자 그 사이 창들의
`a(N-4k)`입니다. 따라서 **덮어쓰면 안 되는 창은 `WB+b` 하나가 아니라 `WB+1..WB+b` 중 살아 있는 모든 창**이고,
하드웨어는 “**b > 연속으로 비어 있는 창 수(free run)**”일 때 WindowOverflow를 띄웁니다
(QEMU `target/xtensa/win_helper.c`의 `window_check`: `r/4 > free`, 회전량 `ctz(windowstart)+1`,
벡터는 그 뒤 빈 창 수로 4/8/12).

```js
// src/cpu/xtensa.js
freeWindows = _freeRunAfter(WB+1, 3)      // 0..3
_accessBlocked(i) = (i >> 2) > freeWindows && PS.WOE && !PS.EXCM
```

14단계 모델은 `blkMask`(접근한 블록의 창이 살아 있는가)만 봤기 때문에 `WB+2`가 살아 있고 `WB+3`이 비어
있으면 `a12`를 통과시켰습니다 — 실기 트레이스의 `wb=3, ws=0x28` + `movi a12, 1028`이 바로 그 경우이고,
AR24(=창 5의 a4)가 스필 전에 `0x404`로 바뀌었습니다.

### 왜 이 한 줄이 전체를 고치나

- 오버플로 회전은 **가장 가까운 살아 있는 창**(`_nextLiveDistance`)으로 하고, 그 창을 XTOS 벡터가
  `s32e a0,a9,-16 …`로 스필한 뒤 `rfwo`가 그 비트를 `ws`에서 지웁니다. 재실행되는 명령은 다시 검사하므로,
  블록이 여러 창에 걸쳐 있으면 오버플로가 **한 번에 하나씩** 연쇄합니다(하드웨어와 동일).
- 스필 영역 규약(`[callee sp-16..]`, `[caller sp-32..-20]`, `[sp-12]`=호출자 sp)은 실기 이미지의 벡터를
  그대로 실행해 검증했습니다(`tests/stage15.mjs` 3절). `[sp-12]`가 호출자 sp라는 사실은 실기
  `_WindowOverflow8` 진입 시 `a1=0x3fceffb0, [a1-12]=0x3fceffd0`로 확인했습니다.

### 검증

`tests/stage15.mjs` 24검사: 규칙 진리표, AR12 무손상, 회전/벡터 선택, XTOS 스필-재실행 왕복,
**20프레임 재귀(창 링 3바퀴) 합 210·프레임 무손실·`wb=0, ws=0x1`**. 14단계 규칙으로 되돌리면
이 파일에서 10검사가 실패합니다(회귀 고정).

### 곁들여 고친 것

- `waiti imm4` 구현 — 14단계가 “포인터 오염”으로 본 `ILLEGAL 0x007000 @0x40380007`은 IDF
  `esp_cpu_wait_for_intr()`의 `waiti 0`이었습니다. 버스의 `waitForInterrupt()`가 가상 시간을 진행시켜
  CCOMPARE0/SYSTIMER 만기가 그 사이에 도착합니다.
- `SYSTIMER_CONF`(0x00) 읽기 값 — LL의 `conf.val |= bit` RMW가 다른 enable 비트를 지우지 않도록.
- 남은 병목은 틱/스핀락 계층입니다: 알람 타깃(0x1C/0x20)이 0으로 무장되고, 발화해도 ISR이
  `PS.INTLEVEL=3` · owner `0x2000` 스핀락에서 두 코어가 서로를 기다립니다(README 15단계 4절).

## 5-16. SYSTIMER = FreeRTOS SYSTICK (16단계)

실기 펌웨어는 `CONFIG_FREERTOS_SYSTICK_USES_SYSTIMER`로 빌드되어 있어, 1 ms 틱이 CCOMPARE가 아니라
**SYSTIMER 알람 0·1**에서 옵니다(`components/freertos/.../port_systick.c`). 그 포트가 요구하는
동작만 정확히 모델링하면 틱이 돕니다:

| 레지스터 | 하드웨어 동작 | 모델 |
|---|---|---|
| `UNITn_LOAD`(0x0C–0x18) + `UNITn_LOAD`apply(0x5C/0x60) | 카운터를 그 값에서 다시 시작 | `load` + `baseCycles`(적용 시점) → `load + (cycles-base)/div`, div = `cpuFreq/16` |
| `UNITn_OP` bit30 UPDATE / bit29 VALUE_VALID | 카운터를 `UNITn_VALUE`로 래치, VALID는 sticky | 래치 + RMW(bit30과 함께 온 bit29)는 VALID를 지우지 않음 |
| `UNITn_VALUE`(0x40..0x4C) | **HI가 0x40/0x48, LO가 0x44/0x4C** | 같은 순서(15단계까지 반대였음) |
| `TARGETn`(0x1C–0x30) / `COMPn_LOAD`(0x50–0x58) | COMP_LOAD가 TARGET을 REAL_TARGET으로 복사·무장 | `target[]` → `realTarget[]`, `armed[]` |
| `TARGETn_CONF`(0x34–0x3C) | bit31 unit, bit30 주기 모드, [25:0] period | 같음. 모드 변경도 비교기를 다시 무장 |
| 발화 | `counter >= REAL_TARGET`, 주기 모드면 `REAL_TARGET += period` 한 번 | 같음(건너뛰기 없음) |
| `INT_RAW`/`INT_ENA`/`INT_CLR` | 라인 = RAW & ENA의 상승 에지 | 같음(enable을 늦게 켜도 에지 발생) |

SYSTICK은 카운터를 0으로 만들고 **TARGET을 쓰지 않은 채** target 0 + 주기 모드로 무장합니다.
카운터가 0이므로 첫 비교가 곧바로 참 → 발화 → `REAL_TARGET = 16000` → 1 ms 간격. 따라서 "TARGET0에
쓰기가 없다"는 것은 결함이 아닙니다. 15단계가 본 "두 코어가 `PS.INTLEVEL=3`에서 서로를 기다림"은
카운터가 0으로 되돌아가지 않아 ISR의 따라잡기(`counter/period`)가 수백만 틱을 돌던 결과였습니다.

### 같이 고친 ISA 규칙

- `WSR.PS`는 `PS.INTLEVEL`을 올리기만 합니다(내리는 것은 `RFE`/`RFI`). 이 규칙이 없으면 ISR 종료의
  `wsr.ps`~`rfe` 사이에 인터럽트가 끼어들어 **다음 태스크의 프레임**에 PS(INTLEVEL=1, CALLINC=0)를
  덮어쓰고, 그 태스크의 첫 `ENTRY`가 창을 회전하지 못합니다.
- `RFE`는 `PS.INTLEVEL`을 0으로 되돌립니다.

### 남은 관문 (16단계 기준)

CPU1이 처음 태스크를 시작할 때 `assert failed: ipc_task esp_ipc.c:56 (cpuid == xPortGetCoreID())`로
멈춥니다. ipc1 TCB의 초기 프레임은 `a6 = 1`(call4 규약)인데, 첫 컨텍스트 복원 뒤 `entry a1, 48`이
창을 회전하지 못해 `a2 = 0`이 됩니다. 즉 **CPU1 태스크 첫 실행의 PS.CALLINC/프레임 처리**가 다음
병목입니다(README 16단계 5절).

### `run()` 인터리브 (16단계)

호출 예산에 따라 코어 인터리브가 달라지면 안 됩니다. 이제 매 반복에서 두 코어에 같은 퀀텀(64)을
주고, `maxInsns`는 **코어당** 예산입니다. 남은 퀀텀은 `_runDebt`로 다음 호출에 넘깁니다.

## 5-17. 실기 펌웨어의 `display_init()` 돌파 (17단계)

16단계가 "CPU1 태스크 첫 실행의 PS.CALLINC/프레임 처리"로 남긴 관문은 **`CALL0`이 `PS.CALLINC`를
지우던 버그**였습니다. ISA에서 창 증가분을 싣는 것은 `CALL4/8/12`뿐이고(QEMU `translate_call0`도
PS를 건드리지 않음), `CALL0`/`CALLX0`는 비윈도 호출입니다. ESP-IDF `UserExceptionVector`는
`call0 _xt_user_exc`로 들어가므로, 태스크 첫 `entry` 직전의 레벨1 인터럽트에서 ISR이
`PS=0x40021`(CALLINC=0)을 프레임에 저장하면 재개된 `entry a1, 48`이 회전하지 못합니다.

그 뒤로는 실기 코드가 실제로 밟은 버그가 차례로 나왔습니다. 전부 "실행 트레이스가 증거"입니다.

| # | 증상(실측) | 원인 | 고친 곳 |
|---|---|---|---|
| 1 | `assert ipc_task (cpuid == xPortGetCoreID())` | `CALL0`이 `PS.CALLINC`를 0으로 | `cpu/xtensa.js` `call()` |
| 2 | 부팅이 `rsr.ccount` 루프에 정지, 시간 초과값 `0xFFFFF90E` | `SUBX2/4/8`이 `aT−(aS<<n)`(정의는 `(aS<<n)−aT`) → GCC의 `x*7`(`subx8 a,a,a`)이 −7x | `cpu/xtensa.js` |
| 3 | LGFX가 `callx8 0x42AA0000`(85.0f) | `LSI/SSI` 변위가 5비트 `{op2[0],op1[0]}`×4인데 `op1` 4비트만 사용 → 116이 52로 | `cpu/xtensa.js` |
| 4 | `LCD_START`를 써도 전송이 시작되지 않고 `0x6c` 폴링이 영원히 | `LCD_CAM` 맵이 4바이트 어긋남(`LCD_USER 0x14`, `INT_RAW 0x68`, `INT_ST 0x6c`) | `peripherals/lcd-cam.js` |
| 5 | GDMA 디스크립터가 `dw0=buf=next=0` | `IN_LINK`는 주소의 **하위 20비트**만 저장(`0x2EB638` → 실제 `0x3FCEB638`) | `peripherals/lcd-cam.js` |
| 6 | `ledc_channel_config: gpio_num argument is invalid` → `display_init: backlight` | libgcc `__lshrdi3/__ashldi3` 스텁이 `BigInt >> Number`로 예외, ROM 래퍼가 삼켜서 모든 64비트 시프트가 0 (`mask & (1ULL<<38)`) | `soc/esp32s3.js` |

### 19단계가 고친 것: 8080 버스의 바이트 규약과 창 모델

LovyanGFX의 `Bus_Parallel8`(components/lovyan_gfx …/platforms/esp32s3/Bus_Parallel8.cpp)은
8비트 버스에서도 **모든 바이트를 `LCD_CMD_VAL` + `LCD_CMD` 비트**로 내보내고, 명령/데이터 구분은
`LCD_MISC`의 D/C 레벨 필드로 합니다. 레지스터 필드(`lcd_cam_reg.h`):

| 필드 | 비트 | 의미 |
|---|---|---|
| `LCD_CD_IDLE_EDGE` | 31 | 위상 밖의 기본 D/C 레벨 (이 드라이버는 1 = 데이터) |
| `LCD_CD_CMD_SET` | 30 | 1이면 CMD 위상에서 D/C = !IDLE (그래서 명령은 0) |
| `LCD_CD_DATA_SET` | 28 | 1이면 DOUT 위상에서 D/C = !IDLE |
| `LCD_CMD_2_CYCLE_EN` | 31 (LCD_USER) | 명령 위상에서 **2바이트**를 내보냄 |

2-cycle 명령의 두 바이트는 `LCD_CMD_VAL[7:0]`과 `[23:16]`입니다. `writeData()`는
`(data & 0xFF) | (data << 8)`을, `writeBytes()`는 버스트마다 `d0 | d1<<16` / `d2 | d3<<16`을 쓰는데,
두 배치가 모두 이 규칙과 맞습니다. 이것을 1바이트로 처리하면 `CASET`/`RASET` 인자가 명령으로 흘러
창이 `x 1..319`가 되고, 픽셀 버스트마다 3바이트가 사라져 행마다 1픽셀씩 밀립니다.

패널 쪽은 `components/display/display.cpp`가 `panel_width=170`, `offset_x=35`,
`setRotation(3)`(`MADCTL = MV|MY = 0xA0`)을 쓰고 `main/board.h`가 `GAP_X 0 / GAP_Y 35`를 줍니다.
따라서 실기 창은 `CASET 0..319`(긴 축) · `RASET 35..204`(짧은 축, 35은 모듈이 가린 열)이고,
`MY`는 이 모듈의 장착 방향이라 다시 뒤집지 않습니다. 회귀는 `tests/stage19.mjs`가
드라이버와 같은 바이트 시퀀스로 320×170 전체를 채워 좌표를 검사합니다.

### 20단계가 고친 것: PHY 캘리브레이션과 Wi-Fi MAC 전원 핸드셰이크

PHY 블롭이 `phy_init`에서 기다리는 두 지점은 **"요청을 쓰고 상태 비트를 폴링"**하는 같은 모양입니다.
둘 다 모델에 상태 비트가 없어서 부팅이 그 루프에 앉아 있었습니다.

| 블록 | 레지스터 | 의미 | 모델 |
|---|---|---|---|
| RF 프런트엔드 `0x60006000` | `FE+0x140` bit26, `FE+0x144` bit20 | 캘리브레이션 인에이블 / 감쇠·게인 워드 적용 | 스텝을 시작한 쓰기 안에서 완료로 처리 |
| | `FE+0x174` bit16 | 캘리브레이션 스텝 완료 (하드웨어가 세움) | 위 쓰기가 있으면 set |
| | `FE+0x0CC`, `FE+0x0E0..0x0F4` | AGC/게인 표·시드 | 쓰기 값 read-back |
| Wi-Fi MAC `0x60033000` | `0x60033D14` bit1 | 클럭/전원 도메인 요청 (드라이버가 씀) | 그대로 저장 |
| | `0x60033D14` bit0 | 승인 (하드웨어가 세움) | 요청이 있으면 같은 읽기에서 set |

`src/peripherals/fe.js`, `src/peripherals/wifi-mac.js`가 각각의 블록이고, 트레이스(PC·주소·값)는
두 파일의 머리말에 적어 두었습니다. 이 두 비트 뒤에 부팅은 `esp_wifi_start()`의 AP 브링업까지
진행합니다(그 다음은 MAC TX/DMA — 아직 모델링하지 않습니다).

#### ROM `crc32_le`/`crc32_be` (`src/soc/crc32.js`)

ROM `0x40001C98`/`0x40001CA4`는 러닝 값을 인자로 받고 앞뒤 반전이 없는 CRC-32입니다. 스텁이 0을
돌려주던 동안 NVS는 자기가 쓴 페이지의 체크섬을 0으로 기록하고 0과 비교해 **우연히** 통과했습니다.
실기 NVS 포맷(`tools/nvs-image.mjs`)으로 만든 이미지가 거부된 원인이 이것입니다. 이제 실기 펌웨어가
직접 쓴 페이지의 헤더 CRC `0x1A7BE7A4`·엔트리 CRC `0xF0545CB6`와 같은 값을 냅니다.

#### NVS 페이지 포맷 (`tools/nvs-image.mjs`)

ESP-IDF v5.5 `components/nvs_flash/src/nvs_page.hpp`·`nvs_types.hpp`:

```
+0x000  header 32 B: state u32(ACTIVE=0xFFFFFFFE), seq u32, version u8(0xFE),
                     reserved[19]=0xFF, crc32 u32   (crc = crc32_le(bytes 4..27))
+0x020  entry state table 32 B: 2 bits/entry, EMPTY=0b11, WRITTEN=0b10, LE words
+0x040  entries 32 B: nsIndex u8, type u8, span u8, chunkIndex u8, crc32 u32,
                      key[16], value[8]   (crc = crc32_le(ns..chunk) → key → value)
```

네임스페이스 레코드는 `nsIndex=0`·`type=U8`·키=네임스페이스 이름·값=그 인덱스(1부터)입니다.
실기 펌웨어는 이 페이지를 그대로 받아들이고 자기 네임스페이스를 뒤에 덧붙입니다(인덱스 2·3).

### SHA 가속기 (0x6003B000) — `esp_wifi_init()` abort의 정체

Wi-Fi 블롭은 `esp_wifi_init()` 안에서 SHA로 64바이트 한 블록(HMAC 안쪽 패드 `0x36363636`×16)을
해시하고 `SHA_H`에서 다이제스트를 읽어 **모든 워드가 0이면 `abort()`** 합니다. 레지스터는
`soc/hwcrypto_reg.h`: `MODE 0x00`, `START 0x10`, `CONTINUE 0x14`, `BUSY 0x18`, `H 0x40..`, `TEXT 0x80..`.
`hal/sha_ll.h`의 규약대로 `START`는 IV에서 시작하고 `CONTINUE`는 `H` 상태에서 이어가며, 블록은
쓰기 안에서 끝나므로 `BUSY`는 늘 0입니다. 모델은 SHA-1/224/256 압축을 실제로 계산합니다
(`src/peripherals/sha.js`, OpenSSL과 대조). 384/512는 블록 수만 셉니다.

### LCD_CAM 레지스터 맵 (IDF v5.5, `lcd_cam_reg.h`)

카메라 레지스터가 앞에 있어 LCD 쪽이 한 칸 내려갑니다. `LCD_USER`의 `LCD_START`는 **bit27**,
`LCD_CMD` bit26, `LCD_DOUT` bit24, `LCD_UPDATE` bit20(자기소거)입니다. 실기 `esp_lcd` 드라이버는
`LCD_CMD_VAL`(0x28)에 명령을 쓰고 `LCD_USER`(0x14)에 `START|CMD|DOUT`을 써서 한 전송을 시작한 뒤
`LC_DMA_INT_ST`(0x6c) bit1(`TRANS_DONE`)을 폴링합니다.

### FPU 서브셋

LGFX가 패널 클럭을 계산할 때 `ufloat.s`/`trunc.s`/`mul.s`를 실제로 실행합니다. `WFR/RFR`은 비트
이동, `FLOAT/UFLOAT.S`는 `a / 2^imm`, `TRUNC/ROUND/FLOOR/CEIL/UTRUNC.S`는 `f * 2^imm`의 정수화,
`LSI/SSI`는 FP 레지스터 한 개의 적재/저장입니다. 반올림 모드는 `FCR.RM`을 따릅니다.

### 남은 관문 (17단계, 18단계에서 아래 5-18로 갱신)

1. **프레임 내용이 앱의 스플래시가 아님** — 패널에 167,991픽셀, 창 `x 1..319, y 0..169`까지
   들어가지만 화면은 세로 줄무늬입니다. 첫 CASET이 `x 0..0`(1픽셀 폭)으로 잡히는 등
   `setAddrWindow`/CASET·RASET 좌표와 스프라이트 스트라이드 계산을 더 따라가야 합니다.
2. **NVS 초기화 실패** — LittleFS와 무관하게 `settings init`이 UNKNOWN ERROR로 끝납니다.
3. **Wi-Fi 드라이버** — `wifi:Init dynamic rx buffer` 다음 `callx8 0`. 이 저장소는 Wi-Fi를 가상 제어
   블록으로만 모델링하므로 실제 드라이버 경로는 멈춥니다.

## 5-18. ROM 레이아웃 표와 `MOVSP` 스필 영역 (18단계)

17단계가 화면까지 도달한 뒤 실제로 밟은 두 관문입니다. 둘 다 "실기 트레이스가 증거"입니다.

### (a) `ets_rom_layout_t`: ROM이 쓰는 DRAM을 힙에서 빼야 한다

실기 ESP32-S3의 ROM 레이아웃 표는 다음을 알려줍니다(칩에서 직접 읽은 값).

| 필드 | 값 | 의미 |
|---|---|---|
| `dram0_stack_shared_mem_start` | `0x3FCE9710` | ROM 부트 스택 아래끝(`SOC_ROM_STACK_START - SOC_ROM_STACK_SIZE` = `0x3fceb710 - 0x2000`) |
| `dram0_rtos_reserved_start` | `0x3FCEEE34` | ROM 자신의 `.data/.bss` 시작. `0x3FCF0000`까지 4,556 B |

IDF의 `heap/port/memory_layout_utils.c`는 `reserved[0] = [dram0_rtos_reserved_start, SOC_DIRAM_DRAM_HIGH)`를
빼고 남은 구간을 힙으로 등록합니다. 그 4,556 B 안에는 USB/UART/BT/**coex/net80211/pp/PHY ROM 데이터**와
**Wi-Fi 인터페이스 테이블 `0x3FCEF820..0x3FCEF958`**가 들어 있습니다.

16단계까지 에뮬레이터는 이 두 필드를 모두 `0x3FCF0000`(= 예약 범위 없음)으로 발행했습니다. 그래서
`heap_init`이 `At 3FCE9710 len 68F0`(26,864 B) 한 덩어리를 힙으로 등록했고, 23M 명령 부근에서 그 블록이
할당되면서 `0x3FCEF824`(libcoexist가 `g_coex_adapter_funcs` 포인터를 두는 자리)가 덮였습니다. 그 뒤
`esp_wifi_init()`이 어댑터 vtable의 `*(ptr+32)`을 호출해 `callx8 0` → `ILLEGAL @0x0`.

고친 뒤 힙 로그는 실기와 같습니다.

```
I (26) heap_init: At 3FCC2EE8 len 26828   ← .bss 끝부터
I (26) heap_init: At 3FCE9710 len 5724    ← ROM 부트 스택 재활용
I (26) heap_init: At 3FCF0000 len 8000    ← 데이터 캐시 별칭 DRAM
I (26) heap_init: At 600FE060 len 1F88    ← RTC fast
```

### (b) `MOVSP`는 스택 포인터 아래 16바이트도 함께 옮긴다

Xtensa의 창 스필 벡터는 프레임의 `a0..a3`를 **스택 포인터 바로 아래 16바이트**에 저장합니다
(`s32e a0, a9, -16` … `s32e a3, a9, -4`, 여기서 `a9`는 피호출자의 sp). 그래서 프레임을 다시 정렬하거나
`alloca()`를 쓰는 `MOVSP`는 포인터가 **내려갈 때 그 16바이트를 새 위치로 복사**해야 합니다. 복사하지
않으면 스필된 `a0`(반환 주소, 창 증가분 포함)이 빈 자리에 남고, 언더플로 벡터가 새 위치의 이웃 로컬
변수를 "반환 주소"로 복원합니다 — 실측 증상은 `RETW`의 `a0 = 1`(`CALLINC=0`) → `ILLEGAL @0x420496fe`.

```js
// cpu/xtensa.js, MOVSP
if (newSp < oldSp) {
  const spill = [0, 1, 2, 3].map((i) => this.read32((oldSp - 16 + i * 4) >>> 0));
  for (let i = 0; i < 4; i++) this.write32((newSp - 16 + i * 4) >>> 0, spill[i]);
}
```

### 남은 관문 (19단계 기준)

1. **PHY 전체 캘리브레이션** — `GUI` 쪽: `esp_phy_init`이 NVS에 캘리브레이션 데이터가 없어
   (0x1102 = NVS_NOT_FOUND) 전체 캘리브레이션으로 내려가고, RF 프런트엔드(FE, 0x60006000)의
   `0x60006174` 비트 16을 기다리는 `0x420E8027` 루프에 머뭅니다. FE/BB 레지스터와 PLL 락을
   모델링해야 라디오 메인 화면으로 넘어갑니다.
2. **NVS 초기화 실패** — LittleFS와 무관하게 `settings init`이 UNKNOWN ERROR로 끝납니다.
3. **`textWidth()`가 0** — LGFX의 `TC_DATUM` 정렬이 지정한 x에서 시작합니다(가운데 정렬 안 됨).
   화면 내용은 정상이라 그리는 경로가 아니라 폰트 메트릭 경로를 봐야 합니다.

## 5-19. NVS 해시·`i2c_master`·PCNT (21단계)

20단계는 "설정이 읽히지 않는다"에서 끝났습니다. 21단계는 그 원인을 확정하고,
그 뒤에 있던 I²C와 엔코더를 모델링했습니다.

### (a) 설정은 `settings` 파티션, 키는 0x00 패딩 — 그리고 해시

`components/storage/storage.c`의 `storage_init()`은 **`settings`** 라벨의 NVS
파티션을 `nvs_flash_init_partition("settings")`로 열고
`nvs_open_from_partition("settings", "miniradio", …)`로 읽습니다. `nvs` 파티션은
Wi-Fi 스택의 것입니다.

키가 있는 모든 읽기는 `Page::findItem()` → `mHashList.find(start, Item(ns, type,
0, key, chunkIdx))`를 지나고, 해시는
`Item::calculateCrc32WithoutValue() & 0xFFFFFF` =
`crc32_le([nsIndex]) → crc32_le(key[16]) → crc32_le([chunkIndex])`입니다.
`Item::Item()`이 키 필드를 0xFF로 채운 뒤 `strncpy`하므로 **나머지 바이트는
0x00**입니다. 0xFF 패딩은 다른 해시 → 해시 리스트 미스 → 즉시 `NOT_FOUND`.

`Side note:` 네임스페이스 레코드는 이 함정을 피해 갑니다. `Storage::init()`이
`findItem(NS_INDEX, U8, nullptr, …)`로 **키 없이** 스캔해 네임스페이스 목록을
만들기 때문입니다. 그래서 "NVS는 열리는데(ns 레코드 OK) 키 읽기만 전부 실패"라는
증상이 나옵니다 — 20단계 48 ms의 정체입니다.

`tools/nvs-image.mjs`가 이 규칙대로 씁니다:

```
+0x00 헤더(32B): state=0xFFFFFFFE, seq, version=0xFE, reserved[19]=0xFF, crc32
+0x20 엔트리 상태표(32B): 2비트/엔트리, EMPTY=11 WRITTEN=10
+0x40 엔트리(32B): nsIndex, type, span, chunkIndex, crc32, key[16]=0x00 패딩, data[8]
```

- 네임스페이스 레코드 = `nsIndex 0`·`U8`·key=이름·값=부여된 인덱스(1부터).
- 8바이트 이하 값 = `varLength{dataSize, 0xFFFF, dataCrc32}` + inline 바이트.
- 긴 BLOB = **스팬 엔트리**: 헤더 1개(`span = 1 + ceil(size/32)`) + 32바이트
  페이로드 엔트리들. v5.5의 `Storage::readItem()`은 "인덱스 없는 이전 형식"으로
  이것을 그대로 읽습니다. `BLOB_IDX`+청크(1.2.33이 쓰는 형식)는 아직 재현하지
  않았습니다.
- `loadFlashSlots({ provision: true })`가 `settings` 파티션에 네임스페이스
  `miniradio`(`setup`=1, `settings`=92바이트 blob)을 씁니다.
  `storage_settings_t`(92 B): `magic 0x4D523033`, `freq_hz`, 모드/볼륨/밝기/플래그,
  `bw[3]`, `step_idx[3]`(-1=대역 기본), `bfo_hz`, `band_freq[16]`, `band_valid`,
  `reserved[2]`.

검증: `tests/stage21.mjs` — 두 키 해시(0x00 vs 0xFF) 비교, 페이지 CRC·상태표·
스팬·페이로드 CRC, 그리고 실기 회귀에서 `storage: 설정 값 로드: freq=97500000 Hz`.

### (b) I²C0은 `i2c_master` 드라이버의 프로토콜을 따릅니다

`i2c_master`는 **명령 하나를 쓰고 `CTR.TRANS_START`를 세운 뒤 인터럽트를
기다립니다**. 모델(`_i2cExecute`)이 맞춰야 하는 부분:

| 레지스터 | 의미 | 모델 |
|---|---|---|
| `SR 0x08` | `bus_busy`(0), `rxfifo_cnt[13:8]`, `txfifo_cnt[23:18]` | FIFO 배열 크기 |
| `DATA 0x1C` | FIFO 한 바이트 읽기/쓰기 | TX/RX 배열 |
| `INT_RAW 0x20` / `INT_CLR 0x24` / `INT_ENA 0x28` / `INT_STATUS 0x2C` | 원인 비트 / 1-쓰면-지움 / enable / RAW&ENA | `TRANS_COMPLETE bit7`, `NACK bit10` |
| `CTR 0x04` bit5 | TRANS_START(자기소거) | 쓰기 안에서 전송 실행 |
| `COMD0.. 0x58` | `byte_num[7:0]`, `op_code[13:11]` (6 restart · 1 write · 2 stop · 3 read · 4 end) | 명령 순서대로 실행 |

**주소 위상**: `i2c_master`는 `SLAVE_ADDR`(0x10)를 쓰지 않고 **주소 바이트를 TX
FIFO에 넣어** `RESTART` 다음 `WRITE`의 `byte_num`에 포함합니다. 그래서 모델은
`RESTART` 뒤 첫 WRITE 바이트를 주소로 해석합니다(`bit0` = 읽기/쓰기). 반대로
`SLAVE_ADDR`이 쓰인 버스는 legacy 드라이버로 보고 그 레지스터의 주소를 씁니다
(샘플 펌웨어가 이 경로입니다. legacy는 한 바이트 WRITE에 `byte_num=0`을 남기는
경우가 있어 TX에 데이터가 있으면 1바이트로 취급합니다).

전송이 끝나면 `INT_RAW`에 `TRANS_COMPLETE`(실패 시 `NACK`)를 세우고
`ETS_I2C_EXT0_INTR_SOURCE = 42` 레벨을 올립니다 — 드라이버 ISR이
`INT_STATUS`를 읽어 이벤트 큐로 넘기고 다음 명령을 진행합니다.

### (c) PCNT — 엔코더는 `CNT` 레지스터로 읽습니다

`driver/pulse_cnt`(=`components/encoder/encoder.c`)는 `pcnt_unit_get_count()`로
`CNT`를 읽습니다. 모델(`src/peripherals/pcnt.js`)은 실리콘 규칙입니다:

- 채널 = **edge 입력**(`PCNT_SIG_CHn`, 33+4u+2c) + **level 입력**
  (`PCNT_CTRL_CHn`, 33+4u+2+c).
- edge에서 `CONF0.chX_pos_mode/neg_mode`(0 keep, 1 increase, 2 decrease),
  level이 낮으면 `chX_lctrl_mode`(1 inverse)로 부호 반전.
- 레지스터: `CONF0`(0x00+0x0C·u) `CONF2`(상/하한, `0x7FFF/0x8000`) `CNT`(0x30+4u)
  `CTRL`(0x60, `bit 2u`=리셋 자기소거, `bit 2u+1`=일시정지), `INT_RAW/ST/ENA/CLR`.
- GPIO 연결은 `esp_rom_gpio_connect_in_signal()` = ROM `gpio_matrix_in`
  (`0x40001A94`)의 **(signal → pin)** 매핑을 SoC가 기록하고,
  `setGpioInput()`이 그 핀에 연결된 신호마다 `signalChanged()`를 부릅니다.
  실기 부팅 뒤 매핑: `33→2 34→1 35→1 36→2`, `CONF0 = 0x46490450`.

A를 채널 0 edge·B를 level, B를 채널 1 edge·A를 level로 배선하면 디텐트당 ±4가
되어 드라이버의 `÷4` 뒤에 `encoder_get_delta()`가 ±1이 됩니다
(`tests/stage21.mjs`, 실기 펌웨어의 PCNT 설정 그대로).

## 5-20. BLE는 스스로 물러나고, 메인 루프가 돈다 (22단계)

21단계의 마지막 정지(`BLE_INIT: Malloc failed` → `ILLEGAL 0x000000 @0x403829EC`)는
**힙 부족이 아니었습니다.** 그 시점 내부 DRAM 여유는 102,976바이트였고 최대 연속
블록도 같은 크기였습니다(`heap_t`의 `total_free_bytes`/`largest_free_block`을 직접
읽어 확인). 실제 원인은 두 가지입니다.

1. **컨트롤러가 ROM에 묻는 SDK 설정이 0이었습니다.** 실행 추적:

   ```
   0x4203abcc  callx8 a10          ; r_sdk_config_get_opts (0x4000504C)
   0x4203abcf  l8ui  a8, a10, 13   ; opts->ble_max_act
   0x4203abd7  slli  a10, a10, 2   ; a10 = count * 68
   0x4203abda  callx8 a5           ; malloc_internal_wrapper(size)
   ```

   ROM 스텁이 0을 돌려주면 `l8ui a8, a10=0, 13`은 주소 `0x0000000D`를 읽어 0이
   되고, `heap_caps_malloc(0, INTERNAL|DMA)`는 NULL → IDF 래퍼가
   `Malloc failed`를 찍습니다. `_initRomData()`가 이제 ROM 데이터
   (`0x3FF2D000`)에 그 구조체를 두고 13번 바이트를 10(액티비티 수)으로 채웁니다
   (`10 × 68 = 680바이트`).

2. **ESP32-S3의 BLE 컨트롤러는 Mask ROM 코드입니다.** `r_ble_util_buf_env_init`
   이하 버퍼 풀·BB/COEX 루틴은 인터프리터에 없는 ROM 코드라, 컨트롤러는 자기
   버퍼 환경을 절대 얻을 수 없습니다. 스텁이 **성공(0)**을 돌려주면 컨트롤러는
   버퍼가 있다고 믿고 진행하다 오류 경로에서 **힙에 없는 포인터를 free**해
   `assert failed: heap_caps_base.c:80 (heap != NULL)`로 패닉합니다. 스텁이
   **실패(1)**를 돌려주면 `btdm_controller_init()`이 오류를 반환하고, `bt.c`가
   자기가 잡은 `osi_funcs` 블록을 해제한 뒤 `ESP_ERR_INVALID_STATE`를 돌려주며,
   `nimble_port_init()` → `ble.c: nimble_port_init failed 257`로 펌웨어 자신의
   오류 경로를 타고 `app_main()`이 `while (1)`로 넘어갑니다. **BLE는 모델에
   없다는 사실을 ROM 경계에서 정직하게 알리는 쪽**이 맞습니다.

그 결과 실기 펌웨어의 메인 루프가 돌고, 엔코더가 끝-단으로 동작합니다:

```
PCNT(±4) → encoder_get_delta() → on_encoder() → radio_apply()
        → FM_TUNE_FREQ(9760) → page_radio() → display_flush()
```

| 항목 | 부팅 직후 | 디텐트 1칸(CW) |
|---|---|---|
| SI4732 | 97.50 MHz | **97.60 MHz** |
| 마지막 명령 | `FM_RSQ_STATUS` | `FM_TUNE_FREQ (0,38,32)` |
| 패널 | 246,500 px | **300,900 px** |
| 프레임버퍼 | — | 43픽셀 변화 |

### 같이 고친 것

- **RTC(LP) RAM 창**: ESP32-S3는 `0x600FE000`(SOC_RTC_SLOW_MEM_BASE)이고
  ESP32 클래식의 `0x50000000`이 아닙니다. 앱 이미지가 `0x600FE000`에
  RTC_DATA_ATTR 세그먼트를 싣고 부팅 로그도 `At 600FE060 len 1F88`입니다.
  두 주소가 같은 8 KiB를 가리키도록 `rtcSlowOffset()`을 두고, `read32/write32`가
  MMIO보다 먼저 RTC를 보게 했습니다(그 전에는 32비트 접근이 주변장치 창으로
  새어 나갔습니다).
- **INVON은 색 변환이 아닙니다**: 이 IPS 모듈의 `INVON (0x21)`은 유리 극성
  보정이라, `toRGBA()`에서 `~p`를 한 번 더 하면 어두운 UI가 크림색이 됩니다.
  `inverted`는 패널 상태로만 남깁니다(`MADCTL`의 `MY`를 두 번 적용하지 않는 것과
  같은 원리).
- **브라우저 로딩**: `src/soc/esp32s3.js`가 `tools/nvs-image.mjs`(CLI 래퍼,
  `node:fs` import)를 가져오고 있어 `index.html`의 모듈 그래프가 로드 시점에
  죽었습니다. NVS 포맷은 `src/soc/nvs-image.js`(Node import·`Buffer` 없음)로
  옮기고, `tools/nvs-image.mjs`는 `node:fs`만 가진 CLI로 남겼습니다.
  `tests/lib/browser-safe.mjs`가 `src/main.js`에서 닿는 모든 모듈의 import를
  훑어 `node:`·bare import·`require()`·`Buffer`를 찾습니다.
- **모바일 프레임 예산**: `tick()`이 `soc.run(200000)`을 한 번에 돌려 Android
  브라우저 메인 스레드를 150~300 ms 잡았습니다(터치 먹통). 5,000명령 단위로
  자르고 프레임당 6 ms 예산으로 제한합니다.

### 남은 관문 (23단계 기준)

1. **BLE 자체** — 위 2번(Mask ROM 코드 부재)이라 이 모델에서는 브링업하지
   않습니다. 펌웨어는 정상 오류 경로로 넘어갑니다.
2. **NVS `BLOB_IDX` 형식** — 1.2.33이 쓰는 v2 blob(인덱스 + 청크)은 아직
   재현하지 않았습니다(현재는 v1 스팬 형식으로 프로비저닝).

(`textWidth()`는 23단계에서 해결됐습니다 — 아래 5-21.)

## 5-21. LSAI 변위는 8비트다 — `textWidth()`가 살아나고 화면이 실기 배치가 된다 (23단계)

22단계의 화면은 **읽을 수는 있었지만 배치가 틀렸습니다**: `MHz`가 `97.50` 위에
겹쳐 찍히고, 헤더 우측 `VOL 40 BRT 100`은 화면 밖으로 나가 `VO`만 남았고, 우측
파라미터 칸은 `BW AUTO ST 100K` 대신 `A100K`, `BFO +0 AGC AUTO SM 4` 대신 `+A4M`,
`AFC -- AVC 63 SQ OFF` 대신 `-60FF`가 찍혔습니다.

원인은 **명령어 한 필드**였습니다. LSI/SSI(opcode 3, LSAI 계열)의 변위는 RRI8
계열과 같은 **8비트 필드**를 4배 스케일해 씁니다. objdump로 확인한 인코딩:

```
42049cf8  lsi f0, a7, 152     ; 26 07 03  → imm8 = 0x26 = 38, 38 × 4 = 152
420000e9  lsi f2, a0, 0x100   ; 40 00 23  → imm8 = 0x40 = 64, 64 × 4 = 256
```

해석기는 `{op2[0], op1}`의 5비트만 읽어 **0..124바이트**까지만 맞았습니다. 128바이트
이상은 `off - 128`로 감겨 엉뚱한 필드를 읽었습니다. LGFX는 `TextStyle`을
`LGFXBase` 안에 두므로 `int32_t sx = 65536 * _text_style.size_x;`가
`lsi f0, a7, 152`가 되고, 이 변위가 `a7 + 24`(값이 0인 다른 필드)를 읽어
**`size_x`가 0.0**이 됐습니다. 그러면 `sx = 0` → `textWidth()`가 **항상 0**:

- `draw_string()`의 datum 보정이 폭 0을 빼므로 우측 정렬 텍스트가 **오른쪽
  끝(x=312)에서 시작**해 화면 밖으로 나갔습니다(헤더 `VO`).
- `adv_kv()`는 `x += textWidth(label)`로 다음 칸을 잡으므로 라벨과 값이 **같은
  x에 겹쳐** 마지막에 그린 글자만 남았습니다(`A100K`).
- `UC_FREQ`는 단위를 `x + 6 + textWidth(num)`에 그리므로 `MHz`가 숫자 위로
  올라왔습니다.

글자 모양은 왜 멀쩡했을까요 — `IFont::drawChar()`는 **자기 반환값**(`fontWidth *
sx >> 16`)으로 커서를 넘기고, 넘겨받는 `style` 포인터는 이미 `&_text_style`로
편향돼 있어 작은 변위(`lsi f0, a7, 12`)만 씁니다. 그래서 5비트 디코드로도
맞았고, **폭만 0**이었습니다.

수정은 한 줄입니다:

```js
// cpu/xtensa.js, op0 = 3 (LSAI)
const off = (((op2 << 4) | op1) << 2);   // imm8 전체 × 4
```

| 항목 | 22단계 | 23단계 |
|---|---|---|
| `textWidth("97.50")` (Font4) | 0 | **약 62 px** |
| `MHz` 왼쪽 좌표 | 13 | **80** |
| 헤더 `VOL 40 BRT 100` | 312..396(잘림) | **222..310** |
| 파라미터 1행 | `A100K` (x 180..208) | `BW AUTO ST 100K` (x 180..268) |
| 파라미터 2행 | `+A4M` | `BFO +0 AGC AUTO SM 4` (180..286) |
| 파라미터 3행 | `-60FF` | `AFC -- AVC 63 SQ OFF` (180..298) |

패널 픽셀 수(246,500)와 주파수·상태 값은 22단계와 같습니다 — 바뀐 것은 배치뿐이며,
그 배치가 곧 사용자가 본 "많이 생략됐고 잘렸다"는 증상이었습니다.

검증: `tests/stage23.mjs` (26검사) — LSAI 변위 단위 검사(`lsi f0,a7,152`,
`lsi f2,a0,0x100`, `ssi f0,a7,152`, 경계값 `116`, 그리고 `&_text_style` 기준
작은 변위 회귀), 실기 프레임의 배치(숫자와 `MHz`의 x 분리, 헤더 상태줄이
222..310 안에 완전히 들어옴, 세 줄이 x=180에서 시작해 255px 이상 뻗음,
라벨/값 사이 간격 ≥5px). 22단계의 픽셀 비교만으로는 잡히지 않던 회귀입니다.

## 5-25. 디코드 캐시와 Web Worker (25단계)

### 실행 파이프라인

```
page (UI thread)                    worker thread
  engine.loadFlashSlots(...)  ─────▶  SocEngine.handle({t:'loadFlash', slots})
  engine.start()              ─────▶  {t:'start'}  → running = true
                                      loop: SocEngine.step(10ms, 40k) → flush()
  onMessage({t:'frame'})      ◀─────   {t:'frame', fb:Uint16Array(320x170), y0,y1}  (transfer)
  onMessage({t:'state'})      ◀─────   {t:'state', insns, regs, uart, si, wifi, pinmap}  (5/s)
  engine.send({t:'gpio'})     ─────▶   handle → soc.setGpioInput(pin, v)  (즉시)
  engine.send({t:'gpioHold'}) ─────▶   handle → soc.pulseGpioInput(pin, v, ms)
```

### 키 → 엔코더 핀 (`src/ui/keys.js`)

네 키는 모두 **보드 핀맵의 엔코더 핀**을 움직입니다. 핀맵은 페이지가 소유하고 부팅할 때마다
엔진에 넘기며, 프리셋이 없는 핀맵(`PinMap.fromJSON({})`)은 **보드 기본값**(ATS-Mini V4)입니다.

| 키 | 하는 일 |
|---|---|
| ◀ / ▶ | `ENC_A`/`ENC_B` 쿼드러처 한 디텐트: 휴지 11 → 01 → 00 → 10 → 11 (반대는 11 → 10 → 00 → 01 → 11). 시작·끝을 휴지 레벨로 맞춰 디텐트마다 PCNT 가 정확히 ±4 |
| OK | `ENC_SW` 를 **250 ms(에뮬레이션 시간)** 로우로 — 펌웨어의 30 ms 디바운스를 넘기고 0.8초에는 못 미치는 짧은 누름 |
| LONG | 같은 핀을 **1100 ms** 로우로 — 0.8초 임계값 + 루프가 누름과 뗌을 볼 여유 |

누름 길이를 페이지 시간이 아니라 **칩 클럭**으로 정하는 이유: 펌웨어의 `button_poll()` 은 자기
클럭으로 30 ms 를 디바운스하고 800 ms 를 긴 누름으로 보는데, 에뮬레이터 코어는 에뮬레이션 1초에
명령 약 100만 개를 처리합니다. 메인 루프가 100 ms 에 몇 번만 스위치를 보므로 페이지의 벽시계
타이머는 다음 관찰 전에 사라집니다. 그래서 핀을 로우로 내린 뒤 `inputPulses` 큐에
`clockCycles + ms·cpuFreq` 를 넣고, `run()` 이 양자 사이에서 그 시각이 된 펄스를 풀어 줍니다
(`soc.pulseGpioInput`). 결과는 에뮬레이터 속도와 무관하고, 포인터업·키업이 유실돼도 눌린 채
남는 상태가 없습니다.

부팅 시점에는 세 핀 모두 **하이(풀업)** 입니다. `ENC_SW` 가 로우면 펌웨어는 노브를 누른 채로
보고 엔코더 회전을 자릿수 선택으로 쓰기 때문에, 핀맵을 넘길 때마다 `idle()` 로 A·B·SW 를 올립니다.

`Worker`가 없으면 같은 `SocEngine`을 페이지 스레드에서 rAF로 돌리고, `engine-client.js`는 `soc`로
진짜 `ESP32S3`를 노출합니다. 그래서 `src/main.js`는 두 경우에 같은 코드를 씁니다(로드 결과만 콜백으로 받습니다).

### 명령 실행: 두 경로, 하나의 의미

| 경로 | 언제 | 하는 일 |
|---|---|---|
| `execFast(op, pc, slot)` | `decode()`가 연산 번호를 붙인 형태 | 캐시된 피연산자로 바로 실행. `ar()`/`setAr()`의 창 검사와 **레지스터를 읽는 순서**까지 인터프리터와 같게 유지(윈도 오버플로가 같은 명령에서 걸려야 재실행이 같습니다) |
| `exec16` / `exec24` | 연산 번호 0(부동소수점·`s32c1i`·L32E/S32E·TLB·`rer`/`wer`·미구현 `sext`/`mul` 형태), 그리고 캐시가 꺼진 코어 | 기존 그대로. **기준 구현**이며 `lastInsn`도 여기서 만들어집니다 |

### 무효화 계약

디코드 캐시가 틀리지 않으려면 "이 주소의 바이트가 바뀌었다"를 아는 두 주체가 모두 알려야 합니다.

- **CPU**: `write8/16/32` → `_evictCode(addr, len)`. 2바이트 정렬·최대 3바이트 길이이므로 덮일 수 있는
  시작 주소는 `[addr-2, addr+len-1]`뿐이고, 직접 매핑이라 슬롯 몇 개만 보면 됩니다. 코드 범위
  (`cPcMin..cPcMax`) 밖의 스택/힙 쓰기는 비교 두 번으로 끝납니다.
- **버스(SoC)**: `markCode(pc)`로 64 KiB 페이지를 표시하고, `write8/16/32`·PSRAM 창 쓰기·플래시
  소거/프로그램·MMU 테이블 쓰기가 그 페이지에 닿으면 `flushCode()` — 세대 카운터 하나를 올려 두 코어의
  캐시를 한 번에 무효화합니다. `reset()`도 같은 일을 합니다.

### 인터럽트 스윕 게이트

`checkInterrupts()`는 이제 매 명령 `_refreshInterrupts()`를 부르지 않습니다. 스윕은
`_irqNext`(다음 USB SOF 프레임, 다음 SYSTIMER 비교기 도달 사이클)까지만 기다렸다가 돌고,
`pending & INTENABLE` 검사는 매 명령 그대로입니다. 타이머 레지스터 쓰기·CPU 클럭 변경·리셋은
`_irqNext = -Infinity`로 즉시 스윕을 부릅니다. TIMG 알람이 걸려 있으면(32비트 카운터가 감싸므로
사이클 마감을 계산하지 않습니다) 예전처럼 매 명령 스윕합니다.

### SAR ADC: 패드에 걸린 레벨을 테스트가 정한다

`src/peripherals/adc.js`가 ADC1(GPIO 1~10)·ADC2(GPIO 11~20)의 RTC 원샷 변환을 맡습니다. 드라이버가
하는 일은 두 번의 쓰기뿐입니다.

1. `SENS_SAR_MEASn_CTRL2`(ADC1 `0x0C`, ADC2 `0x30`)에 `EN_PAD`(bit 30:19)로 채널 비트를 세우고
   `START_FORCE`(bit 18)를 세웁니다.
2. 같은 레지스터에 `START_SAR`(bit 17)를 씁니다. 실리콘은 몇 ADC 클록 뒤 `DONE_SAR`(bit 16)와
   하위 16비트에 결과를 올리고, 드라이버는 그 비트를 폴링합니다. 모델은 같은 쓰기 안에서 변환을
   끝내므로 폴링 루프가 항상 결과를 봅니다.

측정값은 패드에 무엇이 물렸느냐의 문제라 모델이 알 수 없습니다. 그래서 다음 두 가지로 준다.

```js
soc.setAdcSample(11, 0x900);                       // 고정 레벨 (12비트)
soc.setAdcWave(11, (us) => (us % 1428 < 714 ? 0x9C0 : 0x440));   // 파형 (마이크로초)
soc.adc.adc2.state();                              // { conversions, lastPin, lastValue, inputs, waves }
```

아무것도 걸지 않은 패드는 중간값(`0x800`)입니다. 배터리 분압(GPIO 4 = ADC1 ch3)처럼 부팅 중에
읽는 값이 이 경로로 들어오고, 디코더처럼 파형을 넣어야 하는 곳은 `setAdcWave`를 씁니다.
`noise` 옵션을 주면 결정적인 디더가 더해집니다.

### 부동소수점: 나눗셈·제곱근 시퀀스와 `BT`/`BF`, `MOVF`/`MOVT`

LX7에는 IEEE 나눗셈·제곱근 명령이 없습니다. libgcc의 `__ieee754_sqrtf`/`__divsf3`는 `SQRT0.S`나
`DIV0.S`로 시작해 `DIVN.S`로 끝나는 뉴턴-랩슨 시퀀스를 돌리고, 지수 보정값을 두 피연산자의 상위
비트에 실어 나릅니다. `src/cpu/xtensa.js`는 이 시퀀스를 **한 단위로** 실행합니다.

- `SQRT0.S`(`op2=0xF, t=9`)에서 입력을, `DIV0.S`(`t=7`)에서 제수와 피제수를 기억합니다. 피제수는
  직전 `WFR` 두 개 중 제수 레지스터가 아닌 값입니다(`__divsf3`가 `wfr f1,a2` → `wfr f2,a3` 순서).
- `DIVN.S`(`op2=7`)에서 시퀀스가 진행 중이면 IEEE 결과(`sqrt(x)` 또는 `a/b`)를 목적지 레지스터에
  씁니다. 진행 중이 아니면 평범한 융합 곱셈-덧셈입니다.
- 사이에 있는 `MADDN.S`(op2=6, `fr + fs*ft`), `NEXP01.S`(|x|를 [1,4)로 좁히고 부호 반전),
  `MKSADJ.S`/`MKDADJ.S`(보정량), `ADDEXP.S`/`ADDEXPM.S`(지수 합), `CONST.S`(#0=0, #1=1, #2=2,
  #3=0.5), `RECIP0.S`/`RSQRT0.S`도 각각 구현되어 있어 시퀀스 중간에 레지스터를 읽어도 값이 나옵니다.

같은 경로에서 두 명령이 더 필요했습니다.

- **`BT`/`BF`** (`op0=6, t=7, n=3`, `r=1`=BT / `r=0`=BF): 불리언 레지스터 하나로 분기하고, 8비트
  부호 오프셋이 bit 23:16에 있습니다. newlib의 `sqrtf()`가 인자를 NaN 검사하며 `un.s` + `bt`를
  쓰므로, 톤을 디코드하는 펌웨어는 첫 블록에서 이 쌍을 만납니다.
- **`MOVF`/`MOVT`** (`op1=3, op2=0xC/0xD`): 불리언 레지스터 조건으로 일반 레지스터를 옮깁니다.
  `cond ? a : b`가 이 쌍으로 컴파일되고, libgcc 부동소수 헬퍼의 부호 보정이 그렇게 짜여 있습니다.

## 6. 어디를 고치면 무엇이 바뀌나

| 증상 | 보는 곳 |
|---|---|
| 부팅이 특정 폴링에서 멈춤 | `_systimerWrite`, `_rtcCntlWrite`, SPI USR, `plainRegs` 읽기 값 |
| `ILLEGAL 0x…` | `src/cpu/xtensa.js`의 해당 op0/op1/op2 분기, `tests/unit-encoding.mjs`에 케이스 추가 |
| 구조체 필드가 128바이트를 넘는 순간 값이 어긋남 | RRI8 오프셋이 **unsigned**인지(`_ls`/`case 0x2`), `ADDI`/`ADDMI`만 signed인지 — 13단계. **LSI/SSI도 같은 8비트 필드**(`case 0x3`, 4배 스케일) — 23단계 |
| 글자가 겹치거나 우측 정렬이 화면 밖으로 나감 | `textWidth()`가 0인지 = LGFX `size_x`(`lsi f0, a7, 152`)가 0으로 읽히는지 — LSAI 변위 디코드, 23단계 |
| `LOOP` 루프가 N−1회만 돌거나 LEND 명령이 이상하게 실행됨 | 백엣지(`LCOUNT` 감소 후 무조건 `LBEG`)와 “분기로 LEND에 오면 탈출” — 13단계 |
| 힙/TLSF가 이상하게 동작 | 먼저 `SSAI`, `SSL/SSR→SAR`, `SLL/SRL`, `SEXT`, `SALT` 디코드 확인 — 산술이 틀리면 힙이 먼저 깨집니다(`tests/unit-cpu-extras.mjs`) |
| `memspi: no response` / 플래시 인식 실패 | `_spiFlashCommand`의 명령·`W0(0x58)`·`MISO_DLEN`, `_sfdpTable` |
| `failed to erase … err 263`(TIMEOUT) | `_spiFlashCmdRegister`(CMD 비트), `W*` 바이트 순서, `_flashStatus`(WEL) |
| littlefs `Corrupted dir pair` | 플래시가 아니라 **MMIO 바이트 레인**(`read8`이 `addr&3`을 봐야 함) — 12단계에서 원인 확인·수정 |
| ADC 폴링에서 멈춤 | `_sensWrite`(`DONE_SAR` bit16)·`_sensRead`, SENS 페이지 분배, `src/peripherals/adc.js`의 `EN_PAD` 디코드 |
| 디코더가 톤을 못 듣거나 `sqrt0.s`/`div0.s`에서 `ILLEGAL` | `src/cpu/xtensa.js`의 부동소수 시퀀스(`fpSeq`, `DIVN.S`)·`BT`/`BF`·`MOVF`/`MOVT`, `setAdcWave`의 주입 시간축 |
| `setjmp`/`longjmp`가 엉뚱한 곳으로 튐 | `wsr WINDOWSTART`가 `ws`를 갱신하는지, ROM `setjmp` HLE의 jmp_buf 오프셋(b+4/b+48/b+64) — 14단계 |
| 레지스터 값이 함수 호출 사이에 바뀜 | 창 겹침: 접근 차단이 `i>>2 > freeWindows`(자유 창 런)인지 — 15단계, `tests/stage15.mjs` |
| 1 ms 틱이 안 돌거나 ISR이 안 끝남 | SYSTIMER 카운터 load/apply, `UNITn_VALUE` HI/LO, `REAL_TARGET` 주기 — 16단계, `tests/stage16.mjs` |
| 태스크 첫 실행에서 인자가 0으로 보임 | `WSR.PS`의 INTLEVEL 규칙과 `RFE` — 16단계(`tests/stage16.mjs`), 다음: CPU1 첫 컨텍스트 복원 |
| 같은 이미지가 호출 방식에 따라 다르게 부팅 | `run()` 인터리브가 예산에 의존하지 않는지 — 16단계 |
| 화면이 안 나옴 | `pixelsWritten`, `lcdCam`/`st7789` 모델, 핀맵 `lcd.*` |
| Wi-Fi `callx8 0` / ROM 데이터가 덮임 | `_initRomData`의 `ets_rom_layout_t` 두 값(0x3FCE9710 / 0x3FCEEE34) — 18단계 |
| `RETW`가 `a0=1`로 `ILLEGAL` | `MOVSP`가 스필 영역 16바이트를 옮기는지 — 18단계(`tests/stage18.mjs`) |
| 엔코더가 안 먹음 | `pinmap.encoder.*`(키 아래 줄에 표시되는 GPIO 가 보드와 같은지), `setGpioInput`/`gpioHold` 경로, 부팅 시 `ENC_SW` 레벨, 펌웨어의 디바운스 설정 |
| OK / LONG 이 안 먹음 | `src/ui/keys.js` 의 펄스 길이(에뮬레이션 ms)와 `soc.pulseGpioInput` → `run()` 의 `_applyInputPulses` |
