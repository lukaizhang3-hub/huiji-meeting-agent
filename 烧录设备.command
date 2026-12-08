#!/bin/bash
cd "$(dirname "$0")"
echo '此操作会将会记固件写入 StickS3，覆盖设备当前程序。'
echo '请通过 USB 数据线连接设备，长按侧面电源键至绿灯闪烁。'
read -r -p '输入 y 继续：' confirm
if [[ "$confirm" != y && "$confirm" != Y ]]; then exit 0; fi
ports=(/dev/cu.usbmodem*)
if [[ ! -e "${ports[0]}" ]]; then echo '没有找到 USB 串口，请检查数据线和下载模式。'; read -r -p '按回车退出' _; exit 1; fi
printf '发现串口：\n%s\n' "${ports[@]}"
read -r -p "设备串口 [${ports[0]}]：" chosen
chosen="${chosen:-${ports[0]}}"
bash firmware/build.sh flash "$chosen"
status=$?
if [[ $status -eq 0 ]]; then echo '烧录完成。请短按设备侧面电源键启动。'; else echo '烧录失败，请保存以上错误信息。'; fi
read -r -p '按回车退出' _
exit "$status"
