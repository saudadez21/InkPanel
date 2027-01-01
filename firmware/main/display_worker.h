#pragma once

#include "inkpanel/display.h"

typedef struct {
    uint32_t id;
    const uint8_t *pixels;
    display_options_t options;
    bool gray;
} display_job_t;

typedef struct {
    uint32_t id;
    bool started;
    esp_err_t error;
    display_mode_t applied;
    int busy_ms;
    int64_t completed_ms;
} display_event_t;

bool display_worker_start(void);

// The application task lends one frame until it polls the matching completion.
// A physical refresh emits one start event before the completion.
bool display_submit(const display_job_t *job);
bool display_poll(display_event_t *event);
