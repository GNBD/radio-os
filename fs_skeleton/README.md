# fs_skeleton — LittleFS 초기 파일

기기에서 `/mnt/lfs`로 마운트되는 LittleFS에 그대로 넣는 초기 파일 모음.

> **상태: 스키마 초안.** 이 저장소의 어떤 코드도 아직 이 파일을 읽지 않는다.
> `theme_mgr`(테마 로더)는 2단계에서 만들고, 그때 이 스키마를 확정한다.

## 목표 배치

| 이 폴더 | 기기 경로 | 내용 |
| --- | --- | --- |
| `theme.json` | `/mnt/lfs/theme.json` | 활성 테마 (색·폰트·레이아웃) |
| (예정) `settings.json` | `/mnt/lfs/settings.json` | 볼륨·밝기·부팅 앱 등 기기 설정 |
| (예정) `radio.json` | `/mnt/lfs/radio.json` | 마지막 주파수·밴드·모드·프리셋 |
| (예정) `apps/` | `/mnt/lfs/apps/` | 사용자 앱 `.wasm` + 매니페스트 |

`settings.json`·`radio.json`·앱 매니페스트는 형식이 정해지면 이 폴더에 예시를 추가한다.

## theme.json 필드

| 필드 | 의미 |
| --- | --- |
| `schema_version` | 스키마 버전. 형식이 바뀌면 올린다 |
| `name` | 테마 이름 (설정 화면에 표시) |
| `colors.*` | `#RRGGBB` 색상. `bsod_*`는 블루스크린 전용 |
| `fonts.*` | LVGL 폰트 이름 (`montserrat_16` 등). 커스텀 폰트는 빌드 시 포함 필요 |
| `fonts.line_height` | 줄 높이 배율 |
| `layout.home_columns` | 홈 아이콘 그리드 열 수 |
| `layout.home_icon_size` | 아이콘 한 변 픽셀 |
| `layout.corner_radius` | 카드 모서리 반경 |
| `layout.status_bar` | 상태바 표시 여부 |
| `layout.clock_24h` | 24시간 표기 |
| `behavior.boot_app` | 부팅 후 자동 실행할 앱 경로 (`null`이면 런처만) |
| `behavior.button_long_press_ms` | 길게 누르기 판정 시간 |

## 사용자 커스터마이징 흐름 (목표)

1. 사용자가 `theme.json`을 고친다 (폰에서 BLE/웹 파일 전송, 또는 셸).
2. 런처가 다시 읽어 화면에 적용한다. **펌웨어 재빌드는 없다.**
3. 잘못된 값이면 기본 테마로 되돌아가고 BSOD 대신 알림만 띄운다. (검증 규칙은 2단계)

## 초기 반입 방법 (미정)

지금은 위 파일을 LittleFS 이미지에 넣어 굽는 방법과, 첫 부팅 때 코드가 기본값으로
생성하는 방법 중 하나를 2단계에서 고른다.
