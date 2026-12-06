"""在只有 lo 的一次性 Linux 容器运行。仅对回环注入延迟，所有数据库与凭据临时生成。"""
import http.client
import http.cookiejar
import http.server
import json
import os
from pathlib import Path
import secrets
import signal
import socket
import sqlite3
import subprocess
import tempfile
import threading
import time
import urllib.request

assert {v["ifname"] for v in json.loads(subprocess.check_output(["ip", "-j", "link"])) if "UP" in v["flags"]} == {"lo"}, '须在 --network none 的独立容器中执行'
work = Path(tempfile.mkdtemp())
password = secrets.token_hex(24)
pwfile = work / 'password'
pwfile.write_text(password)
pwfile.chmod(0o600)
db = work / 'panel.sqlite'
panel = subprocess.Popen(['/qa/panel', '-dev-http', '-listen', '127.0.0.1:8080', '-db', str(db),
                          '-password-file', str(pwfile)], stdout=subprocess.DEVNULL)
client = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
batches = []
agent = None

def api(path, data=None, method=None, headers=None):
    req = urllib.request.Request('http://127.0.0.1:8080' + path,
        data=None if data is None else json.dumps(data).encode(), method=method,
        headers={'Content-Type': 'application/json', **(headers or {})})
    with client.open(req, timeout=4) as resp:
        return json.loads(resp.read() or b'null')

class Proxy(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def forward(self):
        body = self.rfile.read(int(self.headers.get('Content-Length', '0')))
        if self.path == '/cdn-cgi/trace':
            self.send_response(200); self.end_headers(); self.wfile.write(b'loc=TW\n'); return
        report = self.path == '/api/agent/report' and self.command == 'POST'
        if report:
            data = json.loads(body)
            batches.append(([s['at_ms'] for s in data['samples']], [(p['target_id'],p['at_ms']) for p in data['probes']]))
        # 第一批未送达，第二批已写库但客户端未收到成功回执。
        if report and len(batches) == 1:
            self.send_response(503); self.end_headers(); return
        conn = http.client.HTTPConnection('127.0.0.1', 8080, timeout=5)
        try:
            conn.request(self.command, self.path, body, {k: v for k, v in self.headers.items() if k.lower() in ('content-type','authorization','x-mf-node')})
            reply = conn.getresponse()
            result = reply.read()
            self.send_response(503 if report and len(batches) == 2 else reply.status)
            self.end_headers(); self.wfile.write(result)
        finally:
            conn.close()
    do_GET = do_POST = forward

def wait(getter, seconds=55):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        result = getter()
        if result:
            return result
        time.sleep(.3)
    raise AssertionError('等待受控测试的上报或新状态超时')

def listener(listen=True, just_one=False, existing=None):
    sock = existing or socket.socket()
    if existing is None:
        sock.bind(('127.0.0.2', 0))
    port = sock.getsockname()[1]
    if listen:
        sock.listen()
        def accept():
            while True:
                try:
                    peer, _ = sock.accept(); peer.close()
                except OSError:
                    return
                if just_one:
                    sock.close(); return
        threading.Thread(target=accept, daemon=True).start()
    return sock, port

def tc(args):
    subprocess.run(['tc', *args.split()], check=True, stdout=subprocess.DEVNULL)

def reads(path, lo, hi):
    times = []
    for f in work.glob('reads.*'):
        for l in f.read_text().splitlines():
            if '"'+path+'"' in l:
                stamp = float(l.split()[0])
                if lo < stamp < hi: times.append(stamp)
    return sorted(times)

try:
    for i in range(30):
        try: api('/healthz'); break
        except OSError: time.sleep(.2)
    api('/api/session', {'password': password})
    node = api('/api/nodes', {'name': '采集故障验收','enabled': True,'public': True,'poll_seconds': 10})
    nid = node['id']
    targets = {}
    slow, good_port = listener()
    down, dead_port = listener(False)
    _, partial_port = listener(just_one=True)
    for name, port in [('高延迟',good_port),('不可用',dead_port),('部分失败',partial_port)]:
        params = {'name':name,'host':'127.0.0.2','port':port,'enabled':True,'family':'ipv4','interval_seconds':10,
                  'attempts':3,'attempt_gap_ms':300,'timeout_ms':1000,'node_ids':[nid]}
        targets[name] = api('/api/targets', params)['id']
    tc('qdisc add dev lo root handle 1: prio')
    tc('qdisc add dev lo parent 1:3 handle 30: netem delay 130ms')
    for addr in ['src','dst']:
        tc(f'filter add dev lo parent 1: protocol ip prio 1 u32 match ip {addr} 127.0.0.2/32 flowid 1:3')
    proxy = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Proxy)
    threading.Thread(target=proxy.serve_forever, daemon=True).start()
    cfg = work/'config.json'
    cfg.write_text(json.dumps({'allow_http':True,'server':'http://127.0.0.1:'+str(proxy.server_port),'node_id':nid,'token':node['token']})); cfg.chmod(0o600)
    agent = subprocess.Popen(['strace','-ff','-qq','-ttt','-e','trace=openat','-P','/proc/stat','-P','/proc/meminfo','-o',str(work/'reads'),
                              '/qa/agent','-config',str(cfg)], start_new_session=True, stdout=subprocess.DEVNULL)
    wait(lambda: len(batches) >= 3, 115)
    all_samples, all_probes = batches[2]
    assert [len(x[0]) for x in batches[:3]] == [1,2,3] and batches[0][0]==all_samples[:1] and batches[1][0]==all_samples[:2]
    def accepted():
        return api('/api/nodes/'+nid)['latest']['at_ms'] == all_samples[-1]
    wait(accepted)
    with sqlite3.connect(db) as c:
        stored = c.execute('select at_ms from samples where node_id=? order by at_ms',(nid,)).fetchall()
        probed = c.execute('select target_id,at_ms from probes where node_id=?',(nid,)).fetchall()
        assert [r[0] for r in stored] == all_samples and set(probed)==set(all_probes) and len(probed)==len(set(all_probes))
    histories = {k:api(f'/api/status/targets/{v}/history?node={nid}&hours=1')['points'] for k,v in targets.items()}
    high = [r['mean_ms'] for r in histories['高延迟'] if r['ok']==3]
    assert high and min(high)>=200
    assert all(r['ok']==0 and r['loss']==100 and all(r[k] is None for k in ['mean_ms','min_ms','max_ms','jitter_ms']) for r in histories['不可用']) and histories['不可用']
    assert any(r['ok']==1 and r['sent']==3 and abs(r['loss']-200/3)<1e-6 and r['jitter_ms'] is None for r in histories['部分失败'])
    # 在窗口内部观察实际内核文件读取，排除收尾与调度边界。
    def verify_reads(times, period):
        distances=[b-a for a,b in zip(times,times[1:])]
        assert distances and all(abs(d-period)<.35 for d in distances), (period,distances)
    lo,hi = [x/1000 for x in all_samples[-2:]]
    assert abs(hi-lo-30)<.5
    for name in ['/proc/stat','/proc/meminfo']:
        times=reads(name,lo+.5,hi-.5);assert 28<=len(times)<=30,(name,len(times));verify_reads(times,1)
    print('真实 Linux Agent 默认每秒分别读取 CPU 和内存，每 30 秒上报；真实 TCP 高延迟范围 %.1f–%.1f ms，1/3 成功、0/3 成功均已写入历史；两次 503 后重传无丢失、无重复。'%(min(high),max(high)),flush=True)
    tc('qdisc del dev lo root')
    listener(existing=down)
    api('/api/nodes/settings',{'ids':[nid],'report_seconds':12,'cpu_sample_seconds':3,'system_sample_seconds':2,'aggregations':{'cpu':{'peak':False,'average':True}}},'PATCH')
    wanted=api('/api/nodes/'+nid)['config_version']
    def latest():
        n=api('/api/nodes/'+nid)
        return n['latest'] if n['applied_version']==wanted else None
    one=wait(latest); two=wait(lambda:(r if (r:=latest()) and r['at_ms']>one['at_ms'] else None))
    assert two.get('cpu_peak') is None and two.get('cpu_avg') is not None
    lo,hi=one['at_ms']/1000,two['at_ms']/1000; assert abs(hi-lo-12)<.5
    for path,step in [('/proc/stat',3),('/proc/meminfo',2)]:
        hits=reads(path,lo+.5,hi-.5);assert len(hits)==12//step-1,(path,hits);verify_reads(hits,step)
    live={p['target_id']:p for p in api('/api/probes/latest')}
    assert all(live[targets[k]]['ok']==3 and live[targets[k]]['mean_ms']<200 for k in ['高延迟','不可用'])
    print('真实 Agent 热更新为 CPU 3 秒、其他资源 2 秒、上报 12 秒，仅读平均值仍按配置采样；移除延迟和恢复目标监听之后，两条线路都恢复正常。',flush=True)
finally:
    if agent:
        os.killpg(agent.pid, signal.SIGTERM); agent.wait(timeout=15)
    panel.terminate(); panel.wait(timeout=8)
