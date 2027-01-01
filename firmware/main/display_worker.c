#include "display_worker.h"

#include "app.h"
#include "esp_log.h"
#include "inkpanel/clock.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"

static QueueHandle_t jobs, events;
static bool borrowed;          // Application task only.
static display_event_t active; // Display task only.

static void refresh_started(void)
{
    if (!active.started) {
        active.started = true;
        xQueueSend(events, &active, portMAX_DELAY);
        app_wake();
    }
}

static void display_worker(void *arg)
{
    (void)arg;
    display_on_refresh(refresh_started);
    display_job_t job;
    for (;;) {
        if (xQueueReceive(jobs, &job, portMAX_DELAY) != pdTRUE) {
            continue;
        }
        active = (display_event_t){.id = job.id, .applied = DISPLAY_SKIPPED, .busy_ms = -1};
        if (job.gray) {
            active.error = display_present_gray(job.pixels, DISPLAY_GRAY_BYTES, job.options, &active.applied);
        } else {
            active.error = display_present(job.pixels, DISPLAY_BYTES, job.options, &active.applied);
        }
        active.started = false;
        active.completed_ms = inkpanel_millis();
        active.busy_ms = display_last_busy_ms();
        xQueueSend(events, &active, portMAX_DELAY);
        app_wake();
        ESP_LOGD("display", "Stack remaining: %u", (unsigned)uxTaskGetStackHighWaterMark(NULL));
    }
}

bool display_worker_start(void)
{
    if (jobs) {
        return true;
    }
    jobs = xQueueCreate(1, sizeof(display_job_t));
    if (!jobs) {
        return false;
    }
    events = xQueueCreate(2, sizeof(display_event_t));
    if (events && xTaskCreate(display_worker, "display", 4096, NULL, 4, NULL) == pdPASS) {
        return true;
    }
    if (events) {
        vQueueDelete(events);
        events = NULL;
    }
    vQueueDelete(jobs);
    jobs = NULL;
    return false;
}

bool display_submit(const display_job_t *job)
{
    if (!jobs || borrowed || !job || !job->pixels) {
        return false;
    }
    borrowed = xQueueSend(jobs, job, 0) == pdTRUE;
    return borrowed;
}

bool display_poll(display_event_t *event)
{
    if (!borrowed || !event || xQueueReceive(events, event, 0) != pdTRUE) {
        return false;
    }
    borrowed = event->started;
    return true;
}
