#pragma once

#include "inkpanel/config.h"

// Register once before starting USB.
void check_on_change(void (*notify)(void));
const char *check_request(const char *op, uint32_t id, const char *patch, char *result, size_t capacity);
// The setup page shares the scan job with USB. Start one unless a job is running, then report it.
const char *check_networks(bool scan, char *result, size_t capacity);
const char *check_resolve(void);
bool check_active(void);
void check_cancel(void);
// Without its USB client, a job ends. A scan beside the hotspot also serves the setup page and goes on.
void check_disconnect(void);

// Application task only. Deadlines are monotonic milliseconds or INT64_MAX when idle.
int64_t check_deadline(void);
bool check_tick(uint32_t revision, bool normal, bool worker_busy);
void check_reply(uint32_t job, const char *error);

// The main loop queues a time server lookup on the existing I/O worker.
bool check_submit(uint32_t job);
esp_err_t restore_network(void);
