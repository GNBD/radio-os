# 윈도우에서 빌드하고 `nsh>` 띄우기

목표: 윈도우 PC에서 `.bin`을 빌드 → USB로 구움 → 115200bps 시리얼 콘솔에서 `nsh>` 확인.
**1단계(로드맵) 검증 절차**와 같은 내용이다.

> ⚠️ **먼저 읽기 — 되돌릴 수 있는 상태로 시작**
> NuttX ESP32-S3의 기본 부팅(Simple Boot)은 `nuttx.bin`을 플래시 **0x0000**에 씁니다.
> 보드에 들어 있는 ESP-IDF 2단계 부트로더와 그것이 관리하던 DBFM이 **덮어써집니다.**
> 그래서 순서는 반드시 **① 전체 플래시 백업 → ② 굽기 → ③ 시리얼 확인**입니다.
> 원래대로 돌리려면 `ats-mini-dualboot` 릴리스의 복구 이미지/웹 플래셔를 씁니다
> (그 저장소 README의 절차를 따르세요 — 이 문서는 복구 절차를 대신하지 않습니다).
> 여유가 있으면 **ATS-Mini 대신 여분의 ESP32-S3 개발보드(DevKitC-1)에서 먼저** 해 보는 것이 안전합니다.

## 0. 준비물

- ESP32-S3 보드 (ATS-Mini N16R8 또는 esp32s3-devkit 계열)
- **데이터가 되는** USB-C 케이블 (충전 전용 케이블이면 포트가 안 잡힌다)
- 윈도우 10/11 + PowerShell
- 빌드 쪽: **WSL2 Ubuntu** 또는 **Docker Desktop** 중 하나
- 시리얼 터미널: PuTTY, Tera Term, 또는 Python `pyserial`의 `miniterm`

USB-시리얼 칩(CH340/CP210x/FTDI 등) 드라이버가 없으면 장치 관리자에 `알 수 없는 장치`로 뜬다.
보드에 맞는 드라이버를 먼저 설치한다.

---

## 1-A. WSL2로 빌드 (권장)

```powershell
wsl --install -d Ubuntu        # 이미 있으면 건너뜀
```

Ubuntu를 열고:

```bash
# 저장소 위치로 이동 (예: /mnt/c/Users/<이름>/radio-os)
cd /mnt/c/Users/<이름>/radio-os
bash scripts/setup-wsl.sh
source ~/nuttx-workspace/env.sh
bash scripts/build.sh
```

`setup-wsl.sh`가 하는 일: apt 패키지 설치 → Espressif 툴체인(`xtensa-esp-elf`) 다운로드 →
`nuttx` + `nuttx-apps` 클론 → `~/nuttx-workspace/env.sh` 생성.
`build.sh`는 `esp32s3-devkit:nsh`로 구성하고 `nuttx.bin`까지 빌드한다.

결과물: `~/nuttx-workspace/nuttx/nuttx.bin` (윈도우에서는 `\\wsl$\Ubuntu\home\<사용자>\nuttx-workspace\nuttx\nuttx.bin`)

## 1-B. Docker Desktop으로 빌드

```powershell
cd C:\Users\<이름>\radio-os
docker build -t radio-os-build .
docker run --rm -it -v "${PWD}:/work" -v "${PWD}\out:/out" radio-os-build
```

컨테이너 안에서 (산출물이 사라지지 않도록 작업 폴더를 마운트된 `/out` 으로 지정):

```bash
NUTTX_WS=/out/nuttx-workspace SKIP_APT=1 bash scripts/setup-wsl.sh
source /out/nuttx-workspace/env.sh
NUTTX_DIR=/out/nuttx-workspace/nuttx bash scripts/build.sh
exit
```

결과물은 저장소의 `out/nuttx-workspace/nuttx/nuttx.bin` (`.gitignore`에 `/out/` 이 들어 있다).

> Docker로 빌드했는데 `xtensa-esp-elf-gcc not found`가 나오면 컨테이너를 다시 띄운 뒤
> `which xtensa-esp-elf-gcc`로 확인한다 (Dockerfile에서 PATH를 잡아 둔다).

---

## 2. 플래시 백업 (윈도우 네이티브, 필수)

WSL의 USB 패스스루(`usbipd-win`)는 설정이 번거롭기 때문에 **굽는 것은 윈도우에서** 한다.

```powershell
py -m pip install "esptool>=4.8.1"
```

COM 포트 확인 (장치 관리자 → 포트(COM & LPT), 예: `COM5`). 그다음 16MB 전체를 백업:

```powershell
py -m esptool --chip esp32s3 -p COM5 -b 460800 read_flash 0 0x1000000 ats-mini-original-16mb.bin
```

- 16MB를 읽으므로 몇 분 걸린다. **이 파일을 지우지 말 것.**
- `Failed to connect`가 뜨면 보드를 플래시 모드로: **BOOT 버튼을 누른 채 RESET을 짧게 누르고,
  BOOT을 뗀다.** (보드에 따라 버튼 이름/위치가 다르다)

## 3. 굽기

`nuttx.bin`을 윈도우 쪽으로 복사한 뒤:

```powershell
py -m esptool --chip esp32s3 -p COM5 -b 460800 write_flash -fs detect -fm dio -ff 40m 0x0 nuttx.bin
```

`0x0`이 핵심이다. NuttX simple boot 이미지는 ROM 부트로더가 0x0에서 바로 읽는다.

성공하면 `Hash of data verified.` → `Hard resetting via RTS pin...` 이 나온다.

## 4. 시리얼 콘솔 확인 (115200bps)

```powershell
py -m serial.tools.miniterm COM5 115200
```

또는 PuTTY: `Serial`, `COM5`, `Speed 115200`, `8N1`, Flow control `None`.

기대 출력:

```
NuttShell (NSH) NuttX-12.x.x
nsh>
```

확인해 볼 것:

```
nsh> uname -a
nsh> ls /dev
nsh> free
nsh> help
```

`uname -a`에 `xtensa esp32s3-devkit`이 보이면 1단계 성공이다.

## 5. 안 되면

| 증상 | 확인 |
| --- | --- |
| 포트가 안 보임 | 데이터 케이블인지, USB-시리얼 드라이버 설치, 다른 USB 포트 |
| `Failed to connect to ESP32-S3` | BOOT+RESET으로 플래시 모드, 보레이트 낮추기(`-b 115200`) |
| 부팅 로그가 깨져 보임 | 보레이트 115200 확인, `-fm dio -ff 40m` 유지 |
| 계속 리셋 반복 | 이미지가 0x0에 제대로 안 써졌을 수 있음 → `erase_flash` 후 다시 write (백업 확인 후) |
| `make`에서 툴체인 못 찾음 | `source ~/nuttx-workspace/env.sh` 했는지, `which xtensa-esp-elf-gcc` |
| `make menuconfig` 안 열림 | `kconfig-frontends` 또는 `python3-kconfiglib` 설치 여부 |
| 빌드는 되는데 `nuttx.bin` 없음 | `esptool` 설치 여부 (`python3 -m esptool version`) |

## 6. DBFM 듀얼부트는 아직 미확정

위 절차는 **0x0에 단독으로 굽는** 테스트다. DBFM OTA 슬롯에 NuttX를 넣어 기존 펌웨어와
번갈아 부팅하는 것은 아직 검증되지 않았다 — NuttX 기본 산출물은 ESP-IDF 앱 이미지가 아니라서
그대로 슬롯에 넣는 방식이 성립하지 않는다. 자세한 내용과 확인 순서는
[`decisions.md`](decisions.md)의 **D5** 참고.
