#pragma once

#include "inkpanel/protocol.h"

// USB transfers ownership of a verified frame to the application.
const char *push_show(uint32_t revision, uint32_t frame, uint32_t ttl_s, uint8_t *pixels, uint32_t *retry_after_ms);
const char *push_resume(uint32_t frame, uint32_t *retry_after_ms);
const char *push_refresh(uint32_t *retry_after_ms);
protocol_push_t push_status(void);

typedef enum { PUSH_NONE, PUSH_SHOW, PUSH_RESUME, PUSH_REFRESH, PUSH_TAP } push_action_t;
void push_enable(uint32_t revision);
void push_stop(void);
bool push_holds_screen(void);
int64_t push_deadline(void);
push_action_t push_take(int64_t now, bool tap, bool display_busy, uint8_t **pixels);
void push_finish(uint32_t frame, int64_t now, bool success, bool attempted);
