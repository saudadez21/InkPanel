#include "inkpanel/network.h"

#include <string.h>

#include "bootloader_random.h"
#include "esp_check.h"
#include "esp_event.h"
#include "esp_netif.h"
#include "esp_netif_sntp.h"
#include "esp_random.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/semphr.h"
#include "inkpanel/clock.h"
#include "lwip/apps/sntp.h"
#include "lwip/dns.h"
#include "mbedtls/platform_util.h"

static const char *TAG = "network";
static ESP_EVENT_DEFINE_BASE(SCAN_BARRIER);

// The main loop owns the radio. The event loop publishes the current link to the main and HTTP tasks.
enum {
    STA_STARTED = BIT0,
    STA_STOPPED = BIT1,
    SETUP = BIT2,
    ONLINE = BIT3,
    RETRY = BIT4,
    SYNCED = BIT5,
    STATION = BIT6,
    ASSOCIATED = BIT7,
    RETRYING = BIT8,
    SCAN_DONE = BIT9,
    SCAN_FAILED = BIT10,
    AP_STARTED = BIT11,
    AP_STOPPED = BIT12,
    SCAN_DRAINED = BIT13,
};
static EventGroupHandle_t events;
static esp_netif_t *station;
static SemaphoreHandle_t radio_lock;
static portMUX_TYPE link_mux = portMUX_INITIALIZER_UNLOCKED;
static esp_ip4_addr_t station_ip;
static uint32_t link_generation, clock_link, synced_link, sync_generation;
static wifi_mode_t mode;
static int64_t deadline, sync_retry;
static unsigned backoff;
static bool connecting, syncing, scanning, scan_abandoned;
static void (*notify_change)(void);

void network_on_change(void (*notify)(void))
{
    notify_change = notify;
}

static void station_address(uint32_t address)
{
    portENTER_CRITICAL(&link_mux);
    if (!address || station_ip.addr != address) {
        station_ip.addr = address;
        ++link_generation;
    }
    portEXIT_CRITICAL(&link_mux);
    if (address) {
        xEventGroupClearBits(events, RETRYING);
        xEventGroupSetBits(events, ONLINE);
    } else {
        xEventGroupClearBits(events, ONLINE);
    }
}

static void on_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    (void)arg;
    if (base == SCAN_BARRIER) {
        xEventGroupSetBits(events, SCAN_DRAINED);
        return;
    }
    if (base == WIFI_EVENT) {
        if (id == WIFI_EVENT_STA_START || id == WIFI_EVENT_AP_START) {
            xEventGroupSetBits(events, id == WIFI_EVENT_AP_START ? AP_STARTED : STA_STARTED);
            return;
        } else if (id == WIFI_EVENT_STA_STOP || id == WIFI_EVENT_AP_STOP) {
            xEventGroupClearBits(events, SETUP | STATION | ASSOCIATED | RETRYING);
            if (id == WIFI_EVENT_STA_STOP) {
                station_address(0);
            }
            xEventGroupSetBits(events, id == WIFI_EVENT_AP_STOP ? AP_STOPPED : STA_STOPPED);
            return;
        } else if (id == WIFI_EVENT_STA_CONNECTED && (xEventGroupGetBits(events) & STATION)) {
            xEventGroupClearBits(events, RETRY | RETRYING);
            xEventGroupSetBits(events, ASSOCIATED);
        } else if (id == WIFI_EVENT_STA_DISCONNECTED && (xEventGroupGetBits(events) & STATION)) {
            xEventGroupClearBits(events, ASSOCIATED);
            station_address(0);
            xEventGroupSetBits(events, RETRY | RETRYING);
        } else if (id == WIFI_EVENT_SCAN_DONE) {
            const wifi_event_sta_scan_done_t *scan = data;
            xEventGroupSetBits(events, scan && !scan->status ? SCAN_DONE : SCAN_FAILED);
        } else {
            return;
        }
    } else if (id == IP_EVENT_STA_GOT_IP && data && (xEventGroupGetBits(events) & ASSOCIATED)) {
        const ip_event_got_ip_t *event = data;
        const esp_ip4_addr_t *ip = &event->ip_info.ip;
        uint8_t first = esp_ip4_addr1(ip);
        station_address(first && first != 127 && first < 224 ? ip->addr : 0);
    } else if (id == IP_EVENT_STA_LOST_IP && (xEventGroupGetBits(events) & STATION)) {
        station_address(0);
    } else {
        return;
    }
    if (notify_change) {
        notify_change();
    }
}

static void on_sync(struct timeval *tv)
{
    (void)tv;
    portENTER_CRITICAL(&link_mux);
    bool current = station_ip.addr && clock_link == link_generation;
    if (current) {
        synced_link = clock_link;
        ++sync_generation;
    }
    portEXIT_CRITICAL(&link_mux);
    if (current) {
        xEventGroupSetBits(events, SYNCED);
        if (notify_change) {
            notify_change();
        }
    }
}

esp_err_t network_init(void)
{
    events = xEventGroupCreate();
    radio_lock = xSemaphoreCreateMutex();
    if (!events || !radio_lock) {
        return ESP_ERR_NO_MEM;
    }
    ESP_RETURN_ON_ERROR(esp_netif_init(), TAG, "TCP/IP init");
    ESP_RETURN_ON_ERROR(esp_event_loop_create_default(), TAG, "Event loop");
    station = esp_netif_create_default_wifi_sta();
    esp_netif_create_default_wifi_ap(); // IDF default DHCP server at 192.168.4.1.

    // Keep credentials in the application store only. The driver's normal
    // connection log includes the SSID, so suppress its informational output.
    esp_log_level_set("wifi", ESP_LOG_WARN);
    wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT();
    init.nvs_enable = false;
    ESP_RETURN_ON_ERROR(esp_wifi_init(&init), TAG, "Wi-Fi init");
    ESP_RETURN_ON_ERROR(esp_wifi_set_storage(WIFI_STORAGE_RAM), TAG, "Wi-Fi storage");
    ESP_RETURN_ON_ERROR(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_event, NULL), TAG, "Wi-Fi events");
    ESP_RETURN_ON_ERROR(esp_event_handler_register(SCAN_BARRIER, 0, on_event, NULL), TAG, "Scan events");
    return esp_event_handler_register(IP_EVENT, ESP_EVENT_ANY_ID, on_event, NULL);
}

// A USB reset can request a fresh hotspot password while displaying an
// offline image. The ADC entropy source must never overlap a radio start.
void network_fill_random(void *out, size_t length)
{
    xSemaphoreTake(radio_lock, portMAX_DELAY);
    if (mode == WIFI_MODE_NULL) {
        bootloader_random_enable();
    }
    esp_fill_random(out, length);
    if (mode == WIFI_MODE_NULL) {
        bootloader_random_disable();
    }
    xSemaphoreGive(radio_lock);
}

bool network_is_setup(void)
{
    return events && (xEventGroupGetBits(events) & SETUP);
}

network_status_t network_status(void)
{
    EventBits_t bits = events ? xEventGroupGetBits(events) : 0;
    portENTER_CRITICAL(&link_mux);
    uint32_t generation = sync_generation;
    portEXIT_CRITICAL(&link_mux);
    int rssi = 0;
    if ((bits & ASSOCIATED) && esp_wifi_sta_get_rssi(&rssi) != ESP_OK) {
        rssi = 0;
    }
    return (network_status_t){
        .has_ip = (bits & (ASSOCIATED | ONLINE)) == (ASSOCIATED | ONLINE),
        .time_synced = (bits & SYNCED) != 0,
        .associated = (bits & ASSOCIATED) != 0,
        .retrying = (bits & RETRYING) != 0,
        .rssi = rssi,
        .sync_generation = generation,
    };
}

bool network_ready(void)
{
    network_status_t status = network_status();
    return status.has_ip && status.time_synced;
}

bool network_station_ipv4(char address[16])
{
    if (!address || !events || (xEventGroupGetBits(events) & (ASSOCIATED | ONLINE)) != (ASSOCIATED | ONLINE)) {
        return false;
    }
    portENTER_CRITICAL(&link_mux);
    esp_ip4_addr_t ip = station_ip;
    portEXIT_CRITICAL(&link_mux);
    return ip.addr && esp_ip4addr_ntoa(&ip, address, 16);
}

uint32_t network_link_generation(void)
{
    portENTER_CRITICAL(&link_mux);
    uint32_t generation = link_generation;
    portEXIT_CRITICAL(&link_mux);
    return generation;
}

static esp_err_t wait_for(EventBits_t bits)
{
    EventBits_t seen = xEventGroupWaitBits(events, bits, pdTRUE, pdTRUE, pdMS_TO_TICKS(2000));
    return (seen & bits) == bits ? ESP_OK : ESP_ERR_TIMEOUT;
}

static esp_err_t clear_servers(void *arg)
{
    (void)arg;
    // Flushing DNS may resume a pending SNTP lookup. Remove its fallback targets
    // before releasing their storage, and leave the next station a clean cache.
    for (int i = 0; i < CONFIG_LWIP_SNTP_MAX_SERVERS; ++i) {
        sntp_setserver(i, NULL);
    }
    dns_clear_cache();
    return ESP_OK;
}

static void release_station(void)
{
    esp_netif_tcpip_exec(clear_servers, NULL);
    esp_netif_sntp_deinit();
    // The driver keeps its last configuration in RAM even after esp_wifi_stop().
    wifi_config_t blank = {0};
    (void)esp_wifi_set_config(WIFI_IF_STA, &blank);
}

static esp_err_t stop_scan(void)
{
    esp_err_t err = ESP_OK;
    if (!(xEventGroupGetBits(events) & (SCAN_DONE | SCAN_FAILED))) {
        err = esp_wifi_scan_stop();
    }
    esp_wifi_clear_ap_list();
    return err;
}

esp_err_t network_stop(void)
{
    if (mode == WIFI_MODE_NULL) {
        return ESP_OK;
    }
    xEventGroupClearBits(events, SETUP | ONLINE | STATION | ASSOCIATED | RETRYING);
    xSemaphoreTake(radio_lock, portMAX_DELAY);
    if (scanning) {
        stop_scan();
    }
    esp_err_t err = esp_wifi_stop();
    if (err != ESP_OK) {
        xSemaphoreGive(radio_lock);
        return err;
    }
    // A late stop event must not reach the next mode.
    err = wait_for(mode == WIFI_MODE_APSTA ? STA_STOPPED | AP_STOPPED : STA_STOPPED);
    if (mode == WIFI_MODE_STA && !scanning) {
        release_station();
    }
    scanning = scan_abandoned = false;
    mode = WIFI_MODE_NULL;
    xSemaphoreGive(radio_lock);
    return err;
}

static esp_err_t prepare_clock(void)
{
#if CONFIG_LWIP_SNTP_MAX_SERVERS >= 2
    esp_sntp_config_t clock =
        ESP_NETIF_SNTP_DEFAULT_CONFIG_MULTIPLE(2, ESP_SNTP_SERVER_LIST(NETWORK_TIME_SERVER, "time.google.com"));
#else
    esp_sntp_config_t clock = ESP_NETIF_SNTP_DEFAULT_CONFIG(NETWORK_TIME_SERVER);
#endif
#if CONFIG_LWIP_DHCP_GET_NTP_SRV && CONFIG_LWIP_SNTP_MAX_SERVERS >= 3
    // The DHCP offer can supply a local time source. Keep both public fallbacks.
    clock.server_from_dhcp = true;
    clock.renew_servers_after_new_IP = true;
    clock.index_of_first_server = 1;
#endif
    clock.start = false;
    clock.wait_for_sync = false;
    clock.sync_cb = on_sync;
    return esp_netif_sntp_init(&clock);
}

static esp_err_t start(wifi_mode_t target, const char *ssid, const char *password, bool scan)
{
    size_t len = ssid ? strlen(ssid) : 0;
    size_t pass_len = password ? strlen(password) : 0;
    bool ap = target == WIFI_MODE_APSTA;
    if (!scan && (!len || len > 32 || !password || pass_len > 63 || ((ap || pass_len) && pass_len < 8))) {
        return ESP_ERR_INVALID_ARG;
    }
    ESP_RETURN_ON_ERROR(network_stop(), TAG, "Cannot switch radio mode");
    xEventGroupClearBits(events, STA_STARTED | STA_STOPPED | AP_STARTED | AP_STOPPED | ONLINE | RETRY | SETUP |
                                     STATION | ASSOCIATED | RETRYING | SCAN_DONE | SCAN_FAILED);
    ESP_RETURN_ON_ERROR(esp_wifi_set_mode(target), TAG, "Radio mode");
    wifi_config_t config = {0};
    if (ap) {
        memcpy(config.ap.ssid, ssid, len);
        config.ap.ssid_len = (uint8_t)len;
        memcpy(config.ap.password, password, pass_len);
        config.ap.authmode = WIFI_AUTH_WPA2_PSK;
        config.ap.channel = 1;
        config.ap.max_connection = 2;
    } else if (!scan) {
        memcpy(config.sta.ssid, ssid, len);
        memcpy(config.sta.password, password, pass_len);
        config.sta.threshold.authmode = pass_len ? WIFI_AUTH_WPA2_PSK : WIFI_AUTH_OPEN;
        // A home can have several access points of one name. Use the strongest, not the first one found.
        config.sta.scan_method = WIFI_ALL_CHANNEL_SCAN;
        config.sta.sort_method = WIFI_CONNECT_AP_BY_SIGNAL;
    }
    if (!scan) {
        esp_err_t configured = esp_wifi_set_config(ap ? WIFI_IF_AP : WIFI_IF_STA, &config);
        mbedtls_platform_zeroize(&config, sizeof(config));
        ESP_RETURN_ON_ERROR(configured, TAG, "Radio settings");
    }
    if (!ap && !scan) {
        esp_err_t prepared = prepare_clock();
        if (prepared != ESP_OK) {
            release_station();
            return prepared;
        }
    }
    xSemaphoreTake(radio_lock, portMAX_DELAY);
    esp_err_t err = esp_wifi_start();
    if (err == ESP_OK) {
        mode = target;
        scanning = scan;
    }
    xSemaphoreGive(radio_lock);
    if (err != ESP_OK) {
        if (!ap && !scan) {
            release_station();
        }
        return err;
    }
    if (wait_for(ap ? STA_STARTED | AP_STARTED : STA_STARTED) != ESP_OK) {
        network_stop();
        return ESP_ERR_TIMEOUT;
    }
    if (ap) {
        xEventGroupSetBits(events, SETUP);
    } else if (!scan) {
        xEventGroupSetBits(events, STATION);
        connecting = syncing = false;
        deadline = sync_retry = 0;
        backoff = 1;
        network_tick();
    }
    return ESP_OK;
}

// Stay awake for incoming HTTP requests only while local management is enabled.
// A change of consumers can reuse an existing association.
static esp_err_t station_power(unsigned needs)
{
    return esp_wifi_set_ps((needs & NETWORK_MANAGEMENT) ? WIFI_PS_NONE : WIFI_PS_MIN_MODEM);
}

static esp_err_t start_station(const char *ssid, const char *password, unsigned needs)
{
    ESP_RETURN_ON_ERROR(start(WIFI_MODE_STA, ssid, password, false), TAG, "Start station");
    return station_power(needs);
}

esp_err_t network_station(const char *ssid, const char *password)
{
    return start_station(ssid, password, 0);
}

// The station interface stays idle beside the hotspot. Only a scan uses it.
esp_err_t network_setup(const char *ssid, const char *password)
{
    return start(WIFI_MODE_APSTA, ssid, password, false);
}

void network_name(const char *name)
{
    (void)esp_netif_set_hostname(station, name); // Without memory the framework's default name stays.
}

esp_err_t network_demand(unsigned needs, const char *ssid, const char *password)
{
    if (!needs || !ssid || !*ssid) {
        return network_stop();
    }
    if (mode == WIFI_MODE_STA && !scanning && password) {
        wifi_config_t active = {0};
        bool same = esp_wifi_get_config(WIFI_IF_STA, &active) == ESP_OK && strlen(ssid) <= sizeof(active.sta.ssid) &&
                    !strncmp((const char *)active.sta.ssid, ssid, sizeof(active.sta.ssid)) &&
                    !strcmp((const char *)active.sta.password, password);
        mbedtls_platform_zeroize(&active, sizeof(active));
        if (same) {
            return station_power(needs);
        }
    }
    return start_station(ssid, password, needs);
}

void network_scan_cancel(void)
{
    if (mode == WIFI_MODE_APSTA && scanning) {
        scan_abandoned = true;
        scanning = stop_scan() != ESP_OK;
    }
}

esp_err_t network_scan_start(void)
{
    if (mode == WIFI_MODE_APSTA) {
        const EventBits_t finished = SCAN_DONE | SCAN_FAILED;
        if (scan_abandoned) {
            // Stopping a scan can itself post SCAN_DONE. Drain the default queue up to
            // our own marker, even if the old completion was lost. Keep failures retryable.
            if (scanning && stop_scan() != ESP_OK) {
                return ESP_ERR_INVALID_STATE;
            }
            scanning = false;
            xEventGroupClearBits(events, SCAN_DRAINED);
            esp_err_t err = esp_event_post(SCAN_BARRIER, 0, NULL, 0, 0);
            if (err != ESP_OK) {
                return err;
            }
            if (wait_for(SCAN_DRAINED) != ESP_OK) {
                return ESP_ERR_TIMEOUT;
            }
            scan_abandoned = false;
        }
        if (scanning && !(xEventGroupGetBits(events) & finished)) {
            return ESP_ERR_INVALID_STATE;
        }
        xEventGroupClearBits(events, finished);
        // Go back to the hotspot between channels, so that phones stay connected.
        const wifi_scan_config_t scan = {.home_chan_dwell_time = 120};
        esp_err_t err = esp_wifi_scan_start(&scan, false);
        scanning = err == ESP_OK;
        return err;
    }
    ESP_RETURN_ON_ERROR(start(WIFI_MODE_STA, NULL, NULL, true), TAG, "Scan mode");
    esp_err_t err = esp_wifi_scan_start(NULL, false);
    if (err != ESP_OK) {
        network_stop();
    }
    return err;
}

// SSIDs may be arbitrary bytes. Only suggest names that round-trip as printable UTF-8.
static bool printable_ssid(const uint8_t *s)
{
    if (!*s) {
        return false;
    }
    while (*s) {
        uint8_t c = *s++;
        if (c < 32 || c == 127) {
            return false;
        }
        if (c < 128) {
            continue;
        }
        if (c < 0xc2 || c > 0xf4 || (c == 0xc2 && *s < 0xa0) || (c == 0xe0 && *s < 0xa0) || (c == 0xed && *s >= 0xa0) ||
            (c == 0xf0 && *s < 0x90) || (c == 0xf4 && *s >= 0x90)) {
            return false;
        }
        int more = c < 0xe0 ? 1 : c < 0xf0 ? 2 : 3;
        while (more--) {
            if ((*s++ & 0xc0) != 0x80) {
                return false;
            }
        }
    }
    return true;
}

esp_err_t network_scan_poll(char ssids[8][33], size_t *count)
{
    if (!ssids || !count) {
        return ESP_ERR_INVALID_ARG;
    }
    *count = 0;
    if (!scanning) {
        return ESP_ERR_INVALID_STATE;
    }
    EventBits_t bits = xEventGroupGetBits(events);
    if (bits & SCAN_FAILED) {
        esp_wifi_clear_ap_list();
        return ESP_FAIL;
    }
    if (!(bits & SCAN_DONE)) {
        return ESP_ERR_NOT_FINISHED;
    }
    // Consume the driver's strongest-first list one record at a time to bound stack use.
    wifi_ap_record_t ap;
    esp_err_t err = ESP_OK;
    while (*count < 8 && (err = esp_wifi_scan_get_ap_record(&ap)) == ESP_OK) {
        ap.ssid[32] = 0;
        if (!printable_ssid(ap.ssid)) {
            continue;
        }
        size_t i = 0;
        while (i < *count && strcmp(ssids[i], (const char *)ap.ssid)) {
            ++i;
        }
        if (i == *count) {
            memcpy(ssids[(*count)++], ap.ssid, 33);
        }
    }
    esp_wifi_clear_ap_list();
    return err == ESP_FAIL ? ESP_OK : err; // ESP_FAIL signals the end of the driver's list.
}

// Called by the radio owner with link_mux held. SNTP keeps syncing by itself
// after the first reply on a link, including when the device is otherwise idle.
static int64_t sync_deadline(void)
{
    if (clock_link != link_generation) {
        return 0;
    }
    return syncing && synced_link == link_generation ? INT64_MAX : sync_retry;
}

int64_t network_deadline(void)
{
    if (mode != WIFI_MODE_STA || scanning) {
        return INT64_MAX;
    }
    EventBits_t status = xEventGroupGetBits(events);
    int64_t next = deadline;
    if (status & ONLINE) {
        portENTER_CRITICAL(&link_mux);
        next = sync_deadline();
        portEXIT_CRITICAL(&link_mux);
    } else if (status & RETRY) {
        return 0;
    }
    return next;
}

void network_tick(void)
{
    if (mode != WIFI_MODE_STA || scanning) {
        return;
    }
    int64_t now = inkpanel_millis();
    EventBits_t status = xEventGroupClearBits(events, RETRY);
    if (status & ONLINE) {
        connecting = false;
        backoff = 1;
        // A valid clock survives offline use. Each new link still needs its own fresh reply.
        portENTER_CRITICAL(&link_mux);
        int64_t retry_at = sync_deadline();
        clock_link = link_generation;
        portEXIT_CRITICAL(&link_mux);
        if (now >= retry_at) {
            syncing = esp_netif_sntp_start() == ESP_OK;
            sync_retry = now + 60000;
        }
        return;
    }
    sync_retry = 0;
    if (status & RETRY) {
        // The timeout path below also produces a disconnect event. Keep the
        // existing backoff until the next attempt actually starts.
        if (!connecting && !syncing && backoff > 1) {
            return;
        }
        connecting = syncing = false;
    } else if (now < deadline) {
        return;
    } else if (connecting || syncing) {
        // Recover from a stuck association or a DHCP timeout.
        esp_wifi_disconnect();
        connecting = syncing = false;
    } else if (esp_wifi_connect() == ESP_OK) {
        connecting = true;
        deadline = now + 30000;
        return;
    }
    xEventGroupSetBits(events, RETRYING);
    deadline = now + backoff * 1000;
    backoff = backoff < 32 ? backoff * 2 : 60;
}
