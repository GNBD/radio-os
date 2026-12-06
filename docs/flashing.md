# 부트로더 · 파티션 · 앱 플래싱 사용법 (멀티 슬롯)

실기에서 ESP32-S3에 펌웨어를 넣는 방식 그대로, **이미지 세 개를 각자의 오프셋에**
굽고 부팅합니다. 화면의 **가상 플래시 16 MB · 멀티 슬롯** 패널이 이 기능입니다.

## 1. 슬롯과 오프셋

| 슬롯 | 플래시 오프셋 | 파일 예 | 크기 예 |
|---|---|---|---|
| 부트로더 | `0x0` | `bm/ats-mini-bootloader-v4.bin` | 19.5 KB |
| 파티션 테이블 | `0x8000` | `bm/ats-mini-partitions-v4.bin` | 3 KB (0xC00) |
| 앱 | 파티션 테이블의 `factory`/`ota_0` 오프셋 (없으면 `0x10000`) | `GNBD_miniradio_1.2.33_app.bin` | 1.7 MB |
| 추가 데이터 | 사용자가 입력 (예: `0x290000`) | LittleFS 이미지, NVS 덤프 | — |

`앱 오프셋` 칸을 비워 두면 파티션 테이블에서 자동으로 찾습니다. 직접 지정하면 그
값을 씁니다(4 KB 정렬 권장).

## 2. 사용 순서

1. **부트로더** · **파티션 테이블** · **앱** 슬롯에 각각 파일을 고릅니다.
   (추가 데이터가 있으면 오프셋을 입력하고 파일을 고릅니다.)
2. **부팅 방식**을 고릅니다.
   - `자동` — 부트로더가 있으면 2차 부트로더부터, 없으면 앱 직부팅.
   - `앱 직부팅` — 부트로더가 만들어 두는 MMU/세그먼트 상태를 대신 시드하고 앱 entry로 점프.
   - `2차 부트로더(0x0)부터` — 플래시의 부트로더를 RAM에 적재해 실제 부트로더 코드를 실행.
3. **플래시 후 부팅** — 슬롯이 기록되고, 플래시 맵이 오프셋/크기 비율로 표시됩니다.
4. **칩 지우기** — 16 MB 전체를 `0xFF`로(슬롯 목록도 비움).

## 3. 합쳐진 공장 이미지(merged)

`esptool.py merge_bin` 결과나 배포용 `*_merged.bin`은 파일 하나에 부트로더(`0x0`) +
파티션 테이블(`0x8000`) + 앱이 들어 있습니다.

- 기기 아래 **드롭 영역**에 떨어뜨리면 자동으로 `merged`로 인식해 한 번에 굽고,
  파티션 테이블에서 앱 파티션을 찾아 부팅합니다.
- **앱 슬롯**에 merged 파일을 넣어도 자동으로 알아채고 "factory (merged) 이미지로
  기록했습니다"라고 알려 줍니다.
- 앱 이미지(`0xE9`) 하나만 있는 파일은 앱 슬롯으로 들어갑니다. **오프셋을 비우거나 `0x0`을 적으면
  `0x10000`**(모든 ESP-IDF 파티션 테이블의 `factory`)에 자동으로 놓고, 화면이 그 사실을 알려 줍니다.
  `0x0`은 부트로더 자리라 앱을 둘 수 없습니다. 다른 오프셋을 쓰려면 `0x20000`처럼 적으세요.

## 4. API (스크립트/테스트에서)

```js
import { ESP32S3 } from './src/soc/esp32s3.js';

const soc = new ESP32S3({});
const report = soc.loadFlashSlots({
  bootloader,                       // Uint8Array | undefined
  partitions,                       // Uint8Array | undefined
  app,                              // Uint8Array | undefined
  appOffset: 0x20000,               // 생략 시 파티션 테이블 / 0x10000
  extra: [{ offset: 0x290000, bytes: littlefs }],
  boot: 'auto',                     // 'auto' | 'bootloader' | 'app'
});
// report = {
//   boot: 'bootloader' | 'app',
//   slots: [{ name, offset, size }, …],
//   appOffset, selected, partitions,
//   images: [ …파싱된 ESP 이미지 ],
//   warning?, bootloader?: { entry, segments }
// }
soc.run(10_000_000);
```

## 5. 부팅 경로별로 실제로 실행되는 것

**앱 직부팅** — MMU/세그먼트 시드 후 앱 entry. 4~5단계 실기 추적이 쓰는 경로이며,
`GNBD_miniradio_1.2.33_app.bin` 기준 `heap_init`의 4개 힙 영역까지 도달합니다.

**2차 부트로더부터** — 플래시 `0x0`의 부트로더를 RAM에 올려 실행합니다. 부트로더가
플래시를 탐지(JEDEC ID `0x9F`, SFDP `0x5A`)하고 파티션 테이블을 읽는 것까지 실제
코드로 진행합니다. 현재는 칩 ID를 읽는 지점의 모델이 비어 있어
`E (0) boot_comm: mismatch chip ID, expected 9, found 0`에서 멈춥니다(문서화된 한계).

## 6. 주의

- 16 MB를 넘는 배치는 `loadFlashSlots()`가 오프셋+크기를 검사해 거부합니다.
- 부트로더 없이 `boot: 'bootloader'`를 고르면 "flash 0x0 does not hold an ESP image"
  경고와 함께 부팅하지 않습니다.
- 가상 플래시는 **메모리 안에만** 있습니다. 새로고침하면 사라집니다(파일은 다시 고르면 됨).
