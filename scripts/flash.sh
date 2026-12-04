#!/usr/bin/env bash
# Radio OS — ESP32-S3 플래싱 도우미 (esptool)
#
# 사용
#   bash scripts/flash.sh backup            # 플래시 전체(16MB) 백업 — 반드시 먼저!
#   bash scripts/flash.sh write             # nuttx.bin 을 0x0 에 쓰기
#   bash scripts/flash.sh erase             # 전체 지우기 (복구 수단 없으면 하지 말 것)
#   bash scripts/flash.sh monitor           # 115200bps 시리얼 콘솔 (picocom)
#
# 환경변수
#   ESPTOOL_PORT   예: /dev/ttyACM0  또는  COM5   (필수)
#   ESPTOOL_BAUD   921600 / 460800 / 115200 (기본 460800)
#   BIN            기본 $NUTTX_DIR/nuttx.bin
#   BACKUP_DIR     기본 <repo>/backup

set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

CMD="${1:-help}"
PORT="${ESPTOOL_PORT:-}"
BAUD="${ESPTOOL_BAUD:-460800}"
BIN="${BIN:-${NUTTX_DIR:-$HOME/nuttx-workspace/nuttx}/nuttx.bin}"
BACKUP_DIR="${BACKUP_DIR:-$REPO_DIR/backup}"

esptool() { python3 -m esptool --chip esp32s3 "$@"; }

need_port() {
  [ -n "$PORT" ] || { echo "ESPTOOL_PORT 를 지정하세요 (예: ESPTOOL_PORT=/dev/ttyACM0, 윈도우는 COM5)"; exit 1; }
}

case "$CMD" in
  backup)
    need_port
    mkdir -p "$BACKUP_DIR"
    OUT="$BACKUP_DIR/ats-mini-original-$(date +%Y%m%d-%H%M%S).bin"
    echo "플래시 전체(16MB)를 읽습니다 → $OUT  (몇 분 걸립니다)"
    esptool -p "$PORT" -b "$BAUD" read_flash 0x0 0x1000000 "$OUT"
    echo "완료. 이 파일이 있으면 원래 펌웨어로 되돌릴 수 있습니다."
    ;;

  write)
    need_port
    [ -f "$BIN" ] || { echo "nuttx.bin 이 없습니다: $BIN  (scripts/build.sh 먼저)"; exit 1; }
    cat <<'EOF'
주의: NuttX simple boot 는 nuttx.bin 을 플래시 0x0 에 씁니다.
      ESP-IDF 2nd-stage 부트로더(그리고 DBFM)가 덮어써집니다.
      scripts/flash.sh backup 으로 전체 백업을 먼저 떠 두세요.
EOF
    esptool -p "$PORT" -b "$BAUD" write_flash -fs detect -fm dio -ff 40m 0x0 "$BIN"
    echo "완료. 115200bps 로 시리얼 콘솔을 열어 'nsh>' 를 확인하세요."
    ;;

  erase)
    need_port
    read -r -p "플래시 전체를 지웁니다. 계속하려면 'erase' 입력: " ans
    [ "$ans" = "erase" ] || { echo "취소"; exit 1; }
    esptool -p "$PORT" -b "$BAUD" erase_flash
    ;;

  monitor)
    need_port
    if command -v picocom >/dev/null 2>&1; then
      picocom -b 115200 "$PORT"
    else
      echo "picocom 이 없습니다. 윈도우에서는 'py -m serial.tools.miniterm $PORT 115200' 를 쓰세요."
    fi
    ;;

  *)
    sed -n '2,15p' "$0"
    ;;
esac
