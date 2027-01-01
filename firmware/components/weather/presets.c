#include "inkpanel/weather.h"

#include <string.h>

const weather_location_t WEATHER_NEW_YORK = {"New York", 40.7128, -74.0060, "America/New_York"};

bool weather_same_place(const weather_location_t *a, const weather_location_t *b)
{
    return a->latitude == b->latitude && a->longitude == b->longitude && !strcmp(a->timezone, b->timezone);
}

// Fictional forecast for all previews. The fixed date keeps the sample reproducible.
weather_t weather_sample(void)
{
    const int64_t morning = 1717246800; // Saturday, June 1 at 09:00 EDT
    return (weather_t){
        .location = WEATHER_NEW_YORK,
        .updated = morning,
        .utc_offset = -4 * 3600,
        .current = 185,
        .high = 240,
        .low = 120,
        .day = true,
        .wmo = 2,
        .hours = {{morning + 3600, 200, 0, 0, true},
                  {morning + 4 * 3600, 240, 2, 10, true},
                  {morning + 7 * 3600, 210, 61, 65, true},
                  {morning + 10 * 3600, 190, 3, 20, true},
                  {morning + 13 * 3600, 160, 0, 0, false}},
    };
}
