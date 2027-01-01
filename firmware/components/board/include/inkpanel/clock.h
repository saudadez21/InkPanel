#pragma once

#include <stdint.h>

// Task context only. Use this clock for elapsed time and deadlines, not calendar dates.
int64_t inkpanel_millis(void);
