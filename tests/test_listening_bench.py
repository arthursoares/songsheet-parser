import http.client
import json
import threading
from contextlib import closing

import pytest
from listening_bench import player


def test_bind_requires_active_network(monkeypatch):
    assert player.bind_address(None) == "127.0.0.1"
    with pytest.raises(ValueError):
        player.bind_address("")
    networks = [{"status": "OK", "assignedAddresses": ["192.0.2.1/24"]}]
    monkeypatch.setattr(player.subprocess, "check_output", lambda *a, **k: json.dumps(networks))
    assert player.bind_address("192.0.2.1") == "192.0.2.1"
    for ip in ["0.0.0.0", "192.0.2.2"]:
        with pytest.raises(SystemExit):
            player.bind_address(ip)
    networks[0]["status"] = "ACCESS_DENIED"
    with pytest.raises(SystemExit):
        player.bind_address("192.0.2.1")


def test_manifest_rejects_traversal(tmp_path):
    for value in ["..", "../album", "/tmp"]:
        (tmp_path / "recordings.csv").write_text(
            f"recording,album,filename\n01-02,{value},track.flac\n"
        )
        with pytest.raises(ValueError):
            player.load_sources(tmp_path, tmp_path)


def test_read_only_server(tmp_path, monkeypatch):
    (tmp_path / "recordings.csv").write_text("recording,album,filename\n01-02,test,track.flac\n")
    sources = player.load_sources(tmp_path, tmp_path)
    audio = sources["01-02"]
    audio.parent.mkdir(parents=True)
    audio.write_bytes(b"0123456789")
    monkeypatch.setattr(player, "sources", sources, raising=False)
    monkeypatch.setattr(player, "root", tmp_path)
    with player.ThreadingHTTPServer(("127.0.0.1", 0), player.Player) as server:
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        endpoint = server.server_address

        def request(path, headers=None, method="GET"):
            with closing(http.client.HTTPConnection(*endpoint, timeout=3)) as client:
                client.request(method, path, headers=headers or {})
                response = client.getresponse()
                return response.status, response.read()

        try:
            assert b"Listening Bench" in request("/")[1]
            assert request("/audio/01-02", {"Range": "bytes=3-5"}) == (206, b"345")
            assert request("/audio/01-02", {"Range": "bytes=-2"}) == (206, b"89")
            assert request("/audio/01-02", {"Range": "bytes=20-"})[0] == 416
            assert request("/audio/01-02", method="HEAD") == (200, b"")
            assert request("/audio/01-02", {"Sec-Fetch-Site": "cross-site"})[0] == 403
            assert request("/", {"Host": "invalid.example"})[0] == 403
            with monkeypatch.context() as patch:
                patch.setattr(server, "server_address", ("127.0.0.1", 80))
                assert request("/", {"Host": "localhost"})[0] == 200
                assert request("/", {"Host": "invalid.example"})[0] == 403
            assert request("/recordings.csv")[0] == 404
            assert request("/audio/01-02", method="POST")[0] == 501
        finally:
            server.shutdown()
            thread.join()
