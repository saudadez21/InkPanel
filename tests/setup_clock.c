#undef NDEBUG
#include <assert.h>
#include <stdint.h>

#include "access.h"
#include "controls.h"

// Model a 100 Hz RTOS tick independent of the counter used by esp_timer.
#define configTICK_RATE_HZ 100
typedef uint32_t TickType_t;
typedef struct {
    int32_t xOverflowCount;
    TickType_t xTimeOnEntering;
} TimeOut_t;
static uint64_t ticks;
static void vTaskSetTimeOutState(TimeOut_t *sample)
{
    sample->xOverflowCount = (int32_t)(ticks >> 32);
    sample->xTimeOnEntering = (uint32_t)ticks;
}
#include "clock.c"

static void exercise(uint64_t start)
{
    ticks = start;
    int64_t entered = inkpanel_millis();
    setup_timer_t ap = {.activity = (uint32_t)entered};
    ticks += 6300;
    int64_t now = inkpanel_millis();
    assert(now == entered + 63000);
    assert(!setup_idle(ap.activity, (uint32_t)now));
    assert(setup_deadline(&ap, now, true) == entered + 300000);

    button_t key = {0};
    bool held;
    for (int i = 0; i < 15; i++, ticks += 2) {
        button_sample(&key, i < 10, (uint32_t)inkpanel_millis());
    }
    assert(button_take(&key, false, &held) == BUTTON_TAP && !held);
    ticks = start + 29999;
    assert(!setup_idle(ap.activity, (uint32_t)inkpanel_millis()));
    ++ticks;
    assert(setup_idle(ap.activity, (uint32_t)inkpanel_millis()));
}

int main(void)
{
    // The captured counter dropped from 471709 to 19622 ms during an open AP.
    assert(!setup_idle(439329, 471709));
    assert(setup_idle(439329, 19622)); // A backwards timestamp would close it early.
    exercise(43933);
    exercise(UINT32_MAX / 10 - 3000); // Millisecond wrap.
    exercise(UINT32_MAX - 3000);      // RTOS tick wrap.
    return 0;
}
