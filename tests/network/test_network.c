#undef NDEBUG
#include <assert.h>
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>

#include "inkpanel/clock.h"
#include "inkpanel/network.h"

// Minimal synchronous model. A mode change on a running radio is a test failure.
typedef unsigned EventBits_t;
typedef EventBits_t *EventGroupHandle_t;
typedef bool portMUX_TYPE;
typedef bool *SemaphoreHandle_t;
typedef int esp_event_base_t;
typedef enum { WIFI_MODE_NULL, WIFI_MODE_STA, WIFI_MODE_APSTA } wifi_mode_t;
static enum { WIFI_PS_NONE, WIFI_PS_MIN_MODEM } power_save;
enum {
    BIT0 = 1,
    BIT1 = 2,
    BIT2 = 4,
    BIT3 = 8,
    BIT4 = 16,
    BIT5 = 32,
    BIT6 = 64,
    BIT7 = 128,
    BIT8 = 256,
    BIT9 = 512,
    BIT10 = 1024,
    BIT11 = 2048,
    BIT12 = 4096,
    BIT13 = 8192
};
enum {
    WIFI_EVENT,
    IP_EVENT,
    WIFI_EVENT_STA_START,
    WIFI_EVENT_AP_START,
    WIFI_EVENT_STA_STOP,
    WIFI_EVENT_AP_STOP,
    WIFI_EVENT_STA_CONNECTED,
    WIFI_EVENT_STA_DISCONNECTED,
    WIFI_EVENT_SCAN_DONE,
    IP_EVENT_STA_GOT_IP,
    IP_EVENT_STA_LOST_IP
};
enum { WIFI_IF_STA, WIFI_IF_AP, WIFI_AUTH_OPEN, WIFI_AUTH_WPA2_PSK, WIFI_STORAGE_RAM };
enum { WIFI_FAST_SCAN, WIFI_ALL_CHANNEL_SCAN };
enum { WIFI_CONNECT_AP_BY_SIGNAL, WIFI_CONNECT_AP_BY_SECURITY };
struct timeval;
typedef struct {
    uint32_t addr;
} esp_ip4_addr_t;
typedef struct {
    struct {
        esp_ip4_addr_t ip;
    } ip_info;
} ip_event_got_ip_t;
typedef struct {
    bool nvs_enable;
} wifi_init_config_t;
typedef struct {
    struct {
        char ssid[32], password[64];
        int authmode, ssid_len, channel, max_connection;
    } ap;
    struct {
        char ssid[32], password[64];
        struct {
            int authmode;
        } threshold;
        int scan_method, sort_method;
    } sta;
} wifi_config_t;
typedef struct {
    uint8_t ssid[33];
} wifi_ap_record_t;
typedef struct {
    uint32_t status;
} wifi_event_sta_scan_done_t;
typedef struct {
    uint8_t home_chan_dwell_time;
} wifi_scan_config_t;
typedef struct {
    bool start, wait_for_sync, server_from_dhcp, renew_servers_after_new_IP;
    int index_of_first_server;
    void (*sync_cb)(struct timeval *);
} esp_sntp_config_t;

static EventBits_t test_bits;
static bool running, polling;
static bool locked, entropy;
static int attempts, sync_attempts, dns_resets, cleared_servers;
static bool scan_pending, silent_ap, late_scan, queue_full;
static const char *const *scan_list;
static int64_t now_ms;
static wifi_mode_t radio;
static wifi_config_t settings;
static esp_sntp_config_t sntp;
static void (*handlers[3])(void *, esp_event_base_t, int32_t, void *);

int64_t inkpanel_millis(void)
{
    return now_ms;
}

static EventBits_t clear_bits(EventGroupHandle_t group, EventBits_t mask)
{
    EventBits_t previous = *group;
    *group &= ~mask;
    return previous;
}

#define portMUX_INITIALIZER_UNLOCKED false
#define xSemaphoreCreateMutex() (&locked)
#define xSemaphoreTake(m, wait) (assert(!*(m)), *(m) = true)
#define xSemaphoreGive(m) (assert(*(m)), *(m) = false)
#define bootloader_random_enable() (assert(locked && !running && !entropy), entropy = true)
#define bootloader_random_disable() (assert(locked && !running && entropy), entropy = false)
#define esp_fill_random(out, len) (assert(locked &&running != entropy), memset(out, 0x43, len))
#define portENTER_CRITICAL(lock) (assert(!*(lock)), *(lock) = true)
#define portEXIT_CRITICAL(lock) (assert(*(lock)), *(lock) = false)
#define esp_ip4_addr1(addr4) (((const uint8_t *)&(addr4)->addr)[0])
#define xEventGroupCreate() (&test_bits)
#define xEventGroupSetBits(group, mask) (*(group) |= (mask))
#define xEventGroupGetBits(group) (*(group))
#define xEventGroupClearBits clear_bits
#define xEventGroupWaitBits(group, bit, clear, all, timeout) clear_bits(group, bit)
#define ESP_RETURN_ON_ERROR(call, tag, msg) ((void)(tag), assert((call) == ESP_OK))
#define esp_netif_init() ESP_OK
#define esp_event_loop_create_default() ESP_OK
typedef int esp_netif_t;
static esp_netif_t station_netif;
static const char *router_name;
#define esp_netif_create_default_wifi_sta() (&station_netif)
#define esp_netif_set_hostname(netif, name) (assert((netif) == &station_netif), router_name = (name), ESP_OK)
#define esp_netif_create_default_wifi_ap() ((void)0)
#define esp_log_level_set(tag, level) ((void)0)
#define ESP_EVENT_DEFINE_BASE(id) const esp_event_base_t id = 2
#define esp_event_handler_register(base, id, handler, ctx) (handlers[base] = handler, ESP_OK)
#define WIFI_INIT_CONFIG_DEFAULT() {true}
#define esp_wifi_init(init) (assert(!(init)->nvs_enable), ESP_OK)
#define esp_wifi_set_storage(storage) (assert((storage) == WIFI_STORAGE_RAM), ESP_OK)
#define esp_wifi_set_mode(target) (assert(!running), radio = (target), ESP_OK)
#define esp_wifi_set_ps(value) (assert(running &&radio == WIFI_MODE_STA), power_save = (value), ESP_OK)
#define esp_wifi_set_config(iface, cfg)                                                                                \
    (assert((iface) == (radio == WIFI_MODE_APSTA ? WIFI_IF_AP : WIFI_IF_STA)), settings = *(cfg), ESP_OK)
#define esp_wifi_get_config(iface, cfg) (assert((iface) == WIFI_IF_STA && running), *(cfg) = settings, ESP_OK)
#define esp_wifi_sta_get_rssi(output) (assert(running &&radio == WIFI_MODE_STA), *(output) = -53, ESP_OK)
#define esp_netif_tcpip_exec(fn, arg) (fn)(arg)
#define sntp_setserver(i, addr) (assert(!(addr) && cleared_servers == (i)), ++cleared_servers)
#define dns_clear_cache() (assert(cleared_servers == CONFIG_LWIP_SNTP_MAX_SERVERS), cleared_servers = 0, ++dns_resets)
#define mbedtls_platform_zeroize(p, n) memset(p, 0, n)
#define esp_wifi_connect() (assert(radio == WIFI_MODE_STA && running), ++attempts, ESP_OK)
#define esp_wifi_disconnect() emit(WIFI_EVENT, WIFI_EVENT_STA_DISCONNECTED)
#define CONFIG_LWIP_SNTP_MAX_SERVERS 3
#define CONFIG_LWIP_DHCP_GET_NTP_SRV 1
#define ESP_NETIF_SNTP_DEFAULT_CONFIG_MULTIPLE(count, list) {.start = true}
#define esp_netif_sntp_init(cfg) (sntp = *(cfg), ESP_OK)
#define esp_netif_sntp_start() (assert(radio == WIFI_MODE_STA && running), ++sync_attempts, polling = true, ESP_OK)
#define esp_netif_sntp_deinit() (polling = false)

static esp_err_t esp_wifi_scan_start(const wifi_scan_config_t *config, bool block)
{
    assert(!block && running && !scan_pending && !polling);
    // Beside a hotspot, the driver returns to its channel for at most 150 ms.
    assert(radio == WIFI_MODE_APSTA ? config->home_chan_dwell_time == 120 : !config);
    scan_pending = true;
    return ESP_OK;
}

static esp_err_t esp_wifi_scan_stop(void)
{
    scan_pending = false;
    return ESP_OK;
}

static void esp_wifi_clear_ap_list(void)
{
    scan_list = NULL;
}

static esp_err_t esp_wifi_scan_get_ap_record(wifi_ap_record_t *ap)
{
    assert(!scan_pending);
    if (!scan_list || !*scan_list) {
        return ESP_FAIL;
    }
    snprintf((char *)ap->ssid, sizeof(ap->ssid), "%s", *scan_list++);
    return ESP_OK;
}

static void finish_scan(const char *const *list, uint32_t scan_status)
{
    assert(scan_pending);
    scan_pending = false;
    scan_list = list;
    wifi_event_sta_scan_done_t event = {.status = scan_status};
    handlers[WIFI_EVENT](NULL, WIFI_EVENT, WIFI_EVENT_SCAN_DONE, &event);
}

static void emit(int base, int id)
{
    handlers[base](NULL, base, id, NULL);
}

static esp_err_t esp_event_post(esp_event_base_t base, int32_t id, void *data, size_t size, int wait)
{
    assert(base == 2 && !data && !size && !wait);
    if (queue_full) {
        return ESP_ERR_TIMEOUT;
    }
    if (late_scan) {
        late_scan = false;
        emit(WIFI_EVENT, WIFI_EVENT_SCAN_DONE);
    }
    emit(base, id);
    return ESP_OK;
}

static void got_ipv4(uint8_t a, uint8_t b, uint8_t c, uint8_t d)
{
    const uint8_t bytes[] = {a, b, c, d};
    ip_event_got_ip_t event = {0};
    memcpy(&event.ip_info.ip.addr, bytes, sizeof(bytes));
    handlers[IP_EVENT](NULL, IP_EVENT, IP_EVENT_STA_GOT_IP, &event);
}

static char *esp_ip4addr_ntoa(const esp_ip4_addr_t *ip, char *address, int size)
{
    const uint8_t *b = (const uint8_t *)&ip->addr;
    int len = snprintf(address, size, "%d.%d.%d.%d", b[0], b[1], b[2], b[3]);
    return len >= 0 && len < size ? address : NULL;
}

static esp_err_t esp_wifi_start(void)
{
    assert(locked && !entropy);
    assert(!running && (radio == WIFI_MODE_APSTA || radio == WIFI_MODE_STA));
    running = true;
    emit(WIFI_EVENT, WIFI_EVENT_STA_START);
    if (radio == WIFI_MODE_APSTA && !silent_ap) {
        emit(WIFI_EVENT, WIFI_EVENT_AP_START);
    }
    return ESP_OK;
}

static esp_err_t esp_wifi_stop(void)
{
    assert(locked && !entropy);
    assert(running && !network_is_setup());
    running = false;
    emit(WIFI_EVENT, WIFI_EVENT_STA_STOP);
    if (radio == WIFI_MODE_APSTA) {
        emit(WIFI_EVENT, WIFI_EVENT_AP_STOP);
    }
    return ESP_OK;
}

#include "network.c"

static unsigned wakeups;

static void wake(void)
{
    assert(!link_mux && !locked);
    ++wakeups;
}

static void check_deadlines(void)
{
    // Association and retries must work across the 32-bit millisecond boundary.
    now_ms = UINT32_MAX;
    unsigned before = wakeups;
    assert(network_deadline() == INT64_MAX);
    assert(network_station("Home", "example-only") == ESP_OK);
    assert(network_deadline() == now_ms + 30000 && wakeups == before);
    int connecting_attempts = attempts;
    now_ms = network_deadline() - 1;
    network_tick();
    assert(network_deadline() == now_ms + 1 && wakeups == before);
    ++now_ms;
    network_tick(); // Association timed out. The driver also reports a disconnect.
    assert(wakeups == before + 1 && network_deadline() == 0);
    network_tick();
    assert(network_deadline() == now_ms + 1000 && attempts == connecting_attempts);
    now_ms += 1000;
    network_tick();
    assert(attempts == connecting_attempts + 1 && network_deadline() == now_ms + 30000);
    before = wakeups;
    now_ms += 251;
    emit(WIFI_EVENT, WIFI_EVENT_STA_CONNECTED);
    assert(wakeups == before + 1 && network_status().associated);
    got_ipv4(10, 0, 0, 12);
    assert(wakeups == before + 2 && network_deadline() == 0);
    network_tick();
    int64_t retry_ms = network_deadline();
    assert(retry_ms == now_ms + 60000 && wakeups == before + 2);
    int count = sync_attempts;
    now_ms = retry_ms - 1;
    network_tick();
    assert(sync_attempts == count && network_deadline() == retry_ms);
    ++now_ms;
    network_tick();
    assert(sync_attempts == count + 1 && network_deadline() == retry_ms + 60000);
    sntp.sync_cb(NULL);
    assert(wakeups == before + 3 && network_deadline() == INT64_MAX);
    network_tick();
    sntp.sync_cb(NULL); // A later wall-clock adjustment must also wake the owner.
    assert(wakeups == before + 4 && network_deadline() == INT64_MAX);
    emit(IP_EVENT, IP_EVENT_STA_LOST_IP);
    assert(wakeups == before + 5 && !network_ready());
    got_ipv4(10, 0, 0, 12);
    sntp.sync_cb(NULL); // An old link cannot supply a new sync.
    assert(wakeups == before + 6 && network_deadline() == 0);
    network_tick();
    assert(sync_attempts == count + 2 && network_deadline() == retry_ms + 60000);
    emit(WIFI_EVENT, WIFI_EVENT_STA_DISCONNECTED);
    assert(wakeups == before + 7 && network_deadline() == 0);
    network_tick();
    assert(network_deadline() == retry_ms + 1000 && wakeups == before + 7);
    assert(network_setup("Setup", "example-only") == ESP_OK);
    got_ipv4(10, 0, 0, 13);
    assert(network_deadline() == INT64_MAX && wakeups == before + 7);
    assert(network_stop() == ESP_OK && network_deadline() == INT64_MAX);
}

static void check_random(void)
{
    uint8_t bytes[12] = {0};
    network_fill_random(bytes, sizeof(bytes));
    assert(!locked && !entropy && bytes[0] == 0x43 && bytes[11] == 0x43);
}

static void check_demand(void)
{
    const char *ssid = "01234567890123456789012345678901";
    int initial = attempts;
    assert(network_demand(NETWORK_WEATHER, "", "") == ESP_OK && !running);
    assert(network_demand(NETWORK_TIME, ssid, "first-pass") == ESP_OK && attempts == initial + 1);
    emit(WIFI_EVENT, WIFI_EVENT_STA_CONNECTED);
    got_ipv4(10, 0, 0, 9);
    network_tick();
    sntp.sync_cb(NULL);
    uint32_t link = network_link_generation();
    uint32_t synced = network_status().sync_generation;
    int clears = dns_resets;
    assert(network_demand(NETWORK_WEATHER | NETWORK_TIME, ssid, "first-pass") == ESP_OK);
    assert(power_save == WIFI_PS_MIN_MODEM);
    assert(network_demand(NETWORK_MANAGEMENT, ssid, "first-pass") == ESP_OK);
    assert(power_save == WIFI_PS_NONE);
    assert(network_demand(NETWORK_MANAGEMENT | NETWORK_WEATHER, ssid, "first-pass") == ESP_OK);
    assert(power_save == WIFI_PS_NONE);
    assert(network_demand(NETWORK_WEATHER, ssid, "first-pass") == ESP_OK);
    assert(power_save == WIFI_PS_MIN_MODEM);
    assert(network_link_generation() == link && network_ready() && attempts == initial + 1 && dns_resets == clears);
    assert(network_demand(NETWORK_MANAGEMENT, ssid, "new-pass") == ESP_OK && attempts == initial + 2);
    assert(power_save == WIFI_PS_NONE);
    assert(network_station(ssid, "new-pass") == ESP_OK && attempts == initial + 3);
    assert(power_save == WIFI_PS_MIN_MODEM);
    assert(!network_ready() && network_status().time_synced && dns_resets == clears + 2);
    got_ipv4(10, 0, 0, 9);
    assert(!network_ready());
    emit(WIFI_EVENT, WIFI_EVENT_STA_CONNECTED);
    got_ipv4(10, 0, 0, 9);
    sntp.sync_cb(NULL); // A reply before this association starts SNTP cannot pass a trial.
    assert(network_status().sync_generation == synced);
    network_tick();
    assert(polling && network_status().sync_generation == synced);
    sntp.sync_cb(NULL);
    assert(network_status().sync_generation == synced + 1);
    assert(network_demand(0, ssid, "new-pass") == ESP_OK && !running && !polling);
    assert(!settings.sta.password[0] && !settings.sta.ssid[0]);
    assert(network_stop() == ESP_OK && !running);
    sntp.sync_cb(NULL);
    assert(network_status().sync_generation == synced + 1);
}

static void check_scan(void)
{
    char names[8][33];
    size_t count;
    const char *list[] = {"",         "home",
                          "home",     "bad\n",
                          "\xc0\x80", "\xed\xa0\x80",
                          "\xf0",     "\xc2\x80",
                          "\xff",     "\xe5\xae\xb6",
                          "c",        "d",
                          "e",        "f",
                          "g",        "h",
                          "i",        NULL};
    assert(network_scan_poll(names, &count) == ESP_ERR_INVALID_STATE);
    assert(network_station("Saved", "password") == ESP_OK);
    int before = attempts;
    assert(network_scan_start() == ESP_OK && scan_pending);
    emit(WIFI_EVENT, WIFI_EVENT_STA_CONNECTED);
    got_ipv4(10, 0, 0, 9);
    now_ms += 60000;
    network_tick();
    assert(!network_status().associated && !network_status().retrying && attempts == before);
    assert(network_scan_poll(names, &count) == ESP_ERR_NOT_FINISHED);
    unsigned before_scan = wakeups;
    assert(network_deadline() == INT64_MAX);
    finish_scan(list, 0);
    assert(wakeups == before_scan + 1);
    assert(network_scan_poll(names, &count) == ESP_OK && count == 8 && !scan_list);
    assert(!strcmp(names[0], "home") && !strcmp(names[1], "\xe5\xae\xb6") && !strcmp(names[7], "h"));
    network_tick();
    assert(attempts == before);
    assert(network_scan_start() == ESP_OK);
    finish_scan(NULL, 0);
    assert(network_scan_poll(names, &count) == ESP_OK && !count);
    assert(network_scan_start() == ESP_OK);
    finish_scan(list, 1);
    assert(wakeups == before_scan + 3);
    assert(network_scan_poll(names, &count) == ESP_FAIL && !count && !scan_list);
    assert(network_scan_start() == ESP_OK && scan_pending);
    assert(network_demand(NETWORK_TIME, "Saved", "password") == ESP_OK && !scan_pending && attempts == before + 1);

    // A scan leaves the hotspot open and can run again.
    assert(network_scan_start() == ESP_OK && scan_pending);
    assert(network_setup("Setup", "example-only") == ESP_OK && !scan_pending && network_is_setup());
    for (int i = 0; i < 2; ++i) {
        assert(network_scan_start() == ESP_OK && scan_pending && network_is_setup());
        assert(network_scan_start() == ESP_ERR_INVALID_STATE && scan_pending);
        assert(network_scan_poll(names, &count) == ESP_ERR_NOT_FINISHED);
        finish_scan(list, 0);
        assert(network_scan_poll(names, &count) == ESP_OK && count == 8 && network_is_setup());
    }
    // Lost completion: the list exists but its event never reached the application.
    assert(network_scan_start() == ESP_OK);
    scan_pending = false;
    scan_list = list;
    network_scan_cancel();
    assert(!scan_list && network_is_setup());
    assert(network_scan_start() == ESP_OK && scan_pending);
    // Stopping a running scan can also put a late failure in the event queue.
    network_scan_cancel();
    assert(!scan_pending && network_is_setup());
    late_scan = queue_full = true;
    assert(network_scan_start() == ESP_ERR_TIMEOUT && !scan_pending);
    queue_full = false;
    assert(network_scan_start() == ESP_OK && !late_scan && scan_pending);
    assert(network_scan_poll(names, &count) == ESP_ERR_NOT_FINISHED);
    finish_scan(list, 0);
    assert(network_scan_poll(names, &count) == ESP_OK && count == 8 && network_is_setup());
    before = attempts;
    network_tick();
    assert(attempts == before && network_deadline() == INT64_MAX);
    assert(network_scan_start() == ESP_OK);
    assert(network_demand(NETWORK_TIME, "Saved", "password") == ESP_OK && !scan_pending && attempts == before + 1);
    assert(network_scan_poll(names, &count) == ESP_ERR_INVALID_STATE);

    // The station interface alone is not a hotspot.
    silent_ap = true;
    assert(network_setup("Setup", "example-only") == ESP_ERR_TIMEOUT && !network_is_setup() && !running);
    silent_ap = false;
}

int main(void)
{
    char address[16];
    assert(!network_status().has_ip && !network_status().time_synced);
    assert(!network_station_ipv4(address));
    network_on_change(wake);
    assert(network_init() == ESP_OK);
    network_name("kitchen");
    assert(!strcmp(router_name, "kitchen") && !running);
    check_random();
    assert(network_station("Open", "") == ESP_OK && attempts == 1);
    check_random();
    assert(settings.sta.threshold.authmode == WIFI_AUTH_OPEN && !settings.sta.password[0]);
    assert(!sntp.start && sntp.server_from_dhcp && sntp.renew_servers_after_new_IP && sntp.index_of_first_server == 1);
    assert(!network_ready() && !network_is_setup() && !polling);
    assert(!network_station_ipv4(address));
    assert(!network_status().associated && !network_status().retrying);
    emit(WIFI_EVENT, WIFI_EVENT_STA_CONNECTED);
    assert(network_status().associated && !network_status().has_ip && network_status().rssi == -53);
    got_ipv4(0, 0, 0, 0);
    assert(!network_station_ipv4(address));
    got_ipv4(127, 0, 0, 1);
    assert(!network_station_ipv4(address));
    got_ipv4(255, 255, 255, 255);
    assert(!network_station_ipv4(address));
    got_ipv4(192, 168, 112, 101);
    assert(network_station_ipv4(address) && !strcmp(address, "192.168.112.101"));
    assert(!network_station_ipv4(NULL));
    uint32_t generation = network_link_generation();
    got_ipv4(192, 168, 112, 101);
    assert(network_link_generation() == generation);
    got_ipv4(10, 0, 0, 7);
    assert(network_station_ipv4(address) && !strcmp(address, "10.0.0.7"));
    assert(network_link_generation() != generation);
    network_tick();
    assert(polling && !network_ready());
    assert(network_status().has_ip && !network_status().time_synced);
    now_ms += 59999;
    network_tick();
    assert(sync_attempts == 1);
    ++now_ms;
    network_tick();
    assert(sync_attempts == 2 && attempts == 1 && !network_ready());
    sntp.sync_cb(NULL);
    now_ms += 60000;
    network_tick();
    assert(sync_attempts == 2);
    assert(network_ready());
    assert(network_status().has_ip && network_status().time_synced);
    assert(network_status().sync_generation == 1);

    // No tick between events: a session must notice loss even when the lease is identical.
    generation = network_link_generation();
    emit(IP_EVENT, IP_EVENT_STA_LOST_IP);
    assert(!network_status().has_ip && network_status().time_synced);
    assert(!network_station_ipv4(address) && !network_ready() && network_link_generation() != generation);
    got_ipv4(10, 0, 0, 7);
    generation = network_link_generation();
    emit(WIFI_EVENT, WIFI_EVENT_STA_DISCONNECTED);
    assert(!network_station_ipv4(address) && network_link_generation() != generation);
    assert(network_status().retrying && !network_status().associated);
    got_ipv4(10, 0, 0, 7);
    assert(!network_station_ipv4(address));
    emit(WIFI_EVENT, WIFI_EVENT_STA_CONNECTED);
    got_ipv4(10, 0, 0, 7);
    assert(!network_status().retrying);
    assert(network_station_ipv4(address) && !strcmp(address, "10.0.0.7"));
    assert(network_link_generation() != generation);

    const int delays[] = {1, 2, 4, 8, 16, 32, 60, 60};
    for (size_t i = 0; i < sizeof(delays) / sizeof(delays[0]); ++i) {
        int before = attempts;
        emit(WIFI_EVENT, WIFI_EVENT_STA_DISCONNECTED);
        network_tick();
        assert(network_deadline() == now_ms + delays[i] * 1000);
        now_ms += delays[i] * 1000 - 1;
        network_tick();
        assert(!network_ready() && !network_is_setup() && attempts == before);
        ++now_ms;
        network_tick();
        assert(attempts == before + 1);
    }

    int before_setup = attempts;
    assert(network_setup("Setup", "") == ESP_ERR_INVALID_ARG);
    assert(network_setup("Setup", "example-only") == ESP_OK);
    check_random();
    got_ipv4(10, 0, 0, 7);
    assert(!network_station_ipv4(address));
    assert(network_is_setup() && !network_ready() && !polling);
    assert(!network_status().has_ip && network_status().time_synced);
    assert(radio == WIFI_MODE_APSTA && settings.ap.authmode == WIFI_AUTH_WPA2_PSK);
    now_ms += 90000;
    network_tick();
    assert(attempts == before_setup);

    assert(network_station("Home", "example-only") == ESP_OK);
    assert(!network_is_setup() && !network_ready() && attempts == before_setup + 1);
    assert(settings.sta.threshold.authmode == WIFI_AUTH_WPA2_PSK);
    assert(settings.sta.scan_method == WIFI_ALL_CHANNEL_SCAN && settings.sta.sort_method == WIFI_CONNECT_AP_BY_SIGNAL);
    emit(WIFI_EVENT, WIFI_EVENT_STA_CONNECTED);
    got_ipv4(10, 0, 0, 8);
    generation = network_link_generation();
    assert(network_stop() == ESP_OK && !running);
    check_random();
    assert(!network_station_ipv4(address) && generation != network_link_generation());
    got_ipv4(10, 0, 0, 8);
    assert(!network_station_ipv4(address));
    check_demand();
    check_scan();
    check_deadlines();
    assert(!link_mux);
}
