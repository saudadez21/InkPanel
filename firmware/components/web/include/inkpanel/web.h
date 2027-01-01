#pragma once

#include "inkpanel/config.h"

void web_on_change(void (*notify)(void));
esp_err_t web_init(void);
// Report the latest scan for networks as JSON, or start one first. Returns an error name or NULL.
typedef const char *(*web_networks_t)(bool scan, char *result, size_t capacity);
esp_err_t web_start_ap(const panel_config_t *config, uint32_t revision, web_networks_t networks);
void web_service(const panel_config_t *config, uint32_t revision, bool allow);
// Application task only. A tap during a reply defers exit until the reply is sent.
bool web_finished(bool tap);
int64_t web_deadline(void);
void web_stop(void);

const char *web_management_status(char *result, size_t capacity);
