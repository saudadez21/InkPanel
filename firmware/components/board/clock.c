#include "inkpanel/clock.h"

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

// On ESP32-C6 the RTOS tick uses a different counter from esp_timer. Match the
// clock used by task waits and BOOT sampling, including across a tick wrap.
int64_t inkpanel_millis(void)
{
    _Static_assert(sizeof(TickType_t) == 4, "Expected 32-bit FreeRTOS ticks");
    TimeOut_t sample;
    vTaskSetTimeOutState(&sample);
    uint64_t ticks = ((uint64_t)sample.xOverflowCount << 32) | sample.xTimeOnEntering;
    return (int64_t)(ticks * 1000 / configTICK_RATE_HZ);
}
