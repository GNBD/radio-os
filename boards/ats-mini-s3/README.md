# boards/ats-mini-s3

ATS-Mini (ESP32-S3 N16R8) 보드 정보와 **핀맵 기입용 템플릿**.

> **상태: 핀맵 미확정.** 아래 표의 `TBD`는 실물/회로에서 확인한 뒤 채운다.
> 확인 없이 값을 추측해서 채우지 않는다 — 틀린 핀 번호는 부팅 실패나 부품 손상으로 이어진다.

## 보드 스펙 (확인된 것)

| 항목 | 값 |
| --- | --- |
| SoC | ESP32-S3 (Xtensa LX7, dual core) |
| Flash | 16MB |
| PSRAM | 8MB (OPI) |
| 무선 | Wi-Fi 2.4GHz, **BLE 5.0** (클래식 블루투스/A2DP 없음) |
| 라디오 칩 | SI4732 (FM/AM/LW/SW, SSB 패치) |
| USB | 플래싱·시리얼 콘솔용 (USB-시리얼 칩 종류 TBD) |

## 핀맵 템플릿

| 기능 | 신호 | GPIO | 비고 | 상태 |
| --- | --- | --- | --- | --- |
| SI4732 | SDA | TBD | I2C0 | 확인 필요 |
| SI4732 | SCL | TBD | I2C0 | 확인 필요 |
| SI4732 | RESET | TBD | | 확인 필요 |
| SI4732 | INT / GPO1 | TBD | RDS 인터럽트 여부 | 확인 필요 |
| LCD | MOSI | TBD | SPI | 확인 필요 |
| LCD | SCLK | TBD | SPI | 확인 필요 |
| LCD | CS | TBD | | 확인 필요 |
| LCD | DC | TBD | | 확인 필요 |
| LCD | RST | TBD | | 확인 필요 |
| LCD | BL (백라이트) | TBD | PWM 가능 여부 | 확인 필요 |
| 엔코더 | A | TBD | | 확인 필요 |
| 엔코더 | B | TBD | | 확인 필요 |
| 엔코더 | SW (푸시) | TBD | | 확인 필요 |
| 버튼 | KEY1… | TBD | 개수·기능 | 확인 필요 |
| 오디오 | SI4732 LOUT/ROUT → 앰프 | - | 아날로그 직결로 보임 | 확인 필요 |
| 오디오 | ESP32-S3 I2S → 앰프 | TBD | **웹라디오/오디오 디코딩 가능 여부를 가름** | 확인 필요 |
| 전원 | 배터리 전압 감지 | TBD | ADC | 확인 필요 |

### LCD 정보

| 항목 | 값 |
| --- | --- |
| 컨트롤러 | TBD (ST7789 계열로 추정 — **확인 필요**) |
| 해상도 | TBD |
| 색 심도 | TBD |
| 인터페이스 | SPI (TBD) |

## 부팅·플래시 관련

- DBFM(`ats-mini-dualboot`)은 **ESP-IDF 2단계 부트로더 + OTA 슬롯** 구조다.
- NuttX ESP32-S3의 기본(Simple Boot)은 `nuttx.bin`을 **플래시 0x0**에 쓴다 → 기존 부트로더를 덮는다.
- 그래서 1단계 테스트 전에 **16MB 전체 백업**이 필수다 (`scripts/flash.sh backup`).
- 듀얼부트 방식은 아직 미확정이다 → [`../../docs/decisions.md`](../../docs/decisions.md) D5.

## 체크리스트 (실물 확인 시)

- [ ] 플래시 16MB 실제 확인 (`esptool flash_id`)
- [ ] PSRAM 8MB 동작 확인 (OPI 모드)
- [ ] LCD 컨트롤러·해상도
- [ ] SI4732 I2C 주소 스캔 (보통 0x63/0x11 계열 — 실측)
- [ ] 엔코더·버튼 GPIO
- [ ] 오디오 경로 (S3로 들어오는지)
- [ ] USB-시리얼 칩과 드라이버
