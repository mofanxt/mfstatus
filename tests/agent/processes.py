"""在独立 Linux 容器里比较真实进程的 CPU 时间与 RSS，不在生产主机制造负载。"""
import ctypes
import http.cookiejar
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import time
import urllib.request

if len(sys.argv) > 1:  # 三个有可区分名字的受控进程，命令行标记不应出现在上报中。
    name=sys.argv[1]
    ctypes.CDLL(None).prctl(15,name.encode(),0,0,0)
    if name=="mf-rss-fixture":
        resident=bytearray(80*1024*1024)
        for i in range(0,len(resident),4096): resident[i]=77
        time.sleep(90)
    else:
        end=time.monotonic()+(4.5 if name=="mf-short-cpu" else 90)
        while time.monotonic()<end: pass
    sys.exit(0)

assert {n['ifname'] for n in json.loads(subprocess.check_output(['ip','-j','link'])) if 'UP' in n['flags']}=={'lo'}
root='http://127.0.0.1:8080'
client=urllib.request.build_opener(urllib.request.ProxyHandler({}),urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
def http(path,body=None,method=None):
    q=urllib.request.Request(root+path,None if body is None else json.dumps(body).encode(),method=method,headers={'Content-Type':'application/json'})
    with client.open(q,timeout=3) as r:
        data=r.read();return json.loads(data) if data else {}
def wait(fn,seconds=35):
    until=time.monotonic()+seconds
    while time.monotonic()<until:
        try:
            result=fn()
            if result:return result
        except (OSError,KeyError,TypeError):pass
        time.sleep(.15)
    raise TimeoutError('未取得预期的窗口')
def check_proc(pid):
    tail=Path(f'/proc/{pid}/stat').read_text().rsplit(')',1)[1].split()
    return int(tail[11])+int(tail[12]),int(tail[21])*os.sysconf('SC_PAGESIZE')
with tempfile.TemporaryDirectory() as tmp:
    tmp=Path(tmp);pw=secrets.token_hex(24);pf=tmp/'password';pf.write_text(pw);pf.chmod(0o600)
    children=[]
    def start(cmd):
        child=subprocess.Popen(cmd,stdout=subprocess.DEVNULL);children.append(child);return child
    try:
        start(['/qa/panel','-dev-http','-listen','127.0.0.1:8080','-db',str(tmp/'data.sqlite'),'-password-file',str(pf)])
        wait(lambda:bool(http('/api/status')))
        http('/api/session',{'password':pw})
        node=http('/api/nodes',{'name':'进程验证','enabled':True,'public':True,'report_seconds':10,'poll_seconds':10})
        endpoint='/api/nodes/'+node['id']
        cfg=tmp/'agent.json';cfg.write_text(json.dumps({'server':root,'allow_http':True,'node_id':node['id'],'token':node['token']}));cfg.chmod(0o600)
        def worker(name):return start([sys.executable,__file__,name,'SYNTH_ONLY_COMMAND_MARKER'])
        hot=worker('mf-cpu-fixture');mem=worker('mf-rss-fixture')
        start(['/qa/agent','-config',str(cfg)])
        latest=lambda:http(endpoint)['latest']
        s1=wait(lambda: (s if (s:=latest()) and s.get('processes') else None))
        t1=time.monotonic();cpu1,_=check_proc(hot.pid)
        short=worker('mf-short-cpu');short.wait(timeout=8)
        s2=wait(lambda:(s if (s:=latest()) and s['at_ms']>s1['at_ms'] and s.get('processes') else None))
        cpu2,_=check_proc(hot.pid);_,rss=check_proc(mem.pid)
        expected=(cpu2-cpu1)*100/os.sysconf('SC_CLK_TCK')/(time.monotonic()-t1)
        rows=s2['processes']['rows'];assert 0<len(rows)<=20
        by={r['name']:r for r in rows};h,m,shortrow=by['mf-cpu-fixture'],by['mf-rss-fixture'],by['mf-short-cpu']
        assert h['pid']==hot.pid and h['cpu_peak']>=h['cpu_avg']>20 and abs(expected-h['cpu_avg'])<8,(expected,h)
        assert m['pid']==mem.pid and abs(m['rss_avg']-rss)<2*1024*1024 and m['rss_peak']>=m['rss_avg']>=80*1024*1024
        assert shortrow['pid']==short.pid and shortrow['gone'] and shortrow['cpu_peak']>10,shortrow
        assert 'SYNTH_ONLY_COMMAND_MARKER' not in json.dumps(rows)
        def setting(seconds):
            http('/api/nodes/settings',{'ids':[node['id']],'process_sample_seconds':seconds},'PATCH')
            version=http(endpoint)['config_version']
            return wait(lambda:(n if (n:=http(endpoint))['applied_version']==version else None),40)
        off=setting(0);assert 'processes' not in off['latest']
        on=setting(2);assert on['latest']['processes']['rows']
        print(f'独立 Linux 进程实测，忙进程窗口 CPU {h["cpu_avg"]:.2f}%（内核复算 {expected:.2f}%），常驻内存 {rss/2**20:.2f} MiB（Agent {m["rss_avg"]/2**20:.2f} MiB）。短命进程的峰值保留，关闭及切换至 2 秒采集生效。')
    finally:
        for child in reversed(children):
            if child.poll() is None:child.terminate()
        for child in children:
            try:child.wait(timeout=4)
            except subprocess.TimeoutExpired:child.kill();child.wait()
