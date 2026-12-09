# ATS-Mini Web Emulator — stage 25

ATS-Mini(ESP32-S3 + SI4732)를 브라우저에서 흉내내는 에뮬레이터입니다.
순수 ES Modules + Canvas + Web Audio로만 되어 있어 **빌드 도구가 필요 없습니다.**
`index.html`을 정적 서버로 열면 바로 실행됩니다.

- 대상 보드: **ATS-Mini V4 실기 회로**(ESP32-S3 N16R8, ST7789 320×170 8-bit 8080 병렬, SI4732)
- 실행되는 것: 실제 `.bin` 안의 **Xtensa LX7 명령어**를 인터프리터가 한 개씩 실행
- 1단계: 부팅(이미지 로드) · CPU · 메모리/플래시 MMU · UART0 · ST7789 · 가상 SI4732 · 가상 Wi-Fi/BLE · 커스텀 핀맵
- 2단계: MAP/디코더 정합성 · 실제 MMU 테이블/캐시 컨트롤러(EXTMEM) · RTC/TIMG0/SYSTIMER · 인터럽트 디스패치 · V4 실기 핀맵 · 실기 `.bin` 부팅 트레이스
- 3단계: 윈도우 레지스터 모델 교체 · 디코더 정정(MOVI.N/SLLI/SRLI) · ROM libgcc(64비트 연산)·regi2c·OPI 플래시 실행기 스텁 · RTC 슬로우시계/타임 레지스터 · TIMG 실레지스터 맵 · `LCD_CAM`(0x60041000) 8비트 8080 병렬 LCD + `GDMA`(0x6003F000) 디스크립터 체인
- 4단계: **`SALT/SALTU` 실명령 구현(비교 명령) · PSRAM MMU 매핑·메모리 테스트 통과 · 듀얼 코어(CPU1 부팅·APP CPU 해제·코어별 인터럽트) · ROM 데이터 영역(`ets_rom_layout_p`) · `qsort`(게스트 콜백) · SPI0/1 플래시 명령 엔진 · I2C_ANA_MST · 미모델 MMIO 일반 레지스터 뱅크 · 칩/보드 프로필 분리**
- 5단계: **멀티 슬롯 플래셔(부트로더 `0x0`·파티션 `0x8000`·앱 자동 오프셋·추가 데이터) + 2차 부트로더/앱 직부팅 선택 · ◀ OK ▶ LONG 4버튼 조작부 · `SSAI` 즉치 디코드 수정 · `SYSTIMER` UNIT_OP 핸드셰이크와 VALUE_LO/HI 순서 · `SALT`(op2=7) 인코딩 · SPI_MEM USR 플래시 읽기 엔진 — 그 결과 `heap_caps_init`을 완전히 통과**
- 6단계: **PSRAM 힙 TLSF 막힘의 진짜 원인인 `SSL/SSR` 시프트 레지스터 규약과 `SLL/SRL` 수정 · `SEXT` · `RUR/WUR`(THREADPTR) · SPI_MEM 수신 레지스터 `W0` 오프셋(0x58) + SFDP/상태 레지스터 모델 → **`esp_flash_init` 통과** · SENS(SAR ADC) 변환 완료 비트 → ADC 폴링 통과 · XTOS/`xthal` 인터럽트 ROM 스텁 + CCOMPARE·TIMG0 레벨 인터럽트 — 그 결과 `heap_init` 이후 `spi_flash`·`efuse`·`sleep_gpio`·`coexist`까지 실행**
- 7단계: **외부 메모리 창을 실제 32MB d-bus/I-bus(512 × 64KB 엔트리)로 재구성 · `SYSTEM_CPU_INTR_FROM_CPU_0..3` 크로스코어 IPI · `rom_spiflash_legacy_data`(칩 크기 16MB)·SFDP 밀도 정정 · ROM `MD5Init/Update/Final`·`ets_sha_*`·`esp_rom_spiflash_read/write/erase` 구현 — 그 결과 2차 부트로더의 `mismatch chip ID`가 사라지고 파티션 테이블 검증·OTA 슬롯 스캔까지 진행**
- 8단계: **레벨1 인터럽트 벡터 규칙(`PS.UM=1 → VECBASE+0x340`, `EXCCAUSE=4`) · `RFE`/`RFI`/`RFWO`/`RFWU` 의미와 디코딩 · `CALLn`/`RETW`의 상위 2비트 호출 크기 규약 · `L32E`/`S32E` 단일 레지스터 · 실제 윈도 레지스터 링(16×4, `rotw` mod 16)과 윈도 오버플로/언더플로 예외 · 앱 진입 `PS.WOE=1` — 그 결과 첫 레벨1 인터럽트가 user vector로 전달되어 ISR·컨텍스트 저장/복원이 실제로 실행**
- 9단계: **IRQ 복귀 경로 장애물 제거(`RSIL`의 부작용 커밋 순서 → 하드웨어처럼 페널티 없이 재실행) · 코어1 시작 상태(`PS.WOE=1`)와 **코어별 부트 스택** — 그 결과 실기 앱이 `main_task: Started on CPU0` · `Calling app_main()`까지 진행하고, 앱 자체 초기화(eibi · NVS · LittleFS)를 실행**
- 10단계: **캐시 MMU 512엔트리 테이블 하나를 d-bus/I-bus 두 창이 공유**(실리콘과 동일) — 그 결과 `esp_mmu_vaddr_to_paddr` abort가 사라지고 LittleFS가 파티션을 찾아 마운트/포맷까지 진행
- 11단계: **SPI0/1 플래시 명령 엔진을 IDF 드라이버가 쓰는 하드웨어 비트까지 모델링**(`cmd.flash_wren/se/be/ce/pp/rdsr/rdid`, `SPI_MEM_W*` 리틀엔디언, `ADDR[31:24]`=PP 길이, `WRSR` SR1/SR2) — `failed to erase ... err 263`(ESP_ERR_TIMEOUT)이 사라지고 **소거·페이지 쓰기·상태 폴백이 실제로 동작**합니다. LittleFS 포맷이 **CRC까지 유효한 슈퍼블록**을 기록·검증합니다. 저장소 루트에 `netlify.toml` 추가(빌드 없이 `.` 정적 배포)
- 14단계: **Xtensa 윈도우드 ABI의 `setjmp`/`longjmp`** — `WINDOWSTART`/`WINDOWBASE`를 실제 레지스터로 만들고(read-back 포함), ROM `setjmp`(0x4000144C) HLE가 **newlib `jmp_buf` 68바이트 레이아웃**을 그대로 쓰게 했습니다. `longjmp`가 창을 모두 무효화(`wsr WINDOWSTART`)한 뒤 `RETW`→**윈도우 언더플로 벡터**로 a0..a3를 되살리는 경로가 이제 실제로 돕니다. 그 결과 **Lua 셀프테스트의 오류 경로가 끝까지 돌아 앱이 `display_init` 앞까지 진행**합니다(다음 관문: 창 겹침 레지스터 오염)
- 17단계: **실기 펌웨어가 `display_init()`을 통과해 패널을 실제로 구동**(`LovyanGFX init ok` · `sprite 320x170 (PSRAM)` · 패널 167,991픽셀)
- 18단계: **ROM 레이아웃 표(`ets_rom_layout_t`) 정정 → Wi-Fi `callx8 0` 돌파** · **`MOVSP`의 스필 영역 이동 구현** — 그 결과 `esp_wifi_init()`이 COEX 어댑터를 지나 `wifi_init: WiFi RX IRAM OP enabled`까지 반환하고, 스프라이트 그리기 루프의 `RETW a0=1` 트랩이 사라졌습니다. 프레임 내용(줄무늬)은 아직 남은 작업입니다
- 19단계: **실기 펌웨어가 패널에 정상 스플래시를 그립니다** — 8080 버스 규약(2-cycle 명령의 둘째 바이트·`LCD_MISC`의 D/C·픽셀 버스트 앞 4바이트 헤더)과 이 모듈의 창/오프셋 모델(170×320·offset 35·`MV|MY`)을 바로잡아 세로 줄무늬가 사라졌습니다. **`esp_wifi_init()`의 `abort()`도 돌파**(SHA 가속기 모델·PHY ROM 함수 표·아날로그 I²C 상태·온도 센서)해 PHY 초기화까지 진행합니다. **웹 UI 전면 개선** — 키보드 전역 바인딩, OK가 더 이상 음소거를 토글하지 않음, 앱 `.bin` 자동 `0x10000` 배치, 플래시 맵 겹침 수정, 접이식 패널
- 20단계: **PHY 전체 캘리브레이션이 끝까지 돕니다** — RF 프런트엔드(FE, `0x60006000`)의 캘리브레이션 완료 비트와 Wi-Fi MAC 전원(클럭 도메인) 핸드셰이크를 모델링해 `phy_init`이 **캘리브레이션 표를 저장**하고 지나갑니다. 그 뒤 `esp_wifi_start()`의 AP 브링업이 MAC 핸드셰이크를 통과합니다. **ROM `crc32_le`/`crc32_be` HLE**(NVS 페이지·엔트리 체크섬이 실제 값이 됨) · **`software_reset` 스텁**(`esp_restart()` 관측·코어 정지) · **`tools/nvs-image.mjs`**(실기 NVS 페이지 포맷으로 프로비저닝 이미지 생성, `--provision`)를 추가했습니다. 부팅은 첫 부팅 설정 마법사(`wifi_start_apsta()`)의 Wi-Fi AP 시작에서 멈춥니다(아래 20단계 참고)
- 21단계: **실기 펌웨어가 라디오 메인 화면(`page_radio()`)을 그립니다** — NVS가 열리지 않던 진짜 원인은 ① 설정이 `nvs`가 아니라 **`settings` 파티션**에 있고 ② NVS 엔트리 키의 16바이트 필드가 **0xFF가 아니라 0x00 패딩**(아이템 해시에 그대로 들어감)이라는 두 가지였습니다. `loadFlashSlots({ provision: true })`가 마법사를 마친 기기의 `settings` 파티션(네임스페이스 `miniradio`: `setup`=1 + 92바이트 설정 blob)을 씁니다. **IDF 5.5 `i2c_master` 드라이버**(명령 1개 단위 전송 + 인터럽트)를 모델링해 가상 SI4732가 실제로 ACK하고 `si4732: init ok` → **`start band=VHF mode=FM freq=97500000 Hz`**까지 갑니다. **PCNT(펄스 카운터)**와 GPIO 매트릭스 입력 라우팅을 모델링해 EC11 엔코더가 디텐트당 4펄스로 셉니다. 부팅은 화면을 그린 뒤 **BLE/NimBLE 브링업**에서 멈춥니다(아래 21단계 참고)
- 22단계: **메인 루프가 돌고, 엔코더가 실제로 주파수를 바꿉니다** — `BLE_INIT: Malloc failed`는 힙 부족이 아니라 ① **BT 컨트롤러가 ROM에 묻는 SDK 설정**(`r_sdk_config_get_opts`, 13번 바이트 × 68바이트)을 스텁이 0으로 돌려줘 **0바이트 할당**이 된 것, ② ESP32-S3의 BLE 컨트롤러가 **Mask ROM 코드**라 이 모델에 존재할 수 없다는 것이었습니다. ROM 설정을 데이터로 채우고 버퍼 풀 ROM 항목이 실패를 알리게 하자 `esp_bt_controller_init -9` → `nimble_port_init failed 257` → `app_main()`의 `while(1)`로 **펌웨어 자신의 오류 경로**를 타고 넘어갑니다. 그 상태에서 EC11 디텐트 한 칸이 **97.50 → 97.60 MHz**, `FM_TUNE_FREQ` 전송, 패널 246,500 → 300,900픽셀 재그리기까지 끝-단으로 확인됩니다. 함께: **INVON 색 반전 제거**(IPS 극성 보정은 색 변환이 아님), **`src/soc/nvs-image.js` 분리**(브라우저가 `node:fs`를 끌어와 로딩이 죽던 문제) + **import 그래프 브라우저 안전성 테스트**, **모바일 먹통 수정**(`tick()` 5,000명령/6 ms 예산), RTC RAM을 S3 창 `0x600FE000`으로
- 23단계: **글자 배치가 실기대로 나옵니다 — `textWidth()`의 진짜 원인은 LSI/SSI 변위 필드** — 22단계 화면은 읽을 수는 있었지만 `MHz`가 `97.50` 위에 겹치고, 헤더 `VOL 40 BRT 100`이 `VO`만 남고, 파라미터 칸이 `A100K`/`+A4M`/`-60FF`로 뭉쳤습니다. 원인은 LGFX가 아니라 **명령 해석기**였습니다: LSI/SSI(opcode 3)의 변위는 RRI8과 같은 **8비트 필드**(×4)인데 해석기는 5비트만 읽어 **128바이트 이상이 `off-128`로 감겼습니다**. `int32_t sx = 65536 * _text_style.size_x;`가 `lsi f0, a7, 152`로 컴파일되므로 `size_x`를 `a7+24`(0인 필드)에서 읽어 **0.0** → `sx=0` → **모든 `textWidth()`가 0**이 됐고, 우측 정렬은 오른쪽 끝에서 시작하고 `adv_kv()`는 라벨/값을 같은 x에 겹쳐 그렸습니다(글자 모양은 `drawChar()`가 자기 반환값으로 커서를 넘겨서 멀쩡했습니다). 한 줄 수정 `((op2<<4)|op1)<<2` 뒤: `MHz`는 x=80에, 헤더는 222..310에 완전히 들어오고, 세 줄이 `BW AUTO ST 100K`(180..268)·`BFO +0 AGC AUTO SM 4`(180..286)·`AFC -- AVC 63 SQ OFF`(180..298)로 나옵니다. **`tests/stage23.mjs`** (26검사) 추가
- 25단계: **명령 처리량 2.7배 — 디코드 캐시 + Web Worker** — 인터프리터가 **매 사이클 명령어를 다시 읽고 다시 쪼개고** 있었고, **인터럽트 스윕이 명령마다 BigInt로 SYSTIMER를 세고** 있었습니다. `src/cpu/xtensa.js`에 **PC별 디코드 캐시**(직접 매핑 16K, 세대 카운터 무효화)를 넣어 필드 분해·길이·역어셈블 문자열을 한 번만 만들고, 흔한 형태는 **캐시된 피연산자로 바로 실행**(`execFast`)하며 흔치 않은 형태(부동소수점·원자 연산·L32E/S32E·TLB·RER/WER)는 기존 `exec16`/`exec24`가 그대로 기준 구현으로 남습니다. 코드를 덮는 쓰기는 **CPU 스토어에서 인접 엔트리를 즉시 제거**하고, 로더·DMA·플래시 프로그램·MMU 재매핑은 SoC가 64 KiB 코드 페이지 비트맵으로 캐시를 비웁니다. SYSTIMER 비교기는 **다음 도달 사이클**을 미리 계산해 숫자 비교 하나로 바꾸고, 그 사이클 전에는 인터럽트 스윕 자체를 건너뜁니다. 그리고 **SoC를 Web Worker로 옮겨**(`src/engine/`) 페이지 스레드가 펌웨어 명령을 하나도 실행하지 않게 했습니다 — 버튼·엔코더·파일 드롭이 부팅 중에도 즉시 먹고, Worker는 rAF에 묶이지 않고 최대 속도로 돕니다. 실기 miniradio 부팅(5,996만 명령) **24.0 s → 9.1 s (2.45 → 6.60 MIPS)**, 전체 테스트 **181 s → 72 s**
![부팅 화면](docs/screenshot.png)

---

## 1. 바로 실행

```bash
cd radio-os
python3 -m http.server 8000
# 브라우저에서 http://localhost:8000/index.html
```

페이지를 열면 저장소에서 생성한 내장 샘플 펌웨어가 자동으로 부팅합니다. **샘플 부팅 1** 은 그 가상 샘플을,
**샘플 부팅 2 (miniradio)** 는 저장소에 **내장한 실기 릴리스 이미지**(`GNBD miniradio 1.2.33`)를 그대로 불러와 부팅합니다(아래 「샘플 부팅 2 — 실기 miniradio 내장」).

화면은 한 눈에 보이는 부분과 접어 둔 부분으로 나뉩니다.

- **보이는 것**: 320×170 LCD · 큰 **◀ OK ▶ LONG** 네 버튼 · **.bin 올리기** · **상태 한 줄** ·
  **🔊 소리 / RESET / 샘플 부팅 1 / 샘플 부팅 2 (miniradio)**.
- **접힌 것** (`+` 를 눌러 펼침): 가상 플래시 멀티 슬롯 · CPU 레지스터 · UART0 콘솔 · 가상 SI4732 ·
  가상 무선 · 핀맵 · 주변장치/로그.

### 만든 사람이 쓰는 방법

1. **.bin 올리기** — 화면 아래 영역에 `.bin`을 끌어다 놓거나 `파일 선택`.
   - 앱 이미지(`0xE9`로 시작)는 **오프셋을 비우면 자동으로 `0x10000`**(앱 슬롯)에 들어가 바로 부팅합니다.
     `0x0`을 적어도 같은 뜻으로 처리합니다 — 그 자리는 부트로더 자리라 앱을 둘 수 없습니다.
   - `merged` 이미지(부트로더 `0x0` + 파티션 테이블 `0x8000` + 앱)는 자동으로 파티션 테이블을 읽어 앱 파티션(`factory`/`ota_0`)을 찾습니다.
2. **가상 플래시 · 멀티 슬롯** (`가상 플래시 16 MB · 멀티 슬롯 플래셔` 접기) — 실기 플래셔처럼 **부트로더 / 파티션 테이블 / 앱 / 추가 데이터(StringFS·NVS 등)** 를 각각 골라 16 MB 가상 플래시에 굽고 부팅합니다.
   - `플래시 후 부팅`을 누르면 슬롯이 `0x0` · `0x8000` · (파티션 테이블 기준) 앱 오프셋에 기록되고, 플래시 맵이 비율로 표시됩니다.
   - 부팅 방식 3가지: **자동**(부트로더가 있으면 부트로더부터) · **앱 직부팅**(부트로더가 만들어 두는 MMU/세그먼트 상태를 시드하고 앱 entry로 점프) · **2차 부트로더부터**(플래시 `0x0`의 부트로더를 RAM에 적재해 실제 부트로더 코드를 실행).
3. **◀ OK ▶ LONG** — 로터리 엔코더 대신 4버튼입니다. ◀/▶ 는 ENC_A/ENC_B 쿼드러처 한 디텐트(11 → 01 → 00 → 10 → 11), OK·LONG 은 ENC_SW 를 누르는 **에뮬레이션 시간**만큼 로우로 내리는 펄스입니다(OK 250 ms = 짧은 누름, LONG 1100 ms = 펌웨어의 0.8초 임계값을 넘는 긴 누름). 펌웨어가 자기 클럭으로 스위치를 재기 때문에 페이지의 벽시계가 아니라 칩의 클럭으로 길이를 정합니다 — 자세한 이유는 아래 [입력 경로](#입력-경로-네-버튼이-엔코더-핀에-닿지-않던-문제) 참고. 키보드 ← → Enter L 도 같은 동작이며, **어디에 포커스가 있든** 듣습니다(입력창·선택상자에 커서가 있을 때는 그쪽이 우선). 키 아래 줄에 지금 키가 움직이는 엔코더 GPIO 와 핀맵 이름이 표시됩니다.
4. **🔊 소리** — 음소거 토글. OK 버튼은 음소거를 건드리지 않습니다.
5. **오디오 소스** — FM 방송 / CW / RTTY / SSTV / MP3 중 선택(Web Audio 합성). MP3는 로컬 파일을 고릅니다.
6. **가상 무선** — Wi-Fi 켬/끔·스캔·연결, BLE 켬/끔·광고. 상태는 CPU와 무관한 가상 상태 머신입니다(아래 한계 참고).
7. **커스텀 핀맵 · 블록2** — LCD/I2C/엔코더/오디오(ADC GPIO11 또는 I2S 12·13·14) 핀을 바꾸고 저장하면 가상 주변장치가 그 핀을 따라갑니다(localStorage). 페이지는 **보드 프리셋(ATS-Mini V4)** 에서 시작하고, 부팅할 때마다 그 핀맵을 엔진에 넘깁니다 — 엔코더는 GPIO 2 / 1 / 21입니다. 다른 프리셋을 골라 저장했다면 저장된 핀맵이 그대로 쓰이고, 키가 엉뚱한 핀을 움직이지 않도록 키 아래 줄에 현재 엔코더 GPIO가 표시됩니다.

### 샘플 부팅 2 — 실기 miniradio 내장

**샘플 부팅 2 (miniradio)** 를 누르면 `samples/` 에 들어 있는 실기 릴리스 이미지를 `fetch()` 로 받아
16 MB 가상 플래시에 굽고, **앱 직부팅 + `settings` NVS 프로비저닝**으로 바로 라디오 화면까지 갑니다
(부트로더는 플래시 맵을 실기와 같게 두려고 `0x0` 에 함께 기록).

| 파일 | 오프셋 | 크기 |
|---|---|---|
| `samples/GNBD_miniradio_1.2.33_app.bin` | `0x10000` (앱 `factory`) | 1,775,152 B |
| `samples/ats-mini-partitions-v4.bin` | `0x8000` | 3,072 B |
| `samples/ats-mini-bootloader-v4.bin` | `0x0` | 20,000 B |

- 이미지는 `GNBD/miniradio` 릴리스에서 가져온 그대로이며, SHA-256 은 [`samples/README.md`](samples/README.md) 에 적어 두었습니다. 빌드 단계가 없으므로(`publish = "."`) 이 폴더도 사이트에 정적으로 함께 배포됩니다.
- 실기 이미지는 **첫 화면(스플래시)까지 약 1,700만 명령, 라디오 화면까지 약 3,000만 명령**이 돕니다. 데스크톱에서 10~20초, 폰에서 30~40초 걸리므로 그동안 화면 아래 **진행 막대**와 상태줄이 `실기 miniradio 부팅 중… 42% · 12,345,678 명령 · 패널 그리는 중 · 8.4s` 처럼 **명령 수와 UART 단계**를 계속 보여 줍니다(멈춘 것으로 보이지 않게).
- 부팅 중에는 프레임 예산을 6 ms → 12 ms 로 늘려 조금 더 빨리 진행하되, 매 프레임 양보하므로 버튼과 화면은 살아 있습니다.
- 부팅이 끝나면 상태줄이 `실기 miniradio 1.2.33` · `SI4732 97.50 MHz` 를 보여 주고, ◀ ▶ 로 엔코더를 돌리면 실제 펌웨어가 `FM_TUNE_FREQ` 를 보내 주파수가 바뀝니다(97.50 → 97.60 MHz).
- 두 번째 누를 때는 이미 받아 둔 이미지를 그대로 써서 다시 내려받지 않습니다.
- `index.html` 을 `file://` 로 열면 브라우저가 `fetch` 를 막으므로, 내장 이미지는 `python3 -m http.server` 같은 정적 서버로 열어야 합니다(실패하면 상태줄이 그 이유를 알려 줍니다).

## 1-1. 문서

| 문서 | 내용 |
|---|---|
| [`docs/architecture.md`](docs/architecture.md) | 층 구조(칩/보드/SoC/CPU/주변장치), 부팅 경로 2가지, 메모리·MMU·SPI 플래시 경로, 시간·인터럽트 |
| [`docs/chip-board-guide.md`](docs/chip-board-guide.md) | 새 보드/새 칩 추가하는 법, 프로필 계약, 주변장치 모델 추가, 디버깅 팁 |
| [`docs/flashing.md`](docs/flashing.md) | 부트로더·파티션·앱 멀티 슬롯 플래싱, 오프셋, merged 자동 인식, API, 부팅 경로별 동작 |

## 2. 지금 실제로 되는 것

| 영역 | 상태 | 근거 |
|---|---|---|
| ESP32-S3 이미지 로더 | ✅ `0xE9` 헤더, 세그먼트, 체크섬, 확장 헤더, appended SHA-256, merged 파티션 테이블 | `tests/boot-test.mjs` |
| Xtensa LX7 CPU | ✅ 정수 명령어 서브셋(24-bit + 16-bit 코드 밀도), **실제 윈도 레지스터 링(16×4)과 윈도 오버플로/언더플로 예외**, `LOOP`, MAP16(NSA/MIN/MAX), MUL32/DIV32, `S32C1I`, `L32E/S32E`(단일 레지스터), `SALTU`, `RSIL`, `RFE/RFI/RFWO/RFWU` | 202개 인코딩/디코딩 검사 + `tests/stage8.mjs` |
| 메모리 | ✅ IRAM/DRAM(512 KiB alias), RTC slow, DROM `0x3C000000`·IROM `0x42000000` 64 KiB 페이지 MMU(**512엔트리 테이블 하나를 두 창이 공유** — 실리콘과 동일), 주변장치 MMIO | `tests/stage10.mjs` |
| UART0 | ✅ FIFO TX/RX, STATUS, INT 레지스터 | 샘플 부팅 로그 |
| ST7789 | ✅ SPI2 **와** 병렬(i80) 두 경로의 명령 파서, CASET/RASET/RAMWR/MADCTL/INVON 등, 320×170 RGB565 프레임버퍼 → Canvas. 19단계부터 **`Bus_Parallel8`의 실제 바이트 규약**(2-cycle 명령 = `CMD_VAL[7:0]`+`[23:16]`, D/C는 `LCD_MISC` 31/30/28, 버스트마다 4바이트 헤더)과 **모듈 창 모델**(170×320·offset 35·회전 3 = `MV\|MY`) | 54,528픽셀 렌더 + 실기 스플래시 320×170 |
| SI4732 | ✅ I2C0(주소 0x11/0x63) `POWER_UP`/`GET_REV`/`SET_PROPERTY`/`FM/AM_TUNE_FREQ`/`*_STATUS`/`GET_FREQ` 응답. 21단계부터 **IDF 5.5 `i2c_master` 드라이버**(주소 위상·`TRANS_COMPLETE` 인터럽트·RX/TX FIFO)로 실기 펌웨어가 직접 초기화 | `si4732: init ok`, `start band=VHF mode=FM freq=97500000 Hz` |
| Mask ROM | ⚠️ 2,223개 심볼 테이블(ESP-IDF v5.2.3 `esp32s3.rom*.ld`) + 주요 함수 HLE 스텁(`ets_printf`, `uart_tx_one_char`, `Cache_*`, libc, **libgcc 64비트 연산**, **regi2c**, `esp_rom_opiflash_exec_cmd` …) | `src/chips/esp32s3/rom-table.js`, `src/soc/esp32s3.js` |
| 병렬 LCD | ✅ `LCD_CAM` 8비트 8080(명령/데이터 위상) + `GDMA` IN 디스크립터 체인 → ST7789 프레임버퍼. GPIO 토글(bit-bang) 경로도 같은 패널로 연결 | `tests/lcd-i80-test.mjs` (16×8 스트립 0픽셀 오차) |
| USB Serial/JTAG | ✅ `0x60038000` CDC 콘솔: EP1 FIFO, `EP1_CONF`(IN free/`WR_DONE`), `INT_RAW/ST/ENA/CLR`, SOF 프레임 카운터 → Arduino `HWCDC`의 `Serial` 출력을 그대로 받습니다 | `tests/stage24.mjs`, DBFM 부팅 로그 |
| SHA 가속기 | ✅ `SHA_MODE/TEXT/START/CONTINUE/BUSY/H` — 한 블록 압축(SHA-1/224/256)을 OpenSSL 결과와 대조. SHA-384/512는 블록만 세고 상태는 계산하지 않습니다 | `tests/stage19.mjs` |
| Wi-Fi / BLE | ⚠️ 가상 상태 머신(스캔·연결·광고·IP). 실기 블롭은 `esp_wifi_init()`·PHY 캘리브레이션·AP 브링업까지 실제로 실행되지만 NimBLE 브링업은 아래 한계 참고 | UI 패널 · `tests/real-firmware-boot.mjs` |
| PCNT | ✅ 4유닛 × 2채널, `CONF0/CONF1/CONF2/CNT/CTRL`·상/하한 포화, GPIO 매트릭스 입력 라우팅으로 EC11 4X 디코딩 | `tests/stage21.mjs`, 실기 `CONF0=0x46490450` |
| SAR ADC | ✅ ADC1(GPIO 1~10)·ADC2(GPIO 11~20)의 RTC 원샷 변환: `SAR_MEASn_CTRL2`의 `EN_PAD`(bit 30:19)로 채널 선택, `START_SAR`(bit 17)로 시작하면 같은 쓰기에서 `DONE_SAR`(bit 16)와 12비트 값이 자리합니다. 패드에 걸린 레벨은 `setAdcSample(pin, value)`로 고정하거나 `setAdcWave(pin, fn)`로 파형(테스트가 톤을 넣습니다)을 줄 수 있고, 아무것도 걸지 않으면 중간값입니다. 변환 기록은 `adc.adc1.state()`/`adc.adc2.state()` | `tests/unit-cpu-extras.mjs` (변환 4건 + 주입 3건) |
| 오디오 | ⚠️ 브라우저 합성음(방송/CW/RTTY/SSTV/MP3). 펌웨어가 만든 PCM이 아님 | `src/peripherals/audio.js` |

### 실제 펌웨어로 확인한 결과 (정직한 범위)

| 이미지 | 2단계 | 3단계 | 4단계 | 6단계 | 7단계 | 8단계 | 9단계 | 10단계 | 11단계 | 12단계 | 13단계 | 14단계 | 15단계 | 16단계 | 17단계 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `ats-mini-recovery-4.3.6.bin` (1,358,352 B, entry `0x40375DB0`) | 819 명령 | 13,184 명령 | **20,530 명령**(CPU1 포함), UART 출력 전 abort — 이 이미지는 PSRAM 없이 빌드되어 부팅 경로가 다릅니다 | — | — | — | — | — | — | — | — | — | — | — |
| `GNBD_miniradio_1.2.33_app.bin` (1,775,152 B, entry `0x4037560C`) | 825 명령 | 13,615 명령 | **CPU0 4,219,853 + CPU1 4,205,504 명령**, UART **1,398 B** | **CPU0 15,007,199 + CPU1 14,992,896 명령**(30M 예산), UART **3,507 B / 62줄**, `coexist`까지 통과 | **CPU0 4,804,446 + CPU1 4,790,080 명령**, UART **3,511 B / 62줄**, 첫 레벨1 인터럽트에서 `break 1,0`(아래 참고) | **CPU0 4,820,676 + CPU1 4,802,345 명령**, UART **3,511 B / 62줄**, 첫 레벨1 인터럽트가 user vector로 전달되어 ISR 수행 후 `ILLEGAL @0x403829EC` | **CPU0 15,007,470 + CPU1 14,992,832 명령**(30M 예산), UART **4,608 B / 50줄**, `main_task: Started on CPU0` → `Calling app_main()` → 앱 초기화(`eibi`)까지. 패널 0픽셀 | **CPU0 15,007,470 + CPU1 14,992,832 명령**(파티션 테이블과 함께, 30M 예산), `esp_partition_mmap` 통과 → LittleFS 마운트/포맷 시도 후 `err 263`, `eibi` 실패 뒤 정지. 패널 0픽셀 | **CPU0 20,007,470 + CPU1 19,992,832 명령**(40M 예산), UART **4,410 B**, `err 263` 소멸 → 디렉터리 커밋(`0x0A00000`, 64B×2)이 **CRC 유효**하게 기록됨. LittleFS 마운트는 여전히 `Corrupted dir pair`(`eibi` 실패) 뒤 `0x42063D71` 루프. 패널 0픽셀 | **CPU0 30,007,470 + CPU1 29,992,832 명령**(60M 예산), LittleFS **마운트/포맷 성공**(`LittleFS mounted`, `total=5853184 used=8192`) → `Corrupted dir pair`/`NVS init failed`의 원인이던 MMIO 바이트 레인 버그를 고침. `NVS init failed`는 남음, 화면 전 `select` 대기 루프에서 예산 소진. 패널 0픽셀  **CPU0 5,886,302 + CPU1 5,871,424 명령**, LittleFS 마운트 후 `lua_port_new()`(Lua 상태+라이브러리) 성공 → 셀프테스트 청크에서 `LUA_ERRSYNTAX`. 원인: RRI8 unsigned 오프셋·`LOOP` 백엣지 ISA 버그 2건 수정. 남은 트랩: ROM `setjmp` HLE 부재로 `longjmp`가 `a0=0x18` 복원 → `ILLEGAL @0x420fd097`. 패널 0픽셀 | **CPU0 6,304,045 + CPU1 6,289,152 명령**(60M 예산), UART **5,365 B**, `setjmp`×8 → 오류 경로가 실제 `longjmp`(0x420FD018)로 되돌아와 **Lua 셀프테스트 블록을 통과**하고 `I main: lua selftest E_SYNTAX: selftest:1: malformed number near '(null)'`를 로그로 남긴 뒤 `encoder: EC11 init (A=2, B=1)`까지 진행. `display_init` 직전에 함수 포인터 호출이 데이터 영역(`0x40380004`)으로 가 `ILLEGAL`. 패널 0픽셀 | — | **CPU0 20,007,597 + CPU1 19,992,704 명령**(40M 예산), UART **5,249 B**, `Lua selftest`·`encoder: EC11 init (A=2, B=1)`까지 통과. 창 접근 규칙 수정(`free run`)으로 `movi a12`의 스필 전 덮어쓰기가 사라졌고, `ILLEGAL 0x007000`은 오염이 아니라 `waiti 0`(유휴 태스크)이었음을 확인·구현. 1 ms 틱(알람 타깃 0)이 전달되지 않아 `display_init` 앞 태스크가 `PS.INTLEVEL=3` 스핀락에서 대기 — 패널 0픽셀 | **CPU0 20,000,064 + CPU1 4,812,587 명령**(코어당 20M 예산), UART **3,903 B**, `main_task` → `app_main()` → `pm` 설정까지. 틱은 1 kHz로 236회 이상 발화(두 코어가 port 스핀락에 갇히던 15단계 문제 소멸). CPU1이 첫 태스크를 시작하는 순간 `assert failed: ipc_task esp_ipc.c:56 (cpuid == xPortGetCoreID())`로 정지 — CPU1 첫 컨텍스트 복원에서 태스크 인자가 a2로 오지 않습니다(16단계 4절). 패널 0픽셀 | **CPU0 23,149,492 + CPU1 23,134,967 명령**(코어당 30M 예산), UART **4,264 B**, 20.3 s. `lua selftest ok`·`encoder: EC11 init`·**`display: LovyanGFX init ok (320x170)`**·`sprite 320x170 (PSRAM)` 통과, **패널 167,991픽셀**(LCD_CAM 전송 5,034·GDMA 디스크립터 2,472), 창 `x1..319,y0..169`. 프레임은 줄무늬(비0 28,900px)로 스플래시 글씨는 아직 아님. Wi-Fi 초기화에서 `callx8 0`으로 정지 |

### 5단계: 멀티 슬롯 플래싱과 `heap_init` 돌파

실기 `GNBD_miniradio_1.2.33_app.bin`(ESP-IDF **v5.5.5**, miniradio `testb`)을 **앱 직부팅**으로 실행했을 때 5단계에서 도달한 곳:

```
I (26) heap_init: Initializing. RAM available for dynamic allocation:
I (26) heap_init: At 3FCC2EE8 len 26828 (0 KiB):      ← 내부 DRAM 154 KB
I (26) heap_init: At 3FCE9710 len 68F0 (0 KiB):       ← 내부 DRAM 26 KB
I (26) heap_init: At 3FCF0000 len 8000 (0 KiB):       ← 내부 DRAM 32 KB
I (26) heap_init: At 600FE060 len 1F88 (0 KiB):       ← RTC fast RAM 8 KB
```

- CPU0 **4,233,988** + CPU1 **4,219,648** 명령 (4단계 8,425,357과 비교해 같은 깊이까지 **정지 없이** 지나간 뒤, 다음 단계에서 멈춤), UART **1,595 B**
- 4단계에서 `multi_heap_register()` abort로 막혔던 **힙 초기화 4개 영역이 전부 등록**되고 `heap_caps_init()`이 끝까지 실행됩니다.
- 지금 멈춘 곳: **PSRAM 힙**을 쓰는 첫 큰 할당에서 TLSF 내부 검사(`tlsf_control_functions.h: insert_free_block` — `current && "free list cannot have a null entry"`)가 실패하고, 그 메시지를 newlib `printf`로 찍으려다 stdio 락 → `malloc` → 아직 없는 힙 순서로 `abort()` 됩니다. `app_main`·SI4732·LCD·엔코더는 **아직 검증 전**(패널 0픽셀)입니다.

5단계에서 뚫은 것:

1. **`SSAI` 즉치** — `SAR` 값을 레지스터에서 읽어 만들던 버그. 실제 인코딩은 `imm = s | (t << 4)`(비트 11:8, 7:4)입니다. TLSF의 `1 << (fl_index_max)` 계산이 1로 나와 모든 힙 등록이 "Memory size must be between 20 and 1 bytes"로 튕기고 있었고, 그 오류 메시지를 찍는 `printf`가 stdio 락을 만들다 abort를 냈습니다(4단계의 "multi_heap_register panic"의 실제 정체).
2. **`SYSTIMER` UNIT_OP 핸드셰이크** — 로드 값을 쓰고 `UNITn_OP.UPDATE`(비트 30)를 세우면 하드웨어가 `UNITn_OP.VALUE_VALID`(비트 29)를 세웁니다. 모델이 0만 돌려줘 부팅이 그 폴링에서 영원히 멈췄습니다.
3. **`SYSTIMER` VALUE_LO/HI 순서** — `0x40=LO`, `0x44=HI`인데 반대로 모델링해 64비트 카운터 안정화 루프가 끝나지 않았습니다.
4. **`SALT` 인코딩** — `SALT`은 `op2=7`인데 `op2=4`로만 디코드해 `ILLEGAL`로 멈췄습니다(`SALTU`는 `op2=6`). `r = (s < t)`(부호 비교)로 고쳤습니다.
5. **SPI_MEM USR 플래시 읽기** — 부트로더/ROM은 MMU 매핑 전에 USR 명령 엔진으로 플래시를 읽습니다. 이제 `USER2[7:0]`(명령) · `ADDR` · `MISO_DLEN`을 보고 가상 플래시에서 읽어 `W0..W15`에 넣습니다(JEDEC ID `0x9F`는 Winbond 16 MB, 그 밖의 읽기 명령은 플래시 내용).
6. **멀티 슬롯 플래셔** — `ESP32S3.loadFlashSlots()`가 부트로더/파티션/앱/추가 데이터를 각 슬롯에 쓰고, 부팅 경로(2차 부트로더 ↔ 앱 직부팅)를 고릅니다. UI·테스트·문서까지 함께 들어갔습니다.

### 6단계: TLSF·플래시·ADC·XTOS 돌파 (앱 직부팅)

5단계에서 "PSRAM 힙 TLSF 검사 실패"로 남겨둔 블로커의 **원인이 CPU 코어였다**는 것을 이번에 확정했습니다. 힙 코드가 아니라 `SSL/SSR`이 `SAR`에 넣는 값이 틀려 있었습니다.

| # | 원인 | 증상 | 고친 곳 |
|---|---|---|---|
| 1 | **`SSL`/`SSR` → `SAR` 규약** — 왼쪽 시프트는 `SAR = 32 - s`, 오른쪽은 `SAR = s`(6비트). `SSR`이 `32 - s`를 넣고 `SLL`이 `SAR`만큼 왼쪽으로 밀고 있었음 | TLSF `mapping_insert()`가 `x >> n`을 엉뚱한 양만큼 밀어 **모든 블록을 틀린 free list에 넣음** → `insert_free_block:400 (current && "free list cannot have a null entry")` | `src/cpu/xtensa.js` (`SLL`은 `32 - SAR`, `SRL`/`SRA`는 `SAR`, `SRC`는 6비트 퍼널) |
| 2 | **`SEXT` 미구현**(op1=3, op2=2) | `ctype`/문자열 코드에서 `ILLEGAL 0x23cc00 @0x4200b8ef` | `src/cpu/xtensa.js` (8/16비트 부호 확장) |
| 3 | **SPI_MEM 수신 레지스터 오프셋** — S3는 `W0..W15`가 `0x58..0x94`인데 `0x98`에 써 두었음. SFDP/상태 레지스터(0x05·0x35) 응답도 없었음 | `E (26) memspi: no response` → `assert failed: __esp_system_init_fn_init_flash startup_funcs.c:118 (flash_ret == ESP_OK)` | `src/soc/esp32s3.js` (`_spiFlashCommand`, `_sfdpTable`) |
| 4 | **SENS(SAR ADC) 변환 완료 비트 없음** — `SAR_MEASn_CTRL2.START_SAR`를 세워도 `DONE_SAR`(비트16)가 서지 않음 | 부팅이 `0x420bc57c` ADC 폴링 루프에서 정지 | `src/soc/esp32s3.js` (`_sensRead/_sensWrite`, RTC_CNTL과 같은 4KB 페이지라 오프셋 분배) |
| 5 | **`RUR`/`WUR` 미구현** — 사용자 레지스터(THREADPTR=231) | `ILLEGAL 0xf3e730 @0x4039060e`(RTOS/newlib TLS) | `src/cpu/xtensa.js` (`userRegs`) |
| 6 | **XTOS/XTHAL 인터럽트 ROM 스텁 없음** — `_xtos_ints_on/off`가 아무것도 하지 않아 `INTENABLE`이 늘 0 | 인터럽트가 **한 번도 전달되지 않음**(틱·IPI 없음) | `src/soc/esp32s3.js` (`_xtos_ints_on/off`, `xthal_get/set_ccompare`, `xthal_get_ccount`, `xthal_set_intclear`, CCOMPARE 타이머·TIMG0 알람 레벨 인터럽트) |

실기 `GNBD_miniradio_1.2.33_app.bin`(ESP-IDF **v5.5.5**, miniradio `testb`)을 **앱 직부팅**으로 30,000,000 명령까지 돌린 결과:

```
CPU0 15,007,199 + CPU1 14,992,896 명령 (트랩 없음), UART 3,507 B / 62 줄
... heap_init 4개 영역 등록 → esp_psram: Adding pool of 8192K
I (26) spi_flash: detected chip: generic          ← esp_flash_init 통과
I (26) spi_flash: flash io: qio
W (28) eFuse: calibration efuse version does not match, set default version to 0
I (29) sleep_gpio: Configure to isolate all GPIO pins in sleep state
I (29) coexist: coexist firmware version: 6f3d08c
I (29) coexist: coexist rom version 0
```

`heap_caps_init`는 물론 **플래시 초기화·eFuse·슬립 GPIO·coexist 초기화까지** 지나갔습니다. 다만 그 다음에서 멈춥니다(패널 0픽셀, 엔코더 0회 읽기 — 화면은 아직 안 그려짐).

#### 6단계에서 아직 막힌 것 (7단계에서 1·2번 해결)

1. **CPU1이 `ipc_task` 어서트로 정지** — `assert failed: ipc_task esp_ipc.c:56 (cpuid == xPortGetCoreID())`. `PRID`는 `0x2000`(코어 1)인데 실행 중인 태스크의 인자가 `0`(ipc0)이라, SMP 스케줄러가 CPU1에 CPU0 소유 태스크를 물려 줍니다. 원인은 **인터럽트가 여전히 0회 전달**되는 것: 틱 소스(CCOMPARE0는 끝까지 0으로 남고 TIMG0도 미설정)와 **코어 간 IPI**가 모델에 없어 스케줄러가 코어를 제어하지 못합니다. 다음 단계는 ① CCOMPARE0 틱이 실제로 걸리는 시점까지 스케줄러 초기화를 따라가고 ② `esp_ipc`의 크로스코어 인터럽트(SYSTEM 레지스터·인터럽트 매트릭스 경로)를 모델링하는 것입니다.
2. **2차 부트로더의 칩 ID** — `E (0) boot_comm: mismatch chip ID, expected 9, found 0`. 이제 정체를 특정했습니다: 부트로더는 앱 이미지 헤더를 **캐시 매핑 창**으로 읽는데, 이때 d-bus MMU 512개 엔트리를 모두 `0x4000`(무효)로 지우고 **엔트리 511만 플래시 페이지 0**으로 매핑합니다(실측). 우리 모델의 외부 메모리 창은 `DROM 0x3C000000 + 8MB` · `PSRAM 0x3C800000` 고정인 반면, 실제 S3의 d-bus 창은 **32MB(0x3C000000–0x3DFFFFFF, 512 × 64KB 엔트리)** 이고 플래시/PSRAM 페이지가 엔트리 단위로 섞입니다. 그래서 부트로더가 매핑한 가상 주소가 모델 창 밖으로 나가 0을 읽습니다(헤더의 `0xE9`/칩 ID 9 대신 0). 다음 단계는 **32MB d-bus 창 + 엔트리별 flash/PSRAM 페이지 모델**로 바꾸고 부트로더 경로를 다시 돌리는 것입니다.
3. 그 뒤: 파티션 테이블 → NVS/LittleFS → SI4732 I2C0 → `LCD_CAM`+GDMA → GPIO 엔코더 순입니다.

### 7단계: 32MB d-bus 창 · 코어 간 IPI · ROM 다이제스트

7단계는 6단계가 남긴 두 블로커(코어 간 IPI/틱, 32MB d-bus 창)를 하드웨어 쪽에서 고치고, 그 위에서 두 부팅 경로를 다시 재는 작업입니다.

| # | 고친 것 | 근거/효과 | 고친 곳 |
|---|---|---|---|
| 1 | **외부 메모리 창을 실제 S3 구조로** — d-bus `0x3C000000–0x3DFFFFFF`, I-bus `0x42000000–0x43FFFFFF`, 각 512 × 64KB 페이지를 MMU 엔트리로 번역. PSRAM 창(0x3C800000)을 따로 두지 않고 엔트리의 PSRAM 비트로 판별 | 부트로더가 엔트리를 모두 `0x4000`으로 지우고 **엔트리 511→플래시 페이지 0**으로만 매핑해 앱 헤더를 읽는 동작이 그대로 재현됩니다. `mismatch chip ID, expected 9, found 0` 소멸 | `src/chips/esp32s3/profile.js`, `src/soc/esp32s3.js` (`_extRead`/`_extWrite`) |
| 2 | **`SYSTEM_CPU_INTR_FROM_CPU_0..3`(0x600C0030..3C) IPI 메일박스** — 쓰기 1이 대상 코어의 인터럽트 매트릭스 소스 `ETS_FROM_CPU_INTR0..3`(79..82)을 레벨로 올리고, 수신 코어가 0을 쓰면 내립니다 | IDF `crosscore_int_ll_trigger/clear_interrupt`, FreeRTOS `portYIELD`/`esp_ipc` 경로가 실제로 인터럽트를 전달합니다. 앱에서 **첫 인터럽트가 실제로 전달**됨(아래 정지 지점) | `src/soc/esp32s3.js` (`_sysregWrite`) |
| 3 | **ROM `rom_spiflash_legacy_data`(0x3FCEFFE4) 시드** — `g_rom_flashchip`에 device id·16MB 크기·블록/섹터/페이지 크기를 넣고, `esp_rom_spiflash_config_param` 스텁이 인자를 그 구조체에 반영 | 부트로더가 `flash chip size 0x0`으로 모든 파티션을 거부하던 문제 해소 | `src/soc/esp32s3.js` (`_initRomData`, `romStubs`) |
| 4 | **SFDP 밀도 필드 정정** — BFPT+4의 32비트 밀도는 **비트 수**(16MB = `0x08000000`) | `spi_flash: Detected flash size > 16 MB` 경고와 `Detected size(65536k)` 폴백이 사라지고 16MB로 인식 | `src/soc/esp32s3.js` (`_sfdpTable`) |
| 5 | **ROM `MD5Init/MD5Update/MD5Final`·`md5_vector`** 구현 (RFC 1321, 브라우저 호환 JS) | 부트로더의 파티션 테이블 검증이 실제 MD5를 계산합니다. MD5 엔트리가 채워진 테이블이면 `Incorrect MD5 checksum`이 사라집니다 | `src/soc/md5.js` |
| 6 | **ROM `ets_sha_init/starts/update/finish`** 구현 (SHA-1/224/256) | 앱 이미지 SHA-256 검증 경로가 0 해시가 아니라 실제 다이제스트를 냅니다 | `src/soc/sha.js` |
| 7 | **ROM `esp_rom_spiflash_read/write/erase_*`** | 부트로더가 mmap 불가 구간을 ROM 읽기로 복사할 때 0xFF가 아니라 플래시 내용을 받습니다 | `src/soc/esp32s3.js` (`romStubs`) |

검증: `tests/stage7.mjs` — MD5/SHA 표준 벡터, 32MB 창(엔트리 재매핑·PSRAM 쓰기·I-bus), IPI 메일박스의 코어별 pending/ISR 진입, SFDP·flashchip 값.

#### 7단계에서 아직 막힌 것 (8단계에서 1번 해결)

1. **앱(직부팅)의 첫 레벨1 인터럽트가 `break 1,0`으로 떨어짐** — IPI가 실제로 전달되자 CPU0은 4,804,446 명령에서 `break 1,0 @0x4037C6B4`로 멈춥니다. 추적 결과: 앱은 `wsr.vecbase 0x40374000`을 스스로 쓰고, `VECBASE+0x300`(레벨1 벡터)은 `wsr.excsave1 a0; call0 0x4037C6B4`인데, 그 주소의 이미지 바이트는 `00 41 00` = `break 1,0`(벡터 슬롯 패딩)입니다. **8단계에서 정체가 밝혀졌습니다**: 벡터 설치는 문제가 아니었고, 그 `break 1,0`은 IDF `_xt_kernel_exc`의 패닉이고, 우리 코어가 **레벨1 인터럽트를 커널 예외 벡터(0x300)로 보내고 있었던 것**이 원인입니다(아래 8단계).
2. **2차 부트로더는 앱 이미지 적재 직전에서 정지** — 칩 ID·파티션·OTA 스캔은 통과했지만, 그 다음 `0x403CCAB8` 부근에서 `0x6003507C`를 폴링하는 루프에 갇힙니다(ROM 호출 0회, 150M 명령 예산까지 동일). 해당 블록은 아직 모델링하지 않은 주변장치입니다. 앱 슬롯(0x10000)에는 이미지가 있지만, 이 단계 이전에 `0x390000`(ota_1)·`0x860000`(recovery)만 스캔하고 멈춥니다.
3. 그 뒤: NVS/LittleFS → SI4732 I2C0 → `LCD_CAM`+GDMA → GPIO 엔코더 순입니다. 패널은 여전히 **0픽셀**입니다(실기 `.bin`이 화면을 그린 적은 아직 없음).

### 8단계: 레벨1 인터럽트 벡터 · RFE · 윈도 레지스터 링

7단계가 "벡터가 설치되지 않았다"고 의심한 지점은 사실 **코어의 예외 복귀/벡터 규칙 구현 오류**였습니다. 8단계에서 Xtensa ISA와 대조해 코어를 고친 뒤, 앱은 첫 레벨1 인터럽트를 **정상적으로 user vector로 받아 ISR을 수행**합니다.

| # | 고친 것 | 근거 | 고친 곳 |
|---|---|---|---|
| 1 | **`RFE`는 PS.EXCM만 지우고 EPC1로 점프** — PS를 EPS2에서 복원하면 안 됨(그건 `RFI n`). EPS2에서 복원하던 탓에 첫 태스크 복귀에서 `PS.UM=1`이 날아갔고, 이후 모든 레벨1 인터럽트가 **커널 예외 벡터(0x300)** 로 가 IDF `_xt_kernel_exc`의 `break 1,0`에 걸렸습니다 | Xtensa ISA `RFE`/`RFI`; IDF `_xt_user_exit`는 PS를 먼저 `wsr.ps`하고 `rfe` | `src/cpu/xtensa.js` (`returnFromException`/`exceptionReturn`) |
| 2 | **레벨1 인터럽트 벡터 선택** — `PS.UM=1`이면 `VECBASE+0x340`(UserExceptionVector)에 `EXCCAUSE=4`를 세워 진입, `PS.UM=0`이면 `+0x300`. 레벨 n>1은 `0x100+n*0x40`(레벨2=0x180), `EPC[n]`/`EPS[n+1]`에 저장 | Xtensa ISA WindowCheck/인터럽트 규칙, IDF `_xt_user_exc`가 `EXCCAUSE==4`로 `_xt_lowint1`에 분기 | `src/cpu/xtensa.js` (`takeInterrupt`) |
| 3 | **`RFWO`/`RFWU`/`RFI` 디코딩** — 세 명령은 모두 `r=3`이고 `s`로 구분합니다(`0`=RFE, `1`=RFI, `4`=RFWO, `5`=RFWU). 이전에는 `rfwu`(0x3500)를 `rfi 5`로 디코드해 엉뚱한 PS/EPS를 복원했습니다 | Xtensa 어셈블러로 인코딩 확인 | `src/cpu/xtensa.js` (`exec24_op0`) |
| 4 | **`CALLn`/`RETW` 반환 주소 규약** — `CALLn`은 `a0`(칼리 윈도)에 **주소 하위 30비트 + 호출 크기(상위 2비트)** 를, `CALL0`은 순수 주소를 저장. `RETW`는 `a0[31:30]`으로 윈도 회전량을, PC 상위 2비트는 **자기 주소**에서 가져옵니다. `PS.CALLINC`만 쓰던 구현은 중첩 호출에서 어긋났습니다 | Xtensa ISA `CALL4/8/12`, `RETW` | `src/cpu/xtensa.js` (`call`, `retw`) |
| 5 | **`L32E`/`S32E`는 레지스터 1개만 옮김** — 윈도 스필/리필 벡터가 `s32e a0/a1/a2/a3`을 네 번 씁니다. 4개씩 옮기던 구현은 `s32e a1, …`에서 a2~a4를 덮어써 복원을 망가뜨렸습니다 | Xtensa ISA `L32E`/`S32E` (`AR[t] ← mem32`) | `src/cpu/xtensa.js` |
| 6 | **실제 윈도 레지스터 링(16 윈도 × 4)** — `a[i] = AR[(WINDOWBASE*4+i) mod 64]`, `rotw`는 mod 16 회전. `xthal_window_spill_nw`가 `rotw`로 링을 한 바퀴 돌아 제자리로 오는 것을 전제하므로, 배열이 무한히 자라던 이전 모델에서는 복원할 레지스터를 잃었습니다 | Xtensa ISA 6.1, `WindowBase`/`WindowStart` | `src/cpu/xtensa.js` (`ar`/`setAr`/`windowEnter`/`windowLeave`) |
| 7 | **윈도 오버플로/언더플로 예외** — 사용하려는 레지스터 블록이 살아 있는 윈도면(0x000/0x080/0x100) 스필 벡터로, `RETW`가 스필된 윈도로 돌아가면(0x040/0x0C0/0x140) 리필 벡터로 보내고 `PS.OWB`·`EXCM`·`EPC1`을 세팅. `EXCM=1`(핸들러)에서는 검사를 끕니다(CWOE=0). `RFWO`/`RFWU`는 회전된 베이스의 `WindowStart` 비트를 지우거나 세우고 `OWB`로 복귀 | Xtensa ISA `WindowCheck`, `RFWO`/`RFWU` | `src/cpu/xtensa.js` |
| 8 | **앱 진입 시 `PS.WOE=1`** — 앱 첫 명령이 `ENTRY`이고 `ENTRY`/`RETW`는 `PS.WOE=0`이면 정의되지 않습니다. 2차 부트로더가 남기는 상태를 모사 | Xtensa ISA `ENTRY`/`RETW` | `src/soc/esp32s3.js` (`loadBinary`, `loadFlashSlots`) |

검증: `tests/stage8.mjs` — RFE/RFI 의미, 레벨1 user/kernel 벡터와 `EXCCAUSE=4`, 레벨3 벡터 오프셋, `CALL8`/`RETW` 인코딩(왕복), `L32E`/`S32E` 단일 레지스터, 윈도 오버플로 벡터 선택(0x000/0x080/0x100)과 `RFWO`, 언더플로(0x0C0)와 `RFWU`.

#### 8단계 실기 `.bin` 결과 (정직한 범위)

- **앱 직부팅** `GNBD_miniradio_1.2.33_app.bin`: CPU0 **4,820,676** + CPU1 **4,802,345** 명령, UART **3,511 B / 62줄**(PSRAM 테스트 · heap_init · `coexist`까지 7단계와 동일).
- 7단계와 달리 **첫 레벨1 인터럽트가 user vector(`0x40374340`)로 전달**되고 `_xt_user_exc` → `_xt_lowint1` → 컨텍스트 저장/윈도 스필/복원이 실제로 수행됩니다(`IRQ#1/#2 core=0 n=interrupt 3`, PS.UM=1).
- 정지: `illegal instruction 0x000000 @0x403829EC` — IRQ 복귀 뒤 함수 본문이 0으로 채워진 영역으로 흘러 들어갑니다. 패널 **0픽셀**, 엔코더 0회 → `downloads/ats-mini-emulator-phase8.png`는 만들지 않았습니다(그린 픽셀이 없음).
- CPU1은 `0x4037D380`에서 `illegal instruction 0x3fceffc0`로 정지합니다(코어1 시작 경로의 남은 흠).
- 남은 것: IRQ 복귀/컨텍스트 복원 후 PC·스택 정합성(위 정지 지점), `gpio_sleep_set_pull_mode(968)` 오류(수면 GPIO 모델), `esp_rom` 타이밍(`ets_delay_us`)과 부트로더 `0x60035000` 블록.

### 9단계: IRQ 복귀 · `app_main` · 코어1 시작 상태

8단계가 남긴 `ILLEGAL @0x403829EC`는 **패닉 경로로 들어간 것**이었습니다(`0x403829DC`는 `ill`로 끝나는 abort 스텁). 추적 결과 원인은 IRQ 복귀 자체가 아니라 **`RSIL`의 부작용 커밋 순서**였고, 그 뒤로 코어1의 시작 상태가 드러났습니다.

| # | 고친 것 | 왜 부팅을 막았나 | 고친 곳 |
|---|---|---|---|
| 1 | **`RSIL`은 레지스터 쓰기를 먼저 하고 PS.INTLEVEL을 나중에 커밋** — `rsil a_t, level`의 목적지 레지스터가 **살아 있는 다른 윈도의 블록**에 있으면 윈도 오버플로가 나고 코어는 명령을 재실행합니다. 이전 구현은 PS를 먼저 바꾸다 예외가 나서, 재실행된 `rsil`이 **이미 올라간 INTLEVEL=3을 "이전 PS"로 저장**했습니다. 그 뒤 태스크는 영원히 INTLEVEL=3으로 돌았고, printf가 `xPortCanYield()=false`(ISR)로 보여 newlib이 재귀 뮤텍스에서 `abort()`했습니다 | 인터럽트/예외는 명령을 **원자적으로** 재실행한다는 Xtensa 규칙 | `src/cpu/xtensa.js` (`RSIL`) |
| 2 | **CPU1을 `PS.WOE=1`로 시작** — `WOE=0`이면 윈도 검사가 전부 꺼져, 살아 있는 윈도로의 `CALL8`이 반환 주소(`a8`)를 **제자리에서 덮어쓰고**, 이어지는 `ENTRY`가 이미 망가진 a0를 스필/재실행해 결국 `RETW`가 쓰레기 a0로 점프했습니다(8단계의 `0x4037D380` 정지) | Xtensa ISA: `PS.WOE=1`일 때만 윈도 오버플로가 발생 | `src/soc/esp32s3.js` (`startCpu1`) |
| 3 | **코어별 부트 스택** — CPU1도 CPU0과 같은 `0x3FCF0000`에서 스택을 키우고 있어 두 코어의 프레임이 서로를 밟았습니다. CPU1의 스필이 DRAM `.data`(스핀락)에 값을 써서 `assert failed: spinlock.h:106 (lock->count > 0 && lock->count < 0xFF)`로 죽었습니다. CPU1에 별도 스택(`0x3FCE8000`, 정적 힙 영역 사이의 예약 구간)을 줬습니다 | 코어는 각자 스택을 가져야 함(실기 ROM도 코어별 SP를 준다) | `src/soc/esp32s3.js` (`startCpu1`) |

#### 9단계 실기 `.bin` 결과 (정직한 범위)

**앱 직부팅** `GNBD_miniradio_1.2.33_app.bin`(30,000,000 명령 예산):

- **CPU0 15,007,470 + CPU1 14,992,832 명령**, 예산 소진까지 **trap 없음**(8단계는 4.8M에서 정지).
- UART **4,608 B / 50줄**. 8단계의 62줄에서 30줄이 더 나오며, 끝부분이 실제로 앱 코드입니다:

```
I (29) sleep_gpio: Enable automatic switching of GPIO sleep configuration
I (29) coexist: coex firmware version: 6f3d08c
I (29) coexist: coexist rom version 0
I (30) main_task: Started on CPU0
I (30) esp_psram: Reserving pool of 32K of internal memory for DMA/internal allocations
I (30) main_task: Calling app_main()
E (30) gpio: gpio_set_level(247): GPIO output gpio_num error   ← 보드 GPIO 모델 흠
I (30) main: reset reason=1 (POWERON) wakeup=0
E (30) partition: No MD5 found in partition table            ← 파티션 테이블 없이 앱만 올림
W (30) storage: settings ... nvs ...
W (30) main: NVS init failed
E (30) esp_littlefs: partition "littlefs" could not be found
W (30) eibi: LittleFS mount failed: UNKNOWN ERROR              ← 여기서 UI 초기화 루프
```

- 지금 멈춘 곳: CPU0 `0x42063D6E` — `app_main` 이후 앱의 UI/저장소 초기화 루프(약 520만 명령 지점부터 같은 함수 6개를 반복). 패널 **0픽셀**, 엔코더 0회 → **`downloads/ats-mini-emulator-phase9.png`는 만들지 않았습니다**(그린 픽셀이 없음).
- **파티션 테이블을 함께 올리면**(`loadFlashSlots({ partitions, app, boot: 'app' })`) LittleFS가 실제로 발견되어 마운트/포맷까지 가고, 다음 흠이 드러납니다:
  `E (30) mmap: esp_mmu_vaddr_to_paddr(812): vaddr isn't mapped` → `esp_partition_mmap`이 요구하는 **파티션용 MMU 매핑**(자유 MMU 엔트리를 빌려 플래시 구간을 vaddr에 매핑)이 아직 없습니다. 이것이 화면까지의 다음 관문입니다.
- 남은 것: ① NVS/LittleFS가 살아나도록 **파티션 테이블과 함께 부팅**(2차 부트로더 경로 또는 `--slots`) ② `gpio_set_level`/`gpio_sleep_set_pull_mode`가 거부하는 GPIO 번호(보드 핀맵에 없는 백라이트/LCD 핀) ③ 앱 루프가 기다리는 타이머/큐 — `ets_delay_us`·CCOUNT 가상 시간 연동 ④ `LCD_CAM`+GDMA까지 도달하면 화면.
- 파티션 테이블을 함께 올리면 LittleFS 마운트/포맷까지 가고 `esp_mmu_vaddr_to_paddr`(파티션 mmap)에서 멈춥니다 — 다음 작업은 **파티션용 MMU 매핑**입니다.

**2차 부트로더** 경로도 9단계에서 더 진행합니다: 8단계의 `VECBASE=0` 회귀(6,000명령 부근 정지)는 사라지고, 부트로더가 **파티션 테이블을 읽어 MD5를 검증하는 지점**까지 갑니다.

```
E (0) flash_parts: Incorrect MD5 checksum
E (0) boot: Failed to verify partition table
E (0) boot: load partition table error!
```

배포된 `ats-mini-partitions-v4.bin`의 MD5 항목(`0x140`, `7b200265…`)은 **파일 앞 0x140바이트의 MD5와 일치**하고 우리 `Md5Context`도 그 값을 정확히 냅니다. 즉 남은 문제는 MD5 계산이 아니라 **부트로더가 호출한 ROM 주소(0x40001C5C/0x40001C68/0x40001C74)의 심볼 매핑**입니다(그 표의 주변 항목에 BLE LL 훅이 섞여 있어 신뢰도가 낮습니다). 다음 단계는 이 세 주소를 부트로더가 실제로 쓰는 `MD5Init/Update/Final`로 확정하는 것입니다.

검증: `tests/stage9.mjs` — 부작용 없는 `RSIL`(윈도 오버플로가 나도 INTLEVEL 불변, 재실행 후에만 적용), 코어1의 `PS.WOE`·코어별 스택·`PRID`.

### 10단계: MMU 테이블 통합 · `esp_partition_mmap` 돌파

9단계가 남긴 마지막 정지점은 앱 자신의 로그였습니다.

```
W (30) esp_littlefs: mount failed,  (-84). formatting...
E (30) mmap: esp_mmu_vaddr_to_paddr(812): vaddr isn't mapped
```

#### 원인: MMU 테이블을 버스별로 나눠 갖고 있었습니다

ESP32-S3의 캐시 MMU는 **512엔트리 테이블 하나**이고, d-bus(`0x3C000000`)와 i-bus(`0x42000000`) 창이 **같은 엔트리**를 공유합니다. 엔트리 번호는 `(vaddr & SOC_MMU_VADDR_MASK) >> 16`, `SOC_MMU_VADDR_MASK = 0x1FFFFFF` (`components/soc/esp32s3/include/soc/ext_mem_defs.h`). ESP-IDF의 MMU HAL(`mmu_ll_read_entry`)도 `DR_REG_MMU_TABLE(0x600C5000) + entry*4` 한 곳만 읽습니다.

에뮬레이터는 ESP32(구형)처럼 **d-bus 0..511 / i-bus 512..1023 두 뱅크**를 두고 있었습니다. 그래서 펌웨어가 실행 중인 IROM 페이지(`0x420BBF10` → 엔트리 11)를 `esp_mmu_vaddr_to_paddr`로 조회하면, HAL은 d-bus 뱅크(엔트리 11)를 읽고 **실행 중인 코드의 페이지가 invalid**로 보였습니다. `esp_partition_mmap`이 이 함수로 매핑을 확인하는 순간 abort했습니다.

| # | 고친 것 | 고친 곳 |
|---|---|---|
| 1 | MMU 테이블을 **512엔트리 하나**로 (d-bus/i-bus 공유) | `src/chips/esp32s3/profile.js`, `src/soc/esp32s3.js` |
| 2 | 창 읽기/쓰기·`isBacked`가 `((addr-base)>>16)` 엔트리 하나만 보도록 | `src/soc/esp32s3.js` (`_extRead`/`_extWrite`/`_flashRead`/`_flashWrite`) |
| 3 | 이미지 로더의 DROM/IROM 페이지 seeding을 `(seg.addr & 0x1FFFFFF)>>16`로 | `src/soc/esp32s3.js` (`_loadAppImage`) |
| 4 | `0x600C5000` MMIO는 엔트리 0..511만 (그 위는 예약 — 두 번째 뱅크 없음) | `src/soc/esp32s3.js` (`_installMmio`) |

#### 10단계 실기 `.bin` 결과 (정직한 범위)

**앱 + 실제 파티션 테이블**(`loadFlashSlots({ partitions, app, boot: 'app' })`, 30,000,000 명령 예산):

- **CPU0 15,007,470 + CPU1 14,992,832 명령**(9단계와 동일), trap 없음, UART **4,607 B**.
- `esp_mmu_vaddr_to_paddr` 오류가 **사라졌습니다**. LittleFS가 파티션을 찾고 마운트를 시도한 뒤(플래시가 비어 있어 `Corrupted dir pair`), 포맷을 시도합니다:

```
W (30) esp_littlefs: mount failed,  (-84). formatting...
E (30) esp_littlefs: failed to erase addr 00000000, size 00001000, err 263   ← 0x107 ESP_ERR_TIMEOUT
E (30) esp_littlefs: Failed to format filesystem
W (30) eibi: LittleFS mount failed: UNKNOWN ERROR
```

- 그 뒤 CPU0은 `0x42063D6E` 계열(힙/리스트 순회로 보이는 루프)에서 예산을 다 씁니다. **패널 0픽셀, 엔코더 0회** → 지시대로 **`downloads/ats-mini-emulator-phase10.png`는 만들지 않았습니다**(그린 픽셀이 없음).
- 남은 관문 ① **SPI 플래시 소거/쓰기**: 소거 명령(`0x20`)이 나가기 전에 드라이버가 상태 레지스터(`0x05`)를 **20,004회** 폴링하고 `ESP_ERR_TIMEOUT`으로 포기합니다. 플래시 상태/소거 모델이 다음 작업입니다. ② NVS도 같은 이유로 초기화에 실패합니다(`W main: NVS init failed`). ③ LittleFS 실패 뒤 앱이 들어가는 힙 경로.
- 2차 부트로더의 파티션 MD5 문제(9단계)는 그대로입니다(이번 단계에서는 미착수).

앱+파티션 테이블 경로를 저장소 도구로 재현하려면 `--app`을 붙입니다:

```bash
node tests/real-firmware-boot.mjs --slots bm/ats-mini-bootloader-v4.bin bm/ats-mini-partitions-v4.bin <app.bin> --app 30000000
```

검증: `tests/stage10.mjs` — 테이블이 512엔트리 하나인지, 두 창이 같은 엔트리로 번역되는지, 실행 중인 i-bus 주소가 `DR_REG_MMU_TABLE` 조회로 올바른 paddr로 풀리는지, 이미지 로더가 DROM/IROM을 같은 테이블에 심는지(15검사).

### 11단계: SPI 플래시 소거/쓰기 엔진 · `err 263` 소멸

10단계가 남긴 정지점은 플래시 **소거**였습니다.

```
E (30) esp_littlefs: failed to erase addr 00000000, size 00001000, err 263   ← ESP_ERR_TIMEOUT
W (30) main: NVS init failed
```

#### 원인 1: IDF는 소거·쓰기를 **USR 명령이 아니라 CMD 레지스터 비트**로 겁니다

`spimem_flash_ll.h`(`components/hal/esp32s3/include/hal/`)를 보면:

```c
spimem_flash_ll_set_write_protect(dev, false) → dev->cmd.flash_wren = 1;   // 0x06
spimem_flash_ll_erase_sector(dev)            → dev->ctrl.val = 0;
                                               dev->cmd.flash_se  = 1;   // 0x20
spimem_flash_ll_program_page(dev, buf, len)  → set_buffer_data(...); dev->cmd.flash_pp = 1;  // 0x02
```

에뮬레이터는 `CMD`의 **bit18(USR)**만 보고 있었기 때문에, 소거 요청(`flash_se`)도 WREN 요청(`flash_wren`)도 "아무 일 없음"이었습니다. 드라이버는 `cmd.val == 0`(idle)을 확인한 뒤 RDSR1(`0x05`)을 폴링하는데, 그 답이 계속 "바쁨"으로 오면 **20,004회 폴링 뒤 `ESP_ERR_TIMEOUT`** 으로 포기합니다 — `0x20`은 버스에도 나가지 않습니다.

#### 원인 2: `SPI_MEM_W*`의 수신 바이트 순서

`spimem_flash_ll_get_buffer_data()`는 `data_buf`를 **memcpy** 합니다. 즉 첫 번째로 받은 바이트는 `W0`의 **bit7:0**에 있어야 합니다(`spi_mem_struct.h`). 에뮬레이터는 bit31:24에 넣고 있었기 때문에, 준비된 칩의 RDSR1이 `0x00`이 아니라 `0xFF`로 읽혔습니다 — 바로 위의 "영원히 바쁨"과 같은 증상입니다.

#### 원인 3: 페이지 쓰기 길이는 `ADDR[31:24]`에 있습니다

`spi_flash_hal_program_page()`는 `SPI_MEM_ADDR = (address & 0xFFFFFF) | (length << 24)`로 길이를 실어 보냅니다(PP 명령에는 길이 레지스터가 없음). 주소만 보면 128바이트 페이지를 한 바이트씩 쓰는 셈이 됩니다.

| # | 고친 것 | 고친 곳 |
|---|---|---|
| 1 | `SPI_MEM_CMD`를 요청 비트 뱅크로 모델링: `flash_wren`(30)·`flash_wrdi`(29)·`flash_se`(24)·`flash_be`(23)·`flash_ce`(22)·`flash_pp`(25)·`flash_rdsr`(27)·`flash_rdid`(28)·`flash_wrsr`(26), 요청 비트는 완료 시 스스로 클리어 | `src/soc/esp32s3.js` (`_spiFlashCmdRegister`) |
| 2 | 수신 바이트를 **리틀엔디언 워드**로 `W0..W15`에 기록(첫 바이트가 bit7:0) | `_spiFlashCommand` |
| 3 | `flash_pp`는 `ADDR[23:0]` 주소 + `ADDR[31:24]` 길이, NOR처럼 **AND 쓰기**(0비트는 1로 못 돌림) | `_spiFlashProgramPage` |
| 4 | SR1/SR2 상태 레지스터 상태 유지: WREN→WEL=1, 소거/쓰기 완료→WEL=0, `WRSR`(0x01/0x31)로 SR2의 QE 비트 저장 → QIO 진입 검증 통과 | `_flashStatus`, `flashSr` |
| 5 | `0x02`/`0x20`/`0xD8`/`0xC7`을 **USR 트랜잭션**으로도 지원(`common_command` 경로, MOSI 위상 데이터 사용) | `_spiFlashCommand` |
| 6 | 저장소 루트 `netlify.toml` — 빌드 명령 없이 `.`을 그대로 정적 배포 | `netlify.toml` |

#### 11단계 실기 `.bin` 결과 (정직한 범위)

앱 + 실제 파티션 테이블, 40,000,000 명령 예산:

- **CPU0 20,007,470 + CPU1 19,992,832 명령**, trap 없음, UART **4,410 B**.
- `err 263`이 **사라졌습니다**. LittleFS 포맷이 디렉터리 커밋을 실제로 씁니다:

```
W (30) esp_littlefs: mount failed,  (-84). formatting...
W (30) esp_littlefs: lfs.c:2106: warn: Superblock 0x0 has become unwritable
E (30) esp_littlefs: Failed to format filesystem
```

- 플래시 내용을 직접 떠 보면 `0x0A00000`(littlefs 파티션)의 첫 64바이트가 **littlefs 2.1 슈퍼블록 커밋**이고,
  CRC도 littlefs 자신의 CRC-32와 일치합니다(리틀fs-python으로 만든 정식 이미지와 rev·CRC 외 **바이트 단위 동일**).
  즉 "소거가 안 돼서 쓰기가 안 되는" 문제는 끝났습니다. `tests/stage11.mjs` 마지막 검사가 이 블록을
  쓰고 다시 읽어 CRC까지 검증합니다.
- 남은 관문: **LittleFS가 그 블록을 마운트하지 못합니다**(`Corrupted dir pair`). 정식 littlefs 이미지를
  시드해도 같은 오류라서, 플래시 모델이 아니라 **littlefs의 디렉터리 파싱 경로**(태그/CRC 해석) 쪽 문제로
  좁혇습니다. 그 뒤 앱은 `0x42063D71`(힙/리스트 순회)에서 예산을 다 씁니다. **패널 0픽셀** → 지시대로
  `downloads/ats-mini-emulator-phase11.png`는 만들지 않았습니다(그린 픽셀이 없음).
- NVS도 여전히 `NVS init failed`입니다(같은 littlefs/파싱 계열인지 미확인).

검증: `tests/stage11.mjs` (25검사) — WREN/WEL, `flash_se`/`be`/`ce` 소거 범위, `ADDR[31:24]` 길이의 PP와
NOR AND 쓰기, USR `0x02`/`0x20`, WRSR 2바이트→QE, JEDEC ID, 그리고 **정식 littlefs 슈퍼블록 64B의
쓰기→읽기 왕복 + CRC 재검증**.

### 12단계: MMIO 바이트 레인 버그 — `Corrupted dir pair`의 진짜 원인

11단계는 플래시 **배열**과 그 쓰기 경로를 바이트 단위로 검증해 놓고도 LittleFS 마운트가 계속 실패해서
“littlefs의 파싱 쪽 문제”로 남겨 두었습니다. 실제 원인은 플래시도 littlefs도 아니고 **MMIO 레지스터의 바이트 읽기**였습니다.
(같은 경로를 쓰는 NVS도 이 버그의 혜택을 받지만, NVS 초기화는 아래처럼 별개로 아직 실패합니다.)

#### 원인: 32비트 레지스터의 바이트 레인을 구분하지 않았습니다

ESP-IDF의 플래시 읽기 경로는 마지막에 `spimem_flash_ll_get_buffer_data()`로 SPI_MEM `W0..W15`에서
받은 바이트를 꺼냅니다. 이 함수는 **바이트 단위 `memcpy()`** 입니다(`components/hal/esp32s3/include/hal/spimem_flash_ll.h`).

에뮬레이터의 `read8()`은 MMIO 주소에서 `_mmioRead(addr) & 0xff`를 돌려주고 있었습니다. 즉
`0x60002058`, `+1`, `+2`, `+3`이 **모두 같은 워드의 하위 바이트**를 돌려줬습니다. 그래서 64바이트 읽기가

```
플래시 배열: 02 00 00 00 f0 0f ff f7 …   (정확)
게스트 버퍼: 02 02 02 02 f0 f0 f0 f0 …   (워드마다 한 바이트가 4번)
```

로 도착했습니다. 플래시를 읽어 만드는 모든 littlefs 태그·NVS 페이지 헤더·CRC가 쓰레기가 되었고,
프로그램(쓰기)은 워드를 그대로 레지스터에 넣기 때문에 **쓰기만 정상**이었습니다 — “쓰기는 되고 읽기만 깨지는”
증상과 정확히 맞습니다. 11단계에서 플래시 슈퍼블록을 아무리 바이트 단위로 검증해도 마운트가 실패한 이유입니다.

| # | 고친 것 | 고친 곳 |
|---|---|---|
| 1 | `read8()`이 정렬된 32비트 워드를 읽고 `addr&3` 레인을 돌려줌 | `src/soc/esp32s3.js` (`read8`) |
| 2 | `read16()`이 `addr&3`이 0/2일 때 해당 16비트 레인을 돌려줌 | `read16` |
| 3 | 바이트/16비트 쓰기가 **해당 레인만** 갱신(값을 시프트하고 바이트 마스크를 전달) | `write8`/`write16`/`_mmioWrite` |

#### 12단계 실기 `.bin` 결과 (정직한 범위)

앱 + 실제 파티션 테이블, 60,000,000 명령 예산:

- **CPU0 30,007,470 + CPU1 29,992,832 명령**, trap 없음, UART 진행.
- 빈 플래시: `mount failed (-84). formatting…` → **`I eibi: LittleFS mounted`**, **`LittleFS total=5853184 used=8192`**.
  포맷이 실제로 성공하고, 방금 쓴 슈퍼블록을 다시 읽어 마운트합니다.
- 정식 littlefs 이미지를 `0xA00000`에 시드한 경우: `Corrupted dir pair` 없이 바로 **마운트 성공**
  (`total=5853184 used=8192`).
- 남은 관문:
  1. **`NVS init failed`** — 마운트와 무관하게 남아 있습니다. NVS는 두 파티션(`nvs` 0x9000, `settings` 0xF9D000)에
     **아무것도 쓰지 않은 채** 실패합니다(전부 0xFF). 앱이 찍는 오류 이름은 `UNKNOWN ERROR`입니다.
  2. 화면 출력 전, 앱이 `lua` 셀프체크 부근에서 **`select`/타임아웃 재시도 루프**(`0x4205bbf4` 호출, 반환값 0)에
     들어가 예산을 다 씁니다. `display_init`/`ui_init`까지 도달하지 못해 **패널 0픽셀**입니다
     — 지시대로 `downloads/ats-mini-emulator-phase12.png`는 만들지 않았습니다(그린 픽셀이 없음).
  3. 이미 디렉터리가 있는 이미지에 커밋할 때 `Superblock 0x0 has become unwritable`(검증 실패 후 relocate)가
     남습니다. 빈 플래시 포맷은 같은 경로를 통과하므로, 커밋이 기존 블록에 **덧붙는** 경우의 읽기/검증 차이로
     좁혀집니다.

검증: `tests/stage12.mjs` (10검사) — 32비트 레지스터의 네 바이트 레인, 두 16비트 레인, 바이트/16비트 쓰기의
레인 병합, **IDF의 `memcpy()`로 64바이트 플래시 읽기를 게스트 버퍼에 옮겼을 때 바이트 단위 일치**, 그리고
정식 littlefs 슈퍼블록의 태그(`f0 0f ff f7`)·rev가 그 경로를 지나도 그대로인지.

### 13단계: CPU 해석기의 ISA 버그 2건 — 12단계의 두 미로를 뚫다

12단계는 LittleFS 마운트까지 뚫고도 화면 전에서 두 곳에 걸렸습니다: (1) Lua 초기화 부근의
`0x4205c098` 타임아웃/재시도 루프에 60M 예산을 다 쓰고, (2) `NVS init failed`가 남았습니다.
13단계는 (1)의 원인을 **CPU 해석기**에서 찾았습니다 — 플래시도 littlefs도 아니었고, 그 루프는
실은 Lua의 가비지 컬렉터였습니다.

#### 원인 1: RRI8 로드/스토어 오프셋은 unsigned입니다 (고친 곳: `src/cpu/xtensa.js`)

| 명령군 | imm8 범위 |
|---|---|
| `L8UI` `L16UI` `L32I` `L16SI` `L32AI` `S8I` `S16I` `S32I` `S32RI` `S32C1I` | **0..255** (스케일 ×1/×2/×4 → 최대 1020바이트) |
| `ADDI` `ADDMI` | −128..127 (ADDMI는 ×256) |

해석기는 이 둘에 같은 `s8(imm8)`(부호확장)을 쓰고 있었습니다. GCC는 구조체 필드가 128바이트를
넘어도 한 명령으로 닿기 때문에(`s8i a4, a10, 196`, `s32i a6, a10, 0x354`) 이 펌웨어에는 그런
명령이 **그대로** 들어 있고, 모두 목적지보다 256~1020바이트 앞에 썼습니다.

가장 아픈 곳은 Lua의 `global_State`였습니다. `lua_newstate`가 `g->currentwhite`(+76),
`g->gcstate`(+77), `g->gckind`(+78)를 `s8i`의 196/197/198 오프셋으로 쓰는데, 그 쓰기가 전부
빗나가 PSRAM 테스트 패턴이 남았습니다. 그 뒤 `singlestep()`의 `switch (g->gcstate)`가
`default:`로 떨어지고 `luaC_step()`의
`do { work = singlestep(L); debt -= work; } while (debt > -stepsize && g->gcstate != GCSpause);`
가 영원히 돕니다. 12단계의 “`0x4205c098` 루프, 피호출 `0x4205bbf4`, `+77` 바이트로 분기”는
정확히 **`luaC_step` → `singlestep`** 이었습니다(구조체는 `global_State`, `+77`은 `gcstate`).

#### 원인 2: 제로오버헤드 `LOOP` 백엣지 (고친 곳: `src/cpu/xtensa.js`)

ISA(그리고 실제 gcc `-O2` 출력)는 이렇습니다.

- `LOOP aS, label`: `LCOUNT = aS − 1`, `LBEG = 다음 명령`, `LEND = label` — 진입은 **폴스루**
- 폴스루로 `PC = LEND`에 닿고 `LCOUNT ≠ 0`이면 `LCOUNT ← LCOUNT − 1`, `PC ← LBEG`
  → 바디(`LBEG..LEND−1`)가 정확히 **aS회**, LEND의 명령(= 루프 **다음** 코드)은 1회
- **분기로** LEND에 도착하면 루프로 돌아가지 않음(early exit)
- `LOOPNEZ`/`LOOPGTZ` 조건 불충족: `LCOUNT = 0`, LEND로 점프해 바디만 건너뜀

기존 구현은 (a) `LOOP` 진입에서 곧바로 LEND로 점프해 카운트를 1회 소모하고, (b) 감소 후 0이면
점프하지 않아 바디가 **N−1회**만 돌았습니다(그리고 LEND로 가는 early-exit 분기가 루프를 다시
시작했습니다). 그래서 `luaH_resize()`의 노드 초기화 루프가 7개 중 6개만 초기화 → 남은 노드가
`LUA_VEMPTY`가 아닌 쓰레기 → `luaH_newkey()`의 `while (othern + gnext(othern) != mp)` 무한 루프.

#### 13단계 실기 `.bin` 결과 (정직한 범위)

앱 + 실제 파티션 테이블, 60,000,000 명령 예산:

- **CPU0 5,886,302 + CPU1 5,871,424 명령**에서 멈춤(더 이상 예산 소진이 아니라 **실제 트랩**).
- 12단계에서 멈추던 곳을 지나 **`lua_port_new()`(Lua 상태 생성 + 라이브러리 초기화)까지 성공**했습니다.
  UART는 `I eibi: LittleFS mounted` → `LittleFS total=5853184 used=8192`에서 끝나고, 그 다음
  app_main의 Lua 셀프테스트(`lua_port_exec(L, "return 1+1", …)`)에서 **`LUA_ERRSYNTAX(3)`** 입니다.
  던져진 메시지는 `selftest:1: malformed number near '(null)'` — 청크 이름(`=selftest`)과 줄번호는
  맞는데 숫자 토큰의 `luaO_str2num()`이 실패합니다(렉서 `save` 버퍼/`str2num` 경로가 다음 관찰 지점).
- 그 throw는 `luaD_throw` → `longjmp`(앱에 링크된 `0x420fd018`)로 가는데, **ROM `setjmp`
  (`0x4000144c`, `esp32s3/rom-table.js`)에 HLE 스텁이 없어** 아무 컨텍스트도 저장하지 않습니다.
  그래서 `longjmp`가 복귀 주소 `a0 = 0x18`(쓰레기)을 복원 → 데이터 영역으로 점프 →
  `illegal instruction 0x000018 @0x420fd097`.
- 남은 관문: (1) ROM `setjmp`/`longjmp` HLE(또는 newlib Xtensa `jmp_buf` 레이아웃 정합),
  (2) `malformed number`의 원인(루아 소스 버퍼/리터럴 경로), (3) `NVS init failed` +
  `esp_err_to_name(0x101)` 기본 문자열(이번 단계에서 새 진전 없음), (4) **패널 0픽셀** — 지시대로
  `downloads/ats-mini-emulator-phase13.png`는 만들지 않았습니다(그린 픽셀이 없음).

검증: `tests/stage13.mjs` (12검사) — imm8 0xc4/0x96/0xd5가 base+196/+300/+852에 정확히 닿는지와
base 앞쪽에 아무것도 쓰이지 않는지, `ADDI`/`ADDMI`는 여전히 signed인지, `LOOP` 바디 aS회,
LEND 1회, `LOOPNEZ aS=0` 건너뛰기, LEND로 가는 분기의 탈출.
`npm test`는 기존 12단계까지의 검사 전부 통과합니다.

- 15단계(이번 작업): **창 겹침 레지스터 오염의 원인을 ISA 규칙으로 고쳤습니다** — 레지스터 접근 차단 조건을 "그 블록의 창이 살아 있음"이 아니라 **"블록 번호 > 지금부터 연속으로 비어 있는 창 수"**(QEMU `window_check`의 `r/4 > free` 규칙)로 바꿨습니다. `wb=3`, 창 5만 살아 있는 상태에서 `movi a12`(AR24 = 창 5의 a4)가 **스필 전에** 써지던 경로가 사라졌고, 20프레임 재귀(창 링 3바퀴)가 레지스터 손실 없이 합 210을 돌려줍니다(`tests/stage15.mjs` 24검사). 부수적으로 14단계가 "포인터 오염"으로 오진했던 `ILLEGAL 0x007000 @0x40380007`이 **`waiti 0`(IDF `esp_cpu_wait_for_intr`, 유휴 태스크)**임을 밝혀 구현했고, `SYSTIMER_CONF` 읽기(LL의 RMW)도 실제 값으로 돌려줍니다. 실기 결과는 아래 표와 15단계 절에 정직하게 적었습니다 — **패널 픽셀은 아직 0**입니다(다음 병목: 1 ms 틱 알람이 타깃 0으로 무장된 채 전달되지 않아 태스크가 스핀락에서 멈춤)
- 16단계(이번 작업): **SYSTIMER를 FreeRTOS SYSTICK이 실제로 쓰는 방식대로 고쳤습니다** — 카운터를 `load + clockCycles/5`로 계산해 `UNITn_LOAD`+apply로 **0으로 되돌릴 수 없던 것**(그 때문에 SYSTICK ISR의 따라잡기 루프가 1회 인터럽트에 수백만 틱을 돌다 두 코어가 port 스핀락에서 멈췄습니다), `UNITn_VALUE`의 **HI/LO 순서 반전**(0x40/0x48이 HI, 0x44/0x4c이 LO), 타깃 0 알람을 건너뛰고 주기 모드에서 목표를 다음 배수로 **건너뛰던** REAL_TARGET 모델을 고쳤습니다. `WSR.PS`가 `PS.INTLEVEL`을 **내리지 못하게**(RFE/RFI만 내림) 했고, `run()`의 코어 인터리브가 호출 예산에 따라 달라지던 문제도 없앴습니다. 실기 결과: 틱이 1 kHz로 돌고 두 코어가 스핀락에 갇히지 않지만, **CPU1이 처음 태스크를 시작할 때 `assert failed: ipc_task esp_ipc.c:56`으로 멈춥니다**(아래 16단계 절). 패널 픽셀은 아직 0

### 14단계: `setjmp`/`longjmp` — Lua 오류 경로를 실제로 돌게 하다

13단계는 `lua_port_new()`까지 뚫고 `LUA_ERRSYNTAX`(malformed number)에서 멈췄습니다. 이번 단계는
**그 오류가 던져진 뒤의 경로**를 뚫었습니다. Lua는 모든 보호 호출을 `setjmp`/`longjmp`로 감싸므로,
두 함수가 없으면 오류가 나는 순간 부팅이 끝납니다(13단계: `a0=0x18` → `ILLEGAL @0x420fd097`).

#### 1) `WINDOWSTART`/`WINDOWBASE`가 실제 레지스터가 됩니다 (고친 곳: `src/cpu/xtensa.js`)

모델은 창 상태를 `ws`/`wb` JS 필드로 들고 있었고 `wsr WINDOWSTART`는 그 필드를 건드리지 않았습니다.
newlib의 `longjmp`는 **자기 창만 남기고 모든 창을 무효화**한 뒤(`wsr WINDOWSTART, 1 << WINDOWBASE`)
`RETW`로 돌아가는데, 무효화가 먹지 않으면 그 복원은 "창이 아직 살아 있어서" 우연히 맞는 것에
불과합니다. 이제 `wsr`/`rsr`이 `ws`·`wb`를 직접 읽고 씁니다(`getSreg`도 같은 값을 돌려줍니다).

그 결과 `longjmp`의 마지막 `RETW`가 **윈도우 언더플로 벡터**(`VECBASE+0x0C0`, call8)로 가고,
언더플로 핸들러가 `l32e a0..a3`/`a4..a7`로 jmp_buf가 채워 둔 저장 영역에서 호출자 창을 되살립니다.

```
retw.n            → Underflow8 (VECBASE+0x0C0)
  l32e a0, a9, -16   ← longjmp가 [sp-16]에 써 둔 a0 (setjmp 복귀 주소)
  l32e a1, a9, -12   ← 호출자 sp
  ...
  rfwu → retw 재실행 → 0x42059D76 (f_parser의 LUAI_TRY 다음 줄), a1 = 0x3FCC7270
```

#### 2) ROM `setjmp`(0x4000144C) HLE — newlib `jmp_buf` 레이아웃 그대로 (고친 곳: `src/soc/esp32s3.js`)

`setjmp`는 마스크 ROM에 있고 `longjmp`는 앱에 링크되어 있습니다(`0x420FD018`). 즉 **jmp_buf 바이트가
맞아야** 합니다. newlib `setjmp.S`는 먼저 `movi a2,0; syscall`(xtos의 "창 플러시")로 모든 창을
스택에 쏟은 뒤 두 개의 저장 영역을 복사합니다. HLE는 그 플러시가 남겼을 바이트를 그대로 씁니다
(`b = env`, `sp` = setjmp 자신의 프레임 바닥 = 호출자 sp − 16).

| 오프셋 | 내용 | 근거 |
|---|---|---|
| `b+0..15` | `[sp-16]`의 저장 영역 — setjmp 자신의 a0..a3 (a0=복귀주소, a1=sp, a2=env) | `addi a5, a1, -16` 뒤 4워드 복사 |
| `b+16..47` | 호출자의 레지스터 오버플로 영역 (CALL8/CALL12일 때만) | `extui a3, a0, 30, 2` / `blti a3, 2` 루프 |
| `b+48..63` | `[sp]`의 저장 영역 — **호출자의** a0..a3 (a1 = 호출자 sp) | `l32i a3, a1, 0` … `s32i a3, a2, 48` |
| `b+64` | a0 (복귀 주소 + 호출 크기 `[31:30]`) | `s32i a0, a2, 64` |

`longjmp`는 이 중 `b+0..15`를 `[sp-16]`에, `b+48..63`을 `[b+4-16]`에 되쓰고 `b+64`를 a0로 `RETW`합니다.
검증: `tests/stage14.mjs` — `wsr`/`rsr` 왕복, 무효화된 창으로의 `RETW`가 `Underflow8`로 벡터링,
`b+0/b+4/b+8/b+48/b+52/b+64` 값이 위 표와 일치, `setjmp`가 0을 반환(호출자는 callee의 a2를 읽음).

#### 3) `malformed number near '(null)'`의 진짜 원인 — 창 겹침 레지스터 오염

13단계에서 남긴 숙제였던 `selftest:1: malformed number near '(null)'`을 **명령 단위까지** 좁혔습니다.
`luaY_parser`의 인자 `buff`(=`&p->buff`)는 진입 시 `a4 = 0x3FCC7324`인데, `read_numeral`이
`luaZ_buffer(ls->buff)`를 읽는 순간 `ls->buff`에는 **`0x404`**가 들어 있습니다(그래서 `NULL` %s →
`(null)`). 추적 결과(`AR24` = 창 5의 `a4`, 창 3의 `a12`):

```
insns=5876430  wb=1  ws=0xaaa2      callx8 a8            ← 창 1에서 call8
insns=5876431  wb=3  ws=0xaaaa      entry a1, 32         ← 창 3 할당 (창 5는 살아 있음: bit5=1)
insns=5876433  wb=3  ws=0xaaaa      movi a12, 1028       ← AR24 = 0x404  (창 5의 a4를 덮어씀)
insns=5876434  wb=5  ws=0xaaaa      Over8 핸들러 진입
insns=5876440  wb=5  ws=0xaaaa      s32e a4, a0, -32     ← 덮어써진 0x404를 창 5의 저장 영역에 기록
...
(이후 언더플로가 a4 = 0x404를 복원) → ls->buff = 0x404 → luaZ_buffer() == NULL
```

두 가지가 겹친 결과입니다.

1. **물리 레지스터 겹침**: 창 3의 `a12..a15`는 창 5의 `a4..a7`과 같은 레지스터입니다(CALL8의 ABI).
   창 5가 살아 있는데 창 3이 할당되면 창 5의 a4가 지워집니다 — 하드웨어에서는 창 3을 할당하기 전에
   창 5를 스택에 스필해 두기 때문에 문제가 되지 않습니다.
2. **창 체인의 구멍**: 당시 `ws = 0xAAA2` — 창 5는 살아 있는데 그 부모인 창 3은 죽어 있었습니다.
   이 구멍은 **레지스터 접근 시점의 윈도우 오버플로** 경로가 만듭니다: 막는 창을 스필한 뒤 `RFWO`가
   그 창의 `WINDOWSTART` 비트를 지우는데, 대응하는 ENTRY/스택 프레임이 없으니 "죽은 창"이 영구히
   남습니다. 다음 ENTRY가 그 자리를 다시 잡으면서 위 1)의 덮어쓰기가 일어납니다.

즉 남은 관문은 **창 할당/스필 정합성**(겹치는 살아 있는 창을 먼저 스필하거나, 접근 시점 오버플로를
하드웨어 규칙대로 ENTRY 시점으로 옮기는 것)입니다.

#### 14단계 실기 `.bin` 결과 (정직한 범위)

앱 + 실제 파티션 테이블, 60,000,000 명령 예산, 앱 직부팅:

- **CPU0 6,304,045 + CPU1 6,289,152 명령**, UART **5,365 B**.
- 13단계에서 막히던 `ILLEGAL @0x420fd097`이 사라지고, `setjmp`×8 → `longjmp`가 **실제로 호출자에게
  돌아옵니다**(f_parser의 `LUAI_TRY` 다음 줄, `a1` = 호출자 sp). Lua 셀프테스트 블록을 지나
  **`encoder: EC11 init (A=2, B=1)`**까지 실행됩니다 — `display_init()` 바로 앞입니다.
  앱이 그 오류를 실제로 받아 로그로 남깁니다:
  `I main: lua selftest E_SYNTAX: selftest:1: malformed number near '(null)'` — 즉 `lua_port_exec()`가
  문자열을 돌려주고 `lua_port_close()`까지 정상 통과합니다.
- 그 다음 관문: `display_init` 직전의 함수 포인터 호출이 데이터/리터럴 영역(`0x40380004`)으로 가
  `ILLEGAL 0x007000 @0x40380007`. 위 3)의 창 겹침 오염이 포인터에도 나타난 것으로 보입니다(추정).
  **15단계 정정**: `0x40380004`는 IDF `esp_cpu_wait_for_intr()`이고 `0x007000`은 `waiti 0`입니다 —
  포인터가 아니라 당시 에뮬레이터에 없던 명령이었습니다(15단계 2절).
- **패널 0픽셀** — 지시대로 `downloads/ats-mini-emulator-phase14.png`는 만들지 않았습니다(그린 픽셀이 없음).

검증: `tests/stage14.mjs` (13검사) + 기존 13단계까지의 검사 전부 통과.

### 15단계: 창 정합성 — "살아 있는 창"이 아니라 "비어 있는 창 수"가 기준

14단계는 `ws = 0xAAA2`(창 5는 살아 있는데 부모 창 3은 죽은) 라는 구멍과, 그 구멍을 지나
`movi a12`(AR24)가 창 5의 `a4`를 덮어써 `ls->buff = 0x404`가 된 흔적까지 잡았습니다. 이번 단계는
그 **원인 규칙**을 고쳤습니다.

#### 1) 레지스터 접근 차단 조건 (고친 곳: `src/cpu/xtensa.js`)

레지스터 `aN`(N≥4)은 현재 창의 `N/4`번 블록에 살고, 그 블록은 **창 `WB+N/4`의 a0..a3**이자 그 사이
창들의 `a(N-4)`입니다. 즉 `WB+2`번 창이 살아 있으면 `a12`는 그 창의 `a4..a7`(=AR24..27)에 그대로
닿습니다. 14단계 모델은 "접근한 블록 번호의 창이 살아 있는가"만 봤기 때문에, `WB+3`이 비어 있으면
(`ws` 구멍) `a12`를 **그냥 통과**시켰습니다.

하드웨어 규칙은 **연속으로 비어 있는 창 수**입니다(QEMU `window_check`: `r/4 > free`):

```js
freeWindows = 연속으로 비어 있는 창 수 (WB+1부터, 0..3)
setAr(i) → (i>>2) > freeWindows 이면 WindowOverflow → 가장 가까운 살아 있는 창을 스필 → 재실행
```

`tests/stage15.mjs`가 이 규칙을 고정합니다(25검사):

- `wb=0, ws=0x5`(창 2만 살아 있음)에서 `a8`/`a12` 접근이 모두 예외 — 스필 전에는 AR12(창 2의 a4)가
  바뀌지 않습니다.
- `wb=3, ws=0x28`(14단계의 실제 상태)에서 `movi a12`가 예외 → 회전은 **가장 가까운 살아 있는 창**,
  벡터는 그 뒤의 빈 창 수로 4/8/12 중 선택.
- 실기와 같은 XTOS 스필/리필 벡터(`s32e a0,a9,-16 … s32e a7,a0,-20; rfwo`)를 그대로 실행해,
  창 5의 `a4`가 **[caller sp-32]에 먼저 저장된 뒤에야** AR24가 덮이고 `RFWO`가 창 5를 `ws`에서 뺍니다.
- **20프레임 재귀**(창 링 3바퀴, `call8` 41개): 합 210, 프레임 슬롯 무손실, 종료 시 `wb=0, ws=0x1`.
  (gcc의 프레임 규약대로 로컬은 `[sp]`, 호출자 sp는 `[sp-12]`, 상위 32바이트는 `a4..a7` 스필 영역.)

#### 2) `ILLEGAL 0x007000 @0x40380007`은 오염이 아니라 `waiti 0`이었습니다

14단계는 이를 "`display_init` 직전 함수 포인터가 데이터 영역으로 갔다"고 적었습니다. 실제로는
리터럴이 가리키는 `0x40380004`가 IDF의 `esp_cpu_wait_for_intr()`이고, 그 본문은
`entry a1, 32; waiti 0; retw.n`입니다(바이트 `36 41 00 | 00 70 00 | 1d f0`). 당시 에뮬레이터에
`waiti`가 없어 `0x007000`을 illegal로 처리했던 것입니다.

이제 `waiti imm4`는 `PS.INTLEVEL = imm4` 후 버스의 `waitForInterrupt()`로 가상 시간을 진행시킵니다
(CCOMPARE0 틱과 SYSTIMER 알람이 그 사이에 만기). 그 결과 유휴 태스크가 정상적으로 돌고, 앱은
`encoder: EC11 init` **이후**로 더 진행합니다.

#### 3) `SYSTIMER_CONF` 읽기 (고친 곳: `src/soc/esp32s3.js`)

`SYSTIMER_CONF`(0x00) 읽기가 0을 돌려주고 있어, IDF `systimer_ll_enable_alarm()`의
`conf.val |= bit` (read-modify-write)가 **다른 비트를 모두 지웠습니다**. 이제 실제 값을 돌려주고
알람 work-enable 비트(24..22)·period 모드 재장전도 모델에 반영합니다.

#### 4) 15단계 실기 `.bin` 결과 (정직한 범위)

앱 + 실제 파티션 테이블(+부트로더 슬롯), 40,000,000 명령 예산, 앱 직부팅:

- **CPU0 20,007,597 + CPU1 19,992,704 명령**, UART **5,249 B**.
- `lua selftest E_SYNTAX …` → `encoder: EC11 init (A=2, B=1)`까지 통과(14단계와 같은 지점).
- **패널 0픽셀** — 지시대로 `downloads/ats-mini-emulator-phase15.png`는 만들지 않았습니다.
- 다음 병목(증거): esp_timer의 1 ms 알람은 `TARGET0_CONF = 0xC0003E80`(unit1, period 16000)으로
  무장되지만 **TARGET0 값 레지스터(0x1C/0x20)에 아무것도 쓰이지 않아** 타깃이 0입니다. 타깃 0을
  주기 모드로 발화시키면 알람은 79회 뜨지만 코어가 받는 인터럽트는 1회뿐이고, 그 ISR 안에서
  `PS.INTLEVEL=3` · 스핀락 owner `0x2000`(CPU1) 상태로 두 코어가 서로를 기다립니다. 즉
  **FreeRTOS 틱/스핀락 계층의 정합성**이 다음 관문입니다.

검증: `tests/stage15.mjs` (25검사) + 기존 14단계까지의 검사 전부 — `npm test` **0 FAIL**.

### 16단계: SYSTIMER를 FreeRTOS SYSTICK이 쓰는 방식대로 — 그리고 남은 관문

15단계는 "1 ms 알람이 `TARGET0 = 0`으로 무장된 채 전달되지 않아 태스크가 `PS.INTLEVEL=3` 스핀락에서
멈춘다"고 적었습니다. 실기 `.bin`을 같은 조건으로 다시 돌려 **알람이 아니라 SYSTIMER 모델 세 곳**이
원인임을 확인하고 고쳤습니다. 셋 다 실기 로그(느린 카운터, 0으로 되돌아가지 않는 카운터, 1회
인터럽트에 수백만 틱)로 재현됩니다.

#### 1) 카운터는 `load`에서 다시 시작합니다 (고친 곳: `src/soc/esp32s3.js`)

FreeRTOS의 SYSTICK 포트(`port_systick.c`, `CONFIG_FREERTOS_SYSTICK_USES_SYSTIMER`)는
`systimer_ll_set_counter_value(counter, 0)` + `apply`로 **카운터를 0에서 시작**시키고, 두 코어의
알람 0·1을 `systimer_hal_set_alarm_period(…, 1000000/HZ)` + 주기 모드로 무장합니다. TARGET 값을
쓰지 않는 것은 정상입니다 — 카운터가 0이고 target이 0이면 첫 비교가 참이라 곧바로 발화하고,
그 뒤로는 `REAL_TARGET += period`가 1 ms 간격을 만듭니다.

기존 모델은 `count = load + clockCycles/5`였습니다. 그래서 `UNITn_LOAD`에 0을 쓰고 apply해도
카운터가 **0으로 돌아가지 않았고**(이미 지나온 `clockCycles`가 그대로 더해짐), SYSTICK ISR의
`systimer_hal_get_counter_value()`가 4.81M 명령 시점에 약 **3.5e8 틱**을 돌려줬습니다. ISR은
`diff = counter / period - handled`로 따라잡기를 하므로 한 번의 인터럽트에 수백만 번
`xPortSysTickHandler()`를 돌게 되고, 그 사이 두 코어는 FreeRTOS 포트의 크리티컬 섹션에 갇힙니다 —
15단계가 "듀얼코어 스핀락 데드락"으로 본 상태가 바로 이것입니다.

지금은 `load`/`apply`(0x5C/0x60)를 실제처럼 모델링합니다: `UNITn_LOAD`에 값을 쓰고 apply하면
카운터가 그 값에서 다시 시작하고, 이후 16 MHz(APB/5, `SOC_SYSTIMER_FIXED_DIVIDER`)로 증가합니다.
`UNITn_OP.UPDATE`(bit30)는 카운터를 `UNITn_VALUE`로 **래치**하고 `VALUE_VALID`(bit29, sticky)를
세웁니다. LL의 RMW가 bit30과 함께 읽어 온 bit29를 되쓰기 때문에, UPDATE가 있으면 VALID는 지우지
않습니다(아니면 HAL의 폴링 루프가 영원히 돕니다).

#### 2) `UNITn_VALUE`는 HI가 먼저입니다 (0x40/0x44, 0x48/0x4c)

`systimer_struct.h`의 `systimer_unit_value_reg_t`는 **`hi` 다음 `lo`** 순서입니다. 모델은 반대로
읽어서 64비트 카운터가 `{hi = 하위 32비트, lo = 상위}`로 뒤집혔고, 그 값으로
`systimer_hal_counter_value_advance()`가 카운터에 **0x29_00001F40(약 1.76e11 틱)**을 써 넣었습니다.

#### 3) REAL_TARGET과 주기 모드

- `COMPn_LOAD`(0x50/0x54/0x58) = 1 이 `TARGETn`을 `REAL_TARGET`으로 복사하고 비교기를 무장합니다.
- 비교는 `counter >= REAL_TARGET`일 때 성립합니다(카운터가 0이고 target이 0이면 즉시 발화 — SYSTICK이
  의도하는 동작).
- 주기 모드에서 발화하면 `REAL_TARGET += period`를 **딱 한 번** 합니다. 기존 모델은 "현재 카운터보다
  큰 다음 배수"로 건너뛰어, 늦게 처리된 알람이 여러 틱을 한꺼번에 삼켰습니다(SYSTICK ISR이 직접
  따라잡아야 하는 부분입니다).
- 절대 one-shot(target_conf period = 0)은 발화 후 `COMPn_LOAD` 전까지 다시 발화하지 않습니다.
- 인터럽트 라인은 `INT_RAW & INT_ENA`의 **상승 에지**에서 섭니다. `INT_ENA`를 나중에 켜도 raw가 서
  있으면 에지가 생깁니다(하드웨어와 같은 동작).

#### 4) `WSR.PS`와 `run()` 인터리브

- `WSR.PS`는 `PS.INTLEVEL`을 **올릴 수만** 있습니다(내리는 것은 `RFE`/`RFI`). 이 규칙이 없으면 ISR을
  끝내는 `wsr.ps`와 `rfe` 사이에서 인터럽트가 들어와, **이미 다음 태스크의 프레임인 스택**에 PS를
  다시 저장합니다. 그 프레임에는 INTLEVEL=1·CALLINC=0이 남고, 태스크의 첫 `ENTRY`가 창을 회전하지
  못해 인자(a6)가 a2로 오지 않습니다.
- `run(n)`의 코어 인터리브가 호출 예산에 따라 달라지던 문제를 고쳤습니다(`run(64)`를 반복하면 CPU1이
  아예 실행되지 않았습니다 — 같은 이미지가 64K 호출에서 UART 3,545 B, 64 호출에서 731 B).
  이제 매 회 두 코어에 같은 퀀텀을 주고, 남은 퀀텀은 `_runDebt`로 다음 호출로 넘깁니다.

#### 5) 16단계 실기 `.bin` 결과 (정직한 범위)

앱 + 실제 파티션 테이블(+부트로더 슬롯), **코어당 20,000,000 명령** 예산, 앱 직부팅:

- **CPU0 20,000,064 + CPU1 4,812,587 명령**, UART **3,903 B**, 실행 6.1 s.
- `main_task: Started on CPU0` → `Calling app_main()` → `pm: Frequency switching config`까지 통과.
- **1 ms 틱이 실제로 돕니다**: TARGET0/TARGET1의 `REAL_TARGET`이 236주기 이상 전진하고, 두 코어가
  포트 스핀락에서 서로를 기다리던 15단계 상태는 사라졌습니다.
- **새 관문(증거)**: CPU1이 처음으로 태스크를 시작하는 순간
  `assert failed: ipc_task esp_ipc.c:56 (cpuid == xPortGetCoreID())`로 정지합니다. 원인은
  `ipc_task`의 인자입니다 — ipc1 TCB의 초기 프레임은 `a6 = 1`(call4 규약)로 만들어지는데, CPU1의
  첫 컨텍스트 복원 뒤 `entry a1, 48`이 창을 회전하지 못해 `a2 = 0`이 되고, `cpuid`(0)와
  `xPortGetCoreID()`(1)가 어긋납니다. 즉 **CPU1 태스크 첫 실행의 PS.CALLINC/프레임 처리**가 다음
  병목입니다(CPU0의 ipc0는 인자가 0이라 드러나지 않았습니다).
- **패널 0픽셀** — 지시대로 `downloads/ats-mini-emulator-phase16.png`는 만들지 않았습니다.
- 부수적으로 이 실행에서 `W (30) main: NVS init failed`는 그대로이고, LittleFS 마운트/포맷과
  `lua selftest`는 이번 예산 안에서는 CPU1 정지 때문에 도달하지 못했습니다(15단계는 틱이 전혀
  전달되지 않는 상태에서 그 지점까지 갔습니다 — 틱을 실제로 돌린 지금은 그 앞에서 멈춥니다).

검증: `tests/stage16.mjs` (31검사) — 카운터 load/apply, VALUE HI/LO, REAL_TARGET·주기·one-shot·
INT_ENA 에지, `WSR.PS` 레벨 규칙, `run()` 인터리브. `npm test` **0 FAIL**.

### 17단계: 실기 펌웨어가 `display_init()`을 통과하고 패널에 픽셀을 씀

16단계가 남긴 `assert failed: ipc_task esp_ipc.c:56 (cpuid == xPortGetCoreID())`는 **`CALL0`이
`PS.CALLINC`를 지우던 버그**였습니다. 그것을 고치자 실기 앱이 곧바로 `display_init()`까지 내려왔고,
그 아래에 줄줄이 깔려 있던 ISA/LCD 버그 다섯 개가 차례로 드러났습니다. 이번 단계에서 고친 것은
전부 "실기 `.bin`이 실제로 실행한 코드"가 증거입니다.

#### 1) `CALL0`은 `PS.CALLINC`를 건드리지 않습니다 (고친 곳: `src/cpu/xtensa.js`)

Xtensa ISA에서 창 증가분을 전달하는 것은 `CALL4/8/12`뿐이고 `CALL0`/`CALLX0`는 비윈도 호출입니다
(QEMU의 `translate_call0`도 PS를 쓰지 않습니다). 모델은 `inc=0`일 때도 `PS.CALLINC`를 0으로 지웠습니다.
ESP-IDF의 `UserExceptionVector`는 `call0 _xt_user_exc`로 들어가므로, 태스크의 첫 `entry` **직전**에
레벨1 인터럽트가 잡히면 ISR이 저장하는 PS가 `0x40021`(INTLEVEL=1, CALLINC=0)이 되고, 재개된
`entry a1, 48`이 창을 회전하지 못해 `ipc_task`의 인자가 0으로 도착합니다.

실측: ipc1 TCB 프레임 `0x3fcc4338`에 CPU0이 `0x50030`을 써 두고, CPU1이 `0x4037CA83`에서
`0x40021`로 덮어썼습니다. 고친 뒤에는 CPU1이 트랩 없이 2천만 명령을 완주하고
`lua selftest ok`, `encoder: EC11 init`까지 진행합니다.

#### 2) `SUBX2/4/8`의 피연산자 순서 (고친 곳: `src/cpu/xtensa.js`)

ISA 정의는 `AR[r] ← (AR[s] << n) − AR[t]`입니다(Cadence ISA Summary, LLVM의 SUBX 패턴). 모델은
`AR[t] − (AR[s] << n)`으로 뒤집혀 있었습니다. GCC는 `x*7`을 `subx8 a, a, a`로 만드는데, 그 결과가
**−7x**가 되어 `esp_random()`의 엔트로피 대기 창 `254*7` 사이클이 `0xFFFFF90E`(약 43억 사이클)로
커졌고, 부팅이 그 루프에 영원히 앉았습니다.

#### 3) `LSI`/`SSI` 변위는 5비트입니다 (고친 곳: `src/cpu/xtensa.js`)

어셈블러로 확인한 인코딩: 변위는 `{op2[0], op1[3:0]}` × 4 (0..124). 모델은 `op1` 4비트만 써서
**64 이상의 변위가 −64바이트로 되돌아갔습니다**. LGFX가 패널 설정을 초기화하며 쓰는
`ssi f0, a2, 116`이 `a2+52`에 저장되어, 바로 아래 **함수 포인터 테이블**(+48..+56)을 160.0f/85.0f로
덮어썼고, 패널이 `callx8 0x42AA0000`(85.0f의 비트)로 뛰어 `ILLEGAL`이 났습니다.

#### 4) `LCD_CAM` 레지스터 맵이 4바이트 어긋나 있었습니다 (고친 곳: `src/peripherals/lcd-cam.js`)

`soc/lcd_cam_reg.h`(IDF v5.5) 기준으로 이 블록은 카메라 레지스터(`CAM_CTRL 0x04`, `CAM_CTRL1 0x08`,
`CAM_RGB_YUV 0x0c`)로 시작하므로 LCD 쪽이 한 칸씩 내려갑니다:

| 오프셋 | 레지스터 | 모델이 갖고 있던 곳 |
|---|---|---|
| `0x10` | `LCD_RGB_YUV` | `0x14` |
| `0x14` | **`LCD_USER`** (START=bit27, DOUT=bit24, CMD=bit26) | `0x18`, START=bit24 |
| `0x18` | `LCD_MISC` | `0x1c` |
| `0x1c` | `LCD_CTRL` | `0x08` |
| `0x28` | `LCD_CMD_VAL` | `0x04` |
| `0x64/0x68/0x6c/0x70` | `LC_DMA_INT_ENA/RAW/ST/CLR` | `0x64/0x6c/0x70/0x68` |

실기 드라이버는 `0x14`에 `LCD_START`를 쓰고 `0x6c`(`INT_ST`)의 `TRANS_DONE`(bit1)을 폴링합니다.
모델이 `0x14`를 RGB_YUV로, `0x6c`을 RAW로 알고 있어서 **전송은 시작되지 않고 인터럽트도 오지 않는
루프**에 갇혔습니다. 지금은 `LCD_CMD_VAL`(0x28)의 값을 `LCD_CMD` 비트에 따라 명령 위상으로 보내고,
`LCD_DOUT` 비트에서 GDMA 체인을 패널로 흘려보낸 뒤 `TRANS_DONE`을 세웁니다. 8비트 버스에서는
`LCD_CMD_2_CYCLE_EN`(bit31)이 명령 위상 길이만 늘릴 뿐 두 번째 바이트를 보내지 않습니다 — 그 상위
바이트를 함께 보내면 CASET/RASET 인자가 한 바이트씩 밀려 창이 1픽셀 폭/높이 스트립이 됩니다.

#### 5) GDMA `IN_LINK`는 주소의 하위 20비트만 담습니다 (고친 곳: `src/peripherals/lcd-cam.js`)

`gdma_reg.h`: "This register stores the 20 least significant bits of the first inlink descriptor's
address." 실기 드라이버가 쓴 값은 `0x002EB638`이었고, 실제 디스크립터는 `0x3FCEB638`에 있었습니다.
모델은 쓴 값을 그대로 주소로 써서 늘 0바이트를 읽었습니다(`dw0=0 buf=0 next=0`). 지금은
`(v & 0xFFFFF) | 0x3FC00000`으로 복원하고, 채널별(0..4) `IN_LINK`를 따로 기억합니다.

#### 6) libgcc 64비트 시프트 스텁이 조용히 0을 돌려주고 있었습니다 (고친 곳: `src/soc/esp32s3.js`)

`__lshrdi3`/`__ashldi3` 스텁이 `BigInt >> Number`로 예외를 던졌는데, ROM 스텁 래퍼가 예외를
삼켜(`catch { ret = 0 }`) 모든 64비트 시프트가 0이 됐습니다. 그 결과 LEDC의
`GPIO_IS_VALID_OUTPUT_GPIO(38)`(`mask & (1ULL << gpio_num)`)가 거짓이 되어
`ledc_channel_config: gpio_num argument is invalid` → `display_init: backlight` 실패로 끝났습니다.
시프트 횟수를 `BigInt`로 바꾸고, **스텁 예외를 세도록**(`stubErrors`) 고쳤습니다.

#### 7) 부수적으로 추가한 것

- **단정밀도 FPU 서브셋**(`src/cpu/xtensa.js`): `WFR/RFR`, `ADD/SUB/MUL/MADD/MSUB.S`, `MOV/ABS/NEG.S`,
  `FLOAT/UFLOAT/TRUNC/ROUND/FLOOR/CEIL/UTRUNC.S`, `LSI/SSI`, `OEQ/OLT/OLE/UN.S`,
  `MOVEQZ/MOVNEZ/MOVLTZ/MOVGEZ/MOVF/MOVT.S`, `RUR/WUR`(FCR/FSR). LGFX가 패널 클럭을 계산할 때
  실제로 `ufloat.s`/`trunc.s`를 실행합니다.
- **`SSA8B`**(op1=0, op2=4, r=3) — 8비트 색 패킹에서 `SSA8L`과 짝으로 쓰입니다.
- **RNG 모델**(`0x60035000`, `RNG_DATA_REG 0x7C`) — `esp_random()`이 폴링하는 엔트로피 소스.
  결정적인 LCG라 실행은 재현 가능합니다.

#### 8) 17단계 실기 `.bin` 결과 (정직한 범위)

앱 + 실제 파티션 테이블 + 부트로더 슬롯, **코어당 30,000,000 명령** 예산, 앱 직부팅:

- **CPU0 23,149,492 + CPU1 23,134,967 명령**(총 46.3M), 실행 20.3 s, UART **4,264 B**.
- 통과: PSRAM 8MB · PSRAM 메모리 테스트 · 듀얼코어 · `main_task` → `app_main()` → `NVS init failed`
  (알려진 미구현) → `LittleFS mounted`(`total=5853184 used=8192`) → `lua selftest ok` →
  `encoder: EC11 init (A=2, B=1)` → **`display: LovyanGFX init ok (320x170, panel 0x000000 unknown,
  pclk 20 MHz)`** → **`display: sprite 320x170 (106 KB, PSRAM)`**.
- **패널에 실제 픽셀이 들어갑니다**: `LCD_CAM` 전송 5,034회, GDMA 디스크립터 2,472개,
  **`pixels written 167,991`**(320×170의 약 3.1배), 창은 `x 1..319, y 0..169`.
- **아직 남은 것(정직하게)**: 프레임버퍼에는 이제 실제 내용이 들어 있습니다(비0 픽셀 **28,900**개,
  `downloads/ats-mini-emulator-phase17.png`). 다만 그 내용은 앱의 스플래시(`GNBD <버전>` 두 줄)가
  아니라 **세로 줄무늬 패턴**이고, 첫 창이 `x 0..0`(1픽셀 폭)으로 잡히는 등 **창/스트라이드 계산이
  아직 앱의 의도와 다릅니다**. "부팅 화면이 나왔다"고 부를 수 있는 단계는 아니며, 그림은 증거로만
  붙입니다.
- **Wi-Fi 초기화에서 정지**: `wifi:Init dynamic rx buffer num: 32` 다음에 `callx8`이 0으로 가
  `ILLEGAL @0x0`. Wi-Fi 드라이버는 이 저장소가 모델링하지 않는 부분(가상 제어 블록만 있음)이라,
  앱이 실제 드라이버 경로로 들어가면 멈춥니다. 디스플레이 초기화는 그 **이전**에 끝납니다.

검증: `tests/stage17.mjs` (34검사) — CALL0/CALLX0의 CALLINC 보존, SUBX 피연산자, LSI/SSI 5비트
변위, FPU 서브셋, LCD_CAM 레지스터 맵·TRANS_DONE·START 자기소거, GDMA INLink 20비트 복원,
64비트 시프트 스텁, RNG. `npm test` **0 FAIL**.

#### 9) 18단계 실기 `.bin` 결과 (정직한 범위)

앱 + 실제 파티션 테이블, **코어당 30,000,000 명령** 예산, 앱 직부팅:

- **CPU0 25,439,761 + CPU1 25,425,258 명령**(총 50.9M, 22.8 s), UART **4,634 B**, ROM 호출 857,645회.
- 18단계가 고친 것 두 가지가 실기 트레이스로 확인됩니다.

| # | 증상(실측) | 원인 | 고친 곳 |
|---|---|---|---|
| 1 | `wifi:Init dynamic rx buffer num: 32` 다음 `callx8 0` → `ILLEGAL @0x0` | `ets_rom_layout_t`가 ROM 예약 범위를 **비어 있다고**(`0x3FCF0000` 두 번) 알려, IDF 힙이 DIRAM 상단의 **ROM 자신의 .data/.bss**(`0x3FCEEE34..0x3FCF0000`, Wi-Fi 인터페이스 테이블 `0x3FCEF820..0x3FCEF958` 포함)를 사용 가능 메모리로 등록. 그 블록이 할당되면서 libcoexist가 `0x3FCEF824`에 둔 COEX 어댑터 포인터가 덮였고, `*(ptr+32)`이 0이 되어 호출 | `soc/esp32s3.js` `_initRomData` |
| 2 | 스프라이트 그리기 루프에서 `RETW`가 `a0=1`(CALLINC=0)로 `ILLEGAL @0x420496fe` | `MOVSP`를 레지스터 이동만 구현. ISA는 스택 포인터가 **내려갈 때 그 아래 16바이트 스필 영역을 함께 옮기는데**, 그걸 빼먹어 인터럽트가 스필한 호출자의 `a0..a3`가 빈 자리에 남았고 언더플로 벡터가 이웃 로컬 변수(1, 1, 0xC, 1)를 복원 | `cpu/xtensa.js` `MOVSP` |

- 통과: PSRAM 8MB · 메모리 테스트 · 듀얼코어 · `main_task` → `app_main()` · NVS · `LittleFS mounted` ·
  `lua selftest ok` · `encoder: EC11 init` · `LovyanGFX init ok (320x170)` · `sprite 320x170 (106 KB, PSRAM)` →
  **`wifi_init: rx ba win` · `wifi_init: tcp mss: 1440` · `wifi_init: WiFi IRAM OP enabled` ·
  `wifi_init: WiFi RX IRAM OP enabled`**.
- 정지: 그 다음 Wi-Fi 블롭 내부에서 `abort() was called at PC 0x420bcf3e on core 0` → 패닉 스텁
  `0x403829DC`(… `ill`). `callx8 0`은 사라졌지만 **`esp_wifi_init()` 전체 반환은 아직**입니다.
- 힙 영역 로그가 실제 칩과 같아졌습니다: `heap_init: At 3FCC2EE8 len 26828` ·
  **`At 3FCE9710 len 5724`**(ROM 부트 스택 재활용) · `At 3FCF0000 len 8000` · `At 600FE060 len 1F88`.
  ROM 데이터 `0x3FCEEE34..0x3FCF0000`는 힙에서 빠집니다.
- **프레임은 여전히 세로 줄무늬**입니다(패널 167,991픽셀, 비0 픽셀 28,900). 원인 조사 결과:
  ① 앱이 `display_fill_screen(UI_BG)`로 칠하는 값 `0x0862`가 **스프라이트 메모리에 `08 62`(빅엔디언)** 로
  저장되고, ② 드라이버는 행마다 픽셀을 320개 보내는데 창은 `x 1..319`(319칸)이라 **행마다 1픽셀씩
  밀리고 바이트 짝이 홀수만큼 어긋납니다**(`bytes per row` 638/637 교대). ③ `LCD_MISC.CD`(bit30)를
  DC 레벨로 쓰는 시도는 CASET 인자까지 데이터로 만들어 오히려 창 설정을 깨뜨려 되돌렸습니다.
  `downloads/ats-mini-emulator-phase18.png`는 이 상태의 패널 캡처입니다.
- 검증: `tests/stage18.mjs` (14검사) — ROM 레이아웃 표 값·힙 트리밍 재현(옛 값이면 `0x3FCEF824`가
  힙에 들어가고, 새 값이면 안 들어감), `MOVSP`의 스필 영역 이동/상향 이동 무복사, 그리고 이미지가
  있을 때만 도는 실기 회귀(`Wi-Fi RX IRAM OP` 도달 · `a0=1` 트랩 없음). `npm test` **0 FAIL**.

### 19단계: 실기 펌웨어가 정상 스플래시를 그리고, `esp_wifi_init()`이 돌아옵니다

17·18단계가 남긴 두 가지 — **세로 줄무늬 화면**과 **Wi-Fi 초기화의 `abort()`** — 를 실기 `.bin`의
실행 트레이스와 스펙 문서만으로 끝까지 좁혔습니다. 이번 단계에서 고친 것은 전부 "실기 `.bin`이 실제로
보낸 바이트/실제로 읽은 값"이 증거입니다.

#### 1) 8080 병렬 버스의 바이트 규약 세 가지 (고친 곳: `src/peripherals/lcd-cam.js`)

LovyanGFX의 `Bus_Parallel8`은 8비트 버스에서도 **모든 바이트를 `LCD_CMD_VAL` + `LCD_CMD` 비트로**
보내고, 명령/데이터 구분은 `LCD_MISC`의 D/C 레벨로 합니다. 모델이 이 셋을 다르게 알고 있어서
`CASET`/`RASET` 인자가 명령으로 해석되고(창이 `x 1..319`) 행마다 1픽셀씩 밀렸습니다.

| # | 실기 드라이버가 하는 일 (`Bus_Parallel8.cpp`) | 모델이 갖고 있던 것 | 결과 |
|---|---|---|---|
| 1 | `writeCommand()`: `lcd_misc = CD_IDLE_EDGE \| CD_CMD_SET` → D/C = 0, `lcd_cmd_val = b`, `LCD_USER = CMD\|UPDATE\|START` | `LCD_CMD` 비트가 있으면 무조건 명령, D/C는 항상 0 | `writeData()`의 **모든 인자 바이트가 명령**이 되어 `0xB2` 뒤의 `0x0B 0x0B 0x00 0x33 0x33`이 다섯 개의 명령으로 실행 — 패널이 리셋 창에 머물렀습니다 |
| 2 | `writeData()`: `lcd_cmd_val = (data & 0xFF) \| (data << 8)`, `LCD_USER = CMD\|CMD_2_CYCLE_EN\|…` → 하드웨어가 **2바이트**를 내보내며 둘째 바이트는 `CMD_VAL[23:16]` | `CMD_2_CYCLE_EN`은 위상 길이만 늘고 바이트는 1개 | `CASET` 인자 4바이트 중 2바이트만 도착 (`0x2A`에 인자 `00 00`, 다음 `0x2B`로) → 창이 깨짐 |
| 3 | `writeBytes()`(픽셀 버스트): 앞 **4바이트를 두 번의 2-cycle 명령 위상**으로 보낸 뒤 `&data[4]`부터 GDMA | 첫 1바이트만 보내고 DMA | 버스트마다 3바이트가 사라져 **행마다 1픽셀씩 왼쪽으로 밀림** (프레임당 1,728바이트 손실) |

셋을 고치자 패널이 받은 스트림이 드라이버의 의도와 정확히 일치합니다:
`C2a D00 D00 D01 D3f C2b D00 D23 D00 Dcc C36 DA0` (명령/데이터 D/C 포함), 프레임당 **108,800바이트 =
320×170×2** 정확히.

#### 2) 이 모듈의 창(window)과 오프셋 (고친 곳: `src/peripherals/st7789.js`)

`components/display/display.cpp`는 패널을 **폭 170 · 오프셋 35**으로 설정하고 `setRotation(3)` —
`MADCTL = MV|MY = 0xA0` — 으로 씁니다. `main/board.h`의 `GAP_X 0 / GAP_Y 35`와 같은 값입니다.
그래서 실기 창은 `CASET 0..319` · `RASET 35..204`이고, 그 **35은 이 모듈이 가려 놓은 열**입니다.

모델은 이제 주소 공간을 `CASET`(긴 축 320) × `RASET`(짧은 축, 35부터)로 다루고, 회전 3의 `MY`는
이 모듈의 장착 방향이라 다시 뒤집지 않습니다(뒤집으면 스플래시가 상하 반전됩니다). 결과:

- **패널에 정상 스플래시**: `UI_BG=0x0862` 배경 54,400픽셀 전체 + `GNBD testb` / 빌드번호 두 줄.
  캡처는 `downloads/ats-mini-emulator-phase19.png` 입니다.
- 320×170 픽셀을 한 줄씩 밀림 없이 배치(회귀 테스트: 320×170 전 픽셀 좌표 검사).

#### 3) `esp_wifi_init()`의 `abort()` — 범인은 **SHA 가속기** (새 파일: `src/peripherals/sha.js`)

호출 체인 `0x4207690a → 0x4208d82c → 0x420bcf14`를 따라가면, 마지막 함수가
`SHA_H`(0x6003B040)에서 20바이트를 복사해 **다섯 워드가 모두 0이면 `abort()`** 를 부릅니다.
바로 앞에서 드라이버는 `SHA_MODE=0`(SHA-1) · `SHA_TEXT`에 64바이트(`0x36363636`×16, HMAC 안쪽 패드) ·
`SHA_START=1`을 쓰고 `SHA_BUSY`를 폴링합니다 — 즉 **하드웨어 SHA로 한 블록을 해시하고 결과가
나왔는지 확인**하는 코드입니다. 모델에 SHA 블록이 없어 모든 읽기가 0이었으니 abort가 났습니다.

이제 `0x6003B000`에 SHA 가속기를 모델링합니다(`hal/sha_ll.h` 규약):

- `SHA_START` = IV에서 시작하는 새 블록, `SHA_CONTINUE` = `SHA_H` 상태에서 이어서, `SHA_BUSY`는 항상 0
  (블록이 쓰기 안에서 끝납니다).
- `SHA_TEXT` 워드는 리틀엔디언 그대로, 압축은 SHA-1/SHA-224/SHA-256을 실제로 계산합니다
  (`tests/stage19.mjs`에서 OpenSSL 결과와 대조). SHA-384/512는 블록 수만 세고 상태는 계산하지 않습니다.

#### 4) 그 다음 관문: PHY ROM 함수 표 · 아날로그 I²C · 온도 센서

abort를 넘기자 곧바로 다른 "하드웨어가 없어서" 막히는 지점이 나왔고, 셋을 모델링/수정했습니다.

| 증상(실측) | 원인 | 고친 곳 |
|---|---|---|
| `l32i a5, a5, 516; callx8 a5` → `ILLEGAL @0x0` | `phy_get_romfuncs()`(ROM 0x40005C58) 스텁이 없어 0을 돌려줌 → 앱이 PHY 함수 표를 0번지에 채우고 그 안의 포인터를 호출 | ROM 데이터(0x3FF30000)에 함수 표를 만들고 모든 슬롯을 ROM 창의 슬롯별 스텁(0x40050000+4·i)으로 채움 — 앱이 덮어쓰기 전에 호출해도 0으로 점프하지 않습니다 |
| `pll_cal exceeds 2ms!!!` 무한 반복 (0x420E6C14) | `I2C_ANA_MST` 상태 레지스터(0x6000E050)의 비트 [26:24]를 PHY가 **7(idle)** 로 기다리는데 모델은 1을 돌려줌 | `src/soc/esp32s3.js` `_installMmio` — 이 레지스터는 항상 idle(7) |
| `l32i a9, [0x60008850]; bbci a9, 8` 무한 루프 | `SENS_SAR_TSENS_CTRL`(0x60008850)의 `tsens_ready`(bit 8)가 서지 않음 — PHY가 다이 온도를 읽습니다 | 파워업 비트를 쓰면 즉시 ready + 8비트 코드(0x68)를 돌려줌 |
| 부팅이 스플래시에서 `RECOVERY` 메뉴로 빠짐 | 에뮬레이터의 엔코더 스위치 입력이 **0(눌림)** 이라 앱이 복구 메뉴를 엽니다 | 부팅 전에 A·B·SW를 1로 올립니다 — 테스트는 직접, 페이지는 핀맵을 넘길 때 `EncoderKeys.idle()` 로 |

#### 5) 19단계 실기 `.bin` 결과 (정직한 범위)

앱 + 실제 파티션 테이블, **코어당 26,500,000 명령** 예산, 앱 직부팅, 엔코더 정지 상태:

- **CPU0 26,497,815 + CPU1 26,483,092 명령**(총 53.0M, 22.6 s), UART **5,023 B**.
- 통과: PSRAM · LittleFS · `lua selftest` · `encoder: EC11 init` · `LovyanGFX init ok (320x170)` ·
  `sprite 320x170` · **패널에 320×170 전체 프레임**(비0 54,400px, 배경 `0x0862`) ·
  **`esp_wifi_init()` 전체 반환** (`wifi_init: WiFi RX IRAM OP enabled`) ·
  **`phy_init: phy_version 712, …`** · `failed to load RF calibration data (0x1102)` → 전체 캘리브레이션.
- 정지: PHY 전체 캘리브레이션 안에서 **FE 블록 레지스터(0x60006174)의 비트 16**을 기다리는
  루프(`0x420E8027`)에 머뭅니다. 이 비트는 RF 프런트엔드 하드웨어가 세우는 값이라, 지금 모델에는
  그 블록이 없습니다 — 다음 단계의 관문입니다(라디오 메인 화면은 아직 이 뒤에 있습니다).
- SHA: 모드 0 블록 **16,388개**(HMAC/PBKDF2 계열), 마지막 다이제스트 `52fde8a0 9fc26efa …`.
- PHY ROM 표 슬롯 호출: `#101×522 #106×481 #73×388 #102×311 #38×189 …` (스텁은 0을 반환).

#### 6) 웹 UI·조작 (고친 곳: `index.html`, `styles.css`, `src/main.js`)

| 항목 | 이전 | 지금 |
|---|---|---|
| `OK` 버튼 | 누를 때마다 `toggleMute()`까지 호출 → 음소거가 같이 토글 | 엔코더 스위치 90 ms만. 음소거는 별도 **소리** 버튼 |
| 키보드 | `#controls`가 포커스를 가질 때만 ←/→/Enter/L | **window 전역**. 단 `input`/`select`/`textarea`에 커서가 있으면 그대로 입력 |
| 앱 `.bin` 드롭 | 오프셋 기본 `0x0`이면 0번지(부트로더 자리)에 기록될 수 있음 | 빈 값·`0x0`이면 **자동으로 `0x10000`** (앱 슬롯), 안내 문구 표시 |
| 플래시 맵 | flex 아이템에 `margin-left`+`width`를 함께 줘서 세그먼트가 겹침 | 앞쪽은 **gap 스페이서**, 세그먼트는 `width`만 — 16 MB 비율 그대로 |
| 레이아웃 | `.device`가 `position: sticky`라 짧은 창에서 아래가 잘림 | sticky 제거. 메인은 **LCD + 큰 ◀ OK ▶ LONG + .bin 드롭 + 상태 한 줄 + 소리/RESET/샘플** |
| 나머지 패널 | 전부 펼쳐져 처음 열면 산만 | 멀티 슬롯 플래셔·CPU/레지스터·UART·가상 무선·핀맵·로그는 `<details>` 접이식 |
| 실행 루프 | `soc.cpu.step()`만 — CPU1이 첫 프레임 뒤로 멈춤 | `soc.run()`으로 두 코어 인터리브 |
| 상단 표기 | `stage 1` | `stage 20` |

검증: `tests/stage19.mjs` (35검사) — 버스 바이트 스트림·2-cycle·DMA 헤더·창/오프셋/무밀림,
SHA-1/256/연속 블록 vs OpenSSL, PHY ROM 표·아날로그 I²C idle·온도 센서, 그리고 이미지가 있을 때만
도는 실기 회귀(전체 프레임·`esp_wifi_init` 반환·`phy_init` 시작). `npm test` **0 FAIL**.

### 20단계: PHY 전체 캘리브레이션 돌파 — 그리고 첫 부팅 설정 마법사

19단계가 남긴 마지막 정지점은 PHY 캘리브레이션 안의 `0x420E8027`이었습니다.
이번 단계는 그 루프가 기다리던 **하드웨어 상태 비트**와, 그 뒤에 바로 나오는
**전원 핸드셰이크**를 모델링해 `phy_init`을 끝까지 통과시켰습니다. 부팅이 멈춘
자리는 이제 "라디오 초기화"가 아니라 **첫 부팅 설정 마법사의 Wi-Fi AP 시작**입니다.

#### 1) RF 프런트엔드 — `FE+0x174` bit 16 (새 파일: `src/peripherals/fe.js`)

실기 `.bin`의 캘리브레이션 순서를 그대로 트레이스하면:

```
0x420E7F8F  read  FE+0x140                    (제어 비트 읽어 다시 씀)
0x420E7FA9  write FE+0x140 <- 0x04000000      (캘리브레이션 인에이블, bit26)
0x420E7FB4  read  FE+0x144                    (게인/감쇠 워드)
0x420E7FC4  write FE+0x144 <- 0x00100000      (bit20 = 스텝 적용)
0x420E7FD7  write FE+0x144 <- 0x00100FFC      (감쇠 코드 0xFFC → 0xFFD → 0xFFF)
0x420E8029  read  FE+0x174, bnone mask 0x10000  ← bit16이 설 때까지 루프
```

`FE+0x174` bit16은 RF 하드웨어가 "요청한 캘리브레이션 스텝을 마쳤다"고 세우는
비트입니다. 이 모델에는 RF가 없으므로 **스텝을 시작한 쓰기 안에서 바로 완료**로
처리합니다(SHA 가속기·SAR ADC가 이미 쓰는 방식과 같습니다). 나머지 레지스터는
쓰기 값을 그대로 읽어 주며, `FE+0xC8/+0xCC` 게인 표와 `FE+0xE0..0xF4` 시드가
이 read-back에 의존합니다. 그 결과 `pll_cal exceeds 2ms!!!`(재시도 로그) 뒤에
`phy_init: Saving new calibration data`가 나오고 **PHY 캘리브레이션이 완료**됩니다.

#### 2) Wi-Fi MAC/모뎀 전원 핸드셰이크 — `0x60033D14` (새 파일: `src/peripherals/wifi-mac.js`)

캘리브레이션이 끝나자 곧바로 다음 벽이 나왔습니다.

```
0x420BB002  movi a8, 2
0x420BB009  lr   a3, [0x60033D14]
0x420BB00F  sr   a3, [0x60033D14]     ; bit1 = 요청
0x420BB016  bbci a3, 0, 0x420BB011    ; bit0(승인)이 설 때까지
```

`0x60033D14`는 한 워드에 **드라이버가 쓰는 요청(bit1)**과 **하드웨어가 세우는
승인(bit0)**이 같이 있는 레지스터입니다. SoC의 catch-all 레지스터 뱅크는 bit1을
그대로 되돌려 주지만 bit0은 영원히 0이라 AP 브링업이 여기서 멈췄습니다. 지금은
요청이 있으면 같은 읽기에서 승인을 함께 돌려줍니다. 그 결과
`wifi:mode : sta … + softAP`, `wifi:enable tsf`, `esp_netif_lwip: DHCP server started`까지
실제 블롭이 진행합니다.

#### 3) ROM `crc32_le` / `crc32_be` (새 파일: `src/soc/crc32.js`)

`crc32_le`(ROM `0x40001C98`)·`crc32_be`(`0x40001CA4`)가 스텁 없이 0을 돌려주고
있었습니다. 그래서 펌웨어가 **계산하는** 모든 체크섬이 0이 되고, NVS는 페이지
헤더·엔트리를 **0과 비교해 통과**시켰습니다(우연히 동작). 실기 NVS 포맷으로 만든
이미지가 거부된 진짜 이유입니다. 이제 두 함수를 실제로 계산합니다 — 실기 펌웨어가
직접 쓴 NVS 페이지의 헤더 CRC(`0x1A7BE7A4`)·엔트리 CRC(`0xF0545CB6`)와 값이
일치하는 것을 확인했습니다.

#### 4) NVS 파티션 이미지 (`tools/nvs-image.mjs`, `--provision`)

파티션 테이블만 굽고 부팅하면 NVS가 비어 있어 펌웨어는 **공장 초기 상태**로
동작합니다. `storage_load_setup_done()`이 키를 못 찾고, NVS도 없으니 첫 부팅
설정 마법사(`setup_mode()`)가 돕니다. 그 마법사의 **첫 동작이 `wifi_start_apsta()`**
라서, 1·2절로 뚫은 AP 브링업이 이번엔 "설정 화면이 그려지기 전"에 멈춥니다.

`tools/nvs-image.mjs`는 ESP-IDF v5.5 `nvs_page.hpp`/`nvs_types.hpp`의 페이지
포맷(ACTIVE 헤더+crc32, 2비트 엔트리 상태표, 32바이트 엔트리, 네임스페이스
레코드) 그대로 이미지를 만듭니다(`--provision`으로 `nvs` 파티션에 기록). 실기
펌웨어가 이 페이지를 **받아들이는 것**까지 확인했습니다 — 우리 네임스페이스
레코드(`miniradio`, 인덱스 1)를 그대로 유지하고, Wi-Fi 스택이 여는
`misc`/`nvs.net80211`을 인덱스 2·3으로 **뒤에 덧붙입니다**(`tests/stage20.mjs`).

앱의 `storage_load_settings()`는 이때 부팅 48 ms에 여전히 설정을 읽지 못합니다
(그 원인은 21단계에서 확정: ① 설정은 `nvs`가 아니라 **`settings` 파티션**에
있고 ② NVS **엔트리 키의 0x00 패딩**이 아이템 해시에 들어가 우리 페이지의 키가
`nvs_get_*()`에서 전부 miss였습니다). 그래서 `setup`=1 키가 읽히지 않고 마법사가
그대로 떴습니다. **21단계가 이 두 가지를 고칩니다.**

#### 5) `software_reset` 스텁

`setjmp`와 함께 ROM `software_reset`(`0x400006D8`)·`software_reset_cpu`(`0x400006E4`)도
스텁이 없어 0을 돌려주며 계속 실행됐습니다. `esp_restart()`가 부르는 이 지점에서
이제 **리셋 요청을 기록하고 두 코어를 멈춥니다**(`soc.resetRequested`). 설정
마법사를 끝까지 눌렀을 때 플래시를 유지한 채 다시 부팅하는 경로(호스트가
`loadFlashSlots`로 새 SoC를 띄우는 방식)의 전제입니다.

#### 6) 20단계 실기 `.bin` 결과 (정직한 범위)

앱 + 실제 파티션 테이블, **코어당 30,000,000 명령** 예산, 앱 직부팅, 엔코더 정지:

- **CPU0 29,997,686 + CPU1 29,982,976 명령**(총 60.0M, 28.7 s), UART 5,178 B + 로그 flood.
- 통과: PSRAM · LittleFS · `lua selftest ok` · `encoder EC11 init` · `LovyanGFX init ok` ·
  `sprite 320x170` · 패널 320×170 스플래시(`UI_BG 0x0862`) · `esp_wifi_init()` 반환 ·
  **`phy_init: phy_version 712`** · **`pll_cal` 재시도 후 `Saving new calibration data`** ·
  **`wifi:mode : sta (…) + softAP (…)` · `wifi:enable tsf`** ·
  `esp_netif_lwip: DHCP server started`.
- 정지: 그 다음 실기 Wi-Fi 블롭이 비컨 버퍼를 할당하지 못하고
  (`wifi:alloc eb len=752 type=4 fail`) MAC TX/DMA 경로를 기다리는 상태로 남습니다
  (패널은 스플래시를 지운 배경, `BOARD_RADIO_EN_GPIO`(15)는 아직 0, GPIO 폴링 없음 →
  `setup_mode()`의 AP 시작 안).
- 즉 **라디오 메인 화면과 엔코더 조작은 아직 이 뒤에 있습니다.** 이번 단계는 그
  앞의 두 하드웨어 벽(PHY 캘리브레이션·MAC 전원)을 실제로 없앴습니다.

검증: `tests/stage20.mjs` (46검사) — FE 캘리브레이션 비트/게인 read-back, MAC 전원
요청·승인, `crc32_le`/`crc32_be`(표준 벡터 + ROM 스텁 경유), `software_reset`의
코어 정지, NVS 이미지의 헤더·상태표·엔트리 CRC, 그리고 이미지가 있을 때만 도는
실기 회귀(`phy_init` 완료·캘리브레이션 저장·AP 브링업·NVS 페이지 채택). `npm test` **0 FAIL**.

### 21단계: 라디오 메인 화면 — NVS 해시, i2c_master, PCNT 엔코더

20단계는 "설정을 못 읽어서 첫 부팅 마법사로 빠진다"에서 멈췄습니다. 이번 단계는
그 원인을 **두 개의 구체적인 사실**로 확정하고, 그 뒤에 있던 두 관문(SI4732 I²C,
엔코더)을 모델링해 **실기 펌웨어가 라디오 메인 화면을 그리는 것**까지 갔습니다.

#### 1) 설정은 `nvs` 파티션이 아니라 `settings` 파티션에 있습니다

```c
// components/storage/storage.c
nvs_flash_init();                                    // "nvs" — Wi-Fi 스택의 것
esp_partition_find_first(DATA, NVS, "settings");     // ← 이걸 찾으면
nvs_flash_init_partition("settings");                s_part = "settings";
nvs_open_from_partition("settings", "miniradio", READONLY, &h);
```

20단계의 `--provision`은 `nvs` 파티션에 `setup`을 썼습니다. 그래서 앱은 빈
`settings` 파티션을 포맷하고 `nvs_open_from_partition(...)`에서
`ESP_ERR_NVS_NOT_FOUND`를 받았습니다. 이제 `tools/nvs-image.mjs`가 **파티션
라벨과 무관하게** 네임스페이스 여러 개와 BLOB(스팬 엔트리)을 쓸 수 있고,
`loadFlashSlots({ provision: true })`가 `settings` 파티션에
"마법사를 한 번 마친 기기"의 내용을 넣습니다 — 네임스페이스 `miniradio`,
`setup`=1(U8), `settings`=92바이트 blob.

#### 2) NVS 엔트리 키는 **0x00 패딩**입니다 — 그리고 그게 해시에 들어갑니다

이게 진짜 함정이었습니다. 20단계의 페이지는 네임스페이스 레코드가 **정상으로
읽혔습니다**(`storage: NVS initialized`). 그런데 키가 있는 모든 읽기는
실패했습니다. 이유는 `nvs_open()`은 성공했기 때문입니다:

- `Storage::init()`은 네임스페이스 목록을 **키 없이 브루트포스**로 만듭니다
  (`p.findItem(NS_INDEX, U8, nullptr, …)` → 해시 리스트를 쓰지 않음).
- 반면 `nvs_get_u8/blob()`은 `Page::findItem()`의 **해시 리스트**를 먼저 봅니다.
  해시는 `Item::calculateCrc32WithoutValue() & 0xFFFFFF` =
  `crc32_le(nsIndex) → crc32_le(key[16]) → crc32_le(chunkIndex)`.
- `Item::Item()`은 키 16바이트를 0xFF로 채운 뒤 `strncpy`하므로 **나머지는 0x00**
  입니다. 20단계 이미지는 0xFF로 채웠습니다 → 해시가 다름 → `mHashList.find()`가
  `SIZE_MAX`를 돌려주고 `findItem()`이 곧바로 `ESP_ERR_NVS_NOT_FOUND`.
  네임스페이스 레코드는 브루트포스라 이 검사를 피해 갔습니다.

`tests/stage21.mjs`가 두 해시를 나란히 계산해 고정합니다(0xFF 패딩은 다른 값).
`storage: 설정 값 로드: freq=97500000 Hz band=0 mode=0 vol=40`이 그 증거입니다.

BLOB은 `Page::writeItem()`의 **스팬 엔트리** 형식(1 헤더 + 32바이트 페이로드
엔트리들, 헤더의 `varLength{dataSize, 0xFFFF, dataCrc32}`)으로 씁니다. ESP-IDF
v5.5의 `Storage::readItem()`은 "이전 버전 인덱스 없는 blob" 경로로 이것을 그대로
읽습니다(1.2.33이 쓰는 `BLOB_IDX`+청크 형식은 아직 재현하지 않았습니다 — 5절).

#### 3) SI4732는 IDF 5.5 `i2c_master` 드라이버로 답합니다 (`_i2cExecute`)

새 드라이버는 20단계의 legacy `i2c` 드라이버와 다르게 동작합니다:

| 항목 | legacy `i2c` | `i2c_master` (1.2.33) | 모델 |
|---|---|---|---|
| 주소 | `SLAVE_ADDR(0x10)` 레지스터 | **주소 바이트를 TX FIFO에 넣고** `RESTART` 다음 `WRITE`의 `byte_num`에 포함 | SLAVE_ADDR이 쓰였으면 legacy, 아니면 주소 위상 |
| 전송 | 명령 리스트 한 번에 | **명령 하나 + `TRANS_START`**, 완료는 인터럽트 | `TRANS_START` 쓰기 안에서 그 전송을 실행 |
| 완료 | `INT_RAW` 폴링 | `INT_STATUS`(RAW&ENA) → 매트릭스 소스 42 | `TRANS_COMPLETE(bit7)` / `NACK(bit10)`, `INT_CLR` |
| 데이터 | `DATA(0x1C)` | `SR(0x08)`의 `rxfifo_cnt[13:8]` 확인 후 `DATA` | RX/TX FIFO 배열 + SR 카운트 |

이걸로 `i2c_master_probe()`가 "probe device timeout" 없이 ACK를 받고,
`si4732_init()`이 `POWER_UP`/`GET_REV`/`SET_PROPERTY`를 주고받습니다. 그 결과:

```
I (2036) si4732: init ok (addr=0x11, 100000 Hz)
I (2036) audio: init ok (volume=40)
I (2750) main: start band=VHF mode=FM freq=97500000 Hz vol=40 patch=8840
```

`start band=…` 바로 다음 줄들이 `page_radio(); display_flush();`입니다. 패널은
**246,500픽셀**을 받고 프레임은 FM 화면(97.50 MHz, RSSI/SNR, RDS, SIG)입니다.

#### 4) PCNT 엔코더 (`src/peripherals/pcnt.js`)

`components/encoder/encoder.c`는 IDF rotary encoder 예제 그대로 **PCNT**를 씁니다
(`pcnt_unit_get_count()` = `CNT` 레지스터). 모델은 실리콘의 규칙을 따릅니다:

- 채널마다 **edge 입력**(`PCNT_SIG_CHn`)과 **level 입력**(`PCNT_CTRL_CHn`)이 있고,
  edge에서 `ch0_pos/neg_mode`(keep/increase/decrease)만큼 세고 level이 낮으면
  `ch0_lctrl_mode`(inverse)로 부호를 뒤집습니다. A를 채널 0의 edge·B를 level,
  B를 채널 1의 edge·A를 level로 배선하면 **디텐트당 ±4**(4X)가 됩니다.
- `CONF0`(0x00/0x0C/0x18/0x24) · `CONF2`(상/하한) · `CNT`(0x30..) · `CTRL`(0x60,
  2u=리셋·2u+1=일시정지) 레지스터를 그대로 둡니다.
- GPIO는 `esp_rom_gpio_connect_in_signal()`(`gpio_matrix_in`, ROM `0x40001A94`)이
  기록하는 **GPIO 매트릭스 입력 라우팅**으로 연결됩니다. 실기 부팅 뒤 실제 값:
  `33->2 34->1 35->1 36->2` (= CH0 edge A2, CH1 edge B1, CTRL0/1은 서로의 선),
  `CONF0 = 0x46490450`, 상/하한 `0x7FFF/0x8000`.
- 디텐트 하나를 돌리면 `CNT`가 **+4**, 반대로 돌리면 0으로 돌아옵니다. 드라이버가
  `÷4`로 정규화하므로 `encoder_get_delta()`가 ±1이 됩니다(`tests/stage21.mjs`).

#### 5) 21단계 실기 `.bin` 결과 (정직한 범위)

앱 + 파티션 테이블 + **프로비저닝된 `settings` 파티션**, 앱 직부팅, 엔코더 정지:

- **CPU0 14,856,038 + CPU1 14,841,325 명령**(총 29.7M, 13.0 s).
- 통과: PSRAM · LittleFS · `lua selftest ok` · `encoder EC11 init` ·
  `LovyanGFX init ok` · `sprite 320x170` · **`storage: NVS initialized`** ·
  **`설정 값 로드: freq=97500000 Hz band=0 mode=0 vol=40`** (마법사 건너뜀) ·
  `battery init ok` · **`si4732: init ok`** · **`audio: init ok`** ·
  **`start band=VHF mode=FM freq=97500000 Hz`** · **패널 246,500픽셀**(FM 메인 화면).
- 정지: 화면을 그린 뒤 `mod: mods disabled` → `BLE_INIT: …` →
  **`BLE_INIT: Malloc failed`** → `ILLEGAL 0x000000 @0x403829EC`(NimBLE 브링업).
  내부 DRAM 힙이 이 코어에서 그만큼 남지 않는 것으로 보이며, **22단계의 첫 일**입니다.
- 아직: ① 라디오 글자의 `textWidth()`가 0이라 `TC_DATUM` 텍스트가 지정한 x에서
  시작합니다(19단계부터의 관찰, 화면 내용은 맞습니다). ② 1.2.33이 쓰는 NVS
  `BLOB_IDX` 형식. ③ 메인 루프가 돌지 않아(위 BLE 정지) 엔코더 회전이 **화면의
  주파수를 바꾸는 것**은 아직 관측할 수 없습니다 — PCNT 카운트·라우팅·설정은
  실기 펌웨어가 직접 쓴 값으로 검증했습니다.

검증: `tests/stage21.mjs` (54검사) — 키 0x00 패딩과 아이템 해시(0xFF와 비교),
`settings` 파티션 이미지(헤더 CRC·상태표·스팬·페이로드 CRC·92바이트 blob),
PCNT 4X/방향/리셋/일시정지/포화, `i2c_master` 레지스터 프로토콜(주소 위상·ACK·
NACK·`TRANS_COMPLETE`/`INT_CLR`·`GET_REV`·`FM_TUNE_FREQ`), 그리고 이미지가 있을
때만 도는 실기 회귀(설정 로드·SI4732·`start band`·패널·PCNT 카운트). `npm test` **0 FAIL**.
새 도구: `tools/panel-png.mjs`(패널 → PNG, `--slots … --provision --detents N`).

![라디오 메인 화면](docs/screenshot-stage21.png)

### 22단계: BLE는 스스로 물러나고, 메인 루프·엔코더가 실제로 돕니다

21단계가 화면을 그린 직후 `BLE_INIT: Malloc failed` → `ILLEGAL 0x000000 @0x403829EC`로
멈춘 원인은 **힙 부족이 아니었습니다**. 세 가지가 겹쳐 있었습니다.

1. **BT 컨트롤러의 ROM SDK 설정이 없었습니다.** BLE 블롭은 실리콘 ROM에 물어
   (`r_sdk_config_get_opts`, `0x4000504C`) 그 구조체의 **13번 바이트 × 68바이트**로
   액티비티 블록을 잡습니다. ROM 스텁이 0을 돌려주는 바람에 13번 바이트를
   주소 `0x0000000D`에서 읽어 0이 됐고, `malloc_internal_wrapper(0)` →
   `heap_caps_malloc(0, INTERNAL|DMA)` → NULL → **"Malloc failed"**가 됐습니다.
   이제 ROM 데이터에 그 SDK 설정을 둡니다(`romSdkConfigAddr`, 13번 바이트 = 10개
   액티비티 → 680바이트). 힙은 사실 넉넉했습니다 — 그 시점 내부 DRAM 여유는
   **102,976바이트(최대 연속 블록도 102,976)**였습니다.
2. **BLE 컨트롤러 자체는 이 모델에 존재할 수 없습니다.** 버퍼 풀(`r_ble_util_buf_*`),
   BB/COEX 루틴은 모두 ESP32-S3의 **Mask ROM 코드**인데 인터프리터에는 그 코드가
   없습니다. ROM 항목이 "버퍼 풀 없음"을 알리면 `btdm_controller_init()`이 오류를
   돌려주고, `bt.c`가 자기가 잡았던 `osi_funcs` 블록을 해제한 뒤
   `nimble_port_init()` → `ble.c: nimble_port_init failed 257`로 **펌웨어 자신의
   오류 경로**를 타고 `app_main()`이 `while (1)` 루프로 넘어갑니다. (스텁이 0을
   돌려주면 컨트롤러가 오류 경로에서 **힙에 없는 포인터를 free**해
   `assert failed: heap_caps_base.c:80 (heap != NULL)`로 패닉했습니다.)
3. **패널 색이 반전돼 있었습니다.** 이 IPS 모듈의 `INVON (0x21)`은 유리 극성
   보정이고 프레임 색 변환이 아닙니다. `toRGBA()`가 `~p`로 한 번 더 뒤집어
   어두운 배경(`0x0862`)이 크림색으로 나왔습니다 — 이제 `inverted`는 패널 상태로만
   기록하고 픽셀은 그대로 씁니다. (`MADCTL`의 `MY`를 두 번 적용하지 않는 것과 같은 원리)

그 결과 실기 `.bin`이 **메인 루프**에 들어갑니다:

```
I (2772) BLE_INIT: Feature Config, ADV:1, BLE_50:1, DTM:1, SCAN:1, CCA:0, SMP:1, CONNECT:1
E (2773) BLE_INIT: esp_bt_controller_init -9
E (2774) ble: nimble_port_init failed 257
I (2779) eibi: EIBI 97500 kHz @ UTC 0 min -> (none)
...
I (4796) eibi: EIBI 97600 kHz @ UTC 0 min -> (none)      ← 엔코더 한 칸
```

**엔코더 끝-단 검증**: `PCNT` 디텐트(±4) → `encoder_get_delta()` → `on_encoder()` →
`FM_TUNE_FREQ`(I2C, 9760) → `page_radio()` 재그리기. 실제 값:

| 항목 | 이전 | 한 칸 시계방향 뒤 |
|---|---|---|
| SI4732 주파수 | 97.50 MHz | **97.60 MHz** |
| 마지막 I2C 명령 | `FM_RSQ_STATUS` | `FM_TUNE_FREQ (0,38,32)` |
| 패널 픽셀 | 246,500 | **300,900** |
| 프레임버퍼 | — | 43픽셀 변화(주파수 글자) |

![22단계 라디오 화면](docs/screenshot-stage22.png)

#### 웹 쪽 수정 (모바일 먹통 · 로딩 실패)

- **`src/soc/esp32s3.js`가 `tools/nvs-image.mjs`를 import**하고 있었고 그 CLI 래퍼가
  `node:fs`를 import해서, 브라우저에서 모듈 그래프 전체가 로드 시점에 죽었습니다
  (화면은 뜨는데 명령이 하나도 안 도는 상태). NVS 이미지 빌더의 순수 로직을
  **`src/soc/nvs-image.js`**(Node import·`Buffer` 없음)로 옮기고, `tools/nvs-image.mjs`는
  `node:fs`만 가진 얇은 CLI로 남겼습니다. `tests/lib/browser-safe.mjs`가
  `src/main.js`에서 닿는 모든 모듈을 훑어 `node:`·bare import·`require()`·`Buffer`를
  찾아내고, `stage22`·`ui-smoke`가 이 검사를 항상 돌립니다.
- **모바일에서 터치가 먹통**이 되던 문제: `tick()`이 `soc.run(200000)`을 한 번에
  동기 실행해 Android 브라우저 메인 스레드를 150~300 ms씩 잡았습니다. 5,000명령
  단위 + **프레임당 6 ms 예산**으로 잘라 매 프레임이 짧게 끝나고, 남은 일은 다음
  프레임(`requestAnimationFrame`)으로 넘깁니다.

검증: `tests/stage22.mjs` (34검사) — 브라우저 안전성, ROM SDK 설정(0x3FF2D000·13번
바이트 10), RTC RAM 두 창(`0x600FE000`/`0x50000000`), INVON 무반전(배경 rgb(8,12,16)·
흰색 유지), `float.s`/`mul.s`/`trunc.s`(LGFX `textWidth()` 스케일 65536), 그리고 실기
회귀(BLE 정상 실패 · 트랩 없음 · EIBI · 엔코더 97.50→97.60 · 패널 재그리기 · I2C NACK 0).
`npm test` **0 FAIL**.

참고: RTC(LP) RAM의 ESP32-S3 창은 `0x600FE000`입니다(ESP32 클래식의 `0x50000000`이
아님). 앱 이미지 자체가 `0x600FE000`에 RTC_DATA_ATTR 세그먼트를 싣고, 부팅 로그의
RTC 힙 영역도 `At 600FE060 len 1F88`입니다. 이제 두 주소가 같은 8 KiB를 가리킵니다.

### 23단계: LSI/SSI 변위 8비트 — `textWidth()`가 살아나고 화면이 실기 배치가 됩니다

22단계의 캡처는 **읽을 수는 있었지만 배치가 틀렸습니다**. 사용자가 짚은 그대로입니다:
`MHz`가 `97.50` 위에 겹쳐 찍히고, 헤더 우측 `VOL 40 BRT 100`은 화면 밖으로 나가 `VO`만
남았고, 우측 파라미터 칸은 `BW AUTO ST 100K` 대신 `A100K`, `BFO +0 AGC AUTO SM 4` 대신
`+A4M`, `AFC -- AVC 63 SQ OFF` 대신 `-60FF`가 찍혔습니다.

`19단계부터 관찰된 "textWidth()가 0"`의 정체는 **LovyanGFX가 아니라 명령 해석기**였습니다.
LSI/SSI(opcode 3, LSAI)의 변위는 RRI8 로드/스토어와 같은 **8비트 필드**를 4배 스케일해
쓰는데, 해석기는 `{op2[0], op1}` 5비트만 읽어 **0..124바이트까지만** 맞았습니다. 실기
인코딩은 objdump로 확인했습니다:

```
42049cf8  lsi f0, a7, 152     26 07 03   → imm8 0x26 = 38, 38 × 4 = 152
420000e9  lsi f2, a0, 0x100   40 00 23   → imm8 0x40 = 64, 64 × 4 = 256
```

LGFX는 `TextStyle`을 `LGFXBase` 안에 두므로 `int32_t sx = 65536 * _text_style.size_x;`가
`lsi f0, a7, 152`가 되고, 이 변위가 `a7 + 24`(값이 0인 다른 필드)를 읽어 **`size_x`가
0.0**이 됐습니다. `sx = 0`이면 `textWidth()`는 **항상 0**입니다. 그 결과는 펌웨어 소스가
그대로 하는 일입니다:

- `draw_string()`이 datum 보정에서 폭 0을 빼므로 **우측 정렬 텍스트가 오른쪽 끝(x=312)에서
  시작** → 화면 밖(`VO`).
- `adv_kv()`는 `x += textWidth(label)`로 다음 칸을 잡으므로 **라벨과 값이 같은 x에 겹침**
  → 마지막에 그린 글자만 남음(`A100K`).
- `UC_FREQ`는 단위를 `x + 6 + textWidth(num)`에 그리므로 **`MHz`가 숫자 위로** 올라옴.

글자 모양이 멀쩡했던 이유: `IFont::drawChar()`는 **자기 반환값**(`fontWidth * sx >> 16`)으로
커서를 넘기고, 넘겨받는 `style` 포인터는 이미 `&_text_style`로 편향돼 있어 작은
변위(`lsi f0, a7, 12`)만 씁니다. 5비트 디코드로도 맞았고 **폭만 0**이었습니다.

수정은 한 줄입니다.

```js
// src/cpu/xtensa.js, op0 = 3 (LSAI)
const off = (((op2 << 4) | op1) << 2);   // imm8 전체 × 4
```

| 항목 | 22단계 | 23단계 |
|---|---|---|
| `textWidth("97.50")` (Font4) | 0 | **약 62 px** |
| `MHz` 왼쪽 좌표 | 13 | **80** |
| 헤더 `VOL 40 BRT 100` | 312..396 (잘림) | **222..310** |
| 파라미터 1행 | `A100K` (180..208) | `BW AUTO ST 100K` (180..268) |
| 파라미터 2행 | `+A4M` | `BFO +0 AGC AUTO SM 4` (180..286) |
| 파라미터 3행 | `-60FF` | `AFC -- AVC 63 SQ OFF` (180..298) |

패널 픽셀 수(246,500)와 주파수·상태 값은 22단계와 같습니다 — 바뀐 것은 **배치**뿐이고,
그 배치가 곧 사용자가 본 "많이 생략됐고 잘렸다"는 증상이었습니다.

![23단계 라디오 화면](docs/screenshot-stage23.png)

검증: `tests/stage23.mjs` (26검사) — LSAI 변위 단위 검사(`lsi f0,a7,152`, `lsi f2,a0,0x100`,
`ssi f0,a7,152`, 경계값 `116`, `&_text_style` 기준 작은 변위 회귀)와 실기 프레임 배치
(숫자와 `MHz`의 x 분리, 헤더 상태줄이 222..310 안에 완전히 들어옴, 세 줄이 x=180에서
시작해 255px 이상 뻗음, 라벨/값 간격 ≥5px). 22단계의 "픽셀 43개 변화" 비교로는 잡히지
않던 회귀입니다.

### 24단계: Arduino/DBFM 펌웨어가 부팅합니다 — USB-CDC 콘솔과 코어 간 메일박스

`ats-mini-recovery-4.3.6.bin`(DBFM, 듀얼부트 펌웨어 매니저)은 **Arduino-ESP32 3.3.12 /
ESP-IDF 5.5.5**로 빌드된 스케치입니다(FQBN `CDCOnBoot=cdc,USBMode=hwcdc,CPUFreq=80,PSRAM=opi`).
miniradio(순수 IDF 앱)와 달리 이 이미지는 **콘솔이 UART0가 아니라 USB Serial/JTAG(0x60038000)**이고,
`setup()`이 코어 1에 고정된 `loopTask`에서 돕니다. 부팅을 막고 있던 것은 세 가지였습니다.

| # | 원인 | 증상 | 고친 곳 |
|---|---|---|---|
| 1 | **USB Serial/JTAG 블록 없음** — `CDCOnBoot=cdc`면 Arduino `Serial`·`ESP_EARLY_LOG`가 이 컨트롤러로 나갑니다. 모델이 없어 레지스터 읽기가 0이었습니다 | `UART0: 0 bytes`, 스케치 로그·부팅 화면 전무. CDC ISR이 `INT_RAW`(0x08)를 읽고 `INT_CLR`(0x14)만 반복 | `src/peripherals/usb-serial-jtag.js` |
| 2 | **인터럽트 매트릭스 행 값 0을 "미설정"으로 취급** — `esp_intr_alloc()`이 CPU1의 `FROM_CPU_INTR1` 핸들러에 **CPU 인터럽트 0번**을 배정했습니다. 실리콘에서는 정상 배정이지만 모델은 `reg === 0`을 미매핑으로 봐 IPI를 전부 버렸습니다 | CPU1이 자기 자신에게 보내는 yield IPI가 전달되지 않아 `ipc1` 태스크가 무한 루프, `loopTask`가 영원히 스케줄되지 않음 | `src/soc/esp32s3.js` (`mappedIntr`, `_setLevelSource`, `intrProg`) |
| 3 | **ROM `intr_matrix_set()` 스텁이 프로그래밍 여부를 남기지 않음** — 첫 IPI가 행이 프로그래밍되기 *전에* 걸리면 레벨만 기록되고 전달되지 않았습니다 | 같은 증상(코어1 정지) | 같은 곳 (`intrProg` + `_reapplySource`) |

24단계에서 실제로 도달한 곳(릴리스 `.bin` 그대로, 앱 직부팅, 1,200만 명령):

```
E (662) esp_ota_ops: Running firmware is factory          ← UART0 (ESP_LOG)
=== RECOVERY BOOT (reset reason 1) ===                    ← USB-CDC 콘솔 (Arduino Serial)
active boot slot: App0
self check: bootloader crc 0x4B2022DE (ok)
self check: pass in 1102 ms
step: 1s encoder check
```

- 패널: `displayOn`, `madctl=0xa0`(회전 3 = `MV|MY`), 창 `0..319 × 35..204`, **한 프레임 전체(54,400px)**
- 화면: `DBFM` 로고 + `github.com/GNBD/ats-mini-dualboot` + `Current slot: App0` + `v4.3.6 (DES)`
  (`downloads/ats-mini-emulator-stock.png`, `downloads/ats-mini-emulator-dbfm.png`)
- `setup()`의 앞부분(부팅 슬롯 판독 → `esp_ota_mark_app_valid_cancel_rollback()` → 파티션 self check)이
  모두 실행됩니다. 이후 1초 엔코더 확인 루프(`delay(10)` 폴링)에서 태스크가 스케줄되지 않아
  **메뉴·엔코더 조작 단계는 아직 검증하지 못했습니다** — 다음 단계의 블로커입니다.

부수적으로 `tests/stage19.mjs`의 실기 예산을 9.6M → 12M 명령으로 올렸습니다. USB-CDC 콘솔이
살아나면서 miniradio의 secondary console(모든 로그를 UART와 USB에 동시 출력)이 실제로 전송을
하게 되어, 같은 프레임에 도달하는 명령 수가 늘었습니다(29M 예산의 `test:fw`는 그대로 통과).

검증: `tests/stage24.mjs` (31검사) — USB-CDC 레지스터 규약(IN free, `WR_DONE` → `SERIAL_IN_EMPTY`,
`INT_CLR` ack), 매트릭스 행 0 = 인터럽트 0번, 행이 나중에 프로그래밍돼도 걸려 있던 레벨이 전달되는지,
메일박스 1/0의 set/clear, 그리고 실기 릴리스 이미지의 부팅 로그·패널 상태·프레임 결정성.

### 25단계: 명령 처리량 2.7배 — 디코드 캐시와 Web Worker

부팅이 느린 이유는 두 가지였고, 둘 다 "같은 일을 매 명령마다 다시 한다"였습니다.

1. **디코드**: `step()`이 명령마다 코드 바이트 3개를 버스로 읽고(IROM은 MMU 조회까지), 필드를 다시 쪼개고,
   `lastInsn` 역어셈블 문자열을 템플릿으로 새로 만들었습니다. 실기 펌웨어는 같은 3,000여 개 주소를
   계속 재실행하므로 이 작업은 전부 낭비였습니다.
2. **인터럽트 스윕**: `checkInterrupts()`가 **명령마다** `_refreshInterrupts()`를 불렀고, 그 안에서
   SYSTIMER 비교기 3개를 `BigInt`로 변환해 비교했습니다(`(load + elapsed) & 0xffffffffffffn`).
   명령당 BigInt 할당 9개가 GC까지 만들었습니다.

#### 디코드 캐시 (`src/cpu/xtensa.js`)

PC로 바로 찾는 직접 매핑 캐시(16K 슬롯)에 **명령 워드·길이·연산 번호·피연산자(t/s/r·즉치·분기 목적지)·
역어셈블 문자열**을 저장합니다. `decode()`가 채우는 필드는 `exec16`/`exec24`의 해당 분기를 **그대로 옮긴 것**이고,
자주 나오는 형태(`l32i.n`/`s32i.n`/`add.n`/`addi.n`/`movi.n`/`ret.n`/`retw.n`, `l32r`, `l8ui`~`s32i`,
`addi`/`addmi`/`movi`, `call`/`j`/분기 3종, `entry`, `loop`, `extui`, `rsr`/`wsr`/`xsr`, ALU·시프트·곱셈,
`ret`/`retw`/`jx`/`callx`/`movsp`/`waiti`/`rsil`)는 `execFast`가 캐시된 피연산자로 실행합니다.
부동소수점·`s32c1i`·L32E/S32E·TLB·`rer`/`wer`·`sext`/`min`/`max`/`mul` 중 미구현 형태는 연산 번호가 0으로 남아
**기존 인터프리터가 그대로 실행**합니다 — 즉 `exec16`/`exec24`는 여전히 기준 구현입니다.

역어셈블 문자열은 **한 번만** 만듭니다. 값에 의존하지 않는 순수 함수(레지스터 번호·즉치·분기 목적지)이므로,
부작용이 없는 별도 코어(읽기는 전부 0, 쓰기는 무시, `isBacked`만 실제 버스에 위임)에서 한 번 재생해
인터프리터가 쓰는 것과 같은 줄을 얻습니다. MMIO 읽기가 부작용을 갖는 블록(I2C FIFO 등)을 두 번 읽지 않도록
읽기까지 막은 것이 핵심입니다.

정확성은 **무효화**로 보장합니다. 코드 바이트를 바꿀 수 있는 경로는 두 가지뿐입니다.

| 경로 | 처리 |
|---|---|
| CPU 자신의 스토어(자기 수정 코드, 패치, 창 벡터) | `write8/16/32`가 `[addr-2, addr+len-1]`의 엔트리만 제거 — 2바이트 정렬·최대 3바이트 길이에서 덮일 수 있는 시작 주소는 그 범위뿐입니다. 코드 범위 밖 스택/힙 쓰기는 비교 두 번으로 끝납니다 |
| 로더·DMA·PSRAM 창 쓰기·플래시 프로그램·MMU 재매핑 | SoC가 64 KiB 페이지 비트맵(`markCode`/`codeTouched`)으로 판단해 두 코어의 캐시를 **한 정수 증가**로 무효화합니다 |

`decodeCache: false`로 끄면 예전 경로 그대로입니다. `tests/decode-cache.mjs`가 인코딩 코퍼스 전 항목을
캐시 on/off 두 코어에서 실행해 **PC·레지스터·특수레지스터·사이클·메모리·역어셈블·트랩**이 모두 같은지 확인하고,
자기 수정 코드 3경우(한 바이트 패치, 24비트 명령의 셋째 바이트 패치, 16비트→24비트 교체)를 실제 스토어 명령으로 검증합니다.

#### 인터럽트 스윕

SYSTIMER 카운터는 `load + floor((cycles - baseCycles) / divider)`이므로 비교기가 목표에 닿는 **최초 사이클**을
`baseCycles + divider × (target − load)`로 미리 계산할 수 있습니다. 이 값을 `st.nextCycle[i]`에 두고
`cycles >= nextCycle[i]`일 때만 정확한 BigInt 비교를 합니다. 타이머 레지스터 쓰기나 CPU 클럭 변경(80→240 MHz)은
표를 무효화해 다시 계산합니다. 여기에 TIMG 알람이 꺼져 있으면 즉시 반환, CCOMPARE 세 개를 OR 한 번으로
"걸린 타이머 없음" 판정, 그리고 **아무 폴링 소스도 변할 수 없는 사이클까지 스윕 전체를 건너뛰는 게이트**를 넣었습니다
(USB SOF 다음 프레임, 비교기 다음 마감). 게이트는 `pending & INTENABLE` 검사를 그대로 두므로 이미 걸린
인터럽트를 늦추지 않습니다. 6,000만 명령 실행에서 스윕 횟수는 6,000만 → 129만으로 줄었습니다.

#### Web Worker (`src/engine/`)

| 파일 | 역할 |
|---|---|
| `src/engine/soc-engine.js` | 명령→메시지 코어. `handle(msg)`로 부팅·입력·핀맵·무선 명령을 받고 `frame`(320×170 RGB565 + 바뀐 행 범위)·`state`(레지스터·UART·주변장치·핀맵)·`loaded`·`halt`를 큐에 넣습니다. DOM도 Node도 모릅니다 |
| `src/engine/soc-worker.js` | Worker 진입점. `MessageChannel` 태스크로 ~10 ms 슬라이스를 이어 돌리고(16번째는 `setTimeout`으로 다른 태스크 소스에 양보), 페이지가 보낸 메시지를 먼저 처리합니다 |
| `src/engine/engine-client.js` | 페이지 쪽 손잡이. `Worker`가 있으면 Worker를 띄우고 `soc`로 **미러**(`cpu`·`st7789`·`si4732`·`wifi`·`ble`·`uartText()`)를 노출, 없으면 같은 엔진을 이 스레드에서 돌리고 `soc`는 진짜 SoC입니다 |

`src/main.js`는 두 경우에 같은 코드를 씁니다: `soc`가 실제 SoC이거나 미러이고, 부팅/플래시 로드는
`engine.loadFlashSlots(slots, opts, done)`의 콜백으로 결과를 받습니다(로컬 모드는 `done`이 **동기**로 불려
예전과 똑같이 동작합니다). 프레임은 16 ms에 한 번, 패널이 바뀐 경우에만 RGB565 복사본을 **transfer**하고
바뀐 행 범위만 RGBA로 변환해 `putImageData` 합니다.

측정(같은 스크립트, 내장 miniradio 이미지, 라디오 화면까지 5,996만 명령):

| | 이전 | 이후 |
|---|---|---|
| `npm run test:fw` (5,996만 명령) | 23.9 s (2.45 MIPS) | **9.1 s (6.60 MIPS)** |
| UI와 같은 5,000명령 슬라이스 | 2.51 MIPS | **6.65 MIPS** |
| 전체 `npm test` | 181 s | **72 s** |
| 디코드 캐시 on/off | — | 명령 수·UART·프레임 **완전히 동일** |

이전 빌드와 비교하면 명령 수가 60M 중 **12개** 다릅니다(인터럽트를 관찰하는 사이클 단위가 달라져
틱 하나가 한 명령 일찍 걸리는 경우). UART·패널 픽셀 수·엔코더 반응은 모두 동일하고, 캐시 on/off는 비트 단위로 같습니다.

검증: `tests/decode-cache.mjs` (9검사), `tests/engine-worker.mjs` (36검사 — 엔진 프로토콜 + 메인 스레드의 미러 경로),
`tests/worker-thread.mjs` (11검사 — 진짜 워커 스레드에서 `src/engine/soc-worker.js`를 돌려 부팅 중에도 메시지가
149 ms 안에 응답하는지), `tests/ui-worker-smoke.mjs` (9검사 — Worker가 있는 페이지에서 `src/main.js`가
프레임·상태·로드 콜백으로 동작하는지).

### 입력 경로: 네 버튼이 엔코더 핀에 닿지 않던 문제

Worker 모드 페이지에서 **◀ OK ▶ LONG 이 아무 반응이 없었습니다.** 클릭은 처음부터
끝까지 전달되고 있었고, 키가 엉뚱한 핀을 움직이고 있었습니다. 원인은 세 가지였고
각각 따로 고쳤습니다.

1. **핀맵 기본값** — 페이지가 읽는 SoC 미러는 `PinMap.fromJSON({})` 로 만들어지는데,
   `fromJSON` 이 프리셋 이름이 없는 객체를 **Custom(블록2) 프리셋**으로 떨어뜨렸습니다.
   미러의 핀맵은 부팅할 때마다 그대로 엔진에 넘어가므로, Worker 는 ATS-Mini V4 보드를
   **엔코더 GPIO 4/5/6** 으로 돌렸습니다. V4 는 엔코더가 **GPIO 2/1/21** 이라 펌웨어의
   PCNT 디코더와 스위치 입력에는 아무 일도 일어나지 않습니다. 같은 페이지를 같은 스레드
   엔진으로 돌리면 SoC 기본값이 V4 라 멀쩡했습니다 — 그래서 Worker 빌드만 죽어 보였습니다.
   `fromJSON()` 은 이제 프리셋이 없으면 **보드 기본값**을 쓰고, 이름이 있는 프리셋(저장된
   Custom 포함)은 그대로 존중합니다.
2. **스위치 레벨** — 부팅 시점에 ENC_SW 가 로우였습니다. 펌웨어는 그걸 "노브를 누른 채"로
   보고 엔코더 회전을 **주파수 자릿수 선택**으로 씁니다. 핀이 맞아도 주파수는 움직이지
   않습니다. 보드의 풀업대로 A·B·SW 를 모두 하이로 두는 `idle()` 을 핀맵을 넘길 때마다
   호출합니다.
3. **누름 길이** — 펌웨어는 스위치를 **자기 클럭**으로 재고(`button_poll()` 30 ms 디바운스,
   800 ms 이상이면 긴 누름), 에뮬레이터 코어는 에뮬레이션 1초에 약 100만 명령을 처리합니다.
   메인 루프가 100 ms 에 몇 번만 스위치를 보므로, 페이지의 벽시계 90 ms 타이머는 다음
   관찰 전에 사라져 **OK·LONG 이 아예 보이지 않았습니다.** 이제 누름은 에뮬레이션 시간의
   펄스입니다 — 핀을 바로 로우로 내리고 SoC 가 자기 클럭으로 `ms` 뒤에 놓습니다
   (`soc.pulseGpioInput`, OK 250 ms · LONG 1100 ms). 속도와 무관하게 같은 결과가 나오고,
   포인터업·키업이 유실돼도 눌린 채 남을 상태가 없습니다.

같이 고친 것: 쿼드러처 시퀀스가 디텐트 시작/끝을 **휴지 레벨(11)** 로 맞춥니다
(11 → 01 → 00 → 10 → 11). 이전 시퀀스는 00 에서 끝나서 두 번째 디텐트부터 펄스 수가
상태에 따라 달라졌습니다. 그리고 실기 이미지가 SI4732 를 소유할 때는 페이지가 더 이상
가상 튜너 주파수를 직접 쓰지 않습니다(샘플 펌웨어에서만 페이지가 튜닝 값을 유지).

측정(브라우저, Worker 모드, `samples/GNBD_miniradio_1.2.33_app.bin`, 라디오 화면까지 5.7초 ·
30,375,028 명령):

| 키 | 결과 |
|---|---|
| ▶ | 97.50 → 97.60 MHz, 패널 재그리기, `eibi: EIBI 97600 kHz` |
| ◀ | 97.60 → 97.50 MHz |
| OK | 메뉴 화면(1/17)이 그려짐 — 펌웨어의 5초 무입력 타임아웃 뒤 라디오 화면 복귀 |
| LONG | QUICK 팝업(1/4, VOLUME/ATS LIST/FAVORITES/SCREEN OFF) |

같은 이미지로 SoC 를 직접 몰아 250 ms 펄스는 메뉴, 1100 ms 펄스는 QUICK 팝업을 그리는 것도
프레임버퍼로 확인했습니다. 검증: `tests/input-path.mjs`(50검사 — 핀맵 기본값, 포인터 → 핀
레벨 → PCNT, 펄스 길이, Worker·로컬 두 모드), `tests/ui-smoke.mjs`·`tests/ui-worker-smoke.mjs`
는 키를 포인터 이벤트로 누릅니다.

### 2차 부트로더부터 부팅 (실기 부트로더 실행)

`bm/ats-mini-bootloader-v4.bin`(20,000 B, entry `0x403C88B8`)을 `0x0`, 파티션 테이블을 `0x8000`, 앱을 `0x10000`에 굽고 **2차 부트로더부터** 부팅하면 실제 부트로더 코드가 실행됩니다.

```bash
node tests/real-firmware-boot.mjs --slots bm/ats-mini-bootloader-v4.bin bm/ats-mini-partitions-v4.bin <app.bin> 8000000
```

7단계 이후 실제 UART 출력(배포된 파티션 테이블 그대로, 8,000,000 명령 예산):

```
E (0) esp_image: image at 0x860000 has invalid magic byte (nothing flashed here?)   ← recovery 슬롯
E (0) boot: OTA app partition slot 2 is not bootable
E (0) esp_image: image at 0x390000 has invalid magic byte (nothing flashed here?)   ← ota_1 슬롯
E (0) boot: OTA app partition slot 1 is not bootable
```

6단계에서 여기까지 오지 못하게 막았던 `mismatch chip ID, expected 9, found 0`이 사라지고,
플래시 탐지(JEDEC `0x9F` → SFDP `0x5A`) → 파티션 테이블 파싱·MD5 검증 → OTA 슬롯 판단까지
**실제 부트로더 코드가 수행**합니다. 그 다음 앱 슬롯(0x10000) 적재 단계에서 `0x6003507C`를
폴링하는 루프에 들어가 멈춥니다(위 "7단계에서 아직 막힌 것" 2번).

참고: 위 출력은 7단계까지의 결과입니다. **8단계에서 윈도 레지스터 링을 실제로 만들면서 이 경로는
6,000명령 부근에서 다시 막혔고(그 시점 `VECBASE=0`으로 벡터(0x080)로 점프), 9단계에서 코어1 시작
상태(`PS.WOE`)와 스택을 바로잡은 뒤 그 회귀는 사라졌습니다.** 지금은 부트로더가 파티션 테이블을
읽어 MD5를 검증하는 지점까지 진행합니다(9단계 절의 `flash_parts: Incorrect MD5 checksum`).
다음 단계는 ① 부트로더가 호출하는 ROM MD5 주소 확정 ② ROM 벡터 테이블의 윈도 스필/리필 핸들러
HLE입니다. (앱 직부팅 경로는 이 문제가 없습니다 — 앱은 진입 직후 스스로 `vecbase`를 씁니다.)

4단계에서 실기 `GNBD_miniradio_1.2.33_app.bin`(ESP-IDF **v5.5.5**, miniradio `testb`)이 실제로 도달한 곳:

```
I (0) esp_psram: Found 8MB PSRAM device
I (0) esp_psram: Speed: 80MHz
I (1) cpu_start: Multicore app          ← CPU1(APP CPU) 부팅·s_cpu_up[1] 설정
I (71) esp_psram: SPI SRAM memory test OK   ← PSRAM 매핑 + 8 MB 전 구간 쓰기/읽기 검증
I (26) cpu_start: GPIO 44 and 43 are used as console UART I/O pins
I (26) cpu_start: Pro cpu start user code
I (26) cpu_start: cpu freq: 240000000 Hz
I (26) app_init: Project name:     miniradio
I (26) efuse_init: Chip rev:         v0.0
I (26) heap_init: Initializing. RAM available for dynamic allocation:
```

멈춘 곳: `heap_caps_init()` → `multi_heap_register()` 안에서 `abort()`(PC 값이 깨져 출력됨). `app_main`은 아직 실행되지 않았고, 따라서 **SI4732 I2C 초기화·ST7789 화면 출력·엔코더 반응은 아직 검증되지 않았습니다**(프레임버퍼 기록 0픽셀). 다음 블로커는 이 멀티힙 등록입니다.

4단계에서 뚫은 것(막힌 순서대로):

1. **`SALT`/`SALTU`** — 3단계에서는 "주소가 매핑됐는지 묻는 프로브"로 흉내 냈지만, 실제 Xtensa LX7은 `SLT/SLTU`가 없어 GCC가 **모든 부호/무부호 비교 결과**를 이 명령으로 만듭니다(`SALTU aR,aS,aT` → `R = (S <u T)`). `esp_mmu_map.c`의 `cache_ll_l1_get_bus()` 주소 범위 검사가 이 명령이라 항상 "범위 밖" → `HAL_ASSERT(0)` → `s_psram_mapping` panic이었습니다. 고친 뒤 PSRAM 매핑이 통과했습니다.
2. **PSRAM 쓰기 경로** — PSRAM이 DROM/IROM 캐시 윈도우(예: `0x3C1A0000`)에 매핑되는데, 쓰기 경로가 "플래시 윈도우는 읽기 전용"으로 버려서 `SPI SRAM memory test`가 208,896/262,144 실패했습니다. MMU 엔트리의 PSRAM 비트를 보고 PSRAM 배열에 쓰도록 고쳤습니다.
3. **듀얼 코어** — `SYSTEM_CORE_1_CONTROL_0`(0x600C0000)의 RESETING 1→0 + `ets_set_appcpu_boot_addr()` 순서로 CPU1을 해제하고, `PRID`(비트 13)로 코어 구분, 코어별 인터럽트 pending, 64명령 단위 인터리브 실행을 넣었습니다.
4. **ROM 데이터 영역** — `ets_rom_layout_p`(0x3FF1FFFC)가 가리키는 `ets_rom_layout_t`를 모델링하지 않아 `dram0_rtos_reserved_start`가 0으로 읽혔고, `s_prepare_reserved_regions()`가 `assert(reserved[i+1].start > reserved[i].start)`에서 죽었습니다.
5. **`qsort`** — 3단계에서는 no-op 스텁이었습니다. 힙 초기화가 예약 영역 목록을 정렬하는데 정렬이 안 되어 같은 assert가 났습니다. 스텁에서 게스트 비교 함수를 실제로 호출하는 `callGuest()`를 추가해 정렬을 수행합니다.
6. **SPI0/1 플래시 명령 엔진** — `SPI_MEM_CMD`(0x60002000)의 USR 비트(18)가 자기 클리어되지 않아 부팅이 그 폴링 루프에서 멈췄습니다.
7. **MMIO 일반 레지스터 뱅크** — 모델링하지 않은 블록의 쓰기가 버려져 "stored 0x0"류 검사가 실패했습니다(예: `Fatal error: Main I/D split line configuration corrupted`). 이제 모델이 없는 블록은 32비트 설정 레지스터처럼 쓰기 값을 읽어 줍니다.
8. **칩/보드 프로필 분리** — `esp32s3.js`가 `ST7789`/`SI4732`/`PinMap`을 직접 만들던 구조를 `src/chips/esp32s3/profile.js`(칩) + `src/boards/ats-mini.js`(보드) 주입 방식으로 바꿨습니다.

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
7. **SALTU (3단계 구현은 틀렸음)** — 3단계에서는 "주소 변환 프로브"로 흉내 냈지만, 4단계에서 `SLT/SLTU` 대신 쓰이는 **비교 명령**임을 확인하고 `R = (S <u T)`로 고쳤습니다(위 4단계 목록 1번).
8. **OPI PSRAM** — ROM `esp_rom_opiflash_exec_cmd`의 **7번째 이후 인자는 호출자 스택에 있다**는 점(윈도우 회전 뒤에는 보이지 않음)을 고치고, xccela OPI 명령(`0x40` 모드레지스터 읽기 / `0xC0` 쓰기 / `0x80` 메모리 쓰기 / `0x00` 읽기)을 8 MB PSRAM 배열 + MR0~MR8에 연결. 그 결과 **APS6408L 8 MB가 실제로 인식**됩니다.

아직 막는 것(다음 단계):

- **PSRAM 힙의 TLSF 검사 실패** — 8 MB PSRAM 힙(`tlsf` 제어 블록 `0x3C1A0014`)에 거의 힙 전체 크기의 블록(≈`0x7FF6FC`)을 넣는 첫 할당에서 `insert_free_block`의 free-list 검사가 실패하고, 그 오류를 newlib `printf`로 찍으려다 stdio 락이 `malloc`을 부르고 abort로 이어집니다. 다음 후보: PSRAM 힙 크기/경계(마지막 64 KB 페이지)와 `mapping_insert`의 `fl/sl` 계산.
- **2차 부트로더의 칩 ID 읽기** — 부트로더는 실행되지만 EFUSE/ROM 쪽 칩 ID 소스가 비어 `boot_comm: mismatch chip ID, expected 9, found 0`으로 정지합니다.
- 그 뒤: NVS 읽기, SI4732 I2C 초기화, ST7789 `LCD_CAM` 화면 출력, ◀▶/OK/LONG 입력 루프, FreeRTOS 태스크 전환, Wi-Fi/BLE.

## 3. 검증

```bash
node tests/unit-encoding.mjs          # 명령어 인코딩/디코딩 202건
node tests/decode-cache.mjs           # 25단계: 디코드 캐시 투명성(캐시 on/off 동일) · 자기 수정 코드 무효화
node tests/engine-worker.mjs          # 25단계: Worker 메시지 프로토콜 · 메인 스레드 미러 · 브라우저 안전성
node tests/worker-thread.mjs          # 25단계: 진짜 워커 스레드에서 soc-worker.js 구동(부팅 중 입력 응답)
node tests/ui-worker-smoke.mjs        # 25단계: Worker 모드로 index.html UI 배선 검사(프레임·패널·키 → gpio 명령·부팅 2)
node tests/input-path.mjs             # 입력 경로: 핀맵 기본값 → 포인터 → 핀 레벨 → PCNT, Worker/로컬 두 모드
node tests/unit-cpu-extras.mjs        # 6단계 회귀: SSL/SSR+SLL/SRL · SEXT · RUR/WUR · SPI_MEM W0(0x58) · MOVF/MOVT · SAR ADC 원샷
node tests/boot-test.mjs              # 내장 샘플 부팅 (이미지→UART→LCD→SI4732)
node tests/lcd-i80-test.mjs           # LCD_CAM + GDMA 8비트 병렬 LCD (샘플 스트립)
node tests/stage7.mjs                 # 7단계 회귀: MD5/SHA 벡터, 32MB d-bus 창, 코어 간 IPI, SFDP/flashchip
node tests/stage8.mjs                 # 8단계 회귀: RFE/RFI/RFWO/RFWU · 레벨1 벡터 · 윈도 링/오버플로
node tests/stage9.mjs                 # 9단계 회귀: RSIL 부작용 원자성 · CPU1의 PS.WOE/코어별 스택
node tests/multi-slot.mjs [app.bin] [partitions.bin] [bootloader.bin]
                                      # 멀티 슬롯 플래시 배치·부팅 경로·머지 이미지 자동 인식
node tests/stage19.mjs                 # 19단계 회귀: 8080 버스 바이트 규약 · 창/오프셋 · SHA · PHY 표
node tests/stage20.mjs                 # 20단계 회귀: FE 캘리브레이션 비트 · MAC 전원 승인 · crc32_le/be · NVS 이미지 · 실기 PHY 완료
node tests/ui-smoke.mjs               # DOM 셰임으로 index.html UI 배선 검사(전역 키 · OK 음소거 없음 · 앱 .bin 0x10000 · 샘플 부팅 2 fetch/슬롯 배치)
node tests/real-firmware-boot.mjs path/to/app.bin [maxInsns]
                                      # 실기 .bin 실행 트레이스(도달 범위·정지 지점·UART·ROM 호출)
node tests/real-firmware-boot.mjs --slots bootloader.bin partitions.bin app.bin [--app] [maxInsns]
                                      # 슬롯 3개를 굽고 부트로더 또는 앱부터 실행 (--app = 앱 직부팅)
node tests/real-firmware-boot.mjs --slots samples/ats-mini-bootloader-v4.bin \
  samples/ats-mini-partitions-v4.bin samples/GNBD_miniradio_1.2.33_app.bin --app --provision 30000000
                                      # 샘플 부팅 2 가 쓰는 내장 이미지 그대로 — 라디오 화면(246,500 px)까지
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
src/ui/keys.js               ◀ OK ▶ LONG → 엔코더 핀(쿼드러처 디텐트, 스위치 펄스)
src/engine/soc-engine.js     SoC를 메시지로 몰아가는 코어(프레임·상태·로드 보고)
src/engine/soc-worker.js     Web Worker 진입점(슬라이스 실행 + 입력 처리)
src/engine/engine-client.js  페이지 쪽 손잡이: Worker 또는 같은 스레드 + 상태 미러
src/cpu/xtensa.js            Xtensa LX7 인터프리터 (디코더 + 실행기 + 역어셈블)
src/soc/esp32s3.js           SoC 본체: 플래시/MMU, MMIO, UART/GPIO/SPI/I2C, 듀얼 코어, ROM HLE
src/chips/esp32s3/profile.js 칩 프로필(메모리 맵·주변장치 베이스·코어 수·capability)
src/boards/ats-mini.js       보드 프로필(패널·라디오·핀맵·부가 부품) + 보드 레지스트리
src/chips/esp32s3/rom-table.js  ESP32-S3 ROM 심볼 2,223개(주소→이름, IDF v5.2.3 .ld)
src/peripherals/lcd-cam.js   LCD_CAM 8비트 8080 + GDMA 디스크립터 체인 → 패널
src/soc/image.js             ESP32-S3 이미지/파티션 파서
src/soc/md5.js               ROM MD5Init/MD5Update/MD5Final (파티션 테이블 검증)
src/soc/sha.js               ROM ets_sha_* (SHA-1/224/256, 앱 이미지 검증)
src/peripherals/st7789.js    ST7789 명령 파서 + 프레임버퍼(모듈 창/오프셋·MADCTL)
src/peripherals/sha.js       SHA 가속기(0x6003B000): SHA-1/224/256 한 블록 압축, START/CONTINUE
src/peripherals/fe.js        RF 프런트엔드(0x60006000): 캘리브레이션 완료 비트·게인/코드 레지스터
src/peripherals/wifi-mac.js  Wi-Fi MAC/모뎀 전원(0x60033000): 0x60033D14 요청/승인 핸드셰이크
src/soc/crc32.js             ROM crc32_le/crc32_be (NVS 페이지·엔트리 체크섬)
tools/nvs-image.mjs          NVS 파티션 이미지 생성기(프로비저닝 부팅)
src/peripherals/si4732.js    SI4732 I2C 슬레이브 모델
src/peripherals/wireless.js  가상 Wi-Fi / BLE 상태 머신
src/peripherals/adc.js       SAR ADC 원샷 변환 + 패드 입력(고정값/파형) 주입
src/peripherals/pinmap.js    V3/V4 프리셋 + 커스텀 핀맵(블록2)
src/peripherals/audio.js     Web Audio 합성(방송/CW/RTTY/SSTV/MP3)
src/tools/asm.js             미니 Xtensa 어셈블러(샘플 펌웨어 생성용)
src/tools/firmware-gen.js    내장 샘플 .bin 생성기
src/tools/splash.js          샘플 부팅 화면 렌더러(호스트 측)
samples/                     내장 실기 이미지(샘플 부팅 2): miniradio 1.2.33 앱 · V4 파티션/부트로더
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
| `0x6004_1000` | LCD_CAM | LCD_CLOCK(0x00)/LCD_CMD_VAL(0x28)/**LCD_USER(0x14: START=bit27, DOUT=24, CMD=26, CMD_2_CYCLE=31)**/**LCD_MISC(0x18: CD_IDLE_EDGE=31, CD_CMD_SET=30, CD_DATA_SET=28)**/DMA INT(0x64–0x70) |
| `0x6003_B000` | SHA | MODE(0x00)/TEXT(0x80..0xFC)/H(0x40..0x7C)/START(0x10)/CONTINUE(0x14)/BUSY(0x18) — 한 블록씩 압축 |
| `0x6000_E050` | I2C_ANA_MST | 상태 비트 [26:24] = 7(항상 idle). PHY가 아날로그 거래 뒤 이 값을 기다립니다 |
| `0x6003_F000` | GDMA | IN 채널 n(0x60 간격): CONF0(0x00), INT_RAW/ENA/CLR(0x08/0x10/0x14), **IN_LINK(0x20)**. DMADESC=size[11:0]·length[23:12]·err_eof[28], buf addr, next |

ROM 주소는 ESP-IDF `esp32s3.rom.ld`·`esp32s3.rom.libc.ld`의 실제 주소를 사용합니다.
`ets_printf 0x400005d0`, `uart_tx_one_char 0x40000648`, `memset 0x400011e8`, `memcpy 0x400011f4`,
`strlen 0x40001248`, `Cache_Disable_ICache 0x4000186c`, `rtc_get_reset_reason 0x4000057c`,
`spi_flash_read 0x40000b70` 등. 목록에 없는 ROM 주소는 "unknown"으로 0을 돌려주고 로그에 남깁니다.
`src/soc/esp32s3.js`의 `romStubs` 맵에 항목을 추가하면 바로 확장됩니다.

명령 길이는 `op0`(비트 3:0)이 `0x8..0xD`이면 16비트, 그 외는 24비트로 판정합니다(Xtensa ISA 규칙).

## 5. 한계

- **인터럽트는 1단계(레벨1)만** — `INTENABLE`/`INTERRUPT`/`INTCLEAR`, `PS.INTLEVEL`, 벡터(`VECBASE+0x300`)·`RFE`/`RFI`를 구현했고 SYSTIMER·TIMG0 알람을 CPU 인터럽트로 올립니다. 6단계에서 `_xtos_ints_on/off`·`xthal_get/set_ccompare`·`xthal_get_ccount`·`xthal_set_intclear` ROM 스텁, CCOMPARE 코어 타이머 인터럽트, 레벨 소스 추적(`_setLevelSource`)을 연결했고, 7단계에서 **코어 간 IPI**(`SYSTEM_CPU_INTR_FROM_CPU_0..3` → 매트릭스 소스 79..82)를 넣었습니다. 다만 앱의 레벨1 벡터 슬롯이 `break 1,0`으로 끝나 실제 핸들러 설치 경로는 아직 모델링하지 못했습니다(README 7단계 참고). 다중 레벨·NMI·디버그 예외는 없습니다.
- **외부 메모리 창은 실제와 같은 32MB** — d-bus `0x3C000000`·I-bus `0x42000000` 각 512 × 64KB, 엔트리 단위로 플래시/PSRAM 페이지가 번역됩니다. 플래시는 16MB(W25Q128) 한 벌, PSRAM은 8MB 배열입니다.
- **윈도우는 실리콘과 같은 16×4 링** — `WINDOWBASE`/`WINDOWSTART`가 실제 레지스터이고 `WindowOverflow/Underflow` 벡터(스필/리필)가 실행됩니다(8단계).
- **ESP-IDF 완전 부팅은 아직** — 23단계 기준 실기 `GNBD_miniradio_1.2.33_app.bin`은 `app_main` → LittleFS 마운트/포맷 → `lua selftest ok` → `encoder init` → `display_init()` → 패널 스플래시 → `esp_wifi_init()` 반환 → **`phy_init` 전체 캘리브레이션 완료** → `page_radio()`(패널 246,500픽셀, FM 97.50 MHz) → **`BLE_INIT` 실패를 펌웨어가 스스로 처리**(`nimble_port_init failed 257`) → **`while(1)` 메인 루프**(EIBI 갱신, `FM_RSQ_STATUS` 폴링)까지 갑니다. 그 루프에서 **엔코더 한 칸이 97.60 MHz로 튜닝하고 패널을 다시 그립니다**. 남은 관문: ① **BLE 자체는 모델에 없음** — ESP32-S3의 BLE 컨트롤러는 Mask ROM 코드(`r_ble_util_buf_*`·BB/COEX)라서 이 인터프리터로는 브링업할 수 없습니다(그래서 ROM 버퍼 환경이 실패를 알리고 펌웨어가 정상 오류 경로로 넘어갑니다). ② 1.2.33이 쓰는 NVS `BLOB_IDX`+청크 형식. ③ Wi-Fi AP 브링업은 `setup=1`이 없는 공장 초기 기기에서만 도는 경로입니다. (`textWidth()`는 23단계에서 해결 — LSI/SSI 변위 필드가 8비트였습니다)
- **병렬 LCD 검증 범위** — `LCD_CAM`(8080 i80) + GDMA 경로는 샘플 펌웨어와 **실기 `.bin`(19단계: 정상 스플래시)** 둘 다에서 확인했습니다. 실기 경로는 `Bus_Parallel8`의 바이트 규약(2-cycle 명령·`LCD_MISC` D/C·버스트 4바이트 헤더)과 170×320·offset 35·`MV|MY` 창 모델을 그대로 따릅니다. RGB/YUV 변환·카메라·AFIFO 백프레셔는 모델링하지 않습니다. 텍스트 배치는 23단계에서 실기와 같아졌습니다(LSI/SSI 8비트 변위).
- **Xtensa 확장 미구현** — 단정밀도 FPU는 17단계에서 서브셋(`ADD/SUB/MUL/MADD/MSUB/…S`, `FLOAT/TRUNC`, `LSI/SSI`, 비교·조건 이동)을 구현했습니다. 그 밖의 FP(`RECIP0/SQRT0` 등)·MAC16·ESP32-S3 벡터(`ee.*`) 명령은 만나면 `Illegal instruction`으로 정지하고 PC/명령/이유를 표시합니다.
- **Wi-Fi/BLE는 드라이버가 아님** — UI가 조작하는 가상 상태 머신이며, 펌웨어는 `0x600A0000` 가상 제어 블록으로 켜고 끌 수만 있습니다.
- **오디오는 합성음** — SI4732/DAC에서 나온 실제 PCM이 아닙니다.
- **PSRAM 메모리만 있음** — MMU로 매핑 가능한 8 MB 배열과 모드레지스터(MR0~MR8) 응답은 있지만, 실기 타이밍 튜닝/SPI1 전송까지는 아닙니다.

## 6. 참고 자료

- Xtensa ISA 명령 인코딩은 LLVM의 MC 테스트(`llvm/test/MC/Xtensa/*.s`, Apache-2.0 WITH LLVM-exception)와 ESP-IDF 레지스터 헤더(`components/soc/esp32s3/register/soc/*.h`, Apache-2.0/MIT)를 기준으로 대조했습니다. 테스트 코퍼스(`tests/encoding-corpus.mjs`)에 출처를 적어 두었습니다.
- ESP32-S3 메모리 맵/파티션/이미지 포맷은 Espressif TRM과 `esp_image_format` 규칙을 따랐습니다.

## 7. 라이선스

이 저장소의 코드는 프로젝트 라이선스를 따릅니다. 샘플 펌웨어/스플래시는 이 저장소에서 생성한 것입니다.
`samples/` 의 실기 이미지는 이 저장소의 저자(@GNBD)가 배포하는 `GNBD/miniradio` 릴리스와 ATS-Mini V4
부트로더/파티션 테이블을 **샘플 부팅 2 용으로 그대로** 넣은 것이며, 다른 펌웨어 바이너리는 포함하지 않습니다.
