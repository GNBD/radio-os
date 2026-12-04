############################################################################
# apps/launcher/Makefile
#
# NuttX built-in app skeleton. Build only after this app is registered in a
# nuttx-apps tree (see apps/README.md) and CONFIG_RADIOOS_LAUNCHER is enabled.
############################################################################

include $(APPDIR)/Make.defs

PROGNAME  = $(CONFIG_RADIOOS_LAUNCHER_PROGNAME)
PRIORITY  = $(CONFIG_RADIOOS_LAUNCHER_PRIORITY)
STACKSIZE = $(CONFIG_RADIOOS_LAUNCHER_STACKSIZE)
MODULE    = $(CONFIG_RADIOOS_LAUNCHER)

MAINSRC = launcher_main.c

include $(APPDIR)/Application.mk
