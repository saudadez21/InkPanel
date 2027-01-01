#include "usb.h"

#include <string.h>
#include <time.h>

#include "app.h"
#include "check.h"
#include "push.h"
#include "driver/usb_serial_jtag.h"
#include "esp_app_desc.h"
#include "esp_heap_caps.h"
#include "esp_random.h"
#include "inkpanel/clock.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "inkpanel/board.h"
#include "inkpanel/display.h"
#include "inkpanel/network.h"
#include "inkpanel/web.h"
#include "inkpanel/weather.h"
#include "inkpanel/settings.h"
#include "mbedtls/platform_util.h"

#if CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG_ENABLED || !CONFIG_USJ_ENABLE_USB_SERIAL_JTAG
#error "Reserve USB Serial/JTAG for InkPanel. Regenerate sdkconfig from sdkconfig.defaults."
#endif

static portMUX_TYPE snapshot_mux = portMUX_INITIALIZER_UNLOCKED;
static protocol_status_t snapshot = {.mode = "normal", .weather = "idle", .display = "idle", .busy_ms = -1};
static int64_t received;
static bool started;
static const char *pending_event;
static uint32_t tx_dropped;
static bool reset_pending;

// Even a reset to the same built-in panel must dismiss temporary content.
static const char *reset_settings(uint32_t revision, uint32_t *saved)
{
    const char *error = settings_reset(revision, saved);
    if (!error || !strcmp(error, "reset_incomplete")) {
        portENTER_CRITICAL(&snapshot_mux);
        reset_pending = true;
        portEXIT_CRITICAL(&snapshot_mux);
    }
    return error;
}

bool usb_take_reset(void)
{
    portENTER_CRITICAL(&snapshot_mux);
    bool reset = reset_pending;
    reset_pending = false;
    portEXIT_CRITICAL(&snapshot_mux);
    return reset;
}

static uint32_t new_reset_id(void)
{
    return esp_random() % INT32_MAX + 1;
}
// Only the USB worker can reach recovery, before radio startup.
static bool recovered;
static uint32_t reset_id;

static bool recover_settings(void)
{
    if (recovered || !reset_id || config_recover() != ESP_OK) {
        return false;
    }
    recovered = true;
    reset_id = 0;
    return true;
}

void usb_publish(const protocol_status_t *status, int64_t received_at, const char *event)
{
    if (!started) {
        return;
    }
    portENTER_CRITICAL(&snapshot_mux);
    snapshot = *status;
    received = received_at;
    if (event) {
        // Events are hints. The latest snapshot remains available via status.
        pending_event = event;
    }
    portEXIT_CRITICAL(&snapshot_mux);
}

static void send_event(void)
{
    portENTER_CRITICAL(&snapshot_mux);
    const char *event = pending_event;
    pending_event = NULL;
    portEXIT_CRITICAL(&snapshot_mux);
    if (event && usb_serial_jtag_is_connected()) {
        char line[80];
        int n = protocol_event(line, sizeof(line), event);
        if (!n || usb_serial_jtag_write_bytes(line, n, 0) != n) {
            ++tx_dropped;
        }
    }
}

static protocol_status_t read_status(void)
{
    portENTER_CRITICAL(&snapshot_mux);
    protocol_status_t status = snapshot;
    int64_t updated = received;
    portEXIT_CRITICAL(&snapshot_mux);

    network_status_t net = network_status();
    int64_t now = time(NULL);
    status.uptime_ms = inkpanel_millis();
    status.has_ip = net.has_ip && network_station_ipv4(status.ip);
    status.checking = check_active();
    status.push = push_status();
    if (strcmp(status.mode, "normal")) {
        status.network = "setup";
    } else if (status.has_ip) {
        status.network = "online";
    } else if (net.associated) {
        status.network = "associated";
    } else if (net.retrying) {
        status.network = "retrying";
    }
    status.time_synced = net.time_synced;
    status.saved_revision = settings_revision();
    if (!status.checking && !status.waiting_for_image && status.apply && !strcmp(status.apply, "waiting")) {
        if (status.network && !strcmp(status.network, "unconfigured")) {
            status.apply = "no_wifi";
        } else if (!net.has_ip) {
            status.apply = "connecting";
        } else if (!net.time_synced) {
            status.apply = "syncing";
        } else if (!strcmp(status.weather, "fetching")) {
            status.apply = "fetching";
        }
    }
    if (recovered) {
        status.config_issue = "restart";
        status.last_error = NULL;
    } else if (status.config_issue && !strcmp(status.config_issue, "corrupt")) {
        if (!reset_id) {
            reset_id = new_reset_id();
        }
        status.reset_id = reset_id;
    }
    status.weather_age_s = updated && now >= updated ? now - updated : -1;
    if (updated && !weather_current(updated, now) && strcmp(status.weather, "fetching")) {
        status.weather = "expired";
    }
    status.min_heap = heap_caps_get_minimum_free_size(MALLOC_CAP_8BIT);
    status.largest_block = heap_caps_get_largest_free_block(MALLOC_CAP_8BIT);
    static uint32_t usb_stack;
    static int64_t next_sample;
    if (status.uptime_ms >= next_sample) {
        usb_stack = uxTaskGetStackHighWaterMark(NULL);
        next_sample = status.uptime_ms + 1000;
    }
    status.usb_stack = usb_stack;
    status.tx_dropped = tx_dropped;
    return status;
}

static void usb_worker(void *arg)
{
    _Static_assert(PROTOCOL_FRAME_BYTES == DISPLAY_GRAY_BYTES, "Check the USB image size");
    static const protocol_settings_t api = {
        .json = settings_json,
        .list_images = settings_images_json,
        .revision = settings_revision,
        .save = settings_save,
        .save_image = settings_save_image,
        .clear_image = settings_clear_image,
        .read_image = settings_read_saved_image,
        .reset = reset_settings,
    };
    const protocol_info_t info = {
        .firmware = esp_app_get_description()->version,
        .board = INKPANEL_BOARD_NAME,
        .width = DISPLAY_WIDTH,
        .height = DISPLAY_HEIGHT,
        .settings = &api,
        .network = check_request,
        .show = push_show,
        .resume = push_resume,
        .refresh = push_refresh,
        .management_status = web_management_status,
        .recover = recover_settings,
        .new_reset_id = new_reset_id,
    };
    // One USB task owns the buffers. Keep the task stack available for rendering.
    static protocol_state_t parser;
    static char line[PROTOCOL_RESPONSE_SIZE + 1];
    uint8_t input[256];
    line[0] = '\n';
    size_t burst = 0;
    for (;;) {
        int n = usb_serial_jtag_read_bytes(input, sizeof(input), pdMS_TO_TICKS(100));
        int64_t now = inkpanel_millis();
        protocol_expire(&parser, now);
        if (n <= 0) {
            if (!usb_serial_jtag_is_connected()) {
                protocol_disconnect(&parser);
                check_disconnect();
            }
            burst = 0;
            send_event();
            continue;
        }
        protocol_status_t status = {.uptime_ms = now};
        for (int i = 0; i < n; ++i) {
            if (input[i] == '\n') {
                status = read_status();
            }
            if (protocol_feed(&parser, input[i], &info, &status, line + 1)) {
                // A reset or image erase can commit even if cleanup reports an error.
                if (status.saved_revision != settings_revision()) {
                    app_wake();
                }
                size_t length = strlen(line + 1) + 1;
                line[length] = '\n';
                if (usb_serial_jtag_write_bytes(line, length + 1, pdMS_TO_TICKS(100)) != (int)(length + 1)) {
                    ++tx_dropped;
                }
                mbedtls_platform_zeroize(line + 1, length);
            }
        }
        mbedtls_platform_zeroize(input, n);
        if (!parser.length) {
            send_event();
        }
        // Yield under sustained traffic, not once per USB packet.
        burst += n;
        if (burst >= 4096) {
            vTaskDelay(1);
            burst = 0;
        }
    }
}

esp_err_t usb_start(void)
{
    usb_serial_jtag_driver_config_t config = {.rx_buffer_size = 4096, .tx_buffer_size = 4096};
    esp_err_t err = usb_serial_jtag_driver_install(&config);
    if (err != ESP_OK) {
        return err;
    }
    if (xTaskCreate(usb_worker, "usb", 9216, NULL, 1, NULL) != pdPASS) {
        usb_serial_jtag_driver_uninstall();
        return ESP_ERR_NO_MEM;
    }
    started = true;
    return ESP_OK;
}
