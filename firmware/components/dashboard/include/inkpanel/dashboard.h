#pragma once

#include "inkpanel/graphics.h"

enum { FORECAST_HOURS = 5 };

typedef struct {
    const char *time; // "13:00", or with a space before the half of the day, "1:00 PM" or "1 PM".
    int temp;
    int wmo;
    bool day;
    int rain_pct; // Probability in percent, -1 if unavailable.
} hour_t;

// All temperatures are in the selected unit. Only the current value uses tenths.
// Times and dates are already local. Strings must remain valid during the call.
typedef struct {
    const char *city;
    const char *date;
    const char *updated;
    int current_tenths;
    int high, low;
    int wmo;
    bool day;
    hour_t hours[FORECAST_HOURS];
    char unit; // 'C', 'F' or 0 for the degree symbol alone
} forecast_t;

// Packed 2-bit pixels, black to white. The display applies theme and rotation.
bool dashboard_render(uint8_t *frame, size_t size, const forecast_t *forecast);
