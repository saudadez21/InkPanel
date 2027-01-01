#include "inkpanel/weather.h"

#include <limits.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "esp_crt_bundle.h"
#include "esp_http_client.h"

static const char *read_forecast(esp_http_client_handle_t client, char *body, int capacity)
{
    int64_t length = esp_http_client_fetch_headers(client);
    if (length < 0) {
        return length == -ESP_ERR_HTTP_EAGAIN ? "weather_timeout" : "weather_connection";
    }
    if (esp_http_client_get_status_code(client) != 200) {
        return "weather_http";
    }
    if (length >= capacity) {
        return "weather_invalid";
    }

    // Chunked responses report zero length. Read one byte beyond the usable
    // payload so an oversized response cannot look like an exact fit.
    int n = esp_http_client_read_response(client, body, capacity);
    if (n <= 0 || n >= capacity || (length && n != length) || !esp_http_client_is_complete_data_received(client) ||
        memchr(body, '\0', (size_t)n)) {
        return "weather_incomplete";
    }
    body[n] = '\0';
    return NULL;
}

static const char *weather_download(char *body, size_t capacity, const char *url)
{
    if (!body || !capacity) {
        return "weather_failed";
    }
    body[0] = '\0';
    if (!url || strncmp(url, "https://", 8) || capacity > INT_MAX) {
        return "weather_failed";
    }

    const esp_http_client_config_t config = {
        .url = url,
        .method = HTTP_METHOD_GET,
        .crt_bundle_attach = esp_crt_bundle_attach,
        .disable_auto_redirect = true,
        // A healthy connection can still wait more than 15 s for the first byte.
        .timeout_ms = 25000,
        .buffer_size_tx = 1024,
    };
    esp_http_client_handle_t client = esp_http_client_init(&config);
    if (!client) {
        return "weather_failed";
    }
    const char *error =
        esp_http_client_open(client, 0) == ESP_OK ? read_forecast(client, body, (int)capacity) : "weather_connection";
    esp_http_client_cleanup(client);
    return error;
}

const char *weather_fetch(weather_t *last, const weather_location_t *location)
{
    char url[WEATHER_URL_SIZE];
    if (!last || !location || !weather_url(url, sizeof(url), location)) {
        return "weather_failed";
    }
    char *body = malloc(WEATHER_BODY_SIZE);
    if (!body) {
        return "weather_failed";
    }
    const char *error = weather_download(body, WEATHER_BODY_SIZE, url);
    if (!error && !weather_accept(last, location, body, (int64_t)time(NULL))) {
        error = "weather_invalid";
    }
    free(body);
    return error;
}
