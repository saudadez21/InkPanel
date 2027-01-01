#include <stdio.h>

#include "calendar_sample.h"
#include "esp_rom_crc.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "inkpanel/display.h"
#include "pattern.h"
#include "samples.h"
#ifdef PANEL_SNAPSHOT
#include "snapshot.h"
#endif

#if !CONFIG_APP_BUILD_TYPE_RAM || CONFIG_APP_BUILD_USE_FLASH_SECTIONS
#error "The display check must run entirely in RAM"
#endif

static uint8_t frame[DISPLAY_GRAY_BYTES];
static const char *const names[] = {"auto", "full", "fast", "partial", "skipped"};

static bool render_sample(int key)
{
    const char *label;
    bool rendered;
    if (key == 'K') {
        label = "calendar";
        rendered = calendar_sample(frame);
#ifdef PANEL_SNAPSHOT
    } else if (key == 'W') {
        extern const char snapshot[] asm("_binary_forecast_start");
        weather_view_t view;
        label = "snapshot";
        rendered = snapshot_view(&view, snapshot) && dashboard_render(frame, sizeof(frame), &view.forecast);
#endif
    } else {
        forecast_t sample = sample_forecast();
        label = "weather";
        rendered = dashboard_render(frame, sizeof(frame), &sample);
    }
    if (rendered) {
        printf("panel: sample=%s crc32=%08lx\n", label, (unsigned long)esp_rom_crc32_le(0, frame, sizeof(frame)));
    }
    return rendered;
}

void app_main(void)
{
    display_options_t options = DISPLAY_DEFAULTS;
    bool moved = false;
    int sample = 0; // Zero selects the monochrome test card.
    bool valid = false;
    int64_t next_update = 0;
    printf("InkPanel RAM test ready\n");
    for (;;) {
        int key = getchar();
        if (key == EOF) {
            clearerr(stdin);
            vTaskDelay(1);
            continue;
        }
        int64_t now = esp_timer_get_time();
        int remaining = now < next_update ? (int)((next_update - now + 999999) / 1000000) : 0;
        if (key == '?') {
            printf("READY wait=%d valid=%d moved=%d dark=%d rotation=%d\n", remaining, valid, moved, options.dark,
                   options.rotate_180 ? 180 : 0);
            continue;
        }
        if (key == 'v') {
            // Use only the scratch buffer. The driver owns its previous physical frame.
            bool weather = render_sample('1');
            bool calendar = render_sample('K');
            printf("DONE v %s\n", weather && calendar ? "ESP_OK" : "invalid sample");
            continue;
        }
        if (key == 's' && !valid) {
            printf("No reference frame\n");
            continue;
        }
        display_options_t request = options;
        bool right = moved;
        int selected = sample;
        switch (key) {
        case 'K':
        case '1':
#ifdef PANEL_SNAPSHOT
        case 'W':
#endif
            request.mode = DISPLAY_FULL;
            selected = key;
            break;
        case 'f':
            request = (display_options_t)DISPLAY_DEFAULTS;
            request.mode = DISPLAY_FULL;
            selected = 0;
            right = false;
            break;
        case 'q':
        case 'p':
        case 'a':
            selected = 0;
            request.mode = key == 'q' ? DISPLAY_FAST : (key == 'p' ? DISPLAY_PARTIAL : DISPLAY_AUTO);
            right = !moved;
            break;
        case 'd':
            request.mode = DISPLAY_FULL;
            request.dark = !options.dark;
            break;
        case 'r':
            request.mode = DISPLAY_FULL;
            request.rotate_180 = !options.rotate_180;
            break;
        case 's':
            request.mode = DISPLAY_AUTO;
            break;
        default:
            continue;
        }
        if (remaining && key != 's') {
            printf("WAIT %d\n", remaining);
            continue;
        }
        if (selected) {
            if (!render_sample(selected)) {
                printf("Invalid sample\n");
                continue;
            }
        } else {
            panel_pattern(frame, right);
        }
        display_mode_t applied = DISPLAY_SKIPPED;
        esp_err_t err = selected ? display_present_gray(frame, sizeof(frame), request, &applied)
                                 : display_present(frame, DISPLAY_BYTES, request, &applied);
        if (err != ESP_OK || applied != DISPLAY_SKIPPED) {
            next_update = esp_timer_get_time() + 180000000;
        }
        valid = err == ESP_OK;
        if (valid) {
            options = request;
            moved = right;
            sample = selected;
        }
        printf("DONE %c %s result=%s elapsed=%lld ms\n", key, esp_err_to_name(err), valid ? names[applied] : "unknown",
               (esp_timer_get_time() - now) / 1000);
    }
}
