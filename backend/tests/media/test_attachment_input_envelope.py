from __future__ import annotations

from xml.etree import ElementTree

from backend.ws.utils import build_effective_user_message


def test_attachment_names_remain_data_in_the_model_input_envelope():
    filename = 'report & "quoted" <section>.pdf'
    message = build_effective_user_message("", [{
        "file_name": filename, "kind": "document", "doc_id": "doc", "artifact_id": "artifact",
    }])
    root = ElementTree.fromstring(message)
    assert root.find("attachment").attrib["file_name"] == filename
    assert len(root) == 1
