#include <stdio.h>

#include "driver/gpio.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_partition.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "inkpanel/board.h"
#include "inkpanel/network.h"
#include "inkpanel/settings.h"
#include "inkpanel/web.h"
#include "mbedtls/platform_util.h"
#include "nvs_flash.h"

#include "app.h"
#include "controls.h"
#include "display_history.h"
#include "display_worker.h"
#include "forecast.h"
#include "usb.h"

static const char *TAG = "inkpanel";

static bool partition_matches(esp_partition_type_t type, esp_partition_subtype_t subtype, const char *name,
                              uint32_t offset, uint32_t size)
{
    const esp_partition_t *part = esp_partition_find_first(type, subtype, name);
    return part && part->address == offset && part->size == size;
}

static void config_unavailable(esp_err_t err, const char *issue)
{
    ESP_LOGE(TAG, "Settings unavailable (%s). NVS preserved", esp_err_to_name(err));
    if (usb_start() == ESP_OK) {
        protocol_status_t status = {
            .mode = "normal",
            .weather = "idle",
            .display = "idle",
            .busy_ms = -1,
            .main_stack = uxTaskGetStackHighWaterMark(NULL),
            .last_error = "config_unavailable",
            .config_issue = err == ESP_ERR_NO_MEM ? "memory" : issue,
        };
        usb_publish(&status, 0, NULL);
    }
}

static bool load_settings(void)
{
    // Leave a damaged or incompatible namespace intact for USB recovery.
    esp_err_t err = nvs_flash_init();
    if (err != ESP_OK) {
        config_unavailable(err, err == ESP_ERR_NVS_NEW_VERSION_FOUND ? "newer" : "storage");
        return false;
    }

    panel_config_t initial;
    err = config_load(&initial);
    bool provision = err == ESP_ERR_NOT_FOUND;
    if (provision) {
        err = config_provision(&initial);
    }
    if (err == ESP_OK && !settings_init(&initial)) {
        err = ESP_ERR_NO_MEM;
    }
    mbedtls_platform_zeroize(&initial, sizeof(initial));
    if (err != ESP_OK) {
        const char *issue = provision                         ? "storage"
                            : err == ESP_ERR_INVALID_RESPONSE ? "corrupt"
                            : err == ESP_ERR_NOT_SUPPORTED    ? "newer"
                            : err == ESP_ERR_INVALID_VERSION  ? "incompatible"
                                                              : "storage";
        config_unavailable(err, issue);
        return false;
    }
    return true;
}

static void select_onboard_antenna(void)
{
    const gpio_config_t pins = {
        .pin_bit_mask = (1ULL << INKPANEL_RF_ENABLE) | (1ULL << INKPANEL_RF_SELECT),
        .mode = GPIO_MODE_OUTPUT,
    };
    ESP_ERROR_CHECK(gpio_set_level(INKPANEL_RF_SELECT, 0));
    ESP_ERROR_CHECK(gpio_set_level(INKPANEL_RF_ENABLE, 0));
    ESP_ERROR_CHECK(gpio_config(&pins));
}

void app_main(void)
{
    ESP_LOGI(TAG, "InkPanel on %s", INKPANEL_BOARD_NAME);

    // Verify all partition boundaries before opening NVS.
    if (!partition_matches(ESP_PARTITION_TYPE_APP, ESP_PARTITION_SUBTYPE_APP_FACTORY, "factory", 0x10000, 0x370000) ||
        !partition_matches(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_NVS, "nvs", 0x9000, 0x6000) ||
        !partition_matches(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_PHY, "phy_init", 0xf000, 0x1000) ||
        !partition_matches(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_UNDEFINED, "userdata", 0x380000,
                           0x80000)) {
        ESP_LOGE(TAG, "Incompatible partitions. Reinstall the USB package including its partition table.");
        return;
    }
    ESP_LOGI(TAG, "Verified factory partition and data layout (512 KiB userdata)");
    if (!load_settings()) {
        return;
    }

    char hotspot[20];
    uint8_t mac[6];
    ESP_ERROR_CHECK(esp_read_mac(mac, ESP_MAC_WIFI_SOFTAP));
    snprintf(hotspot, sizeof(hotspot), "InkPanel-%02X%02X", mac[4], mac[5]);
    if (!app_events_init()) {
        ESP_LOGE(TAG, "Cannot allocate application signal");
        return;
    }
    ESP_ERROR_CHECK(web_init());
    controls_start();
    select_onboard_antenna();
    ESP_ERROR_CHECK(network_init());
    if (!forecast_start()) {
        ESP_LOGE(TAG, "Cannot allocate forecast worker");
        return;
    }
    display_init(&display_history);
    if (!display_worker_start()) {
        ESP_LOGE(TAG, "Cannot allocate display worker");
        return;
    }
    app_run(hotspot);
}
