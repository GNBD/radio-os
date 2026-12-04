/****************************************************************************
 * apps/bsod/bsod.h
 *
 * Radio OS - blue screen of death (scaffold)
 ****************************************************************************/

#ifndef __APPS_BSOD_BSOD_H
#define __APPS_BSOD_BSOD_H

#include <nuttx/config.h>

#ifdef __cplusplus
extern "C"
{
#endif

/* Show the blue screen for a fatal failure.
 *
 * stop_code : short code, e.g. "0x0000000F" (caller defines the meaning)
 * app       : failing app name, e.g. "wasm_runner / scanner.wasm"
 * message   : one-line human readable reason
 *
 * Never returns when the reboot action is implemented; until then it only
 * prints to the console so that the call site can be wired up early.
 */

void bsod_show(const char *stop_code, const char *app, const char *message);

#ifdef __cplusplus
}
#endif

#endif /* __APPS_BSOD_BSOD_H */
