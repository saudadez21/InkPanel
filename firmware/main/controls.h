#pragma once

#include <stdbool.h>
#include <stdint.h>

typedef enum { BUTTON_NONE, BUTTON_TAP, BUTTON_ARMED, BUTTON_HOLD } button_event_t;

enum { BUTTON_DEBOUNCE_MS = 35, BUTTON_ARM_MS = 3000, BUTTON_FLASH_MS = 200 };

typedef struct {
    bool raw, down, armed, flash;
    uint32_t changed, pressed, tapped;
    button_event_t pending;
} button_t;

// Unsigned subtraction handles the millisecond counter wrapping.
static inline button_event_t button_poll(button_t *button, bool pressed, uint32_t now)
{
    if (pressed != button->raw) {
        button->raw = pressed;
        button->changed = now;
    }
    if (pressed != button->down && now - button->changed >= BUTTON_DEBOUNCE_MS) {
        button->down = pressed;
        if (!pressed) {
            // Measure to the release edge, not the end of the debounce interval.
            uint32_t duration = button->changed - button->pressed;
            return duration >= BUTTON_ARM_MS ? BUTTON_HOLD : BUTTON_TAP;
        }
        button->pressed = button->changed;
        button->armed = false;
    }
    if (pressed && button->down) {
        uint32_t duration = now - button->pressed;
        if (duration >= BUTTON_ARM_MS && !button->armed) {
            button->armed = true;
            return BUTTON_ARMED;
        }
    }
    return BUTTON_NONE;
}

// Sample even while the display is busy. Coalesce repeated taps and give
// setup gestures priority so a burst of presses cannot toggle setup twice.
// Returns whether the LED is on: briefly after a tap, or once a hold is long enough.
static inline bool button_sample(button_t *button, bool pressed, uint32_t now)
{
    button_event_t event = button_poll(button, pressed, now);
    if (event != BUTTON_ARMED && event > button->pending) {
        button->pending = event;
    }
    if (event == BUTTON_TAP) {
        button->flash = true;
        button->tapped = now;
    } else if (now - button->tapped >= BUTTON_FLASH_MS) {
        button->flash = false;
    }
    return button->flash || (button->down && button->armed);
}

static inline button_event_t button_take(button_t *button, bool defer, bool *pressed)
{
    *pressed = button->raw || button->down;
    if (*pressed || defer) {
        return BUTTON_NONE;
    }
    button_event_t event = button->pending;
    button->pending = BUTTON_NONE;
    return event;
}

void controls_start(void);
button_event_t controls_take(bool defer, bool *pressed);
