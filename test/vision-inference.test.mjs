import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadModuleCatalog } from "../dist/modules/catalog.js";
import { ModuleReportSchema } from "../dist/modules/manager.js";

const directory = path.resolve(import.meta.dirname, "..", "modules", "vision-inference");
const shared = path.resolve(directory, "..");
const python = ["python3", "python"].find((command) => spawnSync(command, ["--version"], { encoding: "utf8" }).status === 0);
const manifest = JSON.parse(readFileSync(path.join(directory, "module.json"), "utf8"));

function run(script) {
  assert.ok(python, "Python 3 is required for vision-inference tests");
  const result = spawnSync(python, ["-B", "-c", script], {
    cwd: directory,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONPATH: `${directory}${path.delimiter}${shared}` },
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return result.stdout;
}

const PNG = (width, height) => `b'\\x89PNG\\r\\n\\x1a\\n\\x00\\x00\\x00\\rIHDR' + (${width}).to_bytes(4, 'big') + (${height}).to_bytes(4, 'big') + b'\\x08\\x02\\x00\\x00\\x00'`;

test("vision-inference is a valid service package with typed, bounded install options", () => {
  const catalog = loadModuleCatalog(shared);
  assert.deepEqual(catalog.errors, []);
  const vision = catalog.modules.find((item) => item.manifest.id === "vision-inference");
  assert.deepEqual(vision.manifest.runtime, { mode: "service", systemdUnit: "vision-inference.service" });
  assert.deepEqual(vision.manifest.deployment, { mode: "replicated", routing: "round-robin" });
  assert.deepEqual(vision.manifest.artifactAccess, { read: true, write: true });
  assert.deepEqual(vision.manifest.background.tools, { vision_ask: "optional" });
  assert.deepEqual(vision.manifest.compatibility.accelerators, [{ kind: "gpu", vendor: "nvidia", minMemoryMb: 12288, runtime: "cuda" }]);
  assert.ok(vision.files.some((file) => file.relativePath === "artifact_protocol.py"));
  const options = vision.manifest.installOptions;
  assert.deepEqual(options.profile.values, ["qwen3.5-9b-q8_0", "qwen3.5-9b-q6_k", "gemma-4-12b-q4_k_m"]);
  assert.deepEqual([options.port.minimum, options.port.maximum, options.port.default], [1024, 65535, 8100]);
  const cidr = new RegExp(options.allowedSources.itemPattern);
  for (const good of ["192.168.42.14/32", "10.0.0.0/8", "0.0.0.0/0"]) assert.ok(cidr.test(good), good);
  for (const bad of ["192.168.42.14", "192.168.42.256/32", "192.168.42.14/33", "fe80::1/64", "1.2.3.4/32 ; rm"]) assert.ok(!cidr.test(bad), bad);
  const unit = readFileSync(path.join(directory, "vision-inference.service"), "utf8");
  for (const setting of ["NoNewPrivileges=yes", "ProtectSystem=strict", "PrivateTmp=yes", "UMask=0077", "MemoryMax=6G", "TasksMax=512"]) {
    assert.ok(unit.includes(`\n${setting}\n`), setting);
  }
  // Each of these breaks rootless Podman inside the unit; see the comment in the unit file.
  for (const setting of ["ProtectHostname=yes", "ProtectKernelLogs=yes", "PrivateDevices=yes", "CapabilityBoundingSet="]) {
    assert.ok(!unit.includes(`\n${setting}`), setting);
  }
});

test("vision-inference validates profiles, CIDRs, ports and the lan/allowedSources rule", () => {
  run(`import vision_common as v
catalog = v.load_profiles()
ok = v.validate_options({'listen': 'lan', 'allowedSources': '["192.168.42.14/32", "192.168.42.14/32"]', 'port': '8100'}, catalog, 16376)
assert ok['allowedSources'] == ['192.168.42.14/32'] and ok['contextTokens'] == 65536 and not ok['contextDerived'], ok
assert v.validate_options({'allowedSources': '["10.0.0.0/8"]'}, catalog)['allowedSources'] == []
for raw, message in [
    ({'listen': 'lan'}, 'requires allowedSources'),
    ({'listen': 'lan', 'allowedSources': '["0.0.0.0/0"]'}, '0.0.0.0/0'),
    ({'listen': 'lan', 'allowedSources': '["192.168.42.14/24"]'}, 'not a valid network'),
    ({'listen': 'lan', 'allowedSources': '["192.168.42.300/32"]'}, 'not a valid network'),
    ({'listen': 'lan', 'allowedSources': '["a/b"]'}, 'IPv4 CIDR'),
    ({'listen': 'lan', 'allowedSources': '["%s"]' % '","'.join('10.0.0.%d/32' % i for i in range(9))}, '1 to 8'),
    ({'port': '80'}, 'port must be from 1024'),
    ({'port': '8100; reboot'}, 'port must be an integer'),
    ({'profile': 'llama-70b'}, 'profile must be one of'),
    ({'listen': 'public'}, 'listen must be'),
    ({'maxVramMb': '20000'}, 'exceeds the GPU'),
    ({'maxVramMb': '6000'}, 'raise maxVramMb'),
    ({'contextTokens': '16384', 'parallelSlots': '4'}, 'at least 32768'),
]:
    try: v.validate_options(raw, catalog, 16376)
    except ValueError as error: assert message in str(error), (raw, str(error))
    else: raise AssertionError(f'{raw} was accepted')
derived = v.validate_options({'maxVramMb': '12288'}, catalog, 16376)
assert derived['contextDerived'] and derived['contextTokens'] % v.CONTEXT_STEP == 0 and derived['vramEstimateMb'] <= 12288, derived
assert v.validate_options({'profile': 'gemma-4-12b-q4_k_m'}, catalog)['imageMaxTokens'] == 512
env = v.render_env(ok, '192.168.42.18', 1000, 1000)
assert 'VANTA_VISION_ALLOWED_SOURCES=192.168.42.14/32' in env and 'VANTA_VISION_LAN_ADDRESS=192.168.42.18' in env
for profile in catalog['profiles'].values():
    assert all(len(item['sha256']) == 64 and item['bytes'] > 0 for item in v.profile_files(profile))
assert v.profile_files(catalog['profiles']['gemma-4-12b-q4_k_m'])[2]['remotePath'] == 'MTP/mtp-gemma-4-12b-it-Q8_0.gguf'`);
});

test("vision-inference builds bounded OpenAI requests with data URLs and predicts downscaling", () => {
  run(`import base64, vision_common as v
profile = v.load_profiles()['profiles']['qwen3.5-9b-q8_0']
png, big = ${PNG(1920, 1080)}, ${PNG(3840, 2160)}
jpeg = b'\\xff\\xd8\\xff\\xe0\\x00\\x10JFIF\\x00\\x01\\x01\\x00\\x00\\x01\\x00\\x01\\x00\\x00\\xff\\xc0\\x00\\x11\\x08\\x01\\xe0\\x02\\x80\\x03'
webp = b'RIFF\\x00\\x00\\x00\\x00WEBPVP8X\\x0a\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x7f\\x07\\x00\\x37\\x04\\x00'
assert v.image_info(jpeg)[ 'width'] == 640 and v.image_info(jpeg)['height'] == 480
assert (v.image_info(webp)['width'], v.image_info(webp)['height']) == (1920, 1080)
kwargs = dict(model_id='qwen3.5-9b-q8_0', profile=profile, slot_context=65536, image_max_tokens=4096)
body, plan = v.build_chat_request([png, big], 'Compare.', system='Be brief.', temperature=0, thinking=True, **kwargs)
content = body['messages'][1]['content']
assert body['messages'][0] == {'role': 'system', 'content': 'Be brief.'} and body['stream'] is False
assert content[0]['image_url']['url'] == 'data:image/png;base64,' + base64.b64encode(png).decode()
assert content[-1] == {'type': 'text', 'text': 'Compare.'} and body['chat_template_kwargs'] == {'enable_thinking': True}
assert body['max_tokens'] == v.DEFAULT_THINKING_OUTPUT_TOKENS and plan['thinking'] is True
assert plan['images'][0]['downscaled'] is False and plan['images'][0]['estimatedTokens'] == 60 * 34
assert plan['images'][1]['downscaled'] is True and plan['images'][1]['estimatedTokens'] == 4096 and plan['downscaled'] == 1
width, height = plan['images'][1]['downscaledTo']
assert width * height <= 4096 * 1024 and abs(width / height - 16 / 9) < 0.01
assert v.build_chat_request([png], 'Hi.', **kwargs)[0]['chat_template_kwargs'] == {'enable_thinking': False}
for images, prompt, extra, message in [
    ([], 'x', {}, '1 to 8'), ([png] * 9, 'x', {}, '1 to 8'), ([png], '', {}, 'prompt'), ([png], 'x' * 8001, {}, 'prompt'),
    ([b'GIF89a' + bytes(20)], 'x', {}, 'PNG, JPEG, or WebP'), ([png + bytes(v.MAX_IMAGE_BYTES)], 'x', {}, 'per-image limit'),
    ([${PNG(10000, 6000)}], 'x', {}, 'megapixels'), ([png], 'x', {'max_tokens': 0}, 'maxTokens'),
    ([png], 'x', {'temperature': 3}, 'temperature'), ([big] * 8, 'x', {'slot_context': 16384}, 'each slot holds 16384'),
]:
    options = {**kwargs, **extra}
    try: v.build_chat_request(images, prompt, **options)
    except ValueError as error: assert message in str(error), (message, str(error))
    else: raise AssertionError(message)`);
});

test("vision-inference renders an nftables table that admits only listed sources and loopback", () => {
  const output = run(`import vision_common as v
print(v.render_nft(8100, ['192.168.42.14/32', '10.1.0.0/16']))
for port, sources in ((8100, []), (80, ['10.0.0.1/32']), (8100, ['10.0.0.1'])):
    try: v.render_nft(port, sources)
    except ValueError: pass
    else: raise AssertionError((port, sources))`);
  assert.match(output, /^table inet vantamcpd_vision\ndelete table inet vantamcpd_vision\ntable inet vantamcpd_vision \{/m);
  assert.match(output, /elements = \{ 192\.168\.42\.14\/32, 10\.1\.0\.0\/16 \}/);
  assert.match(output, /type filter hook input priority filter - 5; policy accept;/);
  const rules = output.split("\n").map((line) => line.trim()).filter((line) => line.includes("dport"));
  assert.deepEqual(rules, [
    'iifname "lo" tcp dport 8100 accept',
    "ip saddr @allowed_v4 tcp dport 8100 accept",
    "tcp dport 8100 counter drop",
  ]);
});

test("vision-inference reports fit the dashboard schema and expose only the key fingerprint", () => {
  const key = "c".repeat(64);
  const output = run(`import json, os, tempfile, service, vision_common as v
key = '${key}'
assert v.key_fingerprint(key + '\\n') == v.key_fingerprint(key) and len(v.key_fingerprint(key)) == len('sha256:') + 16
with tempfile.TemporaryDirectory() as root:
    path = os.path.join(root, 'api-key')
    with open(path, 'w') as handle: handle.write(key + '\\n')
    assert v.read_key(path) == key
    with open(path, 'w') as handle: handle.write('not-a-key')
    try: v.read_key(path)
    except ValueError: pass
    else: raise AssertionError('malformed key accepted')
    with open(path, 'w') as handle: handle.write(key)
    service.KEY_FILE, service.SECRET_DIR = path, os.path.join(root, 'secrets')
    service.SECRET_FILE = os.path.join(service.SECRET_DIR, 'api-key')
    service.WARMUP_FILE = os.path.join(root, 'warmup.json')
    with open(service.WARMUP_FILE, 'w') as handle:
        json.dump({'decodeTokensPerSecond': 66.5, 'promptTokensPerSecond': 1110.7, 'timeToFirstTokenMs': 932}, handle)
    environment = {'VANTA_VISION_PROFILE': 'qwen3.5-9b-q8_0', 'VANTA_VISION_CONTEXT': '65536', 'VANTA_VISION_SLOTS': '1',
                   'VANTA_VISION_IMAGE_MAX_TOKENS': '4096', 'VANTA_VISION_PORT': '8100', 'VANTA_VISION_LISTEN': 'lan',
                   'VANTA_VISION_LAN_ADDRESS': '192.168.42.18', 'VANTA_VISION_ALLOWED_SOURCES': '192.168.42.14/32',
                   'VANTA_VISION_VRAM_NEED_MB': '12680', 'VANTA_VISION_MAX_VRAM_MB': '12800',
                   'VANTA_VISION_CALLER_UID': '1000', 'VANTA_VISION_CALLER_GID': '1000'}
    supervisor = service.Supervisor(service.Config(environment))
    supervisor.prepare_secret()
    assert oct(os.stat(service.SECRET_FILE).st_mode & 0o777) == '0o600'
    supervisor.resident_mb = 12274
    status = supervisor.status()
    argv = service.container_argv(supervisor.config)
    report = v.render_report(status, 0)
    text = json.dumps([status, report, argv])
    assert key not in text and status['keyFingerprint'] == v.key_fingerprint(key)
    assert status['endpoint'] == 'http://192.168.42.18:8100/v1' and status['slotContextTokens'] == 65536
    service.REPORT_FILE = os.path.join(root, 'report.json')
    service.GPU_BUDGET_FILE = os.path.join(root, 'missing', 'vision-inference.json')
    os.umask(0o077)
    supervisor.write_report(force=True)
    assert oct(os.stat(service.REPORT_FILE).st_mode & 0o777) == '0o644', 'the receipt scan runs as another user'
    print(json.dumps(report))`);
  const report = JSON.parse(output);
  ModuleReportSchema.parse(report);
  assert.ok(Object.keys(report.summary).length <= 8 && Buffer.byteLength(JSON.stringify(report)) <= 8192);
  assert.equal(report.summary.endpoint, "http://192.168.42.18:8100/v1");
  assert.equal(report.summary.vram, "12274 MiB resident");
  assert.equal(report.summary["warm-up"], "66.5 tok/s decode, 1110.7 tok/s prompt");
  assert.match(report.summary.key, /^sha256:[0-9a-f]{16}$/);
  const installer = readFileSync(path.join(directory, "install.sh"), "utf8");
  assert.ok(installer.includes('chmod 0640 "$key_file"') && installer.includes('chown root:"$caller_group" "$key_file"'));
  assert.ok(!/cat "\$key_file"|echo "\$key|printf[^\n]*\$\(cat/.test(installer), "the installer must never print the key");
});

test("vision-inference downloads only verified files and prunes other profiles", () => {
  run(`import hashlib, json, os, tempfile, fetch
payload = b'model-bytes' * 100
projector = b'projector'
profile = {'repository': 'org/repo', 'revision': '0' * 40,
           'model': {'name': 'm.gguf', 'bytes': len(payload), 'sha256': hashlib.sha256(payload).hexdigest()},
           'projector': {'name': 'p.gguf', 'bytes': len(projector), 'sha256': hashlib.sha256(projector).hexdigest()}}
fetch.load_profiles = lambda: {'profiles': {'one': profile, 'two': profile}}
fetch.progress = lambda *args: None
with tempfile.TemporaryDirectory() as root:
    content = {'m.gguf': payload, 'p.gguf': projector}
    urls = []
    def good(url, part, expected, *args):
        urls.append(url)
        with open(part, 'wb') as handle: handle.write(content[os.path.basename(part)[:-5]])
    fetch.download = good
    assert fetch.missing_bytes('one', root) == len(payload) + len(projector)
    fetch.ensure_profile('one', root)
    assert urls[0] == 'https://huggingface.co/org/repo/resolve/' + '0' * 40 + '/m.gguf'
    assert sorted(os.listdir(os.path.join(root, 'one'))) == ['.verified.json', 'm.gguf', 'p.gguf'] and fetch.missing_bytes('one', root) == 0
    fetch.download = lambda *args: (_ for _ in ()).throw(AssertionError('verified files were downloaded again'))
    fetch.ensure_profile('one', root)
    os.makedirs(os.path.join(root, 'two'))
    def corrupt(url, part, *args):
        with open(part, 'wb') as handle: handle.write(b'x' * len(content[os.path.basename(part)[:-5]]))
    fetch.download = corrupt
    try: fetch.ensure_profile('two', root)
    except RuntimeError as error: assert 'SHA-256' in str(error)
    else: raise AssertionError('corrupt download accepted')
    assert os.listdir(os.path.join(root, 'two')) == []
    assert fetch.prune('one', root) == ['two'] and os.listdir(root) == ['one']`);
});

test("vision-inference proxy enforces the key and route allowlist and relays streamed responses", () => {
  run(`import http.client, http.server, json, os, socket, socketserver, tempfile, threading, service
class Upstream(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def log_message(self, *args): pass
    def do_GET(self):
        body = json.dumps({'path': self.path, 'auth': self.headers.get('Authorization')}).encode()
        self.send_response(200); self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_POST(self):
        self.rfile.read(int(self.headers['Content-Length']))
        self.send_response(200); self.send_header('Content-Type', 'text/event-stream'); self.send_header('Transfer-Encoding', 'chunked'); self.end_headers()
        for event in (b'data: {"a":1}\\n\\n', b'data: [DONE]\\n\\n'):
            self.wfile.write(b'%x\\r\\n%s\\r\\n' % (len(event), event))
        self.wfile.write(b'0\\r\\n\\r\\n')
class UnixHTTP(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True
    def get_request(self):
        request, _ = super().get_request()
        return request, ('local', 0)
with tempfile.TemporaryDirectory() as root:
    service.LLAMA_SOCKET = os.path.join(root, 'llama.sock')
    upstream = UnixHTTP(service.LLAMA_SOCKET, Upstream)
    threading.Thread(target=upstream.serve_forever, daemon=True).start()
    key = 'k' * 64
    supervisor = type('S', (), {'key': key, 'config': type('C', (), {'allowed': []})(), 'ready': lambda self: True,
                                'status': lambda self: {'message': 'ready'}})()
    service.ProxyHandler.supervisor = supervisor
    proxy = service.ProxyServer(('127.0.0.1', 0), service.ProxyHandler)
    threading.Thread(target=proxy.serve_forever, daemon=True).start()
    def request(method, path, headers=None, body=None):
        connection = http.client.HTTPConnection('127.0.0.1', proxy.server_address[1], timeout=10)
        connection.request(method, path, body, headers or {})
        response = connection.getresponse()
        return response.status, response.read(), response
    assert request('GET', '/v1/models')[0] == 401
    assert request('GET', '/v1/models', {'Authorization': 'Bearer wrong'})[0] == 401
    assert request('GET', '/props', {'Authorization': 'Bearer ' + key})[0] == 404
    assert request('POST', '/v1/models', {'Authorization': 'Bearer ' + key}, b'{}')[0] == 404
    assert request('GET', '/health')[0] == 200
    status, body, _ = request('GET', '/v1/models?x=1', {'Authorization': 'Bearer ' + key})
    assert status == 200 and json.loads(body) == {'path': '/v1/models?x=1', 'auth': 'Bearer ' + key}
    status, body, response = request('POST', '/v1/chat/completions', {'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json'}, b'{}')
    assert status == 200 and response.getheader('Content-Type') == 'text/event-stream' and body.endswith(b'data: [DONE]\\n\\n'), body
    connection = http.client.HTTPConnection('127.0.0.1', proxy.server_address[1], timeout=10)
    connection.putrequest('POST', '/v1/chat/completions'); connection.putheader('Authorization', 'Bearer ' + key)
    connection.putheader('Content-Length', str(service.MAX_PROXY_BODY + 1)); connection.endheaders()
    assert connection.getresponse().status == 413
    supervisor.ready = lambda: False
    assert request('POST', '/v1/chat/completions', {'Authorization': 'Bearer ' + key}, b'{}')[0] == 503
    proxy.shutdown(); upstream.shutdown()`);
});

test("vision-inference MCP adapter validates arguments and never accepts URLs or paths", () => {
  run(`import server
listed = server.handle_request({'id': 1, 'method': 'tools/list'})['result']['tools']
assert [tool['name'] for tool in listed] == ['vision_environment', 'vision_ask', 'vision_health']
assert [tool['annotations']['readOnlyHint'] for tool in listed] == [True, False, True]
ask = listed[1]['inputSchema']
assert ask['properties']['artifactIds']['maxItems'] == 8 and ask['required'] == ['artifactIds', 'prompt']
for arguments in ({'artifactIds': ['a' * 32]}, {'artifactIds': [], 'prompt': 'x'}, {'artifactIds': ['a' * 32, 'a' * 32], 'prompt': 'x'},
                  {'artifactIds': ['https://example.com/x.png'], 'prompt': 'x'}, {'artifactIds': ['a' * 32], 'prompt': 'x', 'url': 'x'},
                  {'artifactIds': ['a' * 32], 'prompt': 'x', 'thinking': 'yes'}, {'artifactIds': ['a' * 32], 'prompt': 'x', 'maxTokens': True}):
    try: server.validate('vision_ask', arguments)
    except ValueError: pass
    else: raise AssertionError(arguments)
server.call_tool = lambda name, arguments, background: {'background': background}
response = server.handle_request({'id': 2, 'method': 'tools/call', 'params': {'name': 'vision_ask',
    'arguments': {'artifactIds': ['a' * 32], 'prompt': 'Describe.'}, '_meta': {'vantamcpd/execution': 'background'}}})
assert response['result']['structuredContent'] == {'background': True}
server.BROKER_SOCKET = '/nonexistent/vision.sock'
server.call_tool = lambda name, arguments, background: server.environment()
failed = server.handle_request({'id': 3, 'method': 'tools/call', 'params': {'name': 'vision_environment', 'arguments': {}}})
assert failed['result']['isError'] and 'vision service is not running' in failed['result']['content'][0]['text']`);
});
