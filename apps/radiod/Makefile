############################################################################
# apps/radiod/Makefile
#
# NuttX built-in app skeleton. Build only after this app is registered in a
# nuttx-apps tree (see apps/README.md) and CONFIG_RADIOOS_RADIOD is enabled.
############################################################################

include $(APPDIR)/Make.defs

PROGNAME  = $(CONFIG_RADIOOS_RADIOD_PROGNAME)
PRIORITY  = $(CONFIG_RADIOOS_RADIOD_PRIORITY)
STACKSIZE = $(CONFIG_RADIOOS_RADIOD_STACKSIZE)
MODULE    = $(CONFIG_RADIOOS_RADIOD)

MAINSRC = radiod_main.c

include $(APPDIR)/Application.mk
