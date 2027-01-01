#undef NDEBUG
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "inkpanel/display.h"
#include "places.h"

static const char *response(void)
{
    static char json[WEATHER_BODY_SIZE];
    assert(fgets(json, sizeof(json), stdin));
    json[strcspn(json, "\r\n")] = 0;
    return json;
}

static void preferences(weather_t *last, weather_view_t *view)
{
    char url[WEATHER_URL_SIZE];
    assert(!weather_url(url, 16, &WEATHER_NEW_YORK));
    assert(weather_url(url, sizeof(url), &WEATHER_NEW_YORK));
    assert(strstr(url, "api.open-meteo.com/v1/forecast?") && strstr(url, "forecast_days=1&"));
    assert(strstr(url, "timeformat=unixtime") && strstr(url, "temperature_unit=celsius"));
    assert(strstr(url, "&current=temperature_2m,weather_code,is_day&"));
    assert(strstr(url, "&hourly=temperature_2m,precipitation_probability,weather_code,is_day&"));
    assert(strstr(url, "&daily=temperature_2m_max,temperature_2m_min"));
    assert(strstr(url, "timezone=America%2FNew_York") && strstr(url, "forecast_hours=16&"));
    weather_location_t custom = {"Custom", -90, -180, "Etc/GMT+5"};
    assert(weather_url(url, sizeof(url), &custom) && strstr(url, "timezone=Etc%2FGMT%2B5"));
    memset(custom.timezone, '+', sizeof(custom.timezone) - 1);
    assert(weather_url(url, sizeof(url), &custom));
    custom.latitude = 91;
    assert(!weather_url(url, sizeof(url), &custom));
    custom = (weather_location_t){"Invalid", 0, 0, "GMT&forecast_days=1"};
    assert(!weather_url(url, sizeof(url), &custom));

    const forecast_t *f = &view->forecast;
    assert(strcmp(f->city, "New York") == 0);
    assert(strcmp(f->date, "Mon 6 July") == 0 && strcmp(f->updated, "11:59") == 0);
    assert(f->unit == 'C' && f->current_tenths == 205 && f->high == 29 && f->low == 18);
    assert(f->wmo == 2 && f->day);
    assert(f->hours[0].temp == -3 && f->hours[0].day && f->hours[0].wmo == 2);
    assert(f->hours[4].temp == 10 && !f->hours[4].day);
    for (int i = 0; i < FORECAST_HOURS; ++i) {
        assert(f->hours[i].rain_pct == 4 * (1 + 3 * i));
    }

    weather_preferences_t prefs = {.fahrenheit = true, .clock_12h = true, .date_style = DATE_MONTH_DAY};
    assert(weather_view(view, last, prefs));
    assert(f->unit == 'F' && f->current_tenths == 689 && f->high == 83 && f->low == 64);
    assert(f->hours[0].temp == 28 && f->hours[4].temp == 49);
    assert(f->hours[2].rain_pct == 28);
    assert(strcmp(f->date, "Mon, July 6") == 0 && strcmp(f->updated, "11:59 AM") == 0);
    assert(strcmp(f->hours[0].time, "12 PM") == 0 && strcmp(f->hours[4].time, "12 AM") == 0);

    assert(weather_accept(last, &PAPERHAVEN, response(), last->updated));
    assert(weather_view(view, last, prefs));
    assert(strcmp(f->city, "Paperhaven") == 0);
    assert(f->unit == 'F' && f->current_tenths == 689);
    // Zones between whole hours keep the minutes in every row.
    last->utc_offset = 20700;
    strcpy(last->location.timezone, "Asia/Kathmandu");
    assert(weather_view(view, last, prefs));
    assert(strcmp(f->updated, "9:44 PM") == 0 && strcmp(f->hours[0].time, "9:45 PM") == 0);
    prefs.date_style = DATE_ISO;
    assert(weather_view(view, last, prefs) && strcmp(f->date, "2026-07-06") == 0);
    prefs.date_style = (date_style_t)(DATE_ISO + 1);
    assert(!weather_view(view, last, prefs));

    weather_t sample = weather_sample();
    assert(weather_view(view, &sample, (weather_preferences_t){0}));
    assert(f->hours[0].rain_pct == 0);
    assert(f->hours[2].rain_pct == 65);
}

int main(int argc, char **argv)
{
    assert(argc == 4);
    int64_t received = strtoll(argv[2], NULL, 10);
    weather_t last = {0};
    weather_view_t view;
    weather_preferences_t defaults = {0};
    weather_location_t place = WEATHER_NEW_YORK;
    size_t length = strlen(argv[3]);
    assert(length < sizeof(place.timezone));
    memcpy(place.timezone, argv[3], length + 1);
    assert(!weather_view(&view, &last, defaults));
    assert(weather_accept(&last, &place, response(), received));
    assert(last.updated == received && weather_view(&view, &last, defaults));
    if (strcmp(argv[1], "clock") == 0) {
        printf("%s %s", view.forecast.date, view.forecast.updated);
        for (int i = 0; i < FORECAST_HOURS; ++i) {
            printf(" %s", view.forecast.hours[i].time);
        }
    } else if (strcmp(argv[1], "precipitation") == 0) {
        for (int i = 0; i < FORECAST_HOURS; ++i) {
            const hour_t *hour = &view.forecast.hours[i];
            assert(hour->rain_pct == last.hours[i].rain);
            printf(" %d", hour->rain_pct);
        }
        uint8_t frame[DISPLAY_GRAY_BYTES];
        assert(dashboard_render(frame, sizeof(frame), &view.forecast));
    } else if (strcmp(argv[1], "reject") == 0) {
        weather_t before;
        memcpy(&before, &last, sizeof(last));
        uint8_t frame[DISPLAY_GRAY_BYTES], retained[DISPLAY_GRAY_BYTES];
        assert(dashboard_render(frame, sizeof(frame), &view.forecast));
        assert(!weather_accept(&last, &PAPERHAVEN, response(), received + 1));
        assert(memcmp(&before, &last, sizeof(last)) == 0);
        assert(weather_view(&view, &last, defaults));
        assert(dashboard_render(retained, sizeof(retained), &view.forecast));
        assert(memcmp(frame, retained, sizeof(frame)) == 0);
    } else {
        assert(strcmp(argv[1], "preferences") == 0);
        preferences(&last, &view);
    }
    return 0;
}
