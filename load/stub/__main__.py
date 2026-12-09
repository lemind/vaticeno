"""python -m load.stub: the stub on port 8080, refused outside the local cluster."""

import uvicorn

from load.stub.app import app, refuse_outside_cluster

refuse_outside_cluster()
uvicorn.run(app, host="0.0.0.0", port=8080, log_level="warning")
