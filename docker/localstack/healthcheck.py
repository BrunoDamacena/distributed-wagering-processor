"""Check startup completion and SQS without spawning AWS CLI processes."""
import json
import sys
from urllib.request import urlopen


def read_status(path):
    with urlopen(f"http://localhost:4566/_localstack/{path}", timeout=1) as response:
        return json.load(response)


try:
    initialization = read_status("init/ready")
    scripts = initialization.get("scripts", [])
    queues_ready = initialization.get("completed") and any(
        script.get("name") == "init-queues.sh"
        and script.get("state") == "SUCCESSFUL"
        for script in scripts
    )
    sqs_ready = read_status("health").get("services", {}).get("sqs") == "running"
    sys.exit(0 if queues_ready and sqs_ready else 1)
except Exception:
    sys.exit(1)
