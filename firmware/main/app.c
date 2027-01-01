#include "app.h"

#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "esp_log.h"
#include "inkpanel/clock.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "inkpanel/network.h"
#include "inkpanel/settings.h"
#include "inkpanel/web.h"
#include "mbedtls/platform_util.h"

#include "check.h"
#include "content.h"
#include "controls.h"
#include "display_worker.h"
#include "forecast.h"
#include "push.h"
#include "usb.h"

static const char *TAG = "inkpanel";

// State and queues retain the data. One pending signal covers any number of changes,
// including events arriving between the last check and the wait.
static SemaphoreHandle_t wake;
static int64_t next_wake;

bool app_events_init(void)
{
    wake = xSemaphoreCreateBinary();
    if (!wake) {
        return false;
    }
    network_on_change(app_wake);
    web_on_change(app_wake);
    check_on_change(app_wake);
    return true;
}

void app_wake(void)
{
    xSemaphoreGive(wake);
}

static void wake_by(int64_t deadline)
{
    if (deadline < next_wake) {
        next_wake = deadline;
    }
}

// Register a future deadline only on paths that can actually use it.
static bool due(int64_t now, int64_t deadline)
{
    if (now >= deadline) {
        return true;
    }
    wake_by(deadline);
    return false;
}

// Only the application task writes this state. Settings are a snapshot of the saved revision.
static struct {
    panel_config_t settings;
    uint32_t revision;
    const char *hotspot;
    enum { NORMAL, SETUP_AP } mode;
    int64_t radio_retry, apply_at;
    bool force_full;
} app;

static struct {
    weather_t last;
    bool fetching, discard, failed;
    uint32_t pending_job, link;
    int64_t next_fetch, retry_fetch;
} forecast;

static content_state_t content = {.playback = {.target = TARGET_COUNT, .requested = TARGET_COUNT}};
static uint8_t frame[DISPLAY_GRAY_BYTES];
// One outstanding loan. Its metadata survives a new selection or a settings reset.
static struct {
    uint32_t id;
    bool busy;
    content_view_t view;
    uint8_t *upload;
} output;
static protocol_status_t diagnostics = {.display = "idle", .busy_ms = -1};

static bool fetching_weather(void)
{
    // DNS checks borrow the worker, but cannot supply the panel with a reading.
    return forecast.fetching && !forecast.discard && !forecast.pending_job;
}

static void publish(const char *event)
{
    // A successful fallback frame says nothing about an unfinished flash erase.
    if (app.settings.clear_pending && !diagnostics.last_error) {
        diagnostics.last_error = "image_io";
    }
    diagnostics.revision = app.revision;
    diagnostics.main_stack = uxTaskGetStackHighWaterMark(NULL);
    diagnostics.forecast_stack = forecast_stack_remaining();
    diagnostics.mode = app.mode == SETUP_AP ? "ap" : "normal";
    diagnostics.active_target = app.mode == NORMAL ? schedule_target_name(content.playback.target) : NULL;
    diagnostics.waiting_for_image = content_waits_for_image(&content.playback, &app.settings.schedule);
    diagnostics.quiet = content.playback.quiet;
    diagnostics.weather_last_s = forecast.last.updated;
    if (fetching_weather()) {
        diagnostics.weather = "fetching";
    } else if (forecast.failed) {
        diagnostics.weather = "failed";
    } else {
        diagnostics.weather = forecast.last.updated ? "ready" : "idle";
    }
    usb_publish(&diagnostics, forecast.last.updated, event);
}

static void clear_error(const char *code)
{
    if (diagnostics.last_error && !strcmp(diagnostics.last_error, code)) {
        diagnostics.last_error = NULL;
    }
}

static void apply_settings(void);

static void clear_view(void)
{
    content.desired = (content_view_t){.kind = VIEW_UNKNOWN};
    content.desired_id = 0;
}

// Select first. Only the most recent request needs pixels when the panel is free.
static void request_view(content_view_t view)
{
    static uint32_t sequence;
    if (++sequence == 0) {
        ++sequence;
    }
    view.revision = app.revision;
    content.desired = view;
    content.desired_id = sequence;
}

static void status(const char *message)
{
    request_view((content_view_t){.kind = VIEW_STATUS, .message = message});
}

static void retry_display(content_view_t view, int64_t now)
{
    int64_t retry = now + 180000;
    if (view.kind == VIEW_SETUP) {
        ESP_LOGE(TAG, "Cannot show setup instructions");
        if (web_finished(true)) {
            apply_settings();
            // A rejected submission has no worker completion to wake the restored panel.
            wake_by(0);
        }
    } else if (view.kind == VIEW_UNAVAILABLE) {
        content.unavailable_shown = false;
        content.show_offline = retry;
        wake_by(retry);
    } else if (view.kind == VIEW_STATUS) {
        // Re-evaluate the reason at the deadline instead of replaying a stale notice.
        content.schedule_notice = NULL;
        content.notices = 0;
        content.show_offline = retry;
        wake_by(retry);
    } else if (view.kind == VIEW_PANEL) {
        if (scheduler_image(view.target)) {
            if (app.settings.schedule.mode != SCHEDULE_MANUAL || !content.image_retried) {
                content.image_retried = true;
                content.image_retry = retry;
                wake_by(retry);
            }
        } else {
            content.draw_pending = true;
            content.weather_due = true;
            content.next_draw = retry;
            wake_by(retry);
        }
    }
}

static void finish_display(const display_event_t *event)
{
    static const char *const waveform[] = {
        [DISPLAY_FULL] = "full",
        [DISPLAY_FAST] = "fast",
        [DISPLAY_PARTIAL] = "partial",
    };
    static const char *const events[] = {
        [DISPLAY_FULL] = "display_full",
        [DISPLAY_FAST] = "display_fast",
        [DISPLAY_PARTIAL] = "display_partial",
    };
    content_view_t view = output.view;
    bool current = content.desired_id == event->id;
    bool success = event->error == ESP_OK;
    bool skipped = success && event->applied == DISPLAY_SKIPPED;
    bool attempted = output.busy && !skipped;
    output.busy = false;
    if (view.kind == VIEW_SETUP) {
        memset(frame, 0, sizeof(frame));
    } else if (view.kind == VIEW_PUSH) {
        free(output.upload);
        output.upload = NULL;
        push_finish(view.push_frame, event->completed_ms, success, attempted);
    }

    // A superseded job still changed the physical display. It cannot acknowledge
    // a newer target, restart a cancelled push, or close a new setup session.
    if (!success) {
        if (attempted) {
            content.displayed = (content_view_t){.kind = VIEW_UNKNOWN};
        }
        diagnostics.display = "failed";
        if (current) {
            if (view.kind != VIEW_PUSH) {
                diagnostics.apply = "failed";
            }
            diagnostics.last_error = event->error == ESP_ERR_TIMEOUT ? "busy_timeout" : "display_failed";
        }
        publish("display_failed");
        ESP_LOGE(TAG, "Display failed (%s)", esp_err_to_name(event->error));
        if (current) {
            retry_display(view, event->completed_ms);
        }
        return;
    }

    content.displayed = view;
    diagnostics.display = "ready";
    if (current) {
        clear_error("busy_timeout");
        clear_error("display_failed");
        clear_error("render_failed");
        if (view.kind == VIEW_PANEL) {
            diagnostics.apply = skipped ? "skipped" : "shown";
            if (!scheduler_image(view.target)) {
                content.next_draw = event->completed_ms + 180000;
            }
            if (view.target == TARGET_WEATHER) {
                content.weather_drawn_at = event->completed_ms;
            }
        }
    }
    if (!skipped) {
        diagnostics.refresh = waveform[event->applied];
        diagnostics.busy_ms = event->busy_ms;
    }
    publish(current && view.kind == VIEW_SETUP ? "setup_ap" : skipped ? NULL : events[event->applied]);
    ESP_LOGI(TAG, "Display mode %d", event->applied);
}

static void collect_display(void)
{
    display_event_t event;
    while (display_poll(&event)) {
        if (!output.busy || event.id != output.id) {
            continue;
        }
        if (event.started) {
            publish("display_refreshing");
        } else {
            finish_display(&event);
        }
    }
}

static void submit_frame(uint8_t *upload)
{
    content_view_t view = content.desired;
    display_job_t job = {
        .id = content.desired_id,
        .pixels = upload ? upload : frame,
        .gray = view.kind == VIEW_PANEL || view.kind == VIEW_PUSH,
        .options = content_options(view, &app.settings),
    };
    job.options.remember = view.kind == VIEW_PANEL;
    job.options.force_full = app.force_full && view.kind != VIEW_SETUP && view.kind != VIEW_PUSH;
    app.force_full = false;
    output.id = job.id;
    output.view = view;
    output.upload = upload;
    output.busy = display_submit(&job);
    if (!output.busy) {
        finish_display(&(display_event_t){.id = job.id, .error = ESP_FAIL, .completed_ms = inkpanel_millis()});
        return;
    }
    diagnostics.display = "refreshing";
    if (view.kind == VIEW_PANEL) {
        diagnostics.apply = "refreshing";
        if (scheduler_image(view.target)) {
            diagnostics.last_error = NULL;
        } else {
            content.next_draw = inkpanel_millis() + 180000;
        }
    }
    publish(NULL);
}

static void unavailable_image(schedule_target_t target, const char *error)
{
    content.ready_images &= ~(1u << target);
    // Missing or corrupt data needs replacement. Only an I/O failure can heal on its own.
    if (!strcmp(error, "image_io") && !content.recheck_images_at) {
        content.recheck_images_at = inkpanel_millis() + 180000;
    }
}

static void dispatch_display(void)
{
    if (output.busy || !content.desired_id || content.desired_id == output.id) {
        return;
    }
    if (content.desired.kind == VIEW_PANEL) {
        // The date and weather may have changed while the previous job ran.
        content.desired = content_panel(&content, &forecast.last);
    }
    content.desired.revision = app.revision;
    content_view_t view = content.desired;
    const char *error = content_render(view, &app.settings, &forecast.last, app.hotspot, frame);
    if (!error) {
        submit_frame(NULL);
        return;
    }
    if (!strcmp(error, "stale_revision")) {
        wake_by(0);
        return;
    }
    content.desired_id = 0;
    diagnostics.apply = "failed";
    diagnostics.last_error = error;
    if (view.kind == VIEW_PANEL && view.target >= TARGET_IMAGE1 && view.target < TARGET_COUNT &&
        app.settings.schedule.mode != SCHEDULE_MANUAL) {
        // The read can fail even after a successful CRC check. Let the schedule
        // choose another usable panel before resorting to a status page.
        unavailable_image(view.target, error);
        if (app.settings.schedule.mode == SCHEDULE_DAILY && content.displayed.kind == VIEW_PANEL) {
            // Daily fallback must start from the last successful panel, not the failed read.
            content.playback.target = content.displayed.target;
            content.reselect = true;
        }
        content.show_offline = 0;
        wake_by(0);
        return;
    }
    retry_display(view, inkpanel_millis());
    if (view.kind == VIEW_PANEL && scheduler_image(view.target)) {
        status("Check image over USB");
        wake_by(0);
        publish(NULL);
    } else {
        diagnostics.display = "failed";
        publish("display_failed");
    }
}

static void draw_if_due(int64_t now)
{
    if (!content.draw_pending || push_holds_screen() || !due(now, content.next_draw)) {
        return;
    }
    request_view(content_panel(&content, &forecast.last));
    content.draw_pending = false;
    if (content.playback.target == TARGET_WEATHER) {
        content.weather_due = false;
    }
}

esp_err_t restore_network(void)
{
    unsigned needs = app.settings.lan_setup ? NETWORK_MANAGEMENT : 0;
    const schedule_config_t *plan = &app.settings.schedule;
    bool calendar =
        plan->mode == SCHEDULE_MANUAL ? app.settings.panel == PANEL_CALENDAR : schedule_includes(plan, TARGET_CALENDAR);
    bool weather =
        plan->mode == SCHEDULE_MANUAL ? app.settings.panel == PANEL_WEATHER : schedule_includes(plan, TARGET_WEATHER);
    if (calendar || scheduler_needs_clock(plan)) {
        needs |= NETWORK_TIME;
    }
    if (weather) {
        needs |= NETWORK_WEATHER;
    }
    diagnostics.network = !needs ? "disabled" : app.settings.ssid[0] ? "connecting" : "unconfigured";
    network_name(app.settings.device_name);
    esp_err_t err = network_demand(needs, app.settings.ssid, app.settings.password);
    app.radio_retry = err == ESP_OK ? 0 : inkpanel_millis() + 60000;
    if (err != ESP_OK) {
        diagnostics.network = "retrying";
    }
    return err;
}

static void schedule_forecast(int64_t now)
{
    int64_t utc = time(NULL);
    int64_t left =
        weather_current(forecast.last.updated, utc) ? app.settings.interval * 60 - (utc - forecast.last.updated) : 0;
    forecast.next_fetch = now + (left > 0 ? left * 1000 : 0);
    if (forecast.next_fetch < forecast.retry_fetch) {
        forecast.next_fetch = forecast.retry_fetch;
    }
}

// Check CRCs on selection changes, explicit refresh and bounded I/O retries.
static void check_images(void)
{
    content.ready_images = 1u << TARGET_BUILTIN;
    content.recheck_images_at = 0;
    for (int i = 0; i < IMAGE_SLOT_COUNT; ++i) {
        schedule_target_t target = TARGET_IMAGE1 + i;
        if (!app.settings.image_ids[i] ||
            (!schedule_includes(&app.settings.schedule, target) && content.playback.target != target)) {
            continue;
        }
        const char *error = settings_read_saved_image(app.revision, i + 1, NULL);
        if (error) {
            unavailable_image(target, error);
        } else {
            content.ready_images |= 1u << target;
        }
    }
}

static void begin_normal(bool replace_screen)
{
    app.mode = NORMAL;
    push_enable(app.revision);
    content = (content_state_t){
        .playback = content.playback,
        .displayed = content.displayed,
        .weather_due = true,
        .reselect = app.settings.schedule.mode != SCHEDULE_MANUAL,
        .show_offline = inkpanel_millis() + 45000,
    };
    forecast.next_fetch = 0;
    esp_err_t radio = restore_network();
    if (app.settings.schedule.mode != SCHEDULE_MANUAL) {
        check_images();
        // Give a cold schedule the same time as a manual panel to get its first
        // date or forecast. A ready image still wins immediately.
        if (!replace_screen && radio == ESP_OK && app.settings.ssid[0]) {
            content.startup_until = content.show_offline;
        }
        content.show_offline = replace_screen ? 0 : inkpanel_millis() + 10000;
        diagnostics.apply = "waiting";
        schedule_forecast(inkpanel_millis());
        publish(NULL);
        return;
    }
    scheduler_step(&content.playback, &app.settings, inkpanel_millis(), network_status().time_synced ? time(NULL) : 0,
                   0);
    diagnostics.apply = scheduler_image(content.playback.target) ? "loading" : "waiting";
    publish(NULL);
    if (scheduler_image(content.playback.target)) {
        request_view(content_panel(&content, &forecast.last));
        return;
    }
    if (!app.settings.ssid[0]) {
        diagnostics.apply = "no_wifi";
        status("Wi-Fi not configured");
        return;
    }
    if (content.playback.target == TARGET_WEATHER) {
        int64_t now = inkpanel_millis();
        schedule_forecast(now);
        if (forecast.last.updated) {
            if (radio != ESP_OK) {
                diagnostics.last_error = "wifi_failed";
            }
            // The first tick can draw the cache or wait for a request that is already due.
            content.show_offline = now;
            return;
        }
    }
    if (radio != ESP_OK) {
        diagnostics.apply = "failed";
        diagnostics.last_error = "wifi_failed";
        status("Check Wi-Fi settings");
        return;
    }
    publish(replace_screen ? "station" : NULL);
    if (content.playback.target == TARGET_CALENDAR) {
        if (replace_screen && !settings_today(&app.settings)) {
            status("Waiting for time sync");
        }
        return;
    }
    if (replace_screen) {
        network_status_t net = network_status();
        status(!net.has_ip ? "Connecting to Wi-Fi" : net.time_synced ? "Updating weather" : "Waiting for time sync");
    }
}

static void begin_setup(void)
{
    push_stop();
    web_stop();
    forecast.discard = forecast.fetching;
    diagnostics.apply = "setup";
    if (network_setup(app.hotspot, app.settings.ap_password) != ESP_OK ||
        web_start_ap(&app.settings, app.revision, check_networks) != ESP_OK) {
        diagnostics.last_error = "setup_failed";
        ESP_LOGE(TAG, "Setup unavailable");
        network_stop();
        begin_normal(false);
        if (!content.desired_id) {
            status("Setup unavailable");
        }
        return;
    }
    app.mode = SETUP_AP;
    request_view((content_view_t){.kind = VIEW_SETUP});
    publish(NULL);
    // Have the list ready before a phone joins. The page reads the result.
    char job[160];
    (void)check_networks(true, job, sizeof(job));
}

// The main task alone changes the radio, selects content and submits a frame.
static void apply_settings(void)
{
    bool setup = app.mode != NORMAL;
    if (setup) {
        check_cancel(); // A scan ends with its hotspot.
    }
    panel_config_t next;
    uint32_t old_revision = app.revision;
    app.revision = settings_read(&next);
    bool merged = app.revision != old_revision && app.revision != (old_revision == INT32_MAX ? 1 : old_revision + 1);
    if (setup || (app.settings.lan_setup && (!next.lan_setup || strcmp(app.settings.device_name, next.device_name)))) {
        web_stop();
    }
    schedule_target_t previous = app.settings.schedule.mode == SCHEDULE_MANUAL ? scheduler_manual_target(&app.settings)
                                                                               : content.playback.target;
    bool reset = usb_take_reset();
    bool plan_changed = reset || memcmp(&app.settings.schedule, &next.schedule, sizeof(next.schedule));
    bool automatic = next.schedule.mode != SCHEDULE_MANUAL;
    schedule_target_t target = automatic ? content.playback.target : scheduler_manual_target(&next);
    if (plan_changed) {
        // Keep a usable fallback while the first daily entry waits for data.
        schedule_target_t fallback =
            next.schedule.mode == SCHEDULE_DAILY && !reset ? content.playback.target : TARGET_COUNT;
        content.playback = (scheduler_t){.target = fallback, .requested = TARGET_COUNT};
    }
    bool images_changed = memcmp(app.settings.image_ids, next.image_ids, sizeof(next.image_ids));
    bool redraw = plan_changed || setup || previous != target || !content_same(target, &app.settings, &next);
    bool changed_place = !weather_same_place(&app.settings.location, &next.location);
    bool reconnect = strcmp(app.settings.ssid, next.ssid) || strcmp(app.settings.password, next.password);
    bool retime = app.settings.interval != next.interval;
    if (forecast.fetching && (changed_place || reconnect || plan_changed || (!automatic && scheduler_image(target)))) {
        forecast.discard = true;
    }
    if (reset || changed_place || !next.ssid[0] || !weather_same_place(&next.location, &forecast.last.location)) {
        forecast.last = (weather_t){0};
    } else {
        forecast.last.location = next.location;
    }
    if (plan_changed || changed_place || reconnect || previous != target) {
        forecast.retry_fetch = 0;
        forecast.failed = false;
        diagnostics.weather_error = NULL;
    }
    if (app.settings.clear_pending && !next.clear_pending) {
        clear_error("image_io");
    }
    app.settings = next;
    mbedtls_platform_zeroize(&next, sizeof(next));
    app.apply_at = 0;
    if (!redraw) {
        push_enable(app.revision);
        if (automatic && (images_changed || merged)) {
            check_images();
        }
        // A delete and re-upload inside the save window can reuse the same ID.
        // Re-read the visible slot. The display worker skips identical pixels.
        if (merged && target >= TARGET_IMAGE1 && target < TARGET_COUNT && !push_holds_screen()) {
            request_view(content_panel(&content, &forecast.last));
        }
        if ((automatic || target == TARGET_WEATHER) && (retime || reconnect || changed_place)) {
            schedule_forecast(inkpanel_millis());
        }
        restore_network();
        publish(NULL);
        return;
    }
    push_stop();
    app.force_full = reset;
    diagnostics.last_error = NULL;
    begin_normal(setup || scheduler_image(previous) || changed_place);
}

static bool submit(const weather_location_t *location, uint32_t job)
{
    if (forecast.fetching || !forecast_submit(location)) {
        return false;
    }
    forecast.fetching = true;
    forecast.pending_job = job;
    return true;
}

bool check_submit(uint32_t job)
{
    return submit(NULL, job);
}

static void request_forecast(void)
{
    if (check_active()) {
        return; // Never use the temporary trial network for weather.
    }
    forecast.link = network_link_generation();
    if (submit(&app.settings.location, 0)) {
        clear_error("wifi_failed");
        publish("weather_fetching");
    }
}

static void show_unavailable(int64_t now)
{
    content.draw_pending = false;
    if (content.unavailable_shown || push_holds_screen() || !due(now, content.show_offline)) {
        return;
    }
    diagnostics.apply = "waiting";
    content.weather_due = true;
    content.next_draw = 0;
    int64_t updated = forecast.last.updated;
    request_view((content_view_t){.kind = VIEW_UNAVAILABLE, .observation = updated <= time(NULL) ? updated : 0});
    content.unavailable_shown = true;
    content.show_offline = inkpanel_millis() + 180000;
}

static void waiting_for_data(int64_t now)
{
    if (content.unavailable_shown || push_holds_screen() || !due(now, content.show_offline)) {
        return;
    }
    network_status_t net = network_status();
    // A cold boot may advance from Wi-Fi to clock to weather. Retries do not redraw notices.
    unsigned step = !net.has_ip ? 1 : !net.time_synced ? 2 : 3;
    if (step <= content.notices) {
        return;
    }
    content.notices = step;
    content.show_offline = now + 45000;
    if (!net.has_ip) {
        diagnostics.last_error = "wifi_failed";
        status("Check Wi-Fi settings");
    } else {
        clear_error("wifi_failed");
        status(net.time_synced ? "Waiting for weather" : "Waiting for time sync");
    }
}

static void calendar_tick(int64_t now)
{
    int day = settings_today(&app.settings);
    if (!day) {
        waiting_for_data(now);
        return;
    }
    if (content.calendar_date != day) {
        clear_error("wifi_failed");
        // A late completion from yesterday must not postpone today's frame.
        if (content.desired.kind != VIEW_PUSH && content.desired.kind != VIEW_UNKNOWN) {
            clear_view();
            diagnostics.apply = "waiting";
            publish(NULL);
        }
        content.calendar_date = day;
        content.next_draw = now;
        content.draw_pending = true;
    }
    content.user_refresh = false;
    draw_if_due(now);
}

static void collect_result(int64_t now)
{
    forecast_result_t result;
    if (!forecast.fetching || !forecast_poll(&result)) {
        return;
    }
    forecast.fetching = false;
    bool discard = forecast.discard;
    forecast.discard = false;
    if (forecast.pending_job) {
        check_reply(forecast.pending_job, result.error);
        forecast.pending_job = 0;
        return;
    }

    schedule_target_t target = content.playback.target;
    bool manual = app.settings.schedule.mode == SCHEDULE_MANUAL;
    if (discard || app.mode != NORMAL || (manual && target != TARGET_WEATHER) ||
        forecast.link != network_link_generation() || !network_ready()) {
        publish(NULL);
        return;
    }
    if (result.error || !settings_cache(app.revision, &result.data)) {
        forecast.retry_fetch = forecast.next_fetch = now + 60000;
        forecast.failed = true;
        diagnostics.weather_error = result.error ? result.error : "weather_failed";
        diagnostics.last_error = diagnostics.weather_error;
        publish("weather_failed");
        ESP_LOGW(TAG, "Forecast unavailable. Retaining previous reading");
        return;
    }

    forecast.last = result.data;
    forecast.last.location = app.settings.location;
    forecast.retry_fetch = 0;
    forecast.failed = false;
    diagnostics.weather_error = NULL;
    if (diagnostics.last_error && !strncmp(diagnostics.last_error, "weather_", 8)) {
        diagnostics.last_error = NULL;
    }
    content.unavailable_shown = false;
    if (target == TARGET_WEATHER) {
        content.draw_pending = true;
    }
    forecast.next_fetch = now + app.settings.interval * 60000;
    publish("weather_ready");
    ESP_LOGI(TAG, "Forecast received");
}

static void schedule_tick(int64_t now, int64_t utc)
{
    const schedule_config_t *plan = &app.settings.schedule;
    if (content.recheck_images_at && now >= content.recheck_images_at) {
        check_images();
    }
    if (content.recheck_images_at) {
        wake_by(content.recheck_images_at);
    }
    bool quiet = content.playback.quiet;
    bool changed = content_select(&content, &app.settings, now, utc, utc ? settings_today(&app.settings) : 0,
                                  forecast.last.updated);
    if (changed) {
        app.force_full = false;
        if (content.desired.kind != VIEW_PUSH) {
            clear_view();
        }
        diagnostics.apply = "waiting";
    }
    if (changed || quiet != content.playback.quiet) {
        publish(NULL);
    }
    if (plan->mode == SCHEDULE_MANUAL) {
        return;
    }

    // A missing forecast must be able to recover even while a photo is showing.
    // A future daily entry never triggers a speculative request.
    if (content_needs_forecast(&content.playback, plan) && content.playback.target != TARGET_WEATHER &&
        !content.playback.quiet && !forecast.fetching && network_ready() && due(now, forecast.next_fetch)) {
        request_forecast();
    }
    if (content.playback.target != TARGET_COUNT || push_holds_screen()) {
        return;
    }
    // A missing photo, paused forecast or failed request cannot improve by
    // waiting for the initial network response. An explicit refresh uses zero.
    int64_t notice_at = content.show_offline;
    if (notice_at && notice_at < content.startup_until && content.displayed.kind == VIEW_UNKNOWN &&
        !content.playback.quiet && !forecast.failed && !content_waits_for_image(&content.playback, plan)) {
        notice_at = content.startup_until;
    }
    if (!due(now, notice_at)) {
        return;
    }
    const char *reason = content_wait_reason(&content.playback, &app.settings, forecast.failed);
    if (!content.schedule_notice || strcmp(reason, content.schedule_notice)) {
        content.schedule_notice = reason;
        status(reason);
    }
}

static void weather_tick(int64_t now, int64_t utc)
{
    if (content.playback.quiet && !content.user_refresh && !content.weather_due) {
        return;
    }
    bool valid = weather_current(forecast.last.updated, utc);
    int64_t fetch = !valid && forecast.retry_fetch < forecast.next_fetch ? forecast.retry_fetch : forecast.next_fetch;
    if ((!content.playback.quiet || content.user_refresh) && !forecast.fetching && network_ready() && due(now, fetch)) {
        request_forecast();
    }
    bool fetching = fetching_weather();
    if (!fetching) {
        content.user_refresh = false;
    }
    if (!valid) {
        if (forecast.last.updated || forecast.failed) {
            if (!fetching) {
                show_unavailable(now);
            }
        } else {
            waiting_for_data(now);
        }
        return;
    }
    // Coalesce a pending update with an in-flight response, including manual refreshes.
    if (fetching) {
        return;
    }
    if (content.weather_due) {
        content.unavailable_shown = false;
        content.draw_pending = true;
    } else if (content.draw_pending && weather_current(content.displayed.observation, utc) &&
               !due(now, content.weather_drawn_at + app.settings.screen_interval * 60000)) {
        // The reading on the panel can expire before the newer cached one.
        wake_by(now + (content.displayed.observation + WEATHER_CACHE_SECONDS - utc) * 1000);
        return;
    }
    draw_if_due(now);
}

static void content_tick(int64_t now)
{
    if (app.mode != NORMAL) {
        return;
    }
    int64_t utc = network_status().time_synced ? time(NULL) : 0;
    const schedule_config_t *plan = &app.settings.schedule;
    if (plan->mode != SCHEDULE_MANUAL || scheduler_needs_clock(plan)) {
        schedule_tick(now, utc);
    }
    wake_by(scheduler_deadline(&content.playback, &app.settings, now, utc));
    schedule_target_t target = content.playback.target;
    if (utc && (target == TARGET_WEATHER ||
                (plan->mode != SCHEDULE_MANUAL && content_needs_forecast(&content.playback, plan)))) {
        // A backwards clock correction can make a reading temporarily unavailable.
        int64_t updated = forecast.last.updated;
        if (updated > utc) {
            wake_by(now + (updated - utc) * 1000);
        } else if (weather_current(updated, utc)) {
            wake_by(now + (updated + WEATHER_CACHE_SECONDS - utc) * 1000);
        }
    }
    if (scheduler_image(target)) {
        // A manual image gets one retry. Automatic plans keep retrying while selected.
        if (content.image_retry && !push_holds_screen() && due(now, content.image_retry)) {
            content.image_retry = 0;
            request_view(content_panel(&content, &forecast.last));
        }
    } else if (target == TARGET_CALENDAR && (utc || app.settings.ssid[0])) {
        // A temporary network check can set the clock for an offline rotation.
        calendar_tick(now);
    } else if (target == TARGET_WEATHER && app.settings.ssid[0]) {
        weather_tick(now, utc);
    }
}

// Temporary content suppresses drawing only. Network and calendar work continue.
static void push_tick(int64_t now, bool tap)
{
    uint8_t *pixels = NULL;
    push_action_t action = push_take(now, tap, output.busy, &pixels);
    if (action == PUSH_NONE) {
        return;
    }
    if (action == PUSH_SHOW) {
        request_view((content_view_t){.kind = VIEW_PUSH, .push_frame = push_status().frame});
        submit_frame(pixels);
        return;
    }

    if (action == PUSH_RESUME) {
        clear_view();
    } else if (action == PUSH_REFRESH) {
        // Keep the USB request through a forecast fetch or display cooldown.
        app.force_full = true;
        // A repeated offline notice may itself be the screen that needs repair.
        content.unavailable_shown = false;
        content.notices = 0;
        content.show_offline = now;
    } else if (action == PUSH_TAP) {
        action = PUSH_REFRESH;
    }
    if (app.settings.schedule.mode != SCHEDULE_MANUAL) {
        content.schedule_notice = NULL;
        content.show_offline = 0;
        if (action == PUSH_REFRESH) {
            check_images();
        }
        schedule_tick(now, network_status().time_synced ? time(NULL) : 0);
        if (action == PUSH_REFRESH && content.playback.target != TARGET_WEATHER &&
            (content.playback.target == TARGET_COUNT || content.playback.requested == TARGET_WEATHER) &&
            content_needs_forecast(&content.playback, &app.settings.schedule) && !forecast.fetching &&
            network_ready()) {
            request_forecast();
            if (!app.force_full) {
                return;
            }
        }
        if (content.playback.target == TARGET_COUNT) {
            return;
        }
    }
    if (action == PUSH_REFRESH) {
        content.user_refresh = !scheduler_image(content.playback.target);
        forecast.next_fetch = 0;
        content.weather_due = true;
    }
    if (scheduler_image(content.playback.target)) {
        // A refresh or return from a push starts a new attempt with its own retry.
        content.image_retried = false;
        content.image_retry = now ? now : 1;
    } else if (content.playback.target == TARGET_CALENDAR) {
        content.calendar_date = 0;
        if (!settings_today(&app.settings)) {
            status(app.settings.ssid[0] ? "Waiting for time sync" : "Wi-Fi not configured");
        }
    } else if (!app.settings.ssid[0]) {
        status("Wi-Fi not configured");
    } else if (action == PUSH_RESUME) {
        content.weather_due = true;
        content.unavailable_shown = false;
        if (weather_current(forecast.last.updated, time(NULL))) {
            content.draw_pending = true;
            content.next_draw = now;
        } else {
            content.notices = 0;
            content.show_offline = now;
        }
    }
}

static int64_t app_step(void)
{
    next_wake = INT64_MAX;
    collect_display();
    int64_t now = inkpanel_millis();
    uint32_t current = settings_revision();
    bool changed = app.mode == NORMAL && app.revision != current;
    bool pressed;
    button_event_t event = controls_take(changed, &pressed);
    if (check_active() && event != BUTTON_NONE) {
        check_cancel();
    }
    if (check_active()) {
        forecast.discard = forecast.fetching;
    }
    // Let an in-flight forecast use the new revision if only access settings changed.
    if (!changed) {
        collect_result(now);
    }
    // A queued trial may have arrived as a save or setup session was starting.
    bool trial = check_active();
    if (app.mode == NORMAL && trial) {
        web_service(&app.settings, app.revision, false);
    }
    bool checking = trial && check_tick(current, app.mode == NORMAL && !changed, forecast.fetching);
    bool expiring = now >= push_deadline();
    if (app.mode != NORMAL) {
        if (web_finished(event == BUTTON_TAP)) {
            apply_settings();
        }
    } else if (changed) {
        // Coalesce consecutive USB saves.
        if (!app.apply_at) {
            app.apply_at = now + 300;
        }
        if (!pressed && due(now, app.apply_at)) {
            apply_settings();
            // A gesture or forecast may have arrived during the save window.
            wake_by(0);
        }
    } else if (event == BUTTON_HOLD) {
        begin_setup();
    } else if (!pressed && (!checking || event == BUTTON_TAP || expiring)) {
        push_tick(now, event == BUTTON_TAP);
    }
    if (!checking && app.mode == NORMAL && app.radio_retry && due(now, app.radio_retry)) {
        restore_network();
        publish(NULL);
        if (app.radio_retry) {
            wake_by(app.radio_retry);
        }
    }
    network_tick();
    if (app.mode == NORMAL && !checking && !check_active() && !app.apply_at) {
        web_service(&app.settings, app.revision, true);
    }
    // A network trial pauses normal work, but a temporary picture still has a deadline.
    if (!pressed && !app.apply_at) {
        if (expiring || app.mode == SETUP_AP || (!checking && !check_active())) {
            content_tick(inkpanel_millis());
            dispatch_display();
        }
        wake_by(push_deadline());
    }
    wake_by(network_deadline());
    wake_by(check_deadline());
    if (app.mode == SETUP_AP || (!app.apply_at && !checking && !check_active())) {
        wake_by(web_deadline());
    }
    return next_wake;
}

static TickType_t wait_ticks(int64_t deadline)
{
    if (deadline == INT64_MAX) {
        return portMAX_DELAY;
    }
    int64_t remaining = deadline - inkpanel_millis();
    if (remaining <= 0) {
        return 0;
    }
    // A tick may already be in progress. Never truncate a short wait to zero.
    int64_t ticks = remaining * configTICK_RATE_HZ / 1000 + 1;
    return ticks < portMAX_DELAY ? (TickType_t)ticks : portMAX_DELAY - 1;
}

void app_run(const char *ap_name)
{
    app.hotspot = ap_name;
    app.revision = settings_read(&app.settings);
    esp_err_t err = usb_start();
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "USB diagnostics unavailable (%s)", esp_err_to_name(err));
    }
    begin_normal(false);

    for (;;) {
        int64_t deadline = app_step();
        xSemaphoreTake(wake, wait_ticks(deadline));
    }
}
