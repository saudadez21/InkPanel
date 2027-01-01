#ifdef _MSC_VER
#define _CRT_SECURE_NO_WARNINGS
#endif
#include <stdio.h>

#include "inkpanel/display.h"
#include "snapshot.h"

int main(int argc, char **argv)
{
    if (argc == 2) {
        char url[WEATHER_URL_SIZE];
        if (!weather_url(url, sizeof(url), preset(argv[1]))) {
            return 1;
        }
        puts(url);
        return 0;
    }
    static char record[WEATHER_BODY_SIZE + 64];
    size_t n = fread(record, 1, sizeof(record), stdin);
    weather_view_t view;
    if (n == sizeof(record) || ferror(stdin) || memchr(record, 0, n) || !snapshot_view(&view, record)) {
        fprintf(stderr, "Invalid or stale response. Check the system clock and try again.\n");
        return 1;
    }
    printf("%s %s %s  %c\n", view.city, view.date, view.updated, view.forecast.unit);
    uint8_t frame[DISPLAY_GRAY_BYTES];
    if (!dashboard_render(frame, sizeof(frame), &view.forecast)) {
        return 1;
    }
    FILE *file = fopen("weather.bin", "wb");
    if (!file) {
        return 1;
    }
    size_t written = fwrite(frame, 1, sizeof(frame), file);
    return fclose(file) != 0 || written != sizeof(frame);
}
