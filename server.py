#!/usr/bin/env python3
"""Local meeting capture service for the StickS3."""
import hashlib
import hmac
import json
import os
import re
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
ORIGINAL = ROOT / 'vibe'
CONFIG = ROOT / '.env'
DATA = Path(os.environ.get('HUIJI_DATA', str(ROOT / 'data')))
DATA.mkdir(parents=True, exist_ok=True, mode=0o700)
os.chmod(DATA, 0o700)
if CONFIG.exists():
    for line in CONFIG.read_text().splitlines():
        if line.strip() and not line.lstrip().startswith('#') and '=' in line:
            key, value = line.split('=', 1)
            os.environ.setdefault(key.strip(), value.strip().strip('"\''))
sys.path.insert(0, str(ORIGINAL / 'bridge/src'))
from vibe_stick.audio.transcriber import TranscriptionAdapter
from vibe_stick.audio.recorder import _wav_metrics, MIN_SPEECH_SECONDS, MIN_SPEECH_WINDOWS

MODEL = os.environ.get('HUIJI_MODEL', 'Qwen/Qwen3-32B')
KEY = os.environ.get('VIBE_STICK_ASR_API_KEY', '')
TOKEN = os.environ.get('VIBE_STICK_BRIDGE_TOKEN', '')
BASE = os.environ.get('VIBE_STICK_ASR_BASE_URL', 'https://api.siliconflow.cn/v1').rstrip('/')
LOCK = threading.RLock()
RUNNING = set()
LAST_DEVICE = 0.0
DB = DATA / 'meetings.sqlite3'


def connect():
    db = sqlite3.connect(DB, timeout=10)
    db.row_factory = sqlite3.Row
    return db


with connect() as db:
    db.executescript('''
    CREATE TABLE IF NOT EXISTS meetings (id TEXT PRIMARY KEY, title TEXT, created REAL, status TEXT, summary TEXT DEFAULT '', error TEXT DEFAULT '', note TEXT DEFAULT '', last_seq INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS segments (meeting TEXT, seq INTEGER, start REAL, duration REAL, status TEXT, text TEXT DEFAULT '', error TEXT DEFAULT '', digest TEXT, marked INTEGER DEFAULT 0, PRIMARY KEY (meeting, seq));
    ''')
    db.execute("UPDATE segments SET status='pending' WHERE status='transcribing'")
    db.execute("UPDATE meetings SET status='processing' WHERE status='summarizing'")


def query_meetings():
    with connect() as db:
        meetings = [dict(row) for row in db.execute('SELECT * FROM meetings ORDER BY created DESC')]
        for meeting in meetings:
            meeting['summary'] = json.loads(meeting['summary']) if meeting['summary'] else None
            meeting['segments'] = [dict(row) for row in db.execute('SELECT seq,start,duration,status,text,error,marked FROM segments WHERE meeting=? ORDER BY seq', (meeting['id'],))]
    return meetings


def call_model(messages, tools=None):
    if not KEY:
        raise ValueError('请运行“配置设备.command”填写 SiliconFlow API Key。')
    payload = {'model': MODEL, 'messages': messages, 'stream': False, 'enable_thinking': False, 'max_tokens': 4096}
    if tools:
        payload.update({'tools': tools, 'tool_choice': 'auto'})
    request = urllib.request.Request(BASE + '/chat/completions', json.dumps(payload, ensure_ascii=False).encode(), {'Authorization': 'Bearer ' + KEY, 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            return json.load(response)['choices'][0]['message']
    except urllib.error.HTTPError as e:
        raise ValueError(f'大模型服务返回 HTTP {e.code}，请检查模型、额度和网络。') from e


def transcript(mid):
    with connect() as db:
        rows = db.execute("SELECT seq,start,text FROM segments WHERE meeting=? AND status='ready' ORDER BY seq", (mid,)).fetchall()
    return '\n'.join(f"[{row['seq']}] {int(row['start']//60):02d}:{int(row['start']%60):02d} {row['text']}" for row in rows)


def summary_tool():
    item = {'type': 'object', 'properties': {'text': {'type': 'string'}, 'refs': {'type': 'array', 'items': {'type': 'integer'}}, 'owner': {'type': 'string'}, 'due': {'type': 'string'}}, 'required': ['text', 'refs']}
    return [{'type': 'function', 'function': {'name': 'save_meeting_summary', 'description': '保存依据转写生成的会议纪要，各条标明来源段号。', 'parameters': {'type': 'object', 'properties': {'overview': {'type': 'string'}, **{k: {'type': 'array', 'items': item} for k in ('ideas', 'decisions', 'questions', 'actions')}}, 'required': ['overview', 'ideas', 'decisions', 'questions', 'actions']}}}]


def summarize(mid):
    text = transcript(mid)
    if not text:
        raise ValueError('没有可用的转写内容。请检查录音及转写状态。')
    if len(text) > 90000:
        raise ValueError('会议转写过长，请分成多个会议进行总结。')
    messages = [{'role': 'system', 'content': '你是严谨的会议记录助手。只依据提供的转写，调用 save_meeting_summary 工具。区分创意、已明确决定、待解决问题和行动项。每条引用转写段号 refs。禁止编造负责人、期限或决定，不明确时 owner 和 due 留空。口语识别有误时保留不确定性。'}, {'role': 'user', 'content': text}]
    message = call_model(messages, summary_tool())
    calls = message.get('tool_calls') or []
    for call in calls:
        if call.get('function', {}).get('name') == 'save_meeting_summary':
            result = json.loads(call['function']['arguments'])
            if not isinstance(result.get('overview'), str) or any(not isinstance(result.get(k), list) for k in ('ideas','decisions','questions','actions')):
                raise ValueError('模型返回的纪要格式不完整，请重试。')
            valid_refs = {int(x) for x in re.findall(r'^\[(\d+)\]', text, re.M)}
            for key in ('ideas','decisions','questions','actions'):
                for item in result[key]:
                    if not isinstance(item, dict) or not isinstance(item.get('text'), str):
                        raise ValueError('模型返回的纪要格式不完整，请重试。')
                    item['refs'] = [r for r in item.get('refs', []) if isinstance(r, int) and r in valid_refs]
            return result
    raise ValueError('模型没有返回可保存的纪要，请重试或更换支持工具调用的模型。')


def worker(mid):
    try:
        while True:
            with LOCK, connect() as db:
                row = db.execute("SELECT * FROM segments WHERE meeting=? AND status='pending' ORDER BY seq LIMIT 1", (mid,)).fetchone()
                if row:
                    db.execute("UPDATE segments SET status='transcribing' WHERE meeting=? AND seq=?", (mid,row['seq']))
            if not row:
                break
            try:
                audio_path = DATA / mid / f"{row['seq']}.wav"
                result = TranscriptionAdapter().transcribe({'audio_file': str(audio_path)})
                metrics = _wav_metrics(str(audio_path))
                quiet = (not result.success and 'returned no transcript' in result.message
                         and metrics is not None and metrics.speech_seconds < MIN_SPEECH_SECONDS
                         and metrics.speech_windows < MIN_SPEECH_WINDOWS)
                status = 'ready' if result.success else 'skipped' if quiet else 'error'
                with LOCK, connect() as db:
                    db.execute('UPDATE segments SET status=?,text=?,error=? WHERE meeting=? AND seq=?', (status, result.text, '' if status != 'error' else result.message, mid, row['seq']))
            except Exception as e:
                with LOCK, connect() as db:
                    db.execute("UPDATE segments SET status='error',error=? WHERE meeting=? AND seq=?", (str(e)[:300],mid,row['seq']))
        with LOCK, connect() as db:
            meeting = db.execute('SELECT * FROM meetings WHERE id=?', (mid,)).fetchone()
            errors = db.execute("SELECT COUNT(*) FROM segments WHERE meeting=? AND status='error'", (mid,)).fetchone()[0]
            if not meeting or meeting['status'] != 'processing':
                return
            if errors:
                db.execute("UPDATE meetings SET status='error',error='部分音频转写失败，请重试。' WHERE id=?", (mid,))
                return
            db.execute("UPDATE meetings SET status='processing',error='' WHERE id=?", (mid,))
        result = summarize(mid)
        with LOCK, connect() as db:
            db.execute("UPDATE meetings SET status='ready',summary=?,error='' WHERE id=?", (json.dumps(result, ensure_ascii=False),mid))
    except Exception as e:
        with LOCK, connect() as db:
            db.execute("UPDATE meetings SET status='error',error=? WHERE id=?", (str(e)[:300],mid))
    finally:
        with LOCK:
            RUNNING.discard(mid)
        with connect() as db:
            pending = db.execute("SELECT 1 FROM segments WHERE meeting=? AND status='pending'", (mid,)).fetchone()
            status = db.execute('SELECT status FROM meetings WHERE id=?', (mid,)).fetchone()
        if pending or (status and status['status'] == 'processing'):
            schedule(mid)


def schedule(mid):
    with LOCK:
        if mid not in RUNNING:
            RUNNING.add(mid)
            threading.Thread(target=worker, args=(mid,), daemon=True).start()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def respond(self, status, value):
        data = json.dumps(value, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def device_auth(self):
        provided = self.headers.get('X-Vibe-Stick-Token', '') or self.headers.get('X-VibeStick-Token', '')
        return bool(TOKEN and hmac.compare_digest(provided, TOKEN))

    def local(self):
        host = self.headers.get('Host', '').split(':')[0]
        origin = self.headers.get('Origin', '')
        return self.client_address[0] in ('127.0.0.1', '::1') and host in ('127.0.0.1', 'localhost', '[::1]') and (not origin or urllib.parse.urlparse(origin).hostname in ('127.0.0.1','localhost','::1'))

    def do_GET(self):
        global LAST_DEVICE
        path = urllib.parse.urlparse(self.path).path
        if path == '/device/meeting':
            if not self.device_auth(): return self.respond(403, {'error':'设备令牌不匹配'})
            LAST_DEVICE = time.time()
            with connect() as db:
                row = db.execute("SELECT * FROM meetings WHERE status IN ('open','closing') ORDER BY created DESC LIMIT 1").fetchone()
                next_seq = db.execute('SELECT COALESCE(MAX(seq),0)+1 FROM segments WHERE meeting=?', (row['id'],)).fetchone()[0] if row else 1
                end = db.execute('SELECT COALESCE(MAX(start+duration),0) FROM segments WHERE meeting=?', (row['id'],)).fetchone()[0] if row else 0
            return self.respond(200, {'id':row['id'] if row else '', 'recording':bool(row and row['status']=='open'), 'next_seq':next_seq, 'next_start_ms':int(end*1000)})
        if not self.local(): return self.respond(403, {'error':'请在运行服务的 Mac 上打开网页'})
        if path == '/api/dashboard':
            meetings = query_meetings()
            return self.respond(200, {'device_online':time.time()-LAST_DEVICE < 15, 'device_mode':'stream' if time.time()-LAST_DEVICE < 15 else None, 'legacy_available':False, 'model':MODEL, 'active_id':next((m['id'] for m in meetings if m['status'] in ('open','closing')), None), 'meetings':meetings})
        files = {'/':'index.html','/index.html':'index.html','/app.js':'app.js','/style.css':'style.css'}
        if path not in files: return self.respond(404, {'error':'不存在'})
        file = ROOT / 'web' / files[path]
        try: data = file.read_bytes()
        except OSError: return self.respond(404, {'error':'页面尚未准备好'})
        self.send_response(200)
        self.send_header('Content-Type', {'html':'text/html','js':'text/javascript','css':'text/css'}[file.suffix[1:]]+'; charset=utf-8')
        self.send_header('Content-Length',str(len(data)))
        self.send_header('Cache-Control','no-store')
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        global LAST_DEVICE
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        device = path.startswith('/device/')
        if device and not self.device_auth(): return self.respond(403, {'error':'设备令牌不匹配'})
        if not device and not self.local(): return self.respond(403, {'error':'请在本机使用'})
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if length < 0 or length > 1500000: return self.respond(413, {'error':'数据过大'})
            raw = self.rfile.read(length)
            if device: LAST_DEVICE = time.time()
            if path == '/device/chunk':
                q = urllib.parse.parse_qs(parsed.query)
                mid, seq, start = q.get('meeting',[''])[0], int(q['seq'][0]), int(q['start_ms'][0]) / 1000
                if not re.fullmatch('[0-9a-f]{32}', mid) or seq < 1 or start < 0 or not raw or len(raw)%2: raise ValueError('音频参数无效')
                digest = hashlib.sha256(raw).hexdigest()
                with LOCK, connect() as db:
                    meeting = db.execute('SELECT status FROM meetings WHERE id=?',(mid,)).fetchone()
                    old = db.execute('SELECT digest FROM segments WHERE meeting=? AND seq=?',(mid,seq)).fetchone()
                    if old:
                        if old['digest'] != digest: raise ValueError('重复片段内容不一致')
                        return self.respond(200, {'ok':True})
                    if not meeting or meeting['status'] not in ('open','closing'): raise ValueError('会议已经结束或不存在')
                    folder = DATA / mid
                    folder.mkdir(mode=0o700, exist_ok=True)
                    temp = folder / f'{seq}.tmp'
                    with wave.open(str(temp),'wb') as wav:
                        wav.setnchannels(1); wav.setsampwidth(2); wav.setframerate(16000); wav.writeframes(raw)
                    os.chmod(temp, 0o600)
                    temp.replace(folder / f'{seq}.wav')
                    db.execute('INSERT INTO segments(meeting,seq,start,duration,status,digest) VALUES(?,?,?,?,?,?)',(mid,seq,start,len(raw)/32000,'pending',digest))
                schedule(mid)
                return self.respond(200, {'ok':True})
            obj = json.loads(raw or b'{}')
            edit = re.fullmatch(r'/api/meetings/([0-9a-f]{32})/segments/(\d+)', path)
            if edit:
                mid, sequence = edit.group(1), int(edit.group(2))
                text = str(obj.get('text', '')).strip()
                if not text or len(text) > 20000:
                    raise ValueError('请输入不超过 20000 字的转写内容。')
                with LOCK, connect() as db:
                    meeting = db.execute('SELECT status FROM meetings WHERE id=?', (mid,)).fetchone()
                    segment = db.execute('SELECT status FROM segments WHERE meeting=? AND seq=?', (mid, sequence)).fetchone()
                    if not meeting or not segment:
                        return self.respond(404, {'error': '会议或片段不存在'})
                    if meeting['status'] not in ('open', 'ready', 'error') or segment['status'] not in ('ready', 'error'):
                        raise ValueError('当前片段正在处理，请稍后修改。')
                    db.execute("UPDATE segments SET text=?,status='ready',error='' WHERE meeting=? AND seq=?", (text, mid, sequence))
                    if meeting['status'] in ('ready', 'error'):
                        db.execute("UPDATE meetings SET status='processing',summary='',error='' WHERE id=?", (mid,))
                if meeting['status'] in ('ready', 'error'):
                    schedule(mid)
                return self.respond(200, {'ok': True})
            if path == '/api/meetings':
                title = str(obj.get('title','')).strip()[:100] or '未命名会议'
                with LOCK, connect() as db:
                    if db.execute("SELECT 1 FROM meetings WHERE status IN ('open','closing')").fetchone(): raise ValueError('已有会议正在进行或等待结束。')
                    mid = uuid.uuid4().hex
                    db.execute("INSERT INTO meetings(id,title,created,status) VALUES(?,?,?,'open')", (mid,title,time.time()))
                return self.respond(200, {'id':mid})
            if path == '/device/finish':
                q = urllib.parse.parse_qs(parsed.query)
                mid = q.get('meeting',[''])[0]
                with LOCK, connect() as db:
                    row = db.execute('SELECT status FROM meetings WHERE id=?',(mid,)).fetchone()
                    if not row: raise ValueError('会议不存在')
                    if row['status'] in ('processing','summarizing','ready','error'): return self.respond(200, {'ok':True})
                    if row['status'] not in ('open','closing'): raise ValueError('会议状态无效')
                    last = int(obj.get('last_seq',0))
                    got = {r[0] for r in db.execute('SELECT seq FROM segments WHERE meeting=?',(mid,))}
                    missing = sorted(set(range(1,last+1))-got) if 0 <= last <= 10000 else []
                    note = str(obj.get('error',''))[:300]
                    if missing: note += ' 缺少音频片段：' + ','.join(map(str,missing))
                    db.execute("UPDATE meetings SET status='processing',note=?,last_seq=? WHERE id=?",(note,last,mid))
                schedule(mid)
                return self.respond(200, {'ok':True})
            match = re.fullmatch(r'/api/meetings/([0-9a-f]{32})/(end|retry|ask|finalize)',path)
            if not match: return self.respond(404, {'error':'不存在'})
            mid, action = match.groups()
            with LOCK, connect() as db:
                row = db.execute('SELECT * FROM meetings WHERE id=?',(mid,)).fetchone()
                if not row: return self.respond(404, {'error':'会议不存在'})
                if action == 'end':
                    if row['status'] != 'open': raise ValueError('会议已结束')
                    db.execute("UPDATE meetings SET status='closing' WHERE id=?",(mid,))
                elif action == 'finalize':
                    if row['status'] != 'closing': raise ValueError('会议不在等待结束状态')
                    db.execute("UPDATE meetings SET status='processing',note='手动结束：可能缺少尚未上传的录音。' WHERE id=?",(mid,))
                elif action == 'retry':
                    if row['status'] != 'error': raise ValueError('当前会议无需重试')
                    db.execute("UPDATE segments SET status='pending',error='' WHERE meeting=? AND status='error'",(mid,))
                    db.execute("UPDATE meetings SET status='processing',error='' WHERE id=?",(mid,))
            if action in ('retry','finalize'): schedule(mid)
            if action == 'ask':
                question = str(obj.get('question','')).strip()[:2000]
                if not question: raise ValueError('请输入问题')
                source = transcript(mid)
                if not source: raise ValueError('会议没有可供查询的转写')
                message = call_model([{'role':'system','content':'请只依据会议逐字稿回答问题。说明不确定性，不要编造。请在相关句子后用 [段号] 标注依据。'}, {'role':'user','content':source+'\n\n问题：'+question}])
                answer = message.get('content') or ''
                return self.respond(200, {'answer':answer,'refs':[int(x) for x in re.findall(r'\[(\d+)\]',answer)]})
            return self.respond(200, {'ok':True})
        except (ValueError, KeyError, json.JSONDecodeError) as e:
            return self.respond(400, {'error':str(e)[:300]})
        except Exception as e:
            return self.respond(500, {'error':str(e)[:300]})


if __name__ == '__main__':
    if not TOKEN:
        sys.exit('请运行“配置设备.command”完成本地配置。')
    for meeting in query_meetings():
        if meeting['status'] in ('open','closing','processing'):
            schedule(meeting['id'])
    server = ThreadingHTTPServer(('0.0.0.0', 8766), Handler)
    print('会记已启动，请在这台 Mac 打开 http://127.0.0.1:8766', flush=True)
    server.serve_forever()
