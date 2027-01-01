#include "inkpanel/protocol.h"

#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "inkpanel/image_store.h"
#include "inkpanel/json_fields.h"

#define IDLE_MS 15000
#define CHUNK_BYTES 400

#define RESET_WINDOW_MS 60000
_Static_assert(JSON_FIELDS_MAX == PROTOCOL_REQUEST_MAX, "USB and configuration limits must agree");

// Operation names, required fields and advertised permissions share one definition.
typedef enum {
    UNKNOWN,
    HELLO,
    STATUS,
    CONFIG_GET,
    CONFIG_SET,
    NETWORK_SCAN,
    NETWORK_TEST,
    NETWORK_STATUS,
    NETWORK_CANCEL,
    MANAGEMENT_STATUS,
    READ,
    WRITE,
    DISPLAY_SHOW,
    DISPLAY_RESUME,
    DISPLAY_REFRESH,
    IMAGE_LIST,
    IMAGE_READ,
    IMAGE_SAVE,
    IMAGE_DELETE,
    RESET_PREPARE,
    RESET,
    RECOVER,
} operation_t;

enum { REV = 1, PATCH = 2, FRAME = 4, OFFSET = 8, DATA = 16, CRC = 32, CONFIRM = 64, JOB = 128, TTL = 256, SLOT = 512 };

static const struct {
    const char *name;
    unsigned fields;
} operations[] = {
    [HELLO] = {"hello", 0},
    [STATUS] = {"status", 0},
    [CONFIG_GET] = {"config.get", 0},
    [CONFIG_SET] = {"config.set", REV | PATCH},
    [NETWORK_SCAN] = {"network.scan", 0},
    [NETWORK_TEST] = {"network.test", REV | PATCH},
    [NETWORK_STATUS] = {"network.status", JOB},
    [NETWORK_CANCEL] = {"network.cancel", JOB},
    [MANAGEMENT_STATUS] = {"management.status", 0},
    [READ] = {"transfer.read", FRAME | OFFSET},
    [WRITE] = {"transfer.write", REV | OFFSET | DATA},
    [DISPLAY_SHOW] = {"display.show", REV | FRAME | CRC},
    [DISPLAY_RESUME] = {"display.resume", FRAME},
    [DISPLAY_REFRESH] = {"display.refresh", 0},
    [IMAGE_LIST] = {"image.list", 0},
    [IMAGE_READ] = {"image.read", REV | SLOT},
    [IMAGE_SAVE] = {"image.save", REV | SLOT | FRAME | CRC},
    [IMAGE_DELETE] = {"image.delete", REV | SLOT},
    [RESET_PREPARE] = {"system.reset.prepare", REV},
    [RESET] = {"system.reset", REV | CONFIRM},
    [RECOVER] = {"config.recover", CONFIRM},
};

typedef struct {
    int version, id, revision, frame, offset, confirm, job, ttl_s, slot;
    operation_t op;
    const char *data, *crc32;
    char *patch;
} request_t;

static bool fields_valid(const request_t *r)
{
    unsigned fields = (r->revision ? REV : 0) | (r->frame ? FRAME : 0) | (r->offset >= 0 ? OFFSET : 0) |
                      (r->data ? DATA : 0) | (r->crc32 ? CRC : 0) | (r->patch ? PATCH : 0) |
                      (r->confirm ? CONFIRM : 0) | (r->job ? JOB : 0) | (r->ttl_s ? TTL : 0) | (r->slot ? SLOT : 0);
    unsigned required = operations[r->op].fields;
    if (r->op == WRITE && r->offset > 0) {
        required |= FRAME;
    }
    if (r->op == IMAGE_SAVE && r->patch) {
        required |= PATCH;
    }
    if (r->op == DISPLAY_SHOW && r->ttl_s) {
        required |= TTL;
    }
    return fields == required;
}

// Envelope fields can arrive in any order. No heap allocation is needed.
static bool take(char **cursor, char token)
{
    char *p = *cursor + strspn(*cursor, " \t");
    if (*p != token) {
        return false;
    }
    *cursor = p + 1;
    return true;
}

static char *name(char **cursor)
{
    if (!take(cursor, '"')) {
        return NULL;
    }
    char *start = *cursor, *p = start;
    while (*p != '"') {
        if (*p < 32 || *p > 126 || *p == '\\') {
            return NULL;
        }
        ++p;
    }
    *p = '\0';
    *cursor = p + 1;
    return start;
}

static bool integer(char **cursor, int *out)
{
    char *p = *cursor + strspn(*cursor, " \t");
    if (*p < '0' || *p > '9' || (*p == '0' && p[1] >= '0' && p[1] <= '9')) {
        return false;
    }
    int value = 0;
    do {
        int digit = *p++ - '0';
        if (value > (INT32_MAX - digit) / 10) {
            return false;
        }
        value = value * 10 + digit;
    } while (*p >= '0' && *p <= '9');
    *out = value;
    *cursor = p;
    return true;
}

static bool parse(char *line, request_t *request)
{
    *request = (request_t){.version = -1, .id = -1, .offset = -1};
    size_t patch_size = 0;
    const char *op = NULL;
    for (int i = 0;; ++i) {
        if (!take(&line, i ? ',' : '{')) {
            return false;
        }
        char *key = name(&line);
        if (!key || !take(&line, ':')) {
            return false;
        }
        if (!strcmp(key, "v") && request->version == -1) {
            if (!integer(&line, &request->version)) {
                return false;
            }
        } else if (!strcmp(key, "id") && request->id == -1) {
            if (!integer(&line, &request->id) || !request->id) {
                return false;
            }
        } else if (!strcmp(key, "op") && !op) {
            op = name(&line);
            if (!op || !*op) {
                return false;
            }
        } else if (!strcmp(key, "revision") && !request->revision) {
            if (!integer(&line, &request->revision) || !request->revision) {
                return false;
            }
        } else if (!strcmp(key, "confirm") && !request->confirm) {
            if (!integer(&line, &request->confirm) || !request->confirm) {
                return false;
            }
        } else if (!strcmp(key, "job") && !request->job) {
            if (!integer(&line, &request->job) || !request->job) {
                return false;
            }
        } else if (!strcmp(key, "frame") && !request->frame) {
            if (!integer(&line, &request->frame) || !request->frame) {
                return false;
            }
        } else if (!strcmp(key, "ttl_s") && !request->ttl_s) {
            if (!integer(&line, &request->ttl_s) || !request->ttl_s) {
                return false;
            }
        } else if (!strcmp(key, "slot") && !request->slot) {
            if (!integer(&line, &request->slot) || request->slot < 1 || request->slot > IMAGE_SLOT_COUNT) {
                return false;
            }
        } else if (!strcmp(key, "offset") && request->offset == -1) {
            if (!integer(&line, &request->offset)) {
                return false;
            }
        } else if (!strcmp(key, "data") && !request->data) {
            if (!(request->data = name(&line))) {
                return false;
            }
        } else if (!strcmp(key, "crc32") && !request->crc32) {
            if (!(request->crc32 = name(&line))) {
                return false;
            }
        } else if (!strcmp(key, "patch") && !request->patch) {
            line += strspn(line, " \t");
            const char *end = patch_end(line);
            if (!end) {
                return false;
            }
            request->patch = line;
            patch_size = (size_t)(end - line);
            line += patch_size;
        } else {
            return false;
        }
        if (take(&line, '}')) {
            break;
        }
    }
    if (!take(&line, '\0') || !op || request->version < 0 || request->id <= 0) {
        return false;
    }
    if (request->patch) {
        request->patch[patch_size] = '\0';
    }
    for (size_t i = HELLO; i < sizeof(operations) / sizeof(operations[0]); ++i) {
        if (!strcmp(op, operations[i].name)) {
            request->op = (operation_t)i;
            return fields_valid(request);
        }
    }
    return true; // Unknown operations never reach a settings callback.
}

static void fail(char *out, int id, const char *error)
{
    snprintf(out, PROTOCOL_RESPONSE_SIZE, "{\"v\":1,\"id\":%d,\"ok\":false,\"error\":\"%s\"}", id, error);
}

static bool label(char out[64], const char *value)
{
    if (!value) {
        memcpy(out, "null", sizeof("null"));
        return true;
    }
    size_t n = 0;
    out[n++] = '"';
    for (; *value; ++value) {
        if (n >= 62 || *value < 32 || *value > 126 || *value == '"' || *value == '\\') {
            return false;
        }
        out[n++] = *value;
    }
    out[n++] = '"';
    out[n] = '\0';
    return true;
}

int protocol_event(char *line, size_t capacity, const char *event)
{
    char name[64];
    if (!event || !*event || !label(name, event)) {
        return 0;
    }
    int n = snprintf(line, capacity, "\n{\"v\":1,\"event\":%s}\n", name);
    return n > 0 && (size_t)n < capacity ? n : 0;
}

static void measurement(char out[24], int64_t n)
{
    if (n < 0) {
        memcpy(out, "null", sizeof("null"));
    } else {
        snprintf(out, 24, "%" PRId64, n);
    }
}

static bool can_recover(const protocol_info_t *info, const protocol_status_t *s)
{
    return info->recover && info->settings && !info->settings->revision() && s->config_issue &&
           !strcmp(s->config_issue, "corrupt") && s->reset_id;
}

static bool permitted(operation_t op, const protocol_info_t *info, uint32_t revision, bool recovery)
{
    const protocol_settings_t *api = info->settings;
    switch (op) {
    case HELLO:
    case STATUS:
        return true;
    case RECOVER:
        return recovery;
    case RESET_PREPARE:
    case RESET:
        return revision && api->reset && info->new_reset_id;
    case IMAGE_LIST:
        return revision && api->list_images;
    case IMAGE_READ:
        return revision && api->read_image;
    case NETWORK_SCAN:
    case NETWORK_TEST:
    case NETWORK_STATUS:
    case NETWORK_CANCEL:
        return revision && info->network;
    case MANAGEMENT_STATUS:
        return revision && info->management_status;
    case DISPLAY_SHOW:
    case DISPLAY_RESUME:
    case DISPLAY_REFRESH:
        return revision && info->show && info->resume && info->refresh;
    case UNKNOWN:
        return false;
    default:
        return revision != 0;
    }
}

static int hello(char *out, int id, const protocol_info_t *info, uint32_t revision, bool recovery)
{
    char version[64], board[64];
    if (!label(version, info->firmware) || !label(board, info->board)) {
        return -1;
    }
    int n = snprintf(out, PROTOCOL_RESPONSE_SIZE,
                     "{\"v\":1,\"id\":%d,\"ok\":true,\"result\":{\"device\":\"InkPanel\",\"firmware\":%s,"
                     "\"board\":%s,\"width\":%d,\"height\":%d,\"panels\":[\"weather\",\"calendar\",\"image\"],"
                     "\"capabilities\":[\"status\",\"monitor\"%s%s%s%s%s%s],\"permissions\":[",
                     id, version, board, info->width, info->height, revision ? ",\"config\",\"image\"" : "",
                     permitted(NETWORK_SCAN, info, revision, recovery) ? ",\"network\"" : "",
                     permitted(MANAGEMENT_STATUS, info, revision, recovery) ? ",\"management\"" : "",
                     permitted(DISPLAY_SHOW, info, revision, recovery) ? ",\"push\"" : "",
                     permitted(RESET, info, revision, recovery) ? ",\"reset\"" : "", recovery ? ",\"recover\"" : "");
    for (size_t op = HELLO; op < sizeof(operations) / sizeof(operations[0]); ++op) {
        if (permitted((operation_t)op, info, revision, recovery)) {
            if (n < 0 || n >= PROTOCOL_RESPONSE_SIZE) {
                return -1;
            }
            int count =
                snprintf(out + n, PROTOCOL_RESPONSE_SIZE - n, "%s\"%s\"", op == HELLO ? "" : ",", operations[op].name);
            if (count < 0) {
                return -1;
            }
            n += count;
        }
    }
    if (n < 0 || n >= PROTOCOL_RESPONSE_SIZE) {
        return -1;
    }
    return n + snprintf(out + n, PROTOCOL_RESPONSE_SIZE - n,
                        "],\"limits\":{\"request\":%d,\"response\":%d,\"frame\":%d,\"chunk\":%d,\"encoding\":\"hex\","
                        "\"slots\":%d}}}",
                        PROTOCOL_REQUEST_MAX, PROTOCOL_RESPONSE_SIZE - 1, PROTOCOL_FRAME_BYTES, CHUNK_BYTES,
                        IMAGE_SLOT_COUNT);
}

static int status_reply(char *out, int id, const protocol_status_t *s)
{
    char mode[64], weather[64], display[64], refresh[64], error[64], age[24], busy[24];
    char apply[64], issue[64], network[64], ip[64], weather_error[64], last[24], push[64], target[64];
    const char *link = s->network ? s->network : (s->has_ip ? "online" : "disabled");
    if (!label(target, s->active_target) || !label(mode, s->mode) || !label(weather, s->weather) ||
        !label(display, s->display) || !label(refresh, s->refresh) || !label(error, s->last_error) ||
        !label(apply, s->apply) || !label(issue, s->config_issue) || !label(network, s->checking ? "checking" : link) ||
        !label(ip, s->has_ip && s->ip[0] ? s->ip : NULL) || !label(weather_error, s->weather_error) ||
        !label(push, s->push.state ? s->push.state : "idle")) {
        return -1;
    }
    measurement(age, s->weather_age_s);
    measurement(last, s->weather_last_s > 0 ? s->weather_last_s : -1);
    measurement(busy, s->busy_ms);
    return snprintf(out, PROTOCOL_RESPONSE_SIZE,
                    "{\"v\":1,\"id\":%d,\"ok\":true,\"result\":{\"uptime_ms\":%" PRId64 ",\"mode\":%s,"
                    "\"activeTarget\":%s,\"quiet\":%s,\"network\":%s,\"ip\":%s,"
                    "\"has_ip\":%s,\"time_synced\":%s,\"weather\":%s,\"weather_age_s\":%s,"
                    "\"weather_last_s\":%s,\"weather_error\":%s,"
                    "\"display\":%s,\"refresh\":%s,\"busy_ms\":%s,\"last_error\":%s,"
                    "\"push\":{\"frame\":%" PRIu32 ",\"active\":%s,\"state\":%s},"
                    "\"min_heap\":%" PRIu32 ",\"largest_block\":%" PRIu32 ",\"usb_stack\":%" PRIu32 ","
                    "\"main_stack\":%" PRIu32 ",\"forecast_stack\":%" PRIu32 ","
                    "\"revision\":%" PRIu32 ",\"saved_revision\":%" PRIu32 ",\"apply\":%s,"
                    "\"config_issue\":%s,\"reset_id\":%" PRIu32 ",\"tx_dropped\":%" PRIu32 "}}",
                    id, s->uptime_ms, mode, target, s->quiet ? "true" : "false", network, ip,
                    s->has_ip ? "true" : "false", s->time_synced ? "true" : "false", weather, age, last, weather_error,
                    display, refresh, busy, error, s->push.frame, s->push.active ? "true" : "false", push, s->min_heap,
                    s->largest_block, s->usb_stack, s->main_stack, s->forecast_stack, s->revision, s->saved_revision,
                    apply, issue, s->reset_id, s->tx_dropped);
}

static void wipe(void *data, size_t size)
{
    volatile uint8_t *p = data;
    while (size--) {
        *p++ = 0;
    }
}

static void discard_frame(protocol_state_t *state)
{
    state->uploaded = 0;
    if (state->pixels) {
        wipe(state->pixels, PROTOCOL_FRAME_BYTES);
        free(state->pixels);
        state->pixels = NULL;
    }
}

void protocol_disconnect(protocol_state_t *state)
{
    discard_frame(state);
    state->reset_id = 0;
    if (state->length) {
        wipe(state->line, state->length);
        state->length = sizeof(state->line);
    }
}

void protocol_expire(protocol_state_t *state, int64_t uptime_ms)
{
    if (uptime_ms >= state->reset_deadline_ms) {
        state->reset_id = 0;
    }
    if (state->pixels && uptime_ms - state->last_pixel_ms >= IDLE_MS) {
        discard_frame(state);
    }
    if (state->length && state->length < sizeof(state->line) && uptime_ms - state->last_byte_ms >= IDLE_MS) {
        wipe(state->line, state->length);
        state->length = sizeof(state->line); // Discard the suffix through the next LF.
    }
}

#define SUCCESS "{\"v\":1,\"id\":%d,\"ok\":true,\"result\":"

static int pixels(char *out, const request_t *req, const uint8_t *frame)
{
    static const char hex[] = "0123456789abcdef";
    _Static_assert(2 * CHUNK_BYTES + 100 <= PROTOCOL_RESPONSE_SIZE, "USB chunk too large");
    int n = snprintf(out, PROTOCOL_RESPONSE_SIZE, SUCCESS "{\"frame\":%d,\"offset\":%d,\"data\":\"", req->id,
                     req->frame, req->offset);
    if (n <= 0 || n > 96) {
        return -1;
    }
    int end = req->offset + CHUNK_BYTES;
    for (int i = req->offset; i < end && i < PROTOCOL_FRAME_BYTES; ++i) {
        out[n++] = hex[frame[i] >> 4];
        out[n++] = hex[frame[i] & 15];
    }
    memcpy(out + n, "\"}}", 4);
    return n + 3;
}

static bool begin_frame(protocol_state_t *state, uint32_t revision)
{
    if (!state->pixels) {
        state->pixels = malloc(PROTOCOL_FRAME_BYTES);
        if (!state->pixels) {
            return false;
        }
    }
    state->frame = state->frame == INT32_MAX ? 1 : state->frame + 1;
    state->revision = revision;
    state->next_read = 0;
    state->uploaded = 0;
    return true;
}

// Uploads stay in RAM until image.save or display.show verifies the complete frame.
static int upload(protocol_state_t *state, const request_t *req, int64_t now, char *out)
{
    _Static_assert(PROTOCOL_FRAME_BYTES == IMAGE_BYTES, "Check the image size");
    if (req->offset == 0 && !begin_frame(state, req->revision)) {
        fail(out, req->id, "unavailable");
        return (int)strlen(out);
    }
    size_t remaining = PROTOCOL_FRAME_BYTES - state->uploaded;
    size_t count = remaining < CHUNK_BYTES ? remaining : CHUNK_BYTES;
    bool ok = count && (size_t)req->offset == state->uploaded && strlen(req->data) == count * 2;
    for (size_t i = 0; ok && i < count; ++i) {
        int byte = parse_hex(req->data + i * 2, 2);
        if (byte < 0) {
            ok = false;
        } else {
            state->pixels[state->uploaded + i] = (uint8_t)byte;
        }
    }
    if (!ok) {
        discard_frame(state);
        fail(out, req->id, "invalid_chunk");
        return (int)strlen(out);
    }
    state->last_pixel_ms = now;
    state->uploaded += count;
    char checksum[24] = {0};
    if (state->uploaded == PROTOCOL_FRAME_BYTES) {
        snprintf(checksum, sizeof(checksum), ",\"crc32\":\"%08" PRIx32 "\"",
                 image_crc32(state->pixels, state->uploaded));
    }
    return snprintf(out, PROTOCOL_RESPONSE_SIZE, SUCCESS "{\"frame\":%" PRIu32 ",\"offset\":%zu%s}}", req->id,
                    state->frame, state->uploaded, checksum);
}

static const char *verify_upload(const protocol_state_t *state, const request_t *req)
{
    if ((uint32_t)req->frame != state->frame || state->uploaded != PROTOCOL_FRAME_BYTES) {
        return "stale_frame";
    }
    char expected[9];
    snprintf(expected, sizeof(expected), "%08" PRIx32, image_crc32(state->pixels, state->uploaded));
    return strcmp(req->crc32, expected) ? "image_corrupt" : NULL;
}

static int display_reply(protocol_state_t *state, const request_t *req, const protocol_info_t *info,
                         const protocol_status_t *status, char *out)
{
    uint32_t retry_after_ms = 0;
    const char *error;
    if (status->checking || (status->mode && strcmp(status->mode, "normal")) ||
        (status->display && !strcmp(status->display, "refreshing"))) {
        error = "busy";
    } else if (req->op == DISPLAY_SHOW) {
        error = verify_upload(state, req);
        if (!error) {
            error = info->show(req->revision, req->frame, req->ttl_s, state->pixels, &retry_after_ms);
            if (!error) {
                state->pixels = NULL;
                state->uploaded = 0;
            }
        }
    } else if (req->op == DISPLAY_RESUME) {
        error = info->resume(req->frame, &retry_after_ms);
    } else {
        error = info->refresh(&retry_after_ms);
    }
    if (error) {
        if (!strcmp(error, "busy")) {
            // The staged upload remains valid until normal expiry.
            return snprintf(out, PROTOCOL_RESPONSE_SIZE,
                            "{\"v\":1,\"id\":%d,\"ok\":false,\"error\":\"busy\",\"retry_after_ms\":%" PRIu32 "}",
                            req->id, retry_after_ms ? retry_after_ms : 1000);
        }
        if (req->op == DISPLAY_SHOW) {
            discard_frame(state);
        }
        fail(out, req->id, error);
        return (int)strlen(out);
    }
    if (req->op == DISPLAY_REFRESH) {
        return snprintf(out, PROTOCOL_RESPONSE_SIZE, SUCCESS "{}}", req->id);
    }
    return snprintf(out, PROTOCOL_RESPONSE_SIZE, SUCCESS "{\"frame\":%d}}", req->id, req->frame);
}

static int service_reply(const request_t *req, const protocol_info_t *info, char *out)
{
    // Reserve one byte for the envelope's closing brace and write directly into the USB buffer.
    int n = snprintf(out, PROTOCOL_RESPONSE_SIZE, SUCCESS, req->id);
    if (n <= 0 || n >= PROTOCOL_RESPONSE_SIZE - 1) {
        return -1;
    }
    char *result = out + n;
    size_t capacity = PROTOCOL_RESPONSE_SIZE - n - 1;
    const char *op = operations[req->op].name;
    const char *error = req->op == MANAGEMENT_STATUS
                            ? info->management_status(result, capacity)
                            : info->network(op, req->revision ? req->revision : req->job, req->patch, result, capacity);
    if (error) {
        fail(out, req->id, error);
        return (int)strlen(out);
    }
    char *end = memchr(result, '\0', capacity);
    if (!end || end < result + 2 || *result != '{' || end[-1] != '}' || strpbrk(result, "\r\n")) {
        return -1;
    }
    memcpy(end, "}", 2);
    return (int)(end - out) + 1;
}

static int settings_reply(protocol_state_t *state, const request_t *req, const protocol_info_t *info, uint32_t revision,
                          const protocol_status_t *status, bool reset_confirmed, char *out)
{
    int64_t now = status->uptime_ms;
    const protocol_settings_t *api = info->settings;
    const char *error = NULL;
    uint32_t saved = 0;
    if (req->revision && (uint32_t)req->revision != revision) {
        fail(out, req->id, "stale_revision");
        return (int)strlen(out);
    }
    switch (req->op) {
    case NETWORK_SCAN:
    case NETWORK_TEST:
    case NETWORK_STATUS:
    case NETWORK_CANCEL:
    case MANAGEMENT_STATUS:
        return service_reply(req, info, out);
    case DISPLAY_SHOW:
    case DISPLAY_RESUME:
    case DISPLAY_REFRESH:
        return display_reply(state, req, info, status, out);
    case IMAGE_LIST:
    case CONFIG_GET: {
        char *json = req->op == IMAGE_LIST ? api->list_images() : api->json();
        if (!json) {
            error = "unavailable";
            break;
        }
        int n = snprintf(out, PROTOCOL_RESPONSE_SIZE, SUCCESS "%s}", req->id, json);
        wipe(json, strlen(json));
        free(json);
        return n;
    }
    case READ:
        if (!state->pixels || state->uploaded || (uint32_t)req->frame != state->frame) {
            error = "stale_frame";
        } else if ((size_t)req->offset != state->next_read) {
            error = "invalid_chunk";
        } else {
            state->last_pixel_ms = now;
            int n = pixels(out, req, state->pixels);
            state->next_read += CHUNK_BYTES;
            if (state->next_read >= PROTOCOL_FRAME_BYTES) {
                discard_frame(state);
            }
            return n;
        }
        break;
    case WRITE:
        if (req->offset && (!state->pixels || (uint32_t)req->frame != state->frame)) {
            error = "stale_frame";
            break;
        }
        return upload(state, req, now, out);
    case IMAGE_READ:
        if (!begin_frame(state, revision)) {
            error = "unavailable";
        } else {
            error = api->read_image(revision, req->slot, state->pixels);
        }
        if (!error) {
            state->last_pixel_ms = now;
            return snprintf(out, PROTOCOL_RESPONSE_SIZE,
                            SUCCESS "{\"frame\":%" PRIu32 ",\"bytes\":%d,\"crc32\":\"%08" PRIx32 "\"}}", req->id,
                            state->frame, PROTOCOL_FRAME_BYTES, image_crc32(state->pixels, PROTOCOL_FRAME_BYTES));
        }
        break;
    case RESET_PREPARE:
        state->reset_id = info->new_reset_id();
        state->reset_revision = revision;
        state->reset_deadline_ms = now + RESET_WINDOW_MS;
        return snprintf(out, PROTOCOL_RESPONSE_SIZE, SUCCESS "{\"reset_id\":%" PRIu32 ",\"expires_ms\":%d}}", req->id,
                        state->reset_id, RESET_WINDOW_MS);
    case RESET:
        error = reset_confirmed ? api->reset(revision, &saved) : "confirmation_expired";
        break;
    case CONFIG_SET:
        error = api->save(revision, req->patch, &saved);
        break;
    case IMAGE_SAVE:
        error = verify_upload(state, req);
        if (!error) {
            error = api->save_image(revision, req->slot, req->patch ? req->patch : "{}", state->pixels, &saved);
        }
        break;
    case IMAGE_DELETE:
        error = api->clear_image(revision, req->slot, &saved);
        break;
    default:
        error = "unknown_operation";
    }
    discard_frame(state);
    if (error) {
        fail(out, req->id, error);
        return (int)strlen(out);
    }
    state->reset_id = 0;
    return snprintf(out, PROTOCOL_RESPONSE_SIZE, SUCCESS "{\"revision\":%" PRIu32 ",\"saved\":true}}", req->id, saved);
}

static bool busy(operation_t op, const protocol_status_t *status)
{
    switch (op) {
    case NETWORK_SCAN:
    case NETWORK_TEST:
        return status->checking || (status->mode && strcmp(status->mode, "normal"));
    case CONFIG_SET:
    case WRITE:
    case IMAGE_SAVE:
    case IMAGE_DELETE:
    case RESET_PREPARE:
    case RESET:
    case RECOVER:
        return status->checking;
    default:
        return false;
    }
}

static int dispatch(protocol_state_t *state, const request_t *req, const protocol_info_t *info,
                    const protocol_status_t *status, char *out)
{
    uint32_t revision = info->settings ? info->settings->revision() : 0;
    if (state->revision != revision) {
        discard_frame(state);
    }
    if (state->reset_revision != revision) {
        state->reset_id = 0;
    }
    // A confirmation consumes the ticket even when busy or stale_revision takes precedence.
    bool reset_confirmed = false;
    if (req->version == 1 && req->op == RESET) {
        reset_confirmed = state->reset_id && state->reset_id == (uint32_t)req->confirm &&
                          status->uptime_ms < state->reset_deadline_ms;
        state->reset_id = 0;
    }
    bool recovery = !revision && can_recover(info, status);
    if (req->version != 1) {
        fail(out, req->id, "unsupported_version");
    } else if (req->op == UNKNOWN) {
        fail(out, req->id, "unknown_operation");
    } else if (!permitted(req->op, info, revision, recovery)) {
        fail(out, req->id, revision || req->op == RECOVER ? "unavailable" : "config_unavailable");
    } else if (busy(req->op, status)) {
        fail(out, req->id, "busy");
    } else if (req->op == HELLO) {
        state->reset_id = 0;
        discard_frame(state);
        return hello(out, req->id, info, revision, recovery);
    } else if (req->op == STATUS) {
        return status_reply(out, req->id, status);
    } else if (req->op == RECOVER) {
        if (status->reset_id != (uint32_t)req->confirm) {
            fail(out, req->id, "unavailable");
        } else if (!info->recover()) {
            fail(out, req->id, "recovery_failed");
        } else {
            return snprintf(out, PROTOCOL_RESPONSE_SIZE, SUCCESS "{\"restart\":true}}", req->id);
        }
    } else {
        return settings_reply(state, req, info, revision, status, reset_confirmed, out);
    }
    return (int)strlen(out);
}

bool protocol_feed(protocol_state_t *state, uint8_t byte, const protocol_info_t *info, const protocol_status_t *status,
                   char response[PROTOCOL_RESPONSE_SIZE])
{
    if (byte != '\n') {
        if (state->length < sizeof(state->line)) {
            state->last_byte_ms = status->uptime_ms;
            state->line[state->length++] = (char)byte;
            if (state->length == sizeof(state->line)) {
                wipe(state->line, sizeof(state->line));
            }
        }
        return false;
    }
    size_t n = state->length;
    if (n && state->line[n - 1] == '\r') {
        --n;
    }
    if (n > PROTOCOL_REQUEST_MAX) {
        fail(response, 0, "line_too_long");
    } else if (n) {
        state->line[n] = '\0';
        request_t request;
        if (memchr(state->line, '\0', n) || !parse(state->line, &request)) {
            fail(response, 0, "invalid_request");
        } else {
            int length = dispatch(state, &request, info, status, response);
            if (length <= 0 || length >= PROTOCOL_RESPONSE_SIZE) {
                fail(response, request.id, "internal_error");
            }
        }
    }
    wipe(state->line, state->length);
    state->length = 0;
    return n != 0;
}
