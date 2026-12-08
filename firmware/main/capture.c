#include "meeting.h"
#define VIBE_STICK_AUDIO_SAMPLE_RATE 16000
#define VIBE_STICK_AUDIO_CHANNELS 1

#include <stdatomic.h>
#include <string.h>

#include "vibe_board.h"
#include "driver/i2s_std.h"
#include "esp_check.h"
#include "esp_codec_dev.h"
#include "esp_codec_dev_defaults.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"

#define PIN_ES8311_MCLK 18
#define PIN_ES8311_BCLK 17
#define PIN_ES8311_LRCK 15
#define PIN_ES8311_DIN 14
#define PIN_ES8311_DOUT 16

static const char *TAG = "vibe_audio";

static i2s_chan_handle_t s_rx_handle;
static bool s_rx_enabled;
static esp_codec_dev_handle_t s_codec;
static const audio_codec_ctrl_if_t *s_ctrl_if;
static const audio_codec_data_if_t *s_data_if;
static const audio_codec_gpio_if_t *s_gpio_if;
static const audio_codec_if_t *s_codec_if;
static esp_err_t init_i2s(void)
{
    i2s_chan_config_t chan_cfg = I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_1, I2S_ROLE_MASTER);
    chan_cfg.auto_clear = true;
    ESP_RETURN_ON_ERROR(i2s_new_channel(&chan_cfg,
                                        NULL,
                                        &s_rx_handle),
                        TAG, "create i2s");

    i2s_std_config_t std_cfg = {
        .clk_cfg = I2S_STD_CLK_DEFAULT_CONFIG(VIBE_STICK_AUDIO_SAMPLE_RATE),
        .slot_cfg = I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT,
                                                        I2S_SLOT_MODE_MONO),
        .gpio_cfg = {
            .mclk = PIN_ES8311_MCLK,
            .bclk = PIN_ES8311_BCLK,
            .ws = PIN_ES8311_LRCK,
            .dout = PIN_ES8311_DIN,
            .din = PIN_ES8311_DOUT,
            .invert_flags = {
                .mclk_inv = false,
                .bclk_inv = false,
                .ws_inv = false,
            },
        },
    };
    std_cfg.clk_cfg.mclk_multiple = I2S_MCLK_MULTIPLE_256;

    if (s_rx_handle) {
        ESP_RETURN_ON_ERROR(i2s_channel_init_std_mode(s_rx_handle, &std_cfg), TAG, "init i2s rx");
        ESP_RETURN_ON_ERROR(i2s_channel_enable(s_rx_handle), TAG, "enable i2s rx");
        s_rx_enabled = true;
    }
    return ESP_OK;
}

static esp_err_t init_codec(void)
{
    i2c_master_bus_handle_t i2c_bus = vibe_board_i2c_bus();
    ESP_RETURN_ON_FALSE(i2c_bus != NULL, ESP_ERR_INVALID_STATE, TAG, "i2c unavailable");

    audio_codec_i2c_cfg_t i2c_cfg = {
        .port = I2C_NUM_1,
        .addr = ES8311_CODEC_DEFAULT_ADDR,
        .bus_handle = i2c_bus,
    };
    s_ctrl_if = audio_codec_new_i2c_ctrl(&i2c_cfg);
    ESP_RETURN_ON_FALSE(s_ctrl_if != NULL, ESP_ERR_NO_MEM, TAG, "codec i2c");

    audio_codec_i2s_cfg_t i2s_cfg = {
        .port = I2S_NUM_1,
        .rx_handle = s_rx_handle,
        .tx_handle = NULL,
    };
    s_data_if = audio_codec_new_i2s_data(&i2s_cfg);
    ESP_RETURN_ON_FALSE(s_data_if != NULL, ESP_ERR_NO_MEM, TAG, "codec i2s");

    s_gpio_if = audio_codec_new_gpio();
    ESP_RETURN_ON_FALSE(s_gpio_if != NULL, ESP_ERR_NO_MEM, TAG, "codec gpio");

    es8311_codec_cfg_t es8311_cfg = {
        .ctrl_if = s_ctrl_if,
        .gpio_if = s_gpio_if,
        .codec_mode = ESP_CODEC_DEV_WORK_MODE_ADC,
        .pa_pin = -1,
        .pa_reverted = false,
        .master_mode = false,
        .use_mclk = true,
        .digital_mic = false,
        .invert_mclk = false,
        .invert_sclk = false,
        .hw_gain = {
            .pa_voltage = 5.0,
            .codec_dac_voltage = 3.3,
        },
    };
    s_codec_if = es8311_codec_new(&es8311_cfg);
    ESP_RETURN_ON_FALSE(s_codec_if != NULL, ESP_ERR_NO_MEM, TAG, "es8311");

    esp_codec_dev_cfg_t dev_cfg = {
        .dev_type = ESP_CODEC_DEV_TYPE_IN,
        .codec_if = s_codec_if,
        .data_if = s_data_if,
    };
    s_codec = esp_codec_dev_new(&dev_cfg);
    ESP_RETURN_ON_FALSE(s_codec != NULL, ESP_ERR_NO_MEM, TAG, "codec dev");

    esp_codec_dev_sample_info_t sample_cfg = {
        .bits_per_sample = I2S_DATA_BIT_WIDTH_16BIT,
        .channel = VIBE_STICK_AUDIO_CHANNELS,
        .channel_mask = I2S_STD_SLOT_LEFT,
        .sample_rate = VIBE_STICK_AUDIO_SAMPLE_RATE,
        .mclk_multiple = 0,
    };
    ESP_RETURN_ON_FALSE(esp_codec_dev_open(s_codec, &sample_cfg) == ESP_CODEC_DEV_OK,
                        ESP_FAIL, TAG, "open codec");
    ESP_RETURN_ON_FALSE(esp_codec_dev_set_in_gain(s_codec, 36.0) == ESP_CODEC_DEV_OK,
                            ESP_FAIL, TAG, "mic gain");
    return ESP_OK;
}

static void deinit_codec(void)
{
    if (s_codec) {
        esp_codec_dev_close(s_codec);
        esp_codec_dev_delete(s_codec);
        s_codec = NULL;
        s_rx_enabled = false;
    }
    if (s_codec_if) {
        audio_codec_delete_codec_if(s_codec_if);
        s_codec_if = NULL;
    }
    if (s_data_if) {
        audio_codec_delete_data_if(s_data_if);
        s_data_if = NULL;
    }
    if (s_gpio_if) {
        audio_codec_delete_gpio_if(s_gpio_if);
        s_gpio_if = NULL;
    }
    if (s_ctrl_if) {
        audio_codec_delete_ctrl_if(s_ctrl_if);
        s_ctrl_if = NULL;
    }
}

static void deinit_i2s(void)
{
    if (s_rx_handle) {
        if (s_rx_enabled) {
            esp_err_t err = i2s_channel_disable(s_rx_handle);
            if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) {
                ESP_LOGW(TAG, "disable i2s rx failed: %s", esp_err_to_name(err));
            }
        }
        i2s_del_channel(s_rx_handle);
        s_rx_handle = NULL;
        s_rx_enabled = false;
    }
}

static void release_session_resources(void)
{
    deinit_codec();
    deinit_i2s();
}


// Five 12-second buffers separate the real-time microphone task from Wi-Fi.
#define FRAME_BYTES 640
#define CHUNK_BYTES (12 * 16000 * 2)
#define BUFFERS 5
static QueueHandle_t available;
static QueueHandle_t ready;
static atomic_bool live, stopping;
static atomic_int fault;

esp_err_t capture_init(void)
{
    available = xQueueCreate(BUFFERS, sizeof(uint8_t *));
    ready = xQueueCreate(BUFFERS, sizeof(pcm_chunk_t));
    if (!available || !ready) return ESP_ERR_NO_MEM;
    for (int i = 0; i < BUFFERS; i++) {
        uint8_t *buffer = heap_caps_malloc(CHUNK_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (!buffer) return ESP_ERR_NO_MEM;
        xQueueSend(available, &buffer, 0);
    }
    return ESP_OK;
}

static void record_loop(void *arg)
{
    pcm_chunk_t current = {0};
    while (!atomic_load(&stopping)) {
        if (!current.pcm && !xQueueReceive(available, &current.pcm, 0)) {
            atomic_store(&fault, 1);
            break;
        }
        if (esp_codec_dev_read(s_codec, current.pcm + current.bytes, FRAME_BYTES) != ESP_OK) {
            atomic_store(&fault, 2);
            break;
        }
        current.bytes += FRAME_BYTES;
        if (current.bytes == CHUNK_BYTES) {
            xQueueSend(ready, &current, portMAX_DELAY);
            current = (pcm_chunk_t){0};
        }
    }
    if (current.bytes) xQueueSend(ready, &current, portMAX_DELAY);
    else if (current.pcm) xQueueSend(available, &current.pcm, portMAX_DELAY);
    release_session_resources();
    atomic_store(&live, false);
    vTaskDelete(NULL);
}

esp_err_t capture_start(void)
{
    if (atomic_load(&live)) return ESP_ERR_INVALID_STATE;
    atomic_store(&fault, 0);
    esp_err_t err = init_i2s();
    if (err == ESP_OK) err = init_codec();
    if (err != ESP_OK) {
        release_session_resources();
        return err;
    }
    atomic_store(&stopping, false);
    atomic_store(&live, true);
    if (xTaskCreatePinnedToCore(record_loop, "meeting_mic", 8192, NULL, 6, NULL, 1) == pdPASS)
        return ESP_OK;
    release_session_resources();
    atomic_store(&live, false);
    return ESP_ERR_NO_MEM;
}

void capture_stop(void) { atomic_store(&stopping, true); }
bool capture_live(void) { return atomic_load(&live); }
int capture_fault(void) { return atomic_load(&fault); }
bool capture_next(pcm_chunk_t *chunk) { return xQueueReceive(ready, chunk, 0); }
void capture_release(pcm_chunk_t chunk) { xQueueSend(available, &chunk.pcm, portMAX_DELAY); }
