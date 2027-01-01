#pragma once

#include <stdio.h>
#include <string.h>

#include "inkpanel/weather.h"

static inline const weather_location_t *preset(const char *name)
{
    return strcmp(name, "new-york") == 0 ? &WEATHER_NEW_YORK : NULL;
}

// First line records the request settings and receipt time. The rest is the
// original API response, parsed by exactly the same code as an HTTPS update.
static inline bool snapshot_view(weather_view_t *view, const char *record)
{
    char name[16];
    int fahrenheit, twelve, style;
    long long received;
    const char *json = strchr(record, '\n');
    if (!json || sscanf(record, "%15s %lld %d %d %d", name, &received, &fahrenheit, &twelve, &style) != 5) {
        return false;
    }
    weather_t data = {0};
    weather_preferences_t prefs = {.fahrenheit = fahrenheit, .clock_12h = twelve, .date_style = (date_style_t)style};
    return weather_accept(&data, preset(name), json + 1, received) && weather_view(view, &data, prefs);
}
