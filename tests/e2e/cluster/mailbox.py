"""SMTP server for tests: appends every message to a file. mailbox.py ADDRESS PORT FILE (needs aiosmtpd)"""
import sys
import threading

from aiosmtpd.controller import Controller

address, port, path = sys.argv[1:]


class Append:
    async def handle_DATA(self, _server, _session, envelope):
        with open(path, "ab") as f:
            f.write(b"\n=====\n" + envelope.content)
        return "250 OK"


Controller(Append(), hostname=address, port=int(port)).start()
threading.Event().wait()
