#include "panel.h"

#include "driver/gpio.h"
#include "driver/spi_master.h"
#include "esp_check.h"
#include "esp_rom_sys.h"
#include "inkpanel/clock.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "inkpanel/board.h"

static const char *TAG = "panel";
static spi_device_handle_t spi;
static int last_busy_ms = -1;

int display_last_busy_ms(void)
{
    return last_busy_ms;
}

static esp_err_t init_bus(void)
{
    if (spi) {
        return ESP_OK;
    }
    gpio_config_t io = {
        .pin_bit_mask = (1ULL << INKPANEL_EPD_DC) | (1ULL << INKPANEL_EPD_RST),
        .mode = GPIO_MODE_OUTPUT,
    };
    ESP_RETURN_ON_ERROR(gpio_config(&io), TAG, "DC/RST");
    ESP_RETURN_ON_ERROR(gpio_set_level(INKPANEL_EPD_RST, 1), TAG, "RST");
    io.pin_bit_mask = 1ULL << INKPANEL_EPD_BUSY;
    io.mode = GPIO_MODE_INPUT;
    ESP_RETURN_ON_ERROR(gpio_config(&io), TAG, "BUSY");

    spi_bus_config_t bus = {
        .mosi_io_num = INKPANEL_EPD_MOSI,
        .miso_io_num = -1,
        .sclk_io_num = INKPANEL_EPD_SCK,
        .quadwp_io_num = -1,
        .quadhd_io_num = -1,
        .max_transfer_sz = DISPLAY_BYTES,
    };
    spi_device_interface_config_t device = {
        .mode = 0,
        .clock_speed_hz = 4000000,
        .spics_io_num = INKPANEL_EPD_CS,
        .queue_size = 1,
    };
    ESP_RETURN_ON_ERROR(spi_bus_initialize(SPI2_HOST, &bus, SPI_DMA_CH_AUTO), TAG, "SPI2");
    esp_err_t err = spi_bus_add_device(SPI2_HOST, &device, &spi);
    if (err != ESP_OK) {
        spi_bus_free(SPI2_HOST);
    }
    return err;
}

static esp_err_t transfer(bool data, const uint8_t *bytes, size_t length)
{
    ESP_RETURN_ON_ERROR(gpio_set_level(INKPANEL_EPD_DC, data), TAG, "DC");
    spi_transaction_t tx = {.length = length * 8, .tx_buffer = bytes};
    return spi_device_polling_transmit(spi, &tx);
}

static esp_err_t command(uint8_t op, const uint8_t *data, size_t length)
{
    ESP_RETURN_ON_ERROR(transfer(false, &op, 1), TAG, "command 0x%02x", op);
    return length ? transfer(true, data, length) : ESP_OK;
}

static esp_err_t write_reg(uint8_t op, uint8_t value)
{
    return command(op, &value, 1);
}

static esp_err_t wait_idle(const char *step, int timeout_ms, bool require_busy)
{
    int64_t start = inkpanel_millis();
    // The rising edge follows activation by about 27 us on this module.
    esp_rom_delay_us(1000);
    bool seen = false;
    for (;;) {
        int elapsed = (int)(inkpanel_millis() - start);
        if (gpio_get_level(INKPANEL_EPD_BUSY)) {
            seen = true;
        } else if (seen || !require_busy) {
            if (require_busy) {
                last_busy_ms = elapsed;
            }
            ESP_LOGI(TAG, "%s idle after %d ms", step, elapsed);
            return ESP_OK;
        } else if (elapsed >= 50) {
            ESP_LOGE(TAG, "%s BUSY never asserted", step);
            return ESP_ERR_TIMEOUT;
        }
        if (elapsed >= timeout_ms) {
            ESP_LOGE(TAG, "%s BUSY high for %d ms", step, elapsed);
            return ESP_ERR_TIMEOUT;
        }
        vTaskDelay(1);
    }
}

static esp_err_t reset(void)
{
    // A long low pulse can switch off the Waveshare V2 power circuit.
    ESP_RETURN_ON_ERROR(gpio_set_level(INKPANEL_EPD_RST, 1), TAG, "RST");
    vTaskDelay(pdMS_TO_TICKS(100) + 1);
    ESP_RETURN_ON_ERROR(gpio_set_level(INKPANEL_EPD_RST, 0), TAG, "RST");
    esp_rom_delay_us(2000);
    ESP_RETURN_ON_ERROR(gpio_set_level(INKPANEL_EPD_RST, 1), TAG, "RST");
    vTaskDelay(pdMS_TO_TICKS(100) + 1);
    ESP_RETURN_ON_ERROR(wait_idle("reset", 1000, false), TAG, "reset failed");
    ESP_RETURN_ON_ERROR(command(0x12, NULL, 0), TAG, "soft reset");
    return wait_idle("soft reset", 1000, false);
}

static esp_err_t activate(uint8_t control)
{
    ESP_RETURN_ON_ERROR(write_reg(0x22, control), TAG, "update control");
    ESP_RETURN_ON_ERROR(command(0x20, NULL, 0), TAG, "activate");
    if (control == 0x91) {
        return wait_idle("waveform", 1000, false);
    }
    return wait_idle("refresh", 30000, true);
}

static esp_err_t set_window(display_window_t box)
{
    int last_y = box.y1 - 1;
    uint8_t x[] = {box.x0, box.x1 - 1};
    uint8_t y[] = {box.y0, box.y0 >> 8, last_y, last_y >> 8};
    ESP_RETURN_ON_ERROR(command(0x44, x, sizeof(x)), TAG, "X range");
    ESP_RETURN_ON_ERROR(command(0x45, y, sizeof(y)), TAG, "Y range");
    ESP_RETURN_ON_ERROR(write_reg(0x4e, box.x0), TAG, "X cursor");
    return command(0x4f, y, 2);
}

static esp_err_t write_plane(uint8_t op, const uint8_t *frame, display_window_t box)
{
    ESP_RETURN_ON_ERROR(set_window(box), TAG, "window");
    ESP_RETURN_ON_ERROR(command(op, NULL, 0), TAG, "RAM");
    int width = box.x1 - box.x0;
    if (width == DISPLAY_STRIDE) {
        return transfer(true, frame + box.y0 * DISPLAY_STRIDE, width * (box.y1 - box.y0));
    }
    for (int row = box.y0; row < box.y1; ++row) {
        ESP_RETURN_ON_ERROR(transfer(true, frame + row * DISPLAY_STRIDE + box.x0, width), TAG, "RAM row %d", row);
    }
    return ESP_OK;
}

static esp_err_t refresh_gray(const uint8_t *high, const uint8_t *low, display_window_t screen)
{
    // Waveshare EPD 4.2 V2 LUT_ALL. The six trailing settings go to separate
    // registers after the waveform. Source and license in firmware/NOTICE.txt.
    static const uint8_t waveform[] = {
        0x01, 0x0a, 0x1b, 0x0f, 0x03, 0x01, 0x01, 0x05, 0x0a, 0x01, 0x0a, 0x01, 0x01, 0x01, 0x05, 0x08, 0x03, 0x02,
        0x04, 0x01, 0x01, 0x01, 0x04, 0x04, 0x02, 0x00, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x01, 0x01, 0x01,
        0x00, 0x00, 0x00, 0x00, 0x01, 0x01, 0x01, 0x0a, 0x1b, 0x0f, 0x03, 0x01, 0x01, 0x05, 0x4a, 0x01, 0x8a, 0x01,
        0x01, 0x01, 0x05, 0x48, 0x03, 0x82, 0x84, 0x01, 0x01, 0x01, 0x84, 0x84, 0x82, 0x00, 0x01, 0x01, 0x01, 0x00,
        0x00, 0x00, 0x00, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x01, 0x01, 0x01, 0x0a, 0x1b, 0x8f, 0x03, 0x01,
        0x01, 0x05, 0x4a, 0x01, 0x8a, 0x01, 0x01, 0x01, 0x05, 0x48, 0x83, 0x82, 0x04, 0x01, 0x01, 0x01, 0x04, 0x04,
        0x02, 0x00, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x01, 0x01,
        0x01, 0x8a, 0x1b, 0x8f, 0x03, 0x01, 0x01, 0x05, 0x4a, 0x01, 0x8a, 0x01, 0x01, 0x01, 0x05, 0x48, 0x83, 0x02,
        0x04, 0x01, 0x01, 0x01, 0x04, 0x04, 0x02, 0x00, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x01, 0x01, 0x01,
        0x00, 0x00, 0x00, 0x00, 0x01, 0x01, 0x01, 0x8a, 0x9b, 0x8f, 0x03, 0x01, 0x01, 0x05, 0x4a, 0x01, 0x8a, 0x01,
        0x01, 0x01, 0x05, 0x48, 0x03, 0x42, 0x04, 0x01, 0x01, 0x01, 0x04, 0x04, 0x42, 0x00, 0x01, 0x01, 0x01, 0x00,
        0x00, 0x00, 0x00, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00,
    };
    _Static_assert(sizeof(waveform) == 227, "V2 waveform length");
    const uint8_t planes[] = {0, 0};
    const uint8_t booster[] = {0x8b, 0x9c, 0xa4, 0x0f};
    const uint8_t source[] = {0x41, 0xa8, 0x32};
    ESP_RETURN_ON_ERROR(command(0x21, planes, sizeof(planes)), TAG, "gray planes");
    ESP_RETURN_ON_ERROR(write_reg(0x3c, 0x03), TAG, "border");
    ESP_RETURN_ON_ERROR(command(0x0c, booster, sizeof(booster)), TAG, "booster");
    ESP_RETURN_ON_ERROR(command(0x32, waveform, sizeof(waveform)), TAG, "gray LUT");
    ESP_RETURN_ON_ERROR(write_reg(0x3f, 0x07), TAG, "LUT end");
    ESP_RETURN_ON_ERROR(write_reg(0x03, 0x17), TAG, "gate");
    ESP_RETURN_ON_ERROR(command(0x04, source, sizeof(source)), TAG, "source");
    ESP_RETURN_ON_ERROR(write_reg(0x2c, 0x30), TAG, "VCOM");
    ESP_RETURN_ON_ERROR(write_reg(0x11, 0x03), TAG, "data entry");
    ESP_RETURN_ON_ERROR(set_window(screen), TAG, "window");
    ESP_RETURN_ON_ERROR(wait_idle("gray setup", 1000, false), TAG, "gray setup");
    // With the V2 LUT, gray levels 0..3 map to (0x24, 0x26) = 00, 10, 01, 11.
    ESP_RETURN_ON_ERROR(command(0x24, low, DISPLAY_BYTES), TAG, "gray low");
    ESP_RETURN_ON_ERROR(command(0x26, high, DISPLAY_BYTES), TAG, "gray high");
    return activate(0xcf);
}

static esp_err_t refresh(display_mode_t mode, const uint8_t *previous, const uint8_t *current, display_window_t box)
{
    const display_window_t screen = {0, 0, DISPLAY_STRIDE, DISPLAY_HEIGHT};
    if (mode == DISPLAY_GRAY) {
        return refresh_gray(previous, current, screen);
    }
    const bool partial = mode == DISPLAY_PARTIAL;
    const uint8_t planes[] = {partial ? 0x00 : 0x40, 0x00};
    ESP_RETURN_ON_ERROR(command(0x21, planes, sizeof(planes)), TAG, "planes");
    ESP_RETURN_ON_ERROR(write_reg(0x3c, partial ? 0x80 : 0x05), TAG, "border");
    if (mode == DISPLAY_FAST) {
        ESP_RETURN_ON_ERROR(write_reg(0x1a, 0x6e), TAG, "fast waveform selection");
        ESP_RETURN_ON_ERROR(activate(0x91), TAG, "load fast waveform");
    }
    ESP_RETURN_ON_ERROR(write_reg(0x11, 0x03), TAG, "data entry");
    // Sleep loses both planes. Rebuild them without an on-screen activation.
    const uint8_t *base = partial ? previous : current;
    ESP_RETURN_ON_ERROR(write_plane(0x26, base, screen), TAG, "old plane");
    ESP_RETURN_ON_ERROR(write_plane(0x24, base, screen), TAG, "new plane");
    if (partial) {
        ESP_RETURN_ON_ERROR(write_plane(0x24, current, box), TAG, "patch");
        return activate(0xff);
    }
    return activate(mode == DISPLAY_FAST ? 0xc7 : 0xf7);
}

static esp_err_t sleep_panel(void)
{
    ESP_RETURN_ON_ERROR(write_reg(0x10, 0x01), TAG, "sleep");
    // BUSY can stay high in deep sleep. Only wait for it after the next reset.
    vTaskDelay(pdMS_TO_TICKS(100) + 1);
    return ESP_OK;
}

esp_err_t panel_update(display_mode_t mode, const uint8_t *previous, const uint8_t *current, display_window_t window)
{
    last_busy_ms = -1;
    ESP_RETURN_ON_ERROR(init_bus(), TAG, "bus");
    esp_err_t err = reset();
    if (err == ESP_OK) {
        ESP_LOGI(TAG, "x=%d y=%d w=%d h=%d", window.x0 * 8, window.y0, (window.x1 - window.x0) * 8,
                 window.y1 - window.y0);
        err = refresh(mode, previous, current, window);
    }
    if (err == ESP_OK) {
        err = sleep_panel();
    }
    // One recovery attempt, without another image activation. Preserve the first error.
    if (err != ESP_OK && reset() == ESP_OK) {
        ESP_ERROR_CHECK_WITHOUT_ABORT(sleep_panel());
    }
    return err;
}
