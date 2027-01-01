#include "screen.h"

#include <stdio.h>
#include <string.h>

#include "qrcodegen.h"

#define SETUP_URL "http://192.168.4.1"

static void heading(uint8_t *frame, const char *title)
{
    memset(frame, 0xff, DISPLAY_BYTES);
    gfx_text(frame, 20, 16, "InkPanel", 22, 2, LEFT, true);
    gfx_text(frame, 380, 21, title, 12, 2, RIGHT, true);
    gfx_rect(frame, 20, 53, 360, 2);
}

static void value(uint8_t *frame, int x, int y, const char *text)
{
    int h = gfx_width(text, 17, 1) <= 180 ? 17 : 14;
    gfx_text(frame, x, y, text, h, 1, CENTER, true);
}

static bool setup_qr(uint8_t *frame, int x, const char *payload)
{
    // Use the encoder directly. The console wrapper would log the credentials.
    uint8_t qr[qrcodegen_BUFFER_LEN_FOR_VERSION(5)], work[sizeof(qr)];
    if (!qrcodegen_encodeText(payload, work, qr, qrcodegen_Ecc_MEDIUM, 1, 5, qrcodegen_Mask_AUTO, true)) {
        return false;
    }
    int n = qrcodegen_getSize(qr);
    int scale = 165 / (n + 8); // Four-module quiet zone on every side.
    int left = x - n * scale / 2, top = 121 - n * scale / 2;
    for (int row = 0; row < n; ++row) {
        for (int col = 0; col < n; ++col) {
            if (qrcodegen_getModule(qr, col, row)) {
                gfx_rect(frame, left + scale * col, top + scale * row, scale, scale);
            }
        }
    }
    return true;
}

// Both codes stay on screen, so a phone that joins needs no second refresh.
void screen_setup(uint8_t *frame, const char *ssid, const char *password)
{
    const int join = 104, open = 296;
    memset(frame, 0xff, DISPLAY_BYTES);
    gfx_text(frame, join, 16, "1  JOIN WI-FI", 12, 2, CENTER, true);
    gfx_text(frame, open, 16, "2  THEN OPEN PAGE", 12, 2, CENTER, true);
    gfx_rect(frame, 20, 36, 360, 2);

    char wifi[80];
    snprintf(wifi, sizeof(wifi), "WIFI:T:WPA;S:%s;P:%s;;", ssid, password);
    setup_qr(frame, join, wifi);
    value(frame, join, 204, ssid);
    gfx_text(frame, join, 229, "PASSWORD", 11, 2, CENTER, true);
    value(frame, join, 245, password);

    setup_qr(frame, open, SETUP_URL);
    value(frame, open, 204, SETUP_URL);
    gfx_text(frame, 200, 276, "Tap BOOT to exit. Idle timeout 5 min.", 12, 1, CENTER, true);
}

void screen_status(uint8_t *frame, const char *message)
{
    heading(frame, "STATUS");
    gfx_text(frame, 200, 125, message, 17, 2, CENTER, true);
    gfx_text(frame, 200, 166, "Hold BOOT 3 s, then release for setup", 13, 1, CENTER, true);
}

void screen_weather_unavailable(uint8_t *frame, const char *date, const char *updated)
{
    heading(frame, "WEATHER");
    gfx_text(frame, 200, 112, "Weather unavailable", 22, 2, CENTER, true);
    if (date && updated) {
        char last[48];
        snprintf(last, sizeof(last), "Last update   %s   %s", date, updated);
        gfx_text(frame, 200, 156, last, 13, 1, CENTER, true);
    }
    gfx_text(frame, 200, 194, "Retrying automatically", 13, 1, CENTER, true);
}
