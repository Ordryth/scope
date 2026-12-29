"""An interruptible workload. Replace the running sum with model and optimizer state."""
import io
import json
import os
from pathlib import Path
import tarfile
import time


def publish(directory, step, steps, total):
    temporary = directory / "next.tar.gz"
    with tarfile.open(temporary, "w:gz") as archive:
        for name, value in [("progress.json", {"progress": 100 * step / steps}),
                            ("state.json", {"nextStep": step, "sum": total}),
                            ("intermediate.json", {"partialSum": total})]:
            data = json.dumps(value).encode()
            header = tarfile.TarInfo(name)
            header.size = len(data)
            archive.addfile(header, io.BytesIO(data))
    os.replace(temporary, directory / "latest.tar.gz")


def main():
    options = json.loads(os.getenv("SCOPE_JOB_INPUT", "{}"))
    steps = int(options.get("steps", 60))
    checkpoint = Path(os.getenv("SCOPE_CHECKPOINT_DIR", "/checkpoint"))
    checkpoint.mkdir(exist_ok=True)
    step, total = 0, 0
    resume = os.getenv("SCOPE_RESUME_FILE")
    if resume:
        with tarfile.open(resume, "r:gz") as archive:
            state = json.load(archive.extractfile("state.json"))
            step, total = state["nextStep"], state["sum"]
        print("Restored model state at step", step, flush=True)
    while step < steps:
        time.sleep(float(options.get("secondsPerStep", 1)))
        step += 1
        total += step
        publish(checkpoint, step, steps, total)
    Path("/output").mkdir(exist_ok=True)
    Path("/output/result.json").write_text(json.dumps({"steps": step, "sum": total}))


if __name__ == "__main__":
    main()
