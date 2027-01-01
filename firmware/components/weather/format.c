#ifndef _WIN32
#define _POSIX_C_SOURCE 200809L
#endif
#include "inkpanel/weather.h"

#include <math.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

#include "inkpanel/calendar.h"

static const char *const weekdays[] = {"Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"};
static const char *const months[] = {"January", "February", "March",     "April",   "May",      "June",
                                     "July",    "August",   "September", "October", "November", "December"};

static struct tm calendar(int64_t seconds)
{
    time_t t = (time_t)seconds;
    struct tm result = {0};
#ifdef _WIN32
    gmtime_s(&result, &t);
#else
    gmtime_r(&t, &result);
#endif
    return result;
}

static struct tm local_time(const weather_t *data, int64_t seconds)
{
    // Follow a clock change within the forecast. If a country has changed its
    // rules since this firmware was built, keep the offset from the service.
    const char *zone = data->location.timezone;
    int offset = data->utc_offset;
    if (calendar_utc_offset(data->updated, zone, offset) == offset) {
        offset = calendar_utc_offset(seconds, zone, offset);
    }
    return calendar(seconds + offset);
}

static void clock_text(char out[12], struct tm t, bool twelve, bool whole)
{
    // Format without relying on the device locale or a process-wide TZ.
    unsigned hour = t.tm_hour, minute = t.tm_min;
    const char *half = hour < 12 ? "AM" : "PM";
    if (!twelve) {
        snprintf(out, 12, "%02u:%02u", hour % 24, minute % 60);
    } else if (whole) {
        snprintf(out, 12, "%u %s", (hour + 11) % 12 + 1, half);
    } else {
        snprintf(out, 12, "%u:%02u %s", (hour + 11) % 12 + 1, minute % 60, half);
    }
}

static int temperature(int tenths, bool fahrenheit, bool whole)
{
    // Keep the exact fraction until the final rounding, including negative ties.
    int numerator = fahrenheit ? 9 * tenths + 1600 : 5 * tenths;
    return (int)lround(numerator / (whole ? 50.0 : 5.0));
}

bool weather_view(weather_view_t *view, const weather_t *data, weather_preferences_t prefs)
{
    if (!view || !data || !data->updated || (unsigned)prefs.date_style > DATE_ISO) {
        return false;
    }
    struct tm now = local_time(data, data->updated);
    const char *weekday = weekdays[now.tm_wday];
    const char *month = months[now.tm_mon];
    if (prefs.date_style == DATE_ISO) {
        strftime(view->date, sizeof(view->date), "%Y-%m-%d", &now);
    } else if (prefs.date_style == DATE_MONTH_DAY) {
        snprintf(view->date, sizeof(view->date), "%s, %s %d", weekday, month, now.tm_mday);
    } else {
        snprintf(view->date, sizeof(view->date), "%s %d %s", weekday, now.tm_mday, month);
    }
    clock_text(view->updated, now, prefs.clock_12h, false);
    memcpy(view->city, data->location.name, sizeof(view->city));
    bool f = prefs.fahrenheit;
    forecast_t *out = &view->forecast;
    *out = (forecast_t){
        .city = view->city,
        .date = view->date,
        .updated = view->updated,
        .current_tenths = temperature(data->current, f, false),
        .high = temperature(data->high, f, true),
        .low = temperature(data->low, f, true),
        .wmo = data->wmo,
        .day = data->day,
        .unit = f ? 'F' : 'C',
    };
    // Leave out ":00" only if every row can, in zones that are whole hours from UTC.
    struct tm hours[FORECAST_HOURS];
    bool whole = true;
    for (int i = 0; i < FORECAST_HOURS; ++i) {
        hours[i] = local_time(data, data->hours[i].time);
        whole = whole && !hours[i].tm_min;
    }
    for (int i = 0; i < FORECAST_HOURS; ++i) {
        clock_text(view->hours[i], hours[i], prefs.clock_12h, whole);
        out->hours[i] = (hour_t){
            .time = view->hours[i],
            .temp = temperature(data->hours[i].temp, f, true),
            .wmo = data->hours[i].wmo,
            .day = data->hours[i].day,
            .rain_pct = data->hours[i].rain,
        };
    }
    return true;
}
