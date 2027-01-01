#undef NDEBUG
#include <assert.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "check.h"
#include "controls.h"
#include "content.h"
#include "display_worker.h"
#include "forecast.h"
#include "inkpanel/network.h"
#include "inkpanel/settings.h"
#include "weather/places.h"
#include "inkpanel/web.h"
#include "screen.h"
#include "usb.h"

// Drive begin_normal() and content_tick() with independent wall and monotonic clocks.
static network_status_t link_state;
static panel_config_t saved;
static int64_t clock_ms, utc, displayed;
static int requests_sent, draws;
static const char *notice;
static weather_t reply;
static bool received, fail_display, skip, trial_running;
static uint32_t generation;
static unsigned captured_needs;
static int notices_drawn, physical_draws;

static const char *fetch_error;

int64_t inkpanel_millis(void)
{
    return clock_ms;
}
static int64_t test_time(void)
{
    return utc;
}
#define time(unused) test_time()
#define network_status() link_state
#define network_ready() (link_state.has_ip && link_state.time_synced)
static char router_name[25];
#define network_name(name) ((void)strcpy(router_name, name))
#define network_demand(mask, ...)                                                                                      \
    (assert(!strcmp(router_name, app.settings.device_name)), captured_needs = (mask), ESP_OK)
#define network_link_generation() generation
#define check_reply(...) ((void)0)
#define check_active() trial_running
#define check_tick(...) trial_running
static int cancels, scans;
#define check_cancel() ((void)++cancels)
#define check_networks(...) (++scans, NULL)
#define settings_cache(rev, data) ((data)->updated != 0)
static int local_day;
#define settings_today(cfg) (link_state.time_synced ? local_day : 0)
static schedule_target_t rendered;
static const char *render_error;
static unsigned damaged_slots, unreadable_slots;

const char *settings_read_saved_image(uint32_t revision, uint8_t slot, uint8_t *frame)
{
    (void)revision;
    (void)frame;
    assert(slot >= 1 && slot <= IMAGE_SLOT_COUNT);
    unsigned bit = 1u << (slot - 1);
    if (unreadable_slots & bit) {
        return "image_io";
    }
    return damaged_slots & bit ? "image_corrupt" : NULL;
}

const char *settings_render(const panel_config_t *cfg, schedule_target_t target, const weather_t *data, int day,
                            uint8_t *frame)
{
    assert(target < TARGET_COUNT);
    rendered = target;
    if (target >= TARGET_IMAGE1) {
        const char *error = settings_read_saved_image(0, target - TARGET_IMAGE1 + 1, frame);
        if (error) {
            return error;
        }
    }
    if (target == TARGET_CALENDAR) {
        assert(day == local_day);
        frame[DISPLAY_GRAY_BYTES - 1] = cfg->calendar.monday_start ? 0x55 : 0xaa;
    } else if (target == TARGET_WEATHER) {
        frame[DISPLAY_GRAY_BYTES - 1] = 0x1b;
    } else {
        frame[DISPLAY_GRAY_BYTES - 1] = 0xe4;
    }
    if (!scheduler_image(target)) {
        displayed = target == TARGET_WEATHER ? data->updated : 0;
        ++draws;
    }
    return render_error;
}

bool weather_view(weather_view_t *out, const weather_t *data, weather_preferences_t prefs)
{
    (void)prefs;
    *out = (weather_view_t){0};
    return data->updated != 0;
}

void screen_status(uint8_t *frame, const char *message)
{
    (void)frame;
    ++notices_drawn;
    notice = message;
}

void screen_weather_unavailable(uint8_t *frame, const char *date, const char *updated)
{
    (void)date;
    (void)updated;
    screen_status(frame, "Weather unavailable");
}

void screen_setup(uint8_t *frame, const char *ssid, const char *password)
{
    (void)ssid;
    (void)password;
    memset(frame, 0xaa, DISPLAY_BYTES);
}

bool forecast_submit(const weather_location_t *location)
{
    if (!location) {
        assert(trial_running); // DNS shares the forecast worker.
        return true;
    }
    ++requests_sent;
    return true;
}

bool forecast_poll(forecast_result_t *out)
{
    if (!received) {
        return false;
    }
    received = false;
    *out = (forecast_result_t){.data = reply, .error = fetch_error};
    return true;
}

static uint32_t saved_revision = 1;
static bool pressed;
static button_event_t gesture;
static button_event_t take_gesture(bool defer, bool *down)
{
    *down = pressed;
    if (defer || pressed) {
        return BUTTON_NONE;
    }
    button_event_t result = gesture;
    gesture = BUTTON_NONE;
    return result;
}

#define forecast_stack_remaining() 0
// Hold a loan across arbitrarily many application steps, checking all bytes on return.
static display_job_t loan;
static uint8_t original[DISPLAY_GRAY_BYTES];
static bool hold, started, reject;
static int64_t completed_ms;
static uint32_t stale_id;
static int submissions;

bool display_submit(const display_job_t *job)
{
    assert(job->pixels && job->id && !loan.id);
    if (reject) {
        return false;
    }
    loan = *job;
    memcpy(original, loan.pixels, loan.gray ? DISPLAY_GRAY_BYTES : DISPLAY_BYTES);
    ++submissions;
    started = false;
    return true;
}

bool display_poll(display_event_t *event)
{
    if (!loan.id) {
        return false;
    }
    assert(!memcmp(original, loan.pixels, loan.gray ? DISPLAY_GRAY_BYTES : DISPLAY_BYTES));
    if (stale_id) {
        *event = (display_event_t){.id = stale_id, .error = ESP_ERR_TIMEOUT};
        stale_id = 0;
        return true;
    }
    *event = (display_event_t){.id = loan.id};
    bool skipped = skip && !loan.options.force_full;
    if (!started && !skipped) {
        started = event->started = true;
        return true;
    }
    if (hold) {
        return false;
    }
    event->error = fail_display ? ESP_ERR_TIMEOUT : ESP_OK;
    event->applied = skipped ? DISPLAY_SKIPPED : DISPLAY_FULL;
    event->busy_ms = 487;
    event->completed_ms = completed_ms ? completed_ms : clock_ms;
    completed_ms = 0;
    physical_draws += !skipped;
    loan = (display_job_t){0};
    return true;
}
#define ESP_LOGI(tag, ...) ((void)(tag))
#define ESP_LOGE(tag, ...) ((void)(tag))
#define ESP_LOGW(tag, ...) ((void)(tag))
#define controls_take(defer, pressed) take_gesture(defer, pressed)
#define settings_read(out) (*(out) = saved, saved_revision)
#define settings_revision() saved_revision
#define uxTaskGetStackHighWaterMark(...) 0
typedef uint32_t TickType_t;
typedef bool *SemaphoreHandle_t;
static bool signalled;
static int64_t net_deadline, trial_deadline, http_deadline;
static void (*on_radio)(void), (*on_http)(void), (*on_trial)(void);
#define xSemaphoreCreateBinary() (&signalled)
#define xSemaphoreGive(s) (*(s) = true)
#define xSemaphoreTake(s, ticks) ((void)(ticks), *(s) = false)
#define configTICK_RATE_HZ 100
#define portMAX_DELAY UINT32_MAX
#define network_on_change(fn) (on_radio = (fn))
#define web_on_change(fn) (on_http = (fn))
#define check_on_change(fn) (on_trial = (fn))
#define network_deadline() net_deadline
#define check_deadline() trial_deadline
#define web_deadline() http_deadline
static bool reset_pending;
#define usb_take_reset() reset_pending
#define usb_start() ESP_OK
#define usb_publish(status, updated, event) ((void)(event))
#define network_setup(...) ESP_OK
#define network_stop() ((void)0)
#define network_tick() ((void)0)
#define web_start_ap(...) ESP_OK
#define web_stop() ((void)0)
#define web_finished(tap) (tap)
#define web_service(...) ((void)0)
#define mbedtls_platform_zeroize(...) ((void)0)

typedef int portMUX_TYPE;
#define portMUX_INITIALIZER_UNLOCKED 0
#define portENTER_CRITICAL(lock) ((void)(lock))
#define portEXIT_CRITICAL(lock) ((void)(lock))

#include "push.c"
#include "app.c"

static void settle(void)
{
    dispatch_display();
    collect_display();
}

static void start(panel_kind_t panel, int age)
{
    assert(!loan.id && !output.busy);
    utc = 1783351800;
    local_day = 10;
    clock_ms = 10000;
    net_deadline = trial_deadline = http_deadline = INT64_MAX;
    requests_sent = draws = notices_drawn = 0;
    displayed = 0;
    notice = NULL;
    app.settings = (panel_config_t){.ssid = "Home",
                                    .panel = panel,
                                    .image_slot = 1,
                                    .image_source = IMAGE_BUILTIN,
                                    .location = WEATHER_NEW_YORK,
                                    .interval = 30};
    app.mode = NORMAL;
    app.revision = saved_revision = 1;
    app.apply_at = 0;
    content = (content_state_t){.playback = {.target = TARGET_COUNT, .requested = TARGET_COUNT}};
    rendered = TARGET_COUNT;
    forecast.last = (weather_t){.location = app.settings.location, .updated = age < 0 ? 0 : utc - age};
    forecast.fetching = forecast.discard = received = fail_display = skip = forecast.failed = false;
    forecast.retry_fetch = 0;
    diagnostics.last_error = diagnostics.weather_error = NULL;
    link_state = (network_status_t){.has_ip = true, .time_synced = true};
}

static void select_weather(void)
{
    saved = app.settings;
    saved.panel = PANEL_WEATHER;
    // Selecting the same panel changes a visible preference in these scenarios.
    saved.dark = !app.settings.dark;
    apply_settings();
    content_tick(clock_ms);
    settle();
}

static void tick(int seconds)
{
    utc += seconds;
    clock_ms += 1000 * seconds;
    collect_result(clock_ms);
    content_tick(clock_ms);
    settle();
}

static void respond(bool ok)
{
    reply = (weather_t){.updated = ok ? utc : 0, .location = app.settings.location};
    received = true;
    tick(0);
}

static void push_tests(void)
{
    start(PANEL_IMAGE, -1);
    app.revision = 1;
    skip = false;
    begin_normal(false);
    settle();
    uint32_t retry = 0;
    uint8_t *data = calloc(DISPLAY_GRAY_BYTES, 1);
    assert(data);
    assert(!strcmp(push_show(2, 7, 0, data, &retry), "busy"));
    assert(!push_show(1, 7, 10, data, &retry));
    assert(!strcmp(push_status().state, "queued"));
    assert(!strcmp(push_refresh(&retry), "busy") && retry > 0);
    uint8_t *pixels = NULL;
    assert(push_take(clock_ms, false, false, &pixels) == PUSH_SHOW && pixels == data);
    assert(!strcmp(push_status().state, "refreshing"));
    assert(!strcmp(push_resume(7, &retry), "busy"));
    free(pixels);
    tick(4); // TTL starts at completion.
    push_finish(7, clock_ms, true, true);
    assert(push_status().active && push_status().frame == 7 && !strcmp(push_status().state, "shown"));
    assert(!strcmp(push_resume(6, &retry), "stale_frame"));
    assert(!strcmp(push_refresh(&retry), "push_active"));
    int count = physical_draws;
    saved = app.settings;
    strcpy(saved.device_name, "desk");
    apply_settings();
    tick(9);
    push_tick(clock_ms, false);
    assert(push_status().active && physical_draws == count);
    tick(1);
    push_tick(clock_ms, false);
    tick(0);
    assert(!push_status().active && physical_draws == count + 1);
    assert(!strcmp(push_refresh(&retry), "busy") && retry == 170000);
    tick(170);
    assert(!push_refresh(&retry));
    push_tick(clock_ms, false);
    tick(0);
    assert(physical_draws == count + 2);
    tick(180);

    // Same pixels skip a physical update and the optional TTL can be omitted.
    skip = true;
    assert(!push_show(1, 8, 0, calloc(DISPLAY_GRAY_BYTES, 1), &retry));
    push_tick(clock_ms, false);
    tick(86400);
    push_tick(clock_ms, false);
    assert(push_status().active && !strcmp(push_status().state, "skipped"));
    assert(!push_resume(8, &retry));
    push_tick(clock_ms, false);
    tick(0);
    assert(!push_status().active && physical_draws == count + 2);

    // A visible save cancels a queued frame before ownership passes to the panel.
    skip = false;
    assert(!push_show(1, 9, 0, calloc(DISPLAY_GRAY_BYTES, 1), &retry));
    saved.dark = !app.settings.dark;
    apply_settings();
    settle();
    assert(!push_status().active && !strcmp(push_status().state, "failed"));
    assert(!push_show(1, 10, 0, calloc(DISPLAY_GRAY_BYTES, 1), &retry));
    fail_display = true;
    push_tick(clock_ms, false);
    collect_display();
    assert(!push_status().active && !strcmp(push_status().state, "failed"));
    assert(!strcmp(diagnostics.display, "failed") && !strcmp(diagnostics.apply, "shown"));
    assert(content.desired.kind == VIEW_PUSH && content.displayed.kind == VIEW_UNKNOWN);
    fail_display = false;
    count = physical_draws;
    tick(179);
    push_tick(clock_ms, false);
    assert(physical_draws == count);
    tick(1);
    push_tick(clock_ms, false);
    tick(0);
    assert(physical_draws == count + 1 && !strcmp(push_status().state, "failed"));
    assert(!push_show(1, 11, 0, calloc(DISPLAY_GRAY_BYTES, 1), &retry));
    push_tick(clock_ms, false);
    collect_display();
    assert(push_status().active);
    reset_pending = true;
    apply_settings();
    reset_pending = false;
    assert(!push_status().active);
    int64_t after_reset = clock_ms;

    // Network work continues while the screen is held. A tap shows only the latest reading.
    start(PANEL_WEATHER, 10);
    clock_ms = after_reset + 180000;
    begin_normal(false);
    tick(0);
    assert(draws == 1);
    assert(!push_show(1, 12, 0, calloc(DISPLAY_GRAY_BYTES, 1), &retry));
    push_tick(clock_ms, false);
    collect_display();
    tick(1800);
    assert(forecast.fetching && requests_sent == 1);
    respond(true);
    assert(draws == 1 && push_status().active);
    push_tick(clock_ms, true);
    tick(0);
    assert(!push_status().active && draws == 2 && displayed == utc && requests_sent == 1);

    assert(!push_show(1, 13, 0, calloc(DISPLAY_GRAY_BYTES, 1), &retry));
    begin_setup();
    assert(!push_status().active && !strcmp(push_status().state, "failed"));
    assert(!strcmp(push_refresh(&retry), "busy"));
}

static void weather_tests(void)
{
    // Poll each quarter-hour, drawing only the newest forecast on the hour.
    start(PANEL_WEATHER, 0);
    app.settings.interval = 15;
    app.settings.screen_interval = 60;
    select_weather();
    for (int i = 1; i <= 4; i++) {
        tick(900);
        assert(requests_sent == i && draws == 1);
        respond(true);
        assert(draws == 1 + (i == 4) && forecast.last.updated == utc);
    }
    assert(displayed == utc);
    tick(900);
    respond(true);
    assert(draws == 2);
    saved.screen_interval = 15;
    apply_settings();
    tick(0);
    assert(draws == 3 && displayed == utc && requests_sent == 5);
    saved.interval = 60;
    apply_settings();
    tick(900);
    assert(draws == 3 && requests_sent == 5);
    tick(2700);
    assert(forecast.fetching && requests_sent == 6);
    saved.prefs.fahrenheit = !app.settings.prefs.fahrenheit;
    apply_settings();
    tick(0);
    assert(forecast.fetching && !forecast.discard && !content.draw_pending && draws == 3);
    respond(true);
    assert(draws == 4 && displayed == utc && requests_sent == 6);

    // A label change reuses this location, with the original update time.
    tick(180);
    strcpy(saved.location.name, "Home");
    apply_settings();
    tick(0);
    assert(!strcmp(forecast.last.location.name, "Home") && displayed == utc - 180 && requests_sent == 6);
    assert(draws == 5);
    saved.screen_interval = 180;
    apply_settings();
    push_tick(clock_ms, true);
    tick(0);
    assert(forecast.fetching && requests_sent == 7);
    respond(true);
    assert(draws == 5 && forecast.last.updated == utc);
    tick(180); // Manual refresh still observes the physical display cooldown.
    assert(draws == 6 && displayed == utc - 180);

    // Manual refresh waits for the in-flight forecast instead of consuming the screen slot with pending data.
    start(PANEL_WEATHER, 0);
    app.settings.interval = 15;
    app.settings.screen_interval = 60;
    select_weather();
    tick(900);
    respond(true);
    assert(content.draw_pending && draws == 1);
    tick(300);
    push_tick(clock_ms, true);
    tick(0);
    assert(forecast.fetching && draws == 1 && requests_sent == 2);
    respond(true);
    assert(draws == 2 && displayed == utc);

    // Expiration replaces the old frame once. Reconnection needs no settings change.
    start(PANEL_WEATHER, 0);
    select_weather();
    link_state.has_ip = false;
    tick(WEATHER_CACHE_SECONDS - 1);
    assert(draws == 1 && !notices_drawn && !requests_sent);
    tick(1);
    assert(notices_drawn == 1 && !strcmp(notice, "Weather unavailable"));
    tick(180);
    assert(draws == 1 && notices_drawn == 1);
    link_state.has_ip = true;
    tick(1);
    respond(true);
    assert(displayed == utc && draws == 2 && requests_sent == 1);

    start(PANEL_IMAGE, WEATHER_CACHE_SECONDS);
    link_state.has_ip = false;
    select_weather();
    assert(!draws && notices_drawn == 1 && !requests_sent);
    saved.location = PAPERHAVEN;
    apply_settings();
    tick(0);
    assert(!forecast.last.updated && !draws && !requests_sent);

    // A successful reconnect replaces an expired reading directly, with no intermediate flash.
    start(PANEL_IMAGE, WEATHER_CACHE_SECONDS);
    select_weather();
    assert(forecast.fetching && !notices_drawn && !draws);
    respond(true);
    assert(draws == 1 && displayed == utc && !notices_drawn);
    utc -= 3600;
    tick(0);
    assert(forecast.fetching && requests_sent == 2);
    respond(true);
    assert(forecast.last.updated == utc && !notices_drawn);

    // A clock format edit after a failed request keeps the retry deadline.
    start(PANEL_WEATHER, 2400);
    select_weather();
    respond(false);
    assert(draws == 1 && requests_sent == 1);
    saved.prefs.clock_12h = !app.settings.prefs.clock_12h;
    apply_settings();
    tick(59);
    assert(draws == 2 && displayed == utc - 2459 && requests_sent == 1);
    tick(1);
    assert(forecast.fetching && requests_sent == 2);
    respond(true);
    assert(forecast.last.updated == utc);
}

static void start_automation(schedule_config_t plan)
{
    content.playback = (scheduler_t){.target = TARGET_COUNT, .requested = TARGET_COUNT};
    app.settings.schedule = plan;
    saved = app.settings;
    app.revision = 1;
    physical_draws = 0;
    begin_normal(false);
    tick(0);
}

static void startup_tests(void)
{
    // Both the manual calendar and a daily entry can wait for the actual
    // date without submitting a status page that would overwrite the panel.
    for (int daily = 0; daily < 2; ++daily) {
        start(PANEL_CALENDAR, -1);
        if (daily) {
            app.settings.schedule = (schedule_config_t){
                .mode = SCHEDULE_DAILY, .zone = "UTC", .entries = {{0, TARGET_CALENDAR}}, .count = 1};
        }
        link_state.time_synced = false;
        int before = submissions;
        begin_normal(false);
        int64_t deadline = clock_ms + 45000;
        assert(app_step() == deadline);
        clock_ms = deadline - 1;
        assert(app_step() == deadline && submissions == before && !notices_drawn);
        link_state.time_synced = true;
        skip = true;
        app_step();
        collect_display();
        assert(submissions == before + 1 && !notices_drawn && content.displayed.day == local_day);
        assert(!strcmp(diagnostics.apply, "skipped"));
    }

    // Time sync and the first forecast share one budget. A successful reply
    // is rendered directly, even if it arrives at the exact notice deadline.
    schedule_config_t plan = {
        .mode = SCHEDULE_ROTATION, .rotation = {TARGET_WEATHER}, .rotation_count = 1, .interval = 15};
    start(PANEL_WEATHER, -1);
    link_state.time_synced = false;
    start_automation(plan);
    int64_t deadline = clock_ms + 45000;
    tick(20);
    link_state.time_synced = true;
    assert(app_step() == deadline && requests_sent == 1 && !notices_drawn);
    tick(24);
    assert(!notices_drawn && !draws);
    clock_ms += 1000;
    ++utc;
    respond(true);
    assert(draws == 1 && !notices_drawn && content.displayed.target == TARGET_WEATHER);

    // A definite error gets the usual short notice delay. An unanswered
    // request gets a bounded wait, and a late result replaces the notice.
    for (int failed = 0; failed < 2; ++failed) {
        start(PANEL_WEATHER, -1);
        start_automation(plan);
        assert(requests_sent == 1);
        if (failed) {
            respond(false);
        }
        int delay = failed ? 10 : 45;
        assert(app_step() == clock_ms + delay * 1000 && !notices_drawn);
        tick(delay);
        assert(notices_drawn == 1 && !strcmp(notice, failed ? "Weather unavailable" : "Waiting for weather"));
        if (failed) {
            tick(60 - delay);
            assert(requests_sent == 2);
        }
        respond(true);
        assert(draws == 1 && notices_drawn == 1 && content.displayed.target == TARGET_WEATHER);
    }
}

static void daily_tests(void)
{
    schedule_config_t plan = {
        .mode = SCHEDULE_DAILY,
        .zone = "America/New_York",
        .entries = {{390, TARGET_WEATHER}, {480, TARGET_CALENDAR}, {960, TARGET_IMAGE1}, {1380, TARGET_BUILTIN}},
        .count = 4,
        .quiet_start = 1380,
        .quiet_end = 390};
    start(PANEL_IMAGE, -1);
    link_state.time_synced = false;
    start_automation(plan);
    assert(content.playback.target == TARGET_COUNT && !notice);
    assert(captured_needs == (NETWORK_WEATHER | NETWORK_TIME));
    tick(45);
    assert(notices_drawn == 1 && !requests_sent && !strcmp(notice, "Waiting for time sync"));
    link_state.time_synced = true;
    tick(1);
    assert(content.playback.target == TARGET_CALENDAR && draws == 1 && !requests_sent);
    tick(5 * 3600); // Missing image, no jumping ahead to the built-in picture.
    assert(content.playback.requested == TARGET_IMAGE1 && content.playback.target == TARGET_CALENDAR &&
           physical_draws == 2);
    saved.image_ids[0] = 17;
    apply_settings();
    tick(0);
    assert(rendered == TARGET_IMAGE1 && content.playback.target == TARGET_IMAGE1 && physical_draws == 3);
    tick(7 * 3600);
    assert(content.playback.quiet && content.playback.target == TARGET_BUILTIN && physical_draws == 4);
    tick(3600);
    assert(physical_draws == 4 && !requests_sent);
    link_state.has_ip = false;
    tick(6 * 3600);
    assert(!content.playback.quiet && content.playback.requested == TARGET_WEATHER &&
           content.playback.target == TARGET_BUILTIN);
    assert(!requests_sent && physical_draws == 4);
    link_state.has_ip = true;
    tick(1);
    assert(requests_sent == 1);
    respond(true);
    assert(content.playback.target == TARGET_WEATHER && draws == 2 && !strcmp(diagnostics.active_target, "weather"));
    assert(saved.panel == PANEL_IMAGE);
    begin_setup();
    tick(2 * 3600);
    assert(app.mode == SETUP_AP);
    apply_settings();
    tick(0);
    assert(content.playback.target == TARGET_CALENDAR && requests_sent == 1 && draws == 3);

    // Switching plans with a missing item keeps the current usable panel.
    saved.schedule.entries[1].target = TARGET_IMAGE2;
    apply_settings();
    tick(0);
    assert(content.playback.target == TARGET_CALENDAR && content.playback.requested == TARGET_IMAGE2);

    // Spring skips intermediate entries. Fall never replays 01:00, even on restart.
    plan.entries[0] = (schedule_entry_t){60, TARGET_BUILTIN};
    plan.entries[1] = (schedule_entry_t){90, TARGET_CALENDAR};
    plan.entries[2] = (schedule_entry_t){135, TARGET_IMAGE1};
    plan.entries[3] = (schedule_entry_t){170, TARGET_BUILTIN};
    start(PANEL_IMAGE, -1);
    utc = 1772953140; // 2026-03-08 01:59 EST
    start_automation(plan);
    assert(content.playback.target == TARGET_CALENDAR && content.playback.quiet);
    tick(60);
    assert(content.playback.target == TARGET_BUILTIN && physical_draws == 2);
    utc = 1793512740; // 2026-11-01 01:59 EDT
    tick(1);
    assert(content.playback.target == TARGET_CALENDAR);
    tick(60);
    assert(content.playback.target == TARGET_CALENDAR && physical_draws == 3);
    start_automation(plan);
    assert(content.playback.target == TARGET_CALENDAR);
}

static void rotation_tests(void)
{
    schedule_config_t plan = {.mode = SCHEDULE_ROTATION,
                              .zone = "America/New_York",
                              .rotation = {TARGET_WEATHER, TARGET_IMAGE1, TARGET_CALENDAR, TARGET_BUILTIN},
                              .rotation_count = 4,
                              .interval = 15,
                              .quiet_start = -1,
                              .quiet_end = -1};
    start(PANEL_WEATHER, -1);
    link_state = (network_status_t){0};
    app.settings.image_ids[0] = 1;
    damaged_slots = 1;
    start_automation(plan);
    assert(content.playback.target == TARGET_BUILTIN && physical_draws == 1);
    tick(3600);
    assert(physical_draws == 1);
    link_state = (network_status_t){.time_synced = true, .has_ip = true};
    tick(1);
    assert(requests_sent == 1 && physical_draws == 1);
    respond(true);
    assert(content.playback.target == TARGET_BUILTIN && physical_draws == 1);
    utc -= 7200; // Clock correction cannot advance or rewind the rotation.
    tick(1);
    utc += 7200;
    tick(898);
    assert(content.playback.target == TARGET_WEATHER && physical_draws == 2);
    tick(900);
    assert(content.playback.target == TARGET_CALENDAR && physical_draws == 3);
    tick(900 * 4);
    assert(content.playback.target == TARGET_BUILTIN && physical_draws == 4);
    damaged_slots = 0;

    // Freeze elapsed time at quiet hours, leave the date rollover active.
    start(PANEL_CALENDAR, -1);
    plan.rotation[0] = TARGET_CALENDAR;
    plan.rotation[1] = TARGET_BUILTIN;
    plan.rotation_count = 2;
    plan.quiet_start = 1380;
    plan.quiet_end = 390;
    utc = 1783396740 - 3600; // 22:59
    start_automation(plan);
    tick(59);
    tick(1);
    assert(content.playback.quiet && physical_draws == 1);
    ++local_day;
    tick(3600);
    assert(content.playback.quiet && physical_draws == 2 && content.calendar_date == local_day);
    tick(390 * 60);
    assert(!content.playback.quiet && physical_draws == 2);
    tick(842);
    assert(content.playback.target == TARGET_BUILTIN && physical_draws == 3);

    start(PANEL_IMAGE, -1);
    link_state.time_synced = false;
    plan.quiet_start = plan.quiet_end = -1;
    plan.rotation[1] = TARGET_IMAGE1;
    start_automation(plan);
    assert(content.playback.target == TARGET_COUNT && !notice);
    tick(900);
    assert(notices_drawn == 1);
    link_state.time_synced = true;
    tick(1);
    assert(content.playback.target == TARGET_CALENDAR && draws == 1);

    // A network check can set the clock without saving Wi-Fi credentials.
    start(PANEL_IMAGE, -1);
    app.settings.ssid[0] = 0;
    app.settings.calendar.monday_start = true;
    link_state = (network_status_t){0};
    plan.rotation[1] = TARGET_BUILTIN;
    start_automation(plan);
    assert(!scheduler_needs_wifi(&app.settings) && content.displayed.target == TARGET_BUILTIN);
    link_state.time_synced = true;
    tick(900);
    assert(content.displayed.target == TARGET_CALENDAR && draws == 1 && !requests_sent);
    assert(original[DISPLAY_GRAY_BYTES - 1] == 0x55);
    uint32_t retry = 0;
    next_update = 0;
    assert(!push_show(1, 87, 2, calloc(DISPLAY_GRAY_BYTES, 1), &retry));
    app_step();
    collect_display();
    assert(push_status().active);
    tick(2);
    app_step();
    collect_display();
    assert(!push_status().active && !notice && draws == 2 && content.displayed.target == TARGET_CALENDAR);
}

static void quiet_and_push_tests(void)
{
    start(PANEL_WEATHER, 60);
    app.settings.schedule = (schedule_config_t){.zone = "America/New_York", .quiet_start = 720, .quiet_end = 780};
    begin_normal(false);
    tick(0);
    assert(draws == 1);
    tick(1800);
    assert(content.playback.quiet && requests_sent == 0 && draws == 1);
    push_tick(clock_ms, true);
    tick(0);
    assert(requests_sent == 1);
    respond(true);
    assert(draws == 2);
    tick(1800);
    assert(requests_sent == 1);
    tick(1800);
    assert(!content.playback.quiet && requests_sent == 2);
    respond(true);
    assert(draws == 3);

    start(PANEL_WEATHER, WEATHER_CACHE_SECONDS - 60);
    start_automation((schedule_config_t){.mode = SCHEDULE_DAILY,
                                         .zone = "America/New_York",
                                         .entries = {{0, TARGET_WEATHER}, {780, TARGET_BUILTIN}},
                                         .count = 2,
                                         .quiet_start = 660,
                                         .quiet_end = 840});
    tick(120);
    assert(content.playback.quiet && physical_draws == 1 && !requests_sent);
    tick(5400);
    assert(content.playback.quiet && content.playback.target == TARGET_BUILTIN && physical_draws == 2);

    start(PANEL_IMAGE, -1);
    start_automation(
        (schedule_config_t){.mode = SCHEDULE_DAILY,
                            .zone = "America/New_York",
                            .entries = {{660, TARGET_BUILTIN}, {700, TARGET_WEATHER}, {710, TARGET_CALENDAR}},
                            .count = 3});
    assert(content.playback.target == TARGET_BUILTIN);
    uint32_t retry = 0;
    next_update = 0;
    assert(!push_show(1, 88, 1800, calloc(DISPLAY_GRAY_BYTES, 1), &retry));
    push_tick(clock_ms, false);
    collect_display();
    tick(1500);
    assert(push_status().active && physical_draws == 2);
    assert(content.playback.target == TARGET_CALENDAR && app.settings.panel == PANEL_IMAGE);
    assert(content.desired.kind == VIEW_PUSH && content.displayed.push_frame == 88);
    tick(300);
    push_tick(clock_ms, false);
    tick(0);
    assert(!push_status().active && content.playback.target == TARGET_CALENDAR && draws == 1 && !requests_sent);
    assert(content.displayed.kind == VIEW_PANEL && content.displayed.target == TARGET_CALENDAR);

    // A wall clock correction crosses midnight while a temporary frame is
    // visible. Its TTL uses elapsed time, even across the 32-bit ms boundary.
    start(PANEL_CALENDAR, -1);
    clock_ms = (int64_t)UINT32_MAX - 90000;
    utc = 1797915600 - 600; // 23:50 in New York
    local_day = calendar_day(utc, "America/New_York");
    link_state.has_ip = false;
    start_automation((schedule_config_t){.zone = "America/New_York", .quiet_start = 1380, .quiet_end = 390});
    assert(content.playback.quiet && draws == 1 && content.calendar_date == local_day);
    assert(!push_show(1, 89, 180, calloc(DISPLAY_GRAY_BYTES, 1), &retry));
    push_tick(clock_ms, false);
    collect_display();
    utc += 900;
    local_day = calendar_day(utc, "America/New_York");
    tick(179);
    push_tick(clock_ms, false);
    assert(push_status().active && physical_draws == 2);
    tick(1);
    push_tick(clock_ms, false);
    tick(0);
    assert(!push_status().active && content.playback.quiet && draws == 2 && content.calendar_date == local_day);
    tick(60);
    assert(physical_draws == 3 && !requests_sent && !notices_drawn);
}

static void target_tests(void)
{
    // Updating the saved manual slot must leave the scheduled frame and any overlay alone.
    schedule_config_t daily = {.mode = SCHEDULE_DAILY, .zone = "UTC", .entries = {{0, TARGET_IMAGE2}}, .count = 1};
    start(PANEL_IMAGE, -1);
    app.settings.image_source = IMAGE_CUSTOM;
    app.settings.image_slot = 4;
    app.settings.image_ids[1] = 22;
    app.settings.image_ids[3] = 44;
    start_automation(daily);
    assert(rendered == TARGET_IMAGE2 && scheduler_manual_target(&app.settings) == TARGET_IMAGE4);
    assert(physical_draws == 1 && content.displayed.target == TARGET_IMAGE2);
    uint32_t retry = 0;
    next_update = 0;
    assert(!push_show(1, 90, 600, calloc(DISPLAY_GRAY_BYTES, 1), &retry));
    app_step();
    saved.image_ids[3]++;
    ++saved_revision;
    app_step();
    clock_ms += 300;
    app_step();
    assert(app.revision == 2 && push_status().active && physical_draws == 2);
    assert(content.displayed.kind == VIEW_PUSH && content.playback.target == TARGET_IMAGE2);

    // A new image in the active slot is a visible change. Switch back to the untouched manual choice.
    saved.image_ids[1]++;
    ++saved_revision;
    app_step();
    clock_ms += 300;
    app_step();
    collect_display();
    assert(!push_status().active && physical_draws == 3 && rendered == TARGET_IMAGE2);
    assert(content.displayed.revision == 3 && app.settings.image_slot == 4);
    saved.schedule.entries[0].target = TARGET_IMAGE3;
    apply_settings();
    tick(0);
    assert(content.playback.requested == TARGET_IMAGE3 && content.playback.target == TARGET_IMAGE2);
    saved.schedule.mode = SCHEDULE_MANUAL;
    apply_settings();
    settle();
    assert(rendered == TARGET_IMAGE4 && content.displayed.target == TARGET_IMAGE4);

    // No available target must not fall through to the saved landscape.
    start(PANEL_IMAGE, -1);
    start_automation(daily);
    tick(10);
    assert(content.playback.target == TARGET_COUNT && rendered == TARGET_COUNT);
    assert(content.displayed.kind == VIEW_STATUS && !strcmp(notice, "Check image over USB"));
    assert(diagnostics.waiting_for_image && !strcmp(diagnostics.apply, "waiting"));
    saved.image_ids[1] = 9;
    apply_settings();
    tick(0);
    assert(content.displayed.target == TARGET_IMAGE2 && rendered == TARGET_IMAGE2);
    assert(!diagnostics.waiting_for_image && !strcmp(diagnostics.apply, "shown"));
    assert(scheduler_manual_target(&app.settings) == TARGET_BUILTIN);

    // LAN can be connecting even when the display only needs a saved picture.
    schedule_config_t photos = {
        .mode = SCHEDULE_ROTATION, .rotation = {TARGET_IMAGE1, TARGET_IMAGE2}, .rotation_count = 2, .interval = 30};
    start(PANEL_IMAGE, -1);
    app.settings.lan_setup = true;
    link_state = (network_status_t){0};
    start_automation(photos);
    assert(diagnostics.waiting_for_image && !diagnostics.active_target && !requests_sent);
    tick(10);
    assert(!strcmp(notice, "Check image over USB"));
    saved.image_ids[0] = 7;
    apply_settings();
    tick(0);
    assert(!diagnostics.waiting_for_image && content.displayed.target == TARGET_IMAGE1);

    // A missing target can also mean that time or a forecast has not arrived.
    for (int i = 0; i < 2; ++i) {
        start(PANEL_IMAGE, -1);
        link_state = (network_status_t){0};
        photos.rotation[1] = i ? TARGET_CALENDAR : TARGET_WEATHER;
        start_automation(photos);
        tick(45);
        assert(!diagnostics.waiting_for_image && !diagnostics.active_target);
        assert(!strcmp(notice, i ? "Waiting for time sync" : "Waiting for weather"));
    }

    // A new location does not inherit the previous location's retry deadline.
    start(PANEL_IMAGE, -1);
    daily.entries[0].target = TARGET_WEATHER;
    start_automation(daily);
    assert(forecast.fetching && requests_sent == 1 && content.playback.target == TARGET_COUNT);
    respond(false);
    assert(forecast.next_fetch > clock_ms);
    saved.location = PAPERHAVEN;
    apply_settings();
    tick(0);
    assert(forecast.fetching && requests_sent == 2);
    respond(true);
    assert(rendered == TARGET_WEATHER && content.displayed.observation == utc);

    // Only the current daily entry can trigger a request after a location change.
    start(PANEL_WEATHER, -1);
    daily.entries[0] = (schedule_entry_t){0, TARGET_BUILTIN};
    daily.entries[1] = (schedule_entry_t){1439, TARGET_WEATHER};
    daily.count = 2;
    start_automation(daily);
    assert(content.displayed.target == TARGET_BUILTIN && !requests_sent);
    saved.location = PAPERHAVEN;
    apply_settings();
    tick(1);
    assert(content.playback.target == TARGET_BUILTIN && physical_draws == 1 && !requests_sent);
    assert(app.settings.panel == PANEL_WEATHER);
}

static void scheduled_image_recovery_tests(void)
{
    schedule_config_t plan = {
        .mode = SCHEDULE_ROTATION, .rotation = {TARGET_IMAGE1}, .rotation_count = 1, .interval = 15};
    for (int tap = 0; tap < 2; ++tap) {
        // An offline rotation must retry a transient read failure even without another save.
        start(PANEL_IMAGE, -1);
        app.settings.ssid[0] = 0;
        link_state = (network_status_t){0};
        app.settings.image_ids[0] = 1;
        unreadable_slots = 1;
        start_automation(plan);
        tick(10);
        assert(diagnostics.waiting_for_image && content.displayed.kind == VIEW_STATUS);
        unreadable_slots = 0;
        if (tap) {
            gesture = BUTTON_TAP;
        } else {
            int64_t retry = app_step();
            assert(retry == clock_ms + 170000);
            clock_ms = retry;
        }
        app_step();
        collect_display();
        assert(!diagnostics.waiting_for_image && content.displayed.target == TARGET_IMAGE1);
    }

    // A corrupt CRC needs new data. It must not wake the device every three minutes.
    start(PANEL_IMAGE, -1);
    app.settings.image_ids[0] = 1;
    damaged_slots = 1;
    start_automation(plan);
    tick(10);
    assert(diagnostics.waiting_for_image && app_step() == INT64_MAX);
    damaged_slots = 0;

    // A slot can become unreadable between the initial check and its turn.
    start(PANEL_IMAGE, -1);
    app.settings.image_ids[0] = 1;
    plan.rotation[0] = TARGET_BUILTIN;
    plan.rotation[1] = TARGET_IMAGE1;
    plan.rotation_count = 2;
    start_automation(plan);
    damaged_slots = 1;
    tick(900);
    app_step();
    collect_display();
    assert(!notices_drawn && content.playback.target == TARGET_BUILTIN && content.displayed.target == TARGET_BUILTIN);
    damaged_slots = 0;

    // A daily switch keeps the previous usable panel until the missing slot recovers.
    start(PANEL_IMAGE, -1);
    utc -= utc % 86400;
    app.settings.image_ids[0] = 1;
    start_automation((schedule_config_t){
        .mode = SCHEDULE_DAILY, .zone = "UTC", .entries = {{0, TARGET_BUILTIN}, {1, TARGET_IMAGE1}}, .count = 2});
    assert(content.displayed.target == TARGET_BUILTIN);
    damaged_slots = 1;
    tick(60);
    app_step();
    collect_display();
    assert(content.playback.requested == TARGET_IMAGE1 && content.playback.target == TARGET_BUILTIN);
    assert(!notices_drawn && content.displayed.target == TARGET_BUILTIN);
    int before = submissions;
    assert(app_step() > clock_ms && submissions == before);
    damaged_slots = 0;
}

static void image_commit_tests(void)
{
    // Deleting and recreating a slot in one save window reuses its first image ID.
    start(PANEL_IMAGE, -1);
    app.settings.image_source = IMAGE_CUSTOM;
    app.settings.image_ids[0] = 1;
    begin_normal(false);
    settle();
    int before = submissions;
    saved = app.settings;
    saved.image_ids[0] = 0;
    saved.image_source = IMAGE_BUILTIN;
    ++saved_revision;
    app_step();
    saved = app.settings;
    ++saved_revision;
    clock_ms += 300;
    app_step();
    collect_display();
    assert(submissions == before + 1 && content.displayed.revision == saved_revision);
    assert(content.displayed.target == TARGET_IMAGE1 && !strcmp(diagnostics.apply, "shown"));

    // Successfully showing the landscape does not complete an interrupted erase.
    saved.image_source = IMAGE_BUILTIN;
    saved.image_ids[0] = 0;
    saved.clear_pending = 1;
    ++saved_revision;
    apply_settings();
    settle();
    assert(content.displayed.target == TARGET_BUILTIN && !strcmp(diagnostics.apply, "shown"));
    assert(diagnostics.last_error && !strcmp(diagnostics.last_error, "image_io"));
    saved.clear_pending = 0;
    ++saved_revision;
    apply_settings();
    assert(!diagnostics.last_error);
}

static void quiet_weather_refresh_tests(void)
{
    for (int tap = 0; tap < 2; ++tap) {
        start(PANEL_WEATHER, -1);
        start_automation((schedule_config_t){.mode = SCHEDULE_ROTATION,
                                             .zone = "America/New_York",
                                             .rotation = {TARGET_WEATHER},
                                             .rotation_count = 1,
                                             .interval = 15,
                                             .quiet_start = 660,
                                             .quiet_end = 840});
        tick(10);
        assert(content.playback.quiet && !requests_sent && content.playback.target == TARGET_COUNT);
        if (tap) {
            gesture = BUTTON_TAP;
        } else {
            uint32_t retry;
            next_update = 0;
            assert(!push_refresh(&retry));
        }
        app_step();
        collect_display();
        assert(requests_sent == 1 && forecast.fetching);
        respond(true);
        assert(content.displayed.kind == VIEW_PANEL && content.displayed.target == TARGET_WEATHER);
    }
}

static void application_tests(void)
{
    start(PANEL_IMAGE, -1);
    saved = app.settings;
    physical_draws = 0;
    begin_normal(false);
    settle();
    assert(content.displayed.target == TARGET_BUILTIN);

    // Two saves and a held button must not render the intermediate choice.
    saved.panel = PANEL_CALENDAR;
    ++saved_revision;
    app_step();
    clock_ms += 250;
    saved.dark = true;
    ++saved_revision;
    pressed = true;
    clock_ms += 60;
    app_step();
    assert(app.revision == 1 && physical_draws == 1);
    pressed = false;
    render_error = "render_failed";
    app_step();
    assert(app.revision == 3 && app.settings.dark && physical_draws == 1);
    assert(content.desired.target == TARGET_CALENDAR && content.displayed.target == TARGET_BUILTIN);
    render_error = NULL;
    tick(180);
    assert(content.displayed.target == TARGET_CALENDAR && content.displayed.day == local_day);

    gesture = BUTTON_HOLD;
    app_step();
    collect_display();
    assert(content.displayed.kind == VIEW_SETUP && app.mode == SETUP_AP);
    for (size_t i = 0; i < sizeof(frame); i++) {
        assert(frame[i] == 0);
    }
    gesture = BUTTON_TAP;
    app_step();
    collect_display();
    assert(app.mode == NORMAL && content.displayed.target == TARGET_CALENDAR);

    // A failed physical refresh invalidates the reference, unlike a render error.
    fail_display = true;
    ++local_day;
    tick(86400);
    assert(content.displayed.kind == VIEW_UNKNOWN && content.desired.day == local_day);
    fail_display = false;
    tick(180);
    assert(!strcmp(diagnostics.apply, "shown") && content.displayed.day == local_day);
    int count = physical_draws;
    skip = true;
    gesture = BUTTON_TAP;
    app_step();
    collect_display();
    assert(!strcmp(diagnostics.apply, "skipped") && physical_draws == count);
    assert(content.displayed.kind == VIEW_PANEL && content.displayed.day == local_day);
}

static void setup_scan_tests(void)
{
    start(PANEL_IMAGE, -1);
    saved = app.settings;
    begin_normal(false);
    settle();

    // The codes do not wait for the scan.
    int drawn = physical_draws, before = scans;
    gesture = BUTTON_HOLD;
    app_step();
    assert(app.mode == SETUP_AP && scans == before + 1);
    trial_running = true;
    app_step();
    collect_display();
    assert(content.displayed.kind == VIEW_SETUP && physical_draws == drawn + 1);

    // Leaving gives up a scan that still runs. The panel then returns.
    trial_running = false;
    before = cancels;
    gesture = BUTTON_TAP;
    app_step();
    collect_display();
    assert(app.mode == NORMAL && cancels == before + 1 && content.displayed.kind == VIEW_PANEL);
}

static void start_busy(panel_kind_t panel)
{
    start(panel, 10);
    saved = app.settings;
    push_stop();
    next_update = 0;
    submissions = 0;
    hold = true;
    begin_normal(false);
    app_step();
    assert(output.busy && loan.pixels == frame && submissions == 1);
    assert(loan.gray && loan.options.remember && !loan.options.force_full);
    if (panel == PANEL_IMAGE) {
        assert(original[DISPLAY_GRAY_BYTES - 1] == 0xe4);
    }
    if (panel == PANEL_WEATHER) {
        assert(original[DISPLAY_GRAY_BYTES - 1] == 0x1b);
    }
    assert(!strcmp(diagnostics.display, "refreshing"));
}

static void save_while_busy(void)
{
    ++saved_revision;
    app_step();
    clock_ms += 300;
    app_step();
    assert(app.revision == saved_revision && output.busy);
}

static void finish_loan(void)
{
    hold = false;
    collect_display();
    assert(!loan.id && !output.busy);
}

static void force_refresh_tests(void)
{
    uint32_t retry;
    start_busy(PANEL_IMAGE);
    // Reset to the same built-in picture while its old frame is still in flight.
    reset_pending = true;
    save_while_busy();
    reset_pending = false;
    finish_loan();
    skip = true;
    app_step();
    assert(loan.options.force_full && loan.options.remember);
    collect_display();
    assert(!strcmp(diagnostics.apply, "shown"));

    // Only USB forces matching pixels. A tap still compares and does not bypass the USB cooldown.
    assert(!push_refresh(&retry));
    app_step();
    assert(loan.options.force_full && loan.options.remember);
    collect_display();
    assert(!strcmp(diagnostics.apply, "shown"));
    gesture = BUTTON_TAP;
    app_step();
    assert(loan.options.remember && !loan.options.force_full);
    collect_display();
    assert(!strcmp(diagnostics.apply, "skipped"));
    assert(!strcmp(push_refresh(&retry), "busy") && retry == 180000);

    // The forecast and the existing physical cooldown can both defer a USB refresh.
    start_busy(PANEL_WEATHER);
    finish_loan();
    skip = true;
    assert(!push_refresh(&retry));
    app_step();
    assert(forecast.fetching && submissions == 1);
    respond(true);
    tick(179);
    assert(submissions == 1);
    tick(1);
    assert(submissions == 2 && !strcmp(diagnostics.apply, "shown"));

    // A new selection cancels a request still waiting on the old forecast.
    assert(!push_refresh(&retry));
    app_step();
    assert(forecast.fetching);
    saved.panel = PANEL_IMAGE;
    ++saved_revision;
    app_step();
    clock_ms += 300;
    app_step();
    assert(loan.options.remember && !loan.options.force_full);
    collect_display();

    // Offline notices can be repainted, but must not be remembered as the next normal frame.
    start(PANEL_WEATHER, -1);
    next_update = 0;
    link_state = (network_status_t){0};
    begin_normal(false);
    tick(45);
    assert(content.displayed.kind == VIEW_STATUS);
    assert(!push_refresh(&retry));
    app_step();
    assert(loan.options.force_full && !loan.options.remember);
    collect_display();
}

static void async_selection_tests(void)
{
    // Returning to the original target does not make an old frame current again.
    start_busy(PANEL_IMAGE);
    uint32_t first = loan.id;
    saved.panel = PANEL_CALENDAR;
    save_while_busy();
    assert(content.desired.target == TARGET_CALENDAR && !draws);
    saved.panel = PANEL_IMAGE;
    saved.dark = true;
    save_while_busy();
    assert(loan.id == first && !loan.options.dark && submissions == 1);
    finish_loan();
    assert(content.displayed.revision == 1 && !strcmp(diagnostics.apply, "loading"));
    hold = true;
    app_step();
    assert(loan.id != first && loan.options.dark && submissions == 2);
    assert(content.displayed.revision == 1 && content.desired.revision == 3);
    stale_id = first;
    app_step();
    assert(output.busy && content.displayed.revision == 1 && !strcmp(diagnostics.apply, "refreshing"));
    strcpy(saved.device_name, "desk");
    save_while_busy();
    pressed = true;
    hold = false;
    app_step();
    pressed = false;
    assert(!output.busy && !strcmp(diagnostics.apply, "shown") && submissions == 2);
    assert(diagnostics.revision == 4 && content.displayed.revision == 3);

    // AP can start, exit and start again before the first QR code is released.
    start_busy(PANEL_IMAGE);
    gesture = BUTTON_HOLD;
    app_step();
    assert(app.mode == SETUP_AP && content.desired.kind == VIEW_SETUP && submissions == 1);
    finish_loan();
    assert(!strcmp(diagnostics.apply, "setup") && content.displayed.kind == VIEW_PANEL);
    hold = true;
    app_step();
    assert(loan.pixels == frame && original[0] == 0xaa);
    assert(!loan.options.remember && !loan.options.force_full);
    gesture = BUTTON_TAP;
    app_step();
    assert(app.mode == NORMAL && content.desired.kind == VIEW_PANEL);
    gesture = BUTTON_HOLD;
    app_step();
    assert(app.mode == SETUP_AP && frame[0] == 0xaa && submissions == 2);
    fail_display = true;
    finish_loan();
    assert(frame[0] == 0 && app.mode == SETUP_AP && content.displayed.kind == VIEW_UNKNOWN);
    assert(!strcmp(diagnostics.apply, "setup"));
    fail_display = false;
    app_step();
    collect_display();
    assert(content.displayed.kind == VIEW_SETUP && frame[0] == 0 && submissions == 3);

    // A timeout in the current session still closes the hotspot.
    start_busy(PANEL_IMAGE);
    gesture = BUTTON_HOLD;
    app_step();
    finish_loan();
    hold = true;
    app_step();
    fail_display = true;
    finish_loan();
    assert(app.mode == NORMAL && frame[0] == 0 && content.desired.kind == VIEW_PANEL);
}

static void async_push_tests(void)
{
    // A show accepted just before the busy status reached USB must keep its pixels.
    start_busy(PANEL_IMAGE);
    uint32_t retry;
    uint8_t *pixels = calloc(DISPLAY_GRAY_BYTES, 1);
    assert(pixels);
    pixels[DISPLAY_GRAY_BYTES - 1] = 0x39;
    assert(!push_show(1, 101, 10, pixels, &retry));
    app_step();
    assert(!strcmp(push_status().state, "queued") && submissions == 1);
    finish_loan();
    hold = true;
    app_step();
    assert(loan.pixels == pixels && loan.gray && submissions == 2);
    assert(!loan.options.remember && !loan.options.force_full);
    assert(original[DISPLAY_GRAY_BYTES - 1] == 0x39);
    clock_ms += 20000;
    app_step();
    assert(!push_status().active && !strcmp(push_status().state, "refreshing"));
    completed_ms = clock_ms;
    clock_ms += 4000; // The app collects the event late.
    finish_loan();
    assert(push_status().active && !strcmp(push_status().state, "shown"));
    clock_ms += 5999;
    app_step();
    assert(push_status().active && submissions == 2);
    ++clock_ms;
    app_step();
    collect_display();
    assert(!push_status().active && submissions == 3 && content.displayed.kind == VIEW_PANEL);

    // A visible save cancels the command but must not free the worker's loan.
    next_update = 0;
    hold = true;
    assert(!push_show(1, 102, 10, calloc(DISPLAY_GRAY_BYTES, 1), &retry));
    app_step();
    saved.dark = true;
    save_while_busy();
    assert(!strcmp(push_status().state, "failed") && !push_holds_screen());
    finish_loan();
    assert(content.displayed.push_frame == 102 && content.desired.kind == VIEW_PANEL);
    assert(!push_holds_screen() && !strcmp(push_status().state, "failed"));
    app_step();
    collect_display();
    assert(content.displayed.revision == 2 && submissions == 5);
    assert(!strcmp(push_refresh(&retry), "busy") && retry == 180000);
    clock_ms += retry;

    // A tap during a push is consumed after completion, even with an indefinite TTL.
    hold = true;
    assert(!push_show(2, 103, 0, calloc(DISPLAY_GRAY_BYTES, 1), &retry));
    app_step();
    gesture = BUTTON_TAP;
    app_step();
    finish_loan();
    assert(push_status().active);
    app_step();
    collect_display();
    assert(!push_holds_screen() && content.displayed.kind == VIEW_PANEL && submissions == 7);

    // Skipping equal pixels still starts the lease, without a refresh cooldown.
    next_update = 0;
    skip = hold = true;
    assert(!push_show(2, 104, 1, calloc(DISPLAY_GRAY_BYTES, 1), &retry));
    app_step();
    clock_ms += 3000;
    finish_loan();
    assert(push_status().active && !strcmp(push_status().state, "skipped") && !next_update);
    clock_ms += 1000;
    app_step();
    collect_display();
    assert(!push_holds_screen());

    // Rotation moves on during the transfer. The lease starts only at completion
    // and restores the current target, not the one showing when the request arrived.
    start(PANEL_IMAGE, -1);
    start_automation((schedule_config_t){.mode = SCHEDULE_ROTATION,
                                         .rotation = {TARGET_BUILTIN, TARGET_CALENDAR},
                                         .rotation_count = 2,
                                         .interval = 15,
                                         .quiet_start = -1,
                                         .quiet_end = -1});
    tick(899);
    hold = true;
    assert(!push_show(1, 105, 5, calloc(DISPLAY_GRAY_BYTES, 1), &retry));
    app_step();
    tick(8);
    assert(content.playback.target == TARGET_CALENDAR && !push_status().active);
    assert(content.desired.kind == VIEW_PUSH && content.displayed.target == TARGET_BUILTIN);
    finish_loan();
    assert(push_status().active && content.displayed.push_frame == 105);
    clock_ms += 5000;
    app_step();
    collect_display();
    assert(!push_holds_screen() && content.displayed.kind == VIEW_PANEL && content.displayed.target == TARGET_CALENDAR);
}

static void expect_manual_image_retry(bool recover)
{
    int before = submissions;
    fail_display = true;
    app_step();
    assert(!push_status().active && loan.gray && submissions == before + 1);
    assert(app_step() == clock_ms + 180000 && content.displayed.kind == VIEW_UNKNOWN);
    clock_ms += 179999;
    app_step();
    assert(submissions == before + 1);
    ++clock_ms;
    fail_display = !recover;
    app_step();
    assert(loan.gray && submissions == before + 2);
    assert(app_step() == INT64_MAX);
    if (recover) {
        assert(content.displayed.kind == VIEW_PANEL && content.displayed.target == TARGET_BUILTIN);
    } else {
        assert(content.displayed.kind == VIEW_UNKNOWN && !strcmp(diagnostics.apply, "failed"));
    }
    fail_display = false;
    clock_ms += 180000;
    app_step();
    assert(submissions == before + 2);
}

static void trial_push_test(panel_kind_t panel, bool dns, bool expired_cache)
{
    // The lease expires before the trial. Weather is due to be fetched again
    // but only the saved network may be used for that request.
    start(panel, 1798);
    push_stop();
    next_update = 0;
    begin_normal(false);
    tick(0);
    content_view_t base = content.displayed;
    uint32_t retry;
    assert(!push_show(1, 107, 2, calloc(DISPLAY_GRAY_BYTES, 1), &retry));
    app_step();
    collect_display();
    assert(push_status().active && content.displayed.kind == VIEW_PUSH);

    trial_running = true;
    trial_deadline = clock_ms + 10000;
    if (dns) {
        assert(check_submit(42));
    }
    assert(app_step() == clock_ms + 2000);
    clock_ms += 2000;
    utc += expired_cache ? WEATHER_CACHE_SECONDS : 2;
    app_step();
    collect_display();
    assert(!push_status().active);
    if (expired_cache) {
        assert(content.displayed.kind == VIEW_UNAVAILABLE);
    } else {
        assert(content.displayed.kind == VIEW_PANEL);
        assert(content.displayed.target == base.target && content.displayed.observation == base.observation);
    }
    if (dns) {
        assert(forecast.pending_job == 42);
        received = true;
        app_step();
    }
    assert(!requests_sent);
    trial_running = false;
    trial_deadline = INT64_MAX;
    app_step();
    assert(requests_sent == (panel == PANEL_WEATHER));
}

static void manual_image_retry_tests(void)
{
    start(PANEL_IMAGE, -1);
    push_stop();
    next_update = 0;
    app.settings.ssid[0] = 0;
    link_state = (network_status_t){0};
    begin_normal(false);
    settle();

    // Offline, only the retry deadline can wake a failed return from a temporary frame.
    uint32_t retry;
    assert(!push_show(1, 106, 10, calloc(DISPLAY_GRAY_BYTES, 1), &retry));
    app_step();
    collect_display();
    assert(push_status().active);
    clock_ms += 10000;
    expect_manual_image_retry(true);

    // A fresh BOOT or USB request gets one retry even after a previous retry failed.
    gesture = BUTTON_TAP;
    expect_manual_image_retry(false);
    assert(!push_refresh(&retry));
    expect_manual_image_retry(true);
}

static void calendar_comparison_tests(void)
{
    start(PANEL_CALENDAR, -1);
    strcpy(app.settings.calendar.timezone, "America/New_York");
    app.settings.calendar.count = 1;
    app.settings.calendar.events[0] = (calendar_event_t){"New Year", "2027-01-01", false};
    begin_normal(false);
    tick(0);
    assert(draws == 1);

    // Padding before count and slots outside the active list have no visible effect.
    saved = app.settings;
    size_t first = offsetof(calendar_options_t, monday_start) + sizeof(saved.calendar.monday_start);
    memset((unsigned char *)&saved.calendar + first, 0xa5, offsetof(calendar_options_t, count) - first);
    assert(content_same(TARGET_CALENDAR, &app.settings, &saved));
    strcpy(saved.calendar.events[1].title, "Unused");
    apply_settings();
    tick(0);
    assert(draws == 1);
    saved.calendar.events[0].yearly = true;
    apply_settings();
    tick(0);
    assert(draws == 2);
}

static void async_timing_tests(void)
{
    start_busy(PANEL_WEATHER);
    gesture = BUTTON_TAP;
    app_step();
    assert(forecast.fetching && requests_sent == 1);
    ++utc;
    respond(true);
    assert(content.draw_pending && submissions == 1);
    clock_ms += 30000;
    fail_display = true;
    finish_loan();
    assert(content.displayed.kind == VIEW_UNKNOWN && !strcmp(diagnostics.last_error, "busy_timeout"));
    fail_display = false;
    tick(179);
    assert(submissions == 1);
    tick(1);
    assert(submissions == 2 && requests_sent == 1 && content.displayed.observation == reply.updated);

    // A timed-out frame must not delay the following day or undo its selection.
    start_busy(PANEL_CALENDAR);
    ++local_day;
    tick(1);
    assert(content.desired.day == local_day && submissions == 1);
    fail_display = true;
    finish_loan();
    assert(content.displayed.kind == VIEW_UNKNOWN && content.next_draw <= clock_ms);
    fail_display = false;
    settle();
    assert(content.displayed.day == local_day && submissions == 2);

    // The previous day completes after midnight. Dispatch the new day immediately.
    start_busy(PANEL_CALENDAR);
    ++local_day;
    tick(86400);
    assert(!requests_sent && content.desired.day == local_day && submissions == 1);
    finish_loan();
    assert(content.displayed.day == local_day - 1 && !strcmp(diagnostics.apply, "waiting"));
    settle();
    assert(content.displayed.day == local_day && submissions == 2);

    // Re-evaluate an unavailable target after a failed notice, without a tight retry loop.
    start(PANEL_IMAGE, -1);
    fail_display = true;
    start_automation(
        (schedule_config_t){.mode = SCHEDULE_DAILY, .zone = "UTC", .entries = {{0, TARGET_IMAGE1}}, .count = 1});
    tick(10);
    assert(notices_drawn == 1 && content.displayed.kind == VIEW_UNKNOWN);
    fail_display = false;
    tick(179);
    assert(notices_drawn == 1);
    tick(1);
    assert(notices_drawn == 2 && content.displayed.kind == VIEW_STATUS);

    // Dispatch failure never hands off the buffer and allows only one manual retry.
    start(PANEL_IMAGE, -1);
    reject = true;
    begin_normal(false);
    settle();
    assert(!output.busy && content.image_retry == clock_ms + 180000);
    tick(180);
    assert(!output.busy && !content.image_retry && !strcmp(diagnostics.apply, "failed"));
    reject = false;
    tick(180);
    assert(!output.busy && content.displayed.kind == VIEW_UNKNOWN);
}

// Advance only on actual notifications or the deadline returned by the application.
static void deadline_tests(void)
{
    start(PANEL_IMAGE, -1);
    push_stop();
    next_update = 0;
    begin_normal(false);
    assert(app_step() == INT64_MAX && output.busy);
    assert(app_step() == INT64_MAX && !output.busy);
    assert(wait_ticks(INT64_MAX) == portMAX_DELAY && wait_ticks(clock_ms) == 0);
    assert(wait_ticks(clock_ms + 1) == 1 && wait_ticks(clock_ms + 300) == 31);
    net_deadline = clock_ms + 30000;
    trial_deadline = clock_ms + 10000;
    http_deadline = clock_ms + 15000;
    assert(app_step() == trial_deadline);
    trial_deadline = INT64_MAX;
    assert(app_step() == http_deadline);
    http_deadline = INT64_MAX;
    assert(app_step() == net_deadline);
    net_deadline = INT64_MAX;

    // USB, network and HTTP notifications coalesce without losing the queued frame.
    signalled = false;
    uint32_t retry;
    assert(!push_show(1, 150, 60, calloc(DISPLAY_GRAY_BYTES, 1), &retry) && signalled);
    on_radio();
    on_http();
    assert(signalled);
    assert(app_step() == INT64_MAX && output.busy);
    assert(app_step() == clock_ms + 60000 && push_status().active);
    utc += 86400; // Synchronizing the wall clock does not affect the TTL.
    clock_ms += 1000;
    assert(app_step() == clock_ms + 59000);
    clock_ms += 59000;
    assert(app_step() == INT64_MAX && !push_status().active);
    assert(app_step() == INT64_MAX && content.displayed.kind == VIEW_PANEL);

    // Rejected setup instructions must not strand an otherwise idle device.
    saved = app.settings;
    gesture = BUTTON_HOLD;
    reject = true;
    assert(app_step() == 0 && !output.busy && app.mode == NORMAL);
    reject = false;
    assert(app_step() == INT64_MAX && output.busy && output.view.kind == VIEW_PANEL);
    collect_display();

    // A held button defers applying a save. The release wakes the app once
    // the save window has already elapsed.
    pressed = true;
    ++saved_revision;
    assert(app_step() == INT64_MAX && app.apply_at == clock_ms + 300);
    clock_ms += 1000;
    pressed = false;
    gesture = BUTTON_TAP;
    assert(app_step() == 0 && app.revision == saved_revision && gesture == BUTTON_TAP);
    assert(app_step() == INT64_MAX && output.busy && gesture == BUTTON_NONE);
    collect_display();

    // A unit change and a forecast response can share one wakeup. Reuse that
    // response even if it arrived before the configuration debounce expired.
    start(PANEL_WEATHER, -1);
    begin_normal(false);
    assert(app_step() == clock_ms + 45000 && forecast.fetching);
    saved = app.settings;
    saved.prefs.fahrenheit = !app.settings.prefs.fahrenheit;
    ++saved_revision;
    reply = (weather_t){.updated = utc, .location = saved.location};
    received = true;
    assert(app_step() == clock_ms + 300 && received);
    clock_ms += 300;
    assert(app_step() == 0 && received);
    assert(app_step() == clock_ms + 1800000 && !received && requests_sent == 1);
    assert(app_step() == clock_ms + 1800000 && content.displayed.revision == 2);
    link_state.has_ip = false;
    assert(app_step() == clock_ms + WEATHER_CACHE_SECONDS * 1000);
    clock_ms += WEATHER_CACHE_SECONDS * 1000;
    utc += WEATHER_CACHE_SECONDS;
    assert(app_step() == INT64_MAX && content.desired.kind == VIEW_UNAVAILABLE);
    assert(loan.id && !loan.gray);
    assert(app_step() == INT64_MAX && !output.busy);

    // The previous reading is almost six hours old. Its expiry takes
    // precedence over both the next fetch and the long display interval.
    start(PANEL_WEATHER, WEATHER_CACHE_SECONDS - 600);
    app.settings.screen_interval = 180;
    link_state.has_ip = false;
    begin_normal(false);
    assert(app_step() == clock_ms + 600000);
    assert(app_step() == clock_ms + 600000 && draws == 1);
    clock_ms += 60000;
    utc += 60;
    link_state.has_ip = true;
    app_step();
    assert(forecast.fetching);
    received = true;
    reply = (weather_t){.updated = utc, .location = app.settings.location};
    assert(app_step() == clock_ms + 540000 && draws == 1);
    clock_ms += 540000;
    utc += 540;
    assert(app_step() == clock_ms + 1260000 && draws == 2 && displayed == reply.updated);
    collect_display();

    // After a time correction, an offline reading becomes usable again
    // without waiting for another network notification.
    utc = reply.updated - 10;
    link_state.has_ip = false;
    assert(app_step() == clock_ms + 10000 && content.desired.kind == VIEW_UNAVAILABLE);
    collect_display();
    clock_ms += 10000;
    utc += 10;
    assert(app_step() == clock_ms + WEATHER_CACHE_SECONDS * 1000 && draws == 3);
    collect_display();
    saved = app.settings;
    saved.panel = PANEL_IMAGE;
    ++saved_revision;
    apply_settings();
    assert(app_step() == INT64_MAX && forecast.last.updated);
    collect_display();

    // A failed physical update re-arms the retry even when no other events occur.
    start(PANEL_IMAGE, -1);
    begin_normal(false);
    fail_display = true;
    app_step();
    assert(app_step() == clock_ms + 180000 && !output.busy);
    clock_ms += 180000;
    fail_display = false;
    assert(app_step() == INT64_MAX && output.busy);
    assert(app_step() == INT64_MAX && !output.busy);

    // Once the clock is set, a calendar can sleep to midnight, even offline.
    start(PANEL_CALENDAR, -1);
    strcpy(app.settings.calendar.timezone, "America/New_York");
    utc = 1797915600 - 60;
    local_day = calendar_day(utc, app.settings.calendar.timezone);
    link_state.has_ip = false;
    begin_normal(false);
    assert(app_step() == clock_ms + 60000);
    assert(app_step() == clock_ms + 60000);
    utc += 60;
    clock_ms += 60000;
    ++local_day;
    assert(app_step() == clock_ms + 86400000 && content.desired.day == local_day);
    collect_display();

    // No intermediate polls between quiet boundaries. Preserve the minute
    // already counted before entering quiet hours.
    start(PANEL_IMAGE, -1);
    utc = 1797915600 - 3660; // 22:59 local
    app.settings.schedule = (schedule_config_t){.mode = SCHEDULE_ROTATION,
                                                .zone = "America/New_York",
                                                .rotation = {TARGET_BUILTIN, TARGET_CALENDAR},
                                                .rotation_count = 2,
                                                .interval = 15,
                                                .quiet_start = 1380,
                                                .quiet_end = 390};
    begin_normal(false);
    assert(app_step() == clock_ms + 60000);
    utc += 60;
    clock_ms += 60000;
    assert(app_step() == clock_ms + 450 * 60000 && content.playback.quiet);
    utc += 450 * 60;
    clock_ms += 450 * 60000;
    assert(app_step() == clock_ms + 14 * 60000 && !content.playback.quiet);

    // Wake on the DST transition itself, even when no entry names that minute.
    app.settings.schedule = (schedule_config_t){.mode = SCHEDULE_DAILY,
                                                .zone = "America/New_York",
                                                .entries = {{60, TARGET_BUILTIN}, {135, TARGET_CALENDAR}},
                                                .count = 2};
    scheduler_t state = {.target = TARGET_BUILTIN};
    assert(scheduler_deadline(&state, &app.settings, clock_ms, 1772953140) == clock_ms + 60000);
    assert(scheduler_deadline(&state, &app.settings, clock_ms, 1793512740) == clock_ms + 60000);
    assert(scheduler_deadline(&state, &app.settings, clock_ms, 0) == INT64_MAX);
}

int main(void)
{
    assert(app_events_init());
    assert(on_radio == app_wake && on_http == app_wake && on_trial == app_wake);
    start(PANEL_CALENDAR, 1800);
    select_weather();
    assert(requests_sent == 1 && !draws);
    respond(true);
    assert(draws == 1 && displayed == utc);

    start(PANEL_IMAGE, 3600);
    select_weather();
    assert(requests_sent == 1 && !draws);
    respond(false);
    assert(draws == 1 && displayed == utc - 3600);
    tick(60);
    assert(requests_sent == 2);
    respond(true);
    assert(draws == 1);
    tick(120);
    assert(draws == 2 && displayed == utc - 120);

    // Fresh data can be redrawn immediately, even when the next fetch is due in a few seconds.
    start(PANEL_WEATHER, 1790);
    select_weather();
    int64_t deadline = forecast.next_fetch;
    saved.lan_setup = true;
    strcpy(saved.device_name, "test-panel");
    apply_settings();
    assert(captured_needs & NETWORK_MANAGEMENT);
    assert(forecast.next_fetch == deadline && !content.draw_pending);
    tick(9);
    assert(draws == 1 && displayed == utc - 1799 && !requests_sent);
    tick(1);
    assert(requests_sent == 1);
    respond(true);
    assert(draws == 1);
    tick(170);
    assert(draws == 2 && displayed == utc - 170);

    start(PANEL_WEATHER, 120);
    app.settings.location = PAPERHAVEN;
    select_weather();
    respond(false);
    assert(requests_sent == 1 && !draws && !forecast.last.updated);
    tick(45);
    assert(diagnostics.last_error && !strcmp(diagnostics.last_error, "weather_failed"));
    tick(15);
    fetch_error = "weather_timeout";
    respond(false);
    assert(!strcmp(diagnostics.last_error, "weather_timeout") && !draws);
    fetch_error = NULL;
    tick(60);
    respond(true);
    assert(!diagnostics.last_error && draws == 1 && !strcmp(diagnostics.apply, "shown"));

    // Changing location must also discard an in-flight result from the previous settings.
    start(PANEL_WEATHER, -1);
    select_weather();
    assert(forecast.fetching);
    saved.location = PAPERHAVEN;
    apply_settings();
    reply = (weather_t){.location = WEATHER_NEW_YORK, .updated = utc};
    received = true;
    tick(0);
    assert(requests_sent == 2 && !draws && !forecast.last.updated);
    respond(true);
    assert(draws == 1 && weather_same_place(&forecast.last.location, &PAPERHAVEN));

    start(PANEL_WEATHER, -1);
    link_state.time_synced = false;
    select_weather();
    tick(45);
    assert(!requests_sent && notice && !strcmp(notice, "Waiting for time sync"));
    assert(diagnostics.revision == 1 && !strcmp(diagnostics.apply, "waiting"));
    link_state.time_synced = true;
    tick(1);
    assert(requests_sent == 1);
    respond(true);
    assert(draws == 1 && displayed == utc);
    assert(!strcmp(diagnostics.apply, "shown"));

    start(PANEL_IMAGE, 7200);
    link_state.has_ip = false;
    select_weather();
    assert(!requests_sent && draws == 1 && displayed == utc - 7200 && !diagnostics.last_error);
    link_state.has_ip = true;
    tick(1);
    assert(requests_sent == 1);
    respond(true);
    assert(draws == 1 && !diagnostics.last_error);
    tick(179);
    assert(draws == 2 && displayed == utc - 179);

    // A failed display retries the same frame without another HTTPS request.
    start(PANEL_WEATHER, -1);
    select_weather();
    fail_display = true;
    respond(true);
    assert(!strcmp(diagnostics.apply, "failed"));
    fail_display = false;
    tick(180);
    assert(draws == 2 && requests_sent == 1 && displayed == utc - 180 && !diagnostics.last_error);

    start(PANEL_CALENDAR, -1);
    link_state = (network_status_t){0};
    begin_normal(false);
    tick(45);
    assert(notice && !strcmp(notice, "Check Wi-Fi settings"));
    link_state.has_ip = true;
    tick(45);
    assert(!strcmp(notice, "Waiting for time sync") && !diagnostics.last_error && !draws);
    link_state.time_synced = true;
    tick(1);
    assert(draws == 1 && !requests_sent);

    // A calendar only needs the clock, even if weather data is cached.
    start(PANEL_CALENDAR, 60);
    begin_normal(false);
    tick(0);
    assert(captured_needs == NETWORK_TIME && !requests_sent && draws == 1);
    assert(content.displayed.day == local_day && !content.displayed.observation);
    assert(original[DISPLAY_GRAY_BYTES - 1] == 0xaa);
    link_state.has_ip = false;
    tick(WEATHER_CACHE_SECONDS);
    assert(draws == 1 && !notices_drawn);
    ++local_day;
    tick(86400);
    assert(draws == 2 && content.calendar_date == 11 && !notices_drawn && !requests_sent);
    link_state.has_ip = true;
    saved = app.settings;
    saved.location = PAPERHAVEN;
    saved.prefs.fahrenheit = true;
    apply_settings();
    tick(180);
    assert(draws == 2 && !requests_sent);
    saved.calendar.monday_start = true;
    apply_settings();
    tick(0);
    assert(draws == 3 && original[DISPLAY_GRAY_BYTES - 1] == 0x55 && !requests_sent);

    start(PANEL_IMAGE, -1);
    link_state = (network_status_t){0};
    begin_normal(false);
    settle();
    assert(!strcmp(diagnostics.apply, "shown") && !requests_sent);
    skip = true;
    begin_normal(false);
    settle();
    assert(!strcmp(diagnostics.apply, "skipped") && !requests_sent);
    assert(captured_needs == 0);
    saved = (panel_config_t){.panel = PANEL_IMAGE, .image_source = IMAGE_BUILTIN};
    app.revision = 2;
    apply_settings();
    assert(!strcmp(diagnostics.network, "disabled") && app.mode == NORMAL && !captured_needs);
    saved.panel = PANEL_WEATHER;
    apply_settings();
    assert(!strcmp(diagnostics.apply, "no_wifi") && app.mode == NORMAL);
    assert(!strcmp(diagnostics.network, "unconfigured"));

    start(PANEL_IMAGE, -1);
    app.settings.lan_setup = true;
    begin_normal(false);
    assert(captured_needs == NETWORK_MANAGEMENT);
    app.settings.panel = PANEL_CALENDAR;
    begin_normal(false);
    assert(captured_needs == (NETWORK_MANAGEMENT | NETWORK_TIME));

    start(PANEL_WEATHER, -1);
    select_weather();
    ++generation; // Same SSID and IPv4, different connection.
    respond(true);
    assert(!draws && !forecast.last.updated && requests_sent == 2);
    respond(true);
    assert(draws == 1 && diagnostics.weather_last_s == utc);
    tick(1800);
    fetch_error = "weather_http";
    respond(false);
    assert(!strcmp(diagnostics.weather_error, "weather_http") && diagnostics.weather_last_s == utc - 1800);
    fetch_error = NULL;

    start(PANEL_WEATHER, -1);
    link_state.has_ip = false;
    select_weather();
    tick(45);
    tick(180);
    tick(180);
    assert(notices_drawn == 1 && !draws);
    weather_tests();
    push_tests();
    startup_tests();
    daily_tests();
    rotation_tests();
    quiet_and_push_tests();
    target_tests();
    scheduled_image_recovery_tests();
    image_commit_tests();
    quiet_weather_refresh_tests();
    application_tests();
    setup_scan_tests();
    force_refresh_tests();
    async_selection_tests();
    async_push_tests();
    trial_push_test(PANEL_IMAGE, false, false);
    trial_push_test(PANEL_WEATHER, false, false);
    trial_push_test(PANEL_WEATHER, true, false);
    trial_push_test(PANEL_WEATHER, true, true);
    manual_image_retry_tests();
    calendar_comparison_tests();
    async_timing_tests();
    deadline_tests();
}
