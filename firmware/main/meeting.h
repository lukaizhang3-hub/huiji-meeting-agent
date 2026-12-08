#pragma once
#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>
#include "esp_err.h"

typedef struct {
    uint8_t *pcm;
    size_t bytes;
} pcm_chunk_t;
esp_err_t display_init(void);
void display_state(const char *title, const char *detail, bool recording);
esp_err_t capture_init(void);
esp_err_t capture_start(void);
void capture_stop(void);
bool capture_live(void);
int capture_fault(void);
bool capture_next(pcm_chunk_t *chunk);
void capture_release(pcm_chunk_t chunk);
