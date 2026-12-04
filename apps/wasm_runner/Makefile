############################################################################
# apps/wasm_runner/Makefile
#
# NuttX built-in app skeleton. Build only after this app is registered in a
# nuttx-apps tree (see apps/README.md) and CONFIG_RADIOOS_WASM_RUNNER is on.
############################################################################

include $(APPDIR)/Make.defs

PROGNAME  = $(CONFIG_RADIOOS_WASM_RUNNER_PROGNAME)
PRIORITY  = $(CONFIG_RADIOOS_WASM_RUNNER_PRIORITY)
STACKSIZE = $(CONFIG_RADIOOS_WASM_RUNNER_STACKSIZE)
MODULE    = $(CONFIG_RADIOOS_WASM_RUNNER)

MAINSRC = wasm_runner_main.c

include $(APPDIR)/Application.mk
