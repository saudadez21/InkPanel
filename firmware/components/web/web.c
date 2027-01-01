#include "inkpanel/web.h"
#include "access.h"
#include "upload.h"
#include "inkpanel/json_fields.h"
#include "esp_log.h"
#include "mdns.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"

#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

#include "cJSON.h"
#include "esp_app_desc.h"
#include "esp_http_server.h"
#include "esp_netif.h"
#include "esp_random.h"
#include "inkpanel/clock.h"
#include "inkpanel/network.h"
#include "inkpanel/settings.h"
#include "lwip/sockets.h"
#include "mbedtls/platform_util.h"

// Serialize revision changes and the USB snapshot. Never hold this lock during socket I/O.
static SemaphoreHandle_t guard;
static httpd_handle_t server;
static struct ifreq iface;
static char address[16], hostname[32], setup_id[9];
static bool lan, advertised, online, mdns_started;
static uint32_t generation;
static _Atomic uint32_t session_revision;
static _Atomic bool stopping;
static setup_timer_t setup;
static web_networks_t find_networks;
static int64_t retry;
static void (*on_change)(void);

void web_on_change(void (*notify)(void))
{
    on_change = notify;
}

esp_err_t web_init(void)
{
    guard = xSemaphoreCreateMutex();
    return guard ? ESP_OK : ESP_ERR_NO_MEM;
}

const char *web_management_status(char *result, size_t capacity)
{
    if (!guard) {
        return "unavailable";
    }
    panel_config_t cfg;
    xSemaphoreTake(guard, portMAX_DELAY);
    uint32_t current = settings_read(&cfg);
    bool ready =
        cfg.lan_setup && online && !stopping && current == session_revision && generation == network_link_generation();
    int n =
        snprintf(result, capacity,
                 "{\"enabled\":%s,\"active\":%s,\"ip\":%s%s%s,"
                 "\"hostname\":\"%s.local\",\"mdns\":%s}",
                 cfg.lan_setup ? "true" : "false", ready ? "true" : "false", ready ? "\"" : "",
                 ready ? address : "null", ready ? "\"" : "", cfg.device_name, ready && advertised ? "true" : "false");
    xSemaphoreGive(guard);
    mbedtls_platform_zeroize(&cfg, sizeof(cfg));
    return n > 0 && (size_t)n < capacity ? NULL : "limit";
}

static bool active(bool renew)
{
    if (stopping || settings_revision() != session_revision) {
        return false;
    }
    if (lan) {
        return network_link_generation() == generation;
    }
    xSemaphoreTake(guard, portMAX_DELAY);
    uint32_t now = inkpanel_millis();
    bool open = !stopping && !setup.closing && !setup_idle(setup.activity, now);
    if (open && renew) {
        setup.activity = now;
    }
    xSemaphoreGive(guard);
    return open;
}

static bool allowed(httpd_req_t *req)
{
    char host[40], origin[64] = {0};
    if (httpd_req_get_hdr_value_str(req, "Host", host, sizeof(host)) != ESP_OK ||
        (httpd_req_get_hdr_value_len(req, "Origin") &&
         httpd_req_get_hdr_value_str(req, "Origin", origin, sizeof(origin)) != ESP_OK) ||
        !(lan ? lan_request_allowed(address, hostname, host, origin) : setup_request_allowed(address, host, origin))) {
        return false;
    }
    if (req->method == HTTP_POST) {
        char value[64];
        if ((lan && !origin[0]) || httpd_req_get_hdr_value_str(req, "Content-Type", value, sizeof(value)) != ESP_OK) {
            return false;
        }
        value[strcspn(value, ";")] = 0;
        return !strcasecmp(value, !strcmp(req->uri, "/api/image") ? "application/octet-stream" : "application/json");
    }
    return true;
}

static esp_err_t error(httpd_req_t *req, const char *status, const char *json)
{
    httpd_resp_set_status(req, status);
    httpd_resp_set_type(req, "application/json");
    httpd_resp_sendstr(req, json);
    return ESP_FAIL; // Close connections with unread data.
}

static esp_err_t invalid(httpd_req_t *req)
{
    return error(req, "400 Bad Request", "{\"error\":\"Check the network, location and display settings.\"}");
}

static esp_err_t unavailable(httpd_req_t *req)
{
    return error(req, "503 Service Unavailable", "{\"error\":\"Could not complete the request. Check the panel.\"}");
}

static esp_err_t conflict(httpd_req_t *req)
{
    return error(req, "409 Conflict", "{\"error\":\"Settings changed. Reload setup to read the latest settings.\"}");
}

static esp_err_t inactive(httpd_req_t *req)
{
    return settings_revision() != session_revision ? conflict(req)
                                                   : error(req, "403 Forbidden", "{\"error\":\"Setup closed.\"}");
}

static esp_err_t settings_error(httpd_req_t *req, const char *reason)
{
    if (!strcmp(reason, "stale_revision")) {
        return conflict(req);
    }
    if (!strncmp(reason, "image_", 6)) {
        return error(req, "503 Service Unavailable",
                     "{\"error\":\"Image unavailable. Connect over USB to check the saved image.\"}");
    }
    return !strcmp(reason, "invalid_config") ? invalid(req) : unavailable(req);
}

static bool schedule_allowed(const cJSON *field)
{
    schedule_config_t proposed;
    if (!schedule_read(&proposed, field)) {
        return false;
    }
    panel_config_t cfg;
    settings_read(&cfg);
    bool ok = schedule_local_edit(&cfg.schedule, &proposed);
    mbedtls_platform_zeroize(&cfg, sizeof(cfg));
    return ok;
}

// The hotspot also supports Wi-Fi recovery. LAN edits are limited to panel preferences.
static bool patch_allowed(const char *body, uint8_t *upload_slot)
{
    if (!json_fields_valid(body)) {
        return false;
    }
    cJSON *obj = cJSON_ParseWithOpts(body, NULL, true);
    bool ok = cJSON_IsObject(obj);
    const cJSON *field;
    cJSON_ArrayForEach(field, obj)
    {
        ok = !strcmp(field->string, "schedule") ? schedule_allowed(field) : web_field_allowed(field->string, lan);
        if (!ok) {
            break;
        }
    }
    if (ok && upload_slot) {
        const cJSON *slot = cJSON_GetObjectItemCaseSensitive(obj, "imageSlot");
        ok = cJSON_IsNumber(slot) && slot->valueint >= 1 && slot->valueint <= IMAGE_SLOT_COUNT &&
             slot->valuedouble == slot->valueint;
        if (ok) {
            *upload_slot = slot->valueint;
        }
    }
    cJSON_Delete(obj);
    return ok;
}

static esp_err_t get_settings(httpd_req_t *req)
{
    panel_config_t cfg;
    const char *images[IMAGE_SLOT_COUNT];
    uint32_t revision = settings_snapshot(&cfg, images);
    const char *panel = config_panel_name(cfg.panel);
    cJSON *root = config_public_fields(&cfg);
    mbedtls_platform_zeroize(&cfg, sizeof(cfg));
    cJSON_DeleteItemFromObjectCaseSensitive(root, "deviceName");
    cJSON_DeleteItemFromObjectCaseSensitive(root, "lanSetup");
    if (lan) {
        cJSON_DeleteItemFromObjectCaseSensitive(root, "ssid");
        cJSON_DeleteItemFromObjectCaseSensitive(root, "open");
    }
    cJSON *slots = cJSON_CreateStringArray(images, IMAGE_SLOT_COUNT);
    bool ok = cJSON_AddItemToObject(root, "images", slots);
    if (!ok) {
        cJSON_Delete(slots);
    }
    ok = ok && cJSON_AddStringToObject(root, "panel", panel) && cJSON_AddNumberToObject(root, "revision", revision) &&
         cJSON_AddStringToObject(root, "version", esp_app_get_description()->version) &&
         cJSON_AddBoolToObject(root, "lanActive", lan);
    char *json = ok ? cJSON_PrintUnformatted(root) : NULL;
    cJSON_Delete(root);
    if (!json) {
        return unavailable(req);
    }
    // A USB write could have completed while reading the public snapshot.
    esp_err_t err = revision == session_revision && active(false) ? httpd_resp_sendstr(req, json) : inactive(req);
    free(json);
    return err;
}

static esp_err_t networks(httpd_req_t *req, bool scan)
{
    char json[960];
    return find_networks(scan, json, sizeof(json)) ? unavailable(req) : httpd_resp_sendstr(req, json);
}

static esp_err_t preview(httpd_req_t *req, const char *patch, uint32_t revision)
{
    bool sample;
    uint8_t *frame = malloc(DISPLAY_GRAY_BYTES);
    if (!frame) {
        return unavailable(req);
    }
    const char *reason = settings_preview(revision, patch, frame, &sample);
    if (reason || !active(false)) {
        free(frame);
        return reason ? settings_error(req, reason) : inactive(req);
    }
    httpd_resp_set_type(req, "application/octet-stream");
    httpd_resp_set_hdr(req, "X-InkPanel-Sample", sample ? "1" : "0");
    esp_err_t err = httpd_resp_send(req, (const char *)frame, DISPLAY_GRAY_BYTES);
    free(frame);
    return err;
}

static bool matches_revision(httpd_req_t *req, uint32_t revision)
{
    char header[11];
    return httpd_req_get_hdr_value_str(req, "X-InkPanel-Revision", header, sizeof(header)) == ESP_OK &&
           setup_revision_matches(header, revision);
}

static esp_err_t dispatch(httpd_req_t *req, const char *body, uint32_t revision, const uint8_t *pixels)
{
    bool save = pixels || !strcmp(req->uri, "/api/save");
    bool close = !strcmp(req->uri, "/api/close");
    bool render = !strcmp(req->uri, "/api/preview");
    uint8_t slot = 0;
    if ((save || render) && !patch_allowed(body, pixels ? &slot : NULL)) {
        return invalid(req);
    }
    if (pixels) {
        char flag[2];
        esp_err_t rc = httpd_req_get_hdr_value_str(req, "X-InkPanel-Replace", flag, sizeof(flag));
        if (rc != ESP_ERR_NOT_FOUND && (rc != ESP_OK || strcmp(flag, "1"))) {
            return invalid(req);
        }
        // The commit checks this revision again while holding the settings lock.
        panel_config_t cfg;
        uint32_t current = settings_read(&cfg);
        bool occupied = cfg.image_ids[slot - 1] != 0;
        mbedtls_platform_zeroize(&cfg, sizeof(cfg));
        if (current != revision) {
            return conflict(req);
        }
        if (!setup_upload_allowed(lan, occupied, rc == ESP_OK)) {
            return error(req, "400 Bad Request",
                         "{\"error\":\"Choose an empty slot or use the hotspot to replace a photo.\"}");
        }
        if (occupied) {
            const char *reason = settings_read_saved_image(revision, slot, NULL);
            if (reason) {
                return settings_error(req, reason);
            }
        }
    }
    // The form may have gone stale while receiving the body.
    if (!active(true) || revision != session_revision) {
        return conflict(req);
    }
    if (render) {
        return preview(req, body, revision);
    }
    if (!strcmp(req->uri, "/api/networks")) {
        return networks(req, true);
    }
    if (!save && !close) {
        return httpd_resp_sendstr(req, "{\"ok\":true}");
    }

    // Reserve the reply before a save can change the revision. A tap can
    // request shutdown while the HTTP task is sending, without waiting on it.
    xSemaphoreTake(guard, portMAX_DELAY);
    if (stopping || (!lan && setup.closing)) {
        xSemaphoreGive(guard);
        return inactive(req);
    }
    setup.replying = !lan;
    const char *reason = NULL;
    if (save) {
        uint32_t saved;
        reason =
            pixels ? settings_save_image(revision, slot, body, pixels, &saved) : settings_save(revision, body, &saved);
        if (!reason && lan) {
            session_revision = saved;
        }
    }
    xSemaphoreGive(guard);

    esp_err_t err = reason ? settings_error(req, reason) : httpd_resp_sendstr(req, "{\"ok\":true}");
    if (!lan) {
        xSemaphoreTake(guard, portMAX_DELAY);
        setup_replied(&setup, inkpanel_millis(), !reason);
        xSemaphoreGive(guard);
    }
    if (on_change) {
        on_change();
    }
    return err;
}

static esp_err_t post(httpd_req_t *req)
{
    bool upload = !strcmp(req->uri, "/api/image");
    size_t frame = upload ? IMAGE_BYTES : 0;
    if (req->content_len <= frame || req->content_len > JSON_FIELDS_MAX + frame) {
        return invalid(req);
    }
    char checksum[9];
    if (upload && httpd_req_get_hdr_value_str(req, "X-InkPanel-CRC32", checksum, sizeof(checksum)) != ESP_OK) {
        return invalid(req);
    }
    uint32_t revision = session_revision;
    if (!matches_revision(req, revision)) {
        return conflict(req);
    }
    char *body = malloc(req->content_len + 1);
    if (!body) {
        return unavailable(req);
    }
    size_t pos = 0;
    uint32_t start = inkpanel_millis();
    while (pos < req->content_len) {
        int n = httpd_req_recv(req, body + pos, req->content_len - pos);
        if (n <= 0 || (uint32_t)inkpanel_millis() - start > (upload ? 15000 : 5000) || stopping) {
            mbedtls_platform_zeroize(body, req->content_len + 1);
            free(body);
            return ESP_FAIL;
        }
        pos += n;
    }
    body[pos] = 0;
    esp_err_t result;
    const uint8_t *pixels = upload ? unpack_upload(body, pos, checksum) : NULL;
    if (upload && !pixels) {
        result =
            error(req, "400 Bad Request", "{\"error\":\"Photo transfer incomplete. Choose the photo and try again.\"}");
    } else if (!upload && memchr(body, 0, pos)) {
        result = invalid(req);
    } else if (!active(false)) {
        result = inactive(req);
    } else {
        result = dispatch(req, body, revision, pixels);
    }
    mbedtls_platform_zeroize(body, pos + 1);
    free(body);
    return result;
}

static esp_err_t handle(httpd_req_t *req)
{
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    if (!allowed(req)) {
        return error(req, "403 Forbidden", "{\"error\":\"Check the device address.\"}");
    }
    if (!active(false)) {
        return inactive(req);
    }
    if (req->method == HTTP_GET && !strcmp(req->uri, "/")) {
        extern const char page[] asm("_binary_index_html_start");
        httpd_resp_set_type(req, "text/html; charset=utf-8");
        httpd_resp_set_hdr(req, "Referrer-Policy", "same-origin");
        httpd_resp_set_hdr(
            req, "Content-Security-Policy",
            "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; "
            "connect-src 'self'; img-src data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
        return httpd_resp_sendstr(req, page);
    }
    httpd_resp_set_type(req, "application/json");
    // A new AP can reuse the same address, password and settings revision.
    char header[sizeof(setup_id)] = {0};
    esp_err_t err = httpd_req_get_hdr_value_str(req, "X-InkPanel-Setup", header, sizeof(header));
    if ((err != ESP_OK && err != ESP_ERR_NOT_FOUND) ||
        !setup_session_matches(header, setup_id, req->method == HTTP_GET)) {
        return inactive(req);
    }
    if (req->method == HTTP_GET) {
        httpd_resp_set_hdr(req, "X-InkPanel-Setup", setup_id);
    }
    if (req->method == HTTP_GET) {
        if (!active(true)) {
            return inactive(req);
        }
        return !strcmp(req->uri, "/api/networks") ? networks(req, false) : get_settings(req);
    }
    return post(req);
}

static esp_err_t start(const panel_config_t *config, uint32_t revision, bool station)
{
    if (server || !config || !revision || revision != settings_revision()) {
        return ESP_ERR_INVALID_STATE;
    }
    lan = station;
    esp_netif_t *netif = esp_netif_get_handle_from_ifkey(lan ? "WIFI_STA_DEF" : "WIFI_AP_DEF");
    memset(&iface, 0, sizeof(iface));
    if (!netif || esp_netif_get_netif_impl_name(netif, iface.ifr_name) != ESP_OK || !iface.ifr_name[0]) {
        return ESP_FAIL;
    }
    if (lan) {
        generation = network_link_generation();
        if (!config->lan_setup || !config->password[0] || !network_station_ipv4(address) ||
            generation != network_link_generation()) {
            return ESP_ERR_INVALID_STATE;
        }
        snprintf(hostname, sizeof(hostname), "%s.local", config->device_name);
    } else {
        if (!network_is_setup()) {
            return ESP_ERR_INVALID_STATE;
        }
        strcpy(address, SETUP_HOST);
    }

    snprintf(setup_id, sizeof(setup_id), "%08" PRIx32, esp_random());
    session_revision = revision;
    stopping = false;
    setup = (setup_timer_t){.activity = inkpanel_millis()};
    httpd_config_t opts = HTTPD_DEFAULT_CONFIG();
    opts.if_name = &iface;
    opts.max_req_hdr_len = 2048;
    opts.stack_size = 10240;
    opts.max_open_sockets = 4;
    opts.max_uri_handlers = 9;
    opts.lru_purge_enable = true;
    opts.recv_wait_timeout = 2;
    opts.send_wait_timeout = 3;
    esp_err_t err = httpd_start(&server, &opts);
    if (err != ESP_OK) {
        server = NULL;
        return err;
    }
    // Only hotspot mode has an idle timer, an exit action and a scan. On the LAN a scan would drop the link.
    static const struct {
        const char *path;
        httpd_method_t method;
        bool hotspot;
    } routes[] = {
        {"/", HTTP_GET, false},          {"/api/config", HTTP_GET, false},  {"/api/preview", HTTP_POST, false},
        {"/api/save", HTTP_POST, false}, {"/api/image", HTTP_POST, false},  {"/api/activity", HTTP_POST, true},
        {"/api/close", HTTP_POST, true}, {"/api/networks", HTTP_GET, true}, {"/api/networks", HTTP_POST, true},
    };

    for (size_t i = 0; i < sizeof(routes) / sizeof(routes[0]); ++i) {
        if (lan && routes[i].hotspot) {
            continue;
        }
        httpd_uri_t route = {.uri = routes[i].path, .method = routes[i].method, .handler = handle};
        err = httpd_register_uri_handler(server, &route);
        if (err != ESP_OK) {
            web_stop();
            return err;
        }
    }
    if (lan) {
        mdns_started = mdns_init() == ESP_OK;
        advertised = mdns_started && mdns_hostname_set(config->device_name) == ESP_OK &&
                     mdns_service_add(NULL, "_http", "_tcp", 80, NULL, 0) == ESP_OK;
        xSemaphoreTake(guard, portMAX_DELAY);
        online = true;
        xSemaphoreGive(guard);
    }
    return ESP_OK;
}

esp_err_t web_start_ap(const panel_config_t *config, uint32_t revision, web_networks_t networks)
{
    find_networks = networks;
    return start(config, revision, false);
}

// Run only on the normal station, never on a temporary network check.
void web_service(const panel_config_t *config, uint32_t revision, bool allow)
{
    bool wanted = allow && config->lan_setup;
    uint32_t link = network_link_generation();
    if (server && (!wanted || generation != link)) {
        web_stop();
    }
    if (!wanted || !network_status().has_ip) {
        retry = 0;
        return;
    }

    if (server) {
        if (session_revision != revision) {
            xSemaphoreTake(guard, portMAX_DELAY);
            if (revision == settings_revision()) {
                session_revision = revision;
            }
            xSemaphoreGive(guard);
        }
    } else if (generation != link || inkpanel_millis() >= retry) {
        generation = link;
        retry = 0;
        esp_err_t err = start(config, revision, true);
        if (err != ESP_OK) {
            ESP_LOGW("web", "Local management unavailable (%s)", esp_err_to_name(err));
            retry = inkpanel_millis() + 15000;
        }
    }
}

int64_t web_deadline(void)
{
    if (!server || lan) {
        return retry ? retry : INT64_MAX;
    }
    xSemaphoreTake(guard, portMAX_DELAY);
    int64_t deadline = setup_deadline(&setup, inkpanel_millis(), settings_revision() == session_revision);
    xSemaphoreGive(guard);
    return deadline;
}

bool web_finished(bool tap)
{
    xSemaphoreTake(guard, portMAX_DELAY);
    setup.closing |= tap;
    int64_t now = inkpanel_millis();
    bool done = setup_deadline(&setup, now, settings_revision() == session_revision) <= now;
    if (done) {
        stopping = true;
    }
    xSemaphoreGive(guard);
    return done;
}

void web_stop(void)
{
    stopping = true;
    retry = 0;
    xSemaphoreTake(guard, portMAX_DELAY);
    online = false;
    xSemaphoreGive(guard);
    if (mdns_started) {
        mdns_free();
        mdns_started = false;
    }
    if (server) {
        ESP_ERROR_CHECK(httpd_stop(server));
        server = NULL;
    }
}
