#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define PROTOCOL_REQUEST_MAX 3072
#define PROTOCOL_RESPONSE_SIZE 3073 // 3072 bytes plus the terminating NUL.
#define PROTOCOL_FRAME_BYTES 30000

typedef struct {
    char line[PROTOCOL_REQUEST_MAX + 2]; // Room for a trailing CR and the overflow sentinel.
    size_t length;
    int64_t last_byte_ms, last_pixel_ms;
    uint8_t *pixels;
    size_t uploaded; // Nonzero while the pixel buffer belongs to a staged upload.
    uint32_t frame, revision;
    size_t next_read;
    uint32_t reset_id, reset_revision;
    int64_t reset_deadline_ms;
} protocol_state_t;

// json() returns a redacted result owned by the caller. Revision 0 means
// settings are unavailable. The service checks the revision again on commit.
typedef struct {
    char *(*json)(void);
    char *(*list_images)(void);
    uint32_t (*revision)(void);
    const char *(*save)(uint32_t revision, const char *patch, uint32_t *saved_revision);
    const char *(*save_image)(uint32_t revision, uint8_t slot, const char *patch, const uint8_t *pixels,
                              uint32_t *saved_revision);
    const char *(*clear_image)(uint32_t revision, uint8_t slot, uint32_t *saved_revision);
    const char *(*read_image)(uint32_t revision, uint8_t slot, uint8_t *frame);
    const char *(*reset)(uint32_t revision, uint32_t *saved_revision);
} protocol_settings_t;

typedef struct {
    const char *firmware, *board;
    int width, height;
    const protocol_settings_t *settings;
    bool (*recover)(void);
    uint32_t (*new_reset_id)(void);
    // ID is the draft revision for test, zero for scan or the job number for status/cancel.
    // Write a complete result object (capacity includes NUL) or return an error code.
    const char *(*network)(const char *op, uint32_t id, const char *patch, char *result, size_t capacity);
    const char *(*management_status)(char *result, size_t capacity);
    // show takes ownership of the malloc'd pixels only on success. Zero TTL holds until resumed.
    // Display requests may return "busy" with a delay before a new attempt.
    const char *(*show)(uint32_t revision, uint32_t frame, uint32_t ttl_s, uint8_t *pixels, uint32_t *retry_after_ms);
    const char *(*resume)(uint32_t frame, uint32_t *retry_after_ms);
    const char *(*refresh)(uint32_t *retry_after_ms);
} protocol_info_t;

typedef struct {
    uint32_t frame;
    bool active;
    const char *state; // NULL at startup reports idle. Keep the last outcome after resume.
} protocol_push_t;

typedef struct {
    int64_t uptime_ms;
    const char *mode;
    const char *active_target;
    bool quiet;
    bool waiting_for_image; // Internal snapshot hint. LAN connectivity is independent of missing pictures.
    const char *network;
    char ip[16];
    bool has_ip, time_synced, checking;
    const char *weather, *weather_error;
    int64_t weather_last_s; // UTC of last successful observation, zero if none.
    int64_t weather_age_s;  // -1 until the first reading.
    const char *display;
    const char *refresh;                                                     // NULL until a refresh completes.
    int busy_ms;                                                             // -1 if no BUSY measurement is available.
    const char *last_error;                                                  // NULL or a short error code.
    uint32_t min_heap, largest_block, usb_stack, main_stack, forecast_stack; // Bytes, 0 if unknown.
    uint32_t tx_dropped;
    uint32_t revision, saved_revision; // Main task and persistent settings may briefly differ.
    const char *apply, *config_issue;
    uint32_t reset_id; // Nonzero only during USB recovery of a damaged profile.
    protocol_push_t push;
} protocol_status_t;

// Discard incomplete requests, staged frames and reset challenges on disconnect.
void protocol_disconnect(protocol_state_t *state);

// Call during idle reads to release abandoned frames and partial requests.
void protocol_expire(protocol_state_t *state, int64_t uptime_ms);

// Include both framing newlines. Zero means the event must be dropped.
int protocol_event(char *line, size_t capacity, const char *event);

// Zero-initialize once per boot. Reuse after disconnect to keep frame IDs distinct.
// Feed LF or CRLF terminated requests.
// A true result supplies one NUL-terminated JSON reply without the line ending.
bool protocol_feed(protocol_state_t *state, uint8_t byte, const protocol_info_t *info, const protocol_status_t *status,
                   char response[PROTOCOL_RESPONSE_SIZE]);
