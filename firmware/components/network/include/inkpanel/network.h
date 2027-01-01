#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"

#define NETWORK_TIME_SERVER "pool.ntp.org"

// Register once before network_init. Called from Wi-Fi/IP and SNTP task contexts.
void network_on_change(void (*notify)(void));
esp_err_t network_init(void);
// The name a router shows. It goes out with the next address request.
void network_name(const char *name);
enum { NETWORK_WEATHER = 1, NETWORK_TIME = 2, NETWORK_MANAGEMENT = 4 };
// Reconcile the union of active consumers. Unchanged credentials keep the link.
esp_err_t network_demand(unsigned needs, const char *ssid, const char *password);
// Force a fresh association for a temporary check, even on the current SSID.
esp_err_t network_station(const char *ssid, const char *password);
// Collect the result after a scan event, then stop or restore demand.
// A hotspot stays open during a scan and needs neither.
esp_err_t network_scan_start(void);
esp_err_t network_scan_poll(char ssids[8][33], size_t *count);
// Abandon a hotspot scan while keeping the phone connected.
void network_scan_cancel(void);
esp_err_t network_setup(const char *ssid, const char *password);
esp_err_t network_stop(void);
// The radio owner ticks on notifications and at this monotonic deadline in ms.
// INT64_MAX means idle. Zero means a link change needs immediate attention.
int64_t network_deadline(void);
void network_tick(void);
// For runtime credentials after network_init, including when Wi-Fi is stopped.
void network_fill_random(void *out, size_t length);

// Safe to query from other tasks. Ready requires station IPv4 and synced UTC.
bool network_ready(void);
typedef struct {
    bool has_ip, time_synced;
    bool associated, retrying;
    int rssi;                 // dBm, or zero if unavailable.
    uint32_t sync_generation; // Advances on fresh SNTP replies only.
} network_status_t;
network_status_t network_status(void);
bool network_is_setup(void);
// LAN setup only needs an IPv4 address. A reconnect invalidates an old session even at the same IP.
bool network_station_ipv4(char address[16]);
uint32_t network_link_generation(void);
