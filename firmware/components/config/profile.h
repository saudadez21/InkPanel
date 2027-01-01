#pragma once

#include "inkpanel/config.h"

// Only storage can read or write a complete record containing passwords.
bool profile_valid(const panel_config_t *cfg);
esp_err_t profile_read(panel_config_t *out, const char *json);
char *profile_write(const panel_config_t *cfg);
