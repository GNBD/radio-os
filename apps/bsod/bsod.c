/****************************************************************************
 * apps/bsod/bsod.c
 *
 * Radio OS - blue screen of death (scaffold)
 *
 * TODO(2단계):
 *   - LVGL 파란 화면 렌더링 (제목, STOP CODE, APP, MESSAGE, 카운트다운)
 *   - 3초 뒤 재부팅, 버튼 입력 시 안전모드 플래그 기록 후 재부팅
 *   - NuttX fatal exception 훅과 연결 (ESP32-S3에서 실제 훅 확인 후)
 ****************************************************************************/

#include <nuttx/config.h>

#include <stdio.h>

#include "bsod.h"

void bsod_show(const char *stop_code, const char *app, const char *message)
{
  /* Console fallback: works before LVGL exists and when LVGL is dead. */

  fprintf(stderr, "\n");
  fprintf(stderr, ":(  Radio OS에 문제가 발생했습니다\n");
  fprintf(stderr, "    STOP CODE : %s\n", stop_code != NULL ? stop_code : "unknown");
  fprintf(stderr, "    APP       : %s\n", app != NULL ? app : "unknown");
  fprintf(stderr, "    MESSAGE   : %s\n", message != NULL ? message : "unknown");
  fprintf(stderr, "\n");

  /* Nothing else yet: no screen, no reboot timer. */
}
