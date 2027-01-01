#define _CRT_SECURE_NO_WARNINGS
#undef NDEBUG
#include <assert.h>
#include <stdio.h>
#include <string.h>

#include "controls.h"
#include "screen.h"
#include "access.h"
#include "upload.h"
#include "qrcodegen.h"

static uint8_t frame[DISPLAY_BYTES];

static void release_at(uint32_t t, uint32_t duration, button_event_t event)
{
    button_t b = {0};
    assert(button_poll(&b, true, t) == BUTTON_NONE);
    assert(button_poll(&b, true, t + 35) == BUTTON_NONE);
    // Simulate a busy frame update skipping the exact threshold.
    assert(button_poll(&b, false, t + duration) == BUTTON_NONE);
    assert(button_poll(&b, false, t + duration + 34) == BUTTON_NONE);
    assert(button_poll(&b, false, t + duration + 35) == event);
    assert(button_poll(&b, false, t + duration + 70) == BUTTON_NONE);
}

static void exercise_button(uint32_t t)
{
    release_at(t, 2999, BUTTON_TAP);
    release_at(t, 3000, BUTTON_HOLD);
    release_at(t, 7999, BUTTON_HOLD);
    release_at(t, 8000, BUTTON_HOLD);

    button_t b = {0};
    assert(button_poll(&b, true, t) == BUTTON_NONE);
    assert(button_poll(&b, false, t + 10) == BUTTON_NONE);
    assert(button_poll(&b, true, t + 30) == BUTTON_NONE);
    assert(button_poll(&b, true, t + 80) == BUTTON_NONE);
    assert(button_poll(&b, false, t + 150) == BUTTON_NONE);
    assert(button_poll(&b, false, t + 190) == BUTTON_TAP);
    assert(button_poll(&b, false, t + 210) == BUTTON_NONE);
    assert(button_poll(&b, true, t + 250) == BUTTON_NONE);
    assert(button_poll(&b, true, t + 310) == BUTTON_NONE);
    assert(button_poll(&b, true, t + 3249) == BUTTON_NONE);
    assert(button_poll(&b, true, t + 3250) == BUTTON_ARMED);
    assert(button_poll(&b, true, t + 6000) == BUTTON_NONE);
    assert(button_poll(&b, false, t + 6010) == BUTTON_NONE);
    assert(button_poll(&b, true, t + 6025) == BUTTON_NONE);
    assert(button_poll(&b, false, t + 6030) == BUTTON_NONE);
    assert(button_poll(&b, false, t + 6070) == BUTTON_HOLD);
    assert(button_poll(&b, true, t + 6100) == BUTTON_NONE);
    assert(button_poll(&b, true, t + 6150) == BUTTON_NONE);
    assert(button_poll(&b, true, t + 9100) == BUTTON_ARMED);
    assert(button_poll(&b, true, t + 14099) == BUTTON_NONE);
    assert(button_poll(&b, true, t + 14100) == BUTTON_NONE);
    assert(button_poll(&b, true, t + 15000) == BUTTON_NONE);
    assert(button_poll(&b, false, t + 15010) == BUTTON_NONE);
    assert(button_poll(&b, false, t + 15050) == BUTTON_HOLD);
    assert(button_poll(&b, true, t + 15100) == BUTTON_NONE);
    assert(button_poll(&b, true, t + 15150) == BUTTON_NONE);
    assert(button_poll(&b, false, t + 15200) == BUTTON_NONE);
    assert(button_poll(&b, false, t + 15250) == BUTTON_TAP);
}

static void exercise_busy(uint32_t t)
{
    // Only the timer runs while the main task waits for a frame.
    button_t b = {0};
    bool pressed;
    for (uint32_t ms = 0; ms <= 4000; ms += 20) {
        bool down = (ms >= 160 && ms < 260) || (ms >= 460 && ms < 600);
        // The LED confirms each tap at once, long before the main task can act on it.
        bool lit = button_sample(&b, down, t + ms);
        assert(lit == ((ms >= 300 && ms < 500) || (ms >= 640 && ms < 840)));
    }
    assert(button_take(&b, true, &pressed) == BUTTON_NONE && !pressed);
    assert(button_take(&b, false, &pressed) == BUTTON_TAP && !pressed);
    assert(button_take(&b, false, &pressed) == BUTTON_NONE);

    // The LED turns on at 3 s even if the whole gesture falls inside a refresh.
    for (uint32_t ms = 0; ms <= 4000; ms += 20) {
        bool lit = button_sample(&b, ms >= 200 && ms < 3500, t + 5000 + ms);
        assert(lit == (ms >= 3200 && ms < 3540));
    }
    assert(button_take(&b, true, &pressed) == BUTTON_NONE);
    assert(button_take(&b, false, &pressed) == BUTTON_HOLD && !pressed);
    assert(button_take(&b, false, &pressed) == BUTTON_NONE);

    // A long hold and a later tap during BUSY leave only one setup request.
    for (uint32_t ms = 0; ms <= 10000; ms += 20) {
        bool down = ms < 9000 || (ms >= 9500 && ms < 9600);
        bool lit = button_sample(&b, down, t + 10000 + ms);
        assert(lit == ((ms >= 3000 && ms < 9040) || (ms >= 9640 && ms < 9840)));
    }
    assert(button_take(&b, false, &pressed) == BUTTON_HOLD && !pressed);
    assert(button_take(&b, false, &pressed) == BUTTON_NONE);
}

static void exercise_setup_timer(int64_t now)
{
    setup_timer_t timer = {.activity = now};
    assert(setup_deadline(&timer, now, true) == now + 300000);
    timer.activity = now += 299000;
    assert(setup_deadline(&timer, now + 1000, true) == now + 300000);
    assert(setup_deadline(&timer, now, false) <= now); // USB saved elsewhere.

    // A local save has already changed the revision. A tap cannot cut off the reply.
    timer.replying = true;
    assert(setup_deadline(&timer, now, false) == INT64_MAX);
    timer.closing = true;
    assert(setup_deadline(&timer, now, true) == INT64_MAX);
    setup_replied(&timer, now, false);
    assert(setup_deadline(&timer, now + 649, true) == now + 650);

    timer = (setup_timer_t){.activity = now, .replying = true};
    setup_replied(&timer, now, false);
    assert(setup_deadline(&timer, now, true) == now + 300000); // Correct a failed save.
    timer.replying = true;
    setup_replied(&timer, now, true);
    assert(setup_deadline(&timer, now, false) == now + 650);
    assert(setup_deadline(&timer, now + 650, true) == now + 650);
}

static void save_frame(const char *filename)
{
    FILE *out = fopen(filename, "wb");
    assert(out && fwrite(frame, 1, sizeof(frame), out) == sizeof(frame) && !fclose(out));
}

static void exercise_upload(void)
{
    assert(setup_upload_allowed(true, false, false));
    assert(setup_upload_allowed(false, false, false));
    assert(setup_upload_allowed(false, true, true));
    assert(!setup_upload_allowed(false, true, false));
    assert(!setup_upload_allowed(false, false, true));
    assert(!setup_upload_allowed(true, false, true));
    assert(!setup_upload_allowed(true, true, true));
    assert(!setup_upload_allowed(true, true, false));

    static char body[JSON_FIELDS_MAX + IMAGE_BYTES + 1];
    const char *patch = "{\"imageSlot\":1}";
    size_t prefix = strlen(patch);
    size_t size = prefix + IMAGE_BYTES;
    memcpy(body, patch, prefix);
    for (size_t i = 0; i < IMAGE_BYTES; i++) {
        body[prefix + i] = (uint8_t)i;
    }
    char crc[9];
    snprintf(crc, sizeof(crc), "%08" PRIx32, image_crc32((uint8_t *)body, size));
    assert(!unpack_upload(body, IMAGE_BYTES, crc));
    assert(!unpack_upload(body, sizeof(body), crc));
    assert(!unpack_upload(body, size - 1, crc));
    body[size - 1] ^= 1;
    assert(!unpack_upload(body, size, crc));
    body[size - 1] ^= 1;
    body[1] = 0;
    char other[9];
    snprintf(other, sizeof(other), "%08" PRIx32, image_crc32((uint8_t *)body, size));
    assert(!unpack_upload(body, size, other));
    body[1] = patch[1];
    uint8_t *pixels = unpack_upload(body, size, crc);
    assert(pixels && !strcmp(body, patch));
    for (size_t i = 0; i < IMAGE_BYTES; i++) {
        assert(pixels[i] == (uint8_t)i);
    }
}

// Read the drawn modules back.
static void check_qr(const char *text, int center, int scale)
{
    uint8_t qr[qrcodegen_BUFFER_LEN_FOR_VERSION(5)], work[sizeof(qr)];
    assert(qrcodegen_encodeText(text, work, qr, qrcodegen_Ecc_MEDIUM, 1, 5, qrcodegen_Mask_AUTO, true));
    int n = qrcodegen_getSize(qr);
    for (int i = 0; i < n * n * scale * scale; ++i) {
        int x = i % (n * scale), y = i / (n * scale);
        int px = center - n * scale / 2 + x, py = 121 - n * scale / 2 + y;
        bool black = !(frame[py * DISPLAY_STRIDE + px / 8] & (0x80 >> px % 8));
        assert(black == qrcodegen_getModule(qr, x / scale, y / scale));
    }
}

int main(void)
{
    exercise_upload();
    exercise_button(0);
    exercise_button(UINT32_MAX - 300);
    exercise_busy(0);
    exercise_busy(UINT32_MAX - 12000);
    exercise_setup_timer(0);
    exercise_setup_timer(UINT32_MAX - 299200);
    assert(setup_request_allowed(SETUP_HOST, "192.168.4.1", "http://192.168.4.1"));
    assert(setup_request_allowed(SETUP_HOST, "192.168.4.1:80", ""));
    assert(!setup_request_allowed(NULL, "192.168.4.1", "http://192.168.4.1"));
    assert(!setup_request_allowed(SETUP_HOST, "other.local", ""));
    assert(!setup_request_allowed(SETUP_HOST, "192.168.4.1", "http://other.local"));
    assert(setup_request_allowed("10.0.0.5", "10.0.0.5:80", "http://10.0.0.5"));
    assert(!setup_request_allowed("10.0.0.5", "10.0.0.50", ""));
    assert(!setup_request_allowed("10.0.0.5", "10.0.0.5:8080", ""));
    assert(!setup_request_allowed("10.0.0.5", "10.0.0.5", "http://192.168.4.1"));
    assert(!setup_request_allowed("10.0.0.5", SETUP_HOST, ""));
    assert(!setup_idle(1000, 300999) && setup_idle(1000, 301000));
    assert(!setup_idle(300000, 301000));
    assert(setup_idle(UINT32_MAX - 200000, 100000));
    screen_setup(frame, "InkPanel-ABCD", "WWWWWWWWWWWW");
    save_frame("setup.bin");
    check_qr("WIFI:T:WPA;S:InkPanel-ABCD;P:WWWWWWWWWWWW;;", 104, 4);
    check_qr("http://" SETUP_HOST, 296, 5);
    assert(lan_request_allowed("10.0.0.1", "inkpanel.local", "inkpanel.local", "http://inkpanel.local"));
    assert(lan_request_allowed("10.0.0.1", "inkpanel.local", "10.0.0.1:80", "http://10.0.0.1"));
    assert(!lan_request_allowed("10.0.0.1", "inkpanel.local", "10.0.0.1", "https://10.0.0.1"));
    assert(!lan_request_allowed("10.0.0.1", "inkpanel.local", "inkpanel.local", "http://10.0.0.1"));
    assert(!lan_request_allowed("10.0.0.1", "inkpanel.local", "inkpanel.local.example", ""));
    assert(!lan_request_allowed("10.0.0.1", "inkpanel.local", "inkpanel.local:8080", ""));

    assert(setup_session_matches("", "000abcde", true));
    assert(!setup_session_matches("", "000abcde", false));
    assert(!setup_session_matches("000abcde", "000abcdf", true));
    assert(setup_session_matches("000abcde", "000abcde", false));
    assert(setup_revision_matches("4294967295", UINT32_MAX));
    assert(!setup_revision_matches("0", 0) && !setup_revision_matches("01", 1));
    assert(!setup_revision_matches("1", 2) && !setup_revision_matches("1 ", 1));

    const char *network[] = {"ssid", "open", "password", "apPassword"};
    for (size_t i = 0; i < sizeof(network) / sizeof(*network); ++i) {
        assert(web_field_allowed(network[i], false) && !web_field_allowed(network[i], true));
    }
    for (int lan = 0; lan <= 1; ++lan) {
        assert(web_field_allowed("dark", lan) && web_field_allowed("calendarEvents", lan));
        assert(!web_field_allowed("lanSetup", lan) && !web_field_allowed("deviceName", lan));
        assert(!web_field_allowed("imageIds", lan) && !web_field_allowed("unknown", lan));
    }

    screen_status(frame, "Wi-Fi not configured");
    for (int y = 64; y < 245; ++y) {
        if (y < 120 || y >= 190) {
            for (int i = 0; i < DISPLAY_STRIDE; ++i) {
                assert(frame[y * DISPLAY_STRIDE + i] == 0xff);
            }
        }
    }
    return 0;
}
