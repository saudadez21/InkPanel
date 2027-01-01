#pragma once

#include "inkpanel/calendar.h"
#include "inkpanel/display.h"

// Shared by the RAM test, browser and desktop previews.
static inline bool calendar_sample(uint8_t *frame)
{
    calendar_view_t view;
    const calendar_options_t calendar = {.count = 1,
                                         .events = {{.title = "New Year", .date = "2027-01-01", .yearly = true}}};
    int today = calendar_day(1797872400, "America/New_York");
    return calendar_view(&view, today, &calendar) && calendar_render(frame, DISPLAY_GRAY_BYTES, &view);
}
