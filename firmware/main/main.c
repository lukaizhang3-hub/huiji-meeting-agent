// Meeting firmware for M5Stack StickS3. The browser owns the meeting lifecycle.
#include <ctype.h>
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include "meeting.h"
#include "vibe_board.h"
#include "vibe_stick_secrets.h"
#include "cJSON.h"
#include "esp_check.h"
#include "esp_event.h"
#include "esp_http_client.h"
#include "esp_netif.h"
#include "esp_wifi.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "nvs.h"
#include "nvs_flash.h"

#define ID_LEN 65
#define MEETING_PORT 8766
static atomic_bool wifi_connected;
static char current_id[ID_LEN], finished_id[ID_LEN], previous_id[ID_LEN];
static int sequence;
static int64_t start_ms;
static int64_t last_contact;
static bool ending;
static const char *failure;
static pcm_chunk_t pending;
static nvs_handle_t tracker;

static void wifi_event(void *arg, esp_event_base_t base, int32_t event, void *data)
{
    if (base == IP_EVENT && event == IP_EVENT_STA_GOT_IP) {
        atomic_store(&wifi_connected, true);
    } else if (base == WIFI_EVENT && (event == WIFI_EVENT_STA_START || event == WIFI_EVENT_STA_DISCONNECTED)) {
        atomic_store(&wifi_connected, false);
        esp_wifi_connect();
    }
}

static void connect_wifi(void)
{
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    esp_netif_create_default_wifi_sta();
    wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&init));
    ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, wifi_event, NULL));
    ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, wifi_event, NULL));
    wifi_config_t config = {0};
    strlcpy((char *)config.sta.ssid, VIBE_STICK_WIFI_SSID, sizeof(config.sta.ssid));
    strlcpy((char *)config.sta.password, VIBE_STICK_WIFI_PASSWORD, sizeof(config.sta.password));
    config.sta.threshold.authmode = WIFI_AUTH_WPA2_PSK;
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_ERROR_CHECK(esp_wifi_set_storage(WIFI_STORAGE_RAM));
    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &config));
    ESP_ERROR_CHECK(esp_wifi_start());
}

typedef struct {
    char text[768];
    size_t used;
} response_t;

static esp_err_t receive_event(esp_http_client_event_t *event)
{
    if (event->event_id != HTTP_EVENT_ON_DATA || !event->user_data) return ESP_OK;
    response_t *out = event->user_data;
    size_t available = sizeof(out->text) - 1 - out->used;
    size_t amount = (size_t)event->data_len;
    if (amount > available) amount = available;
    memcpy(out->text + out->used, event->data, amount);
    out->used += amount;
    out->text[out->used] = 0;
    return ESP_OK;
}

static int request(const char *path, const char *body, size_t len,
                   const char *content_type, response_t *out)
{
    char url[320];
    snprintf(url, sizeof(url), "http://%s:%d%s", VIBE_STICK_BRIDGE_HOST, MEETING_PORT, path);
    esp_http_client_config_t cfg = {
        .url = url, .timeout_ms = body ? 6000 : 2300, .user_data = out,
        .event_handler = receive_event, .disable_auto_redirect = true,
        .method = body ? HTTP_METHOD_POST : HTTP_METHOD_GET,
    };
    esp_http_client_handle_t client = esp_http_client_init(&cfg);
    if (!client) return 0;
    esp_http_client_set_header(client, "X-VibeStick-Token", VIBE_STICK_BRIDGE_TOKEN);
    if (body) {
        esp_http_client_set_header(client, "Content-Type", content_type);
        esp_http_client_set_post_field(client, body, len);
    }
    esp_err_t err = esp_http_client_perform(client);
    int status = err == ESP_OK ? esp_http_client_get_status_code(client) : 0;
    esp_http_client_cleanup(client);
    return status;
}

typedef struct {
    char id[ID_LEN];
    bool recording;
    int next_seq;
} command_t;

static bool poll_command(command_t *cmd, int *http)
{
    response_t out = {0};
    *http = request("/device/meeting", NULL, 0, NULL, &out);
    if (*http != 200) return false;
    cJSON *json = cJSON_Parse(out.text);
    if (!json) return false;
    char *id = cJSON_GetStringValue(cJSON_GetObjectItem(json, "id"));
    cJSON *rec = cJSON_GetObjectItem(json, "recording");
    cJSON *seq = cJSON_GetObjectItem(json, "next_seq");
    bool valid = id && strlen(id) < ID_LEN && cJSON_IsBool(rec);
    if (valid) {
        for (const unsigned char *p = (const unsigned char *)id; *p; p++)
            if (!isalnum(*p) && *p != '-' && *p != '_') valid = false;
    }
    if (valid) {
        strlcpy(cmd->id, id, sizeof(cmd->id));
        cmd->recording = cJSON_IsTrue(rec);
        cmd->next_seq = cJSON_IsNumber(seq) && seq->valueint > 0 ? seq->valueint : 1;
    }
    cJSON_Delete(json);
    return valid;
}

static void stop_capture(const char *reason)
{
    ending = true;
    capture_stop();
    if (reason) failure = reason;
}

static void begin(const command_t *cmd)
{
    strlcpy(current_id, cmd->id, sizeof(current_id));
    sequence = cmd->next_seq;
    start_ms = 0;
    ending = false;
    failure = NULL;
    if (!strcmp(previous_id, current_id) || sequence > 1) {
        stop_capture("设备重启，采音中断。请核对最后一段后重新开会。");
        return;
    }
    if (!cmd->recording) {
        stop_capture("设备接入时会议已结束，未开始采音。");
        return;
    }
    // Store only the meeting ID to detect an unexpected power loss.
    if (nvs_set_str(tracker, "active", current_id) != ESP_OK || nvs_commit(tracker) != ESP_OK) {
        stop_capture("设备状态保存失败，无法启动录音。");
        return;
    }
    if (capture_start() != ESP_OK) stop_capture("无法启动 StickS3 麦克风。");
}

static bool upload_one(void)
{
    if (!pending.pcm && !capture_next(&pending)) return true;
    char path[190];
    snprintf(path, sizeof(path), "/device/chunk?meeting=%s&seq=%d&start_ms=%lld",
             current_id, sequence, (long long)start_ms);
    int http = request(path, (const char *)pending.pcm, pending.bytes,
                       "application/octet-stream", NULL);
    if (http < 200 || http >= 300) return false;
    sequence++;
    start_ms += pending.bytes / 32; // mono PCM, 32 bytes/ms at 16 kHz
    capture_release(pending);
    pending = (pcm_chunk_t){0};
    return true;
}

static void forget_current(void)
{
    if (pending.pcm) {
        capture_release(pending);
        pending = (pcm_chunk_t){0};
    }
    pcm_chunk_t part;
    while (capture_next(&part)) capture_release(part);
    strlcpy(finished_id, current_id, sizeof(finished_id));
    current_id[0] = 0;
    previous_id[0] = 0;
    nvs_erase_key(tracker, "active");
    nvs_commit(tracker);
}

static void finish_if_drained(void)
{
    if (!ending || capture_live() || pending.pcm) return;
    if (capture_next(&pending)) return;
    char path[140], body[280];
    snprintf(path, sizeof(path), "/device/finish?meeting=%s", current_id);
    if (failure) {
        snprintf(body, sizeof(body), "{\"last_seq\":%d,\"error\":\"%s\"}", sequence - 1, failure);
    } else {
        snprintf(body, sizeof(body), "{\"last_seq\":%d}", sequence - 1);
    }
    int http = request(path, body, strlen(body), "application/json", NULL);
    if (http >= 200 && http < 300) forget_current();
}

static void session_loop(void *arg)
{
    while (true) {
        command_t cmd = {0};
        int http = 0;
        bool linked = atomic_load(&wifi_connected) && poll_command(&cmd, &http);
        int64_t now = esp_timer_get_time();
        if (linked) last_contact = now;
        if (current_id[0] && linked && strcmp(current_id, cmd.id)) {
            // A closed/replaced meeting must never receive data captured for another ID.
            stop_capture(NULL);
            if (!capture_live()) forget_current();
        }
        if (!current_id[0] && linked && cmd.id[0] && strcmp(cmd.id, finished_id))
            begin(&cmd);
        if (current_id[0]) {
            if (linked && !cmd.recording) stop_capture(NULL);
            if (capture_fault() == 1) stop_capture("网络积压，设备缓存已满，采音提前停止。");
            if (capture_fault() == 2) stop_capture("麦克风读取失败，采音提前停止。");
            if (!linked && now - last_contact > 15000000 && capture_live())
                stop_capture("设备与 Mac 失联超过 15 秒，采音提前停止。");
            if (linked && !strcmp(current_id, cmd.id)) {
                linked = upload_one();
                if (linked) finish_if_drained();
            }
        }
        char detail[74];
        if (current_id[0]) {
            snprintf(detail, sizeof(detail), "%s\nSent %d part%s",
                     linked ? "Meeting on Mac" : "Check connection", sequence - 1, sequence == 2 ? "" : "s");
            display_state(failure ? "Interrupted" : ending ? "Finishing" : "Recording", detail, capture_live());
        } else if (!linked) {
            display_state(http == 401 || http == 403 ? "Token error" : "Offline",
                          atomic_load(&wifi_connected) ? "Check Mac service / IP" : "Check Wi-Fi", false);
        } else {
            display_state("Ready", "Start a meeting on your Mac", false);
        }
        vTaskDelay(pdMS_TO_TICKS(500));
    }
}

void app_main(void)
{
    ESP_ERROR_CHECK(nvs_flash_init());
    ESP_ERROR_CHECK(nvs_open("huiji", NVS_READWRITE, &tracker));
    size_t size = sizeof(previous_id);
    if (nvs_get_str(tracker, "active", previous_id, &size) != ESP_OK) previous_id[0] = 0;
    ESP_ERROR_CHECK(vibe_board_init_power());
    ESP_ERROR_CHECK(display_init());
    ESP_ERROR_CHECK(capture_init());
    connect_wifi();
    ESP_ERROR_CHECK(xTaskCreate(session_loop, "meeting_net", 12288, NULL, 4, NULL) == pdPASS
                    ? ESP_OK : ESP_ERR_NO_MEM);
}
