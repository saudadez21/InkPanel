#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "inkpanel/dashboard.h"

#define WEATHER_URL_SIZE 576
#define WEATHER_BODY_SIZE 8192

typedef struct {
    char name[64];
    double latitude, longitude;
    char timezone[48];
} weather_location_t;

extern const weather_location_t WEATHER_NEW_YORK;

typedef enum { DATE_DAY_MONTH, DATE_MONTH_DAY, DATE_ISO } date_style_t;

typedef struct {
    bool fahrenheit;
    bool clock_12h;
    date_style_t date_style;
} weather_preferences_t;

// One complete observation in UTC and tenths of a degree Celsius. No JSON pointers.
typedef struct {
    weather_location_t location;
    int64_t updated;
    int utc_offset;
    int current, high, low, wmo;
    bool day;
    struct {
        int64_t time;
        int temp, wmo;
        int rain; // Precipitation probability in percent, or -1 if unavailable.
        bool day;
    } hours[FORECAST_HOURS];
} weather_t;

// Keep this object in place while using its forecast. It owns the label buffers.
typedef struct {
    forecast_t forecast;
    char city[64], date[24], updated[12], hours[FORECAST_HOURS][12];
} weather_view_t;

// A 3-hour fetch interval can miss a cycle without losing the previous reading.
enum { WEATHER_CACHE_SECONDS = 6 * 3600 };

static inline bool weather_current(int64_t updated, int64_t now)
{
    return updated > 0 && updated <= now && now - updated < WEATHER_CACHE_SECONDS;
}

weather_t weather_sample(void);
bool weather_same_place(const weather_location_t *a, const weather_location_t *b);
bool weather_url(char *url, size_t size, const weather_location_t *location);
bool weather_accept(weather_t *last, const weather_location_t *location, const char *json, int64_t received);
bool weather_view(weather_view_t *view, const weather_t *last, weather_preferences_t prefs);

// Synchronous HTTPS. Call from a worker after connecting and synchronizing UTC.
// Returns NULL on success or a fixed diagnostic code.
const char *weather_fetch(weather_t *last, const weather_location_t *location);
