# wasm_runner — WASM 앱 실행기

## 역할

- LittleFS의 `.wasm` 파일(`/mnt/lfs/apps/*.wasm`)을 읽어 **WAMR(WebAssembly Micro Runtime)** 로 실행한다.
- 앱에 라디오 제어·화면·저장 같은 기능을 **호스트 함수**로 노출한다.
  (예: `radio_set_freq`, `display_draw`, `store_get`) — 목록과 형식은 미정.
- 앱이 죽어도 OS 전체가 죽지 않도록 인스턴스 단위로 격리한다. 실패하면 `bsod_show`에 넘긴다.

## 왜 WASM인가

NuttX의 `.elf` 동적 로딩은 ESP32-S3의 IRAM/PSRAM 제약 때문에 다루기 까다롭다.
WASM은 앱을 파일 하나로 두고, 런타임이 메모리·권한을 통제할 수 있어 "SD 대신 LittleFS에
앱을 깔아 실행한다"는 목표에 맞는다. (근거: [`../../docs/decisions.md`](../../docs/decisions.md) D2)

## 지금 상태

`wasm_runner_main.c`는 스텁이다. WAMR을 NuttX에 올리는 방법과 ESP32-S3에서의 실제 성능은
3단계에서 실측한다. **아직 WAMR이 이 저장소에 들어 있지 않다.**

## 열린 질문

- 앱 매니페스트(`apps/*.json`) 형식: 이름·아이콘·필요 권한
- WASM 앱 빌드 툴체인 (clang wasm32 타깃, SDK 헤더 제공 방식)
- 앱 ↔ `radiod` 접근을 호스트 함수로 중계할지, 메시지 큐를 직접 열게 할지
