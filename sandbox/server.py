# SPDX-License-Identifier: Apache-2.0
"""No network, secrets or Docker API. One clean, time-limited process per request."""
import os
import socketserver
import subprocess
import sys
import tempfile

SOCKET = '/exchange/tools.sock'
LIMIT = 16_384


class Handler(socketserver.StreamRequestHandler):
    timeout = 2

    def handle(self):
        try:
            self.run_tool()
        except (ConnectionError, TimeoutError):
            pass  # A stopped turn can drop its socket while the bounded worker exits.

    def run_tool(self):
        request = self.rfile.readline(LIMIT + 256)
        if not request.endswith(b'\n'):
            return
        # A size-limited anonymous file avoids buffering unbounded child stdout in the parent.
        with tempfile.TemporaryFile() as result:
            try:
                child = subprocess.run([sys.executable, '-IB', '/opt/tools/worker.py'], input=request, env={},
                                       stdout=result, stderr=subprocess.DEVNULL, timeout=10)
            except subprocess.TimeoutExpired:
                self.wfile.write(b'Tool timed out.')
                return
            result.seek(0)
            output = result.read(LIMIT + 1)
            if child.returncode or not output or len(output) > LIMIT:
                output = b'Tool failed. Check arguments, allowed modules and limits.'
            self.wfile.write(output)


if __name__ == '__main__':
    os.umask(0o077)
    if os.path.exists(SOCKET):
        os.unlink(SOCKET)
    with socketserver.UnixStreamServer(SOCKET, Handler) as server:
        server.serve_forever()
