# Radio OS — NuttX ESP32-S3 빌드 이미지
#
# 목적: 윈도우(Docker Desktop)에서 NuttX + nuttx-apps를 받아
#       esp32s3-devkit:nsh 의 nuttx.bin 까지 빌드할 수 있는 최소 환경.
#
# 사용법은 docs/build-windows.md 참고. 요약:
#   docker build -t radio-os-build .
#   docker run --rm -it -v "%cd%":/work radio-os-build
#   (컨테이너 안) bash scripts/setup-wsl.sh && bash scripts/build.sh

FROM ubuntu:22.04

ARG DEBIAN_FRONTEND=noninteractive

# NuttX 공식 "Linux (debian based)" 필수 패키지 목록 기준.
# menuconfig는 kconfig-frontends 대신 NuttX가 기본 지원하는 kconfiglib(python3-kconfiglib)을 쓴다.
RUN apt-get update && apt-get install -y --no-install-recommends \
        bison \
        flex \
        gettext \
        texinfo \
        libncurses5-dev \
        libncursesw5-dev \
        xxd \
        git \
        gperf \
        automake \
        libtool \
        pkg-config \
        build-essential \
        genromfs \
        libgmp-dev \
        libmpc-dev \
        libmpfr-dev \
        libisl-dev \
        binutils-dev \
        libelf-dev \
        libexpat1-dev \
        gcc-multilib \
        g++-multilib \
        picocom \
        u-boot-tools \
        util-linux \
        ca-certificates \
        curl \
        xz-utils \
        python3 \
        python3-pip \
        python3-kconfiglib \
        vim \
        less \
    && rm -rf /var/lib/apt/lists/*

# Espressif xtensa 툴체인. NuttX 문서/CI가 쓰는 버전(xtensa-esp-elf, GCC 14.2.0)을 기본값으로 둔다.
# NuttX 쪽 요구가 바뀌면 아래 두 ARG만 고친다. (릴리스 목록: https://github.com/espressif/crosstool-NG/releases)
ARG TOOLCHAIN_TAG=esp-14.2.0_20241119
ARG TOOLCHAIN_TARBALL=xtensa-esp-elf-14.2.0_20241119-x86_64-linux-gnu.tar.xz

RUN mkdir -p /opt/toolchain/xtensa-esp-elf \
    && curl -fsSL "https://github.com/espressif/crosstool-NG/releases/download/${TOOLCHAIN_TAG}/${TOOLCHAIN_TARBALL}" \
       | tar -C /opt/toolchain/xtensa-esp-elf --strip-components 1 -xJ \
    && /opt/toolchain/xtensa-esp-elf/bin/xtensa-esp-elf-gcc --version | head -1

ENV PATH=/opt/toolchain/xtensa-esp-elf/bin:$PATH
ENV XTENSA_ESP_ELF=/opt/toolchain/xtensa-esp-elf

# 이미지 생성/플래싱용. 윈도우 네이티브에서 굽는 경우엔 없어도 된다.
RUN python3 -m pip install --no-cache-dir "esptool>=4.8.1"

WORKDIR /work

# 레포지토리를 볼륨으로 마운트해서 쓰는 것을 전제로 한다.
CMD ["/bin/bash"]
