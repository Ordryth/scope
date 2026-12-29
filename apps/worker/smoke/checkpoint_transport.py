"""Run the real Docker capture and restore paths against a local HTTP object store."""
import sys
import functools
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import tarfile
import tempfile
import threading
import time
import uuid

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[3]
module = importlib.util.spec_from_file_location("transport", ROOT / "apps/worker/gpu/checkpoint.py")
transport = importlib.util.module_from_spec(module)
module.loader.exec_module(transport)


def docker(*args):
    return subprocess.check_output(["docker", *args])


def main():
    first = "scope-capture-" + uuid.uuid4().hex[:12]
    second = first + "-resume"
    common = ["--volume", "/checkpoint", "--volume", "/output", "--env", 'SCOPE_JOB_INPUT={"steps":30,"secondsPerStep":0.2}']
    with tempfile.TemporaryDirectory() as storage:
        target = Path(storage) / "snapshot.tar.gz"
        transport.upload = lambda cfg,key,file,length: target.write_bytes(file.read(length))
        server = ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(SimpleHTTPRequestHandler, directory=storage))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            docker("run","-d","--name",first,*common,"scope-phase8-example:local")
            until = time.monotonic() + 5
            while not target.exists() and time.monotonic() < until:
                start = time.monotonic()
                transport.snapshot({"prefix":"test/"}, first)
                elapsed = time.monotonic()-start
                time.sleep(.05)
            assert target.exists() and elapsed < 5
            docker("rm","-fv",first)
            docker("create","--name",second,*common,"--env","SCOPE_RESUME_FILE=/checkpoint/resume.tar.gz","scope-phase8-example:local")
            transport.restore({"resume":"http://127.0.0.1:"+str(server.server_port)+"/snapshot.tar.gz"},second)
            log = docker("start","-a",second)
            assert b"Restored model state at step" in log
            with tarfile.open(fileobj=io.BytesIO(docker("cp", second+":/output/result.json","-"))) as archive:
                assert json.load(archive.extractfile(archive.getmembers()[0])) == {"steps":30,"sum":465}
            print("Saved in %.3fs, replaced container, restored state and verified sum 465." % elapsed)
        finally:
            for name in [first,second]:
                subprocess.run(["docker","rm","-fv",name],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    main()
