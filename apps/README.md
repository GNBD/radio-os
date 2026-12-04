# apps/

NuttX **빌트인 앱** 스켈레톤 모음. 각 폴더는 nuttx-apps 의 일반적인 앱 레이아웃을 따른다.

```
<app>/
├─ Makefile     include $(APPDIR)/Make.defs ... include $(APPDIR)/Application.mk
├─ Kconfig      CONFIG_RADIOOS_<APP> 옵션
└─ <app>_main.c main() 스텁 (TODO)
```

## 지금 상태

- **빌드에 등록되어 있지 않다.** `make menuconfig`에 이 앱들이 보이지 않고, 빌드에도 안 들어간다.
- 소스는 `TODO` 스텁이라 컴파일은 되지만 아무 동작도 하지 않는다.
- `scripts/setup-wsl.sh`가 이 `apps/` 폴더를 `~/nuttx-workspace/apps/radio-os/apps`로 링크만 해 둔다.

## 빌드에 넣는 순서 (2단계 작업)

1. `nuttx-apps` 트리에 이 앱들을 추가한다 (예: `apps/radio-os/` 아래에 Kconfig와 Makefile을 두고
   `apps/Kconfig`에서 `source` 한다).
2. `menuconfig`에서 `CONFIG_RADIOOS_RADIOD` 같은 옵션을 켠다.
3. 빌드 후 `nsh>`에서 `radiod`, `launcher` 처럼 프로그램 이름으로 실행되는지 확인한다.

정확한 등록 방법은 그때 실제 nuttx-apps 트리 구조를 보고 확정한다 — 지금 문서에 추측으로
경로를 못 박지 않는다.

## 앱 목록

| 앱 | 역할 | 단계 |
| --- | --- | --- |
| `radiod` | SI4732를 붙들고 주파수·모드·볼륨·RDS 상태를 유지하는 데몬 | 3 |
| `launcher` | LVGL 홈 화면 (아이콘·상태바·테마 적용) | 2 |
| `bsod` | 패닉/크래시 시 블루스크린 | 2 |
| `wasm_runner` | LittleFS의 `.wasm` 앱을 WAMR로 실행 | 3 |
