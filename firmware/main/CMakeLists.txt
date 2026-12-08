idf_component_register(
    SRCS "main.c" "capture.c" "display.c" "$ENV{VIBE_FIRMWARE}/src/vibe_board.c"
    INCLUDE_DIRS "." "$ENV{VIBE_FIRMWARE}/include"
    REQUIRES esp_wifi esp_http_client esp_event esp_netif nvs_flash json driver
             esp_timer esp_lcd espressif__esp_codec_dev lvgl__lvgl esp_psram
)
