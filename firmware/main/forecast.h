#pragma once

#include "inkpanel/weather.h"

typedef struct {
    weather_t data;
    const char *error;
} forecast_result_t;

bool forecast_start(void);
uint32_t forecast_stack_remaining(void);

// A NULL location requests only the time server DNS check.
bool forecast_submit(const weather_location_t *location);
bool forecast_poll(forecast_result_t *result);
