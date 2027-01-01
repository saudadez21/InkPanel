#pragma once

#include "inkpanel/graphics.h"

void screen_setup(uint8_t *frame, const char *ssid, const char *password);
void screen_weather_unavailable(uint8_t *frame, const char *date, const char *updated);
void screen_status(uint8_t *frame, const char *message);
