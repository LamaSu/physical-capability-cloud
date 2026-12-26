"""`pcc-node support --check` refused by the gateway: the server's words in one line, and exit 1."""

import json
import os
from unittest import mock

from click.testing import CliRunner

from pcc_node.cli import main

TEST_MESSAGE = (
    "Your key may run this kernel, but reading this needs more. Your messages still reach support. "
    "To read the replies, sign in with the operator wallet on the site and use the key it gives you (good for up to 12 hours)."
)


def STAND_IN_refused(method, path, body=None, *, base_url, api_key, **kwargs):
    return 403, {"error": "forbidden", "reason": "operator_proof_required", "message": TEST_MESSAGE}


def test_a_refused_check_shows_the_message_in_one_line_and_exits_1(tmp_path):
    config_file = tmp_path / "pcc-node.json"
    config_file.write_text(json.dumps({"kernel_id": "TEST_kernel", "pcc_base": "http://127.0.0.1:9"}))
    os.chmod(config_file, 0o600)
    with mock.patch("pcc_node.http_util.pcc_request", STAND_IN_refused), \
         mock.patch.dict("os.environ", {"PCC_BASE": "", "PCC_API_KEY": ""}):
        result = CliRunner().invoke(main, ["support", "--check", "--api-key", "TEST_key", "-c", str(config_file)])
    assert result.exit_code == 1, result.output
    assert f"Error: {TEST_MESSAGE}\n" in result.output
    assert "{'error'" not in result.output
