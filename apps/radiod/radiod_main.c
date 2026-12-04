/****************************************************************************
 * apps/radiod/radiod_main.c
 *
 * Radio OS - radio daemon (scaffold)
 *
 * Planned responsibilities (none implemented yet):
 *   - open /dev/i2c0 and bring up the SI4732 tuner
 *   - own the radio state: frequency, band, modulation, volume, RDS
 *   - restore the last state from /mnt/lfs/radio.json
 *   - serve requests from the launcher and user apps so that audio keeps
 *     playing while other screens are open
 *
 * TODO(3단계): SI4732 드라이버 이식 (miniradio의 si4732.c를 /dev/i2c0 + ioctl로),
 *              앱 <-> radiod 통신 방식 확정 (메시지 큐 / named pipe / ioctl).
 ****************************************************************************/

#include <nuttx/config.h>

#include <stdio.h>
#include <stdlib.h>

int main(int argc, FAR char *argv[])
{
  printf("radiod: scaffold build - no tuner control implemented yet.\n");
  printf("        planned: SI4732 on /dev/i2c0, state kept in /mnt/lfs/radio.json\n");
  return EXIT_SUCCESS;
}
