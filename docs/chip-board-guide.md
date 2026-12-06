# 칩 · 보드 추가 가이드

이 에뮬레이터는 **칩 프로필**(주소 공간·기능)과 **보드 프로필**(핀·부품)을 주입받아
움직입니다. 새 ESP32 계열 칩이나 새 보드를 얹을 때 건드릴 곳은 아래 두 파일뿐이고,
계약은 `tests/profiles.mjs`가 지켜 줍니다.

## 1. 새 보드 추가 (ATS-Mini 말고 다른 배선)

예: LilyGO T-Embed SI4732 (SPI 패널).

```js
// src/boards/lilygo.js
export default {
  id: 'lilygo-tembed',
  name: 'LilyGO T-Embed SI4732',
  chip: 'esp32s3',
  pinmap: {
    lcd: { bus: 'spi', sclk: 12, mosi: 11, dc: 13, cs: 10, rst: 9, bl: 15 },
    i2c: { sda: 18, scl: 8, addr: 0x11, reset: 16 },
    power: { radioEn: 46, ampEn: -1, mute: 17, vbatAdc: 4 },
    encoder: { a: 2, b: 1, btn: 0 },
    audio: { mode: 'analog', tap: null, micAdc: -1, bck: -1, ws: -1, din: -1 },
  },
  parts: {
    display: { driver: 'st7789', bus: 'spi', width: 320, height: 170 },
    radio: { driver: 'si4732' },
    wireless: { wifi: true, ble: true },
  },
};
```

체크리스트:

1. `chip`은 `src/chips/<id>/profile.js`의 id와 같아야 합니다.
2. `parts.display.bus = 'i80'`은 칩 `caps.parallelLcd`가 참일 때만 허용됩니다.
3. 핀 번호 `-1`은 "배선 없음"입니다. 오디오는 `mode: 'analog' | 'i2s' | 'adc' | 'none'`.
4. `src/peripherals/pinmap.js`의 `ATS_PRESETS`에 UI 프리셋을 추가하면 사용자가
   화면에서 바로 고를 수 있습니다.

## 2. 새 칩 추가 (ESP32-S3 → ESP32-S2/C3 …)

`src/chips/<id>/profile.js`가 제공해야 하는 것:

```js
export default {
  id: 'esp32s2',
  name: 'ESP32-S2',
  cores: 1,
  caps: { parallelLcd: false, psram: true, usbOtg: true },
  mem: {
    DRAM_BASE: 0x3FFB0000, DRAM_SIZE: 0x50000,
    IRAM_BASE: 0x40020000, IRAM_SIZE: 0x40000,
    ROM_BASE: 0x40000000, ROM_SIZE: 0x40000,
    DROM_BASE: 0x3F000000, IROM_BASE: 0x40080000,
    PSRAM_BASE: 0x3F500000, PSRAM_SIZE: 8 * 1024 * 1024,
    RTC_SLOW: 0x50000000, RTC_SLOW_SIZE: 0x2000,
    ROM_DATA: 0x3FF00000, ROM_DATA_SIZE: 0x20000,
  },
  peripherals: { UART0: 0x60000000, SPI1: 0x60003000, /* … */ },
  romTable: new Map([/* 주소 → 이름 */]),
};
```

체크리스트:

1. **주소 맵**이 다르면 `sramOffset()`·`_flashRead()`가 그대로 동작하도록 `mem`만
   맞춰 주면 됩니다(하드코딩된 상수는 `ESP32S3_MAP` 하나뿐).
2. **코어 수**가 1이면 `cpu1` 관련 코드는 자동으로 건너뜁니다(`cores` 참조).
3. **주변장치 베이스**가 다르면 `_installMmio()`가 프로필의 주소로 등록합니다.
4. ROM 심볼 테이블(`rom-table.js`)은 ESP-IDF의 `esp32*.rom*.ld`에서 뽑습니다.
   없으면 HLE 스텁이 없어 ROM 코드를 실제로 실행해야 합니다.
5. `tests/profiles.mjs`에 새 칩/보드 조합을 추가합니다.

## 3. 계약(테스트가 검사하는 것)

- 보드가 선언한 부품만 생성된다(모르는 드라이버는 throw).
- 칩 `caps`에 없는 버스(예: 병렬 LCD)를 보드가 쓰면 throw.
- 핀맵 경로(`lcd.d0` … `encoder.btn`)가 모두 존재하고 숫자다.
- 기본 프리셋이 실제 ATS-Mini V4 배선과 일치한다.

## 4. 새 주변장치 모델 추가

1. `src/peripherals/<name>.js`에 클래스 작성. 생성자 인자로 필요한 핀/버스를 받고,
   MMIO가 필요하면 `read(o)`/`write(o, v)`를 노출합니다.
2. `esp32s3.js`의 `_installMmio()`에 `this.mmio.set(base >>> 12, { read, write })`.
3. 보드 프로필 `parts`에 드라이버 이름을 추가하고 `_makeBoardParts()`에 분기.
4. 테스트: 최소 시나리오 1개(레지스터 몇 개 write → 기대 상태)를 추가.

## 5. 디버깅 팁

- 실기 펌웨어가 어디서 멈추는지: `node tests/real-firmware-boot.mjs app.bin 30000000`
  — 마일스톤 표(PSRAM → 듀얼코어 → heap_init → app_main)와 UART, PC, 마지막 명령을 봅니다.
- 특정 PC에서 레지스터를 보려면 새 스크립트에서 `cpu.step`을 감싸 `cpu.pc === 0x…`일 때
  `cpu.ar(n)`을 출력하면 됩니다.
- 디코드가 의심되면 `/workspace/tools/xtensa/bin/xtensa-esp-elf-objdump -D -b binary -m xtensa
  --adjust-vma=0x…` 로 **함수 시작 주소**에서부터 비교하세요(중간 주소부터 뜨면 정렬이 어긋납니다).
  세그먼트는 `parseImage()`의 `segments[i].data`를 파일로 떨궈 주소를 맞춥니다.
- **"하드웨어 비트를 기다리는" 무한 루프**는 `cpu.trace`가 가장 빠릅니다. `beforeStep`을 감싸
  `cpu.insns === N`에서 `cpu.trace = []`를 켜고, 트랩/예산 뒤 같은 PC가 반복되는지 보세요.
  어떤 레지스터를 폴링하는지는 그 직전 `l32r`의 리터럴(예: `0x6000E050`)과 그 주소의 현재 값으로
  판별합니다. 19단계의 아날로그 I²C 상태·온도 센서가 이 방법으로 나왔습니다.
