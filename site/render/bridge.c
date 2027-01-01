#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "calendar_sample.h"
#include "inkpanel/weather.h"
#include "inkpanel/config.h"

// The display and the browser both draw an upright frame with black ink on white.
// Export the same buffer for each call. The caller copies it before rendering again.
static uint8_t frame[DISPLAY_GRAY_BYTES];

// Export string buffers, leaving C structure alignment and padding private.
static weather_location_t place;
char city[sizeof(place.name)], zone[sizeof(place.timezone)], body[WEATHER_BODY_SIZE];

// The browser reads the public defaults once, before using body for weather data.
const char *default_config(void)
{
    panel_config_t cfg;
    config_defaults(&cfg);
    char *settings = config_json(&cfg);
    if (!settings) {
        return NULL;
    }
    int n = snprintf(body, sizeof(body),
                     "{\"panel\":\"%s\",\"images\":[\"empty\",\"empty\",\"empty\",\"empty\"],\"settings\":%s}",
                     config_panel_name(cfg.panel), settings);
    free(settings);
    return n > 0 && (size_t)n < sizeof(body) ? body : NULL;
}

const char *forecast_url(double latitude, double longitude)
{
    static char url[WEATHER_URL_SIZE];
    memcpy(place.name, city, sizeof(city));
    memcpy(place.timezone, zone, sizeof(zone));
    place.latitude = latitude;
    place.longitude = longitude;
    return weather_url(url, sizeof(url), &place) ? url : NULL;
}

const uint8_t *render_weather(unsigned received, bool fahrenheit, bool clock12, unsigned date_style)
{
    weather_t data = {0};
    if (!received) {
        data = weather_sample();
        data.location = place;
    } else if (!weather_accept(&data, &place, body, received)) {
        return NULL;
    }
    weather_preferences_t prefs = {.fahrenheit = fahrenheit, .clock_12h = clock12, .date_style = date_style};
    weather_view_t view;
    if (!weather_view(&view, &data, prefs) || !dashboard_render(frame, sizeof(frame), &view.forecast)) {
        return NULL;
    }
    return frame;
}

const uint8_t *render_calendar(unsigned midnight)
{
    if (!midnight) {
        return calendar_sample(frame) ? frame : NULL;
    }
    panel_config_t cfg;
    config_defaults(&cfg);
    calendar_view_t view;
    if (config_apply(&cfg, body, 0) != ESP_OK || !calendar_view(&view, calendar_day(midnight, "UTC"), &cfg.calendar) ||
        !calendar_render(frame, sizeof(frame), &view)) {
        return NULL;
    }
    return frame;
}
