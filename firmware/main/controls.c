#include "controls.h"

#include "app.h"
#include "driver/gpio.h"
#include "freertos/FreeRTOS.h"
#include "freertos/timers.h"
#include "inkpanel/board.h"
#include "inkpanel/clock.h"

static button_t button;
static portMUX_TYPE lock = portMUX_INITIALIZER_UNLOCKED;

// The timer task owns the LED. Only the main task acts on a gesture.
static void sample_boot(TimerHandle_t timer)
{
    (void)timer;
    static bool lit;
    bool pressed = !gpio_get_level(INKPANEL_BOOT_BUTTON);
    uint32_t now = (uint32_t)inkpanel_millis();
    portENTER_CRITICAL(&lock);
    bool held = button.raw || button.down;
    bool on = button_sample(&button, pressed, now);
    bool changed = held != (button.raw || button.down);
    portEXIT_CRITICAL(&lock);
    if (changed) {
        app_wake();
    }
    if (lit != on) {
        gpio_set_level(INKPANEL_USER_LED, on ? INKPANEL_USER_LED_ON : !INKPANEL_USER_LED_ON);
        lit = on;
    }
}

button_event_t controls_take(bool defer, bool *pressed)
{
    portENTER_CRITICAL(&lock);
    button_event_t event = button_take(&button, defer, pressed);
    portEXIT_CRITICAL(&lock);
    return event;
}

void controls_start(void)
{
    const gpio_config_t key = {
        .pin_bit_mask = 1ULL << INKPANEL_BOOT_BUTTON,
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_ENABLE,
    };
    ESP_ERROR_CHECK(gpio_config(&key));
    ESP_ERROR_CHECK(gpio_set_level(INKPANEL_USER_LED, !INKPANEL_USER_LED_ON));
    ESP_ERROR_CHECK(gpio_set_direction(INKPANEL_USER_LED, GPIO_MODE_OUTPUT));
    // Keep BOOT responsive if the ESP timer counter jumps backwards.
    TimerHandle_t timer = xTimerCreate("boot", pdMS_TO_TICKS(20), pdTRUE, NULL, sample_boot);
    ESP_ERROR_CHECK(timer ? ESP_OK : ESP_ERR_NO_MEM);
    ESP_ERROR_CHECK(xTimerStart(timer, 0) == pdPASS ? ESP_OK : ESP_FAIL);
}
