import hashlib
import os
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from app.api.routes.tools import host_capabilities as routes
from app.core.gateway_auth import GatewayAuthenticationMiddleware
from app.domain.tools.host_capabilities import HostCapability
from app.services.tools.host_capability_access import HostCapabilityAccessService
from app.services.tools.speech_identity import sign_audio


@pytest.fixture
def host(tmp_path, monkeypatch):
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    access = HostCapabilityAccessService()
    monkeypatch.setattr(routes, "get_host_capability_access_service", lambda: access)
    app = FastAPI()
    app.include_router(routes.router, prefix="/api")
    app.add_middleware(GatewayAuthenticationMiddleware, token="test")
    with TestClient(app) as client:
        yield client, access


def issue(access, name="speech_transcribe", capability=HostCapability.SPEECH_TRANSCRIPTION):
    return access.issue_grant(capabilities=(capability,), tool_name=name, tool_project_id="installed",
                              tool_call_id="call", provider_id=None, model_id=None,
                              project_id="project", session_id="session", lifetime_seconds=60)


def request(client, grant, **payload):
    return client.post("/api/tools/capabilities/speech-transcription",
                       headers={"Authorization": "Bearer " + grant.token},
                       json={"size": 5, "sha256": hashlib.sha256(b"audio").hexdigest(), **payload})


def test_proof_only_authorized_for_current_speech_call(host):
    client, access = host
    assert request(client, issue(access, "other")).status_code == 403
    assert request(client, issue(access, capability=HostCapability.RUN_STATUS)).status_code == 401
    grant = issue(access)
    for invalid in ({"size": 0}, {"sha256": "x" * 64}, {"path": "local.txt"}, {"size": 91*1024**2}):
        assert request(client, grant, **invalid).status_code == 422
    access.revoke(grant.token)
    assert request(client, grant).status_code == 401


@pytest.mark.skipif(os.name != "nt", reason="DPAPI")
def test_first_run_concurrent_parts_share_identity_and_use_distinct_proofs(host, tmp_path):
    client, access = host
    grant = issue(access)
    digest = hashlib.sha256(b"audio").hexdigest()
    with ThreadPoolExecutor(4) as pool:
        proofs = list(pool.map(lambda _: sign_audio(digest, 5), range(4)))
    proofs.append(request(client, grant).json()["proof"])
    assert len(set(proofs)) == 5
    assert len({proof.split(".")[1] for proof in proofs}) == 1
    for proof in proofs:
        header, signature = proof.rsplit(".", 1)
        public = Ed25519PublicKey.from_public_bytes(bytes.fromhex(header.split(".")[1]))
        public.verify(bytes.fromhex(signature), f"tiance-asr\nPOST\n/v2/recognize\n5\n{header}".encode())
    identity = tmp_path / "Tiance/Identity/speech-v2.dpapi"
    assert identity.read_text().startswith("win-dpapi-user-v1:")
    assert grant.token not in repr(proofs)
