#pragma once

#include "esp_err.h"
#include "inkpanel/protocol.h"

esp_err_t usb_start(void);
bool usb_take_reset(void);

// The main task publishes a snapshot. Only use static labels and fixed event names.
void usb_publish(const protocol_status_t *status, int64_t received_at, const char *event);
