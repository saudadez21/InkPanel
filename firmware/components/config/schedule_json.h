#pragma once

#include <stdbool.h>

#include "cJSON.h"
#include "inkpanel/schedule_config.h"

bool schedule_config_valid(const schedule_config_t *cfg);
bool schedule_add(cJSON *parent, const schedule_config_t *cfg);
