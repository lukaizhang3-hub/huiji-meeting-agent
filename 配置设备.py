import getpass
import ipaddress
import os
import secrets
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
ENV = ROOT / '.env'
HEADER = ROOT / 'vibe/firmware/sticks3/include/vibe_stick_secrets.h'


def load():
    result = {}
    if ENV.exists():
        for line in ENV.read_text().splitlines():
            if '=' in line and not line.startswith('#'):
                key, value = line.split('=', 1)
                result[key.strip()] = value.strip()
    return result


def store(values):
    contents = '\n'.join(f'{k}={v}' for k, v in values.items()) + '\n'
    fd = os.open(ENV, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as f:
        f.write(contents)
    os.chmod(ENV, 0o600)


def defaults():
    values = load()
    values.setdefault('VIBE_STICK_BRIDGE_TOKEN', secrets.token_hex(32))
    values.setdefault('VIBE_STICK_ASR_PROVIDER', 'openai-compatible')
    values.setdefault('VIBE_STICK_ASR_BASE_URL', 'https://api.siliconflow.cn/v1')
    values.setdefault('VIBE_STICK_ASR_API_KEY', '')
    values.setdefault('VIBE_STICK_ASR_MODEL', 'FunAudioLLM/SenseVoiceSmall')
    values.setdefault('VIBE_STICK_ASR_LANGUAGE', 'zh')
    store(values)
    return values


def c_string(value):
    # Octal escapes preserve the exact UTF-8 bytes used by the Wi-Fi network.
    return '"' + ''.join(f'\\{byte:03o}' for byte in value.encode('utf-8')) + '"'


def main():
    values = defaults()
    if '--init' in sys.argv:
        return
    print('会记配置。密钥和 Wi-Fi 密码输入时不会显示。')
    print('请先让这台 Mac 连接 StickS3 将使用的 2.4 GHz 网络。')
    wifi = input('Wi-Fi 名称: ').strip()
    password = getpass.getpass('Wi-Fi 密码: ')
    result = subprocess.run(['ipconfig', 'getifaddr', 'en0'], capture_output=True, text=True)
    detected = result.stdout.strip() if result.returncode == 0 else ''
    host = input(f'Mac 局域网 IP [{detected}]: ').strip() or detected
    key = getpass.getpass('SiliconFlow API Key（已配置时直接回车保留）: ').strip()
    if not wifi or not host:
        sys.exit('Wi-Fi 名称和 Mac 局域网 IP 不能为空，配置未完成。')
    try:
        ipaddress.IPv4Address(host)
    except ValueError:
        sys.exit('请输入有效的 IPv4 地址，配置未完成。')
    if len(wifi.encode()) > 32 or len(password.encode()) > 63:
        sys.exit('Wi-Fi 名称或密码过长，配置未完成。')
    if any(ord(ch) < 32 for ch in wifi + password + host + key):
        sys.exit('配置不能包含控制字符。')
    if key:
        values['VIBE_STICK_ASR_API_KEY'] = key
    defs = {'VIBE_STICK_WIFI_SSID': wifi, 'VIBE_STICK_WIFI_PASSWORD': password,
            'VIBE_STICK_BRIDGE_HOST': host, 'VIBE_STICK_BRIDGE_TOKEN': values['VIBE_STICK_BRIDGE_TOKEN']}
    data = '#pragma once\n' + ''.join(f'#define {name} {c_string(value)}\n' for name, value in defs.items())
    fd = os.open(HEADER, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as f:
        f.write(data)
    os.chmod(HEADER, 0o600)
    store(values)
    print('配置完成。接下来按使用说明编译并烧录会议固件。')
    print('如果服务已在运行，按 Control+C 停止后重新启动会记。')

if __name__ == '__main__':
    main()
