cmake_minimum_required(VERSION 3.16)
set(EXTRA_COMPONENT_DIRS
    "$ENV{VIBE_FIRMWARE}/managed_components/espressif__esp_codec_dev"
    "$ENV{VIBE_FIRMWARE}/managed_components/lvgl__lvgl")
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
idf_build_set_property(MINIMAL_BUILD ON)
project(huiji_sticks3)
