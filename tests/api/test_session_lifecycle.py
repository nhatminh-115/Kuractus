import pytest


@pytest.mark.parametrize("project_name", [None, "Research project"])
async def test_empty_conversation_has_a_backend_identity_and_can_be_renamed_and_deleted(
    async_client, project_name,
):
    created = await async_client.post("/v1/sessions", json={
        "title": "New conversation",
        "project_name": project_name,
    })
    assert created.status_code == 201
    session_id = created.json()["id"]
    detail = await async_client.get(f"/v1/sessions/{session_id}")
    assert detail.status_code == 200
    assert detail.json()["messages"] == []
    assert detail.json()["project_name"] == project_name

    renamed = await async_client.patch(f"/v1/sessions/{session_id}", json={"title": "Renamed"})
    assert renamed.status_code == 200
    assert renamed.json()["title"] == "Renamed"
    params = {"project_name": project_name} if project_name else {}
    listed = (await async_client.get("/v1/sessions", params=params)).json()
    assert any(row["id"] == session_id and row["title"] == "Renamed" for row in listed)

    assert (await async_client.delete(f"/v1/sessions/{session_id}")).status_code == 204
    assert (await async_client.get(f"/v1/sessions/{session_id}")).status_code == 404
    assert (await async_client.patch(f"/v1/sessions/{session_id}", json={"title": "Missing"})).status_code == 404
    assert all(row["id"] != session_id for row in (await async_client.get("/v1/sessions")).json())
