import json
import os
import resource
import sys

sys.path.append(os.path.join(sys.prefix, "lib/python3.12/site-packages"))
for kind, limit in [(resource.RLIMIT_CPU, 90), (resource.RLIMIT_NOFILE, 128),
                    (resource.RLIMIT_CORE, 0), (resource.RLIMIT_FSIZE, 512 * 1024**2)]:
    resource.setrlimit(kind, (limit, limit))
spec = json.load(sys.stdin)
exec(compile(spec["code"], "<ave>", "exec"),
     {"__name__": "__main__", "inputs": spec["inputs"], "output": "result.mp4"})
