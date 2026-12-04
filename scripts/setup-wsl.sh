#!/usr/bin/env bash
# Radio OS — NuttX 빌드 환경 세팅 (Windows WSL2 Ubuntu / 리눅스 공용)
#
# 하는 일
#   1) NuttX 공식 문서의 debian 필수 패키지 설치 (sudo 필요)
#   2) Espressif xtensa 툴체인 다운로드 (이미 있으면 건너뜀)
#   3) nuttx / nuttx-apps 클론 (한 번만, 이후엔 git pull)
#   4) env.sh 생성 — 빌드할 때 `source env.sh` 로 PATH 를 잡는다
#
# 사용
#   bash scripts/setup-wsl.sh
#   source ~/nuttx-workspace/env.sh && bash scripts/build.sh
#
# 환경변수로 바꿀 수 있는 것
#   NUTTX_WS          작업 폴더 (기본 ~/nuttx-workspace)
#   NUTTX_BRANCH      nuttx 브랜치 (기본 master, 재현성이 필요하면 releases/12.8 등으로 고정)
#   APPS_BRANCH       nuttx-apps 브랜치 (기본 NUTTX_BRANCH 와 동일 규칙, 아래 참고)
#   TOOLCHAIN_TAG / TOOLCHAIN_TARBALL   툴체인 릴리스 (기본은 NuttX CI가 쓰는 버전)
#   SKIP_APT=1        패키지 설치를 건너뜀
#   JOBS              make -j 값 (기본 nproc)

set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

NUTTX_WS="${NUTTX_WS:-$HOME/nuttx-workspace}"
NUTTX_BRANCH="${NUTTX_BRANCH:-master}"
APPS_BRANCH="${APPS_BRANCH:-master}"
TOOLCHAIN_DIR="${TOOLCHAIN_DIR:-$HOME/toolchains/xtensa-esp-elf}"
TOOLCHAIN_TAG="${TOOLCHAIN_TAG:-esp-14.2.0_20241119}"
TOOLCHAIN_TARBALL="${TOOLCHAIN_TARBALL:-xtensa-esp-elf-14.2.0_20241119-x86_64-linux-gnu.tar.xz}"
JOBS="${JOBS:-$(nproc 2>/dev/null || echo 2)}"

say() { printf '\n==> %s\n' "$*"; }
have() { command -v "$1" >/dev/null 2>&1; }

say "작업 폴더: $NUTTX_WS"
mkdir -p "$NUTTX_WS"

# ---------------------------------------------------------------- 1) 패키지
if [ "${SKIP_APT:-0}" = "1" ]; then
  say "SKIP_APT=1 — 패키지 설치 건너뜀"
elif ! have apt-get; then
  echo "  ! apt-get 이 없어 패키지 설치를 건너뜁니다 (Docker 이미지에서는 이미 설치됨)"
else
  # 컨테이너(root)에서는 sudo 가 없다
  if [ "$(id -u)" = "0" ]; then SUDO=""
  elif have sudo; then SUDO="sudo"
  else SUDO=""; echo "  ! root 도 sudo 도 아니라 패키지 설치가 실패할 수 있습니다"
  fi

  say "NuttX 필수 패키지 설치 (apt) — 암호를 물을 수 있습니다"
  $SUDO apt-get update
  $SUDO apt-get install -y \
    bison flex gettext texinfo libncurses5-dev libncursesw5-dev xxd \
    git gperf automake libtool pkg-config build-essential genromfs \
    libgmp-dev libmpc-dev libmpfr-dev libisl-dev binutils-dev libelf-dev \
    libexpat1-dev gcc-multilib g++-multilib picocom u-boot-tools util-linux \
    ca-certificates curl xz-utils

  # menuconfig 프론트엔드: kconfig-frontends 가 있는 배포판이면 그것, 없으면 kconfiglib
  $SUDO apt-get install -y kconfig-frontends 2>/dev/null || \
    $SUDO apt-get install -y python3-kconfiglib 2>/dev/null || \
    echo "  ! kconfig-frontends/kconfiglib 미설치 — 'make menuconfig' 대신 defconfig 만 쓸 수 있습니다"
fi

# ---------------------------------------------------------------- 2) 툴체인
if have xtensa-esp-elf-gcc; then
  say "툴체인 이미 있음: $(command -v xtensa-esp-elf-gcc)"
else
  say "Espressif 툴체인 다운로드 ($TOOLCHAIN_TAG)"
  mkdir -p "$TOOLCHAIN_DIR"
  curl -fsSL "https://github.com/espressif/crosstool-NG/releases/download/${TOOLCHAIN_TAG}/${TOOLCHAIN_TARBALL}" \
    | tar -C "$TOOLCHAIN_DIR" --strip-components 1 -xJ
  "$TOOLCHAIN_DIR/bin/xtensa-esp-elf-gcc" --version | head -1
fi

# ---------------------------------------------------------------- 3) 소스
clone_or_update() { # $1=url $2=dir $3=branch
  if [ -d "$2/.git" ]; then
    say "이미 있음: $2 (git pull --ff-only)"
    git -C "$2" pull --ff-only || echo "  ! pull 실패 — 로컬 변경이 있는지 확인하세요"
  else
    say "클론: $1 ($3)"
    git clone --depth 1 --branch "$3" "$1" "$2"
  fi
}

clone_or_update https://github.com/apache/nuttx.git      "$NUTTX_WS/nuttx" "$NUTTX_BRANCH"
clone_or_update https://github.com/apache/nuttx-apps.git "$NUTTX_WS/apps"  "$APPS_BRANCH"

# ---------------------------------------------------------------- 3b) 앱 등록
# 이 저장소의 apps/ 를 nuttx-apps 에 링크해서 빌드에 포함시킬 수 있게 한다.
# (실제 빌드 포함은 각 app 의 Kconfig/Makefile 을 nuttx-apps 트리에 등록한 뒤 동작한다 — 2단계 작업)
if [ -d "$REPO_DIR/apps" ]; then
  mkdir -p "$NUTTX_WS/apps/radio-os"
  if [ ! -e "$NUTTX_WS/apps/radio-os/apps" ]; then
    ln -s "$REPO_DIR/apps" "$NUTTX_WS/apps/radio-os/apps"
    say "이 저장소 apps/ 를 $NUTTX_WS/apps/radio-os/apps 로 링크"
  fi
fi

# ---------------------------------------------------------------- 4) env.sh
ENV_FILE="$NUTTX_WS/env.sh"
cat > "$ENV_FILE" <<EOF
# Radio OS 빌드 환경 — 'source $ENV_FILE'
export PATH="$TOOLCHAIN_DIR/bin:\$PATH"
export XTENSA_ESP_ELF="$TOOLCHAIN_DIR"
export NUTTX_WS="$NUTTX_WS"
export NUTTX_DIR="$NUTTX_WS/nuttx"
export APPS_DIR="$NUTTX_WS/apps"
export JOBS="$JOBS"
EOF

say "완료"
cat <<EOF

다음 단계
  source $ENV_FILE
  bash $REPO_DIR/scripts/build.sh

빌드 결과물
  $NUTTX_WS/nuttx/nuttx.bin

플래싱은 docs/build-windows.md 참고 (윈도우 네이티브 esptool 권장)
EOF
