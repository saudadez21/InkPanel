#include "samples.h"

#include "inkpanel/weather.h"

forecast_t sample_forecast(void)
{
    // Keep the local label buffers alive for the single-threaded preview.
    static weather_view_t view;
    weather_t data = weather_sample();
    weather_view(&view, &data, (weather_preferences_t){0});
    return view.forecast;
}
