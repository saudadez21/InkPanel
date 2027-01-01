#include "forecast.h"

#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"

#include "app.h"
#include "check.h"

typedef struct {
    weather_location_t location;
    bool dns;
} forecast_request_t;

static TaskHandle_t forecast_task;
static QueueHandle_t requests, results;

// Queue copies keep a settings change from modifying an in-flight request.
static void forecast_worker(void *arg)
{
    forecast_request_t request;
    for (;;) {
        xQueueReceive(requests, &request, portMAX_DELAY);
        forecast_result_t result = {0};
        result.error = request.dns ? check_resolve() : weather_fetch(&result.data, &request.location);
        xQueueSend(results, &result, portMAX_DELAY);
        app_wake();
    }
}

bool forecast_start(void)
{
    requests = xQueueCreate(1, sizeof(forecast_request_t));
    results = xQueueCreate(1, sizeof(forecast_result_t));
    return requests && results && xTaskCreate(forecast_worker, "forecast", 10240, NULL, 4, &forecast_task) == pdPASS;
}

uint32_t forecast_stack_remaining(void)
{
    return forecast_task ? uxTaskGetStackHighWaterMark(forecast_task) : 0;
}

bool forecast_submit(const weather_location_t *location)
{
    forecast_request_t request = {.dns = !location};
    if (location) {
        request.location = *location;
    }
    return xQueueSend(requests, &request, 0) == pdTRUE;
}

bool forecast_poll(forecast_result_t *result)
{
    return xQueueReceive(results, result, 0) == pdTRUE;
}
