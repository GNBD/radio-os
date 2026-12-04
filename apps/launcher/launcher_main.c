/****************************************************************************
 * apps/launcher/launcher_main.c
 *
 * Radio OS - LVGL home launcher (scaffold)
 *
 * Planned responsibilities (none implemented yet):
 *   - initialise LVGL against the framebuffer display (/dev/fb0)
 *   - load /mnt/lfs/theme.json (via theme_mgr) and apply colours/fonts/layout
 *   - list /mnt/lfs/apps/*.wasm and start the selected app through wasm_runner
 *   - show radio state reported by radiod in the status bar
 *
 * TODO(2단계): LVGL 연결, 화면 구성, 엔코더/버튼 입력(입력 디바이스 등록).
 ****************************************************************************/

#include <nuttx/config.h>

#include <stdio.h>
#include <stdlib.h>

int main(int argc, FAR char *argv[])
{
  printf("launcher: scaffold build - no LVGL screen implemented yet.\n");
  printf("          planned: theme.json -> colours/fonts, apps from /mnt/lfs/apps/*.wasm\n");
  return EXIT_SUCCESS;
}
