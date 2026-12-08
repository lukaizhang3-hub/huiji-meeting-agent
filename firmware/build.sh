#!/bin/bash
set -eo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
export VIBE_FIRMWARE="${VIBE_FIRMWARE:-$here/../vibe/firmware/sticks3}"
sdk="${IDF_PATH:-$HOME/esp/esp-idf}"
test -f "$VIBE_FIRMWARE/include/vibe_stick_secrets.h" || { echo "请先运行“配置设备.command”填写 Wi-Fi 信息"; exit 1; }
test -d "$VIBE_FIRMWARE/managed_components/espressif__esp_codec_dev" || { echo "缺少固件依赖，请重新解压完整压缩包"; exit 1; }
test -f "$sdk/export.sh" || { echo "缺少 ESP-IDF 5.5.1，请检查 IDF_PATH"; exit 1; }
source "$sdk/export.sh" >/dev/null
export IDF_COMPONENT_MANAGER=0
work_dir="${MEETING_FW_WORK:-$here/../.build}"
mkdir -p "$work_dir"
work_dir="$(cd "$work_dir" && pwd)"
# Stage the public sources and build outside the deliverables. The private configuration
# stays in its original directory, and generated images may contain Wi-Fi credentials.
mkdir -p "$work_dir/src/main"
cp "$here/CMakeLists.txt" "$here/sdkconfig.defaults" "$work_dir/src/"
cp "$here/main/"*.{c,h,txt} "$work_dir/src/main/"
cd "$work_dir/src"
if [[ "$#" -eq 2 && "$1" == flash && "$2" == /dev/cu.* ]]; then
    idf.py -B "$work_dir/build" -DIDF_TARGET=esp32s3 -p "$2" flash
elif [[ "$#" -eq 0 ]]; then
    idf.py -B "$work_dir/build" -DIDF_TARGET=esp32s3 build
else
    echo "用法：bash build.sh 或 bash build.sh flash /dev/cu.usbmodem..."
    exit 2
fi
