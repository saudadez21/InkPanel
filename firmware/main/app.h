#pragma once

#include <stdbool.h>

bool app_events_init(void);
// Signal after publishing a state change or queuing a result. Task context only.
void app_wake(void);

// Runs on the ESP-IDF main task after the settings service is ready.
void app_run(const char *hotspot);
