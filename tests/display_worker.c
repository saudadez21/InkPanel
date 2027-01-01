#undef NDEBUG
#include <assert.h>
#include <setjmp.h>
#include <stdlib.h>
#include <string.h>

#include "display_worker.h"
#include "panel.h"

// Run the captured task until it blocks on an empty request queue.
#define pdTRUE 1
#define pdPASS 1
#define portMAX_DELAY 1000
#define ESP_LOGD(...) ((void)0)
static jmp_buf idle;
static void (*worker)(void *);
static int available, allocated;
static int wakes;
void app_wake(void)
{
    ++wakes;
}
static int64_t now_us;
int64_t inkpanel_millis(void)
{
    return now_us / 1000;
}
typedef struct {
    size_t capacity, size, count;
    uint8_t items[2][64];
} *QueueHandle_t;

static QueueHandle_t xQueueCreate(size_t capacity, size_t size)
{
    if (!available--) {
        return NULL;
    }
    QueueHandle_t q = calloc(1, sizeof(*q));
    assert(q && capacity <= 2 && size <= sizeof(q->items[0]));
    q->capacity = capacity;
    q->size = size;
    ++allocated;
    return q;
}

static void vQueueDelete(QueueHandle_t q)
{
    --allocated;
    free(q);
}

#define xTaskCreate(fn, ...) (available ? (worker = (fn), pdPASS) : 0)

static int xQueueSend(QueueHandle_t q, const void *item, int wait)
{
    assert(wait == (q->capacity == 1 ? 0 : portMAX_DELAY));
    assert(q->count < q->capacity);
    memcpy(q->items[q->count++], item, q->size);
    return pdTRUE;
}

static int xQueueReceive(QueueHandle_t q, void *item, int wait)
{
    if (!q->count) {
        if (wait == portMAX_DELAY) {
            longjmp(idle, 1);
        }
        return 0;
    }
    memcpy(item, q->items[0], q->size);
    if (--q->count) {
        memcpy(q->items[0], q->items[1], q->size);
    }
    return pdTRUE;
}

#include "../firmware/main/display_worker.c"

static int updates, timeout_at;
static uint8_t pixels[DISPLAY_GRAY_BYTES];
static display_job_t job = {.pixels = pixels, .gray = true, .options = {.dark = true}};

int display_last_busy_ms(void)
{
    return updates == timeout_at ? -1 : 400 + updates;
}

esp_err_t panel_update(display_mode_t mode, const uint8_t *previous, const uint8_t *current, display_window_t window)
{
    (void)window;
    assert(!display_submit(&job));
    assert(events->count == 1);
    if (job.gray) {
        assert(mode == DISPLAY_GRAY && current[0] == 0xce && previous[0] == 0xcf);
    } else {
        assert(mode == DISPLAY_FULL && !previous && current[0] == 0xf0);
    }
    now_us += 500000;
    return ++updates == timeout_at ? ESP_ERR_TIMEOUT : ESP_OK;
}

static void run_job(int transfers, esp_err_t error, display_mode_t mode)
{
    int before = updates;
    int signals = wakes;
    display_event_t event;
    job.id++;
    assert(display_submit(&job) && !display_submit(&job));
    assert(!display_poll(&event));
    if (!setjmp(idle)) {
        worker(NULL);
    }
    assert(updates == before + transfers && pixels[0] == 0x0f);
    assert(wakes - signals == (transfers ? 2 : 1));
    if (transfers) {
        assert(display_poll(&event) && event.id == job.id && event.started);
    }
    assert(!display_submit(&job));
    assert(display_poll(&event) && event.id == job.id && !event.started);
    assert(event.error == error && (error || event.applied == mode));
    assert(event.busy_ms == display_last_busy_ms() && event.completed_ms == now_us / 1000);
    assert(!display_poll(&event));
}

int main(void)
{
    for (int i = 0; i < 3; ++i) {
        available = i;
        assert(!display_worker_start() && !allocated && !display_submit(&job));
    }
    available = 3;
    assert(display_worker_start());
    pixels[0] = 0x0f;
    pixels[1] = 1;
    run_job(1, ESP_OK, DISPLAY_FULL);
    run_job(0, ESP_OK, DISPLAY_SKIPPED);
    pixels[DISPLAY_GRAY_BYTES - 1] ^= 2;
    timeout_at = updates + 1;
    run_job(1, ESP_ERR_TIMEOUT, DISPLAY_SKIPPED);
    run_job(1, ESP_OK, DISPLAY_FULL);
    job.gray = false;
    run_job(1, ESP_OK, DISPLAY_FULL);
    job.gray = true;
    run_job(1, ESP_OK, DISPLAY_FULL);
    run_job(0, ESP_OK, DISPLAY_SKIPPED);
    return 0;
}
