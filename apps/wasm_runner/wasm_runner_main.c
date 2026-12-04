/****************************************************************************
 * apps/wasm_runner/wasm_runner_main.c
 *
 * Radio OS - .wasm app runner (scaffold)
 *
 * Planned responsibilities (none implemented yet):
 *   - read a .wasm file from /mnt/lfs/apps (LittleFS)
 *   - instantiate it with WAMR and call its entry point
 *   - expose host functions for radio control (via radiod), display and storage
 *   - isolate failures: a bad app must not take the whole OS down
 *
 * Usage (planned): wasm_runner /mnt/lfs/apps/scanner.wasm
 *
 * TODO(3단계): WAMR을 NuttX에 올리는 구성 확정, 호스트 함수 목록 정의, 실패 시 bsod_show 연결.
 ****************************************************************************/

#include <nuttx/config.h>

#include <stdio.h>
#include <stdlib.h>

int main(int argc, FAR char *argv[])
{
  if (argc > 1)
    {
      printf("wasm_runner: scaffold build - cannot run '%s' yet (WAMR not integrated).\n",
             argv[1]);
    }
  else
    {
      printf("wasm_runner: scaffold build - usage: wasm_runner <file.wasm>\n");
    }

  return EXIT_SUCCESS;
}
