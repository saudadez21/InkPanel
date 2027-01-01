#include "inkpanel/weather.h"

#include <math.h>
#include <stdio.h>
#include <string.h>

#include "cJSON.h"

static bool valid_location(const weather_location_t *place)
{
    if (!place || !place->name[0] || !memchr(place->name, 0, sizeof(place->name)) || !place->timezone[0] ||
        !memchr(place->timezone, 0, sizeof(place->timezone)) || !(fabs(place->latitude) <= 90) ||
        !(fabs(place->longitude) <= 180)) {
        return false;
    }
    const char *allowed = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789/_+-";
    return place->timezone[strspn(place->timezone, allowed)] == 0;
}

bool weather_url(char *url, size_t size, const weather_location_t *place)
{
    if (!url || !size || !valid_location(place)) {
        return false;
    }
    // Keep an IANA name (including Etc/GMT+5) in one query parameter.
    char zone[3 * sizeof(place->timezone)];
    char *dst = zone;
    for (const char *s = place->timezone; *s; ++s) {
        if (*s == '/' || *s == '+') {
            memcpy(dst, *s == '/' ? "%2F" : "%2B", 3);
            dst += 3;
        } else {
            *dst++ = *s;
        }
    }
    *dst = 0;
    int length = snprintf(url, size,
                          "https://api.open-meteo.com/v1/forecast?latitude=%.6f&longitude=%.6f&timezone=%s"
                          "&timeformat=unixtime&temperature_unit=celsius"
                          "&forecast_days=1&forecast_hours=16"
                          "&current=temperature_2m,weather_code,is_day"
                          "&hourly=temperature_2m,precipitation_probability,weather_code,is_day"
                          "&daily=temperature_2m_max,temperature_2m_min",
                          place->latitude, place->longitude, zone);
    return length > 0 && (size_t)length < size;
}

static const cJSON *field(const cJSON *obj, const char *key)
{
    return cJSON_GetObjectItemCaseSensitive(obj, key);
}

static const cJSON *at(const cJSON *obj, const char *key, int index)
{
    const cJSON *array = field(obj, key);
    return cJSON_IsArray(array) ? cJSON_GetArrayItem(array, index) : NULL;
}

static bool unit_is(const cJSON *unit, const char *expected)
{
    const char *name = cJSON_GetStringValue(unit);
    return name && strcmp(name, expected) == 0;
}

static bool celsius(const cJSON *units, const char *key)
{
    return unit_is(field(units, key), "\xc2\xb0"
                                      "C");
}

static bool integer(const cJSON *v, int min, int max, int *out)
{
    if (!cJSON_IsNumber(v) || !(v->valuedouble >= min && v->valuedouble <= max) || v->valueint != v->valuedouble) {
        return false;
    }
    *out = v->valueint;
    return true;
}

static bool day_flag(const cJSON *v, bool *out)
{
    int flag;
    if (!integer(v, 0, 1, &flag)) {
        return false;
    }
    *out = flag != 0;
    return true;
}

static bool temperature(const cJSON *v, int *out)
{
    if (!cJSON_IsNumber(v) || !(fabs(v->valuedouble) <= 100)) {
        return false;
    }
    *out = (int)lround(v->valuedouble * 10);
    return true;
}

static int64_t timestamp(const cJSON *v)
{
    // cJSON's valueint saturates in 2038. Read whole seconds from the double.
    if (!cJSON_IsNumber(v) || !(v->valuedouble >= 946684800 && v->valuedouble < 4102444800.0)) {
        return 0;
    }
    int64_t t = (int64_t)v->valuedouble;
    return t == v->valuedouble ? t : 0;
}

static bool read_hours(weather_t *data, const cJSON *hours, const cJSON *units)
{
    const cJSON *probability_unit = field(units, "precipitation_probability");
    bool percent = !probability_unit || unit_is(probability_unit, "%");
    int64_t first = data->updated + 3600 - (data->updated + data->utc_offset) % 3600;
    int start = 0;
    int count = cJSON_GetArraySize(field(hours, "time"));
    while (start < count && timestamp(at(hours, "time", start)) < first) {
        ++start;
    }
    for (int i = 0; i < FORECAST_HOURS; ++i) {
        int slot = start + 3 * i;
        data->hours[i].time = first + i * 3 * 3600;
        if (timestamp(at(hours, "time", slot)) != data->hours[i].time ||
            !temperature(at(hours, "temperature_2m", slot), &data->hours[i].temp) ||
            !integer(at(hours, "weather_code", slot), 0, 99, &data->hours[i].wmo) ||
            !day_flag(at(hours, "is_day", slot), &data->hours[i].day)) {
            return false;
        }
        if (!percent || !integer(at(hours, "precipitation_probability", slot), 0, 100, &data->hours[i].rain)) {
            data->hours[i].rain = -1;
        }
    }
    return true;
}

static bool read_today(weather_t *data, const cJSON *daily)
{
    // Reject a response from yesterday if the request crossed local midnight.
    int64_t midnight = data->updated - (data->updated + data->utc_offset) % 86400;
    return timestamp(at(daily, "time", 0)) == midnight &&
           temperature(at(daily, "temperature_2m_max", 0), &data->high) &&
           temperature(at(daily, "temperature_2m_min", 0), &data->low) && data->high >= data->low;
}

bool weather_accept(weather_t *last, const weather_location_t *location, const char *json, int64_t received)
{
    if (!last || !valid_location(location) || !json || strlen(json) >= WEATHER_BODY_SIZE || received < 946684800 ||
        received >= 4102444800LL || received < last->updated) {
        return false;
    }
    cJSON *root = cJSON_ParseWithOpts(json, NULL, true);
    if (!root) {
        return false;
    }
    weather_t next = {.location = *location, .updated = received};
    const cJSON *now = field(root, "current");
    int64_t observation = timestamp(field(now, "time"));
    const cJSON *hour_units = field(root, "hourly_units"), *day_units = field(root, "daily_units");
    bool ok = !field(root, "error") && celsius(field(root, "current_units"), "temperature_2m") &&
              (!hour_units || celsius(hour_units, "temperature_2m")) &&
              (!day_units || (celsius(day_units, "temperature_2m_max") && celsius(day_units, "temperature_2m_min"))) &&
              observation <= received && received - observation < 3600 &&
              integer(field(root, "utc_offset_seconds"), -43200, 50400, &next.utc_offset) &&
              temperature(field(now, "temperature_2m"), &next.current) &&
              integer(field(now, "weather_code"), 0, 99, &next.wmo) && day_flag(field(now, "is_day"), &next.day) &&
              read_today(&next, field(root, "daily")) && read_hours(&next, field(root, "hourly"), hour_units);
    cJSON_Delete(root);
    // Never pair a new city or clock label with stale or incomplete data.
    if (ok) {
        *last = next;
    }
    return ok;
}
