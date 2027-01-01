#pragma once

#include "inkpanel/config.h"

// Initialize before starting either transport. Zero means unavailable.
uint32_t settings_init(panel_config_t *initial);
uint32_t settings_revision(void);
uint32_t settings_read(panel_config_t *out);
// Read a single revision of the configuration and all slot states. State strings are static.
uint32_t settings_snapshot(panel_config_t *cfg, const char *images[IMAGE_SLOT_COUNT]);
bool settings_cache(uint32_t revision, const weather_t *observation);

// Caller frees the redacted result. Preview and save accept the same patch.
// NULL indicates success, otherwise the return value is a protocol error code.
char *settings_json(void);
char *settings_images_json(void);
// Provide DISPLAY_GRAY_BYTES of storage for the upright preview, including its theme.
const char *settings_preview(uint32_t revision, const char *patch, uint8_t *frame, bool *sample);
const char *settings_save(uint32_t revision, const char *patch, uint32_t *saved_revision);
const char *settings_save_image(uint32_t revision, uint8_t slot, const char *patch, const uint8_t *pixels,
                                uint32_t *saved_revision);
// The original saved pixels, regardless of theme, rotation or active panel.
const char *settings_read_saved_image(uint32_t revision, uint8_t slot, uint8_t *frame);
const char *settings_clear_image(uint32_t revision, uint8_t slot, uint32_t *saved_revision);
// USB only. A committed reset advances the revision even if erasure must resume at boot.
const char *settings_reset(uint32_t revision, uint32_t *saved_revision);

// Zero until this boot has a trustworthy local date.
int settings_today(const panel_config_t *cfg);
// Render any panel into an upright light frame of DISPLAY_GRAY_BYTES. NULL means success.
const char *settings_render(const panel_config_t *cfg, schedule_target_t target, const weather_t *data, int today,
                            uint8_t *frame);
