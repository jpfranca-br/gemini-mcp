import base64, hashlib, json, re, secrets, sys, time, urllib.parse, urllib.request, urllib.error

B = "http://localhost:8098"
CB = "https://claude.ai/api/mcp/auth_callback"

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k): return None
op = urllib.request.build_opener(NoRedirect)

def req(method, path, data=None, headers=None, form=False):
    h = dict(headers or {})
    body = None
    if data is not None:
        if form:
            body = urllib.parse.urlencode(data).encode(); h["content-type"] = "application/x-www-form-urlencoded"
        else:
            body = json.dumps(data).encode(); h["content-type"] = "application/json"
    r = urllib.request.Request(B + path, data=body, headers=h, method=method)
    try:
        resp = op.open(r); return resp.status, dict(resp.headers), resp.read().decode("latin-1")
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read().decode()

def check(name, cond, extra=""):
    print(("PASS " if cond else "FAIL ") + name, extra);
    if not cond: sys.exit(1)

# 1. unauthenticated MCP -> 401 with resource_metadata
s, h, _ = req("POST", "/mcp", {"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
check("401 without token", s == 401 and "resource_metadata" in h.get("www-authenticate", h.get("WWW-Authenticate", "")))

# 2. discovery
s, _, b = req("GET", "/.well-known/oauth-protected-resource"); prm = json.loads(b)
check("PRM", s == 200 and prm["resource"].endswith("/mcp"))
s, _, b = req("GET", "/.well-known/oauth-authorization-server"); asm = json.loads(b)
check("AS metadata", s == 200 and "S256" in asm["code_challenge_methods_supported"])

# 3. DCR: bad redirect rejected, good accepted
s, _, _ = req("POST", "/register", {"redirect_uris": ["https://evil.com/cb"]})
check("DCR rejects foreign redirect", s == 400)
s, _, b = req("POST", "/register", {"redirect_uris": [CB], "client_name": "Claude", "token_endpoint_auth_method": "client_secret_post"})
reg = json.loads(b); cid, csec = reg["client_id"], reg.get("client_secret")
check("DCR ok", s == 201 and csec)

# 4. authorize page
ver = secrets.token_urlsafe(48)
chal = base64.urlsafe_b64encode(hashlib.sha256(ver.encode()).digest()).rstrip(b"=").decode()
q = {"response_type": "code", "client_id": cid, "redirect_uri": CB, "code_challenge": chal,
     "code_challenge_method": "S256", "state": "xyz", "scope": "mcp", "resource": B + "/mcp"}
s, _, b = req("GET", "/authorize?" + urllib.parse.urlencode(q))
check("login page", s == 200 and "Admin password" in b)
s, _, b = req("GET", "/authorize?" + urllib.parse.urlencode({**q, "redirect_uri": "https://evil.com/cb"}))
check("authorize rejects mismatched redirect", s == 400)

s, _, b = req("POST", "/authorize", {**q, "password": "wrong", "action": "allow"}, form=True)
check("wrong password", s == 401 and "Wrong password" in b)
s, _, b = req("POST", "/authorize", {**q, "password": "x", "action": "deny"}, form=True)
check("deny redirects with error", s == 302)

s, h, _ = req("POST", "/authorize", {**q, "password": "correct horse battery", "action": "allow"}, form=True)
loc = h.get("Location") or h.get("location")
qs = urllib.parse.parse_qs(urllib.parse.urlparse(loc).query)
check("allow -> code", s == 302 and loc.startswith(CB) and qs["state"] == ["xyz"])
code = qs["code"][0]

# 5. token: bad verifier fails, good works, code single-use
tok = {"grant_type": "authorization_code", "code": code, "redirect_uri": CB, "client_id": cid, "client_secret": csec, "code_verifier": "nope"}
s, _, _ = req("POST", "/token", tok, form=True)
check("bad PKCE rejected (code burned)", s == 400)
# need a fresh code
s, h, _ = req("POST", "/authorize", {**q, "password": "correct horse battery", "action": "allow"}, form=True)
code = urllib.parse.parse_qs(urllib.parse.urlparse(h.get("Location") or h.get("location")).query)["code"][0]
s, _, b = req("POST", "/token", {**tok, "code": code, "code_verifier": ver}, form=True)
t = json.loads(b); check("token issued", s == 200 and t["access_token"] and t["refresh_token"])
s, _, _ = req("POST", "/token", {**tok, "code": code, "code_verifier": ver}, form=True)
check("code is single-use", s == 400)
s, _, _ = req("POST", "/token", {**tok, "code": code, "client_secret": "bad", "code_verifier": ver}, form=True)
check("bad client secret rejected", s == 401)

# 6. refresh (rotation)
s, _, b = req("POST", "/token", {"grant_type": "refresh_token", "refresh_token": t["refresh_token"], "client_id": cid, "client_secret": csec}, form=True)
t2 = json.loads(b); check("refresh works", s == 200 and t2["access_token"] != t["access_token"])
s, _, _ = req("POST", "/token", {"grant_type": "refresh_token", "refresh_token": t["refresh_token"], "client_id": cid, "client_secret": csec}, form=True)
check("old refresh token revoked", s == 400)

H = {"authorization": "Bearer " + t2["access_token"]}
def rpc(method, params=None, i=1):
    s, _, b = req("POST", "/mcp", {"jsonrpc": "2.0", "id": i, "method": method, "params": params or {}}, H)
    return s, json.loads(b) if b else None

s, r = rpc("initialize", {"protocolVersion": "2025-06-18"}); check("initialize with bearer", s == 200 and r["result"]["serverInfo"]["version"] == "2.0.0")
s, r = rpc("tools/list"); names = [x["name"] for x in r["result"]["tools"]]; check("tools", names == ["generate_image", "check_image", "generate_video", "check_video", "ask_gemini", "check_answer", "list_jobs"], str(names))

# 7. slow image -> job id -> check_image
t0 = time.time()
s, r = rpc("tools/call", {"name": "generate_image", "arguments": {"prompt": "slow cat"}})
info = json.loads(r["result"]["content"][0]["text"])
check("slow image returns job_id", info.get("status") == "running" and time.time() - t0 < 4, json.dumps(info))
s, r = rpc("tools/call", {"name": "check_image", "arguments": {"job_id": info["job_id"]}})
check("check_image while running", json.loads(r["result"]["content"][0]["text"])["status"] == "running")
time.sleep(4)
s, r = rpc("tools/call", {"name": "check_image", "arguments": {"job_id": info["job_id"]}})
c = r["result"]["content"]
check("check_image returns inline image", len(c) == 2 and c[1]["type"] == "image" and c[1]["mimeType"] == "image/jpeg")
check("default image model is Nano Banana 3", json.loads(c[0]["text"])["model"] == "gemini-nano-banana-3", c[0]["text"])
link = json.loads(c[0]["text"])["links"][0]
s, h, _ = req("GET", urllib.parse.urlparse(link).path)
check("file served", s == 200 and (h.get("Content-Type") or h.get("content-type")) == "image/jpeg")

s, r = rpc("tools/call", {"name": "list_jobs", "arguments": {}})
jobs = json.loads(r["result"]["content"][0]["text"])["jobs"]
check("list_jobs", jobs[0]["job_id"] == info["job_id"] and jobs[0]["status"] == "complete")
s, r = rpc("tools/call", {"name": "generate_image", "arguments": {"prompt": "logo", "model": "nano-banana-2.1", "transparent_background": True}})
check("transparent_background refused on other models", r["result"].get("isError") is True)
s, r = rpc("tools/call", {"name": "generate_image", "arguments": {"prompt": "sticker", "transparent_background": True}})
check("transparent_background accepted on Nano Banana 3", not r["result"].get("isError") and json.loads(r["result"]["content"][0]["text"])["model"] == "gemini-nano-banana-3", json.dumps(r)[:300])

# 8. ask_gemini: quick answer, google search sources, follow-up, slow -> job_id -> check_answer
s, r = rpc("tools/call", {"name": "ask_gemini", "arguments": {"question": "is this right?", "context": "2+2=5"}})
c = r["result"]["content"]
check("ask_gemini answers inline", c[0]["text"].startswith("mock answer from gemini-3.8-flash") and "private reasoning" not in c[0]["text"], c[0]["text"])
meta = json.loads(c[1]["text"])
check("ask_gemini returns interaction_id", meta["interaction_id"] == "v1_mock_text" and meta["model"] == "gemini-3.8-flash")
s, r = rpc("tools/call", {"name": "ask_gemini", "arguments": {"question": "latest news?", "model": "argon", "google_search": True}})
a = r["result"]["content"][0]["text"]
check("ask_gemini with google_search lists sources", "gemini-4-argon" in a and "Sources:" in a and "https://example.com/a" in a, a)
s, r = rpc("tools/call", {"name": "ask_gemini", "arguments": {"question": "and then?", "previous_interaction_id": "v1_prev"}})
check("ask_gemini follow-up passes previous_interaction_id", "(following v1_prev)" in r["result"]["content"][0]["text"])
s, r = rpc("tools/call", {"name": "ask_gemini", "arguments": {"question": "x", "model": "nope"}})
check("ask_gemini rejects unknown model", r["result"].get("isError") is True)
s, r = rpc("tools/call", {"name": "ask_gemini", "arguments": {"question": "x", "image_urls": ["file:///etc/passwd"]}})
check("ask_gemini rejects non-http image_urls", r["result"].get("isError") is True)
s, r = rpc("tools/call", {"name": "ask_gemini", "arguments": {"question": "describe this", "image_urls": [link]}})
check("ask_gemini reads this server's image links", r["result"]["content"][0]["text"].startswith("mock answer"))
s, r = rpc("tools/call", {"name": "ask_gemini", "arguments": {"question": "slow and hard question"}})
info2 = json.loads(r["result"]["content"][0]["text"])
check("slow answer returns job_id", info2.get("status") == "running", json.dumps(info2))
time.sleep(4)
s, r = rpc("tools/call", {"name": "check_answer", "arguments": {"job_id": info2["job_id"]}})
check("check_answer returns the answer", r["result"]["content"][0]["text"].startswith("mock answer"))
s, r = rpc("tools/call", {"name": "check_answer", "arguments": {"job_id": info["job_id"]}})
check("check_answer refuses image jobs", r["result"].get("isError") is True)
s, r = rpc("tools/call", {"name": "list_jobs", "arguments": {"type": "answer"}})
jobs = json.loads(r["result"]["content"][0]["text"])["jobs"]
check("list_jobs type=answer", jobs and all(j["type"] == "answer" for j in jobs) and jobs[0]["prompt"] == "slow and hard question")

# 9. MCP 2026-07-28 (stateless, _meta + headers) and the Skills extension
MV = "2026-07-28"
def modern(method, params=None, i=100, headers=None, version=MV, name=None, caps=True):
    meta = {"io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientInfo": {"name": "test", "version": "1"}}
    if caps: meta["io.modelcontextprotocol/clientCapabilities"] = {}
    p = dict(params or {}); p["_meta"] = meta
    hh = dict(H); hh.update({"MCP-Protocol-Version": version, "Mcp-Method": method, "Accept": "application/json, text/event-stream"})
    if name is not None: hh["Mcp-Name"] = name
    hh.update(headers or {})
    s, _, b = req("POST", "/mcp", {"jsonrpc": "2.0", "id": i, "method": method, "params": p}, hh)
    return s, json.loads(b) if b else None

s, r = modern("server/discover")
res = r["result"]
check("modern discover", s == 200 and res["resultType"] == "complete" and "2026-07-28" in res["supportedVersions"] and "2025-11-25" in res["supportedVersions"]
      and "io.modelcontextprotocol/skills" in res["capabilities"]["extensions"] and res["ttlMs"] >= 0 and res["cacheScope"] in ("public", "private")
      and res["_meta"]["io.modelcontextprotocol/serverInfo"]["name"] == "gemini-media", json.dumps(res)[:300])
s, r = modern("tools/list")
check("modern tools/list", s == 200 and r["result"]["resultType"] == "complete" and "ask_gemini" in [t["name"] for t in r["result"]["tools"]] and "ttlMs" in r["result"])
s, r = modern("tools/call", {"name": "list_jobs", "arguments": {"limit": 1}}, name="list_jobs")
check("modern tools/call", s == 200 and r["result"]["resultType"] == "complete" and r["result"]["content"][0]["type"] == "text")
s, r = modern("tools/call", {"name": "list_jobs", "arguments": {}}, name="other")
check("modern Mcp-Name mismatch -> 400 -32020", s == 400 and r["error"]["code"] == -32020)
s, r = modern("tools/list", headers={"Mcp-Method": "tools/call"})
check("modern Mcp-Method mismatch -> 400 -32020", s == 400 and r["error"]["code"] == -32020)
s, r = modern("tools/list", version="2099-01-01")
check("unsupported version -> 400 -32022", s == 400 and r["error"]["code"] == -32022 and "2026-07-28" in r["error"]["data"]["supported"])
s, r = modern("tools/list", caps=False)
check("missing clientCapabilities -> 400 -32602", s == 400 and r["error"]["code"] == -32602)
s, r = modern("nope/nothing")
check("modern unknown method -> 404 -32601", s == 404 and r["error"]["code"] == -32601)

s, r = modern("skills/list")
sk = r["result"]["skills"]
check("skills/list", s == 200 and r["result"]["resultType"] == "complete" and r["result"]["cacheScope"] in ("public", "private") and len(sk) >= 1, json.dumps(r)[:300])
e = sk[0]
check("skill entry shape", e["uri"].startswith("skill://") and e["uri"].endswith("/SKILL.md") and e["frontmatter"]["name"] and e["frontmatter"]["description"]
      and any(x["uri"] == e["uri"] for x in e["resources"]))
for f in e["resources"]:
    s, r = modern("resources/read", {"uri": f["uri"]}, name=f["uri"])
    c = r["result"]["contents"][0]
    raw = c["text"].encode("latin-1") if "text" in c else base64.b64decode(c["blob"])
    check("resources/read matches manifest " + f["uri"], s == 200 and c["uri"] == f["uri"] and len(raw) == f["size"]
          and "sha256:" + hashlib.sha256(raw).hexdigest() == f["digest"] and r["result"]["resultType"] == "complete" and "ttlMs" in r["result"])
s, r = modern("skills/get", {"uri": e["uri"]})
check("skills/get", s == 200 and r["result"]["skill"] == e)
s, r = modern("skills/get", {"uri": "skill://nope/SKILL.md"})
check("skills/get unknown -> -32602", s == 400 and r["error"]["code"] == -32602)
s, r = modern("resources/read", {"uri": "skill://" + e["frontmatter"]["name"] + "/../../server.mjs"}, name="skill://" + e["frontmatter"]["name"] + "/../../server.mjs")
check("resources/read outside manifest refused", s == 400 and r["error"]["code"] == -32602)
uri_b64 = "=?base64?" + base64.b64encode(e["uri"].encode()).decode() + "?="
s, r = modern("resources/read", {"uri": e["uri"]}, name=uri_b64)
check("Mcp-Name base64 sentinel accepted", s == 200)
s, _, b = req("POST", "/mcp", {"jsonrpc": "2.0", "method": "notifications/whatever", "params": {"_meta": {"io.modelcontextprotocol/protocolVersion": MV}}},
              dict(H, **{"MCP-Protocol-Version": MV, "Mcp-Method": "notifications/whatever"}))
check("modern notification -> 202", s == 202)
# legacy session still works after modern traffic
s, r = rpc("tools/list"); check("legacy tools/list still works", s == 200 and "resultType" not in r["result"] and len(r["result"]["tools"]) == 7)

# 10. revoked/garbage token
s, _, _ = req("POST", "/mcp", {"jsonrpc": "2.0", "id": 1, "method": "ping"}, {"authorization": "Bearer garbage"})
check("garbage token 401", s == 401)
s, _, _ = req("POST", "/mcp", {"jsonrpc": "2.0", "id": 1, "method": "ping"}, {"authorization": "Bearer " + t["access_token"]})
check("first access token still valid until expiry", s == 200)
print("ALL GOOD")
