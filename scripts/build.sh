#!/usr/bin/env bash
# Radio OS — NuttX ESP32-S3 빌드 스크립트
#
# 기본값은 NuttX 공식 nsh 예제(esp32s3-devkit:nsh)다.
# ATS-Mini 전용 설정(boards/ats-mini-s3)은 1단계에서 핀맵이 확정된 뒤 추가한다.
#
# 사용
#   source ~/nuttx-workspace/env.sh
#   bash scripts/build.sh                 # configure + make
#   bash scripts/build.sh --distclean     # 처음부터 (make distclean 후 재구성)
#   CONFIG=esp32s3-devkit:nsh_debug bash scripts/build.sh
#
# 환경변수
#   NUTTX_DIR   nuttx 소스 경로 (기본 $HOME/nuttx-workspace/nuttx)
#   CONFIG      configure 대상 (기본 esp32s3-devkit:nsh)
#   JOBS        make -j 값 (기본 nproc)
#   BOOTLOADER=1  'make bootloader' 도 실행 (MCUboot 2nd-stage — 지금 nsh 에는 불필요)

set -euo pipefail

NUTTX_DIR="${NUTTX_DIR:-$HOME/nuttx-workspace/nuttx}"
CONFIG="${CONFIG:-esp32s3-devkit:nsh}"
JOBS="${JOBS:-$(nproc 2>/dev/null || echo 2)}"
DISTCLEAN=0

for arg in "$@"; do
  case "$arg" in
    --distclean) DISTCLEAN=1 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "알 수 없는 옵션: $arg"; exit 2 ;;
  esac
done

say() { printf '\n==> %s\n' "$*"; }

# ---------------------------------------------------------------- 사전 확인
[ -d "$NUTTX_DIR" ] || { echo "nuttx 소스가 없습니다: $NUTTX_DIR\n먼저 scripts/setup-wsl.sh 를 실행하세요."; exit 1; }
[ -d "$NUTTX_DIR/../apps" ] || [ -n "${APPS_DIR:-}" ] || { echo "nuttx-apps 가 없습니다: $NUTTX_DIR/../apps"; exit 1; }
command -v xtensa-esp-elf-gcc >/dev/null 2>&1 || {
  echo "xtensa-esp-elf-gcc 가 PATH 에 없습니다. 'source ~/nuttx-workspace/env.sh' 후 다시 실행하세요."
  exit 1
}

cd "$NUTTX_DIR"

if [ "$DISTCLEAN" = "1" ]; then
  say "make distclean"
  make distclean >/dev/null 2>&1 || true
fi

# ---------------------------------------------------------------- 구성
if [ -f .config ]; then
  say "기존 .config 사용 (새로 구성하려면 --distclean)"
else
  say "configure: $CONFIG"
  ./tools/configure.sh "$CONFIG"
fi

# 이 저장소의 apps/ 를 빌드 트리에 넣을 때 (2단계 이후):
#   nuttx-apps 트리에 등록한 뒤 CONFIG_... 로 켠다. 지금은 nsh 예제 그대로 빌드한다.

# ---------------------------------------------------------------- 빌드
say "make -j$JOBS"
make -j"$JOBS"

if [ "${BOOTLOADER:-0}" = "1" ]; then
  say "make bootloader (MCUboot 2nd-stage)"
  make bootloader
fi

say "산출물"
ls -lh nuttx nuttx.bin 2>/dev/null || true

cat <<EOF

다음 단계
  - 시리얼 콘솔 확인: 115200bps, 8N1
  - 플래싱: docs/build-windows.md
    (NuttX simple boot 는 nuttx.bin 을 플래시 0x0 에 씁니다 — ESP-IDF 부트로더/DBFM 이 지워지니 백업 먼저!)
EOF
