import json
import urllib.request


class Rpc:
    def __init__(self, url):
        self.url = url

    def raw(self, method, params):
        body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
        req = urllib.request.Request(self.url, data=body, headers={"content-type": "application/json", "user-agent": "glam-gas/1"})
        return json.load(urllib.request.urlopen(req, timeout=120))

    def __call__(self, method, *params):
        r = self.raw(method, list(params))
        if "error" in r:
            raise RuntimeError(f"{method}: {r['error']}")
        return r["result"]
